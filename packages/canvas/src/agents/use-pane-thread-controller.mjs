// @ts-check
import { useCallback, useEffect, useMemo, useReducer, useRef } from 'react';
import { requestJsonResponse } from '../lib/request-json.mjs';
import { AGENTS_API } from './agents-api.mjs';
import { isSameLaunchConfig } from './agent-launch-model.mjs';
import {
  buildPendingLaunchDisplayAgent,
  buildSelectedBotDisplayAgent,
  launchPendingConfigIfNeeded,
  useDefaultBotTarget,
} from './companion-inline-error';
import { preloadCompanionSessionCard } from './companion-session-card-loader.mjs';
import { companionStreamStore, useCompanionStreamStore } from './companion-stream-store.mjs';
import { SLASH_ITEM_KINDS } from './slash-command-model.mjs';

/**
 * @typedef {{
 *   agentId?: string | null,
 *   botId?: string | null,
 *   kind?: string | null,
 *   name?: string | null,
 * }} PaneAgentTarget
 * @typedef {{
 *   targetAgentId?: string | null,
 *   targetBotId?: string | null,
 * }} PaneSubmitOptions
 * @typedef {{ message: string, code: string | null }} PaneSubmitError
 * @typedef {{ id?: string, kind?: string }} SlashItemLike
 * @typedef {{ status?: string }} PaneTurnLike
 * @typedef {{
 *   selectedSkills: string[],
 *   selectedMcps: string[],
 *   submitting: boolean,
 *   submitError: PaneSubmitError | null,
 *   pendingLaunchConfig: Record<string, unknown> | null,
 *   selectedBot: PaneAgentTarget | null,
 *   preferSessionTarget: boolean,
 * }} PaneThreadState
 */

const EMPTY = /** @type {readonly unknown[]} */ (Object.freeze([]));
export const PANE_INFLIGHT_SYNC_MS = 4000;
const INFLIGHT_TURN_STATUSES = new Set(['running', 'streaming', 'pending']);

/**
 * 判断面板线程中是否存在仍在处理中的轮次（用于开启低频兜底对账）。
 * @param {readonly PaneTurnLike[]} turns
 */
export function hasInFlightPaneTurn(turns) {
  return Array.isArray(turns) && turns.some(t => Boolean(t && typeof t.status === 'string' && INFLIGHT_TURN_STATUSES.has(t.status)));
}

/**
 * 解析面板直连发送的目标分流，避免把 Bot UUID 误塞进 `targetAgentId`。
 * @param {{
 *   launchedAgentId?: string | null,
 *   options?: PaneSubmitOptions | null,
 *   activeSelectedBot?: PaneAgentTarget | null,
 *   effectiveTargetAgent?: PaneAgentTarget | null,
 * }} [params]
 * @returns {{ targetAgentId: string | null, targetBotId: string | null }}
 */
export function resolvePaneThreadSubmitTarget({
  launchedAgentId = null,
  options = null,
  activeSelectedBot = null,
  effectiveTargetAgent = null,
} = {}) {
  if (launchedAgentId || options?.targetAgentId) {
    return { targetAgentId: launchedAgentId ?? options?.targetAgentId ?? null, targetBotId: null };
  }
  if (options?.targetBotId) {
    return { targetAgentId: null, targetBotId: options.targetBotId };
  }
  if (activeSelectedBot || effectiveTargetAgent?.kind === 'bot') {
    return {
      targetAgentId: null,
      targetBotId: activeSelectedBot?.botId ?? effectiveTargetAgent?.botId ?? activeSelectedBot?.agentId ?? effectiveTargetAgent?.agentId ?? null,
    };
  }
  return { targetAgentId: effectiveTargetAgent?.agentId ?? null, targetBotId: null };
}

/** @type {PaneThreadState} */
export const INITIAL_PANE_THREAD_STATE = Object.freeze({
  selectedSkills: [],
  selectedMcps: [],
  submitting: false,
  submitError: null,
  pendingLaunchConfig: null,
  selectedBot: null,
  preferSessionTarget: false,
});

/**
 * @param {PaneThreadState} state
 * @param {{ type: string, patch?: Partial<PaneThreadState>, id?: string, item?: SlashItemLike | null, bot?: PaneAgentTarget | null, cfg?: Record<string, unknown> | null }} action
 * @returns {PaneThreadState}
 */
