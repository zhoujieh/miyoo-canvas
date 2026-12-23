import { boardAlignment, boardDragPosition, boardLocalPosition, constrainDragDelta, snapBoardDrag } from './canvas-guides.mjs';
import { snapGroupDrag } from './board-selection.mjs';
import { populateEditorDom, resolveClipboardText } from './free-text-markdown.mjs';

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
 * 判断文本元素是否已设为固定宽度（拖动手柄或落盘含 w 后为固定宽度，否则为自动宽度）。
 */
export function isFixedWidthText(element) {
  if (element?.kind !== 'text') return true;
  if (typeof element.fixedWidth === 'boolean') return element.fixedWidth;
  return Number.isFinite(element?.placed?.w);
}

/**
 * 自动宽文本的缩放手柄结束时，新宽度等于当前渲染宽度（点住手柄原地抬起）即视为未变化，
 * 不应落盘固定宽度 w、不进撤销栈。固定宽文本与图片不适用。
 */
export function isUntouchedAutoWidth(element, nextW) {
  if (element?.kind !== 'text' || isFixedWidthText(element)) return false;
  return Number.isFinite(element.w) && nextW === Math.round(element.w);
}

/**
 * 文本元素的最大宽度：固定宽文本为当前固定宽度，自动宽文本为 DEFAULT_FREE_TEXT_WIDTH（800）。
 * 图片及无 maxW 的旧数据直接取 w。
 */
export function maxWidthOf(element) {
  if (element?.kind === 'text' && !isFixedWidthText(element)) {
    return Number.isFinite(element?.maxW) ? element.maxW : DEFAULT_FREE_TEXT_WIDTH;
  }
  return Number.isFinite(element?.maxW) ? element.maxW : element?.w;
}

/**
 * 自动宽文本的实际渲染宽度 = min(内容自然宽度, 最大宽度)，下限 MIN_FREE_TEXT_WIDTH（不超过最大宽度）。
 * 短文本贴合内容；内容超过最大宽度后才按最大宽度换行。
 */
export function renderedTextWidth(naturalWidth, maxWidth = DEFAULT_FREE_TEXT_WIDTH) {
  const max = Number.isFinite(maxWidth) ? maxWidth : DEFAULT_FREE_TEXT_WIDTH;
  const natural = Number.isFinite(naturalWidth) ? Math.ceil(naturalWidth) : max;
  return Math.min(max, Math.max(MIN_FREE_TEXT_WIDTH, natural));
}

/**
 * 把场景中的文本元素替换为「实测渲染尺寸」：
 * - 自动宽文本（未手动拖宽）：w 贴合内容自然宽度（上限 DEFAULT_FREE_TEXT_WIDTH）；
 * - 固定宽文本（已手动拖宽或落盘含 w）：保持固定宽度 w 不再随短内容回缩。
 */
export function withMeasuredScene(scene, naturalWidthOf) {
  if (!scene || !Array.isArray(scene.elements) || !scene.elements.some(el => el?.kind === 'text')) return scene;
  return {
    ...scene,
    elements: scene.elements.map(el => {
      if (el?.kind !== 'text') return el;
      const naturalW = naturalWidthOf(el);
      if (isFixedWidthText(el)) {
        const fixedW = Math.max(MIN_FREE_TEXT_WIDTH, Math.round(el.w));
        return { ...el, fixedWidth: true, maxW: fixedW, naturalW, w: fixedW };
      }
      return {
        ...el,
        fixedWidth: false,
        maxW: DEFAULT_FREE_TEXT_WIDTH,
        naturalW,
        w: renderedTextWidth(naturalW, DEFAULT_FREE_TEXT_WIDTH),
      };
    }),
  };
}

/**
 * 计算拖拽文本手柄后的几何：始终以当前渲染宽度 origin.w 为起点实时增减，并切换为固定宽度；
 * 左侧手柄以渲染后的右边缘为锚点，高度按新宽度自适应（不可手动改高）。
 */
