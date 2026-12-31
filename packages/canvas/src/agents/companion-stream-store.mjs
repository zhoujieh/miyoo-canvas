// @ts-check
import { useSyncExternalStore } from 'react';
import { isPageTokenError, projectUrl, refreshPageToken, withPageTokenHeaders } from '../lib/project-path.mjs';
import { AGENTS_API, buildAskUserAnswerPath, buildThreadsPath } from './agents-api.mjs';
import { prepareSlashCandidates } from './slash-command-model.mjs';

const EMPTY_TURNS = /** @type {readonly any[]} */ (Object.freeze([]));
const EMPTY_LIST = /** @type {readonly any[]} */ (Object.freeze([]));
const EMPTY_SLASH_CANDIDATES = prepareSlashCandidates();
const TERMINAL_TURN_STATUSES = new Set(['replied', 'done', 'failed', 'error', 'returned', 'rejected', 'delivery_failed', 'cancelled', 'timeout']);
const NOISE_MESSAGE_KINDS = new Set(['tool', 'tool_call', 'tool_use', 'tool_result', 'system', 'thinking', 'reasoning', 'status']);
/** @param {any[]} prevMessages @param {any[]} deltaMessages @param {string} fullText @param {string} updatedAt */
function mergeTurnStreamMessages(prevMessages, deltaMessages, fullText, updatedAt) {
  const prevList = Array.isArray(prevMessages) ? prevMessages : [];
  const hasDelta = Array.isArray(deltaMessages) && deltaMessages.length > 0;
  /** @type {any[]} */
  const merged = hasDelta ? prevList.filter(m => m?.role === 'user' && m.text) : prevList.slice();
  if (hasDelta) {
    for (const msg of deltaMessages) {
      if (!msg) continue;
      if (msg.role === 'user' && merged.some(e => e?.role === 'user' && ((msg.id && e.id === msg.id) || (typeof msg.text === 'string' && e.text === msg.text)))) continue;
      merged.push(msg);
    }
  }
  if (fullText) {
    let idx = -1;
    for (let i = merged.length - 1; i >= 0; i -= 1) {
      const m = merged[i];
      if (m && !NOISE_MESSAGE_KINDS.has(m.kind) && (!m.role || m.role === 'assistant')) { idx = i; break; }
    }
    if (idx >= 0) merged[idx] = { ...merged[idx], text: fullText };
    else merged.push({ index: merged.length, id: null, role: 'assistant', kind: 'message', text: fullText, ts: updatedAt });
  }
  return merged;
}

function mergeIncomingSceneTurns(/** @type {any} */ baseTurnsByScene, /** @type {string} */ sceneId, /** @type {any[]} */ incoming, /** @type {boolean} */ merge) {
  const existing = merge ? (baseTurnsByScene[sceneId] ?? EMPTY_TURNS) : EMPTY_TURNS;
  const byId = new Map();
  for (const t of existing) { if (t?.turnId) byId.set(t.turnId, t); }
  for (const t of incoming) { if (t?.turnId) byId.set(t.turnId, { ...(byId.get(t.turnId) ?? {}), ...t }); }
  return [...byId.values()].sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
}

function clearPendingTurnInMap(/** @type {Map<string, Map<string, any>>} */ map, /** @type {string} */ turnId) {
  if (!turnId || !map.size) return;
  for (const [sceneId, turnMap] of map.entries()) {
    turnMap.delete(turnId);
    if (!turnMap.size) map.delete(sceneId);
  }
}

