import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build, stop } from 'esbuild';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

const shotsDir = path.join(tmpdir(), 'miyoo-p25-s20');
await mkdir(shotsDir, { recursive: true });

async function openScene(b, url, scopeKey, camera) {
  const { identifier } = await b.call('Page.addScriptToEvaluateOnNewDocument', {
    source: `if (window === window.top) { localStorage.removeItem('miyoo-theme'); localStorage.setItem(${JSON.stringify('miyoo-canvas-view:' + scopeKey)}, ${JSON.stringify(JSON.stringify(camera))}); }`,
  });
  try {
    await b.call('Page.navigate', { url });
  } finally {
    await b.call('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {});
  }
}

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

async function buildZoom400Bundle() {
  const root = new URL('../', import.meta.url);
  const limits = {
    'flow-adapter.jsx': ['export const maximumZoom = 2;', 'export const maximumZoom = 4;'],
    'camera-session.mjs': ['value.zoom <= 2', 'value.zoom <= 4'],
  };
  try {
    const { outputFiles } = await build({
      absWorkingDir: fileURLToPath(root),
      entryPoints: ['src/workspace.jsx'],
      bundle: true,
      publicPath: '/ui',
      loader: { '.svg': 'file', '.woff2': 'file', '.woff': 'file', '.ttf': 'file' },
      outfile: 'dist/workspace.js',
      write: false,
      plugins: [{
        name: 'p25-zoom-400-probe',
        setup(builder) {
          builder.onLoad({ filter: /(?:flow-adapter\.jsx|camera-session\.mjs)$/ }, async ({ path: filename }) => {
            const [before, after] = limits[path.basename(filename)];
            const contents = await readFile(filename, 'utf8');
            assert.ok(contents.includes(before), `缩放探针未匹配 ${path.basename(filename)}`);
            return { contents: contents.replace(before, after), loader: filename.endsWith('.jsx') ? 'jsx' : 'js' };
          });
        },
      }],
    });
    return Buffer.from(outputFiles.find(file => path.basename(file.path) === 'workspace.js').contents);
  } finally {
    await stop();
  }
}

const chromeStats = () => {
  const lines = execFileSync('ps', ['-axo', 'pid,ppid,rss,%cpu,command'], { encoding: 'utf8' }).split('\n').slice(1);
  const rows = lines.map(line => line.trim().split(/\s+/));
  const ids = new Set(rows.filter(([, parent, , , ...cmd]) =>
    parent === String(process.pid) && cmd.includes('--remote-debugging-port=0')).map(([pid]) => pid));
  for (let i = 0; i < rows.length; i++) {
    const size = ids.size;
    for (const [pid, parent] of rows) if (ids.has(parent)) ids.add(pid);
    if (size === ids.size) break;
  }
  return rows.filter(([pid]) => ids.has(pid)).reduce((acc, [, , rss]) => ({
    rssMiB: Math.round((acc.rssMiB + Number(rss) / 1024) * 10) / 10,
  }), { rssMiB: 0 });
};

const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-p25-e2e-'));
const miyooHome = path.join(temp, 'miyoo-home');
const projectS20 = path.join(temp, 'project-s20');
const profileS20 = path.join(temp, 'profile-s20');
const projectPerf = path.join(temp, 'project-perf');
const profilePerf = path.join(temp, 'profile-perf');
const prevHome = process.env.MIYOO_HOME;
process.env.MIYOO_HOME = miyooHome;

const upstreamPort = await getFreePort();
const crossPort = await getFreePort();
const zoom400Bundle = await buildZoom400Bundle();

const crossOriginServer = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><body><button id="inner-btn">跨源按钮</button></body></html>');
});
await new Promise(resolve => crossOriginServer.listen(crossPort, '127.0.0.1', resolve));

