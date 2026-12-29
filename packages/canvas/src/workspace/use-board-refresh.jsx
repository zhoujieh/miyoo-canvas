// @ts-check
import { useEffect, useMemo, useRef, useState } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { disposeQuietly } from '@miyoo/schema/errors';
import { projectUrl, withPageTokenHeaders } from '../canvas/project-path.mjs';
import { buildRefreshAcceptanceSnapshot } from '../inspector/change-sheet-model.mjs';
import { createDebouncedSceneRefresher, createDoneItemTracker } from '../inspector/use-change-sheet';
import { clearDoneStyleRulesOnBridges } from '../review/unified-avatar-pins';
import { waitForFrame } from '../review/canvas-review';
import {
  addBoardIdToSet,
  collectAutoRefreshTargets,
  collectCurrentSceneRefreshTargets,
  collectSuppressedAnnotationBoardIds,
  pickRefreshTargetSceneId,
  removeBoardIdFromSet,
} from './board-refresh-model.mjs';

const RELOAD_EPOCH_TIMEOUT_MS = 300;

/**
 * 通知代理服务递增指定画板的 reload-epoch 以穿透静态资源缓存（仅非公网评审手动刷新调用）。
 * 失败、超时或端点未启用时静默忽略，绝不阻塞画板刷新。
 * @param {string} boardId
 * @param {{
 *   isPublicReview?: boolean,
 *   fetchImpl?: typeof fetch | null,
 *   doc?: Document | null,
 *   pathname?: string,
 *   timeoutMs?: number,
 * }} [options]
 */
