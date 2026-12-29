// @ts-check
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { patch, read, validate, validateDocument, write } from '@miyoo/schema';
import { boardLocalPosition, createSceneModel } from '@miyoo/schema/layout';
import { autoBindSessionGroup, resolveBoardGroupId } from '@miyoo/server/agent-sessions';
import { recordLayoutWriteJournal } from '@miyoo/server/layout-guard';
import { BUILDING_LEASE_TTL_MS, sanitizeDisplayName } from '@miyoo/server/presence';
import { projectIdFor, resolveSafeLocalProfileDir } from '@miyoo/server/project-location';
import { logMcpStderr } from '../stderr-log.mjs';
import {
  computeAutoPosition,
  mergeSectionAutoExpand,
  recordPlacedRow,
  resolveBoardSize,
  resolveContainerRowState,
} from '../layout-helper.mjs';
import { normalizeContextPatch } from './board-context.mjs';
import {
  agentId, boardId, checkDiagnostics, enumeration, label, name, number, object,
  projectFiles, readLayout, readOptionalProfile, resolveEffectiveProfileDir,
  retryConflict, title, tool, updatePosition,
} from './common.mjs';

const PLAN_MAX_BOARDS = 20;
export const themeSchema = { type: 'string', minLength: 1, maxLength: 40 };

/** @param {any} canvas @param {any} layoutData @param {Record<string, any>} [devices] @param {Set<string> | null} [excludeIds] */
export function computePinnedUnplacedNodes(canvas, layoutData, devices = {}, excludeIds = null) {
  const scenes = canvas?.scenes ?? [];
  const nodes = layoutData?.nodes ?? {};
  const unplacedScenes = scenes.filter((/** @type {any} */ scene) => {
    if (!scene?.id || excludeIds?.has(scene.id)) return false;
    const existing = Object.hasOwn(nodes, scene.id) ? nodes[scene.id] : null;
    return !existing || !Number.isFinite(existing.x) || !Number.isFinite(existing.y);
  });
  if (!unplacedScenes.length) return null;
  const model = createSceneModel(canvas, layoutData ?? { nodes: {} }, devices);
  const pinned = /** @type {Record<string, any>} */ ({});
  for (const scene of unplacedScenes) {
    const board = model.boards.get(scene.id);
    if (!board) continue;
    const local = boardLocalPosition(model, board, board);
    if (!Number.isFinite(local.x) || !Number.isFinite(local.y)) continue;
    const prev = Object.hasOwn(nodes, scene.id) && object(nodes[scene.id]) ? nodes[scene.id] : {};
    pinned[scene.id] = { ...prev, x: Math.round(local.x), y: Math.round(local.y) };
  }
  return Object.keys(pinned).length ? pinned : null;
}

/** @param {string} projectRoot @param {string | undefined} profileOpt @param {string | undefined} miyooHomeDir */
export async function resolveSafeJournalDir(projectRoot, profileOpt, miyooHomeDir) {
  const rawJournalDir = resolveEffectiveProfileDir(projectRoot, profileOpt, miyooHomeDir);
  try {
    const { profileDir } = await resolveSafeLocalProfileDir(projectRoot, rawJournalDir);
    return profileDir;
  } catch {
    return null;
  }
}

/** @param {{ canvas: any, layoutFile: string, profile: any, journalDir: string | null, excludeIds?: Set<string> | null }} params */
export async function pinUnplacedBoardsInLayout({ canvas, layoutFile, profile, journalDir, excludeIds = null }) {
  if (!canvas?.scenes?.length) return false;
  return retryConflict(async () => {
    const { data, etag } = await readLayout(layoutFile);
    const pinned = computePinnedUnplacedNodes(canvas, data, profile?.devices ?? {}, excludeIds);
    if (!pinned) return false;
    const nextLayout = { ...data, nodes: { ...(data.nodes ?? {}), ...pinned } };
    checkDiagnostics(validateDocument('layout', nextLayout));
    const written = await write(layoutFile, nextLayout, { expectedEtag: etag });
    if (journalDir) await /** @type {any} */ (recordLayoutWriteJournal)(journalDir, written.etag, 'mcp');
    return true;
  });
}

