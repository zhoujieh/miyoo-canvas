// @ts-check
import { useEffect, useLayoutEffect, useRef } from 'react';

/**
 * 胶囊多行 / 上下文抽屉切换时的帧高度平滑过渡。
 * @param {{ multiline: boolean, hasContextBar: boolean, reduced: boolean, activeDraftId: string, displayComposerText: string }} params
 */
export function useCapsuleFrameTransition({ multiline, hasContextBar, reduced, activeDraftId, displayComposerText }) {
  const frameRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const frameAnimRef = useRef(/** @type {any} */ (null));
  const lastStableFrameHeightRef = useRef(/** @type {number | null} */ (null));
  const prevLayoutSigRef = useRef(/** @type {string | null} */ (null));
  const prevFrameDraftIdRef = useRef(activeDraftId);

  useEffect(() => () => {
    frameAnimRef.current?.cancel?.();
    frameAnimRef.current = null;
  }, []);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const layoutSig = `${multiline ? 'm' : 's'}:${hasContextBar ? 'c' : 'n'}`;
    if (prevFrameDraftIdRef.current !== activeDraftId) {
      prevFrameDraftIdRef.current = activeDraftId;
      frameAnimRef.current?.cancel?.();
      frameAnimRef.current = null;
      prevLayoutSigRef.current = layoutSig;
      const h = Math.ceil(frame.offsetHeight || 0);
      lastStableFrameHeightRef.current = h > 0 ? h : null;
      return;
    }
    const prevSig = prevLayoutSigRef.current;
    prevLayoutSigRef.current = layoutSig;
    if (prevSig === null || prevSig === layoutSig) {
      if (!frameAnimRef.current) {
        const h = Math.ceil(frame.offsetHeight || 0);
        if (h > 0) lastStableFrameHeightRef.current = h;
      }
      return;
    }
    const activeAnim = frameAnimRef.current;
    const rectH = activeAnim ? frame.getBoundingClientRect?.().height : NaN;
    const fromH = Number.isFinite(rectH) && rectH > 0 ? rectH : (lastStableFrameHeightRef.current ?? 0);
    if (activeAnim) {
      activeAnim.cancel?.();
      frameAnimRef.current = null;
    }
    const toH = Math.ceil(frame.offsetHeight || frame.getBoundingClientRect?.().height || 0);
    const isReduced = Boolean(
      reduced
      || (typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches),
    );
    if (!isReduced && fromH > 0 && toH > 0 && Math.abs(fromH - toH) >= 2 && typeof frame.animate === 'function') {
      const anim = frame.animate(
        [{ height: `${fromH}px`, overflow: 'hidden' }, { height: `${toH}px`, overflow: 'hidden' }],
        { duration: 170, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
      );
      frameAnimRef.current = anim ?? null;
      if (anim) {
        const clear = () => {
          if (frameAnimRef.current === anim) frameAnimRef.current = null;
          if (toH > 0) lastStableFrameHeightRef.current = toH;
        };
        anim.onfinish = clear;
        anim.oncancel = clear;
      }
    } else {
      lastStableFrameHeightRef.current = toH > 0 ? toH : null;
    }
  }, [multiline, hasContextBar, reduced, activeDraftId]);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame || frameAnimRef.current) return;
    const h = Math.ceil(frame.offsetHeight || 0);
    if (h > 0) lastStableFrameHeightRef.current = h;
  }, [displayComposerText, multiline, hasContextBar]);

  return frameRef;
}

/**
 * 胶囊挂载或切换草稿时自动聚焦输入框（非行内语音录制期间跳过）。
 * @param {{ inputRef: import('react').RefObject<any>, activeDraftId: string, autoFocus: boolean, promptVoicePhase: string, isInlineVoice: boolean }} params
 */
export function useCapsuleAutoFocus({ inputRef, activeDraftId, autoFocus, promptVoicePhase, isInlineVoice }) {
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el || !autoFocus || (promptVoicePhase === 'recording' && !isInlineVoice)) return;
    if (typeof document !== 'undefined' && document.activeElement !== el) {
      el.focus?.({ preventScroll: true });
    }
  }, [inputRef, activeDraftId, autoFocus, promptVoicePhase, isInlineVoice]);
}