export function reducePaneThreadState(state, action) {
  switch (action.type) {
    case 'PATCH':
      return { ...state, ...(action.patch ?? {}) };
    case 'TOGGLE_SKILL': {
      const id = action.id ?? '';
      return {
        ...state,
        selectedSkills: state.selectedSkills.includes(id)
          ? state.selectedSkills.filter(x => x !== id)
          : [...state.selectedSkills, id],
      };
    }
    case 'TOGGLE_MCP': {
      const id = action.id ?? '';
      return {
        ...state,
        selectedMcps: state.selectedMcps.includes(id)
          ? state.selectedMcps.filter(x => x !== id)
          : [...state.selectedMcps, id],
      };
    }
    case 'REMOVE_SKILL':
      return { ...state, selectedSkills: state.selectedSkills.filter(x => x !== action.id) };
    case 'REMOVE_MCP':
      return { ...state, selectedMcps: state.selectedMcps.filter(x => x !== action.id) };
    case 'ADD_SLASH_ITEM': {
      if (!action.item?.id) return state;
      const key = action.item.kind === SLASH_ITEM_KINDS.MCP ? 'selectedMcps' : 'selectedSkills';
      return state[key].includes(action.item.id) ? state : { ...state, [key]: [...state[key], action.item.id] };
    }
    case 'SELECT_BOT':
      return { ...state, pendingLaunchConfig: null, preferSessionTarget: false, selectedBot: action.bot ?? null };
    case 'SELECT_SESSION':
      return { ...state, pendingLaunchConfig: null, preferSessionTarget: true, selectedBot: null };
    case 'SET_LAUNCH':
      return {
        ...state,
        preferSessionTarget: true,
        selectedBot: null,
        pendingLaunchConfig: isSameLaunchConfig(state.pendingLaunchConfig, action.cfg)
          ? state.pendingLaunchConfig
          : (action.cfg ?? null),
      };
    case 'CLEAR_LAUNCH':
      return state.pendingLaunchConfig ? { ...state, pendingLaunchConfig: null } : state;
    default:
      return state;
  }
}

/**
 * 托管面板线程预热、断线/切回自动刷新与在途轮次 4s 兜底对账。
 * @param {{
 *   threadKey: string,
 *   isPublicReview: boolean,
 *   canCollaborateAgent: boolean,
 *   preloadCard: boolean,
 *   hasTurns: boolean,
 *   hasInFlight: boolean,
 *   store: typeof companionStreamStore,
 * }} params
 */
function usePaneThreadSync({
  threadKey,
  isPublicReview,
  canCollaborateAgent,
  preloadCard,
  hasTurns,
  hasInFlight,
  store,
}) {
  const syncThreads = useCallback(() => {
    if (isPublicReview || !canCollaborateAgent || !threadKey) return;
    void store.loadSceneThreads({ sceneId: threadKey, sceneGroupId: threadKey, anchorId: threadKey, isPublicReview });
  }, [isPublicReview, canCollaborateAgent, threadKey, store]);

  useEffect(() => {
    if (isPublicReview || !canCollaborateAgent || !(preloadCard || hasTurns)) return;
    void preloadCompanionSessionCard().catch((/** @type {unknown} */ err) => {
      console.debug?.('[pane-thread] 预热会话卡失败', err);
    });
  }, [isPublicReview, canCollaborateAgent, preloadCard, hasTurns]);

  useEffect(() => {
    if (isPublicReview || !canCollaborateAgent || !threadKey) return undefined;
    syncThreads();
    if (typeof window === 'undefined' || typeof document === 'undefined') return undefined;
    const onResume = () => {
      if (document.visibilityState === 'visible') syncThreads();
    };
    window.addEventListener('online', onResume);
    document.addEventListener('visibilitychange', onResume);
    return () => {
      window.removeEventListener('online', onResume);
      document.removeEventListener('visibilitychange', onResume);
    };
  }, [isPublicReview, canCollaborateAgent, threadKey, syncThreads]);

  useEffect(() => {
    if (isPublicReview || !canCollaborateAgent || !hasInFlight) return undefined;
    const timer = setInterval(syncThreads, PANE_INFLIGHT_SYNC_MS);
    return () => clearInterval(timer);
  }, [isPublicReview, canCollaborateAgent, hasInFlight, syncThreads]);

  return syncThreads;
}

/**
 * 构建乐观插入的面板用户轮次记录。
 * @param {{ threadKey: string, turnId: string, agentId: string | null, text: string, sourceTag: string }} params
 */