function buildStreamTurnPatch(/** @type {{ event: any, turnId: string, text: string, status: string, prevTurn: any }} */ { event, turnId, text, status, prevTurn }) {
  const updatedAt = event.updatedAt ?? new Date().toISOString();
  const messages = mergeTurnStreamMessages(prevTurn?.messages ?? EMPTY_LIST, event.delta, text, updatedAt);
  return {
    turnId,
    sessionId: event.sessionId ?? prevTurn?.sessionId ?? null,
    agentId: event.agentId ?? prevTurn?.agentId ?? null,
    batchId: event.batchId ?? prevTurn?.batchId ?? null,
    itemIds: event.itemId ? [...new Set([...(prevTurn?.itemIds ?? []), event.itemId])] : (prevTurn?.itemIds ?? []),
    replyExcerpt: text || prevTurn?.replyExcerpt || '',
    messages,
    status: status === 'done' ? 'replied' : status,
    createdAt: prevTurn?.createdAt ?? updatedAt,
    updatedAt,
  };
}
const DEFAULT_CAPABILITIES = Object.freeze({
  loaded: false,
  loading: false,
  skills: EMPTY_LIST,
  mcps: EMPTY_LIST,
  slashCandidates: EMPTY_SLASH_CANDIDATES,
  warnings: EMPTY_LIST,
  error: '',
});

/**
 * 随行 AI 会话独立外部流式 Store（`useSyncExternalStore` + `rAF` 批处理）：
 * - 仅由阶段 ③ 会话卡内部消息区与拍板卡片订阅，严禁将高频流式输出放入 `<Workspace>` / `<Canvas>` 顶层 `useState`；
 * - 统一承载：`/api/threads` 场景对话流、高频流式文本增量、`miyoo_ask_user` SSE 拍板队列与 `/api/agent-capabilities` 预热缓存。
 */
/** @param {any} params */
export function buildSceneThreadsQuery({ agentId, sessionId, sceneGroupId, anchorId, itemId, turnId, limit }) {
  const params = new URLSearchParams();
  if (agentId) params.set('agentId', agentId);
  if (turnId) params.set('turnId', turnId);
  else {
    if (sessionId) params.set('sessionId', sessionId);
    if (sceneGroupId) params.set('sceneGroupId', sceneGroupId);
    if (anchorId) params.set('anchorId', anchorId);
    if (itemId) params.set('itemId', itemId);
    if (limit) params.set('limit', String(limit));
  }
  return params.toString();
}

