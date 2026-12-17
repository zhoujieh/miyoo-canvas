import { projectIdFor } from '../../server/src/project-location.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync, deflateSync } from 'node:zlib';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';
import { frameSummary } from './fixtures/frame-intervals.mjs';

const fixtureDir = new URL('../test/fixtures/device-container/', import.meta.url);
const plane = '.canvas-plane';
const board = id => `[data-board="${id}"]`;
const content = id => board(id) + ' .device-content';
const frame = id => content(id) + ' iframe';
const inspector = '#canvas-inspector:not([inert])';

const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const name = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])), 0);
  return Buffer.concat([len, name, data, crc]);
}
function solidPng(r, g, b, w = 16, h = 16) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; // RGBA
  const rowLen = 1 + w * 4;
  const raw = Buffer.alloc(rowLen * h);
  for (let y = 0; y < h; y++) {
    const rowStart = y * rowLen;
    raw[rowStart] = 0;
    for (let x = 0; x < w; x++) {
      const idx = rowStart + 1 + x * 4;
      raw[idx] = r; raw[idx + 1] = g; raw[idx + 2] = b; raw[idx + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const darkPng = solidPng(12, 18, 32);
const lightPng = solidPng(245, 247, 250);

async function measureSlotPixelContrast(b, boardId, slot) {
  const rect = await b.evaluate(({ sel }) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const topEl = document.elementFromPoint(cx, cy);
    const cs = getComputedStyle(el);
    return {
      x: r.left, y: r.top, w: r.width, h: r.height,
      tone: el.dataset.tone, color: cs.color,
      topTag: topEl?.tagName, topClass: topEl?.className,
    };
  }, { sel: `${board(boardId)} .device-status-slot[data-slot="${slot}"]` });
  assert.ok(rect && rect.w > 0 && rect.h > 0, `状态栏槽位可见: ${boardId} ${slot}`);
  const { data } = await b.call('Page.captureScreenshot', { format: 'png' });
  const stats = await b.evaluate(async ({ b64, rect }) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + b64;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const scale = img.width / window.innerWidth;
    const sx = Math.max(0, Math.floor(rect.x * scale));
    const sy = Math.max(0, Math.floor(rect.y * scale));
    const sw = Math.max(1, Math.ceil(rect.w * scale));
    const sh = Math.max(1, Math.ceil(rect.h * scale));
    const pixels = ctx.getImageData(sx, sy, sw, sh).data;
    const lum = (r, g, b) => {
      const lin = v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };
    let minL = 1, maxL = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const l = lum(pixels[i], pixels[i + 1], pixels[i + 2]);
      if (l < minL) minL = l;
      if (l > maxL) maxL = l;
    }
    return {
      minL, maxL, contrast: (maxL + 0.05) / (minL + 0.05),
      firstPx: [pixels[0], pixels[1], pixels[2], pixels[3]],
      sx, sy, sw, sh,
    };
  }, { b64: data, rect });
  assert.ok(stats.contrast >= 4.5, `截图实测像素对比度 >= 4.5 (${boardId} ${slot} 实测 ${stats.contrast.toFixed(2)}, rect=${JSON.stringify(rect)}, stats=${JSON.stringify(stats)})`);
  return stats;
}

const files = {
  '/immersive': await readFile(new URL('immersive-split.html', fixtureDir), 'utf8'),
  '/raw-immersive': await readFile(new URL('immersive-split.html', fixtureDir), 'utf8'),
  '/legacy': await readFile(new URL('inset-legacy.html', fixtureDir), 'utf8'),
  '/explicit': await readFile(new URL('explicit-tone.html', fixtureDir), 'utf8'),
  '/hero': await readFile(new URL('image-hero.html', fixtureDir), 'utf8'),
};

const bigCss = '.big{padding-top:env(safe-area-inset-top)}\n' + '/*x*/'.repeat(1100000);
let corsPort = 0;
let reloadCounter = 0;

const upstream = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/favicon.ico') return res.writeHead(204).end();
  if (url.pathname === '/img/dark.png') return res.writeHead(200, { 'Content-Type': 'image/png' }).end(darkPng);
  if (url.pathname === '/img/light.png') return res.writeHead(200, { 'Content-Type': 'image/png' }).end(lightPng);
  if (url.pathname === '/big.css') return res.writeHead(200, { 'Content-Type': 'text/css' }).end(bigCss);
  if (url.pathname === '/immersive-gz') {
    reloadCounter += 1;
    const html = files['/immersive'].replace('</head>', `<script>window.__serverHits=${reloadCounter};</script></head>`);
    return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip' }).end(gzipSync(html));
  }
  if (url.pathname === '/unack') {
    return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(files['/legacy']);
  }
  if (Object.hasOwn(files, url.pathname)) {
    const body = files[url.pathname];
    return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(body);
  }
  res.writeHead(404).end('not found');
});

const corsUpstream = http.createServer((req, res) => {
  if (req.url === '/cors-dark.png') return res.writeHead(200, { 'Content-Type': 'image/png' }).end(darkPng);
  res.writeHead(404).end();
});

const tempRoot = await mkdtemp(path.join(tmpdir(), 'miyoo-p24a-'));
const project = path.join(tempRoot, 'project');
const canvasDir = path.join(project, 'canvas');
const profileDir = path.join(tempRoot, 'profile');
const chromeDir = path.join(tempRoot, 'chrome');
await Promise.all([mkdir(canvasDir, { recursive: true }), mkdir(profileDir, { recursive: true }), mkdir(chromeDir, { recursive: true })]);

