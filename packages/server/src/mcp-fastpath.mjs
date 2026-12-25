import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { read, SCHEMA_VERSION, validate, validateDocument, write } from '@miyoo/schema';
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
const VALID_SCOPES = new Set(['summary', 'scene', 'full']);
const LINK_KINDS = new Set(['navigate', 'state', 'data', 'event']);

const emptySurfaceCounts = () => Object.fromEntries(SURFACE_KINDS.map(k => [k, 0]));
const isLoopback = req => !req?.socket?.remoteAddress || LOOPBACK_ADDRS.has(req.socket.remoteAddress);

function assertNoErrors(issues) {
  const errors = (issues ?? []).filter(item => item.level === 'error');
  if (errors.length) {
    throw Object.assign(new Error(errors.map(i => `${i.path} ${i.message}`).join('\n')), { status: 400, code: 'VALIDATION_ERROR' });
  }
}

function validateUiTree(source, id) {
  if (!isPlainObject(source) || source.uiTree === undefined || source.uiTree === null) return;
  const surfaceKind = source.kind === 'miniapp' ? 'miniapp' : (source.kind === 'native-app' ? 'native-app' : 'web');
  const check = validateUiNodeTree(source.uiTree, { surfaceKind });
  if (!check.valid) {
    const detail = check.errors.map(e => `${e.path || '/'} ${e.message}`).join('；');
    throw Object.assign(new Error(`画板「${id}」的 uiTree 校验失败：${detail}`), { status: 400, code: 'INVALID_UI_TREE' });
  }
}

function workflowHintFor(emptySceneIds) {
  return emptySceneIds.length
    ? `新增或重做页面前，先调 miyoo_plan_boards 向空场景（${emptySceneIds.join('、')}）一次摆好 building 空画板，每写完 1 页立刻调 miyoo_upsert_board 传入真实 url 与 x-agent-status="ready" 点亮 1 页。`
    : '新增或重做页面前，先调 miyoo_plan_boards 一次摆好 building 空画板，每写完 1 页立刻调 miyoo_upsert_board 传入真实 url 与 x-agent-status="ready" 点亮 1 页。';
}

function summarizeServices(profileServices, routingServices) {
  const list = Array.isArray(routingServices) && routingServices.length ? routingServices : (Array.isArray(profileServices) ? profileServices : []);
  return list.filter(s => s && typeof s.id === 'string').map(s => ({
    id: s.id,
    ...(s.label ? { label: s.label } : {}),
    proxy: s.proxy !== false,
  }));
}

