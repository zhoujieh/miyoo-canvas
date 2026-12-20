export const BM_PAD = 0;
export const BM_MARK = 16;
export const BM_DEFAULT_ROW_HEIGHT = 36;
export const BM_DEFAULT_INDENT = 40;
export const BM_DEFAULT_TRUNK = 14;
export const BM_DEFAULT_RADIUS = 10;
export const BM_DEFAULT_LINE_WIDTH = 1.5;
export const BM_DEFAULT_FONT_SIZE = 14;

/**
 * 计算 BranchedMenu 风格的 SVG 圆角分支树几何参数与各子项描线路径。
 */
export function computeBranchMetrics({
  count,
  rowHeight = BM_DEFAULT_ROW_HEIGHT,
  indent = BM_DEFAULT_INDENT,
  trunk = BM_DEFAULT_TRUNK,
  radius = BM_DEFAULT_RADIUS,
}) {
  const safeCount = Math.max(0, Number.isFinite(count) ? Math.floor(count) : 0);
  const bodyH = BM_PAD * 2 + safeCount * rowHeight;
  const r = Math.max(0, Math.min(radius, rowHeight / 2 - 2, indent - trunk - 8));
  const endX = Math.max(trunk, indent - 8);
  const rowY = index => BM_PAD + index * rowHeight + rowHeight / 2;
  const trunkPath = safeCount > 0 ? `M ${trunk} 0 V ${rowY(safeCount - 1) - r}` : '';
  const branches = Array.from({ length: safeCount }, (_, index) => {
    const y = rowY(index);
    const branchPath = `M ${trunk} ${y - r} A ${r} ${r} 0 0 0 ${trunk + r} ${y} H ${endX}`;
    const reachPath = `M ${trunk} 0 V ${y - r} A ${r} ${r} 0 0 0 ${trunk + r} ${y} H ${endX}`;
    const length = y - r + (Math.PI * r) / 2 + (endX - trunk - r);
    return { y, branchPath, reachPath, length };
  });
  return { bodyH, r, endX, trunk, rowHeight, indent, trunkPath, branches };
}

/**
 * 将场景导航结构映射为 BranchedMenu 的默认分组列表：
 * - 单一扁平列表归入默认展开的「场景」分组；
 * - 存在多个命名分组时各自成支。
 */
export function resolveBranchedNavGroups(visibleGroups = []) {
  if (!Array.isArray(visibleGroups) || visibleGroups.length === 0) return [];
  return visibleGroups.map(group => ({
    ...group,
    title: group.title || '场景',
  }));
}

/**
 * 将一级分组按整块方式重排，并返回更新后的全部顶层导航场景连续 ID 序列（保持各组内部顺序不变）。
 */
export function moveCategoryBlock(branchedGroups = [], sourceGroupId, targetGroupId, edge = 'after') {
  if (!Array.isArray(branchedGroups) || sourceGroupId === targetGroupId) return null;
  const sourceIndex = branchedGroups.findIndex(g => g.id === sourceGroupId);
  const targetIndex = branchedGroups.findIndex(g => g.id === targetGroupId);
  if (sourceIndex < 0 || targetIndex < 0) return null;
  const insertion = targetIndex + (edge === 'after' ? 1 : 0) - (sourceIndex < targetIndex ? 1 : 0);
  if (sourceIndex === insertion) return null;
  const next = [...branchedGroups];
  const [moved] = next.splice(sourceIndex, 1);
  next.splice(insertion, 0, moved);
  return next.flatMap(group => (group.items ?? []).map(item => item.id).filter(Boolean));
}

/**
 * 构造一级分组重命名需原子提交的 category 更新列表；空值/未变更时返回 commit: false。
 */
export function resolveCategoryRenamePlan(groupItems = [], draft, originalTitle = '') {
  const original = String(originalTitle ?? '');
  const trimmed = String(draft ?? '').trim();
  if (!trimmed || trimmed === original) {
    return { commit: false, value: original, items: [] };
  }
  const items = (Array.isArray(groupItems) ? groupItems : [])
    .filter(item => item?.id && !String(item.id).startsWith(':'))
    .map(item => ({ id: item.id, category: trimmed }));
  return { commit: items.length > 0, value: trimmed, items };
}

/**
 * 解析目标一级分组对应的持久化 category 值：虚拟未分类/平铺组映射为 null，显式命名组返回组标题。
 */
export function categoryValueOfGroup(group) {
  if (!group?.id || group.id === 'flat' || group.id === 'uncategorized') return null;
  if (group.id.startsWith('category:') && group.title) return group.title;
  return group.title || null;
}

/**
 * 计算二级场景跨分组拖拽的目标 category 与新顶层导航场景顺序（不改变其他组内场景顺序）。
 * overKind 为 'category' 时追加到目标分组末尾；为 'scene' 时按 edge 插入指定场景前/后。
 */
