import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  LUCIDE_ICON_NAMES,
  LUCIDE_ICON_NAME_SET,
  createSpatialGridIndex,
  iconNames,
  queryAabb,
  querySegmentCorridor,
  removeSpatialItem,
  updateSpatialItem,
} from '@miyoo/schema/layout';
import * as spatialSubpath from '@miyoo/schema/spatial-index';

function segmentHitsInflatedBoxRef(p1, p2, item, pad) {
  const minX = item.x - pad;
  const maxX = item.x + item.w + pad;
  const minY = item.y - pad;
  const maxY = item.y + item.h + pad;
  let enter = 0;
  let exit = 1;
  for (const [a, b, low, high] of [[p1.x, p2.x, minX, maxX], [p1.y, p2.y, minY, maxY]]) {
    const d = b - a;
    if (Math.abs(d) < 1e-9) {
      if (a < low || a > high) return false;
      continue;
    }
    const t1 = (low - a) / d;
    const t2 = (high - a) / d;
    enter = Math.max(enter, Math.min(t1, t2));
    exit = Math.min(exit, Math.max(t1, t2));
  }
  return enter <= exit + 1e-9;
}

describe('千板 2D 空间网格索引与布局图标白名单', () => {
  test('[业务] layout：导出精选 iconNames 与全量 LUCIDE_ICON_NAMES 白名单且子路径一致', () => {
    assert.ok(Array.isArray(iconNames) && iconNames.length > 50);
    assert.ok(Array.isArray(LUCIDE_ICON_NAMES) && LUCIDE_ICON_NAMES.length > 1000);
    assert.equal(Object.isFrozen(LUCIDE_ICON_NAMES), true);
    assert.equal(LUCIDE_ICON_NAME_SET.size, LUCIDE_ICON_NAMES.length);
    for (const name of iconNames) {
      assert.equal(LUCIDE_ICON_NAME_SET.has(name), true, name);
    }
    assert.equal(spatialSubpath.createSpatialGridIndex, createSpatialGridIndex);
  });

  test('[业务] spatial-index：千板网格 queryAabb 支持多种矩形格式、padding 与排除集', () => {
    const boards = [];
    for (let i = 0; i < 1000; i++) {
      const col = i % 40;
      const row = Math.floor(i / 40);
      boards.push({
        id: `b-${i}`,
        x: col * 560,
        y: row * 1040,
        w: 390,
        h: 844,
      });
    }
    const index = createSpatialGridIndex(boards, { cellSize: 512 });
    assert.equal(index.size, 1000);

    // 精确落入第 2 行第 3 列邻域
    const rect = { x: 3 * 560 - 20, y: 2 * 1040 - 20, w: 620, h: 900 };
    const actual = queryAabb(index, rect).map(b => b.id);
    const expected = boards
      .filter(b => b.x <= rect.x + rect.w && b.x + b.w >= rect.x && b.y <= rect.y + rect.h && b.y + b.h >= rect.y)
      .map(b => b.id);
    assert.deepEqual(actual, expected);

    // 支持 { left, top, right, bottom } 与 excludeIds
    const boxHits = queryAabb(
      index,
      { left: rect.x, top: rect.y, right: rect.x + rect.w, bottom: rect.y + rect.h },
      { excludeIds: new Set([expected[0]]) },
    ).map(b => b.id);
    assert.deepEqual(boxHits, expected.slice(1));
  });

  test('[业务] spatial-index：querySegmentCorridor 横纵与跨千板长对角线结果与暴力扫描完全一致', () => {
    const boards = [];
    for (let i = 0; i < 600; i++) {
      const col = i % 30;
      const row = Math.floor(i / 30);
      boards.push({
        id: `board-${i}`,
        x: col * 520 + (row % 2) * 80,
        y: row * 980,
        w: 390,
        h: 844,
      });
    }
    const index = createSpatialGridIndex(boards, { cellSize: 400 });

    const queries = [
      [{ x: 100, y: 420 }, { x: 9600, y: 420 }, 10], // 长水平走廊
      [{ x: 1620, y: 50 }, { x: 1620, y: 15000 }, 24], // 长垂直走廊
      [{ x: 0, y: 0 }, { x: 14500, y: 18500 }, 34], // 跨整个画布的长对角斜线
      [{ x: 14000, y: 200 }, { x: 300, y: 16000 }, 16], // 反向斜线
    ];

    for (const [p1, p2, pad] of queries) {
      const actual = querySegmentCorridor(index, p1, p2, pad).map(b => b.id);
      const expected = boards.filter(b => segmentHitsInflatedBoxRef(p1, p2, b, pad)).map(b => b.id);
      assert.deepEqual(actual, expected);
    }
  });

  test('[业务] spatial-index：updateSpatialItem 增量拖动迁移与 removeSpatialItem 清理旧网格桶', () => {
    const index = createSpatialGridIndex([
      { id: 'b1', x: 0, y: 0, w: 390, h: 844 },
      { id: 'b2', x: 600, y: 0, w: 390, h: 844 },
    ], { cellSize: 256 });

    assert.deepEqual(queryAabb(index, { x: 10, y: 10, w: 50, h: 50 }).map(b => b.id), ['b1']);

    // 将 b1 拖动到远端世界坐标 (5000, 4000)，原位置不得残留幽灵命中
    updateSpatialItem(index, { id: 'b1', x: 5000, y: 4000, w: 390, h: 844 });
    assert.deepEqual(queryAabb(index, { x: 10, y: 10, w: 50, h: 50 }), []);
    assert.deepEqual(queryAabb(index, { x: 5100, y: 4100, w: 50, h: 50 }).map(b => b.id), ['b1']);

    assert.equal(removeSpatialItem(index, 'b1'), true);
    assert.equal(removeSpatialItem(index, 'b1'), false);
    assert.equal(index.size, 1);
    assert.deepEqual(queryAabb(index, { x: 5100, y: 4100, w: 50, h: 50 }), []);
  });
});
