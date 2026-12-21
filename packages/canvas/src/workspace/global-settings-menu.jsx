import React, { useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react';
import { Glyph } from '../ui/icons';
import { Button, Collapsible, Divider, Drawer, FormField, FormLayout, HStack, IconButton, SegmentedControl, SegmentedControlItem, Text, TextInput, VStack } from '../ui/controls';
import { PanelHeader, PanelShell } from '../ui';
import { ReviewAuthorEditor, ReviewAvatar } from '../review/review-author-popover';
import { normalizeAuthorName } from '../review/review-author.mjs';
import {
  INITIAL_BROWSER_STT_STATUS,
  browserSttStore,
  describeBrowserSttStatus,
} from '../review/voice-browser-stt.mjs';
import { describeVoiceRuntimeSource } from '../review/voice-comment-model.mjs';
import { isBrowserDictationSupported } from '../review/voice-speech-recognition.mjs';
import { preferencesStore } from './preferences.mjs';

const defaultPreferencesSnapshot = {
  fontSize: 'standard',
  hideDeviceNotch: true,
  commentDefaultInput: 'text',
  voiceApiConfig: { apiBaseUrl: '', apiKey: '', model: '' },
};
const getServerPreferencesSnapshot = () => defaultPreferencesSnapshot;
const subscribePreferences = listener => (preferencesStore ? preferencesStore.subscribe(listener) : () => {});
const getPreferencesSnapshot = () => (preferencesStore ? preferencesStore.getSnapshot() : defaultPreferencesSnapshot);
const subscribeBrowserStt = listener => browserSttStore.subscribe(listener);
const getBrowserSttSnapshot = () => browserSttStore.getSnapshot();
const getServerBrowserSttSnapshot = () => INITIAL_BROWSER_STT_STATUS;

export function useGlobalSettingsSections({
  serverMode = 'local',
  voiceSummarizeEnabled = false,
  voiceSummarizeSource = 'none',
  voiceSttSource = 'none',
  browserStt = null,
} = {}) {
  const fontSizeControlId = useId();
  const commentInputControlId = useId();
  const preferences = useSyncExternalStore(subscribePreferences, getPreferencesSnapshot, getServerPreferencesSnapshot);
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

  return useMemo(() => {
    const list = [
      {
        id: 'font-size',
        label: '字体大小',
        icon: <Glyph name="Type" size={14} />,
        content: <FormField label="字体大小" inputID={fontSizeControlId} isGroupLabel width="100%">
          <SegmentedControl id={fontSizeControlId} size="sm" layout="fill" label="字体大小" data-testid="global-settings-font-size"
            value={preferences.fontSize}
            onChange={value => preferencesStore?.setFontSize(value)}>
            <SegmentedControlItem value="standard" label="标准" />
            <SegmentedControlItem value="large" label="大号" />
            <SegmentedControlItem value="xlarge" label="超大" />
          </SegmentedControl>
        </FormField>,
      },
    ];

    if (showCommentInputMode) {
      list.push({
        id: 'comment-default-input',
        label: '评论默认输入',
        icon: <Glyph name="Mic" size={14} />,
        content: <FormField label="评论默认输入" inputID={commentInputControlId} isGroupLabel width="100%">
          <SegmentedControl id={commentInputControlId} size="sm" layout="fill" label="评论默认输入" data-testid="global-settings-comment-input"
            value={preferences.commentDefaultInput ?? 'text'}
            onChange={value => preferencesStore?.setCommentDefaultInput(value)}>
            <SegmentedControlItem value="text" label="文本" />
            <SegmentedControlItem value="voice" label="语音" />
          </SegmentedControl>
        </FormField>,
      });
    }

    if (!isPublicReview) {
      list.push({
        id: 'voice-api-config',
        label: '个人语音 API',
        icon: <Glyph name="Settings" size={14} />,
        content: <Collapsible
          defaultIsOpen={false}
          data-testid="global-settings-voice-api"
          trigger={<Text size="sm" weight="medium">个人语音 API</Text>}>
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
            {browserSttStatus.enabled && <>
              <Divider />
              <HStack align="center" justify="between" width="100%" gap={1} data-testid="global-settings-browser-stt">
                <VStack gap={0}>
                  <Text size="sm" weight="medium">离线高清语音模型</Text>
                  <Text type="caption" color={browserSttStatus.state === 'error' ? 'danger' : 'secondary'} data-testid="global-settings-browser-stt-status">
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
                  }}>
                  {browserSttUi.actionLabel}
                </Button>
              </HStack>
            </>}
          </VStack>
        </Collapsible>,
      });
    }

    return list;
  }, [
    fontSizeControlId,
    commentInputControlId,
    preferences.fontSize,
    preferences.commentDefaultInput,
    showCommentInputMode,
    isPublicReview,
    voiceSourceHint,
    voiceApi.apiBaseUrl,
    voiceApi.apiKey,
    voiceApi.model,
    browserSttStatus.enabled,
    browserSttStatus.state,
    browserSttUi,
    sttActionBusy,
  ]);
}

/**
 * 右上角头像全局设置入口：
 * - 触发器仅保留用户头像，与顶栏主题切换及地球图标同行对齐；
 * - 点击头像（或 Enter/Space）直接打开右侧全局设置侧边栏（Drawer），集中展示并切换个人信息与字体大小；
 * - 再次点击、点击遮罩、关闭按钮或按 Esc 均可关闭侧边栏。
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
}) {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [error, setError] = useState('');
  const drawerId = useId();
  const name = normalizeAuthorName(profile?.name);
  const avatar = profile?.avatar;

  if (open && !mounted) setMounted(true);

  function closeDrawer() {
    setOpen(false);
    setError('');
  }

  function toggleDrawer() {
    setError('');
    setOpen(prev => !prev);
  }

  const normalizedSections = useMemo(() => {
    if (!Array.isArray(sections)) return [];
    return sections.filter(section => section && typeof section === 'object' && section.id);
  }, [sections]);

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
      aria-controls={open ? drawerId : undefined}
      isDisabled={disabled}
      onClick={toggleDrawer}
      icon={<ReviewAvatar name={name} avatar={avatar} size={24} />}
    />
    <Drawer
      id={drawerId}
      className="global-settings-drawer"
      data-testid="global-settings-drawer"
      data-state={open ? 'open' : 'closing'}
      isOpen={open}
      onOpenChange={next => { if (!next) closeDrawer(); }}
      onClose={() => { if (!open) setMounted(false); }}
      side="end"
      label={triggerLabel}
      padding={0}>
      {mounted && (
        <PanelShell header={<PanelHeader title={triggerLabel} onClose={closeDrawer} />}>
          <VStack gap={2} className="global-settings-panel-body">
            <section className="global-settings-card" data-setting-id="profile">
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
            </section>
            {normalizedSections.length > 0 && (
              <section className="global-settings-card" data-setting-id="appearance">
                <FormLayout>
                  {normalizedSections.map(section => (
                    <div key={section.id} data-setting-id={section.id}>
                      {section.content}
                    </div>
                  ))}
                </FormLayout>
              </section>
            )}
          </VStack>
        </PanelShell>
      )}
    </Drawer>
  </>;
}
