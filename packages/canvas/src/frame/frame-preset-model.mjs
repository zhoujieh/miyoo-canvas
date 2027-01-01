// @ts-check
import { devicePresets, listedPresetsForCategory } from '@miyoo/schema/layout';

export const FRAME_GRID_SIZE = 8;
export const FRAME_MIN_WIDTH = 64;
export const FRAME_MIN_HEIGHT = 64;
export const FRAME_DRAW_MIN_DRAG = 4;

/** @type {Readonly<{ id: string, label: string, w: number, h: number, category: string, device: string }>} */
export const MINIAPP_FRAME_PRESET = Object.freeze({
  id: 'miniapp-standard',
  label: '小程序标准画板',
  w: devicePresets['iphone-13-mini']?.w ?? 375,
  h: devicePresets['iphone-13-mini']?.h ?? 812,
  category: 'miniapp',
  device: 'iphone-13-mini',
});

/** @type {ReadonlyArray<{ id: string, schemaCategory: string | null, label: string, icon: string }>} */
export const FRAME_CATEGORY_DEFS = Object.freeze([
  Object.freeze({ id: 'mobile', schemaCategory: 'mobile', label: '手机', icon: 'Smartphone' }),
  Object.freeze({ id: 'tablet', schemaCategory: 'tablet', label: '平板', icon: 'Tablet' }),
  Object.freeze({ id: 'desktop', schemaCategory: 'pc', label: '桌面端', icon: 'Monitor' }),
  Object.freeze({ id: 'miniapp', schemaCategory: null, label: '小程序', icon: 'LayoutGrid' }),
]);

/**
 * 构建右侧检查器展示的 Frame 设备预设分组（复用 @miyoo/schema/layout 唯一真源）
 * @returns {Array<{ id: string, label: string, icon: string, presets: Array<{ id: string, label: string, w: number, h: number, category: string, device: string }> }>}
 */
export function buildFramePresetGroups() {
  return FRAME_CATEGORY_DEFS.map(group => {
    if (group.schemaCategory === null) {
      return {
        id: group.id,
        label: group.label,
        icon: group.icon,
        presets: [{ ...MINIAPP_FRAME_PRESET }],
      };
    }
    const entries = listedPresetsForCategory(group.schemaCategory);
    return {
      id: group.id,
      label: group.label,
      icon: group.icon,
      presets: entries.map(([id, preset]) => ({
        id,
        label: String(preset.label ?? id),
        w: Number(preset.w),
        h: Number(preset.h),
        category: group.id,
        device: id,
      })),
    };
  });
}

/**
 * 格式化设备预设尺寸文本（例如 "390 × 844"）
 * @param {number} w
 * @param {number} h
 * @returns {string}
 */
export function formatFrameDimensions(w, h) {
  return `${Math.round(w)} × ${Math.round(h)}`;
}

/**
 * 生成不与现有画板冲突的默认新 Frame 名称（Frame 1, Frame 2, ...）
 * @param {Array<{ title?: string, name?: string }>} [boards]
 * @returns {string}
 */
export function nextFrameTitle(boards = []) {
  const used = new Set();
  for (const board of boards ?? []) {
    const raw = String(board?.title ?? board?.name ?? '').trim();
    const match = /^Frame\s+(\d+)$/i.exec(raw);
    if (match) {
      const index = Number.parseInt(match[1], 10);
      if (Number.isFinite(index) && index > 0) used.add(index);
    }
  }
  let candidate = 1;
  while (used.has(candidate)) candidate += 1;
  return `Frame ${candidate}`;
}

/**
 * 将数值对齐到指定像素网格（默认 8px）
 * @param {number} value
 * @param {number} [grid]
 * @returns {number}
 */
export function snapToGrid(value, grid = FRAME_GRID_SIZE) {
  if (!Number.isFinite(value)) return 0;
  if (!Number.isFinite(grid) || grid <= 0) return Math.round(value);
  return Math.round(value / grid) * grid;
}

/**
 * 夹取 Frame 宽高不低于最小阈值（默认 64×64）
 * @param {number} w
 * @param {number} h
 * @param {{ minW?: number, minH?: number }} [options]
 * @returns {{ w: number, h: number }}
 */
export function clampFrameSize(w, h, { minW = FRAME_MIN_WIDTH, minH = FRAME_MIN_HEIGHT } = {}) {
  const safeW = Number.isFinite(w) ? Math.abs(w) : 0;
  const safeH = Number.isFinite(h) ? Math.abs(h) : 0;
  return {
    w: Math.max(minW, Math.round(safeW)),
    h: Math.max(minH, Math.round(safeH)),
  };
}

/**
 * 将屏幕指针坐标转换为画布世界坐标
 * @param {number} clientX
 * @param {number} clientY
 * @param {{ left: number, top: number } | null | undefined} rect
 * @param {{ x?: number, y?: number, zoom?: number } | null | undefined} camera
 * @returns {{ x: number, y: number }}
 */
export function screenToWorldPoint(clientX, clientY, rect, camera) {
  const zoom = Number.isFinite(camera?.zoom) && /** @type {number} */ (camera?.zoom) > 0
    ? /** @type {number} */ (camera?.zoom)
    : 1;
  const offsetX = Number.isFinite(camera?.x) ? /** @type {number} */ (camera?.x) : 0;
  const offsetY = Number.isFinite(camera?.y) ? /** @type {number} */ (camera?.y) : 0;
  const localX = clientX - (rect?.left ?? 0);
  const localY = clientY - (rect?.top ?? 0);
  return {
    x: (localX - offsetX) / zoom,
    y: (localY - offsetY) / zoom,
  };
}

