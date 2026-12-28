// @ts-check
import React, { useEffect, useId, useRef, useState } from 'react';
import { Glyph } from '../ui/icons';
import { Button, FormField, FormLayout, HStack, IconButton, Text, TextInput, VStack } from '../ui/controls';
import { PRESET_PORTRAITS } from './review-portraits.mjs';
import { AVATAR_ACCEPT, avatarSourceOf, normalizeAuthorName } from './review-author.mjs';
import { agentDisplayColor } from '../agents/agent-palette.mjs';

export function ReviewAvatar(/** @type {any} */ { name = '我', avatar, src, size = 28, className, title }) {
  const resolvedSrc = src ?? avatarSourceOf(avatar, name);
  const [broken, setBroken] = useState(false);

  useEffect(() => {
    setBroken(false);
  }, [resolvedSrc]);

  const initial = Array.from(String(name || '我').trim() || '我')[0];
  const dimension = `${size}px`;
  const style = {
    inlineSize: dimension,
    blockSize: dimension,
    '--review-avatar-color': agentDisplayColor({ name }),
  };

  if (broken || !resolvedSrc) {
    return <span className={['review-avatar', 'review-avatar-fallback', className].filter(Boolean).join(' ')}
      style={style} title={title ?? name} aria-hidden="true">{initial}</span>;
  }

  return <img src={resolvedSrc} alt="" width={size} height={size} draggable={false}
    className={['review-avatar', 'review-avatar-image', className].filter(Boolean).join(' ')}
    style={style} title={title ?? name} onError={() => setBroken(true)} />;
}

export function ReviewAuthorEditor(/** @type {any} */ {
  profile,
  onChangeName,
  onSelectPreset,
  onUploadFile,
  onResetAvatar,
  disabled = false,
  error: controlledError,
  onErrorChange,
  showHeader = true,
  layout = 'vertical',
  defaultName = '我',
}) {
  const [internalError, setInternalError] = useState('');
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef(/** @type {any} */ (null));
  const avatarGroupId = useId();
  const name = normalizeAuthorName(profile?.name, defaultName);
  const avatar = profile?.avatar;
  const isCustomUpload = avatar?.kind === 'upload';
  const error = controlledError !== undefined ? controlledError : internalError;
  const setError = onErrorChange ?? setInternalError;

  async function handleFileChange(/** @type {any} */ event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !onUploadFile) return;
    setError('');
    setUploading(true);
    try {
      await onUploadFile(file);
    } catch (failure) {
      setError(/** @type {any} */ (failure)?.message || '头像上传失败');
    } finally {
      setUploading(false);
    }
  }

  const portraitGrid = (
    <div id={avatarGroupId} className="review-portrait-grid" role="group" aria-label="预设头像">
      <IconButton
        size="sm"
        variant="ghost"
        className="review-portrait-option review-portrait-upload"
        data-testid="review-avatar-upload"
        data-selected={isCustomUpload ? 'true' : undefined}
        label="上传头像"
        tooltip="上传头像"
        aria-pressed={isCustomUpload}
        isDisabled={disabled || uploading}
        onClick={() => fileInputRef.current?.click()}
        icon={<Glyph name="Plus" size={16} />}
      />
      {PRESET_PORTRAITS.map(preset => {
        const selected = avatar?.kind === 'preset' && avatar.id === preset.id;
        return <button key={preset.id} type="button" className="review-portrait-option"
          data-portrait-id={preset.id} data-selected={selected ? 'true' : undefined}
          aria-label={preset.label} aria-pressed={selected}
          disabled={disabled || uploading}
          onClick={() => { setError(''); onSelectPreset?.(preset.id); }}>
          <ReviewAvatar name={name} src={preset.src} size={32} />
        </button>;
      })}
    </div>
  );

  const nameValue = name === defaultName && profile?.rawName === '' ? '' : (profile?.rawName ?? name);

  return <VStack gap={1.5} className="review-author-popover" data-testid="review-author-popover">
    {showHeader && <HStack gap={1} align="center">
      <ReviewAvatar name={name} avatar={avatar} size={32} />
      <VStack gap={0}>
        <Text size="sm" weight="semibold">评论作者设置</Text>
        <Text type="caption" color="secondary">标记、评论、回复与修改单保持同步</Text>
      </VStack>
    </HStack>}
    {layout === 'horizontal' ? (
      <div className="global-settings-fields-stack">
        <div className="global-settings-row">
          <span className="global-settings-field-label">昵称</span>
          <TextInput size="lg" width="100%" label="昵称" isLabelHidden
            value={nameValue} placeholder={defaultName} isDisabled={disabled}
            onChange={(/** @type {any} */ value) => onChangeName?.(value)} />
        </div>
        <div className="global-settings-row global-settings-row--avatar">
          <span className="global-settings-field-label">头像</span>
          <VStack gap={0.5}>
            {portraitGrid}
            {error && <Text type="caption" color="danger">{error}</Text>}
          </VStack>
        </div>
      </div>
    ) : (
      <FormLayout>
        <TextInput size="lg" width="100%" label="昵称"
          value={nameValue} placeholder={defaultName} isDisabled={disabled}
          onChange={(/** @type {any} */ value) => onChangeName?.(value)} />
        <FormField label="头像" inputID={avatarGroupId} isGroupLabel width="100%"
          status={error ? { type: 'error', message: error } : undefined}>
          {portraitGrid}
        </FormField>
      </FormLayout>
    )}
    <input ref={fileInputRef} type="file" accept={AVATAR_ACCEPT} hidden
      aria-label="上传自定义头像" onChange={handleFileChange} />
    {isCustomUpload && onResetAvatar && <HStack gap={1} align="center" justify="end">
      <Button size="sm" variant="ghost" label="恢复预设"
        isDisabled={disabled || uploading}
        onClick={() => { setError(''); onResetAvatar(); }} />
    </HStack>}
  </VStack>;
}
