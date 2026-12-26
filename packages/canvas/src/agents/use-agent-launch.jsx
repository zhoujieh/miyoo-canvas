import { useCallback, useEffect, useRef, useState } from 'react';
import { defaultAgentCatalogAdapter } from './agent-catalog-adapter.mjs';
import {
  filterLaunchableAgents,
  loadAgentLaunchPreference,
  resolveSelectedLaunchAgent,
  saveAgentLaunchPreference,
} from './agent-launch-model.mjs';

export function generateClientLaunchId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `launch-${crypto.randomUUID()}`;
  }
  return `launch-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 管理本机可用 Agent 目录、按需模型清单缓存与反向拉起新会话调用（通过 adapter 抽象数据源）。
 */
export function useAgentLaunch({
  connected = true,
  enabled = true,
  storage = null,
  onNotify = null,
  adapter = defaultAgentCatalogAdapter,
} = {}) {
  const [catalog, setCatalog] = useState({
    loaded: false,
    available: false,
    agents: [],
    defaultAgentId: null,
    reason: null,
    message: '',
  });
  const [modelsByAgent, setModelsByAgent] = useState({});
  const [modelsLoadingByAgent, setModelsLoadingByAgent] = useState({});
  const [modelsErrorByAgent, setModelsErrorByAgent] = useState({});
  const [launching, setLaunching] = useState(false);

  const modelsCacheRef = useRef(new Map());
  const modelsInflightRef = useRef(new Map());
  const launchingRef = useRef(false);

  const fetchCatalog = useCallback(async ({ force = false } = {}) => {
    const next = await adapter.fetchCatalog({ force });
    setCatalog(next);
    return next;
  }, [adapter]);

  const ensureModels = useCallback(async (agentId, { force = false } = {}) => {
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
const UNAVAILABLE_AGENT_ERROR_RE = /signed\s*out|logged\s*out|not\s+logged\s*in|not\s+signed\s*in|not\s+installed|not\s+found|enoent|no\s+such\s+file|unauthenticated|auth\s+login|login\s+required/i;

        if (!result.ok) {
          const isExplicitUnavailable = Boolean(
            result.unsupported
            || UNAVAILABLE_AGENT_ERROR_RE.test(String(result.message || result.error || '')),
          );
          if (isExplicitUnavailable) {
            setCatalog(prev => {
              const nextAgents = (prev.agents ?? []).filter(item => item?.id !== agentId);
              const nextDefault = prev.defaultAgentId && nextAgents.some(item => item.id === prev.defaultAgentId)
                ? prev.defaultAgentId
                : ((nextAgents.find(item => item.isDefault) ?? nextAgents[0])?.id ?? null);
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
    if (!connected || !enabled) return undefined;
    let cancelled = false;
    void (async () => {
      const next = await fetchCatalog({ force: false });
      if (cancelled || !next?.available) return;
      const launchable = filterLaunchableAgents(next.agents ?? []);
      if (!launchable.length) return;
      const pref = loadAgentLaunchPreference(storage);
      const primary = resolveSelectedLaunchAgent(launchable, pref, next.defaultAgentId);
      const primaryId = primary?.id ?? null;
      if (primaryId) await ensureModels(primaryId, { force: false });
      if (cancelled) return;
      for (const agent of launchable) {
        if (cancelled) break;
        if (agent?.id && agent.id !== primaryId) {
          void ensureModels(agent.id, { force: false });
        }
      }
    })();
    return () => { cancelled = true; };
  }, [connected, enabled, fetchCatalog, ensureModels, storage]);

  const launchSession = useCallback(async ({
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
    launching,
    fetchCatalog,
    ensureModels,
    launchSession,
  };
}
