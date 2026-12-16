import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { projectIdFor } from '../../server/src/project-location.mjs';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

const meta = 4;
const ctrl = 2;
const mod = process.platform === 'darwin' ? meta : ctrl;
const plane = '.canvas-plane';
const board = id => `[data-board="${id}"]`;
const frame = id => `${board(id)} .board-live-frame`;
const toast = '[data-testid="workspace-toast"]';
const toastAction = '[data-testid="workspace-toast-action"]';
const toastClose = '[data-testid="workspace-toast-close"]';
const button = label => `button[aria-label="${label}"]`;
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

const loopbackHtml = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>本机回环待接入页</title></head>
<body style="margin:0;padding:24px;font:16px system-ui;background:#f8fafc;color:#0f172a">
  <h1 style="margin:0 0 12px">本机直连开发服务</h1>
  <button id="hero-btn" style="padding:12px 24px;border-radius:8px;background:rgb(37, 99, 235);color:#ffffff;border:none;font-size:16px">立即开始</button>
</body>
</html>`;

const registeredHtml = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>已登记代理页</title></head>
<body style="margin:0;padding:24px;font:16px system-ui;background:#ffffff;color:#0f172a">
  <div id="reg-status">已通过代理接入</div>
</body>
</html>`;

const loopbackUpstream = http.createServer((request, response) => {
  if (request.url?.startsWith('/favicon.ico')) return response.writeHead(204).end();
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(loopbackHtml);
});

const registeredUpstream = http.createServer((request, response) => {
  if (request.url?.startsWith('/favicon.ico')) return response.writeHead(204).end();
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(registeredHtml);
});

const tempRoot = await mkdtemp(path.join(tmpdir(), 'miyoo-direct-connect-'));
const project = path.join(tempRoot, 'project');
const canvasDir = path.join(project, 'canvas');
const profileDir = path.join(tempRoot, 'profile');
const profilePath = path.join(profileDir, 'profile.json');
const canvasPath = path.join(canvasDir, 'canvas.json');
const layoutPath = path.join(canvasDir, 'layout.json');
const annotationsPath = path.join(canvasDir, 'annotations.json');

