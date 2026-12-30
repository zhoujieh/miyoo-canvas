import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const hookPath = path.join(repoRoot, '.claude/hooks/guard-git.sh');

function runHook(command) {
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
  const stdout = execFileSync('/bin/sh', [hookPath], {
    input: payload,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
  if (!stdout) return { denied: false, raw: '' };
  const parsed = JSON.parse(stdout);
  return {
    denied: parsed?.hookSpecificOutput?.permissionDecision === 'deny',
    reason: parsed?.hookSpecificOutput?.permissionDecisionReason ?? '',
    raw: stdout,
  };
}

test('guard-git.sh：仅拦截强推（--force / -f / --force-with-lease）', () => {
  const deniedCommands = [
    'git push --force origin feat/demo',
    'git push -f origin feat/demo',
    'git push --force-with-lease origin feat/demo',
    'git push --force origin main',
  ];

  for (const cmd of deniedCommands) {
    const res = runHook(cmd);
    assert.equal(res.denied, true, `预期拦截：${cmd}，实际输出：${res.raw}`);
    assert.ok(res.reason.length > 0, `缺少拦截原因：${cmd}`);
  }
});

test('guard-git.sh：放行快进推 main、常规提交与普通命令', () => {
  const allowedCommands = [
    'git status',
    'git push origin main',
    'git push -u origin main',
    'git push origin feat/demo',
    'git commit -m "fix(canvas): 修复闪烁 (Closes #221)"',
    'git commit -m "fix(canvas): 修复问题 -f 参数解析"',
    'npm run lint',
  ];

  for (const cmd of allowedCommands) {
    const res = runHook(cmd);
    assert.equal(res.denied, false, `预期放行：${cmd}，实际输出：${res.raw}`);
  }
});
