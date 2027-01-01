// @ts-check
import { SERVICE_ID_PATTERN } from './board-subdomain.mjs';
import { mergeBoardContextPatch, normalizeBoardSourceWithServices } from './canvas-context-ops.mjs';
import {
  BOARD_HEADING_HEIGHT,
  boardLocalPosition,
  computeAutoPosition as sharedComputeAutoPosition,
  computeLayoutAvoidance,
  createSceneModel,
  mergeSectionAutoExpand,
  resolveBoardSize,
  STANDARD_COL_GAP,
  STANDARD_ROW_GAP,
} from './layout/index.mjs';
import { isProxiedServiceSource } from './surface-model.mjs';
import { validateUiNodeTree } from './ui-node-tree.mjs';

const LINK_KINDS = new Set(['navigate', 'state', 'data', 'event']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const ELEMENT_ID_RE = /^[a-z][a-z0-9_-]{1,63}$/;
const MAX_ELEMENT_TEXT_LEN = 20000;
const REMOVE_TARGET_MAP = /** @type {Readonly<Record<string, string>>} */ (
  Object.freeze({ board: 'scenes', link: 'links', group: 'groups', page: 'pages', element: 'elements' })
);

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
export function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {string} message
 * @param {number} [status]
 * @param {string} [code]
 */
export function mutationError(message, status = 400, code = 'BAD_REQUEST') {
  return Object.assign(new Error(message), { status, code });
}

/**
 * @param {any} a
 * @param {any} b
 * @returns {boolean}
 */
export function deepEqualJson(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!deepEqualJson(a[i], b[i])) return false;
    return true;
  }
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  for (const key of keysA) if (!Object.hasOwn(b, key) || !deepEqualJson(a[key], b[key])) return false;
  return true;
}

/** @param {unknown} value */
function parseHttpUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s\p{Cc}\\]/u.test(value)) return null;
  const parsed = URL.parse(value);
  return parsed && !parsed.username && !parsed.password ? parsed : null;
}

/** @param {Record<string, any>} options */
export function computeStandardAutoPosition(options) {
  return /** @type {any} */ (sharedComputeAutoPosition)({
    colGap: STANDARD_COL_GAP, rowGap: STANDARD_ROW_GAP, headingHeight: BOARD_HEADING_HEIGHT, ...options,
  });
}

/** @param {any} layoutData @param {string} id @param {Record<string, any>} patchPos */
export function setLayoutNodePosition(layoutData, id, patchPos) {
  layoutData.nodes ??= {};
  const prev = Object.hasOwn(layoutData.nodes, id) && isPlainRecord(layoutData.nodes[id]) ? layoutData.nodes[id] : { x: 0, y: 0 };
  /** @type {Record<string, any>} */ const next = { ...prev };
  for (const key of ['x', 'y', 'w', 'h']) if (patchPos[key] !== undefined) next[key] = patchPos[key];
  layoutData.nodes[id] = next;
}

/** @param {{ draftLayout: any, beforeLayout: any, canvas: any, afterNodes: Record<string, any>, beforeNodes?: Record<string, any>, devices?: Record<string, any> }} params */
export function expandDraftSections({ draftLayout, beforeLayout, canvas, afterNodes, beforeNodes = {}, devices = {} }) {
  const expanded = mergeSectionAutoExpand({ beforeLayout, afterCanvas: canvas, afterNodes, beforeNodes, devices });
  for (const [nodeId, nodeVal] of Object.entries(expanded.after)) {
    if (nodeVal) setLayoutNodePosition(draftLayout, nodeId, nodeVal);
  }
  return expanded;
}

/** @param {any} source @param {string} id */
export function validateBoardUiTree(source, id) {
  if (!isPlainRecord(source) || source.uiTree === undefined || source.uiTree === null) return;
  const surfaceKind = source.kind === 'miniapp' ? 'miniapp' : (source.kind === 'native-app' ? 'native-app' : 'web');
  const check = validateUiNodeTree(source.uiTree, { surfaceKind });
  if (!check.valid) {
    const detail = check.errors.map(err => `${err.path || '/'} ${err.message}`).join('；');
    throw mutationError(`画板「${id}」的 uiTree 校验失败：${detail}`, 400, 'INVALID_UI_TREE');
  }
}

