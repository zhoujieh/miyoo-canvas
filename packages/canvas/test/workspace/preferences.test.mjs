import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createPreferencesStore, hasPersonalVoiceApiConfig, installInputModalityListeners, markPointerModality } from '../../src/workspace/preferences.mjs';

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

const defaultVoiceFields = {
  boardGlowEnabled: true,
  companionPillEnabled: false,
  toolbarPosition: 'right',
  toolbarDockMagnify: true,
  localVoiceEnabled: true,
  commentDefaultInput: 'text',
  voiceApiConfig: { apiBaseUrl: '', apiKey: '', model: '' },
  voiceAutoPolish: true,
  voiceAutoStructure: true,
};

test('[持久化] 字体大小与画布背景默认标准/默认，切换后持久化并在重建时恢复', () => {
  const browser = environment();
  const store = createPreferencesStore(browser);
  const observed = [];
  const unsubscribe = store.subscribe(() => observed.push(store.getSnapshot()));

  assert.deepEqual(store.getSnapshot(), { fontSize: 'standard', canvasBg: 'default', hideDeviceNotch: true, ...defaultVoiceFields });
  assert.equal(browser.document.documentElement.dataset.inputModality, 'pointer');
  assert.equal(browser.document.documentElement.dataset.a11y, undefined);
  assert.equal(browser.document.documentElement.dataset.fontSize, 'standard');
  assert.equal(browser.document.documentElement.dataset.canvasBg, 'default');
  assert.equal(browser.document.documentElement.dataset.hideDeviceNotch, 'true');

  store.setFontSize('large');
  store.setCanvasBg('warm');
  assert.deepEqual(store.getSnapshot(), { fontSize: 'large', canvasBg: 'warm', hideDeviceNotch: true, ...defaultVoiceFields });
  assert.equal(browser.document.documentElement.dataset.fontSize, 'large');
  assert.equal(browser.document.documentElement.dataset.canvasBg, 'warm');
  assert.equal(browser.localStorage.getItem('miyoo-font-size'), 'large');
  assert.equal(browser.localStorage.getItem('miyoo-canvas-bg'), 'warm');

  const restored = createPreferencesStore(browser);
  assert.deepEqual(restored.getSnapshot(), { fontSize: 'large', canvasBg: 'warm', hideDeviceNotch: true, ...defaultVoiceFields });

  store.setFontSize('invalid');
  assert.equal(store.getSnapshot().fontSize, 'large');
  store.setCanvasBg('invalid');
  assert.equal(store.getSnapshot().canvasBg, 'warm');
  store.setFontSize('xlarge');
  assert.equal(store.getSnapshot().fontSize, 'xlarge');

  unsubscribe();
  store.setFontSize('standard');
  assert.deepEqual(observed, [
    { fontSize: 'large', canvasBg: 'default', hideDeviceNotch: true, ...defaultVoiceFields },
    { fontSize: 'large', canvasBg: 'warm', hideDeviceNotch: true, ...defaultVoiceFields },
    { fontSize: 'xlarge', canvasBg: 'warm', hideDeviceNotch: true, ...defaultVoiceFields },
  ]);
  store.setCanvasBg('default');
  assert.equal(browser.document.documentElement.dataset.canvasBg, 'default');
  assert.equal(browser.localStorage.getItem('miyoo-canvas-bg'), 'default');
});

test('存储不可用时仍可使用并在当前会话切换字体大小与画布背景', () => {
  const browser = environment();
  Object.defineProperty(browser, 'localStorage', { get() { throw new Error('存储被禁用'); } });
  const store = createPreferencesStore(browser);
  assert.deepEqual(store.getSnapshot(), { fontSize: 'standard', canvasBg: 'default', hideDeviceNotch: true, ...defaultVoiceFields });
  store.setFontSize('large');
  store.setCanvasBg('sage');
  store.setHideDeviceNotch(false);
  assert.equal(browser.document.documentElement.dataset.fontSize, 'large');
  assert.equal(browser.document.documentElement.dataset.canvasBg, 'sage');
  assert.equal(browser.document.documentElement.dataset.hideDeviceNotch, undefined);
});

