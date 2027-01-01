import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { canvasOriginFor } from '../../server/src/domains/kernel/control.mjs';
import { lockFilePath, profileDirFor, projectIdFor, runtimeDir } from '../../server/src/domains/kernel/project-location.mjs';
import { start } from '../../server/src/server.mjs';
import { extractCallProject, targetKeyOf } from '../src/project-routing.mjs';
import {
  isBroadSystemOrHomeDir,
  parseFileUriToDir,
  resolveMcpServerTarget,
  serve,
} from '../src/server.mjs';

function createInteractiveRpcClient(input, output, { onServerRequest } = {}) {
  let buffer = '';
  const pending = new Map();
  const receivedServerRequests = [];

  output.on('data', chunk => {
    buffer += chunk.toString('utf8');
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method && msg.id !== undefined) {
        receivedServerRequests.push(msg);
        Promise.resolve(onServerRequest ? onServerRequest(msg) : { result: {} })
          .then(reply => {
            if (reply?.error) {
              input.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: reply.error }) + '\n');
            } else {
              input.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: reply?.result ?? {} }) + '\n');
            }
          })
          .catch(err => {
            input.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } }) + '\n');
          });
        continue;
      }
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        waiter(msg);
      }
    }
  });

  let nextId = 1;
  return {
    receivedServerRequests,
    request(method, params) {
      const id = nextId++;
      return new Promise(resolve => {
        pending.set(id, resolve);
        input.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }) + '\n');
      });
    },
    notify(method, params) {
      input.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }) + '\n');
    },
  };
}

function parseToolText(res) {
  const text = res?.result?.content?.[0]?.text ?? '';
  return res?.result?.isError ? { isError: true, text } : { isError: false, text, json: text.startsWith('{') ? JSON.parse(text) : null };
}

test('[MCP][隔离] resolveMcpServerTarget：宽泛目录与家目录禁止误命中 47632，仓根含边界标志正常命中（#185）', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-broad-'));
  t.after(async () => { await rm(temp, { recursive: true, force: true }); });

  const homeDir = path.join(temp, 'user-home');
  const devHomeDir = path.join(homeDir, '.miyoo-dev');
  const workspaceParent = path.join(homeDir, 'Documents', 'code');
  const demoProject = path.join(workspaceParent, 'miyoo-demo');
  const demoProfile = path.join(temp, 'demo-profile');
  const repoWithGit = path.join(workspaceParent, 'repo-git');
  const repoWithGitSub = path.join(repoWithGit, '.demo', 'project');
  const repoWithPkg = path.join(workspaceParent, 'repo-pkg');
  const repoWithPkgSub = path.join(repoWithPkg, '.demo', 'project');

  await mkdir(demoProject, { recursive: true });
  await mkdir(demoProfile, { recursive: true });
  await mkdir(path.join(repoWithGit, '.git'), { recursive: true });
  await mkdir(repoWithGitSub, { recursive: true });
  await mkdir(repoWithPkgSub, { recursive: true });
  await writeFile(path.join(repoWithPkg, 'package.json'), '{"name":"repo-pkg"}\n');

  const devPort = 48632;
  const installedPort = 48631;
  await mkdir(runtimeDir(devHomeDir), { recursive: true });
  await writeFile(lockFilePath(devPort, devHomeDir), JSON.stringify({ port: devPort, pid: process.pid }));

  const demoReal = await realpath(demoProject);
  const gitSubReal = await realpath(repoWithGitSub);
  const pkgSubReal = await realpath(repoWithPkgSub);

  const mockStatusFor = targetProjectReal => async origin => (
    origin === canvasOriginFor(devPort)
      ? {
          ok: true,
          port: devPort,
          projectDir: targetProjectReal,
          profileDir: demoProfile,
          projects: [{ projectDir: targetProjectReal, profileDir: demoProfile }],
        }
      : null
  );

  // 1) 家目录、根目录、家目录祖先、系统临时目录、无项目边界的普通父目录一律禁止误命中 47632
  for (const broadDir of [homeDir, '/', path.dirname(homeDir), tmpdir(), workspaceParent]) {
    const resolved = await resolveMcpServerTarget({
      project: broadDir,
      homeDir,
      devPort,
      installedPort,
      fetchStatus: mockStatusFor(demoReal),
    });
    assert.equal(resolved.reason, 'default-installed', `目录 ${broadDir} 不应误命中 47632`);
    assert.equal(resolved.isDevPreview, false);
    assert.equal(resolved.server, canvasOriginFor(installedPort));
  }

  // 2) 含 .git 的仓根与含 package.json 的仓根仍可正常命中其托管子项目
  const gitRootResolved = await resolveMcpServerTarget({
    project: repoWithGit,
    homeDir,
    devPort,
    installedPort,
    fetchStatus: mockStatusFor(gitSubReal),
  });
  assert.equal(gitRootResolved.reason, 'dev-preview-lock');
  assert.equal(await realpath(gitRootResolved.project), gitSubReal);

  const pkgRootResolved = await resolveMcpServerTarget({
    project: repoWithPkg,
    homeDir,
    devPort,
    installedPort,
    fetchStatus: mockStatusFor(pkgSubReal),
  });
  assert.equal(pkgRootResolved.reason, 'dev-preview-lock');
  assert.equal(await realpath(pkgRootResolved.project), pkgSubReal);

  // 3) 即使家目录意外存在 .git，isBroadSystemOrHomeDir 仍优先拦截
  await mkdir(path.join(homeDir, '.git'), { recursive: true });
  assert.equal(await isBroadSystemOrHomeDir(homeDir, homeDir), true);
  const homeWithGit = await resolveMcpServerTarget({
    project: homeDir,
    homeDir,
    devPort,
    installedPort,
    fetchStatus: mockStatusFor(demoReal),
  });
  assert.equal(homeWithGit.reason, 'default-installed');
});

