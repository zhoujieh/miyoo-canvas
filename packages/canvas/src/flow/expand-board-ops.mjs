import { sameJson } from '../canvas/shared-utils.mjs';

export const EXPAND_NO_NAVIGATION_NOTICE = '当前元素未触发页面跳转';
export const EXPAND_BLOCKED_NOTICE = '不支持展开跨域或不安全协议链接';

/**
 * 创建并执行「点击探测 -> 读取最新画布快照 -> 查重连线或新建画板并入撤销栈」编排器。
 */
export function createExpandSelectedElementRunner({
  resolveExpandableSource,
  resolveServiceThemeParam,
  collectCanvasItemIds,
  findExistingTargetBoard,
  findExistingLink,
  buildExpandedLink,
  buildExpandedSceneAndLink,
  computeExpandedBoardPlacement,
}) {
  return async function runExpandSelectedElement({
    getLatest,
    target = null,
    onPendingFocus,
    probeCommand,
    toLocalPosition,
    formatWriteError,
  }) {
    const initial = getLatest();
    const source = target?.element && target?.frame && target?.selectedPage ? target : (initial?.styles ?? {});
    const { frame, element, selectedPage } = source;
    if (!frame?.request || !element?.selector || !selectedPage?.sceneId) return false;

    const sourceSceneId = selectedPage.sceneId;
    const sourceRoute = selectedPage.route;
    const expandElement = element.expandTarget?.selector ? element.expandTarget : element;
    const elementSnapshot = {
      selector: expandElement.selector,
      text: expandElement.text ?? element.text,
      ...(expandElement.rect
        ? { rect: { ...expandElement.rect } }
        : (element.rect ? { rect: { ...element.rect } } : {})),
    };
    const initialViewport = frame.state?.viewport ? { ...frame.state.viewport } : null;

    const probe = await frame.request(probeCommand, {
      selector: elementSnapshot.selector,
      timeoutMs: 450,
    });

    const {
      data: latestData,
      model: latestModel,
      scene: latestScene,
      history: latestHistory,
      patchDocument: patch,
      locateBoard: locate,
      changeMode: setMode,
      showTransientStatus: notify,
    } = getLatest();

    if (!probe || probe.status === 'none' || probe.status === 'not-found') {
      notify?.(EXPAND_NO_NAVIGATION_NOTICE);
      return false;
    }
    if (probe.status === 'blocked') {
      notify?.(EXPAND_BLOCKED_NOTICE);
      return false;
    }
    if (probe.status !== 'captured' || !probe.path) return false;

    const sourceBoard = latestScene?.boards?.find(item => item.id === sourceSceneId)
      ?? latestModel?.boards?.get?.(sourceSceneId)
      ?? null;
    if (!sourceBoard) return false;

    const targetScene = latestScene?.boards?.some(item => item.id === sourceBoard.id)
      ? latestScene
      : (latestModel?.groupOf && latestModel?.scene
          ? latestModel.scene(latestModel.groupOf(sourceBoard.id))
          : latestScene);
    const sceneBoards = targetScene?.boards ?? [];
    const sceneEdges = targetScene?.edges ?? [];

    const rawSourceScene = (latestData?.canvas?.scenes ?? []).find(item => item.id === sourceBoard.id) ?? null;
    const viewSourceScene = (latestData?.view?.scenes ?? []).find(item => item.id === sourceBoard.id) ?? null;
    const effectiveSource = resolveExpandableSource(sourceBoard, rawSourceScene);
    const serviceId = effectiveSource?.service ?? null;
    const themeParam = resolveServiceThemeParam(latestData?.runtime?.services, serviceId);
    const existingIds = collectCanvasItemIds(latestData?.canvas);
    const viewport = frame.state?.viewport ?? initialViewport ?? { w: sourceBoard.w, h: sourceBoard.h };

    // 1. 先查重：当前场景画布已存在同一规范化路径画板时直接连线并平滑定位过去。
    const existingBoard = findExistingTargetBoard({
      sceneBoards,
      sourceBoard,
      targetPath: probe.path,
      targetUrl: probe.url,
      themeParam,
    });
    if (existingBoard) {
      const duplicateLink = findExistingLink({
        edges: sceneEdges,
        fromId: sourceBoard.id,
        toId: existingBoard.id,
      });
      if (!duplicateLink) {
        const link = buildExpandedLink({
          fromId: sourceBoard.id,
          toId: existingBoard.id,
          element: elementSnapshot,
          sourceRoute,
          viewport,
          existingIds,
        });
        const res = latestHistory?.addLink
          ? await latestHistory.addLink(link)
          : await patch('canvas', { op: 'addLink', link }, latestData?.etags?.canvas);
        if (!res?.ok) {
          notify?.(formatWriteError?.(res ?? { status: 500 }) ?? '保存失败');
          return false;
        }
      }
      setMode?.('preview');
      locate?.(existingBoard.id, true);
      return true;
    }

    // 2. 不存在时在当前画板右侧空位新建同尺寸画板并原子建立锚点连线。
    const built = buildExpandedSceneAndLink({
      rawSourceScene,
      viewSourceScene,
      sourceBoard,
      targetPath: probe.path,
      targetUrl: probe.url,
      element: elementSnapshot,
      sourceRoute,
      viewport,
      existingIds,
      themeParam,
    });
    if (!built) {
      notify?.(EXPAND_BLOCKED_NOTICE);
      return false;
    }

    const worldPos = computeExpandedBoardPlacement({ sourceBoard, sceneBoards });
    const localPos = toLocalPosition(latestModel, sourceBoard, worldPos);
    const existingLayoutNodes = latestData?.layout?.nodes ?? {};
    const layoutNodesPatch = { [built.scene.id]: localPos };
    for (const sibling of sceneBoards) {
      if (sibling.parent !== sourceBoard.parent) continue;
      if (Object.hasOwn(existingLayoutNodes, sibling.id)) continue;
      layoutNodesPatch[sibling.id] = toLocalPosition(latestModel, sibling, { x: sibling.x, y: sibling.y });
    }

    if (latestHistory?.addScene) {
      const res = await latestHistory.addScene(built.scene, {
        link: built.link,
        layoutNodes: layoutNodesPatch,
      });
      if (!res?.ok) {
        notify?.(formatWriteError?.(res ?? { status: 500 }) ?? '保存失败');
        return false;
      }
    } else {
      const canvasRes = await patch(
        'canvas',
        { op: 'addScene', scene: built.scene, link: built.link },
        latestData?.etags?.canvas,
      );
      if (!canvasRes?.ok) {
        notify?.(formatWriteError?.(canvasRes ?? { status: 500 }) ?? '保存失败');
        return false;
      }

      const latestLayoutEtag = getLatest()?.data?.etags?.layout ?? latestData?.etags?.layout ?? null;
      const layoutRes = await patch('layout', { nodes: layoutNodesPatch }, latestLayoutEtag);
      if (layoutRes?.status === 409 && layoutRes.etag !== undefined) {
        await patch('layout', { nodes: layoutNodesPatch }, layoutRes.etag);
      }
    }

    setMode?.('preview');
    onPendingFocus?.(built.scene.id);
    return true;
  };
}

