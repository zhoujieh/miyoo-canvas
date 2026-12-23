import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  buildExpandedLink,
  buildExpandedSceneAndLink,
  collectCanvasItemIds,
  computeExpandedBoardPlacement,
  deriveExpandedBoardTitle,
  findExistingLink,
  findExistingTargetBoard,
  makeUniqueCanvasId,
  normalizeTargetPath,
  resolveExpandableSource,
  resolveRuntimeService,
  resolveServiceThemeParam,
  runExpandSelectedElement,
  sanitizeContextMenuElement,
} from '../../src/flow/expand-board-model.mjs';
import {
  commitPropertyHistory,
  executeAddLink,
  executeAddScene,
  executePropertyRestore,
  planPropertyRestore,
  restoredSceneIds,
} from '../../src/canvas/property-history.mjs';

test('[业务] normalizeTargetPath 规范化尾斜杠、查询参数排序与内部参数过滤', () => {
  const a = normalizeTargetPath('/detail/?b=2&__miyoo_board=x&theme=dark&a=1#info', { themeParam: 'theme' });
  const b = normalizeTargetPath('/detail?a=1&b=2#info', { themeParam: 'theme' });
  assert.equal(a.canonicalPath, '/detail?a=1&b=2#info');
  assert.equal(a.canonicalPath, b.canonicalPath);
  assert.equal(a.cleanPath, '/detail/?b=2&a=1#info');

  const root = normalizeTargetPath('/#');
  assert.equal(root.canonicalPath, '/');
  assert.equal(root.cleanPath, '/');
});

test('[业务] findExistingTargetBoard 优先查重同服务/同源且规范化路径一致的画板', () => {
  const sourceService = { id: 'home', source: { service: 'shop', path: '/home' } };
  const existingDetail = { id: 'detail', source: { service: 'shop', path: '/detail/?a=1&b=2' } };
  const otherService = { id: 'other', source: { service: 'admin', path: '/detail?a=1&b=2' } };

  const hit = findExistingTargetBoard({
    sceneBoards: [sourceService, otherService, existingDetail],
    sourceBoard: sourceService,
    targetPath: '/detail?b=2&a=1&__miyoo_board=home',
  });
  assert.equal(hit?.id, 'detail');

  const miss = findExistingTargetBoard({
    sceneBoards: [sourceService, otherService],
    sourceBoard: sourceService,
    targetPath: '/detail?a=1&b=2',
  });
  assert.equal(miss, null);

  // URL 来源画板查重：仅匹配同 origin
  const urlSource = { id: 'u1', source: { url: 'http://127.0.0.1:4100/home' } };
  const urlHit = { id: 'u2', source: { url: 'http://127.0.0.1:4100/orders/' } };
  const urlDiffOrigin = { id: 'u3', source: { url: 'http://127.0.0.1:4200/orders' } };
  assert.equal(
    findExistingTargetBoard({
      sceneBoards: [urlSource, urlDiffOrigin, urlHit],
      sourceBoard: urlSource,
      targetPath: '/orders',
    })?.id,
    'u2',
  );
});

test('[业务] findExistingLink 避免同一对画板重复建连线', () => {
  const edges = [{ id: 'l1', from: 'home', to: 'detail' }];
  assert.equal(findExistingLink({ edges, fromId: 'home', toId: 'detail' })?.id, 'l1');
  assert.equal(findExistingLink({ edges, fromId: 'detail', toId: 'home' }), null);
});

test('[业务] computeExpandedBoardPlacement 优先摆放在当前画板右侧空位，被占时向下顺延', () => {
  const source = { id: 'home', x: 100, y: 200, w: 390, h: 844 };
  const free = computeExpandedBoardPlacement({ sourceBoard: source, sceneBoards: [source] });
  assert.deepEqual(free, { x: 100 + 390 + 160, y: 200 });

  const blocker = { id: 'b2', x: 650, y: 200, w: 390, h: 844 };
  const stacked = computeExpandedBoardPlacement({ sourceBoard: source, sceneBoards: [source, blocker] });
  assert.equal(stacked.x, 650);
  assert.equal(stacked.y, 200 + 844 + 44 + 120);
});