test('[MCP] parseFileUriToDir：安全解析本地 file URI 并拒绝非本地与非法输入（#185）', () => {
  assert.equal(parseFileUriToDir('file:///tmp/my%20project/%E7%94%BB%E5%B8%83'), path.resolve('/tmp/my project/画布'));
  assert.equal(parseFileUriToDir('file://localhost/tmp/demo'), path.resolve('/tmp/demo'));
  assert.equal(parseFileUriToDir('file://remote-host/tmp/demo'), null);
  assert.equal(parseFileUriToDir('https://example.com/demo'), null);
  assert.equal(parseFileUriToDir('not-a-uri'), null);
  assert.equal(parseFileUriToDir('file:///tmp/bad%00dir'), null);
});

test('[MCP][隔离] 共享进程在家目录无 roots 无 project 时：miyoo_status 友好提示且写工具拒绝连错项目（#185）', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-home-guard-'));
  t.after(async () => { await rm(temp, { recursive: true, force: true }); });

  const homeDir = path.join(temp, 'user-home');
  await mkdir(homeDir, { recursive: true });

  const input = new PassThrough();
  const output = new PassThrough();
  const instance = serve({
    input,
    output,
    explicitProject: null,
    fallbackProject: homeDir,
    homeDir,
    dynamicTarget: true,
    targetResolverOptions: {
      homeDir,
      devPort: 48632,
      installedPort: 48631,
      readLockFile: async () => null,
    },
  });
  t.after(() => instance.close());

  const client = createInteractiveRpcClient(input, output);
  const initRes = await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
  assert.match(initRes.result.instructions, /project/);

  // tools/list：项目类工具暴露可选 project，miyoo_guide 不含 project
  const listRes = await client.request('tools/list');
  const statusSpec = listRes.result.tools.find(item => item.name === 'miyoo_status');
  const upsertSpec = listRes.result.tools.find(item => item.name === 'miyoo_upsert_board');
  const guideSpec = listRes.result.tools.find(item => item.name === 'miyoo_guide');
  assert.ok(statusSpec.inputSchema.properties.project);
  assert.ok(upsertSpec.inputSchema.properties.project);
  assert.equal(guideSpec.inputSchema.properties.project, undefined);

  // miyoo_guide 仍正常返回说明书
  const guideRes = parseToolText(await client.request('tools/call', { name: 'miyoo_guide', arguments: {} }));
  assert.equal(guideRes.isError, false);
  assert.match(guideRes.text, /project/);

  // miyoo_status 给出结构化友好提示，绝不连向无关项目
  const statusRes = parseToolText(await client.request('tools/call', { name: 'miyoo_status', arguments: {} }));
  assert.equal(statusRes.isError, false);
  assert.equal(statusRes.json.ok, false);
  assert.equal(statusRes.json.needsProject, true);
  assert.equal(statusRes.json.code, 'PROJECT_NOT_SPECIFIED');
  assert.match(statusRes.json.message, /project/);

  // 写类工具明确报错引导传入 project
  const writeRes = parseToolText(await client.request('tools/call', {
    name: 'miyoo_upsert_board',
    arguments: { boardId: 'home-test', title: '不应写入' },
  }));
  assert.equal(writeRes.isError, true);
  assert.match(writeRes.text, /project/);
});

