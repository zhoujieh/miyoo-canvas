// @ts-check
import React from 'react';
import { FigmaTokenCard } from '../figma/figma-token-card';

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

export const TOOLBAR_POSITION_OPTIONS = Object.freeze([
  Object.freeze({ value: 'right', label: '右侧' }),
  Object.freeze({ value: 'bottom', label: '底部' }),
]);

/** @param {any} opts */
export function buildToolbarAppearanceSections({
  toolbarPositionControlId, toolbarPosition, toolbarDockMagnify, preferencesStore, Segmented, Switch, Glyph,
}) {
  return [
    {
      id: 'toolbar-position', categoryId: 'appearance', groupId: 'appearance-canvas', groupLabel: '画布',
      label: '工具栏位置', icon: <Glyph name="PanelRight" size={14} />,
      content: (
        <div className="global-settings-row">
          <span id={toolbarPositionControlId} className="global-settings-field-label">工具栏位置</span>
          <div className="global-settings-toolbar-position" data-testid="global-settings-toolbar-position">
            <Segmented
              label="工具栏位置"
              aria-labelledby={toolbarPositionControlId}
              shape="rounded"
              layout="intrinsic"
              options={TOOLBAR_POSITION_OPTIONS}
              value={toolbarPosition === 'bottom' ? 'bottom' : 'right'}
              onChange={(/** @type {string} */ value) => preferencesStore?.setToolbarPosition(value)}
            />
          </div>
        </div>
      ),
    },
    {
      id: 'toolbar-dock-magnify', categoryId: 'appearance', groupId: 'appearance-canvas', groupLabel: '画布',
      label: '工具栏悬停放大', icon: <Glyph name="Maximize2" size={14} />,
      content: (
        <div className="global-settings-switch-row">
          <Switch size="sm" label="工具栏悬停放大" labelPosition="start" labelSpacing="spread" width="100%"
            data-testid="global-settings-toolbar-magnify"
            value={toolbarDockMagnify !== false}
            onChange={(/** @type {boolean} */ checked) => preferencesStore?.setToolbarDockMagnify(checked)} />
        </div>
      ),
    },
  ];
}

/** @param {{ Glyph: import('react').ComponentType<any> }} opts */
export function buildFigmaImportSection({ Glyph }) {
  return {
    id: 'figma-token',
    categoryId: 'ai-voice',
    groupId: 'design-import-figma',
    groupLabel: '设计导入（Figma）',
    label: '设计导入（Figma）',
    icon: <Glyph name="FileCode2" size={14} />,
    content: (
      <div className="global-settings-block" data-testid="global-settings-figma-import">
        <FigmaTokenCard embedded />
      </div>
    ),
  };
}

export const defaultPreferencesSnapshot = Object.freeze({
  fontSize: 'standard',
  canvasBg: 'default',
  hideDeviceNotch: true,
  boardGlowEnabled: true,
  companionPillEnabled: false,
  toolbarPosition: 'right',
  toolbarDockMagnify: true,
  localVoiceEnabled: true,
  commentDefaultInput: 'text',
  voiceApiConfig: Object.freeze({ apiBaseUrl: '', apiKey: '', model: '' }),
  voiceAutoPolish: true,
  voiceAutoStructure: true,
});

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
