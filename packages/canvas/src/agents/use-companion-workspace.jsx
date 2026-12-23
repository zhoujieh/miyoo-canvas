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

function measureCommentDraftPoint(draft, bridges) {
  if (!draft?.anchor?.scene || typeof document === 'undefined') return null;
  const esc = CSS.escape(draft.anchor.scene);
  const content = document.querySelector(`[data-board="${esc}"] .device-stack-layer[data-stack-top="true"] .device-layer-body`)
    ?? document.querySelector(`[data-board="${esc}"] .device-content`);
  const rect = content?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  const anchored = bridges?.get?.(draft.anchor.scene)?.anchorPoints?.[draft.id];
  if (anchored && Number.isFinite(anchored.x) && Number.isFinite(anchored.y) && anchored.width > 0 && anchored.height > 0) {
    return {
      x: Math.round(rect.left + (anchored.x / anchored.width) * rect.width),
      y: Math.round(rect.top + (anchored.y / anchored.height) * rect.height),
    };
  }
  const pt = draft.anchor.point ?? { x: 0.5, y: 0.5 };
  return {
    x: Math.round(rect.left + Math.max(0, Math.min(1, pt.x)) * rect.width),
    y: Math.round(rect.top + Math.max(0, Math.min(1, pt.y)) * rect.height),
  };
}

function measureDomAnchor({
  currentSceneId,
  sceneBoards = [],
  selectedBoardIds = [],
  selectedSection = null,
  styles = null,
  review = null,
  bridges = null,
  recentlyCreatedSceneId = null,
  canCollaborateAgent = true,
}) {
  if (typeof document === 'undefined') return null;

  // 0) 本地协作模式下按 C 新建评论草稿：直接原地升级展开同一套三态极简输入框
  if (canCollaborateAgent && review?.draft?.type === 'add') {
    const pt = measureCommentDraftPoint(review.draft, bridges);
    if (pt) {
      return {
        kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT,
        sceneId: currentSceneId,
        boardId: review.draft.anchor?.scene ?? null,
        draftId: review.draft.id,
        point: pt,
      };
    }
  }

  // 1) 选中页面内元素 / V 编辑属性：完整透传 ElementAnchorV2、归一化 point 与所属画板矩形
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

  // 5) 未选中任何对象时：安静停留在画布右下安全待机位，随时划过聊整个场景
  return {
    kind: COMPANION_ANCHOR_KINDS.STANDBY,
    sceneId: currentSceneId,
  };
}

/**
 * 工作区随行 MiYoo AI 入口 + 统一头像钉原地闭环 + 评论权限升级 + 属性落气泡编排 Hook。
 */