test('[MCP][隔离] 共享进程支持 roots/list 与 roots/list_changed 动态切换项目（#185）', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-roots-'));
  const oldHome = process.env.MIYOO_HOME;
  const miyooHome = path.join(temp, 'miyoo-home');
  const homeDir = path.join(temp, 'user-home');
  const projA = path.join(homeDir, 'code', 'proj-a');
  const projB = path.join(homeDir, 'code', 'proj-b');
  const projUninit = path.join(homeDir, 'code', 'proj-empty');

  await mkdir(homeDir, { recursive: true });
  await mkdir(projUninit, { recursive: true });
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), projA, { recursive: true });
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), projB, { recursive: true });

  process.env.MIYOO_HOME = miyooHome;
  const app = await start({ project: projA, port: 0, lock: true, miyooHome });
  const installedPort = Number(new URL(app.origin).port);
  t.after(async () => {
    await app.close();
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await rm(temp, { recursive: true, force: true });
  });

  let currentRoots = [{ uri: `file://${projA}`, name: 'proj-a' }];
  const input = new PassThrough();
  const output = new PassThrough();
  const instance = serve({
    input,
    output,
    explicitProject: null,
    fallbackProject: homeDir,
    homeDir,
    miyooHome,
    dynamicTarget: true,
    targetResolverOptions: {
      homeDir,
      devPort: 48632,
      installedPort,
      readLockFile: async () => null,
    },
  });
  t.after(() => instance.close());

  const client = createInteractiveRpcClient(input, output, {
    onServerRequest(req) {
      if (req.method === 'roots/list') {
        return { result: { roots: currentRoots } };
      }
      return { result: {} };
    },
  });

  await client.request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: { roots: { listChanged: true } },
    clientInfo: { name: 'test-client', version: '1.0.0' },
  });
  client.notify('notifications/initialized');

  // 1) 初始 root 为 projA -> 写入 projA
  const upA = parseToolText(await client.request('tools/call', {
    name: 'miyoo_upsert_board',
    arguments: { boardId: 'root-a-board', title: '来自 Root A' },
  }));
  assert.equal(upA.isError, false);
  const canvasA1 = JSON.parse(await readFile(path.join(projA, 'canvas', 'canvas.json'), 'utf8'));
  assert.ok(canvasA1.scenes.some(s => s.id === 'root-a-board'));

  // 2) 切换 root 到 projB 并发送 notifications/roots/list_changed -> 写入 projB，不污染 projA
  currentRoots = [{ uri: `file://${projB}`, name: 'proj-b' }];
  client.notify('notifications/roots/list_changed');
  const upB = parseToolText(await client.request('tools/call', {
    name: 'miyoo_upsert_board',
    arguments: { boardId: 'root-b-board', title: '来自 Root B' },
  }));
  assert.equal(upB.isError, false);
  const canvasB1 = JSON.parse(await readFile(path.join(projB, 'canvas', 'canvas.json'), 'utf8'));
  const canvasA2 = JSON.parse(await readFile(path.join(projA, 'canvas', 'canvas.json'), 'utf8'));
  assert.ok(canvasB1.scenes.some(s => s.id === 'root-b-board'));
  assert.ok(!canvasA2.scenes.some(s => s.id === 'root-b-board'));

  // 3) 多 root 中仅 projB 已初始化 -> 自动唯一命中 projB
  currentRoots = [
    { uri: `file://${projUninit}`, name: 'proj-empty' },
    { uri: `file://${projB}`, name: 'proj-b' },
  ];
  client.notify('notifications/roots/list_changed');
  const stUnique = parseToolText(await client.request('tools/call', { name: 'miyoo_status', arguments: {} }));
  assert.equal(stUnique.isError, false);
  assert.equal(await realpath(stUnique.json.project.root), await realpath(projB));

  // 4) 多 root 均已初始化 -> 不盲猜，提示传入 project
  currentRoots = [
    { uri: `file://${projA}`, name: 'proj-a' },
    { uri: `file://${projB}`, name: 'proj-b' },
  ];
  client.notify('notifications/roots/list_changed');
  const stAmbiguous = parseToolText(await client.request('tools/call', { name: 'miyoo_status', arguments: {} }));
  assert.equal(stAmbiguous.isError, false);
  assert.equal(stAmbiguous.json.code, 'PROJECT_NOT_SPECIFIED');
  assert.equal(stAmbiguous.json.candidates.length, 2);
});

