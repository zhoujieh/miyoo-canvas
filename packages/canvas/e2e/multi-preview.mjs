import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createCanvasTools } from '../../mcp/src/server.mjs';
import { stopRunningServer } from '../../server/src/control.mjs';
import { projectIdFor } from '../../server/src/project-location.mjs';
import { waitFor, withBrowser } from './cdp.mjs';

const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-multi-preview-e2e-'));
const miyooHome = path.join(temporary, 'miyoo-home');
const project = path.join(temporary, 'project');
await mkdir(project, { recursive: true });
process.env.MIYOO_HOME = miyooHome;

const mcpServer = fileURLToPath(new URL('../../mcp/src/server.mjs', import.meta.url));
const serverScript = fileURLToPath(new URL('../../server/src/server.mjs', import.meta.url));
const canvasDist = fileURLToPath(new URL('../dist/', import.meta.url));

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

function startUpstream(label, title) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/favicon.ico') return res.writeHead(204).end();
    hits.push({ path: url.pathname, host: req.headers.host });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>' + title + '</title>' +
      '<style>body{margin:0;padding:20px;font:16px system-ui;background:#fafafa;color:#18181b}</style>' +
      '</head><body><main data-preview-tag="' + label + '"><h1>' + title + '</h1><p>' + url.pathname + '</p></main></body></html>',
    );
  });
  return { server, hits };
}

function spawnMcp(args, env) {
  const child = spawn(process.execPath, [mcpServer, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  const pending = new Map();
  let serial = 0;
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('exit', code => {
    for (const { reject } of pending.values()) reject(new Error('MCP 退出 ' + code + ' ' + stderr));
    pending.clear();
  });
  createInterface({ input: child.stdout }).on('line', line => {
    const packet = JSON.parse(line);
    const reply = pending.get(packet.id);
    if (!reply) return;
    pending.delete(packet.id);
    reply.resolve(packet);
  });
  return {
    async tool(name, toolArgs) {
      const id = ++serial;
      const replyPromise = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: toolArgs } }) + '\n');
      const { result, error } = await replyPromise;
      assert.equal(error, undefined);
      assert.equal(Boolean(result.isError), false, result.content?.[0]?.text);
      return JSON.parse(result.content[0].text);
    },
    async close() {
      child.stdin.end();
      const [code] = await exited;
      assert.equal(code, 0, stderr);
    },
  };
}

