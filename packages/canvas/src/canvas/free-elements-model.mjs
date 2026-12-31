// @ts-check
import { detectFigmaClipboardOrUrl } from '../figma/figma-clipboard-detect.mjs';
import { populateEditorDom, resolveClipboardText } from './free-text-markdown.mjs';
import {
  applyPendingTextPatch,
  collectHistoryProtectedAssetSrcs,
  collectImageAssetSrcs,
  computeFreeElementMovePosition,
  computeGroupDragPosition,
  createBuildGroupMoveItems,
  elementsInMarquee,
  findEvictedAssetSrcs,
  isDraftPersisted,
  mergePaintedScene,
  resolveEffectiveSelection,
  resolveGroupDragMembers,
  shouldBlurEditorOnCanvasPointerDown,
  shouldClearPendingTextPatch,
} from './free-elements-scene-model.mjs';

export {
  applyPendingTextPatch,
  collectHistoryProtectedAssetSrcs,
  collectImageAssetSrcs,
  computeFreeElementMovePosition,
  computeGroupDragPosition,
  elementsInMarquee,
  findEvictedAssetSrcs,
  isDraftPersisted,
  mergePaintedScene,
  resolveEffectiveSelection,
  resolveGroupDragMembers,
  shouldBlurEditorOnCanvasPointerDown,
  shouldClearPendingTextPatch,
};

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
export function clampFontSize(/** @type {any} */ value) {
  const numeric = value === null || value === '' || value === undefined ? Number.NaN : Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_FREE_FONT_SIZE;
  return Math.min(MAX_FREE_FONT_SIZE, Math.max(MIN_FREE_FONT_SIZE, Math.round(numeric)));
}

/**
 * 单行文本框高度：字号 × 行高 向上取整 + 上下内边距。编辑态与展示态共用，保证初始即一行。
 */
export function oneLineTextHeight(/** @type {any} */ fontSize = DEFAULT_FREE_FONT_SIZE) {
  return Math.ceil(clampFontSize(fontSize) * FREE_TEXT_LINE_HEIGHT) + 2 * FREE_TEXT_PADDING;
}

/**
 * 裁剪超长自由文本到服务端与 Schema 一致的长度上限。
 */
