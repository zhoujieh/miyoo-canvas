// @ts-check
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Glyph as RawGlyph } from '../ui/icons';
import { Button as RawButton, HStack, IconButton as RawIconButton, Popover as RawPopover, StatusDot as RawStatusDot, Text as RawText, VStack } from '../ui/controls';
import { WorkspaceSlot } from './workspace-slots';
import { Presence as RawPresence } from '../ui/motion';
import { Pill as RawPill } from '../ui';
import { projectUrl, withPageTokenHeaders } from '../canvas/project-path.mjs';
import { preferencesStore } from './preferences.mjs';
import { useLocalVoiceStatus } from './global-settings-runtime.mjs';

const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
const Popover = /** @type {import('react').ComponentType<any>} */ (RawPopover);
const StatusDot = /** @type {import('react').ComponentType<any>} */ (RawStatusDot);
const Text = /** @type {import('react').ComponentType<any>} */ (RawText);
const Presence = /** @type {import('react').ComponentType<any>} */ (RawPresence);
const Pill = /** @type {import('react').ComponentType<any>} */ (RawPill);

/** @param {Response} res */
async function safeParseStatusJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

const SIM_STATUS_STALE_MS = 15_000;
const SIM_EVENT_THROTTLE_MS = 200;
const NATIVE_SIM_CHANGED_EVENT = 'miyoo:native-simulators-changed';
/** @type {Record<string, string>} */
const SIM_PLATFORM_LABELS = {
  ios: 'iOS',
  android: 'Android',
  harmony: 'Harmony',
};
const SIM_PLATFORM_ORDER = ['ios', 'android', 'harmony'];
const ANDROID_EMULATOR_ID_RE = /^emulator-\d+$/;

const defaultVoicePrefSnapshot = { localVoiceEnabled: true };
/** @param {() => void} listener */
const subscribeVoicePref = listener => (preferencesStore ? preferencesStore.subscribe(listener) : () => {});
const getVoicePrefSnapshot = () => (preferencesStore ? preferencesStore.getSnapshot() : defaultVoicePrefSnapshot);
const getServerVoicePrefSnapshot = () => defaultVoicePrefSnapshot;

/** @param {{ connected?: boolean, hasAgents?: boolean }} props */
export function ConnectionStatus({ connected, hasAgents: _hasAgents = false }) {
  const isConnected = Boolean(connected);
  const label = isConnected ? '服务正常' : '服务断开';
  const title = isConnected ? '本地画布服务正常' : '本地画布服务断开';
  return (
    <span className="workspace-status-connection" data-connected={isConnected ? 'true' : 'false'}
      role="status" aria-label={label} title={title}>
      <StatusDot variant={isConnected ? 'success' : 'error'} label={label} />
      <span className="workspace-status-label">{label}</span>
    </span>
  );
}

/** @param {any[]} [agents] */
export function formatAgentStatusSummary(agents = []) {
  const list = Array.isArray(agents) ? agents : [];
  if (list.length === 0) return null;
  const working = list.filter(agent => agent?.status === 'working' || agent?.status === 'busy' || agent?.active);
  if (working.length > 0) {
    const names = working.map(agent => agent.displayName || agent.name || agent.agentId).filter(Boolean);
    const primary = names[0] || 'AI';
    const text = working.length === 1 ? `${primary} 正在处理…` : `${primary} 等 ${working.length} 个 AI 正在处理…`;
    return { active: true, count: working.length, text, compactText: `${working.length} 处理中` };
  }
  return {
    active: false,
    count: list.length,
    text: `${list.length} 个 Agent 在线`,
    compactText: `${list.length} 在线`,
  };
}