test('[业务] buildExpandedSceneAndLink 继承源画板尺寸/上下文/分组并生成元素锚点连线', () => {
  const rawSourceScene = {
    id: 'home',
    parent: 'flow-main',
    title: '首页',
    source: { service: 'shop', path: '/home' },
    device: { w: 390, h: 844, radius: 44 },
    theme: 'light',
    context: { host: 'app-ios' },
  };
  const sourceBoard = { ...rawSourceScene, x: 0, y: 0, w: 390, h: 844 };
  const existingIds = collectCanvasItemIds({ scenes: [rawSourceScene], links: [], groups: [{ id: 'flow-main' }] });
  const built = buildExpandedSceneAndLink({
    rawSourceScene,
    sourceBoard,
    targetPath: '/detail?id=7&__miyoo_board=home',
    element: { selector: '#go-detail', text: '查看商品详情', rect: { x: 20, y: 100, w: 120, h: 40 } },
    sourceRoute: '/home',
    viewport: { w: 390, h: 844 },
    existingIds,
  });
  assert.ok(built);
  assert.equal(built.scene.id, 'page-detail');
  assert.equal(built.scene.title, '查看商品详情');
  assert.equal(built.scene.parent, 'flow-main');
  assert.deepEqual(built.scene.source, { kind: 'url', service: 'shop', path: '/detail?id=7' });
  assert.deepEqual(built.scene.device, { w: 390, h: 844, radius: 44 });
  assert.deepEqual(built.scene.context, { host: 'app-ios' });
  assert.equal(built.link.from, 'home');
  assert.equal(built.link.to, 'page-detail');
  assert.equal(built.link.label, '查看商品详情');
  assert.equal(built.link.anchor.selector, '#go-detail');
  assert.equal(built.link.anchor.route, '/home');
  assert.ok(built.link.anchor.point.x >= 0 && built.link.anchor.point.x <= 1);
  assert.ok(built.link.anchor.point.y >= 0 && built.link.anchor.point.y <= 1);

  // URL 来源保留原画板上游 origin，不泄露代理 origin
  const urlSource = { id: 'u1', source: { url: 'http://127.0.0.1:4100/home' }, x: 0, y: 0, w: 390, h: 844 };
  const builtUrl = buildExpandedSceneAndLink({
    rawSourceScene: urlSource,
    sourceBoard: urlSource,
    targetPath: '/checkout?step=1',
    targetUrl: 'http://proxy.localhost:47631/checkout?step=1',
    element: { selector: '#pay', text: '去结算' },
    existingIds: new Set(['u1']),
  });
  assert.deepEqual(builtUrl.scene.source, { kind: 'url', url: 'http://127.0.0.1:4100/checkout?step=1' });
});

test('[业务] makeUniqueCanvasId、deriveExpandedBoardTitle 与 buildExpandedLink 处理边界与冲突', () => {
  const existing = new Set(['page-detail', 'page-detail-2']);
  assert.equal(makeUniqueCanvasId('page-detail', existing), 'page-detail-3');
  assert.equal(makeUniqueCanvasId('123中文', new Set(), 'page'), 'page-123');
  assert.equal(deriveExpandedBoardTitle({ elementText: '   ', targetPath: '/orders/list.html' }), 'list');
  assert.equal(deriveExpandedBoardTitle({ elementText: '>', targetPath: '/#/settings' }), 'settings');

  const link = buildExpandedLink({
    fromId: 'home',
    toId: 'detail',
    element: { selector: '#btn', text: '详情' },
    existingIds: new Set(['link-home-detail']),
  });
  assert.equal(link.id, 'link-home-detail-2');
});

test('[业务] normalizeTargetPath 与 buildExpandedSceneAndLink 严格防御双斜杠与反斜杠 authority 混淆 (Refs #46)', () => {
  for (const dangerous of [
    '//evil.com/x',
    '///evil.com/x',
    '/\\evil.com',
    '/\\evil.com/x',
    '\\/evil.com/x',
    '\\\\evil.com/x',
    '\\evil.com',
    '/safe\\..\\evil',
    'http://127.0.0.1:4100//evil.com/x',
    'http://127.0.0.1:4100/\\evil.com/x',
    'http:/\\evil.com/x',
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    '/detail\r\nHost: evil.com',
  ]) {
    assert.equal(normalizeTargetPath(dangerous), null, `应拒绝危险路径：${dangerous}`);
  }

  const urlSource = { id: 'u1', source: { kind: 'url', url: 'http://127.0.0.1:4100/home' }, x: 0, y: 0, w: 390, h: 844 };
  for (const attackPath of ['//evil.com/x', '/\\evil.com', 'http://127.0.0.1:4100//evil.com/x']) {
    const built = buildExpandedSceneAndLink({
      rawSourceScene: urlSource,
      sourceBoard: urlSource,
      targetPath: attackPath,
      element: { selector: '#btn', text: '跳转' },
      existingIds: new Set(['u1']),
    });
    assert.equal(built, null, `不得生成逃逸 URL 画板：${attackPath}`);
  }
});

