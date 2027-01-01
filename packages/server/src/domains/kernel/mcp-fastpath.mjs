// @ts-check
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { partitionScopedDiagnostics, read, SCHEMA_VERSION, validate, validateDocument, validateDocumentEnvelope, write } from '@miyoo/schema';
import {
  applyCascadeRemoveToDraft,
  applySequentialLayoutPlan,
  applyUpsertBoardToDraft,
  applyUpsertLinkToDraft,
  buildBatchMutationDraft,
  buildPlanBoardsDraft,
  buildScopedCanvasStateView,
  collectBatchMutationOps,
  collectBoardDiagnosticWarnings,
  computePinnedUnplacedNodes,
  deepEqualJson,
  filterComponentLibraryComponents,
  formatRequirementBoardView,
  realignBatchLayoutDraft,
} from '@miyoo/schema/canvas-mutations';
import { planArrangeSections } from '@miyoo/schema/layout';
import { ignoreExpectedError } from '@miyoo/schema/errors';
import { isPlainObject, resolveBoardGroupId } from '@miyoo/schema/runtime-primitives';
import { summarizeIdentities } from '@miyoo/schema/identity-credentials';
import { agentAckChanges, agentGetChanges, agentReportChanges } from '../changes/changes.mjs';
import { readComponentDocFile, readComponentLibraryState } from '../collab/component-library-store.mjs';
import { samePath } from './control-registry.mjs';
import { executeServerFeedbackReport } from '../changes/changes-mcp-feedback.mjs';
import { recordLayoutWriteJournal } from '../storage/layout-guard.mjs';
import { loadProjectMocks } from '../surfaces/mock-engine.mjs';
import { acquireProjectDocsLock } from '../storage/mutation-coordinator.mjs';
import { readRequirementBoardState } from '../collab/requirement-board-api.mjs';
import { authorizeLocalProtectedRequest } from '../security-public/local-trust-auth.mjs';
import { notifyFastpathFrameResults, recordAgentFastpathOp } from '../storage/agent-undo-delta.mjs';
import {
  collectFrameEtagsMap, commitPreparedFrames, hasPendingFrameOps, isBoardFramePayload,
  prepareBatchFrameSources, prepareBoardFrameSource,
} from '../surfaces/frames/frame-html-transaction.mjs';

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const MAX_CONFLICT_RETRIES = 8;
const VALID_SCOPES = new Set(['summary', 'scene', 'full']);
const isLoopback = (/** @type {any} */ req) => !req?.socket?.remoteAddress || LOOPBACK_ADDRS.has(req.socket.remoteAddress);

function assertNoErrors(/** @type {any[]} */ issues) {
  const errors = (issues ?? []).filter((/** @type {any} */ item) => item.level === 'error');
  if (errors.length) {
    throw Object.assign(new Error(errors.map((/** @type {any} */ i) => `${i.path} ${i.message}`).join('\n')), { status: 400, code: 'VALIDATION_ERROR' });
  }
}

/** 依据 `scope: 'summary' | 'scene' | 'full'` 生成渐进式画布状态响应 */
/** @param {{ canvas?: any, layout?: any, profile?: any, routingServices?: any, mockSummaries?: any[], scope?: string, sceneId?: string, boardId?: string, etags?: any, rev?: any, fastpath?: boolean }} params */
export function buildScopedCanvasState(params = {}) {
  const identitySummaries = summarizeIdentities(params.canvas?.identities ?? [], params.profile?.identities ?? {});
  return buildScopedCanvasStateView({ ...params, identitySummaries });
}

const readStatOptional = (/** @type {string} */ file) => ignoreExpectedError(() => lstat(file), ['ENOENT', 'ENOTDIR'], null);

async function readProfileSafe(/** @type {string | null | undefined} */ profileDir) {
  if (!profileDir) return undefined;
  const file = path.join(profileDir, 'profile.json');
  try {
    const st = await lstat(file);
    return st.isFile() && !st.isSymbolicLink() ? JSON.parse(await readFile(file, 'utf8')) : undefined;
  } catch { return undefined; }
}

async function readLayoutSafe(/** @type {string} */ layoutFile) {
  try { return await read(layoutFile); }
  catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') return { data: { schema: SCHEMA_VERSION, nodes: {} }, etag: null, stat: null };
    throw err;
  }
}

/** @template T @param {any} rt @param {string[]} docNames @param {() => Promise<T>} fn @returns {Promise<T>} */
async function runWithRtInternalWrite(rt, docNames, fn) {
  const withWrite = rt?.events?.withInternalWrite ?? rt?.events?.stateEngine?.withInternalWrite ?? null;
  if (typeof withWrite === 'function') return withWrite(docNames, fn);
  const se = rt?.events?.stateEngine ?? rt?.events ?? null;
  se?.beginInternalWrite?.(docNames);
  try { return await fn(); } finally { se?.endInternalWrite?.(docNames); }
}

/** @param {{ draftCanvas: any, draftLayout?: any, profile: any, profileDir: any, descDir: string, targetIds?: Iterable<string>, removedIds?: Iterable<string> }} params */
async function validateScopedDocs({ draftCanvas, draftLayout, profile, profileDir, descDir, targetIds = [], removedIds = [] }) {
  const allDiagnostics = await validate(
    { canvas: draftCanvas, ...(draftLayout !== undefined && { layout: draftLayout }), ...(profile !== undefined && { profile }) },
    { origin: profile !== undefined ? 'local' : 'repo', profileDir: profileDir ?? '.', descDir, realpath },
  );
  const nonProfile = allDiagnostics.filter(item => !item.path.startsWith('/profile.json'));
  const { blockingErrors, legacyWarnings } = partitionScopedDiagnostics(nonProfile, {
    targetIds, removedIds, canvas: draftCanvas, layout: draftLayout,
  });
  assertNoErrors(blockingErrors);
  return { allDiagnostics, legacyWarnings };
}

