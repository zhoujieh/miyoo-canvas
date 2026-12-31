import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CHAT_ENABLED_PANE_IDS,
  PANE_THREAD_KEY_RE,
  SOURCE_KINDS,
  WORKSPACE_PANE_IDS,
  buildPaneThreadKey,
  checkSource,
  isAllowedPaneThreadKey,
  isUserRunnableService,
  parsePaneThreadKey,
} from '../src/index.mjs';
import {
  BUILTIN_FRAMES_SERVICE_ID,
  isUserRunnableService as isUserRunnableFromSubpath,
} from '../src/board-subdomain.mjs';

test('[业务] checkSource 单一真源覆盖全部合法 SOURCE_KINDS 并拦截结构/语义违规', () => {
  const validSamples = {
    url: { kind: 'url', service: 'shop', path: '/home' },
    frame: { kind: 'frame', frameId: 'frame-demo-1', path: 'frames/frame-demo-1.html', origin: 'manual' },
    miniapp: { kind: 'miniapp', entryPath: '/pages/home/index', appId: 'wx123456' },
    'native-app': { kind: 'native-app', platform: 'ios', bundleId: 'com.demo.app', route: '/home' },
    image: { kind: 'image', src: 'assets/demo.png' },
    placeholder: { kind: 'placeholder', reason: 'AI 正在生成' },
  };

  assert.deepEqual(Object.keys(validSamples).sort(), [...SOURCE_KINDS].sort(), '测试样例须覆盖全部 SOURCE_KINDS');

  for (const kind of SOURCE_KINDS) {
    const res = checkSource(validSamples[kind], { rejectUnknownFields: true });
    assert.equal(res.ok, true, `合法 ${kind} 应通过 checkSource：${JSON.stringify(res.errors)}`);
  }

  // url 直连合法，同时混带 url 与 service 报 SOURCE_BOTH_FORMS
  assert.equal(checkSource({ kind: 'url', url: 'http://127.0.0.1:4100/home' }).ok, true);
  const bothForms = checkSource({ kind: 'url', service: 'shop', path: '/home', url: 'http://127.0.0.1:4100/home' });
  assert.equal(bothForms.ok, false);
  assert.ok(bothForms.errors.some(item => item.code === 'SOURCE_BOTH_FORMS'));

  // frame 路径与 frameId 不一致 / 越界拦截
  const frameMismatch = checkSource({ kind: 'frame', frameId: 'frame-ok1', path: 'frames/frame-other.html' });
  assert.equal(frameMismatch.ok, false);
  assert.ok(frameMismatch.errors.some(item => item.code === 'FRAME_PATH_MISMATCH'));

  // image 路径逃逸拦截
  const imageEscape = checkSource({ kind: 'image', src: '../secret.png' });
  assert.equal(imageEscape.ok, false);
  assert.ok(imageEscape.errors.some(item => item.code === 'PATH_ESCAPES_BASE'));

  // allowedKinds 显式策略拦截 + rejectUnknownFields 拦截混带字段
  const blockedKind = checkSource(validSamples.miniapp, { allowedKinds: ['url', 'frame', 'placeholder'] });
  assert.equal(blockedKind.ok, false);
  assert.equal(blockedKind.errors[0]?.path, '/source/kind');

  const mixedPlaceholder = checkSource({ kind: 'placeholder', url: 'http://127.0.0.1:4100/x' }, { rejectUnknownFields: true });
  assert.equal(mixedPlaceholder.ok, false);
  assert.equal(mixedPlaceholder.errors[0]?.code, 'PATCH_INVALID');
});

test('[业务] isUserRunnableService 统一识别并过滤 builtin 与系统保留服务', () => {
  assert.equal(isUserRunnableService, isUserRunnableFromSubpath);
  assert.equal(isUserRunnableService({ id: 'shop-web', proxyOrigin: 'http://shop.demo.miyoo.localhost:47631' }), true);
  assert.equal(isUserRunnableService({ id: 'shop-web', builtin: false }), true);
  assert.equal(isUserRunnableService({ id: 'custom-internal', builtin: true }), false);
  assert.equal(isUserRunnableService({ id: BUILTIN_FRAMES_SERVICE_ID }), false);
  assert.equal(isUserRunnableService({ id: BUILTIN_FRAMES_SERVICE_ID, builtin: true }), false);
  assert.equal(isUserRunnableService(null), false);
  assert.equal(isUserRunnableService({}), false);
  assert.equal(isUserRunnableService({ id: '   ' }), false);
});

test('[业务] 工作区面板 ID 与 @pane:<id> 线程键单一真源与自动派生正则保持同源', () => {
  assert.deepEqual(CHAT_ENABLED_PANE_IDS, [
    WORKSPACE_PANE_IDS.COMPONENT_LIBRARY,
    WORKSPACE_PANE_IDS.REQUIREMENT_BOARD,
    WORKSPACE_PANE_IDS.MULTI_DEVICE_RUNNER,
  ]);

  for (const paneId of CHAT_ENABLED_PANE_IDS) {
    const key = buildPaneThreadKey(paneId);
    assert.equal(key, `@pane:${paneId}`);
    assert.equal(PANE_THREAD_KEY_RE.test(key), true);
    assert.equal(isAllowedPaneThreadKey(key), true);
    assert.equal(parsePaneThreadKey(key), paneId);
  }

  for (const invalid of ['', '@pane:', '@pane:unknown', 'component-library', '@pane:component-library/extra', null]) {
    assert.equal(isAllowedPaneThreadKey(invalid), false);
    assert.equal(parsePaneThreadKey(invalid), null);
  }
});
