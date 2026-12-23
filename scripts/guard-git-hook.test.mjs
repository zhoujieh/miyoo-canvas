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

test('guard-git.sh：拦截直推 main、强推与 Closes/Fixes/Resolves #n 提交', () => {
  const deniedCommands = [
    'git push origin main',
    'git push -u origin main',
    'git push origin HEAD:main',
    'git push origin refs/heads/main',
    'git push --force origin feat/demo',
    'git push -f origin feat/demo',
    'git push --force-with-lease origin feat/demo',
    'git commit -m "fix(canvas): 修复闪烁 (Closes #221)"',
    'git commit -m "fix(server): fixes #45"',
    'git commit -m "chore: RESOLVES #9"',
    'git add -A && git commit -m "feat: ok\n\nCloses #123"',
  ];

  for (const cmd of deniedCommands) {
    const res = runHook(cmd);
    assert.equal(res.denied, true, `预期拦截：${cmd}，实际输出：${res.raw}`);
    assert.ok(res.reason.length > 0, `缺少拦截原因：${cmd}`);
  }
});

test('guard-git.sh：放行正常推短分支、Refs 提交与其他命令', () => {
  const allowedCommands = [
    'git status',
    'git push origin chore/rule-governance-lint',
    'git push -u origin feat/v0.13.0-demo',
    'git push origin main-backup',
    'git push origin feat/main-fix',
    'git commit -m "chore(lint): 规则治理 (Refs #223)"',
    'git commit -m "fix(canvas): 修复问题 -f 参数解析 (Refs #100)"',
    'npm run lint',
  ];

  for (const cmd of allowedCommands) {
    const res = runHook(cmd);
    assert.equal(res.denied, false, `预期放行：${cmd}，实际输出：${res.raw}`);
  }
});