export async function notifyBoardReloadEpoch(boardId, {
  isPublicReview = false,
  fetchImpl = typeof globalThis.fetch === 'function' ? globalThis.fetch : null,
  doc,
  pathname,
  timeoutMs = RELOAD_EPOCH_TIMEOUT_MS,
} = {}) {
  if (!boardId || isPublicReview || typeof fetchImpl !== 'function') return false;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null;
  try {
    const response = await fetchImpl(
      projectUrl('/api/boards/' + encodeURIComponent(boardId) + '/reload-epoch', pathname),
      {
        method: 'POST',
        headers: withPageTokenHeaders({}, doc),
        ...(controller ? { signal: controller.signal } : {}),
      },
    );
    return Boolean(response?.ok);
  } catch {
    return false;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * 画板工作区「画板刷新」状态领域 hook：管理刷新中画板状态、静默防抖刷新与标注暂隐同步。
 * @param {{
 *   bridges: any,
 *   changeSheet: any,
 *   styles: any,
 *   board: any,
 *   scene: any,
 *   allBoards?: any,
 *   agents: any[],
 *   isPublicReview?: boolean,
 * }} params
 */
export function useBoardRefresh({
  bridges,
  changeSheet,
  styles,
  board,
  scene,
  allBoards = null,
  agents,
  isPublicReview,
}) {
  const [refreshingBoardIds, setRefreshingBoardIds] = useState(() => /** @type {Set<string>} */ (new Set()));
  const [refreshingScene, setRefreshingScene] = useState(false);
  const refreshingSceneRef = useRef(false);
  /** @type {import('react').MutableRefObject<((id: string, opts?: any) => Promise<void>) | null>} */
  const refreshSceneRef = useRef(null);
  /** @type {import('react').MutableRefObject<any>} */
  const doneItemTrackerRef = useRef(null);
  /** @type {import('react').MutableRefObject<any>} */
  const sceneRefresherRef = useRef(null);
  const sceneBoardsRef = useRef(scene?.boards ?? []);
  const allBoardsRef = useRef(allBoards);
  sceneBoardsRef.current = scene?.boards ?? [];
  allBoardsRef.current = allBoards;
  const isPublicMode = () => Boolean(isPublicReview ?? bridges?.isPublicReview);

  /** @param {string} targetSceneId @param {{ silent?: boolean, manual?: boolean }} [options] */
  async function refreshScene(targetSceneId, { silent = false, manual = false } = {}) {
    if (!targetSceneId) return;
    const frame = bridges.get(targetSceneId);
    if (!frame?.ready) {
      if (manual) await notifyBoardReloadEpoch(targetSceneId, { isPublicReview: isPublicMode() });
      bridges.invalidateSnapshots?.(targetSceneId);
      return;
    }
    setRefreshingBoardIds(prev => addBoardIdToSet(prev, targetSceneId));
    try {
      const { scrollX: x, scrollY: y } = frame.state;
      const snapshot = buildRefreshAcceptanceSnapshot(changeSheet.state, /** @type {any} */ ({ sceneId: targetSceneId }));
      styles.pruneDeliveredForScene(targetSceneId, snapshot.unsentDrafts);
      const previousKey = frame.documentKey;
      const selector = targetSceneId === board?.id ? styles.element?.selector : null;
      const activeBefore = silent && typeof document !== 'undefined' ? /** @type {HTMLElement | null} */ (document.activeElement) : null;
      const editingSelector = 'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"]';
      const editingBefore = Boolean(activeBefore?.closest?.(editingSelector));
      if (manual) await notifyBoardReloadEpoch(targetSceneId, { isPublicReview: isPublicMode() });
      bridges.invalidateSnapshots?.(targetSceneId);
      await disposeQuietly(frame.request(BRIDGE_COMMANDS.NAVIGATE, { action: 'reload' }));
      const next = await waitForFrame(bridges, targetSceneId, undefined, previousKey);
      if (!next) return;
      if (selector) await disposeQuietly(next.request(BRIDGE_COMMANDS.SELECT_ELEMENT, { selector }));
      await disposeQuietly(next.request(BRIDGE_COMMANDS.SCROLL_TO, { x, y }));
      if (silent && editingBefore && activeBefore && document.contains(activeBefore) && document.activeElement !== activeBefore) {
        activeBefore.focus?.({ preventScroll: true });
      }
    } finally {
      setRefreshingBoardIds(prev => removeBoardIdFromSet(prev, targetSceneId));
    }
  }

  refreshSceneRef.current = refreshScene;

  async function handleRefreshCurrentPage() {
    const targetSceneId = pickRefreshTargetSceneId({
      boardId: board?.id,
      sceneBoards: scene.boards,
      changeItems: changeSheet.state.items,
    });
    await refreshScene(targetSceneId, { manual: true });
  }

  async function refreshCurrentScene() {
    if (refreshingSceneRef.current) return;
    const { refreshBoardIds, invalidateSnapshotBoardIds } = collectCurrentSceneRefreshTargets({
      sceneBoards: sceneBoardsRef.current,
      bridges,
    });
    if (invalidateSnapshotBoardIds.length) {
      await Promise.allSettled(
        invalidateSnapshotBoardIds.map(async targetSceneId => {
          await notifyBoardReloadEpoch(targetSceneId, { isPublicReview: isPublicMode() });
          bridges.invalidateSnapshots?.(targetSceneId);
        }),
      );
    }
    if (!refreshBoardIds.length) return;
    refreshingSceneRef.current = true;
    setRefreshingScene(true);
    try {
      await Promise.allSettled(
        refreshBoardIds.map(targetSceneId => refreshSceneRef.current?.(targetSceneId, { silent: true, manual: true })),
      );
    } finally {
      refreshingSceneRef.current = false;
      setRefreshingScene(false);
    }
  }

  useEffect(() => {
    const refresher = createDebouncedSceneRefresher(
      (/** @type {string} */ targetSceneId) => refreshSceneRef.current?.(targetSceneId, { silent: true }),
      300,
    );
    sceneRefresherRef.current = refresher;
    return () => {
      refresher.clear();
      if (sceneRefresherRef.current === refresher) sceneRefresherRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!changeSheet.loaded) return;
    doneItemTrackerRef.current ??= createDoneItemTracker();
    const newlyDoneItems = doneItemTrackerRef.current({
      loaded: changeSheet.loaded,
      items: changeSheet.state.items,
    });
    if (!newlyDoneItems.length) return;
    clearDoneStyleRulesOnBridges(/** @type {any} */ ({ bridges, boards: allBoardsRef.current, items: newlyDoneItems }));
    const { refreshBoardIds, invalidateSnapshotBoardIds } = collectAutoRefreshTargets({
      newlyDoneItems,
      sceneBoards: sceneBoardsRef.current,
      allBoards: allBoardsRef.current,
    });
    for (const targetSceneId of refreshBoardIds) {
      sceneRefresherRef.current?.schedule(targetSceneId);
    }
    for (const targetSceneId of invalidateSnapshotBoardIds) {
      bridges.invalidateSnapshots?.(targetSceneId);
    }
  }, [bridges, changeSheet.loaded, changeSheet.state.items]);

  const suppressedAnnotationBoardIds = useMemo(() => collectSuppressedAnnotationBoardIds({
    refreshingBoardIds,
    agents,
    changeItems: changeSheet.state?.items,
  }), [refreshingBoardIds, agents, changeSheet.state?.items]);

  return {
    refreshingBoardIds,
    refreshingScene,
    refreshScene,
    refreshCurrentScene,
    handleRefreshCurrentPage,
    suppressedAnnotationBoardIds,
  };
}
