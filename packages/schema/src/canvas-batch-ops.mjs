// @ts-check
import {
  applyCascadeRemoveToDraft,
  applyRemoveElementToDraft,
  applyUpsertBoardToDraft,
  applyUpsertElementToDraft,
  applyUpsertLinkToDraft,
  computePinnedUnplacedNodes,
  computeStandardAutoPosition,
  deepEqualJson,
  expandDraftSections,
  isPlainRecord,
  mutationError,
  setLayoutNodePosition,
} from './canvas-mutation-ops.mjs';
import { computeLayoutAvoidance, resolveBoardSize } from './layout/index.mjs';

export const MAX_BATCH_MUTATE_OPS = 64;

/** @param {Record<string, any>} body */
export function collectBatchMutationOps(body) {
  /** @type {Array<{ tool: string, args: Record<string, any> }>} */ const ops = [];
  for (const [key, toolName] of [['sections', 'miyoo_upsert_section'], ['boards', 'miyoo_upsert_board'], ['links', 'miyoo_upsert_link'], ['elements', 'miyoo_upsert_element']]) {
    if (Array.isArray(body?.[key])) {
      for (const item of body[key]) {
        if (!isPlainRecord(item)) throw mutationError(`${key} 项必须是对象`, 400);
        ops.push({ tool: toolName, args: item });
      }
    }
  }
  if (Array.isArray(body?.ops)) {
    for (const item of body.ops) {
      if (!isPlainRecord(item) || typeof item.tool !== 'string' || !isPlainRecord(item.args)) {
        throw mutationError('ops 项必须包含字符串 tool 与对象 args', 400);
      }
      ops.push({ tool: item.tool, args: item.args });
    }
  }
  if (!ops.length) throw mutationError('batch_mutate 至少需要 1 项操作（ops / boards / links / sections / elements）', 400);
  if (ops.length > MAX_BATCH_MUTATE_OPS) throw mutationError(`单次 batch_mutate 最多支持 ${MAX_BATCH_MUTATE_OPS} 项操作`, 400);
  return ops;
}

/** @param {{ draftCanvas: any, draftLayout: any, opArgs: Record<string, any> }} params */
function applySectionMutation({ draftCanvas, draftLayout, opArgs }) {
  const id = opArgs.sectionId ?? opArgs.id;
  if (typeof id !== 'string' || !id.trim()) throw mutationError('section 缺少 sectionId/id', 400);
  const idx = draftCanvas.groups.findIndex((/** @type {any} */ g) => g.id === id);
  const prev = idx >= 0 ? draftCanvas.groups[idx] : { id, kind: opArgs.kind ?? 'section' };
  const next = {
    ...prev,
    ...(opArgs.title !== undefined ? { title: opArgs.title } : {}),
    ...(opArgs.parent !== undefined ? { parent: opArgs.parent } : {}),
    ...(opArgs.kind !== undefined ? { kind: opArgs.kind } : {}),
    ...(opArgs.radius !== undefined ? { radius: opArgs.radius } : {}),
    ...(opArgs.nav !== undefined ? { nav: opArgs.nav } : (prev.kind === 'section' || opArgs.parent ? {} : { nav: true })),
  };
  if (idx < 0) draftCanvas.groups.push(next); else draftCanvas.groups[idx] = next;
  let layoutOp = null;
  if (opArgs.x !== undefined || opArgs.y !== undefined || opArgs.w !== undefined || opArgs.h !== undefined) {
    setLayoutNodePosition(draftLayout, id, opArgs);
    layoutOp = { kind: 'upsert_section', sectionId: id, patchPos: { x: opArgs.x, y: opArgs.y, w: opArgs.w, h: opArgs.h } };
  }
  return { id, section: next, layoutOp };
}