let app;
try {
  await Promise.all([
    loopbackUpstream.listen(0, '127.0.0.1'),
    registeredUpstream.listen(0, '127.0.0.1'),
  ]);
  await Promise.all([
    once(loopbackUpstream, 'listening'),
    once(registeredUpstream, 'listening'),
  ]);
  const loopbackPort = loopbackUpstream.address().port;
  const registeredPort = registeredUpstream.address().port;

  await Promise.all([
    mkdir(canvasDir, { recursive: true }),
    mkdir(profileDir, { recursive: true }),
  ]);

  const projectId = projectIdFor(await realpath(project));
  await Promise.all([
    writeFile(profilePath, JSON.stringify({
      schema: 'miyoo/0',
      id: projectId,
      services: [{ id: 'reg-web', origin: `http://127.0.0.1:${registeredPort}` }],
    }, null, 2) + '\n'),
    writeFile(canvasPath, JSON.stringify({
      schema: 'miyoo/0',
      title: '本机直连按需接入验收',
      defaults: { device: { w: 390, h: 650 } },
      groups: [{ id: 'flow-main', title: '直连验收流程', kind: 'flow' }],
      scenes: [
        {
          id: 'reg-board',
          parent: 'flow-main',
          title: '已登记服务板',
          source: { kind: 'url', service: 'reg-web', path: '/dashboard' },
        },
        {
          id: 'loop-board',
          parent: 'flow-main',
          title: '未登记回环板',
          source: { kind: 'url', url: `http://127.0.0.1:${loopbackPort}/landing?tab=main#top` },
        },
        {
          id: 'ext-board',
          parent: 'flow-main',
          title: '外部直连板',
          source: { kind: 'url', url: 'https://example.com/landing' },
        },
      ],
    }, null, 2) + '\n'),
    writeFile(layoutPath, JSON.stringify({
      schema: 'miyoo/0',
      view: { focus: 'ext-board', x: 0, y: 0, zoom: 0.45 },
      nodes: {
        'reg-board': { x: 0, y: 0 },
        'loop-board': { x: 460, y: 0 },
        'ext-board': { x: 920, y: 0 },
      },
    }, null, 2) + '\n'),
    writeFile(annotationsPath, JSON.stringify({ schema: 'miyoo/0', items: [] }, null, 2) + '\n'),
  ]);

  app = await start({ project, profile: profileDir, port: 0 });

  await withBrowser(path.join(tempRoot, 'chrome'), async b => {
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1520, height: 980, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.navigate', { url: `${app.origin}/${app.slug}/` });
    await b.wait(`${plane}[data-mode="preview"]`);
    await b.wait(`${frame('reg-board')}[data-miyoo-bridge="ready"]`);
    await b.wait(frame('loop-board'));
    await b.wait(plane + ':not([data-camera-moving])');

    // 1. 默认不展示任何常驻说明，也不静默修改 profile.json
    assert.equal(await b.query(toast), false, '默认预览态不展示直连提示条');
    const initialProfile = await readJson(profilePath);
    assert.deepEqual(initialProfile.services.map(item => item.id), ['reg-web'], '用户点击确认前不得静默写入 profile.json');
    assert.equal(await b.query(`${frame('loop-board')}[data-miyoo-bridge="ready"]`), false, '未接入回环板默认保持直连无桥状态');

    // 2. 外部直连板：按 V 显示仅提示（无一键接入按钮），可点关闭；切换画板时提示消失
    await b.click(`${board('ext-board')} .board-title`);
    await b.wait(`${board('ext-board')}[data-board-selected="true"]`);
    await b.focus(plane);
    await b.key('v');
    await b.wait(`${plane}[data-mode="edit"]`);
    await b.wait(`${toast}[data-toast-kind="direct-external"]`);
    const extText = await b.text(toast);
    assert.match(extText, /外部直连页面未接入画布代理，无法编辑元素属性/);
    assert.equal(await b.query(toastAction), false, '外部直连板不得显示一键接入按钮');

    await b.click(toastClose);
    await waitFor(async () => !(await b.query(toast)), '关闭按钮应隐藏外部直连提示');

    await b.key('v');
    await b.wait(`${plane}[data-mode="preview"]`);
    await b.click(button('属性编辑'));
    await b.wait(`${plane}[data-mode="edit"]`);
    await b.wait(`${toast}[data-toast-kind="direct-external"]`);
    await b.click(`${board('reg-board')} .board-title`);
    await waitFor(async () => !(await b.query(toast)), '切到已桥接画板后应自动收起直连提示');

    // 3. 在 edit 态按 V 回到 preview 态不会误弹提示，然后选中未登记回环板验证 V 与 Cmd/Ctrl+Click
    await b.focus(plane);
    await b.key('v');
    await b.wait(`${plane}[data-mode="preview"]`);
    assert.equal(await b.query(toast), false, 'edit 按 V 回退 preview 不得误触发直连提示');

    await b.click(`${board('loop-board')} .board-title`);
    await b.wait(`${board('loop-board')}[data-board-selected="true"]`);
    await b.focus(plane);
    await b.key('v');
    await b.wait(`${plane}[data-mode="edit"]`);
    await b.wait(`${toast}[data-toast-kind="direct-loopback"]`);
    assert.match(await b.text(toast), new RegExp(`http://127\\.0\\.0\\.1:${loopbackPort}`));
    assert.match(await b.text(toastAction), /一键接入代理/);
    await b.click(toastClose);
    await waitFor(async () => !(await b.query(toast)), '可手动关闭本机直连提示');
    await b.key('v');
    await b.wait(`${plane}[data-mode="preview"]`);

    // Cmd/Ctrl + Click 尝试直接拾取未登记回环板元素，按需弹出接入提示条
    const modKeyName = process.platform === 'darwin' ? 'Meta' : 'Control';
    await b.call('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: modKeyName,
      code: process.platform === 'darwin' ? 'MetaLeft' : 'ControlLeft',
      modifiers: mod,
      windowsVirtualKeyCode: process.platform === 'darwin' ? 91 : 17,
    });
    await b.wait(`${board('loop-board')} [data-unbridged-pick="true"]`);
    const [pickX, pickY] = await b.point(`${board('loop-board')} [data-unbridged-pick="true"]`);
    await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pickX, y: pickY, button: 'none', buttons: 0, modifiers: mod });
    await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: pickX, y: pickY, button: 'left', buttons: 1, clickCount: 1, modifiers: mod });
    await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pickX, y: pickY, button: 'left', buttons: 0, clickCount: 1, modifiers: mod });
    await b.call('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: modKeyName,
      code: process.platform === 'darwin' ? 'MetaLeft' : 'ControlLeft',
      modifiers: 0,
      windowsVirtualKeyCode: process.platform === 'darwin' ? 91 : 17,
    });
    await b.wait(`${toast}[data-toast-kind="direct-loopback"]`);

    // 4. 用户确认点击「一键接入代理」：原子更新 profile.json + canvas.json，重载走代理并进入元素属性编辑
    await b.click(toastAction);
    await b.wait(`${frame('loop-board')}[data-miyoo-bridge="ready"]`);
    await b.wait(`${plane}[data-mode="edit"]`);
    await b.wait(`${board('loop-board')}[data-board-selected="true"]`);
    assert.equal(await b.query(toast), false, '完成接入并重载后提示条应自动消失');

    const updatedProfile = await readJson(profilePath);
    const addedService = updatedProfile.services.find(item => item.origin === `http://127.0.0.1:${loopbackPort}`);
    assert.ok(addedService, '确认后应在 profile.json 写入对应服务');
    assert.equal(addedService.id, `local-${loopbackPort}`);

    const updatedCanvas = await readJson(canvasPath);
    const updatedBoard = updatedCanvas.scenes.find(item => item.id === 'loop-board');
    assert.deepEqual(updatedBoard.source, {
      kind: 'url',
      service: addedService.id,
      path: '/landing?tab=main#top',
    });

    // 5. 接入完成后即可直接点击画板内元素进行拾取与属性编辑
    await b.wait(plane + ':not([data-camera-moving])');
    if (await b.query(button('固定到右侧'))) {
      await b.click(button('固定到右侧'));
      await b.wait('#canvas-inspector.desktop-panel--right:not([inert])');
    }
    const loopTarget = await waitFor(async () => {
      const { targetInfos } = await b.call('Target.getTargets');
      return targetInfos.find(info => {
        if (info.type !== 'iframe') return false;
        try { return new URL(info.url).pathname === '/landing'; } catch { return false; }
      });
    }, '获取通过代理加载的 /landing iframe 目标');
    const { sessionId } = await b.call('Target.attachToTarget', { targetId: loopTarget.targetId, flatten: true });
    await waitFor(async () => {
      const reply = await b.call('Runtime.evaluate', {
        expression: "document.documentElement.dataset.miyooCanvasTool === 'edit'",
        returnByValue: true,
      }, sessionId);
      return reply.result.value === true;
    }, '代理画板内桥接进入 edit 编辑工具状态');
    const btnCoords = await waitFor(async () => {
      const inner = await b.call('Runtime.evaluate', {
        expression: `(() => {
          const btn = document.querySelector('#hero-btn');
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return [r.left + r.width / 2, r.top + r.height / 2, innerWidth, innerHeight];
        })()`,
        returnByValue: true,
      }, sessionId);
      const val = inner.result.value;
      if (!val) return null;
      return b.evaluate((sel, x, y, w, h) => {
        const rect = document.querySelector(sel)?.getBoundingClientRect();
        if (!rect) return null;
        return [rect.left + x * rect.width / w, rect.top + y * rect.height / h];
      }, frame('loop-board'), ...val);
    }, '获取代理画板内 #hero-btn 屏幕坐标');
    await b.clickAt(...btnCoords);
    await b.wait('[data-testid="selected-element"]');

    // 修改字号属性验证样式实时预览闭环（排版分组默认展开）
    const fontSizeInput = await waitFor(() => b.evaluate(() => {
      const root = document.querySelector('#canvas-inspector:not([inert])');
      if (!root) return null;
      const input = [...root.querySelectorAll('input')].find(node =>
        node.getClientRects().length
        && !node.closest('[inert]')
        && [...(node.labels ?? [])].some(label => label.textContent.trim() === '字号'));
      return input?.id ? '#' + CSS.escape(input.id) : null;
    }), '查找字号输入框');
    await b.click(fontSizeInput);
    await waitFor(async () => {
      await b.focus(fontSizeInput);
      const ready = await b.evaluate(sel => {
        const field = document.querySelector(sel);
        if (!field || field.disabled || document.activeElement !== field) return false;
        field.select();
        return field.selectionStart === 0 && field.selectionEnd === field.value.length;
      }, fontSizeInput);
      if (!ready) return false;
      await b.insert('24');
      return b.evaluate((sel, expected) => document.querySelector(sel)?.value === expected, fontSizeInput, '24');
    }, '填写字号 = 24');
    await b.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    await b.key('Enter');
    await waitFor(async () => {
      const reply = await b.call('Runtime.evaluate', {
        expression: "getComputedStyle(document.querySelector('#hero-btn')).fontSize",
        returnByValue: true,
      }, sessionId);
      return reply.result.value === '24px';
    }, '接入代理后应可实时编辑并预览元素字号样式');
  });
} finally {
  await app?.close();
  await new Promise(resolve => loopbackUpstream.close(() => resolve()));
  await new Promise(resolve => registeredUpstream.close(() => resolve()));
  await removeTempDir(tempRoot);
}
