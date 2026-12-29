// @ts-check
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import {
  convertSurfaceUnit,
  normalizeBoardSurface,
  surfaceUnitForBoard,
} from '@miyoo/schema/surface-model';
import { listBoards, lookupBoard, mountedFrames } from './draft-playback.mjs';
import { elementDraft, stylePageKey } from './style-handoff-model.mjs';

export const emptyHistory = () => ({ undo: [], redo: [] });

const PX_TOKEN_RE = /(?<![\w-])(-?(?:\d+(?:\.\d+)?|\.\d+))px\b/gi;
const SURFACE_UNIT_TOKEN_RE = /(-?(?:\d+(?:\.\d+)?|\.\d+))(rpx|pt|dp|vp)\b/gi;

function roundSurfaceNumber(/** @type {any} */ value) {
  return String(Number(Number(value).toFixed(1)));
}

/**
 * 解析画板用于单位双向换算的逻辑单位与视口参数（默认 `375×812` / `designWidth: 750`）。
 */
export function resolveBoardUnitViewport(/** @type {any} */ board) {
  const unit = surfaceUnitForBoard(board ?? {});
  const w = Number(board?.device?.w ?? board?.w);
  const h = Number(board?.device?.h ?? board?.h);
  const dw = Number(board?.source?.designWidth);
  return {
    unit,
    viewport: {
      w: Number.isFinite(w) && w > 0 ? w : 375,
      h: Number.isFinite(h) && h > 0 ? h : 812,
      designWidth: Number.isFinite(dw) && dw > 0 ? dw : 750,
    },
  };
}

function replacePxTokensToUnit(/** @type {any} */ value, /** @type {any} */ targetUnit, /** @type {any} */ viewport) {
  if (typeof value !== 'string' || !value || targetUnit === 'px') return value;
  return value.replace(PX_TOKEN_RE, (_match, rawNum) => {
    const num = Number(rawNum);
    if (!Number.isFinite(num)) return _match;
    if (num === 0) return `0${targetUnit}`;
    return `${roundSurfaceNumber(convertSurfaceUnit(num, 'px', targetUnit, viewport))}${targetUnit}`;
  });
}

/**
 * 将实时 DOM 元素（如小程序预览容器 `wxa-runner` / Taro H5）的 `px` 样式转换为画板原生单位（`rpx`）。
 */
export function adaptLiveElementForBoard(/** @type {any} */ element, /** @type {any} */ board) {
  if (!element || typeof element !== 'object' || element.isSurfaceNode) return element;
  const { unit, viewport } = resolveBoardUnitViewport(board);
  if (unit !== 'rpx') return element;
  const nextStyles = /** @type {Record<string, any>} */ ({});
  if (element.styles && typeof element.styles === 'object') {
    for (const [prop, styleObj] of Object.entries(element.styles)) {
      if (!styleObj || typeof styleObj !== 'object') {
        nextStyles[prop] = styleObj;
        continue;
      }
      nextStyles[prop] = {
        ...styleObj,
        ...(typeof styleObj.computed === 'string'
          ? { computed: replacePxTokensToUnit(styleObj.computed, unit, viewport) }
          : {}),
        ...(typeof styleObj.inline === 'string' && styleObj.inline
          ? { inline: replacePxTokensToUnit(styleObj.inline, unit, viewport) }
          : {}),
      };
    }
  }
  const nextComputed = element.computed && typeof element.computed === 'object'
    ? Object.fromEntries(
        Object.entries(element.computed).map((/** @type {any} */ [prop, val]) => [
          prop,
          typeof val === 'string' ? replacePxTokensToUnit(val, unit, viewport) : val,
        ]),
      )
    : element.computed;
  return {
    ...element,
    unit,
    ...(element.styles ? { styles: nextStyles } : {}),
    ...(element.computed ? { computed: nextComputed } : {}),
  };
}

/**
 * 将携带 `rpx / pt / dp / vp` 的样式补丁换算为浏览器 `CSS.supports()` 可识别的 `px`，仅用于活页预览帧。
 */
export function adaptPatchForLiveDom(/** @type {any} */ patch, /** @type {any} */ board) {
  if (!patch || typeof patch !== 'object') return patch;
  const { viewport } = resolveBoardUnitViewport(board);
  const adapted = /** @type {Record<string, any>} */ ({});
  for (const [prop, rawVal] of Object.entries(patch)) {
    if (typeof rawVal !== 'string') {
      adapted[prop] = rawVal;
      continue;
    }
    adapted[prop] = rawVal.replace(SURFACE_UNIT_TOKEN_RE, (_match, rawNum, rawUnit) => {
      const num = Number(rawNum);
      if (!Number.isFinite(num)) return _match;
      const px = convertSurfaceUnit(num, rawUnit.toLowerCase(), 'px', viewport);
      return `${roundSurfaceNumber(px)}px`;
    });
  }
  return adapted;
}