export function createCompanionStreamStore(/** @type {any} */ {
  scheduleFrame = null,
  cancelFrame = null,
  fetchImpl = null,
  urlBuilder = projectUrl,
  headerBuilder = withPageTokenHeaders,
} = {}) {
  const listeners = new Set();
  /** @type {any} */
  let snapshot = {
    turnsByScene: {},
    streamingByTurn: {},
    askUserQueue: [],
    capabilities: DEFAULT_CAPABILITIES,
    loadingSceneIds: {},
    cropsByAnchorId: {},
  };

  let rafHandle = /** @type {any} */ (null);
  let pendingStreamDeltas = new Map();
  /** @type {Map<string, Map<string, any>>} */
  let pendingSceneTurns = new Map();
  let capabilitiesPromise = /** @type {any} */ (null);

  const schedule = typeof scheduleFrame === 'function'
    ? scheduleFrame
    : ((/** @type {any} */ cb) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(cb) : setTimeout(cb, 16)));
  const cancel = typeof cancelFrame === 'function'
    ? cancelFrame
    : ((/** @type {any} */ id) => (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame(id) : clearTimeout(id)));
  const doFetch = (/** @type {any[]} */ ...args) => {
    const fn = fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
    if (!fn) return Promise.reject(new Error('当前环境不支持网络请求'));
    return fn(...args);
  };

  function emit() {
    for (const listener of listeners) listener();
  }

  function setSnapshot(/** @type {any} */ next) {
    snapshot = next;
    emit();
  }

  function isTurnAlreadyTerminal(/** @type {any} */ turnId) {
    if (!turnId) return false;
    for (const turns of Object.values(snapshot.turnsByScene)) {
      if (!Array.isArray(turns)) continue;
      const found = turns.find(t => t?.turnId === turnId);
      if (found && TERMINAL_TURN_STATUSES.has(found.status)) return true;
    }
    return false;
  }

  function flushPendingStream() {
    rafHandle = null;
    if (!pendingStreamDeltas.size && !pendingSceneTurns.size) return;
    let nextStreaming = snapshot.streamingByTurn, streamingCopied = false, changed = false;
    for (const [turnId, patch] of pendingStreamDeltas.entries()) {
      if (TERMINAL_TURN_STATUSES.has(patch.status) || isTurnAlreadyTerminal(turnId)) {
        if (Object.hasOwn(nextStreaming, turnId)) {
          if (!streamingCopied) { nextStreaming = { ...nextStreaming }; streamingCopied = true; }
          delete nextStreaming[turnId]; changed = true;
        }
        continue;
      }
      if (!streamingCopied) { nextStreaming = { ...nextStreaming }; streamingCopied = true; }
      const prev = nextStreaming[turnId] ?? { text: '', progress: '', updatedAt: 0 };
      nextStreaming[turnId] = {
        text: patch.replace ? patch.text : (prev.text + patch.text),
        progress: patch.progress !== undefined ? patch.progress : prev.progress,
        status: patch.status !== undefined ? patch.status : (prev.status ?? 'streaming'),
        updatedAt: patch.updatedAt ?? Date.now(),
      };
      changed = true;
    }
    pendingStreamDeltas = new Map();
    let nextTurnsByScene = snapshot.turnsByScene;
    if (pendingSceneTurns.size) {
      let turnsCopied = false;
      for (const [sceneId, turnMap] of pendingSceneTurns.entries()) {
        const validTurns = [...turnMap.values()].filter(t => t?.turnId && !isTurnAlreadyTerminal(t.turnId));
        if (!validTurns.length) continue;
        if (!turnsCopied) { nextTurnsByScene = { ...nextTurnsByScene }; turnsCopied = true; }
        nextTurnsByScene[sceneId] = mergeIncomingSceneTurns(nextTurnsByScene, sceneId, validTurns, true);
        changed = true;
      }
      pendingSceneTurns = new Map();
    }
    if (changed) setSnapshot({ ...snapshot, streamingByTurn: nextStreaming, turnsByScene: nextTurnsByScene });
  }

  function scheduleStreamFlush() {
    if (rafHandle !== null) return;
    let syncRan = false;
    const handle = schedule(() => { syncRan = true; flushPendingStream(); });
    rafHandle = syncRan ? null : handle;
  }

  function pushStreamDelta(/** @type {any} */ turnId, /** @type {any} */ { delta = '', replaceText = null, progress, status } = {}) {
    if (!turnId) return;
    const existing = pendingStreamDeltas.get(turnId);
    if (replaceText !== null && replaceText !== undefined) {
      pendingStreamDeltas.set(turnId, {
        replace: true,
        text: String(replaceText),
        progress: progress !== undefined ? progress : existing?.progress,
        status: status !== undefined ? status : existing?.status,
        updatedAt: Date.now(),
      });
    } else {
      pendingStreamDeltas.set(turnId, {
        replace: existing?.replace ?? false,
        text: (existing?.text ?? '') + String(delta ?? ''),
        progress: progress !== undefined ? progress : existing?.progress,
        status: status !== undefined ? status : existing?.status,
        updatedAt: Date.now(),
      });
    }
    scheduleStreamFlush();
  }

  function clearStreamTurn(/** @type {any} */ turnId) {
    if (!turnId) return;
    pendingStreamDeltas.delete(turnId);
    clearPendingTurnInMap(pendingSceneTurns, turnId);
    if (!Object.hasOwn(snapshot.streamingByTurn, turnId)) return;
    const nextStreaming = /** @type {Record<string, any>} */ ({ ...snapshot.streamingByTurn });
    delete nextStreaming[turnId];
    setSnapshot({ ...snapshot, streamingByTurn: nextStreaming });
  }

  function upsertSceneTurns(/** @type {any} */ sceneId, /** @type {any} */ turns = [], /** @type {any} */ { merge = false } = {}) {
    if (!sceneId) return;
    const sorted = mergeIncomingSceneTurns(snapshot.turnsByScene, sceneId, Array.isArray(turns) ? turns.filter(Boolean) : [], merge);
    let nextStreaming = snapshot.streamingByTurn;
    for (const t of sorted) {
      if (!t?.turnId || !TERMINAL_TURN_STATUSES.has(t.status)) continue;
      pendingStreamDeltas.delete(t.turnId);
      clearPendingTurnInMap(pendingSceneTurns, t.turnId);
      if (Object.hasOwn(nextStreaming, t.turnId)) {
        if (nextStreaming === snapshot.streamingByTurn) nextStreaming = { ...snapshot.streamingByTurn };
        delete nextStreaming[t.turnId];
      }
    }
    setSnapshot({ ...snapshot, streamingByTurn: nextStreaming, turnsByScene: { ...snapshot.turnsByScene, [sceneId]: sorted } });
  }

  async function loadSceneThreads(/** @type {any} */ {
    sceneId,
    sceneGroupId = null,
    agentId = null,
    sessionId = null,
    anchorId = null,
    itemId = null,
    turnId = null,
    limit = 50,
    isPublicReview = false,
  } = {}) {
    if (isPublicReview || !sceneId) return EMPTY_TURNS;
    const normalizedAgentId = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : null;
    const normalizedSessionId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
    const normalizedGroupId = typeof sceneGroupId === 'string' && sceneGroupId.trim() ? sceneGroupId.trim() : null;
    // 当前场景尚未绑定任何会话且非精确查询时返回空列表，绝不无条件拉全项目对话串台
    if (!normalizedAgentId && !normalizedSessionId && !normalizedGroupId && !turnId && !anchorId && !itemId) {
      upsertSceneTurns(sceneId, EMPTY_TURNS, { merge: false });
      return EMPTY_TURNS;
    }
    setSnapshot({
      ...snapshot,
      loadingSceneIds: { ...snapshot.loadingSceneIds, [sceneId]: true },
    });
    try {
      const query = buildSceneThreadsQuery({ agentId: normalizedAgentId, sessionId: normalizedSessionId, sceneGroupId: normalizedGroupId, anchorId, itemId, turnId, limit });
      const response = await doFetch(urlBuilder(buildThreadsPath(query)), {
        method: 'GET',
        headers: headerBuilder({}),
      });
      if (!response.ok) return snapshot.turnsByScene[sceneId] ?? EMPTY_TURNS;
      const payload = await response.json().catch((/** @type {unknown} */ err) => { console.debug?.('[companion-stream] 解析 JSON 失败', err); return null; });
      const turns = turnId
        ? (payload?.turn ? [payload.turn] : [])
        : (Array.isArray(payload?.turns) ? payload.turns : []);
      upsertSceneTurns(sceneId, turns, { merge: Boolean(turnId || anchorId || itemId) });
      return snapshot.turnsByScene[sceneId] ?? EMPTY_TURNS;
    } catch {
      return snapshot.turnsByScene[sceneId] ?? EMPTY_TURNS;
    } finally {
      const nextLoading = /** @type {Record<string, any>} */ ({ ...snapshot.loadingSceneIds });
      delete nextLoading[sceneId];
      setSnapshot({ ...snapshot, loadingSceneIds: nextLoading });
    }
  }

  /**
   * 消费服务端 SSE `event: thread-stream` 推送，经 rAF 合批实时驱动阶段 ③ 会话卡流式输出与进度更新。
   */
  function applyThreadStreamEvent(/** @type {any} */ event) {
    if (!event || typeof event !== 'object') return;
    const turnId = typeof event.turnId === 'string' && event.turnId.trim() ? event.turnId.trim() : null;
    if (!turnId) return;
    const text = typeof event.text === 'string' ? event.text : '';
    const status = typeof event.status === 'string' && event.status.trim() ? event.status.trim() : 'streaming';
    const isTerminal = TERMINAL_TURN_STATUSES.has(status);
    if (!isTerminal && isTurnAlreadyTerminal(turnId)) return;
    const progress = typeof event.progress === 'string' ? event.progress : (status === 'streaming' ? '正在生成回复…' : '');
    const sceneId = typeof event.sceneGroupId === 'string' && event.sceneGroupId.trim() ? event.sceneGroupId.trim() : null;
    const inSnapshotTurn = sceneId ? ((snapshot.turnsByScene[sceneId] ?? EMPTY_TURNS).find((/** @type {any} */ t) => t?.turnId === turnId) ?? null) : null;
    const prevTurn = (sceneId ? pendingSceneTurns.get(sceneId)?.get(turnId) : null) ?? inSnapshotTurn;
    const nextTurnPatch = sceneId ? buildStreamTurnPatch({ event, turnId, text, status, prevTurn }) : null;
    if (!isTerminal) {
      if (status === 'running' && sceneId && nextTurnPatch && !inSnapshotTurn && !text && !Array.isArray(event.delta)) {
        const sorted = mergeIncomingSceneTurns(snapshot.turnsByScene, sceneId, [nextTurnPatch], true);
        setSnapshot({ ...snapshot, streamingByTurn: { ...snapshot.streamingByTurn, [turnId]: { text: '', progress, status, updatedAt: Date.now() } }, turnsByScene: { ...snapshot.turnsByScene, [sceneId]: sorted } });
        return;
      }
      if (sceneId && nextTurnPatch) {
        let turnMap = pendingSceneTurns.get(sceneId);
        if (!turnMap) { turnMap = new Map(); pendingSceneTurns.set(sceneId, turnMap); }
        turnMap.set(turnId, nextTurnPatch);
      }
      pushStreamDelta(turnId, { replaceText: text, progress, status });
      return;
    }
    pendingStreamDeltas.delete(turnId);
    clearPendingTurnInMap(pendingSceneTurns, turnId);
    if (sceneId && nextTurnPatch) upsertSceneTurns(sceneId, [nextTurnPatch], { merge: true });
    else clearStreamTurn(turnId);
  }

  function setAnchorCrop(/** @type {any} */ anchorId, /** @type {any} */ cropRef) {
    if (!anchorId || !cropRef) return;
    setSnapshot({
      ...snapshot,
      cropsByAnchorId: {
        ...snapshot.cropsByAnchorId,
        [anchorId]: cropRef,
      },
    });
  }

  function getAnchorCrop(/** @type {any} */ anchorId) {
    if (!anchorId) return null;
    return snapshot.cropsByAnchorId[anchorId] ?? null;
  }

  function applyAskUserEvent(/** @type {any} */ event) {
    if (!event || typeof event !== 'object') return;
    const type = event.type;
    if (type === 'snapshot') {
      const list = Array.isArray(event.pending) ? event.pending.filter((/** @type {any} */ item) => item?.askId) : [];
      setSnapshot({
        ...snapshot,
        askUserQueue: list.map((/** @type {any} */ item) => ({ ...item, status: 'pending', submitting: false, error: '' })),
      });
      return;
    }
    if (type === 'created' && event.ask?.askId) {
      const exists = snapshot.askUserQueue.some((/** @type {any} */ item) => item.askId === event.ask.askId);
      const entry = { ...event.ask, status: 'pending', submitting: false, error: '' };
      const nextQueue = exists
        ? snapshot.askUserQueue.map((/** @type {any} */ item) => (item.askId === entry.askId ? { ...item, ...entry } : item))
        : [...snapshot.askUserQueue, entry];
      setSnapshot({ ...snapshot, askUserQueue: nextQueue });
      return;
    }
    if (type === 'answered' && event.askId) {
      const nextQueue = snapshot.askUserQueue.map((/** @type {any} */ item) => (
        item.askId === event.askId
          ? {
              ...item,
              status: event.status === 'cancelled' ? 'cancelled' : 'answered',
              selectedIds: event.selectedIds ?? item.selectedIds ?? [],
              selectedLabels: event.selectedLabels ?? item.selectedLabels ?? [],
              customText: event.customText ?? item.customText ?? null,
              answeredAt: event.answeredAt ?? new Date().toISOString(),
              submitting: false,
              error: '',
            }
          : item
      ));
      setSnapshot({ ...snapshot, askUserQueue: nextQueue });
      return;
    }
    if (type === 'expired' && event.askId) {
      const nextQueue = snapshot.askUserQueue.map((/** @type {any} */ item) => (
        item.askId === event.askId
          ? { ...item, status: 'expired', submitting: false }
          : item
      ));
      setSnapshot({ ...snapshot, askUserQueue: nextQueue });
    }
  }

  function dismissAskUser(/** @type {any} */ askId) {
    if (!askId) return;
    const nextQueue = snapshot.askUserQueue.filter((/** @type {any} */ item) => item.askId !== askId);
    if (nextQueue.length === snapshot.askUserQueue.length) return;
    setSnapshot({ ...snapshot, askUserQueue: nextQueue });
  }

  async function submitAskUserAnswer(/** @type {any} */ askId, /** @type {any} */ { selectedIds = [], customText = '', cancelled = false } = {}, _retried = false) {
    if (!askId) return { ok: false, message: '缺少拍板 ID' };
    setSnapshot({
      ...snapshot,
      askUserQueue: snapshot.askUserQueue.map((/** @type {any} */ item) => (
        item.askId === askId ? { ...item, submitting: true, error: '' } : item
      )),
    });
    try {
      const response = await doFetch(urlBuilder(buildAskUserAnswerPath(askId)), {
        method: 'POST',
        headers: headerBuilder({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ selectedIds, customText, cancelled }),
      });
      const data = await response.json().catch((/** @type {unknown} */ err) => { console.debug?.('[companion-stream] 解析 JSON 失败', err); return {}; });
      if (!_retried && isPageTokenError(response.status, data)) {
        const refreshed = await refreshPageToken({ fetchImpl: doFetch });
        if (refreshed) {
          return submitAskUserAnswer(askId, { selectedIds, customText, cancelled }, true);
        }
      }
      if (!response.ok || data.ok === false) {
        const message = data?.message || '提交拍板结果失败';
        setSnapshot({
          ...snapshot,
          askUserQueue: snapshot.askUserQueue.map((/** @type {any} */ item) => (
            item.askId === askId ? { ...item, submitting: false, error: message } : item
          )),
        });
        return { ok: false, message };
      }
      applyAskUserEvent({ type: 'answered', ...data, askId });
      return { ok: true, result: data };
    } catch {
      const message = '网络异常，提交拍板结果失败';
      setSnapshot({
        ...snapshot,
        askUserQueue: snapshot.askUserQueue.map((/** @type {any} */ item) => (
          item.askId === askId ? { ...item, submitting: false, error: message } : item
        )),
      });
      return { ok: false, message };
    }
  }

  /**
   * 预热本机 Skill / MCP 能力清单缓存；公网评审模式严格跳过且不发起请求。
   */
  async function prewarmCapabilities(/** @type {any} */ { isPublicReview = false, force = false } = {}) {
    if (isPublicReview) {
      if (snapshot.capabilities !== DEFAULT_CAPABILITIES) {
        setSnapshot({ ...snapshot, capabilities: DEFAULT_CAPABILITIES });
      }
      return DEFAULT_CAPABILITIES;
    }
    if (!force && snapshot.capabilities.loaded) return snapshot.capabilities;
    if (!force && capabilitiesPromise) return capabilitiesPromise;

    setSnapshot({
      ...snapshot,
      capabilities: { ...snapshot.capabilities, loading: true, error: '' },
    });

    capabilitiesPromise = (async () => {
      try {
        const response = await doFetch(urlBuilder(AGENTS_API.agentCapabilities), {
          method: 'GET',
          headers: headerBuilder({}),
        });
        const data = await response.json().catch((/** @type {unknown} */ err) => { console.debug?.('[companion-stream] 解析 JSON 失败', err); return {}; });
        if (!response.ok || data.ok === false) {
          const nextCaps = {
            loaded: true,
            loading: false,
            skills: EMPTY_LIST,
            mcps: EMPTY_LIST,
            slashCandidates: EMPTY_SLASH_CANDIDATES,
            warnings: EMPTY_LIST,
            error: data?.message || '读取本机能力清单失败',
          };
          setSnapshot({ ...snapshot, capabilities: nextCaps });
          return nextCaps;
        }
        const nextSkills = Array.isArray(data.skills) ? data.skills : EMPTY_LIST;
        const nextMcps = Array.isArray(data.mcps) ? data.mcps : EMPTY_LIST;
        const nextCaps = {
          loaded: true,
          loading: false,
          skills: nextSkills,
          mcps: nextMcps,
          slashCandidates: prepareSlashCandidates({ skills: nextSkills, mcps: nextMcps }),
          warnings: Array.isArray(data.warnings) ? data.warnings : EMPTY_LIST,
          error: '',
        };
        setSnapshot({ ...snapshot, capabilities: nextCaps });
        return nextCaps;
      } catch {
        const nextCaps = {
          loaded: true,
          loading: false,
          skills: EMPTY_LIST,
          mcps: EMPTY_LIST,
          slashCandidates: EMPTY_SLASH_CANDIDATES,
          warnings: EMPTY_LIST,
          error: '读取本机能力清单失败',
        };
        setSnapshot({ ...snapshot, capabilities: nextCaps });
        return nextCaps;
      } finally {
        capabilitiesPromise = null;
      }
    })();

    return capabilitiesPromise;
  }

  function reset() {
    if (rafHandle !== null) {
      cancel(rafHandle);
      rafHandle = null;
    }
    pendingStreamDeltas = new Map();
    pendingSceneTurns = new Map();
    capabilitiesPromise = null;
    setSnapshot({
      turnsByScene: {},
      streamingByTurn: {},
      askUserQueue: [],
      capabilities: DEFAULT_CAPABILITIES,
      loadingSceneIds: {},
      cropsByAnchorId: {},
    });
  }

  return {
    subscribe(/** @type {any} */ listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    pushStreamDelta,
    flushPendingStream,
    clearStreamTurn,
    upsertSceneTurns,
    loadSceneThreads,
    applyThreadStreamEvent,
    setAnchorCrop,
    getAnchorCrop,
    applyAskUserEvent,
    dismissAskUser,
    submitAskUserAnswer,
    prewarmCapabilities,
    reset,
  };
}