test('旧存储值 charcoal 加载时平滑回退到 default', () => {
  const browser = environment();
  browser.localStorage.setItem('miyoo-canvas-bg', 'charcoal');
  const store = createPreferencesStore(browser);
  assert.equal(store.getSnapshot().canvasBg, 'default');
  assert.equal(browser.document.documentElement.dataset.canvasBg, 'default');
});

test('[持久化] 隐藏设备刘海开关默认开启，关闭后移除根节点属性并持久化，再次开启后恢复隐藏', () => {
  const browser = environment();
  const store = createPreferencesStore(browser);

  assert.equal(store.getSnapshot().hideDeviceNotch, true);
  assert.equal(browser.document.documentElement.dataset.hideDeviceNotch, 'true');

  store.setHideDeviceNotch(false);
  assert.equal(store.getSnapshot().hideDeviceNotch, false);
  assert.equal(browser.document.documentElement.dataset.hideDeviceNotch, undefined);
  assert.equal(browser.localStorage.getItem('miyoo-hide-device-notch'), 'false');

  const restored = createPreferencesStore(browser);
  assert.equal(restored.getSnapshot().hideDeviceNotch, false);
  assert.equal(browser.document.documentElement.dataset.hideDeviceNotch, undefined);

  restored.setHideDeviceNotch(true);
  assert.equal(restored.getSnapshot().hideDeviceNotch, true);
  assert.equal(browser.document.documentElement.dataset.hideDeviceNotch, 'true');
  assert.equal(browser.localStorage.getItem('miyoo-hide-device-notch'), 'true');
});

test('[持久化] 画板光效开关默认开启，关闭后写入 dataset.boardGlow=off 并持久化，非法值回退开启', () => {
  const browser = environment();
  const store = createPreferencesStore(browser);

  assert.equal(store.getSnapshot().boardGlowEnabled, true);
  assert.equal(browser.document.documentElement.dataset.boardGlow, undefined);

  store.setBoardGlowEnabled(false);
  assert.equal(store.getSnapshot().boardGlowEnabled, false);
  assert.equal(browser.document.documentElement.dataset.boardGlow, 'off');
  assert.equal(browser.localStorage.getItem('miyoo-board-glow-enabled'), 'false');

  const restored = createPreferencesStore(browser);
  assert.equal(restored.getSnapshot().boardGlowEnabled, false);
  assert.equal(browser.document.documentElement.dataset.boardGlow, 'off');

  restored.setBoardGlowEnabled(true);
  assert.equal(restored.getSnapshot().boardGlowEnabled, true);
  assert.equal(browser.document.documentElement.dataset.boardGlow, undefined);
  assert.equal(browser.localStorage.getItem('miyoo-board-glow-enabled'), 'true');

  const corrupted = environment({ 'miyoo-board-glow-enabled': 'corrupted' });
  const fallbackStore = createPreferencesStore(corrupted);
  assert.equal(fallbackStore.getSnapshot().boardGlowEnabled, true);
  assert.equal(corrupted.document.documentElement.dataset.boardGlow, undefined);
});

test('[持久化] 随行 AI 悬浮球开关默认关闭，开启后写入 dataset 与 localStorage 并可持久化恢复', () => {
  const browser = environment();
  const store = createPreferencesStore(browser);

  assert.equal(store.getSnapshot().companionPillEnabled, false);
  assert.equal(browser.document.documentElement.dataset.companionPill, undefined);

  store.setCompanionPillEnabled(true);
  assert.equal(store.getSnapshot().companionPillEnabled, true);
  assert.equal(browser.document.documentElement.dataset.companionPill, 'on');
  assert.equal(browser.localStorage.getItem('miyoo-companion-pill-enabled'), 'true');

  const restored = createPreferencesStore(browser);
  assert.equal(restored.getSnapshot().companionPillEnabled, true);
  assert.equal(browser.document.documentElement.dataset.companionPill, 'on');

  restored.setCompanionPillEnabled(false);
  assert.equal(restored.getSnapshot().companionPillEnabled, false);
  assert.equal(browser.document.documentElement.dataset.companionPill, undefined);
  assert.equal(browser.localStorage.getItem('miyoo-companion-pill-enabled'), 'false');

  const corrupted = environment({ 'miyoo-companion-pill-enabled': 'corrupted' });
  const fallbackStore = createPreferencesStore(corrupted);
  assert.equal(fallbackStore.getSnapshot().companionPillEnabled, false);
  assert.equal(corrupted.document.documentElement.dataset.companionPill, undefined);
});

