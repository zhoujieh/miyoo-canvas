import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { normalizeBoardSurface, surfaceUnitForBoard } from '@miyoo/schema/surface-model';
import { listBoards, lookupBoard, mountedFrames } from './draft-playback.mjs';
import { elementDraft, stylePageKey } from './style-handoff-model.mjs';

export const emptyHistory = () => ({ undo: [], redo: [] });

export function pageInfo(board, frame) {
  const surface = normalizeBoardSurface(board ?? {});
  const unit = surfaceUnitForBoard(board ?? {});
  return {
    sceneId: board.id,
    sceneTitle: board.title,
    route: frame.state.route,
    device: { w: board.w, h: board.h },
    code: board.code,
    serviceId: board.source?.service ?? null,
    ...(surface.kind !== 'web' && { surfaceKind: surface.kind }),
    ...(unit !== 'px' && { unit }),
  };
}

export function selectionAt(targetFrame, targetKey, targetElement, targetBoardId) {
  return {
    boardId: targetBoardId,
    key: targetKey,
    element: targetElement,
    route: targetFrame.state?.route,
    scrollX: targetFrame.state?.scrollX ?? 0,
    scrollY: targetFrame.state?.scrollY ?? 0,
  };
}

export function groupChangesByRule(changes = [], fallbackPatch = {}) {
  const groups = new Map();
  for (const change of changes) {
    const key = `${change.ruleSelector ?? ''}\0${change.fallbackSignature ?? ''}`;
    if (!groups.has(key)) groups.set(key, { ruleSelector: change.ruleSelector, fallbackSignature: change.fallbackSignature, patch: {} });
    groups.get(key).patch[change.prop] = change.value;
  }
  if (!groups.size) groups.set('', { patch: fallbackPatch });
  return groups;
}

export async function revertRemovedPageDrafts({
  removedByPage,
  bridges,
  boards,
  appliedRef,
  appliedSigRef,
  ownersRef,
  displayedRef,
  nextDrafts,
  onUpdateSelection,
}) {
  for (const { page, pageKey, removedSelectors, removedGroups, pageRemoved } of removedByPage) {
    const appliedKey = appliedRef.current.get(pageKey);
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
          if (result?.element) onUpdateSelection(frame.documentKey, result.element, frame);
          if (isShared) {
            await broadcastSharedStylePatch({
              bridges,
              boards,
              originSceneId: page.sceneId,
              serviceId: page.serviceId ?? null,
              selector: group.selector,
              patch,
              ruleSelector: group.ruleSelector,
              fallbackSignature: group.fallbackSignature,
            });
          }
        }
      }
      appliedSigRef.current.delete(pageKey);
    }
    if (pageRemoved) {
      appliedRef.current.delete(pageKey);
      appliedSigRef.current.delete(pageKey);
      ownersRef.current.delete(pageKey);
      if (!nextDrafts.has(page.sceneId)) displayedRef.current.delete(page.sceneId);
    }
  }
}

export async function broadcastSharedStylePatch({
  bridges,
  boards,
  originSceneId,
  serviceId,
  selector,
  patch,
  reset = false,
  ruleSelector,
  fallbackSignature,
  collectScenes = false,
}) {
  let addedCount = 0;
  const affectedScenes = collectScenes ? [originSceneId] : null;
  const openedZeroBoards = collectScenes ? new Set() : null;
  for (const [bId, bFrame] of bridges.entries()) {
    if (bId === originSceneId || !bFrame?.ready) continue;
    const bBoard = lookupBoard(boards, bId);
    if ((bBoard?.source?.service ?? null) !== serviceId) continue;
    const bRes = await bFrame.request(BRIDGE_COMMANDS.APPLY_STYLES, {
      selector,
      patch,
      ...(reset ? { reset } : {}),
      route: bFrame.state.route,
      ruleSelector,
      fallbackSignature,
      highlightShared: false,
    }).catch(() => null);
    if (collectScenes) {
      if (bRes?.affectedCount > 0) {
        addedCount += bRes.affectedCount;
        affectedScenes.push(bId);
      } else {
        openedZeroBoards.add(bId);
      }
    }
  }
  if (collectScenes) {
    // Include unopened same-service boards for delayed playback & Agent refresh
    for (const b of listBoards(boards)) {
      if (!affectedScenes.includes(b.id) && !openedZeroBoards.has(b.id) && (b.source?.service ?? null) === serviceId) {
        affectedScenes.push(b.id);
      }
    }
  }
  return { addedCount, affectedScenes };
}

