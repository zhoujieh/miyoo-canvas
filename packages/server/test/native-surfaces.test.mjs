import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createLiveAttachDriverRegistry,
  createNativeSurfaceRegistry,
  getLiveAttachDriver,
  registerLiveAttachDriver,
  unregisterLiveAttachDriver,
} from '../src/domains/surfaces/native-surfaces.mjs';

test('[沙箱] native-surfaces：UiNodeTree 空间索引缓存、命中测试与 LRU 驱逐', () => {
  const registry = createNativeSurfaceRegistry({ maxCachedTrees: 2, cellSize: 32 });
  registry.setUiTree('ios-home', {
    surfaceKind: 'native-app',
    platform: 'ios',
    unit: 'pt',
    viewport: { w: 390, h: 844 },
    nodes: [
      { nodeId: 'screen', role: 'screen', bounds: { x: 0, y: 0, w: 390, h: 844 } },
      { nodeId: 'card', role: 'container', bounds: { x: 16, y: 120, w: 358, h: 180 } },
      { nodeId: 'cta', role: 'button', text: '立即购买', interactive: true, bounds: { x: 240, y: 240, w: 120, h: 44 } },
    ],
  }, { version: 'v1' });

  const hitBtn = registry.hitTest('ios-home', 260, 260);
  assert.equal(hitBtn?.nodeId, 'cta');
  const hitCard = registry.hitTest('ios-home', 40, 140);
  assert.equal(hitCard?.nodeId, 'card');
  assert.equal(registry.getMeta('ios-home')?.version, 'v1');

  const desc = registry.describeBoard({
    id: 'ios-home',
    device: { kind: 'phone', w: 390, h: 844, top: 47, right: 0, bottom: 34, left: 0 },
    source: { kind: 'native-app', platform: 'ios', bundleId: 'com.example.shop', route: '/home' },
  });
  assert.equal(desc.platform, 'ios');
  assert.equal(desc.unit, 'pt');
  assert.equal(desc.hasCachedTree, true);

  // 插入 2 个新树触发最旧未访问项 LRU 驱逐
  registry.setUiTree('android-home', { nodes: [{ nodeId: 'a', bounds: { x: 0, y: 0, w: 100, h: 100 } }] });
  registry.getUiTree('ios-home'); // touch ios-home
  registry.setUiTree('harmony-home', { nodes: [{ nodeId: 'h', bounds: { x: 0, y: 0, w: 100, h: 100 } }] });
  assert.equal(registry.stats().cachedTrees, 2);
  assert.equal(registry.getUiTree('android-home'), null);
  assert.ok(registry.getUiTree('ios-home'));
  assert.ok(registry.getUiTree('harmony-home'));
});

test('[沙箱] native-surfaces：单共享模拟器实时画面流驱动注册与互斥切换', async () => {
  const events = [];
  const registry = createLiveAttachDriverRegistry();

  assert.throws(
    () => registry.registerLiveAttachDriver('web', { attach() {}, detach() {} }),
    RangeError,
  );
  assert.throws(
    () => registry.registerLiveAttachDriver('ios', { attach() {} }),
    TypeError,
  );

  registry.registerLiveAttachDriver('ios', {
    name: 'sim-ios',
    async attach({ boardId }) {
      events.push(`attach:ios:${boardId}`);
      return { sessionId: `s-${boardId}`, streamUrl: `ws://127.0.0.1/stream/${boardId}` };
    },
    async detach({ boardId }) {
      events.push(`detach:ios:${boardId}`);
    },
    async captureFrame() {
      return Buffer.from('frame');
    },
  });
  registry.registerLiveAttachDriver('harmony', {
    name: 'preview-harmony',
    async attach({ boardId }) {
      events.push(`attach:harmony:${boardId}`);
      return { sessionId: `s-${boardId}` };
    },
    async detach({ boardId }) {
      events.push(`detach:harmony:${boardId}`);
    },
  });

  assert.equal(registry.listLiveAttachDrivers().length, 2);
  assert.equal(registry.getLiveAttachDriver('harmonyos')?.name, 'preview-harmony');

  const first = await registry.attachBoard({
    id: 'ios-1',
    source: { kind: 'native-app', platform: 'ios', bundleId: 'com.example.app' },
  });
  assert.equal(first.sessionId, 's-ios-1');

  // 切换到另一画板时自动释放前一个活跃会话，保证单共享模拟器约束
  const second = await registry.attachBoard({
    id: 'hm-1',
    source: { kind: 'native-app', platform: 'harmony', bundleId: 'com.example.hm' },
  });
  assert.equal(second.boardId, 'hm-1');
  assert.deepEqual(events, ['attach:ios:ios-1', 'detach:ios:ios-1', 'attach:harmony:hm-1']);

  await registry.detachBoard('hm-1');
  assert.equal(registry.getActiveSession(), null);
  assert.deepEqual(events, ['attach:ios:ios-1', 'detach:ios:ios-1', 'attach:harmony:hm-1', 'detach:harmony:hm-1']);
});

test('[沙箱] native-surfaces：默认模块级驱动插槽支持注册、查询与注销', () => {
  const prev = getLiveAttachDriver('android');
  try {
    registerLiveAttachDriver('android', {
      name: 'emu-android',
      attach: async () => ({ sessionId: 'ok' }),
      detach: async () => {},
    });
    assert.equal(getLiveAttachDriver('android')?.name, 'emu-android');
    assert.equal(unregisterLiveAttachDriver('android'), true);
    assert.equal(getLiveAttachDriver('android'), null);
  } finally {
    if (prev) registerLiveAttachDriver('android', prev);
  }
});