const upMain = startUpstream('MAIN', '主预览 M');
const upA = startUpstream('WORKTREE-A', '工作树预览 A');
const upB = startUpstream('WORKTREE-B', '工作树预览 B');
const port = await getFreePort();
const origin = `http://miyoo.localhost:${port}`;
const env = { ...process.env, MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' };
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

try {
  await Promise.all([
    new Promise(resolve => upMain.server.listen(0, '127.0.0.1', resolve)),
    new Promise(resolve => upA.server.listen(0, '127.0.0.1', resolve)),
    new Promise(resolve => upB.server.listen(0, '127.0.0.1', resolve)),
  ]);
  const mainOrigin = 'http://127.0.0.1:' + upMain.server.address().port;
  const originA = 'http://127.0.0.1:' + upA.server.address().port;
  const originB = 'http://127.0.0.1:' + upB.server.address().port;

  const tools = createCanvasTools({ project, server: origin, serverScript, canvasDist });
  const initRes = await tools('miyoo_init_project', {
    title: '多工作树预览端到端',
    serviceId: 'web',
    serviceOrigin: mainOrigin,
    startServer: true,
  });

  const regA = await tools('miyoo_register_preview', {
    previewId: 'wt-a',
    serviceId: 'web',
    origin: originA,
    agentName: 'Codex',
    label: 'p23b-a',
    ttlMs: 5000,
  });
  const regB = await tools('miyoo_register_preview', {
    previewId: 'wt-b',
    serviceId: 'web',
    origin: originB,
    agentName: 'Gemini',
    label: 'p23b-b',
    ttlMs: 60_000,
  });

  const projectSlug = initRes.slug ?? new URL(initRes.url).pathname.replace(/^\/|\/$/g, '');
  const mainProxyOrigin = `http://web.${projectSlug}.miyoo.localhost:${port}`;
  assert.equal(regA.proxyOrigin, `http://wt-a.web.${projectSlug}.miyoo.localhost:${port}`);
  assert.equal(regB.proxyOrigin, `http://wt-b.web.${projectSlug}.miyoo.localhost:${port}`);

  await tools('miyoo_upsert_board', {
    boardId: 'board-a',
    title: '结算页 A',
    parent: 'multi-group',
    parentTitle: '多预览组',
    parentKind: 'flow',
    device: { w: 340, h: 520 },
    source: { kind: 'url', service: 'web', path: '/a' },
    preview: 'wt-a',
  });
  await tools('miyoo_upsert_board', {
    boardId: 'board-b',
    title: '结算页 B',
    parent: 'multi-group',
    device: { w: 340, h: 520 },
    source: { kind: 'url', service: 'web', path: '/b' },
    preview: 'wt-b',
  });

  await withBrowser(path.join(temporary, 'chrome'), async b => {
    await b.call('Page.addScriptToEvaluateOnNewDocument', {
      source: '(' + function () {
        if (window !== window.top) return;
        const messages = [];
        window.miyooPreviewMessages = messages;
        window.addEventListener('message', event => {
          if (event.data?.channel !== 'miyoo-bridge/1') return;
          const id = [...document.querySelectorAll('.board-live-frame')].find(node => node.contentWindow === event.source)
            ?.closest('[data-board]')?.dataset.board;
          messages.push({ id, origin: event.origin, data: event.data });
        });
      } + ')();',
    });

    const boardFrame = id => `[data-board="${id}"] .board-live-frame`;
    const latestState = id => b.evaluate(boardId =>
      window.miyooPreviewMessages.findLast(m => m.id === boardId && m.data.type === 'state'), id);

    await b.call('Page.navigate', { url: initRes.url });
    await b.wait(boardFrame('board-a') + '[data-miyoo-bridge="ready"]');
    await b.wait(boardFrame('board-b') + '[data-miyoo-bridge="ready"]');

    // 1) CSP frame-src 包含两个二级子域且无控制台 CSP 报错。
    const cspSources = await b.evaluate(async () => {
      const res = await fetch(location.pathname);
      return res.headers.get('content-security-policy').match(/frame-src ([^;]+)/)[1].split(' ');
    });
    assert.ok(cspSources.includes(mainProxyOrigin));
    assert.ok(cspSources.includes(regA.proxyOrigin));
    assert.ok(cspSources.includes(regB.proxyOrigin));
    assert.equal(cspSources.some(s => s.includes('*')), false, 'CSP frame-src 不得含通配符');

    // 2) 真实渲染 A 与 B 各自页面内容且互不串台，标题旁显示来源徽章。
    const stateA = await waitFor(async () => {
      const entry = await latestState('board-a');
      return entry?.data.state?.title === '工作树预览 A' ? entry : null;
    }, '画板 A 渲染预览 A');
    const stateB = await waitFor(async () => {
      const entry = await latestState('board-b');
      return entry?.data.state?.title === '工作树预览 B' ? entry : null;
    }, '画板 B 渲染预览 B');
    assert.equal(stateA.origin, regA.proxyOrigin);
    assert.equal(stateB.origin, regB.proxyOrigin);
    assert.equal(upA.hits.some(h => h.path === '/a'), true);
    assert.equal(upB.hits.some(h => h.path === '/b'), true);
    assert.equal(upA.hits.some(h => h.path === '/b'), false);
    assert.equal(upB.hits.some(h => h.path === '/a'), false);
    assert.equal(upMain.hits.length, 0);

    assert.equal(await b.text('[data-board="board-a"] [data-preview-source="wt-a"]'), 'Codex · p23b-a');
    assert.equal(await b.text('[data-board="board-b"] [data-preview-source="wt-b"]'), 'Gemini · p23b-b');
    console.log('实测 Chrome CDP 同时渲染双工作树二级子域预览，CSP 精确放行且来源徽章显示正常');

    // 3) 预览 A 停止心跳 TTL 过期下线后，仅板 A 显示「预览已下线」，板 B 不受影响，canvas.json 保留 x-preview。
    await waitFor(async () => {
      const offlineText = await b.text('[data-board="board-a"] [data-content-state="preview-offline"]');
      return offlineText && /预览已下线/.test(offlineText);
    }, '预览 A TTL 过期后画板 A 显示预览已下线', 8500);
    assert.equal(await b.query(boardFrame('board-a')), false, '下线画板不挂载 iframe');
    assert.equal(await b.query('[data-board="board-a"] [data-preview-source="wt-a"][data-preview-offline]'), true);
    assert.equal(await b.query(boardFrame('board-b') + '[data-miyoo-bridge="ready"]'), true, '画板 B 不受影响');
    assert.equal(upMain.hits.length, 0, '下线绝不回退主预览');

    const canvasJson = await readJson(path.join(project, 'canvas/canvas.json'));
    assert.equal(canvasJson.scenes.find(s => s.id === 'board-a')['x-preview'], 'wt-a');
    console.log('实测 预览 A TTL 超时下线后仅板 A 显示「预览已下线」，x-preview 保持不变，板 B 正常');

    // 4) 同 ID 预览 A 重新登记后，无需刷新页面自动恢复显示真实内容。
    const prevMsgCountA = await b.evaluate(() =>
      window.miyooPreviewMessages.filter(m => m.id === 'board-a' && m.data.type === 'state').length);
    await tools('miyoo_register_preview', {
      previewId: 'wt-a',
      serviceId: 'web',
      origin: originA,
      agentName: 'Codex',
      label: 'p23b-a',
      ttlMs: 60_000,
    });
    await b.wait(boardFrame('board-a') + '[data-miyoo-bridge="ready"]');
    await waitFor(async () => b.evaluate((prev) => {
      const list = window.miyooPreviewMessages.filter(m => m.id === 'board-a' && m.data.type === 'state');
      return list.length > prev && list.at(-1)?.data.state?.title === '工作树预览 A';
    }, prevMsgCountA), '同 ID 重新登记后画板 A 自动恢复');
    assert.equal(await b.query('[data-board="board-a"] [data-content-state="preview-offline"]'), false);
    console.log('实测 同 ID 预览重新登记后画板无需刷新自动恢复显示');

    // 5) 传 preview: null 改绑回主预览，画板 A 切换显示主预览内容并移除来源标签。
    await tools('miyoo_upsert_board', { boardId: 'board-a', preview: null });
    const stateMain = await waitFor(async () => {
      const entry = await latestState('board-a');
      return entry?.origin === mainProxyOrigin && entry?.data.state?.title === '主预览 M' ? entry : null;
    }, 'preview: null 后切回主预览 M');
    assert.equal(stateMain.origin, mainProxyOrigin);
    assert.equal(upMain.hits.some(h => h.path === '/a'), true);
    await waitFor(async () => !(await b.query('[data-board="board-a"] [data-preview-source]')), '解绑后移除来源徽章');
    console.log('实测 preview: null 解绑后切换主预览内容并清理来源标签');

    // 6) 两个并发写者进程同时新增画板（省略坐标），均存在且坐标不重叠。
    const mcp1 = spawnMcp(['--project', project, '--server', origin], env);
    const mcp2 = spawnMcp(['--project', project, '--server', origin], env);
    try {
      const [r1, r2] = await Promise.all([
        mcp1.tool('miyoo_upsert_board', { boardId: 'race-1', title: '并发板1', parent: 'multi-group', device: { w: 340, h: 520 } }),
        mcp2.tool('miyoo_upsert_board', { boardId: 'race-2', title: '并发板2', parent: 'multi-group', device: { w: 340, h: 520 } }),
      ]);
      const layoutJson = await readJson(path.join(project, 'canvas/layout.json'));
      const p1 = layoutJson.nodes['race-1'];
      const p2 = layoutJson.nodes['race-2'];
      assert.ok(p1 && p2);
      assert.deepEqual(r1.position, p1);
      assert.deepEqual(r2.position, p2);
      const overlaps = p1.x < p2.x + 340 && p1.x + 340 > p2.x && p1.y < p2.y + 520 + 44 && p1.y + 520 + 44 > p2.y;
      assert.equal(overlaps, false, `并发画板不得重叠: ${JSON.stringify([p1, p2])}`);
      // 等待 SSE 刷新后点击「显示全部」，使新增并发画板进入可视区并渲染。
      await delay(600);
      await b.click('button[aria-label="显示全部"]');
      await b.wait('[data-board="race-1"]');
      await b.wait('[data-board="race-2"]');
      console.log('实测 双进程并发新增画板坐标重算且不重叠');
    } finally {
      await Promise.all([mcp1.close(), mcp2.close()]);
    }

    const consoleErrors = b.consoleIssues.filter(issue => issue.source === 'console' || /content security policy/i.test(issue.text ?? ''));
    assert.deepEqual(consoleErrors, [], '控制台与 CSP 无报错');
  });
} finally {
  await stopRunningServer({ origin }).catch(() => {});
  upMain.server.closeAllConnections();
  upA.server.closeAllConnections();
  upB.server.closeAllConnections();
  await Promise.all([
    new Promise(resolve => upMain.server.close(resolve)),
    new Promise(resolve => upA.server.close(resolve)),
    new Promise(resolve => upB.server.close(resolve)),
  ]);
  await rm(temporary, { recursive: true, force: true });
}
