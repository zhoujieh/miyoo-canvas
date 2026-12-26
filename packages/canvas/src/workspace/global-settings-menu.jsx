import React, { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Glyph } from '../ui/icons';
import {
  Button, Collapsible, Divider, Drawer, FormField, FormLayout,
  HStack, IconButton, SegmentedControl, SegmentedControlItem,
  StatusDot, Switch, Text, TextInput, VStack,
} from '../ui/controls';
import { PanelHeader } from '../ui';
import {
  Collapse,
  SettingsBentoCard,
  SettingsBentoStack,
  SettingsCategoryStage,
  SettingsNavItem,
} from '../ui/motion';
import { ReviewAuthorEditor, ReviewAvatar } from '../review/review-author-popover';
import { normalizeAuthorName } from '../review/review-author.mjs';
import {
  INITIAL_BROWSER_STT_STATUS,
  browserSttStore,
  describeBrowserSttStatus,
} from '../review/voice-browser-stt.mjs';
import { describeVoiceRuntimeSource } from '../review/voice-comment-model.mjs';
import { isBrowserDictationSupported } from '../review/voice-speech-recognition.mjs';
import { projectUrl, withPageTokenHeaders } from '../canvas/project-path.mjs';
import { CANVAS_BG_PRESETS } from './canvas-background.mjs';
import { hasPersonalVoiceApiConfig, preferencesStore } from './preferences.mjs';
import { themeStore } from './theme.mjs';
import { useGlobalSettingsRuntime } from './global-settings-runtime.mjs';

export const SETTINGS_CATEGORIES = Object.freeze([
  Object.freeze({ id: 'general', label: '常规与外观', icon: 'SlidersHorizontal' }),
  Object.freeze({ id: 'ai-voice', label: 'AI 入口与语音', icon: 'Sparkles' }),
]);

const defaultPreferencesSnapshot = {
  fontSize: 'standard',
  canvasBg: 'default',
  hideDeviceNotch: true,
  commentDefaultInput: 'text',
  voiceApiConfig: { apiBaseUrl: '', apiKey: '', model: '' },
  voiceAutoPolish: true,
  voiceAutoStructure: true,
};
const defaultThemeSnapshot = { preference: 'system', mode: 'light' };

const getServerPreferencesSnapshot = () => defaultPreferencesSnapshot;
const subscribePreferences = listener => (preferencesStore ? preferencesStore.subscribe(listener) : () => {});
const getPreferencesSnapshot = () => (preferencesStore ? preferencesStore.getSnapshot() : defaultPreferencesSnapshot);
const getServerThemeSnapshot = () => defaultThemeSnapshot;
const subscribeTheme = listener => (themeStore ? themeStore.subscribe(listener) : () => {});
const getThemeSnapshot = () => (themeStore ? themeStore.getSnapshot() : defaultThemeSnapshot);
const subscribeBrowserStt = listener => browserSttStore.subscribe(listener);
const getBrowserSttSnapshot = () => browserSttStore.getSnapshot();
const getServerBrowserSttSnapshot = () => INITIAL_BROWSER_STT_STATUS;

const VOICE_STATUS_DOT_VARIANT = Object.freeze({
  success: 'success',
  active: 'accent',
  warning: 'warning',
  danger: 'error',
  muted: 'neutral',
});

function prewarmLocalVoiceSilently() {
  if (typeof globalThis.fetch !== 'function') return;
  const headers = withPageTokenHeaders({ 'Content-Type': 'application/json' });
  for (const subpath of ['/api/voice/stream/prepare', '/api/voice/polish/prepare']) {
    void Promise.resolve(globalThis.fetch(projectUrl(subpath), {
      method: 'POST',
      headers,
      body: '{}',
    })).catch(() => {});
  }
}

