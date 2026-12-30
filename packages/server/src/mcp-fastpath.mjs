// @ts-check
import { lstat, readFile, realpath } from 'node:fs/promises';
import { ignoreExpectedError } from '@miyoo/schema/errors';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { read, SCHEMA_VERSION, SERVICE_ID_PATTERN, validate, validateDocument, write } from '@miyoo/schema';
import {
  boardLocalPosition,
  computeAutoPosition,
  createSceneModel,
  mergeSectionAutoExpand,
  resolveBoardSize,
} from '@miyoo/schema/layout';
import { SURFACE_KINDS, normalizeBoardSurface } from '@miyoo/schema/surface-model';
import { validateUiNodeTree } from '@miyoo/schema/ui-node-tree';
import { resolveBoardGroupId } from './agent-sessions.mjs';
import { summarizeIdentities } from './identities.mjs';
import { recordLayoutWriteJournal } from './layout-guard.mjs';
import { loadProjectMocks } from './mock-engine.mjs';
import { isPlainObject } from './runtime-utils.mjs';
import { verifySameOriginAndPageToken } from './security-gateway.mjs';
import { appendOpLog } from './sqlite-ledger.mjs';

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const MAX_BATCH_OPS = 64;
const MAX_CONFLICT_RETRIES = 8;
const VALID_SCOPES = new Set(['summary', 'scene', 'full']);
const LINK_KINDS = new Set(['navigate', 'state', 'data', 'event']);
const REMOVE_TARGET_MAP = /** @type {Readonly<Record<string, string>>} */ (Object.freeze({ board: 'scenes', link: 'links', group: 'groups', page: 'pages' }));

const emptySurfaceCounts = () => /** @type {Record<string, number>} */ (Object.fromEntries(SURFACE_KINDS.map(k => [k, 0])));
const isLoopback = (/** @type {any} */ req) => !req?.socket?.remoteAddress || LOOPBACK_ADDRS.has(req.socket.remoteAddress);

function assertNoErrors(/** @type {any[]} */ issues) {
  const errors = (issues ?? []).filter((/** @type {any} */ item) => item.level === 'error');
  if (errors.length) {
    throw Object.assign(new Error(errors.map((/** @type {any} */ i) => `${i.path} ${i.message}`).join('\n')), { status: 400, code: 'VALIDATION_ERROR' });
  }
}

function validateUiTree(/** @type {any} */ source, /** @type {string} */ id) {
  if (!isPlainObject(source) || source.uiTree === undefined || source.uiTree === null) return;
  const surfaceKind = source.kind === 'miniapp' ? 'miniapp' : (source.kind === 'native-app' ? 'native-app' : 'web');
  const check = validateUiNodeTree(source.uiTree, { surfaceKind });
  if (!check.valid) {
    const detail = check.errors.map(e => `${e.path || '/'} ${e.message}`).join('；');
    throw Object.assign(new Error(`画板「${id}」的 uiTree 校验失败：${detail}`), { status: 400, code: 'INVALID_UI_TREE' });
  }
}

function workflowHintFor(/** @type {string[]} */ emptySceneIds) {
  const autoSurfaceNote = '（小程序与 iOS/Android/Harmony 原生页写完/跑起后自动调 miyoo_capture_surface 点亮或刷新，无需用户提醒上墙）';
  return emptySceneIds.length
    ? `新增或重做页面前，先调 miyoo_plan_boards 向空场景（${emptySceneIds.join('、')}）一次摆好 building 空画板，每写完 1 页立刻调 miyoo_upsert_board 传入真实 url 与 x-agent-status="ready" 点亮 1 页${autoSurfaceNote}。`
    : `新增或重做页面前，先调 miyoo_plan_boards 一次摆好 building 空画板，每写完 1 页立刻调 miyoo_upsert_board 传入真实 url 与 x-agent-status="ready" 点亮 1 页${autoSurfaceNote}。`;
}

function summarizeServices(/** @type {any} */ profileServices, /** @type {any} */ routingServices) {
  const list = Array.isArray(routingServices) && routingServices.length ? routingServices : (Array.isArray(profileServices) ? profileServices : []);
  return list.filter((/** @type {any} */ s) => s && typeof s.id === 'string').map((/** @type {any} */ s) => ({
    id: s.id,
    ...(s.label ? { label: s.label } : {}),
    proxy: s.proxy !== false,
  }));
}