export function planCrossCategoryMove(branchedGroups = [], activeSceneId, overId, overKind, edge = 'after') {
  if (!Array.isArray(branchedGroups) || !activeSceneId || !overId || activeSceneId === overId) return null;
  const sourceGroup = branchedGroups.find(g => (g.items ?? []).some(item => item.id === activeSceneId));
  if (!sourceGroup) return null;
  const targetGroup = overKind === 'category'
    ? branchedGroups.find(g => g.id === overId)
    : branchedGroups.find(g => (g.items ?? []).some(item => item.id === overId));
  if (!targetGroup || sourceGroup.id === targetGroup.id) return null;

  const movedItem = sourceGroup.items.find(item => item.id === activeSceneId);
  if (!movedItem) return null;
  const category = categoryValueOfGroup(targetGroup);
  const ids = [];
  for (const group of branchedGroups) {
    const rest = (group.items ?? []).map(item => item.id).filter(id => id && id !== activeSceneId);
    if (group.id === targetGroup.id) {
      if (overKind === 'category') {
        ids.push(...rest, activeSceneId);
      } else {
        const at = rest.indexOf(overId);
        const insertAt = at < 0 ? rest.length : (edge === 'before' ? at : at + 1);
        rest.splice(insertAt, 0, activeSceneId);
        ids.push(...rest);
      }
    } else {
      ids.push(...rest);
    }
  }
  return { id: activeSceneId, category, ids };
}

/**
 * 纯内存多容器实时预览重排：用于 onDragOver 在 draftGroups 中实时让位（零后端请求）。
 * 源分组若被拖空则暂留空壳避免拖拽途中菜单骤缩引发指针乒乓。
 */
export function applyDraftSceneMove(groups = [], activeId, overId, overKind, insertAfter = false) {
  if (!Array.isArray(groups) || !activeId || !overId || activeId === overId) return groups;
  let sourceGroupIndex = -1;
  let sourceItemIndex = -1;
  for (let i = 0; i < groups.length; i++) {
    const idx = (groups[i].items ?? []).findIndex(item => item?.id === activeId);
    if (idx >= 0) {
      sourceGroupIndex = i;
      sourceItemIndex = idx;
      break;
    }
  }
  if (sourceGroupIndex < 0) return groups;

  if (overKind === 'category') {
    const targetGroupIndex = groups.findIndex(group => group.id === overId);
    if (targetGroupIndex < 0 || targetGroupIndex === sourceGroupIndex) return groups;
    const movedItem = groups[sourceGroupIndex].items[sourceItemIndex];
    return groups.map((group, idx) => {
      if (idx === sourceGroupIndex) {
        return { ...group, items: group.items.filter(item => item.id !== activeId) };
      }
      if (idx === targetGroupIndex) {
        return { ...group, items: [...group.items, movedItem] };
      }
      return group;
    });
  }

  let targetGroupIndex = -1;
  let targetItemIndex = -1;
  for (let i = 0; i < groups.length; i++) {
    const idx = (groups[i].items ?? []).findIndex(item => item?.id === overId);
    if (idx >= 0) {
      targetGroupIndex = i;
      targetItemIndex = idx;
      break;
    }
  }
  if (targetGroupIndex < 0) return groups;

  const movedItem = groups[sourceGroupIndex].items[sourceItemIndex];
  if (sourceGroupIndex === targetGroupIndex) {
    if (sourceItemIndex === targetItemIndex) return groups;
    const nextItems = [...groups[sourceGroupIndex].items];
    nextItems.splice(sourceItemIndex, 1);
    nextItems.splice(targetItemIndex, 0, movedItem);
    return groups.map((group, idx) => (idx === sourceGroupIndex ? { ...group, items: nextItems } : group));
  }

  const insertAt = Math.max(0, Math.min(groups[targetGroupIndex].items.length, targetItemIndex + (insertAfter ? 1 : 0)));
  return groups.map((group, idx) => {
    if (idx === sourceGroupIndex) {
      return { ...group, items: group.items.filter(item => item.id !== activeId) };
    }
    if (idx === targetGroupIndex) {
      const nextItems = [...group.items];
      nextItems.splice(insertAt, 0, movedItem);
      return { ...group, items: nextItems };
    }
    return group;
  });
}

/**
 * 对比起手快照与最终 draftGroups，生成单次持久化提交计划。
 */
export function planDraftCommit(initialGroups = [], draftGroups = [], activeId) {
  if (!Array.isArray(initialGroups) || !Array.isArray(draftGroups) || !activeId) return { kind: 'none' };
  const initialGroup = initialGroups.find(group => (group.items ?? []).some(item => item?.id === activeId));
  const draftGroup = draftGroups.find(group => (group.items ?? []).some(item => item?.id === activeId));
  if (!initialGroup || !draftGroup) return { kind: 'none' };
  const initialIds = initialGroups.flatMap(group => (group.items ?? []).map(item => item.id).filter(Boolean));
  const draftIds = draftGroups.flatMap(group => (group.items ?? []).map(item => item.id).filter(Boolean));
  if (initialGroup.id !== draftGroup.id) {
    return {
      kind: 'cross',
      plan: { id: activeId, category: categoryValueOfGroup(draftGroup), ids: draftIds },
    };
  }
  const changed = initialIds.length === draftIds.length && initialIds.some((id, idx) => id !== draftIds[idx]);
  if (changed) {
    return { kind: 'same', ids: (draftGroup.items ?? []).map(item => item.id).filter(Boolean) };
  }
  return { kind: 'none' };
}
