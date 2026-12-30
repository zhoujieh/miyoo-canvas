// @ts-check
import React from 'react';

export const SETTINGS_CATEGORIES = Object.freeze([
  Object.freeze({ id: 'appearance', label: '外观与画布', icon: 'SlidersHorizontal' }),
  Object.freeze({ id: 'ai-voice', label: 'AI 与语音', icon: 'Sparkles' }),
  Object.freeze({ id: 'shortcuts', label: '快捷键', icon: 'CircleHelp' }),
  Object.freeze({ id: 'profile', label: '个人资料', icon: 'User' }),
]);

export const THEME_OPTIONS = Object.freeze([
  Object.freeze({ value: 'system', label: '跟随系统' }),
  Object.freeze({ value: 'light', label: '浅色' }),
  Object.freeze({ value: 'dark', label: '深色' }),
]);

export const FONT_SIZE_OPTIONS = Object.freeze([
  Object.freeze({ value: 'standard', label: '标准' }),
  Object.freeze({ value: 'large', label: '大号' }),
  Object.freeze({ value: 'xlarge', label: '超大' }),
]);

const ONLINE_BOT_STATUSES = new Set(['available', 'online', 'ready', 'active', 'idle', 'busy', 'working']);

/** @param {any[]} [bots] */
export function filterOnlineBots(bots = []) {
  return Array.isArray(bots) ? bots.filter(bot => ONLINE_BOT_STATUSES.has(bot?.status)) : [];
}

/** @param {{ mode: string }} props */
export function ThemePreviewGraphic({ mode }) {
  if (mode === 'system') {
    return (
      <span className="global-settings-theme-preview global-settings-theme-preview--system" data-theme-preview="system" aria-hidden="true">
        <span className="global-settings-theme-half global-settings-theme-half--light">
          <span className="global-settings-theme-half-canvas"><span className="global-settings-theme-board" /></span>
        </span>
        <span className="global-settings-theme-half global-settings-theme-half--dark">
          <span className="global-settings-theme-half-canvas"><span className="global-settings-theme-board" /></span>
        </span>
      </span>
    );
  }
  return (
    <span className={`global-settings-theme-preview global-settings-theme-preview--${mode}`} data-theme-preview={mode} aria-hidden="true">
      <span className={`global-settings-theme-scene global-settings-theme-scene--${mode}`}>
        <span className="global-settings-theme-rail">
          <span className="global-settings-theme-rail-dot" />
          <span className="global-settings-theme-rail-line" />
          <span className="global-settings-theme-rail-line global-settings-theme-rail-line--short" />
        </span>
        <span className="global-settings-theme-canvas">
          <span className="global-settings-theme-board" />
          <span className="global-settings-theme-board global-settings-theme-board--secondary" />
        </span>
      </span>
    </span>
  );
}
