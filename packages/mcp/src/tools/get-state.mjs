import path from 'node:path';
import { read, validateDocument } from '@miyoo/schema';
import { SURFACE_KINDS, normalizeBoardSurface } from '@miyoo/schema/surface-model';
import { resolveBoardGroupId } from '@miyoo/server/agent-sessions';
import { summarizeIdentities } from '@miyoo/server/identities';
import { loadProjectMocks } from '@miyoo/server/mock-engine';
import { callMcpFastpath } from '../fastpath-client.mjs';
import {
  boardId,
  checkDiagnostics,
  enumeration,
  projectFiles,
  readLayout,
  readOptionalProfile,
  tool,
} from './common.mjs';

function createEmptySurfaceCounts() {
  const counts = {};
  for (const kind of SURFACE_KINDS) counts[kind] = 0;
  return counts;
}

function buildWorkflowHint(emptySceneIds) {
  const autoSurfaceNote = '（小程序与 iOS/Android/Harmony 原生页写完/跑起后自动调 miyoo_capture_surface 点亮或刷新，无需用户提醒上墙）';
  return emptySceneIds.length
    ? `新增或重做页面前，先调 miyoo_plan_boards 向空场景（${emptySceneIds.join('、')}）一次摆好 building 空画板，每写完 1 页立刻调 miyoo_upsert_board 传入真实 url 与 x-agent-status="ready" 点亮 1 页${autoSurfaceNote}。`
    : `新增或重做页面前，先调 miyoo_plan_boards 一次摆好 building 空画板，每写完 1 页立刻调 miyoo_upsert_board 传入真实 url 与 x-agent-status="ready" 点亮 1 页${autoSurfaceNote}。`;
}

export const getStateTool = tool(
  'miyoo_get_state',
  '渐进式读取画板项目状态。推荐先传 scope="summary" 获取超轻量场景树、各端画板计数与服务/模拟摘要（< 4KB），再按需传 scope="scene" + sceneId 拉取目标场景内画板与连线；省略 scope 默认返回全量兼容视图并附轻量 summary 摘要。',
  {
    scope: { ...enumeration('summary', 'scene', 'full'), description: '可选读取范围：summary（轻量摘要）、scene（仅目标场景内画板与关联连线）、full（全量视图，默认）。' },
    sceneId: { ...boardId, description: '可选目标场景 ID（scope="scene" 或按场景过滤时使用）。' },
    boardId: { ...boardId, description: '可选目标画板 ID（用于按单板聚焦过滤，或推导其所属场景）。' },
  },
);

