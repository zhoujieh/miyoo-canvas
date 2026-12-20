import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { createThemeStore } from '../../src/workspace/theme.mjs';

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
  store.setPreference('dark');
  assert.equal(browser.document.documentElement.dataset.theme, 'dark');
  assert.equal(store.getSnapshot().preference, 'dark');
  store.setPreference('invalid');
  assert.equal(store.getSnapshot().preference, 'dark');
});

test('ThemeToggle 在跟随系统/浅色/深色间使用 Monitor/Sun/Moon 图标并支持 MorphGlyph 形变', async () => {
  const { ThemeToggle } = await loadBundledModule('src/workspace/theme-toggle.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const markup = renderToStaticMarkup(React.createElement(ThemeToggle));
  assert.match(markup, /aria-label="主题：跟随系统"/);
  assert.match(markup, /data-morph="theme"/);
  assert.match(markup, /data-glyph="Monitor"/);

  const toggleSource = readFileSync(path.join(canvasRoot, 'src/workspace/theme-toggle.jsx'), 'utf8');
  assert.match(toggleSource, /system:\s*'Monitor'/);
  assert.match(toggleSource, /light:\s*'Sun'/);
  assert.match(toggleSource, /dark:\s*'Moon'/);

  const iconsSource = readFileSync(path.join(canvasRoot, 'src/ui/icons.jsx'), 'utf8');
  assert.match(iconsSource, /Monitor:\s*MonitorData/);
  assert.match(iconsSource, /Sun:\s*SunData/);
  assert.match(iconsSource, /Moon:\s*MoonData/);
});
