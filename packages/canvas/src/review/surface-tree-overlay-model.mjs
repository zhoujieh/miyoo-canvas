// @ts-check
/**
 * 原生 App / 小程序离线控件树叠加层纯模型（零 iframe、零模拟器开销）。
 * 基于 @miyoo/schema/ui-node-tree 空间网格索引实现悬停高亮、精准拾取与标准锚点载荷构造。
 */

import { normalizeElementAnchor, sanitizeSourceRef } from '@miyoo/schema/element-anchor';
import { clamp01 as sharedClamp01 } from '../canvas/shared-utils.mjs';
import {
  DEFAULT_LOGICAL_VIEWPORT_WIDTH,
  DEFAULT_MINIAPP_DESIGN_WIDTH,
  convertSurfaceUnit,
  normalizeBoardSurface,
  surfaceUnitForBoard,
} from '@miyoo/schema/surface-model';
import {
  createUiTreeSpatialIndex,
  hitTestUiNodeTree,
  normalizeUiNodeTree,
} from '@miyoo/schema/ui-node-tree';

const treeSessionCache = new WeakMap();

function resolveViewport(/** @type {any} */ board, /** @type {any} */ tree, /** @type {any} */ explicitViewport) {
  const w = Number.isFinite(explicitViewport?.w ?? explicitViewport?.width)
    ? Number(explicitViewport.w ?? explicitViewport.width)
    : Number.isFinite(board?.device?.w ?? board?.w)
      ? Number(board?.device?.w ?? board?.w)
      : Number.isFinite(tree?.viewport?.w)
        ? tree.viewport.w
        : DEFAULT_LOGICAL_VIEWPORT_WIDTH;
  const h = Number.isFinite(explicitViewport?.h ?? explicitViewport?.height)
    ? Number(explicitViewport.h ?? explicitViewport.height)
    : Number.isFinite(board?.device?.h ?? board?.h)
      ? Number(board?.device?.h ?? board?.h)
      : Number.isFinite(tree?.viewport?.h)
        ? tree.viewport.h
        : 812;
  const designWidth = Number.isFinite(explicitViewport?.designWidth)
    ? Number(explicitViewport.designWidth)
    : Number.isFinite(board?.source?.designWidth)
      ? Number(board.source.designWidth)
      : Number.isFinite(tree?.designWidth)
        ? tree.designWidth
        : DEFAULT_MINIAPP_DESIGN_WIDTH;
  const dpr = Number.isFinite(explicitViewport?.dpr) && explicitViewport.dpr > 0
    ? Number(explicitViewport.dpr)
    : Number.isFinite(tree?.viewport?.dpr) && tree.viewport.dpr > 0
      ? tree.viewport.dpr
      : 1;
  return { w, h, designWidth, dpr };
}

/**
 * 将任意端单位（`px/rpx/pt/dp/vp`）的控件边界换算到画板逻辑 `px` 视口矩形。
 */
export function toViewportPxRect(/** @type {any} */ bounds, fromUnit = 'px', /** @type {any} */ viewport = null) {
  if (!bounds || typeof bounds !== 'object') return { x: 0, y: 0, w: 0, h: 0 };
  const x = Number(bounds.x ?? 0);
  const y = Number(bounds.y ?? 0);
  const w = Number(bounds.w ?? 0);
  const h = Number(bounds.h ?? 0);
  if (fromUnit === 'px') return { x, y, w, h };
  return {
    x: convertSurfaceUnit(x, fromUnit, 'px', viewport),
    y: convertSurfaceUnit(y, fromUnit, 'px', viewport),
    w: convertSurfaceUnit(w, fromUnit, 'px', viewport),
    h: convertSurfaceUnit(h, fromUnit, 'px', viewport),
  };
}

/**
 * 创建并缓存画板级控件树命中会话（按原始 `uiTree` 引用与视口尺寸复用空间网格索引）。
 */
export function createSurfaceTreeSession(/** @type {any} */ board, /** @type {any} */ options = {}) {
  const rawTree = options.uiTree ?? board?.source?.uiTree ?? null;
  if (!rawTree || typeof rawTree !== 'object') return null;

  const surface = normalizeBoardSurface(board ?? {});
  const surfaceKind = options.surfaceKind ?? surface.kind;
  const defaultUnit = options.unit ?? surfaceUnitForBoard(board ?? {});
  const preliminaryVp = resolveViewport(board, rawTree, options.viewport);
  const cacheKey = `${surfaceKind}|${defaultUnit}|${preliminaryVp.w}x${preliminaryVp.h}|${preliminaryVp.designWidth}`;

  const cachedMap = treeSessionCache.get(rawTree);
  if (cachedMap?.has(cacheKey)) {
    return cachedMap.get(cacheKey);
  }

  const tree = normalizeUiNodeTree(rawTree, {
    surfaceKind,
    unit: rawTree.unit ?? defaultUnit,
    viewport: preliminaryVp,
  });
  const viewport = resolveViewport(board, tree, options.viewport);
  const unit = tree.unit || defaultUnit;
  const index = createUiTreeSpatialIndex(tree, {
    unit: 'px',
    viewport,
    includeHidden: Boolean(options.includeHidden),
  });

  const session = Object.freeze({
    boardId: typeof board?.id === 'string' ? board.id : '',
    surfaceKind: tree.surfaceKind || surfaceKind,
    platform: surface.platform ?? tree.platform ?? null,
    unit,
    viewport,
    designWidth: viewport.designWidth,
    route: surface.route ?? '/',
    tree,
    index,
  });

  const nextMap = cachedMap ?? new Map();
  if (nextMap.size >= 8) nextMap.clear();
  nextMap.set(cacheKey, session);
  treeSessionCache.set(rawTree, nextMap);
  return session;
}