/**
 * 将活页桥 `APPLY_STYLES` 返回的 `px` 结果还原为画板原生单位（`rpx` 等），保障修改单交付原单位给 AI。
 */
export function restoreSurfaceUnitsInChanges(/** @type {any} */ resultChanges = [], /** @type {any} */ authoredPatch = {}, /** @type {any} */ beforeChanges = [], /** @type {any} */ board = null) {
  const { unit, viewport } = resolveBoardUnitViewport(board);
  if (unit === 'px') return resultChanges;
  const beforeByProp = new Map((beforeChanges ?? []).map((/** @type {any} */ change) => [change.prop, change]));
  return (resultChanges ?? []).map((/** @type {any} */ change) => {
    const hasAuthored = Object.hasOwn(authoredPatch ?? {}, change.prop) && authoredPatch[change.prop] !== null && authoredPatch[change.prop] !== '';
    const authoredValue = hasAuthored ? String(authoredPatch[change.prop]) : null;
    const prior = beforeByProp.get(change.prop);
    const nextBefore = prior?.before ?? (typeof change.before === 'string' ? replacePxTokensToUnit(change.before, unit, viewport) : change.before);
    const nextValue = authoredValue ?? (typeof change.value === 'string' ? replacePxTokensToUnit(change.value, unit, viewport) : change.value);
    const nextAfter = authoredValue ?? (typeof change.after === 'string' ? replacePxTokensToUnit(change.after, unit, viewport) : change.after);
    return {
      ...change,
      before: nextBefore,
      after: nextAfter,
      value: nextValue,
    };
  });
}

const SURFACE_LENGTH_PROPS = new Set([
  'left', 'top', 'width', 'height',
  'margin', 'gap', 'padding',
  'borderRadius', 'borderWidth',
  'fontSize', 'lineHeight', 'letterSpacing',
]);

function formatSurfaceNumber(/** @type {any} */ value) {
  return String(Number(Number(value).toFixed(1)));
}

function normalizeSurfaceTokenValue(/** @type {any} */ prop, /** @type {any} */ value, /** @type {any} */ unit) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return SURFACE_LENGTH_PROPS.has(prop) ? `${formatSurfaceNumber(value)}${unit}` : String(value);
  }
  if (typeof value === 'string') return value.trim();
  return null;
}

/**
 * 为无 iframe 的离线 `uiTree` 控件节点构造与 `StyleInspector` 兼容的选中态载荷。
 */
export function buildSurfaceNodeSelection(/** @type {any} */ board, /** @type {any} */ payload) {
  if (!board?.id || !payload || typeof payload !== 'object') return null;
  const surface = normalizeBoardSurface(board);
  const unit = payload.unit || surfaceUnitForBoard(board) || 'px';
  const surfaceKind = payload.surfaceKind || surface.kind || 'native-app';
  const route = payload.route || surface.route || '/';
  const selector = payload.selector || payload.nodeId || '';
  if (!selector) return null;

  const bounds = payload.bounds && typeof payload.bounds === 'object' ? payload.bounds : null;
  const computed = /** @type {Record<string, any>} */ ({});
  const rawTokens = payload.styleTokens && typeof payload.styleTokens === 'object' ? payload.styleTokens : {};
  for (const [prop, rawVal] of Object.entries(rawTokens)) {
    const normalized = normalizeSurfaceTokenValue(prop, rawVal, unit);
    if (normalized !== null && normalized !== '') computed[prop] = normalized;
  }
  if (bounds) {
    if (Number.isFinite(bounds.x) && computed.left === undefined) computed.left = `${formatSurfaceNumber(bounds.x)}${unit}`;
    if (Number.isFinite(bounds.y) && computed.top === undefined) computed.top = `${formatSurfaceNumber(bounds.y)}${unit}`;
    if (Number.isFinite(bounds.w) && computed.width === undefined) computed.width = `${formatSurfaceNumber(bounds.w)}${unit}`;
    if (Number.isFinite(bounds.h) && computed.height === undefined) computed.height = `${formatSurfaceNumber(bounds.h)}${unit}`;
  }
  const styles = Object.fromEntries(
    Object.entries(computed).map((/** @type {any} */ [prop, value]) => [prop, { inline: '', computed: value }]),
  );
  const rect = payload.rect && [payload.rect.x, payload.rect.y, payload.rect.w, payload.rect.h].every(Number.isFinite)
    ? { x: payload.rect.x, y: payload.rect.y, w: payload.rect.w, h: payload.rect.h }
    : (bounds && [bounds.x, bounds.y, bounds.w, bounds.h].every(Number.isFinite)
        ? { x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h }
        : null);
  const text = typeof payload.text === 'string' ? payload.text : '';
  const tag = payload.role || payload.tag || 'view';

  return {
    isSurfaceNode: true,
    boardId: board.id,
    key: `surface:${board.id}:${selector}`,
    route,
    scrollX: 0,
    scrollY: 0,
    element: {
      isSurfaceNode: true,
      nodeId: payload.nodeId ?? selector,
      selector,
      tag,
      text,
      hasDirectText: Boolean(text.trim()),
      rect,
      ...(bounds ? { bounds: { ...bounds } } : {}),
      surfaceKind,
      unit,
      anchor: payload.anchor ?? null,
      nativeLocator: payload.nativeLocator ?? null,
      sourceRef: payload.sourceRef ?? null,
      tokens: [],
      computed,
      styles,
    },
  };
}

