// @ts-check
import { useCallback, useEffect, useRef, useState } from 'react';
import { disposeQuietly } from '@miyoo/schema/errors';
import { createHistoryEngine } from './history-engine.mjs';
import { collectSceneAssetRefs } from './canvas-commands.mjs';
import { projectUrl, withPageTokenHeaders } from '../lib/project-path.mjs';
import { collectImageAssetSrcs } from '../canvas/free-elements-model.mjs';

const NOTICE_TIMEOUT_MS = 8000;

/** @param {{ elements?: unknown[], scenes?: unknown[] } | null | undefined} canvas */
function collectActiveCanvasAssetSrcs(canvas) {
  const active = new Set(collectImageAssetSrcs(/** @type {Parameters<typeof collectImageAssetSrcs>[0]} */ (canvas?.elements ?? [])));
  collectSceneAssetRefs(canvas?.scenes ?? [], active);
  return active;
}

/** @param {any[]} entries */
function collectCommandAssetSrcs(entries) {
  /** @type {Set<string>} */
  const srcs = new Set();
  for (const cmd of entries ?? []) {
    for (const src of cmd?.assetSrcs ?? []) {
      if (typeof src === 'string' && src) srcs.add(src);
    }
  }
  return srcs;
}

/** @param {any[]} entries */
function collectCommandMediaIds(entries) {
  /** @type {Set<string>} */
  const ids = new Set();
  for (const cmd of entries ?? []) {
    for (const id of cmd?.mediaIds ?? []) {
      if (typeof id === 'string' && id) ids.add(id);
    }
  }
  return ids;
}

/** @param {any} annotations */
function collectLiveAnnotationMediaIds(annotations) {
  /** @type {Set<string>} */
  const ids = new Set();
  for (const item of annotations?.items ?? []) {
    for (const att of item?.['x-attachments'] ?? []) {
      if (typeof att?.id === 'string' && att.id) ids.add(att.id);
    }
    for (const reply of item?.['x-replies'] ?? []) {
      for (const att of reply?.['x-attachments'] ?? []) {
        if (typeof att?.id === 'string' && att.id) ids.add(att.id);
      }
    }
  }
  return ids;
}

/**
 * 统一画布撤销栈 React Hook：
 * - 持有唯一 createHistoryEngine 实例（内存态，刷新清空）；
 * - 负责跨场景自动切回来源场景、冲突/错误提示（8 秒自动消失）、淘汰回调与 pagehide keepalive 资产/媒体延迟清理。
 * @param {{
 *   getLatestSnapshot?: () => any,
 *   onAfterRestore?: ((command: any, meta: any) => any) | null,
 *   canEditCanvas?: boolean,
 *   canWriteAnnotation?: boolean,
 *   isPublicReview?: boolean,
 * }} [options]
 */