/** @param {{ deviceSchema: any, radiusSchema: any, contextSchema: any }} params */
export function createPlanBoardsTool({ deviceSchema, radiusSchema, contextSchema }) {
  const boardItemSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['boardId'],
    properties: {
      boardId,
      title,
      device: deviceSchema,
      radius: radiusSchema,
      theme: { ...themeSchema, description: '可选主题名（如 light / dark）。' },
      context: contextSchema,
      after: { ...boardId, description: '语义相对定位：紧跟指定同容器参考画板（含本批前序画板）右侧落位；与 x/y、row、branchOf 互斥。' },
      row: { type: 'integer', minimum: 0, maximum: 50, description: '可选行号（非负整数）：0 表示第一排核心主线流程（从左往右），1、2... 表示下方分支/二级子页/异常态行；与 after、x/y 互斥。' },
      branchOf: { ...boardId, description: '可选分叉来源画板 ID（含本批前序或同容器已有画板）：未显式传 row 时自动分配到下一行（同源多分支依次往下分行）且 X 对齐分叉源；与 after、x/y 互斥。' },
      x: { ...number, description: '不推荐主动传入；仅对新画板生效（与 after/row/branchOf 互斥），优先省略由容器自动整齐排开。' },
      y: { ...number, description: '不推荐主动传入；仅对新画板生效（与 after/row/branchOf 互斥），优先省略由容器自动整齐排开。' },
    },
  };
  return tool(
    'miyoo_plan_boards',
    '仅在从零编写或大改多页新代码、需要展示逐页编码进度时使用：一次性批量先摆好全部空画板（placeholder + x-agent-status: "building"）并自动整齐排布不重叠。严禁对项目代码中已存在的页面先铺空占位板，也严禁在等待用户确认服务期间先落空板（已有页面必须先落盘本机服务，再用 miyoo_batch_mutate 或 miyoo_upsert_board 直接写入真实 source）。排版铁律：从真实上游入口页起排，第一排（row: 0）固定定位核心主线流程从左往右排布；分支流程、弹窗/二级子页、异常/辅助状态页必须通过 branchOf 或 row: 1, 2... 往下分多行排布，禁止把所有页面无脑排成一长排（未传行号且单行超 5 块将自动折行）。串行逐页做选 mode="sequential"（默认，先点亮第 1 块，每写完 1 页调 miyoo_upsert_board 点亮后光标自动接力下一块）；并行一起做选 mode="parallel"（一次同时点亮全部流光与光标，各页写完各自点亮）。已有真实画板不会被覆盖 source 与坐标。',
    {
      parent: { ...boardId, description: '推荐。目标顶层左侧导航场景（role="scene"）、子分组 Section 或页面 ID；无匹配时搭配 parentTitle 自动新建顶层场景。' },
      parentTitle: { ...title, description: '当 parent 不存在时，用于自动新建顶层导航场景（nav: true）的标题。' },
      parentKind: enumeration('flow', 'state', 'free'),
      mode: { ...enumeration('sequential', 'parallel'), description: '节奏模式：sequential（默认，串行逐页做，先亮第 1 块并在完工后自动接力）或 parallel（并行一起做，全部同亮）。' },
      boards: {
        type: 'array',
        minItems: 1,
        maxItems: PLAN_MAX_BOARDS,
        maxDepth: 7,
        maxProperties: 32,
        maxBytes: 32768,
        maxStringLength: 1024,
        items: boardItemSchema,
        description: `待先摆的空画板列表（1–${PLAN_MAX_BOARDS} 项），按顺序整齐排开不重叠。`,
      },
      agentId,
      agentName: name,
      label,
    },
    ['boards'],
  );
}

/** @param {any} ctx */
export function ensurePlanState(ctx) {
  if (!ctx.plannedQueues) ctx.plannedQueues = new Map();
  if (!ctx.activeGeneratingTargets) ctx.activeGeneratingTargets = new Map();
  if (!ctx.noAutoRelayBoards) ctx.noAutoRelayBoards = new Map();
  return {
    plannedQueues: ctx.plannedQueues,
    activeGenerating: ctx.activeGeneratingTargets,
    noAutoRelay: ctx.noAutoRelayBoards,
  };
}

/** @param {any} ctx @param {string} effectiveAgentId @param {string[]} boardIds */
export function recordPlannedQueue(ctx, effectiveAgentId, boardIds) {
  if (!effectiveAgentId || !boardIds.length) return;
  const { plannedQueues, noAutoRelay } = ensurePlanState(ctx);
  const existing = plannedQueues.get(effectiveAgentId) ?? [];
  const merged = [...existing];
  const blocked = noAutoRelay.get(effectiveAgentId);
  for (const id of boardIds) {
    if (!merged.includes(id)) merged.push(id);
    blocked?.delete(id);
  }
  if (blocked?.size === 0) noAutoRelay.delete(effectiveAgentId);
  plannedQueues.set(effectiveAgentId, merged);
}

/** @param {any} ctx @param {string} effectiveAgentId */
export function clearPlannedQueue(ctx, effectiveAgentId) {
  if (!effectiveAgentId) return;
  ensurePlanState(ctx).plannedQueues.delete(effectiveAgentId);
}

/** @param {any} ctx @param {string} effectiveAgentId @param {string[]} boardIds */
export function markNoAutoRelay(ctx, effectiveAgentId, boardIds) {
  if (!effectiveAgentId || !boardIds.length) return;
  const { noAutoRelay } = ensurePlanState(ctx);
  let set = noAutoRelay.get(effectiveAgentId);
  if (!set) {
    set = new Set();
    noAutoRelay.set(effectiveAgentId, set);
  }
  for (const id of boardIds) set.add(id);
}

