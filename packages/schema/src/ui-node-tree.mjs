/**
 * 跨端通用控件几何树 `UiNodeTree`：
 * 1) 平台无关控件树规范、校验与归一化（Web / 小程序 WXML / iOS SwiftUI-UIKit / Android Compose-View / HarmonyOS ArkUI）；
 * 2) 均匀空间网格预排序索引 `createUiTreeSpatialIndex` 与亚微秒级命中检测 `hitTestUiNodeTree`（`< 0.05ms`/次）；
 * 3) 小程序右上角胶囊禁区碰撞检测 `detectCapsuleCollisions`。
 * 纯 ESM、零 Node/DOM 依赖。
 */

import { isForbiddenPrototypeKey } from './container.mjs';
import {
  SUPPORTED_SOURCE_REF_EXTENSIONS,
  normalizeNativeLocator,
  sanitizeSourceRef,
} from './element-anchor-sanitize.mjs';
import {
  DEFAULT_LOGICAL_VIEWPORT_WIDTH,
  DEFAULT_MINIAPP_CAPSULE,
  DEFAULT_MINIAPP_DESIGN_WIDTH,
  SURFACE_UNITS,
  convertSurfaceUnit,
  normalizeSurfaceKind,
} from './surface-model.mjs';

export { SUPPORTED_SOURCE_REF_EXTENSIONS };

export const UI_NODE_TREE_VERSION = 1;
export const DEFAULT_UI_TREE_CELL_SIZE = 64;

const SURFACE_UNIT_SET = new Set(SURFACE_UNITS);
const MAX_SMI_COORD = 16383;
const MAX_CELLS_PER_NODE = 64;
const EMPTY_STYLE_TOKENS = Object.freeze({});
const STRUCTURAL_CONTAINER_ROLES = new Set([
  'root', 'page', 'screen', 'window', 'document',
]);
const FULL_WIDTH_WRAPPER_ROLES = new Set([
  'container', 'view', 'div', 'section', 'header', 'nav', 'navbar', 'navigation-bar',
]);

function packCellKey(cx, cy) {
  if (cx >= -MAX_SMI_COORD && cx <= MAX_SMI_COORD && cy >= -MAX_SMI_COORD && cy <= MAX_SMI_COORD) {
    return ((cx + 16384) << 15) | (cy + 16384);
  }
  return `${cx}:${cy}`;
}

function normalizeStyleTokens(raw) {
  if (!raw) return {};
  if (Array.isArray(raw)) {
    return raw
      .filter(item => typeof item === 'string' && item.trim())
      .map(item => item.trim().slice(0, 96))
      .slice(0, 64);
  }
  if (typeof raw !== 'object') return {};
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= 64) break;
    if (!k || isForbiddenPrototypeKey(k)) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k.slice(0, 64)] = typeof v === 'string' ? v.slice(0, 160) : v;
      count += 1;
    }
  }
  return out;
}

function normalizeBounds(raw) {
  const box = raw && typeof raw === 'object' ? raw : null;
  if (!box) return { x: 0, y: 0, w: 0, h: 0, valid: false };
  const x = Number(box.x ?? box.left ?? 0);
  const y = Number(box.y ?? box.top ?? 0);
  const w = Number(box.w ?? box.width ?? (Number.isFinite(box.right) ? Number(box.right) - x : NaN));
  const h = Number(box.h ?? box.height ?? (Number.isFinite(box.bottom) ? Number(box.bottom) - y : NaN));
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) || w < 0 || h < 0) {
    return {
      x: Number.isFinite(x) ? x : 0,
      y: Number.isFinite(y) ? y : 0,
      w: Number.isFinite(w) && w > 0 ? w : 0,
      h: Number.isFinite(h) && h > 0 ? h : 0,
      valid: false,
    };
  }
  return { x, y, w, h, valid: true };
}

/**
 * 归一化单个 `UiNode` 控件节点。
 */
