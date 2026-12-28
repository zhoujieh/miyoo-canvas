// @ts-check
import { useCallback, useEffect, useRef, useState } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { boardLocalPosition } from '../canvas/canvas-guides.mjs';
import { writeMessage } from '../canvas/canvas-data';
import {
  EXPAND_BLOCKED_NOTICE,
  EXPAND_NO_NAVIGATION_NOTICE,
  runExpandSelectedElement,
} from './expand-board-model.mjs';
import {
  EXPAND_INTENT_KINDS,
  buildBranchesExpandPrompt,
  createExpandBoardIntent,
  createExpandIntentAnchor,
  executePlaceholderExpandSubmit,
  resolveIntentSceneContext,
} from './expand-board-intent.mjs';

/** @public */
export { EXPAND_BLOCKED_NOTICE, EXPAND_NO_NAVIGATION_NOTICE };

/** @param {any} params */
export function useExpandBoard({
  data,
  model,
  scene,
  styles,
  history,
  patchDocument,
  locateBoard,
  changeMode,
  showTransientStatus,
}) {
  const [expanding, setExpanding] = useState(false);
  const [pendingFocusId, setPendingFocusId] = useState(/** @type {string | null} */ (null));
  const [intent, setIntent] = useState(/** @type {any} */ (null));
  const busyRef = useRef(false);
  /** @type {React.RefObject<any>} */
  const createdRef = useRef(/** @type {any} */ (null));
  const latestRef = useRef({ data, model, scene, styles, history, patchDocument, locateBoard, changeMode, showTransientStatus });
  latestRef.current = { data, model, scene, styles, history, patchDocument, locateBoard, changeMode, showTransientStatus };

  // 新建画板落盘并刷新模型后，再平滑定位过去，避免闭包读到旧 model。
  useEffect(() => {
    if (!pendingFocusId) return;
    if (!model.boards.has(pendingFocusId)) return;
    const targetId = pendingFocusId;
    setPendingFocusId(null);
    locateBoard(targetId, true);
  }, [pendingFocusId, model, locateBoard]);

  const clearIntent = useCallback(() => {
    createdRef.current = null;
    setIntent(null);
  }, []);

  const expandSelectedElement = useCallback(async (/** @type {any} */ target = null) => {
    if (busyRef.current) return false;
    const isNativeTarget = Boolean(target?.native && target?.element?.selector && target?.selectedPage?.sceneId);
    if (isNativeTarget) {
      const { data: latestData, model: latestModel, scene: latestScene } = latestRef.current;
      const { sourceBoard } = resolveIntentSceneContext(
        { sourceBoardId: target.selectedPage.sceneId },
        latestData,
        latestModel,
        latestScene,
      );
      if (!sourceBoard) return false;
      const next = createExpandBoardIntent({
        kind: EXPAND_INTENT_KINDS.PLACEHOLDER,
        sourceBoard,
        sourceRoute: target.selectedPage.route || '/',
        element: target.element,
        viewport: target.viewport ?? { w: sourceBoard.w, h: sourceBoard.h },
      });
      if (!next) return false;
      createdRef.current = null;
      setIntent(next);
      return true;
    }
    const hasExplicitTarget = Boolean(target?.element && target?.frame && target?.selectedPage);
    const source = hasExplicitTarget ? target : latestRef.current.styles;
    if (!source?.frame?.request || !source?.element?.selector || !source?.selectedPage?.sceneId) {
      return false;
    }

    busyRef.current = true;
    setExpanding(true);
    try {
      return await runExpandSelectedElement({
        getLatest: () => latestRef.current,
        target: hasExplicitTarget ? target : null,
        onPendingFocus: setPendingFocusId,
        onNoNavigation: (/** @type {any} */ info) => {
          const next = createExpandBoardIntent({
            kind: EXPAND_INTENT_KINDS.PLACEHOLDER,
            sourceBoard: info.sourceBoard,
            sourceRoute: info.sourceRoute,
            element: info.element,
            viewport: info.viewport,
          });
          if (next) {
            createdRef.current = null;
            setIntent(next);
          }
        },
        probeCommand: BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION,
        toLocalPosition: boardLocalPosition,
        formatWriteError: writeMessage,
      });
    } catch {
      latestRef.current.showTransientStatus?.(EXPAND_NO_NAVIGATION_NOTICE);
      return false;
    } finally {
      busyRef.current = false;
      setExpanding(false);
    }
  }, []);

  const expandElementBranches = useCallback((/** @type {any} */ target = null) => {
    const hasExplicitTarget = Boolean(target?.element && target?.selectedPage);
    const source = hasExplicitTarget ? target : latestRef.current.styles;
    const { element, selectedPage, frame } = source ?? {};
    if (!element?.selector || !selectedPage?.sceneId) return false;
    const { data: latestData, model: latestModel, scene: latestScene } = latestRef.current;
    const { sourceBoard } = resolveIntentSceneContext(
      { sourceBoardId: selectedPage.sceneId },
      latestData,
      latestModel,
      latestScene,
    );
    if (!sourceBoard) return false;
    const viewport = frame?.state?.viewport ?? { w: sourceBoard.w, h: sourceBoard.h };
    const next = createExpandBoardIntent({
      kind: EXPAND_INTENT_KINDS.BRANCHES,
      sourceBoard,
      sourceRoute: selectedPage.route,
      element,
      viewport,
    });
    if (!next) return false;
    createdRef.current = null;
    setIntent(next);
    return true;
  }, []);

  const submitExpandIntent = useCallback(async (/** @type {{ intent: any, userPrompt?: string }} */ { intent: activeIntent, userPrompt = '' }) => {
    if (!activeIntent) return { ok: false, message: '展开上下文已失效，请重新触发' };
    if (activeIntent.kind === EXPAND_INTENT_KINDS.BRANCHES) {
      const { data: latestData, model: latestModel, scene: latestScene } = latestRef.current;
      const { sceneBoards } = resolveIntentSceneContext(activeIntent, latestData, latestModel, latestScene);
      const prompt = buildBranchesExpandPrompt({
        sourceBoardId: activeIntent.sourceBoardId,
        sourceBoardTitle: activeIntent.sourceBoardTitle,
        sourceRoute: activeIntent.sourceRoute,
        element: activeIntent.element,
        existingBoards: sceneBoards,
        userPrompt,
      });
      return { ok: true, prompt };
    }
    return executePlaceholderExpandSubmit({
      intent: activeIntent,
      userPrompt,
      getLatest: () => latestRef.current,
      onPendingFocus: setPendingFocusId,
      toLocalPosition: boardLocalPosition,
      formatWriteError: writeMessage,
      createdRef,
    });
  }, []);

  return { expanding, expandSelectedElement, expandElementBranches, intent, clearIntent, submitExpandIntent };
}