/** @param {any} ctx @param {string} effectiveAgentId @param {string[]} boardIds */
export function markActiveGenerating(ctx, effectiveAgentId, boardIds) {
  if (!effectiveAgentId || !boardIds.length) return;
  const { activeGenerating } = ensurePlanState(ctx);
  let set = activeGenerating.get(effectiveAgentId);
  if (!set) {
    set = new Set();
    activeGenerating.set(effectiveAgentId, set);
  }
  for (const id of boardIds) set.add(id);
}

/** @param {any} ctx @param {string} effectiveAgentId @param {string} boardIdValue */
export function isActiveGenerating(ctx, effectiveAgentId, boardIdValue) {
  if (!effectiveAgentId || !boardIdValue) return false;
  return Boolean(ensurePlanState(ctx).activeGenerating.get(effectiveAgentId)?.has(boardIdValue));
}

/** @param {any} ctx @param {string} effectiveAgentId @param {string[]} boardIds */
export function clearActiveGenerating(ctx, effectiveAgentId, boardIds) {
  if (!effectiveAgentId || !boardIds.length) return;
  const { activeGenerating } = ensurePlanState(ctx);
  const set = activeGenerating.get(effectiveAgentId);
  if (!set) return;
  for (const id of boardIds) set.delete(id);
  if (set.size === 0) activeGenerating.delete(effectiveAgentId);
}

/** @param {any} ctx @param {Iterable<string>} removedIds */
export function removeBoardsFromPlanState(ctx, removedIds) {
  const removedSet = new Set(removedIds);
  if (!removedSet.size) return;
  const { plannedQueues, activeGenerating, noAutoRelay } = ensurePlanState(ctx);
  for (const [aid, queue] of plannedQueues.entries()) {
    const next = queue.filter((/** @type {any} */ id) => !removedSet.has(id));
    if (next.length) plannedQueues.set(aid, next);
    else plannedQueues.delete(aid);
  }
  for (const [aid, set] of activeGenerating.entries()) {
    for (const id of removedSet) set.delete(id);
    if (set.size === 0) activeGenerating.delete(aid);
  }
  for (const [aid, set] of noAutoRelay.entries()) {
    for (const id of removedSet) set.delete(id);
    if (set.size === 0) noAutoRelay.delete(aid);
  }
}

/** @param {any} ctx @param {string} effectiveAgentId @param {any} writtenCanvas */
export function pickNextPlannedBoard(ctx, effectiveAgentId, writtenCanvas) {
  if (!effectiveAgentId || !writtenCanvas) return null;
  const { plannedQueues, activeGenerating } = ensurePlanState(ctx);
  if (!plannedQueues.has(effectiveAgentId)) return null;
  const activeSet = activeGenerating.get(effectiveAgentId);
  const sceneById = new Map((writtenCanvas.scenes ?? []).map((/** @type {any} */ scene) => [scene.id, scene]));
  /** @param {any} board */
  const isBuildingPlaceholder = board => Boolean(
    board
    && board['x-agent-status'] === 'building'
    && (!board.source || board.source.kind === 'placeholder'),
  );
  const rawQueue = plannedQueues.get(effectiveAgentId) ?? [];
  const prunedQueue = rawQueue.filter((/** @type {any} */ id) => isBuildingPlaceholder(sceneById.get(id)));
  if (prunedQueue.length) plannedQueues.set(effectiveAgentId, prunedQueue);
  else plannedQueues.delete(effectiveAgentId);

  for (const candidateId of prunedQueue) {
    const candidate = sceneById.get(candidateId);
    if (isBuildingPlaceholder(candidate) && !activeSet?.has(candidate.id)) {
      return { board: candidate, groupId: resolveBoardGroupId(writtenCanvas, candidate.id) };
    }
  }
  return null;
}