export function surfacePageInfo(/** @type {any} */ board, /** @type {any} */ selection) {
  const surface = normalizeBoardSurface(board ?? {});
  const unit = selection?.element?.unit || surfaceUnitForBoard(board ?? {});
  return {
    isSurfaceNode: true,
    sceneId: board.id,
    sceneTitle: board.title,
    route: selection?.route || surface.route || '/',
    device: { w: board.w, h: board.h },
    code: board.code,
    serviceId: board.source?.service ?? null,
    surfaceKind: selection?.element?.surfaceKind || surface.kind,
    unit,
  };
}

export function computeOfflineSurfaceChanges(/** @type {any} */ beforeChanges = [], /** @type {any} */ target, /** @type {any} */ patch = {}, reset = false) {
  if (reset) return [];
  const nextMap = new Map((beforeChanges ?? []).map((/** @type {any} */ change) => [change.prop, change]));
  for (const [prop, rawVal] of Object.entries(patch ?? {})) {
    if (rawVal === null || rawVal === undefined) {
      nextMap.delete(prop);
    } else {
      const baseBefore = nextMap.get(prop)?.before ?? target?.styles?.[prop]?.computed ?? target?.computed?.[prop] ?? '';
      const value = String(rawVal);
      nextMap.set(prop, { prop, before: baseBefore, after: value, value });
    }
  }
  return [...nextMap.values()];
}

