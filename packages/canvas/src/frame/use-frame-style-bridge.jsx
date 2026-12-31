// @ts-check
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  applyLocalFrameTextEdit,
  buildFrameEditStyleMap,
  buildFrameUndoStylePatch,
  createFrameStylePersistence,
  extractFrameNodeId,
  isLocalFrameBoard,
} from './frame-style-persistence.mjs';

export { isLocalFrameBoard };

/**
 * 本地 HTML Frame 样式与文本直存桥接 Hook（封装在 `src/frame/` 以保持 `style-drafts.jsx` 薄挂载）
 * @param {{
 *   board: any,
 *   element: any,
 *   bridgeFrame: any,
 *   bridges: any,
 *   historyEngine?: any,
 *   sceneScopeId?: string | null,
 *   setSelection?: ((updater: any) => void) | null,
 *   setNotice?: ((msg: string) => void) | null,
 * }} params
 */
export function useFrameStyleBridge({
  board,
  element,
  bridgeFrame,
  bridges,
  historyEngine = null,
  sceneScopeId = null,
  setSelection = null,
  setNotice = null,
}) {
  const [saveState, setSaveState] = useState(/** @type {'idle' | 'saving' | 'saved' | 'error'} */ ('idle'));
  const persistRef = useRef(/** @type {ReturnType<typeof createFrameStylePersistence> | null} */ (null));
  const latestRef = useRef({ bridges, setNotice });
  latestRef.current = { bridges, setNotice };

  if (!persistRef.current) {
    persistRef.current = createFrameStylePersistence({
      onStateChange: state => setSaveState(state),
      onSaved: ({ boardId }) => {
        if (boardId) {
          latestRef.current.bridges?.invalidateSnapshots?.(boardId);
          latestRef.current.bridges?.invalidateSnapshot?.(boardId);
        }
      },
      onError: err => latestRef.current.setNotice?.(err?.message || '保存 Frame 修改失败'),
    });
  }

  useEffect(() => () => persistRef.current?.dispose(), []);

  const persistEdit = useCallback((/** @type {{ board: any, target: any, before: any, patch: any, reset?: boolean }} */ {
    board: targetBoard,
    target,
    before,
    patch,
    reset = false,
  }) => {
    if (!isLocalFrameBoard(targetBoard)) return false;
    const nodeId = extractFrameNodeId(target);
    if (nodeId) {
      void persistRef.current?.queueStylePatch(
        targetBoard.source.frameId,
        nodeId,
        buildFrameEditStyleMap(before, patch, reset),
        { boardId: targetBoard.id },
      );
    }
    return true;
  }, []);

  const persistUndo = useCallback((/** @type {any} */ targetBoard, /** @type {any} */ target, /** @type {any} */ currentBefore, /** @type {any} */ nextValue) => {
    if (!isLocalFrameBoard(targetBoard)) return undefined;
    const nodeId = extractFrameNodeId(target);
    if (!nodeId) return undefined;
    return persistRef.current?.queueStylePatch(
      targetBoard.source.frameId,
      nodeId,
      buildFrameUndoStylePatch(currentBefore, nextValue),
      { boardId: targetBoard.id, immediate: true },
    );
  }, []);

  const updateFrameNodeText = useCallback((/** @type {string} */ nextText) => applyLocalFrameTextEdit({
    persistence: /** @type {any} */ (persistRef.current),
    board,
    element,
    bridgeFrame,
    nextText,
    setSelection,
    historyEngine,
    sceneScopeId,
    setNotice,
  }), [board, element, bridgeFrame, historyEngine, sceneScopeId, setSelection, setNotice]);

  const flush = useCallback(() => persistRef.current?.flush?.(), []);

  return {
    isLocalFrame: isLocalFrameBoard(board),
    saveState,
    persistEdit,
    persistUndo,
    updateFrameNodeText,
    flush,
  };
}