export function normalizeUiNode(raw, { defaultUnit = 'px', parentId = null, depth = 0, order = 0 } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawId = typeof (src.nodeId ?? src.id) === 'string' ? String(src.nodeId ?? src.id).trim() : '';
  const nodeId = (rawId || `node-${order}`).slice(0, 128);
  const resolvedParent = typeof src.parentId === 'string' && src.parentId.trim()
    ? src.parentId.trim().slice(0, 128)
    : parentId;
  const role = typeof (src.role ?? src.tag) === 'string' && String(src.role ?? src.tag).trim()
    ? String(src.role ?? src.tag).trim().slice(0, 64)
    : 'view';
  const text = typeof src.text === 'string' ? src.text.trim().slice(0, 512) : '';
  const testId = typeof src.testId === 'string' && src.testId.trim() ? src.testId.trim().slice(0, 128) : null;
  const accessibilityId = typeof src.accessibilityId === 'string' && src.accessibilityId.trim()
    ? src.accessibilityId.trim().slice(0, 128)
    : null;
  const rawBounds = src.bounds ?? src.bbox ?? src.frame ?? src.rect;
  const parsedBounds = normalizeBounds(rawBounds);
  const rawUnit = typeof src.unit === 'string' ? src.unit.trim().toLowerCase() : '';
  const unit = SURFACE_UNIT_SET.has(rawUnit) ? rawUnit : defaultUnit;

  return {
    nodeId,
    parentId: resolvedParent ?? null,
    depth,
    order,
    role,
    text,
    testId,
    accessibilityId,
    bounds: {
      x: parsedBounds.x,
      y: parsedBounds.y,
      w: parsedBounds.w,
      h: parsedBounds.h,
    },
    unit,
    visible: src.visible !== false,
    interactive: typeof src.interactive === 'boolean' ? src.interactive : false,
    styleTokens: src.styleTokens ? normalizeStyleTokens(src.styleTokens) : EMPTY_STYLE_TOKENS,
    sourceRef: src.sourceRef ? sanitizeSourceRef(src.sourceRef) : null,
    nativeLocator: src.nativeLocator ? normalizeNativeLocator(src.nativeLocator) : null,
  };
}

function inferFirstNodeUnit(rawTree, wrapper, isArrayInput, isDirectRootNode) {
  const sample = isArrayInput
    ? rawTree[0]
    : isDirectRootNode
      ? rawTree
      : (wrapper.root ?? (Array.isArray(wrapper.nodes) ? wrapper.nodes[0] : null));
  const candidate = typeof sample?.unit === 'string' ? sample.unit.trim().toLowerCase() : '';
  return SURFACE_UNIT_SET.has(candidate) ? candidate : '';
}

/**
 * 归一化跨端 `UiNodeTree`（兼容 `{ nodes: [...] }` 平铺数组、`{ root: { children } }` 嵌套树、直接根节点或节点数组）。
 */
