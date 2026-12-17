import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { projectIdFor } from '../../server/src/project-location.mjs';
import { waitFor, withBrowser } from './cdp.mjs';

const packaged = process.argv.includes('--packaged');
const { start } = packaged ? await import('../../server/dist/server.mjs') : await import('../../server/src/server.mjs');
const mcpEntry = fileURLToPath(new URL(packaged ? '../../mcp/dist/mcp-stdio.mjs' : '../../mcp/src/server.mjs', import.meta.url));
const markers = process.argv.includes('--markers');
const core = process.argv.includes('--core') || markers;
const narrow = process.argv.includes('--narrow');
const theme = process.argv.includes('--dark') ? 'dark' : 'light';
const shotDir = process.env.MIYOO_E2E_SHOT_DIR || '';
const plane = '.canvas-plane';
const board = id => `[data-board="${id}"]`;
const iframe = id => `${board(id)} iframe`;
const triggerPill = '[data-testid="change-sheet-trigger"]';
const sheetPopover = '#unified-change-sheet-popover';
const commentAuthorChip = '[data-testid="comment-author-chip"]';
const commentPointerAvatar = '[data-testid="comment-pointer-avatar"]';
const inlineComposer = '[data-testid="inline-comment-composer"]';
const inlineBubble = '[data-testid="inline-comment-bubble"]';

// 只控制本地修改单 SSE 的送达顺序。保留服务端实际写盘、轮询、ETag 和浏览器请求。
function controlSheetEvents(server) {
  const verifyRequests = [];
  let held = null;
  server.prependListener('request', (req, res) => {
    const reqPath = (req.url ?? '').split('?')[0];
    if (reqPath.endsWith('/api/changes/verify') && req.method === 'POST') {
      verifyRequests.push(req.headers['if-match']);
    }
    if (!reqPath.endsWith('/api/events')) return;
    const write = res.write;
    res.write = function (chunk, ...args) {
      if (held && typeof chunk === 'string' && chunk.startsWith('event: changes\n')) {
        held.push({ chunk, send: () => { if (!res.destroyed) write.call(res, chunk, ...args); } });
        return true;
      }
      return write.call(this, chunk, ...args);
    };
  });
  return {
    verifyRequests,
    hold() {
      assert.equal(held, null);
      held = [];
    },
    waitForVersion(etag) {
      return waitFor(() => held.some(entry => entry.chunk.includes(etag)), '服务端已广播新版本，画布尚未收到');
    },
    release() {
      const events = held;
      held = null;
      for (const entry of events) entry.send();
    },
  };
}

