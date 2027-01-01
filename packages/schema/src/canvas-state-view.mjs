// @ts-check
import { SURFACE_KINDS, normalizeBoardSurface } from './surface-model.mjs';

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const emptySurfaceCounts = () => /** @type {Record<string, number>} */ (
  Object.fromEntries(SURFACE_KINDS.map(k => [k, 0]))
);

/**
 * @param {any} canvas
 * @param {string} boardId
 * @returns {string | null}
 */
export function resolveCanvasBoardGroupId(canvas, boardId) {
  const board = (canvas?.scenes ?? []).find((/** @type {any} */ s) => s?.id === boardId);
  if (!board?.parent) return null;
  const groupById = new Map((canvas?.groups ?? []).map((/** @type {any} */ g) => [g?.id, g]));
  const pageById = new Map((canvas?.pages ?? []).map((/** @type {any} */ p) => [p?.id, p]));
  let cur = board.parent;
  let lastGroupId = null;
  const visited = new Set();
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    const grp = groupById.get(cur);
    if (grp) {
      lastGroupId = grp.id;
      cur = grp.parent ?? null;
      continue;
    }
    const pg = pageById.get(cur);
    if (pg) {
      cur = pg.parent ?? null;
      continue;
    }
    break;
  }
  return lastGroupId;
}

/** @param {string[]} emptySceneIds */
function workflowHintFor(emptySceneIds) {
  const autoSurfaceNote = '（小程序与 iOS/Android/Harmony 原生页写完/跑起后自动调 miyoo_capture_surface 点亮或刷新，无需用户提醒上墙）';
  return emptySceneIds.length
    ? `新增或重做页面前，先调 miyoo_plan_boards 向空场景（${emptySceneIds.join('、')}）一次摆好 building 空画板，每写完 1 页立刻调 miyoo_upsert_board 传入真实 url 与 x-agent-status="ready" 点亮 1 页${autoSurfaceNote}。`
    : `新增或重做页面前，先调 miyoo_plan_boards 一次摆好 building 空画板，每写完 1 页立刻调 miyoo_upsert_board 传入真实 url 与 x-agent-status="ready" 点亮 1 页${autoSurfaceNote}。`;
}

/** @param {any} profileServices @param {any} routingServices */
function summarizeServices(profileServices, routingServices) {
  const list = Array.isArray(routingServices) && routingServices.length
    ? routingServices
    : (Array.isArray(profileServices) ? profileServices : []);
  return list
    .filter((/** @type {any} */ s) => s && typeof s.id === 'string')
    .map((/** @type {any} */ s) => ({
      id: s.id,
      ...(s.label ? { label: s.label } : {}),
      proxy: s.proxy !== false,
    }));
}

/** @param {Record<string, unknown>} el @param {Record<string, unknown>} nodes */
function formatCanvasElement(el, nodes) {
  return {
    id: el.id,
    kind: el.kind,
    ...(el.scene !== undefined ? { scene: el.scene } : {}),
    ...(el.text !== undefined ? { text: el.text } : {}),
    ...(el.fontSize !== undefined ? { fontSize: el.fontSize } : {}),
    ...(el.color !== undefined ? { color: el.color } : {}),
    ...(el.src !== undefined ? { src: el.src } : {}),
    ...(el.alt !== undefined ? { alt: el.alt } : {}),
    ...(el.naturalWidth !== undefined ? { naturalWidth: el.naturalWidth } : {}),
    ...(el.naturalHeight !== undefined ? { naturalHeight: el.naturalHeight } : {}),
    position: typeof el.id === 'string' && Object.hasOwn(nodes, el.id) ? nodes[el.id] : null,
  };
}

/** @param {Record<string, unknown>} b @param {Record<string, unknown>} nodes @param {boolean} includeSurfaceKind */
function formatCanvasBoard(b, nodes, includeSurfaceKind) {
  const id = typeof b.id === 'string' ? b.id : '';
  return {
    id: b.id, parent: b.parent, title: b.title, position: id && Object.hasOwn(nodes, id) ? nodes[id] : null,
    source: b.source,
    ...(includeSurfaceKind && { surfaceKind: normalizeBoardSurface(b).kind }),
    device: b.device,
    ...(b.radius !== undefined && { radius: b.radius }),
    ...(b.theme !== undefined && { theme: b.theme }),
    ...(b.context !== undefined && { context: b.context }),
    ...(b.data !== undefined && { data: b.data }),
    'x-agent-status': b['x-agent-status'],
    ...(b['x-preview'] !== undefined && { 'x-preview': b['x-preview'] }),
    ...(b.status !== undefined && { status: b.status }),
  };
}

/** @param {Record<string, unknown>} l */
function formatCanvasLink(l) {
  return {
    id: l.id, from: l.from, to: l.to, kind: l.kind ?? 'navigate',
    ...(l.label !== undefined && { label: l.label }),
    ...(l.anchor !== undefined && { anchor: l.anchor }),
  };
}

