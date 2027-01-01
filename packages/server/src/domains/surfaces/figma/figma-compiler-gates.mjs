// @ts-check
/**
 * Figma → HTML 四级确定性节点分类闸门（Deterministic Gate）：
 * - Gate A（SVG 独立文件 `<img src="../assets/figma/xxx.svg">`）：矢量图元、紧凑图标组、非矩形蒙版组；
 * - Gate B（2x PNG 光栅保真）：复杂 IMAGE 变换/混合模式、角度/菱形渐变、path>40 复杂插画；
 * - Gate C（Auto Layout → CSS Flexbox）：HORIZONTAL / VERTICAL 容器；
 * - Gate D（自由容器 / GROUP / 文本 / 矩形）：相对绝对定位或标准原子元素；
 * 并同步汇总需导出的 SVG/PNG 节点清单、imageRef 清单及简单 1-to-1 Prototype 跳转连线。
 */

import { createHash } from 'node:crypto';

const ALWAYS_SVG_TYPES = new Set([
  'VECTOR',
  'BOOLEAN_OPERATION',
  'STAR',
  'LINE',
  'REGULAR_POLYGON',
]);

const CONTAINER_TYPES = new Set([
  'FRAME',
  'GROUP',
  'INSTANCE',
  'COMPONENT',
  'COMPONENT_SET',
]);

const ICON_NAME_RE = /(?:^|[\s/_.-])(?:icon|ic|logo|badge|illustration|arrow|chevron|glyph|symbol|svg|图形|图标)(?:$|[\s/_.-])/i;

const COMPLEX_BLEND_MODES = new Set([
  'MULTIPLY',
  'SCREEN',
  'OVERLAY',
  'DARKEN',
  'LIGHTEN',
  'COLOR_DODGE',
  'COLOR_BURN',
  'HARD_LIGHT',
  'SOFT_LIGHT',
  'DIFFERENCE',
  'EXCLUSION',
  'HUE',
  'SATURATION',
  'COLOR',
  'LUMINOSITY',
]);

const COMPLEX_GRADIENT_TYPES = new Set(['GRADIENT_ANGULAR', 'GRADIENT_DIAMOND']);

export const MAX_ICON_COMPACT_PX = 128;
export const MAX_ILLUSTRATION_VECTOR_PATHS = 40;

/**
 * @typedef {'SKIP' | 'GATE_A_SVG' | 'GATE_B_PNG' | 'GATE_C_FLEX' | 'GATE_D_FREE' | 'TEXT' | 'IMAGE_REF'} NodeGate
 */

/**
 * 读取节点可见填充数组。
 * @param {any} node
 * @returns {any[]}
 */
export function getVisibleFills(node) {
  if (!Array.isArray(node?.fills)) return [];
  return node.fills.filter((/** @type {any} */ fill) => fill && fill.visible !== false);
}

/**
 * 读取节点可见特效数组。
 * @param {any} node
 * @returns {any[]}
 */
export function getVisibleEffects(node) {
  if (!Array.isArray(node?.effects)) return [];
  return node.effects.filter((/** @type {any} */ effect) => effect && effect.visible !== false);
}

/**
 * 统计子树内矢量图元数量（同时评估是否有可编辑业务文本与非标准混合模式）。
 * @param {any} node
 */
function inspectSubtree(node) {
  let vectorCount = 0;
  let textCount = 0;
  let totalTextChars = 0;
  let hasImageFill = false;
  let hasComplexBlend = false;
  let hasComplexGradient = false;
  let nonVectorPrimitives = 0;

  /** @param {any} cur */
  function walk(cur) {
    if (!cur || cur.visible === false) return;
    if (cur.blendMode && COMPLEX_BLEND_MODES.has(cur.blendMode)) {
      hasComplexBlend = true;
    }
    const fills = getVisibleFills(cur);
    for (const fill of fills) {
      if (fill.type === 'IMAGE') hasImageFill = true;
      if (COMPLEX_GRADIENT_TYPES.has(fill.type)) hasComplexGradient = true;
    }
    if (ALWAYS_SVG_TYPES.has(cur.type)) {
      const geoCount = Array.isArray(cur.fillGeometry) ? Math.max(1, cur.fillGeometry.length) : 1;
      vectorCount += geoCount;
    } else if (cur.type === 'ELLIPSE') {
      vectorCount += 1;
    } else if (cur.type === 'TEXT') {
      textCount += 1;
      totalTextChars += typeof cur.characters === 'string' ? cur.characters.trim().length : 0;
    } else if (cur.type === 'RECTANGLE') {
      nonVectorPrimitives += 1;
    }
    const children = Array.isArray(cur.children) ? cur.children : [];
    for (const child of children) {
      walk(child);
    }
  }

  walk(node);
  return {
    vectorCount,
    textCount,
    totalTextChars,
    hasImageFill,
    hasComplexBlend,
    hasComplexGradient,
    nonVectorPrimitives,
  };
}

