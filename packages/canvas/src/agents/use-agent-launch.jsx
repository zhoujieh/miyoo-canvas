// @ts-check
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { defaultAgentCatalogAdapter } from './agent-catalog-adapter.mjs';
import { normalizeFetchBotsResult, saveAgentLaunchPreference } from './agent-launch-model.mjs';

export function generateClientLaunchId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `launch-${crypto.randomUUID()}`;
  }
  return `launch-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 管理本机可用 Agent 目录、按需模型清单缓存与反向拉起新会话调用（通过 adapter 抽象数据源）。
 */
export function useAgentLaunch(/** @type {any} */ {
  connected = true,
  enabled = true,
  storage = null,
  onNotify = null,
  adapter = defaultAgentCatalogAdapter,
} = {}) {
  const [catalog, setCatalog] = useState(/** @type {any} */ ({
    loaded: false,
    available: false,
    agents: [],
    defaultAgentId: null,
    reason: null,
    message: '',
  }));
  const [modelsByAgent, setModelsByAgent] = useState(/** @type {Record<string, any>} */ ({}));
  const [modelsLoadingByAgent, setModelsLoadingByAgent] = useState(/** @type {Record<string, any>} */ ({}));
  const [modelsErrorByAgent, setModelsErrorByAgent] = useState(/** @type {Record<string, any>} */ ({}));
  const [botCatalog, setBotCatalog] = useState({ loaded: false, bots: [], selectedBot: null, sceneBots: null });
  const [launching, setLaunching] = useState(false);

  const modelsCacheRef = useRef(/** @type {Map<any, any>} */ (new Map()));
  const modelsInflightRef = useRef(/** @type {Map<any, any>} */ (new Map()));
  const launchingRef = useRef(false);

  const fetchCatalog = useCallback(async (/** @type {any} */ { force = false } = {}) => {
    const next = await adapter.fetchCatalog({ force });
    setCatalog(next);
    const bundled = next?.modelsByAgent && typeof next.modelsByAgent === 'object' ? next.modelsByAgent : null;
    if (bundled) {
      const nextMap = /** @type {Record<string, any>} */ ({});
      for (const [id, list] of Object.entries(bundled)) {
        if (Array.isArray(list) && list.length > 0) {
          modelsCacheRef.current.set(id, list);
          nextMap[id] = list;
        }
      }
      if (Object.keys(nextMap).length > 0) {
        setModelsByAgent(prev => ({ ...prev, ...nextMap }));
      }
    }
    return next;
  }, [adapter]);

  const ensureModels = useCallback(async (/** @type {any} */ agentId, /** @type {any} */ { force = false } = {}) => {
    if (!agentId) return [];
    if (!force && modelsCacheRef.current.has(agentId)) {
      return modelsCacheRef.current.get(agentId);
    }
    if (!force && modelsInflightRef.current.has(agentId)) {
      return modelsInflightRef.current.get(agentId);
    }
    setModelsLoadingByAgent(prev => ({ ...prev, [agentId]: true }));
    setModelsErrorByAgent(prev => ({ ...prev, [agentId]: '' }));

    const promise = (async () => {
      try {
        const result = await adapter.fetchModels(agentId, { force });
        if (!result.ok) {
          if (result.unsupported) {
            setCatalog((/** @type {any} */ prev) => {
              const nextAgents = (prev.agents ?? []).filter((/** @type {any} */ item) => item?.id !== agentId);
              const nextDefault = prev.defaultAgentId && nextAgents.some((/** @type {any} */ item) => item.id === prev.defaultAgentId)
                ? prev.defaultAgentId
                : ((nextAgents.find((/** @type {any} */ item) => item.isDefault) ?? nextAgents[0])?.id ?? null);
              return {
                ...prev,
                available: prev.available && nextAgents.length > 0,
                agents: nextAgents,
                defaultAgentId: nextDefault,
              };
            });
            return [];
          }
          setModelsErrorByAgent(prev => ({ ...prev, [agentId]: result.message || '读取模型目录失败' }));
          return [];
        }
        const list = Array.isArray(result.models) ? result.models : [];
        modelsCacheRef.current.set(agentId, list);
        setModelsByAgent(prev => ({ ...prev, [agentId]: list }));
        return list;
      } finally {
        modelsInflightRef.current.delete(agentId);
        setModelsLoadingByAgent(prev => ({ ...prev, [agentId]: false }));
      }
    })();

    modelsInflightRef.current.set(agentId, promise);
    return promise;
  }, [adapter]);

  useEffect(() => {
    if (!connected || !enabled) return;
    void fetchCatalog({ force: false });
  }, [connected, enabled, fetchCatalog]);

  const launchSession = useCallback(async (/** @type {any} */ {
    agent,
    model = null,
    effort = null,
    groupId = null,
    groupTitle = null,
    boardId = null,
    itemIds = null,
    serviceId = null,
    dispatchChanges = false,
    retryLaunch = null,
    clientLaunchId = null,
  } = {}) => {
    if (!agent || launchingRef.current) {
      return { ok: false, busy: launchingRef.current };
    }
    launchingRef.current = true;
    setLaunching(true);
    try {
      saveAgentLaunchPreference(storage, { agentId: agent, modelId: model, effort });
      const payload = {
        agent,
        ...(model ? { model } : {}),
        ...(model && effort ? { effort } : {}),
        ...(groupId ? { groupId } : {}),
        ...(groupTitle ? { groupTitle } : {}),
        ...(boardId ? { boardId } : {}),
        ...(Array.isArray(itemIds) && itemIds.length ? { itemIds } : {}),
        ...(serviceId ? { serviceId } : {}),
        ...(dispatchChanges ? { dispatchChanges: true } : {}),
        ...(retryLaunch ? { retryLaunch } : {}),
        clientLaunchId: clientLaunchId || generateClientLaunchId(),
      };
      const result = await adapter.launchSession(payload);
      if (result.ok) {
        onNotify?.(result.dispatched ? '已新建 Agent 会话并发送' : '已新建 Agent 会话');
      }
      return result;
    } finally {
      launchingRef.current = false;
      setLaunching(false);
    }
  }, [adapter, storage, onNotify]);

  const fetchBots = useMemo(
    () => (typeof adapter?.fetchBots === 'function' ? async (/** @type {any} */ opts) => {
      const result = await adapter.fetchBots(opts);
      const normalized = normalizeFetchBotsResult(result);
      setBotCatalog({ loaded: true, ...normalized });
      return result;
    } : null),
    [adapter],
  );
  const selectBot = useMemo(
    () => (typeof adapter?.selectBot === 'function' ? async (/** @type {any} */ payload) => {
      const result = await adapter.selectBot(payload);
      if (result?.ok) {
        setBotCatalog(prev => ({
          ...prev,
          selectedBot: result.selectedBot ?? prev.selectedBot,
          sceneBots: result.sceneBots ?? prev.sceneBots,
        }));
      }
      return result;
    } : null),
    [adapter],
  );

  useEffect(() => {
    if (!connected || !enabled || typeof fetchBots !== 'function') return undefined;
    let cancelled = false;
    void fetchBots({ force: false }).catch(() => {
      if (!cancelled) setBotCatalog({ loaded: true, bots: [], selectedBot: null, sceneBots: null });
    });
    return () => { cancelled = true; };
  }, [connected, enabled, fetchBots]);

  return {
    adapterId: adapter?.id ?? 'orca',
    loaded: catalog.loaded,
    available: catalog.available,
    agents: catalog.agents,
    defaultAgentId: catalog.defaultAgentId,
    unavailableMessage: catalog.message,
    modelsByAgent,
    modelsLoadingByAgent,
    modelsErrorByAgent,
    bots: botCatalog.loaded ? botCatalog.bots : undefined,
    selectedBot: botCatalog.selectedBot,
    sceneBots: botCatalog.sceneBots,
    launching,
    fetchCatalog,
    ensureModels,
    launchSession,
    fetchBots,
    selectBot,
  };
}
