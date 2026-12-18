export {
  boardsCapturedBySectionRect,
  computeSectionExpandItems,
  computeSectionFrame,
  collectDirectChildren,
  collectSectionBoards,
  createSectionId,
  CUSTOM_BOARD_MAX_SIZE,
  CUSTOM_BOARD_MIN_HEIGHT,
  CUSTOM_BOARD_MIN_WIDTH,
  findContainingSection,
  hasExplicitSectionSize,
  isSectionGroup,
  mergeSectionPreview,
  migrateLegacySections,
  nextSectionTitle,
  nodeRectOf,
  planAutoArrange,
  planSectionLayoutNodes,
  resizeRect,
  resizeSectionRect,
  resolveContainerPlacementBox,
  sameRect,
  SECTION_BOARD_HEADING,
  SECTION_DEFAULT_HEIGHT,
  SECTION_DEFAULT_RADIUS,
  SECTION_DEFAULT_WIDTH,
  SECTION_MAX_RADIUS,
  SECTION_MIN_HEIGHT,
  SECTION_MIN_RADIUS,
  SECTION_MIN_WIDTH,
  SECTION_PADDING,
  SECTION_TOP_INSET,
  sectionContentBounds,
  UNGROUPED_ID,
  unionRects,
} from '@miyoo/schema/layout';

/**
 * 解析 ⌘⇧G / Ctrl+Shift+G 智能成组/解散分组动作：
 * - 单选 Section -> 解散该分组；
 * - 选中 1 个及以上画板（且非单选 Section）-> 打组生成 Section；
 * - 其余情况返回 null。
 */
export function resolveGroupShortcutAction({ selectedList = [], model = null } = {}) {
  if (!model || !Array.isArray(selectedList) || !selectedList.length) return null;
  if (selectedList.length === 1 && model.sections?.has?.(selectedList[0])) {
    return { action: 'dissolve', sectionId: selectedList[0] };
  }
  const boardIds = selectedList.filter(id => model.boards?.has?.(id));
  if (boardIds.length >= 1) {
    return { action: 'group', boardIds };
  }
  return null;
}
