export const BM_PAD = 6;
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
