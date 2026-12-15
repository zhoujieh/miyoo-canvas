import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_TIMEOUT_SEC,
  EXPERIENCE_PERF_RUNS,
  SCRIPTS,
  TIERS,
  ensureFullCoverage,
  formatList,
  parseArgs,
  resolvePlan,
} from '../e2e/runner.mjs';

test('E2E runner tier 表覆盖磁盘全部脚本且每脚本唯一主归属', async () => {
  await ensureFullCoverage();
  const seen = new Set();
  for (const entry of SCRIPTS) {
    assert.ok(TIERS.includes(entry.tier), `无效 tier：${entry.tier}`);
    assert.equal(seen.has(entry.file), false, `重复登记脚本：${entry.file}`);
    seen.add(entry.file);
  }
  for (const perf of EXPERIENCE_PERF_RUNS) {
    assert.ok(seen.has(perf.file), `perf 分支引用未登记脚本：${perf.file}`);
  }
});

test('E2E runner 参数解析与执行计划（无参数拒跑、--quick、--full、--tier、--only、透传与超时）', () => {
  assert.equal(parseArgs([]).action, 'usage-error');
  assert.equal(parseArgs(['--list']).action, 'list');
  assert.equal(parseArgs(['--help']).action, 'help');
  assert.throws(() => parseArgs(['--quick', '--full']), /不能混用/);
  assert.throws(() => parseArgs(['--timeout', '0']), /正数秒数/);
  assert.throws(() => parseArgs(['--unknown']), /未知参数/);

  const quick = resolvePlan(parseArgs(['--quick']));
  assert.equal(quick.plan.length, 8);
  assert.deepEqual(quick.plan.map(item => item.file), [
    'onboarding.mjs',
    'proxy-cookies.mjs',
    'no-background-reload.mjs',
    'unified-change-sheet-b2.mjs',
    'inline-direct-dispatch.mjs',
    'shared-style-edit.mjs',
    'safe-area-auto-ack.mjs',
    'edit.mjs',
  ]);
  assert.deepEqual(quick.plan.find(item => item.file === 'edit.mjs')?.args, ['--smoke']);

  const full = resolvePlan(parseArgs(['--full']));
  assert.equal(full.plan.some(item => item.file === 'icon-motion.mjs'), false);
  assert.deepEqual(full.plan.find(item => item.file === 'live-scheduler.mjs')?.args, ['--functional']);
  assert.deepEqual(full.plan.find(item => item.file === 'edit.mjs')?.args, []);

  const exp = resolvePlan(parseArgs(['--tier', 'experience']));
  assert.ok(exp.plan.some(item => item.file === 'icon-motion.mjs' && item.args.length === 0));
  assert.ok(exp.plan.some(item => item.file === 'live-scheduler.mjs' && item.args.includes('--perf')));
  assert.ok(exp.plan.some(item => item.file === 'link-anchor.mjs' && item.args.includes('--perf')));
  assert.ok(exp.plan.some(item => item.file === 'device-container.mjs' && item.args.includes('--perf')));

  const onlyEdit = resolvePlan(parseArgs(['--only', 'edit', '--fail-fast', '--timeout', '90', '--', '--smoke']));
  assert.deepEqual(onlyEdit.plan, [{ file: 'edit.mjs', args: ['--smoke'] }]);
  assert.equal(parseArgs(['--quick']).timeoutSec, DEFAULT_TIMEOUT_SEC);

  const onlyPerfScheduler = resolvePlan(parseArgs(['--only', 'live-scheduler', '--', '--perf']));
  assert.deepEqual(onlyPerfScheduler.plan, [{ file: 'live-scheduler.mjs', args: ['--perf'] }]);

  assert.throws(() => resolvePlan(parseArgs(['--only', 'proxy-cookies.mjs'])), /不带 \.mjs/);
  assert.throws(() => resolvePlan(parseArgs(['--only', 'non-existent-script'])), /未找到精确匹配/);
  assert.throws(() => resolvePlan(parseArgs(['--tier', 'unknown-tier'])), /未知 tier/);

  const listText = formatList();
  assert.match(listText, /核心冒烟/);
  assert.match(listText, /tier: experience/);
});
