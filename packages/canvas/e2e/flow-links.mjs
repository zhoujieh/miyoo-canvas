import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-flow-links-'));
const project = path.join(temp, 'project');
const profile = path.join(temp, 'profile');
const canvasDir = path.join(project, 'canvas');
await mkdir(canvasDir, { recursive: true });
await mkdir(profile, { recursive: true });

let plainClicks = 0;
let subpageHits = 0;
const upstream = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/clicked') {
    plainClicks += 1;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (url.pathname === '/subpage-b') subpageHits += 1;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  if (url.pathname === '/a') {
    res.end(`<!doctype html><html><head><meta charset="utf-8"><style>
      body{margin:0;font:14px system-ui;background:#fff;position:relative;height:700px}
      button,a{position:absolute;left:40px;width:160px;height:40px;line-height:40px;text-align:center;border-radius:8px;text-decoration:none;border:1px solid #cbd5e1;background:#f8fafc;color:#0f172a;cursor:pointer;box-sizing:border-box}
      #plain-btn{top:40px}
      #go-b{top:120px}
      #go-c{top:200px}
    </style></head><body>
      <button id="plain-btn" type="button">普通按钮</button>
      <a id="go-b" href="/subpage-b">去 B 页</a>
      <a id="go-c" href="/subpage-c">跨板去 C</a>
      <script>
        document.getElementById('plain-btn').addEventListener('click', () => {
          fetch('/clicked');
        });
      </script>
    </body></html>`);
    return;
  }
  if (url.pathname === '/b') {
    res.end(`<!doctype html><html><head><meta charset="utf-8"><style>
      body{margin:0;padding:24px;font:14px system-ui;background:#fff;height:700px}
      a{display:block;width:160px;height:40px;line-height:40px;text-align:center;border-radius:8px;text-decoration:none;border:1px solid #cbd5e1;background:#f8fafc;color:#0f172a}
    </style></head><body>
      <a id="back-a" href="/a">返回 A 页</a>
    </body></html>`);
    return;
  }
  res.end(`<!doctype html><html><body style="margin:0;padding:24px;font:14px system-ui"><h2>${url.pathname}</h2></body></html>`);
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;

await writeFile(path.join(profile, 'profile.json'), JSON.stringify({
  schema: 'miyoo/0',
  id: 'flow-links-e2e',
  services: [{ id: 'web', origin: upstreamOrigin }],
  policy: { liveBudget: { maxFrames: 6, areaRatio: 1 } },
}));

const makeBoard = (id, title, route) => ({
  id,
  parent: 'g-flow',
  title,
  status: 'ready',
  device: { w: 280, h: 420 },
  source: { kind: 'url', service: 'web', path: route },
});

await writeFile(path.join(canvasDir, 'canvas.json'), JSON.stringify({
  schema: 'miyoo/0',
  title: '连线重做验收',
  groups: [{ id: 'g-flow', title: '连线流程', kind: 'flow' }],
  scenes: [
    makeBoard('board-a', '入口页 A', '/a'),
    makeBoard('board-b', '中间页 B', '/b'),
    makeBoard('board-c', '目标页 C', '/c'),
    makeBoard('board-d', '自由页 D', '/d'),
  ],
  links: [
    { id: 'l-ab', kind: 'navigate', from: 'board-a', to: 'board-b', label: '去 B', anchor: { selector: '#go-b', side: 'right' } },
    { id: 'l-ba', kind: 'navigate', from: 'board-b', to: 'board-a', label: '回 A', anchor: { selector: '#back-a', side: 'left' } },
    { id: 'l-ac', kind: 'navigate', from: 'board-a', to: 'board-c', label: '跨板去 C', anchor: { selector: '#go-c' } },
    { id: 'l-bc-empty', kind: 'navigate', from: 'board-b', to: 'board-c' },
  ],
}, null, 2));

await writeFile(path.join(canvasDir, 'layout.json'), JSON.stringify({
  schema: 'miyoo/0',
  nodes: {
    'g-flow': { x: 0, y: 0 },
    'board-a': { x: 40, y: 120 },
    'board-b': { x: 520, y: 120 },
    'board-c': { x: 1000, y: 120 },
    'board-d': { x: 1000, y: 660 },
  },
  view: { x: 0, y: 0, zoom: 0.75 },
}, null, 2));

