// @ts-check
import { useCallback } from 'react';
import { canReplyToItem, canVerifyItem, nextUnverifiedItemId, sameReviewVersion } from './change-sheet-model.mjs';
import { serializeAvatarExtension } from '../review/review-author.mjs';
import { requestJson, requestJsonResponse } from '../lib/request-json.mjs';
import { CHANGES_API } from './changes-api.mjs';
import { safeRandomUUID } from '@miyoo/schema/uuid';

/** @param {any} opts */
async function postChangesWithEtagRetry({
  url,
  itemIds,
  fallbackError = '',
  payloadRef,
  etagRef,
  fetchChanges,
  applyServerPayload,
  onError,
}) {
  onError('');
  const execute = async () => {
    const current = payloadRef.current ?? await fetchChanges();
    return requestJson(url, {
      method: 'POST',
      etag: etagRef.current ?? 'missing',
      withPageToken: true,
      body: { projectId: current.projectId, itemIds },
    });
  };
  try {
    const result = await execute();
    applyServerPayload({ ...(payloadRef.current ?? {}), ...result });
    return true;
  } catch (err) {
    const e = /** @type {any} */ (err);
    if (e?.status === 409 && e?.code === 'ETAG_CONFLICT') {
      try {
        await fetchChanges();
        const retried = await execute();
        applyServerPayload({ ...(payloadRef.current ?? {}), ...retried });
        return true;
      } catch (retryErr) {
        const re = /** @type {any} */ (retryErr);
        if (re?.payload?.data) applyServerPayload({ ...(payloadRef.current ?? {}), ...re.payload });
        onError(re.message || fallbackError);
        return false;
      }
    }
    if (e?.payload?.data) applyServerPayload({ ...(payloadRef.current ?? {}), ...e.payload });
    onError(e.message || fallbackError);
    await fetchChanges().catch((/** @type {unknown} */ refreshErr) => { console.debug?.('[change-sheet-actions] refresh', refreshErr); });
    return false;
  }
}