export function useCanvasHistory({
  getLatestSnapshot,
  onAfterRestore = null,
  canEditCanvas = true,
  canWriteAnnotation = true,
  isPublicReview = false,
} = {}) {
  const [notice, setNotice] = useState('');
  const [noticeKey, setNoticeKey] = useState(0);
  const snapshotRef = useRef(getLatestSnapshot);
  snapshotRef.current = getLatestSnapshot;
  const afterRestoreRef = useRef(onAfterRestore);
  afterRestoreRef.current = onAfterRestore;
  const capsRef = useRef({ canEditCanvas, canWriteAnnotation, isPublicReview });
  capsRef.current = { canEditCanvas, canWriteAnnotation, isPublicReview };
  const sweptRef = useRef(false);

  const showNotice = useCallback((/** @type {string} */ text) => {
    setNotice(text || '');
    if (text) setNoticeKey(k => k + 1);
  }, []);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(''), NOTICE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [notice, noticeKey]);

  const requestAssetCleanup = useCallback((/** @type {string[] | undefined} */ targetSrcs, /** @type {string[]} */ protectedSrcs, { keepalive = false } = {}) => {
    const { canEditCanvas: canEdit, isPublicReview: isPub } = capsRef.current;
    if (!canEdit || isPub || typeof fetch !== 'function') return;
    void disposeQuietly(fetch(projectUrl('/api/assets/cleanup'), {
      method: 'POST',
      headers: withPageTokenHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ targetSrcs, protectedSrcs }),
      ...(keepalive ? { keepalive: true } : {}),
    }));
  }, []);

  const requestMediaCleanup = useCallback((/** @type {string[] | undefined} */ targetIds, /** @type {string[]} */ protectedIds, { keepalive = false } = {}) => {
    const { canWriteAnnotation: canWrite, isPublicReview: isPub } = capsRef.current;
    if (!canWrite || isPub || typeof fetch !== 'function' || !targetIds?.length) return;
    void disposeQuietly(fetch(projectUrl('/api/annotations/media?action=cleanup'), {
      method: 'POST',
      headers: withPageTokenHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ targetIds, protectedIds }),
      ...(keepalive ? { keepalive: true } : {}),
    }));
  }, []);

  /** @type {import('react').MutableRefObject<ReturnType<typeof createHistoryEngine> | null>} */
  const engineRef = useRef(null);
  if (!engineRef.current) {
    engineRef.current = createHistoryEngine({
      getSnapshot: () => snapshotRef.current?.() ?? { data: null, etags: {} },
      onNotice: (/** @type {string} */ text) => showNotice(text),
      onAfterRestore: async (/** @type {any} */ command, /** @type {any} */ meta) => {
        await afterRestoreRef.current?.(command, meta);
      },
      onEvict: (/** @type {any[]} */ evicted, /** @type {{ past?: any[], future?: any[] }} */ remaining) => {
        const snap = snapshotRef.current?.();
        const remainingAll = [...(remaining?.past ?? []), ...(remaining?.future ?? [])];

        const evictedAssets = collectCommandAssetSrcs(evicted);
        if (evictedAssets.size > 0) {
          const activeAssets = collectActiveCanvasAssetSrcs(snap?.data?.canvas);
          const protectedAssets = collectCommandAssetSrcs(remainingAll);
          const toRemove = [...evictedAssets].filter(src => !activeAssets.has(src) && !protectedAssets.has(src));
          if (toRemove.length > 0) {
            requestAssetCleanup(toRemove, [...protectedAssets]);
          }
        }

        const evictedMedia = collectCommandMediaIds(evicted);
        if (evictedMedia.size > 0) {
          const activeMedia = collectLiveAnnotationMediaIds(snap?.data?.annotations);
          const protectedMedia = collectCommandMediaIds(remainingAll);
          const toRemove = [...evictedMedia].filter(id => !activeMedia.has(id) && !protectedMedia.has(id));
          if (toRemove.length > 0) {
            requestMediaCleanup(toRemove, [...protectedMedia]);
          }
        }
      },
    });
  }

  const engine = engineRef.current;
  const [state, setState] = useState(() => engine.getState());

  useEffect(() => engine.subscribe(setState), [engine]);

  useEffect(() => {
    const snap = snapshotRef.current?.();
    if (sweptRef.current || !snap?.data?.canvas || !canEditCanvas || isPublicReview) return;
    sweptRef.current = true;
    const protectedSrcs = [...collectCommandAssetSrcs([...engine.getState().past, ...engine.getState().future])];
    requestAssetCleanup(undefined, protectedSrcs);
  }, [canEditCanvas, isPublicReview, engine, requestAssetCleanup]);

  useEffect(() => {
    const onPageHide = () => {
      const snap = snapshotRef.current?.();
      const all = [...engine.getState().past, ...engine.getState().future];

      const historyAssets = collectCommandAssetSrcs(all);
      if (historyAssets.size > 0) {
        const activeAssets = collectActiveCanvasAssetSrcs(snap?.data?.canvas);
        const orphanAssets = [...historyAssets].filter(src => !activeAssets.has(src));
        if (orphanAssets.length > 0) {
          requestAssetCleanup(orphanAssets, [], { keepalive: true });
        }
      }

      const historyMedia = collectCommandMediaIds(all);
      if (historyMedia.size > 0) {
        const activeMedia = collectLiveAnnotationMediaIds(snap?.data?.annotations);
        const orphanMedia = [...historyMedia].filter(id => !activeMedia.has(id));
        if (orphanMedia.length > 0) {
          requestMediaCleanup(orphanMedia, [], { keepalive: true });
        }
      }
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [engine, requestAssetCleanup, requestMediaCleanup]);

  return {
    engine,
    state,
    canUndo: state.canUndo,
    canRedo: state.canRedo,
    pending: state.pending,
    notice,
    showNotice,
    clearNotice: () => setNotice(''),
    push: engine.push,
    runAndPush: engine.runAndPush,
    undo: engine.undo,
    redo: engine.redo,
    restore: engine.restore,
    pruneWhere: engine.pruneWhere,
    clear: engine.clear,
    flush: engine.flush,
  };
}
