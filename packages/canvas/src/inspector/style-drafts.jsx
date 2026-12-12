import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useBridgeUpdates } from '../board/board-bridge';
import { buildHandoff, draftPatch, elementDraft, historyPatch, moveHistory, recordHistory, replaceDraft, sameStylePatch } from './style-handoff-model.mjs';

const emptyHistory = () => ({ undo: [], redo: [] });

function pageInfo(board, frame) {
  return {
    sceneId: board.id, sceneTitle: board.title, route: frame.state.route,
    device: { w: board.w, h: board.h }, code: board.code,
    serviceId: board.source?.service ?? null,
  };
}

export function useStyleDrafts({
  bridges,
  board,
  locateBoard,
  onPick,
  mode,
  active,
  onSyncDraftChange,
  onSyncNoteChange,
  onSyncClearDrafts,
}) {
  useBridgeUpdates(bridges);
  const [selection, setSelection] = useState(null);
  const [location, setLocation] = useState(null);
  const [drafts, setDrafts] = useState(() => new Map());
  const [history, setHistory] = useState(emptyHistory);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const saved = useRef(drafts);
  const steps = useRef(history);
  const applied = useRef(new Map());
  const queue = useRef(Promise.resolve());
  const jobs = useRef(0);
  const resume = useRef(null);
  const pendingPrunedReplay = useRef(new Map());

  const boardId = board?.id;
  const frame = bridges.get(boardId);
  const key = frame?.documentKey;
  const element = key && selection?.key === key ? selection.element : null;
  const anchor = mode === 'edit' && (element || !key && selection?.boardId === boardId) ? selection : null;
  const scrollX = frame?.state?.scrollX ?? anchor?.scrollX;
  const scrollY = frame?.state?.scrollY ?? anchor?.scrollY;
  const anchorRect = useMemo(() => {
    const rect = anchor?.element?.rect;
    if (!rect || ![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite)) return null;
    return { ...rect, x: rect.x + anchor.scrollX - scrollX, y: rect.y + anchor.scrollY - scrollY };
  }, [anchor, scrollX, scrollY]);
  const wantsInspect = active && mode === 'edit' && Boolean(key);
  const inspecting = wantsInspect;
  const currentDraft = drafts.get(boardId);
  const sameDraftRoute = !currentDraft?.route || !frame?.state?.route || currentDraft.route === frame.state.route;
  const refreshed = Boolean(key && currentDraft && sameDraftRoute && applied.current.get(boardId) !== key);
  const handoff = useMemo(() => buildHandoff(drafts), [drafts]);

  function save(next) {
    saved.current = next;
    setDrafts(next);
  }

  function saveHistory(next) {
    steps.current = next;
    setHistory(next);
  }

  function run(operation) {
    jobs.current += 1;
    setPending(true);
    const result = queue.current.then(async () => {
      setNotice('');
      await operation();
      return true;
    }).catch(error => {
      setNotice(error.message);
      return false;
    }).finally(() => {
      jobs.current -= 1;
      if (!jobs.current) setPending(false);
    });
    queue.current = result;
    return result;
  }

  function clearSelection() {
    setSelection(null);
    setLocation(null);
    if (resume.current) resume.current.selector = undefined;
    if (!location && frame?.ready) void frame.request('clearSelection').catch(error => setNotice(error.message));
  }

  function dismissSelection() {
    if (!anchor?.element && !element && !location) return false;
    clearSelection();
    return true;
  }

  useLayoutEffect(() => {
    setSelection(null);
    setLocation(previous => previous?.boardId === boardId ? previous : null);
  }, [boardId]);

  const shortcuts = useRef(null);
  shortcuts.current = { onPick };
  function selectionAt(frame, key, element) {
    return { boardId, key, element, route: frame.state?.route, scrollX: frame.state?.scrollX ?? 0, scrollY: frame.state?.scrollY ?? 0 };
  }
  useEffect(() => {
    if (!key) return;
    return frame.subscribeInspection(message => {
      if (message.type === 'inspect-select' && wantsInspect) {
        setSelection(selectionAt(frame, key, message.element));
        if (message.element) shortcuts.current.onPick();
      }
    });
  }, [frame, key, wantsInspect]);

  function locate(page, target) {
    dismissSelection();
    if (!locateBoard(page.sceneId)) {
      setNotice('找不到修改对应的画板');
      return;
    }
    setNotice('');
    setLocation({ boardId: page.sceneId, selector: target.selector });
  }

  useEffect(() => {
    if (!location || location.boardId !== boardId || !key) return;
    let active = true;
    void frame.request('selectElement', { selector: location.selector }).then(found => {
      if (!active) return;
      setSelection(found ? selectionAt(frame, key, found) : null);
      if (found && wantsInspect) shortcuts.current.onPick();
      if (!found) setNotice('当前页面找不到该元素');
    }).catch(error => { if (active) setNotice(error.message); });
    return () => {
      active = false;
      if (frame.documentKey === key) void frame.request('clearSelection').catch(() => {});
    };
  }, [location, boardId, frame, key, wantsInspect]);

  function updateSelection(documentKey, target, targetFrame) {
    setSelection(previous => previous?.key === documentKey && previous.element?.selector === target.selector
      ? selectionAt(targetFrame, documentKey, target) : previous);
  }

  async function replay(sceneId, targetFrame) {
    const page = saved.current.get(sceneId);
    const documentKey = targetFrame.documentKey;
    for (const target of page?.elements ?? []) {
      const result = await targetFrame.request('applyStyles', { selector: target.selector, patch: draftPatch(target) });
      if (!result) throw new Error('当前页面找不到元素：' + target.selector);
      updateSelection(documentKey, result.element, targetFrame);
    }
    applied.current.set(sceneId, documentKey);
  }

  function reapply() {
    return run(async () => {
      await replay(boardId, frame);
    });
  }

  useLayoutEffect(() => {
    if (!active && key && !resume.current) {
      resume.current = { boardId, key, route: frame.state.route, selector: element?.selector };
    }
    // The flow viewport can unmount a board while it is off screen.
    if (active && !frame && selection?.element && selection.boardId === boardId && !resume.current) {
      resume.current = { boardId, key: selection.key, route: selection.route, selector: selection.element.selector };
    }
  }, [active, boardId, key, frame, element, selection]);

  useEffect(() => {
    if (!boardId || !key || !frame?.ready) return;
    if (!pendingPrunedReplay.current.has(boardId)) return;
    const prevKey = pendingPrunedReplay.current.get(boardId);
    if (prevKey && key === prevKey) return;
    if (applied.current.get(boardId) === key) {
      pendingPrunedReplay.current.delete(boardId);
      return;
    }
    const pageDraft = saved.current.get(boardId);
    if (!pageDraft?.elements?.length) {
      pendingPrunedReplay.current.delete(boardId);
      return;
    }
    if (pageDraft.route && frame.state?.route && pageDraft.route !== frame.state.route) return;
    pendingPrunedReplay.current.delete(boardId);
    void run(async () => {
      if (frame.documentKey !== key) return;
      await replay(boardId, frame);
    });
  }, [boardId, key, frame, frame?.ready]);

  useEffect(() => {
    const previous = resume.current;
    if (!active || !previous) return;
    if (previous.boardId !== boardId) {
      resume.current = null;
      return;
    }
    if (!key) return;
    resume.current = null;
    if (key === previous.key || frame.state.route !== previous.route) return;
    if (!previous.selector && !saved.current.has(boardId)) return;
    void run(async () => {
      if (frame.documentKey !== key) return;
      await replay(boardId, frame);
      if (!wantsInspect || !previous.selector || location) return;
      const found = await frame.request('selectElement', { selector: previous.selector });
      if (found && frame.documentKey === key) setSelection(current =>
        current && current.key !== previous.key ? current : selectionAt(frame, key, found));
    });
  }, [active, boardId, key, frame, location, wantsInspect]);

  function edit(page, target, patch, reset = false, group) {
    return run(async () => {
      const sceneId = page.sceneId;
      const before = elementDraft(saved.current, sceneId, target.selector);
      const targetFrame = bridges.get(sceneId);
      if (targetFrame?.ready) {
        const existingDraft = saved.current.get(sceneId);
        const sameRoute = !existingDraft?.route || !targetFrame.state?.route || existingDraft.route === targetFrame.state.route;
        if (existingDraft && sameRoute && applied.current.get(sceneId) !== targetFrame.documentKey) {
          await replay(sceneId, targetFrame);
        }
        const documentKey = targetFrame.documentKey;
        const result = await targetFrame.request('applyStyles', { selector: target.selector, patch, reset });
        if (!result) throw new Error('当前页面找不到元素：' + target.selector);
        save(replaceDraft(saved.current, page, result.element, result.changes));
        applied.current.set(sceneId, documentKey);
        updateSelection(documentKey, result.element, targetFrame);
      } else if (before && (reset || Object.values(patch).every(value => value === null))) {
        const changes = reset ? [] : before.changes.filter(change => !Object.hasOwn(patch, change.prop));
        save(replaceDraft(saved.current, page, target, changes));
      } else {
        throw new Error('页面桥尚未就绪');
      }
      const after = elementDraft(saved.current, sceneId, target.selector);
      if (!sameStylePatch(before, after)) {
        saveHistory(recordHistory(steps.current, { page, target, before, after, group }));
      }
      await onSyncDraftChange?.({
        page,
        element: target,
        beforeDraft: before,
        afterDraft: after,
      });
    });
  }

  function restore(redo = false) {
    if (!jobs.current && !moveHistory(steps.current, redo)) return false;
    void run(async () => {
      const next = moveHistory(steps.current, redo);
      if (!next) return;
      const { page, target, before, after } = next.action;
      const value = redo ? after : before;
      const targetFrame = bridges.get(page.sceneId);
      const current = elementDraft(saved.current, page.sceneId, target.selector);
      let changes = value?.changes ?? [];
      let nextTarget = target;
      if (targetFrame?.ready) {
        const existingDraft = saved.current.get(page.sceneId);
        const sameRoute = !existingDraft?.route || !targetFrame.state?.route || existingDraft.route === targetFrame.state.route;
        if (existingDraft && sameRoute && applied.current.get(page.sceneId) !== targetFrame.documentKey) {
          await replay(page.sceneId, targetFrame);
        }
        const documentKey = targetFrame.documentKey;
        const result = await targetFrame.request('applyStyles', { selector: target.selector, patch: historyPatch(current, value) });
        if (!result) throw new Error('当前页面找不到元素：' + target.selector);
        changes = result.changes;
        nextTarget = result.element;
        applied.current.set(page.sceneId, documentKey);
        updateSelection(documentKey, result.element, targetFrame);
      }
      save(replaceDraft(saved.current, page, nextTarget, changes, current?.note ?? value?.note));
      saveHistory(next.history);
      const syncedAfter = elementDraft(saved.current, page.sceneId, target.selector);
      await onSyncDraftChange?.({
        page,
        element: nextTarget,
        beforeDraft: current,
        afterDraft: syncedAfter,
      });
    });
    return true;
  }

  function clear() {
    return run(async () => {
      const pages = [...saved.current.keys()];
      const results = await Promise.allSettled(pages.map(async id => {
        const targetFrame = bridges.get(id);
        if (targetFrame?.ready) await targetFrame.request('resetAllStyles');
        return id;
      }));
      const remainder = new Map(saved.current);
      for (const result of results) {
        if (result.status !== 'fulfilled') continue;
        remainder.delete(result.value);
        applied.current.delete(result.value);
      }
      save(remainder);
      saveHistory(emptyHistory());
      await onSyncClearDrafts?.();
      if (remainder.size) throw new Error('部分页面未能还原，请重试');
      dismissSelection();
    });
  }

  function note(page, target, value) {
    const current = elementDraft(saved.current, page.sceneId, target.selector);
    if (current) {
      save(replaceDraft(saved.current, page, current, current.changes, value));
      void onSyncNoteChange?.({ page, element: current, draft: current, note: value });
    }
  }

  function pruneDeliveredForScene(sceneId, unsentDraftIds = []) {
    if (!sceneId) return;
    const keepSet = new Set(unsentDraftIds);
    const current = saved.current.get(sceneId);
    if (!current) {
      applied.current.delete(sceneId);
      pendingPrunedReplay.current.delete(sceneId);
      return;
    }
    const nextElements = [];
    for (const el of current.elements ?? []) {
      const keptChanges = (el.changes ?? []).filter(change =>
        keepSet.has(`style:${sceneId}::${el.selector}::${change.prop}`));
      if (keptChanges.length) {
        nextElements.push({ ...el, changes: keptChanges });
      }
    }
    const next = new Map(saved.current);
    if (nextElements.length) {
      next.set(sceneId, { ...current, elements: nextElements });
      pendingPrunedReplay.current.set(sceneId, bridges.get(sceneId)?.documentKey ?? null);
    } else {
      next.delete(sceneId);
      pendingPrunedReplay.current.delete(sceneId);
    }
    applied.current.delete(sceneId);
    save(next);
    saveHistory({
      undo: steps.current.undo.filter(step =>
        step.page?.sceneId !== sceneId || (step.after?.changes ?? []).some(c => keepSet.has(`style:${sceneId}::${step.target?.selector}::${c.prop}`))),
      redo: steps.current.redo.filter(step =>
        step.page?.sceneId !== sceneId || (step.after?.changes ?? []).some(c => keepSet.has(`style:${sceneId}::${step.target?.selector}::${c.prop}`))),
    });
  }

  return {
    dismissSelection, inspecting, frame, element, anchorRect, refreshed, reapply,
    selectParent: () => element?.canSelectParent && frame.request('canvas-select-parent'),
    handoff, drafts, locate, edit, note, clear, pruneDeliveredForScene, notice, pending, restore,
    canUndo: history.undo.length > 0, canRedo: history.redo.length > 0,
    selectedPage: key && board ? (sameDraftRoute && currentDraft ? currentDraft : pageInfo(board, frame)) : null,
  };
}
