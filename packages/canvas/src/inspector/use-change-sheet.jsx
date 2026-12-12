import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { deriveSheetSummary, hydrateServerChangeSheet, nextUnverifiedItemId } from './change-sheet-model.mjs';
import { serializeAvatarExtension } from '../review/review-author.mjs';

function buildStyleDiffChanges(beforeDraft, afterDraft) {
  const afterChanges = Array.isArray(afterDraft?.changes) ? afterDraft.changes : [];
  const beforeChanges = Array.isArray(beforeDraft?.changes) ? beforeDraft.changes : [];
  const afterByProp = new Map(afterChanges.map(change => [change.prop, change]));
  const result = afterChanges.map(change => ({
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

function readPageToken() {
  if (typeof document === 'undefined') return '';
  return document.querySelector('meta[name="miyoo-page-token"]')?.getAttribute('content') ?? '';
}

function writeAuthHeaders(extra = {}) {
  const token = readPageToken();
  return token ? { ...extra, 'X-Miyoo-Page-Token': token } : extra;
}

async function readJsonResponse(response) {
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = payload?.message || payload?.diagnostics?.[0]?.message || `请求失败（HTTP ${response.status}）`;
    const error = new Error(message);
    error.status = response.status;
    error.code = payload?.code;
    error.payload = payload;
    throw error;
  }
  return payload;
}

export function useChangeSheet({
  projectIdHint,
  changesEventKey,
  annotationsEtag,
  canvasEtag,
  connected,
  patchDocument,
}) {
  const [serverPayload, setServerPayload] = useState(null);
  const [open, setOpen] = useState(false);
  const [inFlight, setInFlight] = useState(false);
  const [error, setError] = useState('');
  const [missingTargetIds, setMissingTargetIds] = useState(() => new Set());
  const payloadRef = useRef(null);
  const etagRef = useRef(null);
  const queueRef = useRef(Promise.resolve());
  const inFlightRef = useRef(false);
  const prevRemainingRef = useRef(0);

  const applyServerPayload = useCallback(payload => {
    if (!payload) return;
    payloadRef.current = payload;
    if (Object.hasOwn(payload, 'etag')) {
      etagRef.current = payload.etag ?? null;
    }
    setServerPayload(payload);
  }, []);

  const fetchChanges = useCallback(async () => {
    const response = await fetch('/api/changes');
    const payload = await readJsonResponse(response);
    applyServerPayload(payload);
    return payload;
  }, [applyServerPayload]);

  const enqueue = useCallback(task => {
    const next = queueRef.current.then(task, task);
    queueRef.current = next.catch(() => {});
    return next;
  }, []);

  useEffect(() => {
    void enqueue(() => fetchChanges().catch(err => {
      if (connected) setError(err.message);
    }));
  }, [enqueue, fetchChanges, changesEventKey, annotationsEtag, canvasEtag, connected]);

  const state = useMemo(
    () => hydrateServerChangeSheet(serverPayload, {
      projectId: projectIdHint,
      inFlight,
      error,
    }),
    [serverPayload, projectIdHint, inFlight, error],
  );
  const summary = useMemo(() => deriveSheetSummary(state), [state]);

  // 全部待办清零时自动收起左下角浮层，避免留着空壳挡住画布。
  useEffect(() => {
    if (prevRemainingRef.current > 0 && summary.remaining === 0) {
      setOpen(false);
    }
    prevRemainingRef.current = summary.remaining;
  }, [summary.remaining]);

  const mutateDraftWithRetry = useCallback(async buildBody => enqueue(async () => {
    setError('');
    const execute = async () => {
      const current = payloadRef.current ?? await fetchChanges();
      const etag = etagRef.current ?? 'missing';
      const body = buildBody(current);
      if (!body) return current;
      const response = await fetch('/api/changes', {
        method: 'PATCH',
        headers: writeAuthHeaders({
          'Content-Type': 'application/json',
          'If-Match': `"${etag}"`,
        }),
        body: JSON.stringify({ ...body, projectId: current.projectId }),
      });
      return readJsonResponse(response);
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

  const syncStyleChange = useCallback(async ({ page, element, beforeDraft, afterDraft }) => {
    if (!page?.sceneId || !element?.selector) return null;
    const changes = buildStyleDiffChanges(beforeDraft, afterDraft);
    if (!changes.length) return null;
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
      changes,
      note: afterDraft?.note ?? beforeDraft?.note ?? '',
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

  const clearPendingStyleDrafts = useCallback(async () => enqueue(async () => {
    const current = payloadRef.current ?? await fetchChanges();
    const pendingStyles = (current?.data?.items ?? []).filter(item =>
      item.kind === 'style'
      && item.status === 'pending'
      && (item.deliveredRevision ?? 0) === 0
      && !item.activeBatchId);
    for (const item of pendingStyles) {
      const etag = etagRef.current ?? 'missing';
      const response = await fetch('/api/changes', {
        method: 'PATCH',
        headers: writeAuthHeaders({
          'Content-Type': 'application/json',
          'If-Match': `"${etag}"`,
        }),
        body: JSON.stringify({ op: 'deleteStyleDraft', projectId: current.projectId, id: item.id }),
      });
      const updated = await readJsonResponse(response);
      applyServerPayload({ ...(payloadRef.current ?? {}), ...updated });
    }
  }), [enqueue, fetchChanges, applyServerPayload]);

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

  const notifyAgent = useCallback(async () => {
    if (inFlightRef.current) return false;
    inFlightRef.current = true;
    setInFlight(true);
    setError('');
    try {
      return await enqueue(async () => {
        const current = payloadRef.current ?? await fetchChanges();
        const response = await fetch('/api/changes/notify', {
          method: 'POST',
          headers: writeAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ projectId: current.projectId }),
        });
        const result = await readJsonResponse(response);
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

  const retryBatch = useCallback(async batchId => {
    if (!batchId || inFlightRef.current) return false;
    inFlightRef.current = true;
    setInFlight(true);
    setError('');
    try {
      return await enqueue(async () => {
        const current = payloadRef.current ?? await fetchChanges();
        const response = await fetch('/api/changes/retry', {
          method: 'POST',
          headers: writeAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ projectId: current.projectId, batchId }),
        });
        const result = await readJsonResponse(response);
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
        const response = await fetch('/api/changes/supersede', {
          method: 'POST',
          headers: writeAuthHeaders({
            'Content-Type': 'application/json',
            'If-Match': `"${etag}"`,
          }),
          body: JSON.stringify({
            projectId: current.projectId,
            batchId,
            confirmDuplicateRisk: true,
            renotify: true,
          }),
        });
        const result = await readJsonResponse(response);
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

  const verifyItems = useCallback(async itemIds => {
    const ids = Array.isArray(itemIds) ? itemIds.filter(Boolean) : [itemIds].filter(Boolean);
    if (!ids.length) return false;
    return enqueue(async () => {
      setError('');
      try {
        const current = payloadRef.current ?? await fetchChanges();
        const etag = etagRef.current ?? 'missing';
        const response = await fetch('/api/changes/verify', {
          method: 'POST',
          headers: writeAuthHeaders({
            'Content-Type': 'application/json',
            'If-Match': `"${etag}"`,
          }),
          body: JSON.stringify({
            projectId: current.projectId,
            itemIds: ids,
            verifiedBy: 'user',
          }),
        });
        const result = await readJsonResponse(response);
        const nextFocus = nextUnverifiedItemId(result.data?.items ?? [], ids[0]);
        applyServerPayload({ ...(payloadRef.current ?? {}), ...result });
        if (nextFocus && result.data) {
          const selectRes = await fetch('/api/changes', {
            method: 'PATCH',
            headers: writeAuthHeaders({
              'Content-Type': 'application/json',
              'If-Match': `"${etagRef.current ?? 'missing'}"`,
            }),
            body: JSON.stringify({
              op: 'select',
              projectId: result.projectId,
              selectedItemId: nextFocus,
            }),
          }).catch(() => null);
          if (selectRes?.ok) {
            const selectPayload = await selectRes.json().catch(() => null);
            if (selectPayload) applyServerPayload({ ...(payloadRef.current ?? {}), ...selectPayload });
          }
        }
        return true;
      } catch (err) {
        setError(err.message);
        await fetchChanges().catch(() => {});
        return false;
      }
    });
  }, [enqueue, fetchChanges, applyServerPayload]);

  const reopenLegacyItem = useCallback(async itemId => {
    if (!itemId) return null;
    return mutateDraftWithRetry(() => ({
      op: 'reopen',
      id: itemId,
    }));
  }, [mutateDraftWithRetry]);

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
        id: 'r-' + crypto.randomUUID(),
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
      const nextNote = item.note && !item.note.includes(trimmed)
        ? `${item.note}\n${trimmed}`
        : trimmed;
      const saved = await mutateDraftWithRetry(() => ({
        op: 'upsertStyle',
        sceneId: item.sceneId,
        sceneTitle: item.sceneTitle,
        route: item.route,
        device: item.device ?? null,
        serviceId: item.serviceId ?? null,
        selector: item.selector,
        elementText: item.elementText ?? null,
        tag: item.tag ?? null,
        changes: [{
          prop: item.prop,
          label: item.label ?? item.prop,
          before: item.before ?? null,
          after: item.after ?? null,
          token: item.token ?? null,
        }],
        note: nextNote,
      })).catch(() => null);
      return Boolean(saved);
    }
    return false;
  }, [annotationsEtag, enqueue, fetchChanges, mutateDraftWithRetry, patchDocument]);

  return {
    state,
    summary,
    open,
    setOpen,
    toggleOpen: () => setOpen(prev => !prev),
    error,
    clearError: () => setError(''),
    missingTargetIds,
    markMissingTarget,
    refresh: () => enqueue(() => fetchChanges()),
    syncStyleChange,
    syncStyleNote,
    clearPendingStyleDrafts,
    selectItem,
    notifyAgent,
    retryBatch,
    supersedeBatch,
    verifyItem: id => verifyItems([id]),
    verifyItems,
    reopenLegacyItem,
    addFollowUpReply,
  };
}