/**
 * 将 `useExpandBoard` 的展开意图同步到随行 AI 入口状态机（打开/自动清理），保持零状态漂移。
 * @param {any} params
 */
export function useExpandBoardCompanionSync({
  expandBoard, currentSceneId, anchorStore, cameraStore, bridges, planeRectRef,
  state, dispatch, lastAnchorSigRef, setRestoreNotice,
}) {
  /** @type {React.RefObject<string | null>} */
  const openedIntentIdRef = useRef(/** @type {any} */ (null));
  const intent = expandBoard?.intent ?? null;
  const clearIntent = expandBoard?.clearIntent ?? null;

  useEffect(() => {
    if (!intent?.id) {
      openedIntentIdRef.current = null;
      return;
    }
    if (openedIntentIdRef.current === intent.id) {
      if (state.phase === 'hidden' && !state.anchor?.expandIntentId) {
        openedIntentIdRef.current = null;
        clearIntent?.();
      }
      return;
    }
    openedIntentIdRef.current = intent.id;
    const anchor = createExpandIntentAnchor({
      intent,
      sceneId: currentSceneId,
      anchorStore,
      cameraStore,
      bridges,
      planeRect: planeRectRef?.current ?? null,
    });
    if (!anchor) return;
    setRestoreNotice?.(null);
    if (lastAnchorSigRef) lastAnchorSigRef.current = '';
    dispatch({ type: 'OPEN_COMPOSER', anchor, locked: true, pinId: null, styleSummary: null, styleDiffs: [], pendingStyleItemIds: [] });
  }, [intent, clearIntent, currentSceneId, anchorStore, cameraStore, bridges, planeRectRef, state.phase, state.anchor?.expandIntentId, dispatch, lastAnchorSigRef, setRestoreNotice]);
}
