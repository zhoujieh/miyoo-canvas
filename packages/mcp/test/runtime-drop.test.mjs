import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stopRunningServer } from '../../../packages/server/src/domains/kernel/control.mjs';
import { ensureRuntimeDropped, parseTempRuntimeOwnerPid } from '../../plugin/src/main.mjs';
import { getFreePort } from './helpers/test-utils.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const workerMainPath = fileURLToPath(new URL('../../plugin/src/main.mjs', import.meta.url));

async function createTaggedPluginRoot(dir, tag) {
  await mkdir(path.join(dir, 'packages/mcp'), { recursive: true });
  await mkdir(path.join(dir, 'packages/server'), { recursive: true });
  await mkdir(path.join(dir, 'packages/canvas'), { recursive: true });
  await cp(path.join(repoRoot, 'packages/mcp/dist'), path.join(dir, 'packages/mcp/dist'), { recursive: true });
  await cp(path.join(repoRoot, 'packages/server/dist'), path.join(dir, 'packages/server/dist'), { recursive: true });
  await cp(path.join(repoRoot, 'packages/canvas/dist'), path.join(dir, 'packages/canvas/dist'), { recursive: true });

  await appendFile(path.join(dir, 'packages/mcp/dist/guide.md'), `\n<!-- TAG:${tag} -->\n`, 'utf8');
  await appendFile(path.join(dir, 'packages/canvas/dist/workspace.js'), `\n/* TAG:${tag} */\n`, 'utf8');
  const manifestPath = path.join(dir, 'packages/mcp/dist/runtime-manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.version = tag;
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}

async function runMcpReaderOnce(runtimeDir, projectDir, miyooHome) {
  const entryPath = path.join(runtimeDir, 'mcp-stdio.mjs');
  const resolvedEntry = await realpath(entryPath);
  const releaseDir = path.dirname(resolvedEntry);
  const child = spawn(process.execPath, [resolvedEntry, '--project', projectDir, '--server', 'http://miyoo.localhost:49991'], {
    env: { ...process.env, MIYOO_HOME: miyooHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });

  const responses = [];
  const rl = createInterface({ input: child.stdout });
  rl.on('line', line => {
    responses.push(JSON.parse(line));
  });

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'miyoo_guide', arguments: {} } }) + '\n');
  child.stdin.end();

  const [code] = await once(child, 'exit');
  rl.close();
  assert.equal(code, 0, `读者进程异常退出(${code}): ${stderr}`);
  assert.equal(responses.length, 2, '读者应收到 initialize 与 miyoo_guide 两次响应');

  const guideText = responses[1].result.content[0].text;
  const tagMatch = /<!-- TAG:(v\d+) -->/.exec(guideText);
  assert.ok(tagMatch, 'guide.md 必须带有完整版本标记');
  const tag = tagMatch[1];

  // 同一个发布快照里的 version.json、workspace.js、schema 必须全部存在且版本一致。
  const [verJson, wsJs, schemaJson] = await Promise.all([
    readFile(path.join(releaseDir, 'version.json'), 'utf8').then(JSON.parse),
    readFile(path.join(releaseDir, 'canvas-dist/workspace.js'), 'utf8'),
    readFile(path.join(releaseDir, 'schema/canvas.schema.json'), 'utf8').then(JSON.parse),
  ]);
  assert.equal(verJson.version, tag, 'version.json 必须与 guide.md 属于同一完整版本');
  assert.match(wsJs, new RegExp(`/\\* TAG:${tag} \\*/`), 'workspace.js 必须与 guide.md 属于同一完整版本');
  assert.equal(schemaJson.$id, 'urn:miyoo:schema:v0:canvas');
  return tag;
}