/**
 * 基于逻辑 `px` 坐标执行零开销控件树点命中，返回命中节点与其视口逻辑 `px` 矩形。
 */
export function hitTestSurfacePoint(/** @type {any} */ session, /** @type {any} */ xPx, /** @type {any} */ yPx) {
  if (!session?.index || !Number.isFinite(xPx) || !Number.isFinite(yPx)) return null;
  const node = hitTestUiNodeTree(session.index, xPx, yPx, {
    unit: 'px',
    viewport: session.viewport,
  });
  if (!node) return null;
  return {
    node,
    rectPx: toViewportPxRect(node.bounds, node.unit || session.unit, session.viewport),
  };
}

function buildFallbackSelector(/** @type {any} */ node) {
  if (node.testId) return `[data-testid="${node.testId}"]`;
  if (node.accessibilityId) return `[accessibility-id="${node.accessibilityId}"]`;
  const loc = node.nativeLocator;
  if (loc) {
    if (loc.selector) return loc.selector;
    if (loc.accessibilityId) return `[accessibility-id="${loc.accessibilityId}"]`;
    if (loc.resourceId) return `[resource-id="${loc.resourceId}"]`;
    if (loc.testId) return `[data-testid="${loc.testId}"]`;
    if (loc.xpath) return loc.xpath;
  }
  return node.nodeId;
}

const clamp01 = (/** @type {any} */ value) => sharedClamp01(value, 0);

function normalizeSourceRefRecord(/** @type {any} */ sourceRef) {
  if (!sourceRef) return null;
  if (typeof sanitizeSourceRef === 'function') {
    const cleaned = sanitizeSourceRef(sourceRef);
    if (cleaned) return cleaned;
  }
  return null;
}

/**
 * 将命中控件节点转换为标准化的选中/批注载荷（含 `surfaceKind`、`unit`、`nativeLocator`、`sourceRef` 与归一化 `anchor`）。
 */
export function buildSurfaceNodePayload(/** @type {any} */ session, /** @type {any} */ node, /** @type {any} */ { boardId, sceneTitle, route, pointPx } = {}) {
  if (!session || !node) return null;
  const unit = node.unit || session.unit || 'px';
  const rect = toViewportPxRect(node.bounds, unit, session.viewport);
  const vpW = Math.max(1, session.viewport.w || 1);
  const vpH = Math.max(1, session.viewport.h || 1);
  const cx = Number.isFinite(pointPx?.x) ? pointPx.x : rect.x + rect.w / 2;
  const cy = Number.isFinite(pointPx?.y) ? pointPx.y : rect.y + rect.h / 2;
  const point = {
    x: Math.round(clamp01(cx / vpW) * 10000) / 10000,
    y: Math.round(clamp01(cy / vpH) * 10000) / 10000,
  };
  const sourceRef = normalizeSourceRefRecord(node.sourceRef);
  const nativeLocator = node.nativeLocator ?? null;
  const selector = buildFallbackSelector(node);
  const resolvedBoardId = boardId ?? session.boardId ?? '';
  const resolvedRoute = route ?? session.route ?? '/';

  const rawAnchor = {
    surfaceKind: session.surfaceKind,
    platform: session.platform,
    unit,
    route: resolvedRoute,
    viewport: { w: session.viewport.w, h: session.viewport.h },
    element: {
      nodeId: node.nodeId,
      role: node.role,
      tag: node.role,
      text: node.text || '',
      selector,
      testId: node.testId ?? null,
      accessibilityId: node.accessibilityId ?? null,
      rect,
      point,
      nativeLocator,
      sourceRef,
    },
  };
  /** @type {any} */
  let anchor = rawAnchor;
  try {
    anchor = normalizeElementAnchor(rawAnchor) ?? rawAnchor;
  } catch {
    anchor = rawAnchor;
  }

  return {
    boardId: resolvedBoardId,
    sceneId: resolvedBoardId,
    ...(sceneTitle ? { sceneTitle } : {}),
    route: resolvedRoute,
    surfaceKind: session.surfaceKind,
    platform: session.platform,
    unit,
    nodeId: node.nodeId,
    role: node.role,
    tag: node.role,
    text: node.text || '',
    testId: node.testId ?? null,
    accessibilityId: node.accessibilityId ?? null,
    selector,
    bounds: { ...node.bounds },
    rect,
    point,
    nativeLocator,
    sourceRef,
    styleTokens: node.styleTokens ?? {},
    anchor: {
      ...anchor,
      surfaceKind: session.surfaceKind,
      unit,
      ...(nativeLocator ? { nativeLocator } : {}),
      ...(sourceRef ? { sourceRef } : {}),
    },
  };
}

/**
 * 格式化控件叠加层角标文案，如 `Button · 120×44 pt · OrderView.swift:42`。
 */
export function formatSurfaceNodeBadge(/** @type {any} */ node, unit = 'px') {
  if (!node) return '';
  const parts = [node.role || node.nodeId];
  const w = Number.isFinite(node.bounds?.w) ? Math.round(node.bounds.w * 10) / 10 : 0;
  const h = Number.isFinite(node.bounds?.h) ? Math.round(node.bounds.h * 10) / 10 : 0;
  if (w > 0 && h > 0) parts.push(`${w}×${h} ${node.unit || unit}`);
  if (node.sourceRef?.file) {
    const fileName = node.sourceRef.file.split('/').pop();
    parts.push(node.sourceRef.line ? `${fileName}:${node.sourceRef.line}` : fileName);
  }
  return parts.join(' · ');
}
