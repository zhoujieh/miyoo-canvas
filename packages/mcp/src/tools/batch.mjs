// @ts-check
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { read, SERVICE_ID_PATTERN, validate, validateDocument, write } from '@miyoo/schema';
import { validateUiNodeTree } from '@miyoo/schema/ui-node-tree';
import { recordLayoutWriteJournal } from '@miyoo/server/layout-guard';
import { disposeQuietly } from '@miyoo/schema/errors';
import { callMcpFastpath } from '../fastpath-client.mjs';
import { logMcpStderr } from '../stderr-log.mjs';
import {
  computeAutoPosition,
  mergeSectionAutoExpand,
  resolveBoardSize,
} from '../layout-helper.mjs';
import { computePinnedUnplacedNodes, resolveSafeJournalDir } from './board-plan.mjs';
import {
  agentId,
  checkDiagnostics,
  enumeration,
  label,
  name,
  object,
  projectFiles,
  readLayout,
  readOptionalProfile,
  retryConflict,
  tool,
  updatePosition,
} from './common.mjs';
import { appendFastpathImageBoardWarnings, createWebProjectImageBoardWarning } from './web-image-guard.mjs';

const MAX_BATCH_OPS = 64;
const ALLOWED_LINK_KINDS = new Set(['navigate', 'state', 'data', 'event']);
const REMOVE_TARGET_MAP = /** @type {Readonly<Record<string, string>>} */ (Object.freeze({ board: 'scenes', link: 'links', group: 'groups', page: 'pages' }));

/** @param {any} source
 * @param {string} id */
export function validateSourceUiTree(source, id) {
  if (!object(source) || source.uiTree === undefined || source.uiTree === null) return;
  const surfaceKind = source.kind === 'miniapp'
    ? 'miniapp'
    : (source.kind === 'native-app' ? 'native-app' : 'web');
  const check = validateUiNodeTree(source.uiTree, { surfaceKind });
  if (!check.valid) {
    const detail = check.errors.map(err => `${err.path || '/'} ${err.message}`).join('；');
    throw new Error(`画板「${id}」的 uiTree 校验失败：${detail}`);
  }
}

/** @param {any} canvas
 * @param {string} from
 * @param {string} to */
