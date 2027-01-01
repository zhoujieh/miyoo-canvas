// @ts-check
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { partitionScopedDiagnostics, read, validate, validateDocumentEnvelope, write } from '@miyoo/schema';
import {
  applyUpsertBoardToDraft,
  collectBoardDiagnosticWarnings,
  computePinnedUnplacedNodes,
  deepEqualJson,
  realignBatchLayoutDraft,
  validateBoardUiTree,
} from '@miyoo/schema/canvas-mutations';
import { disposeQuietly } from '@miyoo/schema/errors';
import { iconNames } from '@miyoo/schema/layout';
import { BUILDING_LEASE_TTL_MS, DONE_LINGER_TTL_MS, sanitizeDisplayName } from '@miyoo/schema/presence';
import { resolveBoardGroupId } from '@miyoo/schema/runtime-primitives';
import { autoBindSessionGroup } from '@miyoo/server/agent-sessions';
import {
  collectFrameEtagsMap,
  commitPreparedFrames,
  prepareBoardFrameSource,
} from '@miyoo/server/figma-import';
import { recordLayoutWriteJournal } from '@miyoo/server/layout-guard';
import { projectIdFor, resolveProjectLocation } from '@miyoo/server/project-location';
import { callMcpFastpath } from '../fastpath-client.mjs';
import { DEVICE_PRESETS } from '../layout-helper.mjs';
import { logMcpStderr } from '../stderr-log.mjs';
import {
  clearActiveGenerating,
  createPlanBoardsTool,
  handlePlanBoards,
  isActiveGenerating,
  markActiveGenerating,
  pickNextPlannedBoard,
  pickNextRelayBoard,
  removeBoardsFromPlanState,
  resolveSafeJournalDir,
  themeSchema,
} from './board-plan.mjs';
import {
  agentId,
  boardId,
  checkDiagnostics,
  enumeration,
  label,
  name,
  number,
  previewId,
  projectFiles,
  readLayout,
  readOptionalProfile,
  resolveEffectiveProfileDir,
  retryConflict,
  title,
  tool,
} from './common.mjs';
import { getStateTool, handleGetState } from './get-state.mjs';
import { removeTarget, removeTool } from './remove-target.mjs';
import { appendFastpathImageBoardWarnings } from './web-image-guard.mjs';

const devicePresetNames = Object.keys(DEVICE_PRESETS).join('/');
const tabIconSummary = iconNames.join(', ');

/** @param {any[]} scenesSummary */
function buildRelayCanvasFromSummary(scenesSummary) {
  if (!Array.isArray(scenesSummary)) return null;
  return {
    scenes: scenesSummary.map(s => ({
      id: s.id,
      ...(s.parent ? { parent: s.parent } : {}),
      groupId: s.groupId ?? null,
      'x-agent-status': s['x-agent-status'],
      source: { kind: s.sourceKind ?? 'placeholder' },
    })),
  };
}

/**
 * 离线回退写单板：支持存量脏画板自愈降级告警，且 layout.json 失败时回滚 canvas.json
 * @param {any} file
 * @param {Record<string, any>} args
 * @param {string | undefined} profileOpt
 * @param {string | undefined} miyooHomeDir
 * @param {((canvasDoc: any, rootDir: string, meta: any) => void) | null} [onBoardWritten]
 * @param {string | null} [ownerAgentId]
 */
