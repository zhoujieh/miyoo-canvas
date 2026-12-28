// @ts-check
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { pageDraft, stylePageKey, stylePropertyLabel } from './style-handoff-model.mjs';

// 回放只面向当前路由。清理和历史操作还需找到压栈后仍持有内联预览的下层文档。
export function activeDraftPage(/** @type {any} */ drafts, /** @type {any} */ id, /** @type {any} */ frame) {
  return frame?.ready ? pageDraft(drafts, id, frame.state.route) : undefined;
}

export function mountedFrames(/** @type {any} */ bridges, /** @type {any} */ id) {
  const frames = new Set([bridges.get(id)]);
  for (const layer of bridges.getStack(id)?.layers ?? []) {
    frames.add(bridges.getLayer(id, layer.id));
  }
  return [...frames].filter(frame => frame?.ready);
}

export function historyFrame(/** @type {any} */ bridges, /** @type {any} */ page, /** @type {any} */ owner, /** @type {any} */ appliedKey) {
  const active = bridges.get(page.sceneId);
  // 下层若已刷新或重建，旧记录只更新模型，不能向新文档补写旧预览。
  return mountedFrames(bridges, page.sceneId).find(frame =>
    frame.pageOwner === owner && frame.state.route === page.route &&
    (frame === active || frame.documentKey === appliedKey));
}

export async function resetBoardStyles(/** @type {any} */ bridges, /** @type {any} */ id) {
  const results = await Promise.allSettled(mountedFrames(bridges, id).map(frame => frame.request(BRIDGE_COMMANDS.RESET_ALL_STYLES)));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
  return id;
}

export function isOverlayableStyleItem(/** @type {any} */ item) {
  if (!item || item.kind !== 'style') return false;
  if (item.removedFromSource || item.legacyResolved) return false;
  if (!item.sceneId || !item.selector || !item.prop) return false;
  if (item.status === 'verified') return false;
  if (item.status === 'done') {
    // 仅当存在未交付的返修新改时才继续保留预览草稿，避免掩盖待验的真实代码结果。
    return Boolean(item.hasUnverifiedFollowUp) || (item.revision ?? 1) > (item.deliveredRevision ?? 0);
  }
  return item.status === 'pending' || item.status === 'notified' || item.status === 'acked';
}

export function styleItemDraftKey(/** @type {any} */ item) {
  return JSON.stringify([item.sceneId, item.route || '/', item.selector, item.prop]);
}

export function listBoards(/** @type {any} */ boards) {
  if (!boards) return [];
  if (Array.isArray(boards)) return boards;
  if (boards instanceof Map) return [...boards.values()];
  return Object.values(boards);
}

export function lookupBoard(/** @type {any} */ boards, /** @type {any} */ sceneId) {
  if (!boards || !sceneId) return null;
  if (Array.isArray(boards)) return boards.find(b => b?.id === sceneId) ?? null;
  if (boards instanceof Map) return boards.get(sceneId) ?? null;
  return boards[sceneId] ?? null;
}