const upstreamServer = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${upstreamPort}`);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  if (url.pathname === '/child') {
    res.end(`<!doctype html><html><body style="margin:0;padding:12px;background:#eef2ff">
      <button id="inner-btn" style="width:120px;height:36px">子帧按钮</button>
    </body></html>`);
    return;
  }
  if (url.pathname === '/source') {
    res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
      body{margin:0;height:2200px;background:#f8fafc;color:#0f172a;font:14px system-ui;position:relative}
      #cta{position:absolute;left:125px;top:240px;width:140px;height:48px;border:0;border-radius:8px;background:#2563eb;color:#fff;font-weight:600}
      #child{position:absolute;left:24px;top:400px;width:220px;height:90px;border:1px solid #cbd5e1}
      #cross{position:absolute;left:24px;top:510px;width:220px;height:60px;border:1px solid #cbd5e1}
    </style></head><body>
      <button id="cta" type="button">去确认订单</button>
      <iframe id="child" src="/child"></iframe>
      <iframe id="cross" src="http://127.0.0.1:${crossPort}/x"></iframe>
    </body></html>`);
    return;
  }
  if (url.pathname === '/mcp-src') {
    res.end(`<!doctype html><html><body style="margin:0;background:#ffffff;position:relative">
      <button data-testid="mcp-next" style="position:absolute;left:180px;top:300px;width:120px;height:44px">去结账</button>
    </body></html>`);
    return;
  }
  if (url.pathname.startsWith('/perf/')) {
    const idx = Number(url.pathname.slice('/perf/'.length)) || 0;
    const top = 120 + (idx % 4) * 70;
    const left = 60 + (idx % 3) * 40;
    res.end(`<!doctype html><html><body style="margin:0;height:900px;background:#ffffff;position:relative">
      <button id="cta-${idx}" style="position:absolute;left:${left}px;top:${top}px;width:140px;height:40px">按钮 ${idx}</button>
    </body></html>`);
    return;
  }
  res.end(`<!doctype html><html><body style="margin:0;padding:24px;font:15px system-ui"><h3>${url.pathname}</h3></body></html>`);
});
await new Promise(resolve => upstreamServer.listen(upstreamPort, '127.0.0.1', resolve));

const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;
let canvasServer;

