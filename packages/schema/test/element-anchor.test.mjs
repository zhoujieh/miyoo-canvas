import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ELEMENT_ANCHOR_VERSION,
  classifyClasses,
  computeCanonicalAnchorId,
  deriveBoardPointFromAnchor,
  forcePublicAnnotationTrust,
  isDynamicOrAtomicClass,
  isEphemeralId,
  normalizeAnchorRouteKey,
  normalizeElementAnchor,
  parseLegacyNestedSelector,
  sanitizeAnchorRoute,
  sanitizeSourceHint,
  stripPublicAnchorFields,
} from '../src/index.mjs';

test('[业务] 统一选择器净化器过滤随机 ID 与动态原子类并保留语义类与副线索', () => {
  for (const ephemeral of [':r1:', '_r_3a_', '«r0»', 'radix-:r2:', 'headlessui-menu-button-12', 'mui-1234', '550e8400-e29b-41d4-a716-446655440000', '123456']) {
    assert.equal(isEphemeralId(ephemeral), true, `应过滤随机 ID: ${ephemeral}`);
  }
  for (const stable of ['checkout-submit', 'nav-header', 'order_total']) {
    assert.equal(isEphemeralId(stable), false, `应保留语义 ID: ${stable}`);
  }

  for (const dyn of ['x1a2b3c', 'css-9a8b7c', 'Button_root_1a2B3', 'p-4', 'px-2', 'text-[#123456]', 'hover:bg-blue-500', 'flex', 'items-center']) {
    assert.equal(isDynamicOrAtomicClass(dyn), true, `应识别动态/原子类: ${dyn}`);
  }
  for (const sem of ['order-card', 'primary-btn', 'checkout-header']) {
    assert.equal(isDynamicOrAtomicClass(sem), false, `应保留语义类: ${sem}`);
  }

  const classified = classifyClasses(['x1a2b3c', 'order-card', 'px-4', 'text-[#ff0000]', 'primary-btn', 'Button_root_9x8Y7']);
  assert.deepEqual(classified.semanticClasses, ['order-card', 'primary-btn']);
  assert.deepEqual(classified.utilityHints, ['x1a2b3c', 'px-4', 'text-[#ff0000]', 'Button_root_9x8Y7']);
});

test('[业务] computeCanonicalAnchorId 保证同一元素的 comment / style / prompt 算出一致 anchorId', () => {
  const commentAnchor = normalizeElementAnchor({
    route: '/orders?tab=pending&token=secret_tok_123',
    target: { css: 'button.submit-btn', tag: 'BUTTON', text: '立即支付' },
    x: 0.4,
    y: 0.6,
  }, { boardId: 'order_detail' });

  const styleItem = {
    kind: 'style',
    sceneId: 'order_detail',
    route: '/orders?tab=pending&token=other_secret',
    selector: 'button.submit-btn',
    tag: 'button',
    elementText: '立即支付',
  };

  const promptAnchor = normalizeElementAnchor({
    topology: { boardId: 'order_detail', route: '/orders?tab=pending&token=xyz', frames: [] },
    element: { selector: 'button.submit-btn', tag: 'BUTTON', text: '立即支付' },
  });

  const idFromComment = commentAnchor.anchorId;
  const idFromStyle = computeCanonicalAnchorId(styleItem);
  const idFromPrompt = promptAnchor.anchorId;

  assert.match(idFromComment, /^anc_[0-9a-f]{16}$/);
  assert.equal(idFromStyle, idFromComment);
  assert.equal(idFromPrompt, idFromComment);
  assert.equal(commentAnchor.topology.route, '/orders?tab=pending&token=[REDACTED]');
});

test('[兼容] ElementAnchorV2 惰性升版 100% 兼容 v1 annotations 与 miyoo-frame 嵌套选择器', () => {
  const legacyParsed = parseLegacyNestedSelector('miyoo-frame:["iframe.checkout-frame","button.pay-now"]');
  assert.deepEqual(legacyParsed.frames, [{ selector: 'iframe.checkout-frame', route: '/' }]);
  assert.equal(legacyParsed.selector, 'button.pay-now');

  const v1AnnotationAnchor = {
    route: '/checkout',
    title: '结算页',
    target: { css: 'miyoo-frame:["iframe#pay","button.confirm"]', tag: 'BUTTON', text: '确认' },
    x: 0.5,
    y: 0.5,
    scroll: { window: { x: 0, y: 120 }, containers: [{ target: { css: '.list', tag: 'DIV', text: '' }, top: 40, left: 0 }] },
    trail: [{ target: { css: 'button.open-modal', tag: 'BUTTON', text: '打开' }, overlay: { css: '.modal', tag: 'DIV', text: '' } }],
    overlay: { css: '.modal', tag: 'DIV', text: '' },
  };
  const upgraded = normalizeElementAnchor(v1AnnotationAnchor, { boardId: 'checkout', serviceId: 'web', theme: 'dark' });

  assert.equal(upgraded.version, ELEMENT_ANCHOR_VERSION);
  assert.equal(upgraded.topology.boardId, 'checkout');
  assert.equal(upgraded.topology.serviceId, 'web');
  assert.equal(upgraded.topology.frames.length, 1);
  assert.equal(upgraded.topology.frames[0].selector, 'iframe#pay');
  assert.equal(upgraded.element.selector, 'button.confirm');
  assert.equal(upgraded.runtime.theme, 'dark');
  assert.equal(upgraded.scroll.window.y, 120);
  assert.equal(upgraded.trail.length, 1);
  assert.equal(upgraded.trail[0].replayable, true);
  // v1 兼容字段保留
  assert.equal(upgraded.route, '/checkout');
  assert.equal(upgraded.target.css, 'button.confirm');
  assert.equal(upgraded.x, 0.5);
  assert.equal(upgraded.y, 0.5);
});

