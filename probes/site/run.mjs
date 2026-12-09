import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

const exec = promisify(execFile);
const cli = process.env.ORCA_CLI_COMMAND || (process.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : 'orca');
const lock = join(tmpdir(), 'miyoo-bench.lock');
const results = join(tmpdir(), 'miyoo-s1d', 'results.jsonl');
const routes = new Set(['base', 'a', 'b', 'bp', 'c', 'hide', 'bc', 'ac', 'pixels', 'recover']);
const variants = new Set(['', 'inspect', 'burst', 'paced']);
const fresh = process.argv.includes('--fresh');
const selected = process.argv.slice(2).filter(arg => arg !== '--fresh');
if (!selected.length) throw new Error('Provide routes. Example: node probes/site/run.mjs --fresh base b a');
for (const spec of selected) {
  const [mode, variant = ''] = spec.split(':');
  if (!routes.has(mode) || !variants.has(variant)) throw new Error('Unknown route: ' + spec);
}

let interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { interrupted = true; });
function check(deadline) {
  if (interrupted) throw new Error('S1d interrupted');
  if (Date.now() >= deadline) throw new Error('S1d exceeded batch time limit');
}

async function orca(...args) {
  const { stdout } = await exec(cli, [...args, '--json'], { timeout: 20000 });
  const receipt = JSON.parse(stdout);
  if (!receipt.ok) throw new Error(JSON.stringify(receipt.error ?? receipt));
  return receipt.result;
}

async function runTab(mode, params, deadline) {
  check(deadline);
  const batch = randomUUID();
  const port = ['b', 'bc'].includes(mode) ? 47743 : 47740;
  const url = new URL('http://canvas.localhost:' + port);
  url.search = new URLSearchParams({ batch, mode, ...params }).toString();
  const { browserPageId } = await orca('tab', 'create', '--url', url.href);
  if (!browserPageId) throw new Error('Tab creation did not return browserPageId');
  try {
    await orca('worktree', 'activate', '--worktree', 'current');
    const shown = await orca('tab', 'show', '--page', browserPageId);
    if (!shown.tab?.active) throw new Error('Orca did not show the benchmark tab');
    await sleep(400);
    console.log(mode, params, batch, browserPageId);
    let started = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      const result = await orca('eval', '--page', browserPageId, '--expect-url', url.href,
        '--expression', 'Boolean(window.S1d && (window.S1d.run(), true))');
      if (result.result === 'true' || result.result === true) {
        started = true;
        break;
      }
      await sleep(500);
    }
    if (!started) throw new Error('Benchmark page did not acknowledge the start');
    let handled = 0;
    for (;;) {
      check(deadline);
      const data = await readFile(results, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
      const matching = data.trim().split('\n').filter(line => line.includes(batch)).map(JSON.parse);
      const completed = matching.find(row => row.type === 'done' || row.type === 'error');
      if (completed?.type === 'error') throw new Error(completed.error);
      if (completed) return matching.filter(row => row.type === 'trial');
      if (matching.slice(handled).some(row => row.type === 'trial' && !row.valid)) {
        await orca('worktree', 'activate', '--worktree', 'current');
        await orca('tab', 'show', '--page', browserPageId);
      }
      handled = matching.length;
      await sleep(350);
    }
  } finally {
    await orca('tab', 'close', '--page', browserPageId);
  }
}

const waitUntil = Date.now() + 40 * 60 * 1000;
for (;;) {
  if (interrupted) throw new Error('S1d interrupted');
  if (Date.now() >= waitUntil) throw new Error('S1d waited 40 minutes for the measurement lock');
  try {
    await mkdir(lock);
    break;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    console.log('Waiting for measurement lock (30 seconds)');
    await sleep(30000);
  }
}
const deadline = Date.now() + 14 * 60 * 1000;
try {
  await writeFile(join(lock, 'owner'), 's1d\n');
  for (const spec of selected) {
    const [mode, variant, cpuArg, repeatsArg] = spec.split(':');
    const cpu = cpuArg || (variant === 'burst' ? '30' : (mode === 'recover' ? '60' : '0,10,30,60'));
    const repeats = Number(repeatsArg || '3');
    const params = { cpu, repeats };
    if (variant === 'inspect') params.inspect = '1';
    if (variant === 'burst') params.burst = '1';
    if (variant === 'paced') params.paced = '1';
    if (!fresh || params.inspect) {
      await runTab(mode, params, deadline);
    } else {
      for (let repeat = 1; repeat <= repeats; repeat++) {
        for (const level of cpu.split(',')) {
          for (let attempt = 1; attempt <= 4; attempt++) {
            const rows = await runTab(mode, { ...params, cpu: level, repeats: 1,
              repeatStart: repeat, attempt }, deadline);
            if (rows.some(row => row.valid)) break;
            await orca('worktree', 'activate', '--worktree', 'current');
          }
        }
      }
    }
    console.log(spec + ' complete');
  }
} finally {
  await rm(lock, { recursive: true });
}