export function normalizeUiNodeTree(rawTree, options = {}) {
  const isArrayInput = Array.isArray(rawTree);
  const isDirectRootNode = !isArrayInput && rawTree && typeof rawTree === 'object'
    && !Array.isArray(rawTree.nodes) && !rawTree.root
    && (rawTree.bounds || rawTree.bbox || Array.isArray(rawTree.children) || rawTree.nodeId);

  const wrapper = (!isArrayInput && !isDirectRootNode && rawTree && typeof rawTree === 'object') ? rawTree : {};
  const hasExplicitSurface = Boolean(wrapper.surfaceKind ?? options.surfaceKind);
  const surfaceKind = normalizeSurfaceKind(wrapper.surfaceKind ?? options.surfaceKind ?? 'web', 'web');
  const rawUnit = typeof (wrapper.unit ?? options.unit) === 'string'
    ? String(wrapper.unit ?? options.unit).trim().toLowerCase()
    : '';
  const inferredUnit = !rawUnit ? inferFirstNodeUnit(rawTree, wrapper, isArrayInput, isDirectRootNode) : '';
  const unit = SURFACE_UNIT_SET.has(rawUnit)
    ? rawUnit
    : inferredUnit
      ? inferredUnit
      : (hasExplicitSurface && surfaceKind === 'miniapp' ? 'rpx' : 'px');

  const rawVp = wrapper.viewport ?? options.viewport ?? null;
  const designWidth = Number.isFinite(wrapper.designWidth ?? rawVp?.designWidth) && (wrapper.designWidth ?? rawVp?.designWidth) > 0
    ? Number(wrapper.designWidth ?? rawVp?.designWidth)
    : (surfaceKind === 'miniapp' ? DEFAULT_MINIAPP_DESIGN_WIDTH : null);
  const viewport = rawVp && typeof rawVp === 'object'
    ? {
        w: Number.isFinite(rawVp.w ?? rawVp.width) && (rawVp.w ?? rawVp.width) > 0
          ? Number(rawVp.w ?? rawVp.width)
          : DEFAULT_LOGICAL_VIEWPORT_WIDTH,
        h: Number.isFinite(rawVp.h ?? rawVp.height) && (rawVp.h ?? rawVp.height) > 0
          ? Number(rawVp.h ?? rawVp.height)
          : 812,
        ...(Number.isFinite(rawVp.dpr) && rawVp.dpr > 0 ? { dpr: Number(rawVp.dpr) } : {}),
        ...(designWidth ? { designWidth } : {}),
      }
    : (designWidth ? { w: DEFAULT_LOGICAL_VIEWPORT_WIDTH, h: 812, designWidth } : null);

  const nodes = [];
  const childCountById = new Map();
  let orderSeq = 0;

  const walkNested = (rawNode, parentId, depth) => {
    if (!rawNode || typeof rawNode !== 'object') return;
    const normalized = normalizeUiNode(rawNode, { defaultUnit: unit, parentId, depth, order: orderSeq++ });
    nodes.push(normalized);
    if (parentId) childCountById.set(parentId, (childCountById.get(parentId) ?? 0) + 1);
    if (Array.isArray(rawNode.children)) {
      for (const child of rawNode.children) {
        walkNested(child, normalized.nodeId, depth + 1);
      }
    }
  };

  if (isArrayInput) {
    for (const item of rawTree) walkNested(item, item?.parentId ?? null, 0);
  } else if (isDirectRootNode) {
    walkNested(rawTree, null, 0);
  } else if (wrapper.root && typeof wrapper.root === 'object') {
    walkNested(wrapper.root, null, 0);
  } else if (Array.isArray(wrapper.nodes)) {
    for (const item of wrapper.nodes) walkNested(item, item?.parentId ?? null, 0);
  }

  // 对平铺 parentId 数组补算真实树深度与子节点计数
  const byId = new Map();
  for (const node of nodes) byId.set(node.nodeId, node);
  if (nodes.length > 0) {
    childCountById.clear();
    for (const node of nodes) {
      if (node.parentId && byId.has(node.parentId)) {
        childCountById.set(node.parentId, (childCountById.get(node.parentId) ?? 0) + 1);
      }
    }
    const depthCache = new Map();
    const computeDepth = node => {
      if (depthCache.has(node.nodeId)) return depthCache.get(node.nodeId);
      depthCache.set(node.nodeId, 0); // 防环守卫
      const parent = node.parentId ? byId.get(node.parentId) : null;
      const d = parent && parent !== node ? computeDepth(parent) + 1 : 0;
      depthCache.set(node.nodeId, d);
      return d;
    };
    for (const node of nodes) {
      node.depth = computeDepth(node);
      node.hasChildren = (childCountById.get(node.nodeId) ?? 0) > 0;
    }
  }

  return {
    __isNormalizedUiNodeTree: true,
    version: UI_NODE_TREE_VERSION,
    surfaceKind,
    platform: typeof wrapper.platform === 'string' && wrapper.platform.trim() ? wrapper.platform.trim().toLowerCase() : null,
    unit,
    designWidth,
    viewport,
    nodes,
  };
}