/** @param {{ priorCanvas: any, priorLayout: any, ops: Array<{ tool: string, args: Record<string, any> }>, options?: { profile?: any, devices?: Record<string, any>, ownerAgentId?: string | null } }} params */
export function buildBatchMutationDraft({ priorCanvas, priorLayout, ops, options = {} }) {
  const { profile, devices = profile?.devices ?? {}, ownerAgentId = null } = options;
  const draftCanvas = structuredClone(priorCanvas);
  const draftLayout = structuredClone(priorLayout);
  const hadPriorNodes = priorLayout?.nodes !== undefined;
  const hadPriorElements = priorCanvas?.elements !== undefined;
  draftCanvas.groups ??= []; draftCanvas.pages ??= []; draftCanvas.scenes ??= []; draftCanvas.links ??= []; draftLayout.nodes ??= {};

  /** @type {Array<Record<string, any>>} */ const layoutOps = [];
  let layoutChanged = false;
  const pinned = computePinnedUnplacedNodes(priorCanvas, draftLayout, devices);
  if (pinned) { Object.assign(draftLayout.nodes, pinned); layoutChanged = true; layoutOps.push({ kind: 'pin_nodes', nodes: pinned }); }

  /** @type {any[]} */ const results = [], /** @type {any[]} */ warnings = [];
  /** @type {string[]} */ const rawBoardIds = [], /** @type {string[]} */ rawLinkIds = [], /** @type {string[]} */ rawSectionIds = [], /** @type {string[]} */ rawElementIds = [];
  /** @type {Set<string>} */ const targetIds = new Set(), /** @type {Set<string>} */ removedIds = new Set();
  const applied = { sections: 0, boards: 0, links: 0, removed: 0 };
  let appliedElements = 0;

  for (const op of ops) {
    const toolName = op.tool.startsWith('miyoo_') ? op.tool : `miyoo_${op.tool}`;
    const opArgs = op.args;
    if (toolName === 'miyoo_upsert_section') {
      const sec = applySectionMutation({ draftCanvas, draftLayout, opArgs });
      if (sec.layoutOp) { layoutChanged = true; layoutOps.push(sec.layoutOp); }
      rawSectionIds.push(sec.id); targetIds.add(sec.id); removedIds.delete(sec.id);
      applied.sections += 1; results.push({ tool: toolName, id: sec.id, section: sec.section });
      continue;
    }
    if (toolName === 'miyoo_upsert_board') {
      const up = applyUpsertBoardToDraft({ draftCanvas, draftLayout, args: opArgs, options: { profile, devices, ownerAgentId, strictSingleBoard: false } });
      if (up.layoutMutated) layoutChanged = true;
      if (up.layoutOp) layoutOps.push(up.layoutOp);
      warnings.push(...up.warnings);
      rawBoardIds.push(up.boardId); rawSectionIds.push(...up.createdSectionIds);
      targetIds.add(up.boardId); removedIds.delete(up.boardId);
      for (const sid of up.createdSectionIds) { targetIds.add(sid); removedIds.delete(sid); }
      applied.boards += 1; results.push({ tool: toolName, boardId: up.boardId, position: up.position });
      continue;
    }
    if (toolName === 'miyoo_upsert_link') {
      const linked = applyUpsertLinkToDraft({ draftCanvas, args: opArgs });
      rawLinkIds.push(linked.linkId); targetIds.add(linked.linkId); removedIds.delete(linked.linkId);
      applied.links += 1; results.push({ tool: toolName, linkId: linked.linkId });
      continue;
    }
    if (toolName === 'miyoo_upsert_element') {
      const upEl = applyUpsertElementToDraft({ draftCanvas, draftLayout, args: opArgs });
      if (upEl.layoutMutated) layoutChanged = true;
      if (upEl.layoutOp) layoutOps.push(upEl.layoutOp);
      rawElementIds.push(upEl.elementId); targetIds.add(upEl.elementId); removedIds.delete(upEl.elementId);
      appliedElements += 1;
      results.push({ tool: toolName, elementId: upEl.elementId, element: upEl.element, position: upEl.position });
      continue;
    }
    if (toolName === 'miyoo_remove_element') {
      const remEl = applyRemoveElementToDraft({ draftCanvas, draftLayout, args: opArgs });
      if (remEl.layoutMutated) layoutChanged = true;
      if (remEl.removedNodeIds.size) layoutOps.push({ kind: 'remove_nodes', nodeIds: [...remEl.removedNodeIds] });
      rawElementIds.push(remEl.elementId); removedIds.add(remEl.elementId); targetIds.delete(remEl.elementId);
      applied.removed += 1;
      results.push({ tool: toolName, removedId: remEl.elementId });
      continue;
    }
    if (toolName === 'miyoo_remove') {
      const removed = applyCascadeRemoveToDraft({ draftCanvas, draftLayout, args: opArgs });
      if (removed.layoutMutated) layoutChanged = true;
      if (removed.removedNodeIds.size) layoutOps.push({ kind: 'remove_nodes', nodeIds: [...removed.removedNodeIds] });
      rawBoardIds.push(...removed.removedBoardIds); rawSectionIds.push(...removed.removedSectionIds); rawLinkIds.push(...removed.removedLinkIds);
      if (removed.removedElementIds?.length) rawElementIds.push(...removed.removedElementIds);
      removedIds.add(opArgs.id);
      for (const nid of removed.removedNodeIds) removedIds.add(nid);
      for (const lid of removed.removedLinkIds) removedIds.add(lid);
      applied.removed += 1;
      results.push({ tool: toolName, removedId: opArgs.id, ...(removed.removedNodeIds.size ? { removedIds: [...removed.removedNodeIds] } : {}) });
      continue;
    }
    throw mutationError(`batch_mutate 不支持的操作工具：${op.tool}`, 400);
  }

  if (!hadPriorElements && Array.isArray(draftCanvas.elements) && draftCanvas.elements.length === 0) delete draftCanvas.elements;
  if (!hadPriorNodes && Object.keys(draftLayout.nodes).length === 0) delete draftLayout.nodes;
  if (layoutChanged && deepEqualJson(draftLayout, priorLayout)) layoutChanged = false;

  return {
    draftCanvas, draftLayout, layoutChanged, layoutOps,
    applied: appliedElements > 0 ? { ...applied, elements: appliedElements } : applied,
    results, warnings,
    boardIds: [...new Set(rawBoardIds)], linkIds: [...new Set(rawLinkIds)], sectionIds: [...new Set(rawSectionIds)],
    elementIds: [...new Set(rawElementIds)],
    targetIds: [...targetIds], removedIds: [...removedIds],
  };
}

