// @ts-check
import {
  createSpatialGridIndex,
  queryAabb,
  removeSpatialItem,
  updateSpatialItem,
} from '@miyoo/schema/layout';
import { clampValue, roundCoord } from './edge-geometry.mjs';
import {
  buildPairDirections,
  finalizeBucket,
  lookupAnchorFrom,
  markPinnedBucketEntries,
  spreadSideBuckets,
} from './edge-anchor-lead.mjs';
import {
  CORRIDOR_MARGIN,
  createBoardSpatialIndex,
  DEFAULT_CLEARANCE,
  LANE_SPACING,
  TITLE_BAND,
  TOP_CORRIDOR_MARGIN,
} from './orthogonal-astar.mjs';

const CLEARANCE = DEFAULT_CLEARANCE;
const MAX_CACHE_SLOTS = 4;

export function assignChannelLanes(/** @type {any} */ endpoints) {
  const verticalChannels = new Map();
  for (let i = 0; i < endpoints.length; i++) {
    const ep = endpoints[i];
    if (ep.corridor || ep.source === ep.target) continue;
    if ((ep.sourceSide === 'right' && ep.targetSide === 'left') ||
        (ep.sourceSide === 'left' && ep.targetSide === 'right')) {
      const lowX = Math.min(ep.start.x, ep.end.x);
      const highX = Math.max(ep.start.x, ep.end.x);
      if (highX - lowX < 24 || Math.abs(ep.start.y - ep.end.y) < 1) continue;
      const bucketKey = `${Math.round(lowX / 40)}:${Math.round(highX / 40)}`;
      let list = verticalChannels.get(bucketKey);
      if (!list) { list = []; verticalChannels.set(bucketKey, list); }
      list.push(ep);
    }
  }
  for (const group of verticalChannels.values()) {
    if (group.length <= 1) continue;
    group.sort((/** @type {any} */ a, /** @type {any} */ b) => (a.start.y - b.start.y) || (a.end.y - b.end.y));
    const lowX = Math.max(...group.map((/** @type {any} */ ep) => Math.min(ep.start.x, ep.end.x))) + 18;
    const highX = Math.min(...group.map((/** @type {any} */ ep) => Math.max(ep.start.x, ep.end.x))) - 18;
    const avail = Math.max(0, highX - lowX);
    const step = Math.min(LANE_SPACING, avail / Math.max(1, group.length));
    const center = (lowX + highX) / 2;
    const total = step * (group.length - 1);
    group.forEach((/** @type {any} */ ep, /** @type {any} */ i) => {
      ep.midX = roundCoord(clampValue(center - total / 2 + i * step, lowX, highX));
    });
  }

  for (const dir of ['top', 'bottom']) {
    const group = endpoints.filter((/** @type {any} */ ep) => ep.corridor === dir);
    if (group.length <= 1) continue;
    group.sort((/** @type {any} */ a, /** @type {any} */ b) => {
      const spanA = Math.abs((Number.isFinite(a.corridorX2) ? a.corridorX2 : a.end.x) - (Number.isFinite(a.corridorX1) ? a.corridorX1 : a.start.x));
      const spanB = Math.abs((Number.isFinite(b.corridorX2) ? b.corridorX2 : b.end.x) - (Number.isFinite(b.corridorX1) ? b.corridorX1 : b.start.x));
      return spanA - spanB;
    });
    /** @type {Array<Array<{ minX: number, maxX: number }>>} */
    const lanes = [];
    for (const ep of group) {
      const xA = Number.isFinite(ep.corridorX1) ? ep.corridorX1 : ep.start.x;
      const xB = Number.isFinite(ep.corridorX2) ? ep.corridorX2 : ep.end.x;
      const minX = Math.min(xA, xB) - 12;
      const maxX = Math.max(xA, xB) + 12;
      let laneIndex = 0;
      while (laneIndex < lanes.length) {
        if (!lanes[laneIndex].some((/** @type {any} */ span) => minX < span.maxX && maxX > span.minX)) break;
        laneIndex += 1;
      }
      lanes[laneIndex] ??= [];
      lanes[laneIndex].push({ minX, maxX });
      const base = Number.isFinite(ep.corridorBaseY)
        ? ep.corridorBaseY
        : (Number.isFinite(ep.corridorY)
            ? ep.corridorY
            : (dir === 'top'
                ? Math.min(ep.source.y - TITLE_BAND, ep.target.y - TITLE_BAND) - TOP_CORRIDOR_MARGIN
                : Math.max(ep.source.y + ep.source.h, ep.target.y + ep.target.h) + CORRIDOR_MARGIN));
      ep.corridorBaseY = base;
      ep.corridorY = roundCoord(dir === 'top' ? base - laneIndex * LANE_SPACING : base + laneIndex * LANE_SPACING);
    }
  }

  for (const dir of ['left', 'right']) {
    const group = endpoints.filter((/** @type {any} */ ep) => ep.corridor === dir);
    if (group.length <= 1) continue;
    group.sort((/** @type {any} */ a, /** @type {any} */ b) => Math.abs(a.end.y - a.start.y) - Math.abs(b.end.y - b.start.y));
    /** @type {Array<Array<{ minY: number, maxY: number }>>} */
    const lanes = [];
    for (const ep of group) {
      const minY = Math.min(ep.start.y, ep.end.y) - 12;
      const maxY = Math.max(ep.start.y, ep.end.y) + 12;
      let laneIndex = 0;
      while (laneIndex < lanes.length) {
        if (!lanes[laneIndex].some((/** @type {any} */ span) => minY < span.maxY && maxY > span.minY)) break;
        laneIndex += 1;
      }
      lanes[laneIndex] ??= [];
      lanes[laneIndex].push({ minY, maxY });
      const base = Number.isFinite(ep.corridorBaseX)
        ? ep.corridorBaseX
        : (Number.isFinite(ep.corridorX)
            ? ep.corridorX
            : (dir === 'left'
                ? Math.min(ep.source.x, ep.target.x) - CORRIDOR_MARGIN
                : Math.max(ep.source.x + ep.source.w, ep.target.x + ep.target.w) + CORRIDOR_MARGIN));
      ep.corridorBaseX = base;
      ep.corridorX = roundCoord(dir === 'left' ? base - laneIndex * LANE_SPACING : base + laneIndex * LANE_SPACING);
    }
  }

  const interGroup = endpoints.filter((/** @type {any} */ ep) => ep.corridor === 'inter' && Number.isFinite(ep.corridorBaseY ?? ep.corridorY));
  if (interGroup.length > 1) {
    /** @type {Map<number, any[]>} */
    const rowBuckets = new Map();
    for (const ep of interGroup) {
      const base = Number.isFinite(ep.corridorBaseY) ? ep.corridorBaseY : ep.corridorY;
      ep.corridorBaseY = base;
      const key = Math.round(base / 60);
      let list = rowBuckets.get(key);
      if (!list) { list = []; rowBuckets.set(key, list); }
      list.push(ep);
    }
    for (const group of rowBuckets.values()) {
      if (group.length <= 1) continue;
      group.sort((/** @type {any} */ a, /** @type {any} */ b) => {
        const spanA = Math.abs((Number.isFinite(a.corridorX2) ? a.corridorX2 : a.end.x) - (Number.isFinite(a.corridorX1) ? a.corridorX1 : a.start.x));
        const spanB = Math.abs((Number.isFinite(b.corridorX2) ? b.corridorX2 : b.end.x) - (Number.isFinite(b.corridorX1) ? b.corridorX1 : b.start.x));
        return spanA - spanB;
      });
      /** @type {Array<Array<{ minX: number, maxX: number }>>} */
      const lanes = [];
      for (const ep of group) {
        const xA = Number.isFinite(ep.corridorX1) ? ep.corridorX1 : ep.start.x;
        const xB = Number.isFinite(ep.corridorX2) ? ep.corridorX2 : ep.end.x;
        const minX = Math.min(xA, xB) - 12;
        const maxX = Math.max(xA, xB) + 12;
        let laneIndex = 0;
        while (laneIndex < lanes.length) {
          if (!lanes[laneIndex].some((/** @type {any} */ span) => minX < span.maxX && maxX > span.minX)) break;
          laneIndex += 1;
        }
        lanes[laneIndex] ??= [];
        lanes[laneIndex].push({ minX, maxX });
        const offsetIdx = laneIndex === 0 ? 0 : (laneIndex % 2 === 1 ? Math.ceil(laneIndex / 2) : -laneIndex / 2);
        ep.corridorY = roundCoord(ep.corridorBaseY + offsetIdx * LANE_SPACING);
      }
    }
  }
}