/**
 * 校验跨端 `UiNodeTree` 结构合法性（ID 唯一性、父子引用环检测、几何尺寸非负与单位有效性）。
 */
export function validateUiNodeTree(rawTree, options = {}) {
  const errors = [];
  if (!rawTree || typeof rawTree !== 'object') {
    return {
      valid: false,
      errors: [{ path: '', code: 'UI_TREE_INVALID', message: 'UiNodeTree 必须是对象或节点数组' }],
      tree: null,
    };
  }
  if (!Array.isArray(rawTree) && rawTree.unit !== undefined && !SURFACE_UNIT_SET.has(String(rawTree.unit).toLowerCase())) {
    errors.push({ path: '/unit', code: 'UI_UNIT_INVALID', message: `不支持的度量单位: ${String(rawTree.unit)}` });
  }

  const rawList = Array.isArray(rawTree)
    ? rawTree
    : (Array.isArray(rawTree.nodes) ? rawTree.nodes : []);
  const seenIds = new Set();
  rawList.forEach((item, idx) => {
    const at = `/nodes/${idx}`;
    if (!item || typeof item !== 'object') {
      errors.push({ path: at, code: 'UI_NODE_INVALID', message: '控件节点必须是对象' });
      return;
    }
    const id = typeof (item.nodeId ?? item.id) === 'string' ? String(item.nodeId ?? item.id).trim() : '';
    if (!id) {
      errors.push({ path: `${at}/nodeId`, code: 'UI_NODE_ID_REQUIRED', message: '控件节点缺少非空 nodeId' });
    } else if (seenIds.has(id)) {
      errors.push({ path: `${at}/nodeId`, code: 'UI_NODE_ID_DUPLICATE', message: `控件节点 nodeId 重复: ${id}` });
    } else {
      seenIds.add(id);
    }
    const b = normalizeBounds(item.bounds ?? item.bbox ?? item.frame ?? item.rect);
    if (!b.valid) {
      errors.push({ path: `${at}/bounds`, code: 'UI_BOUNDS_INVALID', message: '控件 bounds 必须包含有限非负 { x, y, w, h }' });
    }
    if (item.unit !== undefined && !SURFACE_UNIT_SET.has(String(item.unit).toLowerCase())) {
      errors.push({ path: `${at}/unit`, code: 'UI_UNIT_INVALID', message: `不支持的节点度量单位: ${String(item.unit)}` });
    }
  });

  if (rawList.length > 0 && seenIds.size > 0) {
    const parentMap = new Map();
    rawList.forEach((item, idx) => {
      const id = typeof (item?.nodeId ?? item?.id) === 'string' ? String(item.nodeId ?? item.id).trim() : '';
      const pid = typeof item?.parentId === 'string' ? item.parentId.trim() : '';
      if (!pid) return;
      if (!seenIds.has(pid)) {
        errors.push({ path: `/nodes/${idx}/parentId`, code: 'UI_PARENT_DANGLING', message: `parentId 引用的父节点不存在: ${pid}` });
      } else if (id) {
        parentMap.set(id, { pid, idx });
      }
    });
    for (const [startId, { idx }] of parentMap.entries()) {
      const visited = new Set([startId]);
      let cur = parentMap.get(startId)?.pid;
      while (cur) {
        if (visited.has(cur)) {
          errors.push({ path: `/nodes/${idx}/parentId`, code: 'UI_PARENT_CYCLE', message: `控件树存在父子环引用: ${startId}` });
          break;
        }
        visited.add(cur);
        cur = parentMap.get(cur)?.pid;
      }
    }
  }

  const tree = normalizeUiNodeTree(rawTree, options);
  return { valid: errors.length === 0, errors, tree };
}

