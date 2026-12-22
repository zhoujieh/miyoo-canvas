import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { patch, read, validate, validateDocument, write } from '@miyoo/schema';
import { boardLocalPosition, createSceneModel } from '@miyoo/schema/layout';
import { autoBindSessionGroup, resolveBoardGroupId } from '@miyoo/server/agent-sessions';
import { summarizeIdentities } from '@miyoo/server/identities';
import { loadProjectMocks } from '@miyoo/server/mock-engine';
import { recordLayoutWriteJournal } from '@miyoo/server/layout-guard';
import { DONE_LINGER_TTL_MS, sanitizeDisplayName } from '@miyoo/server/presence';
import { projectIdFor, resolveSafeLocalProfileDir } from '@miyoo/server/project-location';
import { iconNames } from '../../../canvas/src/ui/icon-names.mjs';
import {
  computeAutoPosition,
  computeLayoutAvoidance,
  DEVICE_PRESETS,
  mergeSectionAutoExpand,
  resolveBoardSize,
} from '../layout-helper.mjs';
import {
  agentId,
  boardId,
  boolean,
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

const devicePresetNames = Object.keys(DEVICE_PRESETS).join('/');
const tabIconSummary = iconNames.join(', ');
const contextWhitelist = ['host', 'safeArea', 'clientType', 'version', 'orientation', 'statusBarColor', 'navigation', 'tabBar'];
const safeAreaFields = ['top', 'right', 'bottom', 'left'];
const statusBarColorPattern = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function normalizeContextPatch(existing, patchContext) {
  if (patchContext === null) return null;
  if (!object(patchContext)) throw new Error('工具参数无效：context');
  for (const key of Object.keys(patchContext)) {
    if (!contextWhitelist.includes(key) && !key.startsWith('x-')) {
      throw new Error('context 包含不支持的字段：' + key);
    }
  }
  for (const key of ['host', 'clientType', 'version']) {
    if (Object.hasOwn(patchContext, key) && patchContext[key] !== null && typeof patchContext[key] !== 'string') {
      throw new Error('context.' + key + ' 必须是字符串或 null');
    }
  }
  if (Object.hasOwn(patchContext, 'orientation') && patchContext.orientation !== null &&
      !['portrait', 'landscape'].includes(patchContext.orientation)) {
    throw new Error('context.orientation 必须是 portrait、landscape 或 null');
  }
  if (Object.hasOwn(patchContext, 'navigation') && patchContext.navigation !== null &&
      !['stack', 'single'].includes(patchContext.navigation)) {
    throw new Error('context.navigation 必须是 stack、single 或 null');
  }
  if (Object.hasOwn(patchContext, 'statusBarColor') && patchContext.statusBarColor !== null &&
      (typeof patchContext.statusBarColor !== 'string' || !statusBarColorPattern.test(patchContext.statusBarColor))) {
    throw new Error('context.statusBarColor 必须是 #RGB、#RRGGBB 或 null');
  }
  if (Object.hasOwn(patchContext, 'safeArea') && patchContext.safeArea !== null) {
    if (!object(patchContext.safeArea)) throw new Error('context.safeArea 必须是对象或 null');
    for (const [edge, value] of Object.entries(patchContext.safeArea)) {
      if (!safeAreaFields.includes(edge)) throw new Error('context.safeArea 包含不支持的字段：' + edge);
      if (value !== null && !(Number.isFinite(value) && value >= 0)) {
        throw new Error('context.safeArea.' + edge + ' 必须是非负数或 null');
      }
    }
  }
  if (Object.hasOwn(patchContext, 'tabBar') && patchContext.tabBar !== null) {
    const tabBar = patchContext.tabBar;
    if (!object(tabBar)) throw new Error('context.tabBar 必须是对象或 null');
    for (const key of Object.keys(tabBar)) {
      if (!['items', 'active'].includes(key) && !key.startsWith('x-')) {
        throw new Error('context.tabBar 包含不支持的字段：' + key);
      }
    }
    if (!Array.isArray(tabBar.items) || tabBar.items.length < 2 || tabBar.items.length > 5) {
      throw new Error('context.tabBar.items 必须包含 2 到 5 项');
    }
    if (Object.hasOwn(tabBar, 'active') && typeof tabBar.active !== 'string') {
      throw new Error('context.tabBar.active 必须是字符串');
    }
    for (const [index, entry] of tabBar.items.entries()) {
      if (!object(entry)) throw new Error(`context.tabBar.items[${index}] 必须是对象`);
      for (const key of Object.keys(entry)) {
        if (!['id', 'label', 'icon', 'path'].includes(key) && !key.startsWith('x-')) {
          throw new Error(`context.tabBar.items[${index}] 包含不支持的字段：` + key);
        }
      }
      for (const field of ['id', 'label', 'icon']) {
        if (typeof entry[field] !== 'string' || !entry[field].length) {
          throw new Error(`context.tabBar.items[${index}].${field} 必须是非空字符串`);
        }
      }
      if (Object.hasOwn(entry, 'path') && typeof entry.path !== 'string') {
        throw new Error(`context.tabBar.items[${index}].path 必须是字符串`);
      }
    }
  }
  const next = object(existing) ? { ...existing } : {};
  for (const [key, value] of Object.entries(patchContext)) {
    if (key === 'safeArea') {
      if (value === null) {
        delete next.safeArea;
      } else {
        const merged = object(next.safeArea) ? { ...next.safeArea } : {};
        for (const [edge, edgeVal] of Object.entries(value)) {
          if (edgeVal === null) delete merged[edge];
          else merged[edge] = edgeVal;
        }
        if (Object.keys(merged).length) next.safeArea = merged;
        else delete next.safeArea;
      }
    } else if (value === null) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }
  return Object.keys(next).length ? next : null;
}

function parseHttpUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s\p{Cc}\\]/u.test(value)) return null;
  const parsed = URL.parse(value);
  return parsed && !parsed.username && !parsed.password ? parsed : null;
}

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