/** @param {any} canvas */
function summarizeRelayScenes(canvas) {
  return (canvas?.scenes ?? []).map((/** @type {any} */ s) => ({
    id: s.id, parent: s.parent ?? null, groupId: resolveBoardGroupId(canvas, s.id),
    'x-agent-status': s['x-agent-status'], sourceKind: s.source?.kind ?? 'placeholder',
  }));
}

/**
 * 在有序多文档锁与 withInternalWrite 保护下提交 canvas + layout（及可选 frames）文档，支持失败原子回滚防写脏
 * @param {{ projectDir: string, descDir: string, profileDir: any, rt: any, actorId: string, opType: string, label?: string | null, lockFrames?: boolean, buildDraft: (ctx: { priorCanvas: any, priorLayout: any, profile: any, devices: any }) => Promise<any>, realignLayout: (ctx: { latestCanvas: any, latestLayout: any, draft: any, profile: any, devices: any }) => Promise<any> }} params
 */
async function commitCanvasAndLayout({
  projectDir, descDir, profileDir, rt, actorId, opType, label = null, lockFrames = false, buildDraft, realignLayout,
}) {
  const canvasFile = path.join(descDir, 'canvas.json');
  const layoutFile = path.join(descDir, 'layout.json');
  const profile = await readProfileSafe(profileDir);
  const devices = profile?.devices ?? {};
  const stateEngine = rt?.events?.stateEngine ?? rt?.events ?? null;
  const lockDocs = lockFrames ? ['canvas', 'layout', 'frames'] : ['canvas', 'layout'];

  return acquireProjectDocsLock(projectDir || descDir, lockDocs, () => runWithRtInternalWrite(rt, ['canvas', 'layout'], async () => {
    /** @type {any} */ let priorCanvas, /** @type {any} */ canvasEtag, /** @type {any} */ priorLayout, /** @type {any} */ layoutEtag;
    /** @type {any} */ let draft, /** @type {any} */ initialWrittenCanvas, /** @type {any} */ writtenCanvas, /** @type {any} */ canvasStat;
    /** @type {Awaited<ReturnType<typeof commitPreparedFrames>> | null} */ let committedFrames = null;

    for (let attempt = 0; ; attempt += 1) {
      ({ data: priorCanvas, etag: canvasEtag } = await read(canvasFile));
      ({ data: priorLayout, etag: layoutEtag } = await readLayoutSafe(layoutFile));
      assertNoErrors(validateDocumentEnvelope('canvas', priorCanvas));
      assertNoErrors(validateDocumentEnvelope('layout', priorLayout));
      draft = await buildDraft({ priorCanvas, priorLayout, profile, devices });
      committedFrames = draft.pendingFrames?.length ? await commitPreparedFrames(descDir, draft.pendingFrames, { projectDir }) : null;
      try {
        initialWrittenCanvas = await write(canvasFile, draft.draftCanvas, { expectedEtag: canvasEtag, ensureProjectUuid: true });
        writtenCanvas = initialWrittenCanvas;
        canvasStat = initialWrittenCanvas.stat ?? await readStatOptional(canvasFile);
        break;
      } catch (err) {
        if (committedFrames) { try { await committedFrames.rollback(); } catch { /* 忽略回滚清理异常 */ } committedFrames = null; }
        if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ETAG_CONFLICT' && attempt < MAX_CONFLICT_RETRIES) { await delay(5 + Math.floor(Math.random() * 12)); continue; }
        throw err;
      }
    }

    /** @type {any} */ let writtenLayout = null;
    /** @type {any} */ let layoutStat = null;
    let finalLayoutEtag = layoutEtag;
    if (draft.layoutChanged) {
      try {
        let targetLayout = draft.draftLayout;
        let expectedLayoutEtag = layoutEtag;
        for (let attempt = 0; ; attempt += 1) {
          try {
            if (targetLayout) {
              writtenLayout = await write(layoutFile, targetLayout, { expectedEtag: expectedLayoutEtag });
              layoutStat = writtenLayout.stat ?? await readStatOptional(layoutFile);
              finalLayoutEtag = writtenLayout.etag;
            }
            break;
          } catch (err) {
            if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'ETAG_CONFLICT' || attempt >= MAX_CONFLICT_RETRIES) throw err;
            await delay(5 + Math.floor(Math.random() * 12));
            const latestCanvas = await read(canvasFile);
            const latestLayout = await readLayoutSafe(layoutFile);
            assertNoErrors(validateDocumentEnvelope('canvas', latestCanvas.data));
            assertNoErrors(validateDocumentEnvelope('layout', latestLayout.data));
            const realigned = await realignLayout({ latestCanvas: latestCanvas.data, latestLayout: latestLayout.data, draft, profile, devices });
            if (latestCanvas.etag !== writtenCanvas.etag) { writtenCanvas = latestCanvas; canvasStat = await readStatOptional(canvasFile); }
            draft = { ...draft, ...realigned };
            expectedLayoutEtag = latestLayout.etag;
            finalLayoutEtag = latestLayout.etag;
            targetLayout = realigned.layoutChanged ? realigned.draftLayout : null;
          }
        }
      } catch (layoutErr) {
        if (committedFrames) { try { await committedFrames.rollback(); } catch { /* 忽略回滚清理异常 */ } committedFrames = null; }
        try {
          const restored = await write(canvasFile, priorCanvas, { expectedEtag: initialWrittenCanvas.etag });
          const restoredStat = restored.stat ?? await readStatOptional(canvasFile);
          rt?.events?.layoutGuard?.recordKnownCanvas?.(restored.data, restored.etag);
          const engineCanvasEtag = stateEngine?.getEtags?.()?.canvas ?? null;
          if (engineCanvasEtag && restored.etag !== engineCanvasEtag) {
            rt?.events?.notifyMutation?.({ doc: 'canvas', etag: restored.etag, stat: restoredStat, patch: { op: 'batch_rollback' } });
          } else {
            stateEngine?.acknowledgeKnownStat?.('canvas', restored.etag, restoredStat);
          }
        } catch {
          await stateEngine?.checkNow?.(['canvas', 'layout'], { source: 'mutation' });
          throw Object.assign(
            new Error('布局落盘失败且画布已被外部并发修改，无法安全回滚（PARTIAL_COMMIT_CONFLICT）'),
            { status: 409, code: 'PARTIAL_COMMIT_CONFLICT', cause: layoutErr },
          );
        }
        throw layoutErr;
      }
    }

    if (writtenLayout && profileDir) await recordLayoutWriteJournal(profileDir, writtenLayout.etag, 'mcp');
    rt?.events?.layoutGuard?.recordKnownCanvas?.(writtenCanvas.data, writtenCanvas.etag);
    if (writtenLayout) rt?.events?.layoutGuard?.recordKnownWrite?.(writtenLayout.etag, writtenLayout.data, writtenCanvas.data);
    const committedFrameResults = committedFrames?.frameResults ?? draft.frameResults ?? [];
    notifyFastpathFrameResults(rt, committedFrameResults);

    const { boardIds = [], linkIds = [], sectionIds = [], elementIds = [] } = draft;
    const canvasMut = rt?.events?.notifyMutation?.({
      doc: 'canvas', etag: writtenCanvas.etag, stat: canvasStat,
      patch: { op: opType, ...(draft.applied ? { applied: draft.applied } : {}), boardIds, linkIds, sectionIds, ...(elementIds.length ? { elementIds } : {}) },
    });
    const layoutMut = writtenLayout
      ? rt?.events?.notifyMutation?.({ doc: 'layout', etag: writtenLayout.etag, stat: layoutStat, patch: { op: opType, boardIds } })
      : null;
    const rev = layoutMut?.rev ?? canvasMut?.rev ?? rt?.events?.getRev?.() ?? null;
    recordAgentFastpathOp({
      projectDir, profileDir, rt, actorId, rev, doc: 'canvas', opType, label,
      sceneId: boardIds[0] ? resolveBoardGroupId(writtenCanvas.data, boardIds[0]) : (sectionIds[0] ?? null),
      footprint: { boardIds, linkIds, sectionIds, ...(elementIds.length ? { elementIds } : {}) },
      command: { action: opType, ...(draft.applied ? { applied: draft.applied } : {}), canvasEtag: writtenCanvas.etag, ...(writtenLayout && { layoutEtag: writtenLayout.etag }) },
      priorCanvas, nextCanvas: writtenCanvas.data, priorLayout, nextLayout: writtenLayout ? writtenLayout.data : priorLayout,
      frameDiffs: committedFrames?.frameDiffs ?? null, layoutOps: draft.layoutOps, touchedIds: [...boardIds, ...sectionIds, ...elementIds],
    });
    return { draft, writtenCanvas, writtenLayout, finalLayoutEtag, rev, frameResults: committedFrameResults };
  }));
}