function edgeCorridorBounds(/** @type {any} */ ep) {
  let minX = Math.min(ep.source.x, ep.target.x, ep.start.x, ep.end.x);
  let maxX = Math.max(ep.source.x + ep.source.w, ep.target.x + ep.target.w, ep.start.x, ep.end.x);
  let minY = Math.min(ep.source.y - TITLE_BAND, ep.target.y - TITLE_BAND, ep.start.y, ep.end.y);
  let maxY = Math.max(ep.source.y + ep.source.h, ep.target.y + ep.target.h, ep.start.y, ep.end.y);
  const poly = ep.route?.polyline;
  if (poly) {
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i];
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
  }
  return {
    id: ep.index,
    minX: minX - CLEARANCE,
    minY: minY - CLEARANCE,
    maxX: maxX + CLEARANCE,
    maxY: maxY + CLEARANCE,
  };
}

function edgeIntersectsRect(/** @type {any} */ ep, /** @type {any} */ rect, /** @type {any} */ pad) {
  const minX = rect.minX - pad;
  const minY = rect.minY - pad;
  const maxX = rect.maxX + pad;
  const maxY = rect.maxY + pad;
  const poly = ep.route?.polyline;
  if (!poly || poly.length < 2) return true;
  for (let i = 0; i < poly.length - 1; i++) {
    const a = poly[i];
    const b = poly[i + 1];
    const sMinX = a.x < b.x ? a.x : b.x;
    const sMaxX = a.x > b.x ? a.x : b.x;
    const sMinY = a.y < b.y ? a.y : b.y;
    const sMaxY = a.y > b.y ? a.y : b.y;
    if (sMaxX >= minX && sMinX <= maxX && sMaxY >= minY && sMinY <= maxY) return true;
  }
  return false;
}

