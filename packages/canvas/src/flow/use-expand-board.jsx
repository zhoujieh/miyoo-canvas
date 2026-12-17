import { useCallback, useEffect, useRef, useState } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { boardLocalPosition } from '../canvas/canvas-guides.mjs';
import { writeMessage } from '../canvas/canvas-data';
import {
  EXPAND_BLOCKED_NOTICE,
  EXPAND_NO_NAVIGATION_NOTICE,
  runExpandSelectedElement,
} from './expand-board-model.mjs';

export { EXPAND_BLOCKED_NOTICE, EXPAND_NO_NAVIGATION_NOTICE };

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
  const [pendingFocusId, setPendingFocusId] = useState(null);
  const busyRef = useRef(false);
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

  const expandSelectedElement = useCallback(async (target = null) => {
    if (busyRef.current) return false;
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

  return { expanding, expandSelectedElement };
}
