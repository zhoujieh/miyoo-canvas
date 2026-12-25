import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { subscribeAllBridgeInspections, useBridgeUpdates } from '../board/board-bridge';
import { historyOrder } from '../canvas/canvas-data';
import { activeDraftPage, clearDeletedStylePreview as clearDeletedStylePreviewOnBridges, collectDraftSnapshots, diffDrafts, historyFrame, hydrateDraftsFromSheet, lookupBoard, nextPlayback, pruneDeliveredDrafts, resetBoardStyles, styleItemDraftKey, unsentDraftMatcher } from './draft-playback.mjs';
import { stylePageKey, buildHandoff, draftPatch, elementDraft, historyPatch, moveHistory, pageDraft, recordHistory, replaceDraft, sameStylePatch } from './style-handoff-model.mjs';
import { createStyleClearCommand, createStyleDeleteItemCommand, createStyleEditCommand, createStyleNoteCommand, pruneDeliveredStyleCommands } from '../history/style-commands.mjs';
import {
  adaptPatchForLiveDom,
  broadcastSharedStylePatch,
  buildSurfaceNodeSelection,
  buildUpdatedPageReplayList,
  computeOfflineSurfaceChanges,
  emptyHistory,
  filterHistoryForNextDrafts,
  mergeRuleMetaIntoChanges,
  pageInfo,
  restoreSurfaceUnitsInChanges,
  revertRemovedPageDrafts,
  runApplyDraftState,
  runReplayOnFrame,
  selectionAt,
  surfacePageInfo,
} from './style-draft-helpers.mjs';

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
  sheetItems,
  sheetLoaded = false,
  boards,
  historyEngine = null,
  sceneScopeId = null,
}) {
  useBridgeUpdates(bridges);
  const engineState = useSyncExternalStore(
    listener => (historyEngine ? historyEngine.subscribe(listener) : () => {}),
    () => (historyEngine ? historyEngine.getState() : null),
    () => (historyEngine ? historyEngine.getState() : null),
  );
  const [selection, setSelection] = useState(null);
  const [location, setLocation] = useState(null);
  const [drafts, setDrafts] = useState(() => new Map());
  const [history, setHistory] = useState(emptyHistory);
  const [pending, setPending] = useState(false);
  const [noteSyncing, setNoteSyncing] = useState(false);
  const [notice, setNotice] = useState('');
  const [sharedCount, setSharedCount] = useState(1);
  const saved = useRef(drafts);
  const steps = useRef(history);
  const applied = useRef(new Map());
  const appliedSig = useRef(new Map());
  const queue = useRef(Promise.resolve());
  const notePromise = useRef(Promise.resolve());
  const jobs = useRef(0);
  const noteJobs = useRef(0);
  const resume = useRef(null);
  const displayed = useRef(new Map());
  const owners = useRef(new Map());
  // 刷新验收后，仍有未发送草稿的页面在新文档就绪时按路由重放。键为 画板 id，值为刷新前的文档键。
  const pendingPrunedReplay = useRef(new Map());
  // 记录因「刷新当前页并验收」而主动抑制预览的已交付样式条目，防止同会话内 SSE 更新将其重新叠加回待验页。
  const suppressedForAcceptance = useRef(new Map());
  const latestSheet = useRef({ sheetItems, sheetLoaded, boards });
  latestSheet.current = { sheetItems, sheetLoaded, boards };

  const boardId = board?.id;
  const bridgeFrame = bridges.get(boardId);
  const key = bridgeFrame?.documentKey;
  const isSurfaceSelection = Boolean(selection?.isSurfaceNode && selection.boardId === boardId);
  const frame = bridgeFrame ?? (isSurfaceSelection ? { documentKey: selection.key, ready: false, state: { route: selection.route, scrollX: 0, scrollY: 0 } } : bridgeFrame);
  const element = isSurfaceSelection
    ? selection.element
    : (key && selection?.key === key && selection.route === bridgeFrame.state.route ? selection.element : null);
  const anchor = mode === 'edit' && (element || !key && selection?.boardId === boardId) ? selection : null;
  const scrollX = bridgeFrame?.state?.scrollX ?? anchor?.scrollX ?? 0;
  const scrollY = bridgeFrame?.state?.scrollY ?? anchor?.scrollY ?? 0;
  const anchorRect = useMemo(() => {
    const rect = anchor?.element?.rect;
    if (!rect || ![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite)) return null;
    return { ...rect, x: rect.x + anchor.scrollX - scrollX, y: rect.y + anchor.scrollY - scrollY };
  }, [anchor, scrollX, scrollY]);
  const hasOfflineUiTree = Boolean(board?.source?.uiTree && (board.source.kind === 'native-app' || board.source.kind === 'miniapp'));
  const wantsInspect = active && mode === 'edit' && Boolean(key || hasOfflineUiTree);
  const inspecting = wantsInspect;
  const currentDraft = activeDraftPage(drafts, boardId, bridgeFrame);
  const refreshed = isSurfaceSelection
    ? false
    : Boolean(currentDraft && applied.current.get(stylePageKey(currentDraft)) !== key);
  const surfacePage = isSurfaceSelection && board
    ? (pageDraft(drafts, board.id, selection.route || '/') ?? surfacePageInfo(board, selection))
    : null;
  const selectedNodeId = isSurfaceSelection ? (selection.element?.nodeId ?? null) : null;
  const handoff = useMemo(() => buildHandoff(drafts), [drafts]);

  function save(next) {
    saved.current = next;
    setDrafts(next);
  }

  function saveHistory(next) {
    steps.current = next;
    setHistory(next);
  }

  function run(operation, { preserveNotice = false } = {}) {
    jobs.current += 1;
    setPending(true);
    const result = queue.current.then(async () => {
      if (!preserveNotice) setNotice('');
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
    setSharedCount(1);
    if (resume.current) resume.current.selector = undefined;
    if (bridgeFrame?.ready) void bridgeFrame.request(BRIDGE_COMMANDS.CLEAR_SELECTION).catch(error => setNotice(error.message));
  }

  function dismissSelection() {
    if (!anchor?.element && !element && !location) return false;
    clearSelection();
    return true;
  }

  useLayoutEffect(() => {
    setSelection(previous => previous?.boardId === boardId ? previous : null);
    setLocation(previous => previous?.boardId === boardId ? previous : null);
    setSharedCount(1);
  }, [boardId]);

  useEffect(() => {
    setSharedCount(1);
  }, [boardId, key, element?.selector]);

  const shortcuts = useRef(null);
  shortcuts.current = { onPick, mode, active };
  useEffect(() => {
    if (!active) return;
    return subscribeAllBridgeInspections(bridges, (targetBoardId, targetFrame, message) => {
      if (message.type !== BRIDGE_PAGE_TYPES.INSPECT_SELECT) return;
      if (!shortcuts.current.active) return;
      const enterEdit = message.enterEdit === true;
      if (shortcuts.current.mode !== 'edit' && !enterEdit) return;
      const targetKey = targetFrame.documentKey;
      if (!targetKey) return;
      setLocation(null);
      const targetBoard = lookupBoard(latestSheet.current.boards, targetBoardId) ?? (board?.id === targetBoardId ? board : null);
      setSelection(selectionAt(targetFrame, targetKey, message.element, targetBoardId, targetBoard));
      if (message.element) shortcuts.current.onPick({ boardId: targetBoardId, enterEdit });
    });
  }, [active, bridges]);

  function selectSurfaceNode(targetBoard, payload, { enterEdit = true } = {}) {
    if (!targetBoard?.id || !payload) return null;
    const next = buildSurfaceNodeSelection(targetBoard, payload);
    if (!next) return null;
    setLocation(null);
    setSelection(next);
    shortcuts.current.onPick?.({ boardId: targetBoard.id, enterEdit });
    return next;
  }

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
    let alive = true;
    void frame.request(BRIDGE_COMMANDS.SELECT_ELEMENT, { selector: location.selector }).then(found => {
      if (!alive) return;
      setSelection(found ? selectionAt(frame, key, found, boardId, board) : null);
      if (found && wantsInspect) shortcuts.current.onPick();
      if (!found) setNotice('当前页面找不到该元素');
    }).catch(error => { if (alive) setNotice(error.message); });
    return () => { alive = false; };
  }, [location, boardId, frame, key, wantsInspect]);

  function updateSelection(documentKey, target, targetFrame) {
    setSelection(previous => {
      if (previous?.key !== documentKey || previous.element?.selector !== target.selector) return previous;
      const resolvedBoardId = targetFrame === frame ? boardId : previous.boardId;
      const resolvedBoard = lookupBoard(latestSheet.current.boards, resolvedBoardId) ?? (board?.id === resolvedBoardId ? board : null);
      return selectionAt(targetFrame, documentKey, target, resolvedBoardId, resolvedBoard);
    });
  }

  function replay(sceneId, targetFrame) {
    return runReplayOnFrame({
      sceneId,
      targetFrame,
      savedRef: saved,
      bridges,
      boards: latestSheet.current.boards,
      ownersRef: owners,
      appliedRef: applied,
      appliedSigRef: appliedSig,
      activeDraftPage,
      draftPatch,
      onUpdateSelection: updateSelection,
    });
  }

  const revision = bridges.version();
  useEffect(() => {
    if (!active) return;
    for (const id of drafts.keys()) {
      const target = bridges.get(id);
      const next = nextPlayback(displayed.current.get(id), id, target, drafts, owners.current, applied.current);
      if (!next) continue;
      displayed.current.set(id, next.current);
      if (!next.replay) continue;
      const { key: docKey, route } = next.current;
      void run(async () => {
        if (target.documentKey !== docKey || target.state.route !== route) return;
        await replay(id, target);
      }, { preserveNotice: true });
    }
  }, [active, bridges, revision, drafts]);

  useEffect(() => {
    if (!sheetLoaded || pending || noteSyncing) return;
    const initialNext = hydrateDraftsFromSheet(sheetItems, boards, suppressedForAcceptance.current);
    const initialDiff = diffDrafts(saved.current, initialNext);
    if (!initialDiff.changed) return;
    void run(async () => {
      if (noteJobs.current > 0) return;
      const current = latestSheet.current;
      const nextDrafts = hydrateDraftsFromSheet(current.sheetItems, current.boards, suppressedForAcceptance.current);
      const diff = diffDrafts(saved.current, nextDrafts);
      if (!diff.changed) return;

      await revertRemovedPageDrafts({
        removedByPage: diff.removedByPage,
        bridges,
        boards,
        appliedRef: applied,
        appliedSigRef: appliedSig,
        ownersRef: owners,
        displayedRef: displayed,
        nextDrafts,
        onUpdateSelection: updateSelection,
      });

      const previousDrafts = saved.current;
      save(nextDrafts);
      saveHistory(filterHistoryForNextDrafts(steps.current, previousDrafts, nextDrafts));
      if (historyEngine) {
        pruneDeliveredStyleCommands(historyEngine, {
          isStillPending: (sceneId, route, selector, prop) => {
            const el = elementDraft(nextDrafts, sceneId, selector, route);
            if (!el) return false;
            return prop ? Boolean(el.changes?.some(entry => entry.prop === prop)) : Boolean(el.changes?.length);
          },
        });
      }

      for (const { sceneId, target } of buildUpdatedPageReplayList(diff.updatedPages, bridges, applied, owners)) {
        await replay(sceneId, target);
        displayed.current.set(sceneId, { frame: target, key: target.documentKey, route: target.state.route, owner: target.pageOwner });
      }
    }, { preserveNotice: true });
  }, [sheetItems, sheetLoaded, boards, bridges, pending, noteSyncing]);

  function reapply() {
    return run(async () => {
      await replay(boardId, frame);
    });
  }

  useLayoutEffect(() => {
    if (!active && key && !resume.current) {
      resume.current = { boardId, key, route: frame.state.route, selector: element?.selector };
    }
    if (active && !bridgeFrame && !selection?.isSurfaceNode && selection?.element && selection.boardId === boardId && !resume.current) {
      resume.current = { boardId, key: selection.key, route: selection.route, selector: selection.element.selector };
    }
  }, [active, boardId, key, bridgeFrame, element, selection]);

  useEffect(() => {
    if (!boardId || !key || !frame?.ready) return;
    if (!pendingPrunedReplay.current.has(boardId)) return;
    const previousKey = pendingPrunedReplay.current.get(boardId);
    if (previousKey && key === previousKey) return;
    const page = activeDraftPage(saved.current, boardId, frame);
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
      const found = await frame.request(BRIDGE_COMMANDS.SELECT_ELEMENT, { selector: previous.selector });
      if (found && frame.documentKey === key) setSelection(current =>
        current && current.key !== previous.key ? current : selectionAt(frame, key, found, boardId, board));
    });
  }, [active, boardId, key, frame, location, wantsInspect]);

  function edit(page, target, patch, reset = false, group) {
    return run(async () => {
      const sceneId = page.sceneId;
      const pageKey = stylePageKey(page);
      const before = elementDraft(saved.current, sceneId, target.selector, page.route);
      const reverting = before && (reset || Object.values(patch).every(value => value === null));
      const targetFrame = reverting
        ? historyFrame(bridges, page, owners.current.get(pageKey), applied.current.get(pageKey))
        : bridges.get(sceneId);
      let sharedMeta = null;
      if (targetFrame?.ready && targetFrame.state.route === page.route) {
        const existingDraft = activeDraftPage(saved.current, sceneId, targetFrame);
        if (existingDraft && applied.current.get(pageKey) !== targetFrame.documentKey) {
          await replay(sceneId, targetFrame);
        }
        const documentKey = targetFrame.documentKey;
        const firstProp = Object.keys(patch)[0];
        const sharedInfo = firstProp && !reset && !reverting
          ? await targetFrame.request(BRIDGE_COMMANDS.RESOLVE_SHARED_STYLE, { selector: target.selector, prop: firstProp }).catch(() => null)
          : null;
        const isShared = sharedInfo && (sharedInfo.mode === 'rule' || sharedInfo.mode === 'fallback');
        const targetBoard = lookupBoard(boards, sceneId) ?? (board?.id === sceneId ? board : null);
        const livePatch = adaptPatchForLiveDom(patch, targetBoard);
        const result = await targetFrame.request(BRIDGE_COMMANDS.APPLY_STYLES, {
          selector: target.selector,
          patch: livePatch,
          reset,
          route: page.route,
          ...(isShared ? {
            ruleSelector: sharedInfo.ruleSelector,
            fallbackSignature: sharedInfo.fallbackSignature,
            highlightShared: true,
          } : { highlightShared: false }),
        });
        if (!result) throw new Error('当前页面找不到元素：' + target.selector);
        if (isShared) {
          const broadcast = await broadcastSharedStylePatch({
            bridges,
            boards,
            originSceneId: sceneId,
            serviceId: page.serviceId,
            selector: target.selector,
            patch: livePatch,
            reset,
            ruleSelector: sharedInfo.ruleSelector,
            fallbackSignature: sharedInfo.fallbackSignature,
            collectScenes: true,
          });
          setSharedCount(result.affectedCount ?? sharedInfo.count ?? 1);
          sharedMeta = {
            scopeMode: sharedInfo.mode,
            ruleSelector: sharedInfo.ruleSelector,
            fallbackSignature: sharedInfo.fallbackSignature,
            serviceId: page.serviceId,
            affectedCount: (result.affectedCount ?? sharedInfo.count ?? 1) + broadcast.addedCount,
            affectedScenes: broadcast.affectedScenes,
          };
        } else {
          setSharedCount(1);
        }
        const restoredChanges = restoreSurfaceUnitsInChanges(result.changes ?? [], patch, before?.changes ?? [], targetBoard);
        const nextChanges = mergeRuleMetaIntoChanges(restoredChanges, before?.changes ?? [], new Set(Object.keys(patch)), sharedInfo);
        owners.current.set(pageKey, targetFrame.pageOwner);
        save(replaceDraft(saved.current, page, result.element ?? target, nextChanges));
        applied.current.set(pageKey, documentKey);
        appliedSig.current.delete(pageKey);
        if (result.element) updateSelection(documentKey, result.element, targetFrame);
      } else if (page?.isSurfaceNode || target?.isSurfaceNode) {
        const nextChanges = computeOfflineSurfaceChanges(before?.changes ?? [], target, patch, reset);
        setSharedCount(1);
        save(replaceDraft(saved.current, page, target, nextChanges));
        appliedSig.current.delete(pageKey);
      } else if (reverting) {
        const changes = reset ? [] : before.changes.filter(change => !Object.hasOwn(patch, change.prop));
        save(replaceDraft(saved.current, page, target, changes));
        appliedSig.current.delete(pageKey);
      } else {
        throw new Error('页面桥尚未就绪');
      }
      for (const prop of Object.keys(patch)) {
        suppressedForAcceptance.current.delete(styleItemDraftKey({ sceneId, route: page.route, selector: target.selector, prop }));
      }
      if (reset) {
        for (const change of before?.changes ?? []) {
          suppressedForAcceptance.current.delete(styleItemDraftKey({ sceneId, route: page.route, selector: target.selector, prop: change.prop }));
        }
      }
      const after = elementDraft(saved.current, sceneId, target.selector, page.route);
      if (!sameStylePatch(before, after)) {
        if (historyEngine) {
          const propsKey = Object.keys(patch).sort().join(',');
          const coalesceKey = group || (propsKey ? `style:${sceneId}:${page.route || '/'}:${target.selector}:${propsKey}` : null);
          historyEngine.push(createStyleEditCommand({
            page, target, before, after, sharedMeta, sceneScopeId, coalesceKey,
            applyStep: stepArgs => run(() => applyDraftState(stepArgs)).then(ok => ({ ok })),
            getCurrentDraft: (sid, sel, rt) => elementDraft(saved.current, sid, sel, rt),
          }));
        } else {
          saveHistory(recordHistory(steps.current, { page, target, before, after, group, sharedMeta, order: historyOrder() }));
        }
      }
      await onSyncDraftChange?.({ page, element: target, beforeDraft: before, afterDraft: after, sharedMeta });
    });
  }

  function applyDraftState({ page, target, value, sharedMeta }) {
    return runApplyDraftState({
      page, target, value, sharedMeta,
      bridges, boards, savedRef: saved, ownersRef: owners, appliedRef: applied, appliedSigRef: appliedSig,
      activeDraftPage, historyFrame, historyPatch, replaceDraft, save, replay, setSharedCount,
      onUpdateSelection: updateSelection, onSyncDraftChange,
    });
  }

  function restore(redo = false) {
    if (historyEngine) {
      void historyEngine.restore(Boolean(redo));
      return true;
    }
    if (!jobs.current && !moveHistory(steps.current, redo)) return false;
    void run(async () => {
      const next = moveHistory(steps.current, redo, historyOrder());
      if (!next) return;
      const { page, target, before, after, sharedMeta } = next.action;
      await applyDraftState({ page, target, value: redo ? after : before, sharedMeta });
      saveHistory(next.history);
    });
    return true;
  }

  async function applyNoteDirect({ page, target, note: value }) {
    const current = elementDraft(saved.current, page.sceneId, target.selector, page.route);
    if (!current) return { ok: false, conflict: true };
    save(replaceDraft(saved.current, page, current, current.changes, value));
    if (onSyncNoteChange) {
      noteJobs.current += 1;
      setNoteSyncing(true);
      const task = notePromise.current.then(() =>
        Promise.resolve(onSyncNoteChange({ page, element: current, draft: current, note: value }))
      ).finally(() => {
        noteJobs.current -= 1;
        if (!noteJobs.current) setNoteSyncing(false);
      });
      notePromise.current = task.catch(() => {});
      await task.catch(() => {});
    }
    return { ok: true };
  }

  async function clearInternal({ recordHistoryStep = true } = {}) {
    const snapshots = recordHistoryStep && historyEngine ? collectDraftSnapshots(saved.current) : [];
    const results = await Promise.allSettled([...saved.current.keys()].map(id => resetBoardStyles(bridges, id)));
    const remainder = new Map(saved.current);
    for (const result of results) {
      if (result.status !== 'fulfilled') continue;
      remainder.delete(result.value);
      displayed.current.delete(result.value);
      for (const page of saved.current.get(result.value).values()) {
        const pageKey = stylePageKey(page);
        applied.current.delete(pageKey);
        appliedSig.current.delete(pageKey);
        owners.current.delete(pageKey);
      }
    }
    save(remainder);
    saveHistory(emptyHistory());
    await onSyncClearDrafts?.();
    if (remainder.size) throw new Error('部分页面未能还原，请重试');
    dismissSelection();
    if (recordHistoryStep && historyEngine && snapshots.length) {
      historyEngine.push(createStyleClearCommand({
        snapshots,
        sceneScopeId,
        restoreSnapshots: items => run(async () => {
          for (const entry of items) {
            await applyDraftState({ page: entry.page, target: entry.target, value: entry.draft, sharedMeta: null });
          }
        }).then(ok => ({ ok })),
        clearAll: () => run(() => clearInternal({ recordHistoryStep: false })).then(ok => ({ ok })),
      }));
    }
  }

  function clear() {
    return run(() => clearInternal({ recordHistoryStep: true }));
  }

  function note(page, target, value) {
    const current = elementDraft(saved.current, page.sceneId, target.selector, page.route);
    if (current) {
      const beforeNote = current.note ?? '';
      if (historyEngine && beforeNote !== (value ?? '')) {
        historyEngine.push(createStyleNoteCommand({
          page, target, beforeNote, afterNote: value ?? '', sceneScopeId,
          coalesceKey: `style-note:${page.sceneId}:${page.route || '/'}:${target.selector}`,
          applyNote: applyNoteDirect,
          getCurrentDraft: (sid, sel, rt) => elementDraft(saved.current, sid, sel, rt),
        }));
      }
      void applyNoteDirect({ page, target, note: value });
    }
  }

  function recordDeleteStyleItem(item) {
    if (!historyEngine || !item || item.kind !== 'style') return;
    const route = item.route || '/';
    const page = saved.current.get(item.sceneId)?.get(route) ?? { sceneId: item.sceneId, route, serviceId: item.serviceId ?? null };
    const beforeDraft = elementDraft(saved.current, item.sceneId, item.selector, route);
    if (!beforeDraft) return;
    const afterChanges = (beforeDraft.changes ?? []).filter(c => c.prop !== item.prop);
    const afterDraft = afterChanges.length ? { ...beforeDraft, changes: afterChanges } : null;
    const sharedMeta = (item.ruleSelector || item.fallbackSignature)
      ? { ruleSelector: item.ruleSelector, fallbackSignature: item.fallbackSignature, serviceId: item.serviceId ?? null }
      : null;
    historyEngine.push(createStyleDeleteItemCommand({
      page, target: beforeDraft, removedProp: item.prop, beforeDraft, afterDraft, sharedMeta, sceneScopeId,
      applyStep: stepArgs => run(() => applyDraftState(stepArgs)).then(ok => ({ ok })),
      getCurrentDraft: (sid, sel, rt) => elementDraft(saved.current, sid, sel, rt),
    }));
  }

  function pruneDeliveredForScene(sceneId, unsentDrafts = [], { preserveDeleteHistory = false } = {}) {
    if (!sceneId) return;
    pendingPrunedReplay.current.delete(sceneId);
    const kept = unsentDraftMatcher(sceneId, unsentDrafts);
    for (const item of latestSheet.current.sheetItems ?? []) {
      if (item.kind !== 'style' || item.sceneId !== sceneId) continue;
      if (!kept(item.route || '/', item.selector, item.prop)) {
        suppressedForAcceptance.current.set(styleItemDraftKey(item), { status: item.status, revision: item.revision ?? 1 });
      }
    }
    if (historyEngine) {
      pruneDeliveredStyleCommands(historyEngine, {
        sceneId,
        preserveDeleteHistory,
        isStillPending: (_sid, route, selector, prop) => kept(route, selector, prop),
      });
    }
    if (!saved.current.has(sceneId)) return;
    const result = pruneDeliveredDrafts(saved.current, sceneId, unsentDrafts);
    for (const page of [...result.retained, ...result.dropped]) {
      const pageKey = stylePageKey(page);
      applied.current.delete(pageKey);
      appliedSig.current.delete(pageKey);
    }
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

  const clearDeletedStylePreview = item => clearDeletedStylePreviewOnBridges({ bridges, boards, item });

  return {
    dismissSelection, inspecting, frame, element, anchorRect, refreshed, reapply, sharedCount,
    selectedNodeId, selectSurfaceNode,
    selectParent: () => element?.canSelectParent && bridgeFrame?.request?.(BRIDGE_COMMANDS.CANVAS_SELECT_PARENT),
    handoff, drafts, locate, edit, note, clear, recordDeleteStyleItem, clearDeletedStylePreview, pruneDeliveredForScene, notice,
    pending: engineState ? (pending || engineState.pending) : pending,
    restore,
    flush: () => Promise.all([queue.current.catch(() => {}), notePromise.current.catch(() => {})]),
    canUndo: engineState ? engineState.canUndo : history.undo.length > 0,
    canRedo: engineState ? engineState.canRedo : history.redo.length > 0,
    undoOrder: history.undo.at(-1)?.order, redoOrder: history.redo.at(-1)?.undone,
    selectedPage: key && board ? (currentDraft ?? pageInfo(board, bridgeFrame)) : surfacePage,
  };
}
