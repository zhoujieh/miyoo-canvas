import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { subscribeAllBridgeInspections } from '../board/board-bridge';
import { waitForFrame } from '../review/canvas-review';
import { resolveCropRefUrl, uploadAnchorCrop } from '../review/anchor-crop-uploader.mjs';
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

function normalizeElementPoint(rect, viewport) {
  if (!rect || !viewport || !(viewport.w > 0) || !(viewport.h > 0)) return null;
  if (![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite)) return null;
  return {
    x: Math.max(0, Math.min(1, (rect.x + rect.w / 2) / viewport.w)),
    y: Math.max(0, Math.min(1, (rect.y + rect.h / 2) / viewport.h)),
  };
}

/**
 * 跨路由点击现场还原闭环：
 * 首次下发 `RESTORE_ANCHOR_V2` 若返回 `{ navigating: true }`，通过 `waitForFrame` 等待新路由页面就绪后，
 * 自动二次下发 `RESTORE_ANCHOR_V2` 完成二级弹窗、Tab 或滚动现场回放。
 */
export async function restoreAnchorWithCrossRouteReplay({
  bridges,
  boardId,
  anchor,
  route = null,
  trustDomain = 'local',
  waitForFrameImpl = waitForFrame,
}) {
  if (!bridges || !boardId) return { ok: false, located: false };
  const targetRoute = anchor?.topology?.route ?? anchor?.route ?? route ?? undefined;
  let frame = bridges.get?.(boardId);
  if (!frame?.ready) {
    frame = await waitForFrameImpl(bridges, boardId);
  }
  if (!frame?.ready) return { ok: false, located: false };

  const previousKey = frame.documentKey;
  const first = await frame.request(BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, {
    anchor,
    request: Date.now(),
    trustDomain,
  });
  if (first?.located) {
    return { ok: true, located: true, result: first };
  }
  if (first?.navigating) {
    const nextFrame = await waitForFrameImpl(bridges, boardId, targetRoute, previousKey);
    if (!nextFrame?.ready) {
      return { ok: false, located: false, navigating: true };
    }
    const second = await nextFrame.request(BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, {
      anchor,
      request: Date.now(),
      trustDomain,
    });
    return { ok: Boolean(second?.located), located: Boolean(second?.located), replayedAfterNavigate: true, result: second };
  }
  return { ok: false, located: false, result: first };
}

/**
 * 解析修改单条目的定位目标类型（画板 / 分组 Section / 场景 Scene / 缺失），
 * 避免分组或空场景指令因仅查 `model.boards` 被误标 `missingTarget`。
 */
