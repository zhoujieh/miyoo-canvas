// @ts-check
import { mergeBoardContextPatch } from './canvas-context-ops.mjs';
import { computePinnedUnplacedNodes, deepEqualJson, setLayoutNodePosition } from './canvas-mutation-ops.mjs';
import { resolveCanvasBoardGroupId } from './canvas-state-view.mjs';
import {
  BOARD_HEADING_HEIGHT,
  computeAutoPosition as sharedComputeAutoPosition,
  mergeSectionAutoExpand,
  resolveBoardSize,
  STANDARD_COL_GAP,
  STANDARD_ROW_GAP,
} from './layout/index.mjs';

/** @param {string} message @param {number} [status] */
function planError(message, status = 400) {
  return Object.assign(new Error(message), { status, code: 'BAD_REQUEST' });
}

/** @param {Record<string, any>} options */
function computePlanAutoPosition(options) {
  return /** @type {any} */ (sharedComputeAutoPosition)({
    colGap: STANDARD_COL_GAP, rowGap: STANDARD_ROW_GAP, headingHeight: BOARD_HEADING_HEIGHT, ...options,
  });
}

/** @param {Map<string, any>} containerRowStates @param {string} parentKey @param {Array<Record<string, any>>} progressiveScenes @param {Record<string, any>} draftLayout */
export function resolvePlanContainerRowState(containerRowStates, parentKey, progressiveScenes, draftLayout) {
  let state = containerRowStates.get(parentKey);
  if (state) return state;
  const rowIndexById = new Map();
  const rowYByIndex = new Map();
  const tolerance = BOARD_HEADING_HEIGHT + STANDARD_ROW_GAP;
  const placed = [];
  for (const s of progressiveScenes) {
    if ((s.parent ?? '__root__') !== parentKey) continue;
    const pos = draftLayout.nodes?.[s.id];
    if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) placed.push({ id: s.id, y: pos.y });
  }
  placed.sort((a, b) => a.y - b.y);
  for (const entry of placed) {
    let matched = null;
    for (const [idx, yVal] of rowYByIndex) {
      if (Math.abs(entry.y - yVal) < tolerance) { matched = idx; break; }
    }
    if (matched === null) {
      matched = rowYByIndex.size;
      rowYByIndex.set(matched, entry.y);
    }
    rowIndexById.set(entry.id, matched);
  }
  state = { rowIndexById, rowYByIndex, branchCountBySource: new Map() };
  containerRowStates.set(parentKey, state);
  return state;
}

/** @param {{ rowIndexById: Map<string, number>, rowYByIndex: Map<number, number> }} state @param {string} boardIdValue @param {number} y @param {number | null} [preferredRow] */
export function recordPlanPlacedRow(state, boardIdValue, y, preferredRow = null) {
  const tolerance = BOARD_HEADING_HEIGHT + STANDARD_ROW_GAP;
  for (const [idx, yVal] of state.rowYByIndex) {
    if (Math.abs(y - yVal) < tolerance) { state.rowIndexById.set(boardIdValue, idx); return; }
  }
  const assigned = typeof preferredRow === 'number' && Number.isInteger(preferredRow) && preferredRow >= 0 && !state.rowYByIndex.has(preferredRow)
    ? preferredRow
    : (state.rowYByIndex.size ? Math.max(...state.rowYByIndex.keys()) + 1 : 0);
  state.rowYByIndex.set(assigned, y);
  state.rowIndexById.set(boardIdValue, assigned);
}

/** @param {string} mode @param {string[]} buildingBoardIds */
export function buildPlanNextStepHint(mode, buildingBoardIds) {
  if (!buildingBoardIds.length) return '本次规划的画板均已存在真实页面，未覆盖原内容与坐标。';
  if (mode === 'parallel') {
    return '已按并行模式一次摆好全部空画板并同时点亮流光与光标。各页面完工后请各自立刻调用 miyoo_upsert_board 传入真实 url 与 x-agent-status: "ready" 点亮对应画板。';
  }
  return `已按串行模式摆好 ${buildingBoardIds.length} 块空画板并点亮第 1 块「${buildingBoardIds[0]}」。请写完第 1 页代码后立刻调用 miyoo_upsert_board 传入真实 url 与 x-agent-status: "ready" 点亮该板，光标会自动接力到下一块空画板；复用已运行开发服热更新，切勿全部写完再一起点亮。`;
}

