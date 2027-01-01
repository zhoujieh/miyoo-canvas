// @ts-check
import React, { Suspense } from 'react';
import { Button as RawButton, Text as RawText } from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { PageRecovery } from '../board/board-bridge';
import { LazyNativeLiveContainer, getResolvedNativeLiveContainer, imageUrl } from '../board/board-content-layers';
import { DeviceFrame } from '../board/device-frame';
import { NATIVE_PLATFORM_LABELS } from './runner-model.mjs';

const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const Text = /** @type {import('react').ComponentType<any>} */ (RawText);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

/** @param {any} props */
function NativeSimulatorEmptyGuide({ platform, simStatus, loadingStatus, onRefreshStatus, onSwitchToWeb, hasWebFallback }) {
  const label = NATIVE_PLATFORM_LABELS[/** @type {keyof typeof NATIVE_PLATFORM_LABELS} */ (platform)] || platform;
  const platformStatus = simStatus?.[platform] ?? null;
  const devices = Array.isArray(platformStatus?.devices) ? platformStatus.devices : [];
  const availableText = devices.length > 0
    ? `已检测到 ${devices.length} 台本机 ${label} 模拟器（如 ${devices[0]?.name || devices[0]?.id}）`
    : (platform === 'harmony'
      ? '鸿蒙端侧预览需在项目配置 nativeApps.harmony 与 DevEco Previewer'
      : `暂未检测到可用的本机 ${label} 模拟器或应用标识`);

  return (
    <div className="runner-empty-guide" data-testid="runner-native-empty">
      <div className="runner-empty-icon">
        <Glyph name="Smartphone" size={28} />
      </div>
      <Text as="h3" className="runner-empty-title">{`${label} 端暂未配置应用标识`}</Text>
      <Text className="runner-empty-desc">{availableText}</Text>
      <Text className="runner-empty-hint">{`可在 canvas.json 或 profile.json 的 nativeApps.${platform} 中配置 bundleId / appId`}</Text>
      <div className="runner-empty-actions">
        <Button size="sm" variant="secondary" onClick={onRefreshStatus} isDisabled={loadingStatus}>
          {loadingStatus ? '正在检测…' : '重新检测模拟器'}
        </Button>
        {hasWebFallback && (
          <Button size="sm" variant="primary" onClick={onSwitchToWeb}>
            切到 H5 预览
          </Button>
        )}
      </div>
    </div>
  );
}

/** @param {any} props */
export function RunnerStageContent({
  state, isPublicReview, hasNativeConfig, board, source, nativeTarget, nativePoster, nativeActionRef,
  simStatus, loadingSimStatus, onRefreshSimStatus, capabilities, onSwitchToWeb,
  runnerPagesRef, runnerBridges, frameOverride, frameReloadKey, adaptive, shellW, shellH, stageScale,
}) {
  const bezelStyle = /** @type {import('react').CSSProperties} */ ({
    width: shellW,
    height: shellH,
    '--board-radius': `${board?.device?.radius ?? 0}px`,
    '--board-outline-idle': 'var(--hairline-width)',
  });

  if (state.mode === 'native' && !isPublicReview) {
    if (!hasNativeConfig || !board) {
      return (
        <NativeSimulatorEmptyGuide
          platform={state.nativePlatform}
          simStatus={simStatus}
          loadingStatus={loadingSimStatus}
          onRefreshStatus={onRefreshSimStatus}
          hasWebFallback={capabilities.hasWeb || capabilities.hasMiniapp}
          onSwitchToWeb={onSwitchToWeb}
        />
      );
    }
    const posterUrl = nativePoster ? imageUrl(nativePoster) : null;
    const NativeContainer = getResolvedNativeLiveContainer() ?? LazyNativeLiveContainer;
    return (
      <div className="runner-scale-wrapper" style={{ width: Math.round(shellW * stageScale), height: Math.round(shellH * stageScale) }}>
        <div className="runner-scale-inner" style={{ width: shellW, height: shellH, transform: stageScale < 1 ? `scale(${stageScale})` : undefined }}>
          <div className="board-surface runner-device-bezel" style={bezelStyle}>
            <div className="device-screen" data-device={board.device.kind} data-board-theme={board.theme} data-surface-kind="native-app" style={{ width: shellW, height: shellH }}>
              <Suspense fallback={null}>
                <NativeContainer
                  key={`${board.id}:${state.nativePlatform}:${nativeTarget?.deviceId || 'auto'}`}
                  board={board}
                  posterUrl={posterUrl}
                  rawSrc={nativePoster || ''}
                  selected
                  visible
                  interactive
                  mode="preview"
                  isPublicReview={false}
                  stageScale={stageScale}
                  nativeTarget={nativeTarget}
                  actionRef={nativeActionRef}
                />
              </Suspense>
            </div>
          </div>
        </div>
      </div>
    );
  }
  if (!board || !source) {
    if (state.mode === 'miniapp') {
      return (
        <div className="runner-empty-guide" data-testid="runner-miniapp-empty">
          <div className="runner-empty-icon"><Glyph name="Smartphone" size={28} /></div>
          <Text as="h3" className="runner-empty-title">暂未接入小程序预览服务</Text>
          <Text className="runner-empty-desc">可在 profile.json 绑定小程序预览服务或在画布接入小程序源</Text>
          {capabilities?.hasWeb && (
            <div className="runner-empty-actions">
              <Button size="sm" variant="primary" onClick={onSwitchToWeb}>
                切到 H5 预览
              </Button>
            </div>
          )}
        </div>
      );
    }
    const unboundIds = Array.isArray(capabilities?.unboundServiceIds) ? capabilities.unboundServiceIds : [];
    const hasUnbound = unboundIds.length > 0;
    return (
      <div className="runner-empty-guide" data-testid="runner-web-empty">
        <div className="runner-empty-icon"><Glyph name="MonitorSmartphone" size={28} /></div>
        <Text as="h3" className="runner-empty-title">
          {hasUnbound ? '本地开发服务尚未绑定' : '当前端暂无可预览内容'}
        </Text>
        <Text className="runner-empty-desc">
          {hasUnbound
            ? `当前画布引用的服务（${unboundIds.join('、')}）尚未绑定本地开发地址`
            : '请先绑定本地开发服务或添加对应画板后再体验'}
        </Text>
      </div>
    );
  }
  const frameEl = (
    <DeviceFrame
      board={board}
      source={source}
      display="live"
      interactive
      mode="preview"
      bridges={runnerBridges}
      isPublicReview={isPublicReview}
      selected
      visible
      frameOverride={frameOverride}
      disableSnapshots
      frameReloadKey={frameReloadKey}
      fillContainer={adaptive}
    />
  );
  return (
    <PageRecovery.Provider value={/** @type {any} */ (runnerPagesRef.current)}>
      <div
        className={adaptive ? 'runner-scale-wrapper runner-scale-wrapper--adaptive' : 'runner-scale-wrapper'}
        style={adaptive ? undefined : { width: Math.round(shellW * stageScale), height: Math.round(shellH * stageScale) }}
      >
        <div
          className={adaptive ? 'runner-scale-inner runner-scale-inner--adaptive' : 'runner-scale-inner'}
          style={adaptive ? undefined : { width: shellW, height: shellH, transform: stageScale < 1 ? `scale(${stageScale})` : undefined }}
        >
          {adaptive ? frameEl : (
            <div className="board-surface runner-device-bezel" style={bezelStyle}>
              {frameEl}
            </div>
          )}
        </div>
      </div>
    </PageRecovery.Provider>
  );
}