/** @param {{ projectDir: string, descDir: string, profileDir: any, rt: any, body: any, actorId: string }} params */
export async function executeBatchMutate({ projectDir, descDir, profileDir, rt, body, actorId }) {
  const ops = collectBatchMutationOps(body);
  const { draft, writtenCanvas, writtenLayout, finalLayoutEtag, rev, frameResults } = await commitCanvasAndLayout({
    projectDir, descDir, profileDir, rt, actorId, opType: 'batch_mutate', label: body.label ?? null, lockFrames: hasPendingFrameOps(ops),
    buildDraft: async ({ priorCanvas, priorLayout, profile, devices }) => {
      const prepared = await prepareBatchFrameSources(descDir, ops, { priorCanvas });
      const built = buildBatchMutationDraft({ priorCanvas, priorLayout, ops: prepared.ops, options: { profile, devices, ownerAgentId: actorId } });
      const { legacyWarnings } = await validateScopedDocs({
        draftCanvas: built.draftCanvas, draftLayout: built.draftLayout, profile, profileDir, descDir,
        targetIds: built.targetIds, removedIds: built.removedIds,
      });
      return { ...built, pendingFrames: prepared.pendingFrames, warnings: [...built.warnings, ...legacyWarnings] };
    },
    realignLayout: async ({ latestCanvas, latestLayout, draft: prevDraft, profile, devices }) => {
      const realigned = realignBatchLayoutDraft({ latestCanvas, latestLayout, draft: prevDraft, options: { profile, devices } });
      await validateScopedDocs({
        draftCanvas: latestCanvas, draftLayout: realigned.draftLayout, profile, profileDir, descDir,
        targetIds: prevDraft.targetIds, removedIds: prevDraft.removedIds,
      });
      return realigned;
    },
  });
  const frameEtags = collectFrameEtagsMap(frameResults);
  return {
    ok: true, fastpath: true, applied: draft.applied, results: draft.results,
    ...(draft.warnings.length ? { warnings: draft.warnings } : {}),
    etags: { canvas: writtenCanvas.etag, layout: writtenLayout ? writtenLayout.etag : finalLayoutEtag },
    ...(frameEtags ? { frameEtags } : {}), rev,
  };
}

