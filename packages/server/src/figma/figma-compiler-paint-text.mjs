// @ts-check
/**
 * Figma → HTML 外观、描边三态、多重填充/特效与富文本编译器：
 * - `strokeAlign` 三态零偏移：`INSIDE` 等宽实线用 `inset box-shadow`，不等边/虚线用 `border` 并返回 `paddingDeduction`；`OUTSIDE` 用外 `box-shadow`；`CENTER` 用 `outline` + 负 `outline-offset`；
 * - 多重 `fills` 逆序叠层（`.filter(visible).reverse()`），线性渐变角度按节点宽高比换算；
 * - 多重 `effects`（`DROP_SHADOW`/`INNER_SHADOW`）与描边 shadow 合并进同一条 `box-shadow`；
 * - 文本防误换行：`WIDTH_AND_HEIGHT` 单行必加 `white-space: nowrap; width: auto`，`HEIGHT` 留 `+1px` 亚像素余量，`TRUNCATE` 映射 `-webkit-line-clamp`；
 * - 完整处理 `characterStyleOverrides` + `styleOverrideTable` 切分 `<span data-miyoo-span>` 并收集非系统字体清单。
 */

import { getVisibleEffects, getVisibleFills } from './figma-compiler-gates.mjs';
import { formatPx, getNodeBox } from './figma-compiler-layout.mjs';

const SYSTEM_FONT_FAMILIES = new Set([
  'pingfang sc',
  'pingfang tc',
  'pingfang hk',
  'sf pro',
  'sf pro text',
  'sf pro display',
  'sf mono',
  '-apple-system',
  'blinkmacsystemfont',
  'helvetica',
  'helvetica neue',
  'arial',
  'microsoft yahei',
  'hiragino sans gb',
  'noto sans sc',
  'inter',
  'roboto',
  'system-ui',
  'sans-serif',
  'serif',
  'monospace',
]);

/**
 * HTML 文本内容严格转义。
 * @param {unknown} text
 * @returns {string}
 */
