import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const source = join(tmpdir(), 'miyoo-s1d', 'results.jsonl');
const records = (await readFile(source, 'utf8')).trim().split('\n').map(JSON.parse);
const completed = new Set(records.filter(row => row.type === 'done').map(row => row.batch));
const selected = process.argv.slice(2);
const all = records.filter(row => row.type === 'trial' &&
  (selected.length ? selected.includes(row.batch) : completed.has(row.batch)));
// Older records lack the time share of long gaps. Use the S1b limit for them.
// The recovery fixture has two intentionally separated load onsets.
const validTrial = row => row.valid && (row.metrics.secondGapShare !== undefined ||
  row.metrics.oneSecondGaps < (row.mode === 'recover' ? 3 : 2));
const increment = (counts, key) => counts.set(key, (counts.get(key) ?? 0) + 1);
const modes = new Map();
for (const row of all) {
  const mode = row.mode + (row.burst ? ' / 300 ms' : '') + (row.paced ? ' / 600 ms 门控' : '');
  if (!modes.has(mode)) modes.set(mode, new Map());
  const levels = modes.get(mode);
  if (!levels.has(row.cpu)) levels.set(row.cpu, []);
  levels.get(row.cpu).push(row);
}
const routeOrder = ['base', 'a', 'b', 'bp', 'c', 'hide', 'pixels', 'recover', 'bc', 'ac'];
const ordered = [...modes].sort(([a], [b]) => {
  const priority = mode => mode.includes(' / ') ? routeOrder.length : routeOrder.indexOf(mode);
  return priority(a) - priority(b);
});

function spread(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return '—';
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return median.toFixed(1).replace(/\.0$/, '') + ' [' + sorted[0] + '–' + sorted.at(-1) + ']';
}

for (const [mode, levels] of ordered) {
  console.log('### ' + mode + '\n');
  console.log('| CPU | 有效 / 丢弃 | 视口宽 px | P50 ms | P95 ms | P99 ms | 画布长任务 | Orca renderer（测前 → 运行中） | 新 PID（加载时） |');
  console.log('|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const [cpu, rows] of [...levels].sort(([a], [b]) => a - b)) {
    const valid = rows.filter(validTrial);
    const measure = fn => spread(valid.map(fn));
    const delta = row => {
      const previous = new Set(row.processes.before.renderers.map(entry => entry.pid));
      return row.processes.loaded.renderers.filter(entry => !previous.has(entry.pid)).length;
    };
    console.log('| ' + [cpu + '%', valid.length + ' / ' + (rows.length - valid.length),
      [...new Set(valid.map(row => row.view[0]))].join(' / ') || '—',
      ...['p50', 'p95', 'p99'].map(key => measure(row => row.metrics[key])),
      measure(row => row.longTasks?.length),
      measure(row => row.processes.before.renderers.length) + ' → ' +
        measure(row => row.processes.mid.renderers.length), measure(delta)].join(' | ') + ' |');
  }
  console.log();
}

console.log('### 降级、恢复与负载记录\n');
console.log('| 模式 | CPU | 有效次数 | 长任务降级数每次 | 最后一页降级 ms | 降级至确认流畅 ms | 降级后 / 回迁后 P50 / P95 / P99 ms | 测末仍在运行的 iframe 数 |');
console.log('|---|---:|---:|---:|---:|---:|---:|---:|');
for (const [mode, levels] of ordered) {
  for (const [cpu, rows] of levels) {
    const valid = rows.filter(validTrial);
    if (!valid.some(row => row.events.length)) continue;
    console.log('| ' + [mode, cpu + '%', valid.length,
      spread(valid.map(row => row.events.filter(event => event.kind === 'longtask').length)),
      spread(valid.map(row => row.lastDropMs)), spread(valid.map(row => row.quietAfterDropMs)),
      ['p50', 'p95', 'p99'].map(key => spread(valid.map(row => row.post?.[key]))).join(' / '),
      spread(valid.map(row => row.children.end.filter(child => child.runs > 0).length))].join(' | ') + ' |');
  }
}
const external = new Map();
for (const row of all) {
  if (!validTrial(row)) continue;
  for (const kind of new Set(row.processes.mid.busy.map(process => process.kind))) increment(external, kind);
}
console.log('\n有效样本中有进程 ≥20% CPU 的次数（按进程类别）', Object.fromEntries(external));