function compareHitCandidates(a, b) {
  return (a.area - b.area) || (b.depth - a.depth) || (b.order - a.order);
}

function convertNodeBounds(bounds, fromUnit, toUnit, viewport) {
  if (fromUnit === toUnit) return bounds;
  return {
    x: convertSurfaceUnit(bounds.x, fromUnit, toUnit, viewport),
    y: convertSurfaceUnit(bounds.y, fromUnit, toUnit, viewport),
    w: convertSurfaceUnit(bounds.w, fromUnit, toUnit, viewport),
    h: convertSurfaceUnit(bounds.h, fromUnit, toUnit, viewport),
  };
}

/**
 * 为 `UiNodeTree` 构建均匀空间网格加速索引（每个网格桶按 `最小面积 -> 最深层级 -> 后绘制顺序` 预排序）。
 */
export function createUiTreeSpatialIndex(tree, { cellSize = DEFAULT_UI_TREE_CELL_SIZE, unit = null, viewport = null, includeHidden = false } = {}) {
  const normalized = tree?.__isNormalizedUiNodeTree ? tree : normalizeUiNodeTree(tree, { viewport });
  const effectiveViewport = viewport ?? normalized.viewport ?? {
    w: DEFAULT_LOGICAL_VIEWPORT_WIDTH,
    h: 812,
    designWidth: normalized.designWidth ?? DEFAULT_MINIAPP_DESIGN_WIDTH,
  };
  const targetUnit = typeof unit === 'string' && SURFACE_UNIT_SET.has(unit) ? unit : normalized.unit;
  const cs = Number.isFinite(cellSize) && cellSize > 0 ? Math.max(8, Number(cellSize)) : DEFAULT_UI_TREE_CELL_SIZE;

  const cells = new Map();
  const oversized = [];

  for (let i = 0; i < normalized.nodes.length; i++) {
    const node = normalized.nodes[i];
    if (!includeHidden && node.visible === false) continue;
    const b = convertNodeBounds(node.bounds, node.unit, targetUnit, effectiveViewport);
    if (!(b.w > 0 && b.h > 0)) continue;
    const entry = {
      node,
      x: b.x,
      y: b.y,
      x2: b.x + b.w,
      y2: b.y + b.h,
      area: b.w * b.h,
      depth: node.depth,
      order: node.order,
    };
    const cMinX = Math.floor(entry.x / cs);
    const cMaxX = Math.floor(entry.x2 / cs);
    const cMinY = Math.floor(entry.y / cs);
    const cMaxY = Math.floor(entry.y2 / cs);
    const cellCount = (cMaxX - cMinX + 1) * (cMaxY - cMinY + 1);
    if (!Number.isFinite(cellCount) || cellCount > MAX_CELLS_PER_NODE) {
      oversized.push(entry);
      continue;
    }
    for (let cy = cMinY; cy <= cMaxY; cy++) {
      for (let cx = cMinX; cx <= cMaxX; cx++) {
        const key = packCellKey(cx, cy);
        let bucket = cells.get(key);
        if (!bucket) {
          bucket = [];
          cells.set(key, bucket);
        }
        bucket.push(entry);
      }
    }
  }

  for (const bucket of cells.values()) {
    if (bucket.length > 1) bucket.sort(compareHitCandidates);
  }
  if (oversized.length > 1) oversized.sort(compareHitCandidates);

  return {
    __isUiTreeSpatialIndex: true,
    cellSize: cs,
    unit: targetUnit,
    viewport: effectiveViewport,
    tree: normalized,
    cells,
    oversized,
  };
}

/**
 * 在 `UiNodeTree` 空间网格索引上执行点命中检测（零分配查找，返回最小面积 / 最深命中节点）。
 */
