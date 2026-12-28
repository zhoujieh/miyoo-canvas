// @ts-check
import { overviewId } from '../workspace/scene-model.mjs';
import { writeMessage } from './canvas-data';
import { boardLocalPosition } from './canvas-guides.mjs';
import { mergeSectionAutoExpand } from './board-avoidance.mjs';
import {
  classifySectionDrawCapture,
  findContainingSection,
  nodeRectOf,
  planAutoArrange,
  SECTION_DEFAULT_HEIGHT,
  SECTION_DEFAULT_WIDTH,
  sectionContentBounds,
} from './section-model.mjs';

export function openLayerPresent() {
  if (typeof document === 'undefined') return false;
  const role = ':is([role="menu"],[role="dialog"],[role="listbox"])';
  return Boolean(document.querySelector('dialog[open], [popover]:popover-open' + role + ', [popover]:popover-open ' + role));
}

export function collectExistingIds(/** @type {any} */ canvas) {
  const ids = new Set();
  for (const key of ['groups', 'pages', 'scenes', 'links', 'elements']) {
    for (const item of canvas?.[key] ?? []) {
      if (item?.id) ids.add(item.id);
    }
  }
  return ids;
}

export function isSceneContainer(/** @type {any} */ model, /** @type {any} */ sceneId) {
  return Boolean(sceneId && sceneId !== overviewId && !sceneId.startsWith(':') && !model?.sections?.has?.(sceneId));
}

export function ownerSceneForBoard(/** @type {any} */ model, /** @type {any} */ sceneId, /** @type {any} */ boardId) {
  if (isSceneContainer(model, sceneId)) return sceneId;
  const groupId = model?.groupOf?.(boardId);
  return isSceneContainer(model, groupId) ? groupId : null;
}

export function candidateSectionsForBoard(/** @type {any} */ model, /** @type {any} */ ownerSceneId) {
  const list = [];
  for (const section of model?.sections?.values?.() ?? []) {
    if ((section.parent ?? null) === ownerSceneId) list.push(section);
  }
  return list;
}

export function computeSectionDrawGeometry(/** @type {any} */ drag, /** @type {any} */ current) {
  const rect = drag.viewport?.getBoundingClientRect?.();
  const cam = current?.adapter?.getCamera?.() ?? { x: 0, y: 0, s: 1 };
  const zoom = cam.s > 0 ? cam.s : 1;
  const leftClient = Math.min(drag.origin.x, drag.point.x);
  const topClient = Math.min(drag.origin.y, drag.point.y);
  const rightClient = Math.max(drag.origin.x, drag.point.x);
  const bottomClient = Math.max(drag.origin.y, drag.point.y);
  const box = {
    left: rect ? leftClient - rect.left : 0,
    top: rect ? topClient - rect.top : 0,
    width: rightClient - leftClient,
    height: bottomClient - topClient,
  };
  const worldRect = rect
    ? {
        x: cam.x + box.left / zoom,
        y: cam.y + box.top / zoom,
        w: box.width / zoom,
        h: box.height / zoom,
      }
    : { x: 0, y: 0, w: 0, h: 0 };
  const capture = classifySectionDrawCapture(current?.scene?.boards ?? [], worldRect, {
    model: current?.model ?? null,
  });
  return {
    box,
    worldRect,
    capturedIds: capture.eligible.map((/** @type {any} */ board) => board.id),
  };
}

export function resolveSectionCreationFrame(/** @type {any} */ { explicitFrame, pickedBoards, worldPoint, current }) {
  if (explicitFrame) return explicitFrame;
  if (pickedBoards.length > 0) {
    return sectionContentBounds(pickedBoards, { includeHeading: false });
  }
  if (worldPoint && Number.isFinite(worldPoint.x) && Number.isFinite(worldPoint.y)) {
    return {
      x: Math.round(worldPoint.x - SECTION_DEFAULT_WIDTH / 2),
      y: Math.round(worldPoint.y - SECTION_DEFAULT_HEIGHT / 2),
      w: SECTION_DEFAULT_WIDTH,
      h: SECTION_DEFAULT_HEIGHT,
    };
  }
  const cam = current.adapter?.getCamera?.() ?? { x: 0, y: 0, s: 1 };
  const rect = current.area.current?.getBoundingClientRect?.() ?? { width: 1200, height: 800 };
  const zoom = cam.s > 0 ? cam.s : 1;
  const cx = cam.x + rect.width / (2 * zoom);
  const cy = cam.y + rect.height / (2 * zoom);
  return {
    x: Math.round(cx - SECTION_DEFAULT_WIDTH / 2),
    y: Math.round(cy - SECTION_DEFAULT_HEIGHT / 2),
    w: SECTION_DEFAULT_WIDTH,
    h: SECTION_DEFAULT_HEIGHT,
  };
}

