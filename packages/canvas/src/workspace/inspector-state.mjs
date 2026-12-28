// @ts-check
/**
 * 画板信息面板的收起 / 展开 / 停靠位置状态机。
 * `pinned` 仅控制位置偏好（默认 false 跟随画板就近悬浮，true 吸进右侧分栏作为标签页），不控制显隐时机。
 */

/** @param {Storage | null | undefined} storage @param {string} key */
export function readInspectorPinned(storage, key) {
  try {
    return storage?.getItem(key) === 'true';
  } catch {
    return false;
  }
}

/** @param {{ pinned?: boolean, hasBoard?: boolean }} [options] */
export function initialInspectorState({ pinned = false } = {}) {
  return { pinned: Boolean(pinned), open: false, showingBoard: false };
}

/** @param {{ pinned: boolean, open: boolean, showingBoard: boolean }} state @param {{ id?: string | null, count?: number, mode?: string, user?: boolean }} [options] */
export function selectBoardInspectorState(state, { id, count, mode = 'preview', user = true } = {}) {
  if (mode !== 'preview') return state;
  const selectedCount = count ?? (id ? 1 : 0);
  if (selectedCount >= 2) {
    return { ...state, open: true, showingBoard: true };
  }
  if (!user && !state.pinned) return state;
  if (state.pinned && state.open) {
    const open = Boolean(id);
    return { ...state, open, showingBoard: open };
  }
  return { ...state, open: false, showingBoard: false };
}

/** @param {{ pinned: boolean, open: boolean, showingBoard: boolean }} state @param {{ id?: string | null, prevSelected?: string | null, keepOpen?: boolean }} [options] */
export function inspectBoardInspectorState(state, { id, prevSelected, keepOpen = false } = {}) {
  if (!id) return state;
  if (keepOpen || id !== prevSelected) {
    return { ...state, open: true, showingBoard: true };
  }
  const nextOpen = !state.open;
  return { ...state, open: nextOpen, showingBoard: nextOpen };
}

/** @param {{ pinned?: boolean, open?: boolean, showingBoard?: boolean } | null | undefined} state */
export function closeInspectorState(state) {
  return { pinned: Boolean(state?.pinned), open: false, showingBoard: false };
}

/** @param {{ pinned: boolean, open: boolean, showingBoard: boolean }} state */
export function togglePinInspectorState(state) {
  return { ...state, pinned: !state.pinned };
}
