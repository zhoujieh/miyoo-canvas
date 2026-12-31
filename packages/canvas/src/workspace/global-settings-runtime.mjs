// @ts-check
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { disposeQuietly } from '@miyoo/schema/errors';
import { projectUrl, withPageTokenHeaders } from '../lib/project-path.mjs';
import { VOICE_API } from '../review/voice-api.mjs';
import { defaultAgentCatalogAdapter } from '../agents/agent-catalog-adapter.mjs';
import {
  buildSelectBotPayload,
  loadSelectedBotPreference,
  normalizeBotDescriptors,
  normalizeFetchBotsResult,
  resolveBotScopeKey,
  resolveBotStatusMeta,
  resolveSelectedBotId,
  resolveServerBotId,
  saveSelectedBotPreference,
} from '../agents/agent-launch-model.mjs';

const VOICE_POLL_INTERVAL_MS = 1500;
const RUNTIME_CACHE_TTL_MS = 30_000;
/** @type {Map<string, any>} */
const runtimeCache = new Map();
/** @type {Set<(scopeKey: string, entry: any) => void>} */
const voiceStatusListeners = new Set();
/** @type {Map<string, Promise<{ nextStream: any, nextPolish: any }>>} */
const voiceInFlightByScope = new Map();
/** @type {Set<string>} */
const autoPreparedScopes = new Set();

/** @param {string} scopeKey */
function readRuntimeCache(scopeKey) {
  const entry = runtimeCache.get(scopeKey);
  if (!entry) return null;
  if (Date.now() - entry.updatedAt > RUNTIME_CACHE_TTL_MS) {
    runtimeCache.delete(scopeKey);
    return null;
  }
  return entry;
}

/** @param {string} scopeKey @param {Record<string, any>} patch */
function writeRuntimeCache(scopeKey, patch) {
  const prev = readRuntimeCache(scopeKey) ?? {
    streamStatus: null,
    polishStatus: null,
    botState: { bots: [], selectedBot: null, sceneBots: null, loaded: false },
  };
  const next = {
    ...prev,
    ...patch,
    updatedAt: Date.now(),
  };
  runtimeCache.set(scopeKey, next);
  if ('streamStatus' in patch || 'polishStatus' in patch) {
    for (const listener of voiceStatusListeners) {
      listener(scopeKey, next);
    }
  }
}

/** @public */
export function resetGlobalSettingsRuntimeCache() {
  runtimeCache.clear();
  voiceInFlightByScope.clear();
  autoPreparedScopes.clear();
}

/** @param {any} streamStatus @param {any} polishStatus */
function calcCombinedDownloadPercent(streamStatus, polishStatus) {
  let downloaded = 0;
  let total = 0;
  for (const item of [streamStatus, polishStatus]) {
    if (!item || typeof item !== 'object') continue;
    const itemTotal = Number(item.totalBytes);
    const itemDown = Number(item.downloadedBytes);
    if (Number.isFinite(itemTotal) && itemTotal > 0) {
      total += itemTotal;
      downloaded += Math.min(itemTotal, Math.max(0, Number.isFinite(itemDown) ? itemDown : 0));
    }
  }
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((downloaded / total) * 100)));
}

/**
 * 汇总本地流式听写与 1GB 顺句小模型的运行状态，供设置中心高亮状态卡展示。
 * @param {any} [streamStatus]
 * @param {any} [polishStatus]
 */