async function readStateFromFiles(file, args, profileOpt, miyooHomeDir) {
  const { scope, sceneId, boardId: targetBoardId } = args ?? {};
  const canvasFile = await file('canvas');
  const [canvas, layout, { profile }, loadedMocks] = await Promise.all([
    read(canvasFile),
    readLayout(await file('layout')),
    readOptionalProfile(file.projectRoot, profileOpt, miyooHomeDir),
    loadProjectMocks(path.dirname(canvasFile)),
  ]);
  checkDiagnostics(validateDocument('canvas', canvas.data));
  checkDiagnostics(validateDocument('layout', layout.data));

  const positionOf = ({ id, parent, title: itemTitle }) => ({
    id,
    parent,
    title: itemTitle,
    position: Object.hasOwn(layout.data.nodes ?? {}, id) ? layout.data.nodes[id] : null,
  });

  const { groups = [], pages = [], scenes = [], links = [], identities = [] } = canvas.data;
  const surfaceCounts = createEmptySurfaceCounts();
  const boardCountByGroup = new Map();
  const groupById = new Map(groups.map(g => [g.id, g]));
  const sectionCountByScene = new Map();

  for (const group of groups) {
    const isSection = group.kind === 'section' || Boolean(group.parent);
    if (isSection && group.parent && groupById.has(group.parent)) {
      sectionCountByScene.set(group.parent, (sectionCountByScene.get(group.parent) ?? 0) + 1);
    }
  }

  for (const board of scenes) {
    const sKind = normalizeBoardSurface(board).kind;
    surfaceCounts[sKind] = (surfaceCounts[sKind] ?? 0) + 1;
    const gid = resolveBoardGroupId(canvas.data, board.id);
    if (gid) boardCountByGroup.set(gid, (boardCountByGroup.get(gid) ?? 0) + 1);
  }

  const groupEntries = groups.map(group => {
    const isSection = group.kind === 'section' || Boolean(group.parent);
    const isNavScene = !isSection && group.nav !== false;
    const boardCount = boardCountByGroup.get(group.id) ?? 0;
    return {
      ...positionOf(group),
      kind: group.kind,
      nav: group.nav ?? !isSection,
      role: isNavScene ? 'scene' : 'section',
      ...(isNavScene ? { boardCount, empty: boardCount === 0 } : {}),
    };
  });

  const sceneEntries = groupEntries.filter(group => group.role === 'scene');
  const emptySceneIds = sceneEntries.filter(group => group.empty).map(group => group.id);
  const workflowHint = buildWorkflowHint(emptySceneIds);

  if (scope === 'summary') {
    const services = Array.isArray(profile?.services)
      ? profile.services.filter(s => s && typeof s.id === 'string').map(s => ({
          id: s.id,
          ...(s.label ? { label: s.label } : {}),
          proxy: s.proxy !== false,
        }))
      : [];
    const mockIds = loadedMocks.summaries.map(m => m?.id).filter(Boolean);
    const identityIds = identities.map(i => i?.id).filter(Boolean);
    return {
      scope: 'summary',
      title: canvas.data.title ?? '',
      sceneCount: sceneEntries.length,
      sectionCount: groupEntries.length - sceneEntries.length,
      pageCount: pages.length,
      boardCount: scenes.length,
      linkCount: links.length,
      surfaceCounts,
      scenes: sceneEntries.map(s => ({
        id: s.id,
        title: s.title,
        kind: s.kind,
        boardCount: s.boardCount,
        empty: s.empty,
        ...(sectionCountByScene.get(s.id) ? { sectionCount: sectionCountByScene.get(s.id) } : {}),
      })),
      emptySceneIds,
      services,
      mocks: { count: mockIds.length, ids: mockIds },
      identities: { count: identityIds.length, ids: identityIds },
      fastpath: false,
      workflowHint,
    };
  }

  const formatBoard = (board, includeSurfaceKind = false) => ({
    ...positionOf(board),
    source: board.source,
    ...(includeSurfaceKind && { surfaceKind: normalizeBoardSurface(board).kind }),
    device: board.device,
    ...(board.radius !== undefined && { radius: board.radius }),
    ...(board.theme !== undefined && { theme: board.theme }),
    ...(board.context !== undefined && { context: board.context }),
    ...(board.data !== undefined && { data: board.data }),
    'x-agent-status': board['x-agent-status'],
    ...(board['x-preview'] !== undefined && { 'x-preview': board['x-preview'] }),
    ...(board.status !== undefined && { status: board.status }),
  });

  const formatLink = link => ({
    id: link.id,
    from: link.from,
    to: link.to,
    kind: link.kind ?? 'navigate',
    ...(link.label !== undefined && { label: link.label }),
    ...(link.anchor !== undefined && { anchor: link.anchor }),
  });

  if (scope === 'scene') {
    const resolvedSceneId = sceneId || (targetBoardId ? resolveBoardGroupId(canvas.data, targetBoardId) : null);
    if (!resolvedSceneId && !targetBoardId) {
      throw new Error('scope="scene" 需要提供 sceneId 或 boardId');
    }
    const sceneGroupIds = new Set();
    if (resolvedSceneId) sceneGroupIds.add(resolvedSceneId);
    for (const g of groups) {
      if (g.parent && sceneGroupIds.has(g.parent)) sceneGroupIds.add(g.id);
    }
    const matchedGroups = resolvedSceneId ? groupEntries.filter(g => sceneGroupIds.has(g.id)) : [];
    const matchedPages = pages.filter(p => p.parent && sceneGroupIds.has(p.parent));
    const pageIds = new Set(matchedPages.map(p => p.id));
    const matchedBoards = scenes.filter(board => {
      if (targetBoardId && board.id === targetBoardId) return true;
      if (!resolvedSceneId) return false;
      if (board.parent && (sceneGroupIds.has(board.parent) || pageIds.has(board.parent))) return true;
      return resolveBoardGroupId(canvas.data, board.id) === resolvedSceneId;
    });
    const boardIdSet = new Set(matchedBoards.map(b => b.id));
    const matchedLinks = links.filter(l => boardIdSet.has(l.from) || boardIdSet.has(l.to));
    const scopedSurfaceCounts = createEmptySurfaceCounts();
    for (const b of matchedBoards) {
      const k = normalizeBoardSurface(b).kind;
      scopedSurfaceCounts[k] = (scopedSurfaceCounts[k] ?? 0) + 1;
    }
    return {
      scope: 'scene',
      sceneId: resolvedSceneId ?? null,
      ...(targetBoardId ? { boardId: targetBoardId } : {}),
      groups: matchedGroups,
      pages: matchedPages.map(positionOf),
      boards: matchedBoards.map(b => formatBoard(b, true)),
      links: matchedLinks.map(formatLink),
      surfaceCounts: scopedSurfaceCounts,
      fastpath: false,
      workflowHint,
    };
  }

  const identitySummaries = summarizeIdentities(identities, profile?.identities ?? {});
  const filteredBoards = targetBoardId
    ? scenes.filter(b => b.id === targetBoardId)
    : (sceneId ? scenes.filter(b => resolveBoardGroupId(canvas.data, b.id) === sceneId || b.parent === sceneId) : scenes);
  const filteredBoardIds = (targetBoardId || sceneId) ? new Set(filteredBoards.map(b => b.id)) : null;
  const filteredLinks = filteredBoardIds
    ? links.filter(l => filteredBoardIds.has(l.from) || filteredBoardIds.has(l.to))
    : links;

  return {
    groups: groupEntries,
    pages: pages.map(positionOf),
    boards: filteredBoards.map(b => formatBoard(b, false)),
    links: filteredLinks.map(formatLink),
    surfaceCounts,
    summary: {
      sceneCount: sceneEntries.length,
      boardCount: scenes.length,
      linkCount: links.length,
      surfaceCounts,
    },
    ...(identitySummaries.length ? { identities: identitySummaries } : {}),
    ...(loadedMocks.summaries.length ? { mocks: loadedMocks.summaries } : {}),
    fastpath: false,
    workflowHint,
    _workflowHint: workflowHint,
  };
}

/**
 * 执行 `miyoo_get_state`：在线优先走内存直通 `/api/mcp-fastpath`，离线自动回退文件读取。
 */
export async function handleGetState(args, ctx) {
  await ctx.waitForPendingWrite();
  const fp = await callMcpFastpath({
    action: 'get_state',
    ...(args?.scope !== undefined ? { scope: args.scope } : {}),
    ...(args?.sceneId !== undefined ? { sceneId: args.sceneId } : {}),
    ...(args?.boardId !== undefined ? { boardId: args.boardId } : {}),
  }, ctx);
  if (fp.hit) return fp.data;
  const file = await projectFiles(ctx.project);
  return readStateFromFiles(file, args, ctx.profile, ctx.miyooHomeDir);
}