export function useGlobalSettingsSections({
  serverMode = 'local',
  voiceSummarizeEnabled = false,
  voiceSummarizeSource = 'none',
  voiceSttSource = 'none',
  browserStt = null,
  onSelectVoiceMode = null,
  voiceRuntimeUnsupported = false,
} = {}) {
  const themeControlId = useId();
  const fontSizeControlId = useId();
  const canvasBgControlId = useId();
  const commentInputControlId = useId();
  const preferences = useSyncExternalStore(subscribePreferences, getPreferencesSnapshot, getServerPreferencesSnapshot);
  const theme = useSyncExternalStore(subscribeTheme, getThemeSnapshot, getServerThemeSnapshot);
  const browserSttStatus = useSyncExternalStore(subscribeBrowserStt, getBrowserSttSnapshot, getServerBrowserSttSnapshot);
  const [sttActionBusy, setSttActionBusy] = useState(false);
  const isPublicReview = serverMode === 'public-review';

  useEffect(() => {
    if (isPublicReview) {
      browserSttStore.hydrate({ enabled: false });
      return;
    }
    if (browserStt && typeof browserStt === 'object') {
      browserSttStore.hydrate(browserStt);
    }
  }, [isPublicReview, browserStt]);

  const showCommentInputMode = !isPublicReview || Boolean(voiceSummarizeEnabled);
  const voiceApi = preferences.voiceApiConfig ?? defaultPreferencesSnapshot.voiceApiConfig;
  const browserDictationSupported = useMemo(() => isBrowserDictationSupported(), []);
  const voiceSourceHint = useMemo(() => describeVoiceRuntimeSource({
    voiceApiConfig: voiceApi,
    voiceSummarizeSource,
    voiceSttSource,
    browserDictationSupported,
    browserSttState: isPublicReview ? 'not_installed' : browserSttStatus.state,
  }), [voiceApi, voiceSummarizeSource, voiceSttSource, browserDictationSupported, isPublicReview, browserSttStatus.state]);
  const browserSttUi = useMemo(() => describeBrowserSttStatus(browserSttStatus), [browserSttStatus]);
  const hasPersonalApi = hasPersonalVoiceApiConfig(voiceApi);
  const showLegacyBrowserStt = browserSttStatus.enabled && voiceRuntimeUnsupported;

  return useMemo(() => {
    const list = [
      {
        id: 'theme',
        categoryId: 'general',
        label: '界面主题',
        icon: <Glyph name="Sun" size={14} />,
        content: (
          <FormField label="界面主题" inputID={themeControlId} isGroupLabel width="100%">
            <SegmentedControl
              id={themeControlId}
              size="sm"
              layout="fill"
              label="界面主题"
              data-testid="global-settings-theme"
              value={theme.preference}
              onChange={value => themeStore?.setPreference(value)}
            >
              <SegmentedControlItem value="system" label="跟随系统" />
              <SegmentedControlItem value="light" label="浅色" />
              <SegmentedControlItem value="dark" label="深色" />
            </SegmentedControl>
          </FormField>
        ),
      },
      {
        id: 'font-size',
        categoryId: 'general',
        label: '字体大小',
        icon: <Glyph name="Type" size={14} />,
        content: (
          <FormField label="字体大小" inputID={fontSizeControlId} isGroupLabel width="100%">
            <SegmentedControl
              id={fontSizeControlId}
              size="sm"
              layout="fill"
              label="字体大小"
              data-testid="global-settings-font-size"
              value={preferences.fontSize}
              onChange={value => preferencesStore?.setFontSize(value)}
            >
              <SegmentedControlItem value="standard" label="标准" />
              <SegmentedControlItem value="large" label="大号" />
              <SegmentedControlItem value="xlarge" label="超大" />
            </SegmentedControl>
          </FormField>
        ),
      },
      {
        id: 'canvas-bg',
        categoryId: 'general',
        label: '画布背景',
        icon: <Glyph name="Palette" size={14} />,
        content: (
          <FormField label="画布背景" inputID={canvasBgControlId} isGroupLabel width="100%">
            <div
              id={canvasBgControlId}
              role="radiogroup"
              aria-label="画布背景"
              className="global-settings-bg-grid"
              data-testid="global-settings-canvas-bg"
            >
              {CANVAS_BG_PRESETS.map(preset => {
                const selected = (preferences.canvasBg ?? 'default') === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-selected={selected || undefined}
                    data-bg={preset.id}
                    className="global-settings-bg-option"
                    onClick={() => preferencesStore?.setCanvasBg(preset.id)}
                  >
                    <span className="canvas-bg-swatch" data-canvas-bg-swatch={preset.id} aria-hidden="true" />
                    <span>{preset.label}</span>
                  </button>
                );
              })}
            </div>
          </FormField>
        ),
      },
      {
        id: 'hide-device-notch',
        categoryId: 'general',
        label: '隐藏设备刘海',
        icon: <Glyph name="Smartphone" size={14} />,
        content: (
          <Switch
            size="sm"
            label="隐藏设备刘海"
            labelPosition="start"
            labelSpacing="spread"
            width="100%"
            data-testid="global-settings-hide-device-notch"
            value={preferences.hideDeviceNotch !== false}
            onChange={checked => preferencesStore?.setHideDeviceNotch(checked)}
          />
        ),
      },
    ];

    if (showCommentInputMode) {
      list.push({
        id: 'comment-default-input',
        categoryId: 'ai-voice',
        label: '默认输入方式',
        icon: <Glyph name="Mic" size={14} />,
        content: (
          <FormField label="默认输入方式" inputID={commentInputControlId} isGroupLabel width="100%">
            <SegmentedControl
              id={commentInputControlId}
              size="sm"
              layout="fill"
              label="默认输入方式"
              data-testid="global-settings-comment-input"
              value={preferences.commentDefaultInput ?? 'text'}
              onChange={value => {
                preferencesStore?.setCommentDefaultInput(value);
                if (value === 'voice' && !isPublicReview) {
                  if (typeof onSelectVoiceMode === 'function') onSelectVoiceMode();
                  else prewarmLocalVoiceSilently();
                }
              }}
            >
              <SegmentedControlItem value="text" label="文本" />
              <SegmentedControlItem value="voice" label="语音" />
            </SegmentedControl>
          </FormField>
        ),
      });
    }

    if (!isPublicReview) {
      list.push({
        id: 'voice-polish-toggles',
        categoryId: 'ai-voice',
        label: '语音智能整理',
        icon: <Glyph name="Sparkles" size={14} />,
        content: (
          <VStack gap={1.5}>
            <Switch
              size="sm"
              label="停顿自动顺句纠错"
              labelPosition="start"
              labelSpacing="spread"
              width="100%"
              data-testid="global-settings-voice-auto-polish"
              value={preferences.voiceAutoPolish !== false}
              onChange={checked => preferencesStore?.setVoiceAutoPolish(checked)}
            />
            <Switch
              size="sm"
              label="发送前自动结构化"
              labelPosition="start"
              labelSpacing="spread"
              width="100%"
              data-testid="global-settings-voice-auto-structure"
              value={preferences.voiceAutoStructure !== false}
              onChange={checked => preferencesStore?.setVoiceAutoStructure(checked)}
            />
          </VStack>
        ),
      });

      list.push({
        id: 'voice-api-config',
        categoryId: 'ai-voice',
        label: '个人语音 API（高级）',
        icon: <Glyph name="Settings" size={14} />,
        content: (
          <Collapsible
            defaultIsOpen={hasPersonalApi}
            data-testid="global-settings-voice-api"
            trigger={<Text size="sm" weight="medium">个人语音 API（高级）</Text>}
          >
            <VStack gap={1}>
              <Text type="caption" color="secondary" data-testid="global-settings-voice-source">
                {voiceSourceHint}
              </Text>
              <TextInput
                size="sm"
                width="100%"
                label="API 地址"
                placeholder="留空沿用服务端默认"
                value={voiceApi.apiBaseUrl}
                autoComplete="off"
                onChange={value => preferencesStore?.setVoiceApiConfig({ apiBaseUrl: value })}
              />
              <TextInput
                size="sm"
                width="100%"
                type="password"
                label="API Key"
                placeholder="仅存本机浏览器"
                value={voiceApi.apiKey}
                autoComplete="off"
                onChange={value => preferencesStore?.setVoiceApiConfig({ apiKey: value })}
              />
              <TextInput
                size="sm"
                width="100%"
                label="模型名"
                placeholder="gemini-2.5-flash"
                value={voiceApi.model}
                autoComplete="off"
                onChange={value => preferencesStore?.setVoiceApiConfig({ model: value })}
              />
              {showLegacyBrowserStt && (
                <>
                  <Divider />
                  <HStack align="center" justify="between" width="100%" gap={1} data-testid="global-settings-browser-stt">
                    <VStack gap={0}>
                      <Text size="sm" weight="medium">离线高清语音模型</Text>
                      <Text
                        type="caption"
                        color={browserSttStatus.state === 'error' ? 'danger' : 'secondary'}
                        data-testid="global-settings-browser-stt-status"
                      >
                        {browserSttUi.detail}
                      </Text>
                    </VStack>
                    <Button
                      size="sm"
                      variant="secondary"
                      isDisabled={sttActionBusy}
                      data-testid="global-settings-browser-stt-action"
                      onClick={() => {
                        if (sttActionBusy) return;
                        setSttActionBusy(true);
                        const run = browserSttUi.actionKind === 'cancel'
                          ? browserSttStore.cancel()
                          : browserSttUi.actionKind === 'clear'
                            ? browserSttStore.clear()
                            : browserSttStore.download();
                        void run.catch(() => {}).finally(() => setSttActionBusy(false));
                      }}
                    >
                      {browserSttUi.actionLabel}
                    </Button>
                  </HStack>
                </>
              )}
            </VStack>
          </Collapsible>
        ),
      });
    }

    return list;
  }, [
    themeControlId,
    fontSizeControlId,
    canvasBgControlId,
    commentInputControlId,
    theme.preference,
    preferences.fontSize,
    preferences.canvasBg,
    preferences.hideDeviceNotch,
    preferences.commentDefaultInput,
    preferences.voiceAutoPolish,
    preferences.voiceAutoStructure,
    showCommentInputMode,
    isPublicReview,
    onSelectVoiceMode,
    hasPersonalApi,
    voiceSourceHint,
    voiceApi.apiBaseUrl,
    voiceApi.apiKey,
    voiceApi.model,
    showLegacyBrowserStt,
    browserSttStatus.state,
    browserSttUi,
    sttActionBusy,
  ]);
}