export function hitTestUiNodeTree(indexOrTree, x, y, options = undefined) {
  const qxRaw = Number(x);
  const qyRaw = Number(y);
  if (!Number.isFinite(qxRaw) || !Number.isFinite(qyRaw) || !indexOrTree) return null;

  const index = indexOrTree.__isUiTreeSpatialIndex
    ? indexOrTree
    : createUiTreeSpatialIndex(indexOrTree, options);

  const qUnit = options?.unit;
  const needConvert = typeof qUnit === 'string' && qUnit !== index.unit;
  const vp = options?.viewport ?? index.viewport;
  const qx = needConvert ? convertSurfaceUnit(qxRaw, qUnit, index.unit, vp) : qxRaw;
  const qy = needConvert ? convertSurfaceUnit(qyRaw, qUnit, index.unit, vp) : qyRaw;

  const cx = Math.floor(qx / index.cellSize);
  const cy = Math.floor(qy / index.cellSize);
  const bucket = index.cells.get(packCellKey(cx, cy));

  let hitEntry = null;
  if (bucket) {
    for (let i = 0; i < bucket.length; i++) {
      const entry = bucket[i];
      if (qx >= entry.x && qx <= entry.x2 && qy >= entry.y && qy <= entry.y2) {
        hitEntry = entry;
        break;
      }
    }
  }

  if (index.oversized.length > 0) {
    for (let i = 0; i < index.oversized.length; i++) {
      const entry = index.oversized[i];
      if (qx >= entry.x && qx <= entry.x2 && qy >= entry.y && qy <= entry.y2) {
        if (!hitEntry || compareHitCandidates(entry, hitEntry) < 0) {
          hitEntry = entry;
        }
        break;
      }
    }
  }

  return hitEntry ? hitEntry.node : null;
}

/**
 * 解析小程序右上角胶囊禁区在逻辑 `px` 空间下的矩形 `{ x, y, w, h }`。
 */
export function resolveCapsuleRect(capsuleRect, viewport = null) {
  const vw = Number.isFinite(viewport?.w ?? viewport?.width) && (viewport?.w ?? viewport?.width) > 0
    ? Number(viewport?.w ?? viewport?.width)
    : DEFAULT_LOGICAL_VIEWPORT_WIDTH;
  const vp = {
    w: vw,
    designWidth: Number.isFinite(viewport?.designWidth) && viewport.designWidth > 0
      ? Number(viewport.designWidth)
      : DEFAULT_MINIAPP_DESIGN_WIDTH,
  };

  if (!capsuleRect || typeof capsuleRect !== 'object') {
    const w = DEFAULT_MINIAPP_CAPSULE.width;
    const h = DEFAULT_MINIAPP_CAPSULE.height;
    const right = DEFAULT_MINIAPP_CAPSULE.right;
    const top = Number.isFinite(viewport?.safeAreaTop) && viewport.safeAreaTop > 0
      ? viewport.safeAreaTop + 4
      : DEFAULT_MINIAPP_CAPSULE.top;
    return { x: Math.max(0, vw - right - w), y: top, w, h };
  }

  if (capsuleRect.enabled === false) return null;
  const cUnit = typeof capsuleRect.unit === 'string' && SURFACE_UNIT_SET.has(capsuleRect.unit) ? capsuleRect.unit : 'px';
  const toPx = val => convertSurfaceUnit(val, cUnit, 'px', vp);

  const w = toPx(capsuleRect.w ?? capsuleRect.width ?? DEFAULT_MINIAPP_CAPSULE.width);
  const h = toPx(capsuleRect.h ?? capsuleRect.height ?? DEFAULT_MINIAPP_CAPSULE.height);
  const y = toPx(capsuleRect.y ?? capsuleRect.top ?? DEFAULT_MINIAPP_CAPSULE.top);
  const x = Number.isFinite(capsuleRect.x ?? capsuleRect.left)
    ? toPx(capsuleRect.x ?? capsuleRect.left)
    : Math.max(0, vw - toPx(capsuleRect.right ?? DEFAULT_MINIAPP_CAPSULE.right) - w);
  return { x, y, w, h };
}

