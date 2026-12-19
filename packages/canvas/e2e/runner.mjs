import { spawn } from 'node:child_process';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { removeTempDir } from './cdp.mjs';

const e2eDir = fileURLToPath(new URL('./', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

export const DEFAULT_TIMEOUT_SEC = 180;
export const NON_STANDALONE = new Set(['cdp.mjs', 'runner.mjs']);
export const TIERS = [
  'canvas',
  'style',
  'presence',
  'container',
  'bridge-proxy',
  'scheduler',
  'experience',
];

/**
 * 唯一 E2E 清单与 tier 归属表：每个独立脚本恰好出现一次。
 * - `tier`：主功能归属（`experience` 为动效/帧率性能专项，不纳入默认 `--full` 功能档）。
 * - `quick`：是否纳入核心冒烟档 `--quick`（目标 <= 3 分钟）。
 * - `quickArgs`：在 `--quick` 模式传给脚本的参数（如 `edit.mjs --smoke`）。
 * - `args`：在 `--full` / `--tier` / 默认 `--only` 时传给脚本的参数。
 */
export const SCRIPTS = [
  // canvas：工作区入门、编辑核心、画板多选与浮层面板
  { file: 'onboarding.mjs', tier: 'canvas', quick: true },
  { file: 'edit.mjs', tier: 'canvas', quick: true, quickArgs: ['--smoke'] },
  { file: 'board-selection.mjs', tier: 'canvas' },
  { file: 'sections.mjs', tier: 'canvas' },
  { file: 'sections-unplaced-layout.mjs', tier: 'canvas' },
  { file: 'layout-kernel.mjs', tier: 'canvas' },
  { file: 'free-elements.mjs', tier: 'canvas' },
  { file: 'free-text-commit.mjs', tier: 'canvas' },
  { file: 'free-text-typing.mjs', tier: 'canvas' },
  { file: 'fast-drag.mjs', tier: 'canvas' },
  { file: 'drag-release.mjs', tier: 'canvas' },
  { file: 'flow-links.mjs', tier: 'canvas' },
  { file: 'expand-board.mjs', tier: 'canvas' },
  { file: 'layout-save-recovery.mjs', tier: 'canvas' },
  { file: 'annotations.mjs', tier: 'canvas' },
  { file: 'floating-panel-visibility.mjs', tier: 'canvas' },
  { file: 'canvas-bg-context-menu.mjs', tier: 'canvas' },

  // style：样式检查器、统一修改单、就地直发与内桥交互
  { file: 'unified-change-sheet-b2.mjs', tier: 'style', quick: true },
  { file: 'inline-direct-dispatch.mjs', tier: 'style', quick: true },
  { file: 'shared-style-edit.mjs', tier: 'style', quick: true },
  { file: 'style-handoff.mjs', tier: 'style' },
  { file: 'refresh-style-persistence.mjs', tier: 'style' },
  { file: 'inspect-bridge.mjs', tier: 'style' },

  // presence：多 Agent 协作光环与实时通信桥
  { file: 'agent-presence.mjs', tier: 'presence' },
  { file: 'auto-presence-glow.mjs', tier: 'presence' },
  { file: 'bridge.mjs', tier: 'presence' },

  // container：设备容器、宿主栈、双屏状态与安全区
  { file: 'safe-area-auto-ack.mjs', tier: 'container', quick: true },
  { file: 'device-container.mjs', tier: 'container' },
  { file: 'app-host.mjs', tier: 'container' },
  { file: 'duo-status.mjs', tier: 'container' },
  { file: 'safe-area-matrix.mjs', tier: 'container' },

  // bridge-proxy：反向代理 Cookie、后台防重载、直连与子页加载
  { file: 'proxy-cookies.mjs', tier: 'bridge-proxy', quick: true },
  { file: 'board-scenarios.mjs', tier: 'bridge-proxy' },
  { file: 'no-background-reload.mjs', tier: 'bridge-proxy', quick: true },
  { file: 'snapshot-capture.mjs', tier: 'bridge-proxy' },
  { file: 'direct-url-connect.mjs', tier: 'bridge-proxy' },
  { file: 'nested-loading.mjs', tier: 'bridge-proxy' },
  { file: 'multi-preview.mjs', tier: 'bridge-proxy' },

  // scheduler：实时页调度、锚点连线与官方演示验收
  { file: 'live-scheduler.mjs', tier: 'scheduler', args: ['--functional'] },
  { file: 'link-anchor.mjs', tier: 'scheduler' },
  { file: 'demo.mjs', tier: 'scheduler' },

  // experience：动效/帧率/帧预算专项，不进入 --quick 与 --full，按 --tier experience 按需运行
  { file: 'icon-motion.mjs', tier: 'experience' },
  { file: 'live-boards-perf.mjs', tier: 'experience' },
  { file: 'marker-motion.mjs', tier: 'experience' },
  { file: 'motion-census.mjs', tier: 'experience' },
];

/**
 * 附属于功能脚本、仅在 `--tier experience` 下运行的 `--perf` 性能分支调用。
 */
export const EXPERIENCE_PERF_RUNS = [
  { file: 'live-scheduler.mjs', args: ['--perf'] },
  { file: 'link-anchor.mjs', args: ['--perf'] },
  { file: 'device-container.mjs', args: ['--perf'] },
];

const QUICK_ORDER = [
  'onboarding.mjs',
  'proxy-cookies.mjs',
  'no-background-reload.mjs',
  'unified-change-sheet-b2.mjs',
  'inline-direct-dispatch.mjs',
  'shared-style-edit.mjs',
  'safe-area-auto-ack.mjs',
  'edit.mjs',
];

const byFile = new Map(SCRIPTS.map(entry => [entry.file, entry]));
const byStem = new Map(SCRIPTS.map(entry => [entry.file.replace(/\.mjs$/, ''), entry]));

function checkNodeVersion() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    throw new Error(`需要 Node >=22.13.0，当前为 ${process.versions.node}`);
  }
}