try {
  await Promise.all([
    mkdir(path.join(projectS20, 'canvas'), { recursive: true }),
    mkdir(profileS20, { recursive: true }),
    mkdir(path.join(projectPerf, 'canvas'), { recursive: true }),
    mkdir(profilePerf, { recursive: true }),
  ]);

  const s20Boards = [
    { id: 'src', title: '订单源页', status: 'ready', source: { kind: 'url', service: 'web', path: '/source' }, device: 'phone' },
    { id: 't-top', title: '顶部目标', status: 'ready', source: { kind: 'url', service: 'web', path: '/target-top' }, device: 'phone-small' },
    { id: 't-right', title: '右侧目标', status: 'ready', source: { kind: 'url', service: 'web', path: '/target-right' }, device: 'phone-small' },
    { id: 't-bottom', title: '底部目标', status: 'ready', source: { kind: 'url', service: 'web', path: '/target-bottom' }, device: 'phone-small' },
    { id: 't-left', title: '左侧目标', status: 'ready', source: { kind: 'url', service: 'web', path: '/target-left' }, device: 'phone-small' },
    { id: 't-fallback', title: '回退目标', status: 'ready', source: { kind: 'url', service: 'web', path: '/target-fallback' }, device: 'phone-small' },
    { id: 't-nested', title: '子帧目标', status: 'ready', source: { kind: 'url', service: 'web', path: '/target-nested' }, device: 'phone-small' },
    { id: 't-cross', title: '跨源目标', status: 'ready', source: { kind: 'url', service: 'web', path: '/target-cross' }, device: 'phone-small' },
  ];
  await writeFile(path.join(profileS20, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: 'p25-s20',
    services: [{ id: 'web', origin: upstreamOrigin }],
  }));
  await writeFile(path.join(projectS20, 'canvas', 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: '元素锚点连线 S20',
    groups: [{ id: 'g-main', kind: 'flow', title: '元素锚点连线' }],
    scenes: s20Boards.map(b => ({ ...b, parent: 'g-main' })),
    links: [
      { id: 'l-top', kind: 'navigate', from: 'src', to: 't-top', label: '上边朝向', anchor: { selector: '#cta' } },
      { id: 'l-right', kind: 'navigate', from: 'src', to: 't-right', label: '右边', anchor: { selector: '#cta', side: 'right' } },
      { id: 'l-bottom', kind: 'navigate', from: 'src', to: 't-bottom', label: '下边', anchor: { selector: '#cta', side: 'bottom' } },
      { id: 'l-left', kind: 'navigate', from: 'src', to: 't-left', label: '左边', anchor: { selector: '#cta', side: 'left' } },
      { id: 'l-fallback', kind: 'navigate', from: 'src', to: 't-fallback', label: '失效回退', anchor: { selector: '#does-not-exist', point: { x: 1, y: 0.78 } } },
      { id: 'l-nested', kind: 'navigate', from: 'src', to: 't-nested', label: '同源子帧', anchor: { selector: 'miyoo-frame:["#child","#inner-btn"]' } },
      { id: 'l-cross', kind: 'navigate', from: 'src', to: 't-cross', label: '跨源回退', anchor: { selector: 'miyoo-frame:["#cross","#inner-btn"]', point: { x: 1, y: 0.9 } } },
    ],
  }, null, 2));
  await writeFile(path.join(projectS20, 'canvas', 'layout.json'), JSON.stringify({
    schema: 'miyoo/0',
    nodes: {
      'g-main': { x: 0, y: 0 },
      src: { x: 40, y: 420 },
      't-top': { x: 640, y: -320 },
      't-right': { x: 640, y: 200 },
      't-bottom': { x: 640, y: 660 },
      't-left': { x: 640, y: 1120 },
      't-fallback': { x: 1160, y: 420 },
      't-nested': { x: 1160, y: 920 },
      't-cross': { x: 1160, y: 1420 },
    },
  }, null, 2));
  await writeFile(path.join(projectS20, 'canvas', 'annotations.json'), JSON.stringify({
    schema: 'miyoo/0',
    items: [
      { id: 'pin-1', scene: 'src', point: { x: 0.5, y: 0.3 }, text: '图层检验标注钉', status: 'open', author: 'user', createdAt: '2026-12-10T00:00:00Z' },
    ],
  }, null, 2));

  canvasServer = await start({ port: 0, project: projectS20, profile: profileS20 });
  const origin = canvasServer.origin;
  const apiRes = await fetch(origin + '/' + canvasServer.slug + '/api/canvas');
  const apiData = await apiRes.json();
  assert.equal(apiRes.status, 200, JSON.stringify(apiData.diagnostics));
  const scope = apiData.scope;

  await withBrowser(path.join(temp, 'chrome-s20'), async b => {
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.call('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-color-scheme', value: 'light' }],
    });

    await openScene(b, origin + '/' + canvasServer.slug + '/?scene=g-main', scope, { sceneId: 'g-main', views: { 'g-main': { x: 60, y: -360, zoom: 1 } } });
    await b.wait('.canvas-board[data-board="src"] iframe[data-miyoo-bridge="ready"]');
    await b.wait('[data-link-lead="l-top"]');
    await b.wait('[data-link-lead="l-right"]');
    await b.wait('[data-link-lead="l-bottom"]');
    await b.wait('[data-link-lead="l-left"]');
    await b.wait('[data-link-lead="l-nested"]');

    // 选中源画板 + 确保标注钉存在，检查图层与连线几何。
    await b.click('[data-board="src"] .board-title');
    await b.wait('[data-board="src"][data-board-selected]');
    await b.wait('.canvas-pin-layer .canvas-screen-pin');

    const checkGeometry = await b.evaluate(() => {
      const boardNode = document.querySelector('[data-board="src"]');
      const boardSurface = boardNode.querySelector('.board-surface');
      const leadsSvg = boardNode.querySelector('.flow-link-leads');
      const selectionBox = boardNode.querySelector('.ui-board-selection');
      const pinLayer = document.querySelector('.canvas-pin-layer');
      const iframe = boardNode.querySelector('iframe');
      const frameScreen = iframe.getBoundingClientRect();
      const boardScreen = boardSurface.getBoundingClientRect();
      const bw = boardSurface.offsetWidth;
      const bh = boardSurface.offsetHeight;
      const scale = boardScreen.width / bw;

      // #cta 在 /source 页面视口内的 CSS 位置为 left:125, top:240, width:140, height:48。
      const cLeft = frameScreen.left + 125 * scale;
      const cTop = frameScreen.top + 240 * scale;
      const cRight = cLeft + 140 * scale;
      const cBottom = cTop + 48 * scale;
      const midpoints = {
        top: { x: (cLeft + cRight) / 2, y: cTop },
        right: { x: cRight, y: (cTop + cBottom) / 2 },
        bottom: { x: (cLeft + cRight) / 2, y: cBottom },
        left: { x: cLeft, y: (cTop + cBottom) / 2 },
      };

      const leadResults = {};
      for (const id of ['l-top', 'l-right', 'l-bottom', 'l-left', 'l-nested']) {
        const g = leadsSvg.querySelector(`[data-link-lead="${id}"]`);
        const side = g.getAttribute('data-link-lead-side');
        const dot = g.querySelector('circle');
        const pathEl = g.querySelector('path.flow-link-lead');
        const dotRect = dot.getBoundingClientRect();
        const dotScreen = { x: dotRect.left + dotRect.width / 2, y: dotRect.top + dotRect.height / 2 };
        const total = pathEl.getTotalLength();
        const pts = Array.from({ length: 41 }, (_, i) => pathEl.getPointAtLength((total * i) / 40));
        const endPt = pts[pts.length - 1];
        const nearEnd = pts[pts.length - 3];
        const angleDeg = Math.abs(Math.atan2(endPt.y - nearEnd.y, endPt.x - nearEnd.x) * 180 / Math.PI);
        const insideBoard = pts.every(p => p.x >= -0.5 && p.x <= bw + 0.5 && p.y >= -0.5 && p.y <= bh + 0.5);

        let crossesCta = false;
        if (id !== 'l-nested') {
          const sx = bw / boardScreen.width;
          const elemBox = {
            left: (cLeft - boardScreen.left) * sx + 1,
            right: (cRight - boardScreen.left) * sx - 1,
            top: (cTop - boardScreen.top) * sx + 1,
            bottom: (cBottom - boardScreen.top) * sx - 1,
          };
          crossesCta = pts.slice(2).some(p => p.x > elemBox.left && p.x < elemBox.right && p.y > elemBox.top && p.y < elemBox.bottom);
        }
        const isVertExit = (Math.abs(endPt.y) < 1 || Math.abs(endPt.y - bh) < 1) && endPt.x > 1 && endPt.x < bw - 1;
        const rawExit = angleDeg > 90 ? 180 - angleDeg : angleDeg;
        leadResults[id] = {
          side,
          midpointErr: id === 'l-nested' ? 0 : Math.hypot(dotScreen.x - midpoints[side].x, dotScreen.y - midpoints[side].y),
          insideBoard,
          crossesCta,
          endX: endPt.x,
          endY: endPt.y,
          exitAngleDeg: isVertExit ? Math.abs(90 - rawExit) : rawExit,
        };
      }

      const outerEdges = [...document.querySelectorAll('[data-link-from="src"] path.flow-link')].map(p => ({
        id: p.closest('.react-flow__edge').dataset.id,
        start: p.getPointAtLength(0),
      }));
      const rightPorts = outerEdges.filter(e => Math.abs(e.start.x - (40 + bw)) < 2).map(e => e.start.y).sort((a, b) => a - b);
      const minPortGap = rightPorts.slice(1).reduce((m, y, i) => Math.min(m, y - rightPorts[i]), Infinity);

      const fallbackDot = document.querySelector('[data-link-adornment="l-fallback"] circle');
      const crossDot = document.querySelector('[data-link-adornment="l-cross"] circle');
      const topLeadDot = leadsSvg.querySelector('[data-link-lead="l-top"] circle');
      const boardOrder = boardSurface.compareDocumentPosition(leadsSvg);
      const selOrder = leadsSvg.compareDocumentPosition(selectionBox);
      const pinZ = Number(getComputedStyle(pinLayer).zIndex) || 0;
      const selZ = Number(getComputedStyle(selectionBox).zIndex) || 0;

      return {
        outerEdgeCount: outerEdges.length,
        leadResults,
        minPortGap,
        hasFallbackDot: Boolean(fallbackDot),
        hasCrossDot: Boolean(crossDot),
        hasTopEdgeDotHidden: !document.querySelector('[data-link-adornment="l-top"] circle'),
        topLeadPresent: Boolean(topLeadDot),
        layerOk: Boolean(boardOrder & Node.DOCUMENT_POSITION_FOLLOWING) &&
          Boolean(selOrder & Node.DOCUMENT_POSITION_FOLLOWING) && selZ >= 1 && pinZ > selZ,
      };
    });

    assert.equal(checkGeometry.outerEdgeCount, 7, '应渲染全部 7 条连线');
    assert.equal(checkGeometry.leadResults['l-top'].side, 'top', '顶部目标自动选上侧');
    assert.equal(checkGeometry.leadResults['l-right'].side, 'right');
    assert.equal(checkGeometry.leadResults['l-bottom'].side, 'bottom');
    assert.equal(checkGeometry.leadResults['l-left'].side, 'left');
    for (const [id, info] of Object.entries(checkGeometry.leadResults)) {
      assert.ok(info.midpointErr <= 1, `${id} 起点中点误差 ${info.midpointErr} > 1px`);
      assert.ok(info.insideBoard, `${id} 引线超出源画板`);
      assert.ok(!info.crossesCta, `${id} 引线穿过起点按钮`);
      assert.ok(info.exitAngleDeg <= 3, `${id} 板边穿出角 ${info.exitAngleDeg}° > 3°`);
    }
    assert.ok(checkGeometry.minPortGap >= 16, `多条引线端口间距 ${checkGeometry.minPortGap} < 16px`);
    assert.ok(checkGeometry.hasFallbackDot, '失效选择器回退线必须在板边画起点圆点');
    assert.ok(checkGeometry.hasCrossDot, '跨源子帧回退线必须在板边画起点圆点');
    assert.ok(checkGeometry.hasTopEdgeDotHidden, '已解析引线不应再在板边画重复起点圆点');
    assert.ok(checkGeometry.layerOk, '图层顺序应满足：页面内容 < 引线 < 选中框 < 标注钉');

    await b.shot(path.join(shotsDir, 's20-light-100.png'));

    // 切换到预览模式后滚动源页面，验证滚动跟随 <= 100ms 与滚出可视区回退到板边。
    await b.focus('.canvas-plane');
    await b.keyEvent('z');
    await b.wait('.canvas-plane[data-mode="preview"]');
    await b.wait('[data-board="src"] iframe[data-interactive="true"]');
    const scrollInfo = await b.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const iframe = document.querySelector('[data-board="src"] iframe');
      const r = iframe.getBoundingClientRect();
      const beforeCy = Number(document.querySelector('[data-board="src"] [data-link-lead="l-top"] circle').getAttribute('cy'));
      return { cx: r.left + r.width * 0.85, cy: r.top + r.height * 0.25, beforeCy };
    });
    await waitFor(() => b.evaluate((x, y) => document.elementFromPoint(x, y)?.matches('.board-live-frame'), scrollInfo.cx, scrollInfo.cy), '滚轮命中实时 iframe');
    const scrollStart = performance.now();
    await b.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: scrollInfo.cx, y: scrollInfo.cy, deltaX: 0, deltaY: 120 });
    const afterScrollCy = await waitFor(() => b.evaluate(before => {
      const current = Number(document.querySelector('[data-board="src"] [data-link-lead="l-top"] circle')?.getAttribute('cy'));
      return Number.isFinite(current) && before - current > 40 ? current : null;
    }, scrollInfo.beforeCy), '滚动页面后引线起点跟随');
    const scrollLatencyMs = performance.now() - scrollStart;
    console.log('S20 滚动跟随延迟实测:', scrollLatencyMs.toFixed(1) + 'ms');
    assert.ok(scrollLatencyMs <= 100, `滚动跟随延迟 ${scrollLatencyMs.toFixed(1)}ms > 100ms`);
    assert.ok(afterScrollCy < scrollInfo.beforeCy, '向下滚动后按钮起点向上移动');
    await b.shot(path.join(shotsDir, 's20-light-scrolled.png'));

    // 滚出可视区 -> 回退板边且不画到画板外。
    await b.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: scrollInfo.cx, y: scrollInfo.cy, deltaX: 0, deltaY: 1200 });
    await waitFor(() => b.evaluate(() => !document.querySelector('[data-board="src"] [data-link-lead="l-top"]')), '元素滚出可视区后引线回退');
    const offscreenCheck = await b.evaluate(() => ({
      edgeCount: document.querySelectorAll('[data-link-from="src"] path.flow-link').length,
      fallbackDot: Boolean(document.querySelector('[data-link-adornment="l-top"] circle')),
    }));
    assert.equal(offscreenCheck.edgeCount, 7);
    assert.ok(offscreenCheck.fallbackDot, '滚出可视区后起点夹回板边');

    await b.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: scrollInfo.cx, y: scrollInfo.cy, deltaX: 0, deltaY: -1400 });
    await b.wait('[data-board="src"] [data-link-lead="l-top"]');

    // 用 CDP Fetch 临时在 400% 缩放档注入放宽上限的测试包，验证 25%..400% 线宽恒定与 <25% 回退。
    let intercept400 = false;
    const stopFetch = b.on('Fetch.requestPaused', params => {
      if (intercept400 && params.request.url.endsWith('/ui/workspace.js')) {
        void b.call('Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'application/javascript; charset=utf-8' }],
          body: zoom400Bundle.toString('base64'),
        });
      } else {
        void b.call('Fetch.continueRequest', { requestId: params.requestId });
      }
    });
    await b.call('Fetch.enable', { patterns: [{ urlPattern: '*/ui/workspace.js' }] });

    try {
      for (const theme of ['light', 'dark']) {
        await b.call('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-color-scheme', value: theme }],
        });
        for (const zoom of [0.2, 0.25, 0.5, 1, 2, 4]) {
          intercept400 = zoom === 4;
          await openScene(b, origin + '/' + canvasServer.slug + '/?scene=g-main', scope, {
            sceneId: 'g-main',
            views: { 'g-main': { x: 400 - 240 * zoom, y: 450 - 700 * zoom, zoom } },
          });
          await waitFor(async () => (await b.text('.workspace-zoom'))?.trim() === Math.round(zoom * 100) + '%', `缩放到 ${Math.round(zoom * 100)}%`);

          if (zoom < 0.25) {
            await waitFor(() => b.evaluate(() => document.querySelectorAll('.flow-link-leads').length === 0), '<25% 回退不画引线');
            const fallbackCount = await b.evaluate(() => document.querySelectorAll('[data-link-from="src"] path.flow-link').length);
            assert.equal(fallbackCount, 7, '<25% 缩放下连线数不变');
          } else {
            await b.wait('.canvas-board[data-board="src"] iframe[data-miyoo-bridge="ready"]');
            await b.wait('[data-board="src"] [data-link-lead="l-top"]');
            const metrics = await b.evaluate(() => {
              const paths = [...document.querySelectorAll('[data-board="src"] .flow-link-leads path.flow-link-lead')];
              const dots = [...document.querySelectorAll('[data-board="src"] .flow-link-leads circle.flow-link-dot')];
              const scale = node => { const { a, b } = node.getScreenCTM(); return Math.hypot(a, b); };
              return {
                strokes: paths.map(p => parseFloat(getComputedStyle(p).strokeWidth) * scale(p)),
                dotRadii: dots.map(d => d.getBoundingClientRect().width / 2),
                dotStrokes: dots.map(d => parseFloat(getComputedStyle(d).strokeWidth) * scale(d)),
              };
            });
            for (const w of metrics.strokes) assert.ok(Math.abs(w - 1.5) <= 0.25, `${theme} ${zoom * 100}% 线宽 ${w} 超差`);
            for (const r of metrics.dotRadii) assert.ok(Math.abs(r - 4) <= 0.5, `${theme} ${zoom * 100}% 圆点半径 ${r} 超差`);
            for (const dw of metrics.dotStrokes) assert.ok(Math.abs(dw - 1.5) <= 0.25, `${theme} ${zoom * 100}% 圆点描边 ${dw} 超差`);
            if (zoom === 0.5 || zoom === 2 || (theme === 'dark' && zoom === 1)) {
              await b.shot(path.join(shotsDir, `s20-${theme}-${Math.round(zoom * 100)}.png`));
            }
          }
        }
        if (theme === 'dark') {
          intercept400 = false;
          await openScene(b, origin + '/' + canvasServer.slug + '/?scene=g-main', scope, { sceneId: 'g-main', views: { 'g-main': { x: 60, y: -360, zoom: 1 } } });
          await b.wait('.canvas-board[data-board="src"] iframe[data-miyoo-bridge="ready"]');
          await b.wait('[data-board="src"] [data-link-lead="l-top"]');
          await b.click('[data-board="src"] .board-title');
          await b.wait('[data-board="src"][data-board-selected]');
          await b.focus('.canvas-plane');
          await b.keyEvent('z');
          await b.wait('.canvas-plane[data-mode="preview"]');
          await b.wait('[data-board="src"] iframe[data-interactive="true"]');
          const darkFrame = await b.evaluate(async () => {
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const r = document.querySelector('[data-board="src"] iframe').getBoundingClientRect();
            const beforeCy = Number(document.querySelector('[data-board="src"] [data-link-lead="l-top"] circle').getAttribute('cy'));
            return { cx: r.left + r.width * 0.85, cy: r.top + r.height * 0.25, beforeCy };
          });
          await waitFor(() => b.evaluate((x, y) => document.elementFromPoint(x, y)?.matches('.board-live-frame'), darkFrame.cx, darkFrame.cy), '深色模式滚轮命中实时 iframe');
          await b.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: darkFrame.cx, y: darkFrame.cy, deltaX: 0, deltaY: 120 });
          await waitFor(() => b.evaluate(before => {
            const current = Number(document.querySelector('[data-board="src"] [data-link-lead="l-top"] circle')?.getAttribute('cy'));
            return Number.isFinite(current) && before - current > 40 ? current : null;
          }, darkFrame.beforeCy), '深色模式滚动后引线起点跟随');
          await b.shot(path.join(shotsDir, 's20-dark-scrolled.png'));
        }
      }
    } finally {
      stopFetch();
      await b.call('Fetch.disable').catch(() => {});
    }
  });
  await canvasServer.close();
  canvasServer = null;

  // 第二阶段：14 个实时画板 + 10 条元素锚点连线 100% 缩放 5 秒平移性能测试（仅 --perf 运行）。
  if (process.argv.includes('--perf')) {
  await writeFile(path.join(profilePerf, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: 'p25-perf',
    services: [{ id: 'web', origin: upstreamOrigin }],
    policy: { liveBudget: { maxFrames: 14, areaRatio: 1 } },
  }));
  const perfBoards = Array.from({ length: 14 }, (_, i) => ({
    id: `b-${i}`, title: `页面 ${i + 1}`, status: 'ready', parent: 'g-perf',
    source: { kind: 'url', service: 'web', path: `/perf/${i}` },
    device: { w: 240, h: 360 },
  }));
  const perfNodes = { 'g-perf': { x: 0, y: 0 } };
  for (let i = 0; i < 14; i++) {
    const col = i % 5, row = Math.floor(i / 5);
    perfNodes[`b-${i}`] = { x: 32 + col * 346, y: 90 + row * 443 };
  }
  const perfLinks = Array.from({ length: 10 }, (_, i) => ({
    id: `pl-${i}`, kind: 'navigate', from: `b-${i}`, to: `b-${i + 1}`,
    anchor: { selector: `#cta-${i}` },
  }));
  await writeFile(path.join(projectPerf, 'canvas', 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0', title: '14板性能夹具',
    groups: [{ id: 'g-perf', kind: 'flow', title: '14板性能夹具' }],
    scenes: perfBoards,
    links: perfLinks,
  }, null, 2));
  await writeFile(path.join(projectPerf, 'canvas', 'layout.json'), JSON.stringify({
    schema: 'miyoo/0', nodes: perfNodes,
  }, null, 2));

  canvasServer = await start({ port: 0, project: projectPerf, profile: profilePerf });
  const perfApi = await (await fetch(canvasServer.origin + '/' + canvasServer.slug + '/api/canvas')).json();
  await withBrowser(path.join(temp, 'chrome-perf'), async b => {
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1900, height: 1400, deviceScaleFactor: 1, mobile: false });
    await openScene(b, canvasServer.origin + '/' + canvasServer.slug + '/?scene=g-perf', perfApi.scope, { sceneId: 'g-perf', views: { 'g-perf': { x: 85, y: 35, zoom: 1 } } });
    await waitFor(() => b.evaluate(() =>
      document.querySelectorAll('iframe[data-miyoo-bridge="ready"]').length === 14 &&
      document.querySelectorAll('[data-link-lead]').length === 10
    ), '14 个实时画板与 10 条元素锚点引线就绪', 15000);

    await b.focus('.canvas-plane');
    await b.keyEvent(' ');
    await b.wait('.canvas-plane[data-space-pan]');
    const [x, y] = [1760, 1310];
    const camBefore = await b.evaluate(() => document.querySelector('.react-flow__viewport').style.transform);
    await b.mouse('mouseMoved', x, y, 'none');
    await b.mouse('mousePressed', x, y, 'left', 1);
    const framesPromise = b.evaluate(() => new Promise(resolve => {
      let start, prior;
      const deltas = [];
      function tick(t) {
        start ??= t;
        if (prior !== undefined) deltas.push(t - prior);
        prior = t;
        if (t - start < 5000) requestAnimationFrame(tick);
        else {
          deltas.sort((a, b) => a - b);
          resolve({
            cores: navigator.hardwareConcurrency,
            frames: deltas.length,
            medianFps: Math.round((1000 / deltas[Math.floor(deltas.length / 2)]) * 10) / 10,
            p95FrameMs: Math.round(deltas[Math.floor(deltas.length * 0.95)] * 10) / 10,
          });
        }
      }
      requestAnimationFrame(tick);
    }));
    const t0 = performance.now();
    const memSamples = [];
    for (let step = 1; performance.now() - t0 < 5000; step++) {
      if (step % 45 === 1) memSamples.push(chromeStats());
      await b.mouse('mouseMoved', x + Math.round(24 * Math.sin(step / 19)), y + Math.round(13 * Math.sin(step / 16)), 'left', 1);
      await delay(8);
    }
    const camAfter = await b.evaluate(() => document.querySelector('.react-flow__viewport').style.transform);
    await b.mouse('mouseReleased', x, y);
    await b.keyEvent(' ', 0, 'keyUp');
    assert.notEqual(camAfter, camBefore, '平移应移动画布相机');
    const perf = await framesPromise;
    console.log('S20 与 14板/10锚点连线性能实测:', JSON.stringify({ shotsDir, ...perf, memSamples }));
    assert.ok(perf.medianFps >= 45, `14 实时画板 + 10 锚点连线平移中位帧率 ${perf.medianFps} < 45fps`);
  });
  await canvasServer.close();
  canvasServer = null;
  }

  // 第三阶段（C 阶段验收）：通过 MCP 建两块画板并创建带 anchor 的连线，验证画布起点落在元素边中点。
  const projectMcp = path.join(temp, 'project-mcp');
  await mkdir(projectMcp, { recursive: true });
  const mcpBin = fileURLToPath(new URL('../../mcp/src/server.mjs', import.meta.url));
  const mcpChild = spawn(process.execPath, [mcpBin, '--project', projectMcp, '--server', 'http://miyoo.localhost:49993'], {
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const mcpPending = new Map();
  let mcpSeq = 0;
  createInterface({ input: mcpChild.stdout }).on('line', line => {
    const packet = JSON.parse(line);
    const entry = mcpPending.get(packet.id);
    if (entry) { mcpPending.delete(packet.id); entry.resolve(packet); }
  });
  const callMcp = async (name, args) => {
    const id = ++mcpSeq;
    const reply = new Promise((resolve, reject) => mcpPending.set(id, { resolve, reject }));
    mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    const { result, error } = await reply;
    assert.equal(error, undefined);
    assert.equal(Boolean(result.isError), false, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  try {
    await callMcp('miyoo_init_project', { startServer: false, serviceId: 'web', serviceOrigin: upstreamOrigin });
    await callMcp('miyoo_upsert_board', {
      boardId: 'mcp-src', title: 'MCP 源页', parent: 'g-mcp', parentTitle: 'MCP 流程', parentKind: 'flow',
      device: 'phone', source: { kind: 'url', service: 'web', path: '/mcp-src' },
    });
    await callMcp('miyoo_upsert_board', {
      boardId: 'mcp-dst', title: 'MCP 目标页', parent: 'g-mcp',
      device: 'phone', source: { kind: 'url', service: 'web', path: '/mcp-dst' },
    });
    await callMcp('miyoo_upsert_link', {
      linkId: 'mcp-link', from: 'mcp-src', to: 'mcp-dst', label: '下单',
      anchor: { selector: '[data-testid="mcp-next"]', side: 'right' },
    });
  } finally {
    mcpChild.stdin.end();
    await once(mcpChild, 'exit');
  }

  canvasServer = await start({ port: 0, project: projectMcp });
  const mcpApi = await (await fetch(canvasServer.origin + '/' + canvasServer.slug + '/api/canvas')).json();
  await withBrowser(path.join(temp, 'chrome-mcp'), async b => {
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await openScene(b, canvasServer.origin + '/' + canvasServer.slug + '/?scene=g-mcp', mcpApi.scope, { sceneId: 'g-mcp', views: { 'g-mcp': { x: 80, y: 60, zoom: 1 } } });
    await b.wait('.canvas-board[data-board="mcp-src"] iframe[data-miyoo-bridge="ready"]');
    await b.wait('[data-board="mcp-src"] [data-link-lead="mcp-link"]');
    const mcpCheck = await b.evaluate(() => {
      const board = document.querySelector('[data-board="mcp-src"]');
      const surface = board.querySelector('.board-surface').getBoundingClientRect();
      const frame = board.querySelector('iframe').getBoundingClientRect();
      const scale = surface.width / board.querySelector('.board-surface').offsetWidth;
      const dot = board.querySelector('[data-link-lead="mcp-link"] circle').getBoundingClientRect();
      const expectedX = frame.left + (180 + 120) * scale;
      const expectedY = frame.top + (300 + 22) * scale;
      return {
        side: board.querySelector('[data-link-lead="mcp-link"]').getAttribute('data-link-lead-side'),
        midpointErr: Math.hypot(dot.left + dot.width / 2 - expectedX, dot.top + dot.height / 2 - expectedY),
      };
    });
    assert.equal(mcpCheck.side, 'right');
    assert.ok(mcpCheck.midpointErr <= 1, `MCP 建线起点误差 ${mcpCheck.midpointErr} > 1px`);
    console.log('MCP 建板建线端到端实测:', JSON.stringify(mcpCheck));
  });
} finally {
  if (canvasServer) await canvasServer.close();
  await new Promise(resolve => upstreamServer.close(resolve));
  await new Promise(resolve => crossOriginServer.close(resolve));
  if (prevHome === undefined) delete process.env.MIYOO_HOME;
  else process.env.MIYOO_HOME = prevHome;
  await removeTempDir(temp);
}
