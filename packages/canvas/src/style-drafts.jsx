import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useBridgeUpdates } from './board-bridge';
import { buildHandoff, draftPatch, elementDraft, historyPatch, moveHistory, recordHistory, replaceDraft } from './style-handoff-model.mjs';

const emptyHistory = () => ({ undo: [], redo: [] });

function pageInfo(board, frame) {
  return {
    sceneId: board.id, sceneTitle: board.title, route: frame.state.route,
    device: { w: board.w, h: board.h }, code: board.code,
  };
}

export function useStyleDrafts({ bridges, board, locateBoard, onPick, mode }) {
  useBridgeUpdates(bridges);
  const [tab, setTab] = useState('board');
  const [request, setRequest] = useState(null);
  const [enabledKey, setEnabledKey] = useState(null);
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

  const boardId = board?.id;
  const frame = bridges.get(boardId);
  const key = frame?.documentKey;
  const element = key && selection?.key === key ? selection.element : null;
  const inspecting = Boolean(key && enabledKey === key && mode === 'edit' && tab === 'element' && request?.boardId === boardId);
  const wantsInspect = mode === 'edit' && tab === 'element' && request?.boardId === boardId;
  const refreshed = Boolean(key && drafts.has(boardId) && applied.current.get(boardId) !== key);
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

  function dismissSelection() {
    if (!request && !element && !location) return false;
    setRequest(null);
    setLocation(null);
    setSelection(null);
    if (frame?.ready) void frame.request('setInspectMode', { active: false }).catch(() => {});
    return true;
  }

  function clearSelection() {
    setSelection(null);
    setLocation(null);
    if (frame?.ready) void frame.request('clearSelection').catch(error => setNotice(error.message));
  }

  function changeTab(next) {
    dismissSelection();
    setNotice('');
    setTab(next);
  }

  function start() {
    if (element && frame?.ready) {
      setSelection(null);
      void frame.request('clearSelection').catch(error => setNotice(error.message));
    }
    setTab('element');
    if (boardId) setRequest({ boardId });
  }

  useLayoutEffect(() => {
    if (mode !== 'edit') {
      setTab('board');
      setRequest(null);
      setSelection(null);
      setLocation(null);
      setNotice('');
    }
  }, [mode]);

  useLayoutEffect(() => {
    setRequest(previous => previous?.boardId === boardId ? previous : null);
    setSelection(null);
    setLocation(previous => previous?.boardId === boardId ? previous : null);
  }, [boardId]);

  useLayoutEffect(() => {
    if (!key || !wantsInspect) return;
    let active = true;
    void frame.request('setInspectMode', { active: true }).then(() => {
      if (active) setEnabledKey(key);
    }).catch(error => { if (active) setNotice(error.message); });
    return () => {
      active = false;
      setEnabledKey(null);
      if (frame.documentKey === key) void frame.request('setInspectMode', { active: false }).catch(() => {});
    };
  }, [frame, key, wantsInspect]);

  const shortcuts = useRef(null);
  shortcuts.current = { dismissSelection, restore, onPick };
  useEffect(() => {
    if (!key || mode !== 'edit' || tab === 'board') return;
    return frame.subscribeInspection(message => {
      if (message.type === 'inspect-select' && wantsInspect) {
        setSelection({ key, element: message.element });
        if (message.element) shortcuts.current.onPick();
      } else if (message.type === 'inspect-key') {
        if (message.key === 'escape') shortcuts.current.dismissSelection();
        if (message.key === 'z') shortcuts.current.restore(message.redo);
      }
    });
  }, [frame, key, mode, tab, wantsInspect]);

  function locate(page, target, edit) {
    dismissSelection();
    if (!locateBoard(page.sceneId)) {
      setNotice('找不到修改对应的画板');
      return;
    }
    setNotice('');
    if (edit) setTab('element');
    setLocation({ boardId: page.sceneId, selector: target.selector });
  }

  useEffect(() => {
    if (mode !== 'edit' || !location || location.boardId !== boardId || !key) return;
    let active = true;
    void frame.request('selectElement', { selector: location.selector }).then(found => {
      if (!active) return;
      setSelection(found ? { key, element: found } : null);
      if (!found) setNotice('当前页面找不到该元素');
    }).catch(error => { if (active) setNotice(error.message); });
    return () => {
      active = false;
      if (frame.documentKey === key) void frame.request('clearSelection').catch(() => {});
    };
  }, [location, boardId, frame, key, mode]);

  function updateSelection(documentKey, target) {
    setSelection(previous => previous?.key === documentKey && previous.element?.selector === target.selector
      ? { key: documentKey, element: target } : previous);
  }

  async function replay(sceneId, targetFrame) {
    const page = saved.current.get(sceneId);
    const documentKey = targetFrame.documentKey;
    for (const target of page?.elements ?? []) {
      const result = await targetFrame.request('applyStyles', { selector: target.selector, patch: draftPatch(target) });
      if (!result) throw new Error('当前页面找不到元素：' + target.selector);
      updateSelection(documentKey, result.element);
    }
    applied.current.set(sceneId, documentKey);
  }

  function reapply() {
    return run(async () => {
      await replay(boardId, frame);
    });
  }

  function edit(page, target, patch, reset = false, group) {
    return run(async () => {
      const sceneId = page.sceneId;
      const before = elementDraft(saved.current, sceneId, target.selector);
      const targetFrame = bridges.get(sceneId);
      if (targetFrame?.ready) {
        if (saved.current.has(sceneId) && applied.current.get(sceneId) !== targetFrame.documentKey) {
          await replay(sceneId, targetFrame);
        }
        const documentKey = targetFrame.documentKey;
        const result = await targetFrame.request('applyStyles', { selector: target.selector, patch, reset });
        if (!result) throw new Error('当前页面找不到元素：' + target.selector);
        save(replaceDraft(saved.current, page, result.element, result.changes));
        applied.current.set(sceneId, documentKey);
        updateSelection(documentKey, result.element);
      } else if (before && (reset || Object.values(patch).every(value => value === null))) {
        const changes = reset ? [] : before.changes.filter(change => !Object.hasOwn(patch, change.prop));
        save(replaceDraft(saved.current, page, target, changes));
      } else {
        throw new Error('页面桥尚未就绪');
      }
      const after = elementDraft(saved.current, sceneId, target.selector);
      if (JSON.stringify(draftPatch(before)) !== JSON.stringify(draftPatch(after))) {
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
      if (targetFrame?.ready) {
        if (saved.current.has(page.sceneId) && applied.current.get(page.sceneId) !== targetFrame.documentKey) {
          await replay(page.sceneId, targetFrame);
        }
        const documentKey = targetFrame.documentKey;
        const result = await targetFrame.request('applyStyles', { selector: target.selector, patch: historyPatch(current, value) });
        if (!result) throw new Error('当前页面找不到元素：' + target.selector);
        changes = result.changes;
        applied.current.set(page.sceneId, documentKey);
        updateSelection(documentKey, result.element);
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
    tab, changeTab, start, clearSelection, dismissSelection, inspecting, wantsInspect, frame, element, refreshed, reapply,
    handoff, drafts, locate, edit, note, clear, notice, pending, restore,
    canUndo: history.undo.length > 0, canRedo: history.redo.length > 0,
    selectedPage: key && board ? saved.current.get(boardId) ?? pageInfo(board, frame) : null,
  };
}