test('[持久化] 工具栏位置默认 right，切换 bottom 后写入 dataset 与 localStorage，非法值忽略并可恢复', () => {
  const browser = environment();
  const store = createPreferencesStore(browser);

  assert.equal(store.getSnapshot().toolbarPosition, 'right');
  assert.equal(browser.document.documentElement.dataset.toolbarPosition, 'right');

  store.setToolbarPosition('bottom');
  assert.equal(store.getSnapshot().toolbarPosition, 'bottom');
  assert.equal(browser.document.documentElement.dataset.toolbarPosition, 'bottom');
  assert.equal(browser.localStorage.getItem('miyoo-toolbar-position'), 'bottom');

  store.setToolbarPosition('left');
  assert.equal(store.getSnapshot().toolbarPosition, 'bottom');

  const restored = createPreferencesStore(browser);
  assert.equal(restored.getSnapshot().toolbarPosition, 'bottom');
  assert.equal(browser.document.documentElement.dataset.toolbarPosition, 'bottom');

  restored.setToolbarPosition('right');
  assert.equal(restored.getSnapshot().toolbarPosition, 'right');
  assert.equal(browser.document.documentElement.dataset.toolbarPosition, 'right');
  assert.equal(browser.localStorage.getItem('miyoo-toolbar-position'), 'right');

  const corrupted = environment({ 'miyoo-toolbar-position': 'top' });
  const fallbackStore = createPreferencesStore(corrupted);
  assert.equal(fallbackStore.getSnapshot().toolbarPosition, 'right');
  assert.equal(corrupted.document.documentElement.dataset.toolbarPosition, 'right');
});

test('[持久化] 工具栏悬停放大默认开启，关闭后持久化并可恢复，非法值回退开启', () => {
  const browser = environment();
  const store = createPreferencesStore(browser);

  assert.equal(store.getSnapshot().toolbarDockMagnify, true);

  store.setToolbarDockMagnify(false);
  assert.equal(store.getSnapshot().toolbarDockMagnify, false);
  assert.equal(browser.localStorage.getItem('miyoo-toolbar-dock-magnify'), 'false');

  const restored = createPreferencesStore(browser);
  assert.equal(restored.getSnapshot().toolbarDockMagnify, false);

  restored.setToolbarDockMagnify(true);
  assert.equal(restored.getSnapshot().toolbarDockMagnify, true);
  assert.equal(browser.localStorage.getItem('miyoo-toolbar-dock-magnify'), 'true');

  const corrupted = environment({ 'miyoo-toolbar-dock-magnify': 'corrupted' });
  const fallbackStore = createPreferencesStore(corrupted);
  assert.equal(fallbackStore.getSnapshot().toolbarDockMagnify, true);
});

