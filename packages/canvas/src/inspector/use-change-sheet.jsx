import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { sameReviewVersion, canReplyToItem, deriveSheetSummary, hydrateServerChangeSheet, nextUnverifiedItemId, sameStyleRoute, styleReplyKey } from './change-sheet-model.mjs';
import { serializeAvatarExtension } from '../review/review-author.mjs';
import { readJsonResponse, requestJson, requestJsonResponse } from '../lib/request-json.mjs';
import { safeRandomUUID } from '@miyoo/schema/uuid';

export { readJsonResponse };

function normalizeElementPoint(rect, device) {
  if (!rect || !device || !(device.w > 0) || !(device.h > 0)) return null;
  if (![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite)) return null;
  return {
    x: Math.max(0, Math.min(1, (rect.x + rect.w / 2) / device.w)),
    y: Math.max(0, Math.min(1, (rect.y + rect.h / 2) / device.h)),
  };
}

function buildStyleDiffChanges(beforeDraft, afterDraft) {
  const afterChanges = Array.isArray(afterDraft?.changes) ? afterDraft.changes : [];
  const beforeChanges = Array.isArray(beforeDraft?.changes) ? beforeDraft.changes : [];
  const beforeByProp = new Map(beforeChanges.map(change => [change.prop, change]));
  const afterByProp = new Map(afterChanges.map(change => [change.prop, change]));
  // 不把同一元素上未编辑的旧属性随其它属性一起回写。
  const result = afterChanges.filter(change => {
    const prev = beforeByProp.get(change.prop);
    return !prev || prev.after !== change.after ||
      (prev.token?.reference ?? prev.token) !== (change.token?.reference ?? change.token);
  }).map(change => ({
    prop: change.prop,
    label: change.label ?? change.prop,
    before: change.before ?? null,
    after: change.after ?? null,
    token: change.token?.reference ?? change.token ?? null,
  }));

  for (const prev of beforeChanges) {
    if (!afterByProp.has(prev.prop)) {
      result.push({
        prop: prev.prop,
        label: prev.label ?? prev.prop,
        before: prev.before ?? null,
        after: prev.before ?? null,
        token: null,
      });
    }
  }
  return result;
}

function isAwaitingVerifyItem(item) {
  if (!item || item.removedFromSource || item.legacyResolved) return false;
  if (item.unifiedState) return item.unifiedState === 'awaiting_verify';
  return (item.status === 'done' || item.status === 'replied')
    && !item.hasUnverifiedFollowUp
    && (item.revision ?? 1) <= (item.deliveredRevision ?? 0);
}

/**
 * 追踪修改单各条目进入「待验证（done / replied）」的状态迁移：
 * - 初次加载（loaded 为 false 或首次建立基线）仅记录当前基线，绝不触发刷新；
 * - 此后任意条目从非待验证态新变为待验证时，返回对应条目列表。
 */
export function createDoneItemTracker() {
  let initialized = false;
  let prevDoneById = new Map();

  return function collectNewlyDoneItems({ loaded = true, items = [] } = {}) {
    if (!loaded) return [];
    const nextDoneById = new Map();
    const newlyDoneItems = [];
    for (const item of items) {
      if (!item?.id) continue;
      const doneNow = isAwaitingVerifyItem(item);
      nextDoneById.set(item.id, doneNow);
      if (initialized && doneNow && !prevDoneById.get(item.id)) {
        newlyDoneItems.push(item);
      }
    }
    initialized = true;
    prevDoneById = nextDoneById;
    return newlyDoneItems;
  };
}

/**
 * 追踪修改单各条目进入「待验证（done）」的状态迁移：
 * - 初次加载（loaded 为 false 或首次建立基线）仅记录当前基线，绝不触发刷新；
 * - 此后任意条目从非待验证态（如 pending/notified/acked/queued/processing 或待返修）新变为待验证时，返回对应 sceneId。
 */
