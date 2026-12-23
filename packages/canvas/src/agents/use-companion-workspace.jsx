import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { CompanionEntryPortal } from './companion-entry';
import { companionStreamStore } from './companion-stream-store.mjs';
import {
  COMPANION_ANCHOR_KINDS,
  COMPANION_STATES,
  createCompanionEntryState,
  reduceCompanionEntry,
} from './companion-entry-model.mjs';
import {
  HoldCompareOverlay,
  UnifiedAvatarPinsPortal,
  applyHoldCompareStyle,
  clearDoneStyleRulesOnBridges,
} from '../review/unified-avatar-pins';
import {
  buildAnchorRestoreHint,
  deriveUnifiedAvatarPins,
  resolvePinInteractionPlan,
} from '../review/unified-avatar-pin-model.mjs';
import { selectElementDeliverableItemIds } from '../workspace/agent-selection-model.mjs';

function unionRects(rects) {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const r of rects) {
    if (!r || r.width <= 0 || r.height <= 0) continue;
    left = Math.min(left, r.left);
    top = Math.min(top, r.top);
    right = Math.max(right, r.right);
    bottom = Math.max(bottom, r.bottom);
  }
  if (!Number.isFinite(left)) return null;
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

function measureDomAnchor({
  currentSceneId,
  sceneBoards = [],
  selectedBoardIds = [],
  selectedSection = null,
  styles = null,
  bridges = null,
  recentlyCreatedSceneId = null,
}) {
  if (typeof document === 'undefined') return null;

  // 1) 选中页面内元素 / V 编辑属性
  if (styles?.element && styles.selectedPage?.sceneId) {
    const boardId = styles.selectedPage.sceneId;
    const esc = CSS.escape(boardId);
    const boardNode = document.querySelector(`[data-board="${esc}"] .board-surface`)
      ?? document.querySelector(`[data-board="${esc}"] .device-content`);
    const boardRect = boardNode?.getBoundingClientRect() ?? null;
    const contentNode = document.querySelector(`[data-board="${esc}"] .device-content`);
    const contentRect = contentNode?.getBoundingClientRect() ?? boardRect;
    const viewport = bridges?.get?.(boardId)?.state?.viewport;
    let elementRect = null;
    if (contentRect && styles.anchorRect && viewport?.w > 0 && viewport?.h > 0) {
      const sx = contentRect.width / viewport.w;
      const sy = contentRect.height / viewport.h;
      elementRect = {
        left: contentRect.left + styles.anchorRect.x * sx,
        top: contentRect.top + styles.anchorRect.y * sy,
        width: styles.anchorRect.w * sx,
        height: styles.anchorRect.h * sy,
      };
    }
    return {
      kind: COMPANION_ANCHOR_KINDS.ELEMENT,
      sceneId: currentSceneId,
      boardId,
      route: styles.selectedPage.route ?? '/',
      serviceId: styles.selectedPage.serviceId ?? null,
      selector: styles.element.selector,
      elementText: styles.element.text ?? null,
      tag: styles.element.tag ?? null,
      rect: elementRect,
      boardRect,
      elementOutOfView: !elementRect,
    };
  }

  // 2) 选中分组 Section
  if (selectedSection) {
    const esc = CSS.escape(selectedSection);
    const capsule = document.querySelector(`[data-section="${esc}"] .section-title-capsule`);
    const rect = capsule?.getBoundingClientRect() ?? null;
    if (rect && rect.width > 0) {
      return {
        kind: COMPANION_ANCHOR_KINDS.SECTION,
        sceneId: currentSceneId,
        sectionId: selectedSection,
        rect,
      };
    }
  }

  // 3) 选中单块或多块画板
  if (selectedBoardIds.length > 0) {
    const rects = selectedBoardIds.map(id => {
      const esc = CSS.escape(id);
      return document.querySelector(`[data-board="${esc}"] .board-surface`)?.getBoundingClientRect() ?? null;
    });
    const merged = unionRects(rects);
    if (merged) {
      return {
        kind: selectedBoardIds.length > 1 ? COMPANION_ANCHOR_KINDS.BOARDS : COMPANION_ANCHOR_KINDS.BOARD,
        sceneId: currentSceneId,
        boardId: selectedBoardIds[0],
        boardIds: selectedBoardIds,
        rect: merged,
      };
    }
  }

  // 4) 0 画板空场景或刚新建场景失焦
  if (currentSceneId && !String(currentSceneId).startsWith(':') && sceneBoards.length === 0) {
    return {
      kind: recentlyCreatedSceneId === currentSceneId
        ? COMPANION_ANCHOR_KINDS.SCENE_CREATED
        : COMPANION_ANCHOR_KINDS.EMPTY_SCENE,
      sceneId: currentSceneId,
    };
  }

  return null;
}