/** @param {{ projectDir: string, descDir: string, profileDir: any, rt: any, body: any, actorId: string }} params */
async function executeSingleBoardFastpath({ projectDir, descDir, profileDir, rt, body, actorId }) {
  const { draft, writtenCanvas, writtenLayout, frameResults } = await commitCanvasAndLayout({
    projectDir, descDir, profileDir, rt, actorId, opType: 'upsert_board', label: body.label ?? null, lockFrames: isBoardFramePayload(body),
    buildDraft: async ({ priorCanvas, priorLayout, profile, devices }) => {
      const existingBoard = (/** @type {Array<{ id?: string, source?: Record<string, unknown> }>} */ (priorCanvas.scenes ?? [])).find(s => s?.id === body.boardId) ?? null;
      const prepared = await prepareBoardFrameSource(descDir, body, { existingBoard });
      const draftCanvas = structuredClone(priorCanvas);
      const draftLayout = structuredClone(priorLayout);
      const hadPriorNodes = priorLayout?.nodes !== undefined;
      draftLayout.nodes ??= {};
      const pinned = computePinnedUnplacedNodes(priorCanvas, draftLayout, devices);
      let layoutChanged = false;
      /** @type {any[]} */ const layoutOps = [];
      if (pinned) { Object.assign(draftLayout.nodes, pinned); layoutChanged = true; layoutOps.push({ kind: 'pin_nodes', nodes: pinned }); }
      const up = applyUpsertBoardToDraft({
        draftCanvas, draftLayout, args: prepared.args, options: { profile, devices, ownerAgentId: actorId, strictSingleBoard: true },
      });
      if (up.layoutMutated) layoutChanged = true;
      if (up.layoutOp) layoutOps.push(up.layoutOp);
      if (!hadPriorNodes && Object.keys(draftLayout.nodes).length === 0) delete draftLayout.nodes;
      if (layoutChanged && deepEqualJson(draftLayout, priorLayout)) layoutChanged = false;
      const targetIds = [up.boardId, ...up.createdSectionIds];
      const { allDiagnostics, legacyWarnings } = await validateScopedDocs({
        draftCanvas, draftLayout: layoutChanged ? draftLayout : undefined, profile, profileDir, descDir, targetIds,
      });
      const diagWarnings = collectBoardDiagnosticWarnings({ board: up.board, scenePath: up.scenePath, diagnostics: allDiagnostics, profile });
      return {
        draftCanvas, draftLayout, layoutChanged, layoutOps, up,
        pendingFrames: prepared.pendingFrame ? [prepared.pendingFrame] : [],
        warnings: [...up.warnings, ...diagWarnings, ...legacyWarnings],
        boardIds: [up.boardId], linkIds: [], sectionIds: up.createdSectionIds, targetIds, removedIds: [],
      };
    },
    realignLayout: async ({ latestCanvas, latestLayout, draft: prevDraft, profile, devices }) => {
      const realigned = realignBatchLayoutDraft({ latestCanvas, latestLayout, draft: prevDraft, options: { profile, devices } });
      await validateScopedDocs({
        draftCanvas: latestCanvas, draftLayout: realigned.draftLayout, profile, profileDir, descDir, targetIds: prevDraft.targetIds,
      });
      return realigned;
    },
  });
  const id = draft.up.boardId;
  const finalBoard = (writtenCanvas.data.scenes ?? []).find((/** @type {any} */ b) => b.id === id) ?? draft.up.board;
  const resolvedGroupId = resolveBoardGroupId(writtenCanvas.data, id);
  return {
    board: finalBoard, ...(frameResults[0]?.etag ? { frameEtag: frameResults[0].etag } : {}),
    ...(writtenLayout && draft.up.layoutMutated && Object.hasOwn(writtenLayout.data.nodes ?? {}, id) ? { position: writtenLayout.data.nodes[id] } : {}),
    ...(draft.warnings.length ? { warnings: draft.warnings } : {}),
    ...(finalBoard?.['x-agent-status'] === 'building' ? { pendingReady: true, nextRequiredAction: `页面代码与路由完成后，请再次调用 miyoo_upsert_board(boardId="${id}", source={kind:"url",...}, "x-agent-status"="ready") 完成收口` } : {}),
    _meta: { resolvedGroupId, placedIntoGroup: draft.up.placedIntoGroup, transitionedToReady: draft.up.transitionedToReady, scenes: summarizeRelayScenes(writtenCanvas.data) },
  };
}