test('[MCP][隔离] 单共享进程内按 project 参数分别路由到 47631 与 47632 且 profileDir 互不串台（#185）', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-dual-route-'));
  const oldHome = process.env.MIYOO_HOME;
  const homeDir = path.join(temp, 'user-home');
  const installedHome = path.join(homeDir, '.miyoo');
  const devHomeDir = path.join(homeDir, '.miyoo-dev');
  const shopProject = path.join(homeDir, 'code', 'shop265');
  const demoProject = path.join(homeDir, 'code', 'miyoo-demo');
  const demoProfile = path.join(temp, 'custom-demo-profile');

  await mkdir(homeDir, { recursive: true });
  await mkdir(demoProfile, { recursive: true });
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), shopProject, { recursive: true });
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), demoProject, { recursive: true });

  // 启动模拟安装版服务（47631 角色）托管 shop265
  process.env.MIYOO_HOME = installedHome;
  const installedApp = await start({ project: shopProject, port: 0, lock: true, miyooHome: installedHome });
  const installedPort = Number(new URL(installedApp.origin).port);

  // 启动模拟开发预览服务（47632 角色）托管 miyoo-demo 与独立 profileDir
  process.env.MIYOO_HOME = devHomeDir;
  const devApp = await start({ project: demoProject, profile: demoProfile, port: 0, lock: true, miyooHome: devHomeDir });
  const devPort = Number(new URL(devApp.origin).port);

  await mkdir(runtimeDir(devHomeDir), { recursive: true });
  await writeFile(lockFilePath(devPort, devHomeDir), JSON.stringify({ port: devPort, pid: process.pid, token: devApp.controlToken }));

  // 为 shop265 准备独立 profile.json，验证 profileDir 隔离
  const shopRootReal = await realpath(shopProject);
  const demoRootReal = await realpath(demoProject);
  const shopProfileDir = profileDirFor(projectIdFor(shopRootReal), installedHome);
  await mkdir(shopProfileDir, { recursive: true });
  await writeFile(path.join(shopProfileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectIdFor(shopRootReal),
    slug: 'shop265',
    name: 'Shop265',
    codeRoot: shopRootReal,
    services: [{ id: 'web', origin: 'http://127.0.0.1:5173' }],
  }));

  // 重置 MIYOO_HOME 到 installedHome，模拟真实环境（无隔离环境变量但有 ~/.miyoo-dev 锁）
  process.env.MIYOO_HOME = installedHome;

  t.after(async () => {
    await installedApp.close();
    await devApp.close();
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await rm(temp, { recursive: true, force: true });
  });

  const input = new PassThrough();
  const output = new PassThrough();
  const instance = serve({
    input,
    output,
    explicitProject: null,
    fallbackProject: homeDir,
    homeDir,
    agentId: 'shared-agent-1',
    sessionId: 'shared-sess-1',
    dynamicTarget: true,
    targetResolverOptions: {
      homeDir,
      devPort,
      installedPort,
    },
  });
  t.after(() => instance.close());

  const client = createInteractiveRpcClient(input, output);
  await client.request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'orca-shared', version: '1.0.0' },
  });

  // 1) 调用 shop265 -> 路由到 installedPort（非 devPort）
  const stShop = parseToolText(await client.request('tools/call', {
    name: 'miyoo_status',
    arguments: { project: shopProject },
  }));
  assert.equal(stShop.isError, false);
  assert.equal(stShop.json.server.running, true);
  assert.equal(stShop.json.server.port, installedPort);
  assert.equal(stShop.json.server.matchesCurrentProject, true);
  assert.equal(await realpath(stShop.json.project.root), shopRootReal);
  assert.equal(stShop.json.files.profileExists, true);

  // 2) 同一进程调用 miyoo-demo -> 动态路由到 devPort 与 demoProfile
  const stDemo = parseToolText(await client.request('tools/call', {
    name: 'miyoo_status',
    arguments: { project: demoProject },
  }));
  assert.equal(stDemo.isError, false);
  assert.equal(stDemo.json.server.running, true);
  assert.equal(stDemo.json.server.port, devPort);
  assert.equal(stDemo.json.server.matchesCurrentProject, true);
  assert.equal(await realpath(stDemo.json.project.root), demoRootReal);

  // 3) 同一进程交替写入画板，两个项目数据严格隔离
  const upShop = parseToolText(await client.request('tools/call', {
    name: 'miyoo_upsert_board',
    arguments: { project: shopProject, boardId: 'shop-board-1', title: '商城画板' },
  }));
  assert.equal(upShop.isError, false);

  const upDemo = parseToolText(await client.request('tools/call', {
    name: 'miyoo_upsert_board',
    arguments: { project: demoProject, boardId: 'demo-board-1', title: '演示画板' },
  }));
  assert.equal(upDemo.isError, false);

  const shopCanvas = JSON.parse(await readFile(path.join(shopProject, 'canvas', 'canvas.json'), 'utf8'));
  const demoCanvas = JSON.parse(await readFile(path.join(demoProject, 'canvas', 'canvas.json'), 'utf8'));
  assert.ok(shopCanvas.scenes.some(s => s.id === 'shop-board-1'));
  assert.ok(!shopCanvas.scenes.some(s => s.id === 'demo-board-1'));
  assert.ok(demoCanvas.scenes.some(s => s.id === 'demo-board-1'));
  assert.ok(!demoCanvas.scenes.some(s => s.id === 'shop-board-1'));

  // 4) 同一进程上报 presence 到各自项目，互不串台
  const presShop = parseToolText(await client.request('tools/call', {
    name: 'miyoo_set_presence',
    arguments: { project: shopProject, agentId: 'shared-agent-1', name: 'ShopWorker', boardId: 'shop-board-1', action: 'editing' },
  }));
  assert.equal(presShop.isError, false);

  const presDemo = parseToolText(await client.request('tools/call', {
    name: 'miyoo_set_presence',
    arguments: { project: demoProject, agentId: 'shared-agent-1', name: 'DemoWorker', boardId: 'demo-board-1', action: 'reviewing' },
  }));
  assert.equal(presDemo.isError, false);

  const shopSlug = stShop.json.project.slug;
  const demoSlug = stDemo.json.project.slug;
  const shopPresenceList = await fetch(`${installedApp.origin}/${encodeURIComponent(shopSlug)}/api/presence`).then(r => r.json());
  const demoPresenceList = await fetch(`${devApp.origin}/${encodeURIComponent(demoSlug)}/api/presence`).then(r => r.json());
  assert.ok(shopPresenceList.agents.some(a => a.name === 'ShopWorker' && a.boardId === 'shop-board-1'));
  assert.ok(!shopPresenceList.agents.some(a => a.name === 'DemoWorker'));
  assert.ok(demoPresenceList.agents.some(a => a.name === 'DemoWorker' && a.boardId === 'demo-board-1'));
  assert.ok(!demoPresenceList.agents.some(a => a.name === 'ShopWorker'));

  // 5) 非法 project 参数（相对路径或家目录）被明确拒绝
  const relErr = parseToolText(await client.request('tools/call', {
    name: 'miyoo_status',
    arguments: { project: 'relative/path' },
  }));
  assert.equal(relErr.isError, true);
  assert.match(relErr.text, /绝对路径/);

  const homeErr = parseToolText(await client.request('tools/call', {
    name: 'miyoo_status',
    arguments: { project: homeDir },
  }));
  assert.equal(homeErr.isError, true);
  assert.match(homeErr.text, /家目录|宽泛目录/);
});

