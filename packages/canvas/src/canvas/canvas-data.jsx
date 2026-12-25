import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAgentPresence } from '../agents/agent-presence';
import { boardLocalPosition, sameBoardPosition, setBoardMove } from './canvas-guides.mjs';
import { createDeferredRefreshController } from './deferred-refresh.mjs';
import { createLayoutSaveQueue } from './layout-save-queue.mjs';
import { projectSlugFromLocation, projectUrl } from './project-path.mjs';
import { requestJsonResponse } from '../lib/request-json.mjs';
import { sameJson } from './shared-utils.mjs';
import { clearProjectPersistentSnapshots } from '../board/snapshot-store.mjs';
import { createCapabilityGate } from '../workspace/capabilities.mjs';
import { companionStreamStore } from '../agents/companion-stream-store.mjs';

export const historyOrder = () => performance.timeOrigin + performance.now();

const coordinate = node => node ? { x: node.x, y: node.y } : null;
const elementRect = node => (node && Number.isFinite(node.x) && Number.isFinite(node.y)
  ? {
      x: node.x,
      y: node.y,
      ...(Number.isFinite(node.w) ? { w: node.w } : {}),
      ...(Number.isFinite(node.h) ? { h: node.h } : {}),
    }
  : null);
const sameElementRect = (a, b) => (Boolean(a) === Boolean(b)) && (!a || (
  a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h
));

function applyLayoutOverrides(baseData, overrides) {
  if (!overrides || !baseData?.layout) return baseData;
  const nodes = { ...baseData.layout.nodes };
  for (const [id, { value }] of Object.entries(overrides)) {
    if (value === null) { delete nodes[id]; continue; }
    const merged = { ...nodes[id], ...value };
    for (const key of Object.keys(merged)) if (merged[key] === null) delete merged[key];
    nodes[id] = merged;
  }
  return { ...baseData, layout: { ...baseData.layout, nodes } };
}