/** @param {any} [voiceSummary] @param {{ localVoiceEnabled?: boolean, loaded?: boolean }} [options] */
export function formatVoiceStatusBarSummary(voiceSummary = null, { localVoiceEnabled = true, loaded = true } = {}) {
  if (!localVoiceEnabled || !loaded || !voiceSummary || voiceSummary.isUnsupported || voiceSummary.state === 'unsupported') {
    return null;
  }
  if (voiceSummary.state === 'ready') {
    return {
      state: 'ready',
      variant: 'success',
      pulsing: false,
      text: '语音就绪',
      title: voiceSummary.detail || voiceSummary.label || '本地实时语音已就绪',
    };
  }
  if (voiceSummary.state === 'downloading') {
    const pct = Number(voiceSummary.progressPercent) || 0;
    return {
      state: 'downloading',
      variant: 'accent',
      pulsing: true,
      text: pct > 0 ? `语音准备中 ${pct}%` : '语音准备中…',
      title: voiceSummary.detail || voiceSummary.label || '正在准备本地语音模型',
    };
  }
  if (voiceSummary.state === 'partial') {
    return {
      state: 'partial',
      variant: 'warning',
      pulsing: false,
      text: '语音待补全',
      title: voiceSummary.detail || voiceSummary.label || '顺句小模型待准备',
    };
  }
  if (voiceSummary.state === 'error') {
    return {
      state: 'error',
      variant: 'error',
      pulsing: false,
      text: '语音失败',
      title: voiceSummary.detail || voiceSummary.label || '本地语音模型准备失败',
    };
  }
  return {
    state: 'idle',
    variant: 'neutral',
    pulsing: false,
    text: '语音待准备',
    title: voiceSummary.detail || voiceSummary.label || '本地语音模型待准备',
  };
}

/** @param {string} platformKey @param {string} action @param {any} info */
export function canPerformSimulatorAction(platformKey, action, info) {
  if (!info?.installed) return false;
  if (platformKey !== 'ios' && platformKey !== 'android') return false;
  if (action === 'start') {
    return info.state !== 'booted' && info.state !== 'booting' && info.state !== 'unavailable';
  }
  if (action === 'stop') {
    if (info.state !== 'booted') return false;
    if (platformKey === 'android') {
      const devices = Array.isArray(info.devices) ? info.devices : [];
      return devices.some((/** @type {any} */ d) => d?.isPhysical === false || ANDROID_EMULATOR_ID_RE.test(String(d?.id ?? '')));
    }
    return true;
  }
  if (action === 'open-window') {
    return platformKey === 'ios';
  }
  return false;
}

/** @param {any} [simStatus] */
export function formatSimulatorStatusItems(simStatus = null) {
  const platforms = simStatus?.platforms;
  if (!platforms || typeof platforms !== 'object') return [];
  const items = [];
  for (const key of SIM_PLATFORM_ORDER) {
    const info = platforms[key];
    if (!info || !info.installed) continue;
    const state = info.state || 'unavailable';
    const hasError = Boolean(info.error);
    let variant = 'neutral';
    let pulsing = false;
    let stateText = '未启动';
    if (state === 'booting') {
      variant = 'accent';
      pulsing = true;
      stateText = '启动中…';
    } else if (state === 'booted') {
      variant = hasError ? 'error' : 'success';
      stateText = '运行中';
    } else if (hasError) {
      variant = 'error';
      stateText = '异常';
    } else if (state === 'unavailable') {
      variant = 'neutral';
      stateText = '不可用';
    }
    const devices = Array.isArray(info.devices) ? info.devices : [];
    const primaryDevice = info.activeDeviceName
      || devices[0]?.name
      || devices[0]?.id
      || '';
    const hasOnlyPhysicalAndroid = key === 'android'
      && state === 'booted'
      && devices.length > 0
      && !devices.some((/** @type {any} */ d) => d?.isPhysical === false || ANDROID_EMULATOR_ID_RE.test(String(d?.id ?? '')));
    items.push({
      key,
      label: SIM_PLATFORM_LABELS[key] || key,
      state,
      phase: info.phase || 'idle',
      phaseMessage: info.phaseMessage || '',
      variant,
      pulsing,
      stateText,
      primaryDevice,
      devices,
      availableCount: Number(info.availableCount) || 0,
      error: info.error || '',
      hasOnlyPhysicalAndroid,
      canStart: canPerformSimulatorAction(key, 'start', info),
      canStop: canPerformSimulatorAction(key, 'stop', info),
      canOpenWindow: canPerformSimulatorAction(key, 'open-window', info),
      title: `${SIM_PLATFORM_LABELS[key] || key} 模拟器：${stateText}${primaryDevice ? ` · ${primaryDevice}` : ''}${info.error ? `（${info.error}）` : ''}`,
    });
  }
  return items;
}

