import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button, Dialog, HStack, Text, Tooltip } from '../ui/controls';
import { PanelHeader, PanelShell, Segmented } from '../ui';
import { AgentBrandGlyph, Glyph } from '../ui/icons';
import { projectUrl } from '../canvas/project-path.mjs';
import {
  formatEffortLabel,
  loadAgentLaunchPreference,
  normalizeLaunchGroupTarget,
  resolveInstalledAgentVisual,
  resolveSelectedLaunchAgent,
  resolveSelectedLaunchEffort,
  resolveSelectedLaunchModel,
  saveAgentLaunchPreference,
} from './agent-launch-model.mjs';

function writeAuthHeaders(extra = {}) {
  const token = typeof document === 'undefined'
    ? ''
    : (document.querySelector('meta[name="miyoo-page-token"]')?.getAttribute('content') ?? '');
  return token ? { ...extra, 'X-Miyoo-Page-Token': token } : extra;
}

function generateClientLaunchId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `launch-${crypto.randomUUID()}`;
  }
  return `launch-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 管理 Orca 动态已安装 Agent 目录、按需模型清单缓存与反向拉起新会话调用。
 */
export function useAgentLaunch({ connected = true, storage = null, onNotify = null } = {}) {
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
  const [dialogState, setDialogState] = useState({ open: false, pendingDispatch: null });

  const openDialog = useCallback((pendingDispatch = null) => {
    setDialogState({ open: true, pendingDispatch });
  }, []);
  const closeDialog = useCallback(() => {
    setDialogState({ open: false, pendingDispatch: null });
  }, []);

  const modelsCacheRef = useRef(new Map());
  const modelsInflightRef = useRef(new Map());
  const launchingRef = useRef(false);

  const fetchCatalog = useCallback(async ({ force = false } = {}) => {
    try {
      const qs = force ? '?force=1' : '';
      const response = await fetch(projectUrl(`/api/agents/orca-catalog${qs}`));
      const data = await response.json().catch(() => ({}));
      const next = {
        loaded: true,
        available: Boolean(response.ok && data?.ok !== false && data?.available),
        agents: Array.isArray(data?.agents) ? data.agents : [],
        defaultAgentId: data?.defaultAgentId ?? null,
        reason: data?.reason ?? null,
        message: data?.message ?? '',
      };
      setCatalog(next);
      return next;
    } catch {
      const fallback = {
        loaded: true,
        available: false,
        agents: [],
        defaultAgentId: null,
        reason: 'network_error',
        message: '无法检测 Orca 宿主环境',
      };
      setCatalog(fallback);
      return fallback;
    }
  }, []);

  useEffect(() => {
    if (!connected) return;
    void fetchCatalog({ force: false });
  }, [connected, fetchCatalog]);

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
        const qs = `agent=${encodeURIComponent(agentId)}${force ? '&force=1' : ''}`;
        const response = await fetch(projectUrl(`/api/agents/orca-models?${qs}`));
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data?.ok === false) {
          const msg = data?.message || '读取模型目录失败';
          setModelsErrorByAgent(prev => ({ ...prev, [agentId]: msg }));
          return [];
        }
        const list = Array.isArray(data.models) ? data.models : [];
        modelsCacheRef.current.set(agentId, list);
        setModelsByAgent(prev => ({ ...prev, [agentId]: list }));
        return list;
      } catch {
        setModelsErrorByAgent(prev => ({ ...prev, [agentId]: '读取模型目录失败，请重试' }));
        return [];
      } finally {
        modelsInflightRef.current.delete(agentId);
        setModelsLoadingByAgent(prev => ({ ...prev, [agentId]: false }));
      }
    })();

    modelsInflightRef.current.set(agentId, promise);
    return promise;
  }, []);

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
      const response = await fetch(projectUrl('/api/agents/sessions/launch'), {
        method: 'POST',
        headers: writeAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.ok === false) {
        return {
          ok: false,
          available: data?.available !== false,
          code: data?.code ?? null,
          retryable: Boolean(data?.retryable && data?.operationId),
          operationId: data?.operationId ?? null,
          message: data?.message || '自动新建会话失败',
        };
      }
      if (data?.dispatched) {
        onNotify?.('已新建 Agent 会话并发送修改单');
      } else {
        onNotify?.('已在 Orca 后台新建 Agent 会话');
      }
      return {
        ok: true,
        agent: data.agent ?? null,
        dispatched: Boolean(data.dispatched),
        dispatchError: data.dispatchError ?? null,
      };
    } catch {
      return {
        ok: false,
        available: true,
        code: 'NETWORK_ERROR',
        retryable: false,
        operationId: null,
        message: '网络异常，未能启动新会话',
      };
    } finally {
      launchingRef.current = false;
      setLaunching(false);
    }
  }, [storage, onNotify]);

  return {
    loaded: catalog.loaded,
    available: catalog.available,
    agents: catalog.agents,
    defaultAgentId: catalog.defaultAgentId,
    unavailableMessage: catalog.message,
    modelsByAgent,
    modelsLoadingByAgent,
    modelsErrorByAgent,
    launching,
    dialogOpen: dialogState.open,
    pendingDispatch: dialogState.pendingDispatch,
    openDialog,
    closeDialog,
    fetchCatalog,
    ensureModels,
    launchSession,
  };
}

/**
 * 画布内 Orca 风格新建 Agent 会话选择器：
 * - 左侧竖栏：动态展示已安装 Agent 品牌图标；
 * - 右侧列表：动态展示当前 Agent 模型清单（首次拉取仅右侧轻量加载态，不阻塞弹窗打开）；
 * - 底部滑块：按所选模型 `efforts` 动态渲染思考深度分段滑块，不支持时自动隐藏。
 */
export function AgentLaunchDialog({
  isOpen = false,
  onClose,
  launchState,
  pendingDispatch = null,
  currentGroupId = null,
  currentGroupTitle = null,
  storage = null,
  onLaunched = null,
}) {
  const titleId = useId();
  const installedAgents = launchState?.agents ?? [];
  const defaultAgentId = launchState?.defaultAgentId ?? null;
  const launching = Boolean(launchState?.launching);

  const [selectedAgentId, setSelectedAgentId] = useState(() => {
    const pref = loadAgentLaunchPreference(storage);
    return resolveSelectedLaunchAgent(installedAgents, pref, defaultAgentId)?.id ?? null;
  });
  const [selectedModelId, setSelectedModelId] = useState(() => {
    const pref = loadAgentLaunchPreference(storage);
    const initAgentId = resolveSelectedLaunchAgent(installedAgents, pref, defaultAgentId)?.id ?? null;
    const initModels = initAgentId ? (launchState?.modelsByAgent?.[initAgentId] ?? []) : [];
    return resolveSelectedLaunchModel(initModels, pref, initAgentId)?.id ?? null;
  });
  const [selectedEffort, setSelectedEffort] = useState(() => {
    const pref = loadAgentLaunchPreference(storage);
    const initAgentId = resolveSelectedLaunchAgent(installedAgents, pref, defaultAgentId)?.id ?? null;
    const initModels = initAgentId ? (launchState?.modelsByAgent?.[initAgentId] ?? []) : [];
    const initModel = resolveSelectedLaunchModel(initModels, pref, initAgentId);
    return resolveSelectedLaunchEffort(initModel, pref, initAgentId);
  });
  const [submitError, setSubmitError] = useState('');
  const [retryOpId, setRetryOpId] = useState(null);
  const launchKeyRef = useRef(null);

  const targetGroup = useMemo(() => normalizeLaunchGroupTarget(
    pendingDispatch?.groupId ?? currentGroupId,
    pendingDispatch?.groupTitle ?? currentGroupTitle,
  ), [pendingDispatch?.groupId, pendingDispatch?.groupTitle, currentGroupId, currentGroupTitle]);

  const isDispatchMode = Boolean(
    pendingDispatch && (pendingDispatch.dispatchChanges || (pendingDispatch.itemIds?.length ?? 0) > 0),
  );

  // 每次打开弹窗时恢复上次选择的 Agent 偏好，并重置本次幂等键与错误状态。
  useEffect(() => {
    if (!isOpen) return;
    launchKeyRef.current = generateClientLaunchId();
    setSubmitError('');
    setRetryOpId(null);
    const pref = loadAgentLaunchPreference(storage);
    const initialAgent = resolveSelectedLaunchAgent(installedAgents, pref, defaultAgentId);
    setSelectedAgentId(initialAgent?.id ?? null);
  }, [isOpen, installedAgents, defaultAgentId, storage]);

  // 切换 Agent 时异步按需拉取模型（不阻塞弹窗打开）。
  useEffect(() => {
    if (!isOpen || !selectedAgentId) return;
    void launchState?.ensureModels?.(selectedAgentId, { force: false });
  }, [isOpen, selectedAgentId, launchState?.ensureModels]);

  const currentModels = selectedAgentId ? (launchState?.modelsByAgent?.[selectedAgentId] ?? []) : [];
  const loadingModels = Boolean(selectedAgentId && launchState?.modelsLoadingByAgent?.[selectedAgentId]);
  const modelsError = selectedAgentId ? (launchState?.modelsErrorByAgent?.[selectedAgentId] ?? '') : '';

  // 模型列表到位后按上次偏好或默认值自动选中模型与思考深度。
  useEffect(() => {
    if (!isOpen || !selectedAgentId) return;
    if (!currentModels.length) {
      setSelectedModelId(null);
      setSelectedEffort(null);
      return;
    }
    const pref = loadAgentLaunchPreference(storage);
    const picked = resolveSelectedLaunchModel(currentModels, pref, selectedAgentId);
    setSelectedModelId(prev => (prev && currentModels.some(m => m.id === prev) ? prev : (picked?.id ?? null)));
  }, [isOpen, selectedAgentId, currentModels, storage]);

  const activeModel = useMemo(
    () => currentModels.find(model => model.id === selectedModelId) ?? null,
    [currentModels, selectedModelId],
  );

  useEffect(() => {
    if (!isOpen || !activeModel) {
      setSelectedEffort(null);
      return;
    }
    const pref = loadAgentLaunchPreference(storage);
    const nextEffort = resolveSelectedLaunchEffort(activeModel, pref, selectedAgentId);
    setSelectedEffort(prev => (
      prev && activeModel.efforts?.some(e => e.value === prev) ? prev : nextEffort
    ));
  }, [isOpen, activeModel, selectedAgentId, storage]);

  const effortOptions = useMemo(() => (
    (activeModel?.efforts ?? []).map(effort => ({
      value: effort.value,
      label: formatEffortLabel(effort),
    }))
  ), [activeModel]);

  const activeAgent = installedAgents.find(a => a.id === selectedAgentId) ?? null;
  const activeAgentVisual = activeAgent ? resolveInstalledAgentVisual(activeAgent) : null;
  const canSubmit = Boolean(selectedAgentId && !launching && (!loadingModels || currentModels.length > 0));

  async function handleConfirm({ useRetryOp = false } = {}) {
    if (!canSubmit || !launchState?.launchSession) return;
    setSubmitError('');
    const result = await launchState.launchSession({
      agent: selectedAgentId,
      model: activeModel?.id ?? null,
      effort: effortOptions.length > 0 ? selectedEffort : null,
      groupId: targetGroup.groupId,
      groupTitle: targetGroup.groupTitle,
      boardId: pendingDispatch?.boardId ?? null,
      itemIds: pendingDispatch?.itemIds ?? null,
      serviceId: pendingDispatch?.serviceId ?? null,
      dispatchChanges: isDispatchMode,
      retryLaunch: useRetryOp ? retryOpId : null,
      clientLaunchId: useRetryOp ? generateClientLaunchId() : launchKeyRef.current,
    });
    if (result?.ok) {
      setRetryOpId(null);
      onLaunched?.(result);
      onClose?.();
      return;
    }
    if (!result?.busy) {
      setSubmitError(result?.message || '自动新建会话失败');
      setRetryOpId(result?.retryable ? result.operationId : null);
    }
  }

  return (
    <Dialog
      isOpen={isOpen}
      onOpenChange={open => { if (!open && !launching) onClose?.(); }}
      purpose="form"
      aria-labelledby={titleId}
      padding={0}
      className="agent-launch-dialog"
    >
      <PanelShell
        data-testid="agent-launch-dialog"
        header={
          <PanelHeader
            title={isDispatchMode ? '新建会话并交给 Agent' : '新建 Agent 会话'}
            titleId={titleId}
            badge={
              <span className="agent-launch-group-badge" data-testid="agent-launch-group">
                {targetGroup.displayLabel}
              </span>
            }
            onClose={launching ? null : onClose}
          />
        }
      >
        <div className="agent-launch-split">
          <div className="agent-launch-rail" role="tablist" aria-label="选择 Agent 品牌" aria-orientation="vertical">
            {installedAgents.map(agent => {
              const visual = resolveInstalledAgentVisual(agent);
              const selected = agent.id === selectedAgentId;
              return (
                <Tooltip key={agent.id} content={visual.displayName} placement="end" focusTrigger="always">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    aria-label={visual.displayName}
                    className="agent-launch-provider-btn"
                    data-testid="agent-launch-provider"
                    data-provider-id={agent.id}
                    data-agent-brand={visual.brand || 'fallback'}
                    data-selected={selected ? 'true' : undefined}
                    disabled={launching}
                    onClick={() => {
                      setSelectedAgentId(agent.id);
                      setSelectedModelId(null);
                      setSubmitError('');
                      setRetryOpId(null);
                    }}
                  >
                    {visual.brand ? (
                      <AgentBrandGlyph brand={visual.brand} size={18} />
                    ) : (
                      <span className="agent-launch-provider-initial" aria-hidden="true">{visual.initial}</span>
                    )}
                  </button>
                </Tooltip>
              );
            })}
          </div>

          <div className="agent-launch-models-pane">
            <div className="agent-launch-models-head">
              <Text size="sm" weight="semibold">{activeAgentVisual?.displayName || '选择模型'}</Text>
            </div>
            <div className="agent-launch-models-list" role="listbox" aria-label="选择模型" data-testid="agent-launch-models">
              {loadingModels && currentModels.length === 0 ? (
                <div className="agent-launch-models-state" data-testid="agent-launch-models-loading">
                  <Text type="caption" color="tertiary">正在读取模型目录…</Text>
                </div>
              ) : modelsError && currentModels.length === 0 ? (
                <div className="agent-launch-models-state" data-testid="agent-launch-models-error">
                  <Text type="caption" color="secondary">{modelsError}</Text>
                  <Button
                    size="sm"
                    variant="ghost"
                    label="重试"
                    onClick={() => { if (selectedAgentId) void launchState?.ensureModels?.(selectedAgentId, { force: true }); }}
                  />
                </div>
              ) : currentModels.length === 0 ? (
                <div className="agent-launch-models-state">
                  <Text type="caption" color="tertiary">将使用 {activeAgentVisual?.displayName || '默认'} 的默认模型启动</Text>
                </div>
              ) : (
                currentModels.map(model => {
                  const selected = model.id === selectedModelId;
                  return (
                    <button
                      key={model.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className="agent-launch-model-item"
                      data-testid="agent-launch-model"
                      data-model-id={model.id}
                      data-selected={selected ? 'true' : undefined}
                      disabled={launching}
                      onClick={() => {
                        setSelectedModelId(model.id);
                        setSubmitError('');
                      }}
                    >
                      <span className="agent-launch-model-label">{model.label}</span>
                      <span className="agent-launch-model-check" aria-hidden="true">
                        {selected ? <Glyph name="Check" size={14} /> : null}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>

        {effortOptions.length > 0 && (
          <div className="agent-launch-effort" data-testid="agent-launch-effort">
            <Text type="caption" color="secondary" className="agent-launch-effort-label">思考深度</Text>
            <Segmented
              label="思考深度"
              options={effortOptions}
              value={selectedEffort}
              isDisabled={launching}
              layout="fill"
              onChange={setSelectedEffort}
            />
          </div>
        )}

        {submitError && (
          <div className="agent-launch-error" role="alert" data-testid="agent-launch-error">
            <Text type="caption" color="secondary">{submitError}</Text>
          </div>
        )}

        <HStack className="agent-launch-footer" gap={1.5} justify="end" align="center">
          <Button size="sm" variant="ghost" label="取消" isDisabled={launching} onClick={onClose} />
          {retryOpId ? (
            <Button
              size="sm"
              variant="primary"
              data-testid="agent-launch-retry"
              label="幂等重试"
              isLoading={launching}
              isDisabled={launching}
              onClick={() => void handleConfirm({ useRetryOp: true })}
            />
          ) : (
            <Button
              size="sm"
              variant="primary"
              data-testid="agent-launch-submit"
              label={isDispatchMode ? '新建并发送' : '新建会话'}
              isLoading={launching}
              isDisabled={!canSubmit}
              onClick={() => void handleConfirm({ useRetryOp: false })}
            />
          )}
        </HStack>
      </PanelShell>
    </Dialog>
  );
}