export async function ensureFullCoverage(directory = e2eDir) {
  const tierSet = new Set(TIERS);
  const seen = new Set();
  for (const entry of SCRIPTS) {
    if (!entry.file.endsWith('.mjs')) {
      throw new Error(`SCRIPTS 登记文件名必须以 .mjs 结尾：${entry.file}`);
    }
    if (seen.has(entry.file)) {
      throw new Error(`SCRIPTS 存在重复登记：${entry.file}`);
    }
    seen.add(entry.file);
    if (!tierSet.has(entry.tier)) {
      throw new Error(`SCRIPTS 条目 ${entry.file} 的 tier 无效：${entry.tier}`);
    }
  }
  for (const quickFile of QUICK_ORDER) {
    const entry = byFile.get(quickFile);
    if (!entry || !entry.quick) {
      throw new Error(`QUICK_ORDER 条目未在 SCRIPTS 中标记 quick: true：${quickFile}`);
    }
  }
  for (const perfEntry of EXPERIENCE_PERF_RUNS) {
    if (!seen.has(perfEntry.file)) {
      throw new Error(`EXPERIENCE_PERF_RUNS 引用了未登记脚本：${perfEntry.file}`);
    }
  }

  const entries = await readdir(directory, { withFileTypes: true });
  const diskFiles = new Set(
    entries
      .filter(entry => entry.isFile() && entry.name.endsWith('.mjs') && !NON_STANDALONE.has(entry.name))
      .map(entry => entry.name),
  );

  const missingOnDisk = [...seen].filter(file => !diskFiles.has(file)).sort();
  if (missingOnDisk.length) {
    throw new Error(`SCRIPTS 登记了磁盘不存在的脚本：${missingOnDisk.join(', ')}`);
  }

  const unregistered = [...diskFiles].filter(file => !seen.has(file)).sort();
  if (unregistered.length) {
    throw new Error(`E2E 清单遗漏未登记脚本（请补充到 runner.mjs SCRIPTS 表）：${unregistered.join(', ')}`);
  }
}

