import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SCHEMA_VERSION,
  collectContainerTemplateVars,
  effectiveEnum,
  findMissingContainerTemplateVars,
  inferClientTypeFromDevice,
  mergeProfileServicesWithCanvas,
  resolveBoardRuntimeContext,
  resolveContainerClientType,
  resolveEffectiveSafeAreaMode,
  validate,
} from '@miyoo/schema';

test('[业务] container：inferClientTypeFromDevice 按设备预设与几何信息自动推断 ios/android 且排除 PC（#227）', () => {
  // iOS 机型
  for (const preset of ['iphone-14', 'iphone-16-pro', 'iphone-se', 'ipad-air-11', 'ipad-mini', 'ipad-pro-13']) {
    assert.equal(inferClientTypeFromDevice(preset), 'ios', preset);
  }
  // Android 机型
  for (const preset of ['pixel-8', 'galaxy-s24']) {
    assert.equal(inferClientTypeFromDevice(preset), 'android', preset);
  }
  // 通用移动/平板预设在 App 容器下兜底 ios
  for (const preset of ['phone', 'phone-small', 'phone-compact', 'tablet']) {
    assert.equal(inferClientTypeFromDevice(preset), 'ios', preset);
  }
  // PC / 桌面设备返回 undefined
  for (const preset of ['desktop', 'desktop-wide', 'pc']) {
    assert.equal(inferClientTypeFromDevice(preset), undefined, preset);
  }
  // deviceGeometry 对象形态
  assert.equal(inferClientTypeFromDevice({ presetId: 'pixel-8', kind: 'phone', category: 'mobile', isPc: false }), 'android');
  assert.equal(inferClientTypeFromDevice({ presetId: 'galaxy-s24', kind: 'phone', category: 'mobile', isPc: false }), 'android');
  assert.equal(inferClientTypeFromDevice({ presetId: 'iphone-14', kind: 'phone', category: 'mobile', isPc: false }), 'ios');
  assert.equal(inferClientTypeFromDevice({ presetId: 'ipad-air-11', kind: 'tablet', category: 'tablet', isPc: false }), 'ios');
  assert.equal(inferClientTypeFromDevice({ presetId: null, kind: 'phone', category: 'mobile', isPc: false }), 'ios');
  assert.equal(inferClientTypeFromDevice({ presetId: null, kind: 'tablet', category: 'tablet', isPc: false }), 'ios');
  assert.equal(inferClientTypeFromDevice({ presetId: null, kind: 'none', category: 'mobile', isPc: false }), 'ios');
  assert.equal(inferClientTypeFromDevice({ presetId: 'desktop', kind: 'pc', category: 'pc', isPc: true }), undefined);
  assert.equal(inferClientTypeFromDevice({ presetId: null, kind: 'pc', category: 'pc', isPc: true }), undefined);
  assert.equal(inferClientTypeFromDevice(null), undefined);
});

test('[业务] container：resolveContainerClientType 严格遵守四级优先级并守住浏览器与 PC 边界（#227）', () => {
  const appContainer = { kind: 'app' };
  const appWithDefaults = { kind: 'app', defaults: { clientType: 'android' } };
  const appSummary = { kind: 'app', clientType: 'android' };

  // 1. 画板显式 context.clientType 最高优先级
  assert.equal(
    resolveContainerClientType(appWithDefaults, { host: 'app-android', clientType: 'ios' }, 'pixel-8'),
    'ios',
  );
  // 2. 画板 context.host（app-ios / app-android）高于服务默认与机型推断
  assert.equal(
    resolveContainerClientType(appWithDefaults, { host: 'app-ios' }, 'pixel-8'),
    'ios',
  );
  assert.equal(
    resolveContainerClientType({ kind: 'app', defaults: { clientType: 'ios' } }, { host: 'app-android' }, 'iphone-14'),
    'android',
  );
  // 3. 服务默认 container.defaults.clientType（以及画布摘要扁平字段 container.clientType）高于机型推断
  assert.equal(resolveContainerClientType(appWithDefaults, {}, 'iphone-14'), 'android');
  assert.equal(resolveContainerClientType(appSummary, {}, 'iphone-14'), 'android');
  // 4. 服务未填 defaults.clientType 时按画板设备机型自动推断
  assert.equal(resolveContainerClientType(appContainer, {}, 'iphone-14'), 'ios');
  assert.equal(resolveContainerClientType(appContainer, {}, 'ipad-air-11'), 'ios');
  assert.equal(resolveContainerClientType(appContainer, {}, 'pixel-8'), 'android');
  assert.equal(resolveContainerClientType(appContainer, {}, 'galaxy-s24'), 'android');
  assert.equal(resolveContainerClientType(appContainer, {}, 'phone'), 'ios');
  assert.equal(resolveContainerClientType(appContainer, {}, 'phone-compact'), 'ios');
  assert.equal(resolveContainerClientType(appContainer, {}, 'tablet'), 'ios');

  // 严守边界：浏览器模式（host: browser）、PC 桌面画板、browser 容器与 explicit-app 未声明时不注入
  assert.equal(resolveContainerClientType(appContainer, { host: 'browser', clientType: 'ios' }, 'iphone-14'), undefined);
  assert.equal(resolveContainerClientType(appContainer, {}, 'desktop'), undefined);
  assert.equal(resolveContainerClientType(appContainer, { host: 'app-ios' }, { presetId: 'desktop', isPc: true, kind: 'pc' }), undefined);
  assert.equal(resolveContainerClientType({ kind: 'browser' }, {}, 'iphone-14'), undefined);
  assert.equal(resolveContainerClientType({ kind: 'app', match: 'explicit-app' }, {}, 'iphone-14'), undefined);
});

