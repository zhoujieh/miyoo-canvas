/**
 * 画板信息面板的收起 / 展开 / 钉住状态机。
 */

export function initialInspectorState({ pinned = false, hasBoard = false } = {}) {
  const isPinned = Boolean(pinned);
  const open = isPinned && Boolean(hasBoard);
  return { pinned: isPinned, open, showingBoard: open };
}

export function selectBoardInspectorState(state, { id, mode = 'preview', user = true } = {}) {
  if (mode !== 'preview') return state;
  if (!user && !state.pinned) return state;
  if (state.pinned) {
    const open = Boolean(id);
    return { ...state, open, showingBoard: open };
  }
  return { ...state, open: false, showingBoard: false };
}

export function inspectBoardInspectorState(state, { id, prevSelected } = {}) {
  if (!id) return state;
  if (id !== prevSelected) {
    return { ...state, open: true, showingBoard: true };
  }
  const nextOpen = !state.open;
  return { ...state, open: nextOpen, showingBoard: nextOpen };
}

export function closeInspectorState() {
  return { pinned: false, open: false, showingBoard: false };
}

export function togglePinInspectorState(state) {
  return { ...state, pinned: !state.pinned };
}