test('[持久化] ensureRuntimeDropped 原子升级、连续读者零残缺、失败回退与中断自愈', { timeout: 30000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-runtime-atomic-'));
  const miyooHome = path.join(tmp, 'miyoo-home');
  const projectDir = path.join(tmp, 'proj');
  const pluginV1 = path.join(tmp, 'plugin-v1');
  const pluginV2 = path.join(tmp, 'plugin-v2');
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  t.after(async () => {
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  await mkdir(projectDir, { recursive: true });
  await createTaggedPluginRoot(pluginV1, 'v1');
  await createTaggedPluginRoot(pluginV2, 'v2');

  // 1) 首次落盘 v1，并验证若缺少关键文件（如 workspace.js）升级必须失败且保留完整旧运行时。
  const first = await ensureRuntimeDropped(pluginV1);
  assert.equal(first.updated, true);
  assert.equal(first.version, 'v1');
  const runtimeDir = first.runtime;

  const pluginBroken = path.join(tmp, 'plugin-broken');
  await createTaggedPluginRoot(pluginBroken, 'v3');
  await unlink(path.join(pluginBroken, 'packages/canvas/dist/workspace.js'));
  await assert.rejects(ensureRuntimeDropped(pluginBroken), /workspace\.js/);
  assert.equal(await runMcpReaderOnce(runtimeDir, projectDir, miyooHome), 'v1');

  // 2) 并发读者循环不断拉起 mcp-stdio.mjs，同时反复触发 v1 <-> v2 升级。
  let stopUpgrading = false;
  const seenVersions = new Set();
  const upgrader = (async () => {
    for (let round = 0; round < 12 && !stopUpgrading; round++) {
      const targetRoot = round % 2 === 0 ? pluginV2 : pluginV1;
      await ensureRuntimeDropped(targetRoot);
    }
  })();

  const readerLoop = (async () => {
    for (let i = 0; i < 16; i++) {
      const tag = await runMcpReaderOnce(runtimeDir, projectDir, miyooHome);
      seenVersions.add(tag);
    }
  })();

  await Promise.all([upgrader, readerLoop]);
  stopUpgrading = true;
  assert.ok(seenVersions.has('v1') || seenVersions.has('v2'));

  // 3) B1 保留策略：保留当前 + 最近 3 个 release，仅删除「不是当前 + 不在最近 3 个内 + 超过 24 小时」的旧目录。
  const releasesDir = path.join(runtimeDir, 'releases');
  await rm(releasesDir, { recursive: true, force: true });
  await mkdir(releasesDir, { recursive: true });
  const pluginV3 = path.join(tmp, 'plugin-v3');
  const pluginV4 = path.join(tmp, 'plugin-v4');
  const pluginV5 = path.join(tmp, 'plugin-v5');
  await Promise.all([
    createTaggedPluginRoot(pluginV3, 'v3'),
    createTaggedPluginRoot(pluginV4, 'v4'),
    createTaggedPluginRoot(pluginV5, 'v5'),
  ]);
  await ensureRuntimeDropped(pluginV1);
  await ensureRuntimeDropped(pluginV2);
  await ensureRuntimeDropped(pluginV3);
  await ensureRuntimeDropped(pluginV4);

  const nowSec = Date.now() / 1000;
  const oldTime = new Date((nowSec - 25 * 3600) * 1000);
  const recentOldEnoughTime = new Date((nowSec - 1 * 3600) * 1000);
  const relList = (await readdir(releasesDir)).sort();
  const v1Rel = relList.find(name => name.startsWith('v1-'));
  const v2Rel = relList.find(name => name.startsWith('v2-'));
  assert.ok(v1Rel && v2Rel);
  await utimes(path.join(releasesDir, v1Rel), oldTime, oldTime);
  await utimes(path.join(releasesDir, v2Rel), recentOldEnoughTime, recentOldEnoughTime);

  await ensureRuntimeDropped(pluginV5);
  const remainingReleases = await readdir(releasesDir);
  assert.equal(remainingReleases.includes(v1Rel), false, '不是当前、不在最近 3 个内且超过 24 小时的旧 release 应被清理');
  assert.equal(remainingReleases.includes(v2Rel), true, '未满 24 小时的旧 release 即使不在最近 3 个内也不得删除');
  assert.ok(remainingReleases.length >= 4, '最近 3 个与当前 release 应全部保留');
  assert.equal(JSON.parse(await readFile(path.join(runtimeDir, 'version.json'), 'utf8')).version, 'v5');

  // 4) J7: 等待 .staging-* 目录实际出现后再发送 SIGKILL，旧运行时完好且下次启动自愈。
  const pluginSlow = path.join(tmp, 'plugin-slow');
  await createTaggedPluginRoot(pluginSlow, 'v6');
  const extraDir = path.join(pluginSlow, 'packages/canvas/dist/extra');
  await mkdir(extraDir, { recursive: true });
  await Promise.all(
    Array.from({ length: 300 }, (_, idx) => writeFile(path.join(extraDir, `chunk-${idx}.txt`), `chunk-${idx}\n`)),
  );

  let killerChild = null;
  t.after(() => {
    try { killerChild?.kill('SIGKILL'); } catch {}
  });
  killerChild = spawn(process.execPath, [
    '--input-type=module',
    '-e',
    `import { ensureRuntimeDropped } from ${JSON.stringify(workerMainPath)}; await ensureRuntimeDropped(${JSON.stringify(pluginSlow)});`,
  ], {
    env: { ...process.env, MIYOO_HOME: miyooHome },
    stdio: 'ignore',
  });

  let observedStaging = null;
  const waitDeadline = Date.now() + 8000;
  while (Date.now() < waitDeadline) {
    const names = await readdir(runtimeDir).catch(() => []);
    observedStaging = names.find(name => name.startsWith(`.staging-${killerChild.pid}-`)) ?? null;
    if (observedStaging) break;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.ok(observedStaging, '必须等到真实 .staging-* 目录出现后再触发 SIGKILL');
  killerChild.kill('SIGKILL');
  const [, killSignal] = await once(killerChild, 'exit');
  assert.equal(killSignal, 'SIGKILL');

  // J5: 验证带点与不带点临时名都能准确提取 ownerPid（且不把时间戳当 ownerPid）。
  assert.equal(parseTempRuntimeOwnerPid('.staging-12345-1733875000000-abc123'), 12345);
  assert.equal(parseTempRuntimeOwnerPid('staging-12345-1733875000000-abc123'), 12345);
  assert.equal(parseTempRuntimeOwnerPid('.current.tmp-12345-1733875000000-abc123'), 12345);
  assert.equal(parseTempRuntimeOwnerPid('current.tmp-12345-1733875000000-abc123'), 12345);
  assert.equal(parseTempRuntimeOwnerPid('.link.tmp-mcp-stdio.mjs-12345-1733875000000-abc123'), 12345);
  assert.equal(parseTempRuntimeOwnerPid('link.tmp-mcp-stdio.mjs-12345-1733875000000-abc123'), 12345);
  assert.equal(parseTempRuntimeOwnerPid('.link.tmp-canvas-dist-12345-1733875000000-abc123'), 12345);
  assert.equal(parseTempRuntimeOwnerPid('link.tmp-guide.md-999999-crashed'), 999999);

  const aliveTempName = `.link.tmp-mcp-stdio.mjs-${process.pid}-${Date.now()}-alive1`;
  const deadTempNames = [
    'staging-999999-crashed',
    '.link.tmp-mcp-stdio.mjs-999999-1733875000000-dead01',
    'link.tmp-guide.md-999999-1733875000000-dead02',
    'current.tmp-999999-1733875000000-dead03',
  ];
  await Promise.all([
    mkdir(path.join(runtimeDir, aliveTempName), { recursive: true }),
    ...deadTempNames.map(name => mkdir(path.join(runtimeDir, name), { recursive: true })),
  ]);

  // 中断后读取，仍保持完整 v5（因未完成 rename 与 version 切换）。
  assert.equal(await runMcpReaderOnce(runtimeDir, projectDir, miyooHome), 'v5');

  // 下次升级自愈到 v2，清理真实中断残留与死进程临时目录，同时保留存活进程的新鲜临时目录。
  await ensureRuntimeDropped(pluginV2);
  assert.equal(await runMcpReaderOnce(runtimeDir, projectDir, miyooHome), 'v2');
  const topNames = await readdir(runtimeDir);
  assert.equal(topNames.includes(observedStaging), false, '强杀留下的真实 staging 目录应被清理');
  for (const deadName of deadTempNames) {
    assert.equal(topNames.includes(deadName), false, `死进程临时目录 ${deadName} 应被清理`);
  }
  assert.equal(topNames.includes(aliveTempName), true, '存活 ownerPid 的新鲜临时目录不得把时间戳当 PID 误删');
  assert.equal((await lstat(path.join(runtimeDir, 'current'))).isSymbolicLink(), true);
});

test('[持久化] 长驻读者跨升级：先落盘 A 起长驻 MCP 读 guide，再升级到 B，同一会话调用 miyoo_guide 与 miyoo_init_project 仍成功', { timeout: 30000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-runtime-longlived-'));
  const miyooHome = path.join(tmp, 'miyoo-home');
  const projectDir = path.join(tmp, 'proj');
  const pluginA = path.join(tmp, 'plugin-a');
  const pluginB = path.join(tmp, 'plugin-b');
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  const port = await getFreePort();
  const origin = `http://miyoo.localhost:${port}`;
  let child = null;

  t.after(async () => {
    try { child?.kill('SIGKILL'); } catch {}
    await stopRunningServer({ origin, port }).catch(() => {});
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  await mkdir(projectDir, { recursive: true });
  await createTaggedPluginRoot(pluginA, 'v1');
  await createTaggedPluginRoot(pluginB, 'v2');

  const first = await ensureRuntimeDropped(pluginA);
  assert.equal(first.version, 'v1');

  const entryPath = await realpath(path.join(first.runtime, 'mcp-stdio.mjs'));
  child = spawn(process.execPath, [entryPath, '--project', projectDir, '--server', origin], {
    env: { ...process.env, MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });

  const waiters = new Map();
  const rl = createInterface({ input: child.stdout });
  rl.on('line', line => {
    const msg = JSON.parse(line);
    const resolve = waiters.get(msg.id);
    if (resolve) {
      waiters.delete(msg.id);
      resolve(msg);
    }
  });

  let nextId = 1;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      waiters.delete(id);
      reject(new Error(`MCP 请求超时(${method}): ${stderr}`));
    }, 8000);
    waiters.set(id, msg => {
      clearTimeout(timer);
      resolve(msg);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  const initRes = await rpc('initialize', { protocolVersion: '2025-11-25' });
  assert.ok(initRes.result?.protocolVersion);

  const guideBefore = await rpc('tools/call', { name: 'miyoo_guide', arguments: {} });
  assert.notEqual(guideBefore.result?.isError, true);
  assert.match(guideBefore.result.content[0].text, /<!-- TAG:v1 -->/);

  // 故意等待超过 1500ms（若退回 1.5 秒宽限清理，升级到 B 时会把 A 目录删掉）。
  await new Promise(resolve => setTimeout(resolve, 1600));

  const upgraded = await ensureRuntimeDropped(pluginB);
  assert.equal(upgraded.updated, true);
  assert.equal(upgraded.version, 'v2');
  assert.equal(JSON.parse(await readFile(path.join(first.runtime, 'version.json'), 'utf8')).version, 'v2');

  // 同一长驻 MCP 会话仍绑在旧 release A 目录内，再次调用 miyoo_guide 与 miyoo_init_project 必须成功。
  const guideAfter = await rpc('tools/call', { name: 'miyoo_guide', arguments: {} });
  assert.notEqual(guideAfter.result?.isError, true, `升级后 miyoo_guide 失败: ${JSON.stringify(guideAfter)}`);
  assert.match(guideAfter.result.content[0].text, /<!-- TAG:v1 -->/);

  const initProjAfter = await rpc('tools/call', {
    name: 'miyoo_init_project',
    arguments: { serviceOrigin: 'http://127.0.0.1:5173', startServer: true },
  });
  assert.notEqual(initProjAfter.result?.isError, true, `升级后 miyoo_init_project 失败: ${JSON.stringify(initProjAfter)}`);
  const initPayload = JSON.parse(initProjAfter.result.content[0].text);
  assert.equal(initPayload.server?.origin, origin);
  assert.equal(initPayload.created.canvas, true);

  child.stdin.end();
  const [exitCode] = await once(child, 'exit');
  rl.close();
  assert.equal(exitCode, 0, stderr);
});

test('[持久化] local-main 同版本运行时被外部不同 chunk 哈希的常规插件跳过保护', { timeout: 30000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-runtime-local-main-'));
  const miyooHome = path.join(tmp, 'miyoo-home');
  const localMainPlugin = path.join(tmp, 'plugin-local-main');
  const externalPlugin = path.join(tmp, 'plugin-external');
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  t.after(async () => {
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  await createTaggedPluginRoot(localMainPlugin, '0.17.0');
  await createTaggedPluginRoot(externalPlugin, '0.17.0');
  // 模拟外部已安装插件拥有不同的私有 chunk 哈希文件
  await writeFile(path.join(externalPlugin, 'packages/canvas/dist/chunk-old-hash.js'), 'export const oldChunk = true;\n', 'utf8');

  const synced = await ensureRuntimeDropped(localMainPlugin, {
    version: '0.17.0',
    force: true,
    source: 'local-main',
    commit: 'bd9a559a',
  });
  assert.equal(synced.updated, true);

  const externalAttempt = await ensureRuntimeDropped(externalPlugin, {
    version: '0.17.0',
  });
  assert.equal(externalAttempt.updated, false);
  assert.equal(externalAttempt.version, '0.17.0');
  assert.equal(externalAttempt.skippedReason, 'local-main-protected');

  const versionAfter = JSON.parse(await readFile(path.join(synced.runtime, 'version.json'), 'utf8'));
  assert.equal(versionAfter.source, 'local-main');
  assert.equal(versionAfter.commit, 'bd9a559a');
});