export function resizeTextWidth(origin, handle, pixelDelta, zoom, {
  minW = MIN_FREE_TEXT_WIDTH,
  minH = MIN_FREE_TEXT_HEIGHT,
  measureHeight,
} = {}) {
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const dx = (pixelDelta?.x ?? 0) / safeZoom;
  const dy = (pixelDelta?.y ?? 0) / safeZoom;
  const startW = Number.isFinite(origin?.w) ? origin.w : minW;
  const startH = Number.isFinite(origin?.h) ? origin.h : minH;
  const hasHorizontal = handle.includes('w') || handle.includes('e');
  const hasVerticalOnly = !hasHorizontal && (handle.includes('n') || handle.includes('s'));
  const deltaW = handle.includes('w') ? -dx : handle.includes('e') ? dx : 0;
  const w = Math.max(minW, Math.round(startW + deltaW));
  const right = origin.x + startW;
  const measured = typeof measureHeight === 'function' ? measureHeight(w) : startH;
  const autoH = computeAutoTextHeight(measured, { minH });
  if (hasVerticalOnly) {
    const deltaH = handle.includes('n') ? -dy : dy;
    const h = Math.max(autoH, Math.round(startH + deltaH));
    const bottom = origin.y + startH;
    return {
      x: Math.round(origin.x),
      y: Math.round(handle.includes('n') ? bottom - h : origin.y),
      w,
      maxW: w,
      fixedWidth: true,
      h,
    };
  }
  return {
    x: Math.round(handle.includes('w') ? right - w : origin.x),
    y: Math.round(origin.y),
    w,
    maxW: w,
    fixedWidth: true,
    h: autoH,
  };
}

/**
 * 计算拖拽缩放手柄后的自由图片几何矩形（等比缩放，角点拖动）。
 */