async function upsertBoardOffline(file, args, profileOpt, miyooHomeDir, onBoardWritten = null, ownerAgentId = null) {
  const id = args.boardId;
  if (args.source !== undefined) validateBoardUiTree(args.source, id);
  const canvasFile = await file('canvas');
  const layoutFile = await file('layout');
  const descDir = path.dirname(canvasFile);
  const { profileDir, profile } = await readOptionalProfile(file.projectRoot, profileOpt, miyooHomeDir);
  const journalDir = await resolveSafeJournalDir(file.projectRoot, profileOpt, miyooHomeDir);
  const devices = profile?.devices ?? {};

  const { priorCanvas, initialLayoutEtag, built, writtenCanvas, committedFrames } = await retryConflict(async () => {
    const { data: pCanvas, etag: canvasEtag } = await read(canvasFile);
    const { data: pLayout, etag: layoutEtag } = await readLayout(layoutFile);
    checkDiagnostics(validateDocumentEnvelope('canvas', pCanvas));
    checkDiagnostics(validateDocumentEnvelope('layout', pLayout));

    const existingBoard = (/** @type {Array<{ id?: string, source?: Record<string, unknown> }>} */ (pCanvas.scenes ?? [])).find(s => s?.id === id) ?? null;
    const prepared = await prepareBoardFrameSource(descDir, args, { existingBoard });
    const effectiveArgs = prepared.args;

    const draftCanvas = structuredClone(pCanvas);
    const draftLayout = structuredClone(pLayout);
    const hadPriorNodes = pLayout?.nodes !== undefined;
    draftLayout.nodes ??= {};
    const pinned = computePinnedUnplacedNodes(pCanvas, draftLayout, devices);
    let layoutChanged = false;
    /** @type {any[]} */ const layoutOps = [];
    if (pinned) { Object.assign(draftLayout.nodes, pinned); layoutChanged = true; layoutOps.push({ kind: 'pin_nodes', nodes: pinned }); }

    const up = applyUpsertBoardToDraft({
      draftCanvas, draftLayout, args: effectiveArgs, options: { profile, devices, ownerAgentId, strictSingleBoard: true },
    });
    if (up.layoutMutated) layoutChanged = true;
    if (up.layoutOp) layoutOps.push(up.layoutOp);
    if (!hadPriorNodes && Object.keys(draftLayout.nodes).length === 0) delete draftLayout.nodes;
    if (layoutChanged && deepEqualJson(draftLayout, pLayout)) layoutChanged = false;

    const targetIds = [id, ...up.createdSectionIds];
    const allDiagnostics = await validate(
      { canvas: draftCanvas, ...(layoutChanged ? { layout: draftLayout } : {}), ...(profile !== undefined ? { profile } : {}) },
      { origin: profile !== undefined ? 'local' : 'repo', profileDir: profileDir ?? '.', descDir, realpath },
    );
    const nonProfile = allDiagnostics.filter((/** @type {any} */ item) => !item.path.startsWith('/profile.json'));
    const { blockingErrors, legacyWarnings } = partitionScopedDiagnostics(nonProfile, {
      targetIds, canvas: draftCanvas, layout: layoutChanged ? draftLayout : pLayout,
    });
    checkDiagnostics(blockingErrors);
    const diagWarnings = collectBoardDiagnosticWarnings({ board: up.board, scenePath: up.scenePath, diagnostics: allDiagnostics, profile });
    const committed = prepared.pendingFrame
      ? await commitPreparedFrames(descDir, [prepared.pendingFrame], { projectDir: file.projectRoot })
      : null;
    let wCanvas;
    try {
      wCanvas = await write(canvasFile, draftCanvas, { expectedEtag: canvasEtag, ensureProjectUuid: true });
    } catch (canvasErr) {
      if (committed) {
        await disposeQuietly(
          () => committed.rollback(),
          err => logMcpStderr('回滚单板 Frame HTML 失败', err),
        );
      }
      throw canvasErr;
    }
    return {
      priorCanvas: pCanvas,
      initialLayoutEtag: layoutEtag,
      built: { draftCanvas, draftLayout, layoutChanged, layoutOps, up, targetIds, warnings: [...up.warnings, ...diagWarnings, ...legacyWarnings] },
      writtenCanvas: wCanvas,
      committedFrames: committed,
    };
  });

  let writtenLayout = null;
  if (built.layoutChanged) {
    let firstAttempt = true;
    try {
      writtenLayout = await retryConflict(async () => {
        if (firstAttempt) {
          firstAttempt = false;
          return write(layoutFile, built.draftLayout, { expectedEtag: initialLayoutEtag });
        }
        const latestCanvas = await read(canvasFile);
        const latestLayout = await readLayout(layoutFile);
        checkDiagnostics(validateDocumentEnvelope('canvas', latestCanvas.data));
        checkDiagnostics(validateDocumentEnvelope('layout', latestLayout.data));
        const realigned = realignBatchLayoutDraft({
          latestCanvas: latestCanvas.data, latestLayout: latestLayout.data, draft: built, options: { profile, devices },
        });
        if (!realigned.layoutChanged) return null;
        return write(layoutFile, realigned.draftLayout, { expectedEtag: latestLayout.etag });
      });
    } catch (layoutErr) {
      if (committedFrames) {
        await disposeQuietly(
          () => committedFrames.rollback(),
          err => logMcpStderr('回滚单板 Frame HTML 失败', err),
        );
      }
      await disposeQuietly(
        () => write(canvasFile, priorCanvas, { expectedEtag: writtenCanvas.etag }),
        err => logMcpStderr('回滚单板 canvas.json 失败', err),
      );
      throw layoutErr;
    }
    if (writtenLayout && journalDir) await recordLayoutWriteJournal(journalDir, writtenLayout.etag, 'mcp');
  }

  const finalBoard = writtenCanvas.data.scenes.find((/** @type {any} */ b) => b.id === id) ?? built.up.board;
  onBoardWritten?.(writtenCanvas.data, file.projectRoot, {
    placedIntoGroup: built.up.placedIntoGroup,
    transitionedToReady: built.up.transitionedToReady,
  });
  const frameResults = committedFrames?.frameResults ?? [];
  const frameEtags = collectFrameEtagsMap(frameResults);
  return {
    board: finalBoard,
    ...(frameResults[0]?.etag ? { frameEtag: frameResults[0].etag } : {}),
    ...(frameEtags ? { frameEtags } : {}),
    ...(writtenLayout && built.up.layoutMutated && Object.hasOwn(writtenLayout.data.nodes ?? {}, id) ? { position: writtenLayout.data.nodes[id] } : {}),
    ...(built.warnings.length ? { warnings: built.warnings } : {}),
    ...(finalBoard?.['x-agent-status'] === 'building' ? {
      pendingReady: true,
      nextRequiredAction: `页面代码与路由完成后，请再次调用 miyoo_upsert_board(boardId="${id}", source={kind:"url",...}, "x-agent-status"="ready") 完成收口`,
    } : {}),
  };
}