export function useBoardMoves(data, model, patchDocument, options = {}) {
  const { historyEngine = null, createMoveCommand = null, sceneScopeId = null } = options;
  const [history, setHistory] = useState(() => ({ past: [], future: [] }));
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const inflight = useRef(0);
  const historyRef = useRef(history);
  const failures = useRef(0);
  const [noticeKey, setNoticeKey] = useState(0);
  const { layout, etags } = data;

  // 失败提示保留到下一次成功手势或 8 秒后自动消失，不被后续保存开头清掉；
  // 相同文案再次出现也重新计时（noticeKey 每次提示递增）。
  const showNotice = text => { setNotice(text); if (text) setNoticeKey(key => key + 1); };
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 8000);
    return () => clearTimeout(timer);
  }, [notice, noticeKey]);

  // 保存串行排队、界面乐观更新（见 useCanvasData 的 patchDocument）：保存期间可继续拖动，不吞手势、不弹回。
  function save(entry, etag, redo, baselineOverride) {
    if (historyEngine && typeof createMoveCommand === 'function' && redo === undefined) {
      return historyEngine.runAndPush(async snapshot => {
        const result = await persistEntry(entry, snapshot?.etags?.layout ?? etag, undefined, baselineOverride);
        if (!result?.ok) return { ok: false, result };
        return {
          ok: true,
          result,
          command: createMoveCommand({ entry, sceneScopeId }),
        };
      });
    }
    return persist(entry, etag, redo, baselineOverride);
  }

  async function persistEntry(entry, etag, redo, baselineOverride) {
    inflight.current += 1;
    setPending(true);
    const failuresAtStart = failures.current;
    try {
      const toNodePatch = (target, previous) => {
        if (!target) return null;
        if (!previous) return target;
        const clearW = Number.isFinite(previous.w) && !Number.isFinite(target.w);
        const clearH = Number.isFinite(previous.h) && !Number.isFinite(target.h);
        if (clearW || clearH) {
          return { ...target, ...(clearW ? { w: null } : {}), ...(clearH ? { h: null } : {}) };
        }
        return target;
      };
      const nodes = entry.kind === 'batch' || entry.kind === 'nodes'
        ? Object.fromEntries(entry.items.map(item => [
            item.id,
            redo === false ? toNodePatch(item.before, item.after) : toNodePatch(item.after, item.before),
          ]))
        : { [entry.id]: redo === false ? toNodePatch(entry.before, entry.after) : toNodePatch(entry.after, entry.before) };
      const from = item => (redo === false ? item.after : item.before);
      const baseline = entry.kind === 'batch' || entry.kind === 'nodes'
        ? Object.fromEntries(entry.items.map(item => [item.id, from(item)]))
        : { [entry.id]: entry.freeElement ? (baselineOverride ?? elementRect(layout?.nodes?.[entry.id])) : from(entry) };
      const result = await patchDocument('layout', { nodes }, etag, { optimistic: true, baseline });
      if (!result.ok) {
        failures.current += 1;
        showNotice('画板移动未保存，已恢复原位。' + writeMessage(result));
        return result;
      }
      if (failures.current === failuresAtStart) setNotice('');
      return result;
    } catch {
      failures.current += 1;
      showNotice('画板移动未保存，已恢复原位。请检查画板服务连接。');
      return { ok: false };
    } finally {
      inflight.current -= 1;
      if (inflight.current === 0) setPending(false);
    }
  }

  async function persist(entry, etag, redo, baselineOverride) {
    const result = await persistEntry(entry, etag, redo, baselineOverride);
    if (!result?.ok) return;
    const next = setBoardMove(historyRef.current, entry, redo, historyOrder());
    historyRef.current = next;
    setHistory(next);
  }

  function move(board, previous, position, etag) {
    const current = model.boards.get(board.id);
    if (!current || current.parent !== board.parent || !sameBoardPosition(current, board) ||
        current.w !== board.w || current.h !== board.h) {
      setNotice('画板布局已变化，请重新拖动。');
      return;
    }
    const after = boardLocalPosition(model, board, position);
    return save({ id: board.id, parent: board.parent, before: previous, after, order: historyOrder() }, etag);
  }

  function moveBatch(boards, previousById, positionsById, etag) {
    if (!Array.isArray(boards) || !boards.length) return;
    const movedItems = [];
    for (const board of boards) {
      const current = model.boards.get(board.id);
      if (!current || current.parent !== board.parent || !sameBoardPosition(current, board) ||
          current.w !== board.w || current.h !== board.h) {
        setNotice('画板布局已变化，请重新操作。');
        return;
      }
      const targetPos = positionsById instanceof Map ? positionsById.get(board.id) : positionsById?.[board.id];
      if (!targetPos) continue;
      const before = previousById instanceof Map ? previousById.get(board.id) : (previousById?.[board.id] ?? null);
      const after = boardLocalPosition(model, board, targetPos);
      if (sameBoardPosition(before, after) || sameBoardPosition(board, targetPos)) continue;
      movedItems.push({ id: board.id, parent: board.parent, before, after });
    }
    if (!movedItems.length) return;
    return save({ kind: 'batch', items: movedItems, order: historyOrder() }, etag);
  }

  function moveElement(element, beforeRect, afterRect, etag, baseline) {
    const current = model.elements?.get(element.id);
    if (!current) {
      setNotice('画布布局已变化，请重新操作。');
      return;
    }
    if (sameElementRect(beforeRect, afterRect)) return;
    return save({
      id: element.id,
      freeElement: true,
      before: beforeRect,
      after: afterRect,
      order: historyOrder(),
    }, etag, undefined, baseline);
  }

  function moveNodes(items, etag) {
    if (!Array.isArray(items) || !items.length) return;
    const changed = items.filter(item => item?.id && !sameElementRect(item.before, item.after));
    if (!changed.length) return;
    return save({ kind: 'nodes', items: changed, order: historyOrder() }, etag);
  }

  function restore(redo) {
    if (historyEngine) {
      void historyEngine.restore(Boolean(redo));
      return true;
    }
    const entry = (redo ? historyRef.current.future : historyRef.current.past).at(-1);
    if (!entry) return false;
    if (entry.freeElement) {
      const node = layout?.nodes?.[entry.id];
      const expected = redo ? entry.before : entry.after;
      if (model.elements?.has(entry.id) && sameElementRect(elementRect(node), expected)) {
        void save(entry, etags.layout, redo);
        return true;
      }
      setNotice('布局已变化，无法安全地' + (redo ? '重做' : '撤销') + '这次移动。');
      return true;
    }
    if (entry.kind === 'nodes') {
      const nodeExists = id => Boolean(
        model.boards.has(id) || model.sections?.has(id) || model.pages?.has(id) || model.elements?.has(id),
      );
      const validNode = item => {
        if (!nodeExists(item.id)) return false;
        const node = layout?.nodes?.[item.id];
        const expected = redo ? item.before : item.after;
        return sameElementRect(elementRect(node), expected);
      };
      if (entry.items.every(validNode)) {
        void save(entry, etags.layout, redo);
        return true;
      }
      setNotice('布局已变化，无法安全地' + (redo ? '重做' : '撤销') + '这次移动。');
      return true;
    }
    const validItem = item => {
      const node = layout?.nodes?.[item.id];
      const target = redo ? item.after : item.before;
      return model.boards.get(item.id)?.parent === item.parent && model.boards.has(item.id) &&
        sameBoardPosition(coordinate(node), redo ? item.before : item.after) &&
        (target || !node || Object.keys(node).length === 2);
    };
    if (entry.kind === 'batch') {
      if (entry.items.every(validItem)) {
        void save(entry, etags.layout, redo);
        return true;
      }
    } else if (validItem(entry)) {
      void save(entry, etags.layout, redo);
      return true;
    }
    setNotice('布局已变化，无法安全地' + (redo ? '重做' : '撤销') + '这次移动。');
    return true;
  }

  return { move, moveBatch, moveElement, moveNodes, restore, pending, notice, etag: etags.layout, position: id => coordinate(layout?.nodes?.[id]),
    rect: id => elementRect(layout?.nodes?.[id]),
    undoOrder: history.past.at(-1)?.order, redoOrder: history.future.at(-1)?.undone, boards: model.boards };
}