export function resizeFreeElement(
  origin,
  handle,
  pixelDelta,
  zoom,
  { lockAspect = false, minW = 24, minH = 24 } = {},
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

const naturalWidthCache = new Map();
if (typeof document !== 'undefined' && typeof document.fonts?.addEventListener === 'function') {
  // 字体加载完成后宽度可能变化，清空缓存重新实测。
  document.fonts.addEventListener('loadingdone', () => naturalWidthCache.clear());
}

/**
 * 实测文本内容的自然宽度（不换行，取最长一行，含内边距）。依赖画布内同款排版样式，结果按字号+内容缓存。
 * 画布尚未挂载（找不到 .workspace）时退回估算值且不缓存。
 */
export function measureFreeTextNatural(text, fontSize = DEFAULT_FREE_FONT_SIZE, options = {}) {
  const size = clampFontSize(fontSize);
  const content = String(text ?? '');
  const onEstimate = typeof options?.onEstimate === 'function' ? options.onEstimate : null;
  if (typeof document === 'undefined' || !document.body) {
    return estimateNaturalWidth(content, size, onEstimate);
  }
  // 可能同时挂载多个隐藏的工作区：取第一个真正参与布局的 .workspace，避免在隐藏容器里量出 0。
  const host = visibleWorkspace();
  if (!host) return estimateNaturalWidth(content, size, onEstimate);
  const key = `${size}\u0000${content}`;
  if (naturalWidthCache.has(key)) return naturalWidthCache.get(key);
  const mirror = document.createElement('div');
  mirror.className = 'canvas-free-text-body';
  mirror.setAttribute('aria-hidden', 'true');
  Object.assign(mirror.style, {
    position: 'fixed',
    left: '-99999px',
    top: '0',
    visibility: 'hidden',
    pointerEvents: 'none',
    display: 'block',
    width: 'max-content',
    height: 'auto',
    minHeight: '0',
    fontSize: `${size}px`,
  });
  if (content) {
    populateEditorDom(mirror, content, document);
  } else {
    mirror.textContent = ' ';
  }
  host.appendChild(mirror);
  const measured = mirror.getBoundingClientRect().width || mirror.scrollWidth;
  mirror.remove();
  if (!(measured > 0)) return estimateNaturalWidth(content, size, onEstimate);
  if (naturalWidthCache.size > 2000) naturalWidthCache.clear();
  naturalWidthCache.set(key, measured);
  return measured;
}

function visibleWorkspace() {
  for (const node of document.querySelectorAll('.workspace')) {
    if (node.getClientRects().length > 0) return node;
  }
  return null;
}

/** 当前是否已有参与布局的工作区（DOM 已挂载可实测）。 */
export function hasLaidOutWorkspace() {
  return typeof document !== 'undefined' && Boolean(visibleWorkspace());
}

function estimateNaturalWidth(content, size, onEstimate = null) {
  onEstimate?.();
  const longest = Math.max(0, ...content.split(/\r?\n/).map(line => line.length));
  return longest * size * 0.62 + 2 * FREE_TEXT_PADDING;
}

/**
 * 鼠标移动时若按住的按键已全部松开（buttons === 0），结束当前自由元素手势，防止松手事件丢失导致粘鼠。
 */
export function shouldStopElementGestureOnMove(gesture, event) {
  return Boolean(
    gesture &&
    event &&
    gesture.pointerId === event.pointerId &&
    event.pointerType === 'mouse' &&
    event.buttons === 0,
  );
}

/**
 * 收集元素列表中引用的项目本地图片资源路径（assets/...）。
 */
export function collectImageAssetSrcs(elements = []) {
  const srcs = new Set();
  for (const el of elements ?? []) {
    if (el?.kind === 'image' && typeof el.src === 'string' && el.src.startsWith('assets/')) {
      srcs.add(el.src);
    }
  }
  return srcs;
}

function collectEntryAssetSrcs(entry, out) {
  if (!entry) return;
  if (entry.kind === 'addElement') {
    if (entry.element?.kind === 'image' && typeof entry.element.src === 'string' && entry.element.src.startsWith('assets/')) {
      out.add(entry.element.src);
    }
    return;
  }
  if (entry.kind === 'deleteElements' || entry.kind === 'deleteMixed' || entry.kind === 'deleteTopLevel' || entry.kind === 'deleteGroup' || entry.kind === 'deleteCategory') {
    for (const saved of [...(entry.elements ?? []), ...(entry.groupElements ?? [])]) {
      const item = saved?.item;
      if (item?.kind === 'image' && typeof item.src === 'string' && item.src.startsWith('assets/')) {
        out.add(item.src);
      }
    }
  }
}

/**
 * 收集属性撤销/重做栈中仍受保护的图片资源路径（撤销删除或重做添加时仍可能恢复）。
 */
export function collectHistoryProtectedAssetSrcs(history) {
  const protectedSrcs = new Set();
  for (const entry of history?.past ?? []) collectEntryAssetSrcs(entry, protectedSrcs);
  for (const entry of history?.future ?? []) collectEntryAssetSrcs(entry, protectedSrcs);
  return protectedSrcs;
}

/**
 * 计算从历史栈中彻底移出、且当前画布不再引用的孤儿图片资源路径。
 */
export function findEvictedAssetSrcs(prevHistory, nextHistory, currentElements = []) {
  const prevProtected = collectHistoryProtectedAssetSrcs(prevHistory);
  if (prevProtected.size === 0) return [];
  const nextProtected = collectHistoryProtectedAssetSrcs(nextHistory);
  const activeSrcs = collectImageAssetSrcs(currentElements);
  const evicted = [];
  for (const src of prevProtected) {
    if (!nextProtected.has(src) && !activeSrcs.has(src)) {
      evicted.push(src);
    }
  }
  return evicted;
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
 * 从剪贴板数据中提取优先图片文件，或按富文本 HTML / Markdown 源码保真提取文本。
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
  const resolved = resolveClipboardText(clipboardData);
  if (resolved?.text) {
    return { kind: 'text', text: resolved.text, source: resolved.source };
  }
  return null;
}

/**
 * 判断新建草稿对应的持久化元素是否已完整同步并落位（避免 canvas 已写入但 layout 尚未落位时回退 (0,0) 闪烁）。
 */
export function isDraftPersisted(elements, draftId) {
  if (!draftId || !Array.isArray(elements)) return false;
  const persisted = elements.find(el => el?.id === draftId);
  if (!persisted) return false;
  return !Object.hasOwn(persisted, 'placed') || Boolean(persisted.placed);
}

/**
 * 合并板面拖动预览与自由元素草稿/预览到渲染场景对象（支持多选自由元素及画板 + 自由元素混选的 positionsById 同步预览）。
 */
export function mergePaintedScene(scene, preview, draftElement, elementPreview) {
  const rawElements = scene.elements ?? [];
  const draftPending = Boolean(draftElement && !isDraftPersisted(rawElements, draftElement.id));
  const hasRawDraftId = draftPending && rawElements.some(el => el?.id === draftElement.id);
  const baseElements = !draftPending
    ? rawElements
    : hasRawDraftId
      ? rawElements.map(el => (el?.id === draftElement.id ? draftElement : el))
      : [...rawElements, draftElement];
  const previewPos = preview?.positionsById;
  const elPreviewPos = elementPreview?.positionsById;
  const hasElementUpdate = Boolean(
    elementPreview?.id ||
    elPreviewPos ||
    (previewPos && baseElements.some(el => previewPos[el.id])),
  );
  const elements = hasElementUpdate
    ? baseElements.map(el => {
        if (elementPreview?.id === el.id) {
          return { ...el, x: elementPreview.x, y: elementPreview.y, w: elementPreview.w, h: elementPreview.h };
        }
        const nextPos = elPreviewPos?.[el.id] ?? previewPos?.[el.id];
        return nextPos ? { ...el, ...nextPos } : el;
      })
    : baseElements;
  const hasBoardUpdate = Boolean(
    preview || (elPreviewPos && scene.boards.some(board => elPreviewPos[board.id])),
  );
  if (!hasBoardUpdate && elements === scene.elements) return scene;
  return {
    ...scene,
    elements,
    ...(hasBoardUpdate && {
      boards: scene.boards.map(board => {
        const batchPos = previewPos?.[board.id] ?? elPreviewPos?.[board.id];
        if (batchPos) return { ...board, ...batchPos };
        if (preview && board.id === preview.id) {
          const nextW = Number.isFinite(preview.position?.w) ? preview.position.w : board.w;
          const nextH = Number.isFinite(preview.position?.h) ? preview.position.h : board.h;
          const nextDevice = board.device && (nextW !== board.w || nextH !== board.h)
            ? { ...board.device, w: nextW, h: nextH }
            : board.device;
          return { ...board, ...preview.position, device: nextDevice };
        }
        return board;
      }),
    }),
  };
}

/**
 * 把已有自由文本的乐观编辑覆盖合入渲染场景（消除退出编辑态至落盘同步期间闪回旧文本）。
 */
export function applyPendingTextPatch(scene, patch) {
  if (!patch || !Array.isArray(scene?.elements)) return scene;
  let changed = false;
  const elements = scene.elements.map(el => {
    if (el?.id !== patch.id) return el;
    changed = true;
    return {
      ...el,
      text: patch.text,
      ...(Number.isFinite(patch.w) ? { w: patch.w } : {}),
      h: patch.h,
    };
  });
  return changed ? { ...scene, elements } : scene;
}

/**
 * 判断已有文本乐观覆盖是否已可安全清除（目标被移除、请求已结算、或底层场景已同步一致）。
 */
export function shouldClearPendingTextPatch(patch, elements = []) {
  if (!patch) return false;
  const persisted = (elements ?? []).find(el => el?.id === patch.id);
  if (!persisted || patch.settled) return true;
  return persisted.text === patch.text && (persisted.h === patch.h || !Number.isFinite(patch.h));
}

/**
 * 执行新建自由文本草稿提交：
 * - 空白内容立即清除草稿并取消选中；
 * - 非空内容先同步乐观更新为最终渲染内容与实测尺寸（不提前置空），落盘成功且已同步或失败/异常时再清除。
 */
export async function commitFreeTextDraft({
  draft,
  nextText,
  measureLayout,
  setDraftElement,
  setDraftSelected,
  onMode,
  onSelect,
  refocus,
  history,
  getElements,
  onTruncated,
}) {
  onMode?.('preview');
  if (!nextText.trim()) {
    setDraftElement?.(null);
    setDraftSelected?.(false);
    onSelect?.(null, true);
    refocus?.();
    return { ok: true, empty: true };
  }
  const { text, truncated } = clampFreeText(nextText);
  const { w: renderW, h } = measureLayout(text, draft.fontSize ?? 16);
  const id = draft.id;
  setDraftElement?.(old => (old?.id === id ? { ...old, text, w: renderW, h } : old));
  setDraftSelected?.(true);
  onSelect?.(id, true);
  refocus?.();
  try {
    const outcome = await history?.addElement({
      id,
      kind: 'text',
      ...(draft.scene ? { scene: draft.scene } : {}),
      ...(Number.isFinite(draft.fontSize) && draft.fontSize !== 16 ? { fontSize: draft.fontSize } : {}),
      text,
    }, { x: draft.x, y: draft.y, h });
    if (outcome?.ok) {
      if (truncated) onTruncated?.();
      if (isDraftPersisted(getElements?.(), id)) {
        setDraftElement?.(old => (old?.id === id ? null : old));
        setDraftSelected?.(false);
      }
    } else {
      setDraftElement?.(old => (old?.id === id ? null : old));
      setDraftSelected?.(false);
      if (outcome) history?.report?.(outcome);
    }
    return outcome ?? null;
  } catch (error) {
    setDraftElement?.(old => (old?.id === id ? null : old));
    setDraftSelected?.(false);
    throw error;
  }
}

/**
 * 解析多选拖动成员（支持多选自由元素，以及画板 + 自由元素混选）：
 * 仅当起拖节点在当前多选内且命中 >= 2 个画板/自由元素时返回成组信息，否则返回 null（回退单节点拖动）。
 */
export function resolveGroupDragMembers({
  selectedList = [],
  selectedSet = null,
  triggerId,
  boards = [],
  elements = [],
} = {}) {
  if (!triggerId || !Array.isArray(selectedList) || selectedList.length < 2) return null;
  const inSelection = selectedSet ? selectedSet.has(triggerId) : selectedList.includes(triggerId);
  if (!inSelection) return null;
  const boardById = new Map(boards.map(item => [item.id, item]));
  const elementById = new Map(elements.map(item => [item.id, item]));
  const pickedBoards = [];
  const pickedElements = [];
  const seen = new Set();
  for (const id of selectedList) {
    if (seen.has(id)) continue;
    seen.add(id);
    const board = boardById.get(id);
    if (board) { pickedBoards.push(board); continue; }
    const element = elementById.get(id);
    if (element) pickedElements.push(element);
  }
  const items = [...pickedBoards, ...pickedElements];
  if (items.length < 2) return null;
  return {
    boards: pickedBoards,
    elements: pickedElements,
    items,
    movingIds: new Set(items.map(item => item.id)),
    hasBoards: pickedBoards.length > 0,
    hasElements: pickedElements.length > 0,
  };
}

/**
 * 计算多选自由元素或混选组的刚体平移位移、各节点实时位置、外包围盒对齐线与间距提示。
 */
export function computeGroupDragPosition({
  items = [],
  primary,
  origin,
  point,
  peers = [],
  zoom = 1,
  snap = true,
  shift = false,
} = {}) {
  const { dx, dy, axis: lockedAxis } = constrainDragDelta({
    dx: point.x - origin.x,
    dy: point.y - origin.y,
    lockAxis: Boolean(shift),
  });
  const result = snapGroupDrag(items, primary, { x: dx, y: dy }, peers, zoom, snap, { lockedAxis });
  return { ...result, lockedAxis };
}

/**
 * 构建 moveNodes 所需的原子移动条目（画板按本地坐标落盘、保留既有 w/h；自由元素保持自动/固定宽度语义）。
 */
export function buildGroupMoveItems({
  boards = [],
  elements = [],
  delta,
  beforeById = {},
  model = null,
} = {}) {
  if (!delta || (delta.x === 0 && delta.y === 0)) return [];
  const items = [];
  for (const board of boards) {
    const before = beforeById?.[board.id] ?? null;
    const targetWorld = { x: board.x + delta.x, y: board.y + delta.y };
    const localPos = model ? boardLocalPosition(model, board, targetWorld) : targetWorld;
    const after = {
      x: localPos.x,
      y: localPos.y,
      ...(Number.isFinite(before?.w) ? { w: before.w } : {}),
      ...(Number.isFinite(before?.h) ? { h: before.h } : {}),
    };
    items.push({ id: board.id, before, after });
  }
  for (const element of elements) {
    const isAutoText = element.kind === 'text' && !isFixedWidthText(element);
    const fallbackBefore = isAutoText
      ? { x: element.x, y: element.y, h: element.h }
      : { x: element.x, y: element.y, w: element.w, h: element.h };
    const before = beforeById?.[element.id] ?? fallbackBefore;
    const after = {
      x: element.x + delta.x,
      y: element.y + delta.y,
      ...(Number.isFinite(before.w) ? { w: before.w } : {}),
      ...(Number.isFinite(before.h) ? { h: before.h } : {}),
    };
    items.push({ id: element.id, before, after });
  }
  return items;
}

/**
 * 计算自由元素拖动时的锁轴位移、磁吸坐标、对齐线与间距提示（Shift 锁轴时非活动轴绝不吸偏）。
 */
export function computeFreeElementMovePosition(element, origin, point, peers, zoom, { snap = true, shift = false } = {}) {
  const { dx, dy, axis: lockedAxis } = constrainDragDelta({
    dx: point.x - origin.x,
    dy: point.y - origin.y,
    lockAxis: Boolean(shift),
  });
  const grid = boardDragPosition(element, { x: dx, y: dy }, zoom, snap, { lockedAxis });
  const { position, spacing } = snapBoardDrag(grid, element, peers, zoom, snap, { lockedAxis });
  const alignment = snap ? boardAlignment({ ...element, ...position }, peers, zoom, { markers: true }) : null;
  return { position, alignment, spacing: snap ? spacing : [], lockedAxis };
}

/**
 * 计算画布当前有效选中列表：在新建草稿尚未落盘进 model.elements 前补齐乐观选中，消除首次退出编辑时选框/工具条晚一拍闪现。
 */
export function resolveEffectiveSelection({
  selectedList = [],
  draftId = null,
  draftSelected = false,
  marqueeSelection = null,
  sectionDrawIds = null,
} = {}) {
  if (marqueeSelection) return marqueeSelection;
  if (sectionDrawIds) return sectionDrawIds;
  if (draftId && draftSelected && selectedList.length === 0) {
    return [draftId];
  }
  return selectedList;
}

const previewEditingOutsideIgnoreSelector = '[data-canvas-controls], [data-element], [data-board], [data-section], button, a, input, textarea, select, [contenteditable]';
const textModeEditingOutsideIgnoreSelector = '[data-canvas-controls], [data-element], textarea';

/**
 * 判断文本编辑态下点击画布空白区域是否应直接触发失焦提交并拦截画布手势，避免按下选中、松手清空的选框闪烁。
 */
export function shouldBlurEditorOnCanvasPointerDown({
  canEditCanvas = true,
  space = false,
  isPrimary = true,
  button = 0,
  editingElementId = null,
  mode = 'preview',
  target = null,
} = {}) {
  if (!canEditCanvas || space || !isPrimary || button !== 0 || !editingElementId) return false;
  const selector = mode === 'text' ? textModeEditingOutsideIgnoreSelector : previewEditingOutsideIgnoreSelector;
  return !target?.closest?.(selector);
}

/**
 * 字号工具条的显示条件：选中的全是文本元素，且非编辑态（新建草稿的编辑态除外）；含图片/画板时不显示。
 */
export function resolveTextToolbar({ active, selectedList, elements = [], draftId, editingId }) {
  const none = { ids: [], fontSize: DEFAULT_FREE_FONT_SIZE, hasFixedWidth: false };
  if (!active || !selectedList?.length) return none;
  const picked = selectedList.map(id => elements.find(item => item.id === id));
  if (!picked.every(item => item?.kind === 'text')) return none;
  if (editingId && editingId !== draftId) return none;
  return {
    ids: picked.map(item => item.id),
    fontSize: picked[0].fontSize ?? DEFAULT_FREE_FONT_SIZE,
    hasFixedWidth: picked.some(item => isFixedWidthText(item)),
  };
}
