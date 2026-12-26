import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { projectUrl, withPageTokenHeaders } from '../canvas/project-path.mjs';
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

async function requestRuntimeJson(subpath, { method = 'GET', body, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') return null;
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
}

/**
 * 订阅全局设置面板打开时的本地语音模型状态与默认协作 Bot 列表。
 * 公网评审模式下完全禁用，不发出任何本地接口请求。
 */
export function useGlobalSettingsRuntime({
  open = false,
  isPublicReview = false,
  fetchBots = null,
  selectBot = null,
  storage = null,
  projectId = null,
  fetchImpl = undefined,
} = {}) {
  const [streamStatus, setStreamStatus] = useState(null);
  const [polishStatus, setPolishStatus] = useState(null);
  const [voiceActionBusy, setVoiceActionBusy] = useState(false);
  const [botState, setBotState] = useState({ bots: [], selectedBot: null, sceneBots: null, loaded: false });
  const botScopeKey = useMemo(() => resolveBotScopeKey(projectId, null), [projectId]);
  const [pickedBotId, setPickedBotId] = useState(() => loadSelectedBotPreference(storage, botScopeKey));
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    setPickedBotId(loadSelectedBotPreference(storage, botScopeKey));
  }, [storage, botScopeKey]);

  const refreshVoiceStatuses = useCallback(async () => {
    if (isPublicReview) return;
    const reqFetch = fetchImpl ?? globalThis.fetch;
    const [nextStream, nextPolish] = await Promise.all([
      requestRuntimeJson('/api/voice/stream/status', { fetchImpl: reqFetch }).catch(() => null),
      requestRuntimeJson('/api/voice/polish/status', { fetchImpl: reqFetch }).catch(() => null),
    ]);
    if (!openRef.current) return;
    if (nextStream && typeof nextStream === 'object') setStreamStatus(nextStream);
    if (nextPolish && typeof nextPolish === 'object') setPolishStatus(nextPolish);
  }, [isPublicReview, fetchImpl]);

  const refreshBots = useCallback(async () => {
    if (isPublicReview) return;
    const fn = typeof fetchBots === 'function'
      ? fetchBots
      : (typeof defaultAgentCatalogAdapter?.fetchBots === 'function' ? opts => defaultAgentCatalogAdapter.fetchBots(opts) : null);
    if (!fn) {
      setBotState(prev => ({ ...prev, loaded: true }));
      return;
    }
    try {
      const result = await fn({ force: false });
      if (!openRef.current) return;
      const normalized = normalizeFetchBotsResult(result);
      setBotState({ ...normalized, loaded: true });
    } catch {
      if (!openRef.current) return;
      setBotState({ bots: [], selectedBot: null, sceneBots: null, loaded: true });
    }
  }, [isPublicReview, fetchBots]);

  useEffect(() => {
    if (!open || isPublicReview) return;
    void refreshVoiceStatuses();
    void refreshBots();
  }, [open, isPublicReview, refreshVoiceStatuses, refreshBots]);

  const isDownloading = streamStatus?.state === 'downloading' || polishStatus?.state === 'downloading';
  useEffect(() => {
    if (!open || isPublicReview || !isDownloading) return undefined;
    const timer = setInterval(() => {
      void refreshVoiceStatuses();
    }, VOICE_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [open, isPublicReview, isDownloading, refreshVoiceStatuses]);

  const prepareLocalVoice = useCallback(async () => {
    if (isPublicReview || voiceActionBusy) return;
    setVoiceActionBusy(true);
    const reqFetch = fetchImpl ?? globalThis.fetch;
    try {
      const [nextStream, nextPolish] = await Promise.all([
        requestRuntimeJson('/api/voice/stream/prepare', { method: 'POST', body: {}, fetchImpl: reqFetch }).catch(() => null),
        requestRuntimeJson('/api/voice/polish/prepare', { method: 'POST', body: {}, fetchImpl: reqFetch }).catch(() => null),
      ]);
      if (nextStream && typeof nextStream === 'object') setStreamStatus(nextStream);
      if (nextPolish && typeof nextPolish === 'object') setPolishStatus(nextPolish);
      await refreshVoiceStatuses();
    } finally {
      setVoiceActionBusy(false);
    }
  }, [isPublicReview, voiceActionBusy, fetchImpl, refreshVoiceStatuses]);

  const bots = useMemo(
    () => (isPublicReview ? [] : normalizeBotDescriptors(botState.bots)),
    [isPublicReview, botState.bots],
  );
  const serverBotId = useMemo(
    () => resolveServerBotId({ sceneBots: botState.sceneBots, selectedBot: botState.selectedBot, groupId: null }),
    [botState.sceneBots, botState.selectedBot],
  );
  const activeBotId = useMemo(
    () => resolveSelectedBotId(bots, null, pickedBotId, serverBotId),
    [bots, pickedBotId, serverBotId],
  );
  const activeBot = useMemo(
    () => bots.find(item => item.id === activeBotId) ?? bots[0] ?? null,
    [bots, activeBotId],
  );

  const chooseDefaultBot = useCallback(async bot => {
    if (!bot || isPublicReview) return;
    saveSelectedBotPreference(storage, botScopeKey, bot.id);
    setPickedBotId(bot.id);
    const fn = typeof selectBot === 'function'
      ? selectBot
      : (typeof defaultAgentCatalogAdapter?.selectBot === 'function' ? payload => defaultAgentCatalogAdapter.selectBot(payload) : null);
    if (fn) {
      await Promise.resolve().then(() => fn(buildSelectBotPayload(bot, null))).catch(() => {});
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