/**
 * 依据 `scope: 'summary' | 'scene' | 'full'` 生成渐进式画布状态响应（零 IO 纯函数）
 * @param {{ canvas?: any, layout?: any, profile?: any, routingServices?: any, mockSummaries?: any[], identitySummaries?: any[], scope?: string, sceneId?: string, boardId?: string, etags?: any, rev?: any, fastpath?: boolean }} params
 */
export function buildScopedCanvasStateView({
  canvas = {}, layout = null, profile = null, routingServices = null, mockSummaries = [],
  identitySummaries = [], scope, sceneId, boardId, etags = null, rev = null, fastpath = true,
}) {
  const nodes = isPlainObject(layout?.nodes) ? layout.nodes : {};
  const { groups = [], pages = [], scenes = [], links = [], elements = [], identities = [] } = canvas;
  const posOf = (/** @type {any} */ { id, parent, title }) => ({
    id, parent, title, position: Object.hasOwn(nodes, id) ? nodes[id] : null,
  });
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
    const gid = resolveCanvasBoardGroupId(canvas, b.id);
    if (gid) boardCountByGroup.set(gid, (boardCountByGroup.get(gid) ?? 0) + 1);
  }

  const groupEntries = groups.map((/** @type {any} */ g) => {
    const isSection = g.kind === 'section' || Boolean(g.parent);
    const isNavScene = !isSection && g.nav !== false;
    const boardCount = boardCountByGroup.get(g.id) ?? 0;
    return {
      ...posOf(g), kind: g.kind, nav: g.nav ?? !isSection,
      role: isNavScene ? 'scene' : 'section',
      ...(isNavScene ? { boardCount, empty: boardCount === 0 } : {}),
    };
  });
  const sceneEntries = groupEntries.filter((/** @type {any} */ g) => g.role === 'scene');
  const emptySceneIds = sceneEntries.filter((/** @type {any} */ g) => g.empty).map((/** @type {any} */ g) => g.id);
  const workflowHint = workflowHintFor(emptySceneIds);
  const meta = {
    ...(etags ? { etags } : {}),
    ...(rev !== null && rev !== undefined ? { rev } : {}),
    fastpath,
    workflowHint,
  };

  if (scope === 'summary') {
    const mockIds = (Array.isArray(mockSummaries) ? mockSummaries : []).map(m => m?.id ?? m).filter(Boolean);
    const identityIds = identities.map((/** @type {any} */ i) => i?.id).filter(Boolean);
    return {
      scope: 'summary', title: canvas.title ?? '',
      ...(typeof canvas.iteration === 'string' && canvas.iteration.trim() ? { iteration: canvas.iteration.trim() } : {}),
      sceneCount: sceneEntries.length, sectionCount: groupEntries.length - sceneEntries.length,
      pageCount: pages.length, boardCount: scenes.length, linkCount: links.length, elementCount: elements.length,
      surfaceCounts,
      scenes: sceneEntries.map((/** @type {any} */ s) => ({
        id: s.id, title: s.title, kind: s.kind, boardCount: s.boardCount, empty: s.empty,
        ...(sectionCountByScene.get(s.id) ? { sectionCount: sectionCountByScene.get(s.id) } : {}),
      })),
      emptySceneIds, services: summarizeServices(profile?.services, routingServices),
      mocks: { count: mockIds.length, ids: mockIds }, identities: { count: identityIds.length, ids: identityIds },
      ...meta,
    };
  }

  if (scope === 'scene') {
    const resolvedSceneId = sceneId || (boardId ? resolveCanvasBoardGroupId(canvas, boardId) : null);
    if (!resolvedSceneId && !boardId) {
      throw Object.assign(new Error('scope="scene" 需要提供 sceneId 或 boardId'), { status: 400, code: 'MISSING_SCENE_ID' });
    }
    const groupIds = new Set(resolvedSceneId ? [resolvedSceneId] : []);
    for (const g of groups) if (g.parent && groupIds.has(g.parent)) groupIds.add(g.id);
    const matchedGroups = resolvedSceneId ? groupEntries.filter((/** @type {any} */ g) => groupIds.has(g.id)) : [];
    const matchedPages = pages.filter((/** @type {any} */ p) => p.parent && groupIds.has(p.parent));
    const pageIds = new Set(matchedPages.map((/** @type {any} */ p) => p.id));
    const matchedBoards = scenes.filter((/** @type {any} */ b) => (boardId && b.id === boardId)
      || (resolvedSceneId && ((b.parent && (groupIds.has(b.parent) || pageIds.has(b.parent))) || resolveCanvasBoardGroupId(canvas, b.id) === resolvedSceneId)));
    const idSet = new Set(matchedBoards.map((/** @type {any} */ b) => b.id));
    const matchedElements = resolvedSceneId
      ? (/** @type {Array<Record<string, unknown>>} */ (elements)).filter(el => (typeof el?.scene === 'string' && groupIds.has(el.scene)) || (typeof el?.parent === 'string' && groupIds.has(el.parent)))
      : [];
    const scopedCounts = emptySurfaceCounts();
    for (const b of matchedBoards) {
      const k = normalizeBoardSurface(b).kind;
      scopedCounts[k] = (scopedCounts[k] ?? 0) + 1;
    }
    return {
      scope: 'scene', sceneId: resolvedSceneId ?? null, ...(boardId ? { boardId } : {}),
      groups: matchedGroups, pages: matchedPages.map(posOf),
      boards: matchedBoards.map((/** @type {any} */ b) => formatCanvasBoard(b, nodes, true)),
      links: links.filter((/** @type {any} */ l) => idSet.has(l.from) || idSet.has(l.to)).map(formatCanvasLink),
      elements: matchedElements.map(el => formatCanvasElement(el, nodes)),
      surfaceCounts: scopedCounts, ...meta,
    };
  }

  const filteredBoards = boardId
    ? scenes.filter((/** @type {any} */ b) => b.id === boardId)
    : (sceneId ? scenes.filter((/** @type {any} */ b) => resolveCanvasBoardGroupId(canvas, b.id) === sceneId || b.parent === sceneId) : scenes);
  const filterSet = (boardId || sceneId) ? new Set(filteredBoards.map((/** @type {any} */ b) => b.id)) : null;
  const filteredLinks = filterSet ? links.filter((/** @type {any} */ l) => filterSet.has(l.from) || filterSet.has(l.to)) : links;
  const fullGroupIds = sceneId ? new Set([sceneId]) : null;
  if (fullGroupIds) {
    for (const g of groups) if (g.parent && fullGroupIds.has(g.parent)) fullGroupIds.add(g.id);
  }
  const filteredElements = fullGroupIds
    ? (/** @type {Array<Record<string, unknown>>} */ (elements)).filter(el => (typeof el?.scene === 'string' && fullGroupIds.has(el.scene)) || (typeof el?.parent === 'string' && fullGroupIds.has(el.parent)))
    : (boardId ? [] : /** @type {Array<Record<string, unknown>>} */ (elements));

  return {
    groups: groupEntries, pages: pages.map(posOf),
    boards: filteredBoards.map((/** @type {any} */ b) => formatCanvasBoard(b, nodes, false)),
    links: filteredLinks.map(formatCanvasLink),
    elements: filteredElements.map(el => formatCanvasElement(el, nodes)),
    surfaceCounts,
    summary: { sceneCount: sceneEntries.length, boardCount: scenes.length, linkCount: links.length, elementCount: elements.length, surfaceCounts },
    ...(identitySummaries.length ? { identities: identitySummaries } : {}),
    ...(mockSummaries.length ? { mocks: mockSummaries } : {}),
    ...meta, _workflowHint: workflowHint,
  };
}