/**
 * 判断拖拽距离是否达到新建 Frame 的最小触发阈值（≥ 4px）
 * @param {{ x: number, y: number }} origin
 * @param {{ x: number, y: number }} current
 * @param {number} [threshold]
 * @returns {boolean}
 */
export function isFrameDragThresholdMet(origin, current, threshold = FRAME_DRAW_MIN_DRAG) {
  if (!origin || !current) return false;
  return Math.hypot(current.x - origin.x, current.y - origin.y) >= threshold;
}

/**
 * 计算拖拽拉框创建 Frame 的世界坐标矩形与视口预览框（8px 网格对齐 + 最小 64×64 夹取）
 * @param {{
 *   origin: { x: number, y: number },
 *   current: { x: number, y: number },
 *   rect?: { left: number, top: number } | null,
 *   camera?: { x?: number, y?: number, zoom?: number } | null,
 *   snap?: boolean,
 *   grid?: number,
 *   minW?: number,
 *   minH?: number,
 * }} params
 * @returns {{
 *   worldRect: { x: number, y: number, w: number, h: number },
 *   box: { left: number, top: number, width: number, height: number },
 *   label: string,
 *   distance: number,
 * }}
 */
export function computeFrameDrawGeometry({
  origin,
  current,
  rect = null,
  camera = null,
  snap = true,
  grid = FRAME_GRID_SIZE,
  minW = FRAME_MIN_WIDTH,
  minH = FRAME_MIN_HEIGHT,
}) {
  const distance = Math.hypot(current.x - origin.x, current.y - origin.y);
  const zoom = Number.isFinite(camera?.zoom) && /** @type {number} */ (camera?.zoom) > 0
    ? /** @type {number} */ (camera?.zoom)
    : 1;
  const offsetX = Number.isFinite(camera?.x) ? /** @type {number} */ (camera?.x) : 0;
  const offsetY = Number.isFinite(camera?.y) ? /** @type {number} */ (camera?.y) : 0;

  const startWorld = screenToWorldPoint(origin.x, origin.y, rect, camera);
  const endWorld = screenToWorldPoint(current.x, current.y, rect, camera);

  const rawLeft = Math.min(startWorld.x, endWorld.x);
  const rawTop = Math.min(startWorld.y, endWorld.y);
  const rawRight = Math.max(startWorld.x, endWorld.x);
  const rawBottom = Math.max(startWorld.y, endWorld.y);

  const snappedLeft = snap ? snapToGrid(rawLeft, grid) : Math.round(rawLeft);
  const snappedTop = snap ? snapToGrid(rawTop, grid) : Math.round(rawTop);
  const snappedRight = snap ? snapToGrid(rawRight, grid) : Math.round(rawRight);
  const snappedBottom = snap ? snapToGrid(rawBottom, grid) : Math.round(rawBottom);

  const { w, h } = clampFrameSize(snappedRight - snappedLeft, snappedBottom - snappedTop, { minW, minH });

  const x = endWorld.x < startWorld.x ? snappedRight - w : snappedLeft;
  const y = endWorld.y < startWorld.y ? snappedBottom - h : snappedTop;

  return {
    worldRect: { x, y, w, h },
    box: {
      left: x * zoom + offsetX,
      top: y * zoom + offsetY,
      width: w * zoom,
      height: h * zoom,
    },
    label: formatFrameDimensions(w, h),
    distance,
  };
}

export const FRAME_PRESET_PLACEMENT_GAP = 64;

/**
 * 计算点击右侧设备预设新建 Frame 的落位：
 * 放在当前场景所有已有内容（画板 / 分组框 / 自由元素）的最右侧空白位置（间隔 64px），
 * 顶部与场景内容的最上边对齐；空场景默认落在 `(0, 0)`。
 * @param {any} scene
 * @returns {{ x: number, y: number }}
 */
export function resolveFramePresetPlacement(scene) {
  /** @type {Array<{ x: number, y: number, w: number }>} */
  const boxes = [];
  for (const board of Array.isArray(scene?.boards) ? scene.boards : []) {
    if (Number.isFinite(board?.x) && Number.isFinite(board?.y) && Number.isFinite(board?.w)) {
      boxes.push({ x: board.x, y: board.y, w: board.w });
    }
  }
  for (const caption of Array.isArray(scene?.captions) ? scene.captions : []) {
    const f = caption?.frame;
    if (caption?.kind === 'section' && Number.isFinite(f?.x) && Number.isFinite(f?.y) && Number.isFinite(f?.w)) {
      boxes.push({ x: f.x, y: f.y, w: f.w });
    }
  }
  for (const el of Array.isArray(scene?.elements) ? scene.elements : []) {
    if (Number.isFinite(el?.x) && Number.isFinite(el?.y) && Number.isFinite(el?.w)) {
      boxes.push({ x: el.x, y: el.y, w: el.w });
    }
  }
  if (boxes.length === 0) return { x: 0, y: 0 };
  let maxRight = -Infinity;
  let minTop = Infinity;
  for (const box of boxes) {
    maxRight = Math.max(maxRight, box.x + box.w);
    minTop = Math.min(minTop, box.y);
  }
  return {
    x: snapToGrid(maxRight + FRAME_PRESET_PLACEMENT_GAP),
    y: snapToGrid(minTop),
  };
}
