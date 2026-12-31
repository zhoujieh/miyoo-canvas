// @ts-check
import { canvasBgIds, resolveCanvasBgForMode } from './canvas-background.mjs';

const fontSizeStorageKey = 'miyoo-font-size';
const canvasBgStorageKey = 'miyoo-canvas-bg';
const hideDeviceNotchStorageKey = 'miyoo-hide-device-notch';
const boardGlowEnabledStorageKey = 'miyoo-board-glow-enabled';
const companionPillEnabledStorageKey = 'miyoo-companion-pill-enabled';
const toolbarPositionStorageKey = 'miyoo-toolbar-position';
const toolbarDockMagnifyStorageKey = 'miyoo-toolbar-dock-magnify';
const localVoiceEnabledStorageKey = 'miyoo-local-voice-enabled';
const commentDefaultInputStorageKey = 'miyoo-comment-default-input';
const voiceApiConfigStorageKey = 'miyoo-voice-api-config';
const voiceAutoPolishStorageKey = 'miyoo-voice-auto-polish';
const voiceAutoStructureStorageKey = 'miyoo-voice-auto-structure';
const fontSizes = ['standard', 'large', 'xlarge'];
/** @type {readonly string[]} */
export const TOOLBAR_POSITIONS = Object.freeze(['right', 'bottom']);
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

/** @param {any} browser @param {string} key @param {string} value */
function writeSavedString(browser, key, value) {
  try {
    browser.localStorage.setItem(key, value);
  } catch {
    // 仍然在当前会话应用选择。
  }
}

/** @param {any} storage */
function readInitialPreferences(storage) {
  const state = {
    fontSize: 'standard',
    canvasBg: 'default',
    hideDeviceNotch: true,
    boardGlowEnabled: true,
    companionPillEnabled: false,
    toolbarPosition: 'right',
    toolbarDockMagnify: true,
    localVoiceEnabled: true,
    commentDefaultInput: 'text',
    voiceApiConfig: { ...EMPTY_VOICE_API_CONFIG },
    voiceAutoPolish: true,
    voiceAutoStructure: true,
  };
  try {
    const savedFontSize = storage.getItem(fontSizeStorageKey);
    if (savedFontSize && fontSizes.includes(savedFontSize)) state.fontSize = savedFontSize;
    const savedCanvasBg = storage.getItem(canvasBgStorageKey);
    if (savedCanvasBg && canvasBgIds.includes(savedCanvasBg)) state.canvasBg = savedCanvasBg;
    state.hideDeviceNotch = readSavedBool(storage, hideDeviceNotchStorageKey, true);
    state.boardGlowEnabled = readSavedBool(storage, boardGlowEnabledStorageKey, true);
    state.companionPillEnabled = readSavedBool(storage, companionPillEnabledStorageKey, false);
    const savedToolbarPosition = storage.getItem(toolbarPositionStorageKey);
    if (savedToolbarPosition && TOOLBAR_POSITIONS.includes(savedToolbarPosition)) {
      state.toolbarPosition = savedToolbarPosition;
    }
    state.toolbarDockMagnify = readSavedBool(storage, toolbarDockMagnifyStorageKey, true);
    state.localVoiceEnabled = readSavedBool(storage, localVoiceEnabledStorageKey, true);
    const savedCommentInput = storage.getItem(commentDefaultInputStorageKey);
    if (savedCommentInput && COMMENT_INPUT_MODES.includes(savedCommentInput)) {
      state.commentDefaultInput = savedCommentInput;
    }
    const savedVoiceApiRaw = storage.getItem(voiceApiConfigStorageKey);
    if (savedVoiceApiRaw) state.voiceApiConfig = normalizeVoiceApiConfig(JSON.parse(savedVoiceApiRaw));
    state.voiceAutoPolish = readSavedBool(storage, voiceAutoPolishStorageKey, true);
    state.voiceAutoStructure = readSavedBool(storage, voiceAutoStructureStorageKey, true);
  } catch {
    // 存储不可用或损坏时仍可使用默认偏好。
  }
  return state;
}

