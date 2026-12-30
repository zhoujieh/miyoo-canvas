// @ts-check
import { canvasBgIds, resolveCanvasBgForMode } from './canvas-background.mjs';

const fontSizeStorageKey = 'miyoo-font-size';
const canvasBgStorageKey = 'miyoo-canvas-bg';
const hideDeviceNotchStorageKey = 'miyoo-hide-device-notch';
const boardGlowEnabledStorageKey = 'miyoo-board-glow-enabled';
const companionPillEnabledStorageKey = 'miyoo-companion-pill-enabled';
const localVoiceEnabledStorageKey = 'miyoo-local-voice-enabled';
const commentDefaultInputStorageKey = 'miyoo-comment-default-input';
const voiceApiConfigStorageKey = 'miyoo-voice-api-config';
const voiceAutoPolishStorageKey = 'miyoo-voice-auto-polish';
const voiceAutoStructureStorageKey = 'miyoo-voice-auto-structure';
const fontSizes = ['standard', 'large', 'xlarge'];
/** @type {Readonly<Record<string, number>>} */
export const FONT_SIZE_SCALES = Object.freeze({
  standard: 1,
  large: 1.15,
  xlarge: 1.3,
});
/** @param {string | null | undefined} fontSize */
export function resolveFontScale(fontSize) {
  return (fontSize ? FONT_SIZE_SCALES[fontSize] : undefined) ?? 1;
}
/** @type {readonly string[]} */
export const COMMENT_INPUT_MODES = Object.freeze(['text', 'voice']);
const EMPTY_VOICE_API_CONFIG = Object.freeze({ apiBaseUrl: '', apiKey: '', model: '' });

/** @param {any} raw */
export function normalizeVoiceApiConfig(raw) {
  if (!raw || typeof raw !== 'object') return { ...EMPTY_VOICE_API_CONFIG };
  return {
    apiBaseUrl: typeof raw.apiBaseUrl === 'string' ? raw.apiBaseUrl.trim() : '',
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
    model: typeof raw.model === 'string' ? raw.model.trim() : '',
  };
}

/** @param {unknown} rawHost */
function isRfc1918PrivateIpv4(rawHost) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(rawHost || '').trim());
  if (!m) return false;
  const nums = m.slice(1).map(part => (part.length > 1 && part.startsWith('0') ? -1 : Number(part)));
  if (nums.some(n => n < 0 || n > 255)) return false;
  const [a, b] = nums;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** @param {any} config */