/** 依据 `scope: 'summary' | 'scene' | 'full'` 生成渐进式画布状态响应。 */
/** @param {{ canvas?: any, layout?: any, profile?: any, routingServices?: any, mockSummaries?: any[], scope?: string, sceneId?: string, boardId?: string, etags?: any, rev?: any, fastpath?: boolean }} params */
export function buildScopedCanvasState({
  canvas = {}, layout = null, profile = null, routingServices = null, mockSummaries = [],
  scope, sceneId, boardId, etags = null, rev = null, fastpath = true,
}) {
  const nodes = isPlainObject(layout?.nodes) ? layout.nodes : {};
  const { groups = [], pages = [], scenes = [], links = [], identities = [] } = canvas;
  const posOf = (/** @type {any} */ { id, parent, title }) => ({ id, parent, title, position: Object.hasOwn(nodes, id) ? nodes[id] : null });
  const surfaceCounts = emptySurfaceCounts();
  /** @type {Map<string, number>} */ const boardCountByGroup = new Map();
  /** @type {Map<string, any>} */ const groupById = new Map(groups.map((/** @type {any} */ g) => [g.id, g]));
  /** @type {Map<string, number>} */ const sectionCountByScene = new Map();

  for (const g of groups) {
    if ((g.kind === 'section' || Boolean(g.parent)) && g.parent && groupById.has(g.parent)) {
      sectionCountByScene.set(g.parent, (sectionCountByScene.get(g.parent) ?? 0) + 1);
    }
  }
  for (const b of scenes) {
    const k = normalizeBoardSurface(b).kind;
    surfaceCounts[k] = (surfaceCounts[k] ?? 0) + 1;
    const gid = resolveBoardGroupId(canvas, b.id);
    if (gid) boardCountByGroup.set(gid, (boardCountByGroup.get(gid) ?? 0) + 1);
  }

  const groupEntries = groups.map((/** @type {any} */ g) => {
    const isSection = g.kind === 'section' || Boolean(g.parent);
    const isNavScene = !isSection && g.nav !== false;
    const boardCount = boardCountByGroup.get(g.id) ?? 0;
    return { ...posOf(g), kind: g.kind, nav: g.nav ?? !isSection, role: isNavScene ? 'scene' : 'section', ...(isNavScene ? { boardCount, empty: boardCount === 0 } : {}) };
  });
  const sceneEntries = groupEntries.filter((/** @type {any} */ g) => g.role === 'scene');
  const emptySceneIds = sceneEntries.filter((/** @type {any} */ g) => g.empty).map((/** @type {any} */ g) => g.id);
  const workflowHint = workflowHintFor(emptySceneIds);
  const meta = { ...(etags ? { etags } : {}), ...(rev !== null && rev !== undefined ? { rev } : {}), fastpath, workflowHint };

  if (scope === 'summary') {
    const mockIds = (Array.isArray(mockSummaries) ? mockSummaries : []).map(m => m?.id ?? m).filter(Boolean);
    const identityIds = identities.map((/** @type {any} */ i) => i?.id).filter(Boolean);
    return {
      scope: 'summary', title: canvas.title ?? '',
      ...(typeof canvas.iteration === 'string' && canvas.iteration.trim() ? { iteration: canvas.iteration.trim() } : {}),
      sceneCount: sceneEntries.length, sectionCount: groupEntries.length - sceneEntries.length,
      pageCount: pages.length, boardCount: scenes.length, linkCount: links.length,
      surfaceCounts,
      scenes: sceneEntries.map((/** @type {any} */ s) => ({
        id: s.id, title: s.title, kind: s.kind, boardCount: s.boardCount, empty: s.empty,
        ...(sectionCountByScene.get(s.id) ? { sectionCount: sectionCountByScene.get(s.id) } : {}),
      })),
      emptySceneIds,
      services: summarizeServices(profile?.services, routingServices),
      mocks: { count: mockIds.length, ids: mockIds },
      identities: { count: identityIds.length, ids: identityIds },
      ...meta,
    };
  }

  const formatBoard = (/** @type {any} */ b, includeSurfaceKind = false) => ({
    ...posOf(b), source: b.source,
    ...(includeSurfaceKind && { surfaceKind: normalizeBoardSurface(b).kind }),
    device: b.device,
    ...(b.radius !== undefined && { radius: b.radius }),
    ...(b.theme !== undefined && { theme: b.theme }),
    ...(b.context !== undefined && { context: b.context }),
    ...(b.data !== undefined && { data: b.data }),
    'x-agent-status': b['x-agent-status'],
    ...(b['x-preview'] !== undefined && { 'x-preview': b['x-preview'] }),
    ...(b.status !== undefined && { status: b.status }),
  });
  const formatLink = (/** @type {any} */ l) => ({
    id: l.id, from: l.from, to: l.to, kind: l.kind ?? 'navigate',
    ...(l.label !== undefined && { label: l.label }),
    ...(l.anchor !== undefined && { anchor: l.anchor }),
  });

  if (scope === 'scene') {
    const resolvedSceneId = sceneId || (boardId ? resolveBoardGroupId(canvas, boardId) : null);
    if (!resolvedSceneId && !boardId) {
      throw Object.assign(new Error('scope="scene" 需要提供 sceneId 或 boardId'), { status: 400, code: 'MISSING_SCENE_ID' });
    }
    const groupIds = new Set(resolvedSceneId ? [resolvedSceneId] : []);
    for (const g of groups) if (g.parent && groupIds.has(g.parent)) groupIds.add(g.id);
    const matchedGroups = resolvedSceneId ? groupEntries.filter((/** @type {any} */ g) => groupIds.has(g.id)) : [];
    const matchedPages = pages.filter((/** @type {any} */ p) => p.parent && groupIds.has(p.parent));
    const pageIds = new Set(matchedPages.map((/** @type {any} */ p) => p.id));
    const matchedBoards = scenes.filter((/** @type {any} */ b) => (boardId && b.id === boardId)
      || (resolvedSceneId && ((b.parent && (groupIds.has(b.parent) || pageIds.has(b.parent))) || resolveBoardGroupId(canvas, b.id) === resolvedSceneId)));
    const idSet = new Set(matchedBoards.map((/** @type {any} */ b) => b.id));
    const scopedCounts = emptySurfaceCounts();
    for (const b of matchedBoards) { const k = normalizeBoardSurface(b).kind; scopedCounts[k] = (scopedCounts[k] ?? 0) + 1; }
    return {
      scope: 'scene', sceneId: resolvedSceneId ?? null, ...(boardId ? { boardId } : {}),
      groups: matchedGroups, pages: matchedPages.map(posOf),
      boards: matchedBoards.map((/** @type {any} */ b) => formatBoard(b, true)),
      links: links.filter((/** @type {any} */ l) => idSet.has(l.from) || idSet.has(l.to)).map(formatLink),
      surfaceCounts: scopedCounts, ...meta,
    };
  }

  const identitySummaries = summarizeIdentities(identities, profile?.identities ?? {});
  const filteredBoards = boardId
    ? scenes.filter((/** @type {any} */ b) => b.id === boardId)
    : (sceneId ? scenes.filter((/** @type {any} */ b) => resolveBoardGroupId(canvas, b.id) === sceneId || b.parent === sceneId) : scenes);
  const filterSet = (boardId || sceneId) ? new Set(filteredBoards.map((/** @type {any} */ b) => b.id)) : null;
  const filteredLinks = filterSet ? links.filter((/** @type {any} */ l) => filterSet.has(l.from) || filterSet.has(l.to)) : links;

  return {
    groups: groupEntries, pages: pages.map(posOf),
    boards: filteredBoards.map((/** @type {any} */ b) => formatBoard(b, false)), links: filteredLinks.map(formatLink),
    surfaceCounts,
    summary: { sceneCount: sceneEntries.length, boardCount: scenes.length, linkCount: links.length, surfaceCounts },
    ...(identitySummaries.length ? { identities: identitySummaries } : {}),
    ...(mockSummaries.length ? { mocks: mockSummaries } : {}),
    ...meta, _workflowHint: workflowHint,
  };
}