const execFileAsync = promisify(execFile);

test('[MCP][隔离] 同仓经软链、子目录与 worktree 访问时复用同一租约与写队列且不报 403（#185）', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-equiv-path-'));
  const oldHome = process.env.MIYOO_HOME;
  const homeDir = path.join(temp, 'user-home');
  const miyooHome = path.join(homeDir, '.miyoo');
  const repoDir = path.join(homeDir, 'code', 'main-repo');
  const subDir = path.join(repoDir, 'packages', 'web');
  const linkDir = path.join(homeDir, 'code', 'main-repo-link');
  const wtDir = path.join(homeDir, 'code', 'main-repo-wt');

  await mkdir(homeDir, { recursive: true });
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), repoDir, { recursive: true });
  await mkdir(subDir, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main', repoDir]);
  await execFileAsync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  await execFileAsync('git', ['-C', repoDir, 'config', 'user.name', 'Test User']);
  await execFileAsync('git', ['-C', repoDir, 'add', '.']);
  await execFileAsync('git', ['-C', repoDir, 'commit', '-m', 'init']);
  await execFileAsync('git', ['-C', repoDir, 'worktree', 'add', '-b', 'wt-branch', wtDir]);
  await symlink(repoDir, linkDir);

  process.env.MIYOO_HOME = miyooHome;
  const app = await start({ project: repoDir, port: 0, lock: true, miyooHome });
  t.after(async () => {
    await app.close();
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await rm(temp, { recursive: true, force: true });
  });

  const repoRootReal = await realpath(repoDir);
  assert.equal(
    targetKeyOf({ project: linkDir, projectRoot: repoRootReal, server: app.origin, profile: undefined, miyooHomeDir: miyooHome }),
    targetKeyOf({ project: subDir, projectRoot: repoRootReal, server: app.origin, profile: undefined, miyooHomeDir: miyooHome }),
  );

  // 拦截 fetch 统计 /api/agents 令牌复用情况
  const originalFetch = globalThis.fetch;
  const agentPostTokens = [];
  globalThis.fetch = (url, init) => {
    if (String(url).includes('/api/agents') && init?.method === 'POST') {
      const headers = init.headers ?? {};
      agentPostTokens.push(headers['X-Miyoo-Agent-Token'] ?? null);
    }
    return originalFetch(url, init);
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const input = new PassThrough();
  const output = new PassThrough();
  const instance = serve({
    input,
    output,
    explicitProject: null,
    explicitServer: app.origin,
    fallbackProject: homeDir,
    homeDir,
    miyooHome,
    miyooHomeDir: miyooHome,
    agentId: 'equiv-agent-1',
    sessionId: 'equiv-sess-1',
    dynamicTarget: true,
    heartbeatMs: 60_000,
    targetResolverOptions: { homeDir, readLockFile: async () => null },
  });
  t.after(() => instance.close());

  const client = createInteractiveRpcClient(input, output);
  await client.request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'orca-equiv', version: '1.0.0' },
  });

  // 1) 通过主仓、软链、子目录、worktree 依次上报 presence：必须共用同一租约且均不报 403
  for (const [idx, projPath] of [repoDir, linkDir, subDir, wtDir].entries()) {
    const pres = parseToolText(await client.request('tools/call', {
      name: 'miyoo_set_presence',
      arguments: { project: projPath, agentId: 'equiv-agent-1', name: `Worker${idx}`, action: 'editing' },
    }));
    assert.equal(pres.isError, false, `${projPath} 不应报 403: ${pres.text}`);
  }
  assert.equal(agentPostTokens.length, 1, '等价路径应复用同一注册条目与租约，不得重复无令牌 POST /api/agents');

  // 2) isWorktree 展示按传入路径保留准确性
  const stMain = parseToolText(await client.request('tools/call', { name: 'miyoo_status', arguments: { project: repoDir } }));
  const stWt = parseToolText(await client.request('tools/call', { name: 'miyoo_status', arguments: { project: wtDir } }));
  assert.equal(stMain.json.project.isWorktree, false);
  assert.equal(stWt.json.project.isWorktree, true);

  // 3) 经软链/子目录/worktree 并发写入画板：复用同一写队列，全部落盘无丢失
  const writes = await Promise.all([
    client.request('tools/call', { name: 'miyoo_upsert_board', arguments: { project: repoDir, boardId: 'eq-main', title: '主仓' } }),
    client.request('tools/call', { name: 'miyoo_upsert_board', arguments: { project: linkDir, boardId: 'eq-link', title: '软链' } }),
    client.request('tools/call', { name: 'miyoo_upsert_board', arguments: { project: subDir, boardId: 'eq-sub', title: '子目录' } }),
    client.request('tools/call', { name: 'miyoo_upsert_board', arguments: { project: wtDir, boardId: 'eq-wt', title: '工作树' } }),
  ]);
  for (const res of writes) {
    assert.equal(parseToolText(res).isError, false);
  }
  const finalCanvas = JSON.parse(await readFile(path.join(repoDir, 'canvas', 'canvas.json'), 'utf8'));
  for (const id of ['eq-main', 'eq-link', 'eq-sub', 'eq-wt']) {
    assert.ok(finalCanvas.scenes.some(s => s.id === id), `缺少并发写入的画板 ${id}`);
  }
});