export function createDoneSceneTracker() {
  const trackItems = createDoneItemTracker();

  return function collectNewlyDoneScenes({ loaded = true, items = [] } = {}) {
    const newlyDoneItems = trackItems({ loaded, items });
    const newlyDoneScenes = new Set();
    for (const item of newlyDoneItems) {
      if (item.sceneId) newlyDoneScenes.add(item.sceneId);
      for (const sId of item.affectedScenes ?? []) newlyDoneScenes.add(sId);
    }
    return [...newlyDoneScenes];
  };
}

/**
 * 按 sceneId 合并防抖刷新调度器（默认 300ms）：
 * 同一画板短时间内收到多条完成回执只触发一次刷新，不同画板互不干扰。
 */
export function createDebouncedSceneRefresher(onRefreshScene, delayMs = 300) {
  const timers = new Map();
  return {
    schedule(sceneId) {
      if (!sceneId || typeof onRefreshScene !== 'function') return;
      if (timers.has(sceneId)) clearTimeout(timers.get(sceneId));
      const timer = setTimeout(() => {
        timers.delete(sceneId);
        void onRefreshScene(sceneId);
      }, delayMs);
      timers.set(sceneId, timer);
    },
    cancel(sceneId) {
      if (!sceneId) return;
      const timer = timers.get(sceneId);
      if (timer !== undefined) {
        clearTimeout(timer);
        timers.delete(sceneId);
      }
    },
    clear() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}

export function useChangeSheet({
  projectIdHint,
  changesEventKey,
  annotationsEtag,
  canvasEtag,
  connected,
  patchDocument,
  agents = [],
  enabled = true,
}) {
  const [serverPayload, setServerPayload] = useState(null);
  const [open, setOpen] = useState(false);
  const [inFlight, setInFlight] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [missingTargetIds, setMissingTargetIds] = useState(() => new Set());
  const [otherPageIds, setOtherPageIds] = useState(() => new Set());
  // 跨 ETag 重读保留本地输入，即使原行因另一端的验证或删除而卸载。
  const [styleReplies, setStyleReplies] = useState(() => new Map());
  const editStyleReply = useCallback((item, text) => {
    setStyleReplies(previous => {
      const next = new Map(previous);
      const key = styleReplyKey(item);
      if (text) next.set(key, { id: item.id, createdAt: item.createdAt, text });
      else next.delete(key);
      return next;
    });
  }, []);
  const payloadRef = useRef(null);
  const etagRef = useRef(null);
  const queueRef = useRef(Promise.resolve());
  const inFlightRef = useRef(false);
  const notifyDepthRef = useRef(0);
  const prevRemainingRef = useRef(0);
  const errorRef = useRef('');
  const noticeRef = useRef('');
  const reportError = useCallback(message => {
    const normalized = message || '';
    errorRef.current = normalized;
    setError(normalized);
  }, []);

  const applyServerPayload = useCallback(payload => {
    if (!payload) return;
    payloadRef.current = payload;
    if (Object.hasOwn(payload, 'etag')) {
      etagRef.current = payload.etag ?? null;
    }
    setServerPayload(payload);
  }, []);

  const fetchChanges = useCallback(async () => {
    try {
      const payload = await requestJson('/api/changes');
      setLoadError('');
      applyServerPayload(payload);
      return payload;
    } catch (err) {
      console.error('[miyoo-canvas] 修改单加载失败:', err.message, err.code ? `(${err.code})` : '');
      setLoadError(err.message || '修改单加载失败');
      throw err;
    }
  }, [applyServerPayload]);

  const enqueue = useCallback(task => {
    const next = queueRef.current.then(task, task);
    queueRef.current = next.catch(() => {});
    return next;
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void enqueue(() => fetchChanges().catch(err => {
      if (connected) setError(err.message);
    }));
  }, [enabled, enqueue, fetchChanges, changesEventKey, annotationsEtag, canvasEtag, connected]);

  const agentsById = useMemo(
    () => new Map((agents ?? []).filter(a => a?.agentId).map(a => [a.agentId, a])),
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

  const mutateDraftWithRetry = useCallback(async buildBody => enqueue(async () => {
    setError('');
    const execute = async () => {
      const current = payloadRef.current ?? await fetchChanges();
      const etag = etagRef.current ?? 'missing';
      const body = buildBody(current);
      if (!body) return current;
      return requestJson('/api/changes', {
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
      if (err.status === 409 && err.code === 'ETAG_CONFLICT') {
        await fetchChanges();
        const retried = await execute();
        applyServerPayload({ ...(payloadRef.current ?? {}), ...retried });
        return retried;
      }
      setError(err.message);
      throw err;
    }
  }), [enqueue, fetchChanges, applyServerPayload]);

  const syncStyleChange = useCallback(async ({ page, element, beforeDraft, afterDraft, sharedMeta }) => {
    if (!page?.sceneId || !element?.selector) return null;
    const changes = buildStyleDiffChanges(beforeDraft, afterDraft);
    if (!changes.length) return null;
    const anchor = element.anchor ?? null;
    const point = anchor?.element?.point ?? normalizeElementPoint(element.rect, page.device);
    const anchorId = element.anchorId ?? anchor?.anchorId ?? null;
    return mutateDraftWithRetry(current => ({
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
      ...(afterDraft?.note && !current.data.items.some(item => {
        if (item.kind !== 'style' || !changes.some(change => change.prop === item.prop)) return false;
        if (sharedMeta && (item.serviceId ?? null) === (page.serviceId ?? null)) {
          if (sharedMeta.ruleSelector && item.ruleSelector === sharedMeta.ruleSelector) return true;
          if (sharedMeta.fallbackSignature && item.fallbackSignature === sharedMeta.fallbackSignature) return true;
        }
        return item.sceneId === page.sceneId && item.selector === element.selector && sameStyleRoute(item, page.route);
      }) ? { note: afterDraft.note } : {}),
    }));
  }, [mutateDraftWithRetry]);

  const syncStyleNote = useCallback(async ({ page, element, draft, note }) => {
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
      changes: draft.changes.map(change => ({
        prop: change.prop,
        label: change.label ?? change.prop,
        before: change.before ?? null,
        after: change.after ?? null,
        token: change.token?.reference ?? change.token ?? null,
      })),
      note: note ?? '',
    }));
  }, [mutateDraftWithRetry]);

  const upsertPrompt = useCallback(async ({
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
    sessionId = null,
    beforeSnapshotKey = null,
  } = {}) => {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return null;
    const promptId = id || `prompt:${safeRandomUUID().slice(0, 12)}`;
    const updated = await mutateDraftWithRetry(() => ({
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
    }));
    if (!updated) return null;
    return updated?.data?.items?.find(entry => entry.id === promptId) ?? { id: promptId };
  }, [mutateDraftWithRetry]);

  const attachAnchorCrop = useCallback(async ({ anchorId, cropRef } = {}) => {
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
    const pendingStyles = (current?.data?.items ?? []).filter(item =>
      item.kind === 'style'
      && item.status === 'pending'
      && (item.deliveredRevision ?? 0) === 0
      && !item.activeBatchId);
    for (const item of pendingStyles) {
      const etag = etagRef.current ?? 'missing';
      const updated = await requestJson('/api/changes', {
        method: 'PATCH',
        etag,
        withPageToken: true,
        body: { op: 'deleteStyleDraft', projectId: current.projectId, id: item.id },
      });
      applyServerPayload({ ...(payloadRef.current ?? {}), ...updated });
    }
  }), [enqueue, fetchChanges, applyServerPayload]);

  const deleteStyleItem = useCallback(async (itemId, { allowDelivered = false } = {}) => {
    if (!itemId) return false;
    setError('');
    try {
      await mutateDraftWithRetry(current => {
        if (!current?.data?.items?.some(item => item.id === itemId)) return null;
        return allowDelivered
          ? { op: 'deleteStyleDraft', id: itemId, allowDelivered: true }
          : { op: 'deleteStyleDraft', id: itemId };
      });
      return true;
    } catch {
      return false;
    }
  }, [mutateDraftWithRetry]);

  const selectItem = useCallback(itemId => {
    setError('');
    setServerPayload(prev => (prev?.data ? { ...prev, data: { ...prev.data, selectedItemId: itemId } } : prev));
    void mutateDraftWithRetry(() => ({
      op: 'select',
      selectedItemId: itemId,
    })).catch(() => {});
  }, [mutateDraftWithRetry]);

  const markMissingTarget = useCallback((itemId, missing) => {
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

  const markOtherPage = useCallback((itemId, other) => {
    if (!itemId) return;
    setOtherPageIds(prev => {
      if (Boolean(other) === prev.has(itemId)) return prev;
      const next = new Set(prev);
      if (other) next.add(itemId);
      else next.delete(itemId);
      return next;
    });
  }, []);

  const notifyAgent = useCallback(async (targetOrOptions = null) => {
    const options = targetOrOptions && typeof targetOrOptions === 'object' && !Array.isArray(targetOrOptions)
      ? targetOrOptions
      : { targetAgentId: targetOrOptions };
    const { targetAgentId = null, itemIds = null, sceneIds = null, serviceId = null } = options;
    const normalizedItemIds = Array.isArray(itemIds) ? itemIds.filter(Boolean) : [];
    const normalizedSceneIds = Array.isArray(sceneIds) ? sceneIds.filter(Boolean) : [];
    const isDirect = normalizedItemIds.length > 0;
    if (!isDirect && inFlightRef.current) return false;
    notifyDepthRef.current += 1;
    inFlightRef.current = true;
    setInFlight(true);
    reportError('');
    noticeRef.current = '';
    try {
      return await enqueue(async () => {
        const current = payloadRef.current ?? await fetchChanges();
        const result = await requestJson('/api/changes/notify', {
          method: 'POST',
          withPageToken: true,
          body: {
            projectId: current.projectId,
            ...(typeof targetAgentId === 'string' && targetAgentId.trim() ? { targetAgentId: targetAgentId.trim() } : {}),
            ...(normalizedItemIds.length ? { itemIds: normalizedItemIds } : {}),
            ...(normalizedSceneIds.length ? { sceneIds: normalizedSceneIds } : {}),
            ...(typeof serviceId === 'string' && serviceId.trim() ? { serviceId: serviceId.trim() } : {}),
          },
        });
        if (result?.split && typeof result.message === 'string' && result.message) {
          noticeRef.current = result.message;
        }
        applyServerPayload({ ...(payloadRef.current ?? {}), ...result });
        return true;
      });
    } catch (err) {
      if (err?.payload?.data) {
        applyServerPayload({ ...(payloadRef.current ?? {}), ...err.payload });
      }
      reportError(err.message);
      await enqueue(() => fetchChanges().catch(() => {}));
      return false;
    } finally {
      notifyDepthRef.current = Math.max(0, notifyDepthRef.current - 1);
      if (notifyDepthRef.current === 0) {
        inFlightRef.current = false;
        setInFlight(false);
      }
    }
  }, [enqueue, fetchChanges, applyServerPayload]);

  const recallItems = useCallback(async itemIds => {
    const ids = Array.isArray(itemIds) ? itemIds.filter(Boolean) : [itemIds].filter(Boolean);
    if (!ids.length) return false;
    return enqueue(async () => {
      setError('');
      const execute = async () => {
        const current = payloadRef.current ?? await fetchChanges();
        const etag = etagRef.current ?? 'missing';
        return requestJson('/api/changes/recall', {
          method: 'POST',
          etag,
          withPageToken: true,
          body: {
            projectId: current.projectId,
            itemIds: ids,
          },
        });
      };
      try {
        const result = await execute();
        applyServerPayload({ ...(payloadRef.current ?? {}), ...result });
        return true;
      } catch (err) {
        if (err?.status === 409 && err?.code === 'ETAG_CONFLICT') {
          try {
            await fetchChanges();
            const retried = await execute();
            applyServerPayload({ ...(payloadRef.current ?? {}), ...retried });
            return true;
          } catch (retryErr) {
            if (retryErr?.payload?.data) {
              applyServerPayload({ ...(payloadRef.current ?? {}), ...retryErr.payload });
            }
            setError(retryErr.message);
            return false;
          }
        }
        if (err?.payload?.data) {
          applyServerPayload({ ...(payloadRef.current ?? {}), ...err.payload });
        }
        setError(err.message);
        await fetchChanges().catch(() => {});
        return false;
      }
    });
  }, [enqueue, fetchChanges, applyServerPayload]);

  const retryBatch = useCallback(async batchId => {
    if (!batchId || inFlightRef.current) return false;
    inFlightRef.current = true;
    setInFlight(true);
    setError('');
    try {
      return await enqueue(async () => {
        const current = payloadRef.current ?? await fetchChanges();
        const result = await requestJson('/api/changes/retry', {
          method: 'POST',
          withPageToken: true,
          body: { projectId: current.projectId, batchId },
        });
        await fetchChanges();
        return result;
      });
    } catch (err) {
      setError(err.message);
      await enqueue(() => fetchChanges().catch(() => {}));
      return false;
    } finally {
      inFlightRef.current = false;
      setInFlight(false);
    }
  }, [enqueue, fetchChanges]);

  const supersedeBatch = useCallback(async batchId => {
    if (!batchId || inFlightRef.current) return false;
    inFlightRef.current = true;
    setInFlight(true);
    setError('');
    try {
      return await enqueue(async () => {
        const current = payloadRef.current ?? await fetchChanges();
        const etag = etagRef.current ?? 'missing';
        const result = await requestJson('/api/changes/supersede', {
          method: 'POST',
          etag,
          withPageToken: true,
          body: {
            projectId: current.projectId,
            batchId,
            confirmDuplicateRisk: true,
            renotify: true,
          },
        });
        applyServerPayload({ ...(payloadRef.current ?? {}), ...result });
        return true;
      });
    } catch (err) {
      if (err?.payload?.data) {
        applyServerPayload({ ...(payloadRef.current ?? {}), ...err.payload });
      }
      setError(err.message);
      await enqueue(() => fetchChanges().catch(() => {}));
      return false;
    } finally {
      inFlightRef.current = false;
      setInFlight(false);
    }
  }, [enqueue, fetchChanges, applyServerPayload]);

  const verifyItems = useCallback(async (itemIds, { allowPending = false } = {}) => {
    const ids = Array.isArray(itemIds) ? itemIds.filter(Boolean) : [itemIds].filter(Boolean);
    if (!ids.length) return false;
    const reviewed = ids.map(id => state.items.find(item => item.id === id));
    return enqueue(async () => {
      setError('');
      try {
        // MCP 的分项回报可能早于 SSE。只在用户刚核对的版本仍有效时使用最新整单 ETag。
        const current = await fetchChanges();
        if (!allowPending) {
          for (const item of reviewed) {
            const latest = current.data.items.find(entry => entry.id === item?.id);
            if (!sameReviewVersion(item, latest)) {
              throw new Error('待验条目已变化，请重新核对后再验证');
            }
          }
        }
        const etag = etagRef.current ?? 'missing';
        const result = await requestJson('/api/changes/verify', {
          method: 'POST',
          etag,
          withPageToken: true,
          body: {
            projectId: current.projectId,
            itemIds: ids,
            verifiedBy: 'user',
            ...(allowPending ? { allowPending: true } : {}),
          },
        });
        const nextFocus = nextUnverifiedItemId(result.data?.items ?? [], ids[0]);
        applyServerPayload({ ...(payloadRef.current ?? {}), ...result });
        if (nextFocus && result.data) {
          const selectRes = await requestJsonResponse('/api/changes', {
            method: 'PATCH',
            etag: etagRef.current ?? 'missing',
            withPageToken: true,
            body: {
              op: 'select',
              projectId: result.projectId,
              selectedItemId: nextFocus,
            },
          }).catch(() => null);
          if (selectRes?.ok && selectRes.payload) {
            applyServerPayload({ ...(payloadRef.current ?? {}), ...selectRes.payload });
          }
        }
        return true;
      } catch (err) {
        setError(err.message);
        await fetchChanges().catch(() => {});
        return false;
      }
    });
  }, [enqueue, fetchChanges, applyServerPayload, state.items]);

  const markHandled = useCallback(async itemIds => {
    const ids = Array.isArray(itemIds) ? itemIds.filter(Boolean) : [itemIds].filter(Boolean);
    if (!ids.length) return false;
    return enqueue(async () => {
      setError('');
      try {
        const current = await fetchChanges();
        const etag = etagRef.current ?? 'missing';
        const result = await requestJson('/api/changes/mark-handled', {
          method: 'POST',
          etag,
          withPageToken: true,
          body: { projectId: current.projectId, itemIds: ids },
        });
        applyServerPayload({ ...(payloadRef.current ?? {}), ...result });
        return true;
      } catch (err) {
        setError(err.message);
        await fetchChanges().catch(() => {});
        return false;
      }
    });
  }, [enqueue, fetchChanges, applyServerPayload]);

  const addFollowUpReply = useCallback(async (itemOrId, text, authorProfile) => {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return false;
    const item = typeof itemOrId === 'string'
      ? (payloadRef.current?.data?.items ?? []).find(entry => entry.id === itemOrId)
      : itemOrId;
    if (!item) return false;

    setError('');
    if (item.kind === 'comment' && item.annotationId && patchDocument && annotationsEtag) {
      const reply = {
        id: 'r-' + safeRandomUUID(),
        text: trimmed,
        author: authorProfile?.name || '我',
        ...(authorProfile?.avatar ? { 'x-author-avatar': serializeAvatarExtension(authorProfile.avatar) } : {}),
        createdAt: new Date().toISOString(),
      };
      const res = await patchDocument('annotations', { op: 'reply', id: item.annotationId, reply }, annotationsEtag);
      if (!res?.ok) {
        setError(res?.diagnostics?.[0]?.message || '补充评论保存失败');
        return false;
      }
      await enqueue(() => fetchChanges().catch(() => {}));
      return true;
    }

    if (item.kind === 'style') {
      const saved = await mutateDraftWithRetry(current => {
        // 初次提交和 409 重试均从与 If-Match 同版的数据生成补丁。
        const latest = current.data?.items?.find(entry => entry.id === item.id);
        if (latest?.kind !== 'style' || latest.createdAt !== item.createdAt ||
            (item.projectId && item.projectId !== current.projectId) || !canReplyToItem(latest)) {
          throw new Error('原属性已失效，补评未保存');
        }
        return {
          op: 'upsertStyle',
          sceneId: latest.sceneId,
          // 补评归到原条目所在页面。缺路由时服务端会回退到入口页，可能写错条目。
          route: latest.route,
          selector: latest.selector,
          serviceId: latest.serviceId,
          changes: [{ prop: latest.prop, before: latest.before, after: latest.after, token: latest.token }],
          note: latest.note ? `${latest.note}\n${trimmed}` : trimmed,
        };
      }).catch(err => {
        setError(err.message);
        return null;
      });
      return Boolean(saved);
    }
    return false;
  }, [annotationsEtag, enqueue, fetchChanges, mutateDraftWithRetry, patchDocument]);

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
    clearError: () => {
      reportError('');
    },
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
    notifyAgent,
    recallItems,
    retryBatch,
    supersedeBatch,
    verifyItem: id => verifyItems([id]),
    completeItem: id => verifyItems([id], { allowPending: true }),
    verifyItems,
    markHandled,
    addFollowUpReply,
  };
}
