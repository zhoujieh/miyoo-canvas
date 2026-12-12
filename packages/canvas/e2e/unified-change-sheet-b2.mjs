import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { start } from '../../server/server.mjs';
import { projectIdFor } from '../../server/project-location.mjs';
import { agentAckChanges, agentGetChanges, agentReportChanges } from '../../server/changes.mjs';
import { waitFor, withBrowser } from './cdp.mjs';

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
const passivePin = '[data-testid="inline-screen-pin"]';

const serverState = {
  homeLoads: 0,
  cartLoads: 0,
  buttonRadius: '4px',
  buttonText: '去结算',
  buttonCountStyle: '16px',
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
      h1{font-size:20px;margin:0 0 16px}
      #buy-btn{display:inline-flex;align-items:center;justify-content:center;padding:10px 18px;border:0;background:#111827;color:#ffffff;font-size:${serverState.buttonCountStyle};border-radius:${serverState.buttonRadius};cursor:pointer}</style>
      <main data-loads="${serverState.cartLoads}">
        <h1 id="cart-title">我的购物车</h1>
        <p>共 2 件商品 · 合计 ¥198.00</p>
        <button id="buy-btn" type="button" data-testid="buy-btn">${serverState.buttonText}</button>
      </main></html>`);
  }
  res.writeHead(404).end('not found');
});

const tempRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-b2-e2e-')));
const projectDir = path.join(tempRoot, 'project');
const canvasDir = path.join(projectDir, 'canvas');
const miyooHome = path.join(tempRoot, 'miyoo-home');
const projectId = projectIdFor(projectDir);
const profileDir = path.join(miyooHome, 'projects', projectId);
const chromeDir = path.join(tempRoot, 'chrome');
const oldHome = process.env.MIYOO_HOME;

let app;
try {
  await Promise.all([
    mkdir(canvasDir, { recursive: true }),
    mkdir(profileDir, { recursive: true }),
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
    name: '商城 B2 验证项目',
    services: [
      { id: 'shop-web', origin: homeOrigin, proxy: true },
      { id: 'cart-web', origin: cartOrigin, proxy: true },
    ],
    policy: { liveBudget: { maxFrames: 10, areaRatio: 1 } },
    'x-agent-bindings': {
      defaultAgent: {
        agentId: 'agent-cart',
        label: '购物车前端 Agent',
        host: 'orca',
        sessionId: 'orca_session_id:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      },
      services: {
        'shop-web': {
          agentId: 'agent-cart',
          label: '购物车前端 Agent',
          host: 'orca',
          sessionId: 'orca_session_id:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        },
        'cart-web': {
          agentId: 'agent-cart',
          label: '购物车前端 Agent',
          host: 'orca',
          sessionId: 'orca_session_id:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        },
      },
    },
  }, null, 2));

  await writeFile(path.join(canvasDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '统一修改单 Stage B2 E2E',
    defaults: { device: { w: 390, h: 640 } },
    groups: [{ id: 'flow-shop', title: '购物主流程', kind: 'flow' }],
    scenes: [
      { id: 'home', parent: 'flow-shop', title: '商城首页', source: { kind: 'url', service: 'shop-web', path: '/home' } },
      { id: 'cart', parent: 'flow-shop', title: '购物车', source: { kind: 'url', service: 'cart-web', path: '/cart' } },
    ],
    links: [{ id: 'l-home-cart', from: 'home', to: 'cart', kind: 'navigate' }],
  }, null, 2));

  await writeFile(path.join(canvasDir, 'layout.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: {
      home: { x: 0, y: 0 },
      cart: { x: 480, y: 0 },
    },
  }, null, 2));

  await writeFile(path.join(canvasDir, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [],
  }, null, 2));

  let hostMode = 'ok';
  const sendCalls = [];
  const hostAdapter = {
    name: 'orca',
    async inspectSession() {
      if (hostMode === 'preflight-fail') {
        throw Object.assign(new Error('模拟宿主离线'), { code: 'ECONNREFUSED' });
      }
      return { ok: true, verified: true };
    },
    async send({ sessionId, text, retryRequestId }) {
      const batchId = String(text ?? '').match(/\bbatch-[a-zA-Z0-9-]+\b/)?.[0] ?? null;
      sendCalls.push({
        sessionId,
        batchId,
        retryRequestId,
        text,
      });
      if (hostMode === 'send-timeout') {
        throw Object.assign(new Error('模拟宿主回执超时'), { code: 'ETIMEDOUT', killed: true });
      }
      return { ok: true, accepted: true, requestId: `req-${sendCalls.length}`, retryRequestId };
    },
  };

  process.env.MIYOO_HOME = miyooHome;
  app = await start({ project: projectDir, profile: profileDir, port: 0, hostAdapter });
  const caller = {
    agentId: 'agent-cart',
    sessionId: 'orca_session_id:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  };

  await withBrowser(chromeDir, async b => {
    await b.call('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 860, deviceScaleFactor: 1, mobile: false,
    });
    await b.call('Page.navigate', { url: app.origin });
    try {
      await b.wait(plane);
      await b.wait(`${iframe('home')}[data-miyoo-bridge="ready"]`);
      await b.wait(`${iframe('cart')}[data-miyoo-bridge="ready"]`);
    } catch (err) {
      const diag = await b.evaluate(() => ({
        bodyText: document.body.innerText.slice(0, 600),
        html: document.body.innerHTML.slice(0, 600),
        iframes: [...document.querySelectorAll('iframe')].map(f => ({
          board: f.closest('[data-board]')?.dataset.board,
          src: f.getAttribute('src'),
          bridge: f.getAttribute('data-miyoo-bridge'),
        })),
      }));
      console.error('E2E_DIAG:', JSON.stringify(diag), 'consoleIssues:', b.consoleIssues);
      throw err;
    }

    const maybeShot = async name => {
      if (shotDir) await b.shot(path.join(shotDir, name));
    };

    const clickButtonByText = async (label, scope = 'body') => {
      const coords = await waitFor(() => b.evaluate((lbl, sc) => {
        const root = document.querySelector(sc) ?? document;
        const btn = [...root.querySelectorAll('button')].find(node =>
          node.getClientRects().length
          && !node.matches(':disabled, [aria-disabled="true"]')
          && (node.textContent.trim() === lbl || node.getAttribute('aria-label') === lbl));
        if (!btn) return null;
        btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const rect = btn.getBoundingClientRect();
        return [rect.x + rect.width / 2, rect.y + rect.height / 2];
      }, label, scope), `点击按钮「${label}」`);
      await b.clickAt(...coords);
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
          worldName: 'miyoo-b2-test',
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

    // 1. 初始 0 项状态：左下角不显示胶囊；右上角无旧「属性 / 修改单」「查看评审」；点击画板保留 #9 浮动面板
    assert.equal(await b.query(triggerPill), false, '0 项时左下角胶囊应隐藏');
    assert.equal(await b.query('button[aria-label="属性 / 修改单"]'), false, '旧属性/修改单按钮必须移除');
    assert.equal(await b.query('button[aria-label="查看评审"]'), false, '旧查看评审按钮必须移除');
    assert.equal(await b.query('#canvas-inspector[inert]'), true, '首次加载属性面板应保持收起');

    await b.click(`${board('cart')} .board-title`);
    await b.wait('#canvas-inspector.desktop-panel--floating:not([inert])');
    await b.wait('#canvas-inspector .ui-board-properties [aria-label="画板宽度"]');
    await b.click('#canvas-inspector button[aria-label="关闭检查器"]');
    await b.wait('#canvas-inspector[inert]');

    // 2. 零修改先修改评论作者头像与昵称，再切 C 模式添加评论（Enter 提交、Shift+Enter 换行、空白禁发）
    await b.key('c');
    await b.wait(`${plane}[data-mode="comment"]`);
    await b.wait(commentAuthorChip);
    const ptHomeHover = await getBoardPoint('home', 0.5, 0.5);
    const ptCart = await getBoardPoint('cart', 0.5, 0.52);
    await b.mouse('mouseMoved', ptHomeHover[0], ptHomeHover[1], 'none');
    await b.wait(commentPointerAvatar);

    await b.click(`${commentAuthorChip} button`);
    const nameInput = await waitFor(() => b.evaluate(() => {
      const input = document.querySelector('[popover]:popover-open input[type="text"], [popover]:popover-open input:not([type="file"])');
      return input ? true : false;
    }), '打开作者昵称输入框');
    assert.equal(nameInput, true);
    await b.click('[popover]:popover-open input');
    await b.evaluate(() => document.querySelector('[popover]:popover-open input').select());
    await b.insert('阿杰');
    const presetCoords = await waitFor(() => b.evaluate(() => {
      const btns = [...document.querySelectorAll('[popover]:popover-open .review-portrait-option')];
      const target = btns[1] ?? btns[0];
      if (!target) return null;
      const r = target.getBoundingClientRect();
      return [r.x + r.width / 2, r.y + r.height / 2];
    }), '找到头像预设按钮');
    await b.clickAt(...presetCoords);
    await b.key('Escape');
    await waitFor(async () => (await b.text(commentAuthorChip))?.includes('阿杰'), '作者昵称更新为阿杰');

    // 在 cart 画板落点打开磨砂输入条
    await b.clickAt(ptCart[0], ptCart[1]);
    await b.wait(inlineComposer);
    assert.equal(await b.text(inlineComposer).then(t => t.includes('新建标注')), false, '不应出现新建标注标题');
    // 空白禁发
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
    await b.key('Enter');
    await b.wait(inlineBubble);
    try {
      await waitFor(async () => (await b.text(triggerPill))?.includes('1 项修改'), '胶囊应更新为 1 项修改');
    } catch (err) {
      const diag = await b.evaluate(async () => ({
        pill: document.querySelector('[data-testid="change-sheet-trigger"]')?.outerHTML ?? null,
        statusLeft: document.querySelector('.workspace-statusbar')?.innerText ?? null,
        changes: await (await fetch('/api/changes')).json(),
      }));
      console.error('PILL_DIAG:', JSON.stringify(diag, null, 2));
      throw err;
    }
    await b.key('Escape');

    // 3. 切到 V 编辑元素模式修改 #buy-btn 圆角 4px -> 12px（2 项修改），并验证同属性连续修改不重复计项
    await b.key('v');
    await b.wait(`${plane}[data-mode="edit"]`);
    await b.wait(`${iframe('cart')}[data-interactive="true"]`);
    const buyBtnCoords = await waitFor(async () => {
      const [x, y, w, h] = await frameDom('cart', () => {
        const el = document.querySelector('#buy-btn');
        const r = el.getBoundingClientRect();
        return [r.x + r.width / 2, r.y + r.height / 2, innerWidth, innerHeight];
      });
      return b.evaluate((sel, px, py, pw, ph) => {
        const fr = document.querySelector(sel)?.getBoundingClientRect();
        return fr ? [fr.left + (px * fr.width) / pw, fr.top + (py * fr.height) / ph] : null;
      }, iframe('cart'), x, y, w, h);
    }, '获取 #buy-btn 坐标');

    await b.mouse('mouseMoved', buyBtnCoords[0], buyBtnCoords[1], 'none');
    await delay(80);
    await b.clickAt(...buyBtnCoords);
    await b.wait('#canvas-inspector [data-testid="selected-element"]');
    const appearanceHeader = '.canvas-inspector-section[aria-label="外观"] .ui-section-header';
    await b.wait(appearanceHeader);
    if (await b.query(`${appearanceHeader}[aria-expanded="false"]`)) {
      await b.click(appearanceHeader);
    }
    const radiusInputSel = await waitFor(() => b.evaluate(() => {
      const input = [...document.querySelectorAll('#canvas-inspector input')].find(el =>
        el.getClientRects().length &&
        !el.closest('[inert]') &&
        [...(el.labels ?? [])].some(l => l.textContent.trim() === '圆角'));
      return input?.id ? `#${CSS.escape(input.id)}` : null;
    }), '找到圆角输入框');
    await b.click(radiusInputSel);
    await b.fill(radiusInputSel, '8');
    await b.key('Enter');
    await waitFor(async () => (await b.text(triggerPill))?.includes('2 项修改'), '胶囊应更新为 2 项修改');

    await b.click(radiusInputSel);
    await b.fill(radiusInputSel, '12');
    await b.key('Enter');
    await delay(150);
    assert.ok((await b.text(triggerPill))?.includes('2 项修改'), '连续改同一属性仍只计 1 项，总共 2 项修改');

    // 4. 检验 overlays === false 行为：隐藏侧栏与被动标记后，切 C/V 与回 Z 不得自动恢复侧栏
    await b.focus(plane);
    await b.key('z');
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

      if (expectTheme) {
        assert.equal(report.theme, expectTheme, `期望主题为 ${expectTheme}，实际为 ${report.theme}`);
      }
      assert.equal(report.pageOverflowX, false, `视口 ${report.vw}x${report.vh} 不得产生水平溢出`);
      for (const entry of report.entries) {
        assert.equal(entry.missing, false, `元素应存在: ${entry.sel}`);
        assert.equal(entry.inViewport, true, `元素应在视口内且尺寸非零: ${entry.sel} -> ${JSON.stringify(entry.rect)}`);
        assert.equal(entry.overflowX, false, `元素不得水平溢出: ${entry.sel}`);
        assert.deepEqual(entry.clippedButtons, [], `元素内按钮不得被裁切: ${entry.sel}`);
      }
      const pop = report.entries.find(e => e.sel === sheetPopover);
      const pill = report.entries.find(e => e.sel === triggerPill);
      if (pop && pill) {
        const overlaps = !(pop.rect.bottom <= pill.rect.top + 2 || pop.rect.top >= pill.rect.bottom - 2 || pop.rect.right <= pill.rect.left + 2 || pop.rect.left >= pill.rect.right - 2);
        assert.equal(overlaps, false, `修改单浮层不得遮挡底部胶囊: pop=${JSON.stringify(pop.rect)} pill=${JSON.stringify(pill.rect)}`);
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
    await b.wait(commentAuthorChip);
    assert.equal(await b.query('#desktop-scenes[inert]'), true, '进入 C 模式不恢复侧栏');
    for (let i = 0; i < 3; i += 1) {
      if ((await b.evaluate(() => document.documentElement.dataset.theme)) === 'dark') break;
      await b.click('button[aria-label*="主题"]');
      await delay(80);
    }
    assert.equal(await b.evaluate(() => document.documentElement.dataset.theme), 'dark', '应切换到深色主题');
    await b.mouse('mouseMoved', ptHomeHover[0], ptHomeHover[1], 'none');
    await b.wait(commentPointerAvatar);
    await verifyLayout({ expectTheme: 'dark', selectors: [sheetPopover, triggerPill, commentAuthorChip, commentPointerAvatar] });
    await maybeShot('02-dark-desktop-overlays-hidden.png');

    await b.key('v');
    await b.wait(`${plane}[data-mode="edit"]`);
    assert.equal(await b.query('#desktop-scenes[inert]'), true, '进入 V 模式不恢复侧栏');
    await b.key('z');
    await b.wait(`${plane}[data-mode="preview"]`);
    assert.equal(await b.query('#desktop-scenes[inert]'), true, '退回 Z 模式仍保持隐藏，不自动恢复侧栏');
    await b.key('.', 4);
    await b.wait('#desktop-scenes:not([inert])');

    // 5. 点击「通知 Agent 修改」-> 假宿主成功送达 -> MCP get + ack -> 单页刷新隔离 -> MCP report -> 2 -> 1
    await clickButtonByText('通知 Agent 修改', sheetPopover);
    await waitFor(() => sendCalls.length === 1, '应通过宿主适配器派单 1 次');
    const batch1 = sendCalls[0].batchId;
    await waitFor(async () => (await b.text(sheetPopover))?.includes('待接单'), '派单后显示待接单');

    const got1 = await agentGetChanges({ projectDir, profileDir, trustedCaller: caller, batchId: batch1 });
    assert.equal(got1.batch.items.length, 2, 'Agent get_changes 应可读到冻结的 2 项');
    await agentAckChanges({ projectDir, profileDir, trustedCaller: caller, batchId: batch1 });
    await waitFor(async () => (await b.text(sheetPopover))?.includes('处理中'), 'ack 后显示处理中');

    // Agent 改动并 report（仅推进到待验证，不自动 verified）
    serverState.buttonRadius = '12px';
    serverState.buttonText = '去结算 (2)';
    await agentReportChanges({
      projectDir,
      profileDir,
      trustedCaller: caller,
      batchId: batch1,
      results: got1.batch.items.map(item => ({ id: item.id, revision: item.revision, summary: '已按要求修改完成' })),
    });
    await waitFor(async () => (await b.text(sheetPopover))?.includes('刷新当前页并验收'), 'report 后主操作变为刷新当前页并验收');

    const homeLoadsBefore = serverState.homeLoads;
    const cartLoadsBefore = serverState.cartLoads;
    await clickButtonByText('刷新当前页并验收', sheetPopover);
    await waitFor(() => serverState.cartLoads === cartLoadsBefore + 1, '仅当前页 cart 应重载');
    await b.wait(`${iframe('cart')}[data-miyoo-bridge="ready"]`);
    assert.equal(serverState.homeLoads, homeLoadsBefore, '相邻页面 home 不得被重载');
    assert.equal(await b.query(sheetPopover), true, '刷新当前页后修改单保持展开');
    const updatedBtn = await frameDom('cart', () => ({
      text: document.querySelector('#buy-btn')?.textContent?.trim(),
      radius: getComputedStyle(document.querySelector('#buy-btn')).borderRadius,
    }));
    assert.equal(updatedBtn.text, '去结算 (2)');
    assert.equal(updatedBtn.radius, '12px');

    // 验收第 1 项（样式项）：2 -> 1
    await clickButtonByText('标记已验证', sheetPopover);
    await waitFor(async () => (await b.text(triggerPill))?.includes('1 项修改'), '验收 1 项后剩余计数 2 -> 1');

    // 6. 剩余 1 项评论返修补评 -> 迟到旧批回报保护 -> 再次派单报告 -> 深色与窄屏截图 -> 1 -> 0 自动收起
    await clickButtonByText('评论', sheetPopover);
    await b.wait(`${sheetPopover} input[placeholder*="返修"]`);
    await b.evaluate(() => {
      const input = document.querySelector('#unified-change-sheet-popover input[placeholder*="返修"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, '件数数字字号再调小到 14px');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await clickButtonByText('保存评论', sheetPopover);
    await waitFor(async () => (await b.text(sheetPopover))?.includes('发送评论并通知 Agent 返修'), '补评后出现返修按钮');
    assert.equal(await b.evaluate(() =>
      [...document.querySelectorAll('#unified-change-sheet-popover button')].some(el => el.textContent.trim() === '标记已验证')),
      false, '有未验证新补评时禁止直接标记已验证');

    // 旧批次迟到 report 必须被忽略
    const commentItem1 = got1.batch.items.find(i => i.kind === 'comment');
    const stale = await agentReportChanges({
      projectDir,
      profileDir,
      trustedCaller: caller,
      batchId: batch1,
      results: [{ id: commentItem1.id, revision: commentItem1.revision, summary: '迟到旧回报' }],
    });
    assert.equal(stale.ignored[0].reason, 'stale_revision');

    await clickButtonByText('发送评论并通知 Agent 返修', sheetPopover);
    await waitFor(() => sendCalls.length === 2, '返修应发出第 2 个批次');
    const batch2 = sendCalls[1].batchId;
    const got2 = await agentGetChanges({ projectDir, profileDir, trustedCaller: caller, batchId: batch2 });
    assert.equal(got2.batch.items.length, 1, '返修批次只发未验证补评项');
    await agentAckChanges({ projectDir, profileDir, trustedCaller: caller, batchId: batch2 });
    serverState.buttonCountStyle = '14px';
    await agentReportChanges({
      projectDir,
      profileDir,
      trustedCaller: caller,
      batchId: batch2,
      results: [{ id: got2.batch.items[0].id, revision: got2.batch.items[0].revision, summary: '字号已调为 14px' }],
    });
    await waitFor(async () => (await b.text(sheetPopover))?.includes('标记已验证'), '返修完成后恢复标记已验证');
    await verifyLayout({ expectTheme: 'dark', selectors: [sheetPopover, triggerPill] });
    await maybeShot('03-dark-desktop-rework-verify.png');

    // 窄屏响应式验证与截图（390x844）
    await b.call('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
    });
    await delay(200);
    await verifyLayout({ expectTheme: 'dark', selectors: [sheetPopover, triggerPill] });
    await maybeShot('04-narrow-mobile-sheet.png');

    await b.call('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 860, deviceScaleFactor: 1, mobile: false,
    });
    await clickButtonByText('标记已验证', sheetPopover);
    await waitFor(async () => !(await b.query(triggerPill)) && !(await b.query(sheetPopover)),
      '全部验证后 1 -> 0 胶囊隐藏且浮层自动收起');

    // 7. 派单失败（definiteNotSent）与发送超时（unconfirmed）+ 校验回执 + 确认风险废止重发
    await b.key('c');
    await b.wait(`${plane}[data-mode="comment"]`);
    const ptHome = await getBoardPoint('home', 0.5, 0.45);
    await b.clickAt(...ptHome);
    await b.wait(inlineComposer);
    await b.insert('首页标题再加粗一点');
    await b.key('Enter');
    await b.wait(inlineBubble);
    await b.key('Escape');
    await b.key('z');

    await b.click(triggerPill);
    await b.wait(sheetPopover);

    hostMode = 'preflight-fail';
    const sendsBeforeFail = sendCalls.length;
    await clickButtonByText('通知 Agent 修改', sheetPopover);
    await waitFor(async () => (await b.text(sheetPopover))?.includes('模拟宿主离线'), '预检失败提示保留');
    assert.equal(sendCalls.length, sendsBeforeFail, '预检失败不得调用 hostAdapter.send');

    hostMode = 'send-timeout';
    await clickButtonByText('重试通知 Agent 修改', sheetPopover);
    await waitFor(async () => (await b.text(sheetPopover))?.includes('校验回执并安全重试'), '发送超时后出现 unconfirmed 恢复操作');
    assert.ok((await b.text(sheetPopover))?.includes('确认重复风险并废止重发'));

    const sendsBeforeSafeRetry = sendCalls.length;
    await clickButtonByText('校验回执并安全重试', sheetPopover);
    await delay(150);
    assert.equal(sendCalls.length, sendsBeforeSafeRetry, 'unconfirmed 安全重试不得盲重发');

    hostMode = 'ok';
    await clickButtonByText('确认重复风险并废止重发', sheetPopover);
    await b.wait('dialog[open], [role="alertdialog"]');
    await clickButtonByText('确认废止并重发');
    await waitFor(() => sendCalls.length === sendsBeforeSafeRetry + 1, '显式确认风险并废止后应重新发送新批次');
    await waitFor(async () => (await b.text(sheetPopover))?.includes('待接单'), '废止重发后进入待接单');

    console.log('实测 统一修改单与就地评论 Stage B2 CDP E2E 全链路通过');
  });
} finally {
  await app?.close();
  upstreamHome.close();
  upstreamCart.close();
  if (oldHome === undefined) delete process.env.MIYOO_HOME;
  else process.env.MIYOO_HOME = oldHome;
  await rm(tempRoot, { recursive: true, force: true });
}