/**
 * 判断容器直接子节点中是否含非矩形矢量蒙版。
 * @param {any} node
 * @returns {boolean}
 */
function hasNonRectVectorMask(node) {
  const children = Array.isArray(node?.children) ? node.children : [];
  return children.some(
    (/** @type {any} */ child) => child && child.visible !== false && child.isMask === true && child.type !== 'RECTANGLE',
  );
}

/**
 * 判断 `ELLIPSE` 是否包含非完整圆弧（如饼图/圆环进度条）需要走 SVG。
 * @param {any} node
 * @returns {boolean}
 */
function isPartialArcEllipse(node) {
  const arc = node?.arcData;
  if (!arc || typeof arc !== 'object') return false;
  const span = Math.abs((arc.endingAngle ?? 0) - (arc.startingAngle ?? 0));
  const innerRadius = Number(arc.innerRadius ?? 0);
  return innerRadius > 0.01 || (span > 0.01 && Math.abs(span - Math.PI * 2) > 0.02);
}

/**
 * 分析节点的 IMAGE fill 复杂度：返回 `'none' | 'pure-ref' | 'complex-png'`。
 * @param {any} node
 * @returns {{ kind: 'none' | 'pure-ref' | 'complex-png', imageRef: string | null }}
 */
export function analyzeImageFill(node) {
  const fills = getVisibleFills(node);
  const imageFills = fills.filter(f => f.type === 'IMAGE');
  if (imageFills.length === 0) return { kind: 'none', imageRef: null };

  const hasComplexTransform = imageFills.some(f => Array.isArray(f.imageTransform) && f.scaleMode === 'CROP');
  const hasFilters = imageFills.some(f => f.filters && Object.values(f.filters).some(v => typeof v === 'number' && Math.abs(v) > 0.01));
  const hasBlendFill = imageFills.some(f => f.blendMode && COMPLEX_BLEND_MODES.has(f.blendMode));
  const hasMultipleMixedFills = fills.length > 1 && (hasBlendFill || hasComplexTransform || hasFilters);

  if (hasComplexTransform || hasFilters || hasMultipleMixedFills) {
    return { kind: 'complex-png', imageRef: null };
  }
  const topImage = imageFills[imageFills.length - 1];
  const ref = typeof topImage.imageRef === 'string' && topImage.imageRef ? topImage.imageRef : null;
  if (!ref) return { kind: 'complex-png', imageRef: null };
  return { kind: 'pure-ref', imageRef: ref };
}

/**
 * 对单个 Figma 节点执行四级分类闸门判定。
 * @param {any} node
 * @param {{ isRoot?: boolean }} [options]
 * @returns {NodeGate}
 */