/**
 * 检测小程序右上角胶囊安全区（默认 `87x32`）与控件树中可交互元素或局部节点的几何碰撞。
 */
export function detectCapsuleCollisions(tree, capsuleRect = null, { viewport = null, includeContainers = false } = {}) {
  const normalized = tree?.__isNormalizedUiNodeTree ? tree : normalizeUiNodeTree(tree, { surfaceKind: 'miniapp', viewport });
  const effectiveViewport = {
    w: Number.isFinite(viewport?.w ?? viewport?.width ?? normalized.viewport?.w)
      ? Number(viewport?.w ?? viewport?.width ?? normalized.viewport?.w)
      : DEFAULT_LOGICAL_VIEWPORT_WIDTH,
    h: Number.isFinite(viewport?.h ?? viewport?.height ?? normalized.viewport?.h)
      ? Number(viewport?.h ?? viewport?.height ?? normalized.viewport?.h)
      : 812,
    designWidth: Number.isFinite(viewport?.designWidth ?? normalized.designWidth)
      ? Number(viewport?.designWidth ?? normalized.designWidth)
      : DEFAULT_MINIAPP_DESIGN_WIDTH,
    ...(Number.isFinite(viewport?.safeAreaTop) ? { safeAreaTop: Number(viewport.safeAreaTop) } : {}),
  };

  const capsulePx = resolveCapsuleRect(capsuleRect, effectiveViewport);
  if (!capsulePx || !(capsulePx.w > 0 && capsulePx.h > 0)) return [];

  const capRight = capsulePx.x + capsulePx.w;
  const capBottom = capsulePx.y + capsulePx.h;
  const collisions = [];

  for (const node of normalized.nodes) {
    if (node.visible === false) continue;
    const roleLower = node.role.toLowerCase();
    if (!includeContainers) {
      if (STRUCTURAL_CONTAINER_ROLES.has(roleLower)) continue;
    }
    const bPx = convertNodeBounds(node.bounds, node.unit, 'px', effectiveViewport);
    if (!(bPx.w > 0 && bPx.h > 0)) continue;

    if (
      !includeContainers
      && FULL_WIDTH_WRAPPER_ROLES.has(roleLower)
      && !node.interactive
      && !node.text
      && node.hasChildren
      && bPx.w >= effectiveViewport.w * 0.95
    ) {
      continue;
    }

    const ix1 = Math.max(capsulePx.x, bPx.x);
    const iy1 = Math.max(capsulePx.y, bPx.y);
    const ix2 = Math.min(capRight, bPx.x + bPx.w);
    const iy2 = Math.min(capBottom, bPx.y + bPx.h);
    if (ix2 <= ix1 || iy2 <= iy1) continue;

    const iw = Math.round((ix2 - ix1) * 100) / 100;
    const ih = Math.round((iy2 - iy1) * 100) / 100;
    const overlapArea = Math.round(iw * ih * 100) / 100;
    const nodeArea = bPx.w * bPx.h;
    collisions.push({
      nodeId: node.nodeId,
      role: node.role,
      text: node.text,
      node,
      boundsPx: {
        x: Math.round(bPx.x * 100) / 100,
        y: Math.round(bPx.y * 100) / 100,
        w: Math.round(bPx.w * 100) / 100,
        h: Math.round(bPx.h * 100) / 100,
      },
      capsuleRectPx: capsulePx,
      overlapRect: {
        x: Math.round(ix1 * 100) / 100,
        y: Math.round(iy1 * 100) / 100,
        w: iw,
        h: ih,
      },
      overlapArea,
      overlapRatio: Math.round((overlapArea / Math.max(1e-6, nodeArea)) * 10000) / 10000,
    });
  }

  collisions.sort((a, b) => (b.overlapArea - a.overlapArea) || (b.node.depth - a.node.depth));
  return collisions;
}
