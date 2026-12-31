// @ts-check
import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { requestJsonResponse } from '../lib/request-json.mjs';
import { Glyph as RawGlyph } from '../ui/icons';
import {
  LazyCompanionSessionCard,
  getResolvedCompanionSessionCard,
  preloadCompanionSessionCard,
} from '../agents/companion-session-card-loader.mjs';
import { companionStreamStore, useCompanionStreamStore } from '../agents/companion-stream-store.mjs';
import { useDefaultBotTarget } from '../agents/companion-inline-error';
import { resolvePaneDockSubmitTarget } from '../agents/pane-companion-dock';
import { SLASH_ITEM_KINDS } from '../agents/slash-command-model.mjs';
import { WORKSPACE_PANE_IDS, buildPaneThreadKey } from '@miyoo/schema/surface-model';
import { NATIVE_PLATFORM_LABELS, RUNNER_MODE_LABELS } from './runner-model.mjs';

export const RUNNER_CHAT_THREAD_KEY = buildPaneThreadKey(WORKSPACE_PANE_IDS.MULTI_DEVICE_RUNNER);
export const RUNNER_CHAT_WIDTH_STORAGE_KEY = 'miyoo:runner-chat-width';
export const RUNNER_CHAT_DEFAULT_WIDTH = 440;
export const RUNNER_CHAT_MIN_WIDTH = 320;
export const RUNNER_CHAT_MAX_WIDTH = 760;
const RUNNER_STAGE_MIN_WIDTH = 320;
const RUNNER_INFLIGHT_SYNC_MS = 4000;
const INFLIGHT_TURN_STATUSES = new Set(['running', 'streaming', 'pending']);

/**
 * 判断多端体验聊天线程中是否存在仍在处理中的轮次（用于开启低频兜底对账）。
 * @param {readonly any[]} turns
 */
export function hasInFlightRunnerTurn(turns) {
  return Array.isArray(turns) && turns.some(t => t && INFLIGHT_TURN_STATUSES.has(t.status));
}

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
 * 管理多端体验右侧聊天栏的线程预热、斜杠选择与 `/api/threads` 发送逻辑。
 * @param {{
 *   contextEnvelope: Record<string, any>,
 *   isPublicReview: boolean,
 *   canCollaborateAgent: boolean,
 *   collab: any,
 *   storage: any,
 *   store: any,
 * }} params
 */
function useRunnerChatController({ contextEnvelope, isPublicReview, canCollaborateAgent, collab, storage, store }) {
  const [chatUi, setChatUi] = useState(/** @type {{
    selectedSkills: string[],
    selectedMcps: string[],
    submitError: string,
    submitErrorCode: string | null,
  }} */ ({
    selectedSkills: [], selectedMcps: [], submitError: '', submitErrorCode: null,
  }));
  const lastFailedRef = useRef(/** @type {{ text: string, options: any } | null} */ (null));

  const capabilities = useCompanionStreamStore((/** @type {any} */ s) => s.capabilities, store);
  const turns = useCompanionStreamStore((/** @type {any} */ s) => s.turnsByScene[RUNNER_CHAT_THREAD_KEY] ?? EMPTY, store);
  const hasInFlight = hasInFlightRunnerTurn(turns);
  const targetAgent = collab?.targetAgent ?? null;
  const launchState = collab?.launchState ?? null;
  const selectedBot = collab?.selectedBot;

  const isBotControlled = selectedBot !== undefined;
  const { defaultBot } = useDefaultBotTarget({
    launchState, storage, sceneId: RUNNER_CHAT_THREAD_KEY,
    enabled: !isBotControlled && !isPublicReview && canCollaborateAgent,
  });
  const activeSelectedBot = isBotControlled
    ? selectedBot
    : (targetAgent?.kind === 'bot' ? targetAgent : defaultBot);
  const effectiveTargetAgent = activeSelectedBot ?? targetAgent;

  const syncRunnerThreads = useCallback(() => {
    if (isPublicReview || !canCollaborateAgent) return;
    void store.loadSceneThreads({
      sceneId: RUNNER_CHAT_THREAD_KEY,
      sceneGroupId: RUNNER_CHAT_THREAD_KEY,
      anchorId: RUNNER_CHAT_THREAD_KEY,
      isPublicReview,
    });
  }, [isPublicReview, canCollaborateAgent, store]);

  useEffect(() => {
    if (isPublicReview || !canCollaborateAgent) return undefined;
    void preloadCompanionSessionCard().catch((/** @type {unknown} */ err) => {
      console.debug?.('[runner-chat] 预热会话卡失败', err);
    });
    syncRunnerThreads();
    const onResume = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') syncRunnerThreads();
    };
    window.addEventListener('online', onResume);
    document.addEventListener('visibilitychange', onResume);
    return () => {
      window.removeEventListener('online', onResume);
      document.removeEventListener('visibilitychange', onResume);
    };
  }, [isPublicReview, canCollaborateAgent, syncRunnerThreads]);

  useEffect(() => {
    if (isPublicReview || !canCollaborateAgent || !hasInFlight) return undefined;
    const timer = setInterval(syncRunnerThreads, RUNNER_INFLIGHT_SYNC_MS);
    return () => clearInterval(timer);
  }, [isPublicReview, canCollaborateAgent, hasInFlight, syncRunnerThreads]);

  const selectedSlashIds = useMemo(
    () => new Set([
      ...chatUi.selectedSkills.map(id => `${SLASH_ITEM_KINDS.SKILL}:${id}`),
      ...chatUi.selectedMcps.map(id => `${SLASH_ITEM_KINDS.MCP}:${id}`),
    ]),
    [chatUi.selectedSkills, chatUi.selectedMcps],
  );

  const handleSelectSlashItem = useCallback((/** @type {any} */ item) => {
    if (!item?.id) return;
    const key = item.kind === SLASH_ITEM_KINDS.MCP ? 'selectedMcps' : 'selectedSkills';
    setChatUi(prev => (prev[key].includes(item.id) ? prev : { ...prev, [key]: [...prev[key], item.id] }));
  }, []);

  const handleSendFollowUp = useCallback(async (/** @type {string} */ rawText, /** @type {any} */ options = null) => {
    const trimmed = String(rawText ?? '').trim();
    if (!trimmed || isPublicReview) return false;
    setChatUi(prev => (prev.submitError ? { ...prev, submitError: '', submitErrorCode: null } : prev));
    try {
      const { targetAgentId, targetBotId } = resolvePaneDockSubmitTarget({
        launchedAgentId: options?.targetAgentId ?? null, options, activeSelectedBot, effectiveTargetAgent,
      });
      const { ok, payload } = await requestJsonResponse('/api/threads', {
        method: 'POST', withPageToken: true,
        body: {
          threadKey: RUNNER_CHAT_THREAD_KEY, displayText: trimmed, contextEnvelope,
          deliveryMode: 'steer', targetAgentId, targetBotId,
          selectedSkills: chatUi.selectedSkills, selectedMcps: chatUi.selectedMcps,
        },
      });
      if (!ok) {
        lastFailedRef.current = { text: trimmed, options };
        setChatUi(prev => ({ ...prev, submitError: payload?.message || '发送失败，请重试', submitErrorCode: payload?.code ?? null }));
        return false;
      }
      lastFailedRef.current = null;
      if (payload?.turnId) {
        store.upsertSceneTurns(RUNNER_CHAT_THREAD_KEY, [{
          turnId: payload.turnId, agentId: payload.agentId ?? targetAgentId ?? targetBotId,
          anchorIds: [RUNNER_CHAT_THREAD_KEY],
          messages: [{ index: 0, id: null, role: 'user', kind: 'message', text: trimmed, ts: new Date().toISOString() }],
          replyExcerpt: '', status: 'running', source: 'runner-direct',
          createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        }], { merge: true });
      }
      return true;
    } catch {
      lastFailedRef.current = { text: trimmed, options };
      setChatUi(prev => ({ ...prev, submitError: '发送失败，请检查服务连接', submitErrorCode: 'NETWORK_ERROR' }));
      return false;
    }
  }, [isPublicReview, activeSelectedBot, effectiveTargetAgent, contextEnvelope, chatUi.selectedSkills, chatUi.selectedMcps, store]);

  return {
    chatUi, setChatUi, lastFailedRef, capabilities,
    activeSelectedBot, effectiveTargetAgent, selectedSlashIds,
    handleSelectSlashItem, handleSendFollowUp,
  };
}