test('[业务] runtime.services 数组查找与 overrides.json 来源兜底正确工作 (Refs #46)', () => {
  const serviceArray = [
    { id: 'shop', themeVia: 'query', themeParam: 'theme' },
    { id: 'bridge-only', themeVia: 'bridge', themeParam: 'ignored' },
  ];
  assert.equal(resolveRuntimeService(serviceArray, 'shop')?.id, 'shop');
  assert.equal(resolveServiceThemeParam(serviceArray, 'shop'), 'theme');
  assert.equal(resolveServiceThemeParam(serviceArray, 'bridge-only'), '');
  assert.equal(resolveServiceThemeParam(serviceArray, 'missing'), '');
  // 兼容 Map 与对象索引
  assert.equal(resolveServiceThemeParam(new Map([['shop', { id: 'shop', themeVia: 'query', themeParam: 'mode' }]]), 'shop'), 'mode');
  assert.equal(resolveServiceThemeParam({ shop: { id: 'shop', themeParam: 't' } }, 'shop'), 't');

  // overrides.json 覆盖 canvas.json 的 image 来源为本地 service 来源时，优先采用视图有效来源
  const rawImageScene = { id: 'home', source: { kind: 'image', src: 'home.png' } };
  const overriddenBoard = {
    id: 'home',
    source: { kind: 'url', service: 'local-shop', path: '/home' },
    x: 0, y: 0, w: 390, h: 844,
  };
  assert.deepEqual(resolveExpandableSource(overriddenBoard, rawImageScene), overriddenBoard.source);
  const builtFromOverride = buildExpandedSceneAndLink({
    rawSourceScene: rawImageScene,
    sourceBoard: overriddenBoard,
    targetPath: '/detail?theme=dark&id=1',
    element: { selector: '#go', text: '详情' },
    existingIds: new Set(['home']),
    themeParam: 'theme',
  });
  assert.ok(builtFromOverride);
  assert.deepEqual(builtFromOverride.scene.source, { kind: 'url', service: 'local-shop', path: '/detail?id=1' });

  // overrides.json 覆盖为直连 URL 时同样生效，避免误读 canvas.json 旧 service
  const rawOldService = { id: 'home', source: { kind: 'url', service: 'prod-shop', path: '/home' } };
  const overriddenUrlBoard = {
    id: 'home',
    source: { kind: 'url', url: 'http://127.0.0.1:4100/home' },
    x: 0, y: 0, w: 390, h: 844,
  };
  const builtUrlOverride = buildExpandedSceneAndLink({
    rawSourceScene: rawOldService,
    sourceBoard: overriddenUrlBoard,
    targetPath: '/orders',
    element: { selector: '#go', text: '订单' },
    existingIds: new Set(['home']),
  });
  assert.deepEqual(builtUrlOverride?.scene.source, { kind: 'url', url: 'http://127.0.0.1:4100/orders' });

  // sourceBoard 缺失 source 时回退到 rawSourceScene.source
  assert.deepEqual(resolveExpandableSource({ id: 'home' }, rawOldService), rawOldService.source);
});