export async function runCommitBoardDrop(/** @type {any} */ current, /** @type {any} */ { boards, positionsById, beforeMap, etag }, /** @type {any} */ showNotice) {
  if (!current.canMoveBoards || !current.model || !current.data || !boards?.length) return false;
  const existingNodes = current.data.layout?.nodes ?? {};

  const canReparent = current.scene.id === overviewId || isSceneContainer(current.model, current.scene.id);
  if (canReparent && current.model.sections?.size) {
    const moves = [];
    let anyParentChanged = false;
    for (const board of boards) {
      const target = positionsById[board.id];
      if (!target) continue;
      const ownerSceneId = ownerSceneForBoard(current.model, current.scene.id, board.id);
      const candidates = candidateSectionsForBoard(current.model, ownerSceneId);
      const targetRect = { x: target.x, y: target.y, w: board.w, h: board.h };
      const hit = findContainingSection(targetRect, candidates);
      const targetSectionId = hit?.id ?? null;
      const currentSectionId = current.model.sectionOf ? (current.model.sectionOf(board.id) ?? null) : null;
      const changed = targetSectionId !== currentSectionId;
      if (changed) anyParentChanged = true;
      const nextParent = changed ? (targetSectionId ?? ownerSceneId) : (board.parent ?? null);
      moves.push({ id: board.id, parent: nextParent, world: target });
    }
    if (anyParentChanged) {
      const result = await current.propertyHistory.reparentScenes(moves);
      if (result && !result.ok) {
        current.propertyHistory.report(result);
        showNotice(writeMessage(result));
      }
      return true;
    }
  }

  const movedIds = new Set();
  const touchedSectionIds = new Set();
  const baseBeforeNodes = /** @type {Record<string, any>} */ ({});
  const baseAfterNodes = /** @type {Record<string, any>} */ ({});
  for (const board of boards) {
    const target = positionsById[board.id];
    if (!target) continue;
    const before = beforeMap?.[board.id] ?? nodeRectOf(existingNodes[board.id]);
    const after = boardLocalPosition(current.model, board, target);
    movedIds.add(board.id);
    baseBeforeNodes[board.id] = before;
    baseAfterNodes[board.id] = after;
    const sid = current.model.sectionOf ? current.model.sectionOf(board.id) : current.model.groupOf(board.id);
    if (sid && current.model.sections?.has(sid)) touchedSectionIds.add(sid);
  }
  if (!touchedSectionIds.size) return false;
  const expanded = mergeSectionAutoExpand({
    beforeLayout: current.data.layout,
    afterCanvas: current.data.canvas,
    afterNodes: baseAfterNodes,
    beforeNodes: baseBeforeNodes,
    devices: current.data.devices,
  });
  const extraIds = Object.keys(expanded.after).filter((/** @type {any} */ id) => !movedIds.has(id));
  if (!extraIds.length) return false;
  const items = Object.entries(expanded.after).map((/** @type {any} */ [id, after]) => ({
    id,
    before: expanded.before[id] ?? nodeRectOf(existingNodes[id]),
    after,
  }));
  await current.boardMoves.moveNodes(items, etag);
  return true;
}

export async function runAutoArrange(/** @type {any} */ current, /** @type {any} */ scopeOverride = null) {
  if (!current?.canMoveBoards || !current?.model || !current?.boardMoves) return { ok: false, movedCount: 0 };
  const selectedBoards = (current.selectedList ?? []).filter((/** @type {any} */ id) => current.model.boards?.has(id));
  const selectedSections = (current.selectedList ?? []).filter((/** @type {any} */ id) => current.model.sections?.has(id));
  let scope = scopeOverride;
  if (!scope) {
    if (selectedBoards.length >= 2) {
      scope = { kind: 'selection', boardIds: selectedBoards };
    } else if (selectedSections.length >= 2 && selectedBoards.length === 0) {
      scope = { kind: 'sections', sectionIds: selectedSections };
    } else if (current.selectedList?.length === 1 && current.model.sections?.has(current.selectedList[0])) {
      scope = { kind: 'section', sectionId: current.selectedList[0] };
    } else {
      scope = { kind: 'scene', sceneId: current.scene?.id ?? overviewId };
    }
  } else if (scope.kind === 'selection' && !scope.boardIds?.length) {
    scope = { kind: 'selection', boardIds: selectedBoards };
  } else if (scope.kind === 'sections' && !scope.sectionIds?.length) {
    scope = { kind: 'sections', sectionIds: selectedSections };
  } else if (scope.kind === 'scene' && !scope.sceneId) {
    scope = { kind: 'scene', sceneId: current.scene?.id ?? overviewId };
  }
  const plan = planAutoArrange({
    model: current.model,
    links: current.data?.view?.links ?? current.data?.canvas?.links ?? [],
    existingNodes: current.data?.layout?.nodes ?? {},
    scope,
  });
  if (!plan.items.length) return { ok: true, movedCount: 0 };
  await current.boardMoves.moveNodes(plan.items, current.boardMoves.etag);
  return { ok: true, movedCount: plan.movedBoardIds.length || plan.items.length };
}