export function formatUsage() {
  return [
    '用法：node packages/canvas/e2e/runner.mjs [选项] [-- <透传给脚本的参数>]',
    '',
    '模式选项（必选其一，或使用 --list / --help）：',
    '  --quick                 运行核心冒烟档（8 个脚本，目标 <= 3 分钟）',
    '  --full                  运行全量功能档（排除 experience 专项）',
    `  --tier <name>[,<name>]  运行指定 tier（quick / full / ${TIERS.join(' / ')}）`,
    '  --only <name>[,<name>]  精确运行一个或多个脚本（不带 .mjs，如 proxy-cookies,edit）',
    '  --list                  列出所有 tier 与已登记脚本并退出',
    '',
    '控制选项：',
    '  --fail-fast             遇到首个失败或超时即中止后续脚本',
    `  --timeout <sec>         单脚本超时秒数（默认 ${DEFAULT_TIMEOUT_SEC}s）`,
    '  -h, --help              显示此帮助并退出',
    '',
    '示例：',
    '  node packages/canvas/e2e/runner.mjs --quick',
    '  node packages/canvas/e2e/runner.mjs --only proxy-cookies',
    '  node packages/canvas/e2e/runner.mjs --only edit -- --smoke',
    '  node packages/canvas/e2e/runner.mjs --tier container --fail-fast',
  ].join('\n');
}

export function formatList() {
  const lines = ['=== E2E Tier 与脚本清单 ===', '', '核心冒烟 (--quick / --tier quick，共 8 项)：'];
  for (const file of QUICK_ORDER) {
    const entry = byFile.get(file);
    const suffix = entry.quickArgs?.length ? ` ${entry.quickArgs.join(' ')}` : '';
    lines.push(`  - ${file.replace(/\.mjs$/, '')}${suffix}  [主归属: ${entry.tier}]`);
  }
  for (const tier of TIERS) {
    const items = SCRIPTS.filter(entry => entry.tier === tier);
    const kind = tier === 'experience' ? '性能/动效专项（不入 --full）' : '功能档 (--full)';
    lines.push('', `tier: ${tier}（${kind}，共 ${items.length} 项）：`);
    for (const item of items) {
      const suffix = item.args?.length ? ` ${item.args.join(' ')}` : '';
      const mark = item.quick ? ' [quick]' : '';
      lines.push(`  - ${item.file.replace(/\.mjs$/, '')}${suffix}${mark}`);
    }
    if (tier === 'experience') {
      for (const perf of EXPERIENCE_PERF_RUNS) {
        lines.push(`  - ${perf.file.replace(/\.mjs$/, '')} ${perf.args.join(' ')}  [perf 分支]`);
      }
    }
  }
  return lines.join('\n');
}

function splitNames(raw) {
  return raw.split(',').map(part => part.trim()).filter(Boolean);
}

export function parseArgs(argv) {
  const dashDashIndex = argv.indexOf('--');
  const rawRunnerArgs = dashDashIndex === -1 ? argv : argv.slice(0, dashDashIndex);
  const passthrough = dashDashIndex === -1 ? [] : argv.slice(dashDashIndex + 1);

  if (!rawRunnerArgs.length) {
    return { action: 'usage-error', message: '未指定运行模式或选项。' };
  }

  let mode = null;
  const tiers = [];
  const only = [];
  let list = false;
  let help = false;
  let failFast = false;
  let timeoutSec = DEFAULT_TIMEOUT_SEC;

  const setMode = next => {
    if (mode && mode !== next) {
      throw new Error('--quick、--full、--tier 与 --only 不能混用');
    }
    mode = next;
  };

  for (let i = 0; i < rawRunnerArgs.length; i++) {
    const arg = rawRunnerArgs[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--list') {
      list = true;
    } else if (arg === '--quick') {
      setMode('quick');
    } else if (arg === '--full') {
      setMode('full');
    } else if (arg === '--fail-fast') {
      failFast = true;
    } else if (arg === '--tier' || arg.startsWith('--tier=')) {
      setMode('tier');
      const value = arg === '--tier' ? rawRunnerArgs[++i] : arg.slice('--tier='.length);
      if (!value || value.startsWith('-')) throw new Error('--tier 需要指定 tier 名称');
      tiers.push(...splitNames(value));
    } else if (arg === '--only' || arg.startsWith('--only=')) {
      setMode('only');
      const value = arg === '--only' ? rawRunnerArgs[++i] : arg.slice('--only='.length);
      if (!value || value.startsWith('-')) throw new Error('--only 需要指定不带 .mjs 的脚本名');
      only.push(...splitNames(value));
    } else if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const value = arg === '--timeout' ? rawRunnerArgs[++i] : arg.slice('--timeout='.length);
      const parsed = Number(value);
      if (!value || !Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`--timeout 需要正数秒数，收到：${value}`);
      }
      timeoutSec = parsed;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  if (help) return { action: 'help' };
  if (list) return { action: 'list' };
  if (!mode) {
    throw new Error('请指定运行模式：--quick、--full、--tier <name> 或 --only <name>');
  }
  return { action: 'run', mode, tiers, only, passthrough, failFast, timeoutSec };
}

