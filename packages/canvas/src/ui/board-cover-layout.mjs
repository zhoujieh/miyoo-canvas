// @ts-check

/**
 * @typedef {{ id: string, x: number, y: number, w: number, h: number, rx: number, kind: 'placeholder' | 'desktop' | 'mobile' | 'tablet', dashed: boolean }} BoardCoverFrame
 * @typedef {{ id: string, d: string }} BoardCoverConnector
 * @typedef {{ count: number, loaded: boolean, frames: BoardCoverFrame[], connectors: BoardCoverConnector[] }} BoardCoverLayout
 */

/**
 * Compute staggered wireframe device frames and flow connectors for the SVG board cover.
 * Uses a 320x180 (16:9) viewBox so proportions stay crisp across responsive card widths.
 * @param {number} [boardCount]
 * @param {boolean} [loaded]
 * @returns {BoardCoverLayout}
 */
export function buildBoardCoverLayout(boardCount = 0, loaded = false) {
  const count = Math.max(0, Number.isFinite(Number(boardCount)) ? Math.floor(Number(boardCount)) : 0);
  if (count === 0) {
    return {
      count: 0,
      loaded: Boolean(loaded),
      frames: [
        { id: 'empty', x: 108, y: 42, w: 104, h: 96, rx: 8, kind: 'placeholder', dashed: true },
      ],
      connectors: [],
    };
  }
  if (count === 1) {
    return {
      count: 1,
      loaded: Boolean(loaded),
      frames: [
        { id: 'primary', x: 86, y: 28, w: 148, h: 124, rx: 8, kind: 'desktop', dashed: false },
      ],
      connectors: [],
    };
  }
  if (count === 2) {
    return {
      count: 2,
      loaded: Boolean(loaded),
      frames: [
        { id: 'primary', x: 46, y: 26, w: 142, h: 112, rx: 8, kind: 'desktop', dashed: false },
        { id: 'secondary', x: 198, y: 44, w: 76, h: 112, rx: 10, kind: 'mobile', dashed: false },
      ],
      connectors: [
        { id: 'c1', d: 'M 188 82 C 193 82, 193 96, 198 96' },
      ],
    };
  }
  return {
    count,
    loaded: Boolean(loaded),
    frames: [
      { id: 'left', x: 26, y: 50, w: 66, h: 102, rx: 10, kind: 'mobile', dashed: false },
      { id: 'center', x: 102, y: 24, w: 130, h: 106, rx: 8, kind: 'desktop', dashed: false },
      { id: 'right', x: 204, y: 66, w: 90, h: 92, rx: 8, kind: 'tablet', dashed: false },
    ],
    connectors: [
      { id: 'c1', d: 'M 92 92 C 97 92, 97 74, 102 74' },
      { id: 'c2', d: 'M 232 94 C 242 94, 242 66, 242 66' },
    ],
  };
}