/** @param {Record<string, any>} canvas @param {string} from @param {string} to */
export function generateCanvasLinkId(canvas, from, to) {
  const used = new Set([
    ...(canvas.groups ?? []).map((/** @type {any} */ x) => x?.id),
    ...(canvas.pages ?? []).map((/** @type {any} */ x) => x?.id),
    ...(canvas.scenes ?? []).map((/** @type {any} */ x) => x?.id),
    ...(canvas.links ?? []).map((/** @type {any} */ x) => x?.id),
  ]);
  const base = (`link-${from}-${to}`).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 56).replace(/-+$/, '');
  if (!used.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`.slice(0, 64);
    if (!used.has(candidate)) return candidate;
  }
  throw mutationError('无法生成唯一连线 ID', 400);
}

/** @param {any} canvas @param {any} layoutData @param {Record<string, any>} [devices] @param {Set<string> | null} [excludeIds] */
export function computePinnedUnplacedNodes(canvas, layoutData, devices = {}, excludeIds = null) {
  const scenes = canvas?.scenes ?? [];
  const nodes = layoutData?.nodes ?? {};
  const unplaced = scenes.filter((/** @type {any} */ scene) => {
    if (!scene?.id || excludeIds?.has(scene.id)) return false;
    const existing = Object.hasOwn(nodes, scene.id) ? nodes[scene.id] : null;
    return !existing || !Number.isFinite(existing.x) || !Number.isFinite(existing.y);
  });
  if (!unplaced.length) return null;
  const model = createSceneModel(canvas, layoutData ?? { nodes: {} }, devices);
  /** @type {Record<string, any>} */ const pinned = {};
  for (const scene of unplaced) {
    const board = model.boards.get(scene.id);
    if (!board) continue;
    const local = boardLocalPosition(model, board, board);
    if (!Number.isFinite(local.x) || !Number.isFinite(local.y)) continue;
    const prev = Object.hasOwn(nodes, scene.id) && isPlainRecord(nodes[scene.id]) ? nodes[scene.id] : {};
    pinned[scene.id] = { ...prev, x: Math.round(local.x), y: Math.round(local.y) };
  }
  return Object.keys(pinned).length ? pinned : null;
}

/** @param {any} profile */
export function hasProxiedWebService(profile) {
  if (!profile || !Array.isArray(profile.services)) return false;
  return profile.services.some((/** @type {any} */ s) => s && s.proxy !== false && s.upstreamType !== 'static');
}

/** @param {any} board @param {any} profile @param {string} scenePath */
export function createWebProjectImageBoardWarning(board, profile, scenePath) {
  if (!isPlainRecord(board) || board.source?.kind !== 'image') return null;
  if (!hasProxiedWebService(profile)) return null;
  if (board.status === 'draft' || board.context?.['x-image-role'] === 'design-ref') return null;
  return {
    level: 'warning',
    path: `${scenePath}/source/kind`,
    code: 'WEB_PROJECT_IMAGE_BOARD',
    message: '当前项目已绑定启用代理的 Web 服务，不建议用 kind: "image" 静态截图冒充真实页面；请优先使用真实 URL 路由（接口态走 miyoo_upsert_mock，前端弹窗态走开发态 Query 直达）。若确为设计参考稿，可设置 status: "draft" 或 context["x-image-role"]: "design-ref" 免除提醒。',
  };
}

/** @param {{ board: any, scenePath: string, diagnostics: any[], profile?: any }} params */
export function collectBoardDiagnosticWarnings({ board, scenePath, diagnostics, profile }) {
  /** @type {any[]} */ const collected = [];
  for (const item of diagnostics ?? []) {
    if (item?.level !== 'warning') continue;
    if (item.path !== scenePath && !String(item.path ?? '').startsWith(scenePath + '/')) continue;
    if (item.code === 'SOURCE_DIRECT_URL') {
      const parsedDirect = parseHttpUrl(board?.source?.url);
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
  if (isProxiedServiceSource(board?.source) && Array.isArray(profile?.services)) {
    const svcIndex = profile.services.findIndex((/** @type {any} */ item) => item?.id === board.source.service && item.proxy === false);
    if (svcIndex >= 0) {
      const proxyPath = `/profile.json/services/${svcIndex}/proxy`;
      const proxyWarning = (diagnostics ?? []).find(
        (/** @type {any} */ item) => item?.level === 'warning' && item.path === proxyPath && item.code === 'DIRECT_LOSES_LAX_COOKIES',
      );
      if (proxyWarning) collected.push(proxyWarning);
    }
  }
  return collected;
}

/** @param {{ board: any, base: any, fields: any, contextPatch: any, preview: any, identity: any, mock: any, ownerAgentId: string | null, rawAgentId: any, strictSingleBoard: boolean }} params */
function applyBoardFieldMutations({ board, base, fields, contextPatch, preview, identity, mock, ownerAgentId, rawAgentId, strictSingleBoard }) {
  if (fields.radius === null) delete board.radius;
  if (contextPatch !== undefined) {
    let mergedContext;
    try { mergedContext = mergeBoardContextPatch(base.context, contextPatch); }
    catch (err) { throw mutationError(err instanceof Error ? err.message : String(err), 400); }
    if (mergedContext === undefined) delete board.context;
    else board.context = mergedContext;
  }
  if (preview === null) {
    delete board['x-preview'];
  } else if (preview !== undefined) {
    if (typeof preview !== 'string' || preview.length < 2 || preview.length > 30 || !SERVICE_ID_PATTERN.test(preview)) {
      throw mutationError('工具参数无效：preview（须为 2..30 位小写字母、数字和单连字符且不能以 xn- 开头）', 400);
    }
    board['x-preview'] = preview;
  }
  if (identity !== undefined || mock !== undefined) {
    const nextData = isPlainRecord(board.data) ? { ...board.data } : {};
    if (identity === null) delete nextData.identity; else if (identity !== undefined) nextData.identity = identity;
    if (mock === null) delete nextData.mock; else if (mock !== undefined) nextData.mock = mock;
    if (Object.keys(nextData).length) board.data = nextData; else delete board.data;
  }
  const isLive = ['url', 'miniapp', 'native-app', 'frame'].includes(fields.source?.kind);
  if ((base['x-agent-status'] === 'building' || base['x-agent-status'] === 'interrupted')
      && fields['x-agent-status'] === undefined && isLive) {
    board['x-agent-status'] = 'ready';
  }
  if (board['x-agent-status'] === 'ready' || (strictSingleBoard && isLive && fields['x-agent-status'] !== 'building')) {
    delete board['x-agent-interrupted'];
    delete board['x-agent-owner'];
  } else if (board['x-agent-status'] === 'building') {
    delete board['x-agent-interrupted'];
    const effectiveOwner = ownerAgentId ?? rawAgentId ?? null;
    if (effectiveOwner && !board['x-agent-owner']) board['x-agent-owner'] = effectiveOwner;
  }
}

/** @param {{ draftCanvas: any, draftLayout: any, args: Record<string, any>, options?: { profile?: any, devices?: Record<string, any>, ownerAgentId?: string | null, strictSingleBoard?: boolean } }} params */
export function applyUpsertBoardToDraft({ draftCanvas, draftLayout, args, options = {} }) {
  const { profile, devices = profile?.devices ?? {}, ownerAgentId = null, strictSingleBoard = false } = options;
  const id = args.boardId;
  if (typeof id !== 'string' || !id.trim()) throw mutationError('board 缺少 boardId', 400);
  const {
    boardId: _b, after, x, y, parentTitle, parentKind, agentId: rawAgentId, agentName: _an, label: _lbl,
    preview, identity, mock, context: contextPatch, ...fields
  } = args;
  const hasExplicit = x !== undefined || y !== undefined;
  const hasAfter = after !== undefined;
  if (hasAfter && hasExplicit) throw mutationError('after 与 x/y 不能同时传入，请优先使用语义定位参数 after', 400);
  if (hasAfter && after === id) throw mutationError('after 不能指向当前画板自身：' + id, 400);
  if (fields.source !== undefined) validateBoardUiTree(fields.source, id);

  draftCanvas.groups ??= []; draftCanvas.pages ??= []; draftCanvas.scenes ??= []; draftLayout.nodes ??= {};
  const idx = draftCanvas.scenes.findIndex((/** @type {any} */ b) => b.id === id);
  const existing = idx >= 0 ? draftCanvas.scenes[idx] : null;
  const wasBuilding = existing?.['x-agent-status'] === 'building';
  const afterBoard = hasAfter ? draftCanvas.scenes.find((/** @type {any} */ b) => b.id === after) : null;
  if (hasAfter && !afterBoard) throw mutationError('after 指定的参考画板不存在：' + after, 400);

  const eff = { ...fields };
  if (hasAfter && !existing && eff.parent === undefined && afterBoard?.parent !== undefined) eff.parent = afterBoard.parent;
  const parentChanged = eff.parent !== undefined && eff.parent !== existing?.parent;
  const targetParent = eff.parent !== undefined ? eff.parent : existing?.parent;
  let placedIntoGroup = !existing || parentChanged;
  const ignorePositionHint = Boolean(existing && !parentChanged && (hasExplicit || hasAfter));
  const applyExplicit = hasExplicit && !ignorePositionHint;
  const applyAfter = hasAfter && !ignorePositionHint ? after : null;
  if (strictSingleBoard && applyAfter && (targetParent ?? undefined) !== (afterBoard?.parent ?? undefined)) {
    throw mutationError(`after 指定的参考画板「${after}」与目标画板不在同一父容器内`, 400);
  }

  /** @type {string[]} */ const createdSectionIds = [];
  if (eff.parent && (parentTitle !== undefined || parentKind !== undefined)) {
    const hasParent = draftCanvas.groups.some((/** @type {any} */ g) => g.id === eff.parent)
      || draftCanvas.pages.some((/** @type {any} */ p) => p.id === eff.parent);
    if (!hasParent) {
      const resolvedKind = parentKind ?? 'free';
      draftCanvas.groups.push({ id: eff.parent, title: parentTitle ?? eff.parent, kind: resolvedKind, ...(resolvedKind !== 'section' ? { nav: true } : {}) });
      createdSectionIds.push(eff.parent);
      placedIntoGroup = true;
    }
  }

  const existingPos = Object.hasOwn(draftLayout.nodes, id) ? draftLayout.nodes[id] : null;
  const shouldAutoPlace = !applyExplicit && (!existingPos || parentChanged || Boolean(applyAfter));
  const shouldRunAvoidance = Boolean(strictSingleBoard && existing && !parentChanged && !shouldAutoPlace && !applyExplicit);
  const beforeCanvasSnapshot = shouldRunAvoidance ? structuredClone(draftCanvas) : null;

  const base = existing ?? { id, source: { kind: 'placeholder' } };
  const board = { ...base, ...eff };
  applyBoardFieldMutations({ board, base, fields: eff, contextPatch, preview, identity, mock, ownerAgentId, rawAgentId, strictSingleBoard });

  const targetIndex = idx < 0 ? draftCanvas.scenes.length : idx;
  const scenePath = `/canvas.json/scenes/${targetIndex}`;
  /** @type {any[]} */ const warnings = [];
  if (fields.source !== undefined && isPlainRecord(fields.source) && fields.source.url !== undefined) {
    const parsedUrl = parseHttpUrl(fields.source.url);
    const normalizedSource = normalizeBoardSourceWithServices(board.source, profile?.services);
    if (normalizedSource !== board.source && isPlainRecord(normalizedSource) && typeof normalizedSource.service === 'string') {
      board.source = normalizedSource;
      warnings.push({
        level: 'warning', path: `${scenePath}/source/url`, code: 'SOURCE_URL_MATCHES_SERVICE',
        message: `source.url（${parsedUrl?.origin ?? ''}）已命中本机已登记服务「${normalizedSource.service}」，已自动规整为 { kind: "${fields.source.kind ?? 'url'}", service: "${normalizedSource.service}", path: "${normalizedSource.path}" } 走画布代理`,
      });
    }
  }
  if (idx < 0) draftCanvas.scenes.push(board); else draftCanvas.scenes[idx] = board;

  if (ignorePositionHint) {
    warnings.push({
      level: 'warning', path: `/layout.json/nodes/${id}`, code: 'POSITION_IGNORED',
      message: strictSingleBoard ? '画板位置由用户掌控，已忽略对已有画板传入的位置参数（x/y/after）' : '画板位置由用户掌控，已忽略对已有画板传入的位置参数',
    });
  }
  const imageWarn = createWebProjectImageBoardWarning(board, profile, scenePath);
  if (imageWarn) warnings.push(imageWarn);

  let layoutMutated = false;
  /** @type {Record<string, any> | null} */ let layoutOp = null;
  if (applyExplicit) {
    const beforeLayout = structuredClone(draftLayout);
    setLayoutNodePosition(draftLayout, id, { x, y });
    expandDraftSections({ draftLayout, beforeLayout, canvas: draftCanvas, afterNodes: { [id]: draftLayout.nodes[id] }, devices });
    layoutMutated = true;
    layoutOp = { kind: 'place_board', boardId: id, mode: 'explicit', x, y };
  } else if (shouldAutoPlace) {
    const beforeLayout = structuredClone(draftLayout);
    const size = resolveBoardSize(board, draftCanvas, profile);
    const autoPos = computeStandardAutoPosition({ boardId: id, parent: board.parent, after: applyAfter, w: size.w, h: size.h, canvas: draftCanvas, layout: draftLayout, profile });
    setLayoutNodePosition(draftLayout, id, autoPos);
    expandDraftSections({ draftLayout, beforeLayout, canvas: draftCanvas, afterNodes: { [id]: autoPos }, devices });
    layoutMutated = true;
    layoutOp = { kind: 'place_board', boardId: id, mode: 'auto', after: applyAfter };
  } else if (shouldRunAvoidance && beforeCanvasSnapshot) {
    const beforeLayout = structuredClone(draftLayout);
    const avoidance = computeLayoutAvoidance({ beforeCanvas: beforeCanvasSnapshot, afterCanvas: draftCanvas, layout: draftLayout, devices });
    const expanded = expandDraftSections({ draftLayout, beforeLayout, canvas: draftCanvas, afterNodes: avoidance.after, beforeNodes: avoidance.before, devices });
    if (Object.keys(expanded.after).length) {
      layoutMutated = true;
      layoutOp = { kind: 'place_board', boardId: id, mode: 'avoidance', beforeCanvasSnapshot };
    }
  }

  return {
    board, boardId: id, scenePath, position: Object.hasOwn(draftLayout.nodes, id) ? draftLayout.nodes[id] : null,
    layoutMutated, layoutOp, warnings, createdSectionIds, placedIntoGroup, wasBuilding,
    transitionedToReady: Boolean(wasBuilding && board['x-agent-status'] === 'ready' && args['x-agent-status'] !== 'building'),
  };
}

/** @param {{ draftCanvas: any, args: Record<string, any> }} params */
export function applyUpsertLinkToDraft({ draftCanvas, args }) {
  const { linkId, from, to, kind, label: linkLabel, anchor } = args;
  if (typeof from !== 'string' || typeof to !== 'string' || !from || !to) throw mutationError('link 缺少必填字段 from / to', 400);
  if (kind !== undefined && !LINK_KINDS.has(kind)) throw mutationError(`不支持的连线类型：${kind}`, 400);
  if (isPlainRecord(anchor) && (
    !Object.keys(anchor).length
    || ['selector', 'text', 'route'].some(key => anchor[key] !== undefined && (typeof anchor[key] !== 'string' || !anchor[key].trim()))
  )) {
    throw mutationError('工具参数无效：anchor', 400);
  }
  draftCanvas.links ??= [];
  let idx = linkId ? draftCanvas.links.findIndex((/** @type {any} */ item) => item.id === linkId) : -1;
  if (idx < 0 && !linkId) {
    idx = draftCanvas.links.findIndex((/** @type {any} */ item) => item.from === from && item.to === to && (item.kind ?? 'navigate') === (kind ?? 'navigate'));
  }
  const targetId = linkId ?? (idx >= 0 ? draftCanvas.links[idx].id : generateCanvasLinkId(draftCanvas, from, to));
  const prior = idx >= 0 ? draftCanvas.links[idx] : { id: targetId, kind: 'navigate' };
  const next = { ...prior, from, to, ...(kind !== undefined ? { kind } : {}), ...(linkLabel !== undefined ? { label: linkLabel } : {}) };
  if (anchor === null) delete next.anchor;
  else if (isPlainRecord(anchor)) next.anchor = { ...(isPlainRecord(prior.anchor) ? prior.anchor : {}), ...anchor, ...(anchor.point ? { point: { ...anchor.point } } : {}) };
  if (idx < 0) draftCanvas.links.push(next); else draftCanvas.links[idx] = next;
  return { linkId: targetId, link: next };
}

/** @param {{ draftCanvas: any, draftLayout: any, args: Record<string, any> }} params */
export function applyCascadeRemoveToDraft({ draftCanvas, draftLayout, args }) {
  const { id, targetType, cascade = false } = args ?? {};
  if (typeof id !== 'string' || !id) throw mutationError('remove 缺少 id', 400);
  if (targetType !== undefined && !Object.hasOwn(REMOVE_TARGET_MAP, targetType)) throw mutationError(`不支持的删除目标类型：${String(targetType)}`, 400);
  draftCanvas.groups ??= []; draftCanvas.pages ??= []; draftCanvas.scenes ??= []; draftCanvas.links ??= []; draftCanvas.elements ??= []; draftLayout.nodes ??= {};

  const collections = targetType ? [REMOVE_TARGET_MAP[targetType]] : ['scenes', 'links', 'elements', 'pages', 'groups'];
  const removedKind = collections.find(col => draftCanvas[col].some((/** @type {any} */ item) => item?.id === id));
  if (!removedKind) throw mutationError(`找不到要删除的目标：${id}`, 404, 'NOT_FOUND');
  if (removedKind === 'groups' && cascade !== true) throw mutationError('删除分组需显式传入 cascade: true 确认，默认拒绝', 400);
  if (removedKind === 'links') {
    draftCanvas.links = draftCanvas.links.filter((/** @type {any} */ l) => l?.id !== id);
    return { removedKind, removedNodeIds: new Set(), removedBoardIds: [], removedSectionIds: [], removedLinkIds: [id], removedElementIds: [], layoutMutated: false };
  }
  if (removedKind === 'elements') {
    draftCanvas.elements = (/** @type {Array<{ id?: string }>} */ (draftCanvas.elements)).filter(el => el?.id !== id);
    let layoutMutated = false;
    if (Object.hasOwn(draftLayout.nodes, id)) { delete draftLayout.nodes[id]; layoutMutated = true; }
    return { removedKind, removedNodeIds: new Set([id]), removedBoardIds: [], removedSectionIds: [], removedLinkIds: [], removedElementIds: [id], layoutMutated };
  }
  if (removedKind === 'pages') {
    const hasChildren = [...draftCanvas.groups, ...draftCanvas.pages, ...draftCanvas.scenes].some((/** @type {any} */ item) => item?.parent === id)
      || draftCanvas.elements.some((/** @type {{ scene?: string, parent?: string }} */ el) => (el?.scene ?? el?.parent) === id);
    if (hasChildren && cascade !== true) throw mutationError('该页面下存在子节点，删除需显式传入 cascade: true 确认', 400);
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
  const removedSectionIds = draftCanvas.groups.filter((/** @type {any} */ g) => removedNodeIds.has(g?.id)).map((/** @type {any} */ g) => g.id);
  const removedBoardIds = draftCanvas.scenes.filter((/** @type {any} */ s) => removedNodeIds.has(s?.id)).map((/** @type {any} */ s) => s.id);
  const removedElementIds = draftCanvas.elements
    .filter((/** @type {{ id?: string, scene?: string, parent?: string }} */ el) => {
      const owner = el?.scene ?? el?.parent;
      return Boolean(owner && removedNodeIds.has(owner));
    })
    .map((/** @type {{ id?: string }} */ el) => el.id)
    .filter(Boolean);
  for (const elId of removedElementIds) removedNodeIds.add(elId);
  const removedLinkIds = draftCanvas.links.filter((/** @type {any} */ l) => removedNodeIds.has(l?.from) || removedNodeIds.has(l?.to)).map((/** @type {any} */ l) => l.id);
  draftCanvas.groups = draftCanvas.groups.filter((/** @type {any} */ g) => !removedNodeIds.has(g?.id));
  draftCanvas.pages = draftCanvas.pages.filter((/** @type {any} */ p) => !removedNodeIds.has(p?.id));
  draftCanvas.scenes = draftCanvas.scenes.filter((/** @type {any} */ s) => !removedNodeIds.has(s?.id));
  draftCanvas.elements = draftCanvas.elements.filter((/** @type {{ id?: string }} */ el) => !removedNodeIds.has(el?.id ?? ''));
  draftCanvas.links = draftCanvas.links.filter((/** @type {any} */ l) => !removedNodeIds.has(l?.from) && !removedNodeIds.has(l?.to));

  let layoutMutated = false;
  for (const rid of removedNodeIds) {
    if (Object.hasOwn(draftLayout.nodes, rid)) { delete draftLayout.nodes[rid]; layoutMutated = true; }
  }
  if (draftLayout.view?.focus && removedNodeIds.has(draftLayout.view.focus)) {
    delete draftLayout.view.focus;
    layoutMutated = true;
  }
  return { removedKind, removedNodeIds, removedBoardIds, removedSectionIds, removedLinkIds, removedElementIds, layoutMutated };
}

/** @param {{ draftCanvas: Record<string, unknown>, draftLayout: Record<string, unknown>, args: Record<string, unknown> }} params */
export function applyUpsertElementToDraft({ draftCanvas, draftLayout, args }) {
  const id = args?.elementId ?? args?.id;
  if (typeof id !== 'string' || !ELEMENT_ID_RE.test(id)) {
    throw mutationError('自由元素 ID 无效（须匹配 ^[a-z][a-z0-9_-]{1,63}$）', 400);
  }
  const elements = /** @type {Array<Record<string, unknown>>} */ (Array.isArray(draftCanvas.elements) ? draftCanvas.elements : (draftCanvas.elements = []));
  const layoutNodes = /** @type {Record<string, unknown>} */ (isPlainRecord(draftLayout.nodes) ? draftLayout.nodes : (draftLayout.nodes = {}));
  for (const col of ['groups', 'pages', 'scenes', 'links']) {
    const list = /** @type {Array<{ id?: string }>} */ (Array.isArray(draftCanvas[col]) ? draftCanvas[col] : []);
    if (list.some(item => item?.id === id)) {
      throw mutationError(`自由元素 ID 与已有对象冲突：${id}`, 400, 'ID_DUPLICATE');
    }
  }
  const idx = elements.findIndex(el => el?.id === id);
  const prev = idx >= 0 ? elements[idx] : null;
  const kind = args.kind ?? prev?.kind;
  if (kind !== 'text' && kind !== 'image') {
    throw mutationError('自由元素 kind 必须是 text 或 image', 400);
  }
  /** @type {Record<string, unknown>} */
  const next = prev ? { ...prev, id, kind } : { id, kind };
  const rawScene = args.scene !== undefined ? args.scene : args.parent;
  if (rawScene === null) delete next.scene;
  else if (rawScene !== undefined) {
    if (typeof rawScene !== 'string' || !rawScene.trim()) throw mutationError('自由元素 scene 必须为非空字符串或 null', 400);
    next.scene = rawScene.trim();
  }
  if (args.text !== undefined) {
    if (typeof args.text !== 'string' || args.text.length > MAX_ELEMENT_TEXT_LEN) {
      throw mutationError(`自由文本内容须为不超过 ${MAX_ELEMENT_TEXT_LEN} 字的字符串`, 400);
    }
    next.text = args.text;
  }
  if (args.fontSize === null) delete next.fontSize;
  else if (args.fontSize !== undefined) {
    if (typeof args.fontSize !== 'number' || !Number.isFinite(args.fontSize) || args.fontSize < 8 || args.fontSize > 256) {
      throw mutationError('自由文本 fontSize 必须在 8 到 256 之间', 400);
    }
    next.fontSize = args.fontSize;
  }
  for (const field of ['color', 'alt']) {
    if (args[field] === null) delete next[field];
    else if (args[field] !== undefined) {
      if (typeof args[field] !== 'string') throw mutationError(`自由元素 ${field} 必须是字符串或 null`, 400);
      next[field] = args[field];
    }
  }
  if (args.src !== undefined) {
    if (typeof args.src !== 'string' || !args.src.trim()) throw mutationError('图片自由元素 src 必须为非空字符串', 400);
    next.src = args.src.trim();
  }
  for (const dim of ['naturalWidth', 'naturalHeight']) {
    if (args[dim] === null) delete next[dim];
    else if (args[dim] !== undefined) {
      if (typeof args[dim] !== 'number' || !Number.isFinite(args[dim]) || args[dim] <= 0) {
        throw mutationError(`图片自由元素 ${dim} 必须是正数`, 400);
      }
      next[dim] = args[dim];
    }
  }
  if (kind === 'text' && typeof next.text !== 'string') throw mutationError('文本自由元素缺少 text 字段', 400);
  if (kind === 'image' && (typeof next.src !== 'string' || !next.src)) throw mutationError('图片自由元素缺少 src 字段', 400);

  const hasPos = args.x !== undefined || args.y !== undefined || args.w !== undefined || args.h !== undefined;
  if (hasPos) {
    for (const axis of ['x', 'y']) {
      if (args[axis] !== undefined && (typeof args[axis] !== 'number' || !Number.isFinite(args[axis]))) {
        throw mutationError(`自由元素 ${axis} 必须是有限数字`, 400);
      }
    }
    for (const dim of ['w', 'h']) {
      if (args[dim] !== undefined && (typeof args[dim] !== 'number' || !Number.isFinite(args[dim]) || args[dim] <= 0)) {
        throw mutationError(`自由元素 ${dim} 必须是正数`, 400);
      }
    }
  }

  if (idx < 0) elements.push(next); else elements[idx] = next;

  let layoutMutated = false;
  /** @type {Record<string, unknown> | null} */
  let layoutOp = null;
  if (hasPos) {
    const patchPos = { x: args.x, y: args.y, w: args.w, h: args.h };
    setLayoutNodePosition(draftLayout, id, patchPos);
    layoutMutated = true;
    layoutOp = { kind: 'upsert_element', elementId: id, patchPos };
  }
  return { elementId: id, element: next, position: Object.hasOwn(layoutNodes, id) ? layoutNodes[id] : null, layoutMutated, layoutOp };
}

/** @param {{ draftCanvas: Record<string, unknown>, draftLayout: Record<string, unknown>, args: Record<string, unknown> }} params */
export function applyRemoveElementToDraft({ draftCanvas, draftLayout, args }) {
  const id = args?.elementId ?? args?.id;
  if (typeof id !== 'string' || !id) throw mutationError('remove_element 缺少 id / elementId', 400);
  const elements = /** @type {Array<{ id?: string }>} */ (Array.isArray(draftCanvas.elements) ? draftCanvas.elements : (draftCanvas.elements = []));
  const layoutNodes = /** @type {Record<string, unknown>} */ (isPlainRecord(draftLayout.nodes) ? draftLayout.nodes : (draftLayout.nodes = {}));
  const exists = elements.some(el => el?.id === id);
  if (!exists) throw mutationError(`找不到要删除的自由元素：${id}`, 404, 'NOT_FOUND');
  draftCanvas.elements = elements.filter(el => el?.id !== id);
  let layoutMutated = false;
  if (Object.hasOwn(layoutNodes, id)) { delete layoutNodes[id]; layoutMutated = true; }
  return { elementId: id, removedNodeIds: new Set([id]), layoutMutated };
}
