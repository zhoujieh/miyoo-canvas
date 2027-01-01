// @ts-check
import { useCallback, useEffect, useRef, useState } from 'react';
import { disposeQuietly } from '@miyoo/schema/errors';
import { createHistoryEngine } from './history-engine.mjs';
import { collectSceneAssetRefs, createAgentOpCommand } from './canvas-commands.mjs';
import { buildAgentOpLogPath } from '../agents/agents-api.mjs';
import { sseTopicHub } from '../canvas/sse-topic-hub.mjs';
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
 * 订阅在线 Agent `op-log` SSE 事件及断线补拉，按 `rev` 去重构造成可逆 `actorKind: 'agent'` 历史步骤。
 * @param {{ engine: ReturnType<typeof createHistoryEngine>, patchRef: { current: unknown }, topicHub?: typeof sseTopicHub }} params
 */
export function subscribeAgentOpLogToHistory({ engine, patchRef, topicHub = sseTopicHub }) {
  /** @type {number | null} */
  let baselineRev = null;
  let lastAgentRev = 0;
  /** @type {Set<number>} */
  const seenRevs = new Set();
  let disposed = false;

  /** @param {Record<string, unknown>} entry */
  const ingestAgentOp = entry => {
    if (disposed || !entry || entry.actorKind !== 'agent' || !patchRef.current) return;
    const rev = Number(entry.rev);
    if (!Number.isFinite(rev) || rev <= 0 || seenRevs.has(rev)) return;
    if (baselineRev !== null && rev <= baselineRev) return;
    const cmd = createAgentOpCommand({
      op: entry,
      patchDocument: /** @type {Parameters<typeof createAgentOpCommand>[0]['patchDocument']} */ (patchRef.current),
    });
    if (!cmd) return;
    seenRevs.add(rev);
    lastAgentRev = Math.max(lastAgentRev, rev);
    engine.push(cmd, { actorKind: 'agent' });
  };

  const offStateRev = topicHub.subscribe('state-rev', payload => {
    const rev = Number(payload?.rev);
    if (!Number.isFinite(rev) || rev < 0) return;
    if (baselineRev === null) {
      baselineRev = payload?.hasDelta ? Math.max(0, rev - 1) : rev;
      lastAgentRev = Math.max(lastAgentRev, baselineRev);
    } else if (rev < baselineRev || rev < lastAgentRev) {
      baselineRev = payload?.hasDelta ? Math.max(0, rev - 1) : rev;
      lastAgentRev = baselineRev;
      seenRevs.clear();
    }
  });
  const offOpLog = topicHub.subscribe('op-log', ingestAgentOp);
  const offSseOpen = topicHub.subscribe('sse-open', payload => {
    if (disposed || !payload?.reconnect || baselineRev === null || typeof fetch !== 'function') return;
    const since = Math.max(baselineRev, lastAgentRev);
    void disposeQuietly(
      fetch(projectUrl(buildAgentOpLogPath(since)))
        .then(res => (res.ok ? res.json() : null))
        .then(body => {
          if (disposed || !Array.isArray(body?.items)) return;
          for (const item of body.items) ingestAgentOp(item);
        }),
    );
  });
  return () => {
    disposed = true;
    offStateRev();
    offOpLog();
    offSseOpen();
  };
}

/**
 * 历史条目淘汰时的资产/媒体延迟清理逻辑（抽离至模块顶层以保持 Hook 简洁）。
 * @param {{ evicted: unknown[], remaining: { past?: unknown[], future?: unknown[] } | null | undefined, snap: Record<string, unknown> | null | undefined, requestAssetCleanup: (targets: string[] | undefined, protectedSrcs: string[]) => void, requestMediaCleanup: (targets: string[] | undefined, protectedIds: string[]) => void }} params
 */
function cleanupEvictedHistoryResources({ evicted, remaining, snap, requestAssetCleanup, requestMediaCleanup }) {
  const remainingAll = [...(remaining?.past ?? []), ...(remaining?.future ?? [])];
  const data = /** @type {{ canvas?: { elements?: unknown[], scenes?: unknown[] }, annotations?: unknown } | undefined} */ (snap?.data);
  const evictedAssets = collectCommandAssetSrcs(evicted);
  if (evictedAssets.size > 0) {
    const activeAssets = collectActiveCanvasAssetSrcs(data?.canvas);
    const protectedAssets = collectCommandAssetSrcs(remainingAll);
    const toRemove = [...evictedAssets].filter(src => !activeAssets.has(src) && !protectedAssets.has(src));
    if (toRemove.length > 0) requestAssetCleanup(toRemove, [...protectedAssets]);
  }
  const evictedMedia = collectCommandMediaIds(evicted);
  if (evictedMedia.size > 0) {
    const activeMedia = collectLiveAnnotationMediaIds(data?.annotations);
    const protectedMedia = collectCommandMediaIds(remainingAll);
    const toRemove = [...evictedMedia].filter(id => !activeMedia.has(id) && !protectedMedia.has(id));
    if (toRemove.length > 0) requestMediaCleanup(toRemove, [...protectedMedia]);
  }
}

/**
 * 统一画布撤销栈 React Hook：
 * - 持有唯一 createHistoryEngine 实例（内存态，刷新清空）；
 * - 负责跨场景自动切回来源场景、冲突/错误提示（8 秒自动消失）、淘汰回调与 pagehide keepalive 资产/媒体延迟清理。
 * @param {{
 *   getLatestSnapshot?: () => any,
 *   patchDocument?: unknown,
 *   onAfterRestore?: ((command: any, meta: any) => any) | null,
 *   canEditCanvas?: boolean,
 *   canWriteAnnotation?: boolean,
 *   isPublicReview?: boolean,
 * }} [options]
 */
export function useCanvasHistory({
  getLatestSnapshot,
  patchDocument = null,
  onAfterRestore = null,
  canEditCanvas = true,
  canWriteAnnotation = true,
  isPublicReview = false,
} = {}) {
  const [notice, setNotice] = useState('');
  const [noticeKey, setNoticeKey] = useState(0);
  const snapshotRef = useRef(getLatestSnapshot);
  snapshotRef.current = getLatestSnapshot;
  const patchRef = useRef(patchDocument);
  patchRef.current = patchDocument;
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
        cleanupEvictedHistoryResources({
          evicted, remaining, snap: snapshotRef.current?.(), requestAssetCleanup, requestMediaCleanup,
        });
      },
    });
  }

  const engine = engineRef.current;
  const [state, setState] = useState(() => engine.getState());

  useEffect(() => {
    const unsubState = engine.subscribe(setState);
    const unsubAgent = canEditCanvas && !isPublicReview
      ? subscribeAgentOpLogToHistory({ engine, patchRef })
      : null;
    return () => {
      unsubState();
      unsubAgent?.();
    };
  }, [engine, canEditCanvas, isPublicReview]);

  const undoAgent = useCallback(() => engine.undo({ actorKind: 'agent' }), [engine]);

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
    agentStepCount: state.agentStepCount,
    pending: state.pending,
    notice,
    showNotice,
    clearNotice: () => setNotice(''),
    push: engine.push,
    runAndPush: engine.runAndPush,
    undo: engine.undo,
    undoAgent,
    redo: engine.redo,
    restore: engine.restore,
    pruneWhere: engine.pruneWhere,
    clear: engine.clear,
    flush: engine.flush,
  };
}
