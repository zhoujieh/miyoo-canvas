// @ts-check
/**
 * Figma → HTML 确定性布局与双坐标系换算引擎：
 * - Auto Layout 全属性映射（Flex 方向/换行/间距/对齐/`FILL+min-width:0`/`FIXED+flex-shrink:0`/`HUG`）；
 * - `layoutPositioning === 'ABSOLUTE'` 在 Auto Layout 内脱离文档流，父容器强制 `position: relative`；
 * - `GROUP` 坐标系归零换算（子节点 `x - group.x`, `y - group.y`）；
 * - 旋转元素按 `size` + `relativeTransform`（`atan2(m10, m00)`）还原，不拿膨胀 AABB 当宽高；
 * - Gate A/B 导出的带投影出血切图优先按 `absoluteRenderBounds` 对齐坐标与尺寸；
 * - `clipsContent` → `overflow: hidden | visible`。
 */

/**
 * 格式化 CSS 数值（保留最多 2 位小数并去掉冗余尾零）。
 * @param {number} value
 * @returns {string}
 */
export function formatPx(value) {
  if (!Number.isFinite(value)) return '0px';
  const rounded = Math.round(value * 100) / 100;
  if (Object.is(rounded, -0) || rounded === 0) return '0px';
  return `${rounded}px`;
}

/**
 * 将 Figma 节点 ID 清洗为合法的 `data-miyoo-node` 锚点值（根节点固定 `'root'`）。
 * @param {string} figmaId
 * @param {boolean} [isRoot]
 * @returns {string}
 */