test('[安全] 公网脱敏剥离 sourceHint/堆栈/本机路径，公网信任域物理禁用 trail 回放', () => {
  const fakeHostPrefix = ['', 'U' + 'sers', 'alice'].join('/');
  const sanitizedHint = sanitizeSourceHint({
    framework: 'react',
    components: ['CheckoutPage', 'PayButton'],
    file: `file://${fakeHostPrefix}/work/shop-app/src/components/PayButton.tsx?t=123`,
    line: 42,
    column: 8,
  });
  assert.deepEqual(sanitizedHint, {
    framework: 'react',
    components: ['CheckoutPage', 'PayButton'],
    file: 'src/components/PayButton.tsx',
    line: 42,
    column: 8,
  });

  const safeRoute = sanitizeAnchorRoute('/callback?access_token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456&page=2');
  assert.equal(safeRoute, '/callback?access_token=[REDACTED]&page=2');

  const rawPublicItem = {
    id: 'note-1',
    scene: 'home',
    text: `在 ${fakeHostPrefix}/secret/repo 里报错`,
    'x-anchor': {
      version: 2,
      route: '/home',
      sourceHint: sanitizedHint,
      trail: [{ kind: 'disclosure', route: '/home', target: { css: 'button.open', tag: 'BUTTON', text: '打开' }, replayable: true }],
    },
  };
  const trusted = forcePublicAnnotationTrust(rawPublicItem);
  assert.equal(trusted['x-trust-domain'], 'public');
  assert.equal(trusted['x-anchor']['x-trust-domain'], 'public');
  assert.equal(trusted['x-anchor'].sourceHint, undefined);
  assert.equal(trusted['x-anchor'].trail[0].replayable, false);

  const outbound = stripPublicAnchorFields({
    items: [
      {
        id: 'note-2',
        detail: `Error at ${fakeHostPrefix}/internal/src/app.tsx`,
        stack: `Error: boom\n at ${fakeHostPrefix}/internal/src/app.tsx:10:2`,
        'x-anchor': {
          route: '/home',
          sourceHint: sanitizedHint,
          _debugStack: 'secret stack',
        },
      },
    ],
  }, { knownDirs: [`${fakeHostPrefix}/internal`] });

  assert.equal(outbound.items[0].stack, undefined);
  assert.equal(outbound.items[0]['x-anchor'].sourceHint, undefined);
  assert.equal(outbound.items[0]['x-anchor']._debugStack, undefined);
  assert.equal(outbound.items[0].detail.includes(fakeHostPrefix), false);
});

test('[业务] #229 P1-1：ElementAnchorV2 支持独立 worldPoint 不做 [0,1] clamp，并向后兼容旧超界 point', () => {
  const modern = normalizeElementAnchor({
    version: 2,
    topology: { boardId: ':overview', route: '/' },
    worldPoint: { x: -480.25, y: 1240.5 },
  });
  assert.deepEqual(modern.worldPoint, { x: -480.25, y: 1240.5 });
  assert.deepEqual(modern.element.worldPoint, { x: -480.25, y: 1240.5 });
  assert.equal(modern.element.point, null);

  const legacy = normalizeElementAnchor({
    version: 2,
    topology: { boardId: 'orders', route: '/' },
    point: { x: 640, y: 320 },
  });
  assert.deepEqual(legacy.worldPoint, { x: 640, y: 320 });
  assert.equal(legacy.element.point, null);

  const unit = normalizeElementAnchor({
    version: 2,
    topology: { boardId: 'orders', route: '/' },
    point: { x: 0.25, y: 0.75 },
  });
  assert.deepEqual(unit.element.point, { x: 0.25, y: 0.75 });
  assert.equal(unit.worldPoint, undefined);

  const idA = computeCanonicalAnchorId({ sceneId: ':overview', worldPoint: { x: 100, y: 200 } });
  const idB = computeCanonicalAnchorId({ sceneId: ':overview', worldPoint: { x: 500, y: 800 } });
  assert.notEqual(idA, idB, '不同自由画布 worldPoint 应生成不同 anchorId');
});