/** @param {any} props */
function SimulatorStatusItem({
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
  const detailLine = item.phaseMessage
    || (item.state === 'booted' && item.primaryDevice
      ? item.primaryDevice
      : (item.availableCount > 0 ? `可用设备 ${item.availableCount} 台` : '暂无可用模拟器'));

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
        <VStack gap={2} className="workspace-sim-popover" data-testid={`workspace-sim-popover-${item.key}`}>
          <HStack align="center" justify="between" gap={2}>
            <HStack align="center" gap={1.5}>
              <StatusDot variant={item.variant} isPulsing={item.pulsing} label={item.stateText} />
              <Text size="sm" weight="medium">{item.label}</Text>
              <Text size="xs" color="secondary">{item.stateText}</Text>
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
          <VStack gap={1}>
            <Text size="xs" color="secondary">{detailLine}</Text>
            {item.hasOnlyPhysicalAndroid && (
              <Text size="xs" color="secondary">当前为 USB 真机，状态栏不会停止真机</Text>
            )}
            {(item.error || actionError) && (
              <div className="workspace-sim-error" role="alert">
                {actionError || item.error}
              </div>
            )}
          </VStack>
          <HStack gap={1.5} wrap="wrap">
            {item.canStart && (
              <Button
                size="sm"
                variant="secondary"
                label="启动"
                isLoading={busyAction === `${item.key}:start`}
                isDisabled={busy}
                data-testid={`workspace-sim-start-${item.key}`}
                onClick={() => onAction?.(item.key, 'start')}
              />
            )}
            {item.canStop && (
              <Button
                size="sm"
                variant="ghost"
                label="停止"
                isLoading={busyAction === `${item.key}:stop`}
                isDisabled={busy}
                data-testid={`workspace-sim-stop-${item.key}`}
                onClick={() => onAction?.(item.key, 'stop')}
              />
            )}
            {item.canOpenWindow && (
              <Button
                size="sm"
                variant="ghost"
                label="打开窗口"
                isLoading={busyAction === `${item.key}:open-window`}
                isDisabled={busy}
                data-testid={`workspace-sim-open-window-${item.key}`}
                onClick={() => onAction?.(item.key, 'open-window')}
              />
            )}
          </HStack>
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
        <StatusDot variant={item.variant} isPulsing={item.pulsing} label={item.title} />
        <span className="workspace-status-sim-text">{item.label}</span>
      </button>
    </Popover>
  );
}

/**
 * 右列极细底部实时状态栏
 * @param {any} [props]
 */
