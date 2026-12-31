// @ts-check
import React, { useState } from 'react';
import {
  Divider as RawDivider,
  HStack,
  IconButton as RawIconButton,
  Popover as RawPopover,
  Switch as RawSwitch,
  VStack,
} from '../ui/workspace-controls';
import { ListRow as RawListRow } from '../ui/workspace-ui';
import { SlidingHighlightList } from '../ui/sliding-highlight';
import { Glyph as RawGlyph, PlatformGlyph as RawPlatformGlyph } from '../ui/icons';

const Divider = /** @type {import('react').ComponentType<any>} */ (RawDivider);
const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
const Popover = /** @type {import('react').ComponentType<any>} */ (RawPopover);
const Switch = /** @type {import('react').ComponentType<any>} */ (RawSwitch);
const ListRow = /** @type {import('react').ComponentType<any>} */ (RawListRow);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
const PlatformGlyph = /** @type {import('react').ComponentType<any>} */ (RawPlatformGlyph);

const STATUS_POPOVER_WIDTH = 228;

/**
 * 将 AVD 等带下划线与 ABI 后缀的技术标识整理为可读设备名
 * @param {string} rawName
 * @param {string} fallbackLabel
 */
export function formatSimulatorDeviceTitle(rawName, fallbackLabel) {
  const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
  if (!trimmed) return fallbackLabel;
  if (!trimmed.includes('_')) return trimmed;
  const cleaned = trimmed
    .replace(/_(?:arm64-v8a|armeabi-v7a|x86_64|x86)$/i, '')
    .replace(/_API_\d+$/i, '')
    .replace(/_+/g, ' ')
    .trim();
  return cleaned || fallbackLabel;
}

/** @param {any} voiceBadge */
function resolveVoiceStatusShortLabel(voiceBadge) {
  if (!voiceBadge) return '';
  if (voiceBadge.state === 'ready') return '就绪';
  if (voiceBadge.state === 'downloading') {
    const match = /\d+%/.exec(String(voiceBadge.text || ''));
    return match ? `准备中 ${match[0]}` : '准备中…';
  }
  if (voiceBadge.state === 'partial') return '待补全';
  if (voiceBadge.state === 'error') return '准备失败';
  return '待准备';
}