export function hydrateDraftsFromSheet(/** @type {any} */ items = [], /** @type {any} */ boards = null, /** @type {any} */ suppressed = null) {
  const drafts = new Map();
  const noteTimes = new WeakMap();
  const allBoards = listBoards(boards);

  function addEntryToPage(/** @type {any} */ sceneId, /** @type {any} */ route, /** @type {any} */ board, /** @type {any} */ item, /** @type {any} */ change, /** @type {any} */ noteTime) {
    let routes = drafts.get(sceneId);
    if (!routes) {
      routes = new Map();
      drafts.set(sceneId, routes);
    }
    let page = routes.get(route);
    if (!page) {
      page = {
        sceneId,
        sceneTitle: (sceneId === item.sceneId ? item.sceneTitle : null) || board?.title || sceneId,
        route,
        device: (sceneId === item.sceneId ? item.device : null) ?? (board ? { w: board.w, h: board.h } : null),
        ...(board?.code && { code: board.code }),
        serviceId: item.serviceId ?? board?.source?.service ?? null,
        elements: [],
      };
      routes.set(route, page);
    }
    let element = page.elements.find((/** @type {any} */ entry) => entry.selector === item.selector);
    if (!element) {
      element = {
        id: item.selector,
        selector: item.selector,
        tag: item.tag || '',
        text: item.elementText || '',
        note: item.note || '',
        changes: [],
      };
      noteTimes.set(element, noteTime);
      page.elements.push(element);
    } else if (item.note && (!element.note || noteTime >= (noteTimes.get(element) ?? ''))) {
      element.note = item.note;
      noteTimes.set(element, noteTime);
    }
    const existingIndex = element.changes.findIndex((/** @type {any} */ entry) => entry.prop === change.prop);
    if (existingIndex >= 0) element.changes[existingIndex] = change;
    else element.changes.push(change);
  }

  for (const item of items ?? []) {
    if (!isOverlayableStyleItem(item)) continue;
    const key = styleItemDraftKey(item);
    const sup = suppressed?.get?.(key);
    if (sup) {
      const revision = item.revision ?? 1;
      const resumed = (item.status === 'pending' || item.hasUnverifiedFollowUp) && revision > sup.revision;
      if (!resumed) continue;
      suppressed.delete(key);
    }
    const tokenRef = typeof item.token === 'string' ? item.token : (item.token?.reference ?? null);
    const value = tokenRef || item.after;
    if (typeof value !== 'string' || !value) continue;
    const route = item.route || '/';
    const board = lookupBoard(boards, item.sceneId);
    const noteTime = item.updatedAt ?? '';
    const token = tokenRef
      ? (typeof item.token === 'object' && item.token?.reference ? item.token : { reference: tokenRef, value: item.after ?? '' })
      : undefined;
    const isShared = (item.scopeMode === 'rule' || item.scopeMode === 'fallback')
      && Boolean(item.ruleSelector || item.fallbackSignature);
    const change = {
      prop: item.prop,
      label: item.label || stylePropertyLabel(item.prop),
      before: item.before ?? '',
      after: item.after ?? '',
      value,
      ...(token && { token }),
      ...(isShared && item.ruleSelector ? { ruleSelector: item.ruleSelector } : {}),
      ...(isShared && item.fallbackSignature ? { fallbackSignature: item.fallbackSignature } : {}),
    };
    addEntryToPage(item.sceneId, route, board, item, change, noteTime);
    if (isShared) {
      const itemServiceId = item.serviceId ?? board?.source?.service ?? null;
      for (const other of allBoards) {
        if (!other?.id || other.id === item.sceneId) continue;
        if ((other.source?.service ?? null) !== itemServiceId) continue;
        const otherRoute = other.source?.path || route;
        addEntryToPage(other.id, otherRoute, other, item, change, noteTime);
      }
    }
  }
  return drafts;
}

function patchSignature(/** @type {any} */ element) {
  return JSON.stringify((element?.changes ?? []).map((/** @type {any} */ change) => [
    change.prop,
    change.value ?? '',
    change.token?.reference ?? null,
  ]));
}

function elementSignature(/** @type {any} */ element) {
  return JSON.stringify([
    element?.note ?? '',
    (element?.changes ?? []).map((/** @type {any} */ change) => [
      change.prop,
      change.before ?? '',
      change.after ?? '',
      change.value ?? '',
      change.token?.reference ?? null,
    ]),
  ]);
}

