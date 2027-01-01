// @ts-check
import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Glyph as RawGlyph } from '../ui/icons';
import {
  LazyCompanionSessionCard,
  getResolvedCompanionSessionCard,
} from '../agents/companion-session-card-loader.mjs';
import { companionStreamStore } from '../agents/companion-stream-store.mjs';
import { hasInFlightPaneTurn, usePaneThreadController } from '../agents/use-pane-thread-controller.mjs';
import { WORKSPACE_PANE_IDS, buildPaneThreadKey } from '@miyoo/schema/surface-model';
import { NATIVE_PLATFORM_LABELS, RUNNER_MODE_LABELS } from './runner-model.mjs';

export const RUNNER_CHAT_THREAD_KEY = buildPaneThreadKey(WORKSPACE_PANE_IDS.MULTI_DEVICE_RUNNER);
export const RUNNER_CHAT_WIDTH_STORAGE_KEY = 'miyoo:runner-chat-width';
export const RUNNER_CHAT_DEFAULT_WIDTH = 440;
export const RUNNER_CHAT_MIN_WIDTH = 320;
export const RUNNER_CHAT_MAX_WIDTH = 760;
const RUNNER_STAGE_MIN_WIDTH = 320;

/** @public */
export { hasInFlightPaneTurn as hasInFlightRunnerTurn };

const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
const EMPTY = /** @type {readonly any[]} */ (Object.freeze([]));

/**
 * 将右侧聊天栏宽度钳制在合理区间内（同时保证左侧设备预览舞台留足最小宽度）。
 * @param {number} width
 * @param {number} [containerWidth]
 */
export function clampRunnerChatWidth(width, containerWidth = 0) {
  const dynamicMax = containerWidth > 0
    ? Math.max(RUNNER_CHAT_MIN_WIDTH, Math.min(RUNNER_CHAT_MAX_WIDTH, Math.floor(containerWidth - RUNNER_STAGE_MIN_WIDTH)))
    : RUNNER_CHAT_MAX_WIDTH;
  const numeric = Number.isFinite(width) ? Math.round(width) : RUNNER_CHAT_DEFAULT_WIDTH;
  return Math.max(RUNNER_CHAT_MIN_WIDTH, Math.min(dynamicMax, numeric));
}

/**
 * 从本地存储读取用户上次拖动的聊天栏宽度。
 * @param {any} storage
 */
export function readSavedRunnerChatWidth(storage) {
  try {
    const raw = storage?.getItem?.(RUNNER_CHAT_WIDTH_STORAGE_KEY);
    if (raw == null || raw === '') return RUNNER_CHAT_DEFAULT_WIDTH;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampRunnerChatWidth(parsed) : RUNNER_CHAT_DEFAULT_WIDTH;
  } catch {
    return RUNNER_CHAT_DEFAULT_WIDTH;
  }
}

/**
 * 构建多端体验当前视图的上下文信封，随聊天消息发给 Agent 以便精准定位页面、服务与端型。
 * @param {{
 *   mode?: string,
 *   nativePlatform?: string,
 *   entryLabel?: string,
 *   serviceId?: string | null,
 *   route?: string | null,
 *   startPath?: string | null,
 *   deviceLabel?: string | null,
 *   shellW?: number,
 *   shellH?: number,
 *   orientation?: string,
 *   nativeApp?: { bundleId?: string, appId?: string, entryRoute?: string, entryScheme?: string } | null,
 *   authState?: 'logged-in' | 'login-required' | null,
 * }} params
 */
export function buildRunnerChatContextEnvelope({
  mode = 'h5',
  nativePlatform = '',
  entryLabel = '',
  serviceId = null,
  route = null,
  startPath = null,
  deviceLabel = null,
  shellW = 0,
  shellH = 0,
  orientation = 'portrait',
  nativeApp = null,
  authState = null,
} = {}) {
  const cleanNativeApp = mode === 'native' && nativeApp && typeof nativeApp === 'object'
    ? {
        ...(nativeApp.bundleId ? { bundleId: nativeApp.bundleId } : {}),
        ...(nativeApp.appId ? { appId: nativeApp.appId } : {}),
        ...(nativeApp.entryRoute ? { entryRoute: nativeApp.entryRoute } : {}),
        ...(nativeApp.entryScheme ? { entryScheme: nativeApp.entryScheme } : {}),
      }
    : null;
  return {
    source: 'multi-device-runner',
    mode,
    ...(mode === 'native' && nativePlatform ? { nativePlatform } : {}),
    ...(entryLabel ? { entryLabel } : {}),
    ...(serviceId ? { serviceId } : {}),
    ...(route ? { route } : {}),
    ...(startPath ? { startPath } : {}),
    ...(deviceLabel ? { deviceLabel } : {}),
    ...(shellW > 0 && shellH > 0 ? { viewport: { width: shellW, height: shellH, orientation } } : {}),
    ...(cleanNativeApp && Object.keys(cleanNativeApp).length > 0 ? { nativeApp: cleanNativeApp } : {}),
    ...(authState ? { authState } : {}),
  };
}

