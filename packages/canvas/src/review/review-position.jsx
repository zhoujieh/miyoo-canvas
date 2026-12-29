// @ts-check
import { useLayoutEffect, useRef, useState } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { measureViewport } from '../workspace/viewport-insets.mjs';
import { clamp } from '../canvas/shared-utils.mjs';

export const contentSize = (/** @type {any} */ { device }) => ({
  w: device.w,
  h: device.h,
});

/**
 * 判断 `useReviewProjection` 是否需要启动 60fps DOM 投影循环：
 * 本地协作模式（`hidePassivePins === true`）默认休眠后台 rAF，仅在语音/激活评论/画板草稿/停驻草稿期间按需唤醒。
 */
export function shouldRunReviewProjection(/** @type {any} */ {
  visible = false,
  hidePassivePins = false,
  hideDraftComposer = false,
  overlays = true,
  review = null,
  voiceState = null,
} = {}) {
  if (!visible) return false;
  if (!hidePassivePins) return true;
  const hasVoice = Boolean(voiceState?.phase && voiceState.phase !== 'idle');
  const hasActiveNote = Boolean(review?.active);
  const hasBoardDraft = Boolean(review?.draft && review.draft.targetKind !== 'free-canvas');
  const hasParkedBoardDraft = Boolean(
    overlays && Array.isArray(review?.parked) && review.parked.some((/** @type {any} */ entry) => entry?.targetKind !== 'free-canvas'),
  );
  return hasVoice || hasActiveNote || hasBoardDraft || hasParkedBoardDraft || (!hideDraftComposer && Boolean(review?.draft));
}

