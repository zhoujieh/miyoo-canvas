import React, { useId, useMemo, useState, useSyncExternalStore } from 'react';
import { Glyph, MorphGlyph } from '../ui/icons';
import { Drawer, FormField, FormLayout, IconButton, SegmentedControl, SegmentedControlItem, Switch, VStack } from '../ui/controls';
import { PanelHeader, PanelShell } from '../ui';
import { ReviewAuthorEditor, ReviewAvatar } from '../review/review-author-popover';
import { normalizeAuthorName } from '../review/review-author.mjs';
import { themeStore } from './theme.mjs';
import { preferencesStore } from './preferences.mjs';

const noopSubscribe = () => () => {};
const defaultThemeSnapshot = { preference: 'system', mode: 'light' };
const getServerThemeSnapshot = () => defaultThemeSnapshot;
const defaultPreferencesSnapshot = { fontSize: 'standard', hideDeviceNotch: false };
const getServerPreferencesSnapshot = () => defaultPreferencesSnapshot;
const subscribePreferences = listener => (preferencesStore ? preferencesStore.subscribe(listener) : () => {});
const getPreferencesSnapshot = () => (preferencesStore ? preferencesStore.getSnapshot() : defaultPreferencesSnapshot);

export function useGlobalSettingsSections() {
  const themeControlId = useId();
  const fontSizeControlId = useId();
  const themeSnapshot = useSyncExternalStore(
    themeStore ? themeStore.subscribe : noopSubscribe,
    themeStore ? themeStore.getSnapshot : getServerThemeSnapshot,
    getServerThemeSnapshot,
  );
  const themePreference = themeSnapshot?.preference ?? 'system';
  const themeIconName = themePreference === 'system' ? 'Monitor' : themePreference === 'dark' ? 'Moon' : 'Sun';
  const preferences = useSyncExternalStore(subscribePreferences, getPreferencesSnapshot, getServerPreferencesSnapshot);

  return useMemo(() => [
    {
      id: 'theme',
      label: '主题外观',
      icon: <MorphGlyph kind="theme" name={themeIconName} size={14} />,
      content: <FormField label="主题外观" inputID={themeControlId} isGroupLabel width="100%">
        <SegmentedControl id={themeControlId} size="sm" layout="fill" label="主题外观" data-testid="global-settings-theme"
          value={themePreference}
          onChange={value => themeStore?.setPreference(value)}>
          <SegmentedControlItem value="system" label="跟随系统" isLabelHidden icon={<Glyph name="Monitor" size={14} />} />
          <SegmentedControlItem value="light" label="浅色" isLabelHidden icon={<Glyph name="Sun" size={14} />} />
          <SegmentedControlItem value="dark" label="深色" isLabelHidden icon={<Glyph name="Moon" size={14} />} />
        </SegmentedControl>
      </FormField>,
    },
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
    {
      id: 'hide-device-notch',
      label: '隐藏设备刘海',
      icon: <Glyph name="RectangleVertical" size={14} />,
      content: <Switch
        size="sm"
        label="隐藏设备刘海"
        labelPosition="start"
        labelSpacing="spread"
        width="100%"
        data-testid="global-settings-hide-device-notch"
        value={Boolean(preferences.hideDeviceNotch)}
        onChange={value => preferencesStore?.setHideDeviceNotch(value)}
      />,
    },
  ], [fontSizeControlId, preferences.fontSize, preferences.hideDeviceNotch, themeControlId, themeIconName, themePreference]);
}

/**
 * 右上角头像全局设置入口：
 * - 触发器仅保留用户头像，与顶栏地球图标同行对齐；
 * - 点击头像（或 Enter/Space）直接打开右侧全局设置侧边栏（Drawer），集中展示并切换个人信息、主题外观与字体大小；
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
