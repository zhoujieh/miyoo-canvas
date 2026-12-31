// @ts-check
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';

/**
 * @param {{
 *   state: import('./bridge-env.d.ts').BridgeState,
 *   signal: (type: string, detail?: Record<string, unknown>) => void,
 *   canvasHit: (event: any) => boolean,
 * }} ctx
 */
export function createCommentPointerController({ state, signal, canvasHit }) {
  let pointerFrame = 0;
  /** @type {{ x: number, y: number } | null} */
  let pointerPoint = null;
  let localPress = false;
  let releaseFrame = 0;

  function pointerEnabled() {
    return state.canvas
      && state.binding
      && state.canvasInteractive
      && state.canvasTool === 'comment'
      && !state.space
      && !state.hostSpace
      && !state.restoring
      && !document.hidden
      && state.canvasMetrics.clip;
  }

  function clearCommentPointer() {
    if (!pointerPoint) return;
    cancelAnimationFrame(pointerFrame);
    pointerFrame = 0;
    pointerPoint = state.pointerOwner = null;
    document.documentElement.removeAttribute('data-miyoo-comment-pointer');
    signal(BRIDGE_PAGE_TYPES.COMMENT_POINTER, { point: null });
  }

  function cancelRelease() {
    cancelAnimationFrame(releaseFrame);
    releaseFrame = 0;
    localPress = false;
  }

  /**
   * @param {number} x
   * @param {number} y
   * @param {any} [owner]
   */
  function commentPointer(x, y, owner = null) {
    if (!pointerEnabled() || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x >= innerWidth || y < 0 || y >= innerHeight) {
      return clearCommentPointer();
    }
    pointerPoint = { x, y };
    state.pointerOwner = owner;
    if (pointerFrame) return;
    pointerFrame = requestAnimationFrame(() => {
      pointerFrame = 0;
      if (
        !pointerPoint
        || !pointerEnabled()
        || (state.pointerOwner && document.elementFromPoint(pointerPoint.x, pointerPoint.y) !== state.pointerOwner.frame)
      ) {
        return clearCommentPointer();
      }
      if (!state.pointerOwner) document.documentElement.toggleAttribute('data-miyoo-comment-pointer', true);
      signal(BRIDGE_PAGE_TYPES.COMMENT_POINTER, { point: pointerPoint });
    });
  }

  window.addEventListener('pointerdown', event => {
    cancelRelease();
    localPress = Boolean(pointerEnabled()) && event.isTrusted && event.pointerType === 'mouse';
  }, true);
  window.addEventListener('pointerup', event => {
    const local = localPress;
    cancelRelease();
    if (
      local
      || !pointerEnabled()
      || !event.isTrusted
      || !event.isPrimary
      || event.button !== 0
      || event.pointerType !== 'mouse'
      || !canvasHit(event)
    ) {
      return;
    }
    const pt = { x: event.clientX, y: event.clientY };
    releaseFrame = requestAnimationFrame(() => {
      releaseFrame = 0;
      if (pointerEnabled()) signal(BRIDGE_PAGE_TYPES.COMMENT_POINTER, { point: pt, released: true });
    });
  }, true);
  for (const type of ['click', 'pointercancel', 'keydown']) window.addEventListener(type, cancelRelease, true);
  for (const type of ['blur', 'pagehide']) window.addEventListener(type, cancelRelease);

  window.addEventListener('pointermove', event => {
    if (event.buttons && pointerEnabled()) localPress = true;
    if (!pointerEnabled() || event.pointerType === 'touch' || event.buttons || !canvasHit(event)) return clearCommentPointer();
    commentPointer(event.clientX, event.clientY);
  }, true);
  window.addEventListener('pointerout', event => {
    if (!event.relatedTarget && !state.pointerOwner) clearCommentPointer();
  }, true);
  window.addEventListener('touchstart', clearCommentPointer, { capture: true, passive: true });
  for (const type of ['pointercancel', 'blur', 'pagehide']) window.addEventListener(type, clearCommentPointer);
  document.addEventListener('visibilitychange', clearCommentPointer);

  return { pointerEnabled, clearCommentPointer, commentPointer, cancelRelease };
}