test('[业务] container：collectContainerTemplateVars 与 findMissingContainerTemplateVars 识别缺省模板变量（#227）', () => {
  const container = {
    kind: 'app',
    query: { client_type: '${clientType}', app_ver: '${version}' },
    storage: { safe: '{"top":${top},"bottom":${bottom},"left":${left},"right":${right}}' },
    bridge: {
      global: 'AppBridge',
      handlers: {
        common: {
          methodPath: 'cmd',
          methods: {
            getInfo: { response: { ver: '${version}', os: '${clientType}' } },
          },
        },
      },
    },
  };
  assert.deepEqual([...collectContainerTemplateVars(container)].sort(), ['bottom', 'clientType', 'left', 'right', 'top', 'version']);

  // 无画板且未配 defaults.version 时告警 ${version}，不对内置安全区与自动推断的 clientType 误报
  assert.deepEqual(findMissingContainerTemplateVars(container, []), [{ name: 'version', missingBoardIds: [] }]);

  // 服务 defaults 提供 version 后不告警
  assert.deepEqual(
    findMissingContainerTemplateVars({ ...container, defaults: { version: '2.0.0' } }, [{ id: 'home', context: {}, device: { presetId: 'iphone-14', isPc: false, kind: 'phone' } }]),
    [],
  );

  // 所有生效画板显式提供 context.version 后不告警
  assert.deepEqual(
    findMissingContainerTemplateVars(container, [
      { id: 'home', context: { version: '2.0.0' }, device: { presetId: 'iphone-14', isPc: false, kind: 'phone' } },
      { id: 'detail', context: { version: '2.0.1' }, device: { presetId: 'pixel-8', isPc: false, kind: 'phone' } },
    ]),
    [],
  );

  // 部分画板缺 context.version 时仅列出缺失画板 ID
  assert.deepEqual(
    findMissingContainerTemplateVars(container, [
      { id: 'home', context: { version: '2.0.0' }, device: { presetId: 'iphone-14', isPc: false, kind: 'phone' } },
      { id: 'detail', context: {}, device: { presetId: 'iphone-14', isPc: false, kind: 'phone' } },
    ]),
    [{ name: 'version', missingBoardIds: ['detail'] }],
  );
});