test('[业务] ElementAnchorV2 跨端扩展：支持 surfaceKind/nativeLocator/unit/sourceRef 与四类 trail action', () => {
  const fakeHostPrefix = ['', 'U' + 'sers', 'bob'].join('/');
  const harmonyAnchor = normalizeElementAnchor({
    surfaceKind: 'native-app',
    unit: 'vp',
    route: 'pages/Cashier?token=secret_jwt_123',
    nativeLocator: {
      platform: 'harmony',
      accessibilityId: 'btn_confirm_pay',
      className: 'Button',
      index: 0,
    },
    sourceRef: {
      file: `${fakeHostPrefix}/hm-shop/entry/src/main/ets/pages/Cashier.ets`,
      line: 88,
      column: 12,
      component: 'CashierPayButton',
    },
    trail: [
      { action: 'navigate', route: 'pages/Cart' },
      { action: 'scroll', route: 'pages/Cashier', scrollTo: { x: 0, y: 360 } },
      { action: 'input', route: 'pages/Cashier', nativeLocator: { accessibilityId: 'coupon_input' }, value: 'VIP2026' },
      { action: 'tap', route: 'pages/Cashier', nativeLocator: { accessibilityId: 'apply_coupon' } },
    ],
  }, { boardId: 'hm-cashier' });

  assert.equal(harmonyAnchor.surfaceKind, 'native-app');
  assert.equal(harmonyAnchor.unit, 'vp');
  assert.equal(harmonyAnchor.nativeLocator.accessibilityId, 'btn_confirm_pay');
  assert.deepEqual(harmonyAnchor.sourceRef, {
    file: 'entry/src/main/ets/pages/Cashier.ets',
    line: 88,
    column: 12,
    component: 'CashierPayButton',
  });
  assert.deepEqual(harmonyAnchor.trail.map(s => s.action), ['navigate', 'scroll', 'input', 'tap']);
  assert.equal(harmonyAnchor.trail[0].replayable, false);
  assert.equal(harmonyAnchor.trail[1].replayable, true);
  assert.deepEqual(harmonyAnchor.trail[1].scrollTo, { x: 0, y: 360 });
  assert.equal(harmonyAnchor.trail[2].value, 'VIP2026');

  // 同一原生控件不依赖 CSS 选择器也可计算出一致的确定性 anchorId
  const sameNativeId = computeCanonicalAnchorId({
    sceneId: 'hm-cashier',
    route: 'pages/Cashier?token=another',
    nativeLocator: { platform: 'harmony', accessibilityId: 'btn_confirm_pay', className: 'Button', index: 0 },
  });
  assert.equal(sameNativeId, harmonyAnchor.anchorId);

  // 公网信任域同时剥离 sourceHint 与 sourceRef，脱敏 input 值并禁用全部 trail 自动回放
  const publicSafe = forcePublicAnnotationTrust({
    id: 'note-hm',
    sourceRef: harmonyAnchor.sourceRef,
    anchor: harmonyAnchor,
  });
  assert.equal(publicSafe.sourceRef, undefined);
  assert.equal(publicSafe.anchor.sourceRef, undefined);
  assert.equal(publicSafe.anchor.sourceHint, undefined);
  assert.ok(publicSafe.anchor.trail.every(s => s.replayable === false));

  // 常规 Web 项目目录名 app/src/... 保持提取为 src/...，Android/Harmony 标准模块保留 app/src/main/... 与 entry/src/main/...
  assert.equal(
    sanitizeSourceHint({ framework: 'react', file: `${fakeHostPrefix}/app/src/orders/ConfirmButton.tsx` })?.file,
    'src/orders/ConfirmButton.tsx',
  );
  assert.equal(
    sanitizeSourceHint({ framework: 'compose', file: `${fakeHostPrefix}/shop-android/app/src/main/java/com/shop/PayScreen.kt` })?.file,
    'app/src/main/java/com/shop/PayScreen.kt',
  );
});

test('[业务] normalizeAnchorRouteKey 与 deriveBoardPointFromAnchor：主题无关路由归一化与元素相对坐标→画板归一化坐标换算', () => {
  assert.equal(
    normalizeAnchorRouteKey('/miyoo/moments.html?theme=light#/item/a/b'),
    normalizeAnchorRouteKey('/miyoo/moments.html?theme=dark&__miyoo_board=album-moments#/item/a/b'),
  );
  assert.equal(
    normalizeAnchorRouteKey('/kuikly_static/index.html?page_name=friends&token=abc123'),
    normalizeAnchorRouteKey('/kuikly_static/index.html?page_name=friends&token=[REDACTED]'),
  );

  // bbox={x:32,y:26,w:302,h:28}, element.point={x:0.3377,y:0.6071}, viewport={w:402,h:874} -> (134/402=0.3333, 43/874=0.0492)
  const boardPt = deriveBoardPointFromAnchor({
    element: { bbox: { x: 32, y: 26, w: 302, h: 28 }, point: { x: 0.3377, y: 0.6071 } },
    runtime: { viewport: { w: 402, h: 874 } },
  });
  assert.deepEqual(boardPt, { x: 0.3333, y: 0.0492 });
  assert.equal(deriveBoardPointFromAnchor({ element: { point: { x: 0.3377, y: 0.6071 } } }), null);
});


