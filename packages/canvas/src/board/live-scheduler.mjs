import { liveFrames, nextOverviewState } from './live-budget.mjs';

const settleMs = 140;
const overviewMs = 1200;
const keepMs = 30_000;
const keepLimit = 6;

// 每个场景独立维护。只记页面身份和使用顺序，不读取网页输入。
export function createLiveScheduler() {
  let camera, direction, selected, settledAt = 0, overviewUntil = 0, sequence = 0, overview;
  let mounted = new Map(), prefetched;

  return function schedule({ boards, sources, full, local, view, selection, drafts, budget }, now) {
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
    return { displays, wake };
  };
}
