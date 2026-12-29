// @ts-check
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { selectChangeSheetTarget } from '../agents/agent-target.mjs';
import {
  enrichChangeSheetAgents,
  resolveActiveTargetAgentId,
  resolveAssociatedBoardAgent,
  resolveBoardTargetAgentIdForSelection,
  resolveDispatchDecision,
  resolveGroupBoundAgentId,
  selectActiveChangeItems,
  selectElementDeliverableItemIds,
} from './agent-selection-model.mjs';

/** @param {any} changeSheet */
async function safeRefreshChangeSheet(changeSheet) {
  try {
    return await changeSheet.refresh();
  } catch {
    return null;
  }
}

/**
 * 画板工作区「Agent 选择与派单」状态领域 hook：管理目标 Agent 选择、连接引导与派发调度。
 * @param {{
 *   mergedAgents: any[],
 *   changeSheet: any,
 *   review: any,
 *   styles: any,
 *   onActivateCanvas?: (() => void) | null,
 *   model: any,
 *   entries: any[],
 *   selected: string | null,
 *   board: any,
 *   currentGroupId?: string | null,
 *   currentGroupTitle?: string | null,
 *   canCreateSession?: boolean,
 *   onRequestCreateSession?: ((payload: any) => void) | null,
 *   showTransientStatus: (msg: any, durationMs?: number) => void,
 *   clearBrowserStatus: () => void,
 * }} params
 */
