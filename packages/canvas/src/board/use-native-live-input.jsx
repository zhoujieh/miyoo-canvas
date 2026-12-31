// @ts-check
import { useCallback, useEffect, useRef } from 'react';
import { NATIVE_BURST_MS, classifyPointerGesture, wheelDeltaToSwipe } from './native-live-model.mjs';
import { postNativeLive } from './use-native-live-stream';

const TEXT_COALESCE_MS = 16;

/** @param {any} params */
function bindNativeLiveWheel({ el, stateRef, sendInput, stageScale }) {
  const handleWheel = (/** @type {any} */ event) => {
    if (event.metaKey || event.ctrlKey || event.defaultPrevented) return;
    if (el.closest?.('[data-space-pan]')) return;
    event.preventDefault();
    event.stopPropagation();
    if (stateRef.current.wheelPending) return;
    const rect = el.getBoundingClientRect();
    const swipe = wheelDeltaToSwipe({
      deltaX: event.deltaX,
      deltaY: event.deltaY,
      rectWidth: rect.width,
      rectHeight: rect.height,
      stageScale,
    });
    if (!swipe) return;
    stateRef.current.wheelPending = true;
    sendInput(swipe);
    setTimeout(() => { stateRef.current.wheelPending = false; }, 120);
  };
  el.addEventListener('wheel', handleWheel, { passive: false });
  return () => el.removeEventListener('wheel', handleWheel);
}

/** @param {any} params */
function useNativeLivePointerKeyboard({ liveReady, stageScale, containerRef, inputRef, stateRef, sendInput }) {
  const handlePointerDown = useCallback((/** @type {any} */ event) => {
    if (!liveReady || event.button !== 0) return;
    if (containerRef.current?.closest?.('[data-space-pan]')) return;
    const rect = event.currentTarget.getBoundingClientRect();
    stateRef.current.pointer = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      rectLeft: rect.left,
      rectTop: rect.top,
      rectWidth: rect.width,
      rectHeight: rect.height,
      timestamp: Date.now(),
    };
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    inputRef.current?.focus({ preventScroll: true });
  }, [containerRef, inputRef, liveReady, stateRef]);

  const handlePointerUp = useCallback((/** @type {any} */ event) => {
    const start = stateRef.current.pointer;
    stateRef.current.pointer = null;
    if (!liveReady || !start || start.pointerId !== event.pointerId) return;
    const gesture = classifyPointerGesture(
      start,
      { clientX: event.clientX, clientY: event.clientY, timestamp: Date.now() },
      { stageScale },
    );
    if (gesture) sendInput(gesture);
    inputRef.current?.focus({ preventScroll: true });
  }, [inputRef, liveReady, sendInput, stageScale, stateRef]);

  const handlePointerCancel = useCallback(() => {
    stateRef.current.pointer = null;
  }, [stateRef]);

  const handleKeyDown = useCallback((/** @type {any} */ event) => {
    if (!liveReady || stateRef.current.composing) return;
    if (event.key === 'Escape') {
      inputRef.current?.blur();
      return;
    }
    if (event.key === 'Enter' || event.key === 'Backspace') {
      event.preventDefault();
      event.stopPropagation();
      sendInput({ kind: 'key', key: event.key });
    }
  }, [inputRef, liveReady, sendInput, stateRef]);

  const handleCompositionStart = useCallback(() => { stateRef.current.composing = true; }, [stateRef]);
  const handleCompositionEnd = useCallback((/** @type {any} */ event) => {
    stateRef.current.composing = false;
    const value = event.currentTarget.value;
    event.currentTarget.value = '';
    if (value) sendInput({ kind: 'text', text: value });
  }, [sendInput, stateRef]);
  const handleInput = useCallback((/** @type {any} */ event) => {
    if (stateRef.current.composing) return;
    const value = event.currentTarget.value;
    if (!value) return;
    event.currentTarget.value = '';
    sendInput({ kind: 'text', text: value });
  }, [sendInput, stateRef]);

  return {
    handlePointerDown,
    handlePointerUp,
    handlePointerCancel,
    handleKeyDown,
    handleCompositionStart,
    handleCompositionEnd,
    handleInput,
  };
}

/**
 * 管理原生实时容器的 FIFO 串行输入队列、文本合并、指针手势、键盘输入、非被动滚轮与命令句柄。
 * @param {any} params
 */
export function useNativeLiveInput({
  boardId,
  liveReady,
  stageScale,
  containerRef,
  inputRef,
  actionRef,
  burstUntilRef,
  flushPendingTextRef,
  markBurstRef,
  triggerForceReload,
}) {
  const stateRef = useRef(/** @type {any} */ ({
    pointer: null,
    composing: false,
    wheelPending: false,
    queue: Promise.resolve(),
    pendingText: '',
    pendingTextTimer: 0,
  }));

  const markBurst = useCallback(() => {
    burstUntilRef.current = Date.now() + NATIVE_BURST_MS;
  }, [burstUntilRef]);
  markBurstRef.current = markBurst;

  const enqueueInput = useCallback((/** @type {any} */ event) => {
    if (!event) return;
    markBurst();
    stateRef.current.queue = stateRef.current.queue
      .then(() => postNativeLive({ action: 'input', boardId, event }))
      .then(() => undefined, () => undefined);
  }, [boardId, markBurst]);

  const flushPendingText = useCallback(() => {
    if (stateRef.current.pendingTextTimer) {
      clearTimeout(stateRef.current.pendingTextTimer);
      stateRef.current.pendingTextTimer = 0;
    }
    const text = stateRef.current.pendingText;
    stateRef.current.pendingText = '';
    if (text) enqueueInput({ kind: 'text', text });
  }, [enqueueInput]);
  flushPendingTextRef.current = flushPendingText;

  const sendInput = useCallback((/** @type {any} */ event) => {
    if (!event || !liveReady) return;
    if (event.kind === 'text') {
      stateRef.current.pendingText += event.text;
      if (!stateRef.current.pendingTextTimer) {
        stateRef.current.pendingTextTimer = setTimeout(flushPendingText, TEXT_COALESCE_MS);
      }
      return;
    }
    flushPendingText();
    enqueueInput(event);
  }, [enqueueInput, flushPendingText, liveReady]);

  useEffect(() => {
    if (!actionRef) return undefined;
    actionRef.current = {
      reload: triggerForceReload,
      sendKey: (/** @type {string} */ key) => {
        if (!liveReady || !key) return;
        sendInput({ kind: 'key', key });
      },
      sendSwipeBack: () => {
        if (!liveReady) return;
        sendInput({ kind: 'swipe', x1: 0.02, y1: 0.5, x2: 0.72, y2: 0.5, durationMs: 220 });
      },
    };
    return () => {
      if (actionRef) actionRef.current = null;
    };
  }, [actionRef, liveReady, sendInput, triggerForceReload]);

  // 原生非被动 wheel 监听：在激活的原生容器内滚动直接驱动 App 滑动
  useEffect(() => {
    const el = containerRef.current;
    if (!liveReady || !el) return undefined;
    return bindNativeLiveWheel({ el, stateRef, sendInput, stageScale });
  }, [containerRef, liveReady, sendInput, stageScale]);

  return useNativeLivePointerKeyboard({
    liveReady,
    stageScale,
    containerRef,
    inputRef,
    stateRef,
    sendInput,
  });
}