export function resolveChangeItemLocateAction({ item, model, entries = [] }) {
  if (!item?.sceneId) return { kind: 'missing' };
  const id = item.sceneId;
  if (model?.boards?.has?.(id)) {
    return { kind: 'board', boardId: id };
  }
  if (item.targetType === 'section' || model?.sections?.has?.(id)) {
    const section = model?.sections?.get?.(id) ?? null;
    const parentSceneId = section?.parent ?? model?.groupOf?.(id) ?? null;
    const sceneEntry = parentSceneId ? entries.find(e => e?.id === parentSceneId) ?? null : null;
    return { kind: 'section', sectionId: id, sceneEntry };
  }
  const sceneEntry = entries.find(e => e?.id === id) ?? null;
  if (item.targetType === 'scene' || sceneEntry) {
    return sceneEntry ? { kind: 'scene', sceneEntry } : { kind: 'missing' };
  }
  return { kind: 'missing' };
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

  // 1) 选中页面内元素 / V 编辑属性：完整透传 ElementAnchorV2 与归一化 point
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
    const elementAnchor = styles.element.anchor ?? null;
    const anchorId = styles.element.anchorId ?? elementAnchor?.anchorId ?? null;
    const normalizedPoint = elementAnchor?.element?.point
      ?? normalizeElementPoint(styles.anchorRect ?? styles.element.rect, viewport ?? styles.selectedPage.device);

    return {
      kind: COMPANION_ANCHOR_KINDS.ELEMENT,
      sceneId: currentSceneId,
      boardId,
      route: styles.selectedPage.route ?? '/',
      serviceId: styles.selectedPage.serviceId ?? null,
      selector: styles.element.selector,
      elementText: styles.element.text ?? null,
      tag: styles.element.tag ?? null,
      anchor: elementAnchor,
      anchorId,
      point: normalizedPoint,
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
 * 工作区随行 AI 入口 + 统一头像钉原地闭环 + 中断骨架续跑 + 异步落点小图上传编排 Hook。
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
  const [promptVoiceResult, setPromptVoiceResult] = useState(null);
  const prevEditingSceneRef = useRef(editingSceneId);
  const voiceNonceRef = useRef(0);
  const uploadedCropsRef = useRef(new Set());

  // 解析当前场景实际绑定的会话（避免未绑定空场景跨场景拉取其他并行会话历史）
  const sceneBoundAgent = useMemo(() => {
    const sid = current?.id;
    if (targetAgent?.agentId) {
      if (!sid || String(sid).startsWith(':')) return targetAgent;
      if (Array.isArray(targetAgent.groupIds) && targetAgent.groupIds.includes(sid)) return targetAgent;
      if (selectedBoardIds.length > 0) return targetAgent;
    }
    if (!sid || String(sid).startsWith(':')) return targetAgent ?? null;
    return mergedAgents.find(a => Array.isArray(a?.groupIds) && a.groupIds.includes(sid)) ?? null;
  }, [current?.id, targetAgent, mergedAgents, selectedBoardIds.length]);

  // 预热本机能力清单缓存（公网评审模式严格不发起探测）
  useEffect(() => {
    if (!canCollaborateAgent || isPublicReview) return;
    void companionStreamStore.prewarmCapabilities({ isPublicReview: false });
  }, [canCollaborateAgent, isPublicReview]);

  // 监听桥端异步发送的 BRIDGE_PAGE_TYPES.ANCHOR_CROP，上传至 /api/annotations/media 并写回 cropRef
  useEffect(() => {
    if (!bridges || isPublicReview) return undefined;
    return subscribeAllBridgeInspections(bridges, (_boardId, _frame, message) => {
      if (message?.type !== BRIDGE_PAGE_TYPES.ANCHOR_CROP) return;
      const anchorId = typeof message.anchorId === 'string' ? message.anchorId.trim() : '';
      if (!anchorId || !message.crop || uploadedCropsRef.current.has(anchorId)) return;
      uploadedCropsRef.current.add(anchorId);
      void uploadAnchorCrop({ crop: message.crop }).then(cropRef => {
        if (!cropRef) {
          uploadedCropsRef.current.delete(anchorId);
          return;
        }
        companionStreamStore.setAnchorCrop(anchorId, cropRef);
        void changeSheet?.attachAnchorCrop?.({ anchorId, cropRef });
      }).catch(() => {
        uploadedCropsRef.current.delete(anchorId);
      });
    });
  }, [bridges, isPublicReview, changeSheet]);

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

  // 打开会话卡时按当前场景绑定的 agentId + PageToken 拉取 /api/threads 归档，防止跨场景串台
  useEffect(() => {
    if (isPublicReview || !canCollaborateAgent) return;
    if (state.phase !== COMPANION_STATES.SESSION_CARD) return;
    void companionStreamStore.loadSceneThreads({
      sceneId: current?.id,
      agentId: sceneBoundAgent?.agentId ?? null,
      sessionId: sceneBoundAgent?.sessionId ?? null,
      turnId: state.focusTurnId ?? null,
      isPublicReview,
    });
  }, [state.phase, state.focusTurnId, current?.id, sceneBoundAgent?.agentId, sceneBoundAgent?.sessionId, canCollaborateAgent, isPublicReview]);

  const executeRestoreAnchor = useCallback(async (anchorOrItem, { boardId = null, route = null } = {}) => {
    const anchor = anchorOrItem?.anchor ?? anchorOrItem;
    const targetBoardId = boardId ?? anchorOrItem?.sceneId ?? anchor?.topology?.boardId ?? null;
    if (!targetBoardId) return false;
    locateBoard?.(targetBoardId, true);
    try {
      const outcome = await restoreAnchorWithCrossRouteReplay({
        bridges,
        boardId: targetBoardId,
        anchor,
        route: route ?? anchorOrItem?.route ?? null,
        trustDomain: isPublicReview ? 'public' : 'local',
      });
      if (outcome.located) {
        setRestoreNotice(null);
        return true;
      }
      const cachedCrop = anchor?.anchorId ? companionStreamStore.getAnchorCrop(anchor.anchorId) : null;
      const hintAnchor = cachedCrop && !anchor?.cropRef ? { ...anchor, cropRef: cachedCrop } : anchor;
      setRestoreNotice(buildAnchorRestoreHint(hintAnchor, route ?? anchorOrItem?.route));
      return false;
    } catch {
      const cachedCrop = anchor?.anchorId ? companionStreamStore.getAnchorCrop(anchor.anchorId) : null;
      const hintAnchor = cachedCrop && !anchor?.cropRef ? { ...anchor, cropRef: cachedCrop } : anchor;
      setRestoreNotice(buildAnchorRestoreHint(hintAnchor, route ?? anchorOrItem?.route));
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

    if (plan.clearStyleItems.length > 0) {
      clearDoneStyleRulesOnBridges({ bridges, boards: model?.boards, items: plan.clearStyleItems });
    }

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
      agentId: pin.agentId ?? sceneBoundAgent?.agentId ?? null,
      turnId: plan.scrollToTurnId,
      anchorId: pin.anchorId,
      isPublicReview,
    });

    if (plan.shouldRestoreAnchor) {
      void executeRestoreAnchor(pin, { boardId: pin.sceneId, route: pin.route });
    }
  }, [bridges, model?.boards, isPublicReview, current?.id, sceneBoundAgent?.agentId, executeRestoreAnchor]);

  const handleHoldCompareStart = useCallback(item => {
    if (!item) return;
    if (item.kind === 'style') {
      applyHoldCompareStyle({ bridges, boards: model?.boards, item, active: true });
      setActiveCompare({ item, kind: 'style', imageUrl: null });
      return;
    }
    const cropRef = item.anchor?.cropRef ?? (item.anchorId ? companionStreamStore.getAnchorCrop(item.anchorId) : null);
    const imageUrl = resolveCropRefUrl(cropRef);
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

  // 随行输入框提交（完整透传 ElementAnchorV2 + point + cropRef，合并元素未发样式后直发并收回）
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

    let fullAnchor = anchor?.anchor ?? null;
    const anchorId = anchor?.anchorId ?? fullAnchor?.anchorId ?? null;
    const cachedCrop = anchorId ? companionStreamStore.getAnchorCrop(anchorId) : null;
    if (fullAnchor && cachedCrop && !fullAnchor.cropRef) {
      fullAnchor = { ...fullAnchor, cropRef: cachedCrop };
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
      point: anchor?.point ?? fullAnchor?.element?.point ?? null,
      anchor: fullAnchor,
      anchorId,
      targetType,
      skills,
      preferredMcps,
      sessionId: sceneBoundAgent?.sessionId ?? targetAgent?.sessionId ?? null,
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
      targetAgentId: targetAgentId ?? sceneBoundAgent?.agentId ?? targetAgent?.agentId ?? null,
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
    sceneBoundAgent,
    targetAgent,
    dispatchTargetItems,
    showTransientStatus,
  ]);

  // 随行输入框中文语音转写/提炼结果直接回填到随行输入框
  const handlePromptVoiceResult = useCallback(({ snapshot, summary, transcript } = {}) => {
    const text = String(summary || transcript || '').trim();
    if (!text) return false;
    const target = String(snapshot?.id ?? '').startsWith('companion:followup:') ? 'followup' : 'composer';
    voiceNonceRef.current += 1;
    setPromptVoiceResult({ nonce: voiceNonceRef.current, target, text });
    return true;
  }, []);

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
        targetAgent={sceneBoundAgent ?? targetAgent}
        isSceneWorking={isSceneWorking}
        launchState={agentLaunch}
        storage={storage}
        changeItems={changeSheet?.state?.items ?? []}
        focusItems={activeFocusItems}
        voice={voice}
        promptVoiceResult={promptVoiceResult}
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
    handlePromptVoiceResult,
  };
}