/**
 * 判断某条 `ask-user` 拍板项是否归属当前场景/会话，严禁跨场景串台：
 * - 若拍板项携带 `sceneId` / `boardId` / `agentId` 任一归属字段，必须命中当前场景、场景内画板或当前活跃 Agent；
 * - 若为极简无归属拍板项（仅 `turnId`），优先按 `focusTurnId` 或当前场景已加载的 `sceneTurnIds` 对齐。
 */
export function isAskVisibleForScene(/** @type {any} */ ask, /** @type {any} */ {
  sceneId = null,
  sceneBoardIds = null,
  agentId = null,
  focusTurnId = null,
  sceneTurnIds = null,
} = {}) {
  if (!ask || typeof ask !== 'object') return false;
  const askSceneId = typeof ask.sceneId === 'string' && ask.sceneId.trim() ? ask.sceneId.trim() : null;
  const askBoardId = typeof ask.boardId === 'string' && ask.boardId.trim() ? ask.boardId.trim() : null;
  const askAgentId = typeof ask.agentId === 'string' && ask.agentId.trim() ? ask.agentId.trim() : null;
  if (!askSceneId && !askBoardId && !askAgentId) {
    if (ask.turnId && focusTurnId && ask.turnId !== focusTurnId) return false;
    if (ask.turnId && !focusTurnId && sceneTurnIds instanceof Set && sceneTurnIds.size > 0) {
      return sceneTurnIds.has(ask.turnId);
    }
    return true;
  }
  const currentSceneId = typeof sceneId === 'string' && sceneId.trim() ? sceneId.trim() : null;
  if (currentSceneId && askSceneId && askSceneId === currentSceneId) return true;
  const boardSet = sceneBoardIds instanceof Set
    ? sceneBoardIds
    : (Array.isArray(sceneBoardIds) ? new Set(sceneBoardIds.filter(Boolean)) : null);
  if (askBoardId && boardSet?.has(askBoardId)) return true;
  const currentAgentId = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : null;
  if (currentAgentId && askAgentId && askAgentId === currentAgentId) return true;
  return false;
}

export const companionStreamStore = createCompanionStreamStore();

export function useCompanionStreamStore(selector = (/** @type {any} */ state) => state, store = companionStreamStore) {
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getSnapshot()),
    () => selector(store.getSnapshot()),
  );
}
