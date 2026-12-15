import React, { useMemo, useState } from 'react';
import { Glyph } from '../ui/icons';
import { Dialog, DropdownMenu, IconButton } from '../ui/controls';
import { PanelHeader, PanelShell } from '../ui';
import { ReviewAuthorEditor, ReviewAvatar } from '../review/review-author-popover';
import { normalizeAuthorName } from '../review/review-author.mjs';

/**
 * 右上角头像全局设置菜单：
 * - 触发器仅保留用户头像，与顶栏地球图标同行对齐；
 * - 点击头像先展开 Astryx DropdownMenu 菜单项（默认包含「个人信息」，并支持通过 sections 扩展无障碍、字体大小等入口）；
 * - 点击具体菜单项后再打开对应功能弹窗/面板，不在菜单内直接平铺表单。
 */
export function GlobalSettingsMenu({
  profile,
  onChangeName,
  onSelectPreset,
  onUploadFile,
  onResetAvatar,
  sections = null,
  triggerLabel = '全局设置',
  placement = 'below',
  alignment = 'end',
  disabled = false,
}) {
  const [activeId, setActiveId] = useState(null);
  const [error, setError] = useState('');
  const name = normalizeAuthorName(profile?.name);
  const avatar = profile?.avatar;

  function closeDialog() {
    setActiveId(null);
    setError('');
  }

  const normalizedSections = useMemo(() => {
    if (!Array.isArray(sections)) return [];
    return sections.filter(section => section && typeof section === 'object' && section.id);
  }, [sections]);

  const menuItems = useMemo(() => {
    const items = [
      {
        id: 'profile',
        label: '个人信息',
        icon: <Glyph name="User" size={14} />,
        onClick: () => {
          setError('');
          setActiveId('profile');
        },
      },
    ];
    for (const section of normalizedSections) {
      items.push({
        id: section.id,
        label: section.label || section.title || section.id,
        icon: section.icon ?? undefined,
        onClick: () => {
          if (typeof section.onClick === 'function') {
            section.onClick();
            return;
          }
          if (section.content) {
            setError('');
            setActiveId(section.id);
          }
        },
      });
    }
    return items;
  }, [normalizedSections]);

  const activeSection = activeId && activeId !== 'profile'
    ? normalizedSections.find(section => section.id === activeId) ?? null
    : null;
  const dialogOpen = activeId === 'profile' || Boolean(activeSection);
  const dialogTitle = activeId === 'profile'
    ? '个人信息'
    : (activeSection?.label || activeSection?.title || triggerLabel);

  return <>
    <DropdownMenu
      placement={placement}
      alignment={alignment}
      presentation="popover"
      renderTrigger={trigger => (
        <IconButton
          {...trigger}
          size="sm"
          variant="ghost"
          className="review-author-trigger global-settings-trigger"
          data-testid="global-settings-trigger"
          label={triggerLabel}
          tooltip={triggerLabel}
          isDisabled={disabled}
          icon={<ReviewAvatar name={name} avatar={avatar} size={24} />}
        />
      )}
      items={menuItems}
    />
    <Dialog
      className="global-settings-dialog"
      data-testid="global-settings-dialog"
      data-setting-id={activeId || undefined}
      isOpen={dialogOpen}
      onOpenChange={next => { if (!next) closeDialog(); }}
      aria-label={dialogTitle}
      width="min(340px, calc(100vw - 32px))"
      maxHeight="calc(100dvh - 64px)"
      padding={0}>
      {dialogOpen && (
        <PanelShell header={<PanelHeader title={dialogTitle} onClose={closeDialog} />}>
          {activeId === 'profile' ? (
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
          ) : (
            <div className="global-settings-section" data-setting-id={activeSection?.id}>
              {activeSection?.content}
            </div>
          )}
        </PanelShell>
      )}
    </Dialog>
  </>;
}
