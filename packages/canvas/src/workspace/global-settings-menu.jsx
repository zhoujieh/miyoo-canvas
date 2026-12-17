import React, { useId, useMemo, useState, useSyncExternalStore } from 'react';
import { Glyph, MorphGlyph } from '../ui/icons';
import { Drawer, HStack, IconButton, SegmentedControl, SegmentedControlItem, Text, VStack } from '../ui/controls';
import { PanelHeader, PanelShell } from '../ui';
import { ReviewAuthorEditor, ReviewAvatar } from '../review/review-author-popover';
import { normalizeAuthorName } from '../review/review-author.mjs';
import { themeStore } from './theme.mjs';
import { preferencesStore } from './preferences.mjs';

const noopSubscribe = () => () => {};
const defaultThemeSnapshot = { preference: 'system', mode: 'light' };
const getServerThemeSnapshot = () => defaultThemeSnapshot;
const defaultPreferencesSnapshot = { a11y: false, fontSize: 'standard' };
const getServerPreferencesSnapshot = () => defaultPreferencesSnapshot;
const subscribePreferences = listener => (preferencesStore ? preferencesStore.subscribe(listener) : () => {});
const getPreferencesSnapshot = () => (preferencesStore ? preferencesStore.getSnapshot() : defaultPreferencesSnapshot);

export function useGlobalSettingsSections() {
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
      content: <VStack gap={0.5} className="global-settings-row">
        <HStack gap={1} align="center" justify="between">
          <Text size="sm" weight="medium">主题外观</Text>
          <SegmentedControl size="sm" label="主题外观" data-testid="global-settings-theme"
            value={themePreference}
            onChange={value => themeStore?.setPreference(value)}>
            <SegmentedControlItem value="system" label="跟随系统" />
            <SegmentedControlItem value="light" label="浅色" />
            <SegmentedControlItem value="dark" label="深色" />
          </SegmentedControl>
        </HStack>
      </VStack>,
    },
    {
      id: 'a11y',
      label: '无障碍模式',
      icon: <Glyph name="Focus" size={14} />,
      content: <VStack gap={0.5} className="global-settings-row">
        <HStack gap={1} align="center" justify="between">
          <VStack gap={0} align="start">
            <Text size="sm" weight="medium">无障碍模式</Text>
            <Text type="caption" color="secondary">始终显示聚焦环</Text>
          </VStack>
          <SegmentedControl size="sm" label="无障碍模式" data-testid="global-settings-a11y"
            value={preferences.a11y ? 'on' : 'off'}
            onChange={value => preferencesStore?.setA11y(value === 'on')}>
            <SegmentedControlItem value="off" label="关闭" />
            <SegmentedControlItem value="on" label="开启" />
          </SegmentedControl>
        </HStack>
      </VStack>,
    },
    {
      id: 'font-size',
      label: '字体大小',
      icon: <Glyph name="Type" size={14} />,
      content: <VStack gap={0.5} className="global-settings-row">
        <HStack gap={1} align="center" justify="between">
          <Text size="sm" weight="medium">字体大小</Text>
          <SegmentedControl size="sm" label="字体大小" data-testid="global-settings-font-size"
            value={preferences.fontSize}
            onChange={value => preferencesStore?.setFontSize(value)}>
            <SegmentedControlItem value="standard" label="标准" />
            <SegmentedControlItem value="large" label="大号" />
            <SegmentedControlItem value="xlarge" label="超大" />
          </SegmentedControl>
        </HStack>
      </VStack>,
    },
  ], [preferences.a11y, preferences.fontSize, themeIconName, themePreference]);
}

/**
 * 右上角头像全局设置入口：
 * - 触发器仅保留用户头像，与顶栏地球图标同行对齐；
 * - 点击头像（或 Enter/Space）直接打开右侧全局设置侧边栏（Drawer），集中展示并切换个人信息、主题外观、无障碍模式与字体大小；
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
  const [error, setError] = useState('');
  const drawerId = useId();
  const name = normalizeAuthorName(profile?.name);
  const avatar = profile?.avatar;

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
      isOpen={open}
      onOpenChange={next => { if (!next) closeDrawer(); }}
      side="end"
      label={triggerLabel}
      padding={0}>
      {open && (
        <PanelShell header={<PanelHeader title={triggerLabel} onClose={closeDrawer} />}>
          <div className="global-settings-panel-body">
            <section className="global-settings-section" data-setting-id="profile">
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
            {normalizedSections.map(section => (
              <section key={section.id} className="global-settings-section" data-setting-id={section.id}>
                {section.content}
              </section>
            ))}
          </div>
        </PanelShell>
      )}
    </Drawer>
  </>;
}