test('[撤销] executeAddScene / executeAddLink 完整接入 usePropertyHistory 撤销与重做闭环 (Refs #46)', async () => {
  const state = {
    canvas: {
      schema: 'miyoo/0',
      groups: [{ id: 'g1', title: '主流程', kind: 'flow' }],
      scenes: [
        { id: 'home', parent: 'g1', title: '首页', source: { kind: 'url', service: 'shop', path: '/home' } },
        { id: 'existing-orders', parent: 'g1', title: '订单', source: { kind: 'url', service: 'shop', path: '/orders' } },
      ],
      links: [],
    },
    layout: { schema: 'miyoo/0', nodes: { home: { x: 0, y: 0 } } },
    etags: { canvas: 'c1', layout: 'l1' },
  };
  let canvasVer = 1;
  let layoutVer = 1;
  const patchDocument = async (name, body) => {
    if (name === 'canvas') {
      if (body.op === 'addScene') {
        state.canvas.scenes.push(structuredClone(body.scene));
        if (body.link) state.canvas.links.push(structuredClone(body.link));
      } else if (body.op === 'deleteScenes') {
        const ids = new Set(body.ids);
        state.canvas.scenes = state.canvas.scenes.filter(s => !ids.has(s.id));
        state.canvas.links = state.canvas.links.filter(l => !ids.has(l.from) && !ids.has(l.to));
      } else if (body.op === 'addLink') {
        state.canvas.links.push(structuredClone(body.link));
      } else if (body.op === 'deleteLinks') {
        const ids = new Set(body.ids);
        state.canvas.links = state.canvas.links.filter(l => !ids.has(l.id));
      }
      state.etags.canvas = `c${++canvasVer}`;
      return { ok: true, data: structuredClone(state.canvas), etag: state.etags.canvas };
    }
    if (name === 'layout') {
      for (const [id, value] of Object.entries(body.nodes ?? {})) {
        if (value === null) delete state.layout.nodes[id];
        else state.layout.nodes[id] = structuredClone(value);
      }
      state.etags.layout = `l${++layoutVer}`;
      return { ok: true, data: structuredClone(state.layout), etag: state.etags.layout };
    }
    return { ok: false, status: 400 };
  };

  let hist = { past: [], future: [] };

  // 1. 新增画板 + 锚点连线 + 布局坐标（含未落盘 sibling 锁定）
  const addSceneOutcome = await executeAddScene({
    data: state,
    patchDocument,
    scene: { id: 'page-detail', parent: 'g1', title: '详情', source: { kind: 'url', service: 'shop', path: '/detail' } },
    link: { id: 'link-home-page-detail', from: 'home', to: 'page-detail', anchor: { selector: '#go' } },
    layoutNodes: { 'page-detail': { x: 550, y: 0 }, 'existing-orders': { x: 1100, y: 0 } },
    order: 10,
  });
  assert.equal(addSceneOutcome.ok, true);
  hist = commitPropertyHistory(hist, addSceneOutcome.entry);
  assert.equal(state.canvas.scenes.length, 3);
  assert.equal(state.canvas.links.length, 1);
  assert.deepEqual(state.layout.nodes['page-detail'], { x: 550, y: 0 });
  assert.deepEqual(state.layout.nodes['existing-orders'], { x: 1100, y: 0 });
  assert.deepEqual(restoredSceneIds(addSceneOutcome.entry, false), []);
  assert.deepEqual(restoredSceneIds(addSceneOutcome.entry, true), ['page-detail']);

  // 撤销 addScene：同时清理新画板、附带连线与新写入的布局节点
  const undoScene = await executePropertyRestore({ entry: hist.past.at(-1), data: state, patchDocument, redo: false });
  assert.equal(undoScene.ok, true);
  hist = commitPropertyHistory(hist, hist.past.at(-1), false, 11);
  assert.deepEqual(state.canvas.scenes.map(s => s.id), ['home', 'existing-orders']);
  assert.equal(state.canvas.links.length, 0);
  assert.equal(state.layout.nodes['page-detail'], undefined);
  assert.equal(state.layout.nodes['existing-orders'], undefined);

  // 重做 addScene：完整恢复新画板、附带连线与布局坐标
  const redoScene = await executePropertyRestore({ entry: hist.future.at(-1), data: state, patchDocument, redo: true });
  assert.equal(redoScene.ok, true);
  hist = commitPropertyHistory(hist, hist.future.at(-1), true);
  assert.deepEqual(state.canvas.scenes.map(s => s.id), ['home', 'existing-orders', 'page-detail']);
  assert.deepEqual(state.canvas.links.map(l => l.id), ['link-home-page-detail']);
  assert.deepEqual(state.layout.nodes['page-detail'], { x: 550, y: 0 });

  // 2. 查重命中已有画板时单独新增连线（addLink）并验证撤销/重做
  const addLinkOutcome = await executeAddLink({
    data: state,
    patchDocument,
    link: { id: 'link-home-existing-orders', from: 'home', to: 'existing-orders', anchor: { selector: '#orders' } },
    order: 20,
  });
  assert.equal(addLinkOutcome.ok, true);
  assert.equal(state.canvas.links.length, 2);

  const undoLink = await executePropertyRestore({ entry: addLinkOutcome.entry, data: state, patchDocument, redo: false });
  assert.equal(undoLink.ok, true);
  assert.deepEqual(state.canvas.links.map(l => l.id), ['link-home-page-detail']);

  const redoLink = await executePropertyRestore({ entry: addLinkOutcome.entry, data: state, patchDocument, redo: true });
  assert.equal(redoLink.ok, true);
  assert.deepEqual(state.canvas.links.map(l => l.id), ['link-home-page-detail', 'link-home-existing-orders']);

  // 3. 陈旧保护：若有额外连线依赖新画板，撤销 addScene 返回 stale 不误删
  state.canvas.links.push({ id: 'extra-link', from: 'page-detail', to: 'existing-orders' });
  const staleCheck = planPropertyRestore(addSceneOutcome.entry, state, false);
  assert.deepEqual(staleCheck, { ok: false, reason: 'stale' });
});