/** @param {{ projectDir: string, descDir: string, profileDir: any, rt: any, body: any, actorId: string }} params */
async function executeRemoveFastpath({ projectDir, descDir, profileDir, rt, body, actorId }) {
  const { draft, writtenCanvas } = await commitCanvasAndLayout({
    projectDir, descDir, profileDir, rt, actorId, opType: 'remove',
    buildDraft: async ({ priorCanvas, priorLayout, profile, devices }) => {
      const draftCanvas = structuredClone(priorCanvas);
      const draftLayout = structuredClone(priorLayout);
      const hadPriorNodes = priorLayout?.nodes !== undefined;
      draftLayout.nodes ??= {};
      const removed = applyCascadeRemoveToDraft({ draftCanvas, draftLayout, args: body });
      const pinned = computePinnedUnplacedNodes(priorCanvas, draftLayout, devices, removed.removedNodeIds);
      let layoutChanged = removed.layoutMutated;
      if (pinned) { Object.assign(draftLayout.nodes, pinned); layoutChanged = true; }
      if (!hadPriorNodes && Object.keys(draftLayout.nodes).length === 0) delete draftLayout.nodes;
      if (layoutChanged && deepEqualJson(draftLayout, priorLayout)) layoutChanged = false;
      const removedIds = [body.id, ...removed.removedNodeIds, ...removed.removedLinkIds];
      const { legacyWarnings } = await validateScopedDocs({
        draftCanvas, draftLayout: layoutChanged ? draftLayout : undefined, profile, profileDir, descDir, removedIds,
      });
      return {
        draftCanvas, draftLayout, layoutChanged, removed,
        layoutOps: removed.removedNodeIds.size ? [{ kind: 'remove_nodes', nodeIds: [...removed.removedNodeIds] }] : [],
        warnings: legacyWarnings,
        boardIds: removed.removedBoardIds, linkIds: removed.removedLinkIds, sectionIds: removed.removedSectionIds,
        targetIds: [], removedIds,
      };
    },
    realignLayout: async ({ latestCanvas, latestLayout, draft: prevDraft, profile, devices }) => {
      const realigned = realignBatchLayoutDraft({ latestCanvas, latestLayout, draft: prevDraft, options: { profile, devices } });
      await validateScopedDocs({
        draftCanvas: latestCanvas, draftLayout: realigned.draftLayout, profile, profileDir, descDir, removedIds: prevDraft.removedIds,
      });
      return realigned;
    },
  });
  return {
    removed: { id: body.id, type: draft.removed.removedKind, removedIds: [...draft.removed.removedNodeIds] },
    ...(draft.warnings.length ? { warnings: draft.warnings } : {}),
    _meta: { scenes: summarizeRelayScenes(writtenCanvas.data) },
  };
}

/** @param {{ projectDir: string, descDir: string, profileDir: any, rt: any, body: any, actorId: string }} params */
async function executePlanBoardsFastpath({ projectDir, descDir, profileDir, rt, body, actorId }) {
  const { draft, writtenCanvas, writtenLayout } = await commitCanvasAndLayout({
    projectDir, descDir, profileDir, rt, actorId, opType: 'plan_boards',
    buildDraft: async ({ priorCanvas, priorLayout, profile }) => {
      const plan = buildPlanBoardsDraft({ priorCanvas, priorLayout, args: body, options: { profile, ownerAgentId: actorId } });
      const { legacyWarnings } = await validateScopedDocs({
        draftCanvas: plan.draftCanvas, draftLayout: plan.draftLayout, profile, profileDir, descDir, targetIds: plan.targetIds,
      });
      return {
        ...plan, priorCanvas, warnings: [...plan.warnings, ...legacyWarnings],
        boardIds: plan.buildingBoardIds, linkIds: [], sectionIds: plan.placedGroupIds, removedIds: [],
      };
    },
    realignLayout: async ({ latestCanvas, latestLayout, draft: prevDraft, profile }) => {
      const nextLayout = structuredClone(latestLayout);
      applySequentialLayoutPlan({
        draftLayout: nextLayout, priorCanvas: prevDraft.priorCanvas, finalCanvas: latestCanvas,
        placementSteps: prevDraft.placementSteps, profile,
      });
      await validateScopedDocs({
        draftCanvas: latestCanvas, draftLayout: nextLayout, profile, profileDir, descDir, targetIds: prevDraft.targetIds,
      });
      const positions = /** @type {Record<string, any>} */ ({});
      for (const item of body.boards ?? []) {
        if (nextLayout.nodes && Object.hasOwn(nextLayout.nodes, item.boardId)) positions[item.boardId] = nextLayout.nodes[item.boardId];
      }
      return { draftLayout: nextLayout, layoutChanged: !deepEqualJson(nextLayout, latestLayout), positions };
    },
  });
  const nodes = writtenLayout ? (writtenLayout.data.nodes ?? {}) : draft.positions;
  const positions = /** @type {Record<string, any>} */ ({});
  for (const item of body.boards ?? []) {
    if (nodes && Object.hasOwn(nodes, item.boardId)) positions[item.boardId] = nodes[item.boardId];
  }
  const groupByBoardId = Object.fromEntries(draft.buildingBoardIds.map((/** @type {string} */ id) => [id, resolveBoardGroupId(writtenCanvas.data, id)]));
  return {
    boards: draft.plannedBoards, positions, mode: draft.mode, nextStepHint: draft.nextStepHint,
    ...(draft.warnings.length ? { warnings: draft.warnings } : {}),
    _meta: {
      mode: draft.mode, buildingBoardIds: draft.buildingBoardIds, placedGroupIds: draft.placedGroupIds,
      groupByBoardId, scenes: summarizeRelayScenes(writtenCanvas.data),
    },
  };
}

