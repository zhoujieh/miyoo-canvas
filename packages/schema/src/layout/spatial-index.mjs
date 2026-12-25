/**
 * 千板 2D 均匀空间网格索引内核（零外部依赖，浏览器与 Node 共享）。
 *
 * 支持 AABB 区域查询、折线/线段走廊查询以及单画板拖动 O(1) 增量更新与移除，
 * 用于替换百板/千板下的 O(N^2) 全表扫描（连线路由、碰撞避让、视口裁剪）。
 */

export const DEFAULT_SPATIAL_CELL_SIZE = 512;

const MAX_SMI_COORD = 16383;
const MAX_CELLS_PER_ITEM = 4096;

function packCellKey(cx, cy) {
  if (cx >= -MAX_SMI_COORD && cx <= MAX_SMI_COORD && cy >= -MAX_SMI_COORD && cy <= MAX_SMI_COORD) {
    return ((cx + 16384) << 15) | (cy + 16384);
  }
  return `${cx}:${cy}`;
}

function extractBounds(target, getBounds = null) {
  const raw = typeof getBounds === 'function' ? getBounds(target) : target;
  if (!raw || typeof raw !== 'object') return null;
  if (Number.isFinite(raw.minX) && Number.isFinite(raw.minY) && Number.isFinite(raw.maxX) && Number.isFinite(raw.maxY)) {
    return {
      minX: Math.min(raw.minX, raw.maxX),
      minY: Math.min(raw.minY, raw.maxY),
      maxX: Math.max(raw.minX, raw.maxX),
      maxY: Math.max(raw.minY, raw.maxY),
    };
  }
  if (Number.isFinite(raw.left) && Number.isFinite(raw.top) && Number.isFinite(raw.right) && Number.isFinite(raw.bottom)) {
    return {
      minX: Math.min(raw.left, raw.right),
      minY: Math.min(raw.top, raw.bottom),
      maxX: Math.max(raw.left, raw.right),
      maxY: Math.max(raw.top, raw.bottom),
    };
  }
  const x = Number(raw.x);
  const y = Number(raw.y);
  const w = Number(raw.w ?? raw.width ?? 0);
  const h = Number(raw.h ?? raw.height ?? 0);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
  return {
    minX: w >= 0 ? x : x + w,
    minY: h >= 0 ? y : y + h,
    maxX: w >= 0 ? x + w : x,
    maxY: h >= 0 ? y + h : y,
  };
}

function nextQueryStamp(index) {
  let next = (index._stamp + 1) | 0;
  if (next <= 0 || next >= 0x7ffffffe) {
    next = 1;
    for (const entry of index.entries.values()) {
      entry.seenStamp = 0;
    }
  }
  index._stamp = next;
  return next;
}

function detachEntryFromGrid(index, entry) {
  if (entry.oversized) {
    index.oversized.delete(entry);
    return;
  }
  for (let i = 0; i < entry.cellKeys.length; i++) {
    const key = entry.cellKeys[i];
    const bucket = index.cells.get(key);
    if (!bucket) continue;
    bucket.delete(entry);
    if (bucket.size === 0) index.cells.delete(key);
  }
  entry.cellKeys.length = 0;
}

function attachEntryToGrid(index, entry) {
  const cs = index.cellSize;
  const cMinX = Math.floor(entry.minX / cs);
  const cMaxX = Math.floor(entry.maxX / cs);
  const cMinY = Math.floor(entry.minY / cs);
  const cMaxY = Math.floor(entry.maxY / cs);
  const spanCount = (cMaxX - cMinX + 1) * (cMaxY - cMinY + 1);
  if (!Number.isFinite(spanCount) || spanCount > MAX_CELLS_PER_ITEM) {
    entry.oversized = true;
    index.oversized.add(entry);
    return;
  }
  entry.oversized = false;
  for (let cy = cMinY; cy <= cMaxY; cy++) {
    for (let cx = cMinX; cx <= cMaxX; cx++) {
      const key = packCellKey(cx, cy);
      let bucket = index.cells.get(key);
      if (!bucket) {
        bucket = new Set();
        index.cells.set(key, bucket);
      }
      bucket.add(entry);
      entry.cellKeys.push(key);
    }
  }
}

function normalizeExcludeSet(excludeIds) {
  if (!excludeIds) return null;
  if (excludeIds instanceof Set) return excludeIds.size ? excludeIds : null;
  if (Array.isArray(excludeIds)) return excludeIds.length ? new Set(excludeIds) : null;
  return null;
}