test('[MCP][隔离] extractCallProject：miyoo_init_project 未锁项目时绝对路径上限对齐到 1024（#185）', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-init-len-'));
  t.after(() => rm(temp, { recursive: true, force: true }));

  const homeDir = path.join(temp, 'user-home');
  await mkdir(homeDir, { recursive: true });
  // 构造真实存在的长度 > 260 且 <= 1024 的目录路径
  let deepDir = path.join(homeDir, 'workspace');
  while (deepDir.length < 280) {
    deepDir = path.join(deepDir, 'segment-' + 'x'.repeat(30));
  }
  await mkdir(deepDir, { recursive: true });
  assert.ok(deepDir.length > 260 && deepDir.length <= 1024);

  const extracted = await extractCallProject(
    'miyoo_init_project',
    { project: deepDir, startServer: false },
    { hasExplicitProject: false, homeDir },
  );
  assert.equal(extracted.callProject, path.resolve(deepDir));
  assert.equal(Object.hasOwn(extracted.forwardedArgs, 'project'), false);

  const tooLong = path.join(homeDir, 'a'.repeat(1025));
  const ignored = await extractCallProject(
    'miyoo_init_project',
    { project: tooLong, startServer: false },
    { hasExplicitProject: false, homeDir },
  );
  assert.equal(ignored.callProject, null);
  assert.equal(ignored.forwardedArgs.project, tooLong);
});