/** @param {{ projectDir: string, descDir: string, profileDir: any, rt: any, body: any, actorId: string }} params */
async function executeUpsertLinkFastpath({ projectDir, descDir, profileDir, rt, body, actorId }) {
  const canvasFile = path.join(descDir, 'canvas.json');
  const profile = await readProfileSafe(profileDir);
  return acquireProjectDocsLock(projectDir || descDir, ['canvas'], () => runWithRtInternalWrite(rt, ['canvas'], async () => {
    /** @type {any} */ let linked, /** @type {any} */ written, /** @type {any[]} */ legacyWarnings = [];
    let savedPriorCanvas = null;
    for (let attempt = 0; ; attempt += 1) {
      const { data: priorCanvas, etag } = await read(canvasFile);
      assertNoErrors(validateDocumentEnvelope('canvas', priorCanvas));
      savedPriorCanvas = priorCanvas;
      const draftCanvas = structuredClone(priorCanvas);
      linked = applyUpsertLinkToDraft({ draftCanvas, args: body });
      ({ legacyWarnings } = await validateScopedDocs({ draftCanvas, profile, profileDir, descDir, targetIds: [linked.linkId] }));
      try {
        written = await write(canvasFile, draftCanvas, { expectedEtag: etag, ensureProjectUuid: true });
        break;
      } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ETAG_CONFLICT' && attempt < MAX_CONFLICT_RETRIES) {
          await delay(5 + Math.floor(Math.random() * 12));
          continue;
        }
        throw err;
      }
    }
    const stat = written.stat ?? await readStatOptional(canvasFile);
    rt?.events?.layoutGuard?.recordKnownCanvas?.(written.data, written.etag);
    const mut = rt?.events?.notifyMutation?.({
      doc: 'canvas', etag: written.etag, stat, patch: { op: 'upsert_link', linkIds: [linked.linkId] },
    });
    recordAgentFastpathOp({
      projectDir, profileDir, rt, actorId, rev: mut?.rev ?? rt?.events?.getRev?.() ?? null, doc: 'canvas', opType: 'upsert_link',
      label: body.label ?? null, sceneId: resolveBoardGroupId(written.data, linked.link.from),
      footprint: { boardIds: [linked.link.from, linked.link.to], linkIds: [linked.linkId], sectionIds: [] },
      command: { action: 'upsert_link', linkId: linked.linkId, canvasEtag: written.etag },
      priorCanvas: savedPriorCanvas, nextCanvas: written.data,
    });
    return { link: linked.link, ...(legacyWarnings.length ? { warnings: legacyWarnings } : {}) };
  }));
}

/** @param {{ projectDir: string, descDir: string, profileDir: any, rt: any, body: any, actorId: string }} params */
async function executeArrangeSectionFastpath({ projectDir, descDir, profileDir, rt, body, actorId }) {
  const collected = [];
  if (typeof body.sectionId === 'string' && body.sectionId.trim()) collected.push(body.sectionId.trim());
  if (Array.isArray(body.sectionIds)) for (const id of body.sectionIds) if (typeof id === 'string' && id.trim()) collected.push(id.trim());
  const sectionIds = [...new Set(collected)];
  if (!sectionIds.length) {
    throw Object.assign(new Error('请至少传入 sectionId 或 sectionIds（指定需要显式整理/收紧外框的分组 Section ID）'), { status: 400 });
  }
  const fitOnly = body.fitOnly === true;
  const canvasFile = path.join(descDir, 'canvas.json');
  const layoutFile = path.join(descDir, 'layout.json');
  const profile = await readProfileSafe(profileDir);

  return acquireProjectDocsLock(projectDir || descDir, ['canvas', 'layout'], () => runWithRtInternalWrite(rt, ['layout'], async () => {
    const { data: canvas } = await read(canvasFile);
    assertNoErrors(validateDocumentEnvelope('canvas', canvas));
    /** @type {any} */ let plan, /** @type {any} */ written = null, /** @type {any} */ layoutEtag = null;
    let savedPriorLayout = null;
    for (let attempt = 0; ; attempt += 1) {
      const current = await readLayoutSafe(layoutFile);
      assertNoErrors(validateDocumentEnvelope('layout', current.data));
      savedPriorLayout = current.data;
      plan = planArrangeSections({ canvas, layout: current.data, devices: profile?.devices ?? {}, sectionIds, fitOnly });
      layoutEtag = current.etag;
      if (!plan.changed) break;
      const nextLayout = { ...current.data, nodes: plan.nodes };
      assertNoErrors(validateDocument('layout', nextLayout));
      try {
        written = await write(layoutFile, nextLayout, { expectedEtag: current.etag });
        layoutEtag = written.etag;
        break;
      } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ETAG_CONFLICT' && attempt < MAX_CONFLICT_RETRIES) {
          await delay(5 + Math.floor(Math.random() * 12));
          continue;
        }
        throw err;
      }
    }
    if (written) {
      if (profileDir) await recordLayoutWriteJournal(profileDir, written.etag, 'mcp');
      rt?.events?.layoutGuard?.recordKnownWrite?.(written.etag, written.data, canvas);
      const stat = written.stat ?? await readStatOptional(layoutFile);
      const mut = rt?.events?.notifyMutation?.({
        doc: 'layout', etag: written.etag, stat, patch: { op: 'arrange_section', sectionIds },
      });
      recordAgentFastpathOp({
        projectDir, profileDir, rt, actorId, rev: mut?.rev ?? rt?.events?.getRev?.() ?? null, doc: 'layout', opType: 'arrange_section',
        label: body.label ?? null, sceneId: sectionIds[0] ?? null, footprint: { boardIds: [], linkIds: [], sectionIds },
        command: { action: 'arrange_section', fitOnly, sectionIds, layoutEtag },
        priorLayout: savedPriorLayout, nextLayout: written.data,
      });
    }
    return {
      ok: true, fitOnly: plan.fitOnly, changed: plan.changed, totalMovedBoards: plan.totalMovedBoards,
      sections: plan.sections, ...(plan.avoidedSections.length ? { avoidedSections: plan.avoidedSections } : {}), layoutEtag,
    };
  }));
}