function genLinkId(/** @type {any} */ canvas, /** @type {string} */ from, /** @type {string} */ to) {
  const used = new Set([...(canvas.groups ?? []), ...(canvas.pages ?? []), ...(canvas.scenes ?? []), ...(canvas.links ?? [])].map(x => x.id));
  const base = (`link-${from}-${to}`).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 56).replace(/-+$/, '');
  if (!used.has(base)) return base;
  for (let i = 2; i < 1000; i++) { const c = `${base}-${i}`.slice(0, 64); if (!used.has(c)) return c; }
  throw Object.assign(new Error('无法生成唯一连线 ID'), { status: 400 });
}

function setNode(/** @type {any} */ layoutData, /** @type {string} */ id, /** @type {any} */ patchPos) {
  layoutData.nodes ??= {};
  const prev = Object.hasOwn(layoutData.nodes, id) && isPlainObject(layoutData.nodes[id]) ? layoutData.nodes[id] : { x: 0, y: 0 };
  const next = { ...prev };
  for (const k of ['x', 'y', 'w', 'h']) if (patchPos[k] !== undefined) next[k] = patchPos[k];
  layoutData.nodes[id] = next;
}

function expandSections(/** @type {any} */ draftLayout, /** @type {any} */ beforeSnapshot, /** @type {any} */ draftCanvas, /** @type {any} */ afterNodes, /** @type {any} */ devices) {
  const expanded = mergeSectionAutoExpand({ beforeLayout: beforeSnapshot, afterCanvas: draftCanvas, afterNodes, beforeNodes: {}, devices });
  for (const [nid, nval] of Object.entries(expanded.after)) if (nval) setNode(draftLayout, nid, nval);
}

function pinUnplacedInDraft(/** @type {any} */ canvas, /** @type {any} */ layoutData, /** @type {Record<string, any>} */ devices = {}) {
  const nodes = layoutData?.nodes ?? {};
  const unplaced = (canvas?.scenes ?? []).filter((/** @type {any} */ s) => s?.id && (!Object.hasOwn(nodes, s.id) || !Number.isFinite(nodes[s.id]?.x) || !Number.isFinite(nodes[s.id]?.y)));
  if (!unplaced.length) return false;
  const model = createSceneModel(canvas, layoutData, devices);
  let changed = false;
  for (const s of unplaced) {
    const board = model.boards.get(s.id);
    if (!board) continue;
    const local = boardLocalPosition(model, board, board);
    if (!Number.isFinite(local.x) || !Number.isFinite(local.y)) continue;
    const prev = Object.hasOwn(nodes, s.id) && isPlainObject(nodes[s.id]) ? nodes[s.id] : {};
    layoutData.nodes ??= {};
    layoutData.nodes[s.id] = { ...prev, x: Math.round(local.x), y: Math.round(local.y) };
    changed = true;
  }
  return changed;
}