/** @param {any} props */
function SimulatorPopoverContent({ item, busy, busyAction, actionError, onRefresh, onAction }) {
  const showOpenWindow = Boolean(item.canOpenWindow && item.state === 'booted');
  const titleText = formatSimulatorDeviceTitle(item.primaryDevice, item.label);
  const noteLine = item.phaseMessage
    || (!item.primaryDevice && item.availableCount > 0 ? `可用设备 ${item.availableCount} 台` : '');
  const hasActions = showOpenWindow || item.canStart || item.canStop;

  return (
    <VStack gap={1} className="workspace-status-popover workspace-sim-popover" data-testid={`workspace-sim-popover-${item.key}`}>
      <HStack align="center" justify="between" gap={1} className="workspace-status-popover-head">
        <HStack align="center" gap={1} className="workspace-status-popover-title-wrap">
          <span
            className="workspace-status-icon"
            data-status-tone={item.variant}
            data-status-pulsing={item.pulsing ? 'true' : undefined}
          >
            <PlatformGlyph platform={item.key} size={12} />
          </span>
          <span className="workspace-status-popover-group-label" title={item.primaryDevice || item.label}>
            {titleText}
          </span>
        </HStack>
        <HStack align="center" gap={0.5} className="workspace-status-popover-head-end">
          <span className="workspace-status-popover-meta" data-status-tone={item.variant}>
            {item.stateText}
          </span>
          <IconButton
            size="sm"
            variant="ghost"
            className="workspace-status-popover-refresh"
            label={`刷新 ${item.label} 状态`}
            isDisabled={busy}
            icon={<Glyph name="RefreshCw" size={12} />}
            data-testid={`workspace-sim-refresh-${item.key}`}
            onClick={() => onRefresh?.(true)}
          />
        </HStack>
      </HStack>
      {hasActions && (
        <>
          <Divider />
          <SlidingHighlightList className="workspace-status-menu-list" itemSelector=".ui-list-row">
            {showOpenWindow && (
              <ListRow
                compact
                className="workspace-status-menu-row"
                data-testid={`workspace-sim-open-window-${item.key}`}
                disabled={busy}
                icon={<Glyph name="ExternalLink" size={14} />}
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
                icon={<Glyph name="Play" size={14} />}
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
                icon={<Glyph name="Square" size={14} />}
                text={busyAction === `${item.key}:stop` ? '正在停止…' : '停止模拟器'}
                onClick={() => onAction?.(item.key, 'stop')}
              />
            )}
          </SlidingHighlightList>
        </>
      )}
      {(noteLine || item.hasOnlyPhysicalAndroid || item.error || actionError) && (
        <VStack gap={0.5} className="workspace-status-popover-foot">
          {noteLine && (
            <span className="workspace-status-popover-note">{noteLine}</span>
          )}
          {item.hasOnlyPhysicalAndroid && (
            <span className="workspace-status-popover-note">当前为 USB 真机，状态栏不会停止真机</span>
          )}
          {(item.error || actionError) && (
            <div className="workspace-sim-error" role="alert">
              {actionError || item.error}
            </div>
          )}
        </VStack>
      )}
    </VStack>
  );
}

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

  return (
    <Popover
      label={`${item.label} 模拟器控制`}
      placement="above"
      alignment="end"
      width={STATUS_POPOVER_WIDTH}
      padding={1.5}
      isOpen={open}
      onOpenChange={handleOpenChange}
      content={(
        <SimulatorPopoverContent
          item={item}
          busy={busy}
          busyAction={busyAction}
          actionError={actionError}
          onRefresh={onRefresh}
          onAction={onAction}
        />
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
  const shortStatus = resolveVoiceStatusShortLabel(voiceBadge);

  return (
    <Popover
      label="本地语音控制"
      placement="above"
      alignment="end"
      width={STATUS_POPOVER_WIDTH}
      padding={1.5}
      isOpen={open}
      onOpenChange={setOpen}
      content={(
        <VStack gap={1} className="workspace-status-popover workspace-voice-popover" data-testid="workspace-voice-popover">
          <HStack align="center" justify="between" gap={1} className="workspace-status-popover-head">
            <HStack align="center" gap={1} className="workspace-status-popover-title-wrap">
              <span
                className="workspace-status-icon"
                data-status-tone={voiceBadge.variant}
                data-status-pulsing={voiceBadge.pulsing ? 'true' : undefined}
              >
                <Glyph name={iconName} size={12} />
              </span>
              <span className="workspace-status-popover-group-label">本地语音</span>
            </HStack>
            <span className="workspace-status-popover-meta" data-status-tone={voiceBadge.variant}>
              {shortStatus}
            </span>
          </HStack>
          <Divider />
          <VStack gap={0} className="workspace-status-popover-switches">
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
          {voiceBadge.state === 'error' && voiceBadge.title && (
            <div className="workspace-sim-error" role="alert">
              {voiceBadge.title}
            </div>
          )}
          <Divider />
          <SlidingHighlightList className="workspace-status-menu-list" itemSelector=".ui-list-row">
            {canRetryPrepare && (
              <ListRow
                compact
                className="workspace-status-menu-row"
                data-testid="workspace-voice-retry-prepare"
                icon={<Glyph name="RotateCcw" size={14} />}
                text="重新准备模型"
                onClick={() => onPrepareVoice?.()}
              />
            )}
            <ListRow
              compact
              className="workspace-status-menu-row"
              data-testid="workspace-voice-open-settings"
              icon={<Glyph name="Settings" size={14} />}
              text="更多语音设置"
              onClick={() => {
                setOpen(false);
                onOpenVoiceSettings?.();
              }}
            />
          </SlidingHighlightList>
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