const readCanvas = async () => JSON.parse(await readFile(path.join(canvasDir, 'canvas.json'), 'utf8'));
const readLayout = async () => JSON.parse(await readFile(path.join(canvasDir, 'layout.json'), 'utf8'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const app = await start({ project, profile, port: 0 });
try {
  const api = await (await fetch(app.origin + '/' + app.slug + '/api/canvas')).json();
  const sceneUrl = app.origin + '/' + app.slug + '/?scene=g-flow';

  await withBrowser(path.join(temp, 'chrome'), async b => {
    const errors = [];
    b.on('Runtime.exceptionThrown', params => errors.push(params.exceptionDetails.exception?.description || 'exception'));
    await b.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false });

    const openFixedCamera = async () => {
      const { identifier } = await b.call('Page.addScriptToEvaluateOnNewDocument', {
        source: `if (window === window.top) { localStorage.setItem(${JSON.stringify('miyoo-canvas-view:' + api.scope)}, ${JSON.stringify(JSON.stringify({ sceneId: 'g-flow', views: { 'g-flow': { x: 320, y: 80, zoom: 0.78 } } }))}); }`,
      });
      try {
        await b.call('Page.navigate', { url: sceneUrl });
      } finally {
        await b.call('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {});
      }
      await b.wait('[data-board="board-a"] iframe[data-miyoo-bridge="ready"]');
      await b.wait('[data-board="board-b"] iframe[data-miyoo-bridge="ready"]');
      await b.wait('[data-board="board-a"] [data-link-lead="l-ab"]');
      await b.wait('[data-link-id="l-ac"]');
      await sleep(250);
    };

    await openFixedCamera();

    // 1. 验证正交大圆角折线、跨板上下走廊、双向错开、长直线段避拐角落位及白字高对比度居中样式
    const geom = await b.evaluate(() => {
      const paths = [...document.querySelectorAll('g[data-link-id] path.flow-link')].map(el => ({
        id: el.closest('g[data-link-id]').dataset.linkId,
        route: el.closest('g[data-link-id]').dataset.linkRoute,
        d: el.getAttribute('d'),
      }));
      const rect = sel => {
        const r = document.querySelector(sel).getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
      };
      const labelEl = document.querySelector('[data-link-label="l-ab"]');
      const labelCs = getComputedStyle(labelEl);
      return {
        paths,
        boardA: rect('[data-board="board-a"] .board-surface'),
        boardB: rect('[data-board="board-b"] .board-surface'),
        boardC: rect('[data-board="board-c"] .board-surface'),
        labelAb: rect('[data-link-label="l-ab"]'),
        labelBa: rect('[data-link-label="l-ba"]'),
        labelAc: rect('[data-link-label="l-ac"]'),
        labelStyle: {
          color: labelCs.color,
          bg: labelCs.backgroundColor,
          textAlign: labelCs.textAlign,
          whiteSpace: labelCs.whiteSpace,
        },
      };
    });
    for (const p of geom.paths) {
      assert.doesNotMatch(p.d, / C /, `连线 ${p.id} 不应再使用贝塞尔曲线 C: ${p.d}`);
    }
    const acPath = geom.paths.find(p => p.id === 'l-ac');
    assert.equal(acPath.route, 'corridor', '跨板连线 l-ac 应走上下空旷走廊');
    assert.match(acPath.d, /A /, '跨板走廊拐角应带圆角弧段 A');

    // 双向连线标签互不重叠
    const labelsOverlap = geom.labelAb.left < geom.labelBa.right && geom.labelAb.right > geom.labelBa.left &&
      geom.labelAb.top < geom.labelBa.bottom && geom.labelAb.bottom > geom.labelBa.top;
    assert.equal(labelsOverlap, false, '双向连线文字标签不得重叠');

    // 标签落在长直线段中段、避开两端画板边与走廊拐角
    assert.ok(geom.labelAb.left > geom.boardA.right + 12 && geom.labelAb.right < geom.boardB.left - 12,
      'l-ab 标签应落在画板 A/B 之间的直线中段并远离画板边');
    assert.ok(geom.labelAc.cx > geom.boardA.right && geom.labelAc.cx < geom.boardC.left,
      '跨板走廊 l-ac 标签应落在长水平走廊中段、避开两侧拐角');
    assert.equal(geom.labelStyle.color, 'rgb(255, 255, 255)', '连线标签文字应为白色');
    assert.equal(geom.labelStyle.textAlign, 'center', '连线标签文字应水平居中');
    assert.equal(geom.labelStyle.whiteSpace, 'pre-wrap', '连线标签应支持换行展示');

    // 1a. 校验锚点引线与起点圆点真正叠在画板上方、无锚点连线起点圆点清晰可见且节点层不建多余层叠上下文
    const blankPt = await b.evaluate(() => {
      const r = document.querySelector('.canvas-plane').getBoundingClientRect();
      return { x: Math.round(r.left + r.width * 0.5), y: Math.round(r.bottom - 40) };
    });
    await b.mouse('mouseMoved', blankPt.x, blankPt.y, 'none');
    await b.mouse('mousePressed', blankPt.x, blankPt.y, 'left', 1);
    await b.mouse('mouseReleased', blankPt.x, blankPt.y, 'left', 1);
    await waitFor(() => b.evaluate(() =>
      document.querySelector('g[data-link-adornment="l-bc-empty"]')?.dataset.linkState === 'normal',
    ), '清空选中后连线回到常态');
    const leadStack = await b.evaluate(() => {
      const toScreen = (el, x, y) => {
        const pt = el.ownerSVGElement.createSVGPoint();
        pt.x = x;
        pt.y = y;
        const s = pt.matrixTransform(el.getScreenCTM());
        return { x: Math.round(s.x), y: Math.round(s.y) };
      };
      const leadsSvg = document.querySelector('[data-board="board-a"] .flow-link-leads');
      const boardSurface = document.querySelector('[data-board="board-a"] .board-surface');
      const nodesLayer = document.querySelector('.flow-viewport .react-flow__nodes');
      const leadPath = document.querySelector('[data-board="board-a"] [data-link-lead="l-ab"] path.flow-link-lead');
      const leadDot = document.querySelector('[data-board="board-a"] [data-link-lead="l-ab"] circle.flow-link-dot');
      const plainDot = document.querySelector('g[data-link-adornment="l-bc-empty"] circle.flow-link-dot');
      const leadMid = leadPath.getPointAtLength(leadPath.getTotalLength() * 0.5);
      const leadDotR = Number(leadDot.getAttribute('r'));
      const plainDotR = Number(plainDot.getAttribute('r'));
      return {
        leadsZ: Number(getComputedStyle(leadsSvg).zIndex),
        surfaceZ: Number(getComputedStyle(boardSurface).zIndex),
        nodesZ: getComputedStyle(nodesLayer).zIndex,
        leadMidPt: toScreen(leadPath, leadMid.x, leadMid.y),
        leadDotCenter: toScreen(leadDot, Number(leadDot.getAttribute('cx')), Number(leadDot.getAttribute('cy'))),
        leadDotRing: toScreen(leadDot, Number(leadDot.getAttribute('cx')) + leadDotR, Number(leadDot.getAttribute('cy'))),
        plainDotCenter: toScreen(plainDot, Number(plainDot.getAttribute('cx')), Number(plainDot.getAttribute('cy'))),
        plainDotRing: toScreen(plainDot, Number(plainDot.getAttribute('cx')) + plainDotR, Number(plainDot.getAttribute('cy'))),
      };
    });
    assert.ok(leadStack.leadsZ > leadStack.surfaceZ, `BoardLinkLeads 层级 (${leadStack.leadsZ}) 应高于画板内容层 (${leadStack.surfaceZ})`);
    assert.equal(leadStack.nodesZ, 'auto', '.react-flow__nodes 不应创建多余层叠上下文');
    const shot = await b.call('Page.captureScreenshot', { format: 'png' });
    const pixels = await b.evaluate(async ({ data, pts }) => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + data;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const sampleMinGreen = ({ x, y }) => {
        let best = [255, 255, 255, 255];
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            const p = [...ctx.getImageData(x + dx, y + dy, 1, 1).data];
            if (p[1] < best[1]) best = p;
          }
        }
        return best;
      };
      const sampleAt = ({ x, y }) => [...ctx.getImageData(x, y, 1, 1).data];
      return {
        leadMid: sampleMinGreen(pts.leadMidPt),
        leadDotCenter: sampleAt(pts.leadDotCenter),
        leadDotRing: sampleMinGreen(pts.leadDotRing),
        plainDotCenter: sampleAt(pts.plainDotCenter),
        plainDotRing: sampleMinGreen(pts.plainDotRing),
      };
    }, { data: shot.data, pts: leadStack });
    const isAccent = ([r, g, b]) => b > g + 25 && r > g + 15;
    assert.ok(isAccent(pixels.leadMid), `画板上方锚点引线像素应可见紫色，实际 ${JSON.stringify(pixels.leadMid)}`);
    assert.ok(isAccent(pixels.leadDotRing), `锚点起点圆圈描边像素应可见紫色，实际 ${JSON.stringify(pixels.leadDotRing)}`);
    assert.ok(pixels.leadDotCenter[0] > 240 && pixels.leadDotCenter[1] > 240 && pixels.leadDotCenter[2] > 240,
      `锚点起点圆圈内部应为纯白空心，实际 ${JSON.stringify(pixels.leadDotCenter)}`);
    assert.ok(isAccent(pixels.plainDotRing), `无锚点连线起点圆圈描边像素应可见紫色，实际 ${JSON.stringify(pixels.plainDotRing)}`);
    assert.ok(pixels.plainDotCenter[0] > 240 && pixels.plainDotCenter[1] > 240 && pixels.plainDotCenter[2] > 240,
      `无锚点连线起点圆圈内部应为纯白空心，实际 ${JSON.stringify(pixels.plainDotCenter)}`);

    // 1b. 回归 #142：拖动画板过程中连线实时跟随，不误判自环绕飞到画板上方，且箭头精确贴合目标画板左侧边
    const dragB = await b.evaluate(() => {
      const bTitle = document.querySelector('[data-board="board-b"] .board-title').getBoundingClientRect();
      return { x: bTitle.left + 40, y: bTitle.top + bTitle.height / 2 };
    });
    await b.mouse('mouseMoved', dragB.x, dragB.y, 'none');
    await b.mouse('mousePressed', dragB.x, dragB.y, 'left', 1);
    await b.mouse('mouseMoved', dragB.x + 20, dragB.y + 45, 'left', 1);
    await b.mouse('mouseMoved', dragB.x + 40, dragB.y + 90, 'left', 1);
    await b.wait('.canvas-plane[data-board-moving]');
    const midDrag = await b.evaluate(() => {
      const linkGroup = document.querySelector('g[data-link-id="l-ab"]');
      const linePath = linkGroup.querySelector('path.flow-link');
      const arrowPath = document.querySelector('g[data-link-adornment="l-ab"] path.flow-link');
      const total = linePath.getTotalLength();
      const ctm = linePath.getScreenCTM();
      const toScreen = pt => {
        const p = linePath.ownerSVGElement.createSVGPoint();
        p.x = pt.x;
        p.y = pt.y;
        const s = p.matrixTransform(ctm);
        return { x: s.x, y: s.y };
      };
      const samples = [];
      for (let i = 0; i <= 16; i++) samples.push(toScreen(linePath.getPointAtLength((total * i) / 16)));
      const endPt = linePath.getPointAtLength(total);
      const endScreen = toScreen(endPt);
      const arrowMatch = arrowPath.getAttribute('d').match(/L\s*([-\d.]+)\s+([-\d.]+)/);
      const arrowTip = arrowMatch ? toScreen({ x: Number(arrowMatch[1]), y: Number(arrowMatch[2]) }) : null;
      const aSurf = document.querySelector('[data-board="board-a"] .board-surface').getBoundingClientRect();
      const bSurf = document.querySelector('[data-board="board-b"] .board-surface').getBoundingClientRect();
      return {
        route: linkGroup.dataset.linkRoute,
        samples,
        endScreen,
        arrowTip,
        aSurf: { top: aSurf.top, bottom: aSurf.bottom, right: aSurf.right },
        bSurf: { left: bSurf.left, top: bSurf.top, bottom: bSurf.bottom },
      };
    });
    assert.equal(midDrag.route, 'preview', '拖动中应走 preview 路由');
    assert.ok(midDrag.arrowTip, '拖动中箭头路径应存在');
    assert.ok(
      Math.hypot(midDrag.arrowTip.x - midDrag.endScreen.x, midDrag.arrowTip.y - midDrag.endScreen.y) <= 1.5,
      `拖动中箭头尖端应与连线终点重合 (${JSON.stringify(midDrag.arrowTip)} vs ${JSON.stringify(midDrag.endScreen)})`,
    );
    assert.ok(
      Math.abs(midDrag.endScreen.x - midDrag.bSurf.left) <= 3,
      `拖动中连线终点应贴合目标画板左侧边 (${midDrag.endScreen.x.toFixed(1)} vs ${midDrag.bSurf.left.toFixed(1)})`,
    );
    const minBoardTop = Math.min(midDrag.aSurf.top, midDrag.bSurf.top);
    const maxBoardBottom = Math.max(midDrag.aSurf.bottom, midDrag.bSurf.bottom);
    assert.ok(
      midDrag.samples.every(pt => pt.y >= minBoardTop - 4 && pt.y <= maxBoardBottom + 4),
      `拖动中连线不得绕飞到画板上方 (${JSON.stringify(midDrag.samples.map(p => Math.round(p.y)))})`,
    );
    // 拖回原位松手，保持后续用例初始几何不变
    await b.mouse('mouseMoved', dragB.x, dragB.y, 'left', 1);
    await b.mouse('mouseReleased', dragB.x, dragB.y, 'left');
    await waitFor(() => b.evaluate(() => !document.querySelector('.canvas-plane[data-board-moving]')), '松手后退出拖动状态');
    await sleep(250);

    // 2. 验证拖画板重叠松手后停在松手位置不自动弹开
    const dragInfo = await b.evaluate(() => {
      const dTitle = document.querySelector('[data-board="board-d"] .board-title').getBoundingClientRect();
      const cSurf = document.querySelector('[data-board="board-c"] .board-surface').getBoundingClientRect();
      return {
        startX: dTitle.left + 40,
        startY: dTitle.top + dTitle.height / 2,
        targetX: cSurf.left + 40,
        targetY: cSurf.top + 80,
      };
    });
    await b.mouse('mouseMoved', dragInfo.startX, dragInfo.startY, 'none');
    await b.mouse('mousePressed', dragInfo.startX, dragInfo.startY, 'left', 1);
    await b.mouse('mouseMoved', dragInfo.startX, (dragInfo.startY + dragInfo.targetY) / 2, 'left', 1);
    await b.mouse('mouseMoved', dragInfo.targetX, dragInfo.targetY, 'left', 1);
    await b.mouse('mouseReleased', dragInfo.targetX, dragInfo.targetY, 'left');
    await waitFor(async () => {
      const nodes = (await readLayout()).nodes;
      return nodes['board-d']?.y < 300;
    }, '画板 D 拖入与 C 重叠区域后松手落盘不弹开');
    const layoutAfterDrag = (await readLayout()).nodes;
    assert.ok(layoutAfterDrag['board-d'].y < 300, `画板 D 松手后不应弹开，实际 y=${layoutAfterDrag['board-d'].y}`);

    // 3. 默认 V 态手势验证：未连线按钮正常点击、Hover 已连线元素仅高亮对应连线、Cmd+Click 进编辑、点击已连线元素平滑跳转目标画板
    const aButtons = await b.evaluate(() => {
      const iframe = document.querySelector('[data-board="board-a"] iframe');
      const r = iframe.getBoundingClientRect();
      const sx = r.width / iframe.clientWidth;
      const sy = r.height / iframe.clientHeight;
      const pt = (x, y) => ({ x: r.left + x * sx, y: r.top + y * sy });
      return { plain: pt(120, 60), goB: pt(120, 140) };
    });

    // 3a. 点击未连线普通按钮直接操作页面内容
    await b.mouse('mouseMoved', aButtons.plain.x, aButtons.plain.y, 'none');
    await b.mouse('mousePressed', aButtons.plain.x, aButtons.plain.y, 'left', 1);
    await b.mouse('mouseReleased', aButtons.plain.x, aButtons.plain.y, 'left');
    await waitFor(() => plainClicks === 1, '未连线普通按钮在 V 态下直接响应点击');

    // 3b. Hover 已连线入口元素只高亮对应连线、弱化其他连线、不加文字提示
    await b.mouse('mouseMoved', aButtons.goB.x, aButtons.goB.y, 'none');
    await waitFor(() => b.evaluate(() =>
      document.querySelector('g[data-link-id="l-ab"]')?.dataset.linkState === 'highlighted' &&
      document.querySelector('g[data-link-id="l-ac"]')?.dataset.linkState === 'dimmed'
    ), 'Hover 已连线入口元素高亮对应连线并弱化无关连线');
    const tooltipCount = await b.evaluate(() => document.querySelectorAll('[role="tooltip"]:popover-open').length);
    assert.equal(tooltipCount, 0, 'Hover 已连线入口元素不加额外文字提示');

    // 3c. Cmd+Click 已连线入口元素进入编辑模式（不跳转）
    const metaMod = process.platform === 'darwin' ? 4 : 2;
    await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: aButtons.goB.x, y: aButtons.goB.y, button: 'left', clickCount: 1, modifiers: metaMod });
    await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: aButtons.goB.x, y: aButtons.goB.y, button: 'left', clickCount: 1, modifiers: metaMod });
    await waitFor(() => b.evaluate(() => document.querySelector('.canvas-plane')?.dataset.mode === 'edit'), 'Cmd+Click 已连线元素进入属性编辑模式');
    assert.equal(subpageHits, 0, 'Cmd+Click 已连线元素不得原地跳转');
    // 按 V 退回默认预览态
    await b.focus('.canvas-plane');
    await b.keyEvent('v');
    await b.wait('.canvas-plane[data-mode="preview"]');

    // 3d. 普通点击已连线入口元素直接跳转目标画板 board-b，且不原地打开二级页
    await b.mouse('mouseMoved', aButtons.goB.x, aButtons.goB.y, 'none');
    await b.mouse('mousePressed', aButtons.goB.x, aButtons.goB.y, 'left', 1);
    await b.mouse('mouseReleased', aButtons.goB.x, aButtons.goB.y, 'left');
    await b.wait('[data-board="board-b"][data-board-selected="true"]');
    await sleep(150);
    assert.equal(subpageHits, 0, '点击已连线入口不得在当前画板原地打开二级页');

    // 4. 沿线拖动连线文字并持久化
    await openFixedCamera();
    const dragLabelPts = await b.evaluate(() => {
      const lb = document.querySelector('[data-link-label="l-ab"]').getBoundingClientRect();
      const bSurf = document.querySelector('[data-board="board-b"] .board-surface').getBoundingClientRect();
      return {
        sx: lb.left + lb.width / 2,
        sy: lb.top + lb.height / 2,
        tx: bSurf.left - 24,
        ty: bSurf.top + bSurf.height * 0.5,
      };
    });
    await b.mouse('mouseMoved', dragLabelPts.sx, dragLabelPts.sy, 'none');
    await b.mouse('mousePressed', dragLabelPts.sx, dragLabelPts.sy, 'left', 1);
    await b.mouse('mouseMoved', (dragLabelPts.sx + dragLabelPts.tx) / 2, dragLabelPts.ty, 'left', 1);
    await b.mouse('mouseMoved', dragLabelPts.tx, dragLabelPts.ty, 'left', 1);
    await b.mouse('mouseReleased', dragLabelPts.tx, dragLabelPts.ty, 'left');
    await waitFor(async () => {
      const doc = await readCanvas();
      const pos = doc.links.find(l => l.id === 'l-ab')?.labelPosition;
      return Number.isFinite(pos) && pos > 0.6;
    }, '沿线拖动文字标签并持久化 labelPosition');

    // 5. 单击连线文字仅选中不跳转、双击原位编辑绝不跳画布、胶囊宽度随内容自适应且超长自动换行、Enter 手动换行、失焦保存与 Esc 取消
    const readCamera = () => b.evaluate(() => {
      const cs = getComputedStyle(document.querySelector('.canvas-plane'));
      return {
        x: cs.getPropertyValue('--miyoo-camera-x').trim(),
        y: cs.getPropertyValue('--miyoo-camera-y').trim(),
        z: cs.getPropertyValue('--miyoo-camera-zoom').trim(),
      };
    });
    const dblClickAt = async (x, y) => {
      await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
      await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
      await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 2 });
      await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 2 });
    };
    const labelInfoBefore = await b.evaluate(() => {
      const el = document.querySelector('[data-link-label="l-ab"]');
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height, bg: cs.backgroundColor, color: cs.color };
    });
    const camBeforeLabelClick = await readCamera();
    await b.mouse('mouseMoved', labelInfoBefore.x, labelInfoBefore.y, 'none');
    await b.mouse('mousePressed', labelInfoBefore.x, labelInfoBefore.y, 'left', 1);
    await b.mouse('mouseReleased', labelInfoBefore.x, labelInfoBefore.y, 'left');
    await b.wait('[data-link-id="l-ab"][data-link-selected]');
    await sleep(280);
    assert.deepEqual(await readCamera(), camBeforeLabelClick, '单击连线文字仅选中连线，绝不触发镜头跳转');
    assert.equal(await b.query('g[data-link-id="l-ab"][data-link-following]'), false, '单击连线文字不触发跳转脉冲');

    await dblClickAt(labelInfoBefore.x, labelInfoBefore.y);
    await b.wait('[data-testid="flow-link-label-input"]');
    await sleep(260);
    assert.deepEqual(await readCamera(), camBeforeLabelClick, '双击连线文字进入原位编辑，画布镜头绝不跳走');
    const editorMetrics1 = await b.evaluate(() => {
      const wrap = document.querySelector('.flow-link-label--editing');
      const input = document.querySelector('[data-testid="flow-link-label-input"]');
      const wrapCs = getComputedStyle(wrap);
      const inputCs = getComputedStyle(input);
      const rect = wrap.getBoundingClientRect();
      return {
        wrapBg: wrapCs.backgroundColor,
        wrapColor: wrapCs.color,
        inputBg: inputCs.backgroundColor,
        inputBorder: inputCs.borderTopWidth,
        width: rect.width,
        height: rect.height,
      };
    });
    assert.equal(editorMetrics1.wrapBg, labelInfoBefore.bg, '原位编辑底色应与展示态完全一致');
    assert.equal(editorMetrics1.wrapColor, labelInfoBefore.color, '原位编辑文字色应与展示态完全一致');
    assert.equal(editorMetrics1.inputBg, 'rgba(0, 0, 0, 0)', '原位编辑不应额外套白底输入框');
    assert.equal(editorMetrics1.inputBorder, '0px', '原位编辑输入框应无边框');
    assert.ok(
      Math.abs(editorMetrics1.width - labelInfoBefore.width) <= 8,
      `编辑态胶囊宽度应随短文字自适应贴合展示态 (${labelInfoBefore.width.toFixed(1)} vs ${editorMetrics1.width.toFixed(1)})`,
    );

    // 超长连续文字应达到默认最大宽度后自动换行并撑开高度
    await b.call('Input.insertText', { text: '这是一段超过默认最大宽度会自动换行的连线说明文字内容' });
    const editorLong = await b.evaluate(() => {
      const r = document.querySelector('.flow-link-label--editing').getBoundingClientRect();
      return { width: r.width, height: r.height };
    });
    assert.ok(
      editorLong.height > editorMetrics1.height + 6,
      `超长连续文字应达到默认最大宽度自动换行并撑开高度 (${editorMetrics1.height.toFixed(1)} -> ${editorLong.height.toFixed(1)})`,
    );

    // 全选替换为手动换行文字
    await b.evaluate(() => {
      const el = document.querySelector('[data-testid="flow-link-label-input"]');
      el.focus();
      el.select();
    });
    await b.call('Input.insertText', { text: '前往' });
    await b.keyEvent('Enter');
    await b.call('Input.insertText', { text: 'B 页' });
    const editorHeight2 = await b.evaluate(() => document.querySelector('.flow-link-label--editing').getBoundingClientRect().height);
    assert.ok(editorHeight2 > editorMetrics1.height + 4, `Enter 手动换行后胶囊高度应自然撑开 (${editorMetrics1.height} -> ${editorHeight2})`);

    // 失焦即保存持久化
    await b.evaluate(() => document.querySelector('[data-testid="flow-link-label-input"]')?.blur());
    await waitFor(async () => (await readCanvas()).links.find(l => l.id === 'l-ab')?.label === '前往\nB 页', '失焦保存含换行连线文字并落盘');

    // Esc 取消复原不保存
    const labelPtAfter = await b.evaluate(() => {
      const r = document.querySelector('[data-link-label="l-ab"]').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await dblClickAt(labelPtAfter.x, labelPtAfter.y);
    await b.wait('[data-testid="flow-link-label-input"]');
    await b.call('Input.insertText', { text: '不应保存' });
    await b.keyEvent('Escape');
    await waitFor(() => b.evaluate(() => !document.querySelector('[data-testid="flow-link-label-input"]')), 'Esc 退出编辑态');
    assert.equal((await readCanvas()).links.find(l => l.id === 'l-ab')?.label, '前往\nB 页', 'Esc 取消应复原原文字不落盘');

    // 6. 无文字连线双击新增文字（失焦保存）+ 校验无框缩小居中删除按钮 + 单击选中后按 Backspace 删除连线（不误删画板）
    const emptyLinePt = await b.evaluate(() => {
      const p = document.querySelector('g[data-link-id="l-bc-empty"] path.flow-link-hit');
      const mid = p.getPointAtLength(p.getTotalLength() * 0.5);
      const pt = p.ownerSVGElement.createSVGPoint();
      pt.x = mid.x;
      pt.y = mid.y;
      const screen = pt.matrixTransform(p.getScreenCTM());
      return { x: screen.x, y: screen.y };
    });
    await dblClickAt(emptyLinePt.x, emptyLinePt.y);
    await b.wait('[data-testid="flow-link-label-input"]');
    await b.call('Input.insertText', { text: '直达 C' });
    await b.evaluate(() => document.querySelector('[data-testid="flow-link-label-input"]')?.blur());
    await waitFor(async () => (await readCanvas()).links.find(l => l.id === 'l-bc-empty')?.label === '直达 C', '无文字连线双击新增文字并失焦落盘');
    await b.wait('[data-link-label="l-bc-empty"]');

    // 单击选中连线 l-bc-empty，校验无边框删除按钮与缩小居中叉号后按 Backspace 删除
    await b.wait('[data-link-id="l-bc-empty"][data-link-selected]');
    const delBtnSel = '[data-testid="flow-link-delete"][data-delete-link="l-bc-empty"]';
    await b.wait(delBtnSel);
    const delMetrics = await b.evaluate(sel => {
      const btn = document.querySelector(sel);
      const svg = btn.querySelector('svg');
      const br = btn.getBoundingClientRect();
      const sr = svg.getBoundingClientRect();
      const cs = getComputedStyle(btn);
      return {
        borderW: cs.borderTopWidth,
        btnW: br.width,
        svgW: sr.width,
        dx: Math.abs((sr.left + sr.width / 2) - (br.left + br.width / 2)),
        dy: Math.abs((sr.top + sr.height / 2) - (br.top + br.height / 2)),
      };
    }, delBtnSel);
    assert.equal(delMetrics.borderW, '0px', '连线删除按钮应无边框');
    assert.ok(delMetrics.svgW < delMetrics.btnW * 0.55, `叉号图标应明显小于按钮直径 (${delMetrics.svgW.toFixed(1)} vs ${delMetrics.btnW.toFixed(1)})`);
    assert.ok(delMetrics.dx <= 1 && delMetrics.dy <= 1, `叉号图标应严格居中在圆心 (dx=${delMetrics.dx.toFixed(2)}, dy=${delMetrics.dy.toFixed(2)})`);
    await b.focus('.canvas-plane');
    await b.keyEvent('Backspace');
    await waitFor(async () => !(await readCanvas()).links.some(l => l.id === 'l-bc-empty'), '选中连线后按 Backspace 删除');
    assert.equal((await readCanvas()).scenes.length, 4, '删除连线绝不误删画板');

    // 单击选中 l-ba 后点击选中态小删除按钮删除
    const baLabelPt = await b.evaluate(() => {
      const r = document.querySelector('[data-link-label="l-ba"]').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await b.mouse('mouseMoved', baLabelPt.x, baLabelPt.y, 'none');
    await b.mouse('mousePressed', baLabelPt.x, baLabelPt.y, 'left', 1);
    await b.mouse('mouseReleased', baLabelPt.x, baLabelPt.y, 'left', 1);
    await b.wait('[data-testid="flow-link-delete"][data-delete-link="l-ba"]');
    await b.click('[data-testid="flow-link-delete"][data-delete-link="l-ba"]');
    await waitFor(async () => !(await readCanvas()).links.some(l => l.id === 'l-ba'), '点击选中态小删除按钮删除连线');

    assert.deepEqual(errors, [], `运行期不应有未捕获异常: ${errors.join('; ')}`);
    console.log('实测 #45 连线视觉、跨板走廊、自由拖动不弹开、悬停降噪、沿线拖字/编辑/删除与 V 态手势全部通过');
  });
} finally {
  app.server.closeAllConnections();
  await app.close();
  await new Promise(resolve => upstream.close(resolve));
  await removeTempDir(temp);
}