const pointOf = node => (node && Number.isFinite(node.x) && Number.isFinite(node.y)
  ? { x: node.x, y: node.y }
  : null);

export function planAddLinkRestore(entry, data, redo = false) {
  const id = entry.link?.id;
  if (!id) return { ok: false, reason: 'missing' };
  const existingLinks = data.canvas?.links ?? [];
  const existing = existingLinks.find(item => item?.id === id);
  if (redo) {
    if (existing) return { ok: false, reason: 'stale' };
    const sceneIds = new Set((data.canvas?.scenes ?? []).map(item => item?.id).filter(Boolean));
    if (!sceneIds.has(entry.link.from) || !sceneIds.has(entry.link.to)) {
      return { ok: false, reason: 'stale' };
    }
    return {
      ok: true,
      canvasBody: { op: 'addLink', link: entry.link },
      layoutNodes: null,
    };
  }
  if (!existing || !sameJson(existing, entry.link)) return { ok: false, reason: 'stale' };
  return {
    ok: true,
    canvasBody: { op: 'deleteLinks', ids: [id] },
    layoutNodes: null,
  };
}

export function planAddSceneRestore(entry, data, redo = false, layoutNodes = null) {
  const sceneId = entry.scene?.id;
  if (!sceneId) return { ok: false, reason: 'missing' };
  const scenes = data.canvas?.scenes ?? [];
  const links = data.canvas?.links ?? [];
  const existingScene = scenes.find(item => item?.id === sceneId);
  const existingLink = entry.link ? links.find(item => item?.id === entry.link.id) : null;
  if (redo) {
    if (existingScene || existingLink) return { ok: false, reason: 'stale' };
    if (entry.scene.parent) {
      const parentExists = (data.canvas?.groups ?? []).some(group => group?.id === entry.scene.parent)
        || (data.canvas?.pages ?? []).some(page => page?.id === entry.scene.parent);
      if (!parentExists) return { ok: false, reason: 'stale' };
    }
    if (entry.link) {
      const sceneIds = new Set(scenes.map(item => item?.id).filter(Boolean));
      sceneIds.add(sceneId);
      if (!sceneIds.has(entry.link.from) || !sceneIds.has(entry.link.to)) {
        return { ok: false, reason: 'stale' };
      }
    }
    return {
      ok: true,
      canvasBody: { op: 'addScene', scene: entry.scene, ...(entry.link ? { link: entry.link } : {}) },
      layoutNodes,
    };
  }
  if (!existingScene || !sameJson(existingScene, entry.scene)) return { ok: false, reason: 'stale' };
  if (entry.link && (!existingLink || !sameJson(existingLink, entry.link))) return { ok: false, reason: 'stale' };
  const extraLinks = links.some(item => item?.id !== entry.link?.id && (item?.from === sceneId || item?.to === sceneId));
  const hasVariants = scenes.some(item => item?.id !== sceneId && item?.variantOf === sceneId);
  if (extraLinks || hasVariants) return { ok: false, reason: 'stale' };
  return {
    ok: true,
    canvasBody: { op: 'deleteScenes', ids: [sceneId] },
    layoutNodes,
  };
}