export function classifyFigmaNode(node, options = {}) {
  const isRoot = options.isRoot === true;
  if (!node || node.visible === false) return 'SKIP';

  const fills = getVisibleFills(node);
  const effects = getVisibleEffects(node);
  const hasAngularOrDiamond = fills.some(f => COMPLEX_GRADIENT_TYPES.has(f.type));
  const hasLayerBlur = effects.some(e => e.type === 'LAYER_BLUR');
  const hasComplexBlend = Boolean(node.blendMode && COMPLEX_BLEND_MODES.has(node.blendMode));
  const imgFill = analyzeImageFill(node);

  // 1. 根节点绝不整图降级为 Gate A/B（保持可编辑 HTML 骨架）
  if (isRoot) {
    if (node.layoutMode === 'HORIZONTAL' || node.layoutMode === 'VERTICAL') {
      return 'GATE_C_FLEX';
    }
    return 'GATE_D_FREE';
  }

  // 2. Gate B — 光栅 2x PNG 闸门
  if (hasAngularOrDiamond) return 'GATE_B_PNG';
  if (hasLayerBlur && hasComplexBlend) return 'GATE_B_PNG';
  if (imgFill.kind === 'complex-png') return 'GATE_B_PNG';

  // 3. 叶子文本
  if (node.type === 'TEXT') return 'TEXT';

  // 4. 简单纯图节点（无子节点或仅装饰容器）直接使用 imageRef 原图
  const children = Array.isArray(node.children) ? node.children.filter((/** @type {any} */ c) => c && c.visible !== false) : [];
  if (imgFill.kind === 'pure-ref' && children.length === 0) {
    return 'IMAGE_REF';
  }

  // 5. Gate A — 独立 SVG 矢量图元
  if (ALWAYS_SVG_TYPES.has(node.type)) return 'GATE_A_SVG';
  if (node.type === 'ELLIPSE' && isPartialArcEllipse(node)) return 'GATE_A_SVG';

  // 6. 容器级启发式（插画 → Gate B；图标 / 矢量蒙版 → Gate A）
  if (CONTAINER_TYPES.has(node.type) && children.length > 0) {
    const stats = inspectSubtree(node);
    const bbox = node.absoluteBoundingBox;
    const width = Number(bbox?.width ?? node.size?.x ?? 0);
    const height = Number(bbox?.height ?? node.size?.y ?? 0);

    // 大面积复杂插画（矢量路径 > 40 且无多段业务文本）→ Gate B 2x PNG
    if (stats.vectorCount > MAX_ILLUSTRATION_VECTOR_PATHS && stats.textCount <= 1 && stats.totalTextChars <= 16) {
      return 'GATE_B_PNG';
    }

    // 非矩形矢量蒙版装饰组（无复杂业务表单文案）
    if (hasNonRectVectorMask(node) && stats.textCount === 0) {
      return stats.hasImageFill || stats.hasComplexBlend || stats.hasComplexGradient ? 'GATE_B_PNG' : 'GATE_A_SVG';
    }

    // 紧凑图标容器（≤ 128px 且纯矢量无文案，或名称命中图标语义且无多段业务文本）
    const isCompact = width > 0 && height > 0 && width <= MAX_ICON_COMPACT_PX && height <= MAX_ICON_COMPACT_PX;
    const nameLooksLikeIcon = typeof node.name === 'string' && ICON_NAME_RE.test(node.name);
    const isPureVectorGroup = stats.vectorCount > 0 && stats.textCount === 0 && !stats.hasImageFill;
    if (isPureVectorGroup && (isCompact || nameLooksLikeIcon)) {
      return stats.hasComplexGradient ? 'GATE_B_PNG' : 'GATE_A_SVG';
    }
    if (nameLooksLikeIcon && isCompact && stats.textCount === 0 && !stats.hasImageFill && (stats.vectorCount > 0 || stats.nonVectorPrimitives > 0)) {
      return stats.hasComplexGradient ? 'GATE_B_PNG' : 'GATE_A_SVG';
    }
  }

  // 7. Gate C — Auto Layout Flexbox
  if (node.layoutMode === 'HORIZONTAL' || node.layoutMode === 'VERTICAL') {
    return 'GATE_C_FLEX';
  }

  // 8. Gate D — 自由定位容器 / GROUP / 基础几何形状
  return 'GATE_D_FREE';
}

/**
 * 提取单个节点上的简单 1-to-1 Prototype 页面导航跳转（兼容 `transitionNodeID` 与 `reactions`）。
 * @param {any} node
 * @returns {string | null}
 */
function extractNavigateTargetId(node) {
  if (typeof node?.transitionNodeID === 'string' && node.transitionNodeID.trim()) {
    return node.transitionNodeID.trim();
  }
  const reactions = Array.isArray(node?.reactions) ? node.reactions : [];
  for (const reaction of reactions) {
    const actions = Array.isArray(reaction?.actions)
      ? reaction.actions
      : (reaction?.action ? [reaction.action] : []);
    for (const action of actions) {
      if (
        action
        && action.type === 'NODE'
        && action.navigation === 'NAVIGATE'
        && typeof action.destinationId === 'string'
        && action.destinationId.trim()
      ) {
        return action.destinationId.trim();
      }
    }
  }
  return null;
}

/**
 * 遍历整棵顶层 Frame AST，计算全部节点的 Gate 分类并汇总导出资源与 Prototype 跳转清单。
 * @param {any} rootFrame
 */