/** @param {any[]} items */
export function validatePlanItems(items) {
  if (!Array.isArray(items) || !items.length) throw planError('boards 不能为空', 400);
  const seen = new Set();
  for (const item of items) {
    if (!item || typeof item.boardId !== 'string' || !item.boardId.trim()) throw planError('boards 项缺少 boardId', 400);
    if (seen.has(item.boardId)) throw planError('boards 包含重复的 boardId：' + item.boardId, 400);
    seen.add(item.boardId);
    const hasExplicit = item.x !== undefined || item.y !== undefined;
    const hasAfter = item.after !== undefined;
    const hasRow = item.row !== undefined;
    const hasBranchOf = item.branchOf !== undefined;
    if ((hasAfter || hasRow || hasBranchOf) && hasExplicit) throw planError('after/row/branchOf 与 x/y 不能同时传入，请优先使用语义定位参数', 400);
    if (hasAfter && (hasRow || hasBranchOf)) throw planError('after 与 row/branchOf 不能同时传入', 400);
    if (hasAfter && item.after === item.boardId) throw planError('after 不能指向当前画板自身：' + item.boardId, 400);
    if (hasBranchOf && item.branchOf === item.boardId) throw planError('branchOf 不能指向当前画板自身：' + item.boardId, 400);
  }
}

/** @param {{ draftLayout: any, priorCanvas: any, finalCanvas: any, placementSteps: any[], profile?: any }} params */
export function applySequentialLayoutPlan({ draftLayout, priorCanvas, finalCanvas, placementSteps, profile }) {
  const placedIds = new Set(priorCanvas.scenes?.map((/** @type {any} */ s) => s.id) ?? []);
  const progressiveScenes = [...(priorCanvas.scenes ?? [])];
  const devices = profile?.devices ?? {};
  const containerRowStates = new Map();
  draftLayout.nodes ??= {};

  for (const step of placementSteps) {
    const board = finalCanvas.scenes.find((/** @type {any} */ s) => s.id === step.boardId);
    if (!board) continue;
    if (!placedIds.has(board.id)) { progressiveScenes.push(board); placedIds.add(board.id); }
    else { const idx = progressiveScenes.findIndex(s => s.id === board.id); if (idx >= 0) progressiveScenes[idx] = board; }
    if (!step.needsPlacement) continue;

    const parentKey = board.parent ?? '__root__';
    const rowState = resolvePlanContainerRowState(containerRowStates, parentKey, progressiveScenes, draftLayout);
    const progressiveCanvas = { ...finalCanvas, scenes: progressiveScenes };
    const beforeSnapshot = structuredClone(draftLayout);
    if (step.applyExplicitPosition) {
      setLayoutNodePosition(draftLayout, board.id, { x: step.x, y: step.y });
      if (Number.isFinite(step.y)) recordPlanPlacedRow(rowState, board.id, step.y);
    } else {
      const size = resolveBoardSize(board, progressiveCanvas, profile);
      let branchIndex = null;
      let preferredRow = step.applyRow ?? null;
      if (step.applyBranchOf && preferredRow === null) {
        branchIndex = (rowState.branchCountBySource.get(step.applyBranchOf) ?? 0) + 1;
        rowState.branchCountBySource.set(step.applyBranchOf, branchIndex);
        preferredRow = (rowState.rowIndexById.get(step.applyBranchOf) ?? 0) + branchIndex;
      } else if (step.applyAfter) {
        preferredRow = rowState.rowIndexById.get(step.applyAfter) ?? null;
      }
      const autoPos = computePlanAutoPosition({
        boardId: board.id, parent: board.parent, after: step.applyAfter,
        row: step.applyRow ?? null, branchOf: step.applyBranchOf ?? null,
        rowIndexById: rowState.rowIndexById, branchIndex, w: size.w, h: size.h,
        canvas: progressiveCanvas, layout: draftLayout, profile,
      });
      setLayoutNodePosition(draftLayout, board.id, autoPos);
      recordPlanPlacedRow(rowState, board.id, autoPos.y, preferredRow);
    }
    const expanded = mergeSectionAutoExpand({
      beforeLayout: beforeSnapshot, afterCanvas: progressiveCanvas,
      afterNodes: { [board.id]: draftLayout.nodes[board.id] }, beforeNodes: {}, devices,
    });
    for (const [nodeId, nodeVal] of Object.entries(expanded.after)) {
      if (nodeVal) setLayoutNodePosition(draftLayout, nodeId, nodeVal);
    }
  }
}