export function clampFreeText(/** @type {any} */ value) {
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
export function canHandleCanvasPaste(/** @type {any} */ event, /** @type {any} */ { active = false, hasOpenLayer = false, isEditing = false } = {}) {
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
export function resolvePasteWorldPoint(/** @type {any} */ { pointer, viewportRect, camera }) {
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
export function initialTextSize(/** @type {any} */ text, fontSize = 16) {
  const lines = String(text ?? '').split(/\r?\n/);
  const longest = Math.max(1, ...lines.map((/** @type {any} */ line) => line.length));
  const charWidth = fontSize * 0.62;
  const w = Math.round(Math.min(360, Math.max(80, longest * charWidth + 20)));
  const charsPerLine = Math.max(4, Math.floor((w - 16) / charWidth));
  const wrappedLines = lines.reduce((/** @type {any} */ sum, /** @type {any} */ line) => sum + Math.max(1, Math.ceil(line.length / charsPerLine)), 0);
  const h = Math.round(Math.max(32, wrappedLines * Math.round(fontSize * 1.45) + 12));
  return { w, h };
}

/**
 * 根据图片原始像素尺寸计算初始画布占位尺寸（大图等比缩放至 maxDim 以内）。
 */
export function initialImageSize(/** @type {any} */ naturalWidth, /** @type {any} */ naturalHeight, maxDim = 480) {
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
export function computeAutoTextHeight(/** @type {any} */ measuredHeight, /** @type {any} */ { minH = MIN_FREE_TEXT_HEIGHT } = {}) {
  const numeric = Number(measuredHeight);
  return Number.isFinite(numeric) && numeric > 0 ? Math.max(minH, Math.ceil(numeric)) : minH;
}

/**
 * 判断文本元素是否已设为固定宽度（拖动手柄或落盘含 w 后为固定宽度，否则为自动宽度）。
 */
export function isFixedWidthText(/** @type {any} */ element) {
  if (element?.kind !== 'text') return true;
  if (typeof element.fixedWidth === 'boolean') return element.fixedWidth;
  return Number.isFinite(element?.placed?.w);
}

/**
 * 自动宽文本的缩放手柄结束时，新宽度等于当前渲染宽度（点住手柄原地抬起）即视为未变化，
 * 不应落盘固定宽度 w、不进撤销栈。固定宽文本与图片不适用。
 */
export function isUntouchedAutoWidth(/** @type {any} */ element, /** @type {any} */ nextW) {
  if (element?.kind !== 'text' || isFixedWidthText(element)) return false;
  return Number.isFinite(element.w) && nextW === Math.round(element.w);
}

/**
 * 文本元素的最大宽度：固定宽文本为当前固定宽度，自动宽文本为 DEFAULT_FREE_TEXT_WIDTH（800）。
 * 图片及无 maxW 的旧数据直接取 w。
 */
export function maxWidthOf(/** @type {any} */ element) {
  if (element?.kind === 'text' && !isFixedWidthText(element)) {
    return Number.isFinite(element?.maxW) ? element.maxW : DEFAULT_FREE_TEXT_WIDTH;
  }
  return Number.isFinite(element?.maxW) ? element.maxW : element?.w;
}

/**
 * 自动宽文本的实际渲染宽度 = min(内容自然宽度, 最大宽度)，下限 MIN_FREE_TEXT_WIDTH（不超过最大宽度）。
 * 短文本贴合内容；内容超过最大宽度后才按最大宽度换行。
 */
export function renderedTextWidth(/** @type {any} */ naturalWidth, /** @type {any} */ maxWidth = DEFAULT_FREE_TEXT_WIDTH) {
  const max = Number.isFinite(maxWidth) ? maxWidth : DEFAULT_FREE_TEXT_WIDTH;
  const natural = Number.isFinite(naturalWidth) ? Math.ceil(naturalWidth) : max;
  return Math.min(max, Math.max(MIN_FREE_TEXT_WIDTH, natural));
}

/**
 * 把场景中的文本元素替换为「实测渲染尺寸」：
 * - 自动宽文本（未手动拖宽）：w 贴合内容自然宽度（上限 DEFAULT_FREE_TEXT_WIDTH）；
 * - 固定宽文本（已手动拖宽或落盘含 w）：保持固定宽度 w 不再随短内容回缩。
 */
export function withMeasuredScene(/** @type {any} */ scene, /** @type {any} */ naturalWidthOf) {
  if (!scene || !Array.isArray(scene.elements) || !scene.elements.some((/** @type {any} */ el) => el?.kind === 'text')) return scene;
  return {
    ...scene,
    elements: scene.elements.map((/** @type {any} */ el) => {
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
export function resizeTextWidth(/** @type {any} */ origin, /** @type {any} */ handle, /** @type {any} */ pixelDelta, /** @type {any} */ zoom, /** @type {any} */ {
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
  /** @type {any} */ origin,
  /** @type {any} */ handle,
  /** @type {any} */ pixelDelta,
  /** @type {any} */ zoom,
  /** @type {any} */ { lockAspect = false, minW = 24, minH = 24 } = {},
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
export function measureFreeTextNatural(/** @type {any} */ text, /** @type {any} */ fontSize = DEFAULT_FREE_FONT_SIZE, /** @type {any} */ options = {}) {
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

function estimateNaturalWidth(/** @type {any} */ content, /** @type {any} */ size, /** @type {any} */ onEstimate = null) {
  onEstimate?.();
  const longest = Math.max(0, ...content.split(/\r?\n/).map((/** @type {any} */ line) => line.length));
  return longest * size * 0.62 + 2 * FREE_TEXT_PADDING;
}

/**
 * 鼠标移动时若按住的按键已全部松开（buttons === 0），结束当前自由元素手势，防止松手事件丢失导致粘鼠。
 */
export function shouldStopElementGestureOnMove(/** @type {any} */ gesture, /** @type {any} */ event) {
  return Boolean(
    gesture &&
    event &&
    gesture.pointerId === event.pointerId &&
    event.pointerType === 'mouse' &&
    event.buttons === 0,
  );
}

/**
 * 从剪贴板数据中提取优先图片文件，或按富文本 HTML / Markdown 源码保真提取文本。
 */
export function extractClipboardPayload(/** @type {any} */ clipboardData) {
  if (!clipboardData) return null;
  const figma = detectFigmaClipboardOrUrl(clipboardData);
  if (figma) return figma;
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
 * 执行新建自由文本草稿提交：
 * - 空白内容立即清除草稿并取消选中；
 * - 非空内容先同步乐观更新为最终渲染内容与实测尺寸（不提前置空），落盘成功且已同步或失败/异常时再清除。
 */
export async function commitFreeTextDraft(/** @type {any} */ {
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
  setDraftElement?.((/** @type {any} */ old) => (old?.id === id ? { ...old, text, w: renderW, h } : old));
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
        setDraftElement?.((/** @type {any} */ old) => (old?.id === id ? null : old));
        setDraftSelected?.(false);
      }
    } else {
      setDraftElement?.((/** @type {any} */ old) => (old?.id === id ? null : old));
      setDraftSelected?.(false);
      if (outcome) history?.report?.(outcome);
    }
    return outcome ?? null;
  } catch (error) {
    setDraftElement?.((/** @type {any} */ old) => (old?.id === id ? null : old));
    setDraftSelected?.(false);
    throw error;
  }
}

export const buildGroupMoveItems = createBuildGroupMoveItems(isFixedWidthText);

/**
 * 字号工具条的显示条件：选中的全是文本元素，且非编辑态（新建草稿的编辑态除外）；含图片/画板时不显示。
 */
export function resolveTextToolbar(/** @type {any} */ { active, selectedList, elements = [], draftId, editingId }) {
  const none = { ids: [], fontSize: DEFAULT_FREE_FONT_SIZE, hasFixedWidth: false };
  if (!active || !selectedList?.length) return none;
  const picked = selectedList.map((/** @type {any} */ id) => elements.find((/** @type {any} */ item) => item.id === id));
  if (!picked.every((/** @type {any} */ item) => item?.kind === 'text')) return none;
  if (editingId && editingId !== draftId) return none;
  return {
    ids: picked.map((/** @type {any} */ item) => item.id),
    fontSize: picked[0].fontSize ?? DEFAULT_FREE_FONT_SIZE,
    hasFixedWidth: picked.some((/** @type {any} */ item) => isFixedWidthText(item)),
  };
}