export function collectFrameExportPlan(rootFrame) {
  /** @type {Map<string, NodeGate>} */
  const gateMap = new Map();
  /** @type {Set<string>} */
  const svgSet = new Set();
  /** @type {Set<string>} */
  const pngSet = new Set();
  /** @type {Set<string>} */
  const imageRefSet = new Set();
  /** @type {Array<{ sourceFigmaId: string, targetFigmaId: string, label: string }>} */
  const prototypeLinks = [];

  /**
   * @param {any} node
   * @param {boolean} isRoot
   */
  function visit(node, isRoot) {
    if (!node || node.visible === false) return;
    const nodeId = String(node.id ?? '');
    const gate = classifyFigmaNode(node, { isRoot });
    if (nodeId) gateMap.set(nodeId, gate);

    if (!isRoot && nodeId) {
      const targetFigmaId = extractNavigateTargetId(node);
      if (targetFigmaId) {
        prototypeLinks.push({
          sourceFigmaId: nodeId,
          targetFigmaId,
          label: typeof node.name === 'string' ? node.name.trim() : '',
        });
      }
    }

    if (gate === 'SKIP') return;
    if (gate === 'GATE_A_SVG') {
      if (nodeId) svgSet.add(nodeId);
      return; // 整棵子树合并切 SVG，停止下钻
    }
    if (gate === 'GATE_B_PNG') {
      if (nodeId) pngSet.add(nodeId);
      return; // 整棵子树合并切 2x PNG，停止下钻
    }
    if (gate === 'IMAGE_REF') {
      const img = analyzeImageFill(node);
      if (img.imageRef) imageRefSet.add(img.imageRef);
      return;
    }

    // 容器本身若带 IMAGE fill 也收集其 imageRef
    const containerImg = analyzeImageFill(node);
    if (containerImg.kind === 'pure-ref' && containerImg.imageRef) {
      imageRefSet.add(containerImg.imageRef);
    }

    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) {
      visit(child, false);
    }
  }

  visit(rootFrame, true);

  return {
    gateMap,
    svgNodeIds: Array.from(svgSet),
    pngNodeIds: Array.from(pngSet),
    imageRefs: Array.from(imageRefSet),
    prototypeLinks,
  };
}

/**
 * 提取单个节点及其子树的规范化结构指纹（仅剥离实例前缀 ID，非实例自定义矢量保留自身 ID 防路径碰撞）。
 * @param {any} node
 * @param {{ x: number, y: number }} rootBox
 * @returns {any}
 */
function canonicalSvgShape(node, rootBox) {
  if (!node || node.visible === false) return null;
  const b = node.absoluteBoundingBox || {};
  const rawId = String(node.id || '');
  const idTail = rawId.includes(';')
    ? rawId.split(';').slice(1).join(';')
    : (node.componentId ? '' : rawId);
  return {
    t: node.type,
    c: node.componentId || null,
    it: idTail || null,
    x: Math.round(((b.x || 0) - (rootBox.x || 0)) * 10),
    y: Math.round(((b.y || 0) - (rootBox.y || 0)) * 10),
    w: Math.round((b.width || 0) * 10),
    h: Math.round((b.height || 0) * 10),
    r: Math.round((node.rotation || 0) * 100),
    op: node.opacity ?? 1,
    bm: node.blendMode || null,
    cr: node.cornerRadius ?? node.rectangleCornerRadii ?? null,
    f: node.fills || null,
    s: node.strokes || null,
    sw: node.strokeWeight ?? null,
    sa: node.strokeAlign || null,
    ef: node.effects || null,
    ch: typeof node.characters === 'string' ? node.characters : null,
    kids: Array.isArray(node.children)
      ? node.children.map((/** @type {any} */ k) => canonicalSvgShape(k, rootBox)).filter(Boolean)
      : null,
  };
}

/**
 * 对跨 Frame 重复出现的相同组件实例/图标做无损结构去重，仅向 Figma 请求唯一代表节点。
 * @param {any[]} frames
 * @param {string[]} svgNodeIds
 * @returns {{ uniqueSvgIds: string[], aliasToRepresentative: Map<string, string> }}
 */
export function deduplicateSvgNodeIds(frames, svgNodeIds) {
  /** @type {Map<string, any>} */
  const nodeIndex = new Map();
  /** @param {any} cur */
  const indexTree = cur => {
    if (!cur) return;
    if (cur.id) nodeIndex.set(String(cur.id), cur);
    if (Array.isArray(cur.children)) {
      for (const child of cur.children) indexTree(child);
    }
  };
  for (const frame of frames) indexTree(frame);

  /** @type {Map<string, string>} */
  const fpToRep = new Map();
  /** @type {Map<string, string>} */
  const aliasToRepresentative = new Map();
  /** @type {string[]} */
  const uniqueSvgIds = [];

  for (const id of svgNodeIds) {
    const node = nodeIndex.get(id);
    if (!node) {
      uniqueSvgIds.push(id);
      aliasToRepresentative.set(id, id);
      continue;
    }
    const box = node.absoluteBoundingBox || { x: 0, y: 0 };
    const fp = createHash('sha1').update(JSON.stringify(canonicalSvgShape(node, box))).digest('hex').slice(0, 20);
    const existing = fpToRep.get(fp);
    if (existing) {
      aliasToRepresentative.set(id, existing);
    } else {
      fpToRep.set(fp, id);
      uniqueSvgIds.push(id);
      aliasToRepresentative.set(id, id);
    }
  }
  return { uniqueSvgIds, aliasToRepresentative };
}
