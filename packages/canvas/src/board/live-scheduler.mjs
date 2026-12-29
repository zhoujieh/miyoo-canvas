// @ts-check
import { boardSourceSignature, liveFrames, nextOverviewState, nextSnapshotOverviewState } from './live-budget.mjs';
import { hasCachedBoardSnapshot } from './snapshot-cache.mjs';

const settleMs = 140;
export const DEFAULT_KEEP_MS = 600_000;
export const DEFAULT_KEEP_LIMIT = 14;
export const MAX_UNBOUND_PER_ORIGIN = 3;
export const MAX_UNBOUND_TOTAL = 3;
export const PUBLIC_MAX_UNBOUND_TOTAL = 2;

function sourceOrigin(/** @type {any} */ source) {
  if (!source) return null;
  if (typeof source.bridgeOrigin === 'string' && source.bridgeOrigin) return source.bridgeOrigin;
  if (typeof source.url === 'string' && source.url) {
    try { return new URL(source.url).origin; } catch { return null; }
  }
  return null;
}

function buildBoardLookup(/** @type {any} */ boards, /** @type {any} */ allBoards) {
  const map = new Map();
  if (allBoards instanceof Map) {
    for (const [id, board] of allBoards) {
      if (board) map.set(id, board);
    }
  } else if (Array.isArray(allBoards)) {
    for (const board of allBoards) {
      if (board?.id) map.set(board.id, board);
    }
  }
  for (const board of boards ?? []) {
    if (board?.id) map.set(board.id, board);
  }
  return map;
}

