import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAgentPresence } from '../agents/agent-presence';
import { boardLocalPosition, sameBoardPosition, setBoardMove } from './canvas-guides.mjs';
import { createDeferredRefreshController } from './deferred-refresh.mjs';
import { createLayoutSaveQueue } from './layout-save-queue.mjs';
import { projectUrl, withPageTokenHeaders } from './project-path.mjs';
import { createCapabilityGate } from '../workspace/capabilities.mjs';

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
function readBoardMoves(key) {
  try {
    const data = JSON.parse(sessionStorage.getItem(key));
    const point = value => value === null || (
      Number.isFinite(value?.x) && Number.isFinite(value?.y) &&
      (value.w === undefined || Number.isFinite(value.w)) &&
      (value.h === undefined || Number.isFinite(value.h))
    );
    const validItem = item => typeof item?.id === 'string' && point(item.before) && point(item.after);
    const validEntry = entry => Number.isFinite(entry?.order) && (
      entry.kind === 'batch' || entry.kind === 'nodes'
        ? Array.isArray(entry.items) && entry.items.length > 0 && entry.items.every(validItem)
        : validItem(entry)
    );
    const stack = entries => Array.isArray(entries) && entries.every(validEntry);
    if (stack(data?.past) && stack(data.future)) return data;
  } catch { /* 本机会话存储不可用时使用内存。 */ }
  return { past: [], future: [] };
}