function collectOps(/** @type {any} */ body) {
  /** @type {Array<{ tool: string, args: any }>} */
  const ops = [];
  for (const [key, tool] of [['sections', 'miyoo_upsert_section'], ['boards', 'miyoo_upsert_board'], ['links', 'miyoo_upsert_link']]) {
    if (Array.isArray(body[key])) for (const args of body[key]) ops.push({ tool, args });
  }
  if (Array.isArray(body.ops)) {
    for (const item of body.ops) {
      if (!isPlainObject(item) || typeof item.tool !== 'string' || !isPlainObject(item.args)) {
        throw Object.assign(new Error('ops 项必须包含字符串 tool 与对象 args'), { status: 400 });
      }
      ops.push({ tool: item.tool, args: item.args });
    }
  }
  if (!ops.length) throw Object.assign(new Error('batch_mutate 至少需要 1 项操作（ops / boards / links / sections）'), { status: 400 });
  if (ops.length > MAX_BATCH_OPS) throw Object.assign(new Error(`单次 batch_mutate 最多支持 ${MAX_BATCH_OPS} 项操作`), { status: 400 });
  return ops;
}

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
  catch (err) { if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') return { data: { schema: SCHEMA_VERSION, nodes: {} }, etag: null }; throw err; }
}

function applyCascadeRemove(/** @type {any} */ draftCanvas, /** @type {any} */ draftLayout, /** @type {any} */ args) {
  const { id, targetType, cascade = false } = args;
  if (typeof id !== 'string' || !id) throw Object.assign(new Error('remove 缺少 id'), { status: 400 });
  if (targetType !== undefined && !Object.hasOwn(REMOVE_TARGET_MAP, targetType)) {
    throw Object.assign(new Error(`不支持的删除目标类型：${String(targetType)}`), { status: 400 });
  }
  const collections = targetType ? [REMOVE_TARGET_MAP[targetType]] : ['scenes', 'links', 'pages', 'groups'];
  const removedKind = collections.find(col => draftCanvas[col].some((/** @type {any} */ item) => item.id === id));
  if (!removedKind) throw Object.assign(new Error(`找不到要删除的目标：${id}`), { status: 404 });
  if (removedKind === 'groups' && cascade !== true) {
    throw Object.assign(new Error('删除分组需显式传入 cascade: true'), { status: 400 });
  }
  if (removedKind === 'links') {
    draftCanvas.links = draftCanvas.links.filter((/** @type {any} */ l) => l.id !== id);
    return { removedNodeIds: new Set(), removedBoardIds: [], removedSectionIds: [], removedLinkIds: [id], layoutMutated: false };
  }
  if (removedKind === 'pages') {
    const hasChildren = [...draftCanvas.groups, ...draftCanvas.pages, ...draftCanvas.scenes].some((/** @type {any} */ item) => item?.parent === id);
    if (hasChildren && cascade !== true) {
      throw Object.assign(new Error('该页面下存在子节点，删除需显式传入 cascade: true 确认'), { status: 400 });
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
  const removedSectionIds = draftCanvas.groups.filter((/** @type {any} */ g) => removedNodeIds.has(g.id)).map((/** @type {any} */ g) => g.id);
  const removedBoardIds = draftCanvas.scenes.filter((/** @type {any} */ s) => removedNodeIds.has(s.id)).map((/** @type {any} */ s) => s.id);
  const removedLinkIds = draftCanvas.links.filter((/** @type {any} */ l) => removedNodeIds.has(l.from) || removedNodeIds.has(l.to)).map((/** @type {any} */ l) => l.id);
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
  return { removedNodeIds, removedBoardIds, removedSectionIds, removedLinkIds, layoutMutated };
}

/** @param {{ priorCanvas: any, priorLayout: any, ops: Array<{ tool: string, args: any }>, profile: any, devices: any }} params */
function buildBatchDraft({ priorCanvas, priorLayout, ops, profile, devices }) {
  const draftCanvas = structuredClone(priorCanvas);
  const draftLayout = structuredClone(priorLayout);
  const hadPriorNodes = priorLayout.nodes !== undefined;
  draftCanvas.groups ??= []; draftCanvas.pages ??= []; draftCanvas.scenes ??= []; draftCanvas.links ??= []; draftLayout.nodes ??= {};

  let layoutChanged = pinUnplacedInDraft(priorCanvas, draftLayout, devices);
  /** @type {any[]} */ const results = [], /** @type {any[]} */ warnings = [];
  /** @type {string[]} */ const rawBoardIds = [], /** @type {string[]} */ rawLinkIds = [], /** @type {string[]} */ rawSectionIds = [];
  const applied = { sections: 0, boards: 0, links: 0, removed: 0 };

  for (const op of ops) {
    const toolName = op.tool.startsWith('miyoo_') ? op.tool : `miyoo_${op.tool}`;
    const args = op.args;
    if (toolName === 'miyoo_upsert_section') {
      const id = args.sectionId ?? args.id;
      if (typeof id !== 'string' || !id.trim()) throw Object.assign(new Error('section 缺少 sectionId/id'), { status: 400 });
      const idx = draftCanvas.groups.findIndex((/** @type {any} */ g) => g.id === id);
      const prev = idx >= 0 ? draftCanvas.groups[idx] : { id, kind: args.kind ?? 'section' };
      const next = {
        ...prev,
        ...(args.title !== undefined && { title: args.title }),
        ...(args.parent !== undefined && { parent: args.parent }),
        ...(args.kind !== undefined && { kind: args.kind }),
        ...(args.radius !== undefined && { radius: args.radius }),
        ...(args.nav !== undefined ? { nav: args.nav } : (prev.kind === 'section' || args.parent ? {} : { nav: true })),
      };
      if (idx < 0) draftCanvas.groups.push(next); else draftCanvas.groups[idx] = next;
      if (args.x !== undefined || args.y !== undefined || args.w !== undefined || args.h !== undefined) {
        setNode(draftLayout, id, args); layoutChanged = true;
      }
      rawSectionIds.push(id); applied.sections += 1; results.push({ tool: toolName, id, section: next });
      continue;
    }
    if (toolName === 'miyoo_upsert_board') {
      const id = args.boardId;
      if (typeof id !== 'string' || !id.trim()) throw Object.assign(new Error('board 缺少 boardId'), { status: 400 });
      const { boardId: _b, after, x, y, parentTitle, parentKind, agentId: _a, agentName: _an, label: _lbl, preview, identity, mock, ...fields } = args;
      if (after !== undefined && (x !== undefined || y !== undefined)) throw Object.assign(new Error('after 与 x/y 不能同时传入'), { status: 400 });
      if (fields.source !== undefined) validateUiTree(fields.source, id);

      const idx = draftCanvas.scenes.findIndex((/** @type {any} */ b) => b.id === id);
      const existing = idx >= 0 ? draftCanvas.scenes[idx] : null;
      const afterBoard = after ? draftCanvas.scenes.find((/** @type {any} */ b) => b.id === after) : null;
      if (after && !afterBoard) throw Object.assign(new Error(`after 指定的参考画板不存在：${after}`), { status: 400 });
      const eff = { ...fields };
      if (after && !existing && eff.parent === undefined && afterBoard?.parent !== undefined) eff.parent = afterBoard.parent;
      if (eff.parent && (parentTitle !== undefined || parentKind !== undefined)) {
        const exists = draftCanvas.groups.some((/** @type {any} */ g) => g.id === eff.parent) || draftCanvas.pages.some((/** @type {any} */ p) => p.id === eff.parent);
        if (!exists) {
          const kind = parentKind ?? 'free';
          draftCanvas.groups.push({ id: eff.parent, title: parentTitle ?? eff.parent, kind, ...(kind !== 'section' ? { nav: true } : {}) });
          rawSectionIds.push(eff.parent);
        }
      }
      const base = existing ?? { id, source: { kind: 'placeholder' } };
      const board = { ...base, ...eff };
      if (fields.radius === null) delete board.radius;
      if (preview === null) delete board['x-preview'];
      else if (preview !== undefined) {
        if (typeof preview !== 'string' || preview.length < 2 || preview.length > 30 || !SERVICE_ID_PATTERN.test(preview)) {
          throw Object.assign(new Error('工具参数无效：preview（须为 2..30 位小写字母、数字和单连字符且不能以 xn- 开头）'), { status: 400 });
        }
        board['x-preview'] = preview;
      }
      if (identity !== undefined || mock !== undefined) {
        const d = isPlainObject(board.data) ? { ...board.data } : {};
        if (identity === null) delete d.identity; else if (identity !== undefined) d.identity = identity;
        if (mock === null) delete d.mock; else if (mock !== undefined) d.mock = mock;
        if (Object.keys(d).length) board.data = d; else delete board.data;
      }
      const isLive = ['url', 'miniapp', 'native-app'].includes(eff.source?.kind);
      if ((base['x-agent-status'] === 'building' || base['x-agent-status'] === 'interrupted') && eff['x-agent-status'] === undefined && isLive) board['x-agent-status'] = 'ready';
      if (board['x-agent-status'] === 'ready') { delete board['x-agent-interrupted']; delete board['x-agent-owner']; }
      if (idx < 0) draftCanvas.scenes.push(board); else draftCanvas.scenes[idx] = board;

      const parentChanged = eff.parent !== undefined && eff.parent !== existing?.parent;
      const existingPos = Object.hasOwn(draftLayout.nodes, id) ? draftLayout.nodes[id] : null;
      const hasExplicit = x !== undefined || y !== undefined;
      if (existing && !parentChanged && (hasExplicit || after)) {
        warnings.push({ level: 'warning', path: `/layout.json/nodes/${id}`, code: 'POSITION_IGNORED', message: '画板位置由用户掌控，已忽略对已有画板传入的位置参数' });
      } else if (hasExplicit || !existingPos || parentChanged || after) {
        const snap = structuredClone(draftLayout);
        const pos = hasExplicit
          ? { x, y }
          : computeAutoPosition({ boardId: id, parent: board.parent, after: after ?? null, ...resolveBoardSize(board, draftCanvas, profile), canvas: draftCanvas, layout: draftLayout, profile });
        setNode(draftLayout, id, pos);
        expandSections(draftLayout, snap, draftCanvas, { [id]: draftLayout.nodes[id] }, devices);
        layoutChanged = true;
      }
      rawBoardIds.push(id); applied.boards += 1; results.push({ tool: toolName, boardId: id, position: draftLayout.nodes[id] ?? null });
      continue;
    }
    if (toolName === 'miyoo_upsert_link') {
      const { linkId, from, to, kind, label: linkLabel, anchor } = args;
      if (typeof from !== 'string' || typeof to !== 'string' || !from || !to) throw Object.assign(new Error('link 缺少必填字段 from / to'), { status: 400 });
      if (kind !== undefined && !LINK_KINDS.has(kind)) throw Object.assign(new Error(`不支持的连线类型：${kind}`), { status: 400 });
      let idx = linkId ? draftCanvas.links.findIndex((/** @type {any} */ item) => item.id === linkId) : -1;
      if (idx < 0 && !linkId) idx = draftCanvas.links.findIndex((/** @type {any} */ item) => item.from === from && item.to === to && (item.kind ?? 'navigate') === (kind ?? 'navigate'));
      const targetId = linkId ?? (idx >= 0 ? draftCanvas.links[idx].id : genLinkId(draftCanvas, from, to));
      const prior = idx >= 0 ? draftCanvas.links[idx] : { id: targetId, kind: 'navigate' };
      const next = { ...prior, from, to, ...(kind !== undefined && { kind }), ...(linkLabel !== undefined && { label: linkLabel }) };
      if (anchor === null) delete next.anchor;
      else if (isPlainObject(anchor)) next.anchor = { ...(isPlainObject(prior.anchor) ? prior.anchor : {}), ...anchor, ...(anchor.point && { point: { ...anchor.point } }) };
      if (idx < 0) draftCanvas.links.push(next); else draftCanvas.links[idx] = next;
      rawLinkIds.push(targetId); applied.links += 1; results.push({ tool: toolName, linkId: targetId });
      continue;
    }
    if (toolName === 'miyoo_remove') {
      const removed = applyCascadeRemove(draftCanvas, draftLayout, args);
      if (removed.layoutMutated) layoutChanged = true;
      rawBoardIds.push(...removed.removedBoardIds);
      rawSectionIds.push(...removed.removedSectionIds);
      rawLinkIds.push(...removed.removedLinkIds);
      applied.removed += 1;
      results.push({
        tool: toolName,
        removedId: args.id,
        ...(removed.removedNodeIds.size ? { removedIds: [...removed.removedNodeIds] } : {}),
      });
      continue;
    }
    throw Object.assign(new Error(`batch_mutate 不支持的操作工具：${op.tool}`), { status: 400 });
  }

  if (!hadPriorNodes && Object.keys(draftLayout.nodes).length === 0) delete draftLayout.nodes;
  if (layoutChanged && isDeepStrictEqual(draftLayout, priorLayout)) layoutChanged = false;

  return {
    draftCanvas,
    draftLayout,
    layoutChanged,
    applied,
    results,
    warnings,
    boardIds: [...new Set(rawBoardIds)],
    linkIds: [...new Set(rawLinkIds)],
    sectionIds: [...new Set(rawSectionIds)],
  };
}

/** @param {{ draftCanvas: any, draftLayout: any, profile: any, profileDir: any, descDir: string }} params */
async function validateBatchDocs({ draftCanvas, draftLayout, profile, profileDir, descDir }) {
  const diagnostics = await validate(
    { canvas: draftCanvas, layout: draftLayout, ...(profile !== undefined && { profile }) },
    { origin: profile !== undefined ? 'local' : 'repo', profileDir: profileDir ?? '.', descDir, realpath },
  );
  assertNoErrors(diagnostics.filter(item => !item.path.startsWith('/profile.json')));
}

/** @param {{ projectDir: string, descDir: string, profileDir: any, rt: any, body: any, actorId: string }} params */
async function executeBatchMutate({ projectDir, descDir, profileDir, rt, body, actorId }) {
  const ops = collectOps(body);
  const canvasFile = path.join(descDir, 'canvas.json');
  const layoutFile = path.join(descDir, 'layout.json');
  const profile = await readProfileSafe(profileDir);
  const devices = profile?.devices ?? {};
  const stateEngine = rt?.events?.stateEngine ?? rt?.events ?? null;

  stateEngine?.beginInternalWrite?.(['canvas', 'layout']);
  try {
    /** @type {any} */ let priorCanvas, /** @type {any} */ canvasEtag, /** @type {any} */ priorLayout, /** @type {any} */ layoutEtag, /** @type {any} */ draft, /** @type {any} */ writtenCanvas, /** @type {any} */ canvasStat;
    for (let attempt = 0; ; attempt += 1) {
      ({ data: priorCanvas, etag: canvasEtag } = await read(canvasFile));
      ({ data: priorLayout, etag: layoutEtag } = await readLayoutSafe(layoutFile));
      assertNoErrors(validateDocument('canvas', priorCanvas));
      assertNoErrors(validateDocument('layout', priorLayout));
      draft = buildBatchDraft({ priorCanvas, priorLayout, ops, profile, devices });
      await validateBatchDocs({ draftCanvas: draft.draftCanvas, draftLayout: draft.draftLayout, profile, profileDir, descDir });
      try {
        writtenCanvas = await write(canvasFile, draft.draftCanvas, { expectedEtag: canvasEtag });
        canvasStat = await ignoreExpectedError(() => lstat(canvasFile), ['ENOENT', 'ENOTDIR'], null);
        break;
      } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ETAG_CONFLICT' && attempt < MAX_CONFLICT_RETRIES) {
          await delay(5 + Math.floor(Math.random() * 12));
          continue;
        }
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
              layoutStat = await ignoreExpectedError(() => lstat(layoutFile), ['ENOENT', 'ENOTDIR'], null);
              finalLayoutEtag = writtenLayout.etag;
            }
            break;
          } catch (err) {
            if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'ETAG_CONFLICT' || attempt >= MAX_CONFLICT_RETRIES) throw err;
            await delay(5 + Math.floor(Math.random() * 12));
            const latest = await readLayoutSafe(layoutFile);
            assertNoErrors(validateDocument('layout', latest.data));
            const recomputed = buildBatchDraft({ priorCanvas, priorLayout: latest.data, ops, profile, devices });
            await validateBatchDocs({
              draftCanvas: writtenCanvas.data,
              draftLayout: recomputed.draftLayout,
              profile,
              profileDir,
              descDir,
            });
            draft = {
              ...draft,
              draftLayout: recomputed.draftLayout,
              layoutChanged: recomputed.layoutChanged,
              results: recomputed.results,
              warnings: recomputed.warnings,
            };
            expectedLayoutEtag = latest.etag;
            finalLayoutEtag = latest.etag;
            targetLayout = recomputed.layoutChanged ? recomputed.draftLayout : null;
          }
        }
      } catch (layoutErr) {
        // layout.json 落盘失败：按 expectedEtag 原子回滚已写入的 canvas.json，消除半写失步
        try {
          const restored = await write(canvasFile, priorCanvas, { expectedEtag: writtenCanvas.etag });
          const restoredStat = await ignoreExpectedError(() => lstat(canvasFile), ['ENOENT', 'ENOTDIR'], null);
          rt.events.layoutGuard.recordKnownCanvas(restored.data, restored.etag);
          const engineCanvasEtag = stateEngine?.getEtags?.()?.canvas ?? null;
          if (engineCanvasEtag && restored.etag !== engineCanvasEtag) {
            rt.events.notifyMutation({ doc: 'canvas', etag: restored.etag, stat: restoredStat, patch: { op: 'batch_rollback' } });
          } else {
            stateEngine?.acknowledgeKnownStat?.('canvas', restored.etag, restoredStat);
          }
        } catch {
          // 期间已有其他写者更新 canvas.json，不覆盖较新版本并确保状态机同步已发生的写入
          const latestCanvas = await ignoreExpectedError(() => read(canvasFile), ['ENOENT'], null);
          if (latestCanvas?.etag === writtenCanvas.etag) {
            rt.events.layoutGuard.recordKnownCanvas(writtenCanvas.data, writtenCanvas.etag);
            rt.events.notifyMutation({
              doc: 'canvas',
              etag: writtenCanvas.etag,
              stat: canvasStat,
              patch: { op: 'batch_mutate', applied: draft.applied, boardIds: draft.boardIds, linkIds: draft.linkIds, sectionIds: draft.sectionIds },
            });
          } else {
            void stateEngine?.checkNow?.(['canvas', 'layout'], { source: 'mutation' });
          }
        }
        throw layoutErr;
      }
    }

    if (writtenLayout && profileDir) await recordLayoutWriteJournal(profileDir, writtenLayout.etag, 'mcp');

    rt.events.layoutGuard.recordKnownCanvas(writtenCanvas.data, writtenCanvas.etag);
    if (writtenLayout) rt.events.layoutGuard.recordKnownWrite(writtenLayout.etag, writtenLayout.data, writtenCanvas.data);
    const { applied, results, warnings, boardIds, linkIds, sectionIds } = draft;
    const canvasMut = rt.events.notifyMutation({
      doc: 'canvas',
      etag: writtenCanvas.etag,
      stat: canvasStat,
      patch: { op: 'batch_mutate', applied, boardIds, linkIds, sectionIds },
    });
    const layoutMut = writtenLayout
      ? rt.events.notifyMutation({
          doc: 'layout',
          etag: writtenLayout.etag,
          stat: layoutStat,
          patch: { op: 'batch_mutate', boardIds },
        })
      : null;
    const rev = layoutMut?.rev ?? canvasMut?.rev ?? rt.events.getRev?.() ?? null;
    if (profileDir) {
      try {
        appendOpLog(/** @type {any} */ ({
          projectDir, profileDir, actorKind: 'agent', actorId: actorId ?? 'mcp-agent', rev,
          doc: 'canvas', opType: 'batch_mutate',
          sceneId: boardIds[0] ? resolveBoardGroupId(writtenCanvas.data, boardIds[0]) : (sectionIds[0] ?? null),
          footprint: { boardIds, linkIds, sectionIds },
          command: { action: 'batch_mutate', applied, canvasEtag: writtenCanvas.etag, ...(writtenLayout && { layoutEtag: writtenLayout.etag }) },
        }));
      } catch { /* op_log 异常不阻断主写路径 */ }
    }
    return {
      ok: true,
      fastpath: true,
      applied,
      results,
      ...(warnings.length && { warnings }),
      etags: { canvas: writtenCanvas.etag, layout: writtenLayout ? writtenLayout.etag : finalLayoutEtag },
      rev,
    };
  } finally {
    stateEngine?.endInternalWrite?.(['canvas', 'layout']);
  }
}

