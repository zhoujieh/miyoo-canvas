import React, { useState } from 'react';
import { Glyph } from '../ui/icons';
import { Button, Divider, HStack, IconButton, Popover, Text, VStack } from '../ui/controls';
import { ReviewAuthorEditor, ReviewAvatar } from '../review/review-author-popover';
import { normalizeAuthorName } from '../review/review-author.mjs';

/**
 * 右上角头像全局设置菜单：
 * - 触发器仅保留用户头像；
 * - 将原「用户名 ✎」个人信息编辑收拢到下拉菜单中；
 * - 通过 `sections`（扩展项数组或 ReactNode）预留无障碍模式、字体大小等全局设置扩展位。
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
  const [open, setOpen] = useState(false);
  const [profileExpanded, setProfileExpanded] = useState(false);
  const [error, setError] = useState('');
  const name = normalizeAuthorName(profile?.name);
  const avatar = profile?.avatar;

  function handleOpenChange(next) {
    setOpen(next);
    if (!next) {
      setProfileExpanded(false);
      setError('');
    }
  }

  const extensionNodes = Array.isArray(sections)
    ? sections.map(section => <div key={section.id} className="global-settings-section" data-setting-id={section.id}>
      {section.content}
    </div>)
    : sections;

  return <Popover label={triggerLabel} placement={placement} alignment={alignment} width={284}
    isOpen={open} onOpenChange={handleOpenChange}
    content={open && <VStack gap={1} className="global-settings-menu" data-testid="global-settings-menu">
      <Button size="sm" variant="ghost" className="global-settings-item global-settings-profile-row"
        data-testid="global-settings-profile-toggle"
        aria-expanded={profileExpanded}
        onClick={() => setProfileExpanded(prev => !prev)}>
        <HStack gap={1} align="center" justify="between" className="global-settings-item-inner">
          <HStack gap={0.75} align="center">
            <ReviewAvatar name={name} avatar={avatar} size={24} />
            <VStack gap={0} align="start">
              <Text size="sm" weight="medium">{name}</Text>
              <Text type="caption" color="secondary">个人信息设置</Text>
            </VStack>
          </HStack>
          <HStack gap={0.25} align="center">
            <Glyph name="Pencil" size={14} />
            <Glyph name={profileExpanded ? 'ChevronDown' : 'ChevronRight'} size={14} />
          </HStack>
        </HStack>
      </Button>
      {profileExpanded && <div className="global-settings-profile-panel" data-testid="global-settings-profile-panel">
        <ReviewAuthorEditor profile={profile} onChangeName={onChangeName}
          onSelectPreset={onSelectPreset} onUploadFile={onUploadFile} onResetAvatar={onResetAvatar}
          disabled={disabled} error={error} onErrorChange={setError} showHeader={false} />
      </div>}
      <div className="global-settings-extensions" data-testid="global-settings-extensions"
        data-empty={extensionNodes ? undefined : 'true'}>
        {extensionNodes ? <>
          <Divider />
          <VStack gap={0.5}>{extensionNodes}</VStack>
        </> : null}
      </div>
    </VStack>}>
    <IconButton size="sm" variant="ghost" className="review-author-trigger global-settings-trigger"
      label={triggerLabel} tooltip={triggerLabel}
      icon={<ReviewAvatar name={name} avatar={avatar} size={24} />} />
  </Popover>;
}