/** @param {any} browser */
export function createPreferencesStore(browser) {
  /** @type {Set<() => void>} */
  const listeners = new Set();
  const state = readInitialPreferences(
    (() => { try { return browser.localStorage; } catch { return null; } })(),
  );
  /** @type {any} */
  let snapshot;
  function apply() {
    const root = browser.document.documentElement;
    if (!root.dataset.inputModality) root.dataset.inputModality = 'pointer';
    delete root.dataset.a11y;
    root.dataset.fontSize = state.fontSize;
    root.dataset.canvasBg = state.canvasBg;
    if (state.hideDeviceNotch) root.dataset.hideDeviceNotch = 'true';
    else delete root.dataset.hideDeviceNotch;
    if (!state.boardGlowEnabled) root.dataset.boardGlow = 'off';
    else delete root.dataset.boardGlow;
    if (state.companionPillEnabled) root.dataset.companionPill = 'on';
    else delete root.dataset.companionPill;
    root.dataset.toolbarPosition = state.toolbarPosition;
    if (
      snapshot?.fontSize === state.fontSize
      && snapshot.canvasBg === state.canvasBg
      && snapshot.hideDeviceNotch === state.hideDeviceNotch
      && snapshot.boardGlowEnabled === state.boardGlowEnabled
      && snapshot.companionPillEnabled === state.companionPillEnabled
      && snapshot.toolbarPosition === state.toolbarPosition
      && snapshot.toolbarDockMagnify === state.toolbarDockMagnify
      && snapshot.localVoiceEnabled === state.localVoiceEnabled
      && snapshot.commentDefaultInput === state.commentDefaultInput
      && snapshot.voiceApiConfig?.apiBaseUrl === state.voiceApiConfig.apiBaseUrl
      && snapshot.voiceApiConfig?.apiKey === state.voiceApiConfig.apiKey
      && snapshot.voiceApiConfig?.model === state.voiceApiConfig.model
      && snapshot.voiceAutoPolish === state.voiceAutoPolish
      && snapshot.voiceAutoStructure === state.voiceAutoStructure
    ) return;
    snapshot = { ...state, voiceApiConfig: { ...state.voiceApiConfig } };
    for (const listener of listeners) listener();
  }

  /** @param {'hideDeviceNotch' | 'boardGlowEnabled' | 'companionPillEnabled' | 'toolbarDockMagnify' | 'localVoiceEnabled' | 'voiceAutoPolish' | 'voiceAutoStructure'} field @param {string} key @param {boolean} next */
  function setBool(field, key, next) {
    const value = Boolean(next);
    if (state[field] === value) return;
    state[field] = value;
    writeSavedBool(browser, key, value);
    apply();
  }

  apply();
  return {
    getSnapshot: () => snapshot,
    /** @param {() => void} listener */
    subscribe(listener) {
      listeners.add(listener);
      apply();
      return () => { listeners.delete(listener); };
    },
    /** @param {string} next */
    setFontSize(next) {
      if (!fontSizes.includes(next) || state.fontSize === next) return;
      state.fontSize = next;
      writeSavedString(browser, fontSizeStorageKey, next);
      apply();
    },
    /** @param {string} next */
    setCanvasBg(next) {
      if (!/** @type {readonly string[]} */ (canvasBgIds).includes(next)) return;
      const activeMode = browser.document?.documentElement?.dataset?.theme;
      const resolved = activeMode === 'light' || activeMode === 'dark' ? resolveCanvasBgForMode(next, activeMode) : next;
      if (state.canvasBg === resolved) return;
      state.canvasBg = resolved;
      writeSavedString(browser, canvasBgStorageKey, resolved);
      apply();
    },
    /** @param {string} mode */
    reconcileThemeMode(mode) {
      const resolved = resolveCanvasBgForMode(state.canvasBg, mode === 'dark' ? 'dark' : 'light');
      if (resolved === state.canvasBg) return;
      state.canvasBg = resolved;
      writeSavedString(browser, canvasBgStorageKey, resolved);
      apply();
    },
    /** @param {boolean} next */
    setHideDeviceNotch: next => setBool('hideDeviceNotch', hideDeviceNotchStorageKey, next),
    /** @param {boolean} next */
    setBoardGlowEnabled: next => setBool('boardGlowEnabled', boardGlowEnabledStorageKey, next),
    /** @param {boolean} next */
    setCompanionPillEnabled: next => setBool('companionPillEnabled', companionPillEnabledStorageKey, next),
    /** @param {string} next */
    setToolbarPosition(next) {
      if (!TOOLBAR_POSITIONS.includes(next) || state.toolbarPosition === next) return;
      state.toolbarPosition = next;
      writeSavedString(browser, toolbarPositionStorageKey, next);
      apply();
    },
    /** @param {boolean} next */
    setToolbarDockMagnify: next => setBool('toolbarDockMagnify', toolbarDockMagnifyStorageKey, next),
    /** @param {boolean} next */
    setLocalVoiceEnabled: next => setBool('localVoiceEnabled', localVoiceEnabledStorageKey, next),
    /** @param {string} next */
    setCommentDefaultInput(next) {
      if (!COMMENT_INPUT_MODES.includes(next) || state.commentDefaultInput === next) return;
      state.commentDefaultInput = next;
      writeSavedString(browser, commentDefaultInputStorageKey, next);
      apply();
    },
    /** @param {any} patch */
    setVoiceApiConfig(patch) {
      const merged = normalizeVoiceApiConfig({ ...state.voiceApiConfig, ...(patch ?? {}) });
      if (
        merged.apiBaseUrl === state.voiceApiConfig.apiBaseUrl
        && merged.apiKey === state.voiceApiConfig.apiKey
        && merged.model === state.voiceApiConfig.model
      ) return;
      state.voiceApiConfig = merged;
      try {
        if (!merged.apiBaseUrl && !merged.apiKey && !merged.model) browser.localStorage.removeItem(voiceApiConfigStorageKey);
        else browser.localStorage.setItem(voiceApiConfigStorageKey, JSON.stringify(merged));
      } catch {
        // 仍然在当前会话应用选择。
      }
      apply();
    },
    /** @param {boolean} next */
    setVoiceAutoPolish: next => setBool('voiceAutoPolish', voiceAutoPolishStorageKey, next),
    /** @param {boolean} next */
    setVoiceAutoStructure: next => setBool('voiceAutoStructure', voiceAutoStructureStorageKey, next),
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