export function useBoardMoves(data, model, patchDocument) {
  const key = 'miyoo-board-moves:' + data.scope;
  const [history, setHistory] = useState(() => readBoardMoves(key));
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const inflight = useRef(0);
  const historyRef = useRef(history);
  const restoreRef = useRef(null);
  const deferredRestores = useRef([]);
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

  // 保存期间排队的撤销/重做：保存全部结束后的下一次渲染（拿到最新历史与布局）再执行；期间有保存失败则丢弃，保留失败提示。
  useEffect(() => {
    if (pending || !deferredRestores.current.length) return;
    const items = deferredRestores.current.splice(0);
    for (const item of items) {
      if (item.failures === failures.current) restoreRef.current?.(item.redo);
    }
  }, [pending, history, layout]);

  // 保存串行排队、界面乐观更新（见 useCanvasData 的 patchDocument）：保存期间可继续拖动，不吞手势、不弹回。
  function save(entry, etag, redo, baselineOverride) {
    return persist(entry, etag, redo, baselineOverride);
  }

  async function persist(entry, etag, redo, baselineOverride) {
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
      // 基线 = 本次操作开始前节点的值，用于判断 etag 变化是否只是本机上一次保存造成。
      const from = item => (redo === false ? item.after : item.before);
      // 自由元素的基线取真实落盘字段（scene 模型会给缺 w/h 的节点补默认值，不能当基线）。
      const baseline = entry.kind === 'batch' || entry.kind === 'nodes'
        ? Object.fromEntries(entry.items.map(item => [item.id, from(item)]))
        : { [entry.id]: entry.freeElement ? (baselineOverride ?? elementRect(layout?.nodes?.[entry.id])) : from(entry) };
      const result = await patchDocument('layout', { nodes }, etag, { optimistic: true, baseline });
      if (!result.ok) {
        failures.current += 1;
        showNotice('画板移动未保存，已恢复原位。' + writeMessage(result));
        return;
      }
      // 仅当本次保存期间没有其他保存失败时才清提示，不清掉别的失败项的提示。
      if (failures.current === failuresAtStart) setNotice('');
      const next = setBoardMove(historyRef.current, entry, redo, historyOrder());
      historyRef.current = next;
      setHistory(next);
      try { sessionStorage.setItem(key, JSON.stringify(next)); } catch { /* 本机会话存储是可选的。 */ }
    } catch {
      failures.current += 1;
      showNotice('画板移动未保存，已恢复原位。请检查画板服务连接。');
    } finally {
      inflight.current -= 1;
      if (inflight.current === 0) setPending(false);
    }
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

  // 撤销/重做一律作用于最近一次已落盘的画板/元素移动，不区分「最近一次操作类型」（已知取舍，与属性历史按 order 仲裁）。
  function restore(redo) {
    if (inflight.current > 0) {
      // 保存中立刻撤销/重做：排到当前保存之后再执行（此时历史才包含刚保存的这一步），不吞。
      deferredRestores.current.push({ redo, failures: failures.current });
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

  restoreRef.current = restore;
  return { move, moveBatch, moveElement, moveNodes, restore, pending, notice, etag: etags.layout, position: id => coordinate(layout?.nodes?.[id]),
    rect: id => elementRect(layout?.nodes?.[id]),
    undoOrder: history.past.at(-1)?.order, redoOrder: history.future.at(-1)?.undone, boards: model.boards };
}

const documents = ['canvas', 'layout', 'annotations', 'profile', 'mocks'];
const sameEtags = (a, b) => a && b && documents.every(name => a[name] === b[name]);
const noPreviews = [];
const noOversized = [];
const idleExternalLayout = { active: false, changedCount: 0, changedBoardIds: [], editCount: 0 };
const previewSignature = list => JSON.stringify((list ?? []).map(({ expiresAt: _expiresAt, ...rest }) => rest));

export function useCanvasData() {
  const { agents, connectedAgents, receivePresence, receiveAgents, resetPresence } = useAgentPresence();
  const [previews, setPreviews] = useState(noPreviews);
  const [oversizedServices, setOversizedServices] = useState(noOversized);
  const [layoutExternalChange, setLayoutExternalChange] = useState(idleExternalLayout);
  const [changesEventKey, setChangesEventKey] = useState(0);
  const [state, setState] = useState({});
  // 乐观布局覆盖：id -> { token, value }，保存成功并刷新后移除；失败则回退并由调用方提示。
  const [overrides, setOverrides] = useState(null);
  const layoutQueue = useRef(null);
  const [connected, setConnected] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [authError, setAuthError] = useState('');
  const [authPending, setAuthPending] = useState(false);
  const current = useRef(null);
  const latestEtags = useRef({ canvas: null, layout: null, annotations: null });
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
      setOversizedServices(old => JSON.stringify(old) === JSON.stringify(next) ? old : next);
    } catch { /* 忽略格式异常的状态事件。 */ }
  }, []);

  const receiveChanges = useCallback(() => {
    setChangesEventKey(prev => prev + 1);
  }, []);

  const receiveLayoutExternalChange = useCallback(event => {
    try {
      const payload = JSON.parse(event.data);
      const next = payload && typeof payload === 'object' && payload.active
        ? payload
        : idleExternalLayout;
      setLayoutExternalChange(old => JSON.stringify(old) === JSON.stringify(next) ? old : next);
    } catch { /* 忽略格式异常的外部布局变更事件。 */ }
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
        if (!sameEtags(current.current?.etags, data.etags) || current.current?.scope !== data.scope) current.current = data;
        if (Array.isArray(data.runtime?.previews)) {
          const next = data.runtime.previews;
          setPreviews(old => previewSignature(old) === previewSignature(next) ? old : next);
        }
        if (Array.isArray(data.runtime?.oversizedServices)) {
          const next = data.runtime.oversizedServices;
          setOversizedServices(old => JSON.stringify(old) === JSON.stringify(next) ? old : next);
        }
        if (data.layoutExternalChange && typeof data.layoutExternalChange === 'object') {
          const next = data.layoutExternalChange.active ? data.layoutExternalChange : idleExternalLayout;
          setLayoutExternalChange(old => JSON.stringify(old) === JSON.stringify(next) ? old : next);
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

  useEffect(() => {
    const controller = new AbortController();
    if (authRequired) return () => controller.abort();
    const events = new EventSource(projectUrl('/api/events'));
    events.addEventListener('presence', receivePresence);
    events.addEventListener('agents', receiveAgents);
    events.addEventListener('previews', receivePreviews);
    events.addEventListener('safe-area-status', receiveSafeAreaStatus);
    events.addEventListener('changes', receiveChanges);
    events.addEventListener('layout-external-change', receiveLayoutExternalChange);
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
      if (failed.current || !sameEtags(current.current?.etags, JSON.parse(event.data))) {
        if (deferredRefresh.current?.isDeferred()) {
          deferredRefresh.current.markDirty();
          return;
        }
        void refresh(controller.signal);
      }
    };
    void refresh(controller.signal);
    return () => {
      controller.abort();
      events.close();
    };
  }, [authRequired, refresh, receiveAgents, receiveChanges, receiveLayoutExternalChange, receivePresence, receivePreviews, receiveSafeAreaStatus, resetPresence]);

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
    const response = await fetch(projectUrl('/api/' + name), {
      method: 'PATCH',
      headers: withPageTokenHeaders({ 'Content-Type': 'application/json', 'If-Match': '"' + (etag ?? 'missing') + '"' }),
      body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => ({}));
    if ((response.ok || response.status === 409) && typeof result?.etag === 'string' && result.etag) {
      latestEtags.current[name] = result.etag;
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

  const data = useMemo(() => {
    if (!overrides || !state.data?.layout) return state.data;
    const nodes = { ...state.data.layout.nodes };
    for (const [id, { value }] of Object.entries(overrides)) {
      if (value === null) { delete nodes[id]; continue; }
      const merged = { ...nodes[id], ...value };
      for (const key of Object.keys(merged)) if (merged[key] === null) delete merged[key];
      nodes[id] = merged;
    }
    return { ...state.data, layout: { ...state.data.layout, nodes } };
  }, [state.data, overrides]);

  const restoreExternalLayout = useCallback(async () => {
    if (!createCapabilityGate(current.current?.runtime).canEditCanvas) {
      return { ok: false, status: 403, message: '当前模式不允许还原布局' };
    }
    const response = await fetch(projectUrl('/api/layout/restore-external'), { method: 'POST' });
    const result = await response.json().catch(() => ({}));
    if (response.ok) {
      setLayoutExternalChange(idleExternalLayout);
      let request = refresh();
      await request;
      while (latestRefresh.current !== request) {
        request = latestRefresh.current;
        await request;
      }
    }
    return { ...result, ok: response.ok, status: response.status };
  }, [refresh]);

  const dismissExternalLayout = useCallback(async () => {
    setLayoutExternalChange(idleExternalLayout);
    if (!createCapabilityGate(current.current?.runtime).canEditCanvas) return;
    await fetch(projectUrl('/api/layout/dismiss-external'), { method: 'POST' }).catch(() => {});
  }, []);

  const submitAuthToken = useCallback(async token => {
    const trimmed = String(token ?? '').trim();
    if (!trimmed) {
      setAuthError('请输入访问口令');
      return { ok: false, message: '请输入访问口令' };
    }
    setAuthPending(true);
    setAuthError('');
    try {
      const response = await fetch(projectUrl('/api/auth'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: trimmed }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        const message = result?.message || result?.error || '口令无效或已过期，请检查后重试';
        setAuthError(message);
        return { ok: false, message };
      }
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
    layoutExternalChange, restoreExternalLayout, dismissExternalLayout,
    changesEventKey, patchDocument, withDeferredRefresh, refresh,
  };
}

export function writeMessage(result) {
  if (result.status === 428) return '文件版本校验失败。请重新加载画板后再试。';
  if (result.status === 409) return '文件已变化。请核对最新内容，再重新开始编辑。';
  return result.diagnostics?.find(item => item.level === 'error')?.message ?? '写入失败（HTTP ' + result.status + '）';
}