const documents = ['canvas', 'layout', 'annotations', 'profile', 'mocks'];
const sameEtags = (a, b) => a && b && documents.every(name => a[name] === b[name]);

export function parseSseStateEvent(rawData) {
  try {
    const parsed = typeof rawData === 'string' ? JSON.parse(rawData) : rawData;
    if (!parsed || typeof parsed !== 'object') return null;
    const rev = Number.isFinite(parsed.rev) ? parsed.rev : null;
    const etags = parsed.etags && typeof parsed.etags === 'object' ? parsed.etags : parsed;
    const delta = parsed.delta && typeof parsed.delta === 'object' ? parsed.delta : null;
    return { rev, etags, delta };
  } catch {
    return null;
  }
}

export function shouldRefreshForSseEvent({ payload, lastRev = null, currentEtags = null, failed = false, staleView = false } = {}) {
  if (!payload) return { refresh: false, nextRev: lastRev, reason: 'invalid' };
  const nextRev = payload.rev !== null && Number.isFinite(payload.rev)
    ? (lastRev === null ? payload.rev : Math.max(lastRev, payload.rev))
    : lastRev;
  if (failed || staleView) {
    return { refresh: true, nextRev, reason: failed ? 'failed' : 'stale-view' };
  }
  if (payload.rev !== null && lastRev !== null && payload.rev <= lastRev) {
    return { refresh: false, nextRev: lastRev, reason: 'stale-rev' };
  }
  if (sameEtags(currentEtags, payload.etags)) {
    return { refresh: false, nextRev, reason: 'same-etags' };
  }
  return { refresh: true, nextRev, reason: 'changed' };
}

export function shouldAcceptCanvasRefresh(currentData, incomingData, { staleView = false } = {}) {
  return Boolean(
    staleView ||
    !sameEtags(currentData?.etags, incomingData?.etags) ||
    currentData?.scope !== incomingData?.scope ||
    currentData?.runtime?.viewerScope !== incomingData?.runtime?.viewerScope,
  );
}
const noPreviews = [];
const noOversized = [];
const previewSignature = list => JSON.stringify((list ?? []).map(({ expiresAt: _expiresAt, ...rest }) => rest));

