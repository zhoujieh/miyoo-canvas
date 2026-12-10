import assert from 'node:assert/strict';
import test from 'node:test';
import { createThemeStore } from '../src/workspace/theme.mjs';

function environment(saved, dark = false) {
  const media = new EventTarget();
  media.matches = dark;
  const values = new Map([['miyoo-theme', saved]]);
  return {
    document: { documentElement: { dataset: {} } },
    localStorage: { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) },
    matchMedia: () => media,
    setDark(matches) {
      media.matches = matches;
      media.dispatchEvent(new Event('change'));
    },
  };
}

test('主题跟随系统，显式选择持久化并覆盖系统外观', () => {
  const browser = environment('invalid', true);
  const store = createThemeStore(browser);
  const observed = [];
  const unsubscribe = store.subscribe(() => observed.push(store.getSnapshot()));
  assert.deepEqual(store.getSnapshot(), { preference: 'system', mode: 'dark' });
  browser.setDark(false);
  store.cycle();
  browser.setDark(true);
  assert.equal(browser.document.documentElement.dataset.theme, 'light');
  store.cycle();
  assert.deepEqual(createThemeStore(browser).getSnapshot(), { preference: 'dark', mode: 'dark' });
  store.cycle();
  assert.equal(browser.localStorage.getItem('miyoo-theme'), 'system');
  unsubscribe();
  browser.setDark(false);
  assert.deepEqual(observed, [
    { preference: 'system', mode: 'light' },
    { preference: 'light', mode: 'light' },
    { preference: 'dark', mode: 'dark' },
    { preference: 'system', mode: 'dark' },
  ]);
});

test('存储不可用时默认跟随系统，仍可切换当前主题', () => {
  const browser = environment(undefined, true);
  Object.defineProperty(browser, 'localStorage', { get() { throw new Error('存储被禁用'); } });
  const store = createThemeStore(browser);
  assert.equal(store.getSnapshot().mode, 'dark');
  store.cycle();
  assert.equal(browser.document.documentElement.dataset.theme, 'light');
});