const deviceSchema = {
  anyOf: [
    { type: 'string', minLength: 1, maxLength: 40 },
    { type: 'object', maxDepth: 1, maxProperties: 4, maxBytes: 256, maxStringLength: 40 },
  ],
  description: `设备预设名（${devicePresetNames}）或 {w,h,radius?}。`,
};
const radiusSchema = {
  anyOf: [{ type: 'number', minimum: 0, maximum: 512 }, { type: 'null' }],
  description: '画板圆角（px，传 0 呈现直角；传 null 恢复默认设备圆角）。',
};
const contextSchema = {
  anyOf: [
    {
      type: 'object', additionalProperties: true, maxDepth: 5,
      maxProperties: 16, maxItems: 16, maxBytes: 16384, maxStringLength: 4096,
    },
    { type: 'null' },
  ],
  description: `设备宿主上下文（支持 orientation、host、statusBarColor、navigation、tabBar、safeArea、safeAreaMode、safeAreaAdapt、clientType、version 与 x-* 扩展键；传 null 清除 context 或移除内部单键；tabBar.items[].icon 可用键名：${tabIconSummary}）。`,
};

export const boardTools = [
  getStateTool,
  tool('miyoo_upsert_board', '按 ID 新增或增量更新一块画板。支持多端画板源：url（Web 真实路由）、miniapp（小程序，支持 capsuleSafeArea/pageStack/uiTree）、native-app（iOS/Android/Harmony 原生端，支持 platform/uiTree/liveAttach）、image 与 placeholder。放画板前请先调用 miyoo_get_state 查看现有左侧导航场景（role="scene"），默认自动选择语义最匹配的已有场景作为 parent；若无匹配场景或场景列表为空，请传入新 parent 与 parentTitle 自动先新建顶层场景（nav: true）再放入该画板，不要默认裸丢到未分组画布。新画板省略 source 时使用占位源；不推荐传绝对坐标 x/y，优先省略坐标由容器自动落位，或传语义相对定位参数 after（紧跟指定画板右侧）。已有画板坐标由用户掌控，同父容器更新时传入位置参数会被忽略并返回 warning；严禁直接编辑 canvas/layout.json 或先删再建已有画板。', {
    boardId,
    title,
    parent: { ...boardId, description: '推荐。目标顶层左侧导航场景（role="scene"）、子分组 Section（role="section"）或页面 ID。新建画板前先查看现有左侧场景，默认选择语义最匹配的已有场景；若无匹配或场景为空，搭配 parentTitle 自动新建顶层场景（nav: true）后再放入；省略 parent 且传入 after 时自动继承参考画板所属父容器。' },
    parentTitle: { ...title, description: '当没有匹配的现有左侧场景且 parent 不存在时，用于自动新建顶层导航场景（nav: true）的标题。' },
    parentKind: enumeration('flow', 'state', 'free'),
    after: { ...boardId, description: '语义相对定位（推荐）：将新画板紧跟指定同容器参考画板右侧落位（有遮挡时向下避让）；与 x/y 互斥，仅对新画板或更换 parent 时生效。' },
    source: {
      anyOf: [
        { type: 'object', maxDepth: 4, maxProperties: 16, maxItems: 16, maxBytes: 4096, maxStringLength: 1024 },
        { type: 'object', additionalProperties: true, required: ['kind'], maxDepth: 8, maxProperties: 32, maxItems: 128, maxBytes: 65536, maxStringLength: 1024, properties: { kind: enumeration('miniapp', 'native-app') } },
        { type: 'object', additionalProperties: true, required: ['kind'], maxDepth: 4, maxProperties: 16, maxItems: 16, maxBytes: 524288, maxStringLength: 524288, properties: { kind: enumeration('frame') } },
      ],
      description: '画板源，支持 url、frame（本地 HTML Frame，可传 frameId/html/expectedEtag 安全落盘至 canvas/frames/<frameId>.html）、miniapp（含 entryPath/appId/uiTree）、native-app（含 platform/route/uiTree）、image 与 placeholder。',
    },
    device: deviceSchema,
    radius: radiusSchema,
    theme: { ...themeSchema, description: '可选主题名（如 light / dark）。' },
    context: contextSchema,
    preview: { anyOf: [previewId, { type: 'null' }], description: '绑定的预览 ID（写入 x-preview）；传 null 解绑回主预览；省略则保持原样。' },
    identity: { anyOf: [boardId, { type: 'null' }], description: '绑定的场景账号身份 ID（写入 data.identity）；传 null 恢复默认身份；省略则保持原样。' },
    mock: { anyOf: [boardId, { type: 'null' }], description: '挂载的代理层接口模拟方案 ID（对应 canvas/mocks/<id>.json，写入 data.mock）；传 null 卸载；省略则保持原样。' },
    x: { ...number, description: '不推荐主动传入；仅对新画板或更换 parent 时生效（与 after 互斥），优先省略或使用 after 语义定位。' },
    y: { ...number, description: '不推荐主动传入；仅对新画板或更换 parent 时生效（与 after 互斥），优先省略或使用 after 语义定位。' },
    status: enumeration('draft', 'ready', 'todo', 'deprecated'),
    'x-agent-status': enumeration('building', 'ready'),
    agentId,
    agentName: name,
    label,
  }, ['boardId']),
  createPlanBoardsTool({ deviceSchema, radiusSchema, contextSchema }),
  removeTool,
];