test('[业务] preferences：键盘模态切换 → Space/Enter/Esc 不切 keyboard，Tab 与 pointer 正确切换（#214）', () => {
  const listeners = new Map();
  const doc = {
    documentElement: { dataset: {} },
    addEventListener(type, fn) { listeners.set(type, fn); },
  };
  installInputModalityListeners(doc);
  assert.equal(doc.documentElement.dataset.inputModality, 'pointer');

  const keydown = listeners.get('keydown');
  const pointerdown = listeners.get('pointerdown');
  for (const key of [' ', 'Enter', 'Escape']) {
    keydown({ key, metaKey: false, ctrlKey: false, altKey: false, target: { tagName: 'DIV' } });
    assert.equal(doc.documentElement.dataset.inputModality, 'pointer', `按键 ${JSON.stringify(key)} 不应触发 keyboard 模态`);
  }

  keydown({ key: 'ArrowDown', metaKey: false, ctrlKey: false, altKey: false, target: { tagName: 'TEXTAREA' } });
  assert.equal(doc.documentElement.dataset.inputModality, 'pointer', '文本输入内方向键不应触发 keyboard 模态');

  keydown({ key: 'Tab', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, target: { tagName: 'DIV' } });
  assert.equal(doc.documentElement.dataset.inputModality, 'keyboard', 'Tab 显式导航应触发 keyboard 模态');

  markPointerModality(doc);
  assert.equal(doc.documentElement.dataset.inputModality, 'pointer');

  keydown({ key: 'Tab', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, target: { tagName: 'TEXTAREA' } });
  assert.equal(doc.documentElement.dataset.inputModality, 'pointer', '输入框内纯 Tab 不应触发 keyboard 模态（#216）');

  keydown({ key: 'Tab', metaKey: false, ctrlKey: false, altKey: false, shiftKey: true, target: { tagName: 'TEXTAREA' } });
  assert.equal(doc.documentElement.dataset.inputModality, 'keyboard', 'Shift+Tab 显式导航应触发 keyboard 模态');

  markPointerModality(doc);
  assert.equal(doc.documentElement.dataset.inputModality, 'pointer');

  keydown({ key: 'ArrowRight', metaKey: false, ctrlKey: false, altKey: false, target: { tagName: 'BUTTON' } });
  assert.equal(doc.documentElement.dataset.inputModality, 'pointer', '方向键不再切换为 keyboard 模态');

  pointerdown();
  assert.equal(doc.documentElement.dataset.inputModality, 'pointer');
});

test('[业务] preferences：hasPersonalVoiceApiConfig 支持 RFC1918 内网 HTTP/HTTPS（含免 Key）并拒绝非内网无 Key 地址（#299）', () => {
  assert.equal(hasPersonalVoiceApiConfig({ apiBaseUrl: 'http://192.168.97.68:8787', apiKey: '', model: '' }), true);
  assert.equal(hasPersonalVoiceApiConfig({ apiBaseUrl: 'http://172.31.0.33:8787', apiKey: '', model: '' }), true);
  assert.equal(hasPersonalVoiceApiConfig({ apiBaseUrl: 'http://10.0.0.5:8787', apiKey: 'sk-lan', model: 'qwen' }), true);
  assert.equal(hasPersonalVoiceApiConfig({ apiBaseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', model: '' }), true);
  assert.equal(hasPersonalVoiceApiConfig({ apiBaseUrl: 'http://169.254.169.254/v1', apiKey: '', model: '' }), false);
  assert.equal(hasPersonalVoiceApiConfig({ apiBaseUrl: 'http://8.8.8.8:8787', apiKey: '', model: '' }), false);
  assert.equal(hasPersonalVoiceApiConfig({ apiBaseUrl: 'http://api.example.com/v1', apiKey: '', model: '' }), false);
  assert.equal(hasPersonalVoiceApiConfig({ apiBaseUrl: 'http://192.168.01.1:8787', apiKey: '', model: '' }), false);
});

test('focus-visible：关键样式文件中的焦点环规则全部受 keyboard 模态门控（#214）', () => {
  for (const rel of [
    'src/ui/agent-presence.css',
    'src/ui/branched-menu.css',
    'src/inspector/unified-change-sheet.css',
  ]) {
    const content = readFileSync(new URL('../../' + rel, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const match of content.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = match[1].trim();
      const body = match[2];
      const outlineMatch = /(?:^|;)\s*outline\s*:\s*([^;]+)/.exec(body);
      if (!selector.includes(':focus-visible') || !outlineMatch || /^(?:none|0)\b/i.test(outlineMatch[1].trim())) continue;
      const parts = selector.split(/,(?![^(]*\))/).map(s => s.trim());
      for (const part of parts) {
        if (!part.includes(':focus-visible')) continue;
        assert.match(part, /data-input-modality="keyboard"/, `${rel} 中 ${part} 缺少 keyboard 模态门控`);
      }
    }
  }
});
