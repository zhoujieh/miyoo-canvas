import { canvasBgIds } from './canvas-background.mjs';

const fontSizeStorageKey = 'miyoo-font-size';
const canvasBgStorageKey = 'miyoo-canvas-bg';
const fontSizes = ['standard', 'large', 'xlarge'];

export function createPreferencesStore(browser) {
  const listeners = new Set();
  let fontSize = 'standard';
  let canvasBg = 'default';

  try {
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
    delete root.dataset.a11y;
    root.dataset.fontSize = fontSize;
    root.dataset.canvasBg = canvasBg;
    if (snapshot?.fontSize === fontSize && snapshot.canvasBg === canvasBg) return;
    snapshot = { fontSize, canvasBg };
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