/** @param {string} toolName @param {Record<string, any>} args @param {import('../mcp-types.mjs').McpToolContext} ctx */
export async function handleBoardTool(toolName, args, ctx) {
  if (toolName === 'miyoo_get_state') return handleGetState(args, ctx);
  if (toolName === 'miyoo_plan_boards') return handlePlanBoards(args, ctx);
  if (toolName === 'miyoo_upsert_board' && args.source !== undefined) validateBoardUiTree(args.source, args.boardId);

  let writtenCanvas = /** @type {any} */ (null);
  let writtenProjectRoot = /** @type {string | null} */ (null);
  let resolvedGroupId = /** @type {string | null} */ (null);
  let placedIntoGroup = false;
  let transitionedToReady = false;
  const effectiveAgentId = ctx.registeredAgentId ?? ((toolName === 'miyoo_upsert_board' || toolName === 'miyoo_remove') ? args.agentId : null);

  const result = await ctx.runSerializedWrite(async () => {
    if (toolName === 'miyoo_upsert_board') {
      const fp = await callMcpFastpath({
        action: 'upsert_board',
        ...args,
        ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
      }, ctx);
      if (fp.hit) {
        const { _meta, ...clean } = fp.data ?? {};
        resolvedGroupId = _meta?.resolvedGroupId ?? null;
        placedIntoGroup = Boolean(_meta?.placedIntoGroup);
        transitionedToReady = Boolean(_meta?.transitionedToReady);
        writtenCanvas = buildRelayCanvasFromSummary(_meta?.scenes);
        return appendFastpathImageBoardWarnings(clean, [{ tool: 'miyoo_upsert_board', args }], ctx);
      }
      const file = await projectFiles(ctx.project);
      return upsertBoardOffline(file, args, ctx.profile, ctx.miyooHomeDir, (canvasDoc, rootDir, meta) => {
        writtenCanvas = canvasDoc;
        writtenProjectRoot = rootDir;
        resolvedGroupId = resolveBoardGroupId(canvasDoc, args.boardId);
        placedIntoGroup = Boolean(meta?.placedIntoGroup);
        transitionedToReady = Boolean(meta?.transitionedToReady);
      }, effectiveAgentId);
    }
    if (toolName === 'miyoo_remove') {
      const fp = await callMcpFastpath({
        action: 'remove',
        ...args,
        ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
      }, ctx);
      if (fp.hit) {
        const { _meta, ...clean } = fp.data ?? {};
        writtenCanvas = buildRelayCanvasFromSummary(_meta?.scenes);
        return clean;
      }
      const file = await projectFiles(ctx.project);
      return removeTarget(file, args, ctx.profile, ctx.miyooHomeDir, canvasDoc => { writtenCanvas = canvasDoc; });
    }
    throw new Error('未知工具：' + toolName);
  });

  if (toolName === 'miyoo_upsert_board' && placedIntoGroup && resolvedGroupId && ctx.trustedCaller?.sessionId) {
    const projectRoot = writtenProjectRoot ?? await realpath((await resolveProjectLocation(ctx.project)).root);
    const profileDir = resolveEffectiveProfileDir(projectRoot, ctx.profile, ctx.miyooHomeDir);
    await autoBindSessionGroup({
      projectDir: projectRoot, profileDir, projectId: projectIdFor(projectRoot), sessionId: ctx.trustedCaller.sessionId,
      agentId: ctx.registeredAgentId ?? null, groupId: resolvedGroupId, origin: 'mcp',
      provider: ctx.getClientType?.() ?? null, label: sanitizeDisplayName(args.agentName, 40) ?? ctx.getClientDisplayName?.() ?? null,
    }).catch((/** @type {unknown} */ err) => { logMcpStderr('自动绑定画板分组失败', err); });
  }

  const removedIds = toolName === 'miyoo_remove' && Array.isArray(/** @type {any} */ (result)?.removed?.removedIds)
    ? /** @type {any} */ (result).removed.removedIds.slice(0, 200)
    : [];
  const removedActive = Boolean(
    toolName === 'miyoo_remove' && effectiveAgentId
    && removedIds.some((/** @type {string} */ rid) => isActiveGenerating(ctx, effectiveAgentId, rid)),
  );
  if (toolName === 'miyoo_remove' && removedIds.length > 0) removeBoardsFromPlanState(ctx, removedIds);

  if (effectiveAgentId && (toolName === 'miyoo_upsert_board' || removedIds.length > 0)) {
    const isBuilding = args['x-agent-status'] === 'building';
    const isReady = args['x-agent-status'] === 'ready' || (!isBuilding && transitionedToReady);
    if (toolName === 'miyoo_upsert_board') {
      if (isBuilding) markActiveGenerating(ctx, effectiveAgentId, [args.boardId]);
      else if (isReady) clearActiveGenerating(ctx, effectiveAgentId, [args.boardId]);
    }
    const boardTarget = {
      boardId: args.boardId,
      ...(resolvedGroupId ? { sceneId: resolvedGroupId } : {}),
      ...(args.label !== undefined ? { label: args.label } : {}),
      action: isBuilding ? 'generating' : (isReady ? 'done' : 'editing'),
      ...(isBuilding ? { buildingLease: true } : {}),
      ttlMs: isBuilding ? BUILDING_LEASE_TTL_MS : (isReady ? DONE_LINGER_TTL_MS : 30_000),
    };
    let nextRelay = null;
    if (toolName === 'miyoo_upsert_board' && isReady) {
      nextRelay = pickNextRelayBoard(ctx, effectiveAgentId, writtenCanvas, args.boardId, resolvedGroupId);
    } else if (toolName === 'miyoo_remove' && removedActive) {
      nextRelay = pickNextPlannedBoard(ctx, effectiveAgentId, writtenCanvas);
    }
    const relayTarget = nextRelay
      ? {
          boardId: nextRelay.board.id,
          ...(nextRelay.groupId ? { sceneId: nextRelay.groupId } : {}),
          ...(args.label !== undefined ? { label: args.label } : {}),
          action: 'generating', buildingLease: true, ttlMs: BUILDING_LEASE_TTL_MS,
        }
      : null;
    if (nextRelay) markActiveGenerating(ctx, effectiveAgentId, [nextRelay.board.id]);

    const targets = toolName === 'miyoo_remove'
      ? (relayTarget ? [relayTarget] : [])
      : (relayTarget ? [boardTarget, relayTarget] : [boardTarget]);
    const payload = toolName === 'miyoo_remove'
      ? (relayTarget
          ? { action: 'generating', boardId: relayTarget.boardId, ...(relayTarget.sceneId ? { sceneId: relayTarget.sceneId } : {}), ttlMs: BUILDING_LEASE_TTL_MS, removeBoardIds: removedIds, targets }
          : { action: 'editing', removeBoardIds: removedIds })
      : { label: args.label, boardId: args.boardId, ...(resolvedGroupId ? { sceneId: resolvedGroupId } : {}), action: boardTarget.action, ttlMs: boardTarget.ttlMs, ...((isBuilding || isReady) ? { targets } : {}) };
    void ctx.enqueuePresence(() => ctx.report({
      agentId: effectiveAgentId,
      name: sanitizeDisplayName(args.agentName, 40) ?? ctx.getClientDisplayName?.() ?? effectiveAgentId.slice(0, 40),
      mergeTargets: true, ...payload,
    })).catch((/** @type {unknown} */ err) => { logMcpStderr('上报画板光标失败', err); });
  }
  return result;
}
