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

test('无障碍模式与字体大小默认关闭/标准，切换后持久化并在重建时恢复', () => {
  const browser = environment();
  const store = createPreferencesStore(browser);
  const observed = [];
  const unsubscribe = store.subscribe(() => observed.push(store.getSnapshot()));

  assert.deepEqual(store.getSnapshot(), { a11y: false, fontSize: 'standard' });
  assert.equal(browser.document.documentElement.dataset.inputModality, 'pointer');
  assert.equal(browser.document.documentElement.dataset.a11y, 'false');
  assert.equal(browser.document.documentElement.dataset.fontSize, 'standard');

  store.setA11y(true);
  store.setFontSize('large');
  assert.deepEqual(store.getSnapshot(), { a11y: true, fontSize: 'large' });
  assert.equal(browser.document.documentElement.dataset.a11y, 'true');
  assert.equal(browser.document.documentElement.dataset.fontSize, 'large');
  assert.equal(browser.localStorage.getItem('miyoo-a11y-mode'), 'true');
  assert.equal(browser.localStorage.getItem('miyoo-font-size'), 'large');

  const restored = createPreferencesStore(browser);
  assert.deepEqual(restored.getSnapshot(), { a11y: true, fontSize: 'large' });

  store.setFontSize('invalid');
  assert.equal(store.getSnapshot().fontSize, 'large');
  store.setFontSize('xlarge');
  assert.equal(store.getSnapshot().fontSize, 'xlarge');

  unsubscribe();
  store.setA11y(false);
  assert.deepEqual(observed, [
    { a11y: true, fontSize: 'standard' },
    { a11y: true, fontSize: 'large' },
    { a11y: true, fontSize: 'xlarge' },
  ]);
});

test('存储不可用时仍可使用并在当前会话切换无障碍模式与字体大小', () => {
  const browser = environment();
  Object.defineProperty(browser, 'localStorage', { get() { throw new Error('存储被禁用'); } });
  const store = createPreferencesStore(browser);
  assert.deepEqual(store.getSnapshot(), { a11y: false, fontSize: 'standard' });
  store.setA11y(true);
  store.setFontSize('large');
  assert.equal(browser.document.documentElement.dataset.a11y, 'true');
  assert.equal(browser.document.documentElement.dataset.fontSize, 'large');
});
