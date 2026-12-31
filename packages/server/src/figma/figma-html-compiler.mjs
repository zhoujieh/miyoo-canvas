// @ts-check
/**
 * Figma 顶层 Frame → 独立干净 HTML5 文件编译器：
 * - 与 Worker 1A 契约 100% 对齐：根节点 `data-miyoo-node="root"`，子节点 `data-miyoo-node="n-<sanitizedFigmaId>"`；
 * - `</head>` 前固定预置 `<style id="miyoo-frame-overrides" data-miyoo-json="{}"></style>`；
 * - Gate A（SVG）与 Gate B（2x PNG）一律以 `<img src="../assets/figma/...">` 独立嵌入，彻底物理隔离 SVG `<defs>` ID 作用域；
 * - 所有文本与属性严格 HTML 转义，零 `<script>`、零 `on*=` 内联事件。
 */

import { createHash } from 'node:crypto';
import { analyzeImageFill, collectFrameExportPlan, getVisibleFills } from './figma-compiler-gates.mjs';
import {
  buildAutoLayoutContainerStyles,
  buildNodePlacementStyles,
  getNodeBox,
  toMiyooNodeAttr,
} from './figma-compiler-layout.mjs';
import {
  buildBackgroundFillsStyles,
  buildBorderRadiusStyles,
  buildStrokeAndEffectsStyles,
  buildTextNodeStylesAndHtml,
  escapeHtmlText,
  serializeCssDeclarations,
} from './figma-compiler-paint-text.mjs';

const FRAME_ID_RE = /^frame-[a-z0-9][a-z0-9_-]{1,56}$/;
const CANVAS_ID_RE = /^[a-z][a-z0-9_-]{1,63}$/;

/**
 * 清洗并校验图片 `src` 相对路径，严禁 `javascript:` / `data:text/html` 等不安全协议。
 * @param {string} rawPath
 * @returns {string}
 */
