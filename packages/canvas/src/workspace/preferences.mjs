import { canvasBgIds } from './canvas-background.mjs';

const fontSizeStorageKey = 'miyoo-font-size';
const canvasBgStorageKey = 'miyoo-canvas-bg';
const hideDeviceNotchStorageKey = 'miyoo-hide-device-notch';
const fontSizes = ['standard', 'large', 'xlarge'];

export function createPreferencesStore(browser) {
  const listeners = new Set();
  let fontSize = 'standard';
  let canvasBg = 'default';
  let hideDeviceNotch = false;

  try {
    const savedFontSize = browser.localStorage.getItem(fontSizeStorageKey);
    if (fontSizes.includes(savedFontSize)) fontSize = savedFontSize;
    const savedCanvasBg = browser.localStorage.getItem(canvasBgStorageKey);
    if (canvasBgIds.includes(savedCanvasBg)) canvasBg = savedCanvasBg;
    const savedHideDeviceNotch = browser.localStorage.getItem(hideDeviceNotchStorageKey);
    if (savedHideDeviceNotch === 'true' || savedHideDeviceNotch === 'false') {
      hideDeviceNotch = savedHideDeviceNotch === 'true';
    }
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
    if (hideDeviceNotch) root.dataset.hideDeviceNotch = 'true';
    else delete root.dataset.hideDeviceNotch;
    if (snapshot?.fontSize === fontSize && snapshot.canvasBg === canvasBg && snapshot.hideDeviceNotch === hideDeviceNotch) return;
    snapshot = { fontSize, canvasBg, hideDeviceNotch };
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
    setHideDeviceNotch(next) {
      const value = Boolean(next);
      if (hideDeviceNotch === value) return;
      hideDeviceNotch = value;
      try {
        browser.localStorage.setItem(hideDeviceNotchStorageKey, String(hideDeviceNotch));
      } catch {
        // 仍然在当前会话应用选择。
      }
      apply();
    },
  };
}

export const preferencesStore = typeof window === 'undefined' ? null : createPreferencesStore(window);