export function escapeHtmlText(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 将 Figma `{ r, g, b, a }` 转为 CSS 颜色字符串。
 * @param {{ r?: number, g?: number, b?: number, a?: number } | null | undefined} color
 * @param {number} [opacity]
 * @returns {string}
 */
export function figmaColorToCss(color, opacity = 1) {
  if (!color || typeof color !== 'object') return 'transparent';
  const r = Math.round(Math.min(1, Math.max(0, Number(color.r ?? 0))) * 255);
  const g = Math.round(Math.min(1, Math.max(0, Number(color.g ?? 0))) * 255);
  const b = Math.round(Math.min(1, Math.max(0, Number(color.b ?? 0))) * 255);
  const baseA = color.a === undefined ? 1 : Math.min(1, Math.max(0, Number(color.a)));
  const a = Math.round(baseA * Math.min(1, Math.max(0, opacity)) * 1000) / 1000;
  if (a >= 0.999) {
    return `rgb(${r}, ${g}, ${b})`;
  }
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

/**
 * 根据 `gradientHandlePositions` 与节点真实像素宽高计算 CSS `linear-gradient` 角度与色标。
 * @param {any} fill
 * @param {number} width
 * @param {number} height
 * @returns {string}
 */
export function buildLinearGradientCss(fill, width, height) {
  const handles = Array.isArray(fill?.gradientHandlePositions) ? fill.gradientHandlePositions : [];
  const p0 = handles[0] ?? { x: 0.5, y: 0 };
  const p1 = handles[1] ?? { x: 0.5, y: 1 };
  const w = width > 0 ? width : 1;
  const h = height > 0 ? height : 1;
  const dx = (Number(p1.x ?? 0) - Number(p0.x ?? 0)) * w;
  const dy = (Number(p1.y ?? 0) - Number(p0.y ?? 0)) * h;
  const rawDeg = (Math.atan2(dy, dx) * 180) / Math.PI + 90;
  const deg = Math.round((((rawDeg % 360) + 360) % 360) * 100) / 100;

  const fillOpacity = fill?.opacity === undefined ? 1 : Number(fill.opacity);
  const stops = (Array.isArray(fill?.gradientStops) ? fill.gradientStops : []).map((/** @type {any} */ s) => {
    const pct = Math.round(Math.min(1, Math.max(0, Number(s.position ?? 0))) * 10000) / 100;
    return `${figmaColorToCss(s.color, fillOpacity)} ${pct}%`;
  });
  if (stops.length === 0) return 'linear-gradient(transparent, transparent)';
  return `linear-gradient(${deg}deg, ${stops.join(', ')})`;
}

/**
 * 生成 CSS `radial-gradient`。
 * @param {any} fill
 * @returns {string}
 */
function buildRadialGradientCss(fill) {
  const handles = Array.isArray(fill?.gradientHandlePositions) ? fill.gradientHandlePositions : [];
  const center = handles[0] ?? { x: 0.5, y: 0.5 };
  const cx = Math.round(Number(center.x ?? 0.5) * 10000) / 100;
  const cy = Math.round(Number(center.y ?? 0.5) * 10000) / 100;
  const fillOpacity = fill?.opacity === undefined ? 1 : Number(fill.opacity);
  const stops = (Array.isArray(fill?.gradientStops) ? fill.gradientStops : []).map((/** @type {any} */ s) => {
    const pct = Math.round(Math.min(1, Math.max(0, Number(s.position ?? 0))) * 10000) / 100;
    return `${figmaColorToCss(s.color, fillOpacity)} ${pct}%`;
  });
  if (stops.length === 0) return 'radial-gradient(transparent, transparent)';
  return `radial-gradient(circle at ${cx}% ${cy}%, ${stops.join(', ')})`;
}

/**
 * 将容器多重 `fills` 逆序叠层编译为 CSS 背景属性。
 * @param {any} node
 * @param {{ imageRefPaths?: Record<string, string> }} [options]
 * @returns {Record<string, string>}
 */
export function buildBackgroundFillsStyles(node, options = {}) {
  const fills = getVisibleFills(node);
  if (fills.length === 0) return {};

  const box = getNodeBox(node, false);
  const imageRefPaths = options.imageRefPaths ?? {};

  // 单纯色直接输出 background-color（方便 StyleInspector 改背景色）
  if (fills.length === 1 && fills[0].type === 'SOLID') {
    const opacity = fills[0].opacity === undefined ? 1 : Number(fills[0].opacity);
    return { 'background-color': figmaColorToCss(fills[0].color, opacity) };
  }

  // Figma fills 自底向上；CSS background-image 自顶向下，必须 reverse()
  const reversed = [...fills].reverse();
  /** @type {string[]} */
  const layers = [];
  /** @type {string[]} */
  const sizes = [];

  for (const fill of reversed) {
    const opacity = fill.opacity === undefined ? 1 : Number(fill.opacity);
    if (fill.type === 'SOLID') {
      const cssColor = figmaColorToCss(fill.color, opacity);
      layers.push(`linear-gradient(${cssColor}, ${cssColor})`);
      sizes.push('100% 100%');
    } else if (fill.type === 'GRADIENT_LINEAR') {
      layers.push(buildLinearGradientCss(fill, box.width, box.height));
      sizes.push('100% 100%');
    } else if (fill.type === 'GRADIENT_RADIAL') {
      layers.push(buildRadialGradientCss(fill));
      sizes.push('100% 100%');
    } else if (fill.type === 'IMAGE' && typeof fill.imageRef === 'string' && imageRefPaths[fill.imageRef]) {
      const safeUrl = imageRefPaths[fill.imageRef].replace(/["'()\\\r\n]/g, '');
      layers.push(`url("${safeUrl}")`);
      sizes.push(fill.scaleMode === 'FIT' ? 'contain' : 'cover');
    }
  }

  if (layers.length === 0) return {};
  return {
    'background-image': layers.join(', '),
    'background-size': sizes.join(', '),
    'background-position': layers.map(() => 'center').join(', '),
    'background-repeat': layers.map(() => 'no-repeat').join(', '),
  };
}

/**
 * 编译圆角属性（支持四边独立圆角与圆形 `ELLIPSE`）。
 * @param {any} node
 * @returns {Record<string, string>}
 */
export function buildBorderRadiusStyles(node) {
  if (node?.type === 'ELLIPSE') {
    return { 'border-radius': '50%' };
  }
  if (Array.isArray(node?.rectangleCornerRadii) && node.rectangleCornerRadii.length === 4) {
    const [tl, tr, br, bl] = node.rectangleCornerRadii.map((/** @type {any} */ v) => Number(v ?? 0));
    if (tl > 0 || tr > 0 || br > 0 || bl > 0) {
      return { 'border-radius': `${formatPx(tl)} ${formatPx(tr)} ${formatPx(br)} ${formatPx(bl)}` };
    }
  }
  const radius = Number(node?.cornerRadius ?? 0);
  if (Number.isFinite(radius) && radius > 0) {
    return { 'border-radius': formatPx(radius) };
  }
  return {};
}

/**
 * 编译 `strokeAlign` 三态零偏移描边与 `effects`（投影/内阴影合并进同一条 `box-shadow`，模糊转 `backdrop-filter`/`filter`）。
 * @param {any} node
 * @returns {{ styles: Record<string, string>, paddingDeduction: { top: number, right: number, bottom: number, left: number } }}
 */
export function buildStrokeAndEffectsStyles(node) {
  /** @type {Record<string, string>} */
  const styles = {};
  const paddingDeduction = { top: 0, right: 0, bottom: 0, left: 0 };
  /** @type {string[]} */
  const shadows = [];

  // 1. 解析可见描边
  const visibleStrokes = Array.isArray(node?.strokes)
    ? node.strokes.filter((/** @type {any} */ s) => s && s.visible !== false && s.type === 'SOLID')
    : [];
  const topStroke = visibleStrokes.length > 0 ? visibleStrokes[visibleStrokes.length - 1] : null;
  const strokeWeight = Number(node?.strokeWeight ?? 0);
  const ind = node?.individualStrokeWeights;
  const hasIndividual = Boolean(
    ind
    && typeof ind === 'object'
    && (ind.top !== ind.right || ind.right !== ind.bottom || ind.bottom !== ind.left),
  );
  const hasDashes = Array.isArray(node?.strokeDashes) && node.strokeDashes.some((/** @type {any} */ d) => Number(d) > 0);

  if (topStroke && (strokeWeight > 0 || hasIndividual)) {
    const color = figmaColorToCss(topStroke.color, topStroke.opacity === undefined ? 1 : Number(topStroke.opacity));
    const align = node.strokeAlign || 'INSIDE';
    const lineStyle = hasDashes ? 'dashed' : 'solid';

    if (align === 'OUTSIDE') {
      const w = hasIndividual ? Math.max(Number(ind.top ?? 0), Number(ind.right ?? 0), Number(ind.bottom ?? 0), Number(ind.left ?? 0)) : strokeWeight;
      if (w > 0) shadows.push(`0 0 0 ${formatPx(w)} ${color}`);
    } else if (align === 'CENTER') {
      const w = strokeWeight > 0 ? strokeWeight : Number(ind?.top ?? 1);
      if (w > 0) {
        styles.outline = `${formatPx(w)} ${lineStyle} ${color}`;
        styles['outline-offset'] = formatPx(-(w / 2));
      }
    } else if (!hasIndividual && !hasDashes) {
      // INSIDE 等宽纯色：inset box-shadow 完全零布局偏移
      shadows.push(`inset 0 0 0 ${formatPx(strokeWeight)} ${color}`);
    } else {
      // INSIDE 不等边或虚线：使用 border 并在布局期扣减对应 padding
      const t = hasIndividual ? Number(ind.top ?? 0) : strokeWeight;
      const r = hasIndividual ? Number(ind.right ?? 0) : strokeWeight;
      const b = hasIndividual ? Number(ind.bottom ?? 0) : strokeWeight;
      const l = hasIndividual ? Number(ind.left ?? 0) : strokeWeight;
      if (t > 0) { styles['border-top'] = `${formatPx(t)} ${lineStyle} ${color}`; paddingDeduction.top = t; }
      if (r > 0) { styles['border-right'] = `${formatPx(r)} ${lineStyle} ${color}`; paddingDeduction.right = r; }
      if (b > 0) { styles['border-bottom'] = `${formatPx(b)} ${lineStyle} ${color}`; paddingDeduction.bottom = b; }
      if (l > 0) { styles['border-left'] = `${formatPx(l)} ${lineStyle} ${color}`; paddingDeduction.left = l; }
    }
  }

  // 2. 解析 effects 并与描边 shadow 合并
  const effects = getVisibleEffects(node);
  for (const effect of effects) {
    if (effect.type === 'DROP_SHADOW' || effect.type === 'INNER_SHADOW') {
      const ox = formatPx(Number(effect.offset?.x ?? 0));
      const oy = formatPx(Number(effect.offset?.y ?? 0));
      const blur = formatPx(Math.max(0, Number(effect.radius ?? 0)));
      const spread = formatPx(Number(effect.spread ?? 0));
      const color = figmaColorToCss(effect.color, 1);
      const prefix = effect.type === 'INNER_SHADOW' ? 'inset ' : '';
      shadows.push(`${prefix}${ox} ${oy} ${blur} ${spread} ${color}`);
    } else if (effect.type === 'BACKGROUND_BLUR' && Number(effect.radius) > 0) {
      const blurVal = `blur(${formatPx(Number(effect.radius) / 2)})`;
      styles['backdrop-filter'] = blurVal;
      styles['-webkit-backdrop-filter'] = blurVal;
    } else if (effect.type === 'LAYER_BLUR' && Number(effect.radius) > 0) {
      styles.filter = `blur(${formatPx(Number(effect.radius) / 2)})`;
    }
  }

  if (shadows.length > 0) {
    styles['box-shadow'] = shadows.join(', ');
  }

  return { styles, paddingDeduction };
}

/**
 * 构建带苹方/系统无衬线回退的字体栈，并记录非系统字体名称。
 * @param {string | undefined} rawFamily
 * @param {Set<string>} [nonSystemFonts]
 * @returns {string}
 */
export function buildFontFamilyStack(rawFamily, nonSystemFonts) {
  const family = typeof rawFamily === 'string' ? rawFamily.trim().replace(/["';<>]/g, '') : '';
  const fallback = "'PingFang SC', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', 'Microsoft YaHei', sans-serif";
  if (!family) return fallback;
  if (nonSystemFonts && !SYSTEM_FONT_FAMILIES.has(family.toLowerCase())) {
    nonSystemFonts.add(family);
  }
  return `'${family}', ${fallback}`;
}

/**
 * 将文本基础样式/差异覆盖样式转为 CSS 声明映射。
 * @param {any} styleObj
 * @param {any[]} fills
 * @param {Set<string>} [nonSystemFonts]
 * @returns {Record<string, string>}
 */
function buildTypographyCss(styleObj, fills, nonSystemFonts) {
  /** @type {Record<string, string>} */
  const css = {};
  if (styleObj?.fontFamily) {
    css['font-family'] = buildFontFamilyStack(styleObj.fontFamily, nonSystemFonts);
  }
  if (Number.isFinite(styleObj?.fontSize) && styleObj.fontSize > 0) {
    css['font-size'] = formatPx(styleObj.fontSize);
  }
  if (Number.isFinite(styleObj?.fontWeight) && styleObj.fontWeight > 0) {
    css['font-weight'] = String(Math.round(styleObj.fontWeight));
  }
  if (styleObj?.italic === true) {
    css['font-style'] = 'italic';
  }
  if (Number.isFinite(styleObj?.lineHeightPx) && styleObj.lineHeightPx > 0) {
    css['line-height'] = formatPx(styleObj.lineHeightPx);
  } else if (Number.isFinite(styleObj?.lineHeightPercentFontSize) && styleObj.lineHeightPercentFontSize > 0) {
    css['line-height'] = `${Math.round(styleObj.lineHeightPercentFontSize * 100) / 100}%`;
  }
  if (Number.isFinite(styleObj?.letterSpacing) && Math.abs(styleObj.letterSpacing) > 0.001) {
    css['letter-spacing'] = formatPx(styleObj.letterSpacing);
  }
  if (styleObj?.textDecoration === 'UNDERLINE') css['text-decoration'] = 'underline';
  else if (styleObj?.textDecoration === 'STRIKETHROUGH') css['text-decoration'] = 'line-through';

  if (styleObj?.textCase === 'UPPER') css['text-transform'] = 'uppercase';
  else if (styleObj?.textCase === 'LOWER') css['text-transform'] = 'lowercase';
  else if (styleObj?.textCase === 'TITLE') css['text-transform'] = 'capitalize';

  const visibleFills = Array.isArray(fills) ? fills.filter(f => f && f.visible !== false) : [];
  if (visibleFills.length > 0) {
    const topFill = visibleFills[visibleFills.length - 1];
    const opacity = topFill.opacity === undefined ? 1 : Number(topFill.opacity);
    if (topFill.type === 'SOLID') {
      css.color = figmaColorToCss(topFill.color, opacity);
    } else if (topFill.type === 'GRADIENT_LINEAR') {
      css.background = buildLinearGradientCss(topFill, 100, 100);
      css['-webkit-background-clip'] = 'text';
      css['background-clip'] = 'text';
      css['-webkit-text-fill-color'] = 'transparent';
    }
  }
  return css;
}

/**
 * 将 CSS 声明映射序列化为内联 `style` 字符串。
 * @param {Record<string, string>} map
 * @returns {string}
 */
export function serializeCssDeclarations(map) {
  return Object.entries(map)
    .filter(([, val]) => typeof val === 'string' && val.length > 0)
    .map(([prop, val]) => `${prop}: ${val}`)
    .join('; ');
}

/**
 * 编译 Figma `TEXT` 节点的容器排版样式（含单行防误折行铁律）与富文本 `innerHtml`。
 * @param {any} node
 * @param {{ parentIsFlex?: boolean, parentDir?: 'HORIZONTAL' | 'VERTICAL', nonSystemFonts?: Set<string> }} [options]
 * @returns {{ styles: Record<string, string>, innerHtml: string }}
 */
export function buildTextNodeStylesAndHtml(node, options = {}) {
  const { parentIsFlex = false, parentDir = 'VERTICAL', nonSystemFonts } = options;
  const baseStyle = node?.style && typeof node.style === 'object' ? node.style : {};
  const baseFills = getVisibleFills(node);
  const styles = buildTypographyCss(baseStyle, baseFills, nonSystemFonts);
  const box = getNodeBox(node, false);

  const alignH = baseStyle.textAlignHorizontal;
  if (alignH === 'CENTER') styles['text-align'] = 'center';
  else if (alignH === 'RIGHT') styles['text-align'] = 'right';
  else if (alignH === 'JUSTIFIED') styles['text-align'] = 'justify';
  else styles['text-align'] = 'left';

  const alignV = baseStyle.textAlignVertical;
  if (alignV === 'CENTER' || alignV === 'BOTTOM') {
    styles.display = 'flex';
    styles['flex-direction'] = 'column';
    styles['justify-content'] = alignV === 'CENTER' ? 'center' : 'flex-end';
  }

  const characters = typeof node?.characters === 'string' ? node.characters : '';
  const autoResize = baseStyle.textAutoResize || 'NONE';
  const hasNewline = characters.includes('\n');
  const isFlexFillHoriz = parentIsFlex && (
    node.layoutSizingHorizontal === 'FILL'
    || (parentDir === 'HORIZONTAL' && node.layoutGrow === 1)
    || (parentDir === 'VERTICAL' && node.layoutAlign === 'STRETCH')
  );

  // 文本防误折行铁律（result.md 1.2 + 第 4 节用例 1 & 2）
  if (autoResize === 'WIDTH_AND_HEIGHT') {
    if (!hasNewline) {
      styles['white-space'] = 'nowrap';
      if (!isFlexFillHoriz) {
        styles.width = 'auto';
        if (!parentIsFlex && (alignH === 'CENTER' || alignH === 'RIGHT') && box.width > 0) {
          styles['min-width'] = formatPx(box.width);
        }
      }
    } else {
      styles['white-space'] = 'pre';
      if (!isFlexFillHoriz) styles.width = 'max-content';
    }
    styles.height = 'auto';
  } else if (autoResize === 'HEIGHT') {
    if (!isFlexFillHoriz && box.width > 0) {
      styles.width = formatPx(Math.ceil(box.width + 1));
    }
    styles.height = 'auto';
    styles['white-space'] = 'pre-wrap';
    styles['word-break'] = 'break-word';
  } else if (autoResize === 'TRUNCATE' || baseStyle.textTruncation === 'ENDING') {
    if (!isFlexFillHoriz && box.width > 0) styles.width = formatPx(box.width);
    if (box.height > 0) styles.height = formatPx(box.height);
    const maxLines = Number(baseStyle.maxLines ?? 0);
    if (Number.isInteger(maxLines) && maxLines > 0) {
      styles.display = '-webkit-box';
      styles['-webkit-box-orient'] = 'vertical';
      styles['-webkit-line-clamp'] = String(maxLines);
      styles.overflow = 'hidden';
      styles['white-space'] = 'pre-wrap';
      styles['word-break'] = 'break-word';
    } else {
      styles.overflow = 'hidden';
      styles['text-overflow'] = 'ellipsis';
      styles['white-space'] = 'nowrap';
    }
  } else {
    if (!isFlexFillHoriz && box.width > 0) styles.width = formatPx(box.width);
    if (box.height > 0) styles.height = formatPx(box.height);
    styles['white-space'] = 'pre-wrap';
    styles['word-break'] = 'break-word';
  }

  // 富文本 characterStyleOverrides 分段
  const overrides = Array.isArray(node?.characterStyleOverrides) ? node.characterStyleOverrides : [];
  const table = node?.styleOverrideTable && typeof node.styleOverrideTable === 'object' ? node.styleOverrideTable : {};
  const hasAnyOverride = overrides.some((/** @type {any} */ id) => Number(id) > 0 && table[String(id)]);

  if (!hasAnyOverride) {
    return { styles, innerHtml: escapeHtmlText(characters) };
  }

  /** @type {string[]} */
  const spans = [];
  let runStart = 0;
  let runId = Number(overrides[0] ?? 0);
  let spanIdx = 0;

  /**
   * @param {number} start
   * @param {number} end
   * @param {number} oid
   */
  const flushRun = (start, end, oid) => {
    const seg = characters.slice(start, end);
    if (!seg) return;
    const overrideObj = oid > 0 ? table[String(oid)] : null;
    if (!overrideObj) {
      spans.push(`<span data-miyoo-span="${spanIdx}">${escapeHtmlText(seg)}</span>`);
    } else {
      const spanCss = buildTypographyCss(overrideObj, overrideObj.fills ?? [], nonSystemFonts);
      const styleStr = serializeCssDeclarations(spanCss);
      const styleAttr = styleStr ? ` style="${escapeHtmlText(styleStr)}"` : '';
      spans.push(`<span data-miyoo-span="${spanIdx}"${styleAttr}>${escapeHtmlText(seg)}</span>`);
    }
    spanIdx += 1;
  };

  for (let i = 1; i < characters.length; i += 1) {
    const curId = Number(overrides[i] ?? 0);
    if (curId !== runId) {
      flushRun(runStart, i, runId);
      runStart = i;
      runId = curId;
    }
  }
  flushRun(runStart, characters.length, runId);

  return { styles, innerHtml: spans.join('') };
}