export function pageInfo(/** @type {any} */ board, /** @type {any} */ frame) {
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

export function selectionAt(/** @type {any} */ targetFrame, /** @type {any} */ targetKey, /** @type {any} */ targetElement, /** @type {any} */ targetBoardId, /** @type {any} */ targetBoard = null) {
  return {
    boardId: targetBoardId,
    key: targetKey,
    element: targetBoard ? adaptLiveElementForBoard(targetElement, targetBoard) : targetElement,
    route: targetFrame.state?.route,
    scrollX: targetFrame.state?.scrollX ?? 0,
    scrollY: targetFrame.state?.scrollY ?? 0,
  };
}

export function groupChangesByRule(/** @type {any} */ changes = [], /** @type {any} */ fallbackPatch = {}) {
  const groups = new Map();
  for (const change of changes) {
    const key = `${change.ruleSelector ?? ''}\0${change.fallbackSignature ?? ''}`;
    if (!groups.has(key)) groups.set(key, { ruleSelector: change.ruleSelector, fallbackSignature: change.fallbackSignature, patch: {} });
    groups.get(key).patch[change.prop] = change.value;
  }
  if (!groups.size) groups.set('', { patch: fallbackPatch });
  return groups;
}

export async function revertRemovedPageDrafts(/** @type {any} */ {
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
        : [...removedSelectors].map((/** @type {any} */ [selector, props]) => ({ selector, props, ruleSelector: null, fallbackSignature: null }));
      for (const frame of mountedFrames(bridges, page.sceneId)) {
        if (frame.state?.route !== page.route || frame.documentKey !== appliedKey) continue;
        for (const group of groups) {
          const patch = Object.fromEntries(group.props.map((/** @type {any} */ prop) => [prop, null]));
          const isShared = Boolean(group.ruleSelector || group.fallbackSignature);
          const result = await frame.request(BRIDGE_COMMANDS.APPLY_STYLES, {
            selector: group.selector,
            patch,
            route: page.route,
            ...(group.ruleSelector ? { ruleSelector: group.ruleSelector } : {}),
            ...(group.fallbackSignature ? { fallbackSignature: group.fallbackSignature } : {}),
          }).catch((/** @type {unknown} */ err) => { console.debug?.("[style-draft-helpers]", err); return null; });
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

export async function broadcastSharedStylePatch(/** @type {any} */ {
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
    }).catch((/** @type {unknown} */ err) => { console.debug?.("[style-draft-helpers]", err); return null; });
    if (collectScenes && affectedScenes && openedZeroBoards) {
      if (bRes?.affectedCount > 0) {
        addedCount += bRes.affectedCount;
        affectedScenes.push(bId);
      } else {
        openedZeroBoards.add(bId);
      }
    }
  }
  if (collectScenes && affectedScenes && openedZeroBoards) {
    // Include unopened same-service boards for delayed playback & Agent refresh
    for (const b of listBoards(boards)) {
      if (!affectedScenes.includes(b.id) && !openedZeroBoards.has(b.id) && (b.source?.service ?? null) === serviceId) {
        affectedScenes.push(b.id);
      }
    }
  }
  return { addedCount, affectedScenes };
}

export function mergeRuleMetaIntoChanges(/** @type {any} */ nextResultChanges = [], /** @type {any} */ beforeChanges = [], /** @type {any} */ editedProps, /** @type {any} */ sharedInfo) {
  const isShared = Boolean(sharedInfo && (sharedInfo.mode === 'rule' || sharedInfo.mode === 'fallback'));
  const priorByProp = new Map(beforeChanges.map((/** @type {any} */ change) => [change.prop, change]));
  return nextResultChanges.map((/** @type {any} */ change) => {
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

export function filterHistoryForNextDrafts(/** @type {any} */ history, /** @type {any} */ previousDrafts, /** @type {any} */ nextDrafts) {
  const keepStep = (/** @type {any} */ step) => {
    const prevEl = elementDraft(previousDrafts, step.page?.sceneId, step.target?.selector, step.page?.route);
    const nextEl = elementDraft(nextDrafts, step.page?.sceneId, step.target?.selector, step.page?.route);
    if (!prevEl && !nextEl) return true;
    const targetChanges = step.after?.changes?.length ? step.after.changes : (step.before?.changes ?? []);
    return targetChanges.some((/** @type {any} */ change) => nextEl?.changes?.some((/** @type {any} */ entry) => entry.prop === change.prop));
  };
  return { undo: history.undo.filter(keepStep), redo: history.redo.filter(keepStep) };
}

export function buildUpdatedPageReplayList(/** @type {any} */ updatedPages, /** @type {any} */ bridges, /** @type {any} */ appliedRef, /** @type {any} */ ownersRef) {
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

export async function runReplayOnFrame(/** @type {any} */ {
  sceneId,
  targetFrame,
  savedRef,
  bridges,
  boards = null,
  ownersRef,
  appliedRef,
  appliedSigRef,
  activeDraftPage,
  draftPatch,
  onUpdateSelection,
}) {
  const page = activeDraftPage(savedRef.current, sceneId, targetFrame);
  if (!page) return;
  const pageBoard = lookupBoard(boards, sceneId);
  const pageKey = stylePageKey(page);
  const documentKey = targetFrame.documentKey;
  const existingOwner = ownersRef.current.get(pageKey);
  if (existingOwner && existingOwner !== targetFrame.pageOwner) return;
  const signature = JSON.stringify((page.elements ?? []).map((/** @type {any} */ target) => [target.selector, draftPatch(target)]));
  if (appliedRef.current.get(pageKey) === documentKey && appliedSigRef.current.get(pageKey) === signature) return;
  for (const target of page.elements) {
    if (targetFrame.documentKey !== documentKey || bridges.get(sceneId) !== targetFrame || targetFrame.state.route !== page.route) return;
    const groups = groupChangesByRule(target.changes ?? [], draftPatch(target));
    for (const group of groups.values()) {
      const result = await targetFrame.request(BRIDGE_COMMANDS.APPLY_STYLES, {
        selector: target.selector,
        patch: adaptPatchForLiveDom(group.patch, pageBoard),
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

export async function runApplyDraftState(/** @type {any} */ {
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
  const pageBoard = lookupBoard(boards, page.sceneId);
  if (targetFrame) {
    const existingDraft = activeDraftPage(savedRef.current, page.sceneId, targetFrame);
    if (existingDraft && appliedRef.current.get(pageKey) !== targetFrame.documentKey) {
      await replay(page.sceneId, targetFrame);
    }
    const documentKey = targetFrame.documentKey;
    const patch = historyPatch(current, value);
    const livePatch = adaptPatchForLiveDom(patch, pageBoard);
    const result = await targetFrame.request(BRIDGE_COMMANDS.APPLY_STYLES, {
      selector: target.selector,
      patch: livePatch,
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
        patch: livePatch,
        ruleSelector: sharedMeta.ruleSelector,
        fallbackSignature: sharedMeta.fallbackSignature,
      });
    }
    const valueByProp = new Map((value?.changes ?? []).map((/** @type {any} */ change) => [change.prop, change]));
    changes = restoreSurfaceUnitsInChanges(result.changes ?? changes, patch, current?.changes ?? [], pageBoard).map((/** @type {any} */ change) => {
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
