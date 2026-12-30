// @ts-check
import { startTransition, useEffect, useRef } from 'react';
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { subscribeAllBridgeInspections } from '../board/board-bridge';
import { worldToScreen } from '../canvas/canvas-camera-store.mjs';
import { uploadAnchorCrop } from '../review/anchor-crop-uploader.mjs';
import { companionStreamStore } from './companion-stream-store.mjs';
import {
  COMPANION_ANCHOR_KINDS,
  bindCompanionPointerTracker,
  isExpandedCompanionPhase,
} from './companion-entry-model.mjs';
import { companionAnchorSignature, measureDomAnchor } from './companion-anchor-dom.mjs';
import {
  buildHotwordsContext,
  filterAnchorByCompanionPillEnabled,
  resolveSceneEntryTransition,
} from './companion-workspace-model.mjs';

/** @param {any} params */
function handleCompanionBridgeMessage({ boardId, message, bridges, changeSheet, anchorStore, cameraStore, planeRectRef, stateRef, syncInputsRef, syncAnchorRef, outsideDismissSigRef, lastAnchorSigRef, companionPillEnabledRef, pointerTrackerRef, pendingPointerRef, uploadedCropsRef, dispatch, dispatchUi }) {
  if (message?.type === BRIDGE_PAGE_TYPES.CANVAS_POINTER) {
    const pt = { x: message.x, y: message.y };
    pointerTrackerRef.current?.setLatestCursor?.(pt);
    const cur = stateRef.current;
    if (message.phase === 'down') {
      pendingPointerRef.current = pt;
      if (isExpandedCompanionPhase(cur.phase) && cur.anchor?.kind !== COMPANION_ANCHOR_KINDS.COMMENT_DRAFT) {
        const isPin = cur.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN;
        if (!isPin && syncInputsRef.current) outsideDismissSigRef.current = companionAnchorSignature(filterAnchorByCompanionPillEnabled(measureDomAnchor(syncInputsRef.current), companionPillEnabledRef.current));
        dispatch({ type: 'DISMISS', hideCompletely: !isPin });
      }
      return;
    }
    outsideDismissSigRef.current = null;
    if (!isExpandedCompanionPhase(cur.phase)) {
      if (cur.anchor) {
        pendingPointerRef.current = pt;
        dispatchUi({ type: 'SET_POINTER_POINT', point: pt });
      } else {
        lastAnchorSigRef.current = '';
        syncAnchorRef.current?.();
      }
    }
    return;
  }
  if (message?.type === BRIDGE_PAGE_TYPES.INSPECT_SELECT && boardId && message.element?.rect) {
    outsideDismissSigRef.current = null;
    const vp = bridges.get?.(boardId)?.state?.viewport;
    const cam = cameraStore?.getSnapshot?.();
    const box = (vp?.w > 0 && vp?.h > 0 && cam && planeRectRef.current)
      ? anchorStore?.resolveElementWorldBox?.({ boardId, elementRect: message.element.rect, viewport: vp, bridges })
      : null;
    const pt = box ? worldToScreen({ x: box.x + box.w / 2, y: box.y + box.h / 2 }, cam, planeRectRef.current) : null;
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      const rounded = { x: Math.round(pt.x), y: Math.round(pt.y) };
      pointerTrackerRef.current?.setLatestCursor?.(rounded);
      pendingPointerRef.current = rounded;
      dispatchUi({ type: 'SET_POINTER_POINT', point: rounded });
    }
    return;
  }
  if (message?.type !== BRIDGE_PAGE_TYPES.ANCHOR_CROP) return;
  const anchorId = typeof message.anchorId === 'string' ? message.anchorId.trim() : '';
  if (!anchorId || !message.crop || uploadedCropsRef.current.has(anchorId)) return;
  uploadedCropsRef.current.add(anchorId);
  void uploadAnchorCrop({ crop: message.crop }).then(cropRef => {
    if (!cropRef) { uploadedCropsRef.current.delete(anchorId); return; }
    companionStreamStore.setAnchorCrop(anchorId, cropRef);
    void changeSheet?.attachAnchorCrop?.({ anchorId, cropRef });
  }).catch(() => { uploadedCropsRef.current.delete(anchorId); });
}

/**
 * 随行 AI 指针追踪、桥接消息监听（指针 / 选中元素 / 锚点截图上传）、场景入口过渡与语音热词上下文 Hook。
 * @param {any} params
 */
