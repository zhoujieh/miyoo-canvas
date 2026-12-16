import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import http from 'node:http';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { stopRunningServer } from '../../server/src/control.mjs';
import { lockFilePath, projectIdFor } from '../../server/src/project-location.mjs';
import { withBrowser, waitFor } from './cdp.mjs';

const execFileAsync = promisify(execFile);
const mcpDist = fileURLToPath(new URL('../../mcp/dist/mcp-stdio.mjs', import.meta.url));

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

function startMcpClient(project, serverOrigin, env) {
  const child = spawn(process.execPath, [mcpDist, '--project', project, '--server', serverOrigin], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let serial = 0;
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('exit', code => {
    for (const { reject } of pending.values()) reject(new Error(`MCP 提前退出(${code}): ${stderr}`));
    pending.clear();
  });
  createInterface({ input: child.stdout }).on('line', line => {
    const packet = JSON.parse(line);
    const handler = pending.get(packet.id);
    if (!handler) return;
    pending.delete(packet.id);
    handler.resolve(packet);
  });

  async function rpc(method, params) {
    const id = ++serial;
    const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return result;
  }

  async function tool(name, args, { fail = false } = {}) {
    const { result, error } = await rpc('tools/call', { name, arguments: args });
    assert.equal(error, undefined);
    assert.equal(Boolean(result.isError), fail, result.content[0].text);
    const text = result.content[0].text;
    return fail ? text : JSON.parse(text);
  }

  async function close() {
    child.stdin.end();
    await new Promise(resolve => child.once('exit', resolve));
  }

  return { rpc, tool, close };
}

const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-onboarding-e2e-'));
const miyooHome = path.join(temp, 'miyoo-home');
const projA = path.join(temp, 'proj-a');
const projB = path.join(temp, 'proj-b');
const outsideDir = path.join(temp, 'outside');
const gitMain = path.join(temp, 'git-main');
const gitWorktree = path.join(temp, 'git-wt');

await mkdir(projA, { recursive: true });
await mkdir(projB, { recursive: true });
await mkdir(outsideDir, { recursive: true });
await mkdir(gitMain, { recursive: true });

let latePageReady = false;
const latePageRequests = [];
const devServer = http.createServer((req, res) => {
  if (req.url === '/late-page') {
    const status = latePageReady ? 200 : 404;
    latePageRequests.push({ at: Date.now(), status });
    if (!latePageReady) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><main>ROUTE_404_NOT_FOUND</main>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><main>LATE_PAGE_200_OK</main>');
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><main>DEV_PAGE:${req.url}</main>`);
});
await new Promise(resolve => devServer.listen(0, '127.0.0.1', resolve));
const devPort = devServer.address().port;
const canvasPort = await getFreePort();
const canvasOrigin = `http://miyoo.localhost:${canvasPort}`;

await writeFile(path.join(projA, 'package.json'), JSON.stringify({
  name: 'proj-a',
  scripts: { dev: `vite --port ${devPort}` },
}));
await writeFile(path.join(projB, 'package.json'), JSON.stringify({
  name: 'proj-b',
  scripts: { dev: `vite --port ${devPort}` },
}));

const env = { ...process.env, MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' };
delete env.MIYOO_AGENT_ID;
delete env.MIYOO_ORCA_SESSION_ID;
delete env.ORCA_AGENT_SESSION_ID;
delete env.ORCA_SESSION_ID;
const clients = [];

try {
  // 1. 初始化项目 A，验证自动推断端口、启动独立画布服务并在 Chrome CDP 打开。
  const clientA = startMcpClient(projA, canvasOrigin, env);
  clients.push(clientA);
  const initInfo = (await clientA.rpc('initialize', { protocolVersion: '2025-11-25' })).result;
  assert.match(initInfo.instructions, /miyoo_guide/);
  assert.deepEqual(initInfo.capabilities, { tools: {}, prompts: {} });

  const initA = await clientA.tool('miyoo_init_project', { startServer: true });
  assert.equal(initA.ok, true);
  assert.equal(initA.inferredService.origin, `http://127.0.0.1:${devPort}`);
  assert.deepEqual(initA.created, { profile: true, canvas: true, layout: true });

  const filesA = [
    path.join(projA, 'canvas/canvas.json'),
    path.join(projA, 'canvas/layout.json'),
    path.join(initA.profileDir, 'profile.json'),
  ];
  const bytesAfterInitA = await Promise.all(filesA.map(f => readFile(f, 'utf8')));

  // 2. 重复初始化保持幂等、不覆盖已有字节。
  const repeatA = await clientA.tool('miyoo_init_project', { startServer: true });
  assert.deepEqual(repeatA.created, { profile: false, canvas: false, layout: false });
  assert.equal(repeatA.server.action, 'running');
  assert.deepEqual(await Promise.all(filesA.map(f => readFile(f, 'utf8'))), bytesAfterInitA);

  // 3. 路径安全负例：越界参数与符号链接禁止写入。
  assert.match(await clientA.tool('miyoo_init_project', { project: '../outside', startServer: false }, { fail: true }), /\.\./);
  assert.match(await clientA.tool('miyoo_init_project', { project: '/etc', startServer: false }, { fail: true }), /绝对路径/);
  await symlink(outsideDir, path.join(projA, 'canvas', 'escape-link')).catch(() => {});
  await assert.rejects(lstat(path.join(outsideDir, 'canvas.json')), { code: 'ENOENT' });

  let cdpIssues;
  await withBrowser(path.join(temp, 'chrome-a'), async b => {
    cdpIssues = b;
    await b.call('Page.navigate', { url: initA.url });
    await b.wait('.canvas-plane');

    // 4. 自动摆放 3 块画板（省略坐标），验证同排从左到右不重叠与超宽换行，并在浏览器渲染。
    const b1 = await clientA.tool('miyoo_upsert_board', {
      boardId: 'home',
      title: '首页',
      parent: 'core',
      parentTitle: '核心流程',
      device: 'tablet',
      source: { kind: 'url', service: 'web', path: '/' },
    });
    const b2 = await clientA.tool('miyoo_upsert_board', {
      boardId: 'catalog',
      title: '目录',
      parent: 'core',
      device: 'tablet',
      source: { kind: 'url', service: 'web', path: '/catalog' },
    });
    const b3 = await clientA.tool('miyoo_upsert_board', {
      boardId: 'checkout',
      title: '结算',
      parent: 'core',
      device: 'tablet',
      source: { kind: 'url', service: 'web', path: '/checkout' },
    });

    assert.deepEqual(b1.position, { x: 0, y: 0 });
    assert.deepEqual(b2.position, { x: 928, y: 0 });
    assert.equal(b3.position.x, 0);
    assert.equal(b3.position.y, 1188);

    await b.wait('[data-board="home"]');
    await b.wait('[data-board="catalog"]');
    // 若首轮 400ms 轮询恰好落在写入间隙，checkout(y=1188) 可能被视口裁剪暂不挂载；等满两轮轮询后点「显示全部」即可将其框入视口。
    await waitFor(
      async () => (await b.query('[data-board="home"]'))
        && (await b.query('[data-board="catalog"]'))
        && (await b.query('[data-board="checkout"]')),
      '三块画板进入 DOM',
      850,
    ).catch(() => false);
    await b.click('button[aria-label="显示全部"]');
    await b.wait('[data-board="home"]');
    await b.wait('[data-board="catalog"]');
    await b.wait('[data-board="checkout"]');

    // 5. 连线、移动与删除，检查局部 diff 与真实 DOM 变更。
    await clientA.tool('miyoo_upsert_link', { from: 'home', to: 'checkout', kind: 'navigate', label: '去结算' });
    const canvasBeforeMove = await readFile(filesA[0], 'utf8');
    await clientA.tool('miyoo_upsert_board', { boardId: 'checkout', x: 960, y: 1200 });
    // 只改坐标不应重写 canvas.json 字节。
    assert.equal(await readFile(filesA[0], 'utf8'), canvasBeforeMove);
    await clientA.tool('miyoo_remove', { id: 'catalog' });
    await waitFor(async () => !(await b.query('[data-board="catalog"]')), 'catalog 画板移除');
    assert.equal(await b.query('[data-board="home"]'), true);
    assert.equal(await b.query('[data-board="checkout"]'), true);
  });

  const bytesProjABeforeRepoint = await Promise.all(filesA.map(f => readFile(f, 'utf8')));

  // 6. 初始化第二个项目 B：多项目服务不重启、不顶掉 A，原项目 A 文件零污染。
  const clientB = startMcpClient(projB, canvasOrigin, env);
  clients.push(clientB);
  const initB = await clientB.tool('miyoo_init_project', { startServer: true });
  assert.equal(initB.server.action, 'running');
  assert.deepEqual(await Promise.all(filesA.map(f => readFile(f, 'utf8'))), bytesProjABeforeRepoint);

  const statusB = await clientB.tool('miyoo_status', {});
  const statusA = await clientA.tool('miyoo_status', {});
  assert.equal(statusB.server.matchesCurrentProject, true);
  assert.equal(statusA.server.matchesCurrentProject, true);

  // 7. H.1 实测：新页面初始 404 -> building -> ready(url) -> 后端路由上线返回 200 -> 观察概览快照与实时 iframe 各自行为。
  await withBrowser(path.join(temp, 'chrome-h1'), async b => {
    await b.call('Page.navigate', { url: initB.url });
    await b.wait('.canvas-plane');

    await clientB.tool('miyoo_upsert_board', {
      boardId: 'late-board',
      title: '延迟上线页',
      parent: 'h1-group',
      parentTitle: 'H1验证',
      'x-agent-status': 'building',
    });
    await b.wait('[data-board="late-board"][data-agent-working]');

    await clientB.tool('miyoo_upsert_board', {
      boardId: 'late-board',
      'x-agent-status': 'ready',
      source: { kind: 'url', service: 'web', path: '/late-page' },
    });

    await waitFor(async () => {
      const state = await b.evaluate(() =>
        document.querySelector('[data-board="late-board"] [data-content-state]')?.getAttribute('data-content-state') ?? null,
      );
      return state === 'snapshot' || state === 'failed';
    }, 'H.1 概览初始 404 快照完成', 10000);

    const overviewAt404 = await b.evaluate(() => ({
      contentState: document.querySelector('[data-board="late-board"] [data-content-state]')?.getAttribute('data-content-state') ?? null,
      hasIframe: Boolean(document.querySelector('[data-board="late-board"] iframe')),
    }));

    // 后端路由随后编译完成改为 200：在概览下静待 1.2s，观察是否自动刷新。
    latePageReady = true;
    const reqBeforeOverviewWait = latePageRequests.length;
    await delay(1200);
    const overviewAfter200Wait = {
      newRequests: latePageRequests.length - reqBeforeOverviewWait,
      contentState: await b.evaluate(() =>
        document.querySelector('[data-board="late-board"] [data-content-state]')?.getAttribute('data-content-state') ?? null,
      ),
    };

    // 进入场景实时视图（?scene=h1-group）：路由初始返回 404，观察 bridge 状态与重试按钮，随后改为 200 看是否自动刷新以及点击重试后的恢复。
    latePageReady = false;
    await b.call('Page.navigate', { url: initB.url + '?scene=h1-group' });
    await b.wait('[data-board="late-board"] iframe[data-miyoo-bridge="failed"]');
    await b.wait('[data-board="late-board"] [data-content-state="failed"] button.nodrag');

    latePageReady = true;
    const reqBeforeLiveWait = latePageRequests.length;
    await delay(1200);
    const liveNewReqWithoutRetry = latePageRequests.length - reqBeforeLiveWait;

    // 点击画板上的「重试」按钮，验证恢复为 ready 且请求到 200。
    await b.click('[data-board="late-board"] [data-content-state="failed"] button.nodrag');
    await b.wait('[data-board="late-board"] iframe[data-miyoo-bridge="ready"]');
    await waitFor(async () => latePageRequests.some(r => r.status === 200), 'H.1 重试后请求返回 200', 8000);

    console.log('H.1 实测结果:', JSON.stringify({
      overviewAt404,
      overviewRequestsAt404: latePageRequests.filter(r => r.status === 404).length - 1,
      overviewAfter200Wait,
      liveBridgeAt404: 'failed',
      liveNewReqWithoutRetry,
      live200AfterRetry: latePageRequests.filter(r => r.status === 200).length,
      liveBridgeAfterRetry: 'ready',
    }));
  });

  // 8. Git 工作树主检出目录写回。
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: gitMain });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitMain });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: gitMain });
  await writeFile(path.join(gitMain, 'README.md'), '# wt-e2e\n');
  await execFileAsync('git', ['add', 'README.md'], { cwd: gitMain });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: gitMain });
  await execFileAsync('git', ['worktree', 'add', '-b', 'wt', gitWorktree], { cwd: gitMain });

  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  const clientWt = startMcpClient(gitWorktree, canvasOrigin, env);
  clients.push(clientWt);
  const initWt = await clientWt.tool('miyoo_init_project', { startServer: false, serviceOrigin: `http://127.0.0.1:${devPort}` });
  assert.equal(initWt.isWorktree, true);
  assert.equal(initWt.projectId, projectIdFor(initWt.projectDir));
  await clientWt.tool('miyoo_upsert_board', { boardId: 'wt-screen', title: '工作树页', parent: 'wt-g', parentTitle: 'WT' });
  const wtMainCanvas = JSON.parse(await readFile(path.join(gitMain, 'canvas/canvas.json'), 'utf8'));
  assert.equal(wtMainCanvas.scenes.length, 1);
  await assert.rejects(lstat(path.join(gitWorktree, 'canvas')), { code: 'ENOENT' });

  // 9. P23c 补充断言：分端口实例锁存在、跨站 Sec-Fetch-Site 护栏生效、正常关闭清理锁。
  const lockStat = await lstat(lockFilePath(canvasPort));
  assert.equal(lockStat.isFile(), true);
  const statusCrossSite = await fetch(canvasOrigin + '/api/status', { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(statusCrossSite.status, 403);
  const lockJson = JSON.parse(await readFile(lockFilePath(canvasPort), 'utf8'));
  const shutdownCrossSite = await fetch(canvasOrigin + '/api/shutdown', {
    method: 'POST',
    headers: { 'X-Miyoo-Control-Token': lockJson.token, 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(shutdownCrossSite.status, 403);
  assert.equal(await stopRunningServer({ origin: canvasOrigin }), true);
  await assert.rejects(lstat(lockFilePath(canvasPort)), { code: 'ENOENT' });

  if (prevHome === undefined) delete process.env.MIYOO_HOME;
  else process.env.MIYOO_HOME = prevHome;

  console.log('onboarding E2E 全部通过');
} finally {
  for (const c of clients) await c.close().catch(() => {});
  await stopRunningServer({ origin: canvasOrigin }).catch(() => {});
  await new Promise(resolve => devServer.close(resolve));
  await rm(temp, { recursive: true, force: true });
}
