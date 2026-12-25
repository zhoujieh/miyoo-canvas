/**
 * 画板信息面板的收起 / 展开 / 钉住状态机。
 */

export function readInspectorPinned(storage, key) {
  try {
    return storage?.getItem(key) !== 'false';
  } catch {
    return true;
  }
}

export function initialInspectorState({ pinned = false, hasBoard = false } = {}) {
  const isPinned = Boolean(pinned);
  const open = isPinned && Boolean(hasBoard);
  return { pinned: isPinned, open, showingBoard: open };
}

export function selectBoardInspectorState(state, { id, count, mode = 'preview', user = true } = {}) {
  if (mode !== 'preview') return state;
  const selectedCount = count ?? (id ? 1 : 0);
  if (selectedCount >= 2) {
    return { ...state, open: true, showingBoard: true };
  }
  if (!user && !state.pinned) return state;
  if (state.pinned) {
    const open = Boolean(id);
    return { ...state, open, showingBoard: open };
  }
  return { ...state, open: false, showingBoard: false };
}

export function inspectBoardInspectorState(state, { id, prevSelected, keepOpen = false } = {}) {
  if (!id) return state;
  if (keepOpen || id !== prevSelected) {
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