function spawnMcpClient({ project, server, profile, agentId, sessionId }) {
  const env = { ...process.env };
  delete env.ORCA_AGENT_SESSION_ID;
  delete env.ORCA_SESSION_ID;
  delete env.MIYOO_ORCA_SESSION_ID;
  delete env.MIYOO_AGENT_ID;
  delete env.MIYOO_PROFILE;

  const child = spawn(
    process.execPath,
    [
      mcpEntry,
      '--project', project,
      '--server', server,
      '--profile', profile,
      '--agent-id', agentId,
      '--session-id', sessionId,
    ],
    { env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const exited = once(child, 'exit');
  const pending = new Map();
  let serial = 0;
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('exit', code => {
    for (const { reject } of pending.values()) {
      reject(new Error(`MCP 进程退出 code=${code}: ${stderr}`));
    }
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
    assert.equal(error, undefined, `MCP JSON-RPC error: ${JSON.stringify(error)}`);
    assert.equal(Boolean(result.isError), fail, result.content[0].text);
    const text = result.content[0].text;
    return fail ? text : JSON.parse(text);
  }

  async function close() {
    if (!child.killed && child.exitCode === null) {
      child.stdin.end();
      const [code] = await exited;
      assert.equal(code, 0, stderr);
    }
  }

  return { rpc, tool, close };
}

const serverState = {
  homeLoads: 0,
  cartLoads: 0,
  buttonRadius: '4px',
  buttonText: '去结算',
  buttonCountStyle: '16px',
  titleFontSize: '20px',
};

const upstreamHome = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/favicon.ico') return res.writeHead(204).end();
  if (url.pathname === '/home') {
    serverState.homeLoads += 1;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>商城首页</title>
      <style>body{margin:0;padding:24px;font:16px system-ui;background:#f8fafc;color:#0f172a}
      h1{font-size:20px;margin:0 0 12px} .hero{padding:16px;border-radius:12px;background:#fff;border:1px solid #e2e8f0}</style>
      <div class="hero" data-loads="${serverState.homeLoads}">
        <h1 id="home-title">商城首页</h1>
        <p id="home-sub">精选好物 · 今日特惠</p>
      </div></html>`);
  }
  res.writeHead(404).end('not found');
});

const upstreamCart = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/favicon.ico') return res.writeHead(204).end();
  if (url.pathname === '/cart') {
    serverState.cartLoads += 1;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>购物车</title>
      <style>body{margin:0;padding:24px;font:16px system-ui;background:#ffffff;color:#0f172a}
      ${core ? 'main{min-height:1400px}' : ''}
      #cart-title{font-size:${serverState.titleFontSize};margin:0 0 16px}
      #buy-btn{display:inline-flex;align-items:center;justify-content:center;padding:10px 18px;border:0;background:#111827;color:#ffffff;font-size:${serverState.buttonCountStyle};border-radius:${serverState.buttonRadius};cursor:pointer}</style>
      <main data-loads="${serverState.cartLoads}">
        <h1 id="cart-title">我的购物车</h1>
        <p>共 2 件商品 · 合计 ¥198.00</p>
        <button id="buy-btn" type="button" data-testid="buy-btn">${serverState.buttonText}</button>
      </main></html>`);
  }
  res.writeHead(404).end('not found');
});

const tempRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-b3-e2e-')));
const projectDir = path.join(tempRoot, 'project');
const canvasDir = path.join(projectDir, 'canvas');
const otherProjectDir = path.join(tempRoot, 'other-project');
const otherCanvasDir = path.join(otherProjectDir, 'canvas');
const miyooHome = path.join(tempRoot, 'miyoo-home');
const projectId = projectIdFor(projectDir);
const otherProjectId = projectIdFor(otherProjectDir);
const profileDir = path.join(miyooHome, 'projects', projectId);
const otherProfileDir = path.join(miyooHome, 'projects', otherProjectId);
const chromeDir = path.join(tempRoot, 'chrome');
const oldHome = process.env.MIYOO_HOME;

const boundSessionId = 'orca_session_id:11111111-2222-4333-8444-555555555555';
const intruderSessionId = 'orca_session_id:99999999-9999-4999-8999-999999999999';
const otherSessionId = 'orca_session_id:22222222-3333-4444-8555-666666666666';

let app;
const mcpClients = [];
try {
  await Promise.all([
    mkdir(canvasDir, { recursive: true }),
    mkdir(otherCanvasDir, { recursive: true }),
    mkdir(profileDir, { recursive: true }),
    mkdir(otherProfileDir, { recursive: true }),
    mkdir(chromeDir, { recursive: true }),
    ...(shotDir ? [mkdir(shotDir, { recursive: true })] : []),
  ]);

  upstreamHome.listen(0, '127.0.0.1');
  upstreamCart.listen(0, '127.0.0.1');
  await Promise.all([once(upstreamHome, 'listening'), once(upstreamCart, 'listening')]);
  const homeOrigin = `http://127.0.0.1:${upstreamHome.address().port}`;
  const cartOrigin = `http://127.0.0.1:${upstreamCart.address().port}`;

  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    name: '商城 B3 验证项目',
    services: [
      { id: 'shop-web', origin: cartOrigin },
      { id: 'home-web', origin: homeOrigin },
    ],
    agentBindings: {
      projectId,
      defaultAgent: {
        agentId: 'agent-shop',
        label: '商城 Agent',
        host: 'orca',
        sessionId: boundSessionId,
        environment: 'local',
      },
      services: {
        'shop-web': {
          agentId: 'agent-shop',
          label: '商城 Agent',
          host: 'orca',
          sessionId: boundSessionId,
          environment: 'local',
        },
      },
    },
  }, null, 2));

  await writeFile(path.join(canvasDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '在线商城',
    scenes: [
      {
        id: 'home',
        title: '首页',
        device: 'desktop',
        w: 440,
        h: 320,
        source: { kind: 'url', service: 'home-web', path: '/home' },
      },
      {
        id: 'cart',
        title: '购物车',
        device: 'mobile',
        w: 390,
        h: 320,
        source: { kind: 'url', service: 'shop-web', path: '/cart' },
      },
    ],
    links: [
      { id: 'home-to-cart', from: 'home', to: 'cart', kind: 'navigate' },
    ],
  }, null, 2));

  await writeFile(path.join(otherProfileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: otherProjectId,
    name: '隔离对照组项目',
    services: [{ id: 'other-web', origin: homeOrigin }],
    agentBindings: {
      projectId: otherProjectId,
      defaultAgent: {
        agentId: 'agent-other',
        label: '隔离 Agent',
        host: 'orca',
        sessionId: otherSessionId,
        environment: 'local',
      },
    },
  }, null, 2));

  await writeFile(path.join(otherCanvasDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '对照组项目',
    scenes: [
      { id: 'home', title: '对照组首页', device: 'desktop', w: 440, h: 320, source: { kind: 'url', service: 'other-web', path: '/home' } },
    ],
  }, null, 2));

  process.env.MIYOO_HOME = miyooHome;

  const sendCalls = [];
  let hostMode = 'ok';
  const hostAdapter = {
    name: 'orca',
    async inspectSession({ agentId }) {
      if (hostMode === 'preflight-fail') {
        return { ok: false, reason: 'offline', message: `模拟宿主离线：${agentId} 未在线` };
      }
      return { ok: true, verified: true };
    },
    async send(payload) {
      if (hostMode === 'send-timeout') {
        return { ok: false, unconfirmed: true, reason: 'send_timeout', message: '模拟宿主超时（unconfirmed）', requestId: 'req-unconfirmed-1' };
      }
      assert.doesNotMatch(payload.text ?? '', /batchId=|payloadHash=|agentId=/, '唤醒消息文本不得包含机器字段');
      const changesDoc = JSON.parse(await readFile(path.join(canvasDir, 'changes.json'), 'utf8'));
      const activeBatch = [...(changesDoc.batches ?? [])].reverse().find(b => b.status === 'sending' || b.status === 'notified');
      assert.ok(activeBatch?.batchId, 'changes.json 应存在当前唤醒批次');
      sendCalls.push({ ...payload, wokenBatchId: activeBatch.batchId });
      return { ok: true, accepted: true, requestId: `req-ok-${sendCalls.length}` };
    },
  };

  app = await start({ project: projectDir, profile: profileDir, port: 0, hostAdapter });
  const events = !core && controlSheetEvents(app.server);

  await withBrowser(chromeDir, async b => {
    await b.call('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 860, deviceScaleFactor: 1, mobile: false,
    });
    if (core) await b.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait(`${iframe('home')}[data-miyoo-bridge="ready"]`);
    await b.wait(`${iframe('cart')}[data-miyoo-bridge="ready"]`);

    const stable = async () => {
      await b.wait(plane + ':not([data-camera-moving])');
      await b.evaluate(async () => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        await Promise.allSettled(document.getAnimations().filter(animation =>
          animation.effect?.getComputedTiming().iterations !== Infinity).map(animation => animation.finished));
        await new Promise(requestAnimationFrame);
      });
    };
    const maybeShot = async filename => {
      await stable();
      if (!shotDir) return;
      const { data } = await b.call('Page.captureScreenshot', { format: 'png' });
      await writeFile(path.join(shotDir, filename), Buffer.from(data, 'base64'));
    };

    const clickButtonByText = async (label, scope = 'body') => {
      const coords = await waitFor(() => b.evaluate((targetLabel, scopeSel) => {
        const root = document.querySelector(scopeSel);
        if (!root) return null;
        const btn = [...root.querySelectorAll('button')].find(el =>
          el.getClientRects().length
          && !el.matches(':disabled, [aria-disabled="true"]')
          && (el.textContent.trim() === targetLabel || el.getAttribute('aria-label') === targetLabel));
        if (!btn) return null;
        if (btn.closest('dialog[open]')) {
          btn.click();
          return 'clicked';
        }
        btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const rect = btn.getBoundingClientRect();
        if (!btn.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) return null;
        return [rect.x + rect.width / 2, rect.y + rect.height / 2];
      }, label, scope), `点击按钮「${label}」`);
      if (Array.isArray(coords)) await b.clickAt(...coords);
    };

    const openRowComment = async rowSelector => {
      const moreSel = `${rowSelector} [data-change-item-more]`;
      await b.wait(moreSel);
      await delay(100);
      await b.focus(moreSel);
      await delay(50);
      await b.click(moreSel);
      await b.wait('[popover]:popover-open [role="menuitem"]');
      const menuPt = await waitFor(() => b.evaluate(() => {
        const el = [...document.querySelectorAll('[popover]:popover-open [role="menuitem"]')].find(node =>
          node.getClientRects().length && node.textContent.trim() === '评论');
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return [rect.x + rect.width / 2, rect.y + rect.height / 2];
      }), '点击更多菜单中的「评论」');
      await b.clickAt(...menuPt);
      await delay(180);
    };

    const getBoardPoint = async (boardId, rx = 0.5, ry = 0.48) => b.evaluate((sel, fallback, px, py) => {
      const node = document.querySelector(sel) ?? document.querySelector(fallback);
      if (!node) return null;
      const r = node.getBoundingClientRect();
      return [r.left + r.width * px, r.top + r.height * py];
    }, `${board(boardId)} iframe`, board(boardId), rx, ry);

    const frameSessions = new Map();
    const frameDom = async (boardId, fn, ...args) => {
      const route = boardId === 'home' ? '/home' : '/cart';
      const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
      const { frameTree } = await b.call('Page.getFrameTree');
      const frame = frameTree.childFrames?.find(({ frame: f }) => {
        try { return new URL(f.url).pathname === route; } catch { return false; }
      })?.frame;
      let result;
      if (frame) {
        const { executionContextId: contextId } = await b.call('Page.createIsolatedWorld', {
          frameId: frame.id,
          worldName: 'miyoo-b3-test',
        });
        result = await b.call('Runtime.evaluate', { contextId, expression, returnByValue: true });
      } else {
        const { targetInfos } = await b.call('Target.getTargets');
        const target = targetInfos.find(info => {
          if (info.type !== 'iframe' || !info.url) return false;
          try { return new URL(info.url).pathname === route; } catch { return false; }
        });
        assert.ok(target, `应存在 ${boardId} iframe`);
        if (!frameSessions.has(target.targetId)) {
          const { sessionId } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
          frameSessions.set(target.targetId, sessionId);
        }
        result = await b.call('Runtime.evaluate', { expression, returnByValue: true }, frameSessions.get(target.targetId));
      }
      assert.equal(result.exceptionDetails, undefined);
      return result.result.value;
    };

    const editStyleNumericInput = async (sectionLabel, inputLabel, nextVal) => {
      const sectionHeader = `.canvas-inspector-section[aria-label="${sectionLabel}"] .ui-section-header`;
      await b.wait(sectionHeader);
      if (await b.query(`${sectionHeader}[aria-expanded="false"]`)) {
        await b.click(sectionHeader);
      }
      const inputSel = await waitFor(() => b.evaluate(lbl => {
        const input = [...document.querySelectorAll('#canvas-inspector input, dialog.workspace-review-drawer[open] input')].find(el =>
          el.getClientRects().length
          && !el.closest('[inert]')
          && [...(el.labels ?? [])].some(l => l.textContent.trim() === lbl));
        return input?.id ? `#${CSS.escape(input.id)}` : null;
      }, inputLabel), `找到${inputLabel}输入框`);
      const text = String(nextVal);
      await waitFor(async () => {
        await b.focus(inputSel);
        const ok = await b.evaluate(s => {
          const field = document.querySelector(s);
          if (!field || field.disabled || document.activeElement !== field) return false;
          field.select();
          return field.selectionStart === 0 && field.selectionEnd === field.value.length;
        }, inputSel);
        if (!ok) return false;
        await b.insert(text);
        return b.evaluate((s, v) => document.querySelector(s)?.value === v, inputSel, text);
      }, `${inputLabel} 输入值生效`);
      await b.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      await b.key('Enter');
    };

    const childPoint = (boardId, selector) => waitFor(async () => {
        const [x, y, w, h] = await frameDom(boardId, sel => {
          const el = document.querySelector(sel);
          if (!el) return [0, 0, 0, 0];
          const r = el.getBoundingClientRect();
          return [r.x + r.width / 2, r.y + r.height / 2, innerWidth, innerHeight];
        }, selector);
        if (!w || !h) return null;
        return b.evaluate((frameSel, px, py, pw, ph) => {
          const fr = document.querySelector(frameSel)?.getBoundingClientRect();
          return fr ? [fr.left + (px * fr.width) / pw, fr.top + (py * fr.height) / ph] : null;
        }, iframe(boardId), x, y, w, h);
      }, `获取 ${boardId} ${selector} 坐标`);
    const clickChildInFrame = async (boardId, selector) => {
      const coords = await childPoint(boardId, selector);
      await b.mouse('mouseMoved', coords[0], coords[1], 'none');
      await delay(80);
      await b.clickAt(...coords);
    };
    const waitForCartRefreshReady = async (minLoads, label) => {
      await waitFor(() => serverState.cartLoads >= minLoads, label);
      await waitFor(async () => {
        const loads = await frameDom('cart', () => Number(document.querySelector('main')?.dataset.loads || 0)).catch(() => 0);
        return loads >= minLoads && await b.query(`${iframe('cart')}[data-miyoo-bridge="ready"]`);
      }, `${label}（桥接就绪）`);
    };

    // 1. 初始 0 项状态：验证页面令牌、旧按钮移除、#9 浮动属性面板保留、浏览器伪造 Agent 头被拒
    const authProbe = await b.evaluate(async () => {
      const token = document.querySelector('meta[name="miyoo-page-token"]')?.getAttribute('content') ?? '';
      const spoofRes = await fetch(location.pathname.replace(/\/$/, '') + '/api/changes/notify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Miyoo-Agent': 'agent-shop',
          ...(token ? { 'X-Miyoo-Page-Token': token } : {}),
        },
        body: JSON.stringify({}),
      });
      return { tokenLen: token.length, spoofStatus: spoofRes.status };
    });
    assert.equal(authProbe.tokenLen, 64, '主画布必须注入 64 hex miyoo-page-token');
    assert.equal(authProbe.spoofStatus, 403, '携带 X-Miyoo-Agent 调用 notify 必须被服务端 403 拒绝');

    assert.equal(await b.query(`${triggerPill}[data-count="0"][data-single-icon="true"]`), true, '0 项时左下角合体胶囊显示为正圆图标入口');
    assert.equal(await b.query('button[aria-label="属性 / 修改单"]'), false, '旧属性/修改单按钮必须移除');
    assert.equal(await b.query('button[aria-label="查看评审"]'), false, '旧查看评审按钮必须移除');
    assert.equal(await b.query('#canvas-inspector[inert]'), true, '首次加载属性面板应保持收起');

    await b.click(`${board('cart')} [data-testid="board-title-info"]`);
    await b.wait('#canvas-inspector.desktop-panel--floating:not([inert])');
    await b.wait('#canvas-inspector .ui-board-properties [aria-label="画板宽度"]');
    await b.click('#canvas-inspector button[aria-label="关闭检查器"]');
    await b.wait('#canvas-inspector[inert]');

    if (markers) {
      const { exerciseMarkers } = await import('./marker-motion.mjs');
      await exerciseMarkers({ b, narrow, theme, stable, maybeShot, frameDom, shotDir, serverState });
      assert.equal(sendCalls.length, 0);
      return;
    }

    if (core) {
      await runCheckout();
      return;
    }

    // 2. 零评论且未进入评论模式时，右上角头像全局设置入口也始终可见；随后进入 C 模式添加评论（0 -> 1）
    await b.wait(commentAuthorChip);
    await b.key('c');
    await b.wait(`${plane}[data-mode="comment"]`);
    await b.wait(commentAuthorChip);
    const ptHomeHover = await getBoardPoint('home', 0.5, 0.5);
    const ptCart = await getBoardPoint('cart', 0.5, 0.52);
    await b.mouse('mouseMoved', ptHomeHover[0], ptHomeHover[1], 'none');
    await b.wait(commentPointerAvatar);

    const waitDrawerSettled = async (readySelector = '[data-testid="global-settings-drawer"][open]') => {
      await waitFor(() => b.evaluate(sel => {
        const el = document.querySelector(sel);
        const drawer = document.querySelector('[data-testid="global-settings-drawer"][open]');
        if (!el || !drawer) return false;
        const t = getComputedStyle(drawer).transform;
        return t === 'none' || t === 'matrix(1, 0, 0, 1, 0, 0)';
      }, readySelector), '全局设置侧边栏滑入到位');
    };

    const openSettingsDrawer = async (readySelector = '[data-testid="global-settings-drawer"][open]') => {
      await b.click(`${commentAuthorChip} button`);
      await waitDrawerSettled(readySelector);
    };

    // 默认 pointer 模式下不显示聚焦环；主题(图标)与字体大小通过右上角头像直接打开右侧侧边栏配置且持久化
    const defaultModality = await b.evaluate(() => document.documentElement.dataset.inputModality);
    assert.equal(defaultModality, 'pointer', '点击打开侧边栏后默认应为 pointer 模式');
    const pointerOutlineWidth = await b.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--focus-outline-width').trim());
    assert.equal(pointerOutlineWidth, '0px', '默认 pointer 模式下应抑制聚焦环 token');

    const baseMetrics = await b.evaluate(() => ({
      fontSize: parseFloat(getComputedStyle(document.querySelector('.workspace-title')).fontSize),
      triggerHeight: document.querySelector('[data-testid="global-settings-trigger"]')?.getBoundingClientRect().height ?? 0,
    }));
    await openSettingsDrawer('[data-testid="global-settings-drawer"][open] [data-testid="global-settings-theme"]');
    const drawerLayout = await b.evaluate(() => {
      const drawer = document.querySelector('[data-testid="global-settings-drawer"]');
      const rect = drawer?.getBoundingClientRect();
      const themeRadios = [...(drawer?.querySelectorAll('[data-testid="global-settings-theme"] [role="radio"]') ?? [])];
      const portraitBtns = [...(drawer?.querySelectorAll('.review-portrait-grid > button') ?? [])];
      const uploadBtn = drawer?.querySelector('.review-portrait-grid > [data-testid="review-avatar-upload"]');
      const firstRect = portraitBtns[0]?.getBoundingClientRect();
      const uploadRect = uploadBtn?.getBoundingClientRect();
      return {
        hasMenu: [...document.querySelectorAll('[role="menu"], [role="menuitem"]')].some((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        }),
        hasDialog: Boolean(document.querySelector('[data-testid="global-settings-dialog"]')),
        hasProfile: Boolean(drawer?.querySelector('[data-testid="global-settings-profile-panel"]')),
        hasA11y: Boolean(drawer?.querySelector('[data-testid="global-settings-a11y"]')),
        hasFontSize: Boolean(drawer?.querySelector('[data-testid="global-settings-font-size"]')),
        themeIconOnly: themeRadios.length === 3 && themeRadios.every(el => el.textContent.trim() === '' && Boolean(el.querySelector('svg'))),
        insetTop: rect ? Math.abs(rect.top - 8) <= 2 : false,
        insetRight: rect ? Math.abs((window.innerWidth - rect.right) - 8) <= 2 : false,
        insetBottom: rect ? Math.abs((window.innerHeight - rect.bottom) - 8) <= 2 : false,
        rounded: drawer ? parseFloat(getComputedStyle(drawer).borderRadius) > 0 : false,
        uploadInRow: Boolean(uploadBtn && portraitBtns.at(-1) === uploadBtn
          && uploadBtn.getAttribute('aria-label') === '上传头像'
          && firstRect && uploadRect
          && Math.abs(firstRect.width - uploadRect.width) <= 1
          && Math.abs(firstRect.height - uploadRect.height) <= 1
          && Math.abs(firstRect.top - uploadRect.top) <= 2),
        // #92 重设计：不透明面板 + 两张分组卡片（无重复组标题）、输入框/分段控件 36px、头像不换行
        cards: drawer ? [...drawer.querySelectorAll('.global-settings-card')].length : 0,
        noGroupTitles: !drawer?.querySelector('.ui-section-header'),
        panelOpaque: drawer ? getComputedStyle(drawer).backgroundColor.startsWith('rgb(') : false,
        controlHeights: ['.global-settings-card .astryx-text-input', '[data-testid="global-settings-theme"]', '[data-testid="global-settings-font-size"]']
          .map(sel => Math.round(drawer?.querySelector(sel)?.getBoundingClientRect().height ?? 0)),
        singleAvatarRow: Boolean(portraitBtns.length === 7 && portraitBtns.every(el => Math.abs(el.getBoundingClientRect().top - firstRect.top) <= 1)),
      };
    });
    assert.equal(drawerLayout.hasMenu, false, '点击头像不再先弹出下拉菜单');
    assert.equal(drawerLayout.hasDialog, false, '不再使用居中弹窗');
    assert.equal(drawerLayout.hasA11y, false, '已移除无障碍模式设置');
    assert.equal(drawerLayout.hasProfile && drawerLayout.hasFontSize, true, '右侧侧边栏统一展示个人信息、主题与字体大小设置');
    assert.equal(drawerLayout.themeIconOnly, true, '主题切换组件仅用图标展示不用文字');
    assert.equal(drawerLayout.insetTop && drawerLayout.insetRight && drawerLayout.insetBottom, true, '全局设置侧边栏四周预留 8px 间距');
    assert.equal(drawerLayout.rounded, true, '全局设置侧边栏采用圆角悬浮卡片');
    assert.equal(drawerLayout.uploadInRow, true, '上传头像圆形入口与头像列表同排且位于末尾');
    assert.equal(drawerLayout.cards, 2, '设置按个人资料/外观分为两张分组卡片');
    assert.equal(drawerLayout.noGroupTitles, true, '不再重复组标题');
    assert.equal(drawerLayout.panelOpaque, true, '面板使用不透明表面');
    assert.deepEqual(drawerLayout.controlHeights, [36, 36, 36], '输入框与分段控件统一 36px 高');
    assert.equal(drawerLayout.singleAvatarRow, true, '6 个头像 + 上传入口同排不换行');
    await b.click('[data-testid="global-settings-theme"] [role="radio"][data-value="dark"]');
    await waitFor(() => b.evaluate(() => document.documentElement.dataset.theme === 'dark'), '主题切换为深色生效');
    await b.click('[data-testid="global-settings-theme"] [role="radio"][data-value="system"]');

    await b.click('[data-testid="global-settings-font-size"] [role="radio"][data-value="large"]');
    await waitFor(() => b.evaluate(() => document.documentElement.dataset.fontSize === 'large'), '大号字体生效');
    const largeMetrics = await b.evaluate(() => ({
      fontSize: parseFloat(getComputedStyle(document.querySelector('.workspace-title')).fontSize),
      triggerHeight: document.querySelector('[data-testid="global-settings-trigger"]')?.getBoundingClientRect().height ?? 0,
    }));
    assert.ok(largeMetrics.fontSize > baseMetrics.fontSize, `大号字体应放大界面字号 (${largeMetrics.fontSize} > ${baseMetrics.fontSize})`);
    assert.ok(largeMetrics.triggerHeight > baseMetrics.triggerHeight, `大号字体应同步放大整体控件与布局尺寸 (${largeMetrics.triggerHeight} > ${baseMetrics.triggerHeight})`);
    await b.key('Escape');

    await b.call('Page.reload');
    await b.wait(plane);
    await waitFor(() => b.evaluate(() => document.documentElement.dataset.fontSize === 'large'),
      '刷新页面后字体大小持久化保持生效');

    await b.key('c');
    await b.wait(commentAuthorChip);
    await openSettingsDrawer('[data-testid="global-settings-font-size"]');
    await b.click('[data-testid="global-settings-font-size"] [role="radio"][data-value="standard"]');
    await waitFor(() => b.evaluate(() => document.documentElement.dataset.fontSize === 'standard'),
      '恢复默认字体大小设置');
    await b.click('[data-testid="global-settings-profile-panel"] input');
    await b.evaluate(() => document.querySelector('[data-testid="global-settings-profile-panel"] input').select());
    await b.insert('阿杰');
    const presetCoords = await waitFor(() => b.evaluate(() => {
      const btns = [...document.querySelectorAll('[data-testid="global-settings-profile-panel"] .review-portrait-option')];
      const target = btns[1] ?? btns[0];
      if (!target) return null;
      const r = target.getBoundingClientRect();
      return [r.x + r.width / 2, r.y + r.height / 2];
    }), '找到头像预设按钮');
    await b.clickAt(...presetCoords);
    await waitFor(async () => (await b.evaluate(() => document.querySelector('[data-testid="global-settings-profile-panel"] input')?.value)) === '阿杰', '作者昵称更新为阿杰');
    await b.key('Escape');
    await waitFor(async () => !await b.query('[data-testid="global-settings-drawer"][open]'), '关闭全局设置侧边栏');

    await b.clickAt(ptCart[0], ptCart[1]);
    await b.wait(inlineComposer);
    await b.insert('   ');
    await b.key('Enter');
    await delay(100);
    assert.equal(await b.query(inlineComposer), true, '空白输入按 Enter 不应发送');
    await b.evaluate(() => {
      const ta = document.querySelector('[data-testid="inline-comment-composer"] textarea');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, '');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await b.insert('在按钮文字后显示件数');
    await b.key('Enter', 4);
    await b.wait(inlineBubble);
    await waitFor(async () => (await b.text(`${triggerPill} .change-sheet-trigger-count`))?.trim() === '1', '工具栏入口应更新为 1 项修改');
    await b.key('Escape');
    await stable();

    // 3. 点击「属性编辑」模式修改 #buy-btn 圆角 4px -> 8px -> 12px（同属性不重复计项，总数 2 项）
    await b.click('button[aria-label="属性编辑"]');
    await b.wait(`${plane}[data-mode="edit"]`);
    await b.wait(`${iframe('cart')}[data-interactive="true"]`);
    await clickChildInFrame('cart', '#buy-btn');
    await b.wait('#canvas-inspector [data-testid="selected-element"]');
    await editStyleNumericInput('外观', '圆角', '8');
    await waitFor(async () => (await b.text(`${triggerPill} .change-sheet-trigger-count`))?.trim() === '2', '工具栏入口应更新为 2 项修改');
    await editStyleNumericInput('外观', '圆角', '12');
    await delay(150);
    assert.equal((await b.text(`${triggerPill} .change-sheet-trigger-count`))?.trim(), '2', '连续改同一属性仍只计 1 项');

    // 4. 检验浅色桌面与 overlays === false 行为 + 深色桌面截图
    await b.focus(plane);
    await b.key('v');
    await b.wait(`${plane}[data-mode="preview"]`);
    await b.click(triggerPill);
    await b.wait(sheetPopover);
    await waitFor(async () => {
      const t = await b.text(sheetPopover);
      return t?.includes('在按钮文字后显示件数') && t?.includes('12px');
    }, '修改单混排展示评论与样式项');

    const verifyLayout = async ({ expectTheme, selectors = [] }) => {
      const report = await b.evaluate((expectedTheme, sels) => {
        const theme = document.documentElement.dataset.theme || '';
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const pageOverflowX = document.documentElement.scrollWidth > vw + 1;
        const entries = sels.map(sel => {
          const el = document.querySelector(sel);
          if (!el) return { sel, missing: true };
          const r = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          const clippedButtons = [...el.querySelectorAll('button')].filter(btn => {
            if (!btn.getClientRects().length) return false;
            const br = btn.getBoundingClientRect();
            return br.left < r.left - 1 || br.right > r.right + 1;
          }).map(btn => btn.textContent.trim());
          return {
            sel,
            missing: false,
            rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
            inViewport: r.width > 0 && r.height > 0 && r.left >= -1 && r.top >= -1 && r.right <= vw + 1 && r.bottom <= vh + 1,
            overflowX: el.scrollWidth > el.clientWidth + 1,
            bg: style.backgroundColor,
            color: style.color,
            opacity: style.opacity,
            clippedButtons,
          };
        });
        return { theme, expectedTheme, vw, vh, pageOverflowX, entries };
      }, expectTheme, selectors);

      if (expectTheme) assert.equal(report.theme, expectTheme);
      assert.equal(report.pageOverflowX, false);
      for (const entry of report.entries) {
        assert.equal(entry.missing, false, `元素应存在: ${entry.sel}`);
        assert.equal(entry.inViewport, true, `元素应在视口内: ${entry.sel}`);
        assert.equal(entry.overflowX, false, `元素不得水平溢出: ${entry.sel}`);
        assert.deepEqual(entry.clippedButtons, [], `元素内按钮不得被裁切: ${entry.sel}`);
      }
      const pop = report.entries.find(e => e.sel === sheetPopover);
      const pill = report.entries.find(e => e.sel === triggerPill);
      if (pop && pill) {
        const overlaps = !(pop.rect.bottom <= pill.rect.top + 2 || pop.rect.top >= pill.rect.bottom - 2 || pop.rect.right <= pill.rect.left + 2 || pop.rect.left >= pill.rect.right - 2);
        assert.equal(overlaps, false, '修改单浮层不得遮挡底部胶囊');
      }
    };

    await verifyLayout({ expectTheme: 'light', selectors: [sheetPopover, triggerPill] });
    await maybeShot('01-light-desktop-sheet-inline.png');

    await b.key('.', 4);
    await b.wait('#desktop-scenes[inert]');
    await waitFor(async () => (await b.evaluate(() => document.querySelectorAll('[data-testid="inline-screen-pin"]').length)) === 0,
      'overlays===false 时隐藏被动评论图钉');
    assert.equal(await b.query(sheetPopover), true, 'overlays===false 不隐藏修改单浮层');

    await b.key('c');
    await b.wait(`${plane}[data-mode="comment"]`);
    await b.click(`${commentAuthorChip} button`);
    await waitDrawerSettled('[data-testid="global-settings-drawer"][open] [data-testid="global-settings-theme"]');
    await b.click('[data-testid="global-settings-theme"] [role="radio"][data-value="dark"]');
    await waitFor(() => b.evaluate(() => document.documentElement.dataset.theme === 'dark'), '深色主题生效');
    await b.key('Escape');
    await waitFor(async () => !await b.query('[data-testid="global-settings-drawer"][open]'), '关闭全局设置侧边栏');
    await b.click('button[aria-label="显示全部"]');
    await stable();
    const hoverHome = await getBoardPoint('home');
    await b.mouse('mouseMoved', ...hoverHome, 'none');
    await b.wait(commentPointerAvatar);
    await verifyLayout({ expectTheme: 'dark', selectors: [sheetPopover, triggerPill, commentAuthorChip, commentPointerAvatar] });
    await maybeShot('02-dark-desktop-overlays-hidden.png');

    await b.key('v');
    await b.wait(`${plane}[data-mode="edit"]`);
    await b.key('v');
    await b.wait(`${plane}[data-mode="preview"]`);
    assert.equal(await b.query('#desktop-scenes[inert]'), true, '退回 V 常态不自动恢复侧栏');
    await b.key('.', 4);
    await b.wait('#desktop-scenes:not([inert])');

    // 5. 通知 Agent -> 启动真实隔离 stdio MCP 子进程 + 验证跨项目与错会话/未绑定拒绝 -> 新建未送出草稿并验证单页刷新隔离
    const mcpBound = spawnMcpClient({
      project: projectDir,
      server: app.origin,
      profile: profileDir,
      agentId: 'agent-shop',
      sessionId: boundSessionId,
    });
    const mcpOtherProject = spawnMcpClient({
      project: otherProjectDir,
      server: app.origin,
      profile: otherProfileDir,
      agentId: 'agent-other',
      sessionId: otherSessionId,
    });
    const mcpWrongSession = spawnMcpClient({
      project: projectDir,
      server: app.origin,
      profile: profileDir,
      agentId: 'agent-shop',
      sessionId: intruderSessionId,
    });
    const mcpUnboundAgent = spawnMcpClient({
      project: projectDir,
      server: app.origin,
      profile: profileDir,
      agentId: 'agent-intruder',
      sessionId: intruderSessionId,
    });
    mcpClients.push(mcpBound, mcpOtherProject, mcpWrongSession, mcpUnboundAgent);

    await clickButtonByText('通知修改', sheetPopover);
    await waitFor(() => sendCalls.length === 1, '应通过宿主适配器派单 1 次');
    const batch1 = sendCalls[0].wokenBatchId;
    await waitFor(() => b.query(`${sheetPopover} [data-unified-state="queued"]`), '派单后显示排队状态图标');

    // 真实 stdio MCP 安全边界验证：跨项目、错误会话与未绑定 Agent 一律拒绝
    const crossProjErr = await mcpOtherProject.tool('miyoo_get_changes', { projectId, batchId: batch1 }, { fail: true });
    assert.match(crossProjErr, /PROJECT_MISMATCH|不一致|跨项目/);
    const wrongSessErr = await mcpWrongSession.tool('miyoo_get_changes', { batchId: batch1 }, { fail: true });
    assert.match(wrongSessErr, /SESSION_MISMATCH|会话/);
    const unboundErr = await mcpUnboundAgent.tool('miyoo_get_changes', { batchId: batch1 }, { fail: true });
    assert.match(unboundErr, /AGENT_UNBOUND|未绑定/);

    // 已绑定 Agent stdio MCP 读取与接单
    const got1 = await mcpBound.tool('miyoo_get_changes', { batchId: batch1 });
    assert.equal(got1.batch.items.length, 2, 'MCP miyoo_get_changes 应读取到冻结的 2 项');
    await mcpBound.tool('miyoo_ack_changes', { batchId: batch1 });
    await waitFor(() => b.query(`${sheetPopover} [data-unified-state="processing"]`), 'ack 后显示处理中状态图标');

    // 同批只报告圆角。done 后 300ms 静默自动刷新应先完成，且刷新入口依然可用。
    const radius = got1.batch.items.find(item => item.kind === 'style');
    const autoLoadsBefore = serverState.cartLoads;
    serverState.buttonRadius = '16px';
    await mcpBound.tool('miyoo_report_changes', {
      batchId: batch1, results: [{ id: radius.id, revision: radius.revision, summary: '圆角先完成' }],
    });
    const styleRow = `[data-change-item-id="${radius.id}"]`;
    const commentRow = '[data-change-item-id^="comment:"]';
    await waitFor(async () => await b.query(`${styleRow}[data-unified-state="awaiting_verify"]`) &&
      await b.query(`${commentRow}[data-unified-state="processing"]`) &&
      (await b.text(sheetPopover))?.includes('刷新验收'), '部分完成时允许刷新');
    await waitForCartRefreshReady(autoLoadsBefore + 1, '返修 #2：部分完成转 done 后触发静默自动刷新');
    assert.ok(await b.query(`${styleRow} [data-change-item-complete]`));
    assert.ok(!(await b.query(`${commentRow} [data-change-item-complete]`)));
    await maybeShot('partial-acked.png');

    // 在 batch1 已冻结并处理期间，新建未送出的 #cart-title 字号新草稿（2 -> 3 项），并证实 batch1 MCP 读不到未送出新草稿
    await b.click('button[aria-label="属性编辑"]');
    await b.wait(`${plane}[data-mode="edit"]`);
    await clickChildInFrame('cart', '#cart-title');
    await b.wait('#canvas-inspector [data-testid="selected-element"]');
    await editStyleNumericInput('排版', '字号', '24');
    await waitFor(async () => (await b.text(`${triggerPill} .change-sheet-trigger-count`))?.trim() === '3', '新增未送出草稿后工具栏入口变为 3 项修改');
    await b.focus(plane);
    await b.key('v');
    await b.wait(`${plane}[data-mode="preview"]`);

    const gotWhileDrafting = await mcpBound.tool('miyoo_get_changes', { batchId: batch1 });
    assert.equal(gotWhileDrafting.batch.items.length, 2, '新草稿未点通知前不得被 batch1 MCP 读取');

    const readSheet = () => b.evaluate(async () => (await fetch(location.pathname.replace(/\/$/, '') + '/api/changes')).json());
    const beforePartial = await readSheet();
    const previousHome = serverState.homeLoads;
    const previousCart = serverState.cartLoads;
    await clickButtonByText('刷新验收', sheetPopover);
    await waitFor(() => serverState.cartLoads === previousCart + 1, '部分完成仅刷新购物车');
    await b.wait(`${iframe('cart')}[data-miyoo-bridge="ready"]`);
    await waitFor(() => frameDom('cart', () => {
      const buy = document.querySelector('#buy-btn');
      return buy && !buy.style.borderRadius && getComputedStyle(buy).borderRadius === '16px'
        && getComputedStyle(document.querySelector('#cart-title')).fontSize === '24px';
    }), '部分完成刷新显示真实 16px 且保留未发送的 24px 字号');
    assert.equal(serverState.homeLoads, previousHome);
    assert.deepEqual((await readSheet()).data.items, beforePartial.data.items);
    assert.ok(await b.query(`${commentRow}[data-unified-state="processing"]`));
    assert.equal(sendCalls.length, 1);
    await maybeShot('partial-refresh.png');

    // 记录第二次回报到验证的真实顺序。只读采样，不代理应用请求或替它刷新。
    await b.call('Network.enable');
    const verification = [];
    const trace = [];
    const requests = new Map();
    const offSse = b.on('Network.eventSourceMessageReceived', ({ eventName, data }) => {
      if (eventName === 'changes') trace.push(['SSE', Date.now(), JSON.parse(data).etag]);
    });
    const offRequest = b.on('Network.requestWillBeSent', ({ requestId, request }) => {
      if (!request.url.startsWith(app.origin + '/' + app.slug + '/api/changes')) return;
      const match = Object.entries(request.headers).find(([key]) => key.toLowerCase() === 'if-match')?.[1];
      requests.set(requestId, [request.method, new URL(request.url).pathname, match]);
      trace.push(['request', Date.now(), ...requests.get(requestId)]);
    });
    const offResponse = b.on('Network.responseReceived', ({ requestId, response }) => {
      const original = requests.get(requestId);
      if (!original) return;
      trace.push(['response', Date.now(), ...original, response.status]);
      if (original[1].endsWith('/api/changes/verify')) verification.push(response.status);
    });
    const offFinished = b.on('Network.loadingFinished', ({ requestId }) => {
      const original = requests.get(requestId);
      if (!original) return;
      void b.call('Network.getResponseBody', { requestId }).then(({ body }) => {
        const payload = JSON.parse(body);
        trace.push(['version', Date.now(), ...original, payload.etag, payload.summary?.remaining, payload.code]);
      }).catch(() => trace.push(['body unavailable', ...original]));
    });
    await b.evaluate(() => {
      window.verifyClicks = [];
      document.addEventListener('click', event => {
        const button = event.target.closest('button');
        if (!button?.closest('[data-change-item-id]')) return;
        window.verifyClicks.push([Date.now(), event.clientX, event.clientY,
          button.closest('[data-change-item-id]').dataset.changeItemId,
          button.getAttribute('aria-label') || button.textContent.trim(),
          document.activeElement === button, document.querySelector('[data-testid="change-sheet-trigger"]')?.textContent]);
      }, true);
    });
    // 补齐件数并报告 batch1 完成，已完成的圆角不应被重复结算。
    serverState.buttonText = '去结算 (2)';
    events.hold();
    const completion = await mcpBound.tool('miyoo_report_changes', {
      batchId: batch1,
      results: got1.batch.items.map(item => ({ id: item.id, revision: item.revision, summary: '已按要求修改完成' })),
    });
    trace.push(['MCP', Date.now(), completion.applied, completion.ignored]);
    assert.deepEqual(completion.applied, got1.batch.items.filter(item => item.kind === 'comment').map(item => item.id));
    assert.deepEqual(completion.ignored, [{ id: radius.id, reason: 'stale_batch' }]);
    const completedEtag = createHash('sha256').update(await readFile(path.join(canvasDir, 'changes.json'))).digest('hex');
    assert.notEqual(completedEtag, beforePartial.etag);
    await events.waitForVersion(completedEtag);
    trace.push(['SSE held', Date.now(), completedEtag]);
    await waitFor(async () => (await b.text(sheetPopover))?.includes('刷新验收'), 'report 后同时提供刷新验收');

    // 单页刷新验收：只重载 cart；已交付 12px 圆角草稿不得覆盖上游 16px，未送出 #cart-title 24px 字号新草稿必须保留！
    const homeLoadsBefore = serverState.homeLoads;
    const cartLoadsBefore = serverState.cartLoads;
    await clickButtonByText('刷新验收', sheetPopover);
    await waitFor(() => serverState.cartLoads === cartLoadsBefore + 1, '仅当前页 cart 应重载');
    await b.wait(`${iframe('cart')}[data-miyoo-bridge="ready"]`);
    assert.equal(serverState.homeLoads, homeLoadsBefore, '相邻页面 home 不得被重载');
    assert.equal(await b.query(sheetPopover), true, '刷新当前页后修改单保持展开');

    await waitFor(async () => {
      const dom = await frameDom('cart', () => document.querySelector('#buy-btn') && document.querySelector('#cart-title') && ({
        text: document.querySelector('#buy-btn')?.textContent?.trim(),
        radius: getComputedStyle(document.querySelector('#buy-btn')).borderRadius,
        titleFontSize: getComputedStyle(document.querySelector('#cart-title')).fontSize,
      }));
      return dom?.text === '去结算 (2)' && dom.radius === '16px' && dom.titleFontSize === '24px' ? dom : null;
    }, '刷新后已交付圆角显示服务器 16px（未重放旧草稿 12px），未送出标题字号 24px 新草稿保留生效');
    assert.ok((await b.text(sheetPopover))?.includes('24px'), '修改单仍保留未送出新草稿 24px');

    // 验收第 1 项（#buy-btn 圆角）：3 -> 2
    assert.ok(await b.query(`${commentRow}[data-unified-state="processing"]`), '点击前仍为部分完成的旧视图');
    assert.equal((await b.text(`${triggerPill} .change-sheet-trigger-count`))?.trim(), '3');
    await clickButtonByText('标记已完结', '[data-change-item-id="style:cart::#buy-btn::borderRadius"]');
    try {
      await waitFor(async () => (await b.text(`${triggerPill} .change-sheet-trigger-count`))?.trim() === '2', '验收 1 项后剩余计数 3 -> 2');
    } finally {
      events.release();
      const disk = JSON.parse(await readFile(path.join(canvasDir, 'changes.json'), 'utf8'));
      const clicks = await b.evaluate(() => window.verifyClicks);
      console.log('验证时序', JSON.stringify({ trace, clicks, verification, ui: await b.text(triggerPill),
        disk: disk.items.map(item => [item.id, item.status, item.revision]) }));
      offSse();
      offRequest();
      offResponse();
      offFinished();
      await maybeShot('count-result.png');
    }
    assert.deepEqual(events.verifyRequests, ['"' + completedEtag + '"'], '原目标未变，使用最新整单版本且只验证一次');
    assert.equal(await b.evaluate(() => window.verifyClicks.filter(click => click[4] === '标记已完结').length), 1);
    assert.deepEqual(verification, [200], '一次主动验证只发送一次');
    const checked = await readSheet();
    assert.equal(checked.data.items.find(item => item.id === radius.id).status, 'verified');
    assert.equal(checked.data.items.find(item => item.selector === '#cart-title').after, '24px');
    assert.equal(checked.summary.remaining, 2);

    // 6. 评论项补评返修 + 迟到旧批回执拦截 + 发送返修与未送出新草稿 batch2 -> 深色/窄屏截图 -> 逐项验证 2 -> 1 -> 0
    await openRowComment('[data-change-item-id^="comment:"]');
    await b.wait(`${sheetPopover} [data-testid="change-sheet-reply-composer"] textarea`);
    await b.evaluate(() => {
      const input = document.querySelector('#unified-change-sheet-popover [data-testid="change-sheet-reply-composer"] textarea');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, '件数数字字号再调小到 14px');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await clickButtonByText('发送评论', sheetPopover);
    await waitFor(async () => await b.query('[data-change-item-id^="comment:"][data-unified-state="pending"]')
      && (await b.text('[data-change-item-id^="comment:"]'))?.includes('件数数字字号再调小到 14px'), '补评后评论条目更新为待返修');
    const followUpSheet = await readSheet();
    const followUpComment = followUpSheet.data.items.find(item => item.kind === 'comment');
    assert.equal(followUpComment.status, 'pending', '补评后评论条目回到 pending 状态');
    assert.equal(followUpComment.hasUnverifiedFollowUp, true, '补评后标记 hasUnverifiedFollowUp');
    assert.ok((await b.text(sheetPopover))?.includes('通知返修'), '补评后修改单底部出现通知返修');

    const commentItem1 = got1.batch.items.find(i => i.kind === 'comment');
    const stale = await mcpBound.tool('miyoo_report_changes', {
      batchId: batch1,
      results: [{ id: commentItem1.id, revision: commentItem1.revision, summary: '迟到旧回报' }],
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.ignored[0].reason, 'stale_revision');

    await clickButtonByText('通知返修', sheetPopover);
    await waitFor(() => sendCalls.length === 2, '返修应发出第 2 个批次');
    const batch2 = sendCalls[1].wokenBatchId;
    const got2 = await mcpBound.tool('miyoo_get_changes', { batchId: batch2 });
    assert.equal(got2.batch.items.length, 2, 'batch2 应冻结返修评论与待送出样式新草稿共 2 项');
    await mcpBound.tool('miyoo_ack_changes', { batchId: batch2 });

    const loadsBeforeB2Report = serverState.cartLoads;
    serverState.buttonCountStyle = '14px';
    serverState.titleFontSize = '24px';
    await mcpBound.tool('miyoo_report_changes', {
      batchId: batch2,
      results: got2.batch.items.map(item => ({ id: item.id, revision: item.revision, summary: '返修与字号调整已完成' })),
    });
    await waitFor(async () => (await b.text(sheetPopover))?.includes('刷新验收'), 'batch2 完成后进入待验收');
    await waitForCartRefreshReady(loadsBeforeB2Report + 1, 'batch2 完成后触发静默自动刷新');
    const loadsBeforeManualB2Refresh = serverState.cartLoads;
    await clickButtonByText('刷新验收', sheetPopover);
    await waitFor(() => serverState.cartLoads === loadsBeforeManualB2Refresh + 1, '手动刷新验收仍可执行');
    await b.wait(`${iframe('cart')}[data-miyoo-bridge="ready"]`);
    await verifyLayout({ expectTheme: 'dark', selectors: [sheetPopover, triggerPill] });
    await maybeShot('03-dark-desktop-rework-verify.png');

    await b.call('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
    });
    await delay(200);
    await verifyLayout({ expectTheme: 'dark', selectors: [sheetPopover, triggerPill] });
    await maybeShot('04-narrow-mobile-sheet.png');

    await b.call('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 860, deviceScaleFactor: 1, mobile: false,
    });
    // 让第二个 HTTP 客户端在补评 PATCH 发出前修改同一条目，真实触发 If-Match 冲突。
    const title = got2.batch.items.find(item => item.kind === 'style');
    const titleRow = `[data-change-item-id="${title.id}"]`;
    const input = titleRow + ' [data-testid="change-sheet-reply-composer"] textarea';
    await stable();
    // 同样让 SSE 晚到，但这次另一端修改了待验目标本身，旧点击不得验证新版本。
    events.hold();
    try {
      const before = await readSheet();
      const original = before.data.items.find(entry => entry.id === title.id);
      assert.equal(original.status, 'done');
      const changed = await b.evaluate(async ({ etag, projectId }, item) => {
        const response = await fetch(location.pathname.replace(/\/$/, '') + '/api/changes', {
          method: 'PATCH', headers: {
            'If-Match': '"' + etag + '"', 'Content-Type': 'application/json',
            'X-Miyoo-Page-Token': document.querySelector('meta[name="miyoo-page-token"]').content,
          },
          body: JSON.stringify({
            op: 'upsertStyle', projectId, sceneId: item.sceneId, selector: item.selector,
            changes: [{ prop: item.prop, before: item.before, after: '25px' }],
          }),
        });
        return { status: response.status, etag: (await response.json()).etag };
      }, { etag: before.etag, projectId }, original);
      assert.equal(changed.status, 200);
      await events.waitForVersion(changed.etag);
      assert.ok((await b.text(titleRow)).includes('24px'));
      const attempts = events.verifyRequests.length;
      await clickButtonByText('标记已完结', titleRow);
      await waitFor(async () => (await b.text(sheetPopover))?.includes('待验条目已变化'), '要求重新核对目标');
      const latest = await readSheet();
      const updated = latest.data.items.find(item => item.id === title.id);
      assert.equal(latest.etag, changed.etag);
      assert.equal(updated.status, 'pending');
      assert.equal(updated.revision, original.revision + 1);
      assert.equal(updated.after, '25px');
      assert.equal(events.verifyRequests.length, attempts, '目标版本已变，不得发出验证请求');
      assert.equal(sendCalls.length, 2);
      console.log('实测 目标版本已变，原验证点击未发 POST，保留新版本', updated.revision, updated.after);
    } finally {
      events.release();
    }
    await openRowComment(titleRow);
    await b.wait(input);
    await b.fill(input, '字号');
    await b.call('Network.enable');
    const conflicts = [];
    const offNetwork = b.on('Network.responseReceived', ({ response }) => {
      if (response.url.endsWith('/api/changes') && response.status === 409) conflicts.push(response.status);
    });
    let paused;
    const continued = [];
    const offFetch = b.on('Fetch.requestPaused', ({ request, requestId }) => {
      if (!paused && request.method === 'PATCH') paused = requestId;
      else continued.push(b.call('Fetch.continueRequest', { requestId }));
    });
    await b.call('Fetch.enable', { patterns: [{ urlPattern: app.origin + '/' + app.slug + '/api/changes' }] });
    await clickButtonByText('发送评论', titleRow);
    await waitFor(() => paused, '拦住首个补评请求');
    const second = await b.evaluate(async id => {
      const { etag, projectId, data } = await (await fetch(location.pathname.replace(/\/$/, '') + '/api/changes')).json();
      const item = data.items.find(entry => entry.id === id);
      const response = await fetch(location.pathname.replace(/\/$/, '') + '/api/changes', {
        method: 'PATCH', headers: {
          'If-Match': '"' + etag + '"', 'Content-Type': 'application/json',
          'X-Miyoo-Page-Token': document.querySelector('meta[name="miyoo-page-token"]').content,
        },
        body: JSON.stringify({
          op: 'upsertStyle', projectId, sceneId: item.sceneId, selector: item.selector,
          changes: [{ prop: item.prop, before: item.before, after: '26px', token: 'var(--title-size)' }],
          note: '调整字号',
        }),
      });
      return response.status;
    }, title.id);
    assert.equal(second, 200);
    await b.call('Fetch.continueRequest', { requestId: paused });
    await waitFor(async () => !(await b.query(input)), '冲突重试保存成功');
    offFetch();
    await Promise.all(continued);
    await b.call('Fetch.disable');
    offNetwork();
    assert.deepEqual(conflicts, [409]);
    await openRowComment(titleRow);
    await b.wait(input);
    await b.fill(input, '字号');
    await clickButtonByText('发送评论', titleRow);
    await waitFor(async () => !(await b.query(input)), '相同意见再次追加');
    const expectedNote = '调整字号\n字号\n字号';
    const savedTitle = (await readSheet()).data.items.find(item => item.id === title.id);
    assert.equal(savedTitle.note, expectedNote);
    assert.equal(savedTitle.after, '26px');
    assert.equal(savedTitle.token, 'var(--title-size)');
    assert.equal(sendCalls.length, 2);
    await b.call('Page.reload');
    await b.wait(`${iframe('cart')}[data-miyoo-bridge="ready"]`);
    await b.wait(triggerPill);
    await b.click(triggerPill);
    await b.wait(titleRow);
    assert.equal((await readSheet()).data.items.find(item => item.id === title.id).note, expectedNote);
    await maybeShot('style-conflict-saved.png');
    await clickButtonByText('通知返修', sheetPopover);
    await waitFor(() => sendCalls.length === 3, '属性补评仅主动交付一次');
    const batchId = sendCalls.at(-1).wokenBatchId;
    const followUp = await mcpBound.tool('miyoo_get_changes', { batchId });
    assert.deepEqual(followUp.batch.items.map(({ id, after, token, note }) => ({ id, after, token, note })), [
      { id: title.id, after: '26px', token: 'var(--title-size)', note: expectedNote },
    ]);
    await mcpBound.tool('miyoo_ack_changes', { batchId });
    const loadsBeforeReworkDone = serverState.cartLoads;
    serverState.titleFontSize = '26px';
    await mcpBound.tool('miyoo_report_changes', {
      batchId, results: [{ id: title.id, revision: savedTitle.revision, summary: '保留最新意见' }],
    });
    await waitFor(() => b.query(`${titleRow} [data-change-item-complete]`), '原条目可继续验收');
    await waitForCartRefreshReady(loadsBeforeReworkDone + 1, '返修 done 后静默自动刷新');
    if (await b.query(titleRow + '[data-selected]')) {
      await b.click(titleRow + ' .comment-entry-body-button');
      await waitFor(async () => !(await b.query(titleRow + '[data-selected]')), '取消旧选中');
    }
    await b.click(titleRow + ' .comment-entry-body-button');
    await b.wait(titleRow + '[data-selected]');
    await stable();
    const loads = serverState.cartLoads;
    await clickButtonByText('刷新验收', sheetPopover);
    await waitFor(() => serverState.cartLoads === loads + 1, '刷新返修后的购物车');
    await b.wait(`${iframe('cart')}[data-miyoo-bridge="ready"]`);
    await waitFor(() => frameDom('cart', () => {
      const el = document.querySelector('#cart-title');
      return el && getComputedStyle(el).fontSize === '26px' && !el.style.fontSize;
    }), '显示上游最新字号');
    console.log('实测 部分完成刷新、双客户端 409、重复补评、刷新保留和原属性单项返修通过');
    await clickButtonByText('标记已完结', '[data-change-item-id="style:cart::#cart-title::fontSize"]');
    await waitFor(async () => (await b.text(`${triggerPill} .change-sheet-trigger-count`))?.trim() === '1', '逐项验证 2 -> 1');
    await clickButtonByText('标记已完结', '[data-change-item-id^="comment:"]');
    await waitFor(async () => (await b.evaluate(sel => document.querySelector(sel)?.dataset.mode, triggerPill)) === 'history'
      && (await b.text(triggerPill))?.trim() === ''
      && !(await b.query(sheetPopover)),
      '全部验证后 1 -> 0 胶囊切换为 history 正圆态且浮层自动收起');

    // 7. 派单失败（definiteNotSent）与发送超时（unconfirmed）+ 校验回执 + 确认风险废止重发
    await b.key('c');
    await b.wait(`${plane}[data-mode="comment"]`);
    // 上一步定位了购物车，先用画布命令让首页回到可点击区域。
    await b.click('button[aria-label="显示全部"]');
    await stable();
    const ptHome = await getBoardPoint('home', 0.5, 0.45);
    assert.equal(await b.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('[data-board]')?.dataset.board,
      ptHome), 'home');
    await b.clickAt(...ptHome);
    await b.wait(inlineComposer);
    await b.insert('首页标题再加粗一点');
    await b.key('Enter', 4);
    await b.wait(inlineBubble);
    await b.key('Escape');
    await b.key('v');

    await b.click(triggerPill);
    await b.wait(sheetPopover);

    hostMode = 'preflight-fail';
    const sendsBeforeFail = sendCalls.length;
    await clickButtonByText('通知修改', sheetPopover);
    await waitFor(async () => (await b.text(sheetPopover))?.includes('模拟宿主离线'), '预检失败提示保留');
    assert.equal(sendCalls.length, sendsBeforeFail, '预检失败不得调用 hostAdapter.send');

    hostMode = 'send-timeout';
    await clickButtonByText('重试通知', sheetPopover);
    await waitFor(async () => (await b.text(sheetPopover))?.includes('重新确认'), '发送超时后出现 unconfirmed 恢复操作');
    assert.ok((await b.text(sheetPopover))?.includes('放弃重发'));

    const sendsBeforeSafeRetry = sendCalls.length;
    await clickButtonByText('重新确认', sheetPopover);
    await delay(150);
    assert.equal(sendCalls.length, sendsBeforeSafeRetry, 'unconfirmed 重新确认不得盲重发');

    hostMode = 'ok';
    await clickButtonByText('放弃重发', sheetPopover);
    await b.wait('dialog[open], [role="alertdialog"]');
    await delay(150);
    await clickButtonByText('确认放弃并重发', 'dialog[open], [role="alertdialog"]');
    await waitFor(() => sendCalls.length === sendsBeforeSafeRetry + 1, '显式确认风险并废止后应重新发送新批次');
    await waitFor(() => b.query(`${sheetPopover} [data-unified-state="queued"]`), '废止重发后进入排队态');

    const batch3 = sendCalls.at(-1).wokenBatchId;
    const got3 = await mcpBound.tool('miyoo_get_changes', { batchId: batch3 });
    assert.equal(got3.batch.items.length, 1, '废止重发新批次可通过真实 stdio MCP 读取');

    console.log('实测 统一修改单与就地评论 Stage B3 真 stdio MCP + Chromium CDP E2E 全链路通过');

    async function runCheckout() {
      const name = theme + (narrow ? '-390' : '-1280');
      const shot = step => maybeShot(name + '-' + step + '.png');
      const style = '[data-change-item-id="style:cart::#buy-btn::borderRadius"]';
      const comment = '[data-change-item-id^="comment:"]';
      const count = async expected => {
        await waitFor(async () => {
          const text = (await b.text(`${triggerPill} .change-sheet-trigger-count`))?.trim() ?? '';
          const mode = await b.evaluate(sel => document.querySelector(sel)?.dataset.mode, triggerPill);
          return expected ? text === String(expected) : text === '' && mode !== 'changes';
        }, '待办数 ' + expected);
        await stable();
        const info = await b.evaluate(() => {
          const result = [];
          for (const node of document.querySelectorAll('.change-sheet-trigger-count')) {
            const range = new Range();
            range.selectNodeContents(node);
            const r = range.getBoundingClientRect();
            const outer = (node.closest('.change-sheet-trigger') ?? node.parentElement).getBoundingClientRect();
            const lines = new Set([...range.getClientRects()].map(line => Math.round(line.top)));
            result.push([node.textContent, node.checkVisibility({ opacityProperty: true }) && lines.size === 1 &&
              r.left >= outer.left && r.right <= outer.right && r.left >= 0 && r.right <= innerWidth &&
              r.top >= 0 && r.bottom <= innerHeight && node.scrollWidth <= node.clientWidth + 1 || [node.clientWidth, node.scrollWidth, lines.size, r.toJSON(), outer.toJSON()]]);
          }
          return result;
        });
        assert.deepEqual(info, expected ? [[String(expected), true]] : []);
        console.log(name, JSON.stringify(info));
      };
      const assertTarget = async () => {
        await stable();
        const point = await childPoint('cart', '#buy-btn');
        const result = await b.evaluate((sel, x, y) => {
          const hit = document.elementFromPoint(x, y);
          const sheet = document.querySelector('#unified-change-sheet-popover')?.getBoundingClientRect();
          const tools = document.querySelector('.canvas-controls').getBoundingClientRect();
          return { hit: hit?.matches(sel), top: hit?.tagName, x, y,
            clear: !sheet || sheet.right + 7 <= tools.left || sheet.bottom <= tools.top || sheet.top >= tools.bottom };
        }, iframe('cart'), ...point);
        assert.ok(result.hit && result.clear, JSON.stringify(result));
        assert.equal(await frameDom('cart', () => {
          const target = document.querySelector('#buy-btn');
          const rect = target.getBoundingClientRect();
          return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === target;
        }), true);
      };
      const hidden = () => b.wait('.canvas-controls button[aria-label^="显示"][aria-pressed="true"]');
      if (narrow) await b.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      await b.click('button[aria-label^="隐藏"][aria-keyshortcuts]');
      await hidden();
      await b.click('button[aria-label="聚焦当前页面"]');
      await stable();
      assert.equal(await b.evaluate(() => document.documentElement.dataset.theme), theme);
      await count(0);
      await b.key('c');
      await b.click(commentAuthorChip + ' button');
      const profileMenuItem = await waitFor(() => b.evaluate(() => {
        const el = [...document.querySelectorAll('[role="menuitem"]')].find(node => node.textContent?.trim() === '个人信息' && node.getBoundingClientRect().width > 0);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return [r.x + r.width / 2, r.y + r.height / 2];
      }), '展开全局设置菜单项「个人信息」');
      await b.clickAt(...profileMenuItem);
      const author = '[data-testid="review-author-popover"]';
      await b.wait(author + ' input');
      await b.fill(author + ' input', '测试作者');
      await waitFor(() => b.evaluate(() => {
        const images = [...document.querySelectorAll('.review-portrait-option img')];
        return images.length === 6 && new Set(images.map(img => img.src)).size === 6 &&
          images.every(img => img.naturalWidth === img.naturalHeight && img.naturalWidth === 96 && img.width === img.height);
      }), '打包六款插画完整解码');
      if (!narrow && theme === 'light') {
        const upload = async file => {
          const { root } = await b.call('DOM.getDocument');
          const { nodeId } = await b.call('DOM.querySelector', { nodeId: root.nodeId, selector: author + ' input[type=file]' });
          await b.call('DOM.setFileInputFiles', { nodeId, files: [file] });
        };
        for (const [filename, contents, error] of [
          ['invalid.txt', '无效类型', '仅支持'],
          ['invalid.png', '无效图片', '损坏'],
          ['oversized.png', Buffer.alloc(2 * 1024 * 1024 + 1), '2 MiB'],
        ]) {
          const file = path.join(tempRoot, filename);
          await writeFile(file, contents);
          await upload(file);
          await waitFor(async () => (await b.text(author))?.includes(error), filename + ' 被拒');
        }
        const uploaded = new Set();
        for (const index of [1, 2]) {
          await upload(fileURLToPath(new URL('../assets/portraits/miyoo-' + index + '.png', import.meta.url)));
          await waitFor(() => b.evaluate(sel => {
            const image = document.querySelector('[data-testid="global-settings-trigger"] img');
            return image?.naturalWidth === 128 && image.offsetWidth === image.offsetHeight &&
              document.querySelector(sel).textContent.includes('更换头像');
          }, author), '上传圆头像');
          await stable();
          uploaded.add(await b.evaluate(() => document.querySelector('[data-testid="global-settings-trigger"] img').src));
        }
        assert.equal(uploaded.size, 2, '两次上传须实际替换头像');
        await shot('01-upload');
      }
      await b.click('[data-portrait-id="miyoo-3"]');
      await shot('01-avatar');
      await b.key('Escape');
      await b.focus(plane);
      await b.click('button[aria-label="属性编辑"]');
      await b.wait(iframe('cart') + '[data-interactive="true"]');
      await stable();
      await assertTarget();
      await clickChildInFrame('cart', '#buy-btn');
      await b.wait('[data-testid="selected-element"]');
      assert.equal(await b.query('[aria-label="字段筛选"]'), false);
      await editStyleNumericInput('外观', '圆角', '12');
      await count(1);
      await hidden();
      if (!narrow) {
        await assertTarget();
        for (let i = 0; i < 2; i++) {
          await b.key('.', 4);
          await stable();
          assert.equal(await b.query('#desktop-scenes[inert]'), i === 1);
          await b.wait('[data-testid="selected-element"]');
          await assertTarget();
          await shot(i ? '02-edit-rehidden' : '02-edit-restored');
        }
      }
      await shot('02-edit-hidden');
      if (narrow) {
        await b.click('button[aria-label="关闭检查器"]');
        await waitFor(async () => !await b.query('dialog[open]'), '窄屏属性抽屉关闭');
        await stable();
      }
      await b.focus(plane);
      await b.key('c');
      await b.wait(commentAuthorChip);
      await stable();
      await clickChildInFrame('cart', '#buy-btn');
      await b.wait(inlineComposer + ' textarea');
      assert.ok(await b.evaluate(sel => document.activeElement.matches(sel), inlineComposer + ' textarea'));
      await b.insert('显示已选件数');
      for (let i = 0; i < 2; i++) {
        await b.click('.canvas-controls button[aria-keyshortcuts="Meta+. Tab"]');
        await stable();
        assert.equal(await b.evaluate(sel => document.activeElement === document.querySelector(sel)
          && document.activeElement.value === '显示已选件数', inlineComposer + ' textarea'), true);
      }
      await hidden();
      await shot('03-inline-hidden');
      await b.key('Enter', 4);
      await b.wait(inlineBubble);
      await count(2);
      assert.match(await b.text(inlineBubble), /测试作者.*显示已选件数/);
      assert.equal(await b.query(sheetPopover), false);
      assert.equal(await b.query(inlineBubble + ' textarea'), false);
      await b.click(inlineBubble + ' .canvas-annotation-message');
      await b.wait(inlineBubble + ' textarea');
      assert.ok(await b.evaluate(sel => document.activeElement.matches(sel), inlineBubble + ' textarea'));
      await b.insert('仅在有选中商品时显示');
      await b.key('Enter');
      await waitFor(async () => (await b.text(inlineBubble)).includes('仅在有选中商品时显示'), '原地补评');
      await count(2);
      assert.equal(sendCalls.length, 0);
      await shot('04-discussion');
      assert.ok(await b.evaluate(() => {
        const avatars = [...document.querySelectorAll('.canvas-inline-card img.review-avatar, .canvas-screen-pin[aria-pressed="true"] img')];
        return avatars.length >= 4 && avatars.every(img => img.complete && img.naturalWidth &&
          img.width === img.height && img.src === avatars[0].src);
      }), '落点、作者和回复为同一圆头像');
      await b.click('button[aria-label="收起讨论"]');
      await b.focus(plane);
      await b.key('v');
      await hidden();
      await b.click(triggerPill);
      await b.wait(style);
      await b.wait(comment);
      if (!(await b.query(style + '[data-selected]'))) await b.click(style + ' .comment-entry-body-button');
      await b.wait(style + '[data-selected]');
      await stable();
      await assertTarget();
      assert.equal(await b.evaluate(() => document.querySelectorAll('.change-sheet-element-group').length), 1,
        '同一页面同一元素的属性和备注归入同组');
      await shot('05-sheet-before');
      const [x, y] = await childPoint('cart', '#buy-btn');
      await b.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: 28 });
      const scroll = await waitFor(() => frameDom('cart', () => scrollY || null), '验收前滚动当前页');
      await stable();
      const client = spawnMcpClient({ project: projectDir, server: app.origin, profile: profileDir,
        agentId: 'agent-shop', sessionId: boundSessionId });
      mcpClients.push(client);
      const listed = await client.rpc('tools/list', {});
      const available = listed.result.tools.map(tool => tool.name);
      for (const tool of ['miyoo_get_changes', 'miyoo_ack_changes', 'miyoo_report_changes']) assert.ok(available.includes(tool));
      console.log(packaged ? '实测 dist 服务和 MCP 三工具' : '实测源码服务和 MCP 三工具');
      async function deliver(label, expected) {
        const previous = sendCalls.length;
        await clickButtonByText(label, sheetPopover);
        await waitFor(() => sendCalls.length === previous + 1, '宿主一次通知');
        const batchId = sendCalls.at(-1).wokenBatchId;
        const { batch } = await client.tool('miyoo_get_changes', { batchId });
        assert.deepEqual(batch.items.map(item => item.kind).sort(), expected);
        const note = batch.items.find(item => item.kind === 'comment');
        assert.equal(note.text, '显示已选件数');
        assert.equal(note.replies[0].text, '仅在有选中商品时显示');
        if (previous) assert.equal(note.replies.at(-1).text, '应显示去结算 (2)');
        else {
          const radius = batch.items.find(item => item.kind === 'style');
          assert.deepEqual([radius.before, radius.after], ['4px', '12px']);
        }
        await client.tool('miyoo_ack_changes', { batchId });
        const loadsBeforeDeliverDone = serverState.cartLoads;
        await client.tool('miyoo_report_changes', {
          batchId, results: batch.items.map(({ id, revision }) => ({ id, revision, summary: '请核对' })),
        });
        await waitForCartRefreshReady(loadsBeforeDeliverDone + 1, 'done 后触发静默自动刷新');
        assert.equal(sendCalls.length, previous + 1);
      }
      async function refresh(text) {
        const previous = serverState.cartLoads;
        const other = serverState.homeLoads;
        const camera = () => b.evaluate(() => document.querySelector('.react-flow__viewport').style.transform);
        const view = await camera();
        await clickButtonByText('刷新验收', sheetPopover);
        await waitFor(() => serverState.cartLoads === previous + 1, '刷新当前页');
        await waitFor(async () => await frameDom('cart', (text, loads) => {
          const button = document.querySelector('#buy-btn');
          return button?.textContent === text && button.closest('main').dataset.loads === String(loads) &&
            getComputedStyle(button).borderRadius === '12px' && !button.style.borderRadius;
        }, text, previous + 1), '服务端真实实现，无本地圆角覆盖');
        await stable();
        await waitFor(async () => (await frameDom('cart', () => scrollY)) === scroll, '刷新后恢复滚动位置');
        assert.equal(await camera(), view);
        assert.equal(serverState.homeLoads, other);
        await assertTarget();
      }
      await deliver('通知修改', ['comment', 'style']);
      serverState.buttonRadius = '12px';
      await refresh('去结算');
      await count(2);
      await shot('06-refresh-missing');
      await clickButtonByText('标记已完结', style);
      await count(1);
      await b.wait(comment + '[data-selected]');
      await openRowComment(comment);
      await b.wait(comment + ' [data-testid="change-sheet-reply-composer"] textarea');
      await b.fill(comment + ' [data-testid="change-sheet-reply-composer"] textarea', '应显示去结算 (2)');
      await clickButtonByText('发送评论', comment);
      await waitFor(async () => await b.query(comment + '[data-unified-state="pending"]')
        && (await b.text(comment))?.includes('应显示去结算 (2)'), '原评论待返修');
      assert.equal(sendCalls.length, 1);
      await shot('07-rework');
      await deliver('通知返修', ['comment']);
      serverState.buttonText = '去结算 (2)';
      await refresh('去结算 (2)');
      await shot('08-refresh-fixed');
      await clickButtonByText('标记已完结', comment);
      await waitFor(async () => (await b.evaluate(sel => document.querySelector(sel)?.dataset.mode, triggerPill)) === 'history' && (await b.text(triggerPill))?.trim() === '', '全部验证后 1 -> 0 胶囊切换为 history 正圆态');
      assert.equal(await b.query(sheetPopover), false);
      assert.equal(sendCalls.length, 2);
      await shot('09-zero');
      await b.key('c');
      assert.equal(await b.evaluate(sel => document.querySelector(sel)?.textContent?.includes('查看历史') ?? false, commentAuthorChip), false, '右上角不再显示查看历史按钮');
      await waitFor(async () => (await b.evaluate(sel => document.querySelector(sel)?.dataset.mode, triggerPill)) === 'history' && (await b.text(triggerPill))?.trim() === '', '左下角合体胶囊切换为 history 正圆态');
      const alignment = await b.evaluate(() => {
        const hist = document.querySelector('[data-testid="change-sheet-trigger"]');
        const globe = document.querySelector('.workspace-top-actions button[aria-label="在系统浏览器打开"]');
        const avatar = document.querySelector('.workspace-top-actions [data-testid="comment-author-chip"] button');
        const histBox = hist.getBoundingClientRect();
        const globeBox = globe.getBoundingClientRect();
        const avatarBox = avatar.getBoundingClientRect();
        return {
          hasPlaceholderSvg: Boolean(hist.querySelector('.agent-placeholder-circle svg')),
          hasCount: Boolean(hist.querySelector('.change-sheet-trigger-count')),
          squareCircle: Math.abs(histBox.width - 28) <= 1 && Math.abs(histBox.height - 28) <= 1,
          topAligned: Math.abs(globeBox.top - avatarBox.top) <= 2 && Boolean(avatar.closest('.workspace-top-actions')),
        };
      });
      assert.deepEqual(alignment, { hasPlaceholderSvg: true, hasCount: false, squareCircle: true, topAligned: true }, JSON.stringify(alignment));
      await b.click(triggerPill);
      await waitFor(async () => (await b.evaluate(() => document.querySelectorAll('[data-change-item-id]').length)) === 0, '全部验收后待办面板不再展示已验收条目');
      await waitFor(async () => ((await b.text(sheetPopover)) ?? '').includes('当前项目暂无待改项'), '待办清空后显示空状态');
      await shot('10-empty');
      await b.call('Page.reload');
      await b.wait(plane);
      await b.wait(iframe('cart') + '[data-miyoo-bridge="ready"]');
      await b.key('c');
      await b.click(commentAuthorChip + ' button');
      await waitDrawerSettled('[data-testid="global-settings-drawer"][open] [data-testid="global-settings-profile-panel"] input');
      await waitFor(async () => (await b.evaluate(() => document.querySelector('[data-testid="global-settings-profile-panel"] input')?.value)) === '测试作者', '刷新保留作者');
      await b.key('Escape');
      await b.click(triggerPill);
      await waitFor(async () => (await b.evaluate(() => document.querySelectorAll('[data-change-item-id]').length)) === 0, '刷新后待办面板仍不展示已验收条目');
      assert.equal(sendCalls.length, 2);
      await b.click(sheetPopover + ' button[aria-label="关闭"]');
      await b.focus(plane);
      await b.key('c');
      await b.wait(commentAuthorChip);
      await stable();
      const edge = await getBoardPoint('cart', 0.05, 0.94);
      await b.clickAt(...edge);
      await b.wait(inlineComposer + ' textarea');
      await stable();
      assert.ok(await b.evaluate(sel => {
        const box = document.querySelector(sel).getBoundingClientRect();
        const pin = document.querySelector('[data-testid="inline-draft-pin"]').getBoundingClientRect();
        const tools = document.querySelector('.canvas-controls').getBoundingClientRect();
        return box.left >= 0 && box.top >= 0 && box.bottom <= innerHeight && box.right <= tools.left &&
          (box.right <= pin.left || box.left >= pin.right || box.bottom <= pin.top || box.top >= pin.bottom);
      }, inlineComposer), '边缘输入完整可见，避开头像和工具条');
      await shot('11-edge');
      await b.key('Escape');
      await waitFor(async () => (await b.evaluate(sel => document.querySelector(sel)?.dataset.mode, triggerPill)) === 'history' && (await b.text(triggerPill))?.trim() === '', '边缘输入取消后仍保持 history 正圆态入口');
      console.log('实测', name, '隐藏辅助购物车闭环、真实隔离 stdio MCP 两次取单、返修只交付原评论、人工验证归零与历史可查');
    }
  });
} finally {
  await Promise.allSettled(mcpClients.map(client => client.close()));
  await app?.close();
  upstreamHome.close();
  upstreamCart.close();
  if (oldHome === undefined) delete process.env.MIYOO_HOME;
  else process.env.MIYOO_HOME = oldHome;
  await rm(tempRoot, { recursive: true, force: true });
}