function anchorSignature(/** @type {any} */ lookupAnchor, /** @type {any} */ edgeId) {
  const a = lookupAnchor(edgeId);
  if (!a || a.status !== 'resolved' || !a.rect || !a.viewport) return '';
  return `${a.rect.x},${a.rect.y},${a.rect.w},${a.rect.h}/${a.viewport.w},${a.viewport.h}`;
}

export function edgesSignature(/** @type {any} */ edges, /** @type {any} */ resolvedAnchors, /** @type {any} */ lookupAnchor) {
  const parts = new Array(edges.length);
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    const ap = e.anchor?.point ? `${e.anchor.point.x ?? ''},${e.anchor.point.y ?? ''}` : '';
    const as = e.anchor?.side ?? '';
    const resolved = resolvedAnchors ? anchorSignature(lookupAnchor, e.id) : '';
    parts[i] = `${e.id ?? ''}|${e.from}|${e.to}|${as}|${ap}|${resolved}`;
  }
  return parts.join(';');
}

function createBoardSnaps(/** @type {any} */ boards) {
  const snaps = new Map();
  for (let i = 0; i < boards.length; i++) {
    const b = boards[i];
    snaps.set(b.id, { x: b.x, y: b.y, w: b.w, h: b.h });
  }
  return snaps;
}