async function getState(file, profileOpt, miyooHomeDir) {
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
    id, parent, title: itemTitle, position: Object.hasOwn(layout.data.nodes ?? {}, id) ? layout.data.nodes[id] : null,
  });
  const { groups = [], pages = [], scenes = [], links = [], identities = [] } = canvas.data;
  const identitySummaries = summarizeIdentities(identities, profile?.identities ?? {});
  return {
    groups: groups.map(group => {
      const isSection = group.kind === 'section' || Boolean(group.parent);
      const isNavScene = !isSection && group.nav !== false;
      return {
        ...positionOf(group),
        kind: group.kind,
        nav: group.nav ?? !isSection,
        role: isNavScene ? 'scene' : 'section',
      };
    }),
    pages: pages.map(positionOf),
    boards: scenes.map(board => ({
      ...positionOf(board),
      source: board.source,
      device: board.device,
      ...(board.radius !== undefined && { radius: board.radius }),
      ...(board.context !== undefined && { context: board.context }),
      ...(board.data !== undefined && { data: board.data }),
      'x-agent-status': board['x-agent-status'],
      ...(board['x-preview'] !== undefined && { 'x-preview': board['x-preview'] }),
      ...(board.status !== undefined && { status: board.status }),
    })),
    links: links.map(link => ({
      id: link.id,
      from: link.from,
      to: link.to,
      kind: link.kind ?? 'navigate',
      ...(link.label !== undefined && { label: link.label }),
      ...(link.anchor !== undefined && { anchor: link.anchor }),
    })),
    ...(identitySummaries.length ? { identities: identitySummaries } : {}),
    ...(loadedMocks.summaries.length ? { mocks: loadedMocks.summaries } : {}),
  };
}