/** @param {{ item: any, parent: any, ownerAgentId: string | null, draftCanvas: any, draftLayout: any, state: any }} params */
function planSingleBoardItem({ item, parent, ownerAgentId, draftCanvas, draftLayout, state }) {
  const id = item.boardId;
  const explicitPosition = item.x !== undefined || item.y !== undefined;
  const hasAfter = item.after !== undefined;
  const hasRow = item.row !== undefined;
  const hasBranchOf = item.branchOf !== undefined;
  const hasPlacementHint = explicitPosition || hasAfter || hasRow || hasBranchOf;
  const existingIndex = draftCanvas.scenes.findIndex((/** @type {any} */ b) => b.id === id);
  const existingScene = existingIndex >= 0 ? draftCanvas.scenes[existingIndex] : null;
  const existingPos = Object.hasOwn(draftLayout.nodes, id) ? draftLayout.nodes[id] : null;
  const hasValidPos = Boolean(existingPos && Number.isFinite(existingPos.x) && Number.isFinite(existingPos.y));

  const afterBoard = hasAfter ? draftCanvas.scenes.find((/** @type {any} */ b) => b.id === item.after) : null;
  if (hasAfter && !afterBoard) throw planError('after 指定的参考画板不存在：' + item.after, 400);
  const branchOfBoard = hasBranchOf ? draftCanvas.scenes.find((/** @type {any} */ b) => b.id === item.branchOf) : null;
  if (hasBranchOf && !branchOfBoard) throw planError('branchOf 指定的分叉源画板不存在：' + item.branchOf, 400);

  if (existingScene && existingScene.source && existingScene.source.kind !== 'placeholder') {
    state.warnings.push({
      level: 'warning', path: `/canvas.json/scenes/${existingIndex}`, code: 'EXISTING_BOARD_PROTECTED',
      message: `画板「${id}」已存在真实页面源，已保留原 source 与坐标未覆盖`,
    });
    if (hasPlacementHint) {
      state.warnings.push({
        level: 'warning', path: `/layout.json/nodes/${id}`, code: 'POSITION_IGNORED',
        message: '画板位置由用户掌控，已忽略对已有画板传入的位置参数（x/y/after/row/branchOf）',
      });
    }
    state.placementSteps.push({ boardId: id, needsPlacement: false, applyExplicitPosition: false, applyAfter: null, applyRow: null, applyBranchOf: null });
    return;
  }

  let targetParent = parent;
  if (targetParent === undefined && hasAfter && afterBoard.parent !== undefined) targetParent = afterBoard.parent;
  else if (targetParent === undefined && hasBranchOf && branchOfBoard.parent !== undefined) targetParent = branchOfBoard.parent;

  if (existingScene) {
    const parentChanged = targetParent !== undefined && targetParent !== existingScene.parent;
    const updated = {
      ...existingScene, ...(parentChanged ? { parent: targetParent } : {}),
      source: existingScene.source ?? { kind: 'placeholder' }, 'x-agent-status': 'building',
      ...(ownerAgentId ? { 'x-agent-owner': ownerAgentId } : {}),
    };
    delete updated['x-agent-interrupted'];
    if (item.title !== undefined) updated.title = item.title;
    if (item.device !== undefined) updated.device = item.device;
    if (item.radius === null) delete updated.radius; else if (item.radius !== undefined) updated.radius = item.radius;
    if (item.theme !== undefined) updated.theme = item.theme;
    if (item.context !== undefined) {
      let mergedContext;
      try { mergedContext = mergeBoardContextPatch(existingScene.context, item.context); }
      catch (err) { throw planError(err instanceof Error ? err.message : String(err), 400); }
      if (mergedContext === undefined) delete updated.context; else updated.context = mergedContext;
    }
    draftCanvas.scenes[existingIndex] = updated;
    state.buildingBoardIds.push(id);
    if (parentChanged) { const gid = resolveCanvasBoardGroupId(draftCanvas, id); if (gid) state.placedGroups.add(gid); }
    if (hasValidPos && !parentChanged && hasPlacementHint) {
      state.warnings.push({
        level: 'warning', path: `/layout.json/nodes/${id}`, code: 'POSITION_IGNORED',
        message: '画板位置由用户掌控，已忽略对已有画板传入的位置参数（x/y/after/row/branchOf）',
      });
    }
    const needsPlacement = !hasValidPos || parentChanged;
    const applyAfter = needsPlacement && hasAfter ? item.after : null;
    const applyBranchOf = needsPlacement && hasBranchOf ? item.branchOf : null;
    if (applyAfter && (updated.parent ?? undefined) !== (afterBoard.parent ?? undefined)) throw planError(`after 指定的参考画板「${item.after}」与目标画板不在同一父容器内`, 400);
    if (applyBranchOf && (updated.parent ?? undefined) !== (branchOfBoard.parent ?? undefined)) throw planError(`branchOf 指定的分叉源画板「${item.branchOf}」与目标画板不在同一父容器内`, 400);
    state.placementSteps.push({
      boardId: id, needsPlacement, applyExplicitPosition: needsPlacement && explicitPosition,
      applyAfter, applyRow: needsPlacement && hasRow ? item.row : null, applyBranchOf, x: item.x, y: item.y,
    });
    return;
  }

  if (hasAfter && (targetParent ?? undefined) !== (afterBoard.parent ?? undefined)) throw planError(`after 指定的参考画板「${item.after}」与目标画板不在同一父容器内`, 400);
  if (hasBranchOf && (targetParent ?? undefined) !== (branchOfBoard.parent ?? undefined)) throw planError(`branchOf 指定的分叉源画板「${item.branchOf}」与目标画板不在同一父容器内`, 400);
  const board = /** @type {Record<string, any>} */ ({
    id, ...(targetParent !== undefined ? { parent: targetParent } : {}), ...(item.title !== undefined ? { title: item.title } : {}),
    source: { kind: 'placeholder' }, ...(item.device !== undefined ? { device: item.device } : {}),
    ...(item.radius !== undefined && item.radius !== null ? { radius: item.radius } : {}), ...(item.theme !== undefined ? { theme: item.theme } : {}),
    'x-agent-status': 'building', ...(ownerAgentId ? { 'x-agent-owner': ownerAgentId } : {}),
  });
  if (item.context !== undefined) {
    let mergedContext;
    try { mergedContext = mergeBoardContextPatch(undefined, item.context); }
    catch (err) { throw planError(err instanceof Error ? err.message : String(err), 400); }
    if (mergedContext !== undefined) board.context = mergedContext;
  }
  draftCanvas.scenes.push(board);
  state.buildingBoardIds.push(id);
  const gid = resolveCanvasBoardGroupId(draftCanvas, id);
  if (gid) state.placedGroups.add(gid);
  state.placementSteps.push({
    boardId: id, needsPlacement: true, applyExplicitPosition: explicitPosition,
    applyAfter: hasAfter ? item.after : null, applyRow: hasRow ? item.row : null,
    applyBranchOf: hasBranchOf ? item.branchOf : null, x: item.x, y: item.y,
  });
}

