import { spawn } from 'node:child_process';
import { readdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeTempDir } from './cdp.mjs';

const e2eDir = fileURLToPath(new URL('./', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

const NON_STANDALONE = new Set(['cdp.mjs', 'runner.mjs']);
// 体验/动效/帧率性能专项保留文件但不纳入默认功能测试档。
const EXPERIENCE_ONLY = new Set(['icon-motion.mjs', 'live-boards-perf.mjs', 'marker-motion.mjs', 'motion-census.mjs']);

const QUICK_SCRIPTS = [
  ['cross-page-drafts.mjs'],
  ['agent-presence.mjs'],
  ['auto-presence-glow.mjs'],
  ['safe-area-auto-ack.mjs'],
  ['overlays-toggle.mjs'],
  ['onboarding.mjs'],
  ['unified-change-sheet-b2.mjs'],
  ['inline-direct-dispatch.mjs'],
  ['shared-style-edit.mjs'],
  ['board-selection.mjs'],
  ['direct-url-connect.mjs'],
];

const FULL_SCRIPTS = [
  ['edit.mjs'],
  ['bridge.mjs'],
  ['style-handoff.mjs'],
  ['cross-page-drafts.mjs'],
  ['refresh-style-persistence.mjs'],
  ['annotations.mjs'],
  ['overlays-toggle.mjs'],
  ['inspect-bridge.mjs'],
  ['agent-presence.mjs'],
  ['auto-presence-glow.mjs'],
  ['drag-boards.mjs'],
  ['onboarding.mjs'],
  ['multi-preview.mjs'],
  ['link-anchor.mjs'],
  ['device-container.mjs'],
  ['safe-area-auto-ack.mjs'],
  ['safe-area-matrix.mjs'],
  ['app-host.mjs'],
  ['floating-panel-visibility.mjs'],
  ['demo-profile.mjs'],
  ['demo-shop.mjs'],
  ['no-background-reload.mjs'],
  ['duo-status.mjs'],
  ['live-scheduler.mjs'],
  ['nested-loading.mjs'],
  ['proxy-cookies.mjs'],
  ['unified-change-sheet-b2.mjs'],
  ['inline-direct-dispatch.mjs'],
  ['shared-style-edit.mjs'],
  ['board-selection.mjs'],
  ['direct-url-connect.mjs'],
];

function checkNodeVersion() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    throw new Error(`需要 Node >=22.13.0，当前为 ${process.versions.node}`);
  }
}

async function ensureFullCoverage() {
  const entries = await readdir(e2eDir, { withFileTypes: true });
  const covered = new Set(FULL_SCRIPTS.map(([file]) => file));
  const missing = entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.mjs')
      && !NON_STANDALONE.has(entry.name) && !EXPERIENCE_ONLY.has(entry.name) && !covered.has(entry.name))
    .map(entry => entry.name)
    .sort();
  if (missing.length) {
    throw new Error(`全量清单遗漏 E2E 脚本：${missing.join(', ')}`);
  }
}

function runOne(args, env) {
  return new Promise(resolve => {
    const start = performance.now();
    const child = spawn(process.execPath, args, { cwd: repoRoot, env, stdio: 'inherit' });
    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      resolve({
        ok: code === 0,
        code,
        signal,
        elapsedSec: (performance.now() - start) / 1000,
      });
    };
    child.on('error', error => {
      console.error(`启动失败：${error.message}`);
      finish(1, null);
    });
    child.on('exit', (code, signal) => finish(code ?? 1, signal));
  });
}

async function main() {
  checkNodeVersion();
  const modeArgs = new Set(process.argv.slice(2));
  const isQuick = modeArgs.has('--quick');
  const isFull = modeArgs.has('--full') || !isQuick;
  if (isQuick && modeArgs.has('--full')) {
    throw new Error('不能同时指定 --quick 与 --full');
  }
  await ensureFullCoverage();

  const plan = isQuick ? QUICK_SCRIPTS : FULL_SCRIPTS;
  const label = isQuick ? '快速档 (quick)' : '全量档 (full)';
  console.log(`开始运行 E2E ${label}，共 ${plan.length} 项（独立临时 MIYOO_HOME）`);

  const suiteStart = performance.now();
  const results = [];

  for (let index = 0; index < plan.length; index++) {
    const entry = plan[index];
    const name = entry.join(' ');
    const scriptPath = path.join(e2eDir, entry[0]);
    const home = await mkdtemp(path.join(tmpdir(), 'miyoo-e2e-'));
    console.log(`\n[${index + 1}/${plan.length}] 运行 ${name}`);
    let outcome;
    try {
      outcome = await runOne([scriptPath, ...entry.slice(1)], { ...process.env, MIYOO_HOME: home });
    } finally {
      await removeTempDir(home);
    }
    const status = outcome.ok ? 'PASS' : 'FAIL';
    console.log(`[${index + 1}/${plan.length}] ${status} ${name} (${outcome.elapsedSec.toFixed(2)}s${outcome.ok ? '' : `, code=${outcome.code}`})`);
    results.push({ name, ...outcome });
  }

  const totalSec = (performance.now() - suiteStart) / 1000;
  const passed = results.filter(item => item.ok).length;
  const failed = results.length - passed;

  console.log(`\n=== E2E ${label} 汇总 ===`);
  for (const item of results) {
    console.log(`${item.ok ? 'PASS' : 'FAIL'}  ${item.elapsedSec.toFixed(2).padStart(7)}s  ${item.name}${item.ok ? '' : ` (code=${item.code})`}`);
  }
  console.log(`总计：${results.length} 项，通过 ${passed} 项，失败 ${failed} 项，总耗时 ${totalSec.toFixed(2)}s`);

  if (failed > 0) process.exitCode = 1;
}

await main();
