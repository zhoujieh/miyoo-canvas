// @ts-check
import { useCallback, useEffect, useRef, useState } from 'react';
import { sseTopicHub } from '../canvas/canvas-data';
import { requestJsonResponse } from '../lib/request-json.mjs';
import {
  clearComponentRecommendation,
  hasComponentLibraryContent,
  readComponentLibraryHidden,
  readComponentRecommendation,
  writeComponentLibraryHidden,
  writeComponentRecommendation,
} from './component-library-model.mjs';

const INITIAL_DOC_STATE = /** @type {{ componentId: string | null, content: string, loading: boolean, error: string }} */ ({ componentId: null, content: '', loading: false, error: '' });
const INITIAL_LIB_STATE = /** @type {{ library: any, repoMounted: boolean, mountStatus: string, allowedFrameOrigins: string[], loading: boolean, error: string }} */ ({
  library: null,
  repoMounted: false,
  mountStatus: 'unmounted',
  allowedFrameOrigins: [],
  loading: false,
  error: '',
});

/**
 * 组件库数据与实时同步 Hook（首次打开懒加载、SSE 刷新与推荐、按需拉取 docFile）。
 * @param {{ projectSlug?: string, storage?: Storage | null, sessionStorage?: Storage | null, eventKey?: number, recommendationEvent?: any, isPublicReview?: boolean, topicHub?: any }} [options]
 */
export function useComponentLibrary({
  projectSlug = 'default',
  storage = null,
  sessionStorage = null,
  eventKey = 0,
  recommendationEvent = null,
  isPublicReview = false,
  topicHub = sseTopicHub,
} = {}) {
  const [libState, setLibState] = useState(INITIAL_LIB_STATE);
  const [docState, setDocState] = useState(INITIAL_DOC_STATE);
  const [recommendation, setRecommendation] = useState(() => readComponentRecommendation(sessionStorage, projectSlug));
  const [hidden, setHiddenState] = useState(() => readComponentLibraryHidden(storage, projectSlug));
  const loadedOnceRef = useRef(false);
  const activatedRef = useRef(false);

  useEffect(() => {
    setHiddenState(readComponentLibraryHidden(storage, projectSlug));
    setRecommendation(readComponentRecommendation(sessionStorage, projectSlug));
    loadedOnceRef.current = false;
  }, [storage, sessionStorage, projectSlug]);

  const refresh = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setLibState(prev => ({ ...prev, loading: true }));
    try {
      const { ok, payload } = await requestJsonResponse('/api/component-library');
      if (!ok) {
        if (!silent) setLibState(prev => ({ ...prev, loading: false, error: payload?.message || '读取组件库失败' }));
        return false;
      }
      setLibState({
        library: payload?.library ?? null,
        repoMounted: Boolean(payload?.repoMounted),
        mountStatus: typeof payload?.mountStatus === 'string' ? payload.mountStatus : (payload?.repoMounted ? 'mounted' : 'unmounted'),
        allowedFrameOrigins: Array.isArray(payload?.allowedFrameOrigins) ? payload.allowedFrameOrigins : [],
        loading: false,
        error: '',
      });
      if (payload?.recommendation) {
        setRecommendation(payload.recommendation);
        writeComponentRecommendation(sessionStorage, projectSlug, payload.recommendation);
      }
      loadedOnceRef.current = true;
      return true;
    } catch {
      if (!silent) setLibState(prev => ({ ...prev, loading: false, error: '无法连接组件库接口' }));
      return false;
    }
  }, [sessionStorage, projectSlug]);

  const ensureLoaded = useCallback(() => {
    activatedRef.current = true;
    if (!loadedOnceRef.current) void refresh({ silent: false });
  }, [refresh]);

  const applyRecommendation = useCallback((/** @type {any} */ incoming) => {
    if (!incoming || typeof incoming !== 'object') return;
    const nextRec = incoming.items?.length ? incoming : null;
    setRecommendation(nextRec);
    if (nextRec) writeComponentRecommendation(sessionStorage, projectSlug, nextRec);
    else clearComponentRecommendation(sessionStorage, projectSlug);
  }, [sessionStorage, projectSlug]);

  useEffect(() => {
    if (eventKey > 0 && (activatedRef.current || isPublicReview)) void refresh({ silent: loadedOnceRef.current });
    else if (isPublicReview && !loadedOnceRef.current) void refresh({ silent: true });
  }, [eventKey, isPublicReview, refresh]);

  useEffect(() => {
    if (recommendationEvent && typeof recommendationEvent === 'object') applyRecommendation(recommendationEvent);
  }, [recommendationEvent, applyRecommendation]);

  useEffect(() => {
    if (!topicHub?.subscribe) return undefined;
    return topicHub.subscribe('component-library', (/** @type {any} */ msg) => {
      if (msg?.kind === 'recommendation' && msg.recommendation) {
        applyRecommendation(msg.recommendation);
        return;
      }
      if (activatedRef.current || isPublicReview) void refresh({ silent: loadedOnceRef.current });
    });
  }, [topicHub, isPublicReview, refresh, applyRecommendation]);

  const clearRecommendation = useCallback(() => {
    setRecommendation(null);
    clearComponentRecommendation(sessionStorage, projectSlug);
  }, [sessionStorage, projectSlug]);

  const loadComponentDoc = useCallback(async (/** @type {any} */ component) => {
    const id = component?.id ?? null;
    if (isPublicReview || !libState.repoMounted || !id || !component?.docFile) {
      setDocState({ componentId: id, content: '', loading: false, error: '' });
      return;
    }
    setDocState({ componentId: id, content: '', loading: true, error: '' });
    try {
      const { ok, payload } = await requestJsonResponse(`/api/component-library/doc?componentId=${encodeURIComponent(id)}`);
      setDocState(ok
        ? { componentId: id, content: String(payload?.content ?? ''), loading: false, error: '' }
        : { componentId: id, content: '', loading: false, error: payload?.message || '读取组件文档失败' });
    } catch {
      setDocState({ componentId: id, content: '', loading: false, error: '读取组件文档失败' });
    }
  }, [isPublicReview, libState.repoMounted]);

  const setHidden = useCallback((/** @type {boolean} */ nextHidden) => {
    const value = Boolean(nextHidden);
    setHiddenState(value);
    writeComponentLibraryHidden(storage, projectSlug, value);
  }, [storage, projectSlug]);

  return {
    ...libState,
    recommendation,
    hidden,
    hasContent: hasComponentLibraryContent(libState.library),
    docState,
    ensureLoaded,
    refresh,
    clearRecommendation,
    loadComponentDoc,
    setHidden,
  };
}