/** @param {any} ctx @param {string} effectiveAgentId @param {any} writtenCanvas @param {string} finishedBoardId @param {string | null} finishedGroupId */
export function pickNextRelayBoard(ctx, effectiveAgentId, writtenCanvas, finishedBoardId, finishedGroupId) {
  if (!writtenCanvas) return null;
  const { plannedQueues, activeGenerating, noAutoRelay } = ensurePlanState(ctx);
  const activeSet = effectiveAgentId ? activeGenerating.get(effectiveAgentId) : null;
  activeSet?.delete(finishedBoardId);

  const sceneById = new Map((writtenCanvas.scenes ?? []).map((/** @type {any} */ scene) => [scene.id, scene]));
  /** @param {any} board */
  const isBuildingPlaceholder = board => Boolean(
    board
    && board.id !== finishedBoardId
    && board['x-agent-status'] === 'building'
    && (!board.source || board.source.kind === 'placeholder'),
  );
  /** @param {any} board */
  const isEligible = board => isBuildingPlaceholder(board) && !activeSet?.has(board.id);

  if (effectiveAgentId && plannedQueues.has(effectiveAgentId)) {
    const rawQueue = plannedQueues.get(effectiveAgentId) ?? [];
    const prunedQueue = rawQueue.filter((/** @type {any} */ id) => id !== finishedBoardId && isBuildingPlaceholder(sceneById.get(id)));
    if (prunedQueue.length) plannedQueues.set(effectiveAgentId, prunedQueue);
    else plannedQueues.delete(effectiveAgentId);

    for (const candidateId of prunedQueue) {
      const candidate = sceneById.get(candidateId);
      if (isEligible(candidate)) {
        return { board: candidate, groupId: resolveBoardGroupId(writtenCanvas, candidate.id) };
      }
    }
    // 串行队列命中并耗尽末板时直接返回 null，不穿透扫描同容器其余 building 画板。
    return null;
  }

  if (effectiveAgentId && noAutoRelay.get(effectiveAgentId)?.has(finishedBoardId)) {
    const blocked = noAutoRelay.get(effectiveAgentId);
    blocked.delete(finishedBoardId);
    if (blocked.size === 0) noAutoRelay.delete(effectiveAgentId);
    return null;
  }

  const finishedBoard = sceneById.get(finishedBoardId);
  const finishedParent = finishedBoard?.parent ?? null;
  for (const scene of writtenCanvas.scenes ?? []) {
    if (!isEligible(scene)) continue;
    const candidateGroupId = resolveBoardGroupId(writtenCanvas, scene.id);
    const sameContainer = finishedGroupId
      ? candidateGroupId === finishedGroupId
      : (candidateGroupId === null && (scene.parent ?? null) === finishedParent);
    if (sameContainer) {
      return { board: scene, groupId: candidateGroupId };
    }
  }
  return null;
}

/** @param {string} mode @param {string[]} buildingBoardIds */
export function buildPlanNextStepHint(mode, buildingBoardIds) {
  if (!buildingBoardIds.length) {
    return '本次规划的画板均已存在真实页面，未覆盖原内容与坐标。';
  }
  if (mode === 'parallel') {
    return '已按并行模式一次摆好全部空画板并同时点亮流光与光标。各页面完工后请各自立刻调用 miyoo_upsert_board 传入真实 url 与 x-agent-status: "ready" 点亮对应画板。';
  }
  return `已按串行模式摆好 ${buildingBoardIds.length} 块空画板并点亮第 1 块「${buildingBoardIds[0]}」。请写完第 1 页代码后立刻调用 miyoo_upsert_board 传入真实 url 与 x-agent-status: "ready" 点亮该板，光标会自动接力到下一块空画板；复用已运行开发服热更新，切勿全部写完再一起点亮。`;
}

/** @param {any[]} items */
function validatePlanItems(items) {
  const seen = new Set();
  for (const item of items) {
    if (seen.has(item.boardId)) {
      throw new Error('boards 包含重复的 boardId：' + item.boardId);
    }
    seen.add(item.boardId);
    const hasExplicit = item.x !== undefined || item.y !== undefined;
    const hasAfter = item.after !== undefined;
    const hasRow = item.row !== undefined;
    const hasBranchOf = item.branchOf !== undefined;
    if ((hasAfter || hasRow || hasBranchOf) && hasExplicit) {
      throw new Error('after/row/branchOf 与 x/y 不能同时传入，请优先使用语义定位参数');
    }
    if (hasAfter && (hasRow || hasBranchOf)) {
      throw new Error('after 与 row/branchOf 不能同时传入');
    }
    if (hasAfter && item.after === item.boardId) {
      throw new Error('after 不能指向当前画板自身：' + item.boardId);
    }
    if (hasBranchOf && item.branchOf === item.boardId) {
      throw new Error('branchOf 不能指向当前画板自身：' + item.boardId);
    }
  }
}

