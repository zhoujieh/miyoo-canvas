import assert from 'node:assert/strict';
import test from 'node:test';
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
} from '../src/flow/expand-board-model.mjs';

test('normalizeTargetPath 规范化尾斜杠、查询参数排序与内部参数过滤', () => {
  const a = normalizeTargetPath('/detail/?b=2&__miyoo_board=x&theme=dark&a=1#info', { themeParam: 'theme' });
  const b = normalizeTargetPath('/detail?a=1&b=2#info', { themeParam: 'theme' });
  assert.equal(a.canonicalPath, '/detail?a=1&b=2#info');
  assert.equal(a.canonicalPath, b.canonicalPath);
  assert.equal(a.cleanPath, '/detail/?b=2&a=1#info');

  const root = normalizeTargetPath('/#');
  assert.equal(root.canonicalPath, '/');
  assert.equal(root.cleanPath, '/');
});

test('findExistingTargetBoard 优先查重同服务/同源且规范化路径一致的画板', () => {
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

test('findExistingLink 避免同一对画板重复建连线', () => {
  const edges = [{ id: 'l1', from: 'home', to: 'detail' }];
  assert.equal(findExistingLink({ edges, fromId: 'home', toId: 'detail' })?.id, 'l1');
  assert.equal(findExistingLink({ edges, fromId: 'detail', toId: 'home' }), null);
});

test('computeExpandedBoardPlacement 优先摆放在当前画板右侧空位，被占时向下顺延', () => {
  const source = { id: 'home', x: 100, y: 200, w: 390, h: 844 };
  const free = computeExpandedBoardPlacement({ sourceBoard: source, sceneBoards: [source] });
  assert.deepEqual(free, { x: 100 + 390 + 160, y: 200 });

  const blocker = { id: 'b2', x: 650, y: 200, w: 390, h: 844 };
  const stacked = computeExpandedBoardPlacement({ sourceBoard: source, sceneBoards: [source, blocker] });
  assert.equal(stacked.x, 650);
  assert.equal(stacked.y, 200 + 844 + 44 + 120);
});

test('buildExpandedSceneAndLink 继承源画板尺寸/上下文/分组并生成元素锚点连线', () => {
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

test('makeUniqueCanvasId、deriveExpandedBoardTitle 与 buildExpandedLink 处理边界与冲突', () => {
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