function segmentIntersectsBox(ax, ay, bx, by, minX, minY, maxX, maxY, strict = false) {
  let enter = 0;
  let exit = 1;
  const dx = bx - ax;
  const dy = by - ay;
  const eps = 1e-9;

  if (Math.abs(dx) < eps) {
    if (strict ? (ax <= minX || ax >= maxX) : (ax < minX || ax > maxX)) return false;
  } else {
    const invX = 1 / dx;
    const t1 = (minX - ax) * invX;
    const t2 = (maxX - ax) * invX;
    enter = Math.max(enter, Math.min(t1, t2));
    exit = Math.min(exit, Math.max(t1, t2));
  }

  if (Math.abs(dy) < eps) {
    if (strict ? (ay <= minY || ay >= maxY) : (ay < minY || ay > maxY)) return false;
  } else {
    const invY = 1 / dy;
    const t1 = (minY - ay) * invY;
    const t2 = (maxY - ay) * invY;
    enter = Math.max(enter, Math.min(t1, t2));
    exit = Math.min(exit, Math.max(t1, t2));
  }

  return strict ? enter < exit - 1e-6 : enter <= exit + eps;
}

/**
 * 构建 2D 均匀空间网格索引。
 */
export function createSpatialGridIndex(items = [], { cellSize = DEFAULT_SPATIAL_CELL_SIZE, getBounds = null } = {}) {
  const resolvedCellSize = Number.isFinite(cellSize) && cellSize > 0
    ? Math.max(16, Number(cellSize))
    : DEFAULT_SPATIAL_CELL_SIZE;

  const index = {
    cellSize: resolvedCellSize,
    cells: new Map(),
    entries: new Map(),
    oversized: new Set(),
    getBounds: typeof getBounds === 'function' ? getBounds : null,
    _seq: 0,
    _stamp: 0,
    get size() {
      return this.entries.size;
    },
  };

  if (items) {
    const iterable = items instanceof Map ? items.values() : items;
    for (const item of iterable) {
      updateSpatialItem(index, item);
    }
  }
  return index;
}

/**
 * 增量插入或更新单个空间实体（仅重挂该实体跨越的网格单元，O(1) 均摊）。
 */
export function updateSpatialItem(index, item) {
  if (!index || !item || typeof item !== 'object') return index;
  const id = item.id;
  if (id === undefined || id === null || id === '') return index;
  const bounds = extractBounds(item, index.getBounds);
  if (!bounds) return index;

  const existing = index.entries.get(id);
  if (existing) {
    detachEntryFromGrid(index, existing);
    existing.item = item;
    existing.minX = bounds.minX;
    existing.minY = bounds.minY;
    existing.maxX = bounds.maxX;
    existing.maxY = bounds.maxY;
    attachEntryToGrid(index, existing);
    return index;
  }

  const entry = {
    id,
    item,
    minX: bounds.minX,
    minY: bounds.minY,
    maxX: bounds.maxX,
    maxY: bounds.maxY,
    cellKeys: [],
    oversized: false,
    seq: ++index._seq,
    seenStamp: 0,
  };
  index.entries.set(id, entry);
  attachEntryToGrid(index, entry);
  return index;
}

/**
 * 从空间网格索引中移除指定 ID（或实体对象）的条目，返回是否成功移除。
 */
export function removeSpatialItem(index, idOrItem) {
  if (!index?.entries) return false;
  const id = idOrItem && typeof idOrItem === 'object' ? idOrItem.id : idOrItem;
  const entry = index.entries.get(id);
  if (!entry) return false;
  detachEntryFromGrid(index, entry);
  index.entries.delete(id);
  return true;
}

/**
 * 查询与给定 AABB 矩形相交的所有实体（保持插入顺序确定性返回）。
 */
