import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useBridgeUpdates } from '../board/board-bridge';
import { buildHandoff, draftPatch, elementDraft, historyPatch, moveHistory, recordHistory, replaceDraft, sameStylePatch } from './style-handoff-model.mjs';

const emptyHistory = () => ({ undo: [], redo: [] });

function pageInfo(board, frame) {
  return {
    sceneId: board.id, sceneTitle: board.title, route: frame.state.route,
    device: { w: board.w, h: board.h }, code: board.code,
  };
}

export function useStyleDrafts({ bridges, board, locateBoard, onPick, mode, active }) {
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
  const resumed = useRef(new WeakSet());
  const owners = useRef(new Map());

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
    if (page?.route && targetFrame.state?.route !== page.route) return;
    if (targetFrame.resumedRoute && owners.current.get(sceneId) !== targetFrame.pageOwner) return;
    for (const target of page?.elements ?? []) {
      if (targetFrame.documentKey !== documentKey || bridges.get(sceneId) !== targetFrame) return;
      const result = await targetFrame.request('applyStyles', {
        selector: target.selector, patch: draftPatch(target),
        ...(targetFrame.resumedRoute && { expected: { route: page.route, tag: target.tag, text: target.text } }),
      });
      if (!result) {
        if (targetFrame.resumedRoute && targetFrame.documentKey === documentKey) targetFrame.returnToEntry();
        throw new Error('当前页面找不到元素：' + target.selector);
      }
      updateSelection(documentKey, result.element, targetFrame);
    }
    applied.current.set(sceneId, documentKey);
  }

  // 保活淘汰可发生在其它板已被选中之后。只向已恢复到原路由的新文档重放一次。
  const revision = bridges.version();
  useEffect(() => {
    if (!active) return;
    for (const [id, page] of drafts) {
      const target = bridges.get(id);
      if (!target?.resumedRoute || target.resumedRoute !== page.route || resumed.current.has(target)) continue;
      resumed.current.add(target);
      const documentKey = target.documentKey;
      void run(async () => {
        if (target.documentKey !== documentKey || target.resumedRoute !== page.route) return;
        await replay(id, target);
      });
    }
  }, [active, bridges, revision, drafts]);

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
      if (!resumed.current.has(frame)) await replay(boardId, frame);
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
        if (page.route && targetFrame.state.route !== page.route) throw new Error('页面已切换，请重新选取元素');
        const existingDraft = saved.current.get(sceneId);
        const sameRoute = !existingDraft?.route || !targetFrame.state?.route || existingDraft.route === targetFrame.state.route;
        if (existingDraft && sameRoute && applied.current.get(sceneId) !== targetFrame.documentKey) {
          await replay(sceneId, targetFrame);
        }
        const documentKey = targetFrame.documentKey;
        const result = await targetFrame.request('applyStyles', { selector: target.selector, patch, reset });
        if (!result) throw new Error('当前页面找不到元素：' + target.selector);
        owners.current.set(sceneId, targetFrame.pageOwner);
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
      if (targetFrame?.ready && (!page.route || targetFrame.state.route === page.route)) {
        const existingDraft = saved.current.get(page.sceneId);
        const sameRoute = !existingDraft?.route || !targetFrame.state?.route || existingDraft.route === targetFrame.state.route;
        if (existingDraft && sameRoute && applied.current.get(page.sceneId) !== targetFrame.documentKey) {
          await replay(page.sceneId, targetFrame);
        }
        const documentKey = targetFrame.documentKey;
        const result = await targetFrame.request('applyStyles', { selector: target.selector, patch: historyPatch(current, value) });
        if (!result) throw new Error('当前页面找不到元素：' + target.selector);
        changes = result.changes;
        applied.current.set(page.sceneId, documentKey);
        updateSelection(documentKey, result.element, targetFrame);
      }
      save(replaceDraft(saved.current, page, target, changes, current?.note ?? value?.note));
      saveHistory(next.history);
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
        owners.current.delete(result.value);
      }
      save(remainder);
      saveHistory(emptyHistory());
      if (remainder.size) throw new Error('部分页面未能还原，请重试');
      dismissSelection();
    });
  }

  function note(page, target, value) {
    const current = elementDraft(saved.current, page.sceneId, target.selector);
    if (current) save(replaceDraft(saved.current, page, current, current.changes, value));
  }

  return {
    dismissSelection, inspecting, frame, element, anchorRect, refreshed, reapply,
    selectParent: () => element?.canSelectParent && frame.request('canvas-select-parent'),
    handoff, drafts, locate, edit, note, clear, notice, pending, restore,
    canUndo: history.undo.length > 0, canRedo: history.redo.length > 0,
    selectedPage: key && board ? (sameDraftRoute && currentDraft ? currentDraft : pageInfo(board, frame)) : null,
  };
}