/**
 * 多端体验右侧常驻 AI 聊天栏：
 * - 默认 440px，支持左边缘自由拖拽调宽（320–760px，自动记忆）与双击复位；
 * - 上方完整聊天记录，下方固定输入框与标准 Agent/Bot 切换器，消息走 `/api/threads` 专属线程。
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
  const {
    chatUi, setChatUi, lastFailedRef, capabilities,
    activeSelectedBot, effectiveTargetAgent, selectedSlashIds,
    handleSelectSlashItem, handleSendFollowUp,
  } = useRunnerChatController({
    contextEnvelope, isPublicReview, canCollaborateAgent, collab, storage, store,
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
              activeSession={effectiveTargetAgent}
              launchState={collab?.launchState ?? null}
              storage={storage}
              canCollaborateAgent={canCollaborateAgent}
              voice={collab?.voice ?? null}
              captureIdPrefix="runner:chat:"
              promptVoiceResult={collab?.promptVoiceResult ?? null}
              selectedBot={activeSelectedBot}
              onSelectBot={collab?.onSelectBot ?? null}
              onSelectSession={collab?.onSelectSession ?? null}
              onCreateSession={collab?.onConfirmLaunch ?? null}
              onSendFollowUp={handleSendFollowUp}
              skills={capabilities?.skills ?? EMPTY}
              mcps={capabilities?.mcps ?? EMPTY}
              slashCandidates={capabilities?.slashCandidates ?? null}
              selectedSkills={chatUi.selectedSkills}
              selectedMcps={chatUi.selectedMcps}
              selectedSlashIds={selectedSlashIds}
              onSelectSlashItem={handleSelectSlashItem}
              onRemoveSkill={(/** @type {string} */ id) => setChatUi(prev => ({ ...prev, selectedSkills: prev.selectedSkills.filter(x => x !== id) }))}
              onRemoveMcp={(/** @type {string} */ id) => setChatUi(prev => ({ ...prev, selectedMcps: prev.selectedMcps.filter(x => x !== id) }))}
              submitError={chatUi.submitError}
              submitErrorCode={chatUi.submitErrorCode}
              onRetrySubmit={() => {
                const failed = lastFailedRef.current;
                if (failed) void handleSendFollowUp(failed.text, failed.options);
              }}
              onClearSubmitError={() => setChatUi(prev => ({ ...prev, submitError: '', submitErrorCode: null }))}
              store={store}
            />
          </Suspense>
        </div>
      </div>
    </aside>
  );
}
