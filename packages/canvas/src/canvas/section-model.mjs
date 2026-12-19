export {
  boardsCapturedBySectionRect,
  classifySectionDrawCapture,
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
  planSectionDrawPreview,
  planSectionLayoutNodes,
  rectsIntersect,
  resizeRect,
  resizeSectionRect,
  resolveContainerPlacementBox,
  resolveDrawnSectionFrame,
  resolveGroupParentForBoards,
  sameRect,
  SECTION_BOARD_HEADING,
  SECTION_DEFAULT_HEIGHT,
  SECTION_DEFAULT_RADIUS,
  SECTION_DEFAULT_WIDTH,
  SECTION_GAP,
  SECTION_MAX_RADIUS,
  SECTION_MIN_HEIGHT,
  SECTION_MIN_RADIUS,
  SECTION_MIN_WIDTH,
  SECTION_PADDING,
  SECTION_TOP_INSET,
  sectionContentBounds,
  sectionParentOrigin,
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

/**
 * 收集拖动 Section 时的对齐磁吸参考矩形：
 * 当前视图内其他 Section 外框 + 不属于任何 Section 的自由画板。
 */
export function collectSectionSnapPeers(model, scene, sectionId) {
  const peers = [];
  for (const caption of scene?.captions ?? []) {
    if (caption?.type === 'group' && caption.kind === 'section' && caption.frame && caption.id !== sectionId) {
      peers.push({
        id: caption.id,
        x: caption.frame.x,
        y: caption.frame.y,
        w: caption.frame.w,
        h: caption.frame.h,
      });
    }
  }
  for (const board of scene?.boards ?? []) {
    const owner = model?.sectionOf ? model.sectionOf(board.id) : model?.groupOf?.(board.id);
    if (owner === sectionId) continue;
    if (owner && model?.sections?.has?.(owner)) continue;
    peers.push({ id: board.id, x: board.x, y: board.y, w: board.w, h: board.h });
  }
  return peers;
}