// 跨场景共享预算保活池（按 board.id 唯一去重）。只记页面身份、配置签名和使用顺序，不读取网页输入。
export function createLiveScheduler(/** @type {any} */ {
  maxUnboundPerOrigin = MAX_UNBOUND_PER_ORIGIN,
  maxUnboundTotal = Infinity,
  keepMs = DEFAULT_KEEP_MS,
  keepLimit = DEFAULT_KEEP_LIMIT,
} = {}) {
  /** @type {any} */
  let camera;
  /** @type {any} */
  let direction;
  /** @type {any} */
  let selected;
  /** @type {any} */
  let lastSceneId;
  let settledAt = 0;
  let sequence = 0;
  /** @type {any} */
  let overview;
  /** @type {any} */
  let snapshotOverview;
  let mounted = new Map();
  /** @type {any} */
  let prefetched;

  return function schedule(/** @type {any} */ {
    sceneId, boards, allBoards, sources, full, local, view, selection, drafts, budget, settled, snapshotRevision, hasSnapshot, hasGoodSnapshot, hasFreshSnapshot,
  }, /** @type {any} */ now) {
    if (sceneId !== undefined && lastSceneId !== undefined && sceneId !== lastSceneId) {
      // 切换场景时重置单场景相机运动与缩放概览态，避免误把切场景当作高速平移或继承旧场景概览态。
      camera = null;
      direction = null;
      settledAt = 0;
      prefetched = undefined;
      overview = undefined;
      snapshotOverview = undefined;
    }
    if (sceneId !== undefined) lastSceneId = sceneId;

    const nextOverview = nextOverviewState(overview, view.zoom);
    const nextSnapshotOverview = nextSnapshotOverviewState(snapshotOverview, view.zoom);
    if (camera && (view.x !== camera.x || view.y !== camera.y || view.zoom !== camera.zoom)) {
      settledAt = now + settleMs;
      direction = view.zoom === camera.zoom ? { x: camera.x - view.x, y: camera.y - view.y } : null;
    }
    overview = nextOverview;
    snapshotOverview = nextSnapshotOverview;
    camera = view;
    const moving = now < settledAt;
    const boardById = buildBoardLookup(boards, allBoards);
    const inSceneIds = new Set((boards ?? []).map((/** @type {any} */ board) => board.id));
    const readRevision = typeof snapshotRevision === 'function' ? (/** @type {any} */ id) => (snapshotRevision(id) ?? 0) : null;
    const checkHasSnapshot = typeof hasSnapshot === 'function'
      ? (/** @type {any} */ id) => Boolean(hasSnapshot(id))
      : hasSnapshot instanceof Set
        ? (/** @type {any} */ id) => hasSnapshot.has(id)
        : (/** @type {any} */ id) => hasCachedBoardSnapshot(id) || Boolean(boardById.get(id)?.poster);
    const checkHasFreshSnapshot = typeof hasFreshSnapshot === 'function'
      ? (/** @type {any} */ id) => Boolean(hasFreshSnapshot(id))
      : hasFreshSnapshot instanceof Set
        ? (/** @type {any} */ id) => hasFreshSnapshot.has(id)
        : checkHasSnapshot;
    const checkHasGoodSnapshot = typeof hasGoodSnapshot === 'function'
      ? (/** @type {any} */ id) => Boolean(hasGoodSnapshot(id))
      : hasGoodSnapshot instanceof Set
        ? (/** @type {any} */ id) => hasGoodSnapshot.has(id)
        : checkHasFreshSnapshot;
    const hasSettledTracker = settled instanceof Set || typeof settled === 'function';
    const isSettled = hasSettledTracker
      ? (/** @type {any} */ id) => (typeof settled === 'function' ? Boolean(settled(id)) : settled.has(id))
      : null;

    const previous = new Map();
    for (const [id, entry] of mounted) {
      const source = sources.get(id);
      const board = boardById.get(id);
      if (!source || source.offline) continue;
      const sig = boardSourceSignature(source, board);
      if (entry.sourceKey !== sig) continue;
      const inScene = inSceneIds.has(id);
      const rev = readRevision ? readRevision(id) : 0;
      // 后台停泊画板若快照被显式失效（如 Agent 完工/刷新），立刻淘汰以免切回展示过期页面。
      if (!inScene && rev !== entry.snapshotRevision) continue;
      // 从离开视野这一刻算起，避免长时间静止操作后首次平移或切场景就过期。
      if (entry.live) entry.expires = now + keepMs;
      if (inScene && entry.live) entry.snapshotRevision = rev;
      if (selection === id && selected !== selection) entry.used = ++sequence;
      if (board) {
        entry.w = board.w;
        entry.h = board.h;
      }
      previous.set(id, entry);
    }
    selected = selection;
    const plan = {
      moving, drafts, keepLimit, now, prefetched, overview, snapshotOverview,
      hasSnapshot: checkHasSnapshot,
      hasGoodSnapshot: checkHasGoodSnapshot,
      hasFreshSnapshot: checkHasFreshSnapshot,
      isSettled,
      // 缩览仅禁止新挂载未加载画板，池中已 settled 的活页继续作为 warm 静默保活（视觉盖高清快照），不再 1.2s 杀光。
      keep: true,
      keepSnapshotOverview: true,
      keepBackground: true,
      direction: overview ? null : direction,
    };
    const displays = liveFrames(boards, sources, full, view, selection, budget, previous, local, plan);
    let throttled = false;
    const enforceOriginLimit = Number.isFinite(maxUnboundPerOrigin) && maxUnboundPerOrigin > 0;
    const enforceTotalLimit = Number.isFinite(maxUnboundTotal) && maxUnboundTotal > 0;
    if (isSettled && (enforceOriginLimit || enforceTotalLimit)) {
      const inflightByOrigin = new Map();
      let inflightTotal = 0;
      const pendingLive = [];
      // 未就绪并发上限仅由当前激活场景视口内 display === 'live' 且尚未 settled 的画板占用（含 b-- 隔离子域及无 origin 画板）。
      for (const [id, display] of displays) {
        if (display !== 'live' || !inSceneIds.has(id) || isSettled(id)) continue;
        const origin = sourceOrigin(sources.get(id));
        if (!origin && !enforceTotalLimit) continue;
        if (previous.has(id)) {
          inflightTotal += 1;
          if (origin) inflightByOrigin.set(origin, (inflightByOrigin.get(origin) ?? 0) + 1);
        } else {
          pendingLive.push({ id, origin });
        }
      }
      if (pendingLive.length) {
        const focusViewport = local ?? full;
        const centerX = (focusViewport.left + focusViewport.right) / 2;
        const centerY = (focusViewport.top + focusViewport.bottom) / 2;
        const distanceOf = (/** @type {any} */ id) => {
          const board = boardById.get(id);
          if (!board) return Infinity;
          const bx = view.x + (board.x + board.w / 2) * view.zoom;
          const by = view.y + (board.y + board.h / 2) * view.zoom;
          return Math.hypot(bx - centerX, by - centerY);
        };
        const snapshotUrgencyOf = (/** @type {any} */ id) => {
          if (!checkHasSnapshot(id)) return 0;
          if (!checkHasGoodSnapshot(id)) return 1;
          if (!checkHasFreshSnapshot(id)) return 2;
          return 3;
        };
        pendingLive.sort((/** @type {any} */ a, /** @type {any} */ b) =>
          Number(b.id === selection) - Number(a.id === selection)
          || snapshotUrgencyOf(a.id) - snapshotUrgencyOf(b.id)
          || distanceOf(a.id) - distanceOf(b.id),
        );
        for (const { id, origin } of pendingLive) {
          const originInflight = origin ? (inflightByOrigin.get(origin) ?? 0) : 0;
          const overOrigin = enforceOriginLimit && Boolean(origin) && originInflight >= maxUnboundPerOrigin;
          const overTotal = enforceTotalLimit && inflightTotal >= maxUnboundTotal;
          if (overOrigin || overTotal) {
            displays.set(id, 'queued');
            throttled = true;
          } else {
            inflightTotal += 1;
            if (origin) inflightByOrigin.set(origin, originInflight + 1);
          }
        }
      }
    }
    mounted = new Map();
    prefetched = undefined;
    let wake = moving ? settledAt : Infinity;
    for (const [id, display] of displays) {
      if (display === 'prefetch') prefetched = id;
      if (display !== 'live' && display !== 'warm') continue;
      const source = sources.get(id);
      const board = boardById.get(id);
      const rev = readRevision ? readRevision(id) : 0;
      const prevEntry = previous.get(id);
      const entry = prevEntry ?? {
        url: source.url,
        sourceKey: boardSourceSignature(source, board),
        snapshotRevision: rev,
        used: ++sequence,
        w: board?.w ?? 0,
        h: board?.h ?? 0,
      };
      const wasLive = Boolean(prevEntry?.live);
      entry.live = display === 'live';
      if (entry.live) {
        entry.snapshotRevision = rev;
        if (!wasLive) entry.used = ++sequence;
      } else {
        wake = Math.min(wake, entry.expires);
      }
      mounted.set(id, entry);
    }
    return { displays, wake, throttled };
  };
}