/** 依据 `scope: 'summary' | 'scene' | 'full'` 生成渐进式画布状态响应。 */
export function buildScopedCanvasState({
  canvas = {}, layout = null, profile = null, routingServices = null, mockSummaries = [],
  scope, sceneId, boardId, etags = null, rev = null, fastpath = true,
}) {
  const nodes = isPlainObject(layout?.nodes) ? layout.nodes : {};
  const { groups = [], pages = [], scenes = [], links = [], identities = [] } = canvas;
  const posOf = ({ id, parent, title }) => ({ id, parent, title, position: Object.hasOwn(nodes, id) ? nodes[id] : null });
  const surfaceCounts = emptySurfaceCounts();
  const boardCountByGroup = new Map();
  const groupById = new Map(groups.map(g => [g.id, g]));
  const sectionCountByScene = new Map();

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

  const groupEntries = groups.map(g => {
    const isSection = g.kind === 'section' || Boolean(g.parent);
    const isNavScene = !isSection && g.nav !== false;
    const boardCount = boardCountByGroup.get(g.id) ?? 0;
    return { ...posOf(g), kind: g.kind, nav: g.nav ?? !isSection, role: isNavScene ? 'scene' : 'section', ...(isNavScene ? { boardCount, empty: boardCount === 0 } : {}) };
  });
  const sceneEntries = groupEntries.filter(g => g.role === 'scene');
  const emptySceneIds = sceneEntries.filter(g => g.empty).map(g => g.id);
  const workflowHint = workflowHintFor(emptySceneIds);
  const meta = { ...(etags ? { etags } : {}), ...(rev !== null && rev !== undefined ? { rev } : {}), fastpath, workflowHint };

  if (scope === 'summary') {
    const mockIds = (Array.isArray(mockSummaries) ? mockSummaries : []).map(m => m?.id ?? m).filter(Boolean);
    const identityIds = identities.map(i => i?.id).filter(Boolean);
    return {
      scope: 'summary', title: canvas.title ?? '',
      sceneCount: sceneEntries.length, sectionCount: groupEntries.length - sceneEntries.length,
      pageCount: pages.length, boardCount: scenes.length, linkCount: links.length,
      surfaceCounts,
      scenes: sceneEntries.map(s => ({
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

  const formatBoard = (b, includeSurfaceKind = false) => ({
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
  const formatLink = l => ({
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
    const matchedGroups = resolvedSceneId ? groupEntries.filter(g => groupIds.has(g.id)) : [];
    const matchedPages = pages.filter(p => p.parent && groupIds.has(p.parent));
    const pageIds = new Set(matchedPages.map(p => p.id));
    const matchedBoards = scenes.filter(b => (boardId && b.id === boardId)
      || (resolvedSceneId && ((b.parent && (groupIds.has(b.parent) || pageIds.has(b.parent))) || resolveBoardGroupId(canvas, b.id) === resolvedSceneId)));
    const idSet = new Set(matchedBoards.map(b => b.id));
    const scopedCounts = emptySurfaceCounts();
    for (const b of matchedBoards) { const k = normalizeBoardSurface(b).kind; scopedCounts[k] = (scopedCounts[k] ?? 0) + 1; }
    return {
      scope: 'scene', sceneId: resolvedSceneId ?? null, ...(boardId ? { boardId } : {}),
      groups: matchedGroups, pages: matchedPages.map(posOf),
      boards: matchedBoards.map(b => formatBoard(b, true)),
      links: links.filter(l => idSet.has(l.from) || idSet.has(l.to)).map(formatLink),
      surfaceCounts: scopedCounts, ...meta,
    };
  }

  const identitySummaries = summarizeIdentities(identities, profile?.identities ?? {});
  const filteredBoards = boardId
    ? scenes.filter(b => b.id === boardId)
    : (sceneId ? scenes.filter(b => resolveBoardGroupId(canvas, b.id) === sceneId || b.parent === sceneId) : scenes);
  const filterSet = (boardId || sceneId) ? new Set(filteredBoards.map(b => b.id)) : null;
  const filteredLinks = filterSet ? links.filter(l => filterSet.has(l.from) || filterSet.has(l.to)) : links;

  return {
    groups: groupEntries, pages: pages.map(posOf),
    boards: filteredBoards.map(b => formatBoard(b, false)), links: filteredLinks.map(formatLink),
    surfaceCounts,
    summary: { sceneCount: sceneEntries.length, boardCount: scenes.length, linkCount: links.length, surfaceCounts },
    ...(identitySummaries.length ? { identities: identitySummaries } : {}),
    ...(mockSummaries.length ? { mocks: mockSummaries } : {}),
    ...meta, _workflowHint: workflowHint,
  };
}

function genLinkId(canvas, from, to) {
  const used = new Set([...(canvas.groups ?? []), ...(canvas.pages ?? []), ...(canvas.scenes ?? []), ...(canvas.links ?? [])].map(x => x.id));
  const base = (`link-${from}-${to}`).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 56).replace(/-+$/, '');
  if (!used.has(base)) return base;
  for (let i = 2; i < 1000; i++) { const c = `${base}-${i}`.slice(0, 64); if (!used.has(c)) return c; }
  throw Object.assign(new Error('无法生成唯一连线 ID'), { status: 400 });
}

function setNode(layoutData, id, patchPos) {
  layoutData.nodes ??= {};
  const prev = Object.hasOwn(layoutData.nodes, id) && isPlainObject(layoutData.nodes[id]) ? layoutData.nodes[id] : { x: 0, y: 0 };
  const next = { ...prev };
  for (const k of ['x', 'y', 'w', 'h']) if (patchPos[k] !== undefined) next[k] = patchPos[k];
  layoutData.nodes[id] = next;
}

function expandSections(draftLayout, beforeSnapshot, draftCanvas, afterNodes, devices) {
  const expanded = mergeSectionAutoExpand({ beforeLayout: beforeSnapshot, afterCanvas: draftCanvas, afterNodes, beforeNodes: {}, devices });
  for (const [nid, nval] of Object.entries(expanded.after)) if (nval) setNode(draftLayout, nid, nval);
}

function pinUnplacedInDraft(canvas, layoutData, devices = {}) {
  const nodes = layoutData?.nodes ?? {};
  const unplaced = (canvas?.scenes ?? []).filter(s => s?.id && (!Object.hasOwn(nodes, s.id) || !Number.isFinite(nodes[s.id]?.x) || !Number.isFinite(nodes[s.id]?.y)));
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

function collectOps(body) {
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

async function readProfileSafe(profileDir) {
  if (!profileDir) return undefined;
  const file = path.join(profileDir, 'profile.json');
  try {
    const st = await lstat(file);
    return st.isFile() && !st.isSymbolicLink() ? JSON.parse(await readFile(file, 'utf8')) : undefined;
  } catch { return undefined; }
}

async function readLayoutSafe(layoutFile) {
  try { return await read(layoutFile); }
  catch (err) { if (err.code === 'ENOENT') return { data: { schema: SCHEMA_VERSION, nodes: {} }, etag: null }; throw err; }
}

async function executeBatchMutate({ projectDir, descDir, profileDir, rt, body, actorId }) {
  const ops = collectOps(body);
  const canvasFile = path.join(descDir, 'canvas.json');
  const layoutFile = path.join(descDir, 'layout.json');
  const profile = await readProfileSafe(profileDir);
  const devices = profile?.devices ?? {};

  const { data: priorCanvas, etag: canvasEtag } = await read(canvasFile);
  const { data: priorLayout, etag: layoutEtag } = await readLayoutSafe(layoutFile);
  assertNoErrors(validateDocument('canvas', priorCanvas));
  assertNoErrors(validateDocument('layout', priorLayout));

  const draftCanvas = structuredClone(priorCanvas);
  const draftLayout = structuredClone(priorLayout);
  draftCanvas.groups ??= []; draftCanvas.pages ??= []; draftCanvas.scenes ??= []; draftCanvas.links ??= []; draftLayout.nodes ??= {};

  let layoutChanged = pinUnplacedInDraft(priorCanvas, draftLayout, devices);
  const results = [], warnings = [], boardIds = [], linkIds = [], sectionIds = [];
  const applied = { sections: 0, boards: 0, links: 0, removed: 0 };

  for (const op of ops) {
    const toolName = op.tool.startsWith('miyoo_') ? op.tool : `miyoo_${op.tool}`;
    const args = op.args;
    if (toolName === 'miyoo_upsert_section') {
      const id = args.sectionId ?? args.id;
      if (typeof id !== 'string' || !id.trim()) throw Object.assign(new Error('section 缺少 sectionId/id'), { status: 400 });
      const idx = draftCanvas.groups.findIndex(g => g.id === id);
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
      sectionIds.push(id); applied.sections += 1; results.push({ tool: toolName, id, section: next });
      continue;
    }
    if (toolName === 'miyoo_upsert_board') {
      const id = args.boardId;
      if (typeof id !== 'string' || !id.trim()) throw Object.assign(new Error('board 缺少 boardId'), { status: 400 });
      const { boardId: _b, after, x, y, parentTitle, parentKind, agentId: _a, agentName: _an, label: _lbl, preview, identity, mock, ...fields } = args;
      if (after !== undefined && (x !== undefined || y !== undefined)) throw Object.assign(new Error('after 与 x/y 不能同时传入'), { status: 400 });
      if (fields.source !== undefined) validateUiTree(fields.source, id);

      const idx = draftCanvas.scenes.findIndex(b => b.id === id);
      const existing = idx >= 0 ? draftCanvas.scenes[idx] : null;
      const afterBoard = after ? draftCanvas.scenes.find(b => b.id === after) : null;
      if (after && !afterBoard) throw Object.assign(new Error(`after 指定的参考画板不存在：${after}`), { status: 400 });
      const eff = { ...fields };
      if (after && !existing && eff.parent === undefined && afterBoard?.parent !== undefined) eff.parent = afterBoard.parent;
      if (eff.parent && (parentTitle !== undefined || parentKind !== undefined)) {
        const exists = draftCanvas.groups.some(g => g.id === eff.parent) || draftCanvas.pages.some(p => p.id === eff.parent);
        if (!exists) {
          const kind = parentKind ?? 'free';
          draftCanvas.groups.push({ id: eff.parent, title: parentTitle ?? eff.parent, kind, ...(kind !== 'section' ? { nav: true } : {}) });
          sectionIds.push(eff.parent);
        }
      }
      const base = existing ?? { id, source: { kind: 'placeholder' } };
      const board = { ...base, ...eff };
      if (fields.radius === null) delete board.radius;
      if (preview === null) delete board['x-preview']; else if (preview !== undefined) board['x-preview'] = preview;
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
      boardIds.push(id); applied.boards += 1; results.push({ tool: toolName, boardId: id, position: draftLayout.nodes[id] ?? null });
      continue;
    }
    if (toolName === 'miyoo_upsert_link') {
      const { linkId, from, to, kind, label: linkLabel, anchor } = args;
      if (typeof from !== 'string' || typeof to !== 'string' || !from || !to) throw Object.assign(new Error('link 缺少必填字段 from / to'), { status: 400 });
      if (kind !== undefined && !LINK_KINDS.has(kind)) throw Object.assign(new Error(`不支持的连线类型：${kind}`), { status: 400 });
      let idx = linkId ? draftCanvas.links.findIndex(item => item.id === linkId) : -1;
      if (idx < 0 && !linkId) idx = draftCanvas.links.findIndex(item => item.from === from && item.to === to && (item.kind ?? 'navigate') === (kind ?? 'navigate'));
      const targetId = linkId ?? (idx >= 0 ? draftCanvas.links[idx].id : genLinkId(draftCanvas, from, to));
      const prior = idx >= 0 ? draftCanvas.links[idx] : { id: targetId, kind: 'navigate' };
      const next = { ...prior, from, to, ...(kind !== undefined && { kind }), ...(linkLabel !== undefined && { label: linkLabel }) };
      if (anchor === null) delete next.anchor;
      else if (isPlainObject(anchor)) next.anchor = { ...(isPlainObject(prior.anchor) ? prior.anchor : {}), ...anchor, ...(anchor.point && { point: { ...anchor.point } }) };
      if (idx < 0) draftCanvas.links.push(next); else draftCanvas.links[idx] = next;
      linkIds.push(targetId); applied.links += 1; results.push({ tool: toolName, linkId: targetId });
      continue;
    }
    if (toolName === 'miyoo_remove') {
      const { id, cascade = false } = args;
      if (typeof id !== 'string' || !id) throw Object.assign(new Error('remove 缺少 id'), { status: 400 });
      if (draftCanvas.links.some(l => l.id === id)) {
        draftCanvas.links = draftCanvas.links.filter(l => l.id !== id); linkIds.push(id);
      } else if (draftCanvas.scenes.some(s => s.id === id)) {
        draftCanvas.scenes = draftCanvas.scenes.filter(s => s.id !== id);
        draftCanvas.links = draftCanvas.links.filter(l => l.from !== id && l.to !== id);
        if (Object.hasOwn(draftLayout.nodes, id)) { delete draftLayout.nodes[id]; layoutChanged = true; }
        boardIds.push(id);
      } else if (draftCanvas.groups.some(g => g.id === id)) {
        if (cascade !== true) throw Object.assign(new Error('删除分组需显式传入 cascade: true'), { status: 400 });
        const removed = new Set([id, ...draftCanvas.scenes.filter(s => s.parent === id).map(s => s.id)]);
        draftCanvas.groups = draftCanvas.groups.filter(g => !removed.has(g.id));
        draftCanvas.scenes = draftCanvas.scenes.filter(s => !removed.has(s.id));
        draftCanvas.links = draftCanvas.links.filter(l => !removed.has(l.from) && !removed.has(l.to));
        for (const rid of removed) if (Object.hasOwn(draftLayout.nodes, rid)) { delete draftLayout.nodes[rid]; layoutChanged = true; }
      } else throw Object.assign(new Error(`找不到要删除的目标：${id}`), { status: 404 });
      applied.removed += 1; results.push({ tool: toolName, removedId: id });
      continue;
    }
    throw Object.assign(new Error(`batch_mutate 不支持的操作工具：${op.tool}`), { status: 400 });
  }

  const diagnostics = await validate(
    { canvas: draftCanvas, layout: draftLayout, ...(profile !== undefined && { profile }) },
    { origin: profile !== undefined ? 'local' : 'repo', profileDir: profileDir ?? '.', descDir, realpath },
  );
  assertNoErrors(diagnostics.filter(item => !item.path.startsWith('/profile.json')));

  const writtenCanvas = await write(canvasFile, draftCanvas, { expectedEtag: canvasEtag });
  const writtenLayout = layoutChanged ? await write(layoutFile, draftLayout, { expectedEtag: layoutEtag }) : null;
  if (writtenLayout && profileDir) await recordLayoutWriteJournal(profileDir, writtenLayout.etag, 'mcp');

  rt.events.layoutGuard.recordKnownCanvas(writtenCanvas.data, writtenCanvas.etag);
  if (writtenLayout) rt.events.layoutGuard.recordKnownWrite(writtenLayout.etag, writtenLayout.data, writtenCanvas.data);
  const canvasMut = rt.events.notifyMutation({ doc: 'canvas', etag: writtenCanvas.etag, patch: { op: 'batch_mutate', applied, boardIds, linkIds, sectionIds } });
  const layoutMut = writtenLayout ? rt.events.notifyMutation({ doc: 'layout', etag: writtenLayout.etag, patch: { op: 'batch_mutate', boardIds } }) : null;
  const rev = layoutMut?.rev ?? canvasMut?.rev ?? rt.events.getRev?.() ?? null;
  if (profileDir) {
    try {
      appendOpLog({
        projectDir, profileDir, actorKind: 'agent', actorId: actorId ?? 'mcp-agent', rev,
        doc: 'canvas', opType: 'batch_mutate',
        sceneId: boardIds[0] ? resolveBoardGroupId(writtenCanvas.data, boardIds[0]) : (sectionIds[0] ?? null),
        footprint: { boardIds, linkIds, sectionIds },
        command: { action: 'batch_mutate', applied, canvasEtag: writtenCanvas.etag, ...(writtenLayout && { layoutEtag: writtenLayout.etag }) },
      });
    } catch { /* op_log 异常不阻断主写路径 */ }
  }
  return { ok: true, fastpath: true, applied, results, ...(warnings.length && { warnings }), etags: { canvas: writtenCanvas.etag, layout: writtenLayout ? writtenLayout.etag : layoutEtag }, rev };
}

/** 在线 MCP 内存直通路由：`POST /<slug>/api/mcp-fastpath`。 */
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
    const err = verifySameOriginAndPageToken(request, origin, { allowFetchSiteNone: true, crossSiteMessage: '禁止跨站访问 MCP 直通通道' });
    if (err) return err;
  }

  let body;
  try { body = await readJsonBody(request, maxBytes); }
  catch (err) { return { status: err?.status === 413 ? 413 : 400, body: { code: 'INVALID_BODY', message: err?.message || '请求体解析失败' } }; }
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
        const errors = (loaded?.diagnostics ?? []).filter(item => item.level === 'error');
        const onlyProfileErrors = errors.length > 0 && errors.every(item => String(item.path ?? '').startsWith('/profile.json'));
        if (!onlyProfileErrors) {
          return {
            status: 422,
            body: { code: 'PROJECT_LOAD_ERROR', message: errors.map(i => `${i.path} ${i.message}`).join('\n') || '画布描述文件加载失败' },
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
    if (err?.code === 'ETAG_CONFLICT') return { status: 409, body: { code: 'ETAG_CONFLICT', message: '文件在写入期间发生变化，请重试' } };
    return { status: Number.isInteger(err?.status) ? err.status : 500, body: { code: err?.code ?? 'FASTPATH_ERROR', message: err?.message || 'MCP 直通执行失败' } };
  }
}
