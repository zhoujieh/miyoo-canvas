import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useBridgeUpdates } from '../board/board-bridge';
import { activeDraftPage, historyFrame, nextPlayback, pruneDeliveredDrafts, resetBoardStyles } from './draft-playback.mjs';
import { stylePageKey, buildHandoff, draftPatch, elementDraft, historyPatch, moveHistory, recordHistory, replaceDraft, sameStylePatch } from './style-handoff-model.mjs';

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
  const displayed = useRef(new Map());
  const owners = useRef(new Map());
  // 刷新验收后，仍有未发送草稿的页面在新文档就绪时按路由重放。键为 画板 id，值为刷新前的文档键。
  const pendingPrunedReplay = useRef(new Map());

  const boardId = board?.id;
  const frame = bridges.get(boardId);
  const key = frame?.documentKey;
  const element = key && selection?.key === key && selection.route === frame.state.route ? selection.element : null;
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
  const currentDraft = activeDraftPage(drafts, boardId, frame);
  const refreshed = Boolean(currentDraft && applied.current.get(stylePageKey(currentDraft)) !== key);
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
    setLocation({ boardId: page.sceneId, route: page.route, selector: target.selector });
  }

  useEffect(() => {
    if (!location || location.boardId !== boardId || !key) return;
    if (location.route !== frame.state.route) {
      setNotice('请先打开修改对应的页面');
      setLocation(null);
      return;
    }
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
    const page = activeDraftPage(saved.current, sceneId, targetFrame);
    if (!page) return;
    const pageKey = stylePageKey(page);
    const documentKey = targetFrame.documentKey;
    if (owners.current.get(pageKey) !== targetFrame.pageOwner) return;
    for (const target of page.elements) {
      if (targetFrame.documentKey !== documentKey || bridges.get(sceneId) !== targetFrame || targetFrame.state.route !== page.route) return;
      const result = await targetFrame.request('applyStyles', {
        selector: target.selector, patch: draftPatch(target), route: page.route,
        ...(targetFrame.resumedRoute && { expected: { route: page.route, tag: target.tag, text: target.text } }),
      });
      if (!result) {
        if (targetFrame.resumedRoute && targetFrame.documentKey === documentKey) targetFrame.returnToEntry();
        throw new Error('当前页面找不到元素：' + target.selector);
      }
      updateSelection(documentKey, result.element, targetFrame);
    }
    applied.current.set(pageKey, documentKey);
  }

  const revision = bridges.version();
  useEffect(() => {
    if (!active) return;
    for (const id of drafts.keys()) {
      const target = bridges.get(id);
      const next = nextPlayback(displayed.current.get(id), id, target, drafts, owners.current);
      if (!next) continue;
      displayed.current.set(id, next.current);
      if (!next.replay) continue;
      const { key, route } = next.current;
      void run(async () => {
        if (target.documentKey !== key || target.state.route !== route) return;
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
    if (!boardId || !key || !frame?.ready) return;
    if (!pendingPrunedReplay.current.has(boardId)) return;
    const previousKey = pendingPrunedReplay.current.get(boardId);
    if (previousKey && key === previousKey) return;
    const page = activeDraftPage(saved.current, boardId, frame);
    // 当前路由没有待重放草稿时保留标记，等用户回到对应页面。
    if (!page?.elements?.length) {
      if (!saved.current.has(boardId)) pendingPrunedReplay.current.delete(boardId);
      return;
    }
    if (applied.current.get(stylePageKey(page)) === key) {
      pendingPrunedReplay.current.delete(boardId);
      return;
    }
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
      const draft = activeDraftPage(saved.current, boardId, frame);
      if (draft && applied.current.get(stylePageKey(draft)) !== key) await replay(boardId, frame);
      if (!wantsInspect || !previous.selector || location) return;
      const found = await frame.request('selectElement', { selector: previous.selector });
      if (found && frame.documentKey === key) setSelection(current =>
        current && current.key !== previous.key ? current : selectionAt(frame, key, found));
    });
  }, [active, boardId, key, frame, location, wantsInspect]);

  function edit(page, target, patch, reset = false, group) {
    return run(async () => {
      const sceneId = page.sceneId;
      const pageKey = stylePageKey(page);
      const before = elementDraft(saved.current, sceneId, target.selector, page.route);
      // 修改单可在详情页还原入口的样式。只允许还原操作触达仍保留原预览的下层。
      const reverting = before && (reset || Object.values(patch).every(value => value === null));
      const targetFrame = reverting
        ? historyFrame(bridges, page, owners.current.get(pageKey), applied.current.get(pageKey))
        : bridges.get(sceneId);
      if (targetFrame?.ready && targetFrame.state.route === page.route) {
        const existingDraft = activeDraftPage(saved.current, sceneId, targetFrame);
        if (existingDraft && applied.current.get(pageKey) !== targetFrame.documentKey) {
          await replay(sceneId, targetFrame);
        }
        const documentKey = targetFrame.documentKey;
        const result = await targetFrame.request('applyStyles', { selector: target.selector, patch, reset, route: page.route });
        if (!result) throw new Error('当前页面找不到元素：' + target.selector);
        owners.current.set(pageKey, targetFrame.pageOwner);
        save(replaceDraft(saved.current, page, result.element, result.changes));
        applied.current.set(pageKey, documentKey);
        updateSelection(documentKey, result.element, targetFrame);
      } else if (reverting) {
        const changes = reset ? [] : before.changes.filter(change => !Object.hasOwn(patch, change.prop));
        save(replaceDraft(saved.current, page, target, changes));
      } else {
        throw new Error('页面桥尚未就绪');
      }
      const after = elementDraft(saved.current, sceneId, target.selector, page.route);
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
      const pageKey = stylePageKey(page);
      const targetFrame = historyFrame(bridges, page, owners.current.get(pageKey), applied.current.get(pageKey));
      const current = elementDraft(saved.current, page.sceneId, target.selector, page.route);
      let changes = value?.changes ?? [];
      let nextTarget = target;
      if (targetFrame) {
        const existingDraft = activeDraftPage(saved.current, page.sceneId, targetFrame);
        if (existingDraft && applied.current.get(pageKey) !== targetFrame.documentKey) {
          await replay(page.sceneId, targetFrame);
        }
        const documentKey = targetFrame.documentKey;
        const result = await targetFrame.request('applyStyles', { selector: target.selector, patch: historyPatch(current, value), route: page.route });
        if (!result) throw new Error('当前页面找不到元素：' + target.selector);
        changes = result.changes;
        nextTarget = result.element;
        applied.current.set(pageKey, documentKey);
        updateSelection(documentKey, result.element, targetFrame);
      }
      save(replaceDraft(saved.current, page, nextTarget, changes, current?.note ?? value?.note));
      saveHistory(next.history);
      await onSyncDraftChange?.({
        page,
        element: nextTarget,
        beforeDraft: current,
        afterDraft: elementDraft(saved.current, page.sceneId, target.selector, page.route),
      });
    });
    return true;
  }

  function clear() {
    return run(async () => {
      const pages = [...saved.current.keys()];
      const results = await Promise.allSettled(pages.map(id => resetBoardStyles(bridges, id)));
      const remainder = new Map(saved.current);
      for (const result of results) {
        if (result.status !== 'fulfilled') continue;
        remainder.delete(result.value);
        displayed.current.delete(result.value);
        for (const page of saved.current.get(result.value).values()) {
          applied.current.delete(stylePageKey(page));
          owners.current.delete(stylePageKey(page));
        }
      }
      save(remainder);
      saveHistory(emptyHistory());
      await onSyncClearDrafts?.();
      if (remainder.size) throw new Error('部分页面未能还原，请重试');
      dismissSelection();
    });
  }

  function note(page, target, value) {
    const current = elementDraft(saved.current, page.sceneId, target.selector, page.route);
    if (current) {
      save(replaceDraft(saved.current, page, current, current.changes, value));
      void onSyncNoteChange?.({ page, element: current, draft: current, note: value });
    }
  }

  // 刷新验收后只保留仍未发送的草稿，其余页面的预览与记录一并清掉。
  function pruneDeliveredForScene(sceneId, unsentDrafts = []) {
    if (!sceneId) return;
    pendingPrunedReplay.current.delete(sceneId);
    if (!saved.current.has(sceneId)) return;
    const result = pruneDeliveredDrafts(saved.current, sceneId, unsentDrafts);
    for (const page of [...result.retained, ...result.dropped]) applied.current.delete(stylePageKey(page));
    for (const page of result.dropped) owners.current.delete(stylePageKey(page));
    if (result.retained.length) {
      pendingPrunedReplay.current.set(sceneId, bridges.get(sceneId)?.documentKey ?? null);
    } else {
      displayed.current.delete(sceneId);
    }
    save(result.drafts);
    const keepStep = step => step.page?.sceneId !== sceneId ||
      (step.after?.changes ?? []).some(change => result.kept(step.page.route, step.target?.selector, change.prop));
    saveHistory({ undo: steps.current.undo.filter(keepStep), redo: steps.current.redo.filter(keepStep) });
  }

  return {
    dismissSelection, inspecting, frame, element, anchorRect, refreshed, reapply,
    selectParent: () => element?.canSelectParent && frame.request('canvas-select-parent'),
    handoff, drafts, locate, edit, note, clear, pruneDeliveredForScene, notice, pending, restore,
    canUndo: history.undo.length > 0, canRedo: history.redo.length > 0,
    selectedPage: key && board ? (currentDraft ?? pageInfo(board, frame)) : null,
  };
}