/**
 * 生成右栏顶部的极简上下文摘要（如 `H5 · /home` 或 `iOS`）。
 * @param {{ mode?: string, nativePlatform?: string, entryLabel?: string, route?: string | null }} params
 */
export function formatRunnerContextSummary({ mode = 'h5', nativePlatform = '', entryLabel = '', route = null } = {}) {
  const modeLabel = mode === 'native' && nativePlatform
    ? (NATIVE_PLATFORM_LABELS[/** @type {keyof typeof NATIVE_PLATFORM_LABELS} */ (nativePlatform)] || nativePlatform)
    : (RUNNER_MODE_LABELS[/** @type {keyof typeof RUNNER_MODE_LABELS} */ (mode)] || mode);
  const detail = (typeof route === 'string' && route.trim()) || (typeof entryLabel === 'string' && entryLabel.trim()) || '';
  return detail ? `${modeLabel} · ${detail}` : modeLabel;
}

/**
 * 管理右侧聊天栏的自由拖拽调宽、双击复位与宽度持久化（拖拽态透传 `onResizingChange` 防止左侧 iframe 吞指针事件）。
 * @param {{ storage: any, onResizingChange?: ((resizing: boolean) => void) | null }} params
 */
function useRunnerChatResize({ storage, onResizingChange = null }) {
  const [resizeState, setResizeState] = useState(() => ({
    width: readSavedRunnerChatWidth(storage),
    resizing: false,
  }));
  const paneRef = useRef(/** @type {HTMLElement | null} */ (null));
  const cleanupDragRef = useRef(/** @type {(() => void) | null} */ (null));
  const latestWidthRef = useRef(resizeState.width);
  latestWidthRef.current = resizeState.width;

  const persistWidth = useCallback((/** @type {number} */ nextWidth) => {
    try {
      storage?.setItem?.(RUNNER_CHAT_WIDTH_STORAGE_KEY, String(nextWidth));
    } catch {
      // 忽略受限存储写入失败
    }
  }, [storage]);

  useEffect(() => {
    onResizingChange?.(resizeState.resizing);
    return () => {
      if (resizeState.resizing) onResizingChange?.(false);
    };
  }, [resizeState.resizing, onResizingChange]);

  useEffect(() => () => { cleanupDragRef.current?.(); }, []);

  const handleResizerPointerDown = useCallback((/** @type {any} */ event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    cleanupDragRef.current?.();
    const containerWidth = paneRef.current?.parentElement?.getBoundingClientRect?.().width ?? 0;
    const startWidth = Math.round(paneRef.current?.getBoundingClientRect?.().width || latestWidthRef.current);
    const startX = event.clientX;
    const onMove = (/** @type {PointerEvent} */ moveEvent) => {
      const nextWidth = clampRunnerChatWidth(startWidth + (startX - moveEvent.clientX), containerWidth);
      latestWidthRef.current = nextWidth;
      setResizeState(prev => (prev.width === nextWidth ? prev : { ...prev, width: nextWidth }));
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (cleanupDragRef.current === cleanup) cleanupDragRef.current = null;
    };
    const onUp = () => {
      cleanup();
      persistWidth(latestWidthRef.current);
      setResizeState(prev => (prev.resizing ? { ...prev, resizing: false } : prev));
    };
    cleanupDragRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    setResizeState(prev => ({ ...prev, resizing: true }));
  }, [persistWidth]);

  const handleResizerDoubleClick = useCallback(() => {
    const containerWidth = paneRef.current?.parentElement?.getBoundingClientRect?.().width ?? 0;
    const nextWidth = clampRunnerChatWidth(RUNNER_CHAT_DEFAULT_WIDTH, containerWidth);
    persistWidth(nextWidth);
    setResizeState(prev => ({ ...prev, width: nextWidth }));
  }, [persistWidth]);

  return {
    paneRef,
    width: resizeState.width,
    resizing: resizeState.resizing,
    handleResizerPointerDown,
    handleResizerDoubleClick,
  };
}

