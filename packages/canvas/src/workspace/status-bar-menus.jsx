// @ts-check
import React, { useState } from 'react';
import {
  Divider as RawDivider,
  HStack,
  IconButton as RawIconButton,
  Popover as RawPopover,
  Switch as RawSwitch,
  Text as RawText,
  VStack,
} from '../ui/controls';
import { ListRow as RawListRow } from '../ui';
import { Glyph as RawGlyph, PlatformGlyph as RawPlatformGlyph } from '../ui/icons';

const Divider = /** @type {import('react').ComponentType<any>} */ (RawDivider);
const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
const Popover = /** @type {import('react').ComponentType<any>} */ (RawPopover);
const Switch = /** @type {import('react').ComponentType<any>} */ (RawSwitch);
const Text = /** @type {import('react').ComponentType<any>} */ (RawText);
const ListRow = /** @type {import('react').ComponentType<any>} */ (RawListRow);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
const PlatformGlyph = /** @type {import('react').ComponentType<any>} */ (RawPlatformGlyph);

/** @param {any} props */
export function SimulatorStatusItem({
  item,
  busyAction,
  actionError,
  onRefresh,
  onAction,
  onOpen,
}) {
  const [open, setOpen] = useState(false);
  const busy = Boolean(busyAction);

  const handleOpenChange = (/** @type {boolean} */ nextOpen) => {
    setOpen(nextOpen);
    if (nextOpen) onOpen?.();
  };

  const statusPriority = item.state === 'booting' || item.error ? 'normal' : 'low';
  const showOpenWindow = Boolean(item.canOpenWindow && item.state === 'booted');
  const titleText = item.primaryDevice || item.label;
  const noteLine = item.phaseMessage
    || (!item.primaryDevice && item.availableCount > 0 ? `可用设备 ${item.availableCount} 台` : '');
  const hasActions = showOpenWindow || item.canStart || item.canStop;

  return (
    <Popover
      label={`${item.label} 模拟器控制`}
      placement="above"
      alignment="end"
      width={260}
      padding={2}
      isOpen={open}
      onOpenChange={handleOpenChange}
      content={open && (
        <VStack gap={1.5} className="workspace-status-popover workspace-sim-popover" data-testid={`workspace-sim-popover-${item.key}`}>
          <HStack align="center" justify="between" gap={2} className="workspace-status-popover-head">
            <HStack align="center" gap={1.5}>
              <span
                className="workspace-status-icon"
                data-status-tone={item.variant}
                data-status-pulsing={item.pulsing ? 'true' : undefined}
              >
                <PlatformGlyph platform={item.key} size={15} />
              </span>
              <VStack gap={0}>
                <Text size="sm" weight="medium">{titleText}</Text>
                <Text size="xs" color="secondary">{item.stateText}</Text>
              </VStack>
            </HStack>
            <IconButton
              size="sm"
              variant="ghost"
              label={`刷新 ${item.label} 状态`}
              isDisabled={busy}
              icon={<Glyph name="RefreshCw" size={13} />}
              data-testid={`workspace-sim-refresh-${item.key}`}
              onClick={() => onRefresh?.(true)}
            />
          </HStack>
          {hasActions && (
            <>
              <Divider />
              <VStack gap={0.5} className="workspace-status-menu-list">
                {showOpenWindow && (
                  <ListRow
                    compact
                    className="workspace-status-menu-row"
                    data-testid={`workspace-sim-open-window-${item.key}`}
                    disabled={busy}
                    icon={<Glyph name="ExternalLink" size={13} />}
                    text={busyAction === `${item.key}:open-window` ? '正在打开窗口…' : '打开窗口'}
                    onClick={() => onAction?.(item.key, 'open-window')}
                  />
                )}
                {item.canStart && (
                  <ListRow
                    compact
                    className="workspace-status-menu-row"
                    data-testid={`workspace-sim-start-${item.key}`}
                    disabled={busy}
                    icon={<Glyph name="Play" size={13} />}
                    text={busyAction === `${item.key}:start` ? '正在启动…' : '启动模拟器'}
                    onClick={() => onAction?.(item.key, 'start')}
                  />
                )}
                {item.canStop && (
                  <ListRow
                    compact
                    className="workspace-status-menu-row"
                    data-testid={`workspace-sim-stop-${item.key}`}
                    disabled={busy}
                    icon={<Glyph name="Square" size={13} />}
                    text={busyAction === `${item.key}:stop` ? '正在停止…' : '停止模拟器'}
                    onClick={() => onAction?.(item.key, 'stop')}
                  />
                )}
              </VStack>
            </>
          )}
          {(noteLine || item.hasOnlyPhysicalAndroid || item.error || actionError) && (
            <VStack gap={1} className="workspace-status-popover-foot">
              {noteLine && (
                <Text size="xs" color="secondary" className="workspace-status-popover-note">{noteLine}</Text>
              )}
              {item.hasOnlyPhysicalAndroid && (
                <Text size="xs" color="secondary" className="workspace-status-popover-note">当前为 USB 真机，状态栏不会停止真机</Text>
              )}
              {(item.error || actionError) && (
                <div className="workspace-sim-error" role="alert">
                  {actionError || item.error}
                </div>
              )}
            </VStack>
          )}
        </VStack>
      )}
    >
      <button
        type="button"
        className="workspace-status-sim"
        data-testid={`workspace-status-sim-${item.key}`}
        data-sim-state={item.state}
        data-status-priority={statusPriority}
        title={item.title}
        aria-expanded={open}
      >
        <span
          className="workspace-status-icon"
          data-status-tone={item.variant}
          data-status-pulsing={item.pulsing ? 'true' : undefined}
        >
          <PlatformGlyph platform={item.key} size={13} />
        </span>
        <span className="workspace-status-sim-text">{item.label}</span>
      </button>
    </Popover>
  );
}