function sanitizeAssetSrc(rawPath) {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return '';
  if (/^(?:javascript|vbscript|data):/i.test(trimmed)) return '';
  return trimmed.replace(/["'<>\\\r\n]/g, '');
}

/**
 * 生成符合 Worker 1A 契约（`/^frame-[a-z0-9][a-z0-9_-]{1,56}$/`）且项目内唯一的 `frameId`。
 * @param {string} fileKey
 * @param {string} figmaNodeId
 * @param {Set<string>} [usedIds]
 * @returns {string}
 */
export function buildSafeFrameId(fileKey, figmaNodeId, usedIds) {
  const keySlug = String(fileKey ?? 'figma').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'figma';
  const nodeSlug = String(figmaNodeId ?? '0').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'node';
  const digest = createHash('sha1').update(`${fileKey}:${figmaNodeId}`).digest('hex').slice(0, 8);
  let base = `frame-fig-${keySlug}-${nodeSlug}-${digest}`.slice(0, 56).replace(/-+$/g, '');
  if (!FRAME_ID_RE.test(base)) {
    base = `frame-fig-${digest}`;
  }
  let candidate = base;
  let seq = 2;
  while (usedIds && usedIds.has(candidate)) {
    const suffix = `-${seq}`;
    candidate = `${base.slice(0, 56 - suffix.length)}${suffix}`;
    seq += 1;
  }
  if (usedIds) usedIds.add(candidate);
  return candidate;
}

/**
 * 生成符合 `canvas.schema.json` `$defs/id`（`/^[a-z][a-z0-9_-]{1,63}$/`）的唯一画布节点 ID。
 * @param {string} prefix
 * @param {string} seed
 * @param {Set<string>} [usedIds]
 * @returns {string}
 */
export function buildSafeCanvasId(prefix, seed, usedIds) {
  const cleanPrefix = String(prefix || 'fig').toLowerCase().replace(/[^a-z0-9_-]/g, '').replace(/^[^a-z]+/, '') || 'fig';
  const slug = String(seed || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24);
  const hash = createHash('sha1').update(`${prefix}:${seed}`).digest('hex').slice(0, 8);
  let base = `${cleanPrefix}-${slug ? `${slug}-` : ''}${hash}`.slice(0, 60).replace(/-+$/g, '');
  if (!CANVAS_ID_RE.test(base)) {
    base = `fig-${hash}`;
  }
  let candidate = base;
  let seq = 2;
  while (usedIds && usedIds.has(candidate)) {
    const suffix = `-${seq}`;
    candidate = `${base.slice(0, 60 - suffix.length)}${suffix}`;
    seq += 1;
  }
  if (usedIds) usedIds.add(candidate);
  return candidate;
}

/**
 * 生成 `canvas/assets/figma/` 下的确定性相对文件名（`<fileKey8>-<safeNodeId>.<ext>`）。
 * @param {string} fileKey
 * @param {string} keyPart
 * @param {'svg' | 'png' | 'jpg' | 'webp'} ext
 * @returns {string}
 */
export function buildFigmaAssetFilename(fileKey, keyPart, ext) {
  const prefix = String(fileKey || 'fig').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'fig';
  const safe = String(keyPart || 'asset').replace(/[^A-Za-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  const shortHash = createHash('sha1').update(`${fileKey}:${keyPart}`).digest('hex').slice(0, 8);
  return `${prefix}-${safe || 'node'}-${shortHash}.${ext}`;
}

/**
 * 渲染 Gate A/B（SVG/PNG 切图）与 IMAGE_REF 叶子节点。
 * @param {{ node: any, gate: string, nodeId: string, nodeAttr: string, safeAlt: string, zIndexStyle: Record<string, string>, ctx: any }} params
 * @returns {string}
 */
function renderLeafMediaNode({ node, gate, nodeId, nodeAttr, safeAlt, zIndexStyle, ctx }) {
  if (gate === 'GATE_A_SVG' || gate === 'GATE_B_PNG') {
    const src = sanitizeAssetSrc(ctx.assetsByNodeId[nodeId] ?? '');
    const placement = buildNodePlacementStyles({
      node, parent: ctx.parent, parentGate: ctx.parentGate, isRoot: false, isAssetImage: true, isText: false,
    });
    const styleAttr = escapeHtmlText(serializeCssDeclarations({
      ...placement, ...zIndexStyle, display: 'block', 'object-fit': 'contain', 'pointer-events': 'auto',
    }));
    return src
      ? `<img data-miyoo-node="${escapeHtmlText(nodeAttr)}" src="${escapeHtmlText(src)}" alt="${safeAlt}" draggable="false" style="${styleAttr}" />`
      : `<div data-miyoo-node="${escapeHtmlText(nodeAttr)}" role="img" aria-label="${safeAlt}" style="${styleAttr}"></div>`;
  }

  const imgInfo = analyzeImageFill(node);
  const src = imgInfo.imageRef ? sanitizeAssetSrc(ctx.imageRefPaths[imgInfo.imageRef] ?? '') : '';
  const topImg = getVisibleFills(node).filter(f => f.type === 'IMAGE').pop();
  const placement = buildNodePlacementStyles({
    node, parent: ctx.parent, parentGate: ctx.parentGate, isRoot: false, isAssetImage: false, isText: false,
  });
  const radius = buildBorderRadiusStyles(node);
  const { styles: strokeEffects } = buildStrokeAndEffectsStyles(node);
  const styleAttr = escapeHtmlText(serializeCssDeclarations({
    ...placement, ...zIndexStyle, ...radius, ...strokeEffects, display: 'block', 'object-fit': topImg?.scaleMode === 'FIT' ? 'contain' : 'cover',
  }));
  return src
    ? `<img data-miyoo-node="${escapeHtmlText(nodeAttr)}" src="${escapeHtmlText(src)}" alt="${safeAlt}" draggable="false" style="${styleAttr}" />`
    : `<div data-miyoo-node="${escapeHtmlText(nodeAttr)}" role="img" aria-label="${safeAlt}" style="${styleAttr}"></div>`;
}

/**
 * 递归将单个 Figma 节点渲染为受控 HTML 片段。
 * @param {any} node
 * @param {{ parent: any, parentGate: string | null, isRoot: boolean, zIndex?: number, gateMap: Map<string, string>, assetsByNodeId: Record<string, string>, imageRefPaths: Record<string, string>, nonSystemFonts: Set<string>, counters: { nodes: number } }} ctx
 * @returns {string}
 */
function renderFigmaNode(node, ctx) {
  if (!node || node.visible === false) return '';
  const nodeId = String(node.id ?? '');
  const gate = ctx.gateMap.get(nodeId) ?? (ctx.isRoot ? 'GATE_D_FREE' : 'GATE_D_FREE');
  if (gate === 'SKIP') return '';

  ctx.counters.nodes += 1;
  const nodeAttr = toMiyooNodeAttr(nodeId, ctx.isRoot);
  const safeAlt = escapeHtmlText(typeof node.name === 'string' ? node.name : '');
  /** @type {Record<string, string>} */
  const zIndexStyle = Number.isInteger(ctx.zIndex) ? { 'z-index': String(ctx.zIndex) } : {};

  if (gate === 'GATE_A_SVG' || gate === 'GATE_B_PNG' || gate === 'IMAGE_REF') {
    return renderLeafMediaNode({ node, gate, nodeId, nodeAttr, safeAlt, zIndexStyle, ctx });
  }

  // 3. 文本节点
  if (gate === 'TEXT') {
    const parentIsFlex = ctx.parentGate === 'GATE_C_FLEX';
    const parentDir = ctx.parent?.layoutMode === 'HORIZONTAL' ? 'HORIZONTAL' : 'VERTICAL';
    const placement = buildNodePlacementStyles({
      node,
      parent: ctx.parent,
      parentGate: ctx.parentGate,
      isRoot: false,
      isAssetImage: false,
      isText: true,
    });
    const { styles: strokeEffects } = buildStrokeAndEffectsStyles(node);
    const { styles: textStyles, innerHtml } = buildTextNodeStylesAndHtml(node, {
      parentIsFlex,
      parentDir,
      nonSystemFonts: ctx.nonSystemFonts,
    });
    const styleObj = {
      ...placement,
      ...zIndexStyle,
      ...strokeEffects,
      ...textStyles,
    };
    const styleAttr = escapeHtmlText(serializeCssDeclarations(styleObj));
    return `<div data-miyoo-node="${escapeHtmlText(nodeAttr)}" style="${styleAttr}">${innerHtml}</div>`;
  }

  // 4. 容器节点（Gate C Auto Layout Flex / Gate D 自由容器 / GROUP / 几何矩形与圆形）
  const { styles: strokeEffects, paddingDeduction } = buildStrokeAndEffectsStyles(node);
  const placement = buildNodePlacementStyles({
    node,
    parent: ctx.parent,
    parentGate: ctx.parentGate,
    isRoot: ctx.isRoot,
    isAssetImage: false,
    isText: false,
  });
  const fillsStyles = buildBackgroundFillsStyles(node, { imageRefPaths: ctx.imageRefPaths });
  const radiusStyles = buildBorderRadiusStyles(node);
  const flexStyles = gate === 'GATE_C_FLEX'
    ? buildAutoLayoutContainerStyles(node, paddingDeduction)
    : {};
  const visibleChildren = (Array.isArray(node.children) ? node.children : [])
    .filter((/** @type {any} */ child) => child && child.visible !== false);
  const needsFlexStacking = gate === 'GATE_C_FLEX'
    && (node.itemReverseZIndex === true || visibleChildren.some((/** @type {any} */ c) => c.layoutPositioning === 'ABSOLUTE'));

  /** @type {Record<string, string>} */
  const isolationStyle = needsFlexStacking ? { isolation: 'isolate' } : {};
  const styleObj = {
    ...placement,
    ...zIndexStyle,
    ...flexStyles,
    ...isolationStyle,
    ...fillsStyles,
    ...radiusStyles,
    ...strokeEffects,
  };
  const styleAttr = escapeHtmlText(serializeCssDeclarations(styleObj));

  const childHtml = visibleChildren
    .map((/** @type {any} */ child, /** @type {number} */ idx) => renderFigmaNode(child, {
      ...ctx,
      parent: node,
      parentGate: gate,
      isRoot: false,
      zIndex: needsFlexStacking
        ? (node.itemReverseZIndex === true ? (visibleChildren.length - idx) : (idx + 1))
        : undefined,
    }))
    .filter(Boolean)
    .join('\n');

  if (!childHtml) {
    return `<div data-miyoo-node="${escapeHtmlText(nodeAttr)}" style="${styleAttr}"></div>`;
  }
  return `<div data-miyoo-node="${escapeHtmlText(nodeAttr)}" style="${styleAttr}">\n${childHtml}\n</div>`;
}

/**
 * 将单个顶层 Figma Frame 编译为完整独立 HTML5 文档字符串。
 * @param {any} frameNode
 * @param {{ assetsByNodeId?: Record<string, string>, imageRefPaths?: Record<string, string>, title?: string, plan?: ReturnType<typeof collectFrameExportPlan> }} [options]
 */
export function compileFigmaFrameToHtml(frameNode, options = {}) {
  const plan = options.plan ?? collectFrameExportPlan(frameNode);
  const assetsByNodeId = options.assetsByNodeId ?? {};
  const imageRefPaths = options.imageRefPaths ?? {};
  /** @type {Set<string>} */
  const nonSystemFonts = new Set();
  const counters = { nodes: 0 };

  const rootBox = getNodeBox(frameNode, false);
  const width = Math.max(1, Math.round(rootBox.width || 375));
  const height = Math.max(1, Math.round(rootBox.height || 812));
  const title = typeof options.title === 'string' && options.title.trim()
    ? options.title.trim()
    : String(frameNode?.name || 'Figma Frame');

  const bodyMarkup = renderFigmaNode(frameNode, {
    parent: null,
    parentGate: null,
    isRoot: true,
    gateMap: plan.gateMap,
    assetsByNodeId,
    imageRefPaths,
    nonSystemFonts,
    counters,
  });

  const html = [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    `  <title>${escapeHtmlText(title)}</title>`,
    '  <style>',
    '    *, *::before, *::after { box-sizing: border-box; }',
    '    html, body { margin: 0; padding: 0; -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility; }',
    '    img { max-width: none; }',
    '  </style>',
    '  <style id="miyoo-frame-overrides" data-miyoo-json="{}"></style>',
    '</head>',
    '<body>',
    bodyMarkup,
    '</body>',
    '</html>',
    '',
  ].join('\n');

  return {
    html,
    width,
    height,
    nonSystemFonts: Array.from(nonSystemFonts),
    prototypeLinks: plan.prototypeLinks,
    nodeCount: counters.nodes,
  };
}