export function mergeRuleMetaIntoChanges(nextResultChanges = [], beforeChanges = [], editedProps, sharedInfo) {
  const isShared = Boolean(sharedInfo && (sharedInfo.mode === 'rule' || sharedInfo.mode === 'fallback'));
  const priorByProp = new Map(beforeChanges.map(change => [change.prop, change]));
  return nextResultChanges.map(change => {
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
}

export function filterHistoryForNextDrafts(history, previousDrafts, nextDrafts) {
  const keepStep = step => {
    const prevEl = elementDraft(previousDrafts, step.page?.sceneId, step.target?.selector, step.page?.route);
    const nextEl = elementDraft(nextDrafts, step.page?.sceneId, step.target?.selector, step.page?.route);
    if (!prevEl && !nextEl) return true;
    const targetChanges = step.after?.changes?.length ? step.after.changes : (step.before?.changes ?? []);
    return targetChanges.some(change => nextEl?.changes?.some(entry => entry.prop === change.prop));
  };
  return { undo: history.undo.filter(keepStep), redo: history.redo.filter(keepStep) };
}

export function buildUpdatedPageReplayList(updatedPages, bridges, appliedRef, ownersRef) {
  const targets = [];
  for (const pageKey of updatedPages) {
    const [sceneId, route] = JSON.parse(pageKey);
    const target = bridges.get(sceneId);
    if (!target?.ready || target.state?.route !== route) continue;
    const alreadyApplied = appliedRef.current.get(pageKey) === target.documentKey;
    const unowned = !ownersRef.current.has(pageKey) && !appliedRef.current.has(pageKey);
    if (alreadyApplied || unowned) {
      targets.push({ sceneId, target, pageKey });
    }
  }
  return targets;
}

export function hasAppliedPage(appliedRef, page) {
  return Boolean(page && appliedRef.current.get(stylePageKey(page)));
}

export async function runReplayOnFrame({
  sceneId,
  targetFrame,
  savedRef,
  bridges,
  ownersRef,
  appliedRef,
  appliedSigRef,
  activeDraftPage,
  draftPatch,
  onUpdateSelection,
}) {
  const page = activeDraftPage(savedRef.current, sceneId, targetFrame);
  if (!page) return;
  const pageKey = stylePageKey(page);
  const documentKey = targetFrame.documentKey;
  const existingOwner = ownersRef.current.get(pageKey);
  if (existingOwner && existingOwner !== targetFrame.pageOwner) return;
  const signature = JSON.stringify((page.elements ?? []).map(target => [target.selector, draftPatch(target)]));
  if (appliedRef.current.get(pageKey) === documentKey && appliedSigRef.current.get(pageKey) === signature) return;
  for (const target of page.elements) {
    if (targetFrame.documentKey !== documentKey || bridges.get(sceneId) !== targetFrame || targetFrame.state.route !== page.route) return;
    const groups = groupChangesByRule(target.changes ?? [], draftPatch(target));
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
      if (result.element) onUpdateSelection(documentKey, result.element, targetFrame);
    }
  }
  if (!existingOwner) ownersRef.current.set(pageKey, targetFrame.pageOwner);
  appliedRef.current.set(pageKey, documentKey);
  appliedSigRef.current.set(pageKey, signature);
}

export async function runApplyDraftState({
  page,
  target,
  value,
  sharedMeta,
  bridges,
  boards,
  savedRef,
  ownersRef,
  appliedRef,
  appliedSigRef,
  activeDraftPage,
  historyFrame,
  historyPatch,
  replaceDraft,
  save,
  replay,
  setSharedCount,
  onUpdateSelection,
  onSyncDraftChange,
}) {
  const pageKey = stylePageKey(page);
  const targetFrame = historyFrame(bridges, page, ownersRef.current.get(pageKey), appliedRef.current.get(pageKey));
  const current = elementDraft(savedRef.current, page.sceneId, target.selector, page.route);
  let changes = value?.changes ?? [];
  let nextTarget = target;
  if (targetFrame) {
    const existingDraft = activeDraftPage(savedRef.current, page.sceneId, targetFrame);
    if (existingDraft && appliedRef.current.get(pageKey) !== targetFrame.documentKey) {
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
      await broadcastSharedStylePatch({
        bridges,
        boards,
        originSceneId: page.sceneId,
        serviceId: sharedMeta.serviceId,
        selector: target.selector,
        patch,
        ruleSelector: sharedMeta.ruleSelector,
        fallbackSignature: sharedMeta.fallbackSignature,
      });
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
    appliedRef.current.set(pageKey, documentKey);
    appliedSigRef.current.delete(pageKey);
    if (result.element) onUpdateSelection(documentKey, result.element, targetFrame);
  }
  save(replaceDraft(savedRef.current, page, nextTarget, changes, value?.note ?? current?.note));
  await onSyncDraftChange?.({
    page,
    element: nextTarget,
    beforeDraft: current,
    afterDraft: elementDraft(savedRef.current, page.sceneId, target.selector, page.route),
    sharedMeta,
  });
}
