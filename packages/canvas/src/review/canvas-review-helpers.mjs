// @ts-check
import { BRIDGE_COMMANDS, BRIDGE_INSPECTION_EVENTS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { safeRandomUUID } from '@miyoo/schema/uuid';
import { normalizeAuthorName } from './review-author.mjs';
import { isClientPointInCommentSafeZone } from './review-geometry.mjs';

/**
 * @typedef {{ id: string, text: string, [key: string]: unknown }} ReviewReplyEntry
 * @typedef {{
 *   id: string,
 *   scene?: string,
 *   route?: string,
 *   sceneTitle?: string,
 *   device?: { w: number, h: number },
 *   'x-replies'?: unknown[],
 *   'x-anchor'?: Record<string, unknown>,
 *   'x-trust-domain'?: string,
 *   [key: string]: unknown,
 * }} ReviewNoteEntry
 * @typedef {{ x: number, y: number, [key: string]: unknown }} ReviewPoint
 */

/** @type {readonly ReviewReplyEntry[]} */
export const EMPTY_REVIEW_ITEMS = Object.freeze([]);

/** @returns {string} */
export const newAnnotationId = () => 'a-' + safeRandomUUID();

/** @returns {string} */
export const nowIsoTimestamp = () => new Date().toISOString();

/**
 * @param {unknown} note
 * @returns {readonly ReviewReplyEntry[]}
 */
export function repliesOf(note) {
  const record = note && typeof note === 'object' ? /** @type {Record<string, unknown>} */ (note) : null;
  const raw = record?.['x-replies'];
  if (!Array.isArray(raw)) return EMPTY_REVIEW_ITEMS;
  return raw.filter(
    /** @returns {reply is ReviewReplyEntry} */
    (reply) => Boolean(reply && typeof reply === 'object' && typeof /** @type {Record<string, unknown>} */ (reply).id === 'string' && typeof /** @type {Record<string, unknown>} */ (reply).text === 'string'),
  );
}

/**
 * @param {{
 *   name: unknown,
 *   avatar: unknown,
 *   defaultAuthorName: string,
 *   defaultAuthorAvatar: unknown,
 *   rawName?: string,
 * }} params
 */
export function buildNormalizedAuthorProfile({ name, avatar, defaultAuthorName, defaultAuthorAvatar, rawName = undefined }) {
  const normalized = {
    version: 1,
    name: normalizeAuthorName(name, defaultAuthorName),
    avatar: avatar ?? defaultAuthorAvatar,
  };
  return {
    normalized,
    state: {
      ...normalized,
      ...(rawName !== undefined ? { rawName } : {}),
    },
  };
}

/**
 * @param {unknown} serverMode
 * @param {ReviewNoteEntry} item
 * @returns {'public' | 'local'}
 */
export function resolveAnnotationTrustDomain(serverMode, item) {
  const anchor = item['x-anchor'];
  if (serverMode === 'public-review' || item['x-trust-domain'] === 'public' || anchor?.['x-trust-domain'] === 'public') {
    return 'public';
  }
  return 'local';
}

/**
 * @param {ReviewNoteEntry} item
 * @param {'public' | 'local'} trustDomain
 * @param {string} requestId
 */
export function buildRestoreAnchorPayload(item, trustDomain, requestId) {
  return {
    anchor: item['x-anchor'],
    note: {
      id: item.id,
      anchor: item['x-anchor'],
      ...(item['x-trust-domain'] ? { 'x-trust-domain': item['x-trust-domain'] } : {}),
    },
    request: requestId,
    trustDomain,
  };
}

/**
 * @param {{
 *   board: { id: string, title?: string },
 *   state: { viewport?: { w: number, h: number }, scrollY?: number, route?: string } | null | undefined,
 *   point: ReviewPoint,
 *   domAnchor: unknown,
 *   getContentSize: (board: { id: string, title?: string }) => { w: number, h: number },
 * }} params
 */
export function buildBoardAnnotationAnchor({ board, state, point, domAnchor, getContentSize }) {
  /** @type {Record<string, unknown>} */
  const anchor = {
    scene: board.id,
    point,
    device: state?.viewport ?? getContentSize(board),
    scrollY: Math.max(0, state?.scrollY ?? 0),
    sceneTitle: board.title,
    ...(state ? { route: state.route } : {}),
  };
  if (domAnchor) anchor['x-anchor'] = domAnchor;
  return anchor;
}

/**
 * @param {{
 *   adding: boolean,
 *   id: string,
 *   replyId?: string,
 *   anchor?: Record<string, unknown> | null,
 *   cachedCrop?: unknown,
 *   text: string,
 *   author: string,
 *   avatarExtension: unknown,
 *   createdAt: string,
 * }} params
 */
export function buildAnnotationSubmitBody({
  adding,
  id,
  replyId,
  anchor,
  cachedCrop,
  text,
  author,
  avatarExtension,
  createdAt,
}) {
  if (adding) {
    const rawAnchor = anchor?.['x-anchor'];
    const enrichedAnchor = rawAnchor && typeof rawAnchor === 'object' && cachedCrop
      ? { ...anchor, 'x-anchor': { .../** @type {Record<string, unknown>} */ (rawAnchor), cropRef: cachedCrop } }
      : anchor;
    return {
      op: 'add',
      item: {
        id,
        ...(enrichedAnchor ?? {}),
        text,
        author,
        'x-author-avatar': avatarExtension,
        createdAt,
        status: 'open',
      },
    };
  }
  return replyId
    ? { op: 'editReply', id, replyId, text }
    : { op: 'update', id, changes: { text } };
}

/**
 * @param {{ id: string, anchor?: unknown, text?: string }} currentDraft
 * @param {string | null} sceneTabId
 * @param {boolean} inlineMode
 */
export function buildDraftVoiceSessionInput(currentDraft, sceneTabId, inlineMode) {
  return {
    id: currentDraft.id,
    ...(inlineMode ? { captureId: `comment:new:${currentDraft.id}:${Date.now()}` } : {}),
    targetKind: 'new',
    anchor: currentDraft.anchor,
    draftText: currentDraft.text || '',
    sceneTabId,
    inlineMode,
  };
}

/**
 * @param {{
 *   targetNote: { id: string },
 *   replySessionId: string,
 *   draftText: string,
 *   sceneTabId: string | null,
 *   inlineMode: boolean,
 * }} params
 */
export function buildReplyVoiceSessionInput({ targetNote, replySessionId, draftText, sceneTabId, inlineMode }) {
  return {
    id: replySessionId,
    captureId: inlineMode ? `comment:reply:${targetNote.id}:${Date.now()}` : replySessionId,
    targetKind: 'reply',
    replyNoteId: targetNote.id,
    draftText: inlineMode ? draftText : '',
    sceneTabId,
    inlineMode,
  };
}

/**
 * @param {unknown} eventOrOptions
 * @param {Record<string, unknown> | null} extraOptions
 */
export function resolveDirectReplyArgs(eventOrOptions, extraOptions) {
  const isDomEvent = Boolean(
    eventOrOptions && typeof eventOrOptions === 'object' && typeof /** @type {{ preventDefault?: unknown }} */ (eventOrOptions).preventDefault === 'function',
  );
  const isTextOverride = typeof eventOrOptions === 'string';
  const options = extraOptions ?? (isDomEvent || isTextOverride ? null : /** @type {Record<string, unknown> | null} */ (eventOrOptions ?? null));
  return { isDomEvent, isTextOverride, options };
}

/**
 * @param {{
 *   target: unknown,
 *   x: number,
 *   y: number,
 *   selected: string | null | undefined,
 *   frame: { documentKey?: unknown } | null | undefined,
 *   documentKey: unknown,
 *   bridges: Map<string, unknown>,
 * }} params
 * @returns {boolean}
 */
export function isFrameCommentTargetValid({ target, x, y, selected, frame, documentKey, bridges }) {
  if (!(target instanceof Element)) return false;
  const boardEl = target.closest('[data-board]');
  const boardId = boardEl instanceof HTMLElement ? boardEl.dataset.board : undefined;
  return Boolean(
    target.matches('iframe.board-live-frame[data-interactive="true"]') &&
    target.closest('.canvas-plane[data-mode="comment"]') &&
    !target.closest('[inert], [data-space-pan]') &&
    boardId === selected &&
    selected !== null &&
    selected !== undefined &&
    bridges.get(selected) === frame &&
    frame?.documentKey === documentKey &&
    document.elementFromPoint(x, y) === target,
  );
}

/**
 * @param {ReviewNoteEntry | null | undefined} displayed
 * @param {{ title?: string } | null | undefined} activeBoard
 * @param {{ route?: string, viewport: { w: number, h: number } } | null | undefined} activeState
 * @returns {boolean}
 */
export function isAnnotationDrifted(displayed, activeBoard, activeState) {
  return Boolean(displayed && activeBoard && activeState && (
    (displayed.route !== undefined && activeState.route !== displayed.route)
    || (displayed.device && (activeState.viewport.w !== displayed.device.w || activeState.viewport.h !== displayed.device.h))
    || (displayed.sceneTitle !== undefined && activeBoard.title !== displayed.sceneTitle)
  ));
}

/**
 * 保存后的首帧可能还没有新钉子的列表投影，沿用同一标记的落点。
 * @param {readonly { id: string, [key: string]: unknown }[]} pins
 * @param {{ id: string } | null | undefined} activeNote
 * @param {{ adding?: boolean, anchorId?: string, anchor?: Record<string, unknown> | null } | null | undefined} projection
 * @param {readonly { id: string }[]} items
 */
export function mergeAnchoredPins(pins, activeNote, projection, items) {
  if (
    activeNote &&
    projection?.adding &&
    projection.anchorId === activeNote.id &&
    projection.anchor &&
    items.some(item => item.id === activeNote.id) &&
    !pins.some(pin => pin.id === activeNote.id)
  ) {
    return [...pins, { ...projection.anchor, id: activeNote.id }];
  }
  return pins;
}

/**
 * 在打开标注时定位页面锚点或滚动位置
 * @param {{
 *   item: ReviewNoteEntry & { scrollY?: number },
 *   targetFrame: {
 *     ready?: boolean,
 *     documentKey?: unknown,
 *     state?: { scrollX?: number },
 *     request: (cmd: string, payload: unknown) => Promise<unknown>,
 *   } | null | undefined,
 *   bridges: Map<string, unknown>,
 *   serverMode: unknown,
 *   waitForFrameFn: (bridges: Map<string, unknown>, scene: string | undefined, route: unknown, documentKey: unknown) => Promise<unknown>,
 *   onError: (message: string) => void,
 * }} params
 * @returns {Promise<boolean>}
 */
export async function locateAnnotationTarget({ item, targetFrame, bridges, serverMode, waitForFrameFn, onError }) {
  let located = false;
  let target = targetFrame;
  try {
    if (item['x-anchor']) {
      target = /** @type {typeof targetFrame} */ (await waitForFrameFn(bridges, item.scene, undefined, undefined));
      if (target?.ready) {
        try {
          const trustDomain = resolveAnnotationTrustDomain(serverMode, item);
          const restorePayload = () => buildRestoreAnchorPayload(item, trustDomain, newAnnotationId());
          const result = /** @type {{ navigating?: boolean, located?: boolean } | null | undefined} */ (
            await target.request(BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, restorePayload())
          );
          if (result?.navigating) {
            target = /** @type {typeof targetFrame} */ (
              await waitForFrameFn(bridges, item.scene, item['x-anchor'].route, target.documentKey)
            );
            if (target) {
              const after = /** @type {{ located?: boolean } | null | undefined} */ (
                await target.request(BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, restorePayload())
              );
              located = after?.located === true;
            }
          } else {
            located = result?.located === true;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error ?? '');
          onError(message);
        }
      }
    }
    if (!located && target?.ready && item.scrollY !== undefined) {
      await target.request(BRIDGE_COMMANDS.SCROLL_TO, { x: target.state?.scrollX, y: item.scrollY });
      if (!item['x-anchor']) located = true;
    }
  } catch {
    onError('无法滚动到标注位置。');
  }
  return located;
}

/**
 * 绑定评论模式下画板 iframe 的点击与页面桥锚点落点监听
 * @param {{
 *   frame: {
 *     documentKey?: unknown,
 *     subscribeInspection: (handler: (message: Record<string, unknown>) => void) => () => void,
 *   },
 *   documentKey: unknown,
 *   selected: string | null | undefined,
 *   boards: Map<string, unknown>,
 *   bridges: Map<string, unknown>,
 *   onAddFromFrame: (board: unknown, point: { x: number, y: number }, anchor?: unknown) => void,
 * }} params
 * @returns {() => void}
 */
export function attachFrameCommentListeners({ frame, documentKey, selected, boards, bridges, onAddFromFrame }) {
  /** @type {{ target: Element, x: number, y: number } | null} */
  let press = null;
  function cancelPress() { press = null; }
  /** @param {unknown} target @param {number} x @param {number} y */
  function hitsFrame(target, x, y) {
    return isFrameCommentTargetValid({ target, x, y, selected, frame, documentKey, bridges });
  }
  /** @param {PointerEvent} event */
  function onFrameDown(event) {
    cancelPress();
    if (
      event.isTrusted && event.isPrimary && event.button === 0 && !event.defaultPrevented &&
      event.pointerType === 'mouse' && event.target instanceof Element &&
      hitsFrame(event.target, event.clientX, event.clientY)
    ) {
      press = { target: event.target, x: event.clientX, y: event.clientY };
    }
  }
  /** @param {PointerEvent} event */
  function onFrameMove(event) {
    if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) >= 4) cancelPress();
  }
  /** @param {number} clientX @param {number} clientY */
  function finishPress(clientX, clientY) {
    const start = press;
    cancelPress();
    if (
      !start ||
      Math.hypot(clientX - start.x, clientY - start.y) >= 4 ||
      !hitsFrame(start.target, clientX, clientY) ||
      isClientPointInCommentSafeZone({ x: clientX, y: clientY })
    ) {
      return;
    }
    const box = start.target.getBoundingClientRect();
    const x = (clientX - box.left) / box.width;
    const y = (clientY - box.top) / box.height;
    const board = selected !== null && selected !== undefined ? boards.get(selected) : undefined;
    if (board && x >= 0 && x < 1 && y >= 0 && y < 1) onAddFromFrame(board, { x, y });
  }
  /** @param {MouseEvent} event */
  function onFrameClick(event) {
    if (event.isTrusted && event.button === 0 && event.detail && !event.defaultPrevented && event.target === press?.target) {
      finishPress(event.clientX, event.clientY);
    } else {
      cancelPress();
    }
  }
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  document.addEventListener('pointerdown', onFrameDown, options);
  document.addEventListener('pointermove', onFrameMove, options);
  document.addEventListener('click', onFrameClick, options);
  for (const type of ['pointercancel', 'keydown', 'wheel', 'visibilitychange']) {
    document.addEventListener(type, cancelPress, options);
  }
  const unsubscribe = frame.subscribeInspection((message) => {
    const point = /** @type {{ x: number, y: number, width?: number, height?: number } | null | undefined} */ (message.point);
    const anchor = message.anchor;
    if (message.type === BRIDGE_INSPECTION_EVENTS.COMMENT_POINTER_RELEASE && point) finishPress(point.x, point.y);
    const targetBoard = selected !== null && selected !== undefined ? boards.get(selected) : undefined;
    if (message.type === BRIDGE_PAGE_TYPES.ANNOTATION_ADD && targetBoard && point && (point.width ?? 0) > 0 && (point.height ?? 0) > 0) {
      cancelPress();
      onAddFromFrame(targetBoard, { x: point.x / /** @type {number} */ (point.width), y: point.y / /** @type {number} */ (point.height) }, anchor);
    }
  });
  return () => {
    controller.abort();
    unsubscribe();
  };
}

