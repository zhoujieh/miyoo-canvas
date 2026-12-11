import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ensureRuntimeDropped } from '../../../worker/main.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const workerMainPath = fileURLToPath(new URL('../../../worker/main.mjs', import.meta.url));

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
  const child = spawn(process.execPath, [resolvedEntry, '--project', projectDir, '--server', 'http://canvas.localhost:49991'], {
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

test('ensureRuntimeDropped 原子升级、连续读者零残缺、失败回退与中断自愈', { timeout: 30000 }, async t => {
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
      await ensureRuntimeDropped(targetRoot, { cleanupGraceMs: 1500 });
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

  // 3) 切换成功后清理旧版本（cleanupGraceMs: 0 验证旧 releases 清理干净）。
  await ensureRuntimeDropped(pluginV1, { cleanupGraceMs: 0 });
  await ensureRuntimeDropped(pluginV2, { cleanupGraceMs: 0 });
  const remainingReleases = await readdir(path.join(runtimeDir, 'releases'));
  assert.equal(remainingReleases.length, 1);
  assert.equal(JSON.parse(await readFile(path.join(runtimeDir, 'version.json'), 'utf8')).version, 'v2');

  // 4) 升级中途 kill 掉升级进程，旧运行时完好且下次启动自动清理残留并完成自愈。
  await ensureRuntimeDropped(pluginV1, { cleanupGraceMs: 0 });
  const killerChild = spawn(process.execPath, [
    '--input-type=module',
    '-e',
    `import { ensureRuntimeDropped } from ${JSON.stringify(workerMainPath)}; await ensureRuntimeDropped(${JSON.stringify(pluginV2)}, { cleanupGraceMs: 0 });`,
  ], {
    env: { ...process.env, MIYOO_HOME: miyooHome },
    stdio: 'ignore',
  });
  // 等待 staging 目录出现或迅速发送 SIGKILL 模拟中途强杀，同时再补一个遗留半残 staging 目录确保自愈清理覆盖两种时机。
  await new Promise(resolve => setTimeout(resolve, 15));
  killerChild.kill('SIGKILL');
  await once(killerChild, 'exit');
  await mkdir(path.join(runtimeDir, '.staging-999999-crashed'), { recursive: true });
  await writeFile(path.join(runtimeDir, '.staging-999999-crashed/partial.txt'), 'broken');

  // 中断后读取，或已是完整 v1 或已是完整 v2，绝不残缺。
  const afterKillTag = await runMcpReaderOnce(runtimeDir, projectDir, miyooHome);
  assert.ok(afterKillTag === 'v1' || afterKillTag === 'v2');

  // 下次启动自愈到 v2，且清理残余 staging 目录。
  await ensureRuntimeDropped(pluginV2, { cleanupGraceMs: 0 });
  assert.equal(await runMcpReaderOnce(runtimeDir, projectDir, miyooHome), 'v2');
  const topNames = await readdir(runtimeDir);
  assert.equal(topNames.some(name => name.startsWith('.staging-')), false, '残留 staging 目录应被自动清理');
  assert.equal((await lstat(path.join(runtimeDir, 'current'))).isSymbolicLink(), true);
});