/** @param {{ priorCanvas: any, priorLayout: any, args: Record<string, any>, options?: { profile?: any, ownerAgentId?: string | null } }} params */
export function buildPlanBoardsDraft({ priorCanvas, priorLayout, args, options = {} }) {
  const { profile, ownerAgentId = null } = options;
  const { parent, parentTitle, parentKind, mode = 'sequential', boards: items } = args;
  validatePlanItems(items);

  const draftCanvas = structuredClone(priorCanvas);
  const draftLayout = structuredClone(priorLayout);
  const hadPriorNodes = priorLayout?.nodes !== undefined;
  draftCanvas.groups ??= []; draftCanvas.pages ??= []; draftCanvas.scenes ??= []; draftLayout.nodes ??= {};

  const pinned = computePinnedUnplacedNodes(priorCanvas, draftLayout, profile?.devices ?? {});
  if (pinned) Object.assign(draftLayout.nodes, pinned);

  /** @type {Set<string>} */ const targetIds = new Set();
  if (parent && (parentTitle !== undefined || parentKind !== undefined)) {
    const hasParent = draftCanvas.groups.some((/** @type {any} */ g) => g.id === parent)
      || draftCanvas.pages.some((/** @type {any} */ p) => p.id === parent);
    if (!hasParent) {
      const resolvedKind = parentKind ?? 'free';
      draftCanvas.groups.push({ id: parent, title: parentTitle ?? parent, kind: resolvedKind, ...(resolvedKind !== 'section' ? { nav: true } : {}) });
      targetIds.add(parent);
    }
  }

  const state = {
    warnings: /** @type {any[]} */ ([]),
    placementSteps: /** @type {any[]} */ ([]),
    buildingBoardIds: /** @type {string[]} */ ([]),
    placedGroups: new Set(),
  };
  for (const item of items) {
    targetIds.add(item.boardId);
    planSingleBoardItem({ item, parent, ownerAgentId, draftCanvas, draftLayout, state });
  }

  applySequentialLayoutPlan({ draftLayout, priorCanvas, finalCanvas: draftCanvas, placementSteps: state.placementSteps, profile });
  if (!hadPriorNodes && Object.keys(draftLayout.nodes).length === 0) delete draftLayout.nodes;
  const layoutChanged = !deepEqualJson(draftLayout, priorLayout);

  const finalBoardById = new Map(draftCanvas.scenes.map((/** @type {any} */ b) => [b.id, b]));
  const plannedBoards = items.map((/** @type {any} */ item) => finalBoardById.get(item.boardId)).filter(Boolean);
  /** @type {Record<string, any>} */ const positions = {};
  for (const item of items) {
    if (draftLayout.nodes && Object.hasOwn(draftLayout.nodes, item.boardId)) positions[item.boardId] = draftLayout.nodes[item.boardId];
  }

  return {
    draftCanvas, draftLayout, layoutChanged, placementSteps: state.placementSteps,
    warnings: state.warnings, buildingBoardIds: state.buildingBoardIds, placedGroupIds: [...state.placedGroups],
    targetIds: [...targetIds], mode, plannedBoards, positions,
    nextStepHint: buildPlanNextStepHint(mode, state.buildingBoardIds),
  };
}
