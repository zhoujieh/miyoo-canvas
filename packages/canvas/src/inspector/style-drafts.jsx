import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { subscribeAllBridgeInspections, useBridgeUpdates } from '../board/board-bridge';
import { historyOrder } from '../canvas/canvas-data';
import { activeDraftPage, clearDeletedStylePreview as clearDeletedStylePreviewOnBridges, collectDraftSnapshots, diffDrafts, historyFrame, hydrateDraftsFromSheet, listBoards, lookupBoard, mountedFrames, nextPlayback, pruneDeliveredDrafts, resetBoardStyles, styleItemDraftKey, unsentDraftMatcher } from './draft-playback.mjs';
import { stylePageKey, buildHandoff, draftPatch, elementDraft, historyPatch, moveHistory, recordHistory, replaceDraft, sameStylePatch } from './style-handoff-model.mjs';
import { createStyleClearCommand, createStyleDeleteItemCommand, createStyleEditCommand, createStyleNoteCommand, pruneDeliveredStyleCommands } from '../history/style-commands.mjs';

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
    if (frame?.ready) void frame.request(BRIDGE_COMMANDS.CLEAR_SELECTION).catch(error => setNotice(error.message));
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
  function selectionAt(targetFrame, targetKey, targetElement, targetBoardId = boardId) {
    return {
      boardId: targetBoardId,
      key: targetKey,
      element: targetElement,
      route: targetFrame.state?.route,
      scrollX: targetFrame.state?.scrollX ?? 0,
      scrollY: targetFrame.state?.scrollY ?? 0,
    };
  }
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
      setSelection(selectionAt(targetFrame, targetKey, message.element, targetBoardId));
      if (message.element) shortcuts.current.onPick({ boardId: targetBoardId, enterEdit });
    });
  }, [active, bridges]);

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
    void frame.request(BRIDGE_COMMANDS.SELECT_ELEMENT, { selector: location.selector }).then(found => {
      if (!active) return;
      setSelection(found ? selectionAt(frame, key, found) : null);
      if (found && wantsInspect) shortcuts.current.onPick();
      if (!found) setNotice('当前页面找不到该元素');
    }).catch(error => { if (active) setNotice(error.message); });
    return () => { active = false; };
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
    const existingOwner = owners.current.get(pageKey);
    if (existingOwner && existingOwner !== targetFrame.pageOwner) return;
    const signature = JSON.stringify((page.elements ?? []).map(target => [target.selector, draftPatch(target)]));
    if (applied.current.get(pageKey) === documentKey && appliedSig.current.get(pageKey) === signature) return;
    for (const target of page.elements) {
      if (targetFrame.documentKey !== documentKey || bridges.get(sceneId) !== targetFrame || targetFrame.state.route !== page.route) return;
      const groups = new Map();
      for (const change of target.changes ?? []) {
        const key = `${change.ruleSelector ?? ''}\0${change.fallbackSignature ?? ''}`;
        if (!groups.has(key)) groups.set(key, { ruleSelector: change.ruleSelector, fallbackSignature: change.fallbackSignature, patch: {} });
        groups.get(key).patch[change.prop] = change.value;
      }
      if (!groups.size) groups.set('', { patch: draftPatch(target) });
      for (const group of groups.values()) {
        const result = await targetFrame.request(BRIDGE_COMMANDS.APPLY_STYLES, {
          selector: target.selector,
          patch: group.patch,
          route: page.route,
          ...(group.ruleSelector ? { ruleSelector: group.ruleSelector } : {}),
          ...(group.fallbackSignature ? { fallbackSignature: group.fallbackSignature } : {}),
          ...(targetFrame.resumedRoute && !group.ruleSelector && !group.fallbackSignature && { expected: { route: page.route, tag: target.tag, text: target.text } }),
        });
        if (!result) {
          if (targetFrame.resumedRoute && targetFrame.documentKey === documentKey) targetFrame.returnToEntry();
          throw new Error('当前页面找不到元素：' + target.selector);
        }
        if (result.element) updateSelection(documentKey, result.element, targetFrame);
      }
    }
    if (!existingOwner) owners.current.set(pageKey, targetFrame.pageOwner);
    applied.current.set(pageKey, documentKey);
    appliedSig.current.set(pageKey, signature);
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
      const { key, route } = next.current;
      void run(async () => {
        if (target.documentKey !== key || target.state.route !== route) return;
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

      for (const { page, pageKey, removedSelectors, removedGroups, pageRemoved } of diff.removedByPage) {
        const appliedKey = applied.current.get(pageKey);
        if (appliedKey) {
          const groups = removedGroups?.length
            ? removedGroups
            : [...removedSelectors].map(([selector, props]) => ({ selector, props, ruleSelector: null, fallbackSignature: null }));
          for (const frame of mountedFrames(bridges, page.sceneId)) {
            if (frame.state?.route !== page.route || frame.documentKey !== appliedKey) continue;
            for (const group of groups) {
              const patch = Object.fromEntries(group.props.map(prop => [prop, null]));
              const isShared = Boolean(group.ruleSelector || group.fallbackSignature);
              const result = await frame.request(BRIDGE_COMMANDS.APPLY_STYLES, {
                selector: group.selector,
                patch,
                route: page.route,
                ...(group.ruleSelector ? { ruleSelector: group.ruleSelector } : {}),
                ...(group.fallbackSignature ? { fallbackSignature: group.fallbackSignature } : {}),
              }).catch(() => null);
              if (result?.element) updateSelection(frame.documentKey, result.element, frame);
              if (isShared) {
                for (const [bId, bFrame] of bridges.entries()) {
                  if (bId === page.sceneId || !bFrame?.ready) continue;
                  const bBoard = lookupBoard(boards, bId);
                  if ((bBoard?.source?.service ?? null) !== (page.serviceId ?? null)) continue;
                  await bFrame.request(BRIDGE_COMMANDS.APPLY_STYLES, {
                    selector: group.selector,
                    patch,
                    route: bFrame.state.route,
                    ...(group.ruleSelector ? { ruleSelector: group.ruleSelector } : {}),
                    ...(group.fallbackSignature ? { fallbackSignature: group.fallbackSignature } : {}),
                    highlightShared: false,
                  }).catch(() => null);
                }
              }
            }
          }
          appliedSig.current.delete(pageKey);
        }
        if (pageRemoved) {
          applied.current.delete(pageKey);
          appliedSig.current.delete(pageKey);
          owners.current.delete(pageKey);
          if (!nextDrafts.has(page.sceneId)) displayed.current.delete(page.sceneId);
        }
      }

      const previousDrafts = saved.current;
      save(nextDrafts);
      const keepStep = step => {
        const prevEl = elementDraft(previousDrafts, step.page?.sceneId, step.target?.selector, step.page?.route);
        const nextEl = elementDraft(nextDrafts, step.page?.sceneId, step.target?.selector, step.page?.route);
        if (!prevEl && !nextEl) return true;
        const targetChanges = step.after?.changes?.length ? step.after.changes : (step.before?.changes ?? []);
        return targetChanges.some(change => nextEl?.changes?.some(entry => entry.prop === change.prop));
      };
      saveHistory({ undo: steps.current.undo.filter(keepStep), redo: steps.current.redo.filter(keepStep) });
      if (historyEngine) {
        pruneDeliveredStyleCommands(historyEngine, {
          isStillPending: (sceneId, route, selector, prop) => {
            const el = elementDraft(nextDrafts, sceneId, selector, route);
            if (!el) return false;
            return prop ? Boolean(el.changes?.some(entry => entry.prop === prop)) : Boolean(el.changes?.length);
          },
        });
      }

      for (const pageKey of diff.updatedPages) {
        const [sceneId, route] = JSON.parse(pageKey);
        const target = bridges.get(sceneId);
        if (!target?.ready || target.state?.route !== route) continue;
        const alreadyApplied = applied.current.get(pageKey) === target.documentKey;
        const unowned = !owners.current.has(pageKey) && !applied.current.has(pageKey);
        if (alreadyApplied || unowned) {
          await replay(sceneId, target);
          displayed.current.set(sceneId, { frame: target, key: target.documentKey, route: target.state.route, owner: target.pageOwner });
        }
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
      const found = await frame.request(BRIDGE_COMMANDS.SELECT_ELEMENT, { selector: previous.selector });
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
        const result = await targetFrame.request(BRIDGE_COMMANDS.APPLY_STYLES, {
          selector: target.selector,
          patch,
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
          let totalCount = result.affectedCount ?? sharedInfo.count ?? 1;
          const affectedScenes = [sceneId];
          const openedZeroBoards = new Set();
          for (const [bId, bFrame] of bridges.entries()) {
            if (bId === sceneId || !bFrame?.ready) continue;
            const bBoard = lookupBoard(boards, bId);
            if ((bBoard?.source?.service ?? null) !== page.serviceId) continue;
            const bRes = await bFrame.request(BRIDGE_COMMANDS.APPLY_STYLES, {
              selector: target.selector,
              patch,
              reset,
              route: bFrame.state.route,
              ruleSelector: sharedInfo.ruleSelector,
              fallbackSignature: sharedInfo.fallbackSignature,
              highlightShared: false,
            }).catch(() => null);
            if (bRes?.affectedCount > 0) {
              totalCount += bRes.affectedCount;
              affectedScenes.push(bId);
            } else {
              openedZeroBoards.add(bId);
            }
          }
          // Include unopened same-service boards for delayed playback & Agent refresh
          for (const b of listBoards(boards)) {
            if (!affectedScenes.includes(b.id) && !openedZeroBoards.has(b.id) && (b.source?.service ?? null) === page.serviceId) {
              affectedScenes.push(b.id);
            }
          }
          setSharedCount(result.affectedCount ?? sharedInfo.count ?? 1);
          sharedMeta = {
            scopeMode: sharedInfo.mode,
            ruleSelector: sharedInfo.ruleSelector,
            fallbackSignature: sharedInfo.fallbackSignature,
            serviceId: page.serviceId,
            affectedCount: totalCount,
            affectedScenes,
          };
        } else {
          setSharedCount(1);
        }
        const editedProps = new Set(Object.keys(patch));
        const priorByProp = new Map((before?.changes ?? []).map(change => [change.prop, change]));
        const nextChanges = (result.changes ?? []).map(change => {
          if (editedProps.has(change.prop)) {
            return isShared ? {
              ...change,
              ...(sharedInfo.ruleSelector ? { ruleSelector: sharedInfo.ruleSelector } : {}),
              ...(sharedInfo.fallbackSignature ? { fallbackSignature: sharedInfo.fallbackSignature } : {}),
            } : change;
          }
          const prior = priorByProp.get(change.prop);
          return prior ? {
            ...change,
            ...(prior.ruleSelector ? { ruleSelector: prior.ruleSelector } : {}),
            ...(prior.fallbackSignature ? { fallbackSignature: prior.fallbackSignature } : {}),
          } : change;
        });
        owners.current.set(pageKey, targetFrame.pageOwner);
        save(replaceDraft(saved.current, page, result.element ?? target, nextChanges));
        applied.current.set(pageKey, documentKey);
        appliedSig.current.delete(pageKey);
        if (result.element) updateSelection(documentKey, result.element, targetFrame);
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
            page,
            target,
            before,
            after,
            sharedMeta,
            sceneScopeId,
            coalesceKey,
            applyStep: stepArgs => run(() => applyDraftState(stepArgs)).then(ok => ({ ok })),
            getCurrentDraft: (sid, sel, rt) => elementDraft(saved.current, sid, sel, rt),
          }));
        } else {
          saveHistory(recordHistory(steps.current, { page, target, before, after, group, sharedMeta, order: historyOrder() }));
        }
      }
      await onSyncDraftChange?.({
        page,
        element: target,
        beforeDraft: before,
        afterDraft: after,
        sharedMeta,
      });
    });
  }

  async function applyDraftState({ page, target, value, sharedMeta }) {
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
      const patch = historyPatch(current, value);
      const result = await targetFrame.request(BRIDGE_COMMANDS.APPLY_STYLES, {
        selector: target.selector,
        patch,
        route: page.route,
        ...(sharedMeta ? {
          ruleSelector: sharedMeta.ruleSelector,
          fallbackSignature: sharedMeta.fallbackSignature,
          highlightShared: (value?.changes ?? []).length > 0,
        } : {}),
      });
      if (!result) throw new Error('当前页面找不到元素：' + target.selector);
      if (sharedMeta) {
        for (const [bId, bFrame] of bridges.entries()) {
          if (bId === page.sceneId || !bFrame?.ready) continue;
          const bBoard = lookupBoard(boards, bId);
          if ((bBoard?.source?.service ?? null) !== sharedMeta.serviceId) continue;
          await bFrame.request(BRIDGE_COMMANDS.APPLY_STYLES, {
            selector: target.selector,
            patch,
            route: bFrame.state.route,
            ruleSelector: sharedMeta.ruleSelector,
            fallbackSignature: sharedMeta.fallbackSignature,
            highlightShared: false,
          }).catch(() => null);
        }
      }
      const valueByProp = new Map((value?.changes ?? []).map(change => [change.prop, change]));
      changes = (result.changes ?? changes).map(change => {
        const prev = valueByProp.get(change.prop);
        const ruleSelector = prev?.ruleSelector ?? sharedMeta?.ruleSelector;
        const fallbackSignature = prev?.fallbackSignature ?? sharedMeta?.fallbackSignature;
        return {
          ...change,
          ...(ruleSelector ? { ruleSelector } : {}),
          ...(fallbackSignature ? { fallbackSignature } : {}),
        };
      });
      setSharedCount(changes.length && sharedMeta ? (result.affectedCount ?? 1) : 1);
      nextTarget = result.element ?? target;
      applied.current.set(pageKey, documentKey);
      appliedSig.current.delete(pageKey);
      if (result.element) updateSelection(documentKey, result.element, targetFrame);
    }
    save(replaceDraft(saved.current, page, nextTarget, changes, value?.note ?? current?.note));
    await onSyncDraftChange?.({
      page,
      element: nextTarget,
      beforeDraft: current,
      afterDraft: elementDraft(saved.current, page.sceneId, target.selector, page.route),
      sharedMeta,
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
    const pages = [...saved.current.keys()];
    const results = await Promise.allSettled(pages.map(id => resetBoardStyles(bridges, id)));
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
          page,
          target,
          beforeNote,
          afterNote: value ?? '',
          sceneScopeId,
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
    const pageMap = saved.current.get(item.sceneId);
    const page = pageMap?.get(route) ?? { sceneId: item.sceneId, route, serviceId: item.serviceId ?? null };
    const beforeDraft = elementDraft(saved.current, item.sceneId, item.selector, route);
    if (!beforeDraft) return;
    const afterChanges = (beforeDraft.changes ?? []).filter(c => c.prop !== item.prop);
    const afterDraft = afterChanges.length ? { ...beforeDraft, changes: afterChanges } : null;
    const sharedMeta = (item.ruleSelector || item.fallbackSignature)
      ? { ruleSelector: item.ruleSelector, fallbackSignature: item.fallbackSignature, serviceId: item.serviceId ?? null }
      : null;
    historyEngine.push(createStyleDeleteItemCommand({
      page,
      target: beforeDraft,
      removedProp: item.prop,
      beforeDraft,
      afterDraft,
      sharedMeta,
      sceneScopeId,
      applyStep: stepArgs => run(() => applyDraftState(stepArgs)).then(ok => ({ ok })),
      getCurrentDraft: (sid, sel, rt) => elementDraft(saved.current, sid, sel, rt),
    }));
  }

  // 刷新验收后只保留仍未发送的草稿，其余页面的预览与记录一并清掉。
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
    selectParent: () => element?.canSelectParent && frame.request(BRIDGE_COMMANDS.CANVAS_SELECT_PARENT),
    handoff, drafts, locate, edit, note, clear, recordDeleteStyleItem, clearDeletedStylePreview, pruneDeliveredForScene, notice,
    pending: engineState ? (pending || engineState.pending) : pending,
    restore,
    flush: () => Promise.all([queue.current.catch(() => {}), notePromise.current.catch(() => {})]),
    canUndo: engineState ? engineState.canUndo : history.undo.length > 0,
    canRedo: engineState ? engineState.canRedo : history.redo.length > 0,
    undoOrder: history.undo.at(-1)?.order, redoOrder: history.redo.at(-1)?.undone,
    selectedPage: key && board ? (currentDraft ?? pageInfo(board, frame)) : null,
  };
}