/** @param {{ body: any, rt: any, profileDir: any, miyooHomeDir: any, serverPort: any }} params */
async function executeAuxiliaryFastpath({ body, rt, profileDir, miyooHomeDir, serverPort }) {
  if (body.action === 'get_requirement_board') {
    const { board, metrics } = await readRequirementBoardState(rt.descDir);
    return formatRequirementBoardView({ board, metrics, snapshotId: body.snapshotId ?? null });
  }
  if (body.action === 'get_component_library') {
    const state = await readComponentLibraryState({ descDir: rt.descDir, profileDir, miyooHomeDir, isPublicReview: false });
    if (!state.library) return { ok: true, source: null, repoMounted: state.repoMounted, mountStatus: state.mountStatus, categories: [], components: [] };
    const { filterIds, wantFull, filtered, toDigest } = filterComponentLibraryComponents({ library: state.library, args: body });
    const components = wantFull
      ? await Promise.all(filtered.map(async (/** @type {any} */ comp) => {
          /** @type {Record<string, any>} */ const item = { ...comp };
          if (filterIds && state.repoMounted && state.localMount?.repoPath) {
            if (comp.sourceFile) item.resolvedSourcePath = path.join(state.localMount.repoPath, comp.sourceFile);
            if (comp.docFile) {
              const doc = await readComponentDocFile(state.localMount.repoPath, comp.docFile);
              if (doc.ok) { item.docContent = /** @type {any} */ (doc).content; item.docTruncated = /** @type {any} */ (doc).truncated; }
            }
          }
          return item;
        }))
      : filtered.map(toDigest);
    return {
      ok: true, source: state.library.source, repoMounted: state.repoMounted, mountStatus: state.mountStatus,
      categories: state.library.categories, totalCount: state.library.components.length, components,
    };
  }
  return executeServerFeedbackReport({ body, rt, profileDir, serverPort });
}

/** @param {{ body: any, headers: any, tokenAgent: any, authedByToken: boolean, meta: any, rt: any, profileDir: any, hostAdapter: any }} params */
async function executeChangesFastpath({ body, headers, tokenAgent, authedByToken, meta, rt, profileDir, hostAdapter }) {
  const hasBrowserHeaders = headers.origin !== undefined || headers['sec-fetch-site'] !== undefined || headers.referer !== undefined;
  if (!tokenAgent && (!authedByToken && hasBrowserHeaders)) {
    throw Object.assign(new Error('禁止浏览器页面直接调用 Agent 修改单接口'), { status: 403, code: 'AGENT_TOKEN_REQUIRED' });
  }
  const candidate = tokenAgent ? (rt?.events?.agents?.getRoutingCandidate?.(tokenAgent.agentId) ?? null) : null;
  const rawCaller = isPlainObject(body.trustedCaller) ? body.trustedCaller : null;
  const trustedCaller = tokenAgent
    ? { agentId: tokenAgent.agentId, ...(candidate?.sessionId ? { sessionId: candidate.sessionId } : (typeof rawCaller?.sessionId === 'string' ? { sessionId: rawCaller.sessionId } : {})) }
    : rawCaller;
  const withInternalWrite = rt?.events?.withInternalWrite ?? rt?.events?.stateEngine?.withInternalWrite ?? null;
  const onMutated = (/** @type {any} */ info) => rt?.events?.notifyMutation?.(info);
  const common = {
    projectDir: meta.projectDir, profileDir, agentId: body.agentId, trustedCaller,
    projectId: body.projectId, batchId: body.batchId, ...(hostAdapter ? { hostAdapter } : {}),
  };
  if (body.action === 'get_changes') return agentGetChanges(common);
  if (body.action === 'ack_changes') {
    return agentAckChanges({
      ...common, payloadHash: body.payloadHash, note: body.note,
      presenceHub: rt?.events?.presence ?? null, onObserverUpdate: rt?.events?.emitThreadStream ?? null,
      withInternalWrite, onMutated,
    });
  }
  return agentReportChanges({
    ...common, results: body.results,
    presenceHub: rt?.events?.presence ?? null, onObserverUpdate: rt?.events?.emitThreadStream ?? null,
    withInternalWrite, onMutated,
  });
}

