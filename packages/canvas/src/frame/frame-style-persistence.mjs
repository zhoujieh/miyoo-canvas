// @ts-check
import { disposeQuietly } from '@miyoo/schema/errors';
import { isFrameStyleWritebackBoard } from '../board/surface-drivers.mjs';
import { getFrameEtag, patchFrameHtml, setFrameEtag } from './frame-api-client.mjs';

export const FRAME_PATCH_DEBOUNCE_MS = 180;
const FRAME_NODE_ID_RE = /^(?:root|n-[a-zA-Z0-9_-]{1,80})$/;
const DATA_MIYOO_NODE_ATTR_RE = /\[data-miyoo-node=(?:["'])?((?:root|n-[a-zA-Z0-9_-]{1,80}))(?:["'])?\]/gi;
const NON_TEXT_TAGS = new Set(['img', 'svg', 'path', 'rect', 'circle', 'line', 'polygon', 'polyline', 'ellipse', 'canvas', 'video', 'audio', 'iframe', 'hr', 'br']);

/**
 * 判断画板是否为本地托管 HTML Frame（`source.kind === 'frame'`）
 * @param {any} board
 * @returns {boolean}
 */
export function isLocalFrameBoard(board) {
  return Boolean(
    isFrameStyleWritebackBoard(board)
    && typeof board.source.frameId === 'string'
    && board.source.frameId.trim().length > 0,
  );
}

/**
 * 从元素对象或 CSS 选择器中提取 `data-miyoo-node` 标识（优先 `el.miyooNodeId`）
 * @param {any} element
 * @returns {string | null}
 */
export function extractFrameNodeId(element) {
  if (!element) return null;
  if (typeof element === 'string') return extractNodeIdFromSelector(element);
  const directCandidates = [
    element.miyooNodeId,
    element.anchor?.miyooNodeId,
    element.nodeId,
  ];
  for (const candidate of directCandidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (FRAME_NODE_ID_RE.test(trimmed)) return trimmed;
    }
  }
  return extractNodeIdFromSelector(element.selector ?? element.anchor?.selector ?? '');
}

/**
 * 从 CSS 选择器解析最后一个 `[data-miyoo-node="..."]`
 * @param {unknown} selector
 * @returns {string | null}
 */
export function extractNodeIdFromSelector(selector) {
  if (typeof selector !== 'string' || !selector) return null;
  let matched = null;
  DATA_MIYOO_NODE_ATTR_RE.lastIndex = 0;
  let match = DATA_MIYOO_NODE_ATTR_RE.exec(selector);
  while (match) {
    if (match[1] && FRAME_NODE_ID_RE.test(match[1])) {
      matched = match[1];
    }
    match = DATA_MIYOO_NODE_ATTR_RE.exec(selector);
  }
  return matched;
}

/**
 * 将 camelCase 或 kebab-case CSS 属性名归一化为 kebab-case
 * @param {unknown} prop
 * @returns {string}
 */
export function normalizeStylePropToKebab(prop) {
  if (typeof prop !== 'string') return '';
  const trimmed = prop.trim();
  if (!trimmed) return '';
  if (/^[a-z0-9-]+$/.test(trimmed)) return trimmed;
  return trimmed.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
}

/**
 * 判断选中的本地 Frame 节点是否为支持纯文本直改的叶子文本节点
 * @param {any} element
 * @returns {boolean}
 */
export function isLeafTextFrameElement(element) {
  if (!element || typeof element !== 'object') return false;
  if (!extractFrameNodeId(element)) return false;
  if (element.isSvg || element.isSvgGraphic) return false;
  const tag = String(element.tag ?? '').toLowerCase();
  if (tag && NON_TEXT_TAGS.has(tag)) return false;
  if (Number.isInteger(element.childElementCount) && element.childElementCount > 0) return false;
  if (element.hasDirectText !== undefined) return Boolean(element.hasDirectText);
  return typeof element.text === 'string' && element.text.trim().length > 0;
}

/**
 * 根据当前编辑补丁构建落盘用的 kebab-case 样式字典（`null` 表示删除覆写）
 * @param {any} beforeDraft
 * @param {Record<string, any> | null | undefined} patch
 * @param {boolean} [reset]
 * @returns {Record<string, string | null>}
 */
export function buildFrameEditStyleMap(beforeDraft, patch, reset = false) {
  /** @type {Record<string, string | null>} */
  const styles = {};
  if (reset) {
    for (const change of beforeDraft?.changes ?? []) {
      const prop = normalizeStylePropToKebab(change?.prop);
      if (prop) styles[prop] = null;
    }
  }
  for (const [rawProp, rawValue] of Object.entries(patch ?? {})) {
    const prop = normalizeStylePropToKebab(rawProp);
    if (!prop) continue;
    if (rawValue === null || rawValue === undefined || rawValue === '') {
      styles[prop] = null;
    } else {
      styles[prop] = String(rawValue);
    }
  }
  return styles;
}

/**
 * 根据撤销/重做前后草稿差异构建反向/正向样式补丁（被撤回属性显式传 `null` 删除覆写）
 * @param {any} currentDraft
 * @param {any} targetDraft
 * @returns {Record<string, string | null>}
 */
export function buildFrameUndoStylePatch(currentDraft, targetDraft) {
  /** @type {Record<string, string | null>} */
  const styles = {};
  const nextByProp = new Map();
  for (const change of targetDraft?.changes ?? []) {
    const prop = normalizeStylePropToKebab(change?.prop);
    if (!prop) continue;
    const value = change?.value ?? change?.after ?? null;
    nextByProp.set(prop, value === null || value === undefined || value === '' ? null : String(value));
  }
  for (const change of currentDraft?.changes ?? []) {
    const prop = normalizeStylePropToKebab(change?.prop);
    if (!prop) continue;
    if (!nextByProp.has(prop)) {
      styles[prop] = null;
    }
  }
  for (const [prop, value] of nextByProp.entries()) {
    styles[prop] = value;
  }
  return styles;
}

/**
 * 归一化待排队的样式键值对
 * @param {Record<string, string | null> | null | undefined} styles
 * @returns {Record<string, string | null>}
 */
function normalizeQueuedStyles(styles) {
  /** @type {Record<string, string | null>} */
  const normalized = {};
  for (const [rawProp, rawValue] of Object.entries(styles ?? {})) {
    const prop = normalizeStylePropToKebab(rawProp);
    if (!prop) continue;
    normalized[prop] = rawValue === null || rawValue === undefined ? null : String(rawValue);
  }
  return normalized;
}

/**
 * 将节点桶序列化为 `PATCH /api/frames/:frameId` 所需的 ops 列表
 * @param {Map<string, { nodeId: string, styles?: Record<string, string | null>, text?: string }>} opsByNode
 */
function serializeFrameBucketOps(opsByNode) {
  return [...opsByNode.values()].map(entry => ({
    nodeId: entry.nodeId,
    ...(entry.styles && Object.keys(entry.styles).length > 0 ? { styles: { ...entry.styles } } : {}),
    ...(entry.text !== undefined ? { text: entry.text } : {}),
  }));
}

/**
 * 调度防抖刷新或立即刷新
 * @param {any} bucket
 * @param {boolean} immediate
 * @param {number} debounceMs
 * @param {() => Promise<any>} flushFn
 */
function scheduleBucketFlush(bucket, immediate, debounceMs, flushFn) {
  if (immediate || debounceMs <= 0) return flushFn();
  return new Promise(resolve => {
    bucket.resolvers.push(resolve);
    if (bucket.timer) clearTimeout(bucket.timer);
    bucket.timer = setTimeout(() => {
      bucket.timer = null;
      void flushFn();
    }, debounceMs);
  });
}

/**
 * 执行单次 Frame 补丁落盘并通知所有等待方（携带 If-Match 并发保护并处理 409/412 冲突）
 * @param {{
 *   frameId: string,
 *   boardId: string | null,
 *   ops: Array<Record<string, unknown>>,
 *   resolvers: Array<(res: unknown) => void>,
 *   isDisposed: () => boolean,
 *   patchFn: (frameId: string, ops: Array<Record<string, unknown>>, options?: { expectedEtag?: string | null }) => Promise<Record<string, unknown>>,
 *   getEtag?: ((frameId: string) => string | null) | null,
 *   setEtag?: ((frameId: string, etag: string | null, opts?: { localPatch?: boolean }) => void) | null,
 *   onSaved: ((info: { frameId: string, boardId: string | null, ops: Array<Record<string, unknown>>, result: Record<string, unknown> }) => void) | null,
 *   onConflict?: ((error: unknown, info: { frameId: string, boardId: string | null, ops: Array<Record<string, unknown>>, currentEtag: string | null }) => void) | null,
 *   onError: ((error: unknown, info: { frameId: string, boardId: string | null, ops: Array<Record<string, unknown>>, conflict?: boolean, currentEtag?: string | null }) => void) | null,
 *   onStateChange: ((state: 'idle' | 'saving' | 'saved' | 'error') => void) | null,
 * }} params
 */
async function executeFramePatchTask({
  frameId,
  boardId,
  ops,
  resolvers,
  isDisposed,
  patchFn,
  getEtag = getFrameEtag,
  setEtag = setFrameEtag,
  onSaved,
  onConflict = null,
  onError,
  onStateChange,
}) {
  if (isDisposed()) {
    const cancelled = { ok: false, cancelled: true };
    for (const resolve of resolvers) resolve(cancelled);
    return cancelled;
  }
  onStateChange?.('saving');
  const expectedEtag = getEtag?.(frameId) ?? null;
  try {
    const result = await patchFn(frameId, ops, expectedEtag ? { expectedEtag } : undefined);
    if (typeof result?.etag === 'string' && result.etag) {
      setEtag?.(frameId, result.etag, { localPatch: true });
    }
    onStateChange?.('saved');
    onSaved?.({ frameId, boardId, ops, result });
    const payload = { ok: true, result, ops };
    for (const resolve of resolvers) resolve(payload);
    return payload;
  } catch (error) {
    const err = /** @type {{ status?: number, code?: string, payload?: { etag?: unknown } }} */ (error);
    const conflict = err?.status === 409 || err?.status === 412 || err?.code === 'FRAME_ETAG_CONFLICT';
    const currentEtag = typeof err?.payload?.etag === 'string' && err.payload.etag ? err.payload.etag : null;
    if (conflict && currentEtag) {
      setEtag?.(frameId, currentEtag);
    }
    onStateChange?.('error');
    if (conflict) {
      onConflict?.(error, { frameId, boardId, ops, currentEtag });
    }
    onError?.(error, { frameId, boardId, ops, conflict, currentEtag });
    const payload = { ok: false, error, conflict, currentEtag, ops };
    for (const resolve of resolvers) resolve(payload);
    return payload;
  }
}

/**
 * 创建按 `frameId` 隔离的 180ms 防抖批量落盘队列（串行执行 `PATCH /api/frames/:frameId` 防并发覆盖）
 * @param {{
 *   patchFn?: ((frameId: string, ops: Array<Record<string, unknown>>, options?: { expectedEtag?: string | null }) => Promise<Record<string, unknown>>),
 *   getEtag?: ((frameId: string) => string | null) | null,
 *   setEtag?: ((frameId: string, etag: string | null, opts?: { localPatch?: boolean }) => void) | null,
 *   debounceMs?: number,
 *   onSaved?: ((info: { frameId: string, boardId: string | null, ops: Array<Record<string, unknown>>, result: Record<string, unknown> }) => void) | null,
 *   onConflict?: ((error: unknown, info: { frameId: string, boardId: string | null, ops: Array<Record<string, unknown>>, currentEtag: string | null }) => void) | null,
 *   onError?: ((error: unknown, info: { frameId: string, boardId: string | null, ops: Array<Record<string, unknown>>, conflict?: boolean, currentEtag?: string | null }) => void) | null,
 *   onStateChange?: ((state: 'idle' | 'saving' | 'saved' | 'error') => void) | null,
 * }} [options]
 */
export function createFrameStylePersistence({
  patchFn = patchFrameHtml,
  getEtag = getFrameEtag,
  setEtag = setFrameEtag,
  debounceMs = FRAME_PATCH_DEBOUNCE_MS,
  onSaved = null,
  onConflict = null,
  onError = null,
  onStateChange = null,
} = {}) {
  /** @type {Map<string, { opsByNode: Map<string, { nodeId: string, styles?: Record<string, string | null>, text?: string }>, boardId: string | null, timer: any, resolvers: Array<(res: any) => void>, inFlight: Promise<any> }>} */
  const buckets = new Map();
  let disposed = false;

  /** @param {string} frameId */
  function ensureBucket(frameId) {
    let bucket = buckets.get(frameId);
    if (!bucket) {
      bucket = { opsByNode: new Map(), boardId: null, timer: null, resolvers: [], inFlight: Promise.resolve() };
      buckets.set(frameId, bucket);
    }
    return bucket;
  }

  /** @param {string} frameId */
  function flushFrame(frameId) {
    const bucket = buckets.get(frameId);
    if (!bucket) return Promise.resolve({ ok: true, skipped: true });
    if (bucket.timer) { clearTimeout(bucket.timer); bucket.timer = null; }
    if (bucket.opsByNode.size === 0) return bucket.inFlight;

    const ops = serializeFrameBucketOps(bucket.opsByNode);
    const boardId = bucket.boardId;
    const resolvers = bucket.resolvers.splice(0, bucket.resolvers.length);
    bucket.opsByNode.clear();

    const task = bucket.inFlight.then(() => executeFramePatchTask({
      frameId,
      boardId,
      ops,
      resolvers,
      isDisposed: () => disposed,
      patchFn,
      getEtag,
      setEtag,
      onSaved,
      onConflict,
      onError,
      onStateChange,
    }));
    bucket.inFlight = Promise.resolve(disposeQuietly(task));
    return task;
  }

  /**
   * 排队合并节点样式补丁
   * @param {string} frameId
   * @param {string} nodeId
   * @param {Record<string, string | null>} styles
   * @param {{ boardId?: string | null, immediate?: boolean }} [options]
   */
  function queueStylePatch(frameId, nodeId, styles, { boardId = null, immediate = false } = {}) {
    if (disposed || !frameId || !nodeId || !FRAME_NODE_ID_RE.test(nodeId)) {
      return Promise.resolve({ ok: false, skipped: true });
    }
    const normalized = normalizeQueuedStyles(styles);
    if (Object.keys(normalized).length === 0) return Promise.resolve({ ok: true, skipped: true });
    const bucket = ensureBucket(frameId);
    if (boardId) bucket.boardId = boardId;
    const prev = bucket.opsByNode.get(nodeId) ?? { nodeId };
    prev.styles = { ...(prev.styles ?? {}), ...normalized };
    bucket.opsByNode.set(nodeId, prev);
    return scheduleBucketFlush(bucket, immediate, debounceMs, () => flushFrame(frameId));
  }

  /**
   * 排队或立即落盘叶子文本修改
   * @param {string} frameId
   * @param {string} nodeId
   * @param {string} text
   * @param {{ boardId?: string | null, immediate?: boolean }} [options]
   */
  function queueTextPatch(frameId, nodeId, text, { boardId = null, immediate = true } = {}) {
    if (disposed || !frameId || !nodeId || !FRAME_NODE_ID_RE.test(nodeId) || typeof text !== 'string') {
      return Promise.resolve({ ok: false, skipped: true });
    }
    const bucket = ensureBucket(frameId);
    if (boardId) bucket.boardId = boardId;
    const prev = bucket.opsByNode.get(nodeId) ?? { nodeId };
    prev.text = text;
    bucket.opsByNode.set(nodeId, prev);
    return scheduleBucketFlush(bucket, immediate, debounceMs, () => flushFrame(frameId));
  }

  /** @param {string} [frameId] */
  function flush(frameId = undefined) {
    return frameId ? flushFrame(frameId) : Promise.all([...buckets.keys()].map(id => flushFrame(id)));
  }

  function dispose() {
    disposed = true;
    for (const bucket of buckets.values()) {
      if (bucket.timer) { clearTimeout(bucket.timer); bucket.timer = null; }
      for (const resolve of bucket.resolvers.splice(0, bucket.resolvers.length)) resolve({ ok: false, cancelled: true });
      bucket.opsByNode.clear();
    }
    buckets.clear();
  }

  return { queueStylePatch, queueTextPatch, flush, dispose };
}

/**
 * 执行本地 Frame 叶子文本直存落盘，并向历史引擎压入可逆文本命令
 * @param {{
 *   persistence: ReturnType<typeof createFrameStylePersistence>,
 *   board: any,
 *   element: any,
 *   bridgeFrame: any,
 *   nextText: string,
 *   setSelection?: ((updater: any) => void) | null,
 *   historyEngine?: any,
 *   sceneScopeId?: string | null,
 *   setNotice?: ((msg: string) => void) | null,
 * }} params
 */
export async function applyLocalFrameTextEdit({
  persistence,
  board,
  element,
  bridgeFrame,
  nextText,
  setSelection = null,
  historyEngine = null,
  sceneScopeId = null,
  setNotice = null,
}) {
  if (!isLocalFrameBoard(board) || !element) return { ok: false, skipped: true };
  const nodeId = extractFrameNodeId(element);
  if (!nodeId) return { ok: false, skipped: true };
  const prevText = typeof element.text === 'string' ? element.text : '';
  const textValue = String(nextText ?? '');
  if (textValue === prevText) return { ok: true, unchanged: true };

  const applyValue = async (/** @type {string} */ value) => {
    const res = await persistence.queueTextPatch(board.source.frameId, nodeId, value, {
      boardId: board.id,
      immediate: true,
    });
    if (!res?.ok) {
      if (res?.conflict) {
        bridgeFrame?.reload?.();
        setNotice?.(res?.error?.message || '画板内容已被外部修改，已刷新最新画面，请重新编辑');
        return { ok: false, conflict: true };
      }
      setNotice?.(res?.error?.message || '保存 Frame 文本失败');
      return { ok: false };
    }
    setNotice?.('');
    setSelection?.((/** @type {any} */ prev) => (
      prev?.boardId === board.id && prev.element?.selector === element.selector
        ? { ...prev, element: { ...prev.element, text: value } }
        : prev
    ));
    bridgeFrame?.reload?.();
    return { ok: true };
  };

  const outcome = await applyValue(textValue);
  if (outcome.ok && historyEngine?.push) {
    historyEngine.push({
      domain: 'style',
      kind: 'frameTextEdit',
      label: '修改文本内容',
      sceneScopeId,
      sceneId: board.id,
      selector: element.selector ?? null,
      undo: () => applyValue(prevText),
      redo: () => applyValue(textValue),
    });
  }
  return outcome;
}

