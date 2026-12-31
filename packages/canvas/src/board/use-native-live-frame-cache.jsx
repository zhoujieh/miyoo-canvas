// @ts-check
import { useCallback, useEffect, useRef, useState } from 'react';
import { createLiveFrameCache, persistCanvasSnapshotWithEpoch } from './native-live-model.mjs';

const sharedFrameCache = createLiveFrameCache(24);

/** @param {any} params */
async function decodeAndPaintJpegLoop({
  bytes,
  boardId,
  canvasRef,
  decodeRef,
  isStale,
  onFallbackUrl,
  onFirstPaint,
}) {
  if (typeof createImageBitmap !== 'function' || !canvasRef.current) {
    if (isStale()) return;
    const url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
    sharedFrameCache.set(boardId, url, '');
    onFallbackUrl(url);
    return;
  }
  if (decodeRef.current.decoding) {
    // 背压保护：解码未完成时仅保留最新一帧，避免弱网/远程堆积旧帧卡顿
    decodeRef.current.queuedFrame = bytes;
    return;
  }
  decodeRef.current.decoding = true;
  let nextBytes = bytes;
  try {
    while (nextBytes && !isStale()) {
      const bitmap = await createImageBitmap(new Blob([nextBytes], { type: 'image/jpeg' }));
      if (isStale()) {
        bitmap.close?.();
        return;
      }
      const canvas = canvasRef.current;
      if (canvas) {
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
        }
        canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
        if (!decodeRef.current.hasPainted) {
          decodeRef.current.hasPainted = true;
          onFirstPaint();
        }
      }
      bitmap.close?.();
      nextBytes = decodeRef.current.queuedFrame;
      decodeRef.current.queuedFrame = null;
    }
  } catch {
    // 忽略单帧损坏，保留上一帧避免黑屏
  } finally {
    decodeRef.current.decoding = false;
  }
}

/**
 * 管理原生实时画面的帧缓存、canvas 双缓冲解码背压及单调世代号（generation epoch）定格快照落盘。
 * @param {any} params
 */
export function useNativeLiveFrameCache({ boardId, canvasRef }) {
  const cachedEntry = sharedFrameCache.get(boardId);
  const [liveFrameUrl, setLiveFrameUrl] = useState(cachedEntry?.objectUrl ?? null);
  const [hasLiveCanvasFrame, setHasLiveCanvasFrame] = useState(false);
  const [broken, setBroken] = useState(false);
  const [imgAttempt, setImgAttempt] = useState(0);

  const etagRef = useRef(cachedEntry?.etag ?? '');
  const decodeRef = useRef(/** @type {{ decoding: boolean, queuedFrame: any, hasPainted: boolean }} */ ({
    decoding: false,
    queuedFrame: null,
    hasPainted: false,
  }));
  const epochRef = useRef({ epoch: 0, mounted: true, boardId });

  useEffect(() => {
    const epochState = epochRef.current;
    epochState.mounted = true;
    return () => {
      epochState.mounted = false;
      epochState.epoch += 1;
    };
  }, []);

  useEffect(() => {
    if (epochRef.current.boardId === boardId) return;
    epochRef.current.boardId = boardId;
    epochRef.current.epoch += 1;
    decodeRef.current.hasPainted = false;
    decodeRef.current.queuedFrame = null;
    const nextCached = sharedFrameCache.get(boardId);
    etagRef.current = nextCached?.etag ?? '';
    setLiveFrameUrl(nextCached?.objectUrl ?? null);
    setHasLiveCanvasFrame(false);
    setBroken(false);
  }, [boardId]);

  const bumpEpoch = useCallback(() => {
    epochRef.current.epoch += 1;
    return epochRef.current.epoch;
  }, []);

  const resetLiveCanvas = useCallback(() => {
    decodeRef.current.hasPainted = false;
    decodeRef.current.queuedFrame = null;
    setHasLiveCanvasFrame(false);
  }, []);

  const snapshotCanvasOnIdle = useCallback(() => {
    const shouldCapture = decodeRef.current.hasPainted && Boolean(canvasRef.current?.toBlob);
    const snapshotEpoch = ++epochRef.current.epoch;
    if (shouldCapture) {
      persistCanvasSnapshotWithEpoch({
        canvas: canvasRef.current,
        boardId,
        etag: etagRef.current,
        frameCache: sharedFrameCache,
        expectedEpoch: snapshotEpoch,
        isEpochCurrent: (/** @type {number} */ expected) => (
          epochRef.current.mounted
          && epochRef.current.epoch === expected
          && epochRef.current.boardId === boardId
        ),
        onCommit: (/** @type {string} */ url) => setLiveFrameUrl(url),
      });
    }
    decodeRef.current.hasPainted = false;
    setHasLiveCanvasFrame(false);
  }, [boardId, canvasRef]);

  const paintJpegBytes = useCallback(async (/** @type {any} */ bytes, /** @type {any} */ isCancelled) => {
    const paintEpoch = epochRef.current.epoch;
    await decodeAndPaintJpegLoop({
      bytes,
      boardId,
      canvasRef,
      decodeRef,
      isStale: () => (
        isCancelled()
        || !epochRef.current.mounted
        || epochRef.current.epoch !== paintEpoch
        || epochRef.current.boardId !== boardId
      ),
      onFallbackUrl: (/** @type {string} */ url) => {
        setLiveFrameUrl(url);
        setBroken(false);
      },
      onFirstPaint: () => {
        setHasLiveCanvasFrame(true);
        setBroken(false);
      },
    });
  }, [boardId, canvasRef]);

  return {
    liveFrameUrl,
    hasLiveCanvasFrame,
    broken,
    imgAttempt,
    etagRef,
    bumpEpoch,
    resetLiveCanvas,
    snapshotCanvasOnIdle,
    paintJpegBytes,
    markBroken: useCallback(() => setBroken(true), []),
    retryImage: useCallback(() => {
      setBroken(false);
      setImgAttempt((/** @type {any} */ v) => v + 1);
    }, []),
  };
}