export function diffDrafts(/** @type {any} */ prevDrafts, /** @type {any} */ nextDrafts) {
  let changed = false;
  const removedByPage = [];
  const updatedPages = new Set();

  for (const [sceneId, prevRoutes] of prevDrafts ?? []) {
    for (const [route, prevPage] of prevRoutes) {
      const nextPage = nextDrafts?.get(sceneId)?.get(route);
      const removedSelectors = new Map();
      const removedGroups = [];
      for (const prevEl of prevPage.elements ?? []) {
        const nextEl = nextPage?.elements?.find((/** @type {any} */ entry) => entry.selector === prevEl.selector);
        const nextProps = new Set((nextEl?.changes ?? []).map((/** @type {any} */ change) => change.prop));
        const removedChanges = (prevEl.changes ?? []).filter((/** @type {any} */ change) => !nextProps.has(change.prop));
        if (removedChanges.length) {
          removedSelectors.set(prevEl.selector, removedChanges.map((/** @type {any} */ change) => change.prop));
          const groups = new Map();
          for (const change of removedChanges) {
            const key = `${change.ruleSelector ?? ''}\0${change.fallbackSignature ?? ''}`;
            if (!groups.has(key)) {
              groups.set(key, {
                selector: prevEl.selector,
                ruleSelector: change.ruleSelector ?? null,
                fallbackSignature: change.fallbackSignature ?? null,
                props: [],
              });
            }
            groups.get(key).props.push(change.prop);
          }
          removedGroups.push(...groups.values());
        }
      }
      if (removedSelectors.size > 0 || !nextPage) {
        changed = true;
        removedByPage.push({
          page: prevPage,
          pageKey: stylePageKey(prevPage),
          removedSelectors,
          removedGroups,
          pageRemoved: !nextPage,
        });
      }
    }
  }

  for (const [sceneId, nextRoutes] of nextDrafts ?? []) {
    for (const [route, nextPage] of nextRoutes) {
      const prevPage = prevDrafts?.get(sceneId)?.get(route);
      const pageKey = stylePageKey(nextPage);
      if (!prevPage) {
        changed = true;
        updatedPages.add(pageKey);
        continue;
      }
      const prevBySelector = new Map((prevPage.elements ?? []).map((/** @type {any} */ element) => [element.selector, element]));
      let pagePatchChanged = false;
      let pageMetaChanged = false;
      for (const nextEl of nextPage.elements ?? []) {
        const prevEl = prevBySelector.get(nextEl.selector);
        if (!prevEl || patchSignature(prevEl) !== patchSignature(nextEl)) {
          pagePatchChanged = true;
          break;
        }
        if (elementSignature(prevEl) !== elementSignature(nextEl)) {
          pageMetaChanged = true;
        }
      }
      if (pagePatchChanged) {
        changed = true;
        updatedPages.add(pageKey);
      } else if (pageMetaChanged) {
        changed = true;
      }
    }
  }

  return { changed, removedByPage, updatedPages };
}

export function nextPlayback(/** @type {any} */ previous, /** @type {any} */ id, /** @type {any} */ frame, /** @type {any} */ drafts, /** @type {any} */ owners, /** @type {any} */ applied) {
  if (!frame?.ready) return;
  const key = frame.documentKey;
  const route = frame.state.route;
  const page = activeDraftPage(drafts, id, frame);
  const pageKey = page ? stylePageKey(page) : null;
  const owner = pageKey ? owners?.get(pageKey) : undefined;
  const ownerMatches = !owner || owner === frame.pageOwner;
  // 刷新整页后由修改单水合的草稿尚未绑定页面宿主，首次进入对应路由（含新栈层）应自动重放。
  const unclaimed = Boolean(page && !owner && (!applied || !applied.has(pageKey)));
  const sameFrame = !previous?.frame || previous.frame === frame;
  if (previous?.key === key && previous.route === route && sameFrame) {
    if (unclaimed) return { current: { frame, key, route, owner: frame.pageOwner }, replay: true };
    return;
  }
  const current = { frame, key, route, owner: frame.pageOwner };
  const switched = previous?.owner === frame.pageOwner && previous?.route !== route;
  const rebuilt = frame.recoveredDocument === key || frame.resumedRoute === route;
  // 切换场景 tab 或离屏卸载会销毁并重建 LiveFrame 实例，不能误判为同帧内的显式刷新。
  const remounted = Boolean(previous?.frame && previous.frame !== frame);
  return { current, replay: Boolean(page && ownerMatches && (unclaimed || switched || rebuilt || remounted)) };
}