export function useChangeSheetDeliveryActions(/** @type {any} */ {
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
  stateItems,
  patchDocument,
  annotationsEtag,
}) {
  const notifyAgent = useCallback(async (/** @type {any} */ targetOrOptions = null) => {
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
        const result = await requestJson(CHANGES_API.notify, {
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
        const batchStatus = result?.status ?? result?.batch?.status ?? null;
        const isUnconfirmed = result?.unconfirmed === true
          || result?.deliveryState === 'notified_unconfirmed'
          || batchStatus === 'unconfirmed';
        const isFailedDelivery = result?.ok === false
          || isUnconfirmed
          || result?.deliveryState === 'failed_not_sent'
          || batchStatus === 'delivery_failed'
          || batchStatus === 'failed_not_sent';
        if (isFailedDelivery) {
          reportError(
            result?.message
            || result?.batch?.errorMessage
            || (isUnconfirmed ? '发送状态未确认，暂未收到总管回执，请检查后重试' : '通知未能发出，原修改单已保留'),
          );
          return false;
        }
        return true;
      });
    } catch (err) {
      const e = /** @type {any} */ (err);
      if (e?.payload?.data) {
        applyServerPayload({ ...(payloadRef.current ?? {}), ...e.payload });
      }
      reportError(e.message);
      await enqueue(() => fetchChanges().catch((/** @type {unknown} */ err) => { console.debug?.("[change-sheet-actions] refresh", err); }));
      return false;
    } finally {
      notifyDepthRef.current = Math.max(0, notifyDepthRef.current - 1);
      if (notifyDepthRef.current === 0) {
        inFlightRef.current = false;
        setInFlight(false);
      }
    }
  }, [enqueue, fetchChanges, applyServerPayload, inFlightRef, notifyDepthRef, noticeRef, payloadRef, reportError, setInFlight]);

  const recallItems = useCallback(async (/** @type {any} */ itemIds) => {
    const ids = Array.isArray(itemIds) ? itemIds.filter(Boolean) : [itemIds].filter(Boolean);
    if (!ids.length) return false;
    return enqueue(() => postChangesWithEtagRetry({
      url: CHANGES_API.recall, itemIds: ids, payloadRef, etagRef, fetchChanges, applyServerPayload, onError: setError,
    }));
  }, [enqueue, fetchChanges, applyServerPayload, etagRef, payloadRef, setError]);

  const retryBatch = useCallback(async (/** @type {any} */ batchId) => {
    if (!batchId || inFlightRef.current) return false;
    inFlightRef.current = true;
    setInFlight(true);
    setError('');
    try {
      return await enqueue(async () => {
        const current = payloadRef.current ?? await fetchChanges();
        const result = await requestJson(CHANGES_API.retry, {
          method: 'POST',
          withPageToken: true,
          body: { projectId: current.projectId, batchId },
        });
        await fetchChanges();
        return result;
      });
    } catch (err) {
      setError(/** @type {any} */ (err).message);
      await enqueue(() => fetchChanges().catch((/** @type {unknown} */ err) => { console.debug?.("[change-sheet-actions] refresh", err); }));
      return false;
    } finally {
      inFlightRef.current = false;
      setInFlight(false);
    }
  }, [enqueue, fetchChanges, inFlightRef, payloadRef, setError, setInFlight]);

  const supersedeBatch = useCallback(async (/** @type {any} */ batchId) => {
    if (!batchId || inFlightRef.current) return false;
    inFlightRef.current = true;
    setInFlight(true);
    setError('');
    try {
      return await enqueue(async () => {
        const current = payloadRef.current ?? await fetchChanges();
        const etag = etagRef.current ?? 'missing';
        const result = await requestJson(CHANGES_API.supersede, {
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
      const e = /** @type {any} */ (err);
      if (e?.payload?.data) {
        applyServerPayload({ ...(payloadRef.current ?? {}), ...e.payload });
      }
      setError(e.message);
      await enqueue(() => fetchChanges().catch((/** @type {unknown} */ err) => { console.debug?.("[change-sheet-actions] refresh", err); }));
      return false;
    } finally {
      inFlightRef.current = false;
      setInFlight(false);
    }
  }, [enqueue, fetchChanges, applyServerPayload, etagRef, inFlightRef, payloadRef, setError, setInFlight]);

  const verifyItems = useCallback(async (/** @type {any} */ itemIds, /** @type {any} */ { allowPending = false } = {}) => {
    const ids = Array.isArray(itemIds) ? itemIds.filter(Boolean) : [itemIds].filter(Boolean);
    if (!ids.length) return false;
    const reviewed = ids.map(id => ({ id, item: stateItems.find((/** @type {any} */ item) => item.id === id) }));
    return enqueue(async () => {
      reportError('');
      const executeVerify = async () => {
        // MCP 的分项回报可能早于 SSE。只在用户刚核对的版本仍有效时使用最新整单 ETag。
        const current = await fetchChanges();
        const latestById = new Map((current.data?.items ?? []).map((/** @type {any} */ entry) => [entry.id, entry]));
        if (ids.every(id => latestById.get(id)?.status === 'verified')) {
          return { alreadyVerified: true };
        }
        if (!allowPending) {
          for (const { id, item } of reviewed) {
            const latest = latestById.get(id);
            if (item ? !sameReviewVersion(item, latest) : !canVerifyItem(latest)) {
              throw new Error('待验条目已变化，请重新核对后再验证');
            }
          }
        }
        const etag = etagRef.current ?? 'missing';
        return requestJson(CHANGES_API.verify, {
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
      };
      try {
        let result;
        try {
          result = await executeVerify();
        } catch (err) {
          const e = /** @type {any} */ (err);
          if (e?.status === 409 && e?.code === 'ETAG_CONFLICT') {
            result = await executeVerify();
          } else {
            throw err;
          }
        }
        if (result?.alreadyVerified) return true;
        const nextFocus = nextUnverifiedItemId(result.data?.items ?? [], ids[0]);
        applyServerPayload({ ...(payloadRef.current ?? {}), ...result });
        if (nextFocus && result.data) {
          const selectRes = await requestJsonResponse(CHANGES_API.root, /** @type {any} */ ({
            method: 'PATCH',
            etag: etagRef.current ?? 'missing',
            withPageToken: true,
            body: {
              op: 'select',
              projectId: result.projectId,
              selectedItemId: nextFocus,
            },
          })).catch((/** @type {unknown} */ err) => { console.debug?.("[change-sheet-actions]", err); return null; });
          if (selectRes?.ok && selectRes.payload) {
            applyServerPayload({ ...(payloadRef.current ?? {}), ...selectRes.payload });
          }
        }
        return true;
      } catch (err) {
        reportError(/** @type {any} */ (err).message);
        await fetchChanges().catch((/** @type {unknown} */ err) => { console.debug?.("[change-sheet-actions] refresh", err); });
        return false;
      }
    });
  }, [enqueue, fetchChanges, applyServerPayload, etagRef, payloadRef, reportError, stateItems]);

  const markHandled = useCallback(async (/** @type {any} */ itemIds) => {
    const ids = Array.isArray(itemIds) ? itemIds.filter(Boolean) : [itemIds].filter(Boolean);
    if (!ids.length) return false;
    return enqueue(async () => {
      setError('');
      try {
        const current = await fetchChanges();
        const etag = etagRef.current ?? 'missing';
        const result = await requestJson(CHANGES_API.markHandled, {
          method: 'POST',
          etag,
          withPageToken: true,
          body: { projectId: current.projectId, itemIds: ids },
        });
        applyServerPayload({ ...(payloadRef.current ?? {}), ...result });
        return true;
      } catch (err) {
        setError(/** @type {any} */ (err).message);
        await fetchChanges().catch((/** @type {unknown} */ err) => { console.debug?.("[change-sheet-actions] refresh", err); });
        return false;
      }
    });
  }, [enqueue, fetchChanges, applyServerPayload, etagRef, payloadRef, setError]);

  const addFollowUpReply = useCallback(async (/** @type {any} */ itemOrId, /** @type {any} */ text, /** @type {any} */ authorProfile) => {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return false;
    const item = typeof itemOrId === 'string'
      ? (payloadRef.current?.data?.items ?? []).find((/** @type {any} */ entry) => entry.id === itemOrId)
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
      await enqueue(() => fetchChanges().catch((/** @type {unknown} */ err) => { console.debug?.("[change-sheet-actions] refresh", err); }));
      return true;
    }

    if (item.kind === 'style') {
      const saved = await mutateDraftWithRetry((/** @type {any} */ current) => {
        // 初次提交和 409 重试均从与 If-Match 同版的数据生成补丁。
        const latest = current.data?.items?.find((/** @type {any} */ entry) => entry.id === item.id);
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
      }).catch((/** @type {any} */ err) => {
        setError(err.message);
        return null;
      });
      return Boolean(saved);
    }
    return false;
  }, [annotationsEtag, enqueue, fetchChanges, mutateDraftWithRetry, patchDocument, payloadRef, setError]);

  const forceDismissItems = useCallback(async (/** @type {any} */ itemIds) => {
    const ids = Array.isArray(itemIds) ? itemIds.filter(Boolean) : [itemIds].filter(Boolean);
    if (!ids.length) return false;
    return enqueue(() => postChangesWithEtagRetry({
      url: CHANGES_API.forceDismiss,
      itemIds: ids,
      fallbackError: '终止并清除失败，请稍后重试',
      payloadRef,
      etagRef,
      fetchChanges,
      applyServerPayload,
      onError: reportError,
    }));
  }, [enqueue, fetchChanges, applyServerPayload, etagRef, payloadRef, reportError]);

  return {
    notifyAgent,
    recallItems,
    retryBatch,
    supersedeBatch,
    verifyItems,
    markHandled,
    forceDismissItems,
    addFollowUpReply,
  };
}
