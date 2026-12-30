// @ts-check
import React, { memo, useCallback, useEffect, useId, useImperativeHandle, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { disposeQuietly } from '@miyoo/schema/errors';
import { Glyph as RawGlyph } from '../ui/icons';
import {
  Button as RawButton, HStack, IconButton as RawIconButton, StatusDot as RawStatusDot, Switch as RawSwitch, Text as RawText, TextInput as RawTextInput, VStack, canvasTheme,
} from '../ui/controls';
import { SelectableRow as RawSelectableRow, SettingsGroup as RawBaseSettingsGroup, SettingsSheet as RawSettingsSheet } from '../ui';
import { useEscapeDismiss } from '../ui/use-overlay-dismiss';
import { SettingsCategoryStage as RawSettingsCategoryStage } from '../ui/motion';
import { ReviewAuthorEditor as RawReviewAuthorEditor, ReviewAvatar as RawReviewAvatar } from '../review/review-author-popover';
import { normalizeAuthorName } from '../review/review-author.mjs';
import { ShortcutRowList as RawShortcutRowList, composingEvent, detectMacPlatform, resolvePlatformShortcutGroups } from '../review/review-tools';
import { INITIAL_BROWSER_STT_STATUS, browserSttStore, describeBrowserSttStatus } from '../review/voice-browser-stt.mjs';
import { projectUrl, withPageTokenHeaders } from '../canvas/project-path.mjs';
import { getCanvasBgPresetsForMode, resolveCanvasBgForMode } from './canvas-background.mjs';
import { filterShortcutGroups } from './capabilities.mjs';
import { preferencesStore } from './preferences.mjs';
import { themeStore } from './theme.mjs';
import { useGlobalSettingsRuntime } from './global-settings-runtime.mjs';

/** @param {any} c @returns {import('react').ComponentType<any>} */
const asComp = c => c;
const [Glyph, Button, IconButton, StatusDot, Switch, Text, TextInput, SelectableRow, BaseSettingsGroup, SettingsSheet, SettingsCategoryStage, ReviewAuthorEditor, ReviewAvatar, ShortcutRowList] = [
  RawGlyph, RawButton, RawIconButton, RawStatusDot, RawSwitch, RawText, RawTextInput, RawSelectableRow, RawBaseSettingsGroup, RawSettingsSheet, RawSettingsCategoryStage, RawReviewAuthorEditor, RawReviewAvatar, RawShortcutRowList,
].map(asComp);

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

const defaultPreferencesSnapshot = {
  fontSize: 'standard',
  canvasBg: 'default',
  hideDeviceNotch: true,
  boardGlowEnabled: true,
  companionPillEnabled: false,
  localVoiceEnabled: true,
  commentDefaultInput: 'text',
  voiceApiConfig: { apiBaseUrl: '', apiKey: '', model: '' },
  voiceAutoPolish: true,
  voiceAutoStructure: true,
};
const defaultThemeSnapshot = { preference: 'system', mode: 'light' };
const ONLINE_BOT_STATUSES = new Set(['available', 'online', 'ready', 'active', 'idle', 'busy', 'working']);

/** @param {any[]} [bots] */
export function filterOnlineBots(bots = []) {
  return Array.isArray(bots) ? bots.filter(bot => ONLINE_BOT_STATUSES.has(bot?.status)) : [];
}

/**
 * 全局设置唯一分组容器原语：直接复用底座 SettingsGroup，4 个 Tab 共享同一标题字阶与实底无框卡片节奏。
 * @param {{ title?: string, groupId?: string, compact?: boolean, testId?: string, children: any }} props
 */
export function SettingsGroup({ title, groupId, compact = false, testId, children }) {
  return (
    <div className="global-settings-group-wrap" data-group-id={groupId} data-testid={testId}>
      <BaseSettingsGroup
        title={title}
        className={compact ? 'global-settings-group global-settings-group--compact' : 'global-settings-group'}
      >
        {children}
      </BaseSettingsGroup>
    </div>
  );
}

const getServerPreferencesSnapshot = () => defaultPreferencesSnapshot;
/** @param {() => void} listener */
const subscribePreferences = listener => (preferencesStore ? preferencesStore.subscribe(listener) : () => {});
const getPreferencesSnapshot = () => (preferencesStore ? preferencesStore.getSnapshot() : defaultPreferencesSnapshot);
const getServerThemeSnapshot = () => defaultThemeSnapshot;
/** @param {() => void} listener */
const subscribeTheme = listener => (themeStore ? themeStore.subscribe(listener) : () => {});
const getThemeSnapshot = () => (themeStore ? themeStore.getSnapshot() : defaultThemeSnapshot);
/** @param {() => void} listener */
const subscribeBrowserStt = listener => browserSttStore.subscribe(listener);
const getBrowserSttSnapshot = () => /** @type {any} */ (browserSttStore.getSnapshot());
const getServerBrowserSttSnapshot = () => /** @type {any} */ (INITIAL_BROWSER_STT_STATUS);

function prewarmLocalVoiceSilently() {
  if (typeof globalThis.fetch !== 'function') return;
  const headers = withPageTokenHeaders({ 'Content-Type': 'application/json' });
  for (const subpath of ['/api/voice/stream/prepare', '/api/voice/polish/prepare']) {
    void disposeQuietly(globalThis.fetch(projectUrl(subpath), { method: 'POST', headers, body: '{}' }));
  }
}

/** @param {{ mode: string }} props */
function ThemePreviewGraphic({ mode }) {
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

/**
 * @param {{
 *   serverMode?: string,
 *   voiceSummarizeEnabled?: boolean,
 *   browserStt?: any,
 *   onSelectVoiceMode?: (() => void) | null,
 *   voiceRuntimeUnsupported?: boolean,
 *   themeModeOverride?: string | null,
 * }} [options]
 */
export function useGlobalSettingsSections({
  serverMode = 'local',
  voiceSummarizeEnabled = false,
  browserStt = null,
  onSelectVoiceMode = null,
  voiceRuntimeUnsupported = false,
  themeModeOverride = null,
} = {}) {
  const themeControlId = useId();
  const fontSizeControlId = useId();
  const canvasBgControlId = useId();
  const preferences = useSyncExternalStore(subscribePreferences, getPreferencesSnapshot, getServerPreferencesSnapshot);
  const theme = useSyncExternalStore(subscribeTheme, getThemeSnapshot, getServerThemeSnapshot);
  const browserSttStatus = useSyncExternalStore(subscribeBrowserStt, getBrowserSttSnapshot, getServerBrowserSttSnapshot);
  const [sttActionBusy, setSttActionBusy] = useState(false);
  const isPublicReview = serverMode === 'public-review';
  const effectiveThemeMode = themeModeOverride === 'dark' || themeModeOverride === 'light'
    ? themeModeOverride
    : (theme.mode === 'dark' ? 'dark' : 'light');

  useEffect(() => {
    preferencesStore?.reconcileThemeMode?.(effectiveThemeMode);
  }, [effectiveThemeMode]);

  useEffect(() => {
    if (isPublicReview) {
      browserSttStore.hydrate({ enabled: false });
      return;
    }
    if (browserStt && typeof browserStt === 'object') browserSttStore.hydrate(browserStt);
  }, [isPublicReview, browserStt]);

  const showCommentInputMode = !isPublicReview || Boolean(voiceSummarizeEnabled);
  const voiceApi = preferences.voiceApiConfig ?? defaultPreferencesSnapshot.voiceApiConfig;
  const browserSttUi = useMemo(() => describeBrowserSttStatus(browserSttStatus), [browserSttStatus]);
  const showLegacyBrowserStt = browserSttStatus.enabled && voiceRuntimeUnsupported;
  const canvasBgPresets = useMemo(() => getCanvasBgPresetsForMode(effectiveThemeMode), [effectiveThemeMode]);
  const activeCanvasBg = resolveCanvasBgForMode(preferences.canvasBg ?? 'default', effectiveThemeMode);

  return useMemo(() => {
    const list = [
      {
        id: 'theme', categoryId: 'appearance', groupId: 'appearance-display', groupLabel: '外观',
        label: '界面主题', icon: <Glyph name="Sun" size={14} />,
        content: (
          <div className="global-settings-row">
            <span id={themeControlId} className="global-settings-field-label">界面主题</span>
            <div role="radiogroup" aria-labelledby={themeControlId} className="global-settings-graphic-grid" data-testid="global-settings-theme">
              {THEME_OPTIONS.map(option => {
                const selected = (theme.preference ?? 'system') === option.value;
                return (
                  <button key={option.value} type="button" role="radio" aria-checked={selected}
                    aria-label={option.label} title={option.label}
                    data-selected={selected ? 'true' : undefined} data-theme-option={option.value}
                    className="global-settings-graphic-option global-settings-theme-option"
                    onClick={() => themeStore?.setPreference(option.value)}>
                    <ThemePreviewGraphic mode={option.value} />
                  </button>
                );
              })}
            </div>
          </div>
        ),
      },
      {
        id: 'font-size', categoryId: 'appearance', groupId: 'appearance-display', groupLabel: '外观',
        label: '字体大小', icon: <Glyph name="Type" size={14} />,
        content: (
          <div className="global-settings-row">
            <span id={fontSizeControlId} className="global-settings-field-label">字体大小</span>
            <div role="radiogroup" aria-labelledby={fontSizeControlId} className="global-settings-graphic-grid" data-testid="global-settings-font-size">
              {FONT_SIZE_OPTIONS.map(option => {
                const selected = (preferences.fontSize ?? 'standard') === option.value;
                return (
                  <button key={option.value} type="button" role="radio" aria-checked={selected}
                    aria-label={option.label} title={option.label}
                    data-selected={selected ? 'true' : undefined} data-font-size-option={option.value}
                    className="global-settings-graphic-option global-settings-font-option"
                    onClick={() => preferencesStore?.setFontSize(option.value)}>
                    <span className={`global-settings-font-sample global-settings-font-sample--${option.value}`} aria-hidden="true">Aa</span>
                  </button>
                );
              })}
            </div>
          </div>
        ),
      },
      {
        id: 'canvas-bg', categoryId: 'appearance', groupId: 'appearance-canvas', groupLabel: '画布',
        label: '画布背景', icon: <Glyph name="Palette" size={14} />,
        content: (
          <div className="global-settings-row">
            <span id={canvasBgControlId} className="global-settings-field-label">背景</span>
            <div role="radiogroup" aria-labelledby={canvasBgControlId} className="global-settings-bg-row" data-testid="global-settings-canvas-bg">
              {canvasBgPresets.map(preset => {
                const selected = activeCanvasBg === preset.id;
                return (
                  <button key={preset.id} type="button" role="radio" aria-checked={selected}
                    aria-label={preset.label} title={preset.label}
                    data-selected={selected ? 'true' : undefined} data-bg={preset.id}
                    data-canvas-bg-swatch={preset.id}
                    className="global-settings-graphic-option global-settings-bg-option"
                    onClick={() => preferencesStore?.setCanvasBg(preset.id)} />
                );
              })}
            </div>
          </div>
        ),
      },
      {
        id: 'hide-device-notch', categoryId: 'appearance', groupId: 'appearance-canvas', groupLabel: '画布',
        label: '隐藏设备刘海', icon: <Glyph name="Smartphone" size={14} />,
        content: (
          <div className="global-settings-switch-row">
            <Switch size="sm" label="隐藏设备刘海" labelPosition="start" labelSpacing="spread" width="100%"
              data-testid="global-settings-hide-device-notch"
              value={preferences.hideDeviceNotch !== false}
              onChange={(/** @type {boolean} */ checked) => preferencesStore?.setHideDeviceNotch(checked)} />
          </div>
        ),
      },
      {
        id: 'board-glow', categoryId: 'appearance', groupId: 'appearance-canvas', groupLabel: '画布',
        label: '画板光效', icon: <Glyph name="Sparkles" size={14} />,
        content: (
          <div className="global-settings-switch-row">
            <Switch size="sm" label="画板光效" labelPosition="start" labelSpacing="spread" width="100%"
              data-testid="global-settings-board-glow"
              value={preferences.boardGlowEnabled !== false}
              onChange={(/** @type {boolean} */ checked) => preferencesStore?.setBoardGlowEnabled(checked)} />
          </div>
        ),
      },
      {
        id: 'companion-pill', categoryId: 'appearance', groupId: 'appearance-canvas', groupLabel: '画布',
        label: '随行 AI 悬浮球', icon: <Glyph name="Sparkles" size={14} />,
        content: (
          <div className="global-settings-switch-row">
            <Switch size="sm" label="随行 AI 悬浮球" labelPosition="start" labelSpacing="spread" width="100%"
              data-testid="global-settings-companion-pill"
              value={Boolean(preferences.companionPillEnabled)}
              onChange={(/** @type {boolean} */ checked) => preferencesStore?.setCompanionPillEnabled(checked)} />
          </div>
        ),
      },
    ];

    if (showCommentInputMode) {
      list.push(/** @type {any} */ ({
        id: 'comment-default-input',
        categoryId: 'ai-voice',
        groupId: 'ai-voice-input',
        groupLabel: '语音输入',
        groupCompact: true,
        label: '默认使用语音评论',
        icon: <Glyph name="Mic" size={14} />,
        content: (
          <div className="global-settings-switch-row">
            <Switch size="sm" label="默认使用语音评论" labelPosition="start" labelSpacing="spread" width="100%"
              data-testid="global-settings-comment-input"
              value={(preferences.commentDefaultInput ?? 'text') === 'voice'}
              onChange={(/** @type {boolean} */ checked) => {
                preferencesStore?.setCommentDefaultInput(checked ? 'voice' : 'text');
                if (checked && !isPublicReview && preferences.localVoiceEnabled !== false) {
                  if (typeof onSelectVoiceMode === 'function') onSelectVoiceMode();
                  else prewarmLocalVoiceSilently();
                }
              }} />
          </div>
        ),
      }));
    }

    if (!isPublicReview) {
      list.push(/** @type {any} */ ({
        id: 'voice-polish-toggles',
        categoryId: 'ai-voice',
        groupId: 'ai-voice-input',
        groupLabel: '语音输入',
        groupCompact: true,
        label: '语音转写整理',
        icon: <Glyph name="Sparkles" size={14} />,
        content: (
          <div className="global-settings-switch-stack" data-testid="global-settings-voice-toggles">
            <div className="global-settings-switch-row">
              <Switch size="sm" label="自动顺句润色" labelPosition="start" labelSpacing="spread" width="100%"
                data-testid="global-settings-voice-auto-polish"
                value={preferences.voiceAutoPolish !== false}
                onChange={(/** @type {boolean} */ checked) => preferencesStore?.setVoiceAutoPolish(checked)} />
            </div>
            <div className="global-settings-switch-row">
              <Switch size="sm" label="语音后自动整理修改单" labelPosition="start" labelSpacing="spread" width="100%"
                data-testid="global-settings-voice-auto-structure"
                value={preferences.voiceAutoStructure !== false}
                onChange={(/** @type {boolean} */ checked) => preferencesStore?.setVoiceAutoStructure(checked)} />
            </div>
          </div>
        ),
      }));

      list.push(/** @type {any} */ ({
        id: 'voice-api-config',
        categoryId: 'ai-voice',
        groupId: 'ai-voice-api',
        groupLabel: '个人语音 API',
        label: '个人语音 API',
        icon: <Glyph name="Settings" size={14} />,
        content: (
          <div className="global-settings-block" data-testid="global-settings-voice-api">
            <div className="global-settings-fields-stack">
              <div className="global-settings-row">
                <span className="global-settings-field-label">API 地址</span>
                <TextInput size="lg" width="100%" label="API 地址" isLabelHidden placeholder="留空沿用服务端默认"
                  value={voiceApi.apiBaseUrl} autoComplete="off"
                  onChange={(/** @type {string} */ value) => preferencesStore?.setVoiceApiConfig({ apiBaseUrl: value })} />
              </div>
              <div className="global-settings-row">
                <span className="global-settings-field-label">API Key</span>
                <TextInput size="lg" width="100%" type="password" label="API Key" isLabelHidden placeholder="仅存本机浏览器"
                  value={voiceApi.apiKey} autoComplete="off"
                  onChange={(/** @type {string} */ value) => preferencesStore?.setVoiceApiConfig({ apiKey: value })} />
              </div>
              <div className="global-settings-row">
                <span className="global-settings-field-label">模型名</span>
                <TextInput size="lg" width="100%" label="模型名" isLabelHidden placeholder="gemini-2.5-flash"
                  value={voiceApi.model} autoComplete="off"
                  onChange={(/** @type {string} */ value) => preferencesStore?.setVoiceApiConfig({ model: value })} />
              </div>
            </div>
            {showLegacyBrowserStt && (
              <HStack align="center" justify="between" width="100%" gap={1} className="global-settings-legacy-stt" data-testid="global-settings-browser-stt">
                <VStack gap={0} className="global-settings-runtime-text">
                  <Text size="sm" weight="medium">离线高清语音模型</Text>
                  <Text type="caption" color={browserSttStatus.state === 'error' ? 'danger' : 'secondary'} data-testid="global-settings-browser-stt-status">
                    {browserSttUi.detail}
                  </Text>
                </VStack>
                <Button size="sm" variant="secondary" isDisabled={sttActionBusy} data-testid="global-settings-browser-stt-action"
                  onClick={() => {
                    if (sttActionBusy) return;
                    setSttActionBusy(true);
                    const run = browserSttUi.actionKind === 'cancel' ? browserSttStore.cancel()
                      : browserSttUi.actionKind === 'clear' ? browserSttStore.clear() : browserSttStore.download();
                    void Promise.resolve(disposeQuietly(run)).finally(() => setSttActionBusy(false));
                  }}>
                  {browserSttUi.actionLabel}
                </Button>
              </HStack>
            )}
          </div>
        ),
      }));
    }

    return list;
  }, [
    theme.preference, preferences.fontSize, activeCanvasBg, canvasBgPresets, preferences.hideDeviceNotch, preferences.boardGlowEnabled, preferences.companionPillEnabled,
    preferences.localVoiceEnabled, preferences.commentDefaultInput, preferences.voiceAutoPolish, preferences.voiceAutoStructure,
    themeControlId, fontSizeControlId, canvasBgControlId,
    showCommentInputMode, isPublicReview, voiceApi, onSelectVoiceMode,
    showLegacyBrowserStt, browserSttStatus.state, browserSttUi, sttActionBusy,
  ]);
}

/** @param {{ bot: any, failed: boolean, onError: () => void }} props */
function BotAvatar({ bot, failed, onError }) {
  if (bot?.avatarUrl && !failed) {
    return <img src={bot.avatarUrl} alt="" width={24} height={24} className="global-settings-bot-avatar" onError={onError} />;
  }
  return (
    <span className="global-settings-bot-avatar global-settings-bot-avatar--fallback" aria-hidden="true">
      <Glyph name="Sparkles" size={14} />
    </span>
  );
}

/** @param {any[]} items */
function groupCategoryItems(items) {
  /** @type {any[]} */
  const groups = [];
  const indexById = new Map();
  for (const item of items) {
    const key = item.groupId || '__default__';
    let entry = indexById.get(key);
    if (!entry) {
      entry = { id: key, label: item.groupLabel || '', compact: Boolean(item.groupCompact), items: [] };
      indexById.set(key, entry);
      groups.push(entry);
    } else if (item.groupCompact) {
      entry.compact = true;
    }
    entry.items.push(item);
  }
  return groups;
}

/** @param {any} props */
export function GlobalSettingsDrawerBody({
  drawerId, open, onExited, onClose, triggerLabel,
  profile, onChangeName, onSelectPreset, onUploadFile, onResetAvatar,
  sections, disabled, serverMode, capabilities,
  voiceSummarizeEnabled, browserStt,
  appVersion, agentLaunch, projectId, storage,
  initialCategory = SETTINGS_CATEGORIES[0].id,
  categoryRequest = null,
  anchorRef = null,
}) {
  const [error, setError] = useState('');
  const [activeCategory, setActiveCategory] = useState(initialCategory);
  const [failedAvatars, setFailedAvatars] = useState(() => /** @type {Set<string>} */ (new Set()));
  /** @type {import('react').MutableRefObject<HTMLElement | null>} */
  const localVoiceInputRef = useRef(null);
  /** @type {import('react').MutableRefObject<HTMLDivElement | null>} */
  const tabpanelRef = useRef(null);
  const isPublicReview = serverMode === 'public-review';
  const theme = useSyncExternalStore(subscribeTheme, getThemeSnapshot, getServerThemeSnapshot);
  const themeMode = theme.mode === 'dark' ? 'dark' : 'light';

  useEffect(() => {
    const stage = tabpanelRef.current?.closest?.('.ui-settings-sheet-stage');
    if (stage) stage.scrollTop = 0;
  }, [activeCategory]);

  useEffect(() => {
    if (categoryRequest?.categoryId) setActiveCategory(categoryRequest.categoryId);
  }, [categoryRequest]);

  const {
    bots: runtimeBots,
    activeBotId,
    voiceSummary,
    prepareLocalVoice,
    chooseDefaultBot,
  } = useGlobalSettingsRuntime({
    open,
    active: open && activeCategory === 'ai-voice',
    isPublicReview,
    fetchBots: agentLaunch?.fetchBots ?? null,
    selectBot: agentLaunch?.selectBot ?? null,
    storage,
    projectId,
  });

  const builtInSections = useGlobalSettingsSections({
    serverMode,
    voiceSummarizeEnabled,
    browserStt,
    onSelectVoiceMode: !isPublicReview ? () => { void prepareLocalVoice(); } : null,
    voiceRuntimeUnsupported: voiceSummary.isUnsupported,
  });

  const preferences = useSyncExternalStore(subscribePreferences, getPreferencesSnapshot, getServerPreferencesSnapshot);
  const prevInputModeRef = useRef(preferences.commentDefaultInput ?? 'text');

  useEffect(() => {
    const nextMode = preferences.commentDefaultInput ?? 'text';
    const prevMode = prevInputModeRef.current;
    prevInputModeRef.current = nextMode;
    if (open && !isPublicReview && preferences.localVoiceEnabled !== false && nextMode === 'voice' && prevMode !== 'voice') {
      void prepareLocalVoice();
    }
  }, [open, isPublicReview, preferences.localVoiceEnabled, preferences.commentDefaultInput, prepareLocalVoice]);

  const markAvatarFailed = useCallback((/** @type {string} */ key) => {
    setFailedAvatars(prev => (prev.has(key) ? prev : new Set([...prev, key])));
  }, []);

  const onlineBots = useMemo(() => filterOnlineBots(runtimeBots), [runtimeBots]);
  const localVoiceEnabled = preferences.localVoiceEnabled !== false;
  const localVoiceUnsupported = voiceSummary.isUnsupported;
  const localVoiceDownloading = voiceSummary.state === 'downloading';
  const localVoiceSwitchOn = !localVoiceUnsupported && localVoiceEnabled;
  const localVoiceProgressLabel = voiceSummary.progressPercent > 0 ? `${voiceSummary.progressPercent}%` : '下载中…';

  const normalizedSections = useMemo(() => {
    const base = Array.isArray(sections) ? sections.filter(s => s && typeof s === 'object' && s.id) : builtInSections;
    /** @type {any[]} */
    const list = [...base];

    if (!isPublicReview) {
      const botSection = {
        id: 'default-bot',
        categoryId: 'ai-voice',
        groupId: 'ai-voice-bot',
        groupLabel: '协作总管',
        groupCompact: true,
        label: '默认协作 Bot',
        content: onlineBots.length > 0 ? (
          <div className="global-settings-bot-list" role="radiogroup" aria-label="协作总管" data-testid="global-settings-bot-list">
            {onlineBots.map(bot => {
              const avatarKey = `${bot.host || ''}:${bot.id}`;
              return (
                <SelectableRow key={avatarKey} compact role="radio" selected={bot.id === activeBotId}
                  leading={<BotAvatar bot={bot} failed={failedAvatars.has(avatarKey)} onError={() => markAvatarFailed(avatarKey)} />}
                  label={bot.name || bot.id} data-bot-id={bot.id}
                  onClick={() => void chooseDefaultBot(bot)} />
              );
            })}
          </div>
        ) : (
          <div className="global-settings-runtime-row" data-testid="global-settings-bot-empty">
            <HStack align="center" gap={1} className="global-settings-runtime-info">
              <span className="global-settings-bot-avatar global-settings-bot-avatar--fallback" aria-hidden="true">
                <Glyph name="Sparkles" size={14} />
              </span>
              <VStack gap={0} className="global-settings-runtime-text">
                <Text size="sm" weight="medium" maxLines={1}>随行 AI · 自动跟随当前会话</Text>
                <Text type="caption" color="secondary" maxLines={1}>未检测到在线总管</Text>
              </VStack>
            </HStack>
          </div>
        ),
      };

      const voiceRuntimeSection = {
        id: 'voice-runtime',
        categoryId: 'ai-voice',
        groupId: 'ai-voice-input',
        groupLabel: '语音输入',
        groupCompact: true,
        label: '本地实时语音',
        content: (
          <div className="global-settings-switch-row global-settings-local-voice-row" data-testid="global-settings-voice-runtime">
            <div className="global-settings-local-voice-meta" data-interactive={!localVoiceUnsupported || undefined}
              onClick={localVoiceUnsupported ? undefined : () => localVoiceInputRef.current?.click()}>
              <span className="global-settings-local-voice-title" data-testid="global-settings-voice-runtime-label">本地实时语音</span>
              {localVoiceUnsupported && <Text type="caption" color="secondary" maxLines={1}>当前设备暂不支持，自动使用浏览器听写</Text>}
              {!localVoiceUnsupported && voiceSummary.state === 'error' && localVoiceEnabled && (
                <Text type="caption" color="danger" maxLines={1}>{voiceSummary.detail}</Text>
              )}
            </div>
            <div className="global-settings-local-voice-control">
              {localVoiceDownloading && localVoiceSwitchOn && (
                <span className="global-settings-voice-progress" data-testid="global-settings-voice-progress">
                  <StatusDot variant="accent" isPulsing label="正在下载本地语音模型" />
                  <span>{localVoiceProgressLabel}</span>
                </span>
              )}
              <Switch ref={localVoiceInputRef} size="sm" label="本地实时语音" isLabelHidden isDisabled={localVoiceUnsupported}
                data-testid="global-settings-local-voice" value={localVoiceSwitchOn}
                onChange={(/** @type {boolean} */ checked) => {
                  preferencesStore?.setLocalVoiceEnabled(checked);
                  if (checked && !localVoiceUnsupported && ['idle', 'partial', 'error'].includes(voiceSummary.state)) {
                    void prepareLocalVoice();
                  }
                }} />
            </div>
          </div>
        ),
      };

      const firstAiIndex = list.findIndex(item => item.categoryId === 'ai-voice');
      if (firstAiIndex >= 0) list.splice(firstAiIndex, 0, botSection, voiceRuntimeSection);
      else list.push(botSection, voiceRuntimeSection);
    }

    return list;
  }, [
    sections, builtInSections, isPublicReview, onlineBots, activeBotId, chooseDefaultBot,
    voiceSummary, prepareLocalVoice, localVoiceEnabled, localVoiceUnsupported,
    localVoiceDownloading, localVoiceSwitchOn, localVoiceProgressLabel, failedAvatars, markAvatarFailed,
  ]);

  const shortcutGroups = useMemo(
    () => (activeCategory === 'shortcuts'
      ? filterShortcutGroups(/** @type {Array<[string, any[]]>} */ (resolvePlatformShortcutGroups(detectMacPlatform())), capabilities) : []),
    [activeCategory, capabilities],
  );
  const normalizedVersion = typeof appVersion === 'string' ? appVersion.trim() : '';

  const categories = useMemo(() => {
    const knownCategoryIds = new Set(SETTINGS_CATEGORIES.map(item => item.id));
    /** @type {Map<string, any[]>} */
    const grouped = new Map(SETTINGS_CATEGORIES.map(item => [item.id, []]));
    for (const item of normalizedSections) {
      grouped.get(knownCategoryIds.has(item.categoryId) ? item.categoryId : SETTINGS_CATEGORIES[0].id)?.push(item);
    }
    return SETTINGS_CATEGORIES.map(cat => ({ ...cat, items: grouped.get(cat.id) ?? [] }))
      .filter(cat => cat.id === 'shortcuts' || cat.id === 'profile' || cat.items.length > 0);
  }, [normalizedSections]);

  const activeCategoryIndex = Math.max(0, categories.findIndex(cat => cat.id === activeCategory));
  const currentCategory = categories[activeCategoryIndex] ?? categories[0] ?? {
    id: SETTINGS_CATEGORIES[0].id, label: SETTINGS_CATEGORIES[0].label, items: [],
  };

  useEffect(() => {
    if (categories.length > 0 && !categories.some(cat => cat.id === activeCategory)) {
      setActiveCategory(categories[0].id);
    }
  }, [categories, activeCategory]);

  const handleNavKeyDown = useCallback((/** @type {any} */ event, /** @type {number} */ index) => {
    if (categories.length === 0) return;
    let nextIndex = null;
    if (event.key === 'ArrowDown') nextIndex = (index + 1) % categories.length;
    else if (event.key === 'ArrowUp') nextIndex = (index - 1 + categories.length) % categories.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = categories.length - 1;
    if (nextIndex !== null) {
      event.preventDefault();
      setActiveCategory(categories[nextIndex].id);
      /** @type {HTMLElement | null | undefined} */ (event.currentTarget.closest('[role="tablist"]')?.querySelectorAll('button[role="tab"]')?.[nextIndex])?.focus();
    }
  }, [categories]);

  const renderCategoryContent = () => {
    if (currentCategory.id === 'shortcuts') {
      return (
        <section className="global-settings-section" data-setting-id="shortcuts" data-testid="global-settings-shortcuts">
          {shortcutGroups.map(([group, shortcuts]) => (
            <SettingsGroup key={String(group)} title={String(group)} groupId={`shortcuts-${group}`} compact>
              <ShortcutRowList shortcuts={shortcuts} />
            </SettingsGroup>
          ))}
        </section>
      );
    }
    if (currentCategory.id === 'profile') {
      return (
        <section className="global-settings-section" data-setting-id="profile" data-testid="global-settings-profile-panel">
          <SettingsGroup title="身份信息" groupId="profile-identity">
            <ReviewAuthorEditor profile={profile} onChangeName={onChangeName} onSelectPreset={onSelectPreset}
              onUploadFile={onUploadFile} onResetAvatar={onResetAvatar} disabled={disabled}
              error={error} onErrorChange={setError} showHeader={false} layout="horizontal" />
          </SettingsGroup>
          {normalizedVersion && (
            <div className="global-settings-version-row" data-testid="global-settings-version-row">
              <Text type="caption" color="tertiary">版本</Text>
              <Text type="caption" color="tertiary" className="global-settings-version">
                {normalizedVersion.startsWith('v') ? normalizedVersion : `v${normalizedVersion}`}
              </Text>
            </div>
          )}
        </section>
      );
    }
    const groups = groupCategoryItems(currentCategory.items);
    return groups.length > 0 ? (
      <section className="global-settings-section" data-setting-id={currentCategory.id}>
        {groups.map(group => (
          <SettingsGroup key={group.id} title={group.label} groupId={group.id} compact={group.compact}>
            {group.items.map((/** @type {any} */ section) => (
              <div key={section.id} className="global-settings-card-part" data-setting-id={section.id}>
                {section.content}
              </div>
            ))}
          </SettingsGroup>
        ))}
      </section>
    ) : null;
  };

  const navNode = (
    <div className="ui-settings-sheet-tablist" role="tablist" aria-orientation="vertical">
      {categories.map((cat, index) => {
        const selected = cat.id === currentCategory.id;
        return (
          <button key={cat.id} type="button" role="tab" aria-selected={selected} tabIndex={selected ? 0 : -1}
            data-active={selected ? 'true' : undefined} data-testid={`global-settings-nav-${cat.id}`}
            className="ui-settings-sheet-tab" onClick={() => setActiveCategory(cat.id)}
            onKeyDown={event => handleNavKeyDown(event, index)}>
            <span className="ui-settings-sheet-tab-icon" aria-hidden="true"><Glyph name={cat.icon} size={16} /></span>
            <span className="ui-settings-sheet-tab-label">{cat.label}</span>
          </button>
        );
      })}
    </div>
  );

  return (
    <SettingsSheet id={drawerId} open={open} onClose={onClose} onExited={onExited}
      anchorRef={anchorRef}
      placement="top-start" offset={8} viewportPadding={12} width={620}
      maxHeight="min(calc(540px * var(--ui-font-scale, 1)), calc(100dvh - 32px))"
      title={triggerLabel} closeLabel="关闭" navLabel="设置分类" nav={navNode} theme={canvasTheme} mode={themeMode}
      className="global-settings-panel" data-testid="global-settings-panel">
      <div ref={tabpanelRef} role="tabpanel" aria-label={currentCategory.label} className="global-settings-tabpanel">
        <SettingsCategoryStage categoryKey={currentCategory.id}>{renderCategoryContent()}</SettingsCategoryStage>
      </div>
    </SettingsSheet>
  );
}

/**
 * 左栏底部头像全局设置入口：
 * - 触发器仅保留用户头像，通过 anchorRef 锚定左下角触发点向上自适应展开；
 * - 关闭态零 DOM 残留与零运行时订阅，打开时通过底座 SettingsSheet + AnchoredPanel + OverlayPortal 继承主题；
 * - 分类清晰编排：外观与画布 / AI 与语音 / 快捷键 / 个人资料，无任何折叠隐藏项。
 */
export const GlobalSettingsMenu = memo(/** @param {any} props */ function GlobalSettingsMenu({
  profile, onChangeName, onSelectPreset, onUploadFile, onResetAvatar,
  sections = null, triggerLabel = '全局设置', disabled = false,
  serverMode = 'local', capabilities = null,
  voiceSummarizeEnabled = false, browserStt = null,
  appVersion = '', agentLaunch = null, projectId = null, storage = null,
  anchorRef = null, controllerRef = null,
}) {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [categoryRequest, setCategoryRequest] = useState(/** @type {{ categoryId: string, seq: number } | null} */ (null));
  const openRef = useRef(open);
  openRef.current = open;
  const mountedRef = useRef(mounted);
  mountedRef.current = mounted;
  const pendingOpenRef = useRef(false);
  const internalAnchorRef = useRef(null);
  const drawerId = useId();
  const name = normalizeAuthorName(profile?.name);
  const avatar = profile?.avatar;
  const effectiveAnchorRef = anchorRef ?? internalAnchorRef;

  const openDrawer = useCallback((/** @type {string | null} */ categoryId = null) => {
    if (typeof categoryId === 'string' && categoryId) setCategoryRequest({ categoryId, seq: Date.now() });
    if (mountedRef.current) {
      pendingOpenRef.current = false;
      setOpen(true);
    } else {
      pendingOpenRef.current = true;
      setMounted(true);
    }
  }, []);

  useEffect(() => {
    if (mounted && pendingOpenRef.current) {
      pendingOpenRef.current = false;
      setOpen(true);
    }
  }, [mounted]);

  const closeDrawer = useCallback(() => { pendingOpenRef.current = false; setOpen(false); }, []);
  const handlePanelExited = useCallback(() => { if (!openRef.current && !pendingOpenRef.current) setMounted(false); }, []);
  useEscapeDismiss({
    active: open, target: typeof window !== 'undefined' ? window : null, capture: true,
    shouldIgnore: (/** @type {KeyboardEvent} */ e) => Boolean(e.defaultPrevented || composingEvent(e) || document.querySelector('dialog[open], [data-agent-picker-popover]:not([data-motion-exit])')),
    onEscape: (/** @type {KeyboardEvent} */ e) => { e.preventDefault(); e.stopPropagation(); closeDrawer(); },
  });
  const toggleDrawer = useCallback(() => (openRef.current ? closeDrawer() : openDrawer()), [closeDrawer, openDrawer]);
  useImperativeHandle(controllerRef, () => ({ openCategory: openDrawer, open: () => openDrawer(), close: closeDrawer }), [openDrawer, closeDrawer]);

  return <>
    <span ref={internalAnchorRef} className="global-settings-trigger-anchor">
      <IconButton size="sm" variant="ghost"
        className="review-author-trigger global-settings-trigger" data-testid="global-settings-trigger"
        label={triggerLabel} tooltip={triggerLabel} aria-haspopup="dialog" aria-expanded={open}
        aria-controls={mounted ? drawerId : undefined} onClick={toggleDrawer}
        icon={<ReviewAvatar name={name} avatar={avatar} size={20} />} />
    </span>
    {mounted && (
      <GlobalSettingsDrawerBody drawerId={drawerId} open={open} onExited={handlePanelExited} onClose={closeDrawer}
        triggerLabel={triggerLabel} profile={profile} onChangeName={onChangeName} onSelectPreset={onSelectPreset}
        onUploadFile={onUploadFile} onResetAvatar={onResetAvatar} sections={sections} disabled={disabled}
        serverMode={serverMode} capabilities={capabilities} voiceSummarizeEnabled={voiceSummarizeEnabled}
        browserStt={browserStt} appVersion={appVersion} agentLaunch={agentLaunch} projectId={projectId} storage={storage}
        initialCategory={categoryRequest?.categoryId ?? SETTINGS_CATEGORIES[0].id}
        categoryRequest={categoryRequest} anchorRef={effectiveAnchorRef} />
    )}
  </>;
});