/** 在线 MCP 内存直通路由：`POST /<slug>/api/mcp-fastpath` */
/** @param {any} request @param {Record<string, any>} [opts] */
export async function handleMcpFastpath(request, {
  origin, meta, rt, profileDir, miyooHomeDir = null, hostAdapter = null, serverPort = null,
  isPublicReview = false, readJsonBody, verifyControlToken = null, verifyAgentToken = null, maxBytes = 1024 * 1024,
} = {}) {
  if (isPublicReview) return { status: 403, body: { code: 'PUBLIC_FORBIDDEN', message: '公网评审模式禁止访问 MCP 直通通道' } };
  if (request.method !== 'POST') return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
  const headers = request.headers ?? {};
  let tokenAgent = null;
  let authedByToken = false;
  if (headers['x-miyoo-control-token'] !== undefined) {
    if (typeof verifyControlToken !== 'function' || !verifyControlToken(headers['x-miyoo-control-token'])) return { status: 403, body: { code: 'CONTROL_TOKEN_INVALID', message: '控制令牌无效' } };
    authedByToken = true;
  }
  if (headers['x-miyoo-agent-token'] !== undefined) {
    tokenAgent = typeof verifyAgentToken === 'function' ? verifyAgentToken(headers['x-miyoo-agent-token']) : null;
    if (!tokenAgent) return { status: 403, body: { code: 'AGENT_TOKEN_INVALID', message: 'Agent 租约令牌缺失或无效' } };
    authedByToken = true;
  }
  if (headers.origin !== undefined && headers.origin !== origin) return { status: 403, body: { code: 'ORIGIN_FORBIDDEN', message: 'Origin 来源不匹配' } };
  if (!authedByToken) {
    if (!isLoopback(request)) return { status: 403, body: { code: 'LOCAL_ONLY_FORBIDDEN', message: '仅限本机受控调用 MCP 直通通道' } };
    const auth = authorizeLocalProtectedRequest(request, /** @type {string} */ (origin), { verifyControlToken, verifyAgentToken, verifyPageToken: rt?.verifyPageToken, requirePageToken: true, allowFetchSiteNone: true, crossSiteMessage: '禁止跨站访问 MCP 直通通道' });
    if (!auth.ok) return { status: auth.status, body: auth.body };
  }

  let body;
  try { body = await readJsonBody(request, maxBytes); }
  catch (err) {
    const e = /** @type {{ status?: number, message?: string }} */ (err);
    return { status: e?.status === 413 ? 413 : 400, body: { code: 'INVALID_BODY', message: e?.message || '请求体解析失败' } };
  }
  if (!isPlainObject(body) || typeof body.action !== 'string') return { status: 400, body: { code: 'INVALID_ACTION', message: '缺少必填字段 action' } };
  if (body.projectDir !== undefined) {
    const reqDir = typeof body.projectDir === 'string' ? body.projectDir.trim() : '';
    if (!reqDir || !meta?.projectDir || !(await samePath(reqDir, meta.projectDir))) return { status: 409, body: { code: 'PROJECT_MISMATCH', message: '请求目标项目目录与当前画布 slug 绑定路径不一致' } };
  }
  const actorId = tokenAgent?.agentId ?? (typeof body.agentId === 'string' && body.agentId ? body.agentId : 'mcp-agent');
  const mutCtx = { projectDir: meta?.projectDir, descDir: rt?.descDir, profileDir, rt, body, actorId };

  try {
    if (body.action === 'get_state') {
      if (body.scope !== undefined && !VALID_SCOPES.has(body.scope)) return { status: 400, body: { code: 'INVALID_SCOPE', message: `不支持的 scope：${String(body.scope)}` } };
      const loaded = await rt.load();
      let canvasData = loaded?.canvas ?? null;
      let layoutData = loaded?.layout ?? null;
      if (!canvasData) {
        const rawCanvas = (await read(path.join(rt.descDir, 'canvas.json'))).data;
        const rawLayout = (await readLayoutSafe(path.join(rt.descDir, 'layout.json'))).data;
        const envErrors = [...validateDocumentEnvelope('canvas', rawCanvas), ...validateDocumentEnvelope('layout', rawLayout)].filter(i => i.level === 'error');
        if (envErrors.length > 0) {
          const errors = (loaded?.diagnostics ?? envErrors).filter((/** @type {any} */ item) => item.level === 'error');
          return { status: 422, body: { code: 'PROJECT_LOAD_ERROR', message: errors.map((/** @type {any} */ i) => `${i.path} ${i.message}`).join('\n') || '画布描述文件加载失败' } };
        }
        canvasData = rawCanvas;
        layoutData = rawLayout;
      }
      const profile = await readProfileSafe(profileDir);
      const mockSummaries = loaded?.routing?.summary?.mocks
        ?? (await ignoreExpectedError(() => loadProjectMocks(rt.descDir), ['ENOENT', 'ENOTDIR'], { summaries: [] })).summaries;
      return {
        status: 200,
        body: buildScopedCanvasState({
          canvas: canvasData ?? {}, layout: layoutData ?? null, profile,
          routingServices: loaded?.routing?.summary?.services ?? null, mockSummaries,
          scope: body.scope, sceneId: typeof body.sceneId === 'string' && body.sceneId ? body.sceneId : undefined,
          boardId: typeof body.boardId === 'string' && body.boardId ? body.boardId : undefined,
          etags: loaded?.etags ?? null, rev: rt?.events?.getRev?.() ?? null, fastpath: true,
        }),
      };
    }
    if (body.action === 'batch_mutate') return { status: 200, body: await executeBatchMutate(mutCtx) };
    if (body.action === 'upsert_board') return { status: 200, body: await executeSingleBoardFastpath(mutCtx) };
    if (body.action === 'upsert_link') return { status: 200, body: await executeUpsertLinkFastpath(mutCtx) };
    if (body.action === 'remove') return { status: 200, body: await executeRemoveFastpath(mutCtx) };
    if (body.action === 'plan_boards') return { status: 200, body: await executePlanBoardsFastpath(mutCtx) };
    if (body.action === 'arrange_section') return { status: 200, body: await executeArrangeSectionFastpath(mutCtx) };
    if (body.action === 'get_changes' || body.action === 'ack_changes' || body.action === 'report_changes') {
      return { status: 200, body: await executeChangesFastpath({ body, headers, tokenAgent, authedByToken, meta, rt, profileDir, hostAdapter }) };
    }
    if (body.action === 'report_feedback' || body.action === 'get_component_library' || body.action === 'get_requirement_board') {
      return { status: 200, body: await executeAuxiliaryFastpath({ body, rt, profileDir, miyooHomeDir, serverPort }) };
    }
    return { status: 400, body: { code: 'UNKNOWN_ACTION', message: `不支持的直通操作：${body.action}` } };
  } catch (err) {
    const e = /** @type {Record<string, any>} */ (err);
    if (e?.code === 'ETAG_CONFLICT') return { status: 409, body: { code: 'ETAG_CONFLICT', message: '文件在写入期间发生变化，请重试' } };
    const status = typeof e?.statusCode === 'number' ? e.statusCode : (typeof e?.status === 'number' && Number.isInteger(e.status) ? e.status : 500);
    return {
      status,
      body: {
        code: e?.code ?? 'FASTPATH_ERROR', message: e?.message || 'MCP 直通执行失败',
        ...(e?.batchId !== undefined ? { batchId: e.batchId } : {}),
        ...(e?.payloadHash !== undefined ? { payloadHash: e.payloadHash } : {}),
        ...(e?.items !== undefined ? { items: e.items } : {}),
      },
    };
  }
}