test('[业务] runExpandSelectedElement 在异步探测完成后读取最新画布快照并经由 history 提交 (Refs #46)', async () => {
  // 场景 A：探测期间外部新增了同路径画板（带 themeParam 差异），探测返回后应基于最新快照命中查重并调用 history.addLink
  let resolveProbeA;
  const probePromiseA = new Promise(resolve => { resolveProbeA = resolve; });
  const homeBoard = { id: 'home', parent: 'g1', source: { kind: 'url', service: 'shop', path: '/home' }, x: 0, y: 0, w: 390, h: 844 };
  const addedLinks = [];
  const addedScenes = [];
  const located = [];

  let latestA = {
    data: {
      canvas: { scenes: [homeBoard], links: [] },
      layout: { nodes: { home: { x: 0, y: 0 } } },
      runtime: { services: [{ id: 'shop', themeVia: 'query', themeParam: 'theme' }] },
      etags: { canvas: 'old-etag', layout: 'old-l' },
    },
    model: { boards: new Map([['home', homeBoard]]) },
    scene: { id: 'g1', boards: [homeBoard], edges: [] },
    styles: {
      frame: { request: () => probePromiseA, state: { viewport: { w: 390, h: 844 } } },
      element: { selector: '#go-detail', text: '查看详情', rect: { x: 10, y: 20, w: 100, h: 36 } },
      selectedPage: { sceneId: 'home', route: '/home' },
    },
    history: {
      addLink: async link => { addedLinks.push(link); return { ok: true }; },
      addScene: async (scene, opts) => { addedScenes.push({ scene, opts }); return { ok: true }; },
    },
    locateBoard: (id, animate) => located.push({ id, animate }),
    changeMode: () => {},
    showTransientStatus: () => {},
  };

  const runningA = runExpandSelectedElement({
    getLatest: () => latestA,
    probeCommand: 'probeElementNavigation',
    toLocalPosition: (_model, _board, pos) => pos,
    formatWriteError: () => 'err',
  });

  // 探测尚在进行时，画布收到更新：/detail?theme=dark 画板已出现
  const arrivedDetail = { id: 'detail-arrived', parent: 'g1', source: { kind: 'url', service: 'shop', path: '/detail?theme=dark' }, x: 550, y: 0, w: 390, h: 844 };
  latestA = {
    ...latestA,
    data: {
      ...latestA.data,
      canvas: { scenes: [homeBoard, arrivedDetail], links: [] },
      etags: { canvas: 'fresh-etag', layout: 'fresh-l' },
    },
    model: { boards: new Map([['home', homeBoard], ['detail-arrived', arrivedDetail]]) },
    scene: { id: 'g1', boards: [homeBoard, arrivedDetail], edges: [] },
  };

  resolveProbeA({ status: 'captured', path: '/detail?theme=light', url: 'http://127.0.0.1:4100/detail?theme=light' });
  const okA = await runningA;
  assert.equal(okA, true);
  assert.equal(addedScenes.length, 0, '探测期间已出现同路径画板时不得重复新建');
  assert.equal(addedLinks.length, 1, '应通过 history.addLink 补充锚点连线');
  assert.equal(addedLinks[0].to, 'detail-arrived');
  assert.deepEqual(located, [{ id: 'detail-arrived', animate: true }]);

  // 场景 B：探测期间右侧空位被新画板占住，探测返回后应基于最新快照避让落位并经由 history.addScene 提交
  let resolveProbeB;
  const probePromiseB = new Promise(resolve => { resolveProbeB = resolve; });
  const focusedIds = [];
  let latestB = {
    data: {
      canvas: { scenes: [homeBoard], links: [] },
      layout: { nodes: { home: { x: 0, y: 0 } } },
      runtime: { services: [{ id: 'shop', themeVia: 'query', themeParam: 'theme' }] },
      etags: { canvas: 'c-old', layout: 'l-old' },
    },
    model: { boards: new Map([['home', homeBoard]]) },
    scene: { id: 'g1', boards: [homeBoard], edges: [] },
    styles: {
      frame: { request: () => probePromiseB, state: { viewport: { w: 390, h: 844 } } },
      element: { selector: '#go-orders', text: '订单列表' },
      selectedPage: { sceneId: 'home', route: '/home' },
    },
    history: {
      addLink: async link => { addedLinks.push(link); return { ok: true }; },
      addScene: async (scene, opts) => { addedScenes.push({ scene, opts }); return { ok: true }; },
    },
    locateBoard: () => {},
    changeMode: () => {},
    showTransientStatus: () => {},
  };

  const runningB = runExpandSelectedElement({
    getLatest: () => latestB,
    onPendingFocus: id => focusedIds.push(id),
    probeCommand: 'probeElementNavigation',
    toLocalPosition: (_model, _board, pos) => pos,
    formatWriteError: () => 'err',
  });

  // 探测进行中：右侧 (550, 0) 位置出现新占位画板
  const blocker = { id: 'blocker', parent: 'g1', source: { kind: 'url', service: 'shop', path: '/other' }, x: 550, y: 0, w: 390, h: 844 };
  latestB = {
    ...latestB,
    data: {
      ...latestB.data,
      canvas: { scenes: [homeBoard, blocker], links: [] },
      layout: { nodes: { home: { x: 0, y: 0 }, blocker: { x: 550, y: 0 } } },
      etags: { canvas: 'c-fresh', layout: 'l-fresh' },
    },
    model: { boards: new Map([['home', homeBoard], ['blocker', blocker]]) },
    scene: { id: 'g1', boards: [homeBoard, blocker], edges: [] },
  };

  resolveProbeB({ status: 'captured', path: '/orders?theme=dark', url: 'http://127.0.0.1:4100/orders?theme=dark' });
  const okB = await runningB;
  assert.equal(okB, true);
  assert.equal(addedScenes.length, 1);
  assert.equal(addedScenes[0].scene.source.path, '/orders');
  assert.deepEqual(addedScenes[0].opts.layoutNodes[addedScenes[0].scene.id], { x: 550, y: 844 + 44 + 120 });
  assert.deepEqual(focusedIds, [addedScenes[0].scene.id]);
});