export function queryAabb(index, rect, options = {}) {
  if (!index?.cells || !rect) return [];
  const bounds = extractBounds(rect);
  if (!bounds) return [];
  const pad = Number.isFinite(options?.padding) ? Number(options.padding) : 0;
  const strict = options?.strict === true;
  const exclude = normalizeExcludeSet(options?.excludeIds);

  const minX = bounds.minX - pad;
  const minY = bounds.minY - pad;
  const maxX = bounds.maxX + pad;
  const maxY = bounds.maxY + pad;
  if (minX > maxX || minY > maxY) return [];

  const cs = index.cellSize;
  const cMinX = Math.floor(minX / cs);
  const cMaxX = Math.floor(maxX / cs);
  const cMinY = Math.floor(minY / cs);
  const cMaxY = Math.floor(maxY / cs);
  const stamp = nextQueryStamp(index);
  const hits = [];

  const tryCollect = entry => {
    if (entry.seenStamp === stamp) return;
    entry.seenStamp = stamp;
    if (exclude && exclude.has(entry.id)) return;
    const matched = strict
      ? (entry.minX < maxX && entry.maxX > minX && entry.minY < maxY && entry.maxY > minY)
      : (entry.minX <= maxX && entry.maxX >= minX && entry.minY <= maxY && entry.maxY >= minY);
    if (matched) hits.push(entry);
  };

  if ((cMaxX - cMinX + 1) * (cMaxY - cMinY + 1) > index.cells.size * 2 && index.entries.size <= 64) {
    for (const entry of index.entries.values()) tryCollect(entry);
  } else {
    for (let cy = cMinY; cy <= cMaxY; cy++) {
      for (let cx = cMinX; cx <= cMaxX; cx++) {
        const bucket = index.cells.get(packCellKey(cx, cy));
        if (!bucket) continue;
        for (const entry of bucket) tryCollect(entry);
      }
    }
    if (index.oversized.size > 0) {
      for (const entry of index.oversized) tryCollect(entry);
    }
  }

  if (hits.length > 1) hits.sort((a, b) => a.seq - b.seq);
  return hits.map(entry => entry.item);
}

/**
 * 查询与线段走廊 `[p1, p2]`（半宽膨胀 `padding`）相交的所有实体。
 * 对斜向长跨距线段采用按网格行精确收窄 X 走廊带扫描，避免遍历整个对角包围盒。
 */
export function querySegmentCorridor(index, p1, p2, padding = 0) {
  if (!index?.cells || !p1 || !p2) return [];
  const ax = Number(p1.x);
  const ay = Number(p1.y);
  const bx = Number(p2.x);
  const by = Number(p2.y);
  if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(bx) || !Number.isFinite(by)) return [];

  const opts = padding && typeof padding === 'object' ? padding : null;
  const pad = Math.max(0, Number.isFinite(opts ? opts.padding : padding) ? Number(opts ? opts.padding : padding) : 0);
  const strict = opts?.strict === true;
  const exclude = normalizeExcludeSet(opts?.excludeIds);

  const minX = Math.min(ax, bx) - pad;
  const maxX = Math.max(ax, bx) + pad;
  const minY = Math.min(ay, by) - pad;
  const maxY = Math.max(ay, by) + pad;

  const cs = index.cellSize;
  const cMinX = Math.floor(minX / cs);
  const cMaxX = Math.floor(maxX / cs);
  const cMinY = Math.floor(minY / cs);
  const cMaxY = Math.floor(maxY / cs);
  const stamp = nextQueryStamp(index);
  const hits = [];

  const tryCollect = entry => {
    if (entry.seenStamp === stamp) return;
    entry.seenStamp = stamp;
    if (exclude && exclude.has(entry.id)) return;
    if (entry.maxX + pad < minX || entry.minX - pad > maxX || entry.maxY + pad < minY || entry.minY - pad > maxY) {
      return;
    }
    if (segmentIntersectsBox(ax, ay, bx, by, entry.minX - pad, entry.minY - pad, entry.maxX + pad, entry.maxY + pad, strict)) {
      hits.push(entry);
    }
  };

  const dy = by - ay;
  const dx = bx - ax;
  const useRowCorridor = Math.abs(dy) > 1e-6 && Math.abs(dx) > 1e-6 && (cMaxX - cMinX + 1) * (cMaxY - cMinY + 1) > 16;

  for (let cy = cMinY; cy <= cMaxY; cy++) {
    let rowMinCx = cMinX;
    let rowMaxCx = cMaxX;
    if (useRowCorridor) {
      const bandTop = cy * cs - pad;
      const bandBottom = (cy + 1) * cs + pad;
      const t1 = Math.max(0, Math.min(1, (bandTop - ay) / dy));
      const t2 = Math.max(0, Math.min(1, (bandBottom - ay) / dy));
      const xAt1 = ax + dx * t1;
      const xAt2 = ax + dx * t2;
      rowMinCx = Math.max(cMinX, Math.floor((Math.min(xAt1, xAt2) - pad) / cs));
      rowMaxCx = Math.min(cMaxX, Math.floor((Math.max(xAt1, xAt2) + pad) / cs));
    }
    for (let cx = rowMinCx; cx <= rowMaxCx; cx++) {
      const bucket = index.cells.get(packCellKey(cx, cy));
      if (!bucket) continue;
      for (const entry of bucket) tryCollect(entry);
    }
  }

  if (index.oversized.size > 0) {
    for (const entry of index.oversized) tryCollect(entry);
  }

  if (hits.length > 1) hits.sort((a, b) => a.seq - b.seq);
  return hits.map(entry => entry.item);
}