/** @param {any} props */
export function VoiceStatusItem({
  voiceBadge,
  localVoiceEnabled,
  commentDefaultInput,
  onToggleLocalVoice,
  onToggleCommentVoice,
  onPrepareVoice,
  onOpenVoiceSettings,
}) {
  const [open, setOpen] = useState(false);
  const iconName = voiceBadge.state === 'error' ? 'MicOff' : 'Mic';
  const canRetryPrepare = voiceBadge.state === 'error' || voiceBadge.state === 'partial' || voiceBadge.state === 'idle';
  const statusPriority = voiceBadge.state === 'downloading' || voiceBadge.state === 'error' ? 'normal' : 'low';

  return (
    <Popover
      label="本地语音控制"
      placement="above"
      alignment="end"
      width={260}
      padding={2}
      isOpen={open}
      onOpenChange={setOpen}
      content={open && (
        <VStack gap={1.5} className="workspace-status-popover workspace-voice-popover" data-testid="workspace-voice-popover">
          <HStack align="center" gap={1.5} className="workspace-status-popover-head">
            <span
              className="workspace-status-icon"
              data-status-tone={voiceBadge.variant}
              data-status-pulsing={voiceBadge.pulsing ? 'true' : undefined}
            >
              <Glyph name={iconName} size={15} />
            </span>
            <VStack gap={0}>
              <Text size="sm" weight="medium">{voiceBadge.text}</Text>
              <Text size="xs" color="secondary">{voiceBadge.title}</Text>
            </VStack>
          </HStack>
          <Divider />
          <VStack gap={1} className="workspace-status-popover-switches">
            <Switch
              size="sm"
              label="本地实时语音"
              labelPosition="start"
              labelSpacing="spread"
              width="100%"
              data-testid="workspace-voice-toggle-local"
              value={localVoiceEnabled !== false}
              onChange={(/** @type {boolean} */ checked) => onToggleLocalVoice?.(checked)}
            />
            <Switch
              size="sm"
              label="默认使用语音评论"
              labelPosition="start"
              labelSpacing="spread"
              width="100%"
              data-testid="workspace-voice-toggle-comment"
              value={commentDefaultInput === 'voice'}
              onChange={(/** @type {boolean} */ checked) => onToggleCommentVoice?.(checked)}
            />
          </VStack>
          <Divider />
          <VStack gap={0.5} className="workspace-status-menu-list">
            {canRetryPrepare && (
              <ListRow
                compact
                className="workspace-status-menu-row"
                data-testid="workspace-voice-retry-prepare"
                icon={<Glyph name="RotateCcw" size={13} />}
                text="重新准备模型"
                onClick={() => onPrepareVoice?.()}
              />
            )}
            <ListRow
              compact
              className="workspace-status-menu-row"
              data-testid="workspace-voice-open-settings"
              icon={<Glyph name="Settings" size={13} />}
              text="更多语音设置"
              onClick={() => {
                setOpen(false);
                onOpenVoiceSettings?.();
              }}
            />
          </VStack>
        </VStack>
      )}
    >
      <button
        type="button"
        className="workspace-status-voice"
        data-testid="workspace-status-voice"
        data-voice-state={voiceBadge.state}
        data-status-priority={statusPriority}
        title={voiceBadge.title}
        aria-expanded={open}
      >
        <span
          className="workspace-status-icon"
          data-status-tone={voiceBadge.variant}
          data-status-pulsing={voiceBadge.pulsing ? 'true' : undefined}
        >
          <Glyph name={iconName} size={13} />
        </span>
        <span className="workspace-status-voice-text">{voiceBadge.text}</span>
      </button>
    </Popover>
  );
}