test('[业务] validate：App 容器模板缺省变量输出 CONTAINER_TEMPLATE_VAR_MISSING 告警且补齐后消除（#227）', async () => {
  const baseCanvas = {
    schema: SCHEMA_VERSION,
    services: [
      {
        id: 'app-web',
        container: {
          kind: 'app',
          query: { client_type: '${clientType}', version: '${version}' },
        },
      },
    ],
    scenes: [
      { id: 'home', device: 'iphone-14', source: { kind: 'url', service: 'app-web', path: '/home' } },
      { id: 'pc-admin', device: 'desktop', source: { kind: 'url', service: 'app-web', path: '/admin' } },
    ],
  };

  // 缺省 ${version} 产生 warning（不对 ${clientType} 误报，也不把 desktop 画板算作缺失）
  const diagsMissing = await validate({ canvas: baseCanvas }, { origin: 'repo' });
  const missingWarnings = diagsMissing.filter(item => item.code === 'CONTAINER_TEMPLATE_VAR_MISSING');
  assert.equal(missingWarnings.length, 1);
  assert.equal(missingWarnings[0].level, 'warning');
  assert.equal(missingWarnings[0].path, '/canvas.json/services/0/container/defaults');
  assert.match(missingWarnings[0].message, /\$\{version\}/);
  assert.match(missingWarnings[0].message, /home/);
  assert.doesNotMatch(missingWarnings[0].message, /pc-admin/);
  assert.doesNotMatch(missingWarnings[0].message, /clientType/);

  // 通过本机 profile.json 补齐 defaults.version 后消除告警
  const profileWithDefaults = {
    schema: SCHEMA_VERSION,
    id: 'demo-proj',
    services: [
      {
        id: 'app-web',
        origin: 'http://127.0.0.1:4101',
        container: {
          kind: 'app',
          defaults: { version: '5.1.0' },
          query: { client_type: '${clientType}', version: '${version}' },
        },
      },
    ],
  };
  const diagsResolved = await validate({ canvas: baseCanvas, profile: profileWithDefaults }, { origin: 'local' });
  assert.equal(diagsResolved.filter(item => item.code === 'CONTAINER_TEMPLATE_VAR_MISSING').length, 0);

  // 通过 overrides.json 为画板补齐 context.version 后同样消除告警
  const diagsOverride = await validate({
    canvas: baseCanvas,
    overrides: { schema: SCHEMA_VERSION, scenes: { home: { context: { version: '5.2.0' } } } },
  }, { origin: 'local' });
  assert.equal(diagsOverride.filter(item => item.code === 'CONTAINER_TEMPLATE_VAR_MISSING').length, 0);
});