/** @param {{ draftLayout: any, priorCanvas: any, finalCanvas: any, placementSteps: any[], profile: any }} params */
function applySequentialLayoutPlan({ draftLayout, priorCanvas, finalCanvas, placementSteps, profile }) {
  const placedIds = new Set(priorCanvas.scenes?.map((/** @type {any} */ s) => s.id) ?? []);
  const progressiveScenes = [...(priorCanvas.scenes ?? [])];
  const devices = profile?.devices ?? {};
  const containerRowStates = new Map();

  for (const step of placementSteps) {
    const board = finalCanvas.scenes.find((/** @type {any} */ s) => s.id === step.boardId);
    if (!board) continue;
    if (!placedIds.has(board.id)) {
      progressiveScenes.push(board);
      placedIds.add(board.id);
    } else {
      const idx = progressiveScenes.findIndex(s => s.id === board.id);
      if (idx >= 0) progressiveScenes[idx] = board;
    }
    if (!step.needsPlacement) continue;

    const parentKey = board.parent ?? '__root__';
    const rowState = resolveContainerRowState(containerRowStates, parentKey, progressiveScenes, draftLayout);
    const progressiveCanvas = { ...finalCanvas, scenes: progressiveScenes };
    const beforeSnapshot = structuredClone(draftLayout);
    if (step.applyExplicitPosition) {
      updatePosition(draftLayout, { boardId: board.id, x: step.x, y: step.y });
      if (Number.isFinite(step.y)) recordPlacedRow(rowState, board.id, step.y);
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
      const autoPos = computeAutoPosition({
        boardId: board.id,
        parent: board.parent,
        after: step.applyAfter,
        row: step.applyRow ?? null,
        branchOf: step.applyBranchOf ?? null,
        rowIndexById: rowState.rowIndexById,
        branchIndex,
        w: size.w,
        h: size.h,
        canvas: progressiveCanvas,
        layout: draftLayout,
        profile,
      });
      updatePosition(draftLayout, { boardId: board.id, ...autoPos });
      recordPlacedRow(rowState, board.id, autoPos.y, preferredRow);
    }
    const expanded = mergeSectionAutoExpand({
      beforeLayout: beforeSnapshot,
      afterCanvas: progressiveCanvas,
      afterNodes: { [board.id]: draftLayout.nodes[board.id] },
      beforeNodes: {},
      devices,
    });
    for (const [nodeId, nodeVal] of Object.entries(expanded.after)) {
      if (nodeVal) updatePosition(draftLayout, { boardId: nodeId, ...nodeVal });
    }
  }
}