export function useCanvasData() {
  const { agents, connectedAgents, receivePresence, receiveAgents, resetPresence } = useAgentPresence();
  const [previews, setPreviews] = useState(noPreviews);
  const [oversizedServices, setOversizedServices] = useState(noOversized);
  const [changesEventKey, setChangesEventKey] = useState(0);
  const [state, setState] = useState({});
  // 乐观布局覆盖：id -> { token, value }，保存成功并刷新后移除；失败则回退并由调用方提示。
  const [overrides, setOverrides] = useState(null);
  const overridesRef = useRef(null);
  overridesRef.current = overrides;
  const layoutQueue = useRef(null);
  const [connected, setConnected] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [authError, setAuthError] = useState('');
  const [authPending, setAuthPending] = useState(false);
  const current = useRef(null);
  const staleViewRef = useRef(false);
  const latestEtags = useRef({ canvas: null, layout: null, annotations: null });
  const lastStateRevRef = useRef(null);
  const lastChangesRevRef = useRef(null);
  const failed = useRef(false);
  const sequence = useRef(0);
  const latestRefresh = useRef(null);
  const deferredRefresh = useRef(null);
  const flushRefreshRef = useRef(null);

  const receivePreviews = useCallback(event => {
    try {
      const payload = JSON.parse(event.data);
      const next = Array.isArray(payload?.previews) ? payload.previews : noPreviews;
      setPreviews(old => previewSignature(old) === previewSignature(next) ? old : next);
    } catch { /* 忽略格式异常的预览事件。 */ }
  }, []);

  const receiveSafeAreaStatus = useCallback(event => {
    try {
      const payload = JSON.parse(event.data);
      const next = Array.isArray(payload?.oversizedServices) ? payload.oversizedServices : noOversized;
      setOversizedServices(old => sameJson(old, next) ? old : next);
    } catch { /* 忽略格式异常的状态事件。 */ }
  }, []);

  const receiveChanges = useCallback(event => {
    const parsed = parseSseStateEvent(event?.data);
    if (parsed?.rev !== null && lastChangesRevRef.current !== null && parsed.rev <= lastChangesRevRef.current) {
      return;
    }
    if (parsed?.rev !== null && Number.isFinite(parsed?.rev)) {
      lastChangesRevRef.current = parsed.rev;
    }
    setChangesEventKey(prev => prev + 1);
  }, []);

  const receiveAskUser = useCallback(event => {
    try {
      const payload = JSON.parse(event.data);
      companionStreamStore.applyAskUserEvent(payload);
    } catch { /* 忽略格式异常的拍板事件。 */ }
  }, []);

  const receiveThreadStream = useCallback(event => {
    try {
      const payload = JSON.parse(event.data);
      companionStreamStore.applyThreadStreamEvent(payload);
    } catch { /* 忽略格式异常的对话流式事件。 */ }
  }, []);

  const refresh = useCallback(signal => {
    const revision = ++sequence.current;
    async function load() {
      try {
        const response = await fetch(projectUrl('/api/canvas'), { signal });
        const data = await response.json().catch(() => ({}));
        if (response.status === 401 && data?.authRequired) {
          if (sequence.current !== revision) return;
          current.current = null;
          failed.current = true;
          void clearProjectPersistentSnapshots({ isPublicReview: true });
          setAuthRequired(true);
          setState({ data: null });
          return;
        }
        if (!response.ok) throw new Error(data.diagnostics?.find(item => item.level === 'error')?.message ?? 'HTTP ' + response.status);
        if (sequence.current !== revision) return;
        setAuthRequired(false);
        setAuthError('');
        if (data?.etags && typeof data.etags === 'object') {
          latestEtags.current = { ...latestEtags.current, ...data.etags };
        }
        if (deferredRefresh.current?.isDeferred()) {
          deferredRefresh.current.markDirty();
          return;
        }
        if (shouldAcceptCanvasRefresh(current.current, data, { staleView: staleViewRef.current })) {
          current.current = data;
          staleViewRef.current = false;
        }
        if (Array.isArray(data.runtime?.previews)) {
          const next = data.runtime.previews;
          setPreviews(old => previewSignature(old) === previewSignature(next) ? old : next);
        }
        if (Array.isArray(data.runtime?.oversizedServices)) {
          const next = data.runtime.oversizedServices;
          setOversizedServices(old => sameJson(old, next) ? old : next);
        }
        failed.current = false;
        setState(old => old.data === current.current && !old.error ? old : { data: current.current });
      } catch (error) {
        if (error.name !== 'AbortError' && sequence.current === revision) {
          failed.current = true;
          setState({ data: current.current, error: error.message });
        }
      }
    }
    const request = load();
    latestRefresh.current = request;
    return request;
  }, []);

  const scopeSlug = projectSlugFromLocation() ?? '';

  useEffect(() => {
    const controller = new AbortController();
    lastStateRevRef.current = null;
    lastChangesRevRef.current = null;
    // 切换项目或重建 SSE 前同步清空上一项目的流式与拍板缓存，避免卸载旧 Workspace 时误清刚抵达的新快照
    companionStreamStore.reset();
    if (authRequired) return () => controller.abort();
    const events = new EventSource(projectUrl('/api/events'));
    events.addEventListener('presence', receivePresence);
    events.addEventListener('agents', receiveAgents);
    events.addEventListener('previews', receivePreviews);
    events.addEventListener('safe-area-status', receiveSafeAreaStatus);
    events.addEventListener('changes', receiveChanges);
    events.addEventListener('ask-user', receiveAskUser);
    events.addEventListener('thread-stream', receiveThreadStream);
    events.onopen = () => {
      setConnected(true);
      if (deferredRefresh.current?.isDeferred()) {
        deferredRefresh.current.markDirty();
        return;
      }
      void refresh(controller.signal);
    };
    events.onerror = () => {
      setConnected(false);
      resetPresence();
    };
    events.onmessage = event => {
      const payload = parseSseStateEvent(event.data);
      const decision = shouldRefreshForSseEvent({
        payload,
        lastRev: lastStateRevRef.current,
        currentEtags: current.current?.etags,
        failed: failed.current,
        staleView: staleViewRef.current,
      });
      lastStateRevRef.current = decision.nextRev;
      if (!decision.refresh) return;
      if (deferredRefresh.current?.isDeferred()) {
        deferredRefresh.current.markDirty();
        return;
      }
      void refresh(controller.signal);
    };
    void refresh(controller.signal);
    return () => {
      controller.abort();
      events.close();
    };
  }, [authRequired, scopeSlug, refresh, receiveAgents, receiveAskUser, receiveChanges, receivePresence, receivePreviews, receiveSafeAreaStatus, receiveThreadStream, resetPresence]);

  const flushRefresh = useCallback(async () => {
    // An SSE refresh can supersede this request before the saved layout reaches the canvas.
    let request = refresh();
    await request;
    while (latestRefresh.current !== request) {
      request = latestRefresh.current;
      await request;
    }
  }, [refresh]);
  flushRefreshRef.current = flushRefresh;
  deferredRefresh.current ??= createDeferredRefreshController(() => flushRefreshRef.current());
  const withDeferredRefresh = useCallback(fn => deferredRefresh.current.run(fn), []);

  async function sendPatch(name, body, etag, options) {
    if (!createCapabilityGate(current.current?.runtime).isPatchAllowed(name)) {
      return { ok: false, status: 403, diagnostics: [{ level: 'error', message: '当前模式不允许修改' }] };
    }
    const { response, payload: result } = await requestJsonResponse('/api/' + name, {
      method: 'PATCH',
      etag,
      withPageToken: true,
      body,
    });
    if ((response.ok || response.status === 409) && typeof result?.etag === 'string' && result.etag) {
      latestEtags.current[name] = result.etag;
    }
    if (response.ok && result?.data && current.current) {
      current.current = {
        ...current.current,
        [name]: result.data,
        etags: {
          ...(current.current.etags ?? {}),
          ...(typeof result.etag === 'string' && result.etag ? { [name]: result.etag } : {}),
        },
      };
      // PATCH 响应不含服务端重新投影的 view，标记为待完整刷新，避免紧接的 flushRefresh/SSE 因 etag 一致误跳过。
      staleViewRef.current = true;
    }
    if (response.ok || response.status === 409) {
      if (options?.deferRefresh || deferredRefresh.current?.isDeferred()) {
        deferredRefresh.current?.markDirty();
      } else {
        await flushRefresh();
      }
    }
    return { ...result, ok: response.ok, status: response.status };
  }

  const getLatestSnapshot = useCallback(() => {
    const base = current.current;
    const mergedData = applyLayoutOverrides(base, overridesRef.current);
    const mergedEtags = {
      ...(base?.etags ?? {}),
      ...Object.fromEntries(
        Object.entries(latestEtags.current ?? {}).filter(([, value]) => typeof value === 'string' && value),
      ),
    };
    return {
      data: mergedData ? { ...mergedData, etags: mergedEtags } : null,
      etags: mergedEtags,
    };
  }, []);

  async function fetchLatestEtag(name) {
    try {
      const response = await fetch(projectUrl('/api/canvas'));
      if (!response.ok) return latestEtags.current?.[name] ?? current.current?.etags?.[name] ?? null;
      const payload = await response.json().catch(() => null);
      if (payload?.etags && typeof payload.etags === 'object') {
        latestEtags.current = { ...latestEtags.current, ...payload.etags };
      }
      return payload?.etags?.[name] ?? latestEtags.current?.[name] ?? current.current?.etags?.[name] ?? null;
    } catch {
      return latestEtags.current?.[name] ?? current.current?.etags?.[name] ?? null;
    }
  }

  // 布局乐观写入：串行队列 + 界面立即生效，etag 顶替与外部冲突判断见 layout-save-queue.mjs。
  function patchLayoutOptimistic(body, etag, baseline) {
    if (!createCapabilityGate(current.current?.runtime).isPatchAllowed('layout')) {
      return Promise.resolve({ ok: false, status: 403, diagnostics: [{ level: 'error', message: '当前模式不允许修改布局' }] });
    }
    layoutQueue.current ??= createLayoutSaveQueue({
      send: (payload, useEtag) => sendPatch('layout', payload, useEtag),
      getLatestEtag: () => current.current?.etags?.layout,
      getLayoutNodes: () => current.current?.layout?.nodes,
      onOptimistic: (entries, token) => setOverrides(old => ({
        ...old,
        ...Object.fromEntries(entries.map(([id, value]) => [id, { token, value }])),
      })),
      onSettled: (ids, token) => setOverrides(old => {
        if (!old) return old;
        const next = { ...old };
        for (const id of ids) if (next[id]?.token === token) delete next[id];
        return Object.keys(next).length ? next : null;
      }),
    });
    return layoutQueue.current.enqueue({ nodes: body.nodes, etag, baseline });
  }

  function patchDocument(name, body, etag, options) {
    if (name === 'layout' && options?.optimistic) return patchLayoutOptimistic(body, etag, options.baseline);
    return sendPatch(name, body, etag, options);
  }
  patchDocument.withDeferredRefresh = withDeferredRefresh;
  patchDocument.getLatestEtag = name => latestEtags.current?.[name] ?? current.current?.etags?.[name] ?? null;
  patchDocument.fetchLatestEtag = fetchLatestEtag;
  patchDocument.getLatestSnapshot = getLatestSnapshot;

  const data = useMemo(() => applyLayoutOverrides(state.data, overrides), [state.data, overrides]);

  const submitAuthToken = useCallback(async token => {
    const trimmed = String(token ?? '').trim();
    if (!trimmed) {
      setAuthError('请输入访问口令');
      return { ok: false, message: '请输入访问口令' };
    }
    setAuthPending(true);
    setAuthError('');
    try {
      const { response, payload: result } = await requestJsonResponse('/api/auth', {
        method: 'POST',
        body: { token: trimmed },
      });
      if (!response.ok) {
        const message = result?.message || result?.error || '口令无效或已过期，请检查后重试';
        setAuthError(message);
        return { ok: false, message };
      }
      await clearProjectPersistentSnapshots({ isPublicReview: true });
      setAuthError('');
      failed.current = false;
      return { ok: true };
    } catch {
      const message = '无法连接评审服务，请稍后重试';
      setAuthError(message);
      return { ok: false, message };
    } finally {
      setAuthPending(false);
    }
  }, []);

  return {
    ...state, data, connected, authRequired, authError, authPending, submitAuthToken,
    agents, connectedAgents, previews, oversizedServices,
    changesEventKey, patchDocument, withDeferredRefresh, refresh, getLatestSnapshot,
  };
}

export function writeMessage(result) {
  if (result.status === 428) return '文件版本校验失败。请重新加载画板后再试。';
  if (result.status === 409) return '文件已变化。请核对最新内容，再重新开始编辑。';
  return result.diagnostics?.find(item => item.level === 'error')?.message ?? '写入失败（HTTP ' + result.status + '）';
}