test('[业务] container：resolveBoardRuntimeContext 统一推导多端安全区与小程序 87x32 胶囊禁区', () => {
  const miniCtx = resolveBoardRuntimeContext({
    board: {
      id: 'mp-goods',
      source: { kind: 'miniapp', appId: 'wx100', entryPath: 'pages/goods/index' },
    },
    device: 'iphone-14',
  });
  assert.equal(miniCtx.surfaceKind, 'miniapp');
  assert.equal(miniCtx.unit, 'rpx');
  assert.equal(miniCtx.viewport.designWidth, 750);
  assert.deepEqual(miniCtx.safeArea, { top: 47, right: 0, bottom: 34, left: 0 });
  assert.equal(miniCtx.capsuleSafeArea.width, 87);
  assert.equal(miniCtx.capsuleSafeArea.height, 32);
  assert.equal(miniCtx.capsuleSafeArea.rect.x, 390 - 7 - 87);
  assert.equal(miniCtx.capsuleSafeArea.rect.y, 51);
  assert.equal(miniCtx.stack, true);

  const androidCtx = resolveBoardRuntimeContext({
    board: { id: 'and-home', source: { kind: 'native-app', platform: 'android', route: '/main' } },
  });
  assert.equal(androidCtx.platform, 'android');
  assert.equal(androidCtx.unit, 'dp');
  assert.deepEqual(androidCtx.safeArea, { top: 24, right: 0, bottom: 24, left: 0 });
  assert.equal(androidCtx.capsuleSafeArea, null);

  const harmonyCtx = resolveBoardRuntimeContext({
    board: { id: 'hm-home', source: { kind: 'native-app', platform: 'harmony', route: 'pages/Main' } },
  });
  assert.equal(harmonyCtx.platform, 'harmony');
  assert.equal(harmonyCtx.unit, 'vp');
  assert.deepEqual(harmonyCtx.safeArea, { top: 38, right: 0, bottom: 28, left: 0 });

  const pcCtx = resolveBoardRuntimeContext({
    service: { id: 'web', container: { kind: 'app' } },
    board: { id: 'pc-board', source: { kind: 'url', service: 'web', path: '/admin' } },
    device: 'desktop',
  });
  assert.equal(pcCtx.isPc, true);
  assert.equal(pcCtx.clientType, undefined);
  assert.equal(pcCtx.stack, false);
  assert.deepEqual(pcCtx.safeArea, { top: 0, right: 0, bottom: 0, left: 0 });
  assert.equal(pcCtx.capsuleSafeArea, null);

  // 单板省略 device，仅在 canvas.defaults.device 声明 desktop 时透传 PC 几何，绝不误判为 390x844 手机端
  const desktopCanvas = {
    schema: SCHEMA_VERSION,
    defaults: { device: 'desktop' },
    groups: [{ id: 'g-mobile', kind: 'flow', defaults: { device: 'pixel-8' } }],
    scenes: [
      { id: 'inherit-pc', source: { kind: 'url', service: 'web', path: '/dashboard' } },
      { id: 'group-mobile', parent: 'g-mobile', source: { kind: 'url', service: 'web', path: '/m' } },
      { id: 'custom-kiosk', device: 'wall-kiosk', source: { kind: 'url', service: 'web', path: '/kiosk' } },
    ],
  };
  const inheritedPcA = resolveBoardRuntimeContext({
    service: { id: 'web', container: { kind: 'app' } },
    board: desktopCanvas.scenes[0],
    canvas: desktopCanvas,
  });
  assert.equal(inheritedPcA.isPc, true);
  assert.equal(inheritedPcA.platform, 'pc');
  assert.equal(inheritedPcA.clientType, undefined);
  assert.deepEqual(inheritedPcA.viewport, { w: 1440, h: 900 });
  assert.deepEqual(inheritedPcA.safeArea, { top: 0, right: 0, bottom: 0, left: 0 });

  // 同时兼容第二参数 options.canvas / options.customDevices 以及场景分组级 defaults 覆盖
  const groupOverrideCtx = resolveBoardRuntimeContext(
    { service: { id: 'web', container: { kind: 'app' } }, board: desktopCanvas.scenes[1] },
    { canvas: desktopCanvas },
  );
  assert.equal(groupOverrideCtx.isPc, false);
  assert.equal(groupOverrideCtx.clientType, 'android');
  assert.deepEqual(groupOverrideCtx.viewport, { w: 412, h: 915 });

  const customDeviceCtx = resolveBoardRuntimeContext(
    { board: desktopCanvas.scenes[2] },
    { canvas: desktopCanvas, customDevices: { 'wall-kiosk': { w: 1600, h: 1000 } } },
  );
  assert.equal(customDeviceCtx.isPc, true);
  assert.deepEqual(customDeviceCtx.viewport, { w: 1600, h: 1000 });
});

test('[业务] safeAreaMode：schema 校验、服务级合并与 resolveEffectiveSafeAreaMode 优先级一致', async () => {
  assert.equal(effectiveEnum('context.safeAreaMode', 'inset'), 'inset');
  assert.equal(effectiveEnum('context.safeAreaMode', 'unknown'), 'auto');
  assert.equal(effectiveEnum('service.safeAreaMode', 'cover'), 'cover');
  assert.equal(effectiveEnum('service.safeAreaMode', 'unknown'), 'auto');

  const okIssues = await validate({
    profile: {
      schema: SCHEMA_VERSION,
      id: 'demo-app',
      services: [{ id: 'web-a', origin: 'http://127.0.0.1:3000', safeAreaMode: 'inset' }],
    },
    canvas: {
      schema: SCHEMA_VERSION,
      services: [{ id: 'web-a', safeAreaMode: 'cover' }],
      scenes: [{
        id: 'home',
        device: 'iphone-16-pro',
        context: { safeAreaMode: 'cover' },
        source: { kind: 'url', service: 'web-a', path: '/' },
      }],
    },
  }, { origin: 'local' });
  assert.deepEqual(okIssues.filter(item => item.level === 'error'), []);

  const merged = mergeProfileServicesWithCanvas(
    {
      schema: SCHEMA_VERSION,
      id: 'demo-app',
      services: [
        { id: 'svc-inherit', origin: 'http://127.0.0.1:3001' },
        { id: 'svc-local', origin: 'http://127.0.0.1:3002', safeAreaMode: 'cover' },
      ],
    },
    {
      schema: SCHEMA_VERSION,
      services: [
        { id: 'svc-inherit', safeAreaMode: 'inset' },
        { id: 'svc-local', safeAreaMode: 'inset' },
      ],
    },
  );
  assert.equal(merged.services[0].safeAreaMode, 'inset');
  assert.equal(merged.services[1].safeAreaMode, 'cover');

  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'auto', pageViewportFit: 'auto', isAppFullscreen: false }), 'inset');
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'auto', pageViewportFit: 'cover', isAppFullscreen: false }), 'cover');
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'auto', pageViewportFit: 'auto', isAppFullscreen: true }), 'cover');
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'auto', pageViewportFit: 'cover', isAppFullscreen: true }), 'cover');
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'cover', pageViewportFit: 'auto', isAppFullscreen: false }), 'cover');
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'inset', serviceMode: 'cover', pageViewportFit: 'cover' }), 'inset');
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'inset', surfaceKind: 'native-app' }), 'cover');
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'inset', surfaceKind: 'miniapp' }), 'cover');
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'auto', pageViewportFit: 'cover', isPc: true }), 'cover');
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'auto', pageViewportFit: 'auto', surfaceKind: 'native-app' }), 'cover');
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'auto', pageViewportFit: 'auto', surfaceKind: 'miniapp' }), 'cover');
});

