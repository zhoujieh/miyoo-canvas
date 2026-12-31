// @ts-check
import React, { useMemo } from 'react';
import {
  Badge as RawBadge,
  SegmentedControl as RawSegmentedControl,
  SegmentedControlItem as RawSegmentedControlItem,
  Selector as RawSelector,
} from '../ui/controls';
import { ToolButton as RawToolButton } from '../ui';
import {
  NATIVE_PLATFORMS,
  NATIVE_PLATFORM_LABELS,
  RUNNER_MODE_LABELS,
  getRunnerDeviceOptions,
} from './runner-model.mjs';

const Badge = /** @type {import('react').ComponentType<any>} */ (RawBadge);
const SegmentedControl = /** @type {import('react').ComponentType<any>} */ (RawSegmentedControl);
const SegmentedControlItem = /** @type {import('react').ComponentType<any>} */ (RawSegmentedControlItem);
const Selector = /** @type {import('react').ComponentType<any>} */ (RawSelector);
const ToolButton = /** @type {import('react').ComponentType<any>} */ (RawToolButton);

/** @param {any} props */
function RunnerTopbarLeft({ state, entryOptions, showEntrySelector, canGoBack, canGoForward, onBack, onForward, onReload, onHome, onNativeBack, onNativeHome, onNativeReload, onChangeEntry }) {
  return (
    <div className="runner-topbar-left">
      {state.mode === 'native' ? (
        <div className="runner-nav-group">
          <ToolButton size={16} icon="ArrowLeft" label="模拟返回" onClick={onNativeBack} data-testid="runner-native-back" />
          <ToolButton size={16} icon="Home" label="回到桌面" onClick={onNativeHome} data-testid="runner-native-home" />
          <ToolButton size={16} icon="RefreshCw" label="重启应用" onClick={onNativeReload} data-testid="runner-native-reload" />
        </div>
      ) : (
        <div className="runner-nav-group">
          <ToolButton size={16} icon="ArrowLeft" label="返回" disabled={!canGoBack} onClick={onBack} data-testid="runner-nav-back" />
          <ToolButton size={16} icon="ArrowRight" label="前进" disabled={!canGoForward} onClick={onForward} data-testid="runner-nav-forward" />
          <ToolButton size={16} icon="RefreshCw" label="刷新" onClick={onReload} data-testid="runner-nav-reload" />
          <ToolButton size={16} icon="Home" label="首页" onClick={onHome} data-testid="runner-nav-home" />
        </div>
      )}
      {showEntrySelector && (
        <div className="runner-entry-selector" data-testid="runner-env-selector">
          <Selector
            label="切换环境"
            isLabelHidden
            size="sm"
            variant="ghost"
            value={state.entryId}
            options={entryOptions}
            onChange={(/** @type {string | null} */ next) => { if (next) onChangeEntry(next); }}
          />
        </div>
      )}
    </div>
  );
}

/** @param {any} props */
function RunnerModeSubControls({
  state, capabilities, isPublicReview, mobileOptions, tabletOptions,
  nativeDeviceOptions, selectedNativeDeviceId,
  onChangeNativePlatform, onChangeNativeDevice, onChangeH5Preset, onChangeTabletPreset, onToggleOrientation,
}) {
  if (state.mode === 'native' && !isPublicReview) {
    return (
      <div className="runner-sub-controls">
        <SegmentedControl
          label="端侧平台"
          size="sm"
          value={state.nativePlatform}
          onChange={(/** @type {string} */ next) => onChangeNativePlatform(next)}
        >
          {NATIVE_PLATFORMS.map(platform => {
            const configured = capabilities.nativeByPlatform.has(platform);
            const label = NATIVE_PLATFORM_LABELS[/** @type {keyof typeof NATIVE_PLATFORM_LABELS} */ (platform)];
            return (
              <SegmentedControlItem
                key={platform}
                value={platform}
                label={configured ? `${label} · 已配` : label}
                data-testid={`runner-platform-${platform}`}
              />
            );
          })}
        </SegmentedControl>
        {nativeDeviceOptions.length > 0 && (
          <div className="runner-native-device-selector" data-testid="runner-native-device-selector">
            <Selector
              label="设备类型"
              isLabelHidden
              size="sm"
              variant="ghost"
              value={selectedNativeDeviceId}
              options={nativeDeviceOptions}
              onChange={(/** @type {string | null} */ next) => { if (next) onChangeNativeDevice?.(next); }}
            />
          </div>
        )}
      </div>
    );
  }
  if (state.mode === 'h5' || state.mode === 'tablet') {
    const isTablet = state.mode === 'tablet';
    return (
      <div className="runner-sub-controls">
        <Selector
          label={isTablet ? '平板机型' : '手机机型'}
          isLabelHidden
          size="sm"
          variant="ghost"
          value={isTablet ? state.tabletPreset : state.h5Preset}
          options={isTablet ? tabletOptions : mobileOptions}
          onChange={(/** @type {string | null} */ next) => { if (next) (isTablet ? onChangeTabletPreset : onChangeH5Preset)(next); }}
        />
        <ToolButton
          size={16}
          icon="RotateCcw"
          label={state.orientation === 'landscape' ? '切回竖屏' : '旋转横屏'}
          selected={state.orientation === 'landscape'}
          onClick={onToggleOrientation}
          data-testid="runner-rotate-btn"
        />
      </div>
    );
  }
  return null;
}