// 刷新验收后只保留仍未发送的草稿。按 路由 + 选择器 + 属性 匹配，同一画板的其他页面互不影响。
export function unsentDraftMatcher(/** @type {any} */ sceneId, /** @type {any} */ unsentDrafts = []) {
  const keep = new Set(unsentDrafts.map((/** @type {any} */ item) => JSON.stringify([item.sceneId ?? sceneId, item.route || '/', item.selector, item.prop])));
  return (/** @type {any} */ route, /** @type {any} */ selector, /** @type {any} */ prop) => keep.has(JSON.stringify([sceneId, route || '/', selector, prop]));
}

export function pruneDeliveredDrafts(/** @type {any} */ drafts, /** @type {any} */ sceneId, /** @type {any} */ unsentDrafts = []) {
  const kept = unsentDraftMatcher(sceneId, unsentDrafts);
  const routes = drafts.get(sceneId);
  const retained = [];
  const dropped = [];
  const nextRoutes = new Map();
  for (const [route, page] of routes ?? []) {
    const elements = [];
    for (const element of page.elements ?? []) {
      const changes = (element.changes ?? []).filter((/** @type {any} */ change) => kept(page.route, element.selector, change.prop));
      if (changes.length) elements.push({ ...element, changes });
    }
    if (elements.length) {
      nextRoutes.set(route, { ...page, elements });
      retained.push(page);
    } else {
      dropped.push(page);
    }
  }
  const next = new Map(drafts);
  if (nextRoutes.size) next.set(sceneId, nextRoutes);
  else next.delete(sceneId);
  return { drafts: next, retained, dropped, kept };
}

export function collectDraftSnapshots(/** @type {any} */ drafts) {
  const snapshots = [];
  for (const pageMap of drafts?.values?.() ?? []) {
    for (const page of pageMap.values()) {
      for (const el of page.elements ?? []) {
        if (el.changes?.length) {
          snapshots.push({ page: structuredClone(page), target: structuredClone(el), draft: structuredClone(el) });
        }
      }
    }
  }
  return snapshots;
}

export function clearDeletedStylePreview(/** @type {any} */ { bridges, boards, item }) {
  if (!item?.sceneId || !item.selector || !item.prop) return;
  const isShared = (item.scopeMode === 'rule' || item.scopeMode === 'fallback')
    && Boolean(item.ruleSelector || item.fallbackSignature);
  const sharedPayload = isShared ? {
    ...(item.ruleSelector ? { ruleSelector: item.ruleSelector } : {}),
    ...(item.fallbackSignature ? { fallbackSignature: item.fallbackSignature } : {}),
  } : {};
  const targetRoute = item.route || '/';
  for (const targetFrame of mountedFrames(bridges, item.sceneId)) {
    if ((targetFrame.state?.route || '/') !== targetRoute) continue;
    targetFrame.request?.(BRIDGE_COMMANDS.APPLY_STYLES, {
      selector: item.selector,
      route: targetFrame.state?.route ?? item.route,
      patch: { [item.prop]: null },
      ...sharedPayload,
    }).catch((/** @type {unknown} */ err) => { console.debug?.("[draft-playback]", err); });
  }
  if (isShared) {
    const originBoard = lookupBoard(boards, item.sceneId);
    const serviceId = item.serviceId ?? originBoard?.source?.service ?? null;
    for (const [bId, bFrame] of bridges.entries()) {
      if (bId === item.sceneId || !bFrame?.ready) continue;
      const bBoard = lookupBoard(boards, bId);
      if ((bBoard?.source?.service ?? null) !== serviceId) continue;
      bFrame.request(BRIDGE_COMMANDS.APPLY_STYLES, {
        selector: item.selector,
        route: bFrame.state.route,
        patch: { [item.prop]: null },
        ...sharedPayload,
        highlightShared: false,
      }).catch((/** @type {unknown} */ err) => { console.debug?.("[draft-playback]", err); });
    }
  }
}