function createRoutingCacheState(/** @type {any} */ boards, /** @type {any} */ edges, /** @type {any} */ sig, /** @type {any} */ buildPairDirections) {
  const indexSnaps = createBoardSnaps(boards);
  const boardIndex = createBoardSpatialIndex(boards);
  const byId = new Map();
  for (let i = 0; i < boards.length; i++) {
    byId.set(boards[i].id, boards[i]);
  }
  const incident = new Map();
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    let sList = incident.get(e.from);
    if (!sList) { sList = []; incident.set(e.from, sList); }
    sList.push(i);
    if (e.to !== e.from) {
      let tList = incident.get(e.to);
      if (!tList) { tList = []; incident.set(e.to, tList); }
      tList.push(i);
    }
  }
  return {
    sig,
    boardCount: boards.length,
    indexSnaps,
    boardIndex,
    byId,
    incident,
    pairDirections: buildPairDirections(edges),
    staticMode: null,
    previewMode: null,
  };
}

function diffBoardSnaps(/** @type {any} */ boardSnaps, /** @type {any} */ boardCount, /** @type {any} */ boards) {
  if (boards.length !== boardCount) return null;
  const moved = [];
  for (let i = 0; i < boards.length; i++) {
    const b = boards[i];
    const snap = boardSnaps.get(b.id);
    if (!snap) return null;
    if (snap.x !== b.x || snap.y !== b.y || snap.w !== b.w || snap.h !== b.h) {
      moved.push({
        board: b,
        oldRect: { minX: snap.x, minY: snap.y - TITLE_BAND, maxX: snap.x + snap.w, maxY: snap.y + snap.h },
        newRect: { minX: b.x, minY: b.y - TITLE_BAND, maxX: b.x + b.w, maxY: b.y + b.h },
      });
      snap.x = b.x;
      snap.y = b.y;
      snap.w = b.w;
      snap.h = b.h;
    }
  }
  return moved;
}

const routingCache = new Map();

function getCacheSlot(/** @type {any} */ edges, /** @type {any} */ sig) {
  const key = `${edges.length}:${sig.length}`;
  const slot = routingCache.get(key);
  if (slot && slot.sig === sig) {
    routingCache.delete(key);
    routingCache.set(key, slot);
    return slot;
  }
  return null;
}

function storeCacheSlot(/** @type {any} */ edges, /** @type {any} */ sig, /** @type {any} */ slot) {
  const key = `${edges.length}:${sig.length}`;
  routingCache.set(key, slot);
  while (routingCache.size > MAX_CACHE_SLOTS) {
    routingCache.delete(routingCache.keys().next().value);
  }
}

function countIncidentBucketSize(/** @type {{ key: string, bucketMap: any, cache: any, updatedEps: any, siblingClones: any, modeState: any }} */ { key, bucketMap, cache, updatedEps, siblingClones, modeState }) {
  const existing = bucketMap.get(key);
  if (existing) return existing.length;
  const sep = key.lastIndexOf(':');
  const boardId = key.slice(0, sep);
  const side = key.slice(sep + 1);
  const inc = cache.incident.get(boardId);
  if (!inc) return 0;
  let count = 0;
  for (let i = 0; i < inc.length; i++) {
    const idx = inc[i];
    const ep = updatedEps.get(idx) ?? siblingClones.get(idx) ?? modeState.results[idx];
    if (!ep) continue;
    if (ep.source.id === boardId && ep.sourceSide === side) count += 1;
    if (ep.target.id === boardId && ep.targetSide === side) count += 1;
  }
  return count;
}