/** @param {any} file @param {Record<string, any>} args @param {string | undefined} profileOpt @param {string | undefined} miyooHomeDir @param {((canvasDoc: any, rootDir: string, meta: any) => void) | null} [onBoardsWritten] @param {string | null} [ownerAgentId] */
export async function planBoards(file, args, profileOpt, miyooHomeDir, onBoardsWritten = null, ownerAgentId = null) {
  const { parent, parentTitle, parentKind, mode = 'sequential', boards: items } = args;
  validatePlanItems(items);

  const canvasFile = await file('canvas');
  const layoutFile = await file('layout');
  const { profileDir, profile } = await readOptionalProfile(file.projectRoot, profileOpt, miyooHomeDir);
  const journalDir = await resolveSafeJournalDir(file.projectRoot, profileOpt, miyooHomeDir);

  let warnings = /** @type {any[]} */ ([]);
  let placementSteps = /** @type {any[]} */ ([]);
  let priorCanvasSnapshot = /** @type {any} */ (null);
  let buildingBoardIds = /** @type {string[]} */ ([]);
  let placedGroupIds = /** @type {string[]} */ ([]);
  let initialLayoutNodes = /** @type {Record<string, any>} */ ({});

  const result = await retryConflict(async () => {
    const { data: priorCanvas, etag } = await read(canvasFile);
    const rawLayout = await readLayout(layoutFile);
    const pinnedPreview = computePinnedUnplacedNodes(priorCanvas, rawLayout.data, profile?.devices ?? {});
    const currentLayout = pinnedPreview
      ? { ...rawLayout, data: { ...rawLayout.data, nodes: { ...(rawLayout.data.nodes ?? {}), ...pinnedPreview } } }
      : rawLayout;
    initialLayoutNodes = currentLayout.data.nodes ?? {};

    let attemptWarnings = /** @type {any[]} */ ([]);
    let attemptSteps = /** @type {any[]} */ ([]);
    let attemptBuildingIds = /** @type {string[]} */ ([]);
    let attemptPlacedGroups = new Set();

    const written = await patch(canvasFile, async canvas => {
      checkDiagnostics(validateDocument('canvas', canvas));
      canvas.scenes ??= [];
      if (parent && (parentTitle !== undefined || parentKind !== undefined)) {
        const hasGroup = (canvas.groups ?? []).some((/** @type {any} */ item) => item.id === parent);
        const hasPage = (canvas.pages ?? []).some((/** @type {any} */ item) => item.id === parent);
        if (!hasGroup && !hasPage) {
          canvas.groups ??= [];
          const resolvedKind = parentKind ?? 'free';
          canvas.groups.push({
            id: parent,
            title: parentTitle ?? parent,
            kind: resolvedKind,
            ...(resolvedKind !== 'section' ? { nav: true } : {}),
          });
        }
      }

      const collected = [];
      const steps = [];
      const buildingIds = [];
      const placedGroups = new Set();

      for (const item of items) {
        const id = item.boardId;
        const explicitPosition = item.x !== undefined || item.y !== undefined;
        const hasAfter = item.after !== undefined;
        const hasRow = item.row !== undefined;
        const hasBranchOf = item.branchOf !== undefined;
        const hasPlacementHint = explicitPosition || hasAfter || hasRow || hasBranchOf;
        const existingIndex = canvas.scenes.findIndex((/** @type {any} */ b) => b.id === id);
        const existingScene = existingIndex >= 0 ? canvas.scenes[existingIndex] : null;
        const existingPos = Object.hasOwn(currentLayout.data.nodes ?? {}, id) ? currentLayout.data.nodes[id] : null;
        const hasValidPos = Boolean(existingPos && Number.isFinite(existingPos.x) && Number.isFinite(existingPos.y));

        const afterBoard = hasAfter ? canvas.scenes.find((/** @type {any} */ b) => b.id === item.after) : null;
        if (hasAfter && !afterBoard) {
          throw new Error('after 指定的参考画板不存在：' + item.after);
        }
        const branchOfBoard = hasBranchOf ? canvas.scenes.find((/** @type {any} */ b) => b.id === item.branchOf) : null;
        if (hasBranchOf && !branchOfBoard) {
          throw new Error('branchOf 指定的分叉源画板不存在：' + item.branchOf);
        }

        if (existingScene) {
          const hasRealSource = Boolean(existingScene.source && existingScene.source.kind !== 'placeholder');
          if (hasRealSource) {
            collected.push({
              level: 'warning',
              path: `/canvas.json/scenes/${existingIndex}`,
              code: 'EXISTING_BOARD_PROTECTED',
              message: `画板「${id}」已存在真实页面源，已保留原 source 与坐标未覆盖`,
            });
            if (hasPlacementHint) {
              collected.push({
                level: 'warning',
                path: `/layout.json/nodes/${id}`,
                code: 'POSITION_IGNORED',
                message: '画板位置由用户掌控，已忽略对已有画板传入的位置参数（x/y/after/row/branchOf）',
              });
            }
            steps.push({ boardId: id, needsPlacement: false, applyExplicitPosition: false, applyAfter: null, applyRow: null, applyBranchOf: null });
            continue;
          }

          // Existing placeholder board: apply parent change if requested, preserve coordinates when staying in same parent.
          let targetParent = parent;
          if (targetParent === undefined && hasAfter && afterBoard.parent !== undefined) {
            targetParent = afterBoard.parent;
          } else if (targetParent === undefined && hasBranchOf && branchOfBoard.parent !== undefined) {
            targetParent = branchOfBoard.parent;
          }
          const parentChanged = targetParent !== undefined && targetParent !== existingScene.parent;
          const updated = {
            ...existingScene,
            ...(parentChanged ? { parent: targetParent } : {}),
            source: existingScene.source ?? { kind: 'placeholder' },
            'x-agent-status': 'building',
            ...(ownerAgentId ? { 'x-agent-owner': ownerAgentId } : {}),
          };
          delete updated['x-agent-interrupted'];
          if (item.title !== undefined) updated.title = item.title;
          if (item.device !== undefined) updated.device = item.device;
          if (item.radius === null) delete updated.radius;
          else if (item.radius !== undefined) updated.radius = item.radius;
          if (item.theme !== undefined) updated.theme = item.theme;
          if (item.context !== undefined) {
            const mergedContext = normalizeContextPatch(existingScene.context, item.context);
            if (mergedContext === null) delete updated.context;
            else updated.context = mergedContext;
          }
          canvas.scenes[existingIndex] = updated;
          buildingIds.push(id);
          if (parentChanged) {
            const gid = resolveBoardGroupId(canvas, id);
            if (gid) placedGroups.add(gid);
          }

          if (hasValidPos && !parentChanged && hasPlacementHint) {
            collected.push({
              level: 'warning',
              path: `/layout.json/nodes/${id}`,
              code: 'POSITION_IGNORED',
              message: '画板位置由用户掌控，已忽略对已有画板传入的位置参数（x/y/after/row/branchOf）',
            });
          }
          const needsPlacement = !hasValidPos || parentChanged;
          const applyAfter = needsPlacement && hasAfter ? item.after : null;
          const applyBranchOf = needsPlacement && hasBranchOf ? item.branchOf : null;
          if (applyAfter && (updated.parent ?? undefined) !== (afterBoard.parent ?? undefined)) {
            throw new Error(`after 指定的参考画板「${item.after}」与目标画板不在同一父容器内`);
          }
          if (applyBranchOf && (updated.parent ?? undefined) !== (branchOfBoard.parent ?? undefined)) {
            throw new Error(`branchOf 指定的分叉源画板「${item.branchOf}」与目标画板不在同一父容器内`);
          }
          steps.push({
            boardId: id,
            needsPlacement,
            applyExplicitPosition: needsPlacement && explicitPosition,
            applyAfter,
            applyRow: needsPlacement && hasRow ? item.row : null,
            applyBranchOf,
            x: item.x,
            y: item.y,
          });
          continue;
        }

        // Brand-new placeholder board.
        let targetParent = parent;
        if (targetParent === undefined && hasAfter && afterBoard.parent !== undefined) {
          targetParent = afterBoard.parent;
        } else if (targetParent === undefined && hasBranchOf && branchOfBoard.parent !== undefined) {
          targetParent = branchOfBoard.parent;
        }
        if (hasAfter && (targetParent ?? undefined) !== (afterBoard.parent ?? undefined)) {
          throw new Error(`after 指定的参考画板「${item.after}」与目标画板不在同一父容器内`);
        }
        if (hasBranchOf && (targetParent ?? undefined) !== (branchOfBoard.parent ?? undefined)) {
          throw new Error(`branchOf 指定的分叉源画板「${item.branchOf}」与目标画板不在同一父容器内`);
        }

        const board = /** @type {Record<string, any>} */ ({
          id,
          ...(targetParent !== undefined ? { parent: targetParent } : {}),
          ...(item.title !== undefined ? { title: item.title } : {}),
          source: { kind: 'placeholder' },
          ...(item.device !== undefined ? { device: item.device } : {}),
          ...(item.radius !== undefined && item.radius !== null ? { radius: item.radius } : {}),
          ...(item.theme !== undefined ? { theme: item.theme } : {}),
          'x-agent-status': 'building',
          ...(ownerAgentId ? { 'x-agent-owner': ownerAgentId } : {}),
        });
        if (item.context !== undefined) {
          const mergedContext = normalizeContextPatch(undefined, item.context);
          if (mergedContext !== null) board.context = mergedContext;
        }
        canvas.scenes.push(board);
        buildingIds.push(id);
        const gid = resolveBoardGroupId(canvas, id);
        if (gid) placedGroups.add(gid);

        steps.push({
          boardId: id,
          needsPlacement: true,
          applyExplicitPosition: explicitPosition,
          applyAfter: hasAfter ? item.after : null,
          applyRow: hasRow ? item.row : null,
          applyBranchOf: hasBranchOf ? item.branchOf : null,
          x: item.x,
          y: item.y,
        });
      }

      const draftLayout = structuredClone(currentLayout.data);
      applySequentialLayoutPlan({
        draftLayout,
        priorCanvas,
        finalCanvas: canvas,
        placementSteps: steps,
        profile,
      });

      const diagnostics = await validate(
        {
          canvas,
          layout: draftLayout,
          ...(profile !== undefined && { profile }),
        },
        {
          origin: profile !== undefined ? 'local' : 'repo',
          profileDir: profileDir ?? '.',
          descDir: path.dirname(canvasFile),
          realpath,
        },
      );
      checkDiagnostics(diagnostics.filter(d => !d.path.startsWith('/profile.json')));

      if (pinnedPreview) {
        await pinUnplacedBoardsInLayout({ canvas: priorCanvas, layoutFile, profile, journalDir });
      }
      attemptWarnings = collected;
      attemptSteps = steps;
      attemptBuildingIds = buildingIds;
      attemptPlacedGroups = placedGroups;
    }, { expectedEtag: etag });

    priorCanvasSnapshot = priorCanvas;
    warnings = attemptWarnings;
    placementSteps = attemptSteps;
    buildingBoardIds = attemptBuildingIds;
    placedGroupIds = [...attemptPlacedGroups];
    return written;
  });

  const needsAnyLayoutWrite = placementSteps.some(step => step.needsPlacement);
  let layoutNodes = initialLayoutNodes;
  if (needsAnyLayoutWrite) {
    try {
      const writtenLayout = await retryConflict(async () => {
        const latestCanvas = await read(canvasFile);
        const { data, etag } = await readLayout(layoutFile);
        checkDiagnostics(validateDocument('layout', data));
        applySequentialLayoutPlan({
          draftLayout: data,
          priorCanvas: priorCanvasSnapshot,
          finalCanvas: latestCanvas.data,
          placementSteps,
          profile,
        });
        const written = await write(layoutFile, data, { expectedEtag: etag });
        if (journalDir) await /** @type {any} */ (recordLayoutWriteJournal)(journalDir, written.etag, 'mcp');
        return written;
      });
      layoutNodes = writtenLayout.data.nodes ?? {};
    } catch (error) {
      throw new Error('批量画板已写入，布局写入失败。可重试同一调用。' + (error instanceof Error ? error.message : String(error)));
    }
  }

  const finalBoardById = new Map(result.data.scenes.map((/** @type {any} */ b) => [b.id, b]));
  const plannedBoards = items.map((/** @type {any} */ item) => finalBoardById.get(item.boardId)).filter(Boolean);
  const positions = /** @type {Record<string, any>} */ ({});
  for (const item of items) {
    if (Object.hasOwn(layoutNodes, item.boardId)) {
      positions[item.boardId] = layoutNodes[item.boardId];
    }
  }

  onBoardsWritten?.(result.data, file.projectRoot, {
    mode,
    buildingBoardIds,
    placedGroupIds,
  });

  return {
    boards: plannedBoards,
    positions,
    mode,
    nextStepHint: buildPlanNextStepHint(mode, buildingBoardIds),
    ...(warnings.length ? { warnings } : {}),
  };
}