export function useReviewProjection(/** @type {any} */ { scene, review, bridges, area, visible, enabled = true, voiceState = null }) {
  const [projection, setProjection] = useState(/** @type {any} */ (null));
  const latest = useRef(/** @type {any} */ (null));
  latest.current = { scene, review, bridges, voiceState };
  // 同一标记由草稿转正文时保留投影和锚点订阅。
  const voiceTargetId = voiceState?.phase !== 'idle' && voiceState?.targetKind === 'new' ? voiceState.id : null;
  const targetId = voiceTargetId ?? ((review.draft?.type === 'add' && review.draft?.targetKind !== 'free-canvas') ? review.draft.id : review.active);
  const active = Boolean(visible && enabled);
  useLayoutEffect(() => {
    if (!active) {
      setProjection(null);
      return;
    }
    /** @type {any} */ let frame;
    /** @type {any} */ let prior;
    const synced = new Map();
    function measure() {
      const viewport = area.current;
      if (!viewport) return;
      const { scene, review, bridges, voiceState } = latest.current;
      const { bounds } = measureViewport(viewport);
      const sheet = viewport.closest('.workspace')?.querySelector('.change-sheet-popover:not([data-viewport-edge])');
      if (sheet) bounds.bottom = Math.min(bounds.bottom, sheet.getBoundingClientRect().top);
      const boards = new Map(scene.boards.map((/** @type {any} */ board) => [board.id, board]));
      const geometry = new Map();
      const anchors = new Map();
      function routeMatchesLayer(/** @type {any} */ item) {
        const stack = bridges.getStack?.(item?.scene);
        if (!stack?.stackActive) return true;
        const activeRoute = bridges.get(item.scene)?.state?.route;
        if (!activeRoute || item.route === undefined) return true;
        return item.route === activeRoute;
      }
      function include(/** @type {any} */ item, id = item?.id) {
        if (!item?.['x-anchor'] || !boards.has(item.scene) || !routeMatchesLayer(item)) return;
        if (!anchors.has(item.scene)) anchors.set(item.scene, []);
        anchors.get(item.scene).push({ id, anchor: item['x-anchor'] });
      }
      for (const item of review.items) include(item);
      if (review.note && !review.items.some((/** @type {any} */ item) => item.id === review.note.id)) include(review.note);
      for (const draft of review.parked) {
        if (draft?.targetKind !== 'free-canvas') include(draft.anchor, draft.id);
      }
      if (review.draft?.type === 'add' && review.draft?.targetKind !== 'free-canvas') include(review.draft.anchor, review.draft.id);
      if (voiceState?.phase !== 'idle' && voiceState?.targetKind === 'new' && voiceState.anchor) {
        include(voiceState.anchor, voiceState.id);
      }
      for (const id of boards.keys()) {
        const bridge = bridges.get(id);
        if (!bridge?.ready) { synced.delete(id); continue; }
        const notes = anchors.get(id) ?? [];
        if (!notes.length && !synced.has(id)) continue;
        const signature = bridge.documentKey + JSON.stringify(notes);
        if (synced.get(id) !== signature) {
          synced.set(id, signature);
          void bridge.request(BRIDGE_COMMANDS.SYNC_ANCHORS, { notes, source: 'review' }).catch(() => {
            if (synced.get(id) === signature) synced.delete(id);
          });
        }
      }
      function point(/** @type {any} */ item, keepOffscreen = false, id = item?.id, fallbackOnNullAnchor = false) {
        if (!item || !boards.has(item.scene)) return null;
        if (!keepOffscreen && !routeMatchesLayer(item)) return null;
        if (!geometry.has(item.scene)) {
          const esc = CSS.escape(item.scene);
          const node = viewport.querySelector(`[data-board="${esc}"] .device-stack-layer[data-stack-top="true"] .device-layer-body`) ??
            viewport.querySelector(`[data-board="${esc}"] .device-content`);
          const activeBridge = bridges.get(item.scene);
          const size = activeBridge?.state?.viewport ?? contentSize(boards.get(item.scene));
          geometry.set(item.scene, node && {
            rect: node.getBoundingClientRect(), size, scroll: Math.max(0, activeBridge?.state?.scrollY ?? 0),
          });
        }
        const owner = geometry.get(item.scene);
        if (!owner?.rect.width || !owner?.rect.height) return null;
        const { rect, size, scroll } = owner;
        const anchored = item['x-anchor'] && bridges.get(item.scene)?.anchorPoints[id];
        if (anchored === null && !fallbackOnNullAnchor) return null;
        const localY = anchored ? anchored.y / anchored.height * size.h
          : (item.scrollY ?? 0) + item.point.y * (item.device?.h ?? size.h) - scroll;
        const localX = anchored ? anchored.x / anchored.width : item.point.x;
        const x = rect.left + localX * rect.width;
        const y = rect.top + clamp(localY / size.h, 0, 1) * rect.height;
        const inside = localY >= 0 && localY <= size.h && x >= rect.left && x <= rect.right &&
          x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom;
        return inside || keepOffscreen ? { x, y, scene: item.scene } : null;
      }
      const pins = [], parked = [];
      for (const item of review.items) {
        const screen = point(item);
        if (screen) pins.push({ ...screen, id: item.id });
      }
      for (const draft of review.parked) {
        if (draft?.targetKind === 'free-canvas') continue;
        const screen = point(draft.anchor, false, draft.id);
        if (screen) parked.push({ ...screen, id: draft.id });
      }
      const adding = review.draft?.type === 'add' && review.draft?.targetKind !== 'free-canvas';
      const anchor = point(adding ? review.draft.anchor : review.note, true, adding ? review.draft.id : review.note?.id, adding);
      const voicePoint = (voiceState?.phase !== 'idle' && voiceState?.targetKind === 'new' && voiceState.anchor)
        ? point(voiceState.anchor, true, voiceState.id, true)
        : null;
      const next = {
        bounds, pins, parked, anchor, voicePoint, adding, anchorId: targetId, moving: viewport.hasAttribute('data-camera-moving'),
        zoom: Number(viewport.style.getPropertyValue('--miyoo-camera-zoom')) || 1 };
      const signature = JSON.stringify(next);
      if (signature !== prior) {
        prior = signature;
        setProjection(next);
      }
      frame = requestAnimationFrame(measure);
    }
    measure();
    return () => cancelAnimationFrame(frame);
  }, [area, active, targetId]);
  return projection;
}