export function summarizeLocalVoiceRuntime(streamStatus = null, polishStatus = null) {
  const streamState = typeof streamStatus?.state === 'string' ? streamStatus.state : '';
  const polishState = typeof polishStatus?.state === 'string' ? polishStatus.state : '';

  if (streamState === 'ready' && polishState === 'ready') {
    return {
      state: 'ready',
      tone: 'success',
      label: '本地实时语音已就绪',
      detail: '流式听写与 1GB 顺句模型均可用',
      progressPercent: 100,
      actionKind: null,
      actionLabel: '',
      isUnsupported: false,
    };
  }

  if (streamState === 'downloading' || polishState === 'downloading') {
    const progressPercent = calcCombinedDownloadPercent(streamStatus, polishStatus);
    return {
      state: 'downloading',
      tone: 'active',
      label: '正在准备本地语音模型',
      detail: progressPercent > 0 ? `下载进度 ${progressPercent}%` : '正在后台下载并校验…',
      progressPercent,
      actionKind: null,
      actionLabel: '',
      isUnsupported: false,
    };
  }

  if (streamState === 'error' || polishState === 'error') {
    const errorMsg = (typeof streamStatus?.error === 'string' && streamStatus.error.trim())
      || (typeof polishStatus?.error === 'string' && polishStatus.error.trim())
      || '下载或校验未完成';
    return {
      state: 'error',
      tone: 'danger',
      label: '本地语音模型准备失败',
      detail: errorMsg,
      progressPercent: 0,
      actionKind: 'retry',
      actionLabel: '重试',
      isUnsupported: false,
    };
  }

  if (streamState === 'unsupported' || streamStatus?.supported === false) {
    return {
      state: 'unsupported',
      tone: 'muted',
      label: '浏览器实时听写',
      detail: '当前设备暂不支持本地流式模型，自动使用浏览器听写',
      progressPercent: 0,
      actionKind: null,
      actionLabel: '',
      isUnsupported: true,
    };
  }

  if (streamState === 'ready' && (!polishState || polishState === 'not_installed' || polishState === 'idle')) {
    return {
      state: 'partial',
      tone: 'warning',
      label: '本地流式听写已就绪',
      detail: '顺句小模型待准备',
      progressPercent: 0,
      actionKind: 'prepare',
      actionLabel: '补全模型',
      isUnsupported: false,
    };
  }

  return {
    state: 'idle',
    tone: 'muted',
    label: '本地语音模型待准备',
    detail: '开启语音或点击准备后将在后台静默下载',
    progressPercent: 0,
    actionKind: 'prepare',
    actionLabel: '立即准备',
    isUnsupported: false,
  };
}

/**
 * @param {string} subpath
 * @param {{ method?: string, body?: any, fetchImpl?: typeof fetch }} [options]
 */