export function toMiyooNodeAttr(figmaId, isRoot = false) {
  if (isRoot) return 'root';
  const safe = String(figmaId ?? 'node').replace(/[^A-Za-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return `n-${safe || 'node'}`;
}

/**
 * 读取节点包围盒；若为切图节点且存在有效 `absoluteRenderBounds`（含阴影出血），优先取后者。
 * @param {any} node
 * @param {boolean} [preferRenderBounds]
 * @returns {{ x: number, y: number, width: number, height: number }}
 */
export function getNodeBox(node, preferRenderBounds = false) {
  const rb = preferRenderBounds ? node?.absoluteRenderBounds : null;
  if (
    rb
    && Number.isFinite(rb.x)
    && Number.isFinite(rb.y)
    && Number.isFinite(rb.width)
    && Number.isFinite(rb.height)
    && rb.width > 0
    && rb.height > 0
  ) {
    return { x: rb.x, y: rb.y, width: rb.width, height: rb.height };
  }
  const bb = node?.absoluteBoundingBox;
  if (bb && Number.isFinite(bb.width) && Number.isFinite(bb.height)) {
    return {
      x: Number.isFinite(bb.x) ? bb.x : 0,
      y: Number.isFinite(bb.y) ? bb.y : 0,
      width: Math.max(0, bb.width),
      height: Math.max(0, bb.height),
    };
  }
  return {
    x: 0,
    y: 0,
    width: Math.max(0, Number(node?.size?.x ?? 0)),
    height: Math.max(0, Number(node?.size?.y ?? 0)),
  };
}

/**
 * 从 `relativeTransform` 与 `size` 提取未旋转前的精确尺寸与旋转角度（度）。
 * 使用 `atan2(m10, m00)` 直接还原 CSS 顺时针角度，彻底规避 Figma `rotation` 符号分歧。
 * @param {any} node
 * @returns {{ rotated: boolean, angleDeg: number, width: number, height: number, tx: number | null, ty: number | null }}
 */
export function extractRotationGeometry(node) {
  const mat = Array.isArray(node?.relativeTransform) && node.relativeTransform.length >= 2
    ? node.relativeTransform
    : null;
  let angleDeg = 0;
  let tx = null;
  let ty = null;

  if (mat && Array.isArray(mat[0]) && Array.isArray(mat[1])) {
    const m00 = Number(mat[0][0]);
    const m10 = Number(mat[1][0]);
    if (Number.isFinite(m00) && Number.isFinite(m10)) {
      angleDeg = (Math.atan2(m10, m00) * 180) / Math.PI;
    }
    if (Number.isFinite(mat[0][2]) && Number.isFinite(mat[1][2])) {
      tx = Number(mat[0][2]);
      ty = Number(mat[1][2]);
    }
  } else if (typeof node?.rotation === 'number' && Number.isFinite(node.rotation)) {
    // 兜底：无 relativeTransform 时使用 -rotation（弧度或角度启发：Figma REST rotation 为弧度）
    angleDeg = Math.abs(node.rotation) <= Math.PI * 2 + 0.01
      ? (-node.rotation * 180) / Math.PI
      : -node.rotation;
  }

  const rotated = Math.abs(angleDeg) > 0.01 && Math.abs(Math.abs(angleDeg) - 360) > 0.01;
  const bbox = getNodeBox(node, false);
  const width = Number.isFinite(node?.size?.x) && node.size.x > 0 ? Number(node.size.x) : bbox.width;
  const height = Number.isFinite(node?.size?.y) && node.size.y > 0 ? Number(node.size.y) : bbox.height;

  return {
    rotated,
    angleDeg: Math.round(angleDeg * 100) / 100,
    width,
    height,
    tx,
    ty,
  };
}

/**
 * 映射 Figma 主轴对齐到 CSS `justify-content`。
 * @param {string | undefined} align
 * @returns {string}
 */
function mapPrimaryAxisAlign(align) {
  switch (align) {
    case 'CENTER': return 'center';
    case 'MAX': return 'flex-end';
    case 'SPACE_BETWEEN': return 'space-between';
    default: return 'flex-start';
  }
}

/**
 * 映射 Figma 交叉轴对齐到 CSS `align-items`。
 * @param {string | undefined} align
 * @returns {string}
 */
function mapCounterAxisAlign(align) {
  switch (align) {
    case 'CENTER': return 'center';
    case 'MAX': return 'flex-end';
    case 'BASELINE': return 'baseline';
    default: return 'flex-start';
  }
}

/**
 * 生成 Auto Layout 容器专属 Flex 样式（含 padding 预扣描边宽、换行间距与子级 ABSOLUTE 相对定位锚点）。
 * @param {any} node
 * @param {{ top: number, right: number, bottom: number, left: number }} [paddingDeduction]
 * @returns {Record<string, string>}
 */
export function buildAutoLayoutContainerStyles(node, paddingDeduction = { top: 0, right: 0, bottom: 0, left: 0 }) {
  /** @type {Record<string, string>} */
  const styles = {
    display: 'flex',
    'box-sizing': 'border-box',
    'flex-direction': node.layoutMode === 'HORIZONTAL' ? 'row' : 'column',
    'justify-content': mapPrimaryAxisAlign(node.primaryAxisAlignItems),
    'align-items': mapCounterAxisAlign(node.counterAxisAlignItems),
  };

  const isWrap = node.layoutWrap === 'WRAP';
  if (isWrap) {
    styles['flex-wrap'] = 'wrap';
    if (node.counterAxisAlignContent === 'SPACE_BETWEEN') {
      styles['align-content'] = 'space-between';
    }
  }

  const itemSpacing = Number(node.itemSpacing ?? 0);
  const counterSpacing = Number(node.counterAxisSpacing ?? itemSpacing);
  const isSpaceBetween = node.primaryAxisAlignItems === 'SPACE_BETWEEN';

  if (isWrap) {
    const mainGap = !isSpaceBetween && itemSpacing > 0 ? itemSpacing : 0;
    const crossGap = counterSpacing > 0 ? counterSpacing : 0;
    if (node.layoutMode === 'HORIZONTAL') {
      if (mainGap > 0) styles['column-gap'] = formatPx(mainGap);
      if (crossGap > 0) styles['row-gap'] = formatPx(crossGap);
    } else {
      if (mainGap > 0) styles['row-gap'] = formatPx(mainGap);
      if (crossGap > 0) styles['column-gap'] = formatPx(crossGap);
    }
  } else if (!isSpaceBetween && itemSpacing > 0) {
    styles.gap = formatPx(itemSpacing);
  }

  const pTop = Math.max(0, Number(node.paddingTop ?? 0) - paddingDeduction.top);
  const pRight = Math.max(0, Number(node.paddingRight ?? 0) - paddingDeduction.right);
  const pBottom = Math.max(0, Number(node.paddingBottom ?? 0) - paddingDeduction.bottom);
  const pLeft = Math.max(0, Number(node.paddingLeft ?? 0) - paddingDeduction.left);
  if (pTop > 0 || pRight > 0 || pBottom > 0 || pLeft > 0) {
    styles.padding = `${formatPx(pTop)} ${formatPx(pRight)} ${formatPx(pBottom)} ${formatPx(pLeft)}`;
  }

  const children = Array.isArray(node.children) ? node.children : [];
  const hasAbsoluteChild = children.some(
    (/** @type {any} */ child) => child && child.visible !== false && child.layoutPositioning === 'ABSOLUTE',
  );
  if (hasAbsoluteChild) {
    styles.position = 'relative';
  }

  return styles;
}

/**
 * 推断子节点在 Auto Layout 父容器内的横向/纵向尺寸策略（兼容新版 `layoutSizing*` 与旧版 `layoutGrow/layoutAlign`）。
 * @param {any} node
 * @param {'HORIZONTAL' | 'VERTICAL'} parentDir
 */
function resolveFlexSizing(node, parentDir) {
  let horiz = node.layoutSizingHorizontal;
  let vert = node.layoutSizingVertical;

  if (!horiz) {
    if (parentDir === 'HORIZONTAL' && node.layoutGrow === 1) horiz = 'FILL';
    else if (parentDir === 'VERTICAL' && node.layoutAlign === 'STRETCH') horiz = 'FILL';
    else horiz = 'FIXED';
  }
  if (!vert) {
    if (parentDir === 'VERTICAL' && node.layoutGrow === 1) vert = 'FILL';
    else if (parentDir === 'HORIZONTAL' && node.layoutAlign === 'STRETCH') vert = 'FILL';
    else vert = 'FIXED';
  }
  return { horiz, vert };
}

/**
 * 计算节点在父容器中的定位、尺寸、旋转与裁剪样式。
 * @param {{ node: any, parent: any, parentGate: string | null, isRoot?: boolean, isAssetImage?: boolean, isText?: boolean }} ctx
 * @returns {Record<string, string>}
 */
export function buildNodePlacementStyles(ctx) {
  const { node, parent, parentGate, isRoot = false, isAssetImage = false, isText = false } = ctx;
  /** @type {Record<string, string>} */
  const styles = { 'box-sizing': 'border-box' };

  const rot = extractRotationGeometry(node);
  const useRenderBounds = isAssetImage && !rot.rotated;
  const box = getNodeBox(node, useRenderBounds);
  const width = rot.rotated ? rot.width : box.width;
  const height = rot.rotated ? rot.height : box.height;

  // 1. 顶层 Frame 根节点
  if (isRoot) {
    styles.position = 'relative';
    styles.width = formatPx(box.width);
    styles.height = formatPx(box.height);
    if (node.clipsContent === true) styles.overflow = 'hidden';
    else if (node.clipsContent === false) styles.overflow = 'visible';
    return styles;
  }

  // 2. 确定当前节点是否走 Flex 流还是绝对定位
  const parentIsFlex = parentGate === 'GATE_C_FLEX';
  const isAbsoluteInFlex = parentIsFlex && node.layoutPositioning === 'ABSOLUTE';
  const useAbsolute = !parentIsFlex || isAbsoluteInFlex;

  if (useAbsolute) {
    styles.position = 'absolute';
    const parentBox = getNodeBox(parent, false);
    // GROUP 无自身坐标系：严格用子元素包围盒减去父 GROUP 包围盒原点归零换算
    const isParentGroup = parent?.type === 'GROUP';
    let left;
    let top;
    if (rot.rotated && !isParentGroup && rot.tx !== null && rot.ty !== null) {
      left = rot.tx;
      top = rot.ty;
    } else {
      left = box.x - parentBox.x;
      top = box.y - parentBox.y;
    }
    styles.left = formatPx(left);
    styles.top = formatPx(top);
    if (!isText) {
      styles.width = formatPx(width);
      styles.height = formatPx(height);
    }
  } else {
    // 处于 Auto Layout Flex 流中
    const parentDir = parent?.layoutMode === 'HORIZONTAL' ? 'HORIZONTAL' : 'VERTICAL';
    const { horiz, vert } = resolveFlexSizing(node, parentDir);

    if (horiz === 'FILL') {
      if (parentDir === 'HORIZONTAL') {
        styles.flex = '1 1 0%';
        styles['min-width'] = '0';
      } else {
        styles['align-self'] = 'stretch';
        styles.width = 'auto';
        styles['min-width'] = '0';
      }
    } else if (horiz === 'HUG') {
      if (!isText) styles.width = 'fit-content';
    } else {
      if (!isText) styles.width = formatPx(width);
      if (parentDir === 'HORIZONTAL') styles['flex-shrink'] = '0';
    }

    if (vert === 'FILL') {
      if (parentDir === 'VERTICAL') {
        styles.flex = '1 1 0%';
        styles['min-height'] = '0';
      } else {
        styles['align-self'] = 'stretch';
        styles.height = 'auto';
        styles['min-height'] = '0';
      }
    } else if (vert === 'HUG') {
      if (!isText) styles.height = 'fit-content';
    } else {
      if (!isText) styles.height = formatPx(height);
      if (parentDir === 'VERTICAL') styles['flex-shrink'] = '0';
    }

    // 自由子节点为容器且自身不是 Flex，需要 relative 供其子元素绝对定位
    if (node.layoutMode !== 'HORIZONTAL' && node.layoutMode !== 'VERTICAL' && Array.isArray(node.children) && node.children.length > 0) {
      styles.position = 'relative';
    }
  }

  // 3. 旋转变换（基于未旋转前 size + relativeTransform 原点）
  if (rot.rotated && !isAssetImage) {
    styles['transform-origin'] = '0 0';
    styles.transform = `rotate(${rot.angleDeg}deg)`;
  }

  // 4. 裁剪与透明度
  if (node.clipsContent === true) styles.overflow = 'hidden';
  else if (node.clipsContent === false) styles.overflow = 'visible';

  if (typeof node.opacity === 'number' && Number.isFinite(node.opacity) && node.opacity < 0.999) {
    styles.opacity = String(Math.round(Math.max(0, node.opacity) * 1000) / 1000);
  }

  const blend = typeof node.blendMode === 'string' ? node.blendMode : '';
  if (blend && blend !== 'PASS_THROUGH' && blend !== 'NORMAL') {
    styles['mix-blend-mode'] = blend.toLowerCase().replace(/_/g, '-');
  }

  return styles;
}