export function useCompanionWorkspace({
  canvasActive = true,
  overlays = true,
  connected = true,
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
  const [lastPointerPoint, setLastPointerPoint] = useState(null);
  const prevEditingSceneRef = useRef(editingSceneId);
  const voiceNonceRef = useRef(0);
  const uploadedCropsRef = useRef(new Set());

  // 记录用户最近一次在画布/属性面板上的操作鼠标坐标，供「鼠标最后落点 + 四向最近出口」求解器打分
  useEffect(() => {
    if (!canCollaborateAgent || typeof window === 'undefined') return undefined;
    const recordPointer = event => {
      if (event.target?.closest?.('[data-testid="companion-entry-portal"]')) return;
      if (Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
        setLastPointerPoint({ x: Math.round(event.clientX), y: Math.round(event.clientY) });
      }
    };
    window.addEventListener('pointerdown', recordPointer, { capture: true, passive: true });
    return () => window.removeEventListener('pointerdown', recordPointer, { capture: true });
  }, [canCollaborateAgent]);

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

  useEffect(() => {
    if (!canCollaborateAgent || isPublicReview) return;
    void companionStreamStore.prewarmCapabilities({ isPublicReview: false });
  }, [canCollaborateAgent, isPublicReview]);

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

  useEffect(() => {
    const prev = prevEditingSceneRef.current;
    prevEditingSceneRef.current = editingSceneId;
    if (prev && !editingSceneId && prev === current?.id) {
      setRecentlyCreatedSceneId(prev);
    }
  }, [editingSceneId, current?.id]);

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

  useEffect(() => {
    if (!canCollaborateAgent || !canvasActive || isPublicReview) return undefined;
    if (state.focusPinId && (state.phase === COMPANION_STATES.SESSION_CARD || state.phase === COMPANION_STATES.COMPOSER)) return undefined;
    const syncAnchor = () => {
      const anchor = measureDomAnchor({
        currentSceneId: current?.id,
        sceneBoards: scene?.boards ?? [],
        selectedBoardIds,
        selectedSection,
        styles,
        review,
        bridges,
        recentlyCreatedSceneId,
        canCollaborateAgent,
      });
      const autoExpand = Boolean(
        anchor && (
          anchor.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT
          || ((anchor.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || anchor.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED) && recentlyCreatedSceneId === current?.id)
        ),
      );
      dispatch({ type: 'SET_ANCHOR', anchor, autoExpandComposer: autoExpand });
      if (autoExpand && recentlyCreatedSceneId === current?.id) setRecentlyCreatedSceneId(null);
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
    review?.draft?.id,
    review?.draft?.type,
    recentlyCreatedSceneId,
    state.focusPinId,
    state.phase,
  ]);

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

  const handlePinInteraction = useCallback((eventType, pin, screenPoint, anchorVisible) => {
    if (!pin) return;
    const currentRoute = pin.sceneId ? (bridges?.get?.(pin.sceneId)?.state?.route ?? null) : null;
    const plan = resolvePinInteractionPlan({
      eventType,
      pin,
      isPublicReview,
      canCollaborateAgent,
      currentRoute,
      anchorVisible,
    });

    if (plan.clearStyleItems.length > 0) {
      clearDoneStyleRulesOnBridges({ bridges, boards: model?.boards, items: plan.clearStyleItems });
    }

    const pinAnchor = {
      kind: COMPANION_ANCHOR_KINDS.PIN,
      sceneId: current?.id,
      boardId: pin.sceneId,
      route: pin.route ?? null,
      selector: pin.selector ?? null,
      anchor: pin.anchor ?? null,
      anchorId: pin.anchorId ?? null,
      point: screenPoint,
    };

    // 待发属性草稿头像气泡：Hover/点击直接走三态形变展开极简输入框，上方紧凑带出本次已改属性摘要，回车直发
    if (plan.targetPhase === 'composer') {
      setRestoreNotice(null);
      dispatch({
        type: 'OPEN_COMPOSER',
        anchor: pinAnchor,
        pinId: pin.id,
        styleSummary: plan.styleSummary,
        pendingStyleItemIds: plan.pendingStyleItemIds,
      });
      return;
    }

    if (!plan.openSessionCard) return;

    setRestoreNotice(plan.fallbackHint);
    dispatch({
      type: 'OPEN_SESSION_CARD',
      anchor: pinAnchor,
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
  }, [bridges, model?.boards, isPublicReview, canCollaborateAgent, current?.id, sceneBoundAgent?.agentId, executeRestoreAnchor]);

  // 点击修改单中的任意条目时，顺带聚焦对应头像气泡并展开对应三态卡片
  const focusChangeItem = useCallback(item => {
    if (!canCollaborateAgent || !item) return;
    const pin = unifiedPins.find(p => p.items?.some(entry => entry.id === item.id));
    if (!pin) return;
    const esc = pin.sceneId ? CSS.escape(pin.sceneId) : null;
    const boardRect = esc ? document.querySelector(`[data-board="${esc}"] .board-surface`)?.getBoundingClientRect() : null;
    const pt = boardRect
      ? { x: Math.round(boardRect.right - 18), y: Math.round(boardRect.bottom + 14) }
      : { x: 640, y: 360 };
    handlePinInteraction('click', pin, pt, false);
  }, [canCollaborateAgent, unifiedPins, handlePinInteraction]);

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

  const handleSubmitPrompt = useCallback(async ({
    text = '',
    skills = [],
    preferredMcps = [],
    targetAgentId = null,
    anchor = null,
    pendingStyleItemIds = [],
  }) => {
    if (!canCollaborateAgent) return false;
    const trimmed = String(text ?? '').trim();

    // 1) 按 C 评论草稿直发：直接走 review.submitDirect，落同款头像气泡
    if (anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT && review?.submitDirect) {
      if (!trimmed) return false;
      const res = await review.submitDirect(trimmed, {
        targetAgentId: targetAgentId ?? sceneBoundAgent?.agentId ?? targetAgent?.agentId ?? null,
      });
      return Boolean(res?.ok !== false);
    }

    const boardId = anchor?.boardId ?? selectedBoardIds[0] ?? null;
    const isSectionTarget = anchor?.kind === COMPANION_ANCHOR_KINDS.SECTION;
    const isElementTarget = anchor?.kind === COMPANION_ANCHOR_KINDS.ELEMENT || anchor?.kind === COMPANION_ANCHOR_KINDS.PIN;
    const targetType = isElementTarget
      ? 'element'
      : isSectionTarget
        ? 'section'
        : boardId
          ? 'board'
          : 'scene';

    const itemIds = [...(Array.isArray(pendingStyleItemIds) ? pendingStyleItemIds.filter(Boolean) : [])];
    if (isElementTarget && boardId && anchor?.selector && !itemIds.length) {
      await styles?.flush?.();
      const latestItems = changeSheet?.getLatestItems?.() ?? [];
      itemIds.push(...selectElementDeliverableItemIds({
        items: latestItems,
        sceneId: boardId,
        selector: anchor.selector,
        route: anchor.route,
      }));
    }

    // 2) 属性草稿气泡纯回车直发（无附加文字）：直接把待发属性条目发给 AI，从修改单待办自动消退
    if (!trimmed && itemIds.length > 0) {
      const ok = await dispatchTargetItems?.({
        itemIds,
        boardId,
        refreshFirst: false,
        targetAgentId: targetAgentId ?? sceneBoundAgent?.agentId ?? targetAgent?.agentId ?? null,
      });
      return Boolean(ok);
    }

    if (!trimmed) return false;

    let fullAnchor = anchor?.anchor ?? null;
    const anchorId = anchor?.anchorId ?? fullAnchor?.anchorId ?? null;
    const cachedCrop = anchorId ? companionStreamStore.getAnchorCrop(anchorId) : null;
    if (fullAnchor && cachedCrop && !fullAnchor.cropRef) {
      fullAnchor = { ...fullAnchor, cropRef: cachedCrop };
    }

    const created = await changeSheet?.upsertPrompt?.({
      text: trimmed,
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
    review,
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

  const handleSaveCommentOnly = useCallback(async text => {
    if (!review?.submit || !text?.trim()) return false;
    return Boolean(await review.submit(text.trim()));
  }, [review]);

  const handlePromptVoiceResult = useCallback(({ snapshot, summary, transcript } = {}) => {
    const text = String(summary || transcript || '').trim();
    if (!text) return false;
    const target = String(snapshot?.id ?? '').startsWith('companion:followup:') ? 'followup' : 'composer';
    voiceNonceRef.current += 1;
    setPromptVoiceResult({ nonce: voiceNonceRef.current, target, text });
    return true;
  }, []);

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
        connected={connected}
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
        lastPointerPoint={lastPointerPoint}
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
        onSaveCommentOnly={handleSaveCommentOnly}
        onDismissCommentDraft={() => review?.dismissExpanded?.()}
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
    focusChangeItem,
    handleResumeInterruptedBoard,
    handlePromptVoiceResult,
  };
}