export function useAgentSelection({
  mergedAgents,
  changeSheet,
  review,
  styles,
  onActivateCanvas = null,
  model,
  entries,
  selected,
  board,
  currentGroupId = null,
  currentGroupTitle = null,
  canCreateSession = false,
  onRequestCreateSession = null,
  showTransientStatus,
  clearBrowserStatus,
}) {
  const [pendingTargetPick, setPendingTargetPick] = useState(/** @type {{ itemIds: string[] | null, serviceId: string | null } | null} */ (null));
  const [selectedTargetAgentId, setSelectedTargetAgentId] = useState(/** @type {string | null} */ (null));
  const [selectedTargetByBoard, setSelectedTargetByBoard] = useState(/** @type {Record<string, string>} */ ({}));
  const [connectGuideOpen, setConnectGuideOpen] = useState(false);

  const wakeableAgents = useMemo(() => mergedAgents.filter(agent => agent.canWake), [mergedAgents]);
  const activeSelectedTargetAgentId = useMemo(
    () => resolveActiveTargetAgentId(selectedTargetAgentId, wakeableAgents),
    [selectedTargetAgentId, wakeableAgents],
  );
  const resolveBoardTargetAgentId = useCallback(
    (/** @type {string | null} */ boardId) => resolveBoardTargetAgentIdForSelection({
      boardId,
      selectedTargetByBoard,
      activeSelectedTargetAgentId,
      wakeableAgents,
      groupOf: model?.groupOf ?? null,
    }),
    [selectedTargetByBoard, activeSelectedTargetAgentId, wakeableAgents, model],
  );

  const prevGroupIdRef = useRef(currentGroupId);
  useEffect(() => {
    if (prevGroupIdRef.current === currentGroupId) return;
    prevGroupIdRef.current = currentGroupId;
    setSelectedTargetAgentId(resolveGroupBoundAgentId(currentGroupId, wakeableAgents));
  }, [currentGroupId, wakeableAgents]);

  useEffect(() => {
    if (selectedTargetAgentId && !wakeableAgents.some(agent => agent.agentId === selectedTargetAgentId)) {
      setSelectedTargetAgentId(null);
    }
  }, [selectedTargetAgentId, wakeableAgents]);

  useEffect(() => {
    if (mergedAgents.length > 0 && connectGuideOpen) {
      setConnectGuideOpen(false);
    }
  }, [mergedAgents.length, connectGuideOpen]);

  const hasWakeableAgent = wakeableAgents.length > 0 || Boolean(changeSheet.state?.bindingSummary?.bound);

  const openConnectGuide = useCallback(() => {
    clearBrowserStatus();
    onActivateCanvas?.();
    changeSheet.setOpen(true);
    setConnectGuideOpen(true);
  }, [clearBrowserStatus, onActivateCanvas, changeSheet]);

  const targetResolution = useMemo(() => selectChangeSheetTarget(/** @type {any} */ ({
    agents: mergedAgents,
    items: selectActiveChangeItems(changeSheet.state?.items),
    bindingSummary: changeSheet.state?.bindingSummary,
    boardOwners: changeSheet.state?.boardOwners,
    groupOf: model?.groupOf ?? null,
  })), [mergedAgents, changeSheet.state?.items, changeSheet.state?.bindingSummary, changeSheet.state?.boardOwners, model]);

  const commentBoardId = review.draft?.type === 'add' ? (review.draft.anchor?.scene ?? selected) : (review.note?.scene ?? selected);
  const commentAssociation = useMemo(() => resolveAssociatedBoardAgent({
    boardId: commentBoardId,
    selectedTargetByBoard,
    activeSelectedTargetAgentId,
    agents: mergedAgents,
    bindingSummary: changeSheet.state?.bindingSummary,
    boardOwners: changeSheet.state?.boardOwners,
    groupOf: model?.groupOf ?? null,
  }), [commentBoardId, selectedTargetByBoard, activeSelectedTargetAgentId, mergedAgents, changeSheet.state?.bindingSummary, changeSheet.state?.boardOwners, model]);
  const commentTargetAgent = commentAssociation.associated ? commentAssociation.agent : null;
  const commentNeedsAgentPick = !commentAssociation.associated && (canCreateSession || wakeableAgents.length > 0);

  const inspectorTargetBoardId = styles.selectedPage?.sceneId ?? board?.id ?? null;
  const inspectorAssociation = useMemo(() => (inspectorTargetBoardId ? resolveAssociatedBoardAgent({
    boardId: inspectorTargetBoardId,
    selectedTargetByBoard,
    activeSelectedTargetAgentId,
    agents: mergedAgents,
    bindingSummary: changeSheet.state?.bindingSummary,
    boardOwners: changeSheet.state?.boardOwners,
    groupOf: model?.groupOf ?? null,
  }) : { associated: false, reason: 'no_board', agent: null }), [
    inspectorTargetBoardId,
    selectedTargetByBoard,
    activeSelectedTargetAgentId,
    mergedAgents,
    changeSheet.state?.bindingSummary,
    changeSheet.state?.boardOwners,
    model,
  ]);
  const inspectorTargetAgent = inspectorAssociation.associated ? inspectorAssociation.agent : null;
  const inspectorNeedsAgentPick = Boolean(inspectorTargetBoardId)
    && !inspectorAssociation.associated
    && (canCreateSession || wakeableAgents.length > 0);

  /**
   * @param {{
   *   itemIds?: string[] | null,
   *   serviceId?: string | null,
   *   refreshFirst?: boolean,
   *   targetAgentId?: string | null,
   *   boardId?: string | null,
   *   createNewSession?: boolean,
   *   onDispatched?: (() => void) | null,
   * }} [options]
   */
  async function dispatchTargetItems({
    itemIds = null,
    serviceId = null,
    refreshFirst = false,
    targetAgentId = null,
    boardId = null,
    createNewSession = false,
    onDispatched = null,
  } = {}) {
    const payload = refreshFirst ? await safeRefreshChangeSheet(changeSheet) : null;
    const sourceItems = payload?.data?.items ?? changeSheet.getLatestItems?.() ?? changeSheet.state?.items ?? [];
    const bindingSummary = payload?.bindingSummary ?? changeSheet.state?.bindingSummary;
    const boardOwners = payload?.data?.boardOwners ?? changeSheet.state?.boardOwners;

    const scopedItems = itemIds?.length
      ? sourceItems.filter((/** @type {any} */ item) => itemIds.includes(item.id))
      : selectActiveChangeItems(sourceItems);
    const inferredBoardId = boardId
      ?? (scopedItems.length === 1 ? (scopedItems[0].boardId ?? scopedItems[0].sceneId ?? null) : null)
      ?? null;
    const inferredGroupId = (inferredBoardId && model?.groupOf?.(inferredBoardId)) || currentGroupId || null;
    const inferredGroupTitle = entries.find(entry => entry.id === inferredGroupId)?.title ?? currentGroupTitle ?? null;

    if (createNewSession && canCreateSession && onRequestCreateSession) {
      setPendingTargetPick(null);
      onRequestCreateSession({
        itemIds: itemIds?.length ? itemIds : null,
        serviceId,
        boardId: inferredBoardId,
        groupId: inferredGroupId,
        groupTitle: inferredGroupTitle,
        dispatchChanges: true,
        onDispatched,
      });
      return false;
    }

    const explicitBoardOverrideId = inferredBoardId
      ? resolveActiveTargetAgentId(selectedTargetByBoard[inferredBoardId], wakeableAgents)
      : null;
    const effectiveRequestedAgentId = targetAgentId || explicitBoardOverrideId || activeSelectedTargetAgentId || null;

    const decision = resolveDispatchDecision({
      sourceItems,
      itemIds,
      mergedAgents,
      wakeableAgents,
      bindingSummary,
      boardOwners,
      requestedAgentId: effectiveRequestedAgentId,
      explicitTargetAgentId: targetAgentId || null,
      serviceId,
      groupOf: model?.groupOf ?? null,
    });

    if (decision.kind === 'notify') {
      setPendingTargetPick(null);
      const ok = await changeSheet.notifyAgent({
        targetAgentId: decision.targetAgentId,
        itemIds,
        serviceId,
      });
      if (ok) {
        const notice = changeSheet.getLastNotice?.();
        if (notice) showTransientStatus(notice, 3500);
      } else if (itemIds?.length) {
        showTransientStatus(changeSheet.getLastError?.() || '派单失败，修改已保留在修改单', 0);
      }
      return ok;
    }

    if (decision.kind === 'notify_legacy') {
      setPendingTargetPick(null);
      const ok = await changeSheet.notifyAgent({ itemIds, serviceId });
      if (!ok && itemIds?.length) {
        showTransientStatus(changeSheet.getLastError?.() || '派单失败，修改已保留在修改单', 0);
      }
      return ok;
    }

    if (decision.kind === 'pick') {
      setPendingTargetPick(decision.pendingPick ?? null);
      onActivateCanvas?.();
      changeSheet.setOpen(true);
      showTransientStatus('请在修改单中选择要派发的 Agent');
      return false;
    }

    if (canCreateSession && onRequestCreateSession) {
      setPendingTargetPick(null);
      onRequestCreateSession({
        itemIds: itemIds?.length ? itemIds : null,
        serviceId,
        boardId: inferredBoardId,
        groupId: inferredGroupId,
        groupTitle: inferredGroupTitle,
        dispatchChanges: true,
        onDispatched,
      });
      return false;
    }

    setPendingTargetPick(null);
    showTransientStatus({
      text: '已存到修改单，暂未连接 Agent',
      action: { label: '查看修改单', onClick: openConnectGuide },
    }, 3000);
    return false;
  }

  /** @param {any} result @param {string | null} [boardId] */
  function handleLaunchedSession(result, boardId = null) {
    const launchedId = result?.agent?.agentId ?? null;
    if (!launchedId) return;
    setSelectedTargetAgentId(launchedId);
    if (boardId) {
      setSelectedTargetByBoard(prev => (prev[boardId] === launchedId ? prev : { ...prev, [boardId]: launchedId }));
    }
  }

  /** @param {any} [params] */
  async function handleDirectLaunchElement({
    sceneId,
    route,
    selector,
    serviceId = null,
    launchConfig = null,
    launchSession = null,
  } = {}) {
    if (!sceneId || !selector || !launchConfig || !launchSession) {
      return { ok: false, message: '当前环境不支持新建会话' };
    }
    await styles.flush?.();
    const refreshed = await safeRefreshChangeSheet(changeSheet);
    const items = refreshed?.data?.items ?? changeSheet.getLatestItems?.() ?? [];
    const elementDeliverableIds = selectElementDeliverableItemIds({
      items,
      sceneId,
      selector,
      route,
    });
    if (!elementDeliverableIds.length) {
      showTransientStatus('当前选中元素没有未发送的修改');
      return { ok: false, message: '当前选中元素没有未发送的修改' };
    }
    const inferredGroupId = model?.groupOf?.(sceneId) || currentGroupId || null;
    const inferredGroupTitle = entries.find(entry => entry.id === inferredGroupId)?.title ?? currentGroupTitle ?? null;
    const result = await launchSession({
      ...launchConfig,
      groupId: inferredGroupId && !String(inferredGroupId).startsWith(':') ? inferredGroupId : null,
      groupTitle: inferredGroupTitle,
      boardId: sceneId,
      serviceId,
      itemIds: elementDeliverableIds,
      dispatchChanges: true,
    });
    if (result?.ok) {
      handleLaunchedSession(result, sceneId);
      void changeSheet.refresh();
    }
    return result;
  }

  /** @param {any} [params] */
  async function handleDirectDispatchElement({
    sceneId,
    route,
    selector,
    serviceId = null,
    targetAgentId = null,
    createNewSession = false,
  } = {}) {
    if (!sceneId || !selector) return false;
    await styles.flush?.();
    const refreshed = await safeRefreshChangeSheet(changeSheet);
    const items = refreshed?.data?.items ?? changeSheet.getLatestItems?.() ?? [];
    const elementDeliverableIds = selectElementDeliverableItemIds({
      items,
      sceneId,
      selector,
      route,
    });
    if (!elementDeliverableIds.length) {
      showTransientStatus('当前选中元素没有未发送的修改');
      return false;
    }
    return dispatchTargetItems({
      itemIds: elementDeliverableIds,
      serviceId,
      boardId: sceneId,
      refreshFirst: false,
      targetAgentId: targetAgentId ?? resolveBoardTargetAgentId(sceneId),
      createNewSession,
    });
  }

  /** @param {any} _phase @param {string | null} [targetAgentId] */
  function handleNotifyAgent(_phase, targetAgentId = null) {
    void dispatchTargetItems({
      itemIds: null,
      refreshFirst: false,
      targetAgentId: targetAgentId ?? (targetResolution.mode === 'pick' ? activeSelectedTargetAgentId : null),
    });
  }

  /** @param {any} agent @param {string | null} [boardId] */
  function handleSelectTargetAgent(agent, boardId = null) {
    if (!agent?.canWake) return;
    if (boardId) {
      setSelectedTargetByBoard(prev => (prev[boardId] === agent.agentId ? prev : { ...prev, [boardId]: agent.agentId }));
    } else {
      setSelectedTargetAgentId(agent.agentId);
    }
    if (pendingTargetPick) {
      const pending = pendingTargetPick;
      setPendingTargetPick(null);
      clearBrowserStatus();
      void changeSheet.notifyAgent({
        targetAgentId: agent.agentId,
        itemIds: pending.itemIds ?? null,
        serviceId: pending.serviceId ?? null,
      }).then((/** @type {boolean} */ ok) => {
        if (!ok && pending.itemIds?.length) {
          showTransientStatus(changeSheet.getLastError?.() || '派单失败，修改已保留在修改单', 0);
        }
      });
    }
  }

  const selectedBoardTargetAgentId = useMemo(
    () => resolveBoardTargetAgentId(selected),
    [resolveBoardTargetAgentId, selected],
  );

  const changeSheetAgents = useMemo(
    () => enrichChangeSheetAgents(mergedAgents, { entries, model }),
    [mergedAgents, entries, model],
  );

  return {
    activeSelectedTargetAgentId,
    selectedBoardTargetAgentId,
    pendingTargetPick,
    setPendingTargetPick,
    connectGuideOpen,
    setConnectGuideOpen,
    hasWakeableAgent,
    targetResolution,
    commentTargetAgent,
    commentNeedsAgentPick,
    inspectorTargetAgent,
    inspectorNeedsAgentPick,
    changeSheetAgents,
    dispatchTargetItems,
    handleDirectDispatchElement,
    handleDirectLaunchElement,
    handleLaunchedSession,
    handleNotifyAgent,
    handleSelectTargetAgent,
  };
}