/**
 * 当 layout.json 发生外部 ETag 冲突时，基于最新 latestCanvas 与 latestLayout 重放本批布局意图（绝不回退使用旧 priorCanvas）
 * @param {{ latestCanvas: any, latestLayout: any, draft: Record<string, any>, options?: { profile?: any, devices?: Record<string, any> } }} params
 */
export function realignBatchLayoutDraft({ latestCanvas, latestLayout, draft, options = {} }) {
  const { profile, devices = profile?.devices ?? {} } = options;
  const nextLayout = structuredClone(latestLayout);
  const hadPriorNodes = latestLayout?.nodes !== undefined;
  nextLayout.nodes ??= {};

  const pinned = computePinnedUnplacedNodes(latestCanvas, nextLayout, devices);
  if (pinned) {
    for (const [nid, pos] of Object.entries(pinned)) {
      if (!Object.hasOwn(nextLayout.nodes, nid)) nextLayout.nodes[nid] = pos;
    }
  }

  for (const op of draft.layoutOps ?? []) {
    if (op.kind === 'remove_nodes') {
      for (const nid of op.nodeIds ?? []) delete nextLayout.nodes[nid];
      if (nextLayout.view?.focus && (op.nodeIds ?? []).includes(nextLayout.view.focus)) delete nextLayout.view.focus;
      continue;
    }
    if (op.kind === 'upsert_section') {
      if ((latestCanvas.groups ?? []).some((/** @type {any} */ g) => g?.id === op.sectionId)) {
        setLayoutNodePosition(nextLayout, op.sectionId, op.patchPos);
      }
      continue;
    }
    if (op.kind === 'upsert_element') {
      if ((/** @type {Array<{ id?: string }>} */ (latestCanvas.elements ?? [])).some(el => el?.id === op.elementId)) {
        setLayoutNodePosition(nextLayout, op.elementId, op.patchPos);
      }
      continue;
    }
    if (op.kind === 'place_board') {
      const board = (latestCanvas.scenes ?? []).find((/** @type {any} */ b) => b?.id === op.boardId);
      if (!board) continue;
      if (op.mode === 'explicit') {
        const beforeLayout = structuredClone(nextLayout);
        setLayoutNodePosition(nextLayout, op.boardId, { x: op.x, y: op.y });
        expandDraftSections({ draftLayout: nextLayout, beforeLayout, canvas: latestCanvas, afterNodes: { [op.boardId]: nextLayout.nodes[op.boardId] }, devices });
      } else if (op.mode === 'auto') {
        delete nextLayout.nodes[op.boardId];
        const beforeLayout = structuredClone(nextLayout);
        const size = resolveBoardSize(board, latestCanvas, profile);
        const autoPos = computeStandardAutoPosition({
          boardId: op.boardId, parent: board.parent, after: op.after ?? null,
          w: size.w, h: size.h, canvas: latestCanvas, layout: nextLayout, profile,
        });
        setLayoutNodePosition(nextLayout, op.boardId, autoPos);
        expandDraftSections({ draftLayout: nextLayout, beforeLayout, canvas: latestCanvas, afterNodes: { [op.boardId]: autoPos }, devices });
      } else if (op.mode === 'avoidance' && op.beforeCanvasSnapshot) {
        const beforeLayout = structuredClone(nextLayout);
        const avoidance = computeLayoutAvoidance({ beforeCanvas: op.beforeCanvasSnapshot, afterCanvas: latestCanvas, layout: nextLayout, devices });
        expandDraftSections({ draftLayout: nextLayout, beforeLayout, canvas: latestCanvas, afterNodes: avoidance.after, beforeNodes: avoidance.before, devices });
      }
    }
  }

  if (!hadPriorNodes && Object.keys(nextLayout.nodes).length === 0) delete nextLayout.nodes;
  const layoutChanged = !deepEqualJson(nextLayout, latestLayout);
  const results = (draft.results ?? []).map((/** @type {any} */ r) => {
    if (r?.tool === 'miyoo_upsert_board' && r.boardId) return { ...r, position: nextLayout.nodes?.[r.boardId] ?? null };
    if (r?.tool === 'miyoo_upsert_element' && r.elementId) return { ...r, position: nextLayout.nodes?.[r.elementId] ?? null };
    return r;
  });
  return { draftLayout: nextLayout, layoutChanged, results };
}