function BotAvatar({ bot, failed, onError }) {
  if (bot?.avatarUrl && !failed) {
    return (
      <img
        src={bot.avatarUrl}
        alt=""
        className="global-settings-bot-avatar"
        onError={onError}
      />
    );
  }
  return (
    <span className="global-settings-bot-avatar global-settings-bot-avatar--fallback" aria-hidden="true">
      <Glyph name="Sparkles" size={14} />
    </span>
  );
}

/**
 * 右上角全局设置入口：
 * - 触发器仅保留用户头像；
 * - 打开时弹出右侧三卡错峰悬浮 Bento 栈（主分类卡 / 本地状态高亮卡 / 资料与版本轻条）；
 * - 切换分类采用方向感轻推淡换（方案 A），关闭时自下而上反向错峰干脆收回。
 */
export function GlobalSettingsMenu({
  profile,
  onChangeName,
  onSelectPreset,
  onUploadFile,
  onResetAvatar,
  sections = null,
  triggerLabel = '全局设置',
  disabled = false,
  serverMode = 'local',
  appVersion = '',
  agentLaunch = null,
  projectId = null,
  storage = null,
}) {
  const [open, setOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [error, setError] = useState('');
  const [activeCategory, setActiveCategory] = useState(SETTINGS_CATEGORIES[0].id);
  const [direction, setDirection] = useState(0);
  const [profileExpanded, setProfileExpanded] = useState(false);
  const [failedAvatars, setFailedAvatars] = useState(() => new Set());
  const openRef = useRef(open);
  openRef.current = open;
  const drawerId = useId();
  const isPublicReview = serverMode === 'public-review';
  const name = normalizeAuthorName(profile?.name);
  const avatar = profile?.avatar;

  const runtime = useGlobalSettingsRuntime({
    open,
    isPublicReview,
    fetchBots: agentLaunch?.fetchBots ?? null,
    selectBot: agentLaunch?.selectBot ?? null,
    storage,
    projectId,
  });
  const preferences = useSyncExternalStore(subscribePreferences, getPreferencesSnapshot, getServerPreferencesSnapshot);
  const prevInputModeRef = useRef(preferences.commentDefaultInput ?? 'text');

  useEffect(() => {
    const nextMode = preferences.commentDefaultInput ?? 'text';
    const prevMode = prevInputModeRef.current;
    prevInputModeRef.current = nextMode;
    if (open && !isPublicReview && nextMode === 'voice' && prevMode !== 'voice') {
      void runtime.prepareLocalVoice();
    }
  }, [open, isPublicReview, preferences.commentDefaultInput, runtime.prepareLocalVoice]);

  const markAvatarFailed = useCallback(key => {
    setFailedAvatars(prev => (prev.has(key) ? prev : new Set([...prev, key])));
  }, []);

  const openDrawer = useCallback(() => {
    setError('');
    setDrawerOpen(true);
    setOpen(true);
  }, []);

  const closeDrawer = useCallback(() => {
    setOpen(false);
    setError('');
    setProfileExpanded(false);
  }, []);

  const handleStackExited = useCallback(() => {
    if (!openRef.current) setDrawerOpen(false);
  }, []);

  const toggleDrawer = useCallback(() => {
    if (openRef.current) closeDrawer();
    else openDrawer();
  }, [closeDrawer, openDrawer]);

  const normalizedSections = useMemo(() => {
    const base = Array.isArray(sections)
      ? sections.filter(section => section && typeof section === 'object' && section.id)
      : [];
    const list = [...base];
    if (!isPublicReview && runtime.bots.length > 0) {
      const botSection = {
        id: 'default-bot',
        categoryId: 'ai-voice',
        label: '默认协作 Bot',
        icon: <Glyph name="Users" size={14} />,
        content: (
          <VStack gap={1} data-testid="global-settings-bot-list">
            <Text type="label" color="secondary">默认协作 Bot</Text>
            <div className="global-settings-bot-list">
              {runtime.bots.map(bot => {
                const selected = bot.id === runtime.activeBotId;
                const avatarKey = `${bot.host || ''}:${bot.id}`;
                return (
                  <button
                    key={avatarKey}
                    type="button"
                    data-selected={selected || undefined}
                    data-bot-id={bot.id}
                    className="global-settings-bot-row"
                    onClick={() => void runtime.chooseDefaultBot(bot)}
                  >
                    <BotAvatar
                      bot={bot}
                      failed={failedAvatars.has(avatarKey)}
                      onError={() => markAvatarFailed(avatarKey)}
                    />
                    <span className="global-settings-bot-name">{bot.name || bot.id}</span>
                    {bot.statusMeta && (
                      <StatusDot variant={bot.statusMeta.variant} label={bot.statusMeta.label} />
                    )}
                    {selected && <Glyph name="Check" size={14} />}
                  </button>
                );
              })}
            </div>
          </VStack>
        ),
      };
      const inputIndex = list.findIndex(item => item.id === 'comment-default-input');
      if (inputIndex >= 0) list.splice(inputIndex + 1, 0, botSection);
      else list.push(botSection);
    }
    return list;
  }, [sections, isPublicReview, runtime, failedAvatars, markAvatarFailed]);

  const categories = useMemo(() => {
    const grouped = new Map();
    for (const meta of SETTINGS_CATEGORIES) {
      grouped.set(meta.id, { ...meta, items: [] });
    }
    for (const section of normalizedSections) {
      const catId = section.categoryId && typeof section.categoryId === 'string'
        ? section.categoryId
        : SETTINGS_CATEGORIES[0].id;
      if (!grouped.has(catId)) {
        grouped.set(catId, {
          id: catId,
          label: section.categoryLabel || section.label || catId,
          icon: section.categoryIcon || 'Settings',
          items: [],
        });
      }
      grouped.get(catId).items.push(section);
    }
    const populated = [...grouped.values()].filter(cat => cat.items.length > 0);
    return populated.length > 0 ? populated : [{ ...SETTINGS_CATEGORIES[0], items: [] }];
  }, [normalizedSections]);

  const currentCategoryIndex = Math.max(0, categories.findIndex(cat => cat.id === activeCategory));
  const currentCategory = categories[currentCategoryIndex] ?? categories[0];

  const selectCategory = useCallback(nextId => {
    const nextIndex = categories.findIndex(cat => cat.id === nextId);
    if (nextIndex < 0 || nextId === currentCategory.id) return;
    setDirection(nextIndex > currentCategoryIndex ? 1 : -1);
    setActiveCategory(nextId);
  }, [categories, currentCategory.id, currentCategoryIndex]);

  const cardTotal = isPublicReview ? 2 : 3;
  const activeBotAvatarKey = runtime.activeBot ? `${runtime.activeBot.host || ''}:${runtime.activeBot.id}` : '';
  const hasAiVoiceCategory = categories.some(cat => cat.id === 'ai-voice');
  const voiceDotVariant = VOICE_STATUS_DOT_VARIANT[runtime.voiceSummary.tone] ?? 'neutral';
  const normalizedVersion = typeof appVersion === 'string' ? appVersion.trim() : '';

  return <>
    <IconButton
      size="sm"
      variant="ghost"
      className="review-author-trigger global-settings-trigger"
      data-testid="global-settings-trigger"
      label={triggerLabel}
      tooltip={triggerLabel}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls={drawerOpen ? drawerId : undefined}
      isDisabled={disabled}
      onClick={toggleDrawer}
      icon={<ReviewAvatar name={name} avatar={avatar} size={24} />}
    />
    <Drawer
      id={drawerId}
      className="global-settings-drawer"
      data-testid="global-settings-drawer"
      data-state={open ? 'open' : 'closing'}
      isOpen={drawerOpen}
      onOpenChange={next => { if (!next) closeDrawer(); }}
      side="end"
      label={triggerLabel}
      padding={0}
    >
      <SettingsBentoStack open={open} onExited={handleStackExited} onBackdropClick={closeDrawer}>
        <SettingsBentoCard index={0} total={cardTotal} slot="main">
          <PanelHeader title={triggerLabel} onClose={closeDrawer} />
          <div className="global-settings-main-layout">
            <nav role="tablist" aria-label="设置分类" className="global-settings-nav">
              {categories.map((cat, idx) => (
                <SettingsNavItem
                  key={cat.id}
                  index={idx}
                  active={cat.id === currentCategory.id}
                  icon={<Glyph name={cat.icon} size={14} />}
                  label={cat.label}
                  testId={`global-settings-nav-${cat.id}`}
                  onClick={() => selectCategory(cat.id)}
                />
              ))}
            </nav>
            <div
              role="tabpanel"
              aria-label={currentCategory.label}
              className="global-settings-stage-viewport"
            >
              <SettingsCategoryStage categoryKey={currentCategory.id} direction={direction}>
                {currentCategory.items.length > 0 && (
                  <section className="global-settings-card" data-setting-id={currentCategory.id}>
                    <FormLayout>
                      {currentCategory.items.map(section => (
                        <div key={section.id} data-setting-id={section.id}>
                          {section.content}
                        </div>
                      ))}
                    </FormLayout>
                  </section>
                )}
              </SettingsCategoryStage>
            </div>
          </div>
        </SettingsBentoCard>

        {!isPublicReview && (
          <SettingsBentoCard
            index={1}
            total={cardTotal}
            slot="runtime"
            data-testid="global-settings-runtime-card"
          >
            <VStack gap={1.5}>
              <div className="global-settings-runtime-row">
                <HStack align="center" gap={1} className="global-settings-runtime-info">
                  {runtime.activeBot ? (
                    <BotAvatar
                      bot={runtime.activeBot}
                      failed={failedAvatars.has(activeBotAvatarKey)}
                      onError={() => markAvatarFailed(activeBotAvatarKey)}
                    />
                  ) : (
                    <span className="global-settings-bot-avatar global-settings-bot-avatar--fallback" aria-hidden="true">
                      <Glyph name="Sparkles" size={14} />
                    </span>
                  )}
                  <VStack gap={0} className="global-settings-runtime-text">
                    <Text size="sm" weight="medium" maxLines={1}>
                      {runtime.activeBot ? (runtime.activeBot.name || runtime.activeBot.id) : '随行 AI · 自动跟随当前会话'}
                    </Text>
                    <Text type="caption" color="secondary" maxLines={1}>
                      {runtime.activeBot ? (runtime.activeBotStatusMeta?.label || '默认协作 Bot') : '未检测到可用总管'}
                    </Text>
                  </VStack>
                </HStack>
                {runtime.bots.length > 0 && hasAiVoiceCategory && (
                  <Button size="sm" variant="ghost" onClick={() => selectCategory('ai-voice')}>
                    切换
                  </Button>
                )}
              </div>

              <Divider />

              <div className="global-settings-runtime-row">
                <HStack align="center" gap={1} className="global-settings-runtime-info">
                  <StatusDot
                    variant={voiceDotVariant}
                    isPulsing={runtime.voiceSummary.tone === 'active'}
                    label={runtime.voiceSummary.label}
                  />
                  <VStack gap={0} className="global-settings-runtime-text">
                    <Text size="sm" weight="medium" maxLines={1} data-testid="global-settings-voice-runtime-label">
                      {runtime.voiceSummary.label}
                    </Text>
                    <Text type="caption" color={runtime.voiceSummary.tone === 'danger' ? 'danger' : 'secondary'} maxLines={1}>
                      {runtime.voiceSummary.detail}
                    </Text>
                  </VStack>
                </HStack>
                {runtime.voiceSummary.actionKind && (
                  <Button
                    size="sm"
                    variant="secondary"
                    isDisabled={runtime.voiceActionBusy}
                    data-testid="global-settings-voice-runtime-action"
                    onClick={() => void runtime.prepareLocalVoice()}
                  >
                    {runtime.voiceSummary.actionLabel}
                  </Button>
                )}
              </div>
            </VStack>
          </SettingsBentoCard>
        )}

        <SettingsBentoCard
          index={isPublicReview ? 1 : 2}
          total={cardTotal}
          slot="profile"
          data-testid="global-settings-profile-card"
        >
          <button
            type="button"
            className="global-settings-profile-summary"
            aria-expanded={profileExpanded}
            data-testid="global-settings-profile-toggle"
            onClick={() => setProfileExpanded(prev => !prev)}
          >
            <HStack align="center" gap={1} className="global-settings-profile-identity">
              <ReviewAvatar name={name} avatar={avatar} size={28} />
              <Text size="sm" weight="medium" maxLines={1}>{name}</Text>
            </HStack>
            <HStack align="center" gap={1}>
              {normalizedVersion && (
                <Text type="caption" color="tertiary" className="global-settings-version">
                  {normalizedVersion.startsWith('v') ? normalizedVersion : `v${normalizedVersion}`}
                </Text>
              )}
              <Glyph name={profileExpanded ? 'ChevronDown' : 'ChevronRight'} size={14} />
            </HStack>
          </button>
          <Collapse open={profileExpanded}>
            <div className="global-settings-profile-panel" data-testid="global-settings-profile-panel">
              <ReviewAuthorEditor
                profile={profile}
                onChangeName={onChangeName}
                onSelectPreset={onSelectPreset}
                onUploadFile={onUploadFile}
                onResetAvatar={onResetAvatar}
                disabled={disabled}
                error={error}
                onErrorChange={setError}
                showHeader={false}
              />
            </div>
          </Collapse>
        </SettingsBentoCard>
      </SettingsBentoStack>
    </Drawer>
  </>;
}
