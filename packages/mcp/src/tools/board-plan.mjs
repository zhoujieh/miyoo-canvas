// @ts-check
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { partitionScopedDiagnostics, read, validate, validateDocumentEnvelope, write } from '@miyoo/schema';
import {
  applySequentialLayoutPlan,
  buildPlanBoardsDraft,
} from '@miyoo/schema/canvas-mutations';
import { disposeQuietly } from '@miyoo/schema/errors';
import { BUILDING_LEASE_TTL_MS, sanitizeDisplayName } from '@miyoo/schema/presence';
import { resolveBoardGroupId } from '@miyoo/schema/runtime-primitives';
import { autoBindSessionGroup } from '@miyoo/server/agent-sessions';
import { recordLayoutWriteJournal } from '@miyoo/server/layout-guard';
import { projectIdFor, resolveProjectLocation, resolveSafeLocalProfileDir } from '@miyoo/server/project-location';
import { callMcpFastpath } from '../fastpath-client.mjs';
import { logMcpStderr } from '../stderr-log.mjs';
import {
  agentId, boardId, checkDiagnostics, enumeration, label, name, number,
  projectFiles, readLayout, readOptionalProfile, resolveEffectiveProfileDir,
  retryConflict, title, tool,
} from './common.mjs';

const PLAN_MAX_BOARDS = 20;
export const themeSchema = { type: 'string', minLength: 1, maxLength: 40 };

/** @param {any} canvas @param {any} board */
function resolveGroupIdForBoard(canvas, board) {
  if (board && Object.hasOwn(board, 'groupId')) return board.groupId ?? null;
  return resolveBoardGroupId(canvas, board?.id);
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
        type: 'array', minItems: 1, maxItems: PLAN_MAX_BOARDS, maxDepth: 7,
        maxProperties: 32, maxBytes: 32768, maxStringLength: 1024, items: boardItemSchema,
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
  if (!set) { set = new Set(); noAutoRelay.set(effectiveAgentId, set); }
  for (const id of boardIds) set.add(id);
}

/** @param {any} ctx @param {string} effectiveAgentId @param {string[]} boardIds */
export function markActiveGenerating(ctx, effectiveAgentId, boardIds) {
  if (!effectiveAgentId || !boardIds.length) return;
  const { activeGenerating } = ensurePlanState(ctx);
  let set = activeGenerating.get(effectiveAgentId);
  if (!set) { set = new Set(); activeGenerating.set(effectiveAgentId, set); }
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
    if (next.length) plannedQueues.set(aid, next); else plannedQueues.delete(aid);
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
    board && board['x-agent-status'] === 'building' && (!board.source || board.source.kind === 'placeholder'),
  );
  const rawQueue = plannedQueues.get(effectiveAgentId) ?? [];
  const prunedQueue = rawQueue.filter((/** @type {any} */ id) => isBuildingPlaceholder(sceneById.get(id)));
  if (prunedQueue.length) plannedQueues.set(effectiveAgentId, prunedQueue);
  else plannedQueues.delete(effectiveAgentId);

  for (const candidateId of prunedQueue) {
    const candidate = sceneById.get(candidateId);
    if (isBuildingPlaceholder(candidate) && !activeSet?.has(candidate.id)) {
      return { board: candidate, groupId: resolveGroupIdForBoard(writtenCanvas, candidate) };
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
    board && board.id !== finishedBoardId && board['x-agent-status'] === 'building'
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
      if (isEligible(candidate)) return { board: candidate, groupId: resolveGroupIdForBoard(writtenCanvas, candidate) };
    }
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
    const candidateGroupId = resolveGroupIdForBoard(writtenCanvas, scene);
    const sameContainer = finishedGroupId
      ? candidateGroupId === finishedGroupId
      : (candidateGroupId === null && (scene.parent ?? null) === finishedParent);
    if (sameContainer) return { board: scene, groupId: candidateGroupId };
  }
  return null;
}