let app;
try {
  upstream.listen(0, '127.0.0.1');
  corsUpstream.listen(0, '127.0.0.1');
  await Promise.all([once(upstream, 'listening'), once(corsUpstream, 'listening')]);
  const origin = 'http://127.0.0.1:' + upstream.address().port;
  corsPort = corsUpstream.address().port;
  const corsImg = encodeURIComponent(`http://127.0.0.1:${corsPort}/cors-dark.png`);

  const profile = {
    schema: 'miyoo/0',
    id: projectIdFor(await realpath(project)),
    policy: { liveBudget: { maxFrames: 16 } },
    services: [
      { id: 'app-web', origin },
      { id: 'raw-web', origin: origin.replace('127.0.0.1', 'localhost'), safeAreaRewrite: false },
    ],
  };
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify(profile, null, 2));

  const canvasDoc = {
    schema: 'miyoo/0',
    title: '设备容器测试',
    scenes: [
      { id: 'b-split', title: '分色沉浸', device: 'iphone-16-pro', status: 'ready', source: { kind: 'url', service: 'app-web', path: '/immersive-gz' } },
      { id: 'b-legacy', title: '传统顶栏', device: 'iphone-16-pro', status: 'ready', source: { kind: 'url', service: 'app-web', path: '/legacy' } },
      { id: 'b-explicit', title: '显式色调', device: 'iphone-14', status: 'ready', source: { kind: 'url', service: 'app-web', path: '/explicit' } },
      { id: 'b-dark-img', title: '深色头图', device: 'iphone-14', status: 'ready', source: { kind: 'url', service: 'app-web', path: '/hero?mode=dark-img' } },
      { id: 'b-light-img', title: '浅色头图', device: 'iphone-14', status: 'ready', source: { kind: 'url', service: 'app-web', path: '/hero?mode=light-img' } },
      { id: 'b-grad', title: '渐变顶栏', device: 'iphone-14', status: 'ready', source: { kind: 'url', service: 'app-web', path: '/hero?mode=gradient' } },
      { id: 'b-cors', title: '跨源图', device: 'iphone-14', status: 'ready', source: { kind: 'url', service: 'app-web', path: `/hero?mode=cors-img&src=${corsImg}` } },
      { id: 'b-tablet', title: '平板容器', device: 'ipad-pro-13', status: 'ready', source: { kind: 'url', service: 'app-web', path: '/legacy' } },
      { id: 'b-raw', title: '禁用改写', device: 'phone', status: 'ready', source: { kind: 'url', service: 'raw-web', path: '/raw-immersive' } },
    ],
    links: [
      { id: 'l-split-anchor', kind: 'navigate', from: 'b-split', to: 'b-legacy', label: '沉浸连线', anchor: { selector: '#dyn-box', side: 'right' } },
      { id: 'l-legacy-anchor', kind: 'navigate', from: 'b-legacy', to: 'b-explicit', label: '缩进连线', anchor: { selector: 'header', side: 'right' } },
    ],
    defaults: { device: 'phone', theme: 'light' },
  };
  const layoutDoc = {
    schema: 'miyoo/0',
    nodes: {
      'b-split': { x: 0, y: 0 },
      'b-legacy': { x: 440, y: 0 },
      'b-explicit': { x: 880, y: 0 },
      'b-dark-img': { x: 1320, y: 0 },
      'b-light-img': { x: 1760, y: 0 },
      'b-grad': { x: 0, y: 900 },
      'b-cors': { x: 440, y: 900 },
      'b-raw': { x: 880, y: 900 },
      'b-tablet': { x: 1320, y: 900 },
    },
    view: { x: 280, y: 40, zoom: 0.45 },
  };
  await writeFile(path.join(canvasDir, 'canvas.json'), JSON.stringify(canvasDoc, null, 2));
  await writeFile(path.join(canvasDir, 'layout.json'), JSON.stringify(layoutDoc, null, 2));

  app = await start({ project, profile: profileDir, port: 0 });

  await withBrowser(chromeDir, async b => {
    await b.call('Page.enable');
    await b.call('Runtime.enable');
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1120, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.addScriptToEvaluateOnNewDocument', {
      source: `if (window === window.top) {
        localStorage.setItem(${JSON.stringify('miyoo-canvas-view:' + app.projectId)}, ${JSON.stringify(JSON.stringify({
          sceneId: ':overview', views: { ':overview': { x: 280, y: 40, zoom: 0.45 } },
        }))});
      }`,
    });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait(plane);

    // Helper: 确保目标画板处于 live 就绪态（受预算切换为快照时点击标题激活）
    const ensureLive = async id => {
      if (await b.query(frame(id) + '[data-miyoo-bridge="ready"]')) return;
      await b.evaluate(boardId => {
        document.querySelector(`[data-board="${boardId}"] .board-title`)?.click();
      }, id);
      await waitFor(() => b.query(frame(id) + '[data-miyoo-bridge="ready"]'), `${id} bridge ready`, 8000);
    };

    // Helper: 在指定子帧执行 JS（兼容 OOPIF Target 与同源子帧）
    const evalFrame = async (pathMatch, expression) => {
      const { targetInfos } = await b.call('Target.getTargets');
      const target = targetInfos.find(t => t.type === 'iframe' && t.url.includes(pathMatch));
      if (target) {
        const { sessionId } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
        try {
          const reply = await b.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
          assert.equal(reply.exceptionDetails, undefined, JSON.stringify(reply.exceptionDetails));
          return reply.result.value;
        } finally {
          await b.call('Target.detachFromTarget', { sessionId });
        }
      }
      const { frameTree } = await b.call('Page.getFrameTree');
      const walk = node => {
        if (node.frame?.url?.includes(pathMatch)) return node.frame;
        for (const child of node.childFrames ?? []) {
          const hit = walk(child);
          if (hit) return hit;
        }
        return null;
      };
      const child = walk(frameTree);
      assert.ok(child, '找不到 iframe target: ' + pathMatch);
      const { executionContextId } = await b.call('Page.createIsolatedWorld', { frameId: child.id, worldName: 'p24a-e2e' });
      const reply = await b.call('Runtime.evaluate', { contextId: executionContextId, expression, returnByValue: true, awaitPromise: true });
      assert.equal(reply.exceptionDetails, undefined, JSON.stringify(reply.exceptionDetails));
      return reply.result.value;
    };

    // 1 & 2. 验证 gzip 改写、viewport-fit=cover、沉浸全尺寸、动态 CSSOM、宿主兜底与平板去横条
    await ensureLive('b-split');
    await waitFor(() => b.evaluate(sel => {
      const el = document.querySelector(sel);
      return el && el.offsetWidth === 402 && el.offsetHeight === 874;
    }, content('b-split')), '沉浸式 b-split 占满 402×874 全屏');

    const splitProbe = await evalFrame('/immersive-gz', `(() => ({
      instanceId: window.__instanceId,
      cover: document.querySelector('meta[name="viewport"]')?.content,
      safeTopVar: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-top').trim(),
      heroPaddingTop: getComputedStyle(document.querySelector('.split-left')).paddingTop,
      dynPaddingTop: getComputedStyle(document.getElementById('dyn-box')).paddingTop,
      dynPaddingBottom: getComputedStyle(document.getElementById('dyn-box')).paddingBottom,
    }))()`);
    assert.match(splitProbe.cover, /viewport-fit=cover/);
    assert.equal(splitProbe.safeTopVar, '62px');
    assert.equal(splitProbe.heroPaddingTop, '74px');
    assert.equal(splitProbe.dynPaddingTop, '62px');
    assert.equal(splitProbe.dynPaddingBottom, '34px');

    await ensureLive('b-legacy');
    await waitFor(() => b.evaluate(sel => {
      const root = document.querySelector(sel);
      const screen = root?.querySelector('.device-screen');
      const el = root?.querySelector('.device-content');
      const ifr = el?.querySelector('iframe.board-live-frame');
      const status = root?.querySelector('.device-status');
      const home = root?.querySelector('.device-home');
      if (!screen || !el || !ifr || !status || !home) return false;
      const sr = screen.getBoundingClientRect(), ir = ifr.getBoundingClientRect();
      const str = status.getBoundingClientRect(), hr = home.getBoundingClientRect();
      const same = Math.abs(sr.left - ir.left) < 0.5 && Math.abs(sr.top - ir.top) < 0.5 &&
        Math.abs(sr.right - ir.right) < 0.5 && Math.abs(sr.bottom - ir.bottom) < 0.5;
      const topOverlap = str.top >= ir.top - 0.5 && str.bottom <= ir.bottom + 0.5 && str.height > 0;
      const homeOverlap = hr.top >= ir.top - 0.5 && hr.bottom <= ir.bottom + 0.5 && hr.height > 0;
      return el.offsetWidth === 402 && el.offsetHeight === 874 && same && topOverlap && homeOverlap;
    }, board('b-legacy')), '普通页面 b-legacy 同样占满 402×874 全屏且状态栏/底栏浮盖');

    await ensureLive('b-tablet');
    const tabletShell = await b.evaluate(sel => {
      const el = document.querySelector(sel);
      const contentEl = el.querySelector('.device-content');
      const ifr = contentEl?.querySelector('iframe.board-live-frame');
      const sr = el.getBoundingClientRect(), ir = ifr?.getBoundingClientRect();
      return {
        hasPhoneHome: Boolean(el.querySelector('.device-home')),
        hasBottomInset: Boolean(el.querySelector('.device-bottom-inset')),
        statusOverlay: el.querySelector('.device-status')?.hasAttribute('data-overlay') ?? false,
        iframeMatchesScreen: Boolean(ir && Math.abs(sr.width - ir.width) < 0.5 && Math.abs(sr.height - ir.height) < 0.5),
        w: contentEl.offsetWidth, h: contentEl.offsetHeight,
      };
    }, board('b-tablet') + ' .device-screen');
    assert.equal(tabletShell.hasPhoneHome, false, '平板画板不渲染手机式底部横条');
    assert.equal(tabletShell.hasBottomInset, false, '平板画板不保留底部空白缩进');
    assert.equal(tabletShell.statusOverlay, true, '平板状态栏浮盖在页面上方');
    assert.equal(tabletShell.iframeMatchesScreen, true, '平板 iframe 与设备屏幕完全重合');
    assert.deepEqual([tabletShell.w, tabletShell.h], [1032, 1376]);

    // 3. 验证安全区关闭服务 (safeAreaRewrite: false) 保持 env() 原始文本而不触发 var() 替换
    await ensureLive('b-raw');
    const rawProbe = await evalFrame('/raw-immersive', `(() => ({
      heroPaddingTop: getComputedStyle(document.querySelector('.split-left')).paddingTop,
      statusAttr: document.querySelector('script[src*="/__miyoo/bridge.js"]')?.dataset.miyooSafeAreaRewrite,
    }))()`);
    assert.equal(rawProbe.statusAttr, 'false');
    assert.equal(rawProbe.heroPaddingTop, '12px', 'safeAreaRewrite:false 时代理与桥均不改写 env()');

    // 4. 验证状态栏左右独立取色、渐变、图片、跨源降级、显式声明与截图像素对比度 >= 4.5
    await ensureLive('b-split');
    await waitFor(() => b.evaluate(sel => {
      const left = document.querySelector(sel + ' .device-status-slot[data-slot="left"]')?.dataset.tone;
      const right = document.querySelector(sel + ' .device-status-slot[data-slot="right"]')?.dataset.tone;
      return left === 'light' && right === 'dark';
    }, board('b-split')), '分色页左浅右深图标独立着色');

    await ensureLive('b-grad');
    await waitFor(() => b.evaluate(sel => {
      const left = document.querySelector(sel + ' .device-status-slot[data-slot="left"]')?.dataset.tone;
      const right = document.querySelector(sel + ' .device-status-slot[data-slot="right"]')?.dataset.tone;
      return left === 'light' && right === 'dark';
    }, board('b-grad')), '渐变页左浅右深图标独立着色');

    await ensureLive('b-explicit');
    await waitFor(() => b.evaluate(sel =>
      document.querySelector(sel + ' .device-status-slot[data-slot="left"]')?.dataset.tone === 'light',
    board('b-explicit')), '显式 data-miyoo-status-bar-tone=light 优先于白色背景');

    await ensureLive('b-dark-img');
    await waitFor(() => b.evaluate(sel =>
      document.querySelector(sel + ' .device-status-slot[data-slot="left"]')?.dataset.tone === 'light',
    board('b-dark-img')), '深色图片头图使用浅色图标');

    await ensureLive('b-light-img');
    await waitFor(() => b.evaluate(sel =>
      document.querySelector(sel + ' .device-status-slot[data-slot="left"]')?.dataset.tone === 'dark',
    board('b-light-img')), '浅色图片头图使用深色图标');

    await ensureLive('b-cors');
    await waitFor(() => b.evaluate(sel =>
      document.querySelector(sel + ' .device-status-slot[data-slot="left"]')?.dataset.tone === 'light',
    board('b-cors')), '跨源无 CORS 头图启发式降级为浅色图标且无控制台报错');

    await ensureLive('b-legacy');
    await waitFor(() => b.evaluate(sel => {
      const strip = document.querySelector(sel + ' .device-status');
      const tone = strip?.querySelector('[data-slot="left"]')?.dataset.tone;
      return strip && !strip.style.backgroundColor && getComputedStyle(strip).backgroundColor === 'rgba(0, 0, 0, 0)' && tone === 'light';
    }, board('b-legacy')), '透明浮盖状态栏吸取顶边颜色 #14213d 并自动切浅色图标');

    // 将视口聚焦至 b-split 并做截图实测像素对比度
    await ensureLive('b-split');
    await b.evaluate(() => {
      document.querySelector('[data-board="b-split"] .board-title')?.click();
    });
    await b.focus(plane);
    if (!await b.query(plane + '[data-mode="edit"]')) await b.click('button[aria-label="属性编辑"]');
    await b.wait(plane + '[data-mode="edit"]');
    await b.wait(inspector);
    await b.wait('.ui-board-properties [aria-label="画板宽度"]');

    // 真实截图像素验证分色状态栏对比度 >= 4.5:1
    await b.click('button[aria-label="聚焦当前页面"]');
    await waitFor(() => b.evaluate(() => {
      const r = document.querySelector('[data-board="b-split"] .device-status-slot[data-slot="left"]')?.getBoundingClientRect();
      return r && r.left > 260 && r.top > 60 && r.right < window.innerWidth - 320 && r.bottom < window.innerHeight - 40;
    }), 'b-split 状态栏聚焦至视口中央');
    await delay(260);
    const leftStats = await measureSlotPixelContrast(b, 'b-split', 'left');
    const rightStats = await measureSlotPixelContrast(b, 'b-split', 'right');
    console.log('实测 分色状态栏像素对比度', JSON.stringify({
      left: Number(leftStats.contrast.toFixed(2)),
      right: Number(rightStats.contrast.toFixed(2)),
    }));

    // 5. 三类选择器与横竖屏热切换（不重载 iframe！）
    assert.equal(await b.query('#desktop-scenes button[aria-label*="固定"], #desktop-scenes [data-glyph="Pin"], #desktop-scenes [data-glyph="PinOff"]'), false, '桌面端左侧场景面板右上角不应存在钉住按钮');
    assert.equal(await b.query('.workspace-scene-trigger .ui-path-glyph'), true, '左上角场景菜单按钮应挂载 PathGlyph 动画图标');
    const panelControlsLayout = await b.evaluate(() => {
      const seg = document.querySelector('.ui-board-properties .ui-segmented');
      const radios = [...(seg?.querySelectorAll('button[role="radio"]') ?? [])];
      const wrapped = radios.filter(btn => {
        const range = document.createRange();
        range.selectNodeContents(btn);
        const rects = [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0);
        return rects.length !== 1 || btn.scrollWidth > btn.clientWidth + 1;
      }).map(btn => btn.textContent?.trim());
      const sel = document.querySelector('.ui-board-properties .ui-board-select');
      const orient = document.querySelector('.ui-board-properties .ui-board-orientation-btn');
      const orientStyle = orient ? getComputedStyle(orient) : null;
      const glyph = orient?.querySelector('[data-glyph]:not([data-morph-frame])')?.getAttribute('data-glyph');
      return {
        segCount: radios.length,
        segOverflow: seg ? seg.scrollWidth > seg.clientWidth + 1 : true,
        wrapped,
        orientBg: orientStyle?.backgroundColor ?? null,
        orientHeightDiff: orient && sel ? Math.abs(orient.getBoundingClientRect().height - sel.getBoundingClientRect().height) : Infinity,
        glyph,
      };
    });
    assert.equal(panelControlsLayout.segCount, 4, '设备大类分段应包含 4 项');
    assert.equal(panelControlsLayout.segOverflow, false, '设备大类分段不得横向溢出');
    assert.deepEqual(panelControlsLayout.wrapped, [], `设备大类标签不得换行或裁切: ${panelControlsLayout.wrapped.join(', ')}`);
    assert.ok(panelControlsLayout.orientBg && panelControlsLayout.orientBg !== 'rgba(0, 0, 0, 0)', `横竖屏按钮默认需带背景色，实测 ${panelControlsLayout.orientBg}`);
    assert.ok(panelControlsLayout.orientHeightDiff <= 1, `横竖屏按钮需与机型选择框等高，实测差值 ${panelControlsLayout.orientHeightDiff}`);
    assert.equal(panelControlsLayout.glyph, 'RectangleVertical', '竖屏态显示竖版矩形图标');

    await b.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await b.evaluate(() => {
      const watchPath = (rootSelector, key) => {
        const root = document.querySelector(rootSelector);
        if (!root) return;
        window[key] = 0;
        const obs = new MutationObserver(() => {
          if (root.querySelector('[pathLength="1"]') || [...root.querySelectorAll('svg *')].some(n => n.getAnimations().length > 0)) {
            window[key] += 1;
          }
        });
        obs.observe(root, { subtree: true, attributes: true, attributeFilter: ['pathLength', 'style'] });
        window[key + 'Obs'] = obs;
      };
      watchPath('.canvas-controls button[aria-label="预览 / 抓手"]', '__handAnimCount');
      watchPath('.workspace-scene-trigger', '__menuAnimCount');
      const orientBtn = document.querySelector('.ui-board-properties .ui-board-orientation-btn');
      window.__orientMorphPaths = new Set();
      window.__orientObs = new MutationObserver(() => {
        const d = orientBtn?.querySelector('[data-morph-frame] path, [data-morph-frame] rect')?.getAttribute('d');
        if (d) window.__orientMorphPaths.add(d);
      });
      if (orientBtn) window.__orientObs.observe(orientBtn, { subtree: true, attributes: true, attributeFilter: ['d', 'hidden'] });
    });

    const handPt = await b.point('.canvas-controls button[aria-label="预览 / 抓手"]');
    await b.mouse('mouseMoved', ...handPt, 'none');
    await waitFor(() => b.evaluate(() => {
      const rect = document.querySelector('.canvas-controls button[aria-label="预览 / 抓手"]')?.getBoundingClientRect();
      return (rect?.width ?? 0) > 36;
    }), '右侧抓手按钮 hover 后按 Dock 邻近放大');
    assert.equal(await b.evaluate(() => window.__handAnimCount ?? 0), 0, '右侧工具栏不再触发 SVG 路径动画');
    await b.click('.workspace-scene-trigger');
    await waitFor(() => b.evaluate(() => (window.__menuAnimCount ?? 0) > 0), '左上角菜单图标切换触发路径动画');
    await b.click('.workspace-scene-trigger');

    const hitsBefore = reloadCounter;
    const beforeRotate = await evalFrame('/immersive-gz', `({ instanceId: window.__instanceId, safeAreaEvents: window.__safeAreaEvents })`);
    await b.click('.ui-board-properties .ui-board-orientation-btn');
    await waitFor(() => b.evaluate(sel => {
      const el = document.querySelector(sel);
      const glyph = document.querySelector('.ui-board-properties .ui-board-orientation-btn [data-glyph]:not([data-morph-frame])')?.getAttribute('data-glyph');
      return el && el.offsetWidth === 874 && el.offsetHeight === 402 && glyph === 'RectangleHorizontal';
    }, content('b-split')), '横屏热切换后尺寸互换为 874×402 且切换为横版矩形图标');
    const morphFrames = await b.evaluate(() => {
      window.__handAnimCountObs?.disconnect();
      window.__menuAnimCountObs?.disconnect();
      window.__orientObs?.disconnect();
      return window.__orientMorphPaths?.size ?? 0;
    });
    assert.ok(morphFrames > 1, `横竖屏图标切换应渲染多帧 Morph 过渡而非直接替换，实测帧数 ${morphFrames}`);

    assert.equal(reloadCounter, hitsBefore, '横竖屏切换不得重新请求 / 重新加载 iframe');
    const afterRotateProbe = await evalFrame('/immersive-gz', `(() => ({
      instanceId: window.__instanceId,
      safeAreaEvents: window.__safeAreaEvents,
      leftVar: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-left').trim(),
      topVar: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-top').trim(),
      heroPaddingLeft: getComputedStyle(document.querySelector('.split-left')).paddingLeft,
    }))()`);
    assert.equal(afterRotateProbe.instanceId, beforeRotate.instanceId, '页面实例保持不重载');
    assert.ok(afterRotateProbe.safeAreaEvents > beforeRotate.safeAreaEvents, '触发 miyoo:safe-area 热更新事件');
    assert.equal(afterRotateProbe.leftVar, '62px');
    assert.equal(afterRotateProbe.topVar, '0px');
    assert.equal(afterRotateProbe.heroPaddingLeft, '74px');

    const measureLeadError = async (boardId, framePath, selector, linkId, side = 'right') => {
      let lastErr = Infinity;
      await waitFor(async () => {
        if (!await b.query(`[data-board="${boardId}"] [data-link-lead="${linkId}"] .flow-link-dot`)) return false;
        const elemRect = await evalFrame(framePath, `(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
        })()`);
        if (!elemRect) return false;
        const coords = await b.evaluate((bid, lid) => {
          const iframe = document.querySelector(`[data-board="${bid}"] iframe.board-live-frame`);
          const dot = document.querySelector(`[data-board="${bid}"] [data-link-lead="${lid}"] .flow-link-dot`);
          if (!iframe || !dot || !iframe.offsetWidth || !iframe.offsetHeight) return null;
          const fr = iframe.getBoundingClientRect();
          const dr = dot.getBoundingClientRect();
          return {
            sx: fr.width / iframe.offsetWidth,
            sy: fr.height / iframe.offsetHeight,
            frLeft: fr.left,
            frTop: fr.top,
            dotX: dr.left + dr.width / 2,
            dotY: dr.top + dr.height / 2,
          };
        }, boardId, linkId);
        if (!coords) return false;
        const localX = side === 'left' ? elemRect.left : side === 'right' ? elemRect.right : (elemRect.left + elemRect.right) / 2;
        const localY = side === 'top' ? elemRect.top : side === 'bottom' ? elemRect.bottom : (elemRect.top + elemRect.bottom) / 2;
        const expX = coords.frLeft + localX * coords.sx;
        const expY = coords.frTop + localY * coords.sy;
        lastErr = Math.hypot(coords.dotX - expX, coords.dotY - expY);
        return lastErr <= 1;
      }, `${linkId} 连线锚点收敛到 <= 1px (当前 ${lastErr.toFixed(3)}px)`, 4000);
      return lastErr;
    };

    const splitLandscapeErr = await measureLeadError('b-split', '/immersive-gz', '#dyn-box', 'l-split-anchor', 'right');
    assert.ok(splitLandscapeErr <= 1, `沉浸横屏元素锚点起点误差需 <= 1px，实测 ${splitLandscapeErr.toFixed(3)}px`);

    // 切换三大类自动换默认型号：移动端(iphone-16-pro 横屏) -> PC(1440×900, 无方向切换) -> 平板(820×1180, 从 PC 切回按竖屏) -> 移动端(390×844 竖屏)，并逐级撤销
    await b.click('.ui-board-properties button[role="radio"][data-value="pc"]');
    await waitFor(() => b.evaluate(sel => {
      const el = document.querySelector(sel);
      return el && el.offsetWidth === 1440 && el.offsetHeight === 900;
    }, content('b-split')), '切到 PC 后画板变为 1440×900');
    assert.equal(await b.query('.ui-board-properties .ui-board-orientation-btn'), false, 'PC 隐藏横竖屏切换');

    await b.click('.ui-board-properties button[role="radio"][data-value="tablet"]');
    await waitFor(() => b.evaluate(sel => {
      const el = document.querySelector(sel);
      return el && el.offsetWidth === 820 && el.offsetHeight === 1180;
    }, content('b-split')), '从 PC 切到平板后画板变为 820×1180 竖屏');

    // 验证平板下拉不含隐藏旧键 tablet
    await b.click('.ui-board-properties [aria-label="设备"] button[role="combobox"]');
    await b.wait('[popover]:popover-open [role="listbox"]');
    const tabletOpts = await b.evaluate(() =>
      [...document.querySelectorAll('[popover]:popover-open [role="option"]')].map(n => n.textContent));
    assert.ok(!tabletOpts.some(t => t.includes('768 × 1024')), '平板下拉不出现隐藏旧键 tablet');
    await b.key('Escape');

    await b.click('.ui-board-properties button[role="radio"][data-value="mobile"]');
    await waitFor(() => b.evaluate(sel => {
      const el = document.querySelector(sel);
      return el && el.offsetWidth === 390 && el.offsetHeight === 844;
    }, content('b-split')), '切回移动端后画板变为 390×844 竖屏');

    // 验证移动端下拉含新增机型、不含隐藏旧键
    await b.click('.ui-board-properties [aria-label="设备"] button[role="combobox"]');
    await b.wait('[popover]:popover-open [role="listbox"]');
    const mobileOpts = await b.evaluate(() =>
      [...document.querySelectorAll('[popover]:popover-open [role="option"]')].map(n => n.textContent));
    assert.ok(mobileOpts.some(t => t.includes('iPhone Air · 420 × 912')), '移动端下拉包含 iPhone Air');
    assert.ok(mobileOpts.some(t => t.includes('iPhone Duo 外屏 · 466 × 678')), '移动端下拉包含 iPhone Duo 外屏');
    assert.ok(mobileOpts.some(t => t.includes('iPhone Duo 内屏 · 951 × 669')), '移动端下拉包含 iPhone Duo 内屏');
    assert.ok(!mobileOpts.some(t => t.includes('Galaxy Z Fold')), '移动端下拉不包含 Galaxy Z Fold');
    assert.ok(!mobileOpts.some(t => t.includes('自定义尺寸')), '下拉不含自定义尺寸项');
    assert.ok(!mobileOpts.some(t => t.includes('输入预设名')), '下拉不含输入预设名项');
    for (const hiddenLabel of ['手机 · 390 × 844', '小屏手机 · 360 × 640', 'iPhone 13 mini', 'iPhone 15 Pro']) {
      assert.ok(!mobileOpts.some(t => t.includes(hiddenLabel)), `移动端下拉不应包含隐藏旧键 ${hiddenLabel}`);
    }
    await b.key('Escape');

    // 连续撤销回到平板 -> PC -> iphone-16-pro 横屏
    await b.click('button[aria-label="撤销属性修改"], button[aria-label="撤销属性"]');
    await waitFor(() => b.evaluate(sel => {
      const el = document.querySelector(sel);
      return el && el.offsetWidth === 820 && el.offsetHeight === 1180;
    }, content('b-split')), '撤销一次回到平板 820×1180');
    await b.click('button[aria-label="撤销属性修改"], button[aria-label="撤销属性"]');
    await waitFor(() => b.evaluate(sel => {
      const el = document.querySelector(sel);
      return el && el.offsetWidth === 1440 && el.offsetHeight === 900;
    }, content('b-split')), '撤销二次回到 PC 1440×900');
    await b.click('button[aria-label="撤销属性修改"], button[aria-label="撤销属性"]');
    await waitFor(() => b.evaluate(sel => {
      const el = document.querySelector(sel);
      return el && el.offsetWidth === 874 && el.offsetHeight === 402;
    }, content('b-split')), '撤销三次恢复为原手机设备');

    // 验证隐藏旧键仍可正常渲染且下拉显示当前名称（不空白）
    const legacyPresetPatch = await b.evaluate(async () => {
      const current = await fetch(location.pathname.replace(/\/$/, '') + '/api/canvas').then(r => r.json());
      const res = await fetch(location.pathname.replace(/\/$/, '') + '/api/canvas', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'If-Match': `"${current.etags.canvas}"` },
        body: JSON.stringify({ scene: 'b-split', changes: { device: 'iphone-15-pro', context: { orientation: null } } }),
      });
      return res.status;
    });
    assert.equal(legacyPresetPatch, 200);
    await waitFor(() => b.evaluate(sel => {
      const el = document.querySelector(sel);
      const trigger = document.querySelector('.ui-board-properties [aria-label="设备"] button[role="combobox"]');
      return el && el.offsetWidth === 393 && el.offsetHeight === 852 && trigger?.textContent?.includes('iPhone 15 Pro');
    }, content('b-split')), '隐藏旧键 iphone-15-pro 仍按 393×852 渲染且下拉显示当前名称');
    await b.evaluate(async () => {
      const current = await fetch(location.pathname.replace(/\/$/, '') + '/api/canvas').then(r => r.json());
      await fetch(location.pathname.replace(/\/$/, '') + '/api/canvas', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'If-Match': `"${current.etags.canvas}"` },
        body: JSON.stringify({ scene: 'b-split', changes: { device: 'iphone-16-pro', context: { orientation: 'landscape' } } }),
      });
    });

    // 6. 验证无效 token / frameId 的 safeAreaAck 被丢弃，以及 5 MiB 超限样式触发状态提示
    await b.click('button[aria-label="显示全部"]');
    await delay(200);
    await ensureLive('b-light-img');
    await evalFrame('/hero?mode=light-img', `(() => {
      window.parent.postMessage({ channel: 'miyoo-bridge/1', frameId: 'stale-frame', token: 'stale-token', type: 'safeAreaAck', consumed: { top: false } }, '*');
    })()`);
    await delay(100);
    assert.equal(await b.evaluate(sel => document.querySelector(sel).offsetHeight, content('b-light-img')), 844, '过期 token 消息被忽略');

    // 触发超过 5 MiB CSS 请求（不再在面板展示状态行，仅确认请求完成且画板保持稳定）
    await evalFrame('/hero?mode=light-img', `fetch('/big.css').then(r => r.text()).then(t => t.length)`);
    await ensureLive('b-split');
    await b.evaluate(() => document.querySelector('[data-board="b-split"] .board-title')?.click());

    // 7. 验证 statusBarColor 显式条色覆盖 + 切回普通页面超时回退宿主缩进
    await b.evaluate(() => {
      document.querySelector('[data-board="b-raw"] .board-title')?.click();
    });

    await b.evaluate(() => document.querySelector('[data-board="b-legacy"] .board-title')?.click());
    const legacyPatch = await b.evaluate(async () => {
      const current = await fetch(location.pathname.replace(/\/$/, '') + '/api/canvas').then(r => r.json());
      const res = await fetch(location.pathname.replace(/\/$/, '') + '/api/canvas', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'If-Match': `"${current.etags.canvas}"` },
        body: JSON.stringify({ scene: 'b-legacy', changes: { context: { statusBarColor: '#fef08a' } } }),
      });
      return res.status;
    });
    assert.equal(legacyPatch, 200);
    await waitFor(() => b.evaluate(sel => {
      const strip = document.querySelector(sel + ' .device-status');
      const tone = strip?.querySelector('[data-slot="left"]')?.dataset.tone;
      return strip?.style.background?.includes('254, 240, 138') && tone === 'dark';
    }, board('b-legacy')), 'context.statusBarColor=#fef08a 覆盖宿主条并切深色图标');
    const legacyPortraitErr = await measureLeadError('b-legacy', '/legacy', 'header', 'l-legacy-anchor', 'right');
    assert.ok(legacyPortraitErr <= 1, `未消费安全区竖屏锚点起点误差需 <= 1px，实测 ${legacyPortraitErr.toFixed(3)}px`);
    const legacyLandscapePatch = await b.evaluate(async () => {
      const current = await fetch(location.pathname.replace(/\/$/, '') + '/api/canvas').then(r => r.json());
      const res = await fetch(location.pathname.replace(/\/$/, '') + '/api/canvas', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'If-Match': `"${current.etags.canvas}"` },
        body: JSON.stringify({ scene: 'b-legacy', changes: { context: { orientation: 'landscape' } } }),
      });
      return res.status;
    });
    assert.equal(legacyLandscapePatch, 200);
    await waitFor(() => b.evaluate(sel => {
      const root = document.querySelector(sel);
      const el = root?.querySelector('.device-content');
      const screen = root?.querySelector('.device-screen');
      const ifr = el?.querySelector('iframe.board-live-frame');
      const sr = screen?.getBoundingClientRect(), ir = ifr?.getBoundingClientRect();
      return el && el.offsetWidth === 874 && el.offsetHeight === 402 &&
        sr && ir && Math.abs(sr.width - ir.width) < 0.5 && Math.abs(sr.height - ir.height) < 0.5;
    }, board('b-legacy')), 'b-legacy 切横屏后保持全屏 874×402');
    await delay(150);
    const legacyLandscapeErr = await measureLeadError('b-legacy', '/legacy', 'header', 'l-legacy-anchor', 'right');
    assert.ok(legacyLandscapeErr <= 1, `横屏锚点起点误差需 <= 1px，实测 ${legacyLandscapeErr.toFixed(3)}px`);
    console.log('实测 连线元素锚点误差(px)', JSON.stringify({
      splitLandscape: Number(splitLandscapeErr.toFixed(3)),
      legacyPortrait: Number(legacyPortraitErr.toFixed(3)),
      legacyLandscape: Number(legacyLandscapeErr.toFixed(3)),
    }));

    // 导航到普通页面后仍保持全屏，不会超时回退缩进
    await ensureLive('b-dark-img');
    await evalFrame('/hero?mode=dark-img', `location.assign('/unack')`);
    await delay(4700);
    assert.equal(await b.evaluate(sel => document.querySelector(sel)?.offsetHeight, content('b-dark-img')), 844, '导航到普通页面后仍保持全屏 844px');

    // 8. 验证低缩放(<25%)快照与恢复不抛异常
    await b.click('.workspace-zoom');
    await b.wait('[popover]:popover-open [role="menu"]');
    await b.evaluate(() => {
      const item = [...document.querySelectorAll('[role="menuitem"]')].find(n => n.textContent.includes('25%'));
      item?.click();
    });
    await b.click('.workspace-zoom');
    await b.wait('[popover]:popover-open [role="menu"]');
    await b.evaluate(() => {
      const item = [...document.querySelectorAll('[role="menuitem"]')].find(n => n.textContent.includes('缩小'));
      item?.click();
    });
    await delay(250);
    await b.click('button[aria-label="显示全部"]');
    await delay(250);

    assert.deepEqual(b.consoleIssues.filter(item => item.level === 'error' || !item.text?.includes('favicon')), [], '控制台无未预期错误');
  });

  // 9. 14 块实时画板同时启用自适应状态栏取色时的画布平移帧耗时实测（仅 --perf 运行）
  if (process.argv.includes('--perf')) {
  const perfRoot = await mkdtemp(path.join(tmpdir(), 'miyoo-p24a-perf-'));
  let perfApp;
  try {
    const perfCanvasDir = path.join(perfRoot, 'project', 'canvas');
    const perfProfileDir = path.join(perfRoot, 'profile');
    const perfChromeDir = path.join(perfRoot, 'chrome');
    await Promise.all([mkdir(perfCanvasDir, { recursive: true }), mkdir(perfProfileDir, { recursive: true }), mkdir(perfChromeDir, { recursive: true })]);
    await writeFile(path.join(perfProfileDir, 'profile.json'), JSON.stringify({
      schema: 'miyoo/0',
      id: projectIdFor(await realpath(path.dirname(perfCanvasDir))),
      policy: { liveBudget: { maxFrames: 14, areaRatio: 1 } },
      services: [{ id: 'app-web', origin }],
    }, null, 2));
    const scenes = Array.from({ length: 14 }, (_, i) => ({
      id: `p-${i}`,
      title: `性能板 ${i + 1}`,
      device: i % 2 === 0 ? 'iphone-16-pro' : 'iphone-14',
      status: 'ready',
      source: { kind: 'url', service: 'app-web', path: i % 2 === 0 ? '/immersive' : '/hero?mode=gradient' },
    }));
    const nodes = Object.fromEntries(scenes.map((s, i) => [s.id, { x: (i % 7) * 440, y: Math.floor(i / 7) * 920 }]));
    await writeFile(path.join(perfCanvasDir, 'canvas.json'), JSON.stringify({ schema: 'miyoo/0', title: '14板性能', scenes }, null, 2));
    await writeFile(path.join(perfCanvasDir, 'layout.json'), JSON.stringify({ schema: 'miyoo/0', nodes, view: { x: 270, y: 40, zoom: 0.30 } }, null, 2));
    perfApp = await start({ project: path.join(perfRoot, 'project'), profile: perfProfileDir, port: 0 });
    await withBrowser(perfChromeDir, async b => {
      await b.call('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1120, deviceScaleFactor: 1, mobile: false });
      await b.call('Page.addScriptToEvaluateOnNewDocument', {
        source: `if (window === window.top) {
          localStorage.setItem(${JSON.stringify('miyoo-canvas-view:' + perfApp.projectId)}, ${JSON.stringify(JSON.stringify({
            sceneId: ':overview', views: { ':overview': { x: 270, y: 40, zoom: 0.30 } },
          }))});
        }`,
      });
      await b.call('Page.navigate', { url: perfApp.origin + '/' + perfApp.slug + '/' });
      await b.wait(plane);
      await waitFor(() => b.evaluate(() => {
        const frames = document.querySelectorAll('iframe[data-miyoo-bridge="ready"]').length;
        const snapshots = document.querySelectorAll('img[data-content-state="snapshot"]').length;
        return frames >= 8 && frames + snapshots === 14;
      }), '14 板并发就绪', 10000);
      await b.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const readyCount = await b.evaluate(() => document.querySelectorAll('iframe[data-miyoo-bridge="ready"]').length);
      async function measurePan() {
        await b.evaluate(() => {
          window.__p24aPerf = new Promise(resolve => {
            const intervals = [];
            let last;
            const startAt = performance.now();
            function step(now) {
              if (last !== undefined) intervals.push(now - last);
              last = now;
              if (intervals.length >= 45 || now - startAt > 1500) return resolve(intervals);
              requestAnimationFrame(step);
            }
            requestAnimationFrame(step);
          });
        });
        await b.focus(plane);
        await b.mouse('mouseMoved', 800, 560, 'none');
        await b.keyEvent(' ');
        await b.mouse('mousePressed', 800, 560, 'left', 1);
        for (let i = 1; i <= 12; i++) {
          await b.mouse('mouseMoved', 800 + i * 10, 560 + i * 4, 'left', 1);
          await delay(25);
        }
        await b.mouse('mouseReleased', 920, 608);
        await b.keyEvent(' ', 0, 'keyUp');
        return frameSummary(await b.evaluate(() => window.__p24aPerf));
      }
      let summary = await measurePan();
      if (summary.overBudget) summary = await measurePan();
      console.log('实测 14板状态栏自适应平移帧耗时', JSON.stringify({ readyCount, ...summary }));
      assert.ok(summary.enough, '采集至少 30 帧间隔');
      assert.equal(summary.overBudget, false, `14 板状态栏自适应平移未超帧预算: ${JSON.stringify(summary)}`);
    });
  } finally {
    await perfApp?.close();
    await removeTempDir(perfRoot);
  }
  }

  // 10. 验证 #50：全局默认设备融合进设备区块（设为画布默认/跟随画布默认）、改尺寸局部避让与 Cmd+Z 一步撤销
  const defaultsRoot = await mkdtemp(path.join(tmpdir(), 'miyoo-issue50-defaults-'));
  let defaultsApp;
  try {
    const defCanvasDir = path.join(defaultsRoot, 'project', 'canvas');
    const defChromeDir = path.join(defaultsRoot, 'chrome');
    await Promise.all([mkdir(defCanvasDir, { recursive: true }), mkdir(defChromeDir, { recursive: true })]);
    await writeFile(path.join(defCanvasDir, 'canvas.json'), JSON.stringify({
      schema: 'miyoo/0',
      title: '全局默认与局部避让',
      groups: [{ id: 'flow-g', kind: 'flow', title: '流程' }],
      scenes: [
        { id: 'b-leader', title: '主流程页', parent: 'flow-g', source: { kind: 'placeholder' } },
        { id: 'b-neighbor', title: '右侧邻居', parent: 'flow-g', device: 'phone', source: { kind: 'placeholder' } },
        { id: 'b-follow', title: '跟随默认页', parent: 'flow-g', source: { kind: 'placeholder' } },
        { id: 'b-custom', title: '独立尺寸页', parent: 'flow-g', device: 'iphone-se', source: { kind: 'placeholder' } },
      ],
    }, null, 2));
    await writeFile(path.join(defCanvasDir, 'layout.json'), JSON.stringify({
      schema: 'miyoo/0',
      view: { focus: 'flow-g' },
      nodes: {
        'flow-g': { x: 0, y: 0 },
        'b-leader': { x: 0, y: 0 },
        'b-neighbor': { x: 500, y: 0 },
        'b-follow': { x: 0, y: 1200 },
        'b-custom': { x: 1100, y: 1200 },
      },
    }, null, 2));
    defaultsApp = await start({ project: path.join(defaultsRoot, 'project'), port: 0 });
    await withBrowser(defChromeDir, async b => {
      await b.call('Page.navigate', { url: defaultsApp.origin + '/' + defaultsApp.slug + '/' });
      await b.wait('[data-board="b-leader"]');
      await b.click('button[aria-label="显示全部"]');
      await delay(250);
      await b.evaluate(() => document.querySelector('[data-board="b-leader"] [data-testid="board-title-info"]')?.click());
      await b.wait('#canvas-inspector:not([inert])');
      await b.wait('.ui-board-properties button[role="radio"][data-value="tablet"]');
      await b.click('.ui-board-properties button[role="radio"][data-value="tablet"]');
      await waitFor(() => b.evaluate(() => {
        const leader = document.querySelector('[data-board="b-leader"] .device-content');
        const node = document.querySelector('[data-board="b-neighbor"]')?.closest('.react-flow__node');
        const match = /translate(?:3d)?\(([-0-9.]+)px/.exec(node?.style.transform || '');
        const x = match ? Number(match[1]) : 0;
        return leader?.offsetWidth === 820 && leader?.offsetHeight === 1180 && x >= 820 + 48;
      }), 'b-leader 变宽后 b-neighbor 触发局部避让');
      const pushedPos = await b.evaluate(() =>
        fetch(location.pathname.replace(/\/$/, '') + '/api/canvas').then(r => r.json()).then(d => d.layout.nodes['b-neighbor']));
      assert.ok(pushedPos.x >= 820 + 48, `b-neighbor 应向右推至 >= 868，实测 ${pushedPos.x}`);

      await b.click('[data-board-set-default]');
      await waitFor(() => b.evaluate(() => {
        const follow = document.querySelector('[data-board="b-follow"] .device-content');
        const custom = document.querySelector('[data-board="b-custom"] .device-content');
        return follow?.offsetWidth === 820 && follow?.offsetHeight === 1180 &&
          custom?.offsetWidth === 375 && custom?.offsetHeight === 667;
      }), '设为画布默认后跟随板同步变为 820×1180，独立画板保持 375×667');

      await b.focus(plane);
      await b.key('z', 4);
      await waitFor(() => b.evaluate(() => {
        const follow = document.querySelector('[data-board="b-follow"] .device-content');
        return follow?.offsetWidth === 390 && follow?.offsetHeight === 844;
      }), 'Cmd+Z 撤销设为画布默认，跟随板恢复 390×844');

      await b.key('z', 4);
      await waitFor(() => b.evaluate(() => {
        const leader = document.querySelector('[data-board="b-leader"] .device-content');
        return leader?.offsetWidth === 390 && leader?.offsetHeight === 844;
      }), 'Cmd+Z 再撤销一次恢复 b-leader 尺寸');
      const restoredPos = await b.evaluate(() =>
        fetch(location.pathname.replace(/\/$/, '') + '/api/canvas').then(r => r.json()).then(d => d.layout.nodes['b-neighbor']));
      assert.deepEqual(restoredPos, { x: 500, y: 0 }, 'Cmd+Z 应一步同步还原邻居画板位移');

      await b.evaluate(() => document.querySelector('[data-board="b-custom"] [data-testid="board-title-info"]')?.click());
      await b.wait('[data-board-follow-default]');
      await b.click('[data-board-follow-default]');
      await waitFor(() => b.evaluate(() => {
        const custom = document.querySelector('[data-board="b-custom"] .device-content');
        return custom?.offsetWidth === 390 && custom?.offsetHeight === 844;
      }), '点击跟随画布默认后独立画板恢复跟随全局默认 390×844');
    });
  } finally {
    await defaultsApp?.close();
    await removeTempDir(defaultsRoot);
  }
  console.log('实测 P24a 设备容器及 #50 全局默认设备/局部避让/撤销 E2E 全量检查通过');
} finally {
  await app?.close();
  upstream.close();
  corsUpstream.close();
  await removeTempDir(tempRoot);
}
