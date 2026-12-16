import { canvasBgIds } from './canvas-background.mjs';

const a11yStorageKey = 'miyoo-a11y-mode';
const fontSizeStorageKey = 'miyoo-font-size';
const canvasBgStorageKey = 'miyoo-canvas-bg';
const fontSizes = ['standard', 'large', 'xlarge'];

export function createPreferencesStore(browser) {
  const listeners = new Set();
  let a11y = false;
  let fontSize = 'standard';
  let canvasBg = 'default';

  try {
    const savedA11y = browser.localStorage.getItem(a11yStorageKey);
    if (savedA11y === 'true' || savedA11y === 'on') a11y = true;
    const savedFontSize = browser.localStorage.getItem(fontSizeStorageKey);
    if (fontSizes.includes(savedFontSize)) fontSize = savedFontSize;
    const savedCanvasBg = browser.localStorage.getItem(canvasBgStorageKey);
    if (canvasBgIds.includes(savedCanvasBg)) canvasBg = savedCanvasBg;
  } catch {
    // 存储不可用时仍可使用默认偏好。
  }

  let snapshot;
  function apply() {
    const root = browser.document.documentElement;
    if (!root.dataset.inputModality) {
      root.dataset.inputModality = 'pointer';
    }
    root.dataset.a11y = a11y ? 'true' : 'false';
    root.dataset.fontSize = fontSize;
    root.dataset.canvasBg = canvasBg;
    if (snapshot?.a11y === a11y && snapshot.fontSize === fontSize && snapshot.canvasBg === canvasBg) return;
    snapshot = { a11y, fontSize, canvasBg };
    for (const listener of listeners) listener();
  }

  apply();
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      apply();
      return () => {
        listeners.delete(listener);
      };
    },
    setA11y(next) {
      const value = Boolean(next);
      if (a11y === value) return;
      a11y = value;
      try {
        browser.localStorage.setItem(a11yStorageKey, a11y ? 'true' : 'false');
      } catch {
        // 仍然在当前会话应用选择。
      }
      apply();
    },
    setFontSize(next) {
      if (!fontSizes.includes(next) || fontSize === next) return;
      fontSize = next;
      try {
        browser.localStorage.setItem(fontSizeStorageKey, fontSize);
      } catch {
        // 仍然在当前会话应用选择。
      }
      apply();
    },
    setCanvasBg(next) {
      if (!canvasBgIds.includes(next) || canvasBg === next) return;
      canvasBg = next;
      try {
        browser.localStorage.setItem(canvasBgStorageKey, canvasBg);
      } catch {
        // 仍然在当前会话应用选择。
      }
      apply();
    },
  };
}

export const preferencesStore = typeof window === 'undefined' ? null : createPreferencesStore(window);