/** @param {{ board: any, metrics: any, snapshotId?: string | null }} params */
export function formatRequirementBoardView({ board, metrics, snapshotId = null }) {
  if (snapshotId) {
    return {
      ok: true,
      board,
      updatedAt: metrics.updatedAt,
      snapshot: metrics.snapshots.find((/** @type {any} */ item) => item.id === snapshotId) ?? null,
    };
  }
  return {
    ok: true,
    board,
    metrics: {
      schemaVersion: metrics.schemaVersion,
      updatedAt: metrics.updatedAt,
      snapshotCount: metrics.snapshots.length,
      snapshots: metrics.snapshots.map((/** @type {any} */ item) => ({
        id: item.id, label: item.label, phase: item.phase, capturedAt: item.capturedAt,
        windowLabel: item.windowLabel ?? null, kpiCount: item.kpis.length, chartCount: item.charts.length,
      })),
    },
  };
}

/** @param {{ library: any, args?: Record<string, any> }} params */
export function filterComponentLibraryComponents({ library, args = {} }) {
  const filterIds = Array.isArray(args.componentIds) && args.componentIds.length
    ? new Set(args.componentIds.map((/** @type {any} */ id) => String(id).trim()))
    : null;
  const category = typeof args.category === 'string' && args.category.trim() ? args.category.trim() : null;
  const queryLower = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
  const wantFull = Boolean(filterIds) || args.detail === 'full';
  const filtered = (library?.components ?? []).filter((/** @type {any} */ c) => {
    if (filterIds && !filterIds.has(c.id)) return false;
    if (category && c.category !== category) return false;
    if (!queryLower) return true;
    return [c.id, c.name, c.zhName, c.summary, ...(c.whenToUse ?? []), ...(c.whenNotToUse ?? []), ...(c.matchHints?.keywords ?? []), ...(c.matchHints?.legacyNames ?? [])]
      .filter(Boolean).join(' ').toLowerCase().includes(queryLower);
  });
  const toDigest = (/** @type {any} */ c) => ({
    id: c.id, name: c.name, ...(c.zhName ? { zhName: c.zhName } : {}),
    category: c.category, summary: c.summary, whenToUse: c.whenToUse ?? [], whenNotToUse: c.whenNotToUse ?? [],
  });
  return { filterIds, wantFull, filtered, toDigest };
}