/** @param {any} file @param {Record<string, any>} args @param {string | undefined} profileOpt @param {string | undefined} miyooHomeDir @param {((canvasDoc: any, rootDir: string, meta: any) => void) | null} [onBoardsWritten] @param {string | null} [ownerAgentId] */
export async function planBoards(file, args, profileOpt, miyooHomeDir, onBoardsWritten = null, ownerAgentId = null) {
  const canvasFile = await file('canvas');
  const layoutFile = await file('layout');
  const descDir = path.dirname(canvasFile);
  const { profileDir, profile } = await readOptionalProfile(file.projectRoot, profileOpt, miyooHomeDir);
  const journalDir = await resolveSafeJournalDir(file.projectRoot, profileOpt, miyooHomeDir);

  const { priorCanvas, initialLayoutEtag, plan, writtenCanvas } = await retryConflict(async () => {
    const { data: pCanvas, etag: canvasEtag } = await read(canvasFile);
    const { data: pLayout, etag: layoutEtag } = await readLayout(layoutFile);
    checkDiagnostics(validateDocumentEnvelope('canvas', pCanvas));
    checkDiagnostics(validateDocumentEnvelope('layout', pLayout));

    const built = buildPlanBoardsDraft({ priorCanvas: pCanvas, priorLayout: pLayout, args, options: { profile, ownerAgentId } });
    const diagnostics = await validate(
      { canvas: built.draftCanvas, layout: built.draftLayout, ...(profile !== undefined ? { profile } : {}) },
      { origin: profile !== undefined ? 'local' : 'repo', profileDir: profileDir ?? '.', descDir, realpath },
    );
    const nonProfile = diagnostics.filter(d => !d.path.startsWith('/profile.json'));
    const { blockingErrors, legacyWarnings } = partitionScopedDiagnostics(nonProfile, {
      targetIds: built.targetIds, canvas: built.draftCanvas, layout: built.draftLayout,
    });
    checkDiagnostics(blockingErrors);
    const wCanvas = await write(canvasFile, built.draftCanvas, { expectedEtag: canvasEtag, ensureProjectUuid: true });
    return {
      priorCanvas: pCanvas,
      initialLayoutEtag: layoutEtag,
      plan: { ...built, warnings: [...built.warnings, ...legacyWarnings] },
      writtenCanvas: wCanvas,
    };
  });

  let layoutNodes = plan.draftLayout.nodes ?? {};
  if (plan.layoutChanged) {
    let firstAttempt = true;
    try {
      const writtenLayout = await retryConflict(async () => {
        if (firstAttempt) {
          firstAttempt = false;
          return write(layoutFile, plan.draftLayout, { expectedEtag: initialLayoutEtag });
        }
        const latestCanvas = await read(canvasFile);
        const { data, etag } = await readLayout(layoutFile);
        checkDiagnostics(validateDocumentEnvelope('layout', data));
        applySequentialLayoutPlan({
          draftLayout: data, priorCanvas, finalCanvas: latestCanvas.data, placementSteps: plan.placementSteps, profile,
        });
        return write(layoutFile, data, { expectedEtag: etag });
      });
      if (writtenLayout) {
        layoutNodes = writtenLayout.data.nodes ?? {};
        if (journalDir) await /** @type {any} */ (recordLayoutWriteJournal)(journalDir, writtenLayout.etag, 'mcp');
      }
    } catch (layoutErr) {
      await disposeQuietly(
        () => write(canvasFile, priorCanvas, { expectedEtag: writtenCanvas.etag }),
        err => logMcpStderr('回滚批量规划 canvas.json 失败', err),
      );
      throw layoutErr;
    }
  }

  const positions = /** @type {Record<string, any>} */ ({});
  for (const item of args.boards ?? []) {
    if (Object.hasOwn(layoutNodes, item.boardId)) positions[item.boardId] = layoutNodes[item.boardId];
  }
  onBoardsWritten?.(writtenCanvas.data, file.projectRoot, {
    mode: plan.mode,
    buildingBoardIds: plan.buildingBoardIds,
    placedGroupIds: plan.placedGroupIds,
  });

  return {
    boards: plan.plannedBoards,
    positions,
    mode: plan.mode,
    nextStepHint: plan.nextStepHint,
    ...(plan.warnings.length ? { warnings: plan.warnings } : {}),
  };
}

