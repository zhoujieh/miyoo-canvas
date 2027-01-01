// @ts-check
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { deriveBoardPointFromAnchor } from '@miyoo/schema/element-anchor';
import { deriveSheetSummary, hydrateServerChangeSheet, sameStyleRoute, styleReplyKey } from './change-sheet-model.mjs';
import { readJsonResponse, requestJson } from '../lib/request-json.mjs';
import { CHANGES_API } from './changes-api.mjs';
import { safeRandomUUID } from '@miyoo/schema/uuid';
import {
  buildStyleDiffChanges,
  createDebouncedSceneRefresher,
  createDoneItemTracker,
  createDoneSceneTracker,
  normalizeElementPoint,
} from './change-sheet-trackers.mjs';
import { useChangeSheetDeliveryActions } from './use-change-sheet-actions.mjs';

/** @public */
export { createDebouncedSceneRefresher, createDoneItemTracker, createDoneSceneTracker, readJsonResponse };

export function useChangeSheet(/** @type {any} */ {
  projectIdHint,
  changesEventKey,
  annotationsEtag,
  canvasEtag,
  connected,
  patchDocument,
  agents = [],
  enabled = true,
}) {
  const [serverPayload, setServerPayload] = useState(/** @type {any} */ (null));
  const [open, setOpen] = useState(false);
  const [inFlight, setInFlight] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [missingTargetIds, setMissingTargetIds] = useState(() => /** @type {Set<any>} */ (new Set()));
  const [otherPageIds, setOtherPageIds] = useState(() => /** @type {Set<any>} */ (new Set()));
  // 跨 ETag 重读保留本地输入，即使原行因另一端的验证或删除而卸载。
  const [styleReplies, setStyleReplies] = useState(() => /** @type {Map<any, any>} */ (new Map()));
  const editStyleReply = useCallback((/** @type {any} */ item, /** @type {any} */ text) => {
    setStyleReplies(previous => {
      const next = new Map(previous);
      const key = styleReplyKey(item);
      if (text) next.set(key, { id: item.id, createdAt: item.createdAt, text });
      else next.delete(key);
      return next;
    });
  }, []);
  const payloadRef = useRef(/** @type {any} */ (null));
  const etagRef = useRef(/** @type {any} */ (null));
  const queueRef = useRef(Promise.resolve());
  const inFlightRef = useRef(false);
  const notifyDepthRef = useRef(0);
  const prevRemainingRef = useRef(0);
  const errorRef = useRef('');
  const noticeRef = useRef('');
  const reportError = useCallback((/** @type {any} */ message) => {
    const normalized = message || '';
    errorRef.current = normalized;
    setError(normalized);
  }, []);

  const applyServerPayload = useCallback((/** @type {any} */ payload) => {
    if (!payload) return;
    payloadRef.current = payload;
    if (Object.hasOwn(payload, 'etag')) {
      etagRef.current = payload.etag ?? null;
    }
    setServerPayload(payload);
  }, []);

  const fetchChanges = useCallback(async () => {
    try {
      const payload = await requestJson(CHANGES_API.root);
      setLoadError('');
      applyServerPayload(payload);
      return payload;
    } catch (err) {
      console.error('[miyoo-canvas] 修改单加载失败:', /** @type {any} */ (err).message, /** @type {any} */ (err).code ? `(${/** @type {any} */ (err).code})` : '');
      setLoadError(/** @type {any} */ (err).message || '修改单加载失败');
      throw err;
    }
  }, [applyServerPayload]);

  const enqueue = useCallback((/** @type {any} */ task) => {
    const next = queueRef.current.then(task, task);
    queueRef.current = next.catch((/** @type {unknown} */ err) => { console.debug?.("[change-sheet] queue", err); });
    return next;
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void enqueue(() => fetchChanges().catch(err => {
      if (connected) setError(err.message);
    }));
  }, [enabled, enqueue, fetchChanges, changesEventKey, annotationsEtag, canvasEtag, connected]);

  const agentsById = useMemo(
    () => new Map((agents ?? []).filter((/** @type {any} */ a) => a?.agentId).map((/** @type {any} */ a) => [a.agentId, a])),
    [agents],
  );

  const state = useMemo(
    () => hydrateServerChangeSheet(serverPayload, {
      projectId: projectIdHint,
      inFlight,
      error,
      agentsById,
    }),
    [serverPayload, projectIdHint, inFlight, error, agentsById],
  );
  const summary = useMemo(() => deriveSheetSummary(state), [state]);

  // 全部待办清零时自动收起左下角浮层，避免留着空壳挡住画布。
  useEffect(() => {
    if (prevRemainingRef.current > 0 && summary.remaining === 0 && !styleReplies.size) {
      setOpen(false);
    }
    prevRemainingRef.current = summary.remaining;
  }, [summary.remaining, styleReplies]);

  const mutateDraftWithRetry = useCallback(async (/** @type {any} */ buildBody) => enqueue(async () => {
    setError('');
    const execute = async () => {
      const current = payloadRef.current ?? await fetchChanges();
      const etag = etagRef.current ?? 'missing';
      const body = buildBody(current);
      if (!body) return current;
      return requestJson(CHANGES_API.root, {
        method: 'PATCH',
        etag,
        withPageToken: true,
        body: { ...body, projectId: current.projectId },
      });
    };

    try {
      const next = await execute();
      applyServerPayload({ ...(payloadRef.current ?? {}), ...next });
      return next;
    } catch (err) {
      if (/** @type {any} */ (err).status === 409 && /** @type {any} */ (err).code === 'ETAG_CONFLICT') {
        await fetchChanges();
        const retried = await execute();
        applyServerPayload({ ...(payloadRef.current ?? {}), ...retried });
        return retried;
      }
      setError(/** @type {any} */ (err).message);
      throw err;
    }
  }), [enqueue, fetchChanges, applyServerPayload]);

  const syncStyleChange = useCallback(async (/** @type {any} */ { page, element, beforeDraft, afterDraft, sharedMeta }) => {
    if (!page?.sceneId || !element?.selector) return null;
    const changes = buildStyleDiffChanges(beforeDraft, afterDraft);
    if (!changes.length) return null;
    const anchor = element.anchor ?? null;
    const point = deriveBoardPointFromAnchor(anchor) ?? normalizeElementPoint(element.rect, page.device) ?? anchor?.element?.point;
    const anchorId = element.anchorId ?? anchor?.anchorId ?? null;
    return mutateDraftWithRetry((/** @type {any} */ current) => ({
      op: 'upsertStyle',
      sceneId: page.sceneId,
      sceneTitle: page.sceneTitle,
      route: page.route,
      device: page.device ?? null,
      serviceId: page.serviceId ?? null,
      selector: element.selector,
      elementText: element.text ?? null,
      tag: element.tag ?? null,
      ...(anchor ? { anchor } : {}),
      ...(anchorId ? { anchorId } : {}),
      ...(point ? { point } : {}),
      changes,
      ...(sharedMeta ? {
        scopeMode: sharedMeta.scopeMode,
        ruleSelector: sharedMeta.ruleSelector ?? null,
        fallbackSignature: sharedMeta.fallbackSignature ?? null,
        affectedCount: sharedMeta.affectedCount ?? 1,
        affectedScenes: sharedMeta.affectedScenes ?? [page.sceneId],
      } : {}),
      // 交付后的意见归修改单所有。普通属性编辑只提交值，不覆盖其他端的补评。
      ...(afterDraft?.note && !current.data.items.some((/** @type {any} */ item) => {
        if (item.kind !== 'style' || !changes.some((/** @type {any} */ change) => change.prop === item.prop)) return false;
        if (sharedMeta && (item.serviceId ?? null) === (page.serviceId ?? null)) {
          if (sharedMeta.ruleSelector && item.ruleSelector === sharedMeta.ruleSelector) return true;
          if (sharedMeta.fallbackSignature && item.fallbackSignature === sharedMeta.fallbackSignature) return true;
        }
        return item.sceneId === page.sceneId && item.selector === element.selector && sameStyleRoute(item, page.route);
      }) ? { note: afterDraft.note } : {}),
    }));
  }, [mutateDraftWithRetry]);

  const syncStyleNote = useCallback(async (/** @type {any} */ { page, element, draft, note }) => {
    if (!page?.sceneId || !element?.selector || !draft?.changes?.length) return null;
    return mutateDraftWithRetry(() => ({
      op: 'upsertStyle',
      sceneId: page.sceneId,
      sceneTitle: page.sceneTitle,
      route: page.route,
      device: page.device ?? null,
      serviceId: page.serviceId ?? null,
      selector: element.selector,
      elementText: element.text ?? null,
      tag: element.tag ?? null,
      changes: draft.changes.map((/** @type {any} */ change) => ({
        prop: change.prop,
        label: change.label ?? change.prop,
        before: change.before ?? null,
        after: change.after ?? null,
        token: change.token?.reference ?? change.token ?? null,
      })),
      note: note ?? '',
    }));
  }, [mutateDraftWithRetry]);

  const upsertPrompt = useCallback(async (/** @type {any} */ {
    id = null,
    text,
    sceneId = null,
    sceneTitle = null,
    route = null,
    serviceId = null,
    selector = null,
    elementText = null,
    tag = null,
    point = null,
    worldPoint = null,
    anchor = null,
    anchorId = null,
    targetType = null,
    skills = [],
    preferredMcps = [],
    beforeSnapshotKey = null,
  } = {}) => {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return null;
    const promptId = id || `prompt:${safeRandomUUID().slice(0, 12)}`;
    const updated = /** @type {any} */ (await mutateDraftWithRetry(() => ({
      op: 'upsertPrompt',
      id: promptId,
      text: trimmed,
      ...(sceneId ? { sceneId } : {}),
      ...(sceneTitle ? { sceneTitle } : {}),
      ...(route ? { route } : {}),
      ...(serviceId ? { serviceId } : {}),
      ...(selector ? { selector } : {}),
      ...(elementText ? { elementText } : {}),
      ...(tag ? { tag } : {}),
      ...(point ? { point } : {}),
      ...(worldPoint ? { worldPoint } : {}),
      ...(anchor ? { anchor } : {}),
      ...(anchorId ? { anchorId } : {}),
      ...(targetType ? { targetType } : {}),
      ...(Array.isArray(skills) && skills.length ? { skills } : {}),
      ...(Array.isArray(preferredMcps) && preferredMcps.length ? { preferredMcps } : {}),
      ...(beforeSnapshotKey ? { beforeSnapshotKey } : {}),
    })));
    if (!updated) return null;
    return updated?.data?.items?.find((/** @type {any} */ entry) => entry.id === promptId) ?? { id: promptId };
  }, [mutateDraftWithRetry]);

  const attachAnchorCrop = useCallback(async (/** @type {any} */ { anchorId, cropRef } = {}) => {
    if (!anchorId || !cropRef?.id) return false;
    try {
      await mutateDraftWithRetry(() => ({ op: 'attachAnchorCrop', anchorId, cropRef }));
      return true;
    } catch {
      return false;
    }
  }, [mutateDraftWithRetry]);

  const clearPendingStyleDrafts = useCallback(async () => enqueue(async () => {
    const current = payloadRef.current ?? await fetchChanges();
    const pendingStyles = (current?.data?.items ?? []).filter((/** @type {any} */ item) =>
      item.kind === 'style'
      && item.status === 'pending'
      && (item.deliveredRevision ?? 0) === 0
      && !item.activeBatchId);
    for (const item of pendingStyles) {
      const etag = etagRef.current ?? 'missing';
      const updated = await requestJson(CHANGES_API.root, {
        method: 'PATCH',
        etag,
        withPageToken: true,
        body: { op: 'deleteStyleDraft', projectId: current.projectId, id: item.id },
      });
      applyServerPayload({ ...(payloadRef.current ?? {}), ...updated });
    }
  }), [enqueue, fetchChanges, applyServerPayload]);

  const deleteStyleItem = useCallback(async (/** @type {any} */ itemId, /** @type {any} */ { allowDelivered = false } = {}) => {
    if (!itemId) return false;
    setError('');
    try {
      await mutateDraftWithRetry((/** @type {any} */ current) => {
        if (!current?.data?.items?.some((/** @type {any} */ item) => item.id === itemId)) return null;
        return allowDelivered
          ? { op: 'deleteStyleDraft', id: itemId, allowDelivered: true }
          : { op: 'deleteStyleDraft', id: itemId };
      });
      return true;
    } catch {
      return false;
    }
  }, [mutateDraftWithRetry]);

  const selectItem = useCallback((/** @type {any} */ itemId) => {
    setError('');
    setServerPayload((/** @type {any} */ prev) => (prev?.data ? { ...prev, data: { ...prev.data, selectedItemId: itemId } } : prev));
    void mutateDraftWithRetry(() => ({
      op: 'select',
      selectedItemId: itemId,
    })).catch((/** @type {unknown} */ err) => { console.debug?.("[change-sheet] queue", err); });
  }, [mutateDraftWithRetry]);

  const markMissingTarget = useCallback((/** @type {any} */ itemId, /** @type {any} */ missing) => {
    if (!itemId) return;
    setMissingTargetIds(prev => {
      const has = prev.has(itemId);
      if (Boolean(missing) === has) return prev;
      const next = new Set(prev);
      if (missing) next.add(itemId);
      else next.delete(itemId);
      return next;
    });
  }, []);

  const markOtherPage = useCallback((/** @type {any} */ itemId, /** @type {any} */ other) => {
    if (!itemId) return;
    setOtherPageIds(prev => {
      if (Boolean(other) === prev.has(itemId)) return prev;
      const next = new Set(prev);
      if (other) next.add(itemId);
      else next.delete(itemId);
      return next;
    });
  }, []);

  const delivery = useChangeSheetDeliveryActions({
    enqueue,
    fetchChanges,
    applyServerPayload,
    mutateDraftWithRetry,
    payloadRef,
    etagRef,
    inFlightRef,
    notifyDepthRef,
    noticeRef,
    reportError,
    setError,
    setInFlight,
    stateItems: state.items,
    patchDocument,
    annotationsEtag,
  });

  return {
    loaded: Boolean(serverPayload),
    state: {
      ...state,
      styleReplies,
      editStyleReply,
    },
    summary,
    open,
    setOpen,
    toggleOpen: () => setOpen(prev => !prev),
    error,
    loadError,
    clearError: () => reportError(''),
    getLastError: () => errorRef.current,
    getLastNotice: () => noticeRef.current,
    missingTargetIds,
    otherPageIds,
    markOtherPage,
    markMissingTarget,
    refresh: () => enqueue(() => fetchChanges()),
    getLatestItems: () => payloadRef.current?.data?.items ?? state.items,
    syncStyleChange,
    syncStyleNote,
    upsertPrompt,
    attachAnchorCrop,
    clearPendingStyleDrafts,
    deleteStyleItem,
    selectItem,
    notifyAgent: delivery.notifyAgent,
    recallItems: delivery.recallItems,
    retryBatch: delivery.retryBatch,
    supersedeBatch: delivery.supersedeBatch,
    verifyItem: (/** @type {any} */ id) => delivery.verifyItems([id]),
    completeItem: (/** @type {any} */ id) => delivery.verifyItems([id], { allowPending: true }),
    verifyItems: delivery.verifyItems,
    markHandled: delivery.markHandled,
    forceDismissItems: delivery.forceDismissItems,
    addFollowUpReply: delivery.addFollowUpReply,
  };
}