async function requestRuntimeJson(subpath, { method = 'GET', body, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') return null;
  try {
    const headers = withPageTokenHeaders(body !== undefined ? { 'Content-Type': 'application/json' } : {});
    const res = await fetchImpl(projectUrl(subpath), {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let payload = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
    if (!res.ok) return null;
    return payload;
  } catch {
    return null;
  }
}

export const VOICE_PREPARE_PATHS = Object.freeze([VOICE_API.streamPrepare, VOICE_API.polishPrepare]);

/**
 * @param {string} scopeKey
 * @param {{ fetchImpl?: typeof fetch, useDefaultCache?: boolean }} [options]
 */
async function fetchVoiceStatusesShared(scopeKey, { fetchImpl = undefined, useDefaultCache = true } = {}) {
  if (useDefaultCache && voiceInFlightByScope.has(scopeKey)) {
    return /** @type {Promise<{ nextStream: any, nextPolish: any }>} */ (voiceInFlightByScope.get(scopeKey));
  }
  const reqFetch = fetchImpl ?? globalThis.fetch;
  const task = Promise.all([
    requestRuntimeJson(VOICE_API.streamStatus, { fetchImpl: reqFetch }),
    requestRuntimeJson(VOICE_API.polishStatus, { fetchImpl: reqFetch }),
  ]).then(([nextStream, nextPolish]) => {
    /** @type {Record<string, any>} */
    const cachePatch = {};
    if (nextStream && typeof nextStream === 'object') cachePatch.streamStatus = nextStream;
    if (nextPolish && typeof nextPolish === 'object') cachePatch.polishStatus = nextPolish;
    if (useDefaultCache && Object.keys(cachePatch).length > 0) {
      writeRuntimeCache(scopeKey, cachePatch);
    }
    return { nextStream, nextPolish };
  }).finally(() => {
    if (useDefaultCache) voiceInFlightByScope.delete(scopeKey);
  });
  if (useDefaultCache) voiceInFlightByScope.set(scopeKey, task);
  return task;
}

/**
 * 共享触发本地语音流式与顺句模型后台准备，并同步写入 runtimeCache 广播给所有订阅者。
 * @param {string} scopeKey
 * @param {{ fetchImpl?: typeof fetch, useDefaultCache?: boolean }} [options]
 */
export async function prepareLocalVoiceShared(scopeKey, { fetchImpl = undefined, useDefaultCache = true } = {}) {
  const reqFetch = fetchImpl ?? globalThis.fetch;
  const [nextStream, nextPolish] = await Promise.all([
    requestRuntimeJson(VOICE_API.streamPrepare, { method: 'POST', body: {}, fetchImpl: reqFetch }),
    requestRuntimeJson(VOICE_API.polishPrepare, { method: 'POST', body: {}, fetchImpl: reqFetch }),
  ]);
  /** @type {Record<string, any>} */
  const cachePatch = {};
  if (nextStream && typeof nextStream === 'object') cachePatch.streamStatus = nextStream;
  if (nextPolish && typeof nextPolish === 'object') cachePatch.polishStatus = nextPolish;
  if (useDefaultCache && Object.keys(cachePatch).length > 0) {
    writeRuntimeCache(scopeKey, cachePatch);
  }
  return { nextStream, nextPolish };
}

/**
 * 底部状态栏轻量订阅本地语音模型状态：
 * - 与全局设置共享同一份 runtimeCache 与在途请求去重，杜绝重复轮询；
 * - 仅在下载中按 1.5s 轮询，就绪/空闲/不支持/错误或关闭时零后台轮询。
 * @param {{ enabled?: boolean, isPublicReview?: boolean, projectId?: string | null, fetchImpl?: typeof fetch }} [options]
 */
export function useLocalVoiceStatus({
  enabled = true,
  isPublicReview = false,
  projectId = null,
  fetchImpl = undefined,
} = {}) {
  const scopeKey = useMemo(() => resolveBotScopeKey(/** @type {any} */ (projectId), null), [projectId]);
  const useDefaultCache = !isPublicReview && fetchImpl === undefined;
  const cached = useDefaultCache ? readRuntimeCache(scopeKey) : null;
  const [streamStatus, setStreamStatus] = useState(() => cached?.streamStatus ?? null);
  const [polishStatus, setPolishStatus] = useState(() => cached?.polishStatus ?? null);
  const [loaded, setLoaded] = useState(() => Boolean(cached?.streamStatus || cached?.polishStatus));
  const activeRef = useRef(Boolean(enabled && !isPublicReview));
  activeRef.current = Boolean(enabled && !isPublicReview);

  useEffect(() => {
    if (!useDefaultCache) return undefined;
    /** @param {string} changedScope @param {any} entry */
    const listener = (changedScope, entry) => {
      if (changedScope !== scopeKey) return;
      if (entry.streamStatus) setStreamStatus(entry.streamStatus);
      if (entry.polishStatus) setPolishStatus(entry.polishStatus);
      if (entry.streamStatus || entry.polishStatus) setLoaded(true);
    };
    voiceStatusListeners.add(listener);
    return () => { voiceStatusListeners.delete(listener); };
  }, [useDefaultCache, scopeKey]);

  const refresh = useCallback(async () => {
    if (!activeRef.current) return;
    const { nextStream, nextPolish } = await fetchVoiceStatusesShared(scopeKey, { fetchImpl, useDefaultCache });
    if (!activeRef.current) return;
    if (nextStream && typeof nextStream === 'object') setStreamStatus(nextStream);
    if (nextPolish && typeof nextPolish === 'object') setPolishStatus(nextPolish);
    if (nextStream || nextPolish) setLoaded(true);
  }, [scopeKey, fetchImpl, useDefaultCache]);

  useEffect(() => {
    if (!enabled || isPublicReview) return;
    const entry = useDefaultCache ? readRuntimeCache(scopeKey) : null;
    if (entry?.streamStatus || entry?.polishStatus) {
      if (entry.streamStatus) setStreamStatus(entry.streamStatus);
      if (entry.polishStatus) setPolishStatus(entry.polishStatus);
      setLoaded(true);
      return;
    }
    void refresh();
  }, [enabled, isPublicReview, useDefaultCache, scopeKey, refresh]);

  const isDownloading = streamStatus?.state === 'downloading' || polishStatus?.state === 'downloading';
  useEffect(() => {
    if (!enabled || isPublicReview || !isDownloading) return undefined;
    const timer = setInterval(() => {
      void refresh();
    }, VOICE_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [enabled, isPublicReview, isDownloading, refresh]);

  const voiceSummary = useMemo(
    () => summarizeLocalVoiceRuntime(streamStatus, polishStatus),
    [streamStatus, polishStatus],
  );

  useEffect(() => {
    if (!enabled || isPublicReview || !loaded) return;
    if (voiceSummary.state !== 'idle' && voiceSummary.state !== 'partial') return;
    if (autoPreparedScopes.has(scopeKey)) return;
    autoPreparedScopes.add(scopeKey);
    void prepareLocalVoiceShared(scopeKey, { fetchImpl, useDefaultCache }).then(({ nextStream, nextPolish }) => {
      if (!activeRef.current) return;
      if (nextStream && typeof nextStream === 'object') setStreamStatus(nextStream);
      if (nextPolish && typeof nextPolish === 'object') setPolishStatus(nextPolish);
      if (nextStream || nextPolish) setLoaded(true);
    });
  }, [enabled, isPublicReview, loaded, voiceSummary.state, scopeKey, fetchImpl, useDefaultCache]);

  return {
    loaded,
    streamStatus,
    polishStatus,
    voiceSummary,
  };
}

/**
 * 订阅全局设置面板「AI 与语音」分类激活时的本地语音模型状态与默认协作 Bot 列表。
 * 公网评审模式下完全禁用；默认停留在其他分类时不发起网络请求，避免打断面板入场动画。
 * @param {{
 *   open?: boolean,
 *   active?: boolean,
 *   isPublicReview?: boolean,
 *   fetchBots?: ((opts: any) => Promise<any>) | null,
 *   selectBot?: ((payload: any) => Promise<any>) | null,
 *   storage?: Storage | null,
 *   projectId?: string | null,
 *   fetchImpl?: typeof fetch,
 * }} [options]
 */
export function useGlobalSettingsRuntime({
  open = false,
  active = undefined,
  isPublicReview = false,
  fetchBots = null,
  selectBot = null,
  storage = null,
  projectId = null,
  fetchImpl = undefined,
} = {}) {
  const botScopeKey = useMemo(() => resolveBotScopeKey(/** @type {any} */ (projectId), null), [projectId]);
  const useDefaultCache = !isPublicReview && fetchImpl === undefined && fetchBots === null;
  const cached = useDefaultCache ? readRuntimeCache(botScopeKey) : null;
  const [streamStatus, setStreamStatus] = useState(() => cached?.streamStatus ?? null);
  const [polishStatus, setPolishStatus] = useState(() => cached?.polishStatus ?? null);
  const [voiceActionBusy, setVoiceActionBusy] = useState(false);
  const [botState, setBotState] = useState(
    () => cached?.botState ?? { bots: [], selectedBot: null, sceneBots: null, loaded: false },
  );
  const [pickedBotId, setPickedBotId] = useState(() => loadSelectedBotPreference(storage, botScopeKey));
  const openRef = useRef(open);
  openRef.current = open;
  const shouldLoad = Boolean(open && (active ?? true) && !isPublicReview);

  useEffect(() => {
    setPickedBotId(loadSelectedBotPreference(storage, botScopeKey));
  }, [storage, botScopeKey]);

  const refreshVoiceStatuses = useCallback(async () => {
    if (isPublicReview) return;
    const { nextStream, nextPolish } = await fetchVoiceStatusesShared(botScopeKey, {
      fetchImpl,
      useDefaultCache,
    });
    if (!openRef.current) return;
    if (nextStream && typeof nextStream === 'object') setStreamStatus(nextStream);
    if (nextPolish && typeof nextPolish === 'object') setPolishStatus(nextPolish);
  }, [isPublicReview, fetchImpl, useDefaultCache, botScopeKey]);

  const refreshBots = useCallback(async () => {
    if (isPublicReview) return;
    const fn = typeof fetchBots === 'function'
      ? fetchBots
      : (typeof defaultAgentCatalogAdapter?.fetchBots === 'function' ? (/** @type {any} */ opts) => defaultAgentCatalogAdapter.fetchBots(opts) : null);
    if (!fn) {
      setBotState((/** @type {any} */ prev) => ({ ...prev, loaded: true }));
      return;
    }
    try {
      const result = await fn({ force: false });
      if (!openRef.current) return;
      const normalized = normalizeFetchBotsResult(result);
      const nextBotState = { ...normalized, loaded: true };
      setBotState(nextBotState);
      if (useDefaultCache) writeRuntimeCache(botScopeKey, { botState: nextBotState });
    } catch {
      if (!openRef.current) return;
      setBotState({ bots: [], selectedBot: null, sceneBots: null, loaded: true });
    }
  }, [isPublicReview, fetchBots, useDefaultCache, botScopeKey]);

  useEffect(() => {
    if (!shouldLoad) return;
    void refreshVoiceStatuses();
    void refreshBots();
  }, [shouldLoad, refreshVoiceStatuses, refreshBots]);

  const isDownloading = streamStatus?.state === 'downloading' || polishStatus?.state === 'downloading';
  useEffect(() => {
    if (!shouldLoad || !isDownloading) return undefined;
    const timer = setInterval(() => {
      void refreshVoiceStatuses();
    }, VOICE_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [shouldLoad, isDownloading, refreshVoiceStatuses]);

  const prepareLocalVoice = useCallback(async () => {
    if (isPublicReview || voiceActionBusy) return;
    setVoiceActionBusy(true);
    try {
      const { nextStream, nextPolish } = await prepareLocalVoiceShared(botScopeKey, {
        fetchImpl,
        useDefaultCache,
      });
      if (nextStream && typeof nextStream === 'object') setStreamStatus(nextStream);
      if (nextPolish && typeof nextPolish === 'object') setPolishStatus(nextPolish);
      await refreshVoiceStatuses();
    } finally {
      setVoiceActionBusy(false);
    }
  }, [isPublicReview, voiceActionBusy, fetchImpl, useDefaultCache, botScopeKey, refreshVoiceStatuses]);

  const bots = useMemo(
    () => (isPublicReview ? [] : normalizeBotDescriptors(botState.bots)),
    [isPublicReview, botState.bots],
  );
  const serverBotId = useMemo(
    () => resolveServerBotId({ sceneBots: botState.sceneBots, selectedBot: botState.selectedBot, groupId: null }),
    [botState.sceneBots, botState.selectedBot],
  );
  const activeBotId = useMemo(
    () => resolveSelectedBotId(bots, null, /** @type {any} */ (pickedBotId), serverBotId),
    [bots, pickedBotId, serverBotId],
  );
  const activeBot = useMemo(
    () => bots.find((/** @type {any} */ item) => item.id === activeBotId) ?? bots[0] ?? null,
    [bots, activeBotId],
  );

  const chooseDefaultBot = useCallback(async (/** @type {any} */ bot) => {
    if (!bot || isPublicReview) return;
    saveSelectedBotPreference(storage, botScopeKey, bot.id);
    setPickedBotId(bot.id);
    const fn = typeof selectBot === 'function'
      ? selectBot
      : (typeof defaultAgentCatalogAdapter?.selectBot === 'function' ? (/** @type {any} */ payload) => defaultAgentCatalogAdapter.selectBot(payload) : null);
    if (fn) {
      await disposeQuietly(() => fn(buildSelectBotPayload(bot, null)));
    }
  }, [isPublicReview, storage, botScopeKey, selectBot]);

  const voiceSummary = useMemo(
    () => summarizeLocalVoiceRuntime(streamStatus, polishStatus),
    [streamStatus, polishStatus],
  );

  return {
    streamStatus,
    polishStatus,
    voiceSummary,
    voiceActionBusy,
    prepareLocalVoice,
    bots,
    activeBot,
    activeBotId,
    activeBotStatusMeta: activeBot ? resolveBotStatusMeta(activeBot.status) : null,
    botsLoaded: botState.loaded,
    chooseDefaultBot,
  };
}
