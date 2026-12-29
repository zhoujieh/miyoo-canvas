// @ts-check
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { patch, read, validate, validateDocument, write } from '@miyoo/schema';
import { iconNames } from '@miyoo/schema/layout';
import { isProxiedServiceSource } from '@miyoo/schema/surface-model';
import { autoBindSessionGroup, resolveBoardGroupId } from '@miyoo/server/agent-sessions';
import { recordLayoutWriteJournal } from '@miyoo/server/layout-guard';
import { BUILDING_LEASE_TTL_MS, DONE_LINGER_TTL_MS, sanitizeDisplayName } from '@miyoo/server/presence';
import { logMcpStderr } from '../stderr-log.mjs';
import { projectIdFor } from '@miyoo/server/project-location';
import {
  computeAutoPosition,
  computeLayoutAvoidance,
  DEVICE_PRESETS,
  mergeSectionAutoExpand,
  resolveBoardSize,
} from '../layout-helper.mjs';
import { normalizeContextPatch } from './board-context.mjs';
import {
  clearActiveGenerating,
  computePinnedUnplacedNodes,
  createPlanBoardsTool,
  handlePlanBoards,
  isActiveGenerating,
  markActiveGenerating,
  pickNextPlannedBoard,
  pickNextRelayBoard,
  pinUnplacedBoardsInLayout,
  removeBoardsFromPlanState,
  resolveSafeJournalDir,
  themeSchema,
} from './board-plan.mjs';
import { validateSourceUiTree } from './batch.mjs';
import { createWebProjectImageBoardWarning } from './web-image-guard.mjs';
import {
  agentId,
  boardId,
  checkDiagnostics,
  enumeration,
  label,
  name,
  number,
  object,
  previewId,
  projectFiles,
  readLayout,
  readOptionalProfile,
  resolveEffectiveProfileDir,
  retryConflict,
  title,
  tool,
  updatePosition,
} from './common.mjs';
import { getStateTool, handleGetState } from './get-state.mjs';
import { removeTarget, removeTool } from './remove-target.mjs';

const devicePresetNames = Object.keys(DEVICE_PRESETS).join('/');
const tabIconSummary = iconNames.join(', ');
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** @param {unknown} value */
function parseHttpUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s\p{Cc}\\]/u.test(value)) return null;
  const parsed = URL.parse(value);
  return parsed && !parsed.username && !parsed.password ? parsed : null;
}

/** @param {any} draftLayout
 * @param {any} baseLayout
 * @param {any} canvas
 * @param {any} afterNodes
 * @param {any} beforeNodes
 * @param {any} devices */
function applySectionExpand(draftLayout, baseLayout, canvas, afterNodes, beforeNodes, devices) {
  const expanded = mergeSectionAutoExpand({ beforeLayout: baseLayout, afterCanvas: canvas, afterNodes, beforeNodes, devices });
  for (const [nodeId, nodeVal] of Object.entries(expanded.after)) {
    if (nodeVal) updatePosition(draftLayout, { boardId: nodeId, ...nodeVal });
  }
  return expanded;
}

/** @param {any} profile
 * @param {string} urlOrigin */
function findMatchingProxiedService(profile, urlOrigin) {
  if (!profile || !Array.isArray(profile.services)) return null;
  for (const service of profile.services) {
    if (!service || service.proxy === false) continue;
    const candidates = [service.origin, ...(service.aliases ?? [])];
    for (const candidate of candidates) {
      const parsed = parseHttpUrl(candidate);
      if (parsed && parsed.origin === urlOrigin) return service;
    }
  }
  return null;
}

/** @param {any} file
 * @param {Record<string, any>} args
 * @param {string | undefined} profileOpt
 * @param {string | undefined} miyooHomeDir
 * @param {((canvasDoc: any, rootDir: string, meta: any) => void) | null} [onBoardWritten]
 * @param {string | null} [ownerAgentId] */
