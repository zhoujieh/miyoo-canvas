const within = (length, start, end) => Math.max(0, Math.min(length, end) - Math.max(0, start));

export function createLiveExperiment(mode, budget) {
  const demoted = new Map();
  const busy = new Map();
  const events = [];
  const gaps = [];
  const observed = new Map();
  let start;
  let previous;
  let nextRestore = Infinity;
  let badSince;
  let peakArea = 0;
  let budgetLimitedFrames = 0;
  return {
    message(id, data) {
      if (data?.miyooReal2 === 'busy' && Number.isFinite(data.at)) {
        busy.set(id, data.at - performance.timeOrigin);
      }
      if (data?.miyooReal2 === 'inspection') observed.set(id, data);
    },
    select(candidates, { s, x, y }, { w, h }, sampled, frameTime, active) {
      const ranked = [];
      const limit = budget ? w * h * .14 : Infinity;
      let area = 0;
      for (const board of candidates) {
        const left = (board.x - x) * s;
        const top = (board.y - y) * s;
        const pixels = within(w, left, left + board.w * s) * within(h, top, top + board.h * s);
        if (area + pixels > limit) continue;
        ranked.push(board);
        area += pixels;
      }
      if (!sampled) return ranked;
      peakArea = Math.max(peakArea, area / (w * h));
      budgetLimitedFrames += Number(ranked.length < candidates.length);
      const now = frameTime;
      start ??= now;
      previous ??= now;
      if (now > previous) gaps.push({ at: now, gap: now - previous });
      previous = now;
      while (gaps.length && gaps[0].at <= now - 1000) gaps.shift();
      const fullWindow = now - start >= 1000;
      const slow = gaps.filter(({ gap }) => gap > 33.5);
      const unhealthy = fullWindow && slow.length > gaps.length - 1 - Math.floor(gaps.length * .95);
      if (unhealthy) badSince ??= slow[0].at;
      else badSince = undefined;
      const visible = ranked.filter(board => active.has(board.id) && !demoted.has(board.id));
      const target = mode === 'c1'
        ? visible.findLast(board => now - (busy.get(board.id) ?? -Infinity) <= 1000)
        : mode === 'c2' && unhealthy ? visible.at(-1) : undefined;
      if (target && now >= (events.findLast(event => event.action === 'unload')?.time ?? -Infinity) + 1000) {
        const signal = mode === 'c1' ? busy.get(target.id) : badSince;
        demoted.set(target.id, now);
        busy.delete(target.id);
        nextRestore = now + 1200;
        events.push({ action: 'unload', id: target.id, time: now, sinceStart: now - start, reaction: Math.max(0, now - signal) });
      } else if (!unhealthy && now >= nextRestore) {
        const restore = ranked.find(board => demoted.has(board.id));
        if (restore) {
          demoted.delete(restore.id);
          events.push({ action: 'restore', id: restore.id, time: now, sinceStart: now - start });
        }
        nextRestore = now + 1200;
      }
      return ranked.filter(board => !demoted.has(board.id));
    },
    stats: () => ({
      events, budgetLimitedFrames, peakArea,
      inspected: observed.size,
      renderEvidence: [...observed.values()].filter(item => !item.password && (item.text > 0 || item.graphics > 0)).length,
    }),
  };
}