/**
 * 工作区随行 AI 入口 + 统一头像钉原地闭环 + 中断骨架续跑编排 Hook。
 * 隔离所有流式/定位/对比状态，避免触发 `<Workspace>` 整树高频重渲染。
 */
export function useCompanionWorkspace({
  canvasActive = true,
  overlays = true,
  canCollaborateAgent = true,
  isPublicReview = false,
  current,
  scene,
  model,
  bridges,
  styles,
  review,
  changeSheet,
  mergedAgents = [],
  activeAgents = [],
  targetAgent = null,
  agentLaunch = null,
  storage = null,
  voice = null,
  selectedBoardIds = [],
  selectedSection = null,
  editingSceneId = null,
  isSceneWorking = false,
  dispatchTargetItems,
  handleSelectTargetAgent,
  handleLaunchedSession,
  handleVerifyItem,
  locateBoard,
  showTransientStatus,
}) {
  const [state, dispatch] = useReducer(reduceCompanionEntry, undefined, createCompanionEntryState);
  const [activeCompare, setActiveCompare] = useState(null);
  const [restoreNotice, setRestoreNotice] = useState(null);
  const [recentlyCreatedSceneId, setRecentlyCreatedSceneId] = useState(null);
  const prevEditingSceneRef = useRef(editingSceneId);

  // 预热本机能力清单缓存（公网评审模式严格不发起探测）
  useEffect(() => {
    if (!canCollaborateAgent || isPublicReview) return;
    void companionStreamStore.prewarmCapabilities({ isPublicReview: false });
  }, [canCollaborateAgent, isPublicReview]);

  // 监听新建场景重命名失焦：自动标记并允许空场景轻展开首句输入
  useEffect(() => {
    const prev = prevEditingSceneRef.current;
    prevEditingSceneRef.current = editingSceneId;
    if (prev && !editingSceneId && prev === current?.id) {
      setRecentlyCreatedSceneId(prev);
    }
  }, [editingSceneId, current?.id]);

  // 派生统一头像钉（元素/画板/分组单一事实源）
  const sectionIds = useMemo(() => {
    const ids = new Set();
    for (const sec of model?.sections?.values?.() ?? []) {
      if (sec?.id) ids.add(sec.id);
    }
    return ids;
  }, [model]);

  const unifiedPins = useMemo(() => deriveUnifiedAvatarPins({
    changeItems: changeSheet?.state?.items ?? [],
    annotations: review?.stored ?? [],
    sectionIds,
    activeAgents,
    isPublicReview,
  }), [changeSheet?.state?.items, review?.stored, sectionIds, activeAgents, isPublicReview]);

  // 监听画布拖拽/框选/空格平移/滚轮缩放手势：手势期间立刻隐退为 hidden
  useEffect(() => {
    if (!canCollaborateAgent || !canvasActive || typeof document === 'undefined') return undefined;
    let wheelTimer = null;
    const plane = document.querySelector('.canvas-plane');
    if (!plane) return undefined;

    const checkPlaneGesture = () => {
      const busy = plane.hasAttribute('data-board-moving')
        || plane.hasAttribute('data-marquee')
        || plane.hasAttribute('data-space-pan')
        || plane.hasAttribute('data-camera-moving');
      dispatch({ type: busy ? 'GESTURE_START' : 'GESTURE_END' });
    };
    const observer = new MutationObserver(checkPlaneGesture);
    observer.observe(plane, {
      attributes: true,
      attributeFilter: ['data-board-moving', 'data-marquee', 'data-space-pan', 'data-camera-moving'],
    });
    const onWheel = () => {
      dispatch({ type: 'GESTURE_START' });
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => dispatch({ type: 'GESTURE_END' }), 180);
    };
    plane.addEventListener('wheel', onWheel, { passive: true });
    return () => {
      observer.disconnect();
      plane.removeEventListener('wheel', onWheel);
      clearTimeout(wheelTimer);
    };
  }, [canCollaborateAgent, canvasActive]);

  // 实时跟踪 6 类触发锚点（仅在非 pin 固定会话卡时同步）
  useEffect(() => {
    if (!canCollaborateAgent || !canvasActive || isPublicReview) return undefined;
    if (state.focusPinId && state.phase === COMPANION_STATES.SESSION_CARD) return undefined;
    const syncAnchor = () => {
      const anchor = measureDomAnchor({
        currentSceneId: current?.id,
        sceneBoards: scene?.boards ?? [],
        selectedBoardIds,
        selectedSection,
        styles,
        bridges,
        recentlyCreatedSceneId,
      });
      const autoExpand = Boolean(
        anchor
        && (anchor.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || anchor.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED)
        && recentlyCreatedSceneId === current?.id,
      );
      dispatch({ type: 'SET_ANCHOR', anchor, autoExpandComposer: autoExpand });
      if (autoExpand) setRecentlyCreatedSceneId(null);
    };
    syncAnchor();
    const raf = requestAnimationFrame(syncAnchor);
    return () => cancelAnimationFrame(raf);
  }, [
    canCollaborateAgent,
    canvasActive,
    isPublicReview,
    current?.id,
    scene?.boards?.length,
    selectedBoardIds.join(','),
    selectedSection,
    styles?.element?.selector,
    styles?.anchorRect?.x,
    styles?.anchorRect?.y,
    recentlyCreatedSceneId,
    state.focusPinId,
    state.phase,
  ]);

  // 打开会话卡时拉取本场景热会话 /api/threads 归档
  useEffect(() => {
    if (isPublicReview || !canCollaborateAgent) return;
    if (state.phase !== COMPANION_STATES.SESSION_CARD) return;
    void companionStreamStore.loadSceneThreads({
      sceneId: current?.id,
      sessionId: targetAgent?.sessionId ?? null,
      turnId: state.focusTurnId ?? null,
      isPublicReview,
    });
  }, [state.phase, state.focusTurnId, current?.id, targetAgent?.sessionId, canCollaborateAgent, isPublicReview]);

  const executeRestoreAnchor = useCallback(async (anchorOrItem, { boardId = null, route = null } = {}) => {
    const anchor = anchorOrItem?.anchor ?? anchorOrItem;
    const targetBoardId = boardId ?? anchorOrItem?.sceneId ?? anchor?.topology?.boardId ?? null;
    if (!targetBoardId) return false;
    locateBoard?.(targetBoardId, true);
    const frame = bridges?.get?.(targetBoardId);
    if (!frame?.ready) {
      setRestoreNotice(buildAnchorRestoreHint(anchor, route ?? anchorOrItem?.route));
      return false;
    }
    try {
      const result = await frame.request(BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, {
        anchor,
        request: Date.now(),
        trustDomain: isPublicReview ? 'public' : 'local',
      }, 6000);
      if (result?.located || result?.navigating) {
        setRestoreNotice(null);
        return true;
      }
      setRestoreNotice(buildAnchorRestoreHint(anchor, route ?? anchorOrItem?.route));
      return false;
    } catch {
      setRestoreNotice(buildAnchorRestoreHint(anchor, route ?? anchorOrItem?.route));
      return false;
    }
  }, [bridges, locateBoard, isPublicReview]);

  // 头像钉 4 步精确时序交互（Hover vs Click 严分）
  const handlePinInteraction = useCallback((eventType, pin, screenPoint, anchorVisible) => {
    if (!pin) return;
    const currentRoute = pin.sceneId ? (bridges?.get?.(pin.sceneId)?.state?.route ?? null) : null;
    const plan = resolvePinInteractionPlan({
      eventType,
      pin,
      isPublicReview,
      currentRoute,
      anchorVisible,
    });
    if (!plan.openSessionCard) return;

    // 步骤 ②：查看 done 态头像钉时立即撤除 APPLY_STYLES 临时草稿规则，展示 100% 真代码效果
    if (plan.clearStyleItems.length > 0) {
      clearDoneStyleRulesOnBridges({ bridges, boards: model?.boards, items: plan.clearStyleItems });
    }

    // 步骤 ①：展开阶段 ③ 会话卡并滚动高亮定位到 turnId
    setRestoreNotice(plan.fallbackHint);
    dispatch({
      type: 'OPEN_SESSION_CARD',
      anchor: {
        kind: COMPANION_ANCHOR_KINDS.PIN,
        sceneId: current?.id,
        boardId: pin.sceneId,
        point: screenPoint,
      },
      turnId: plan.scrollToTurnId,
      pinId: pin.id,
    });
    void companionStreamStore.loadSceneThreads({
      sceneId: current?.id,
      turnId: plan.scrollToTurnId,
      anchorId: pin.anchorId,
      isPublicReview,
    });

    // 步骤 ④：Hover 严禁触发路由跳转或弹窗回放；仅显式点击且未命中时触发 RESTORE_ANCHOR_V2
    if (plan.shouldRestoreAnchor) {
      void executeRestoreAnchor(pin, { boardId: pin.sceneId, route: pin.route });
    }
  }, [bridges, model?.boards, isPublicReview, current?.id, executeRestoreAnchor]);

  const handleHoldCompareStart = useCallback(item => {
    if (!item) return;
    if (item.kind === 'style') {
      applyHoldCompareStyle({ bridges, boards: model?.boards, item, active: true });
      setActiveCompare({ item, kind: 'style', imageUrl: null });
      return;
    }
    const imageUrl = item.anchor?.cropRef?.dataUrl ?? null;
    if (imageUrl) {
      setActiveCompare({ item, kind: item.kind, imageUrl });
    }
  }, [bridges, model?.boards]);

  const handleHoldCompareEnd = useCallback(item => {
    const target = item ?? activeCompare?.item ?? null;
    if (target?.kind === 'style') {
      applyHoldCompareStyle({ bridges, boards: model?.boards, item: target, active: false });
    }
    setActiveCompare(null);
  }, [activeCompare, bridges, model?.boards]);

  // 随行输入框提交（立即 upsertPrompt + 合并当前元素未发样式 + 直发唤醒并收回）
  const handleSubmitPrompt = useCallback(async ({
    text,
    skills = [],
    preferredMcps = [],
    targetAgentId = null,
    anchor = null,
  }) => {
    if (!canCollaborateAgent || !text?.trim()) return false;
    const boardId = anchor?.boardId ?? selectedBoardIds[0] ?? null;
    const isSectionTarget = anchor?.kind === COMPANION_ANCHOR_KINDS.SECTION;
    const isElementTarget = anchor?.kind === COMPANION_ANCHOR_KINDS.ELEMENT;
    const targetType = isElementTarget
      ? 'element'
      : isSectionTarget
        ? 'section'
        : boardId
          ? 'board'
          : 'scene';

    const itemIds = [];
    if (isElementTarget && boardId && anchor?.selector) {
      await styles?.flush?.();
      const latestItems = changeSheet?.getLatestItems?.() ?? [];
      itemIds.push(...selectElementDeliverableItemIds({
        items: latestItems,
        sceneId: boardId,
        selector: anchor.selector,
        route: anchor.route,
      }));
    }

    const created = await changeSheet?.upsertPrompt?.({
      text: text.trim(),
      sceneId: isSectionTarget ? anchor.sectionId : (boardId ?? current?.id ?? null),
      sceneTitle: boardId ? (model?.boards?.get?.(boardId)?.title ?? null) : (current?.title ?? null),
      route: anchor?.route ?? null,
      serviceId: anchor?.serviceId ?? null,
      selector: anchor?.selector ?? null,
      elementText: anchor?.elementText ?? null,
      tag: anchor?.tag ?? null,
      targetType,
      skills,
      preferredMcps,
      sessionId: targetAgent?.sessionId ?? null,
    });
    if (!created?.id) {
      showTransientStatus?.('指令保存失败，请重试');
      return false;
    }
    itemIds.push(created.id);

    const ok = await dispatchTargetItems?.({
      itemIds,
      boardId,
      refreshFirst: false,
      targetAgentId: targetAgentId ?? targetAgent?.agentId ?? null,
    });
    return Boolean(ok);
  }, [
    canCollaborateAgent,
    selectedBoardIds,
    styles,
    changeSheet,
    current?.id,
    current?.title,
    model?.boards,
    targetAgent,
    dispatchTargetItems,
    showTransientStatus,
  ]);

  // 僵尸 building 中断恢复：一键「继续生成」唤醒本场景热会话补完
  const handleResumeInterruptedBoard = useCallback(async targetBoard => {
    if (!canCollaborateAgent || !targetBoard?.id) return false;
    const ok = await handleSubmitPrompt({
      text: `请继续生成未完成的画板「${targetBoard.title || targetBoard.id}」（boardId: ${targetBoard.id}），完成后点亮真实路由。`,
      anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: targetBoard.id },
    });
    if (ok) showTransientStatus?.(`已唤醒会话继续生成「${targetBoard.title || targetBoard.id}」`);
    return ok;
  }, [canCollaborateAgent, handleSubmitPrompt, showTransientStatus]);

  const activeFocusItems = useMemo(() => {
    if (!state.focusPinId) return [];
    const pin = unifiedPins.find(p => p.id === state.focusPinId);
    return pin?.items ?? [];
  }, [state.focusPinId, unifiedPins]);

  const overlay = canCollaborateAgent ? (
    <>
      <UnifiedAvatarPinsPortal
        visible={canvasActive && overlays}
        bridges={bridges}
        pins={unifiedPins}
        activePinId={state.focusPinId}
        authorProfile={review?.authorProfile}
        onHoverPin={(pin, pt, visible) => handlePinInteraction('hover', pin, pt, visible)}
        onClickPin={(pin, pt, visible) => handlePinInteraction('click', pin, pt, visible)}
      />
      <CompanionEntryPortal
        state={state}
        dispatch={dispatch}
        sceneId={current?.id}
        sceneTitle={current?.title}
        canCollaborateAgent={canCollaborateAgent}
        agents={mergedAgents}
        targetAgent={targetAgent}
        isSceneWorking={isSceneWorking}
        launchState={agentLaunch}
        storage={storage}
        changeItems={changeSheet?.state?.items ?? []}
        focusItems={activeFocusItems}
        voice={voice}
        restoreNotice={restoreNotice}
        onSelectSession={agent => handleSelectTargetAgent?.(agent, selectedBoardIds[0] ?? null)}
        onConfirmLaunch={agentLaunch?.launchSession ? async cfg => {
          const res = await agentLaunch.launchSession({
            ...cfg,
            groupId: current?.id && !String(current.id).startsWith(':') ? current.id : null,
            groupTitle: current?.title ?? null,
          });
          if (res?.ok) handleLaunchedSession?.(res, selectedBoardIds[0] ?? null);
          return res;
        } : null}
        onSubmitPrompt={handleSubmitPrompt}
        onSendFollowUp={text => handleSubmitPrompt({ text, anchor: state.anchor })}
        onHoldCompareStart={handleHoldCompareStart}
        onHoldCompareEnd={handleHoldCompareEnd}
        onRestoreAnchor={item => { void executeRestoreAnchor(item); }}
        onVerifyItem={item => handleVerifyItem?.(item.id)}
      />
      <HoldCompareOverlay activeCompare={activeCompare} />
    </>
  ) : null;

  return {
    overlay,
    unifiedPins,
    handleResumeInterruptedBoard,
  };
}