function appendPassthrough(baseArgs = [], passthrough = []) {
  if (!passthrough.length) return [...baseArgs];
  // 若透传参数显式指定了 --perf / --functional，则不与默认运行档参数冲突。
  const hasModeSwitch = passthrough.includes('--perf') || passthrough.includes('--functional');
  const filtered = hasModeSwitch
    ? baseArgs.filter(flag => flag !== '--perf' && flag !== '--functional')
    : baseArgs;
  return [...filtered, ...passthrough];
}

export function resolvePlan(parsed) {
  const { mode, tiers, only, passthrough } = parsed;
  if (mode === 'quick') {
    const plan = QUICK_ORDER.map(file => {
      const entry = byFile.get(file);
      return { file: entry.file, args: appendPassthrough(entry.quickArgs ?? entry.args ?? [], passthrough) };
    });
    return { label: '快速档 (quick)', plan };
  }
  if (mode === 'full') {
    const plan = SCRIPTS
      .filter(entry => entry.tier !== 'experience')
      .map(entry => ({ file: entry.file, args: appendPassthrough(entry.args ?? [], passthrough) }));
    return { label: '全量功能档 (full)', plan };
  }
  if (mode === 'tier') {
    const validTiers = new Set(['quick', 'full', ...TIERS]);
    for (const name of tiers) {
      if (!validTiers.has(name)) {
        throw new Error(`未知 tier：${name}。可用 tier：quick, full, ${TIERS.join(', ')}`);
      }
    }
    const uniqueTiers = [...new Set(tiers)];
    if (uniqueTiers.length === 1 && uniqueTiers[0] === 'quick') {
      return resolvePlan({ ...parsed, mode: 'quick' });
    }
    if (uniqueTiers.length === 1 && uniqueTiers[0] === 'full') {
      return resolvePlan({ ...parsed, mode: 'full' });
    }
    const plan = [];
    const seenKeys = new Set();
    const pushItem = (file, args) => {
      const finalArgs = appendPassthrough(args, passthrough);
      const key = `${file}\0${finalArgs.join(' ')}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      plan.push({ file, args: finalArgs });
    };
    for (const tierName of uniqueTiers) {
      if (tierName === 'quick') {
        for (const file of QUICK_ORDER) {
          const entry = byFile.get(file);
          pushItem(entry.file, entry.quickArgs ?? entry.args ?? []);
        }
      } else if (tierName === 'full') {
        for (const entry of SCRIPTS) {
          if (entry.tier !== 'experience') pushItem(entry.file, entry.args ?? []);
        }
      } else {
        for (const entry of SCRIPTS) {
          if (entry.tier === tierName) pushItem(entry.file, entry.args ?? []);
        }
        if (tierName === 'experience') {
          for (const perf of EXPERIENCE_PERF_RUNS) pushItem(perf.file, perf.args);
        }
      }
    }
    return { label: `专项档 (${uniqueTiers.join(', ')})`, plan };
  }
  if (mode === 'only') {
    const matched = [];
    for (const rawName of only) {
      if (rawName.endsWith('.mjs')) {
        throw new Error(`--only 请传不带 .mjs 扩展名的精确脚本名，收到：${rawName}`);
      }
      const entry = byStem.get(rawName);
      if (!entry) {
        throw new Error(`未找到精确匹配的 E2E 脚本：${rawName}（可用 --list 查看所有脚本名）`);
      }
      matched.push({ file: entry.file, args: appendPassthrough(entry.args ?? [], passthrough) });
    }
    return { label: `定向运行 (${only.join(', ')})`, plan: matched };
  }
  throw new Error(`未知运行模式：${mode}`);
}

async function killProcessTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const target = process.platform === 'win32' ? child.pid : -child.pid;
  try { process.kill(target, 'SIGTERM'); } catch { /* 进程组可能已退出。 */ }
  await delay(500);
  if (child.exitCode === null && child.signalCode === null) {
    try { process.kill(target, 'SIGKILL'); } catch { /* 进程组可能已退出。 */ }
  }
}

function runOne(args, env, timeoutSec) {
  return new Promise(resolve => {
    const start = performance.now();
    const child = spawn(process.execPath, args, {
      cwd: repoRoot,
      env,
      stdio: 'inherit',
      detached: process.platform !== 'win32',
    });
    let settled = false;
    let timedOut = false;

    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: !timedOut && code === 0,
        code,
        signal,
        timedOut,
        elapsedSec: (performance.now() - start) / 1000,
      });
    };

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      console.error(`\n[runner] 脚本超过 ${timeoutSec}s 超时，正在清理进程树与临时目录...`);
      void killProcessTree(child).finally(() => {
        if (!settled) finish(124, 'SIGTERM');
      });
    }, timeoutSec * 1000);
    timer.unref?.();

    child.on('error', error => {
      console.error(`启动失败：${error.message}`);
      finish(1, null);
    });
    child.on('exit', (code, signal) => finish(code ?? 1, signal));
  });
}

async function main() {
  checkNodeVersion();
  await ensureFullCoverage();

  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`参数错误：${error.message}\n`);
    console.error(formatUsage());
    process.exitCode = 1;
    return;
  }

  if (parsed.action === 'usage-error') {
    console.error(`${parsed.message}\n`);
    console.error(formatUsage());
    process.exitCode = 1;
    return;
  }
  if (parsed.action === 'help') {
    console.log(formatUsage());
    return;
  }
  if (parsed.action === 'list') {
    console.log(formatList());
    return;
  }

  let resolved;
  try {
    resolved = resolvePlan(parsed);
  } catch (error) {
    console.error(`执行计划错误：${error.message}`);
    process.exitCode = 1;
    return;
  }

  const { label, plan } = resolved;
  const { timeoutSec, failFast } = parsed;
  console.log(`开始运行 E2E ${label}，共 ${plan.length} 项（独立临时 MIYOO_HOME，单脚本超时 ${timeoutSec}s）`);

  const suiteStart = performance.now();
  const results = [];

  for (let index = 0; index < plan.length; index++) {
    const entry = plan[index];
    const name = [entry.file, ...entry.args].join(' ');
    const scriptPath = path.join(e2eDir, entry.file);
    const home = await mkdtemp(path.join(tmpdir(), 'miyoo-e2e-'));
    console.log(`\n[${index + 1}/${plan.length}] 运行 ${name}`);
    let outcome;
    try {
      outcome = await runOne([scriptPath, ...entry.args], { ...process.env, MIYOO_HOME: home }, timeoutSec);
    } finally {
      await removeTempDir(home);
    }
    const status = outcome.ok ? 'PASS' : (outcome.timedOut ? 'TIMEOUT' : 'FAIL');
    console.log(`[${index + 1}/${plan.length}] ${status} ${name} (${outcome.elapsedSec.toFixed(2)}s${outcome.ok ? '' : `, code=${outcome.code}`})`);
    results.push({ name, ...outcome });
    if (!outcome.ok && failFast) {
      console.error(`\n[runner] 已启用 --fail-fast，中止剩余 ${plan.length - index - 1} 项脚本。`);
      break;
    }
  }

  const totalSec = (performance.now() - suiteStart) / 1000;
  const passed = results.filter(item => item.ok).length;
  const failed = results.length - passed;

  console.log(`\n=== E2E ${label} 汇总 ===`);
  for (const item of results) {
    const badge = item.ok ? 'PASS' : (item.timedOut ? 'TIMEOUT' : 'FAIL');
    console.log(`${badge.padEnd(7)}  ${item.elapsedSec.toFixed(2).padStart(7)}s  ${item.name}${item.ok ? '' : ` (code=${item.code})`}`);
  }
  console.log(`总计：已跑 ${results.length}/${plan.length} 项，通过 ${passed} 项，失败 ${failed} 项，总耗时 ${totalSec.toFixed(2)}s`);

  if (failed > 0) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main();
}