test('[业务] runExpandSelectedElement 支持通过显式 target 在预览态直接展开', async () => {
  const addedScenes = [];
  const addedLinks = [];
  const homeBoard = { id: 'home', parent: 'g1', source: { kind: 'url', service: 'shop', path: '/home' }, x: 0, y: 0, w: 390, h: 844 };
  const latest = {
    data: {
      canvas: { scenes: [homeBoard], links: [] },
      layout: { nodes: { home: { x: 0, y: 0 } } },
      runtime: { services: [{ id: 'shop' }] },
      etags: { canvas: 'c1', layout: 'l1' },
    },
    model: { boards: new Map([['home', homeBoard]]) },
    scene: { id: 'g1', boards: [homeBoard], edges: [] },
    styles: { element: null, selectedPage: null, frame: null },
    history: {
      addScene: async (scene, opts) => { addedScenes.push({ scene, opts }); return { ok: true }; },
    },
    locateBoard: () => {},
    changeMode: () => {},
    showTransientStatus: () => {},
  };
  const explicitFrame = {
    request: async () => ({ status: 'captured', path: '/detail', url: 'http://127.0.0.1:4100/detail' }),
    state: { route: '/home', viewport: { w: 390, h: 844 } },
  };
  const ok = await runExpandSelectedElement({
    getLatest: () => latest,
    target: {
      frame: explicitFrame,
      element: { selector: '#go-detail', text: '商品详情', rect: { x: 10, y: 20, w: 100, h: 30 } },
      selectedPage: { sceneId: 'home', route: '/home' },
    },
    onPendingFocus: () => {},
    probeCommand: 'probeElementNavigation',
    toLocalPosition: (_m, _b, pos) => pos,
    formatWriteError: () => 'err',
  });
  assert.equal(ok, true);
  assert.equal(addedScenes.length, 1);
  assert.equal(addedScenes[0].scene.source.path, '/detail');
  assert.equal(addedLinks.length, 0);
});