/**
 * 多端体验右侧常驻 AI 聊天栏：
 * - 默认 440px，支持左边缘自由拖拽调宽（320–760px，自动记忆）与双击复位；
 * - 复用共享 `usePaneThreadController`，仅保留右侧调宽栏布局壳，消息走 `/api/threads` 专属线程。
 * @param {{
 *   contextEnvelope: Record<string, any>,
 *   contextSummary: string,
 *   isPublicReview?: boolean,
 *   canCollaborateAgent?: boolean,
 *   collab?: any,
 *   storage?: any,
 *   store?: any,
 *   onResizingChange?: ((resizing: boolean) => void) | null,
 * }} props
 */
export function RunnerChatPane({
  contextEnvelope,
  contextSummary,
  isPublicReview = false,
  canCollaborateAgent = false,
  collab = null,
  storage = null,
  store = companionStreamStore,
  onResizingChange = null,
}) {
  const {
    paneRef, width, resizing, handleResizerPointerDown, handleResizerDoubleClick,
  } = useRunnerChatResize({ storage, onResizingChange });
  const thread = usePaneThreadController({
    threadKey: RUNNER_CHAT_THREAD_KEY,
    contextEnvelope,
    sourceTag: 'runner-direct',
    isPublicReview,
    canCollaborateAgent,
    targetAgent: collab?.targetAgent ?? null,
    launchState: collab?.launchState ?? null,
    storage,
    selectedBot: collab?.selectedBot,
    preloadCard: true,
    store,
  });

  if (isPublicReview || !canCollaborateAgent) return null;

  const SessionCard = getResolvedCompanionSessionCard() ?? LazyCompanionSessionCard;
  return (
    <aside
      ref={paneRef}
      className="runner-chat-pane"
      data-testid="runner-chat-pane"
      data-resizing={resizing ? 'true' : undefined}
      aria-label="多端体验 AI 聊天"
      style={/** @type {import('react').CSSProperties} */ ({ '--runner-chat-width': `${width}px` })}
    >
      <div
        className="runner-chat-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整 AI 聊天栏宽度"
        data-testid="runner-chat-resizer"
        onPointerDown={handleResizerPointerDown}
        onDoubleClick={handleResizerDoubleClick}
      />
      <div className="runner-chat-inner">
        <div className="runner-chat-head">
          <span className="runner-chat-title">
            <Glyph name="MessagesSquare" size={14} />
            <span>AI 协作</span>
          </span>
          {contextSummary && (
            <span className="runner-chat-context" title={contextSummary} data-testid="runner-chat-context">
              {contextSummary}
            </span>
          )}
        </div>
        <div className="runner-chat-body">
          <Suspense fallback={null}>
            <SessionCard
              sceneId={RUNNER_CHAT_THREAD_KEY}
              sceneTitle="多端体验"
              emptyTitle="多端体验助手已就绪"
              emptyDescription="自动携带当前端型与页面路由，遇到问题直接说"
              agents={collab?.agents ?? EMPTY}
              activeSession={thread.effectiveTargetAgent}
              launchState={collab?.launchState ?? null}
              storage={storage}
              canCollaborateAgent={canCollaborateAgent}
              voice={collab?.voice ?? null}
              captureIdPrefix="runner:chat:"
              promptVoiceResult={collab?.promptVoiceResult ?? null}
              selectedBot={thread.activeSelectedBot}
              onSelectBot={collab?.onSelectBot ?? null}
              onSelectSession={collab?.onSelectSession ?? null}
              onCreateSession={collab?.onConfirmLaunch ?? null}
              onSendFollowUp={thread.sendThreadMessage}
              skills={thread.capabilities?.skills ?? EMPTY}
              mcps={thread.capabilities?.mcps ?? EMPTY}
              slashCandidates={thread.capabilities?.slashCandidates ?? null}
              selectedSkills={thread.selectedSkills}
              selectedMcps={thread.selectedMcps}
              selectedSlashIds={thread.selectedSlashIds}
              onSelectSlashItem={thread.selectSlashItem}
              onRemoveSkill={thread.removeSkill}
              onRemoveMcp={thread.removeMcp}
              submitError={thread.submitError?.message || ''}
              submitErrorCode={thread.submitError?.code ?? null}
              onRetrySubmit={() => thread.retryLastSubmit()}
              onClearSubmitError={thread.clearSubmitError}
              store={store}
            />
          </Suspense>
        </div>
      </div>
    </aside>
  );
}