function generateUniqueLinkId(canvas, from, to) {
  const existingIds = new Set([
    ...(canvas.groups ?? []).map((/** @type {any} */ x) => x.id),
    ...(canvas.pages ?? []).map((/** @type {any} */ x) => x.id),
    ...(canvas.scenes ?? []).map((/** @type {any} */ x) => x.id),
    ...(canvas.links ?? []).map((/** @type {any} */ x) => x.id),
  ]);
  const base = (`link-${from}-${to}`).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 56).replace(/-+$/, '');
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`.slice(0, 64);
    if (!existingIds.has(candidate)) return candidate;
  }
  throw new Error('无法生成唯一连线 ID');
}

/** @param {Record<string, any>} args */
function collectBatchOps(args) {
  const ops = [];
  if (Array.isArray(args.sections)) {
    for (const item of args.sections) ops.push({ tool: 'miyoo_upsert_section', args: item });
  }
  if (Array.isArray(args.boards)) {
    for (const item of args.boards) ops.push({ tool: 'miyoo_upsert_board', args: item });
  }
  if (Array.isArray(args.links)) {
    for (const item of args.links) ops.push({ tool: 'miyoo_upsert_link', args: item });
  }
  if (Array.isArray(args.ops)) {
    for (const item of args.ops) ops.push({ tool: item.tool, args: item.args });
  }
  if (!ops.length) {
    throw new Error('miyoo_batch_mutate 至少需要 1 项操作（ops / boards / links / sections）');
  }
  if (ops.length > MAX_BATCH_OPS) {
    throw new Error(`单次 miyoo_batch_mutate 最多支持 ${MAX_BATCH_OPS} 项操作`);
  }
  return ops;
}

/** @param {any} draftCanvas
 * @param {any} draftLayout
 * @param {Record<string, any>} opArgs */
function applyOfflineCascadeRemove(draftCanvas, draftLayout, opArgs) {
  const { id, targetType, cascade = false } = opArgs;
  if (typeof id !== 'string' || !id) throw new Error('remove 缺少 id');
  if (targetType !== undefined && !Object.hasOwn(REMOVE_TARGET_MAP, targetType)) {
    throw new Error(`不支持的删除目标类型：${String(targetType)}`);
  }
  const collections = targetType ? [REMOVE_TARGET_MAP[targetType]] : ['scenes', 'links', 'pages', 'groups'];
  const removedKind = collections.find(col => draftCanvas[col].some((/** @type {any} */ item) => item.id === id));
  if (!removedKind) throw new Error(`找不到要删除的目标：${id}`);
  if (removedKind === 'groups' && cascade !== true) {
    throw new Error('删除分组需显式传入 cascade: true');
  }
  if (removedKind === 'links') {
    draftCanvas.links = draftCanvas.links.filter((/** @type {any} */ l) => l.id !== id);
    return { removedNodeIds: new Set(), layoutMutated: false };
  }
  if (removedKind === 'pages') {
    const hasChildren = [...draftCanvas.groups, ...draftCanvas.pages, ...draftCanvas.scenes].some(item => item?.parent === id);
    if (hasChildren && cascade !== true) {
      throw new Error('该页面下存在子节点，删除需显式传入 cascade: true 确认');
    }
  }
  const removedNodeIds = new Set([id]);
  if (removedKind === 'groups' || removedKind === 'pages') {
    let added = true;
    while (added) {
      added = false;
      for (const item of [...draftCanvas.groups, ...draftCanvas.pages, ...draftCanvas.scenes]) {
        if (item?.parent && removedNodeIds.has(item.parent) && !removedNodeIds.has(item.id)) {
          removedNodeIds.add(item.id);
          added = true;
        }
      }
    }
  }
  draftCanvas.groups = draftCanvas.groups.filter((/** @type {any} */ g) => !removedNodeIds.has(g.id));
  draftCanvas.pages = draftCanvas.pages.filter((/** @type {any} */ p) => !removedNodeIds.has(p.id));
  draftCanvas.scenes = draftCanvas.scenes.filter((/** @type {any} */ s) => !removedNodeIds.has(s.id));
  draftCanvas.links = draftCanvas.links.filter((/** @type {any} */ l) => !removedNodeIds.has(l.from) && !removedNodeIds.has(l.to));
  let layoutMutated = false;
  for (const rid of removedNodeIds) {
    if (Object.hasOwn(draftLayout.nodes, rid)) {
      delete draftLayout.nodes[rid];
      layoutMutated = true;
    }
  }
  if (draftLayout.view?.focus && removedNodeIds.has(draftLayout.view.focus)) {
    delete draftLayout.view.focus;
    layoutMutated = true;
  }
  return { removedNodeIds, layoutMutated };
}

/** @param {{ priorCanvas: any, priorLayout: any, ops: any[], profile: any, devices: any }} params */
function buildOfflineBatchDraft({ priorCanvas, priorLayout, ops, profile, devices }) {
  const draftCanvas = structuredClone(priorCanvas);
  const draftLayout = structuredClone(priorLayout);
  const hadPriorNodes = priorLayout.nodes !== undefined;
  draftCanvas.groups ??= [];
  draftCanvas.pages ??= [];
  draftCanvas.scenes ??= [];
  draftCanvas.links ??= [];
  draftLayout.nodes ??= {};

  let layoutChanged = false;
  const pinned = computePinnedUnplacedNodes(priorCanvas, draftLayout, devices);
  if (pinned) {
    Object.assign(draftLayout.nodes, pinned);
    layoutChanged = true;
  }

  const applied = { sections: 0, boards: 0, links: 0, removed: 0 };
  const results = [];
  const warnings = [];

  for (const op of ops) {
    const toolName = op.tool.startsWith('miyoo_') ? op.tool : `miyoo_${op.tool}`;
    const opArgs = op.args;
    if (toolName === 'miyoo_upsert_section') {
      const id = opArgs.sectionId ?? opArgs.id;
      if (typeof id !== 'string' || !id.trim()) throw new Error('section 缺少 sectionId/id');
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
      if (idx < 0) draftCanvas.groups.push(next);
      else draftCanvas.groups[idx] = next;
      if (opArgs.x !== undefined || opArgs.y !== undefined || opArgs.w !== undefined || opArgs.h !== undefined) {
        updatePosition(draftLayout, { boardId: id, x: opArgs.x, y: opArgs.y, w: opArgs.w, h: opArgs.h });
        layoutChanged = true;
      }
      applied.sections += 1;
      results.push({ tool: toolName, id, section: next });
      continue;
    }

    if (toolName === 'miyoo_upsert_board') {
      const id = opArgs.boardId;
      if (typeof id !== 'string' || !id.trim()) throw new Error('board 缺少 boardId');
      const { boardId: _b, after, x, y, parentTitle, parentKind, agentId: _a, agentName: _an, label: _lbl, preview, identity, mock, ...fields } = opArgs;
      if (after !== undefined && (x !== undefined || y !== undefined)) throw new Error('after 与 x/y 不能同时传入');
      if (fields.source !== undefined) validateSourceUiTree(fields.source, id);

      const idx = draftCanvas.scenes.findIndex((/** @type {any} */ b) => b.id === id);
      const existing = idx >= 0 ? draftCanvas.scenes[idx] : null;
      const afterBoard = after ? draftCanvas.scenes.find((/** @type {any} */ b) => b.id === after) : null;
      if (after && !afterBoard) throw new Error(`after 指定的参考画板不存在：${after}`);
      const effectiveFields = { ...fields };
      if (after && !existing && effectiveFields.parent === undefined && afterBoard?.parent !== undefined) {
        effectiveFields.parent = afterBoard.parent;
      }
      if (effectiveFields.parent && (parentTitle !== undefined || parentKind !== undefined)) {
        const hasParent = draftCanvas.groups.some((/** @type {any} */ g) => g.id === effectiveFields.parent) || draftCanvas.pages.some((/** @type {any} */ p) => p.id === effectiveFields.parent);
        if (!hasParent) {
          const resolvedKind = parentKind ?? 'free';
          draftCanvas.groups.push({
            id: effectiveFields.parent,
            title: parentTitle ?? effectiveFields.parent,
            kind: resolvedKind,
            ...(resolvedKind !== 'section' ? { nav: true } : {}),
          });
        }
      }
      const baseBoard = existing ?? { id, source: { kind: 'placeholder' } };
      const board = { ...baseBoard, ...effectiveFields };
      if (fields.radius === null) delete board.radius;
      if (preview === null) delete board['x-preview'];
      else if (preview !== undefined) {
        if (typeof preview !== 'string' || preview.length < 2 || preview.length > 30 || !SERVICE_ID_PATTERN.test(preview)) {
          throw new Error('工具参数无效：preview（须为 2..30 位小写字母、数字和单连字符且不能以 xn- 开头）');
        }
        board['x-preview'] = preview;
      }
      if (identity !== undefined || mock !== undefined) {
        const nextData = object(board.data) ? { ...board.data } : {};
        if (identity === null) delete nextData.identity;
        else if (identity !== undefined) nextData.identity = identity;
        if (mock === null) delete nextData.mock;
        else if (mock !== undefined) nextData.mock = mock;
        if (Object.keys(nextData).length) board.data = nextData;
        else delete board.data;
      }
      if ((baseBoard['x-agent-status'] === 'building' || baseBoard['x-agent-status'] === 'interrupted') &&
          effectiveFields['x-agent-status'] === undefined &&
          (effectiveFields.source?.kind === 'url' || effectiveFields.source?.kind === 'miniapp' || effectiveFields.source?.kind === 'native-app')) {
        board['x-agent-status'] = 'ready';
      }
      if (board['x-agent-status'] === 'ready') {
        delete board['x-agent-interrupted'];
        delete board['x-agent-owner'];
      }
      if (idx < 0) draftCanvas.scenes.push(board); else draftCanvas.scenes[idx] = board;
      warnings.push(...[createWebProjectImageBoardWarning(board, profile, `/canvas.json/scenes/${idx < 0 ? draftCanvas.scenes.length - 1 : idx}`)].filter(Boolean));

      const parentChanged = effectiveFields.parent !== undefined && effectiveFields.parent !== existing?.parent;
      const existingPos = Object.hasOwn(draftLayout.nodes, id) ? draftLayout.nodes[id] : null;
      const hasExplicit = x !== undefined || y !== undefined;
      const ignorePos = Boolean(existing && !parentChanged && (hasExplicit || after));
      if (ignorePos) {
        warnings.push({ level: 'warning', path: `/layout.json/nodes/${id}`, code: 'POSITION_IGNORED', message: '画板位置由用户掌控，已忽略对已有画板传入的位置参数' });
      } else if (hasExplicit) {
        const beforeSnapshot = structuredClone(draftLayout);
        updatePosition(draftLayout, { boardId: id, x, y });
        const expanded = mergeSectionAutoExpand({
          beforeLayout: beforeSnapshot,
          afterCanvas: draftCanvas,
          afterNodes: { [id]: draftLayout.nodes[id] },
          beforeNodes: {},
          devices,
        });
        for (const [nid, nval] of Object.entries(expanded.after)) {
          if (nval) updatePosition(draftLayout, { boardId: nid, ...nval });
        }
        layoutChanged = true;
      } else if (!existingPos || parentChanged || after) {
        const beforeSnapshot = structuredClone(draftLayout);
        const size = resolveBoardSize(board, draftCanvas, profile);
        const autoPos = computeAutoPosition({
          boardId: id,
          parent: board.parent,
          after: after ?? null,
          w: size.w,
          h: size.h,
          canvas: draftCanvas,
          layout: draftLayout,
          profile,
        });
        updatePosition(draftLayout, { boardId: id, ...autoPos });
        const expanded = mergeSectionAutoExpand({
          beforeLayout: beforeSnapshot,
          afterCanvas: draftCanvas,
          afterNodes: { [id]: autoPos },
          beforeNodes: {},
          devices,
        });
        for (const [nid, nval] of Object.entries(expanded.after)) {
          if (nval) updatePosition(draftLayout, { boardId: nid, ...nval });
        }
        layoutChanged = true;
      }

      applied.boards += 1;
      results.push({ tool: toolName, boardId: id, position: draftLayout.nodes[id] ?? null });
      continue;
    }

    if (toolName === 'miyoo_upsert_link') {
      const { linkId, from, to, kind, label: linkLabel, anchor } = opArgs;
      if (typeof from !== 'string' || typeof to !== 'string' || !from || !to) throw new Error('link 缺少必填字段 from / to');
      if (kind !== undefined && !ALLOWED_LINK_KINDS.has(kind)) throw new Error(`不支持的连线类型：${kind}`);
      let idx = linkId ? draftCanvas.links.findIndex((/** @type {any} */ item) => item.id === linkId) : -1;
      if (idx < 0 && !linkId) {
        idx = draftCanvas.links.findIndex((/** @type {any} */ item) => item.from === from && item.to === to && (item.kind ?? 'navigate') === (kind ?? 'navigate'));
      }
      const targetId = linkId ?? (idx >= 0 ? draftCanvas.links[idx].id : generateUniqueLinkId(draftCanvas, from, to));
      const prior = idx >= 0 ? draftCanvas.links[idx] : { id: targetId, kind: 'navigate' };
      const next = {
        ...prior,
        from,
        to,
        ...(kind !== undefined ? { kind } : {}),
        ...(linkLabel !== undefined ? { label: linkLabel } : {}),
      };
      if (anchor === null) delete next.anchor;
      else if (object(anchor)) {
        next.anchor = {
          ...(object(prior.anchor) ? prior.anchor : {}),
          ...anchor,
          ...(anchor.point ? { point: { ...anchor.point } } : {}),
        };
      }
      if (idx < 0) draftCanvas.links.push(next);
      else draftCanvas.links[idx] = next;
      applied.links += 1;
      results.push({ tool: toolName, linkId: targetId });
      continue;
    }

    if (toolName === 'miyoo_remove') {
      const removed = applyOfflineCascadeRemove(draftCanvas, draftLayout, opArgs);
      if (removed.layoutMutated) layoutChanged = true;
      applied.removed += 1;
      results.push({
        tool: toolName,
        removedId: opArgs.id,
        ...(removed.removedNodeIds.size ? { removedIds: [...removed.removedNodeIds] } : {}),
      });
      continue;
    }

    throw new Error(`miyoo_batch_mutate 不支持的操作工具：${op.tool}`);
  }

  if (!hadPriorNodes && Object.keys(draftLayout.nodes).length === 0) delete draftLayout.nodes;
  if (layoutChanged && isDeepStrictEqual(draftLayout, priorLayout)) layoutChanged = false;

  return { draftCanvas, draftLayout, layoutChanged, applied, results, warnings };
}

/** @param {{ draftCanvas: any, draftLayout: any, profile: any, profileDir: string | null, descDir: string }} params */
async function validateOfflineBatchDocs({ draftCanvas, draftLayout, profile, profileDir, descDir }) {
  const diagnostics = await validate(
    {
      canvas: draftCanvas,
      layout: draftLayout,
      ...(profile !== undefined ? { profile } : {}),
    },
    {
      origin: profile !== undefined ? 'local' : 'repo',
      profileDir: profileDir ?? '.',
      descDir,
      realpath,
    },
  );
  checkDiagnostics(diagnostics.filter(item => !item.path.startsWith('/profile.json')));
}

/** @param {any} file
 * @param {Record<string, any>} args
 * @param {string | undefined} profileOpt
 * @param {string | undefined} miyooHomeDir */
async function applyBatchMutateOffline(file, args, profileOpt, miyooHomeDir) {
  const ops = collectBatchOps(args);
  const canvasFile = await file('canvas');
  const layoutFile = await file('layout');
  const descDir = path.dirname(canvasFile);
  const { profileDir, profile } = await readOptionalProfile(file.projectRoot, profileOpt, miyooHomeDir);
  const journalDir = await resolveSafeJournalDir(file.projectRoot, profileOpt, miyooHomeDir);
  const devices = profile?.devices ?? {};

  const { priorCanvas, initialLayoutEtag, initialDraft, writtenCanvas } = await retryConflict(async () => {
    const { data: pCanvas, etag: canvasEtag } = await read(canvasFile);
    const { data: pLayout, etag: layoutEtag } = await readLayout(layoutFile);
    checkDiagnostics(validateDocument('canvas', pCanvas));
    checkDiagnostics(validateDocument('layout', pLayout));
    const built = buildOfflineBatchDraft({ priorCanvas: pCanvas, priorLayout: pLayout, ops, profile, devices });
    await validateOfflineBatchDocs({ draftCanvas: built.draftCanvas, draftLayout: built.draftLayout, profile, profileDir, descDir });
    const wCanvas = await write(canvasFile, built.draftCanvas, { expectedEtag: canvasEtag });
    return { priorCanvas: pCanvas, initialLayoutEtag: layoutEtag, initialDraft: built, writtenCanvas: wCanvas };
  });

  let draft = initialDraft;
  let writtenLayout = null;
  let finalLayoutEtag = initialLayoutEtag;
  if (draft.layoutChanged) {
    let firstAttempt = true;
    try {
      writtenLayout = await retryConflict(async () => {
        if (firstAttempt) {
          firstAttempt = false;
          const w = await write(layoutFile, draft.draftLayout, { expectedEtag: initialLayoutEtag });
          finalLayoutEtag = w.etag;
          return w;
        }
        const latest = await readLayout(layoutFile);
        checkDiagnostics(validateDocument('layout', latest.data));
        const recomputed = buildOfflineBatchDraft({ priorCanvas, priorLayout: latest.data, ops, profile, devices });
        await validateOfflineBatchDocs({
          draftCanvas: writtenCanvas.data,
          draftLayout: recomputed.draftLayout,
          profile,
          profileDir,
          descDir,
        });
        draft = recomputed;
        finalLayoutEtag = latest.etag;
        if (!recomputed.layoutChanged) return null;
        const w = await write(layoutFile, recomputed.draftLayout, { expectedEtag: latest.etag });
        finalLayoutEtag = w.etag;
        return w;
      });
    } catch (layoutErr) {
      // layout.json 落盘失败时回滚已写入的 canvas.json，避免离线双文件半写失步
      await disposeQuietly(() => write(canvasFile, priorCanvas, { expectedEtag: writtenCanvas.etag }), (err) => logMcpStderr('回滚 canvas.json 失败', err));
      throw layoutErr;
    }
    if (writtenLayout && journalDir) await recordLayoutWriteJournal(journalDir, writtenLayout.etag, 'mcp');
  }

  return {
    ok: true,
    fastpath: false,
    applied: draft.applied,
    results: draft.results,
    ...(draft.warnings.length ? { warnings: draft.warnings } : {}),
    etags: {
      canvas: writtenCanvas.etag,
      layout: writtenLayout ? writtenLayout.etag : finalLayoutEtag,
    },
  };
}

const batchOpSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['tool', 'args'],
  maxDepth: 10,
  maxProperties: 32,
  maxItems: 128,
  maxBytes: 65536,
  maxStringLength: 1024,
  properties: {
    tool: enumeration(
      'miyoo_upsert_board', 'upsert_board',
      'miyoo_upsert_link', 'upsert_link',
      'miyoo_upsert_section', 'upsert_section',
      'miyoo_remove', 'remove',
    ),
    args: {
      type: 'object',
      additionalProperties: true,
      maxDepth: 9,
      maxProperties: 32,
      maxItems: 128,
      maxBytes: 65536,
      maxStringLength: 1024,
    },
  },
};

export const batchTools = [
  tool(
    'miyoo_batch_mutate',
    '单事务原子批量修改画布：一次调用合并执行多块画板（支持 web/miniapp/native-app 含 uiTree）、多条连线 links 与分区 sections 创建或点亮。仅 1 次锁、1 次校验、1 次 canvas.json/layout.json 写盘；服务在线时直通内存状态引擎 0ms 推送 SSE 并写 SQLite op_log（actor_kind="agent"），离线自动回退单事务文件直写。',
    {
      ops: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_BATCH_OPS,
        maxDepth: 11,
        maxProperties: 64,
        maxBytes: 262144,
        maxStringLength: 1024,
        items: batchOpSchema,
        description: `按顺序执行的原子操作列表（1–${MAX_BATCH_OPS} 项），每项形如 { tool: "miyoo_upsert_board"|"miyoo_upsert_link"|"miyoo_upsert_section"|"miyoo_remove", args: {...} }。`,
      },
      sections: {
        type: 'array',
        maxItems: 32,
        maxDepth: 4,
        maxProperties: 16,
        maxBytes: 32768,
        maxStringLength: 512,
        description: '可选便捷数组：批量新增或更新分区（先于 boards 执行）。',
      },
      boards: {
        type: 'array',
        maxItems: 32,
        maxDepth: 10,
        maxProperties: 32,
        maxBytes: 196608,
        maxStringLength: 1024,
        description: '可选便捷数组：批量新增或更新画板（支持 web/miniapp/native-app 含 uiTree）。',
      },
      links: {
        type: 'array',
        maxItems: 64,
        maxDepth: 5,
        maxProperties: 16,
        maxBytes: 65536,
        maxStringLength: 512,
        description: '可选便捷数组：批量新增或更新连线。',
      },
      agentId,
      agentName: name,
      label,
    },
  ),
];

/** @param {string} toolName
 * @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext} ctx */
export async function handleBatchTool(toolName, args, ctx) {
  if (toolName !== 'miyoo_batch_mutate') throw new Error('未知工具：' + toolName);
  const ops = collectBatchOps(args);
  // 预先在客户端校验所有 uiTree（在线离线统一拦截非法树）
  for (const op of ops) {
    const norm = op.tool.startsWith('miyoo_') ? op.tool : `miyoo_${op.tool}`;
    if (norm === 'miyoo_upsert_board' && op.args?.source !== undefined) {
      validateSourceUiTree(op.args.source, op.args.boardId ?? '?');
    }
  }
  return ctx.runSerializedWrite(async () => {
    const effectiveAgentId = ctx.registeredAgentId ?? args.agentId ?? null;
    const fp = await callMcpFastpath({
      action: 'batch_mutate',
      ...(args.ops !== undefined ? { ops: args.ops } : {}),
      ...(args.sections !== undefined ? { sections: args.sections } : {}),
      ...(args.boards !== undefined ? { boards: args.boards } : {}),
      ...(args.links !== undefined ? { links: args.links } : {}),
      ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
      ...(args.agentName ? { agentName: args.agentName } : {}),
      ...(args.label ? { label: args.label } : {}),
    }, ctx);
    if (fp.hit) return appendFastpathImageBoardWarnings(fp.data, ops, ctx);
    const file = await projectFiles(ctx.project);
    return applyBatchMutateOffline(file, args, ctx.profile, ctx.miyooHomeDir);
  });
}
