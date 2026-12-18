import assert from 'node:assert/strict';
import test from 'node:test';
import { createPreferencesStore } from '../src/workspace/preferences.mjs';

function environment(saved = {}) {
  const values = new Map(Object.entries(saved));
  return {
    document: { documentElement: { dataset: {} } },
    localStorage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
    },
  };
}

test('字体大小与画布背景默认标准/默认，切换后持久化并在重建时恢复', () => {
  const browser = environment();
  const store = createPreferencesStore(browser);
  const observed = [];
  const unsubscribe = store.subscribe(() => observed.push(store.getSnapshot()));

  assert.deepEqual(store.getSnapshot(), { fontSize: 'standard', canvasBg: 'default', hideDeviceNotch: false });
  assert.equal(browser.document.documentElement.dataset.inputModality, 'pointer');
  assert.equal(browser.document.documentElement.dataset.a11y, undefined);
  assert.equal(browser.document.documentElement.dataset.fontSize, 'standard');
  assert.equal(browser.document.documentElement.dataset.canvasBg, 'default');
  assert.equal(browser.document.documentElement.dataset.hideDeviceNotch, undefined);

  store.setFontSize('large');
  store.setCanvasBg('warm');
  assert.deepEqual(store.getSnapshot(), { fontSize: 'large', canvasBg: 'warm', hideDeviceNotch: false });
  assert.equal(browser.document.documentElement.dataset.fontSize, 'large');
  assert.equal(browser.document.documentElement.dataset.canvasBg, 'warm');
  assert.equal(browser.localStorage.getItem('miyoo-font-size'), 'large');
  assert.equal(browser.localStorage.getItem('miyoo-canvas-bg'), 'warm');

  const restored = createPreferencesStore(browser);
  assert.deepEqual(restored.getSnapshot(), { fontSize: 'large', canvasBg: 'warm', hideDeviceNotch: false });

  store.setFontSize('invalid');
  assert.equal(store.getSnapshot().fontSize, 'large');
  store.setCanvasBg('invalid');
  assert.equal(store.getSnapshot().canvasBg, 'warm');
  store.setFontSize('xlarge');
  assert.equal(store.getSnapshot().fontSize, 'xlarge');

  unsubscribe();
  store.setFontSize('standard');
  assert.deepEqual(observed, [
    { fontSize: 'large', canvasBg: 'default', hideDeviceNotch: false },
    { fontSize: 'large', canvasBg: 'warm', hideDeviceNotch: false },
    { fontSize: 'xlarge', canvasBg: 'warm', hideDeviceNotch: false },
  ]);
  store.setCanvasBg('default');
  assert.equal(browser.document.documentElement.dataset.canvasBg, 'default');
  assert.equal(browser.localStorage.getItem('miyoo-canvas-bg'), 'default');
});

test('存储不可用时仍可使用并在当前会话切换字体大小与画布背景', () => {
  const browser = environment();
  Object.defineProperty(browser, 'localStorage', { get() { throw new Error('存储被禁用'); } });
  const store = createPreferencesStore(browser);
  assert.deepEqual(store.getSnapshot(), { fontSize: 'standard', canvasBg: 'default', hideDeviceNotch: false });
  store.setFontSize('large');
  store.setCanvasBg('charcoal');
  store.setHideDeviceNotch(true);
  assert.equal(browser.document.documentElement.dataset.fontSize, 'large');
  assert.equal(browser.document.documentElement.dataset.canvasBg, 'charcoal');
  assert.equal(browser.document.documentElement.dataset.hideDeviceNotch, 'true');
});

test('隐藏设备刘海开关默认关闭，开启后写入根节点属性并持久化，关闭后恢复显示', () => {
  const browser = environment();
  const store = createPreferencesStore(browser);

  assert.equal(store.getSnapshot().hideDeviceNotch, false);
  assert.equal(browser.document.documentElement.dataset.hideDeviceNotch, undefined);

  store.setHideDeviceNotch(true);
  assert.equal(store.getSnapshot().hideDeviceNotch, true);
  assert.equal(browser.document.documentElement.dataset.hideDeviceNotch, 'true');
  assert.equal(browser.localStorage.getItem('miyoo-hide-device-notch'), 'true');

  const restored = createPreferencesStore(browser);
  assert.equal(restored.getSnapshot().hideDeviceNotch, true);
  assert.equal(browser.document.documentElement.dataset.hideDeviceNotch, 'true');

  restored.setHideDeviceNotch(false);
  assert.equal(restored.getSnapshot().hideDeviceNotch, false);
  assert.equal(browser.document.documentElement.dataset.hideDeviceNotch, undefined);
  assert.equal(browser.localStorage.getItem('miyoo-hide-device-notch'), 'false');
});
