const nonCanvasContainerSelector = '[data-review-popover], .inspector-panel, .unified-change-sheet, [role="menu"], [role="dialog"], [role="listbox"]';

export const MAX_FREE_TEXT_LENGTH = 20000;
export const DEFAULT_FREE_TEXT_WIDTH = 800;
export const MIN_FREE_TEXT_WIDTH = 48;
export const MIN_FREE_TEXT_HEIGHT = 32;
export const FREE_TEXT_LINE_HEIGHT = 1.45;
export const FREE_TEXT_PADDING = 4;
export const DEFAULT_FREE_FONT_SIZE = 16;
export const MIN_FREE_FONT_SIZE = 8;
export const MAX_FREE_FONT_SIZE = 256;
export const FREE_FONT_SIZE_PRESETS = [12, 14, 16, 18, 20, 24, 32, 48, 64, 96];

/**
 * 字号夹取到 schema 范围 8–256（取整）；非数字回退默认 16。
 */
export function clampFontSize(value) {
  const numeric = value === null || value === '' || value === undefined ? Number.NaN : Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_FREE_FONT_SIZE;
  return Math.min(MAX_FREE_FONT_SIZE, Math.max(MIN_FREE_FONT_SIZE, Math.round(numeric)));
}

/**
 * 单行文本框高度：字号 × 行高 向上取整 + 上下内边距。编辑态与展示态共用，保证初始即一行。
 */
export function oneLineTextHeight(fontSize = DEFAULT_FREE_FONT_SIZE) {
  return Math.ceil(clampFontSize(fontSize) * FREE_TEXT_LINE_HEIGHT) + 2 * FREE_TEXT_PADDING;
}

/**
 * 裁剪超长自由文本到服务端与 Schema 一致的长度上限。
 */
export function clampFreeText(value) {
  const text = String(value ?? '');
  if (text.length <= MAX_FREE_TEXT_LENGTH) return { text, truncated: false };
  let end = MAX_FREE_TEXT_LENGTH;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xD800 && lastCode <= 0xDBFF) end -= 1;
  return { text: text.slice(0, end), truncated: true };
}

/**
 * 生成符合 schema ID 规则（^[a-z][a-z0-9_-]{1,63}$）的自由元素 ID。
 */
export function createFreeElementId(prefix = 'el') {
  const raw = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 12)
    : Math.random().toString(36).slice(2, 14);
  return `${prefix}-${raw}`;
}

/**
 * 判断当前 paste 事件是否应由画布处理（焦点在输入框/评论框/属性面板/弹窗时不拦截）。
 */
export function canHandleCanvasPaste(event, { active = false, hasOpenLayer = false, isEditing = false } = {}) {
  if (!active || !event || event.defaultPrevented || hasOpenLayer || isEditing) return false;
  const target = event.target?.nodeType === 1 ? event.target : (typeof document !== 'undefined' ? document.activeElement : null);
  if (target?.closest?.(nonCanvasContainerSelector)) return false;
  if (typeof document !== 'undefined' && document.activeElement?.closest?.(nonCanvasContainerSelector)) {
    return false;
  }
  return true;
}

/**
 * 计算粘贴落点的世界坐标：优先使用画布内鼠标位置，否则落在当前视图中心。
 */
export function resolvePasteWorldPoint({ pointer, viewportRect, camera }) {
  const zoom = Number.isFinite(camera?.s) && camera.s > 0 ? camera.s : 1;
  const camX = Number.isFinite(camera?.x) ? camera.x : 0;
  const camY = Number.isFinite(camera?.y) ? camera.y : 0;
  const rect = viewportRect ?? { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 };
  const hasPointer = Boolean(
    pointer &&
    Number.isFinite(pointer.x) &&
    Number.isFinite(pointer.y) &&
    pointer.x >= rect.left &&
    pointer.x <= rect.right &&
    pointer.y >= rect.top &&
    pointer.y <= rect.bottom,
  );
  const clientX = hasPointer ? pointer.x : rect.left + rect.width / 2;
  const clientY = hasPointer ? pointer.y : rect.top + rect.height / 2;
  return {
    x: camX + (clientX - rect.left) / zoom,
    y: camY + (clientY - rect.top) / zoom,
  };
}

/**
 * 根据粘贴文本内容估算初始文本框尺寸（世界坐标像素）。
 */
export function initialTextSize(text, fontSize = 16) {
  const lines = String(text ?? '').split(/\r?\n/);
  const longest = Math.max(1, ...lines.map(line => line.length));
  const charWidth = fontSize * 0.62;
  const w = Math.round(Math.min(360, Math.max(80, longest * charWidth + 20)));
  const charsPerLine = Math.max(4, Math.floor((w - 16) / charWidth));
  const wrappedLines = lines.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / charsPerLine)), 0);
  const h = Math.round(Math.max(32, wrappedLines * Math.round(fontSize * 1.45) + 12));
  return { w, h };
}

/**
 * 根据图片原始像素尺寸计算初始画布占位尺寸（大图等比缩放至 maxDim 以内）。
 */
export function initialImageSize(naturalWidth, naturalHeight, maxDim = 480) {
  const nw = Number.isFinite(naturalWidth) && naturalWidth > 0 ? naturalWidth : 320;
  const nh = Number.isFinite(naturalHeight) && naturalHeight > 0 ? naturalHeight : 240;
  const scale = Math.min(1, maxDim / Math.max(nw, nh));
  return {
    w: Math.max(24, Math.round(nw * scale)),
    h: Math.max(24, Math.round(nh * scale)),
  };
}

/**
 * 规范化自动撑开的文本元素高度（保证不小于最小高度且向上取整）。
 */