/** @param {Record<string, any>} args @param {import('../mcp-types.mjs').McpToolContext} ctx */
export async function handlePlanBoards(args, ctx) {
  let writtenCanvas = /** @type {any} */ (null);
  let writtenProjectRoot = /** @type {string | null} */ (null);
  let planMeta = /** @type {any} */ (null);
  const effectiveAgentId = ctx.registeredAgentId ?? args.agentId ?? null;
  const result = await ctx.runSerializedWrite(async () => {
    const file = await projectFiles(ctx.project);
    return planBoards(file, args, ctx.profile, ctx.miyooHomeDir, (/** @type {any} */ canvasDoc, /** @type {any} */ rootDir, /** @type {any} */ meta) => {
      writtenCanvas = canvasDoc;
      writtenProjectRoot = rootDir;
      planMeta = meta;
    }, effectiveAgentId);
  });

  const groupIds = planMeta?.placedGroupIds ?? [];
  if (groupIds.length && writtenProjectRoot && ctx.trustedCaller?.sessionId) {
    const profileDir = resolveEffectiveProfileDir(writtenProjectRoot, ctx.profile, ctx.miyooHomeDir);
    const displayLabel = sanitizeDisplayName(args.agentName, 40) ?? ctx.getClientDisplayName?.() ?? null;
    for (const groupId of groupIds) {
      await /** @type {any} */ (autoBindSessionGroup)({
        projectDir: writtenProjectRoot,
        profileDir,
        projectId: projectIdFor(writtenProjectRoot),
        sessionId: ctx.trustedCaller.sessionId,
        agentId: ctx.registeredAgentId ?? null,
        groupId,
        origin: 'mcp',
        provider: ctx.getClientType?.() ?? null,
        label: displayLabel,
      }).catch((/** @type {unknown} */ err) => { logMcpStderr('自动绑定规划画板分组失败', err); });
    }
  }

  const buildingIds = planMeta?.buildingBoardIds ?? [];
  if (effectiveAgentId && buildingIds.length > 0 && writtenCanvas) {
    const displayName = sanitizeDisplayName(args.agentName, 40) ?? ctx.getClientDisplayName?.() ?? effectiveAgentId.slice(0, 40);
    const mode = planMeta?.mode ?? 'sequential';
    if (mode === 'parallel') {
      clearPlannedQueue(ctx, effectiveAgentId);
      markNoAutoRelay(ctx, effectiveAgentId, buildingIds);
      markActiveGenerating(ctx, effectiveAgentId, buildingIds);
      const targets = buildingIds.map((/** @type {any} */ id) => {
        const gid = resolveBoardGroupId(writtenCanvas, id);
        return {
          boardId: id,
          ...(gid ? { sceneId: gid } : {}),
          ...(args.label !== undefined ? { label: args.label } : {}),
          action: 'generating',
          buildingLease: true,
          ttlMs: BUILDING_LEASE_TTL_MS,
        };
      });
      void ctx.enqueuePresence(() => ctx.report({
        agentId: effectiveAgentId,
        name: displayName,
        mergeTargets: true,
        label: args.label,
        boardId: targets[0].boardId,
        ...(targets[0].sceneId ? { sceneId: targets[0].sceneId } : {}),
        action: 'generating',
        ttlMs: BUILDING_LEASE_TTL_MS,
        targets,
      })).catch((/** @type {unknown} */ err) => { logMcpStderr('上报并行规划光标失败', err); });
    } else {
      recordPlannedQueue(ctx, effectiveAgentId, buildingIds);
      const firstId = buildingIds[0];
      const firstGroupId = resolveBoardGroupId(writtenCanvas, firstId);
      markActiveGenerating(ctx, effectiveAgentId, [firstId]);
      const firstTarget = {
        boardId: firstId,
        ...(firstGroupId ? { sceneId: firstGroupId } : {}),
        ...(args.label !== undefined ? { label: args.label } : {}),
        action: 'generating',
        buildingLease: true,
        ttlMs: BUILDING_LEASE_TTL_MS,
      };
      void ctx.enqueuePresence(() => ctx.report({
        agentId: effectiveAgentId,
        name: displayName,
        mergeTargets: true,
        label: args.label,
        boardId: firstId,
        ...(firstGroupId ? { sceneId: firstGroupId } : {}),
        action: 'generating',
        ttlMs: BUILDING_LEASE_TTL_MS,
        targets: [firstTarget],
      })).catch((/** @type {unknown} */ err) => { logMcpStderr('上报串行规划光标失败', err); });
    }
  }
  return result;
}
