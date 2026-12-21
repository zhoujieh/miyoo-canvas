import { liveFrames, nextOverviewState } from './live-budget.mjs';

const settleMs = 140;
const overviewMs = 1200;
const keepMs = 30_000;
const keepLimit = 6;
export const MAX_UNBOUND_PER_ORIGIN = 4;

function sourceOrigin(source) {
  if (!source) return null;
  if (typeof source.bridgeOrigin === 'string' && source.bridgeOrigin) return source.bridgeOrigin;
  if (typeof source.url === 'string' && source.url) {
    try { return new URL(source.url).origin; } catch { return null; }
  }
  return null;
}

// 每个场景独立维护。只记页面身份和使用顺序，不读取网页输入。
export function createLiveScheduler({ maxUnboundPerOrigin = MAX_UNBOUND_PER_ORIGIN } = {}) {
  let camera, direction, selected, settledAt = 0, overviewUntil = 0, sequence = 0, overview;
  let mounted = new Map(), prefetched;

  return function schedule({ boards, sources, full, local, view, selection, drafts, budget, settled }, now) {
    const nextOverview = nextOverviewState(overview, view.zoom);
    if (camera && (view.x !== camera.x || view.y !== camera.y || view.zoom !== camera.zoom)) {
      settledAt = now + settleMs;
      direction = view.zoom === camera.zoom ? { x: camera.x - view.x, y: camera.y - view.y } : null;
      if (overview === false && nextOverview) overviewUntil = now + overviewMs;
    }
    overview = nextOverview;
    camera = view;
    const moving = now < settledAt;
    const previous = new Map();
    for (const [id, entry] of mounted) {
      const source = sources.get(id);
      if (!source || source.offline || source.url !== entry.url) continue;
      // 从离开视野这一刻算起，避免长时间静止操作后首次平移就过期。
      if (entry.live) entry.expires = now + keepMs;
      if (selection === id && selected !== selection) entry.used = ++sequence;
      previous.set(id, entry);
    }
    selected = selection;
    const plan = {
      moving, drafts, keepLimit, now, prefetched, overview,
      keep: !overview || now < overviewUntil,
      direction: overview ? null : direction,
    };
    const displays = liveFrames(boards, sources, full, view, selection, budget, previous, local, plan);
    let throttled = false;
    const hasSettledTracker = settled instanceof Set || typeof settled === 'function';
    if (hasSettledTracker && Number.isFinite(maxUnboundPerOrigin) && maxUnboundPerOrigin > 0) {
      const isSettled = id => (typeof settled === 'function' ? Boolean(settled(id)) : settled.has(id));
      const inflightByOrigin = new Map();
      // 已挂载且尚未绑定完成的画板优先占槽，避免正在握手的 iframe 被中途卸载。
      for (const [id, display] of displays) {
        if ((display !== 'live' && display !== 'warm') || !previous.has(id) || isSettled(id)) continue;
        const origin = sourceOrigin(sources.get(id));
        if (!origin) continue;
        inflightByOrigin.set(origin, (inflightByOrigin.get(origin) ?? 0) + 1);
      }
      for (const [id, display] of displays) {
        if ((display !== 'live' && display !== 'warm') || previous.has(id) || isSettled(id)) continue;
        const origin = sourceOrigin(sources.get(id));
        if (!origin) continue;
        const inflight = inflightByOrigin.get(origin) ?? 0;
        if (inflight >= maxUnboundPerOrigin) {
          displays.set(id, 'snapshot');
          throttled = true;
        } else {
          inflightByOrigin.set(origin, inflight + 1);
        }
      }
    }
    mounted = new Map();
    prefetched = undefined;
    let wake = moving ? settledAt : Infinity;
    for (const [id, display] of displays) {
      if (display === 'prefetch') prefetched = id;
      if (display !== 'live' && display !== 'warm') continue;
      const entry = previous.get(id) ?? {
        url: sources.get(id).url, used: id === selected ? ++sequence : 0,
      };
      entry.live = display === 'live';
      if (!entry.live) wake = Math.min(wake, entry.expires, overview ? overviewUntil : Infinity);
      mounted.set(id, entry);
    }
    return { displays, wake, throttled };
  };
}