export function computeAutoTextHeight(measuredHeight, { minH = MIN_FREE_TEXT_HEIGHT } = {}) {
  const numeric = Number(measuredHeight);
  return Number.isFinite(numeric) && numeric > 0 ? Math.max(minH, Math.ceil(numeric)) : minH;
}

/**
 * 计算拖拽缩放手柄后的自由元素几何矩形（支持角点等比缩放，文本元素仅调整宽度并按内容重算高度）。
 */
export function resizeFreeElement(
  origin,
  handle,
  pixelDelta,
  zoom,
  { lockAspect = false, widthOnly = false, minW = 24, minH = 24, measureHeight } = {},
) {
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const dx = (pixelDelta?.x ?? 0) / safeZoom;
  const dy = (pixelDelta?.y ?? 0) / safeZoom;
  let { x, y, w, h } = origin;
  const right = origin.x + origin.w;
  const bottom = origin.y + origin.h;

  if (handle.includes('e')) w = Math.max(minW, origin.w + dx);
  if (handle.includes('w')) {
    w = Math.max(minW, origin.w - dx);
    x = right - w;
  }
  if (widthOnly) {
    const nextW = Math.max(minW, Math.round(w));
    const nextX = handle.includes('w') ? Math.round(right - nextW) : Math.round(origin.x);
    const measured = typeof measureHeight === 'function' ? measureHeight(nextW) : origin.h;
    return {
      x: nextX,
      y: Math.round(origin.y),
      w: nextW,
      h: computeAutoTextHeight(measured, { minH }),
    };
  }
  if (handle.includes('s')) h = Math.max(minH, origin.h + dy);
  if (handle.includes('n')) {
    h = Math.max(minH, origin.h - dy);
    y = bottom - h;
  }

  const isCorner = (handle.includes('n') || handle.includes('s')) && (handle.includes('e') || handle.includes('w'));
  if (lockAspect && isCorner && origin.w > 0 && origin.h > 0) {
    // 等比缩放：取位移更大的轴为主导，并保证两条边都不小于最小尺寸（不变形）。
    const ratio = origin.w / origin.h;
    const dominant = Math.abs(w / origin.w - 1) >= Math.abs(h / origin.h - 1) ? w / origin.w : h / origin.h;
    const scale = Math.max(dominant, minW / origin.w, minH / origin.h);
    w = Math.round(origin.w * scale);
    h = Math.max(1, Math.round(w / ratio));
    if (handle.includes('w')) x = right - w;
    if (handle.includes('n')) y = bottom - h;
    return { x: Math.round(x), y: Math.round(y), w, h };
  }

  return {
    x: Math.round(x),
    y: Math.round(y),
    w: Math.max(minW, Math.round(w)),
    h: Math.max(minH, Math.round(h)),
  };
}

/**
 * 框选命中检测：返回与世界坐标矩形相交的自由元素 ID 列表。
 */
export function elementsInMarquee(elements, worldRect) {
  if (!Array.isArray(elements) || !worldRect) return [];
  if (worldRect.right <= worldRect.left && worldRect.bottom <= worldRect.top) return [];
  const hits = [];
  for (const el of elements) {
    if (!el?.id) continue;
    if (el.x < worldRect.right && el.x + el.w > worldRect.left &&
        el.y < worldRect.bottom && el.y + el.h > worldRect.top) {
      hits.push(el.id);
    }
  }
  return hits;
}

/**
 * 从剪贴板数据中提取优先图片文件或纯文本。
 */
export function extractClipboardPayload(clipboardData) {
  if (!clipboardData) return null;
  const items = [...(clipboardData.items ?? [])];
  for (const item of items) {
    if (item.kind === 'file' && item.type?.startsWith('image/')) {
      const file = item.getAsFile?.();
      if (file) return { kind: 'image', file };
    }
  }
  const files = [...(clipboardData.files ?? [])];
  for (const file of files) {
    if (file.type?.startsWith('image/')) {
      return { kind: 'image', file };
    }
  }
  const text = clipboardData.getData?.('text/plain');
  if (typeof text === 'string' && text.length > 0) {
    return { kind: 'text', text };
  }
  return null;
}

/**
 * 合并板面拖动预览与自由元素草稿/预览到渲染场景对象。
 */
export function mergePaintedScene(scene, preview, draftElement, elementPreview) {
  const baseElements = draftElement ? [...(scene.elements ?? []), draftElement] : (scene.elements ?? []);
  const elements = elementPreview
    ? baseElements.map(el => (el.id === elementPreview.id
        ? { ...el, x: elementPreview.x, y: elementPreview.y, w: elementPreview.w, h: elementPreview.h }
        : el))
    : baseElements;
  if (!preview && elements === scene.elements) return scene;
  return {
    ...scene,
    elements,
    ...(preview && {
      boards: scene.boards.map(board => {
        const batchPos = preview.positionsById?.[board.id];
        if (batchPos) return { ...board, ...batchPos };
        if (board.id === preview.id) return { ...board, ...preview.position };
        return board;
      }),
    }),
  };
}

/**
 * 字号工具条的显示条件：选中的全是文本元素，且非编辑态（新建草稿的编辑态除外）；含图片/画板时不显示。
 */
export function resolveTextToolbar({ active, selectedList, elements = [], draftId, editingId }) {
  const none = { ids: [], fontSize: DEFAULT_FREE_FONT_SIZE };
  if (!active || !selectedList?.length) return none;
  const picked = selectedList.map(id => elements.find(item => item.id === id));
  if (!picked.every(item => item?.kind === 'text')) return none;
  if (editingId && editingId !== draftId) return none;
  return { ids: picked.map(item => item.id), fontSize: picked[0].fontSize ?? DEFAULT_FREE_FONT_SIZE };
}
