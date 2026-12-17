const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * 计算连线高亮与降噪强调集：
 * - 单线焦点（拖拽/编辑/悬停连线或悬停已连线入口元素）优先，仅高亮该条连线；
 * - 其次为选中连线；
 * - 其次为悬停画板，高亮其所有关联连线；
 * - 其次为选中画板，高亮其所有关联连线；
 * - 均无焦点时全部保持常态。
 */
export function computeLinkEmphasis({
  edges = [],
  selectedLinkId = null,
  hoveredLinkId = null,
  hoveredAnchorLinkId = null,
  hoveredBoardId = null,
  selectedBoardIds = null,
  editingLinkId = null,
  draggingLinkId = null,
}) {
  const focusLinkId = draggingLinkId ?? editingLinkId ?? hoveredAnchorLinkId ?? hoveredLinkId;
  if (focusLinkId) {
    return { active: true, highlighted: new Set([focusLinkId]) };
  }
  if (selectedLinkId) {
    return { active: true, highlighted: new Set([selectedLinkId]) };
  }
  if (hoveredBoardId) {
    const highlighted = new Set();
    for (const edge of edges) {
      if (edge.from === hoveredBoardId || edge.to === hoveredBoardId) highlighted.add(edge.id);
    }
    return { active: true, highlighted };
  }
  const boardIds = selectedBoardIds instanceof Set ? selectedBoardIds : new Set(selectedBoardIds ?? []);
  if (boardIds.size > 0) {
    const highlighted = new Set();
    for (const edge of edges) {
      if (boardIds.has(edge.from) || boardIds.has(edge.to)) highlighted.add(edge.id);
    }
    return { active: true, highlighted };
  }
  return { active: false, highlighted: new Set() };
}

export function linkEmphasisState(emphasis, linkId) {
  if (!emphasis?.active) return 'normal';
  return emphasis.highlighted.has(linkId) ? 'highlighted' : 'dimmed';
}

export function planDeleteLinksRestore(entry, data, redo = false) {
  if (!Array.isArray(entry.links) || !entry.links.length) return { ok: false, reason: 'missing' };
  const existingLinks = data.canvas?.links ?? [];
  const linkIds = new Set(existingLinks.map(item => item?.id).filter(Boolean));
  const deletedIds = entry.links.map(item => item?.item?.id).filter(Boolean);
  if (redo) {
    const byId = new Map(existingLinks.map(item => [item?.id, item]));
    if (entry.links.some(saved => !same(byId.get(saved?.item?.id), saved?.item))) {
      return { ok: false, reason: 'stale' };
    }
    return {
      ok: true,
      canvasBody: { op: 'deleteLinks', ids: deletedIds },
      layoutNodes: null,
    };
  }
  if (deletedIds.some(id => linkIds.has(id))) return { ok: false, reason: 'stale' };
  return {
    ok: true,
    canvasBody: { op: 'restoreLinks', links: entry.links },
    layoutNodes: null,
  };
}

export async function executeDeleteLinks({ data, patchDocument, ids, order }) {
  const uniqueIds = [...new Set((ids ?? []).filter(Boolean))];
  if (!uniqueIds.length) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '请选择要删除的连线。' }] } };
  }
  const beforeCanvas = structuredClone(data.canvas);
  const idSet = new Set(uniqueIds);
  const links = (beforeCanvas.links ?? [])
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => idSet.has(item?.id));
  if (!links.length) {
    return { ok: false, result: { ok: false, diagnostics: [{ level: 'error', message: '找不到可删除的连线。' }] } };
  }
  let result;
  try {
    result = await patchDocument('canvas', {
      op: 'deleteLinks',
      ids: links.map(entry => entry.item.id),
    }, data.etags?.canvas);
  } catch {
    return {
      ok: false,
      result: { ok: false, diagnostics: [{ level: 'error', message: '无法删除连线，请检查画板服务连接。' }] },
    };
  }
  if (!result?.ok) return { ok: false, result };
  return {
    ok: true,
    result,
    layoutWarning: null,
    entry: { kind: 'deleteLinks', links, order },
  };
}
