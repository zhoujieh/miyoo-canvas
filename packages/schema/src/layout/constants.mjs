/**
 * 前后端（画布、MCP、服务端）共享布局内核的几何常量与基础矩形工具。
 */

export const OVERVIEW_ID = ':overview';
export const UNGROUPED_ID = ':ungrouped';

export const BOARD_GRID = 4;
export const BOARD_CLEARANCE = 48;
export const BOARD_HEADING_HEIGHT = 44;
export const STANDARD_COL_GAP = 160;
export const STANDARD_ROW_GAP = 120;
export const DEFAULT_FLOW_GAP = 188;
export const DEFAULT_MAX_BOARDS_PER_ROW = 5;

export const SECTION_PADDING = 100;
export const SECTION_GAP = 320;
export const SECTION_BOARD_HEADING = BOARD_HEADING_HEIGHT;
export const SECTION_TOP_INSET = SECTION_PADDING;
export const SECTION_DEFAULT_WIDTH = 480;
export const SECTION_DEFAULT_HEIGHT = 360;
export const SECTION_MIN_WIDTH = 320;
export const SECTION_MIN_HEIGHT = 240;
export const SECTION_DRAW_MIN_WIDTH = 160;
export const SECTION_DRAW_MIN_HEIGHT = 100;
export const SECTION_DEFAULT_RADIUS = 24;
export const SECTION_MIN_RADIUS = 0;
export const SECTION_MAX_RADIUS = 64;

export const CUSTOM_BOARD_MIN_WIDTH = 120;
export const CUSTOM_BOARD_MIN_HEIGHT = 120;
export const CUSTOM_BOARD_MAX_SIZE = 4096;

/**
 * 计算单块画板含上方标题带与可选外扩间距后的外接矩形。
 */
export function boardBounds({ x, y, w, h }, padding = 0, headingHeight = BOARD_HEADING_HEIGHT) {
  return {
    left: x - padding,
    right: x + w + padding,
    top: y - headingHeight - padding,
    bottom: y + h + padding,
  };
}