function computePinnedUnplacedNodes(canvas, layoutData, devices = {}, excludeIds = null) {
  const scenes = canvas?.scenes ?? [];
  const nodes = layoutData?.nodes ?? {};
  const unplacedScenes = scenes.filter(scene => {
    if (!scene?.id || excludeIds?.has(scene.id)) return false;
    const existing = Object.hasOwn(nodes, scene.id) ? nodes[scene.id] : null;
    return !existing || !Number.isFinite(existing.x) || !Number.isFinite(existing.y);
  });
  if (!unplacedScenes.length) return null;
  const model = createSceneModel(canvas, layoutData ?? { nodes: {} }, devices);
  const pinned = {};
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

async function resolveSafeJournalDir(projectRoot, profileOpt, miyooHomeDir) {
  const rawJournalDir = resolveEffectiveProfileDir(projectRoot, profileOpt, miyooHomeDir);
  try {
    const { profileDir } = await resolveSafeLocalProfileDir(projectRoot, rawJournalDir);
    return profileDir;
  } catch {
    return null;
  }
}

async function pinUnplacedBoardsInLayout({ canvas, layoutFile, profile, journalDir, excludeIds = null }) {
  if (!canvas?.scenes?.length) return false;
  return retryConflict(async () => {
    const { data, etag } = await readLayout(layoutFile);
    const pinned = computePinnedUnplacedNodes(canvas, data, profile?.devices ?? {}, excludeIds);
    if (!pinned) return false;
    const nextLayout = { ...data, nodes: { ...(data.nodes ?? {}), ...pinned } };
    checkDiagnostics(validateDocument('layout', nextLayout));
    const written = await write(layoutFile, nextLayout, { expectedEtag: etag });
    if (journalDir) await recordLayoutWriteJournal(journalDir, written.etag, 'mcp');
    return true;
  });
}

async function upsertBoard(file, args, profileOpt, miyooHomeDir, onBoardWritten = null) {
  const { boardId: id, after, x, y, parentTitle, parentKind, agentId: _agentId, agentName: _agentName, label: _label, preview, identity, mock, context: contextPatch, ...fields } = args;
  const explicitPosition = x !== undefined || y !== undefined;
  const hasAfter = after !== undefined;
  if (hasAfter && explicitPosition) {
    throw new Error('after 与 x/y 不能同时传入，请优先使用语义定位参数 after');
  }
  if (hasAfter && after === id) {
    throw new Error('after 不能指向当前画板自身：' + id);
  }
  const canvasFile = await file('canvas');
  const layoutFile = await file('layout');
  const { profileDir, profile } = await readOptionalProfile(file.projectRoot, profileOpt, miyooHomeDir);
  const journalDir = await resolveSafeJournalDir(file.projectRoot, profileOpt, miyooHomeDir);
  let shouldAutoPlace = false;
  let applyExplicitPosition = false;
  let applyAfter = null;
  let hasAvoidance = false;
  let priorCanvasSnapshot = null;
  let warnings = [];
  let boardPlacedIntoGroup = false;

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
    const existingScene = (priorCanvas.scenes ?? []).find(board => board.id === id);
    const existingPos = Object.hasOwn(currentLayout.data.nodes ?? {}, id) ? currentLayout.data.nodes[id] : null;
    const afterBoard = hasAfter ? (priorCanvas.scenes ?? []).find(board => board.id === after) : null;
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
    let attemptWarnings = [];
    let attemptAvoidance = false;

    const written = await patch(canvasFile, async canvas => {
      checkDiagnostics(validateDocument('canvas', canvas));
      canvas.scenes ??= [];
      if (effectiveFields.parent && (parentTitle !== undefined || parentKind !== undefined)) {
        const hasGroup = (canvas.groups ?? []).some(item => item.id === effectiveFields.parent);
        const hasPage = (canvas.pages ?? []).some(item => item.id === effectiveFields.parent);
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
      const index = canvas.scenes.findIndex(board => board.id === id);
      const baseBoard = canvas.scenes[index] ?? { id, source: { kind: 'placeholder' } };
      const board = { ...baseBoard, ...effectiveFields };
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
      if (fields.source?.kind === 'url' &&
          fields.source.url !== undefined &&
          fields.source.service === undefined &&
          fields.source.path === undefined) {
        const parsedSourceUrl = parseHttpUrl(fields.source.url);
        const matchedService = parsedSourceUrl ? findMatchingProxiedService(profile, parsedSourceUrl.origin) : null;
        if (matchedService) {
          const normalizedPath = `${parsedSourceUrl.pathname}${parsedSourceUrl.search}${parsedSourceUrl.hash}`;
          const extensionFields = Object.fromEntries(
            Object.entries(board.source).filter(([key]) => key.startsWith('x-')),
          );
          board.source = {
            ...extensionFields,
            kind: 'url',
            service: matchedService.id,
            path: normalizedPath,
          };
          normalizedWarning = {
            level: 'warning',
            path: `${scenePath}/source/url`,
            code: 'SOURCE_URL_MATCHES_SERVICE',
            message: `source.url（${parsedSourceUrl.origin}）已命中本机已登记服务「${matchedService.id}」，已自动规整为 { kind: "url", service: "${matchedService.id}", path: "${normalizedPath}" } 走画布代理`,
          };
        }
      }

      if (index < 0) canvas.scenes.push(board);
      else canvas.scenes[index] = board;

      let layoutPreview;
      attemptAvoidance = false;
      if (applyExplicitPosition) {
        const draft = structuredClone(currentLayout.data);
        updatePosition(draft, args);
        const expanded = mergeSectionAutoExpand({
          beforeLayout: currentLayout.data,
          afterCanvas: canvas,
          afterNodes: { [id]: draft.nodes[id] },
          beforeNodes: {},
          devices: profile?.devices ?? {},
        });
        for (const [nodeId, nodeVal] of Object.entries(expanded.after)) {
          if (nodeVal) updatePosition(draft, { boardId: nodeId, ...nodeVal });
        }
        layoutPreview = draft;
      } else if (shouldAutoPlace) {
        const size = resolveBoardSize(board, canvas, profile);
        const autoPos = computeAutoPosition({
          boardId: id,
          parent: board.parent,
          after: applyAfter,
          w: size.w,
          h: size.h,
          canvas,
          layout: currentLayout.data,
          profile,
        });
        const draft = structuredClone(currentLayout.data);
        updatePosition(draft, { boardId: id, ...autoPos });
        const expanded = mergeSectionAutoExpand({
          beforeLayout: currentLayout.data,
          afterCanvas: canvas,
          afterNodes: { [id]: autoPos },
          beforeNodes: {},
          devices: profile?.devices ?? {},
        });
        for (const [nodeId, nodeVal] of Object.entries(expanded.after)) {
          if (nodeVal) updatePosition(draft, { boardId: nodeId, ...nodeVal });
        }
        layoutPreview = draft;
      } else if (shouldRunAvoidance) {
        const avoidance = computeLayoutAvoidance({
          beforeCanvas: priorCanvasSnapshot,
          afterCanvas: canvas,
          layout: currentLayout.data,
          devices: profile?.devices ?? {},
        });
        const expanded = mergeSectionAutoExpand({
          beforeLayout: currentLayout.data,
          afterCanvas: canvas,
          afterNodes: avoidance.after,
          beforeNodes: avoidance.before,
          devices: profile?.devices ?? {},
        });
        if (Object.keys(expanded.after).length) {
          attemptAvoidance = true;
          const draft = structuredClone(currentLayout.data);
          for (const [nodeId, nodeVal] of Object.entries(expanded.after)) {
            if (nodeVal) updatePosition(draft, { boardId: nodeId, ...nodeVal });
          }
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
      checkDiagnostics(diagnostics.filter(item => !item.path.startsWith('/profile.json')));

      const collected = [];
      if (ignorePositionHint) {
        collected.push({
          level: 'warning',
          path: `/layout.json/nodes/${id}`,
          code: 'POSITION_IGNORED',
          message: '画板位置由用户掌控，已忽略对已有画板传入的位置参数（x/y/after）',
        });
      }
      if (normalizedWarning) collected.push(normalizedWarning);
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
      if (board.source?.kind === 'url' && typeof board.source.service === 'string' && Array.isArray(profile?.services)) {
        const svcIndex = profile.services.findIndex(item => item?.id === board.source.service && item.proxy === false);
        if (svcIndex >= 0) {
          const proxyPath = `/profile.json/services/${svcIndex}/proxy`;
          const proxyWarning = diagnostics.find(item => item.level === 'warning' && item.path === proxyPath && item.code === 'DIRECT_LOSES_LAX_COOKIES');
          if (proxyWarning) collected.push(proxyWarning);
        }
      }
      attemptWarnings = collected;
      // 变更 canvas.json 前先将尚未写入 layout.json 的已有画板坐标定桩并记入台账，防止多米诺移位。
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
        if (applyExplicitPosition) {
          const beforeSnapshot = structuredClone(data);
          updatePosition(data, args);
          const expanded = mergeSectionAutoExpand({
            beforeLayout: beforeSnapshot,
            afterCanvas: latestCanvas.data,
            afterNodes: { [id]: data.nodes[id] },
            beforeNodes: {},
            devices: profile?.devices ?? {},
          });
          for (const [nodeId, nodeVal] of Object.entries(expanded.after)) {
            if (nodeVal) updatePosition(data, { boardId: nodeId, ...nodeVal });
          }
        } else if (shouldAutoPlace) {
          const beforeSnapshot = structuredClone(data);
          const board = latestCanvas.data.scenes.find(item => item.id === id);
          const size = resolveBoardSize(board, latestCanvas.data, profile);
          const autoPos = computeAutoPosition({
            boardId: id,
            parent: board.parent,
            after: applyAfter,
            w: size.w,
            h: size.h,
            canvas: latestCanvas.data,
            layout: data,
            profile,
          });
          updatePosition(data, { boardId: id, ...autoPos });
          const expanded = mergeSectionAutoExpand({
            beforeLayout: beforeSnapshot,
            afterCanvas: latestCanvas.data,
            afterNodes: { [id]: autoPos },
            beforeNodes: {},
            devices: profile?.devices ?? {},
          });
          for (const [nodeId, nodeVal] of Object.entries(expanded.after)) {
            if (nodeVal) updatePosition(data, { boardId: nodeId, ...nodeVal });
          }
        } else if (hasAvoidance) {
          const beforeSnapshot = structuredClone(data);
          const avoidance = computeLayoutAvoidance({
            beforeCanvas: priorCanvasSnapshot,
            afterCanvas: latestCanvas.data,
            layout: data,
            devices: profile?.devices ?? {},
          });
          const expanded = mergeSectionAutoExpand({
            beforeLayout: beforeSnapshot,
            afterCanvas: latestCanvas.data,
            afterNodes: avoidance.after,
            beforeNodes: avoidance.before,
            devices: profile?.devices ?? {},
          });
          for (const [nodeId, nodeVal] of Object.entries(expanded.after)) {
            if (nodeVal) updatePosition(data, { boardId: nodeId, ...nodeVal });
          }
        }
        const written = await write(layoutFile, data, { expectedEtag: etag });
        if (journalDir) await recordLayoutWriteJournal(journalDir, written.etag, 'mcp');
        return written;
      });
    } catch (error) {
      throw new Error('画板已写入，布局写入失败。可重试同一调用。' + error.message);
    }
  }
  onBoardWritten?.(result.data, file.projectRoot, { placedIntoGroup: boardPlacedIntoGroup });
  return {
    board: result.data.scenes.find(board => board.id === id),
    ...(layout && { position: layout.data.nodes[id] }),
    ...(warnings.length && { warnings }),
  };
}

async function removeTarget(file, args, profileOpt, miyooHomeDir) {
  const { id, targetType, cascade = false } = args;
  const canvasFile = await file('canvas');
  const layoutFile = await file('layout');
  const { profile } = await readOptionalProfile(file.projectRoot, profileOpt, miyooHomeDir);
  const journalDir = await resolveSafeJournalDir(file.projectRoot, profileOpt, miyooHomeDir);
  const typeMap = { board: 'scenes', link: 'links', group: 'groups', page: 'pages' };
  const expectedCollection = targetType ? typeMap[targetType] : null;
  let removedKind;
  let removedNodeIds = new Set();

  await retryConflict(async () => {
    const { data: priorCanvas, etag } = await read(canvasFile);
    removedNodeIds = new Set();
    return patch(canvasFile, async canvas => {
      checkDiagnostics(validateDocument('canvas', canvas));
      const collections = expectedCollection ? [expectedCollection] : ['scenes', 'links', 'pages', 'groups'];
      removedKind = collections.find(col => (canvas[col] ?? []).some(item => item.id === id));
      if (!removedKind) {
        throw new Error('找不到要删除的目标：' + id);
      }
      if (removedKind === 'groups' && cascade !== true) {
        throw new Error('删除分组需显式传入 cascade: true 确认，默认拒绝');
      }
      if (removedKind === 'links') {
        canvas.links = (canvas.links ?? []).filter(item => item.id !== id);
      } else if (removedKind === 'scenes') {
        removedNodeIds.add(id);
        canvas.scenes = (canvas.scenes ?? []).filter(item => item.id !== id);
        canvas.links = (canvas.links ?? []).filter(item => item.from !== id && item.to !== id);
      } else {
        // group 或 page：检查子节点。
        const childPages = (canvas.pages ?? []).filter(item => item.parent === id);
        const childScenes = (canvas.scenes ?? []).filter(item => item.parent === id);
        if (removedKind === 'pages' && (childPages.length || childScenes.length) && cascade !== true) {
          throw new Error('该页面下存在子节点，删除需显式传入 cascade: true 确认');
        }
        removedNodeIds.add(id);
        let added = true;
        while (added) {
          added = false;
          for (const item of [...(canvas.pages ?? []), ...(canvas.scenes ?? [])]) {
            if (removedNodeIds.has(item.parent) && !removedNodeIds.has(item.id)) {
              removedNodeIds.add(item.id);
              added = true;
            }
          }
        }
        canvas.groups = (canvas.groups ?? []).filter(item => !removedNodeIds.has(item.id));
        canvas.pages = (canvas.pages ?? []).filter(item => !removedNodeIds.has(item.id));
        canvas.scenes = (canvas.scenes ?? []).filter(item => !removedNodeIds.has(item.id));
        canvas.links = (canvas.links ?? []).filter(item => !removedNodeIds.has(item.from) && !removedNodeIds.has(item.to));
      }
      checkDiagnostics(await validate({ canvas }, { descDir: path.dirname(canvasFile), realpath }));
      // 变更 canvas.json 前先将幸存的未落盘已有画板按删前真实坐标定桩并记入台账。
      await pinUnplacedBoardsInLayout({
        canvas: priorCanvas,
        layoutFile,
        profile,
        journalDir,
        excludeIds: removedNodeIds,
      });
    }, { expectedEtag: etag });
  });

  if (removedNodeIds.size) {
    await retryConflict(async () => {
      const entry = await lstat(layoutFile).catch(() => null);
      if (!entry) return;
      const { data, etag } = await read(layoutFile);
      let changed = false;
      if (data.nodes) {
        for (const nodeId of removedNodeIds) {
          if (Object.hasOwn(data.nodes, nodeId)) {
            delete data.nodes[nodeId];
            changed = true;
          }
        }
      }
      if (data.view?.focus && removedNodeIds.has(data.view.focus)) {
        delete data.view.focus;
        changed = true;
      }
      if (changed) {
        checkDiagnostics(validateDocument('layout', data));
        const written = await write(layoutFile, data, { expectedEtag: etag });
        if (journalDir) await recordLayoutWriteJournal(journalDir, written.etag, 'mcp');
      }
    });
  }

  return { removed: { id, type: removedKind, removedIds: [...removedNodeIds] } };
}

export const boardTools = [
  tool('miyoo_get_state', '读取画板项目的分组（明确区分 role="scene" 的顶层左侧导航场景与 role="section" 的子分组）、页面、画板、连线及父节点内的布局坐标。'),
  tool('miyoo_upsert_board', '按 ID 新增或增量更新一块画板。放画板前请先调用 miyoo_get_state 查看现有左侧导航场景（role="scene"），默认自动选择语义最匹配的已有场景作为 parent；若无匹配场景或场景列表为空，请传入新 parent 与 parentTitle 自动先新建顶层场景（nav: true）再放入该画板，不要默认裸丢到未分组画布。新画板省略 source 时使用占位源；不推荐传绝对坐标 x/y，优先省略坐标由容器自动落位，或传语义相对定位参数 after（紧跟指定画板右侧）。已有画板坐标由用户掌控，同父容器更新时传入位置参数会被忽略并返回 warning；严禁直接编辑 canvas/layout.json 或先删再建已有画板。', {
    boardId,
    title,
    parent: { ...boardId, description: '推荐。目标顶层左侧导航场景（role="scene"）、子分组 Section（role="section"）或页面 ID。新建画板前先查看现有左侧场景，默认选择语义最匹配的已有场景；若无匹配或场景为空，搭配 parentTitle 自动新建顶层场景（nav: true）后再放入；省略 parent 且传入 after 时自动继承参考画板所属父容器。' },
    parentTitle: { ...title, description: '当没有匹配的现有左侧场景且 parent 不存在时，用于自动新建顶层导航场景（nav: true）的标题。' },
    parentKind: enumeration('flow', 'state', 'free'),
    after: { ...boardId, description: '语义相对定位（推荐）：将新画板紧跟指定同容器参考画板右侧落位（有遮挡时向下避让）；与 x/y 互斥，仅对新画板或更换 parent 时生效。' },
    source: {
      type: 'object',
      maxDepth: 4,
      maxProperties: 16,
      maxItems: 16,
      maxBytes: 4096,
      maxStringLength: 1024,
      description: '画板源，例如 {kind:"url",service:"web",path:"/"} 或 {kind:"placeholder"}。',
    },
    device: {
      anyOf: [
        { type: 'string', minLength: 1, maxLength: 40 },
        { type: 'object', maxDepth: 1, maxProperties: 4, maxBytes: 256, maxStringLength: 40 },
      ],
      description: `设备预设名（${devicePresetNames}）或 {w,h,radius?}。`,
    },
    radius: {
      anyOf: [{ type: 'number', minimum: 0, maximum: 512 }, { type: 'null' }],
      description: '画板圆角（px，传 0 呈现直角；传 null 恢复默认设备圆角）。',
    },
    context: {
      anyOf: [
        {
          type: 'object',
          additionalProperties: true,
          maxDepth: 5,
          maxProperties: 16,
          maxItems: 16,
          maxBytes: 8192,
          maxStringLength: 1024,
        },
        { type: 'null' },
      ],
      description: `设备宿主上下文（支持 orientation、host、statusBarColor、navigation、tabBar、safeArea、clientType、version 与 x-* 扩展键；传 null 清除 context 或移除内部单键；tabBar.items[].icon 可用键名：${tabIconSummary}）。`,
    },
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
  tool('miyoo_remove', '删除画板、连线、页面或分组。删除分组必须传 cascade: true 显式确认。', {
    id: boardId,
    targetType: enumeration('board', 'link', 'group', 'page'),
    cascade: boolean,
  }, ['id']),
];

/** Dispatch board-related MCP tools (`miyoo_get_state`, `miyoo_upsert_board`, `miyoo_remove`). */
export async function handleBoardTool(toolName, args, ctx) {
  if (toolName === 'miyoo_get_state') {
    await ctx.waitForPendingWrite();
    return getState(await projectFiles(ctx.project), ctx.profile, ctx.miyooHomeDir);
  }
  let writtenCanvas = null;
  let writtenProjectRoot = null;
  let placedIntoGroup = false;
  const result = await ctx.runSerializedWrite(async () => {
    const file = await projectFiles(ctx.project);
    if (toolName === 'miyoo_upsert_board') {
      return upsertBoard(file, args, ctx.profile, ctx.miyooHomeDir, (canvasDoc, rootDir, meta) => {
        writtenCanvas = canvasDoc;
        writtenProjectRoot = rootDir;
        placedIntoGroup = Boolean(meta?.placedIntoGroup);
      });
    }
    if (toolName === 'miyoo_remove') return removeTarget(file, args, ctx.profile, ctx.miyooHomeDir);
    throw new Error('未知工具：' + toolName);
  });
  if (toolName === 'miyoo_upsert_board' && placedIntoGroup && writtenCanvas && writtenProjectRoot && ctx.trustedCaller?.sessionId) {
    const resolvedGroupId = resolveBoardGroupId(writtenCanvas, args.boardId);
    if (resolvedGroupId) {
      const profileDir = resolveEffectiveProfileDir(writtenProjectRoot, ctx.profile, ctx.miyooHomeDir);
      await autoBindSessionGroup({
        projectDir: writtenProjectRoot,
        profileDir,
        projectId: projectIdFor(writtenProjectRoot),
        sessionId: ctx.trustedCaller.sessionId,
        agentId: ctx.registeredAgentId ?? null,
        groupId: resolvedGroupId,
        origin: 'mcp',
        provider: ctx.getClientType?.() ?? null,
        label: sanitizeDisplayName(args.agentName, 40) ?? ctx.getClientDisplayName?.() ?? null,
      }).catch(() => {});
    }
  }
  const effectiveAgentId = ctx.registeredAgentId ?? (toolName === 'miyoo_upsert_board' ? args.agentId : null);
  const removedIds = toolName === 'miyoo_remove' && Array.isArray(result?.removed?.removedIds) ? result.removed.removedIds.slice(0, 200) : [];
  if (effectiveAgentId && (toolName === 'miyoo_upsert_board' || removedIds.length > 0)) {
    const isReady = args['x-agent-status'] === 'ready';
    const payload = toolName === 'miyoo_remove'
      ? { action: 'editing', removeBoardIds: removedIds }
      : { label: args.label, boardId: args.boardId, action: args['x-agent-status'] === 'building' ? 'generating' : (isReady ? 'done' : 'editing'), ttlMs: isReady ? DONE_LINGER_TTL_MS : 30_000 };
    void ctx.enqueuePresence(() => ctx.report({
      agentId: effectiveAgentId, name: sanitizeDisplayName(args.agentName, 40) ?? ctx.getClientDisplayName?.() ?? effectiveAgentId.slice(0, 40), mergeTargets: true, ...payload,
    })).catch(() => {});
  }
  return result;
}