/**
 * @param {Record<string, unknown>} parkedDraft
 */
export function buildResumedDraft(parkedDraft) {
  const isFreeCanvas = parkedDraft.targetKind === 'free-canvas';
  return {
    ...parkedDraft,
    targetKind: isFreeCanvas ? 'free-canvas' : 'board-element',
    ...(isFreeCanvas ? { hoverPreview: false } : {}),
  };
}

/**
 * @param {{ id: string, text?: string }} item
 * @param {{ id: string, text?: string } | null | undefined} reply
 * @param {unknown} etag
 */
export function buildEditDraft(item, reply, etag) {
  const text = (reply ?? item).text;
  return {
    type: 'edit',
    id: item.id,
    replyId: reply?.id,
    text,
    baseText: text,
    etag,
  };
}

/**
 * 派发直连评论并裁剪已投递历史命令
 * @param {{
 *   onDirectDispatchComment?: ((annotationId: string, targetAgentId: string | null, opts: Record<string, unknown>) => Promise<{ ok?: boolean, [key: string]: unknown }>) | null,
 *   annotationId: string,
 *   targetAgentId: string | null,
 *   options: Record<string, unknown>,
 *   boardId: string | null,
 *   historyEngine: unknown,
 *   pruneDelivered: (historyEngine: unknown, payload: { annotationIds: string[] }) => void,
 *   setPending: (value: boolean) => void,
 * }} params
 */