function buildOptimisticPaneTurn({ threadKey, turnId, agentId, text, sourceTag }) {
  const now = new Date().toISOString();
  return {
    turnId,
    agentId,
    anchorIds: [threadKey],
    messages: [{ index: 0, id: null, role: 'user', kind: 'message', text, ts: now }],
    replyExcerpt: '',
    status: 'running',
    source: sourceTag,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * @param {(action: { type: string, patch?: Partial<PaneThreadState>, id?: string, item?: SlashItemLike | null, bot?: PaneAgentTarget | null, cfg?: Record<string, unknown> | null }) => void} dispatch
 */
function usePaneThreadActions(dispatch) {
  const selectBot = useCallback((/** @type {unknown} */ bot) => {
    const normalized = buildSelectedBotDisplayAgent(bot);
    dispatch({ type: 'SELECT_BOT', bot: normalized });
    return normalized;
  }, [dispatch]);
  const selectSession = useCallback(() => dispatch({ type: 'SELECT_SESSION' }), [dispatch]);
  const setPendingLaunchConfig = useCallback((/** @type {Record<string, unknown> | null} */ cfg) => dispatch({ type: 'SET_LAUNCH', cfg }), [dispatch]);
  const clearPendingLaunchConfig = useCallback(() => dispatch({ type: 'CLEAR_LAUNCH' }), [dispatch]);
  const toggleSkill = useCallback((/** @type {string} */ id) => dispatch({ type: 'TOGGLE_SKILL', id }), [dispatch]);
  const toggleMcp = useCallback((/** @type {string} */ id) => dispatch({ type: 'TOGGLE_MCP', id }), [dispatch]);
  const removeSkill = useCallback((/** @type {string} */ id) => dispatch({ type: 'REMOVE_SKILL', id }), [dispatch]);
  const removeMcp = useCallback((/** @type {string} */ id) => dispatch({ type: 'REMOVE_MCP', id }), [dispatch]);
  const selectSlashItem = useCallback((/** @type {SlashItemLike | null} */ item) => dispatch({ type: 'ADD_SLASH_ITEM', item }), [dispatch]);
  return {
    selectBot, selectSession, setPendingLaunchConfig, clearPendingLaunchConfig,
    toggleSkill, toggleMcp, removeSkill, removeMcp, selectSlashItem,
  };
}

/**
 * 面板 `@pane:*` 线程共享控制器（`PaneCompanionDock` 与 `RunnerChatPane` 共用）：
 * 统一托管线程预热、断线/切回与在途轮次 4s 兜底对账、斜杠工具选择、Bot/会话路由与 `/api/threads` 提交。
 * @param {{
 *   threadKey: string,
 *   contextEnvelope?: Record<string, unknown> | null,
 *   sourceTag?: string,
 *   isPublicReview?: boolean,
 *   canCollaborateAgent?: boolean,
 *   targetAgent?: PaneAgentTarget | null,
 *   launchState?: Record<string, unknown> | null,
 *   storage?: Storage | null,
 *   selectedBot?: PaneAgentTarget | null | undefined,
 *   onConfirmLaunch?: ((cfg: Record<string, unknown>) => Promise<Record<string, unknown>>) | null,
 *   onBeforeSubmit?: ((rawValue: string) => Promise<string | null> | string | null) | null,
 *   onSubmitSuccess?: (() => void) | null,
 *   preloadCard?: boolean,
 *   store?: typeof companionStreamStore,
 * }} params
 */
export function usePaneThreadController({
  threadKey,
  contextEnvelope = null,
  sourceTag = 'pane-direct',
  isPublicReview = false,
  canCollaborateAgent = false,
  targetAgent = null,
  launchState = null,
  storage = null,
  selectedBot: controlledSelectedBot = undefined,
  onConfirmLaunch = null,
  onBeforeSubmit = null,
  onSubmitSuccess = null,
  preloadCard = true,
  store = companionStreamStore,
}) {
  const [st, dispatch] = useReducer(reducePaneThreadState, INITIAL_PANE_THREAD_STATE);
  const submittingLockRef = useRef(false);
  const lastFailedRef = useRef(/** @type {{ value: string, options: PaneSubmitOptions | null } | null} */ (null));

  const turns = /** @type {readonly PaneTurnLike[]} */ (
    useCompanionStreamStore((/** @type {{ turnsByScene: Record<string, readonly PaneTurnLike[]> }} */ s) => s.turnsByScene[threadKey] ?? EMPTY, store)
  );
  const capabilities = useCompanionStreamStore((/** @type {{ capabilities: Record<string, unknown> | null }} */ s) => s.capabilities, store);
  const hasInFlight = hasInFlightPaneTurn(turns);

  const isBotControlled = controlledSelectedBot !== undefined;
  const { defaultBot, onlineBotCount } = useDefaultBotTarget({
    launchState,
    storage,
    sceneId: threadKey,
    enabled: !isBotControlled && !isPublicReview && canCollaborateAgent,
  });
  const activeSelectedBot = st.pendingLaunchConfig?.agent
    ? null
    : (isBotControlled
      ? (controlledSelectedBot ?? null)
      : (st.preferSessionTarget ? null : (st.selectedBot ?? (targetAgent?.kind === 'bot' ? targetAgent : defaultBot))));
  const effectiveTargetAgent = st.pendingLaunchConfig?.agent
    ? buildPendingLaunchDisplayAgent(st.pendingLaunchConfig, launchState)
    : (activeSelectedBot ?? targetAgent);

  const selectedSlashIds = useMemo(
    () => new Set([
      ...st.selectedSkills.map(id => `${SLASH_ITEM_KINDS.SKILL}:${id}`),
      ...st.selectedMcps.map(id => `${SLASH_ITEM_KINDS.MCP}:${id}`),
    ]),
    [st.selectedSkills, st.selectedMcps],
  );

  const syncThreads = usePaneThreadSync({
    threadKey, isPublicReview, canCollaborateAgent, preloadCard, hasTurns: turns.length > 0, hasInFlight, store,
  });

  const sendThreadMessage = useCallback(async (/** @type {string} */ rawValue, /** @type {PaneSubmitOptions | null} */ options = null) => {
    let trimmed = String(rawValue ?? '').trim();
    if (submittingLockRef.current || st.submitting || isPublicReview) return false;
    if (!trimmed && !onBeforeSubmit) return false;
    submittingLockRef.current = true;
    dispatch({ type: 'PATCH', patch: { submitting: true, submitError: null } });
    try {
      if (onBeforeSubmit) trimmed = String((await onBeforeSubmit(rawValue)) ?? '').trim();
      if (!trimmed) return false;
      const launched = await launchPendingConfigIfNeeded({
        pendingLaunchConfig: st.pendingLaunchConfig,
        explicitTargetAgentId: options?.targetAgentId ?? null,
        onConfirmLaunch,
        onLaunched: () => dispatch({ type: 'SELECT_SESSION' }),
      });
      if (!launched.ok) {
        dispatch({ type: 'PATCH', patch: { submitError: { message: launched.message || '启动会话失败', code: launched.code ?? null } } });
        return false;
      }
      const { targetAgentId, targetBotId } = resolvePaneThreadSubmitTarget({
        launchedAgentId: launched.agentId ?? null, options, activeSelectedBot, effectiveTargetAgent,
      });
      const { ok, payload } = await requestJsonResponse(AGENTS_API.threads, {
        method: 'POST',
        withPageToken: true,
        body: {
          threadKey, displayText: trimmed, contextEnvelope, deliveryMode: 'steer',
          targetAgentId, targetBotId, selectedSkills: st.selectedSkills, selectedMcps: st.selectedMcps,
        },
      });
      if (!ok) {
        lastFailedRef.current = { value: trimmed, options };
        dispatch({ type: 'PATCH', patch: { submitError: { message: payload?.message || '发送失败，请重试', code: payload?.code ?? null } } });
        return false;
      }
      lastFailedRef.current = null;
      onSubmitSuccess?.();
      if (payload?.turnId) {
        store.upsertSceneTurns(threadKey, [buildOptimisticPaneTurn({
          threadKey, turnId: payload.turnId, agentId: payload.agentId ?? targetAgentId ?? targetBotId, text: trimmed, sourceTag,
        })], { merge: true });
      }
      return true;
    } catch {
      lastFailedRef.current = { value: trimmed, options };
      dispatch({ type: 'PATCH', patch: { submitError: { message: '发送失败，请检查服务连接', code: 'NETWORK_ERROR' } } });
      return false;
    } finally {
      submittingLockRef.current = false;
      dispatch({ type: 'PATCH', patch: { submitting: false } });
    }
  }, [
    st.submitting, st.pendingLaunchConfig, st.selectedSkills, st.selectedMcps,
    isPublicReview, onBeforeSubmit, onConfirmLaunch, onSubmitSuccess,
    activeSelectedBot, effectiveTargetAgent, threadKey, contextEnvelope, sourceTag, store,
  ]);

  const clearSubmitError = useCallback(() => {
    lastFailedRef.current = null;
    dispatch({ type: 'PATCH', patch: { submitError: null } });
  }, []);

  const retryLastSubmit = useCallback((/** @type {string} */ fallbackText = '') => {
    const failed = lastFailedRef.current;
    if (!failed && !fallbackText) return;
    void sendThreadMessage(failed?.value ?? fallbackText, failed?.options ?? null);
  }, [sendThreadMessage]);

  const actions = usePaneThreadActions(dispatch);

  return {
    turns, capabilities, hasInFlight, onlineBotCount,
    selectedSkills: st.selectedSkills, selectedMcps: st.selectedMcps, selectedSlashIds,
    submitting: st.submitting, submitError: st.submitError,
    pendingLaunchConfig: st.pendingLaunchConfig, activeSelectedBot, effectiveTargetAgent,
    sendThreadMessage, clearSubmitError, retryLastSubmit, syncThreads,
    ...actions,
  };
}
