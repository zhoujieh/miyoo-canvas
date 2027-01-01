// @ts-check
import {
  BOARD_HEADING_HEIGHT,
  computeAutoPosition as sharedComputeAutoPosition,
  devicePresets,
  resolveBoardSize,
  STANDARD_COL_GAP,
  STANDARD_ROW_GAP,
} from '@miyoo/schema/layout';

export const COL_GAP = STANDARD_COL_GAP;
export const ROW_GAP = STANDARD_ROW_GAP;
export const HEADING_HEIGHT = BOARD_HEADING_HEIGHT;
export const DEVICE_PRESETS = devicePresets;

export { resolveBoardSize };

/** @param {Parameters<typeof sharedComputeAutoPosition>[0]} options */
export function computeAutoPosition(options) {
  return sharedComputeAutoPosition({
    colGap: COL_GAP,
    rowGap: ROW_GAP,
    headingHeight: HEADING_HEIGHT,
    ...options,
  });
}