/** 在线 MCP 内存直通路由：`POST /<slug>/api/mcp-fastpath`。 */
/** @param {any} request @param {{ origin?: string, meta?: any, rt?: any, profileDir?: string | null, isPublicReview?: boolean, readJsonBody?: any, verifyControlToken?: any, verifyAgentToken?: any, maxBytes?: number }} [opts] */
export async function handleMcpFastpath(request, {
  origin, meta, rt, profileDir, isPublicReview = false, readJsonBody,
  verifyControlToken = null, verifyAgentToken = null, maxBytes = 512 * 1024,
} = {}) {
  if (isPublicReview) return { status: 403, body: { code: 'PUBLIC_FORBIDDEN', message: '公网评审模式禁止访问 MCP 直通通道' } };
  if (request.method !== 'POST') return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
  const headers = request.headers ?? {};
  let tokenAgent = null;
  let authedByToken = false;
  if (headers['x-miyoo-control-token'] !== undefined) {
    if (typeof verifyControlToken !== 'function' || !verifyControlToken(headers['x-miyoo-control-token'])) {
      return { status: 403, body: { code: 'CONTROL_TOKEN_INVALID', message: '控制令牌无效' } };
    }
    authedByToken = true;
  }
  if (headers['x-miyoo-agent-token'] !== undefined) {
    tokenAgent = typeof verifyAgentToken === 'function' ? verifyAgentToken(headers['x-miyoo-agent-token']) : null;
    if (!tokenAgent) return { status: 403, body: { code: 'AGENT_TOKEN_INVALID', message: 'Agent 租约令牌缺失或无效' } };
    authedByToken = true;
  }
  if (headers.origin !== undefined && headers.origin !== origin) {
    return { status: 403, body: { code: 'ORIGIN_FORBIDDEN', message: 'Origin 来源不匹配' } };
  }
  if (!authedByToken) {
    if (!isLoopback(request)) return { status: 403, body: { code: 'LOCAL_ONLY_FORBIDDEN', message: '仅限本机受控调用 MCP 直通通道' } };
    const err = verifySameOriginAndPageToken(request, /** @type {string} */ (origin), {
      allowFetchSiteNone: true,
      verifyPageToken: rt?.verifyPageToken,
      crossSiteMessage: '禁止跨站访问 MCP 直通通道',
    });
    if (err) return err;
  }

  let body;
  try { body = await readJsonBody(request, maxBytes); }
  catch (err) { const e = /** @type {{ status?: number, message?: string }} */ (err); return { status: e?.status === 413 ? 413 : 400, body: { code: 'INVALID_BODY', message: e?.message || '请求体解析失败' } }; }
  if (!isPlainObject(body) || typeof body.action !== 'string') {
    return { status: 400, body: { code: 'INVALID_ACTION', message: '缺少必填字段 action' } };
  }
  try {
    if (body.action === 'get_state') {
      if (body.scope !== undefined && !VALID_SCOPES.has(body.scope)) return { status: 400, body: { code: 'INVALID_SCOPE', message: `不支持的 scope：${String(body.scope)}` } };
      const loaded = await rt.load();
      let canvasData = loaded?.canvas ?? null;
      let layoutData = loaded?.layout ?? null;
      if (!canvasData) {
        const errors = (loaded?.diagnostics ?? []).filter((/** @type {any} */ item) => item.level === 'error');
        const onlyProfileErrors = errors.length > 0 && errors.every((/** @type {any} */ item) => String(item.path ?? '').startsWith('/profile.json'));
        if (!onlyProfileErrors) {
          return {
            status: 422,
            body: { code: 'PROJECT_LOAD_ERROR', message: errors.map((/** @type {any} */ i) => `${i.path} ${i.message}`).join('\n') || '画布描述文件加载失败' },
          };
        }
        canvasData = (await read(path.join(rt.descDir, 'canvas.json'))).data;
        layoutData = (await readLayoutSafe(path.join(rt.descDir, 'layout.json'))).data;
        assertNoErrors(validateDocument('canvas', canvasData));
        assertNoErrors(validateDocument('layout', layoutData));
      }
      const profile = await readProfileSafe(profileDir);
      const mockSummaries = loaded.routing?.summary?.mocks ?? (await loadProjectMocks(rt.descDir).catch(() => ({ summaries: [] }))).summaries;
      return {
        status: 200,
        body: buildScopedCanvasState({
          canvas: canvasData ?? {}, layout: layoutData ?? null, profile,
          routingServices: loaded.routing?.summary?.services ?? null, mockSummaries,
          scope: body.scope, sceneId: typeof body.sceneId === 'string' && body.sceneId ? body.sceneId : undefined,
          boardId: typeof body.boardId === 'string' && body.boardId ? body.boardId : undefined,
          etags: loaded.etags ?? null, rev: rt.events.getRev?.() ?? null, fastpath: true,
        }),
      };
    }
    if (body.action === 'batch_mutate') {
      const actorId = tokenAgent?.agentId ?? (typeof body.agentId === 'string' && body.agentId ? body.agentId : 'mcp-agent');
      return { status: 200, body: await executeBatchMutate({ projectDir: meta.projectDir, descDir: rt.descDir, profileDir, rt, body, actorId }) };
    }
    return { status: 400, body: { code: 'UNKNOWN_ACTION', message: `不支持的直通操作：${body.action}` } };
  } catch (err) {
    const e = /** @type {{ code?: string, status?: number, message?: string }} */ (err);
    if (e?.code === 'ETAG_CONFLICT') return { status: 409, body: { code: 'ETAG_CONFLICT', message: '文件在写入期间发生变化，请重试' } };
    return { status: typeof e?.status === 'number' && Number.isInteger(e.status) ? e.status : 500, body: { code: e?.code ?? 'FASTPATH_ERROR', message: e?.message || 'MCP 直通执行失败' } };
  }
}