export function hasPersonalVoiceApiConfig(config) {
  const normalized = normalizeVoiceApiConfig(config);
  if (normalized.apiKey) return true;
  if (!normalized.apiBaseUrl) return false;
  try {
    const parsed = new URL(normalized.apiBaseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const rawHost = /^https?:\/\/([^/:?#]+)/i.exec(normalized.apiBaseUrl)?.[1] ?? '';
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || (rawHost === parsed.hostname && isRfc1918PrivateIpv4(parsed.hostname));
  } catch {
    return false;
  }
}

/** @param {any} storage @param {string} key @param {boolean} fallback */
function readSavedBool(storage, key, fallback) {
  const saved = storage.getItem(key);
  return saved === 'true' || saved === 'false' ? saved === 'true' : fallback;
}

/** @param {any} browser @param {string} key @param {boolean} value */
function writeSavedBool(browser, key, value) {
  try {
    browser.localStorage.setItem(key, String(value));
  } catch {
    // 仍然在当前会话应用选择。
  }
}

/** @param {any} browser */
export function createPreferencesStore(browser) {
  /** @type {Set<() => void>} */
  const listeners = new Set();
  let fontSize = 'standard';
  let canvasBg = 'default';
  let hideDeviceNotch = true;
  let boardGlowEnabled = true;
  let companionPillEnabled = false;
  let localVoiceEnabled = true;
  let commentDefaultInput = 'text';
  let voiceApiConfig = { ...EMPTY_VOICE_API_CONFIG };
  let voiceAutoPolish = true;
  let voiceAutoStructure = true;

  try {
    const savedFontSize = browser.localStorage.getItem(fontSizeStorageKey);
    if (savedFontSize && fontSizes.includes(savedFontSize)) fontSize = savedFontSize;
    const savedCanvasBg = browser.localStorage.getItem(canvasBgStorageKey);
    if (savedCanvasBg && canvasBgIds.includes(savedCanvasBg)) canvasBg = savedCanvasBg;
    hideDeviceNotch = readSavedBool(browser.localStorage, hideDeviceNotchStorageKey, true);
    boardGlowEnabled = readSavedBool(browser.localStorage, boardGlowEnabledStorageKey, true);
    companionPillEnabled = readSavedBool(browser.localStorage, companionPillEnabledStorageKey, false);
    localVoiceEnabled = readSavedBool(browser.localStorage, localVoiceEnabledStorageKey, true);
    const savedCommentInput = browser.localStorage.getItem(commentDefaultInputStorageKey);
    if (savedCommentInput && COMMENT_INPUT_MODES.includes(savedCommentInput)) {
      commentDefaultInput = savedCommentInput;
    }
    const savedVoiceApiRaw = browser.localStorage.getItem(voiceApiConfigStorageKey);
    if (savedVoiceApiRaw) {
      voiceApiConfig = normalizeVoiceApiConfig(JSON.parse(savedVoiceApiRaw));
    }
    voiceAutoPolish = readSavedBool(browser.localStorage, voiceAutoPolishStorageKey, true);
    voiceAutoStructure = readSavedBool(browser.localStorage, voiceAutoStructureStorageKey, true);
  } catch {
    // 存储不可用或损坏时仍可使用默认偏好。
  }

  /** @type {any} */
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
    if (!boardGlowEnabled) root.dataset.boardGlow = 'off';
    else delete root.dataset.boardGlow;
    if (companionPillEnabled) root.dataset.companionPill = 'on';
    else delete root.dataset.companionPill;
    if (
      snapshot?.fontSize === fontSize
      && snapshot.canvasBg === canvasBg
      && snapshot.hideDeviceNotch === hideDeviceNotch
      && snapshot.boardGlowEnabled === boardGlowEnabled
      && snapshot.companionPillEnabled === companionPillEnabled
      && snapshot.localVoiceEnabled === localVoiceEnabled
      && snapshot.commentDefaultInput === commentDefaultInput
      && snapshot.voiceApiConfig?.apiBaseUrl === voiceApiConfig.apiBaseUrl
      && snapshot.voiceApiConfig?.apiKey === voiceApiConfig.apiKey
      && snapshot.voiceApiConfig?.model === voiceApiConfig.model
      && snapshot.voiceAutoPolish === voiceAutoPolish
      && snapshot.voiceAutoStructure === voiceAutoStructure
    ) return;
    snapshot = {
      fontSize,
      canvasBg,
      hideDeviceNotch,
      boardGlowEnabled,
      companionPillEnabled,
      localVoiceEnabled,
      commentDefaultInput,
      voiceApiConfig: { ...voiceApiConfig },
      voiceAutoPolish,
      voiceAutoStructure,
    };
    for (const listener of listeners) listener();
  }

  apply();
  return {
    getSnapshot: () => snapshot,
    /** @param {() => void} listener */
    subscribe(listener) {
      listeners.add(listener);
      apply();
      return () => {
        listeners.delete(listener);
      };
    },
    /** @param {string} next */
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
    /** @param {string} next */
    setCanvasBg(next) {
      if (!/** @type {readonly string[]} */ (canvasBgIds).includes(next)) return;
      const activeMode = browser.document?.documentElement?.dataset?.theme;
      const resolved = activeMode === 'light' || activeMode === 'dark'
        ? resolveCanvasBgForMode(next, activeMode)
        : next;
      if (canvasBg === resolved) return;
      canvasBg = resolved;
      try {
        browser.localStorage.setItem(canvasBgStorageKey, canvasBg);
      } catch {
        // 仍然在当前会话应用选择。
      }
      apply();
    },
    /** @param {string} mode */
    reconcileThemeMode(mode) {
      const resolved = resolveCanvasBgForMode(canvasBg, mode === 'dark' ? 'dark' : 'light');
      if (resolved === canvasBg) return;
      canvasBg = resolved;
      try {
        browser.localStorage.setItem(canvasBgStorageKey, canvasBg);
      } catch {
        // 仍然在当前会话应用选择。
      }
      apply();
    },
    /** @param {boolean} next */
    setHideDeviceNotch(next) {
      const value = Boolean(next);
      if (hideDeviceNotch === value) return;
      hideDeviceNotch = value;
      writeSavedBool(browser, hideDeviceNotchStorageKey, hideDeviceNotch);
      apply();
    },
    /** @param {boolean} next */
    setBoardGlowEnabled(next) {
      const value = Boolean(next);
      if (boardGlowEnabled === value) return;
      boardGlowEnabled = value;
      writeSavedBool(browser, boardGlowEnabledStorageKey, boardGlowEnabled);
      apply();
    },
    /** @param {boolean} next */
    setCompanionPillEnabled(next) {
      const value = Boolean(next);
      if (companionPillEnabled === value) return;
      companionPillEnabled = value;
      writeSavedBool(browser, companionPillEnabledStorageKey, companionPillEnabled);
      apply();
    },
    /** @param {boolean} next */
    setLocalVoiceEnabled(next) {
      const value = Boolean(next);
      if (localVoiceEnabled === value) return;
      localVoiceEnabled = value;
      writeSavedBool(browser, localVoiceEnabledStorageKey, localVoiceEnabled);
      apply();
    },
    /** @param {string} next */
    setCommentDefaultInput(next) {
      if (!COMMENT_INPUT_MODES.includes(next) || commentDefaultInput === next) return;
      commentDefaultInput = next;
      try {
        browser.localStorage.setItem(commentDefaultInputStorageKey, commentDefaultInput);
      } catch {
        // 仍然在当前会话应用选择。
      }
      apply();
    },
    /** @param {any} patch */
    setVoiceApiConfig(patch) {
      const merged = normalizeVoiceApiConfig({ ...voiceApiConfig, ...(patch ?? {}) });
      if (
        merged.apiBaseUrl === voiceApiConfig.apiBaseUrl
        && merged.apiKey === voiceApiConfig.apiKey
        && merged.model === voiceApiConfig.model
      ) return;
      voiceApiConfig = merged;
      try {
        if (!merged.apiBaseUrl && !merged.apiKey && !merged.model) {
          browser.localStorage.removeItem(voiceApiConfigStorageKey);
        } else {
          browser.localStorage.setItem(voiceApiConfigStorageKey, JSON.stringify(merged));
        }
      } catch {
        // 仍然在当前会话应用选择。
      }
      apply();
    },
    /** @param {boolean} next */
    setVoiceAutoPolish(next) {
      const value = Boolean(next);
      if (voiceAutoPolish === value) return;
      voiceAutoPolish = value;
      writeSavedBool(browser, voiceAutoPolishStorageKey, voiceAutoPolish);
      apply();
    },
    /** @param {boolean} next */
    setVoiceAutoStructure(next) {
      const value = Boolean(next);
      if (voiceAutoStructure === value) return;
      voiceAutoStructure = value;
      writeSavedBool(browser, voiceAutoStructureStorageKey, voiceAutoStructure);
      apply();
    },
  };
}

export const preferencesStore = typeof window === 'undefined' || !window.document?.documentElement
  ? null
  : createPreferencesStore(window);

export function markPointerModality(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc?.documentElement?.dataset) return;
  doc.documentElement.dataset.inputModality = 'pointer';
}

export function installInputModalityListeners(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return;
  if (!doc.documentElement.dataset.inputModality) doc.documentElement.dataset.inputModality = 'pointer';
  doc.addEventListener('pointerdown', () => { markPointerModality(doc); }, true);
  doc.addEventListener('keydown', event => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = /** @type {any} */ (event.target);
    const tag = target?.tagName;
    const isTextEntry = Boolean(tag) && (
      tag === 'TEXTAREA'
      || (tag === 'INPUT' && !['button', 'checkbox', 'radio', 'file', 'range', 'submit', 'reset', 'image'].includes(target.type))
      || Boolean(target.isContentEditable)
    );
    const isShiftTab = event.key === 'Tab' && event.shiftKey;
    if (isTextEntry && !isShiftTab) return;
    if (event.key === 'Tab') {
      doc.documentElement.dataset.inputModality = 'keyboard';
    }
  }, true);
}