async function upsertBoard(file, args, profileOpt, miyooHomeDir, onBoardWritten = null, ownerAgentId = null) {
  const { boardId: id, after, x, y, parentTitle, parentKind, agentId: _agentId, agentName: _agentName, label: _label, preview, identity, mock, context: contextPatch, ...fields } = args;
  const explicitPosition = x !== undefined || y !== undefined;
  const hasAfter = after !== undefined;
  if (hasAfter && explicitPosition) {
    throw new Error('after 与 x/y 不能同时传入，请优先使用语义定位参数 after');
  }
  if (hasAfter && after === id) {
    throw new Error('after 不能指向当前画板自身：' + id);
  }
  if (fields.source !== undefined) {
    validateSourceUiTree(fields.source, id);
  }
  const canvasFile = await file('canvas');
  const layoutFile = await file('layout');
  const { profileDir, profile } = await readOptionalProfile(file.projectRoot, profileOpt, miyooHomeDir);
  const journalDir = await resolveSafeJournalDir(file.projectRoot, profileOpt, miyooHomeDir);
  let shouldAutoPlace = false;
  let applyExplicitPosition = false;
  /** @type {string | null} */
  let applyAfter = null;
  let hasAvoidance = false;
  /** @type {any} */
  let priorCanvasSnapshot = null;
  /** @type {any[]} */
  let warnings = [];
  let boardPlacedIntoGroup = false;
  let wasBuilding = false;

  const result = await retryConflict(async () => {
    const { data: priorCanvas, etag } = await read(canvasFile);
    const rawLayout = await readLayout(layoutFile);
    const pinnedPreview = computePinnedUnplacedNodes(priorCanvas, rawLayout.data, profile?.devices ?? {});
    const currentLayout = pinnedPreview
      ? {
          ...rawLayout,
          data: {
            ...rawLayout.data,
            nodes: { ...(rawLayout.data.nodes ?? {}), ...pinnedPreview },
          },
        }
      : rawLayout;
    const existingScene = (priorCanvas.scenes ?? []).find((/** @type {any} */ board) => board.id === id);
    wasBuilding = existingScene?.['x-agent-status'] === 'building';
    const existingPos = Object.hasOwn(currentLayout.data.nodes ?? {}, id) ? currentLayout.data.nodes[id] : null;
    const afterBoard = hasAfter ? (priorCanvas.scenes ?? []).find((/** @type {any} */ board) => board.id === after) : null;
    if (hasAfter && !afterBoard) {
      throw new Error('after 指定的参考画板不存在：' + after);
    }
    const effectiveFields = { ...fields };
    if (hasAfter && !existingScene && effectiveFields.parent === undefined && afterBoard.parent !== undefined) {
      effectiveFields.parent = afterBoard.parent;
    }
    const parentChanged = effectiveFields.parent !== undefined && effectiveFields.parent !== existingScene?.parent;
    const targetParent = effectiveFields.parent !== undefined ? effectiveFields.parent : existingScene?.parent;
    boardPlacedIntoGroup = !existingScene || parentChanged;
    const ignorePositionHint = Boolean(existingScene && !parentChanged && (explicitPosition || hasAfter));
    applyExplicitPosition = explicitPosition && !ignorePositionHint;
    applyAfter = hasAfter && !ignorePositionHint ? after : null;
    if (applyAfter && (targetParent ?? undefined) !== (afterBoard.parent ?? undefined)) {
      throw new Error(`after 指定的参考画板「${after}」与目标画板不在同一父容器内`);
    }
    shouldAutoPlace = !applyExplicitPosition && (!existingPos || parentChanged || Boolean(applyAfter));
    const shouldRunAvoidance = Boolean(existingScene && !parentChanged && !shouldAutoPlace);
    priorCanvasSnapshot = shouldRunAvoidance ? structuredClone(priorCanvas) : null;
    /** @type {any[]} */
    let attemptWarnings = [];
    let attemptAvoidance = false;

    const written = await patch(canvasFile, async canvas => {
      checkDiagnostics(validateDocument('canvas', canvas));
      canvas.scenes ??= [];
      if (effectiveFields.parent && (parentTitle !== undefined || parentKind !== undefined)) {
        const hasGroup = (canvas.groups ?? []).some((/** @type {any} */ item) => item.id === effectiveFields.parent);
        const hasPage = (canvas.pages ?? []).some((/** @type {any} */ item) => item.id === effectiveFields.parent);
        if (!hasGroup && !hasPage) {
          canvas.groups ??= [];
          const resolvedKind = parentKind ?? 'free';
          canvas.groups.push({
            id: effectiveFields.parent,
            title: parentTitle ?? effectiveFields.parent,
            kind: resolvedKind,
            ...(resolvedKind !== 'section' ? { nav: true } : {}),
          });
          boardPlacedIntoGroup = true;
        }
      }
      const index = canvas.scenes.findIndex((/** @type {any} */ board) => board.id === id);
      const baseBoard = canvas.scenes[index] ?? { id, source: { kind: 'placeholder' } };
      const board = { ...baseBoard, ...effectiveFields };
      const isLiveSurface = effectiveFields.source?.kind === 'url'
        || effectiveFields.source?.kind === 'miniapp'
        || effectiveFields.source?.kind === 'native-app';
      if ((baseBoard['x-agent-status'] === 'building' || baseBoard['x-agent-status'] === 'interrupted') && effectiveFields['x-agent-status'] === undefined && isLiveSurface) {
        board['x-agent-status'] = 'ready';
      }
      if (board['x-agent-status'] === 'ready' || isLiveSurface) {
        delete board['x-agent-interrupted'];
        delete board['x-agent-owner'];
      } else if (board['x-agent-status'] === 'building') {
        delete board['x-agent-interrupted'];
        const effectiveOwner = ownerAgentId ?? args.agentId ?? null;
        if (effectiveOwner && !board['x-agent-owner']) board['x-agent-owner'] = effectiveOwner;
      }
      if (fields.radius === null) delete board.radius;
      if (contextPatch !== undefined) {
        const mergedContext = normalizeContextPatch(baseBoard.context, contextPatch);
        if (mergedContext === null) delete board.context;
        else board.context = mergedContext;
      }
      if (preview === null) delete board['x-preview'];
      else if (preview !== undefined) board['x-preview'] = preview;
      if (identity !== undefined || mock !== undefined) {
        const nextData = object(board.data) ? { ...board.data } : {};
        if (identity === null) delete nextData.identity;
        else if (identity !== undefined) nextData.identity = identity;
        if (mock === null) delete nextData.mock;
        else if (mock !== undefined) nextData.mock = mock;
        if (Object.keys(nextData).length) board.data = nextData;
        else delete board.data;
      }

      let normalizedWarning = null;
      const targetIndex = index < 0 ? canvas.scenes.length : index;
      const scenePath = `/canvas.json/scenes/${targetIndex}`;
      if ((fields.source?.kind === 'url' || fields.source?.kind === 'miniapp') &&
          fields.source.url !== undefined &&
          fields.source.service === undefined &&
          fields.source.path === undefined) {
        const parsedSourceUrl = parseHttpUrl(fields.source.url);
        const matchedService = parsedSourceUrl ? findMatchingProxiedService(profile, parsedSourceUrl.origin) : null;
        if (matchedService && parsedSourceUrl) {
          const normalizedPath = `${parsedSourceUrl.pathname}${parsedSourceUrl.search}${parsedSourceUrl.hash}`;
          if (fields.source.kind === 'miniapp') {
            const nextSource = { ...board.source, service: matchedService.id, path: normalizedPath };
            delete nextSource.url;
            board.source = nextSource;
          } else {
            const extensionFields = Object.fromEntries(
              Object.entries(board.source).filter(([key]) => key.startsWith('x-')),
            );
            board.source = {
              ...extensionFields,
              kind: 'url',
              service: matchedService.id,
              path: normalizedPath,
            };
          }
          normalizedWarning = {
            level: 'warning',
            path: `${scenePath}/source/url`,
            code: 'SOURCE_URL_MATCHES_SERVICE',
            message: `source.url（${parsedSourceUrl.origin}）已命中本机已登记服务「${matchedService.id}」，已自动规整为 { kind: "${fields.source.kind}", service: "${matchedService.id}", path: "${normalizedPath}" } 走画布代理`,
          };
        }
      }

      if (index < 0) canvas.scenes.push(board);
      else canvas.scenes[index] = board;

      let layoutPreview;
      attemptAvoidance = false;
      if (applyExplicitPosition) {
        const draft = structuredClone(currentLayout.data);
        updatePosition(draft, /** @type {any} */ (args));
        applySectionExpand(draft, currentLayout.data, canvas, { [id]: draft.nodes[id] }, {}, profile?.devices ?? {});
        layoutPreview = draft;
      } else if (shouldAutoPlace) {
        const size = resolveBoardSize(board, canvas, profile);
        const autoPos = computeAutoPosition({ boardId: id, parent: board.parent, after: applyAfter, w: size.w, h: size.h, canvas, layout: currentLayout.data, profile });
        const draft = structuredClone(currentLayout.data);
        updatePosition(draft, { boardId: id, ...autoPos });
        applySectionExpand(draft, currentLayout.data, canvas, { [id]: autoPos }, {}, profile?.devices ?? {});
        layoutPreview = draft;
      } else if (shouldRunAvoidance) {
        const avoidance = computeLayoutAvoidance({ beforeCanvas: priorCanvasSnapshot, afterCanvas: canvas, layout: currentLayout.data, devices: profile?.devices ?? {} });
        const draft = structuredClone(currentLayout.data);
        const expanded = applySectionExpand(draft, currentLayout.data, canvas, avoidance.after, avoidance.before, profile?.devices ?? {});
        if (Object.keys(expanded.after).length) {
          attemptAvoidance = true;
          layoutPreview = draft;
        }
      }

      const diagnostics = await validate(
        {
          canvas,
          ...(layoutPreview && { layout: layoutPreview }),
          ...(profile !== undefined && { profile }),
        },
        {
          origin: profile !== undefined ? 'local' : 'repo',
          profileDir: profileDir ?? '.',
          descDir: path.dirname(canvasFile),
          realpath,
        },
      );
      checkDiagnostics(diagnostics.filter((/** @type {any} */ item) => !item.path.startsWith('/profile.json')));

      const collected = [];
      if (ignorePositionHint) {
        collected.push({
          level: 'warning',
          path: `/layout.json/nodes/${id}`,
          code: 'POSITION_IGNORED',
          message: '画板位置由用户掌控，已忽略对已有画板传入的位置参数（x/y/after）',
        });
      }
      collected.push(...[normalizedWarning, createWebProjectImageBoardWarning(board, profile, scenePath)].filter(Boolean));
      for (const item of diagnostics) {
        if (item.level !== 'warning') continue;
        if (item.path !== scenePath && !item.path.startsWith(scenePath + '/')) continue;
        if (item.code === 'SOURCE_DIRECT_URL') {
          const parsedDirect = parseHttpUrl(board.source?.url);
          if (parsedDirect && parsedDirect.protocol === 'http:' && LOOPBACK_HOSTS.has(parsedDirect.hostname)) {
            collected.push({
              ...item,
              message: '绝对 URL 指向未登记的本机回环地址，当前使用无桥直连；请在本机 profile.json 登记对应服务，或在画布进入元素编辑模式后点击「一键接入代理」确认接入',
            });
            continue;
          }
        }
        collected.push(item);
      }
      if (isProxiedServiceSource(board.source) && Array.isArray(profile?.services)) {
        const svcIndex = profile.services.findIndex(item => item?.id === board.source.service && item.proxy === false);
        if (svcIndex >= 0) {
          const proxyPath = `/profile.json/services/${svcIndex}/proxy`;
          const proxyWarning = diagnostics.find((/** @type {any} */ item) => item.level === 'warning' && item.path === proxyPath && item.code === 'DIRECT_LOSES_LAX_COOKIES');
          if (proxyWarning) collected.push(proxyWarning);
        }
      }
      attemptWarnings = collected;
      if (pinnedPreview) {
        await pinUnplacedBoardsInLayout({
          canvas: priorCanvas,
          layoutFile,
          profile,
          journalDir,
        });
      }
    }, { expectedEtag: etag });
    warnings = attemptWarnings;
    hasAvoidance = attemptAvoidance;
    return written;
  });

  let layout;
  if (applyExplicitPosition || shouldAutoPlace || hasAvoidance) {
    try {
      layout = await retryConflict(async () => {
        const latestCanvas = await read(canvasFile);
        const { data, etag } = await readLayout(layoutFile);
        checkDiagnostics(validateDocument('layout', data));
        const beforeSnapshot = structuredClone(data);
        if (applyExplicitPosition) {
          updatePosition(data, /** @type {any} */ (args));
          applySectionExpand(data, beforeSnapshot, latestCanvas.data, { [id]: data.nodes[id] }, {}, profile?.devices ?? {});
        } else if (shouldAutoPlace) {
          const board = latestCanvas.data.scenes.find((/** @type {any} */ item) => item.id === id);
          const size = resolveBoardSize(board, latestCanvas.data, profile);
          const autoPos = computeAutoPosition({ boardId: id, parent: board.parent, after: applyAfter, w: size.w, h: size.h, canvas: latestCanvas.data, layout: data, profile });
          updatePosition(data, { boardId: id, ...autoPos });
          applySectionExpand(data, beforeSnapshot, latestCanvas.data, { [id]: autoPos }, {}, profile?.devices ?? {});
        } else if (hasAvoidance) {
          const avoidance = computeLayoutAvoidance({ beforeCanvas: priorCanvasSnapshot, afterCanvas: latestCanvas.data, layout: data, devices: profile?.devices ?? {} });
          applySectionExpand(data, beforeSnapshot, latestCanvas.data, avoidance.after, avoidance.before, profile?.devices ?? {});
        }
        const written = await write(layoutFile, data, { expectedEtag: etag });
        if (journalDir) await /** @type {any} */ (recordLayoutWriteJournal)(journalDir, written.etag, 'mcp');
        return written;
      });
    } catch (error) {
      throw new Error('画板已写入，布局写入失败。可重试同一调用。' + (error instanceof Error ? error.message : String(error)));
    }
  }
  const finalBoard = result.data.scenes.find((/** @type {any} */ board) => board.id === id);
  const transitionedToReady = Boolean(wasBuilding && finalBoard && finalBoard['x-agent-status'] === 'ready' && args['x-agent-status'] !== 'building');
  onBoardWritten?.(result.data, file.projectRoot, { placedIntoGroup: boardPlacedIntoGroup, transitionedToReady });
  return {
    board: finalBoard,
    ...(layout && { position: layout.data.nodes[id] }),
    ...(warnings.length && { warnings }),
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
      type: 'object',
      additionalProperties: true,
      maxDepth: 5,
      maxProperties: 16,
      maxItems: 16,
      maxBytes: 16384,
      maxStringLength: 4096,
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
      ],
      description: '画板源，支持 url、miniapp（含 entryPath/appId/uiTree）、native-app（含 platform/route/uiTree）、image 与 placeholder。',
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

/** Dispatch board-related MCP tools (`miyoo_get_state`, `miyoo_upsert_board`, `miyoo_plan_boards`, `miyoo_remove`). */
/** @param {string} toolName
 * @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext} ctx */
export async function handleBoardTool(toolName, args, ctx) {
  if (toolName === 'miyoo_get_state') {
    return handleGetState(args, ctx);
  }
  if (toolName === 'miyoo_plan_boards') {
    return handlePlanBoards(args, ctx);
  }
  let writtenCanvas = null;
  let writtenProjectRoot = null;
  let placedIntoGroup = false;
  let transitionedToReady = false;
  const result = await ctx.runSerializedWrite(async () => {
    const file = await projectFiles(ctx.project);
    if (toolName === 'miyoo_upsert_board') {
      const effectiveOwner = ctx.registeredAgentId ?? args.agentId ?? null;
      return upsertBoard(file, args, ctx.profile, ctx.miyooHomeDir, (/** @type {any} */ canvasDoc, /** @type {any} */ rootDir, /** @type {any} */ meta) => {
        writtenCanvas = canvasDoc; writtenProjectRoot = rootDir; placedIntoGroup = Boolean(meta?.placedIntoGroup); transitionedToReady = Boolean(meta?.transitionedToReady);
      }, effectiveOwner);
    }
    if (toolName === 'miyoo_remove') {
      return removeTarget(file, args, ctx.profile, ctx.miyooHomeDir, canvasDoc => {
        writtenCanvas = canvasDoc;
      });
    }
    throw new Error('未知工具：' + toolName);
  });

  const resolvedGroupId = toolName === 'miyoo_upsert_board' && writtenCanvas ? resolveBoardGroupId(writtenCanvas, args.boardId) : null;
  if (toolName === 'miyoo_upsert_board' && placedIntoGroup && resolvedGroupId && writtenProjectRoot && ctx.trustedCaller?.sessionId) {
    const profileDir = resolveEffectiveProfileDir(writtenProjectRoot, ctx.profile, ctx.miyooHomeDir);
    await /** @type {any} */ (autoBindSessionGroup)({
      projectDir: writtenProjectRoot, profileDir, projectId: projectIdFor(writtenProjectRoot), sessionId: ctx.trustedCaller.sessionId,
      agentId: ctx.registeredAgentId ?? null, groupId: resolvedGroupId, origin: 'mcp',
      provider: ctx.getClientType?.() ?? null, label: sanitizeDisplayName(args.agentName, 40) ?? ctx.getClientDisplayName?.() ?? null,
    }).catch((/** @type {unknown} */ err) => { logMcpStderr('自动绑定画板分组失败', err); });
  }
  const effectiveAgentId = ctx.registeredAgentId ?? ((toolName === 'miyoo_upsert_board' || toolName === 'miyoo_remove') ? args.agentId : null);
  const removedIds = toolName === 'miyoo_remove' && Array.isArray(/** @type {any} */ (result)?.removed?.removedIds) ? /** @type {any} */ (result).removed.removedIds.slice(0, 200) : [];
  const removedActive = Boolean(
    toolName === 'miyoo_remove'
    && effectiveAgentId
    && removedIds.some((/** @type {string} */ removedId) => isActiveGenerating(ctx, effectiveAgentId, removedId)),
  );
  if (toolName === 'miyoo_remove' && removedIds.length > 0) {
    removeBoardsFromPlanState(ctx, removedIds);
  }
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
          action: 'generating',
          buildingLease: true,
          ttlMs: BUILDING_LEASE_TTL_MS,
        }
      : null;
    if (nextRelay) markActiveGenerating(ctx, effectiveAgentId, [nextRelay.board.id]);

    const targets = toolName === 'miyoo_remove'
      ? (relayTarget ? [relayTarget] : [])
      : (relayTarget ? [boardTarget, relayTarget] : [boardTarget]);
    const payload = toolName === 'miyoo_remove'
      ? (relayTarget
          ? {
              action: 'generating',
              boardId: relayTarget.boardId,
              ...(relayTarget.sceneId ? { sceneId: relayTarget.sceneId } : {}),
              ttlMs: BUILDING_LEASE_TTL_MS,
              removeBoardIds: removedIds,
              targets,
            }
          : { action: 'editing', removeBoardIds: removedIds })
      : {
          label: args.label,
          boardId: args.boardId,
          ...(resolvedGroupId ? { sceneId: resolvedGroupId } : {}),
          action: boardTarget.action,
          ttlMs: boardTarget.ttlMs,
          ...((isBuilding || isReady) ? { targets } : {}),
        };
    void ctx.enqueuePresence(() => ctx.report({
      agentId: effectiveAgentId, name: sanitizeDisplayName(args.agentName, 40) ?? ctx.getClientDisplayName?.() ?? effectiveAgentId.slice(0, 40), mergeTargets: true, ...payload,
    })).catch((/** @type {unknown} */ err) => { logMcpStderr('上报画板光标失败', err); });
  }
  return result;
}
