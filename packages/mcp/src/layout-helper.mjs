import {
  BOARD_HEADING_HEIGHT,
  computeAutoPosition as sharedComputeAutoPosition,
  computeLayoutAvoidance,
  devicePresets,
  mergeSectionAutoExpand,
  resolveBoardSize,
  STANDARD_COL_GAP,
  STANDARD_ROW_GAP,
} from '@miyoo/schema/layout';

export const COL_GAP = STANDARD_COL_GAP;
export const ROW_GAP = STANDARD_ROW_GAP;
export const HEADING_HEIGHT = BOARD_HEADING_HEIGHT;
export const DEVICE_PRESETS = devicePresets;

export { computeLayoutAvoidance, mergeSectionAutoExpand, resolveBoardSize };

export function computeAutoPosition(options) {
  return sharedComputeAutoPosition({
    colGap: COL_GAP,
    rowGap: ROW_GAP,
    headingHeight: HEADING_HEIGHT,
    ...options,
  });
}