test('sanitizeContextMenuElement 与 BoardContext 右键菜单条件展示及触发「展开为新画板」', async () => {
  const { buildBoardContextItems } = await loadBundledModule('src/board/board-context.jsx', { shimReactDom: true });

  assert.equal(sanitizeContextMenuElement(null), null);
  assert.equal(sanitizeContextMenuElement({ selector: '#a', expandable: false }), null);
  assert.equal(sanitizeContextMenuElement({ selector: '   ', expandable: true }), null);
  const sanitized = sanitizeContextMenuElement({
    selector: '  #go-detail  ',
    tag: 'A',
    text: '  商品\n详情  ',
    expandable: true,
    rect: { x: 10, y: 20, w: 120, h: 36 },
    evilField: 'ignore-me',
  });
  assert.deepEqual(sanitized, {
    selector: '#go-detail',
    tag: 'a',
    text: '商品 详情',
    expandable: true,
    rect: { x: 10, y: 20, w: 120, h: 36 },
  });

  const expandCalls = [];
  const baseArgs = {
    frame: { ready: true, request: async () => ({}), state: { route: '/home' } },
    stack: null,
    openUrl: 'http://127.0.0.1:4100/home',
    guides: { state: { lines: [], visible: true }, toggle: () => {}, clear: () => {}, remove: () => {} },
    canvasBg: 'default',
    refreshingScene: false,
    onRefreshScene: () => {},
    onFocusBoard: () => {},
    onExpandElement: arg => { expandCalls.push(arg); },
    expandingElement: false,
    sources: new Map([['board-home', { path: '/home' }]]),
    navigate: () => {},
    reloadAll: () => {},
    addGuide: () => {},
    setCanvasBg: () => {},
  };

  // 1. 命中可展开元素时，菜单最顶部（返回上一页之前）显示「展开为新画板」且点击可触发
  const hitItems = buildBoardContextItems({
    ...baseArgs,
    menu: { boardId: 'board-home', guideId: undefined, x: 100, y: 120, expandableElement: sanitized },
  });
  assert.equal(hitItems[0]?.id, 'expand-board-element');
  assert.equal(hitItems[0]?.label, '展开为新画板');
  assert.equal(hitItems[0]?.icon?.props?.name, 'Sparkles');
  assert.equal(hitItems[1]?.type, 'divider');
  assert.equal(hitItems[2]?.label, '返回上一页');
  hitItems[0].onClick();
  assert.equal(expandCalls.length, 1);
  assert.equal(expandCalls[0].element.selector, '#go-detail');
  assert.deepEqual(expandCalls[0].selectedPage, { sceneId: 'board-home', route: '/home' });

  // 2. 右击画板空白/普通文本/图片（expandableElement 为 null）时不显示
  const missItems = buildBoardContextItems({
    ...baseArgs,
    menu: { boardId: 'board-home', guideId: undefined, x: 100, y: 120, expandableElement: null },
  });
  assert.equal(missItems.some(item => item.label === '展开为新画板'), false);
  assert.equal(missItems[0]?.label, '返回上一页');

  // 3. 右击画布空白区或辅助线时不显示
  const canvasBlankItems = buildBoardContextItems({
    ...baseArgs,
    menu: { boardId: undefined, guideId: undefined, x: 20, y: 20, expandableElement: sanitized },
  });
  assert.equal(canvasBlankItems.some(item => item.label === '展开为新画板'), false);
});