export async function dispatchReviewCommentDirect({
  onDirectDispatchComment,
  annotationId,
  targetAgentId,
  options,
  boardId,
  historyEngine,
  pruneDelivered,
  setPending,
}) {
  if (!onDirectDispatchComment) return { ok: true };
  setPending(true);
  try {
    const res = await onDirectDispatchComment(annotationId, targetAgentId, { ...options, boardId });
    if (res?.ok && historyEngine) pruneDelivered(historyEngine, { annotationIds: [annotationId] });
    return res;
  } finally {
    setPending(false);
  }
}

/**
 * 计算 CanvasAnnotations 浮层展示所需的派生状态
 * @param {{
 *   scene: { boards: Array<{ id: string, title?: string }> },
 *   review: {
 *     note?: ReviewNoteEntry | null,
 *     pinHighlight?: string | null,
 *     items: ReviewNoteEntry[],
 *     replies: { get: (id: string) => unknown },
 *   },
 *   bridges: Map<string, { state?: { route?: string, viewport: { w: number, h: number } } | null }>,
 *   projection: { pins?: Array<{ id: string, [key: string]: unknown }>, adding?: boolean, anchorId?: string, anchor?: Record<string, unknown> | null } | null | undefined,
 *   itemsById: Map<string, ReviewNoteEntry>,
 *   changeItemsByAnnotationId: Map<string, unknown> | null | undefined,
 *   isAdding: boolean,
 *   canVerifyItemFn: (item: unknown) => boolean,
 * }} params
 */
export function deriveCanvasAnnotationsView({
  scene,
  review,
  bridges,
  projection,
  itemsById,
  changeItemsByAnnotationId,
  isAdding,
  canVerifyItemFn,
}) {
  const activeNote = isAdding ? null : (review.note ?? null);
  const displayed = activeNote ?? (review.pinHighlight ? itemsById.get(review.pinHighlight) ?? null : null);
  const activeBoard = displayed ? scene.boards.find(entry => entry.id === displayed.scene) ?? null : null;
  const activeState = activeBoard ? bridges.get(activeBoard.id)?.state ?? null : null;
  const drifted = isAnnotationDrifted(displayed, activeBoard, activeState);
  const pins = projection?.pins ?? EMPTY_REVIEW_ITEMS;
  const anchoredPins = mergeAnchoredPins(pins, activeNote, projection, review.items);
  const activeChangeItem = displayed ? changeItemsByAnnotationId?.get(displayed.id) ?? null : null;
  const canVerify = Boolean(activeChangeItem && canVerifyItemFn(activeChangeItem));
  const replyDraft = activeNote ? review.replies.get(activeNote.id) : undefined;
  return { activeNote, displayed, drifted, anchoredPins, canVerify, replyDraft };
}