/** @param {Record<string, any>} args @param {import('../mcp-types.mjs').McpToolContext} ctx */
export async function handlePlanBoards(args, ctx) {
  let writtenCanvas = /** @type {any} */ (null);
  let writtenProjectRoot = /** @type {string | null} */ (null);
  let planMeta = /** @type {any} */ (null);
  let groupByBoardId = /** @type {Record<string, string | null> | null} */ (null);
  const effectiveAgentId = ctx.registeredAgentId ?? args.agentId ?? null;

  const result = await ctx.runSerializedWrite(async () => {
    const fp = await callMcpFastpath({
      action: 'plan_boards',
      ...args,
      ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
    }, ctx);
    if (fp.hit) {
      const { _meta, ...clean } = fp.data ?? {};
      planMeta = _meta ?? null;
      groupByBoardId = _meta?.groupByBoardId ?? null;
      writtenCanvas = Array.isArray(_meta?.scenes)
        ? { scenes: _meta.scenes.map((/** @type {any} */ s) => ({ id: s.id, ...(s.parent ? { parent: s.parent } : {}), groupId: s.groupId ?? null, 'x-agent-status': s['x-agent-status'], source: { kind: s.sourceKind ?? 'placeholder' } })) }
        : null;
      return clean;
    }
    const file = await projectFiles(ctx.project);
    return planBoards(file, args, ctx.profile, ctx.miyooHomeDir, (canvasDoc, rootDir, meta) => {
      writtenCanvas = canvasDoc;
      writtenProjectRoot = rootDir;
      planMeta = meta;
    }, effectiveAgentId);
  });

  const groupIds = planMeta?.placedGroupIds ?? [];
  if (groupIds.length && ctx.trustedCaller?.sessionId) {
    const projectRoot = writtenProjectRoot ?? await realpath((await /** @type {any} */ (resolveProjectLocation)(ctx.project)).root);
    const profileDir = resolveEffectiveProfileDir(projectRoot, ctx.profile, ctx.miyooHomeDir);
    const displayLabel = sanitizeDisplayName(args.agentName, 40) ?? ctx.getClientDisplayName?.() ?? null;
    for (const groupId of groupIds) {
      await /** @type {any} */ (autoBindSessionGroup)({
        projectDir: projectRoot, profileDir, projectId: projectIdFor(projectRoot),
        sessionId: ctx.trustedCaller.sessionId, agentId: ctx.registeredAgentId ?? null,
        groupId, origin: 'mcp', provider: ctx.getClientType?.() ?? null, label: displayLabel,
      }).catch((/** @type {unknown} */ err) => { logMcpStderr('自动绑定规划画板分组失败', err); });
    }
  }

  const buildingIds = planMeta?.buildingBoardIds ?? [];
  if (effectiveAgentId && buildingIds.length > 0 && writtenCanvas) {
    const displayName = sanitizeDisplayName(args.agentName, 40) ?? ctx.getClientDisplayName?.() ?? effectiveAgentId.slice(0, 40);
    const mode = planMeta?.mode ?? 'sequential';
    const groupOfId = (/** @type {string} */ bid) => (groupByBoardId && Object.hasOwn(groupByBoardId, bid) ? groupByBoardId[bid] : resolveBoardGroupId(writtenCanvas, bid));
    if (mode === 'parallel') {
      clearPlannedQueue(ctx, effectiveAgentId);
      markNoAutoRelay(ctx, effectiveAgentId, buildingIds);
      markActiveGenerating(ctx, effectiveAgentId, buildingIds);
      const targets = buildingIds.map((/** @type {string} */ bid) => {
        const gid = groupOfId(bid);
        return {
          boardId: bid, ...(gid ? { sceneId: gid } : {}), ...(args.label !== undefined ? { label: args.label } : {}),
          action: 'generating', buildingLease: true, ttlMs: BUILDING_LEASE_TTL_MS,
        };
      });
      void ctx.enqueuePresence(() => ctx.report({
        agentId: effectiveAgentId, name: displayName, mergeTargets: true, label: args.label,
        boardId: targets[0].boardId, ...(targets[0].sceneId ? { sceneId: targets[0].sceneId } : {}),
        action: 'generating', ttlMs: BUILDING_LEASE_TTL_MS, targets,
      })).catch((/** @type {unknown} */ err) => { logMcpStderr('上报并行规划光标失败', err); });
    } else {
      recordPlannedQueue(ctx, effectiveAgentId, buildingIds);
      const firstId = buildingIds[0];
      const firstGroupId = groupOfId(firstId);
      markActiveGenerating(ctx, effectiveAgentId, [firstId]);
      const firstTarget = {
        boardId: firstId, ...(firstGroupId ? { sceneId: firstGroupId } : {}), ...(args.label !== undefined ? { label: args.label } : {}),
        action: 'generating', buildingLease: true, ttlMs: BUILDING_LEASE_TTL_MS,
      };
      void ctx.enqueuePresence(() => ctx.report({
        agentId: effectiveAgentId, name: displayName, mergeTargets: true, label: args.label,
        boardId: firstId, ...(firstGroupId ? { sceneId: firstGroupId } : {}),
        action: 'generating', ttlMs: BUILDING_LEASE_TTL_MS, targets: [firstTarget],
      })).catch((/** @type {unknown} */ err) => { logMcpStderr('上报串行规划光标失败', err); });
    }
  }
  return result;
}