test('[业务] runExpandSelectedElement 在选中内层 span 时优先探测并锚定可点击祖先 expandTarget', async () => {
  const probeCalls = [];
  const patches = [];
  let state = {
    data: {
      canvas: {
        scenes: [
          { id: 'board-home', parent: 'g-flow', title: '首页', device: { w: 390, h: 844 }, source: { kind: 'url', service: 'web', path: '/home' } },
        ],
        links: [],
      },
      layout: { nodes: { 'board-home': { x: 0, y: 0 } } },
      runtime: { services: [{ id: 'web', origin: 'http://127.0.0.1:4173' }] },
      etags: { canvas: 'e1', layout: 'l1' },
    },
    model: {
      boards: new Map([
        ['board-home', { id: 'board-home', parent: 'g-flow', x: 0, y: 0, w: 390, h: 844, source: { kind: 'url', service: 'web', path: '/home' } }],
      ]),
    },
    scene: {
      boards: [
        { id: 'board-home', parent: 'g-flow', x: 0, y: 0, w: 390, h: 844, source: { kind: 'url', service: 'web', path: '/home' } },
      ],
      edges: [],
    },
    styles: {
      frame: {
        state: { viewport: { w: 390, h: 844 } },
        request: async (cmd, payload) => {
          probeCalls.push({ cmd, payload });
          return { status: 'captured', path: '/detail', url: 'http://127.0.0.1:4173/detail' };
        },
      },
      element: {
        selector: '#cursor-card > span',
        tag: 'span',
        text: '文案',
        expandable: true,
        rect: { x: 24, y: 96, w: 40, h: 18 },
        expandTarget: {
          selector: '#cursor-card',
          tag: 'div',
          text: '卡片入口 文案',
          expandable: true,
          rect: { x: 16, y: 80, w: 220, h: 56 },
        },
      },
      selectedPage: { sceneId: 'board-home', route: '/home' },
    },
    patchDocument: async (doc, body) => {
      patches.push({ doc, body });
      return { ok: true, data: state.data.canvas };
    },
    locateBoard: () => {},
    changeMode: () => {},
    showTransientStatus: () => {},
  };

  const ok = await runExpandSelectedElement({
    getLatest: () => state,
    probeCommand: 'probeElementNavigation',
    toLocalPosition: (_m, _b, pt) => pt,
    formatWriteError: () => 'err',
  });

  assert.equal(ok, true);
  assert.equal(probeCalls.length, 1);
  assert.equal(probeCalls[0].payload.selector, '#cursor-card');
  const addScenePatch = patches.find(p => p.doc === 'canvas' && p.body.op === 'addScene');
  assert.ok(addScenePatch);
  assert.equal(addScenePatch.body.scene.source.path, '/detail');
  assert.equal(addScenePatch.body.link.anchor?.selector, '#cursor-card');
});

test('[业务] expand-board-model：继承合并视图与 overrides 的设备/安全区上下文且不泄露计算字段（#207）', () => {
  const rawSourceScene = {
    id: 'home',
    parent: 'app-group',
    source: { kind: 'url', service: 'shop', path: '/home' },
    context: { host: 'app-ios' },
  };
  const viewSourceScene = {
    ...rawSourceScene,
    device: 'iphone-16-pro',
    radius: 44,
    theme: 'dark',
    context: { host: 'app-ios', clientType: 'ios', safeArea: { top: 59, right: 0, bottom: 34, left: 0 } },
  };
  const sourceBoard = {
    ...viewSourceScene,
    x: 0, y: 0, w: 402, h: 874,
    device: { w: 402, h: 874, kind: 'phone', isPc: false, presetId: 'iphone-16-pro', isCustomSize: false, top: 59, bottom: 34, left: 0, right: 0 },
  };
  const built = buildExpandedSceneAndLink({
    rawSourceScene,
    viewSourceScene,
    sourceBoard,
    targetPath: '/detail?id=9',
    element: { selector: '#card', text: '详情' },
    existingIds: new Set(['home']),
  });
  assert.equal(built.scene.device, 'iphone-16-pro');
  assert.equal(built.scene.radius, 44);
  assert.equal(built.scene.theme, 'dark');
  assert.deepEqual(built.scene.context, {
    host: 'app-ios',
    clientType: 'ios',
    safeArea: { top: 59, right: 0, bottom: 34, left: 0 },
  });

  // 未传 viewSourceScene 时，从 sourceBoard 归一化计算后的 device 对象并合并 context.safeArea
  const builtFallback = buildExpandedSceneAndLink({
    rawSourceScene,
    sourceBoard,
    targetPath: '/orders',
    element: { selector: '#orders', text: '订单' },
    existingIds: new Set(['home']),
  });
  assert.equal(builtFallback.scene.device, 'iphone-16-pro');
  assert.deepEqual(builtFallback.scene.context, {
    host: 'app-ios',
    clientType: 'ios',
    safeArea: { top: 59, right: 0, bottom: 34, left: 0 },
  });

  // viewSourceScene 与 rawSourceScene 均未显式声明 device 时保持 undefined，继续跟随分组默认
  const inheritedOnlyBoard = {
    ...rawSourceScene,
    x: 0, y: 0, w: 402, h: 874,
    device: { w: 402, h: 874, kind: 'phone', isPc: false, presetId: 'iphone-16-pro', isCustomSize: false, top: 59, bottom: 34, left: 0, right: 0 },
  };
  const builtInherited = buildExpandedSceneAndLink({
    rawSourceScene,
    viewSourceScene: rawSourceScene,
    sourceBoard: inheritedOnlyBoard,
    targetPath: '/profile',
    element: { selector: '#me', text: '我的' },
    existingIds: new Set(['home']),
  });
  assert.equal(builtInherited.scene.device, undefined);
  assert.equal(builtInherited.scene.parent, 'app-group');
});