export function routeAllEdgesCached(/** @type {any} */ boards, /** @type {any} */ edges, /** @type {any} */ resolvedAnchors, /** @type {any} */ moving, /** @type {any} */ helpers) {
  const {
    lookupAnchorFrom: lookupFn = lookupAnchorFrom,
    buildPairDirections: pairDirsFn = buildPairDirections,
    computeEndpointItem,
    finalizeBucket: finalizeFn = finalizeBucket,
    rebuildAnchorLead,
    previewEdge,
    routeEdgeWithContext,
  } = helpers;

  const buildFullPass = (/** @type {any} */ cache) => {
    const ctx = { boards, byId: cache.byId, index: cache.boardIndex };
    const pairCorridorUsed = new Map();
    const endpoints = edges.map((/** @type {any} */ edge, /** @type {any} */ idx) => computeEndpointItem(
      edge, idx, cache.byId.get(edge.from), cache.byId.get(edge.to),
      ctx, resolvedAnchors, { alignParallel: !moving, pairDirections: cache.pairDirections, pairCorridorUsed },
    ));
    spreadSideBuckets(endpoints, rebuildAnchorLead);
    assignChannelLanes(endpoints);
    const results = endpoints.map((/** @type {any} */ ep) => ({
      ...ep,
      route: moving
        ? previewEdge({ ...ep, from: ep.edge.from, to: ep.edge.to })
        : routeEdgeWithContext({
            from: ep.edge.from, to: ep.edge.to, start: ep.start, end: ep.end,
            back: ep.back, sourceSide: ep.sourceSide, targetSide: ep.targetSide,
            corridor: ep.corridor, corridorY: ep.corridorY, corridorX: ep.corridorX,
            corridorX1: ep.corridorX1, corridorX2: ep.corridorX2,
            midX: ep.midX, midY: ep.midY, routePattern: ep.routePattern,
          }, ctx),
    }));
    const bboxIndex = createSpatialGridIndex(
      results.map(edgeCorridorBounds),
      { cellSize: 512, getBounds: (/** @type {any} */ b) => b },
    );
    return {
      boardSnaps: createBoardSnaps(boards),
      results,
      bboxIndex,
      output: results.slice(),
    };
  };

  const updateDirtyEdges = (/** @type {any} */ cache, /** @type {any} */ modeState, /** @type {any} */ moved) => {
    const ctx = { boards, byId: cache.byId, index: cache.boardIndex };
    const dirty = new Set();
    const hitPad = CLEARANCE + CORRIDOR_MARGIN;
    for (let i = 0; i < moved.length; i++) {
      const m = moved[i];
      const inc = cache.incident.get(m.board.id);
      if (inc) {
        for (let j = 0; j < inc.length; j++) dirty.add(inc[j]);
      }
      const oldHits = queryAabb(modeState.bboxIndex, m.oldRect, { padding: hitPad });
      for (let j = 0; j < oldHits.length; j++) {
        const id = oldHits[j].id;
        if (!dirty.has(id) && edgeIntersectsRect(modeState.results[id], m.oldRect, hitPad)) {
          dirty.add(id);
        }
      }
      const newHits = queryAabb(modeState.bboxIndex, m.newRect, { padding: hitPad });
      for (let j = 0; j < newHits.length; j++) {
        const id = newHits[j].id;
        if (!dirty.has(id) && edgeIntersectsRect(modeState.results[id], m.newRect, hitPad)) {
          dirty.add(id);
        }
      }
    }
    if (!dirty.size) return modeState.output;

    if (dirty.size > Math.max(24, edges.length * 0.45)) {
      const rebuilt = buildFullPass(cache);
      modeState.boardSnaps = rebuilt.boardSnaps;
      modeState.results = rebuilt.results;
      modeState.bboxIndex = rebuilt.bboxIndex;
      modeState.output = rebuilt.output;
      return modeState.output;
    }

    const pairCorridorUsed = new Map();
    const updatedEps = new Map();
    const touchedBuckets = new Set();
    const touchedBoards = new Set();

    for (const idx of dirty) {
      const edge = edges[idx];
      const prevEp = modeState.results[idx];
      if (prevEp) {
        touchedBuckets.add(`${prevEp.source.id}:${prevEp.sourceSide}`);
        touchedBuckets.add(`${prevEp.target.id}:${prevEp.targetSide}`);
        touchedBoards.add(prevEp.source.id);
        touchedBoards.add(prevEp.target.id);
      }
      const ep = computeEndpointItem(
        edge, idx, cache.byId.get(edge.from), cache.byId.get(edge.to),
        ctx, resolvedAnchors, { alignParallel: !moving, pairDirections: cache.pairDirections, pairCorridorUsed },
      );
      updatedEps.set(idx, ep);
      touchedBuckets.add(`${ep.source.id}:${ep.sourceSide}`);
      touchedBuckets.add(`${ep.target.id}:${ep.targetSide}`);
      touchedBoards.add(ep.source.id);
      touchedBoards.add(ep.target.id);
    }

    const siblingClones = new Map();
    for (const boardId of touchedBoards) {
      const inc = cache.incident.get(boardId);
      if (!inc) continue;
      for (let j = 0; j < inc.length; j++) {
        const idx = inc[j];
        if (updatedEps.has(idx) || siblingClones.has(idx)) continue;
        const oldEp = modeState.results[idx];
        if (!oldEp) continue;
        const sharesBucket = touchedBuckets.has(`${oldEp.source.id}:${oldEp.sourceSide}`)
          || touchedBuckets.has(`${oldEp.target.id}:${oldEp.targetSide}`);
        if (!sharesBucket) continue;
        siblingClones.set(idx, {
          ...oldEp,
          source: cache.byId.get(oldEp.edge.from) ?? oldEp.source,
          target: cache.byId.get(oldEp.edge.to) ?? oldEp.target,
          start: { x: oldEp.start.x, y: oldEp.start.y },
          end: { x: oldEp.end.x, y: oldEp.end.y },
        });
      }
    }

    const bucketMap = new Map();
    const pushToBucket = (/** @type {any} */ board, /** @type {any} */ side, /** @type {any} */ item, /** @type {any} */ isSource) => {
      const key = `${board.id}:${side}`;
      if (!touchedBuckets.has(key)) return;
      let list = bucketMap.get(key);
      if (!list) { list = []; bucketMap.set(key, list); }
      const verticalEdge = side === 'left' || side === 'right';
      const pt = isSource ? item.start : item.end;
      const otherPt = isSource ? item.end : item.start;
      const raw = verticalEdge ? pt.y : pt.x;
      const hasCustomAnchor = (isSource || item.alignedParallel) && (Boolean(item.elemRect) || Boolean(item.edge.anchor?.point));
      list.push({
        id: `${item.edge.id ?? item.index}:${isSource ? 's' : 't'}`,
        item,
        isSource,
        verticalEdge,
        board,
        desired: hasCustomAnchor ? raw : raw + item.biBias,
        sortKey: verticalEdge ? otherPt.y : otherPt.x,
        assigned: raw,
      });
    };
    for (const ep of updatedEps.values()) {
      pushToBucket(ep.source, ep.sourceSide, ep, true);
      pushToBucket(ep.target, ep.targetSide, ep, false);
    }
    for (const ep of siblingClones.values()) {
      pushToBucket(ep.source, ep.sourceSide, ep, true);
      pushToBucket(ep.target, ep.targetSide, ep, false);
    }
    markPinnedBucketEntries(bucketMap, (/** @type {string} */ key) => countIncidentBucketSize({ key, bucketMap, cache, updatedEps, siblingClones, modeState }));
    for (const bucket of bucketMap.values()) finalizeFn(bucket);

    const touchedCorridors = new Set();
    for (const ep of updatedEps.values()) {
      if (ep.corridor === 'top' || ep.corridor === 'bottom' || ep.corridor === 'left' || ep.corridor === 'right' || ep.corridor === 'inter') touchedCorridors.add(ep.corridor);
    }
    if (touchedCorridors.size > 0) {
      const corridorGroup = [];
      for (let i = 0; i < edges.length; i++) {
        const ep = updatedEps.get(i) ?? siblingClones.get(i);
        if (ep) { if (touchedCorridors.has(ep.corridor)) corridorGroup.push(ep); continue; }
        const oldEp = modeState.results[i];
        if (!oldEp || !touchedCorridors.has(oldEp.corridor)) continue;
        const clone = { ...oldEp, source: cache.byId.get(oldEp.edge.from) ?? oldEp.source, target: cache.byId.get(oldEp.edge.to) ?? oldEp.target, start: { x: oldEp.start.x, y: oldEp.start.y }, end: { x: oldEp.end.x, y: oldEp.end.y } };
        siblingClones.set(i, clone);
        corridorGroup.push(clone);
      }
      assignChannelLanes(corridorGroup);
    }

    const nextOutput = modeState.results.slice();
    const allChanged = new Map(updatedEps);
    for (const [idx, ep] of siblingClones) {
      const oldEp = modeState.results[idx];
      if (oldEp.start.x !== ep.start.x || oldEp.start.y !== ep.start.y || oldEp.end.x !== ep.end.x || oldEp.end.y !== ep.end.y ||
          oldEp.corridorY !== ep.corridorY || oldEp.corridorX !== ep.corridorX || oldEp.midX !== ep.midX) {
        allChanged.set(idx, ep);
      }
    }
    for (const [idx, ep] of allChanged) {
      rebuildAnchorLead(ep);
      ep.route = moving
        ? previewEdge({ ...ep, from: ep.edge.from, to: ep.edge.to })
        : routeEdgeWithContext({
            from: ep.edge.from, to: ep.edge.to, start: ep.start, end: ep.end,
            back: ep.back, sourceSide: ep.sourceSide, targetSide: ep.targetSide,
            corridor: ep.corridor, corridorY: ep.corridorY, corridorX: ep.corridorX,
            corridorX1: ep.corridorX1, corridorX2: ep.corridorX2,
            midX: ep.midX, midY: ep.midY, routePattern: ep.routePattern,
          }, ctx);
      modeState.results[idx] = ep;
      nextOutput[idx] = ep;
      removeSpatialItem(modeState.bboxIndex, idx);
      updateSpatialItem(modeState.bboxIndex, edgeCorridorBounds(ep));
    }
    modeState.output = nextOutput;
    return nextOutput;
  };

  const sig = edgesSignature(edges, resolvedAnchors, (/** @type {any} */ id) => lookupFn(resolvedAnchors, id));
  let cache = getCacheSlot(edges, sig);
  const modeKey = moving ? 'previewMode' : 'staticMode';

  if (cache) {
    const indexMoved = diffBoardSnaps(cache.indexSnaps, cache.boardCount, boards);
    if (indexMoved !== null) {
      for (let i = 0; i < boards.length; i++) cache.byId.set(boards[i].id, boards[i]);
      for (let i = 0; i < indexMoved.length; i++) updateSpatialItem(cache.boardIndex, indexMoved[i].board);
      const modeState = cache[modeKey];
      if (modeState) {
        const moved = diffBoardSnaps(modeState.boardSnaps, cache.boardCount, boards);
        if (moved !== null) {
          if (moved.length === 0) return modeState.output;
          return updateDirtyEdges(cache, modeState, moved);
        }
      }
      const built = buildFullPass(cache);
      cache[modeKey] = built;
      return built.output;
    }
  }

  cache = createRoutingCacheState(boards, edges, sig, pairDirsFn);
  const built = buildFullPass(cache);
  cache[modeKey] = built;
  storeCacheSlot(edges, sig, cache);
  return built.output;
}