test('[业务] container.fullscreen.value：profile 与 canvas 白名单支持 string/number/boolean 并拦截未知字段与非法类型', async () => {
  for (const value of ['2', 2, true]) {
    const issues = await validate({
      profile: {
        schema: SCHEMA_VERSION,
        id: 'demo-app',
        services: [{
          id: 'shop-web',
          origin: 'http://127.0.0.1:3000',
          container: { kind: 'app', fullscreen: { param: 'navigatorType', value } },
        }],
      },
      canvas: {
        schema: SCHEMA_VERSION,
        services: [{
          id: 'shop-web',
          container: { kind: 'app', fullscreen: { param: 'navigatorType', value } },
        }],
        scenes: [],
      },
    }, { origin: 'local' });
    assert.deepEqual(issues.filter(item => item.level === 'error'), [], `value=${JSON.stringify(value)}`);
    assert.deepEqual(issues.filter(item => item.code === 'UNKNOWN_FIELD'), [], `value=${JSON.stringify(value)}`);
  }

  const unknownProfileIssues = await validate({
    profile: {
      schema: SCHEMA_VERSION,
      id: 'demo-app',
      services: [{
        id: 'shop-web',
        origin: 'http://127.0.0.1:3000',
        container: { kind: 'app', fullscreen: { param: 'navigatorType', value: '2', foo: 1 } },
      }],
    },
    canvas: {
      schema: SCHEMA_VERSION,
      services: [{
        id: 'shop-web',
        container: { kind: 'app', fullscreen: { param: 'navigatorType', value: '2', foo: 1 } },
      }],
      scenes: [],
    },
  }, { origin: 'local' });
  assert.ok(
    unknownProfileIssues.some(item => item.code === 'UNKNOWN_FIELD' && item.path === '/profile.json/services/0/container/fullscreen/foo'),
    JSON.stringify(unknownProfileIssues),
  );
  assert.ok(
    unknownProfileIssues.some(item => item.path.startsWith('/canvas.json/services/0/container/fullscreen') && (item.code === 'UNKNOWN_FIELD' || item.level === 'error')),
    JSON.stringify(unknownProfileIssues),
  );

  for (const badValue of [{ nested: 1 }, ['2'], null]) {
    const badIssues = await validate({
      profile: {
        schema: SCHEMA_VERSION,
        id: 'demo-app',
        services: [{
          id: 'shop-web',
          origin: 'http://127.0.0.1:3000',
          container: { kind: 'app', fullscreen: { param: 'navigatorType', value: badValue } },
        }],
      },
      canvas: {
        schema: SCHEMA_VERSION,
        services: [{
          id: 'shop-web',
          container: { kind: 'app', fullscreen: { param: 'navigatorType', value: badValue } },
        }],
        scenes: [],
      },
    }, { origin: 'local' });
    assert.ok(
      badIssues.some(item => item.level === 'error' && item.path === '/profile.json/services/0/container/fullscreen/value'),
      `profile badValue=${JSON.stringify(badValue)}: ${JSON.stringify(badIssues)}`,
    );
    assert.ok(
      badIssues.some(item => item.level === 'error' && item.path === '/canvas.json/services/0/container/fullscreen/value'),
      `canvas badValue=${JSON.stringify(badValue)}: ${JSON.stringify(badIssues)}`,
    );
  }
});