export function StatusBar({
  connected = true,
  hasAgents = false,
  agents = [],
  registry = null,
  message = '',
  showConnectionStatus = true,
  isPublicReview = false,
  projectId = null,
  voiceStatus = undefined,
  simulatorStatus = undefined,
  onOpenVoiceSettings = null,
  hidden = false,
} = {}) {
  const { localVoiceEnabled } = useSyncExternalStore(
    subscribeVoicePref,
    getVoicePrefSnapshot,
    getServerVoicePrefSnapshot,
  );
  const autoVoiceEnabled = Boolean(!hidden && !isPublicReview && projectId && voiceStatus === undefined && localVoiceEnabled !== false);
  const localVoiceRuntime = useLocalVoiceStatus({
    enabled: autoVoiceEnabled,
    isPublicReview: isPublicReview || !autoVoiceEnabled,
    projectId,
  });
  const derivedVoiceStatus = useMemo(
    () => (voiceStatus !== undefined
      ? voiceStatus
      : formatVoiceStatusBarSummary(localVoiceRuntime.voiceSummary, {
        localVoiceEnabled: localVoiceEnabled !== false,
        loaded: localVoiceRuntime.loaded,
      })),
    [voiceStatus, localVoiceRuntime.voiceSummary, localVoiceRuntime.loaded, localVoiceEnabled],
  );

  const autoSimEnabled = Boolean(!hidden && !isPublicReview && projectId && simulatorStatus === undefined);
  const [fetchedSimStatus, setFetchedSimStatus] = useState(/** @type {any} */ (null));
  const [simBusyAction, setSimBusyAction] = useState('');
  const [simActionErrors, setSimActionErrors] = useState(/** @type {Record<string, string>} */ ({}));
  const lastSimFetchAtRef = useRef(0);
  const simFetchInflightRef = useRef(false);
  const simRefreshQueuedRef = useRef(false);
  /** @type {import('react').MutableRefObject<ReturnType<typeof setTimeout> | null>} */
  const simEventTimerRef = useRef(null);

  const fetchSimulatorStatus = useCallback(async (force = false) => {
    if (!autoSimEnabled) return;
    if (simFetchInflightRef.current) {
      if (force) simRefreshQueuedRef.current = true;
      return;
    }
    simFetchInflightRef.current = true;
    lastSimFetchAtRef.current = Date.now();
    try {
      const url = projectUrl(`/api/native-simulators/status${force ? '?refresh=1' : ''}`);
      const res = await fetch(url, {
        method: 'GET',
        headers: withPageTokenHeaders(),
      });
      if (!res.ok) return;
      const payload = await safeParseStatusJson(res);
      if (payload?.ok && payload?.platforms) {
        setFetchedSimStatus(payload);
      }
    } catch {
      // 状态栏探测失败静默忽略，不打扰画布主流程
    } finally {
      simFetchInflightRef.current = false;
      if (simRefreshQueuedRef.current) {
        simRefreshQueuedRef.current = false;
        void fetchSimulatorStatus(true);
      }
    }
  }, [autoSimEnabled]);

  useEffect(() => {
    if (!autoSimEnabled) return undefined;
    void fetchSimulatorStatus(false);
    const hasDoc = typeof document !== 'undefined';
    const hasWin = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void fetchSimulatorStatus(false);
      }
    };
    const handleSimChanged = () => {
      if (simEventTimerRef.current) return;
      simEventTimerRef.current = setTimeout(() => {
        simEventTimerRef.current = null;
        void fetchSimulatorStatus(true);
      }, SIM_EVENT_THROTTLE_MS);
    };
    if (hasDoc) document.addEventListener('visibilitychange', handleVisibility);
    if (hasWin) window.addEventListener(NATIVE_SIM_CHANGED_EVENT, handleSimChanged);
    return () => {
      if (hasDoc) document.removeEventListener('visibilitychange', handleVisibility);
      if (hasWin) window.removeEventListener(NATIVE_SIM_CHANGED_EVENT, handleSimChanged);
      if (simEventTimerRef.current) {
        clearTimeout(simEventTimerRef.current);
        simEventTimerRef.current = null;
      }
    };
  }, [autoSimEnabled, fetchSimulatorStatus]);

  const handleSimulatorOpen = useCallback(() => {
    if (!autoSimEnabled) return;
    if (Date.now() - lastSimFetchAtRef.current >= SIM_STATUS_STALE_MS || !fetchedSimStatus) {
      void fetchSimulatorStatus(false);
    }
  }, [autoSimEnabled, fetchedSimStatus, fetchSimulatorStatus]);

  const handleSimulatorAction = useCallback(async (/** @type {string} */ platform, /** @type {string} */ action) => {
    if (isPublicReview || simBusyAction) return;
    const key = `${platform}:${action}`;
    setSimBusyAction(key);
    setSimActionErrors(prev => (prev[platform] ? { ...prev, [platform]: '' } : prev));
    try {
      const res = await fetch(projectUrl('/api/native-simulators/action'), {
        method: 'POST',
        headers: withPageTokenHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ platform, action }),
      });
      const payload = await safeParseStatusJson(res);
      if (!res.ok || !payload?.ok) {
        setSimActionErrors(prev => ({
          ...prev,
          [platform]: payload?.message || '操作失败，请稍后重试',
        }));
      }
    } catch (err) {
      const errorObj = /** @type {any} */ (err);
      setSimActionErrors(prev => ({
        ...prev,
        [platform]: errorObj?.message || '网络请求失败',
      }));
    } finally {
      setSimBusyAction('');
      void fetchSimulatorStatus(true);
    }
  }, [isPublicReview, simBusyAction, fetchSimulatorStatus]);

  const effectiveSimStatus = simulatorStatus !== undefined ? simulatorStatus : fetchedSimStatus;
  const simulatorItems = useMemo(
    () => (isPublicReview ? [] : formatSimulatorStatusItems(effectiveSimStatus)),
    [isPublicReview, effectiveSimStatus],
  );

  if (hidden) return null;
  const toast = typeof message === 'string'
    ? (message ? { text: message } : null)
    : (message?.text ? message : null);
  const agentSummary = formatAgentStatusSummary(agents);
  const voiceBadge = !isPublicReview ? derivedVoiceStatus : null;

  return (
    <footer className="workspace-statusbar" aria-label="工作区状态" data-testid="workspace-statusbar">
      <WorkspaceSlot name="status-left" registry={registry} className="workspace-status-segment workspace-status-segment--left" />
      <WorkspaceSlot name="status-right" registry={registry} className="workspace-status-segment workspace-status-segment--right">
        {agentSummary && (
          <span className="workspace-status-agent" data-active={agentSummary.active ? 'true' : undefined}
            data-status-priority={agentSummary.active ? 'normal' : 'low'}
            title={agentSummary.text}>
            <StatusDot
              variant={agentSummary.active ? 'accent' : 'neutral'}
              isPulsing={agentSummary.active}
              label={agentSummary.text}
            />
            <span className="workspace-status-agent-text">{agentSummary.text}</span>
          </span>
        )}
        {simulatorItems.map(item => (
          <SimulatorStatusItem
            key={item.key}
            item={item}
            busyAction={simBusyAction}
            actionError={simActionErrors[item.key] || ''}
            onOpen={handleSimulatorOpen}
            onRefresh={fetchSimulatorStatus}
            onAction={handleSimulatorAction}
          />
        ))}
        {voiceBadge && (
          <button
            type="button"
            className="workspace-status-voice"
            data-testid="workspace-status-voice"
            data-voice-state={voiceBadge.state}
            data-status-priority={voiceBadge.state === 'downloading' || voiceBadge.state === 'error' ? 'normal' : 'low'}
            title={voiceBadge.title}
            onClick={() => onOpenVoiceSettings?.()}
          >
            <StatusDot
              variant={voiceBadge.variant}
              isPulsing={voiceBadge.pulsing}
              label={voiceBadge.text}
            />
            <span className="workspace-status-voice-text">{voiceBadge.text}</span>
          </button>
        )}
        {showConnectionStatus && <ConnectionStatus connected={connected} hasAgents={hasAgents || Boolean(agentSummary)} />}
      </WorkspaceSlot>
      <div className="workspace-toast-anchor" role="status" aria-live="polite" data-testid="workspace-toast-region">
        <Presence show={Boolean(toast)} as="div" motion="notice">
          {toast && (
            <Pill className="workspace-pill workspace-toast" data-testid="workspace-toast"
              data-toast-kind={toast.kind || undefined}>
              <span className="workspace-toast-text">{toast.text}</span>
              {toast.action && (
                <Button size="sm" variant="ghost" className="workspace-toast-action"
                  data-testid="workspace-toast-action"
                  isDisabled={Boolean(toast.action.disabled)}
                  onClick={toast.action.onClick}>
                  {toast.action.label}
                </Button>
              )}
              {toast.onClose && (
                <IconButton size="sm" variant="ghost" className="workspace-toast-close"
                  data-testid="workspace-toast-close"
                  label="关闭提示"
                  icon={<Glyph name="X" size={14} />}
                  onClick={toast.onClose} />
              )}
            </Pill>
          )}
        </Presence>
      </div>
    </footer>
  );
}