export function useCompanionWorkspaceSideEffects({
  canCollaborateAgent,
  isPublicReview,
  bridges,
  changeSheet,
  anchorStore,
  cameraStore,
  planeRectRef,
  stateRef,
  syncInputsRef,
  syncAnchorRef,
  outsideDismissSigRef,
  lastAnchorSigRef,
  companionPillEnabledRef,
  dispatch,
  dispatchUi,
  editingSceneId,
  current,
  scene,
  styles,
  mergedAgents,
  activeAgents,
  isSceneWorking,
  settledSceneIds,
  voice,
}) {
  const prevEditingSceneRef = useRef(editingSceneId);
  const prevSceneIdRef = useRef(current?.id ?? null);
  const prevWorkingRef = useRef({ sceneId: current?.id ?? null, working: isSceneWorking });
  const uploadedCropsRef = useRef(/** @type {Set<any>} */ (new Set()));
  const pointerTrackerRef = useRef(/** @type {any} */ (null));
  const pendingPointerRef = useRef(/** @type {{ x: number, y: number } | null} */ (null));

  useEffect(() => {
    if (!canCollaborateAgent || typeof window === 'undefined') return undefined;
    const tracker = bindCompanionPointerTracker({
      getState: () => stateRef.current,
      onCommitPoint: (/** @type {any} */ pt, /** @type {any} */ meta) => {
        if (meta?.fromSpacePan) {
          outsideDismissSigRef.current = null;
          pendingPointerRef.current = pt;
          dispatchUi({ type: 'COMMIT_SPACE_PAN_POINT', point: pt });
          return;
        }
        if (meta?.eventType === 'pointerdown') {
          pendingPointerRef.current = pt;
          return;
        }
        if (meta?.eventType === 'click') {
          outsideDismissSigRef.current = null;
          if (!isExpandedCompanionPhase(stateRef.current.phase)) {
            if (stateRef.current.anchor) {
              pendingPointerRef.current = pt;
              dispatchUi({ type: 'SET_POINTER_POINT', point: pt });
            } else {
              startTransition(() => {
                syncAnchorRef.current?.();
              });
            }
          }
        }
      },
    });
    pointerTrackerRef.current = tracker;
    return () => { pointerTrackerRef.current = null; tracker(); };
  }, [canCollaborateAgent, stateRef, outsideDismissSigRef, dispatchUi, syncAnchorRef]);

  useEffect(() => {
    if (!bridges || isPublicReview) return undefined;
    return subscribeAllBridgeInspections(bridges, (/** @type {string} */ boardId, /** @type {any} */ _frame, /** @type {any} */ message) => {
      handleCompanionBridgeMessage({
        boardId, message, bridges, changeSheet, anchorStore, cameraStore, planeRectRef,
        stateRef, syncInputsRef, syncAnchorRef, outsideDismissSigRef, lastAnchorSigRef,
        companionPillEnabledRef, pointerTrackerRef, pendingPointerRef, uploadedCropsRef, dispatch, dispatchUi,
      });
    });
  }, [bridges, isPublicReview, changeSheet, anchorStore, cameraStore, planeRectRef, stateRef, syncInputsRef, syncAnchorRef, outsideDismissSigRef, lastAnchorSigRef, companionPillEnabledRef, dispatch, dispatchUi]);

  useEffect(() => {
    const transition = resolveSceneEntryTransition({
      prevEditing: prevEditingSceneRef.current,
      editingSceneId,
      prevSceneId: prevSceneIdRef.current,
      currentSceneId: current?.id ?? null,
      prevWorking: prevWorkingRef.current,
      isSceneWorking,
      settledSceneIds,
    });
    prevEditingSceneRef.current = editingSceneId;
    prevSceneIdRef.current = current?.id ?? null;
    prevWorkingRef.current = { sceneId: current?.id ?? null, working: isSceneWorking };
    dispatchUi({ type: 'APPLY_SCENE_ENTRY_TRANSITION', ...transition });
  }, [editingSceneId, current?.id, isSceneWorking, settledSceneIds, dispatchUi]);

  const setHotwordsContextProvider = voice?.setHotwordsContextProvider;
  useEffect(() => {
    if (!setHotwordsContextProvider) return undefined;
    setHotwordsContextProvider(() => buildHotwordsContext({ current, scene, styles, mergedAgents, activeAgents }));
    return () => setHotwordsContextProvider(null);
  }, [setHotwordsContextProvider, current, scene, styles, mergedAgents, activeAgents]);

  return { pointerTrackerRef, pendingPointerRef };
}