/**
 * 多端体验独立全屏容器极简 48px 单层顶栏。
 * @param {any} props
 */
export function RunnerTopbar({
  state,
  capabilities,
  isPublicReview,
  canGoBack,
  canGoForward,
  stageScale,
  onBack,
  onForward,
  onReload,
  onHome,
  onNativeBack,
  onNativeHome,
  onNativeReload,
  onChangeMode,
  onChangeNativePlatform,
  nativeDeviceOptions = [],
  selectedNativeDeviceId = '',
  onChangeNativeDevice = null,
  onChangeEntry,
  onChangeH5Preset,
  onChangeTabletPreset,
  onToggleOrientation,
  showChatToggle = false,
  chatOpen = false,
  onToggleChat = null,
  onClose,
}) {
  const mobileOptions = useMemo(() => getRunnerDeviceOptions('mobile'), []);
  const tabletOptions = useMemo(() => getRunnerDeviceOptions('tablet'), []);
  const entryPool = state.mode === 'miniapp'
    ? capabilities.miniappEntries
    : (capabilities.webEntries.length > 0 ? capabilities.webEntries : capabilities.miniappEntries);
  const showEntrySelector = state.mode !== 'native' && entryPool.length > 1;
  const entryOptions = useMemo(
    () => entryPool.map((/** @type {any} */ item) => ({ value: item.id, label: item.label })),
    [entryPool],
  );
  const visibleModes = useMemo(() => {
    if (!isPublicReview) return ['native', 'miniapp', 'h5', 'tablet', 'pc'];
    return capabilities.hasMiniapp ? ['miniapp', 'h5', 'tablet', 'pc'] : ['h5', 'tablet', 'pc'];
  }, [isPublicReview, capabilities.hasMiniapp]);
  const showScaleBadge = Number.isFinite(stageScale) && stageScale < 1;

  return (
    <header className="runner-topbar" data-testid="runner-topbar">
      <RunnerTopbarLeft
        state={state}
        entryOptions={entryOptions}
        showEntrySelector={showEntrySelector}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        onBack={onBack}
        onForward={onForward}
        onReload={onReload}
        onHome={onHome}
        onNativeBack={onNativeBack}
        onNativeHome={onNativeHome}
        onNativeReload={onNativeReload}
        onChangeEntry={onChangeEntry}
      />

      <div className="runner-topbar-center">
        <SegmentedControl
          label="体验端"
          size="sm"
          value={state.mode}
          onChange={(/** @type {string} */ next) => onChangeMode(next)}
        >
          {visibleModes.map(modeKey => (
            <SegmentedControlItem
              key={modeKey}
              value={modeKey}
              label={RUNNER_MODE_LABELS[/** @type {keyof typeof RUNNER_MODE_LABELS} */ (modeKey)]}
              data-testid={`runner-mode-${modeKey}`}
            />
          ))}
        </SegmentedControl>
        <RunnerModeSubControls
          state={state}
          capabilities={capabilities}
          isPublicReview={isPublicReview}
          mobileOptions={mobileOptions}
          tabletOptions={tabletOptions}
          nativeDeviceOptions={nativeDeviceOptions}
          selectedNativeDeviceId={selectedNativeDeviceId}
          onChangeNativePlatform={onChangeNativePlatform}
          onChangeNativeDevice={onChangeNativeDevice}
          onChangeH5Preset={onChangeH5Preset}
          onChangeTabletPreset={onChangeTabletPreset}
          onToggleOrientation={onToggleOrientation}
        />
      </div>

      <div className="runner-topbar-right">
        {showScaleBadge && (
          <span data-testid="runner-scale-badge">
            <Badge variant="neutral" label={`${Math.round(stageScale * 100)}%`} />
          </span>
        )}
        {showChatToggle && (
          <ToolButton
            size={16}
            icon="MessagesSquare"
            label={chatOpen ? '收起 AI 聊天' : '展开 AI 聊天'}
            selected={chatOpen}
            onClick={onToggleChat}
            data-testid="runner-chat-toggle"
          />
        )}
        <ToolButton size={16} icon="X" label="关闭多端体验" onClick={onClose} data-testid="runner-close-btn" />
      </div>
    </header>
  );
}