/**
 * 新增画板连线并生成可一步撤销/重做的历史记录。
 */
export async function executeAddLink({ data, patchDocument, link, order }) {
  if (!link?.id) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '连线数据无效。' }] } };
  }
  let result;
  try {
    result = await patchDocument('canvas', { op: 'addLink', link }, data.etags?.canvas);
  } catch {
    return {
      ok: false,
      result: { ok: false, diagnostics: [{ level: 'error', message: '无法创建连线，请检查画板服务连接。' }] },
    };
  }
  if (!result?.ok) return { ok: false, result };
  const savedLink = (result.data?.links ?? []).find(item => item?.id === link.id) ?? structuredClone(link);
  return {
    ok: true,
    result,
    layoutWarning: null,
    entry: {
      kind: 'addLink',
      link: structuredClone(savedLink),
      order,
    },
  };
}

/**
 * 新增展开画板（可选原子附带锚点连线）并落盘其布局坐标，生成可一步撤销/重做的历史记录。
 */
export async function executeAddScene({
  data,
  patchDocument,
  scene,
  link = null,
  layoutNodes = null,
  getLayoutEtag = null,
  order,
}) {
  if (!scene?.id) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '画板数据无效。' }] } };
  }
  const existingNodes = data.layout?.nodes ?? {};
  const afterNodes = {};
  const beforeNodes = {};
  for (const [id, point] of Object.entries(layoutNodes ?? {})) {
    const normalizedPoint = pointOf(point);
    if (!normalizedPoint) continue;
    afterNodes[id] = normalizedPoint;
    beforeNodes[id] = pointOf(existingNodes[id]);
  }

  let result;
  try {
    result = await patchDocument(
      'canvas',
      { op: 'addScene', scene, ...(link ? { link } : {}) },
      data.etags?.canvas,
    );
  } catch {
    return {
      ok: false,
      result: { ok: false, diagnostics: [{ level: 'error', message: '无法创建画板，请检查画板服务连接。' }] },
    };
  }
  if (!result?.ok) return { ok: false, result };

  const savedScene = (result.data?.scenes ?? []).find(item => item?.id === scene.id) ?? structuredClone(scene);
  const savedLink = link
    ? ((result.data?.links ?? []).find(item => item?.id === link.id) ?? structuredClone(link))
    : null;

  let layoutDiff = null;
  let layoutWarning = null;
  if (Object.keys(afterNodes).length > 0) {
    const initialLayoutEtag = getLayoutEtag?.() ?? data.etags?.layout ?? null;
    try {
      let layoutResult = await patchDocument('layout', { nodes: afterNodes }, initialLayoutEtag);
      if (layoutResult?.status === 409 && layoutResult.etag !== undefined) {
        layoutResult = await patchDocument('layout', { nodes: afterNodes }, layoutResult.etag);
      }
      if (layoutResult?.ok) layoutDiff = { before: beforeNodes, after: afterNodes };
      else layoutWarning = layoutResult;
    } catch {
      layoutWarning = { ok: false, diagnostics: [{ level: 'error', message: '画板已创建，但保存位置失败。' }] };
    }
  }

  return {
    ok: true,
    result,
    layoutWarning,
    entry: {
      kind: 'addScene',
      scene: structuredClone(savedScene),
      ...(savedLink ? { link: structuredClone(savedLink) } : {}),
      layout: layoutDiff,
      order,
    },
  };
}

const contextMenuExpandableElements = new WeakMap();

export function sanitizeContextMenuElement(element) {
  if (!element || typeof element !== 'object' || element.expandable !== true) return null;
  if (typeof element.selector !== 'string') return null;
  const selector = element.selector.trim();
  if (!selector || selector.length > 512) return null;
  const tag = typeof element.tag === 'string' ? element.tag.trim().toLowerCase().slice(0, 32) : '';
  const text = typeof element.text === 'string' ? element.text.trim().replace(/\s+/g, ' ').slice(0, 120) : '';
  const r = element.rect;
  const rect = r && typeof r === 'object'
    && Number.isFinite(r.x) && Number.isFinite(r.y)
    && Number.isFinite(r.w) && Number.isFinite(r.h)
    && r.w >= 0 && r.h >= 0
    ? { x: r.x, y: r.y, w: r.w, h: r.h }
    : undefined;
  return {
    selector,
    tag,
    text,
    expandable: true,
    ...(rect ? { rect } : {}),
  };
}

export function attachContextMenuExpandableElement(event, rawElement) {
  if (!event || typeof event !== 'object') return null;
  const sanitized = sanitizeContextMenuElement(rawElement);
  if (sanitized) contextMenuExpandableElements.set(event, sanitized);
  return sanitized;
}

export function consumeContextMenuExpandableElement(event) {
  if (!event || typeof event !== 'object') return null;
  const element = contextMenuExpandableElements.get(event) ?? null;
  if (element) contextMenuExpandableElements.delete(event);
  return element;
}
