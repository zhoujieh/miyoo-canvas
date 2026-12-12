import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { workflow } from './workflow.mjs';

const base = 'a'.repeat(40), sha = 'b'.repeat(40), branch = 'issue-7-样例';
const pageInfo = { hasNextPage: false };
function row(number, label = 'in-progress', board = 'In Progress') {
  return { number, body: '## 目标\n修复\n## 范围与约束\n脚本\n## 验收标准与产出\n测试',
    labels: { nodes: [{ name: label }], pageInfo }, projectItems: { pageInfo,
      nodes: [{ project: { id: 'PVT_kwHOALfIWM4BvaXL' }, fieldValueByName: { name: board } }] } };
}
function tree(n) {
  return { id: 'repo::' + n, repoId: 'repo', linkedIssue: n, displayName: 'issue-' + n + '-样例',
    hostId: 'local', workspaceStatus: 'in-progress', head: sha, branch: 'refs/heads/issue-' + n + '-样例' };
}
function worker(id, n = 7) {
  return { workspace: 'repo::' + n, dispatchId: id, state: 'succeeded', liveness: 'exited', terminalState: 'released' };
}
function comment(data, id = 1) {
  return { user: { login: 'zhoujieh' }, author_association: 'OWNER', id,
    created_at: '2026-12-10T11:00:00Z', updated_at: '2026-12-10T11:00:00Z',
    html_url: 'https://github.com/zhoujieh/miyoo-ux-canvas/issues/7#issuecomment-' + id,
    body: typeof data === 'string' ? data : 'miyoo-workflow ' + JSON.stringify(data) };
}

function fixture() {
  const f = { rows: [row(7)], main: base, trees: [tree(7)], remote: sha, comments: [],
    pool: [worker('ctx_b'), worker('ctx_a')], agents: { ctx_a: 'codex', ctx_b: 'claude' },
    message: '完成 Refs #7', owner: () => 'r', scope: 'all' };
  f.read = (bin, args) => {
    const [cmd, sub] = args;
    if (bin === 'gh') {
      assert.equal(cmd, 'api');
      if (sub === 'graphql') return JSON.stringify([{ data: { repository: { issues: { nodes: f.rows, pageInfo } } } }]);
      return JSON.stringify([sub.includes('/7/comments') ? f.comments : f.pause ?? []]);
    }
    if (bin === 'git') {
      if (cmd === 'rev-parse') return '模拟公用目录';
      if (cmd === 'log') return f.message;
      if (cmd === 'merge-base') {
        if (f.diverged) throw Error('主线不包含');
        return '';
      }
      const ref = 'refs/heads/' + branch;
      if (cmd === 'ls-remote') return f.main + '\trefs/heads/main' + (f.trees.some(t => t.linkedIssue === 7) ? '\n' + f.remote + '\t' + ref : '');
      assert.equal(cmd, 'for-each-ref');
      return 'refs/heads/main ' + f.main + ' refs/remotes/origin/main' +
        (f.trees.some(t => t.linkedIssue === 7) ? '\n' + ref + ' ' + sha + ' refs/remotes/origin/' + branch : '');
    }
    assert.equal(bin, 'orca');
    const wrap = result => JSON.stringify({ ok: true, result });
    if (cmd === 'worktree') return wrap({ truncated: !!f.truncated, totalCount: f.trees.length + 1,
      hostScope: { omittedHostIds: [] }, worktrees: [...f.trees, { repoId: 'repo', isMainWorktree: true,
        head: f.main, workspaceStatus: 'todo', branch: 'refs/heads/main' }] });
    if (sub === 'worker-list') {
      const second = args.includes('--cursor');
      return wrap({ workers: second ? f.pool.slice(1) : f.pool.slice(0, 1),
        nextCursor: second ? null : 'page', scope: { source: f.scope } });
    }
    assert.equal(sub, 'worker-show');
    const id = args[args.indexOf('--dispatch') + 1];
    return wrap({ dispatch: { id, status: 'completed', completedAt: f.completed ?? '2026-12-10T10:00:00Z' },
      worker: { dispatchId: id, worktreeId: f.other ?? 'repo::7', state: 'succeeded',
        startOptions: { agent: f.agents[id], launch: { effective: { agent: f.effective?.[id] } } } } });
  };
  f.run = (action, ...more) => workflow([action, '7', '--run', 'r', ...more], f.read, f.owner);
  f.record = (action, extra = {}, ...args) => {
    let template;
    assert.throws(() => f.run(action, ...args), e => {
      if (!e.message.includes('miyoo-workflow ')) return false;
      template = JSON.parse(e.message.split('\nmiyoo-workflow ')[1]);
      return true;
    });
    f.comments.push(comment({ ...template, ...extra }, f.comments.length + 1));
    return template;
  };
  return f;
}

test('只读入口分页查重，锁变化、局部 Run、截断和三处状态偏差均中止', () => {
  const f = fixture();
  assert.match(f.run('audit'), /一致/);
  f.record('resume');
  assert.match(f.run('resume'), /通过/);
  f.pool.push({ ...worker('ctx_c'), state: 'ready', liveness: 'live' });
  assert.throws(() => f.run('resume'), /已有执行者/);
  f.pool.pop();
  let locks = 0;
  f.owner = () => ++locks === 1 ? 'r' : 'changed';
  assert.throws(() => f.run('resume'), /锁不属于/);
  f.scope = 'bound';
  assert.throws(() => f.run('audit'), /Run/);
  f.scope = 'all';
  f.truncated = true;
  assert.throws(() => f.run('audit'), /范围不完整/);
  f.truncated = false;
  f.trees[0].workspaceStatus = 'todo';
  assert.throws(() => f.run('audit'), /工作区不一致/);
});

test('五条待验收只暂停自动领单，手动仍核对正文、席位、阻塞与停工依据', () => {
  const f = fixture();
  f.trees = [];
  f.pool = [];
  f.rows = [row(7, 'ready', 'Ready'), ...[10, 11, 12, 13, 14].map(n => row(n, 'in-review', 'In Review'))];
  f.record('auto');
  assert.throws(() => f.run('auto'), /积压/);
  f.record('claim');
  assert.match(f.run('claim'), /通过/);
  f.rows[0].body = '## 目标\n\n## 范围\nx\n## 验收标准\ny';
  assert.throws(() => f.run('claim'), /记录/);
  f.record('claim', { supersedes: 2 });
  assert.throws(() => f.run('claim'), /任务书/);
  f.rows[0] = row(7, 'ready', 'Ready');
  f.comments.pop();
  f.rows.push(...[1, 2, 3, 4].map(n => row(n)));
  f.rows.at(-1).labels.nodes.push({ name: 'blocked' });
  f.trees.push(tree(4));
  f.pool.push(worker('ctx_z', 4));
  assert.throws(() => f.run('claim'), /无可用席位/);
  f.pause = [comment({ action: 'pause', sha, after: 'ctx_z', waitingForUser: true, stopped: true })];
  assert.match(f.run('claim'), /通过/);
  f.pool[0].liveness = 'live';
  assert.throws(() => f.run('claim'), /无可用席位/);
});

test('四席中原区评审与返工不重复占位，换轮或换派工不沿用通过记录', () => {
  const f = fixture();
  f.rows.push(row(1), row(2), row(3));
  const review = ['--agent', 'claude'];
  f.record('review', { implementations: ['ctx_a'] }, ...review);
  assert.match(f.run('review', ...review), /通过/);
  f.agents.ctx_a = 'claude';
  assert.throws(() => f.run('review', ...review), /不独立/);
  f.record('retry', { retries: 1 });
  assert.match(f.run('retry'), /通过/);
  f.pool.unshift(worker('ctx_new'));
  assert.throws(() => f.run('retry'), /记录/);
  f.record('retry', { retries: 1 });
  assert.throws(() => f.run('retry'), /重复启动/);
});

test('超过两轮须有本轮特批和本单依据，禁止默认零轮', () => {
  const f = fixture();
  f.comments = [comment('本轮授权依据')];
  const template = f.record('retry', { retries: 2 });
  assert.throws(() => f.run('retry'), /特批/);
  f.comments[1] = comment({ ...template, retries: 2, approvedRound: 3, approvedByAjie: true, approval: f.comments[0].html_url }, 2);
  assert.match(f.run('retry'), /通过/);
  f.comments[1] = comment({ ...template, retries: 2, approvedRound: 4, approvedByAjie: true, approval: f.comments[0].html_url }, 2);
  assert.throws(() => f.run('retry'), /特批/);
  f.comments[1] = comment(template, 2);
  assert.throws(() => f.run('retry'), /轮次/);
});

test('合入核对真实派工、评论、SHA 与来源，不回退旧通过记录', () => {
  const f = fixture();
  f.record('merge', { implementations: ['ctx_a'] });
  assert.match(f.run('merge'), /通过/);
  for (const change of [{ sha: base }, { testsPassed: false }, { reviewPassed: false }, { readOnly: false },
    { base: sha }, { after: 'ctx_a' }, { implementations: ['ctx_b'] }]) {
    const bad = { ...JSON.parse(f.comments[0].body.slice(15)), ...change };
    f.comments.push(comment(bad, 2));
    assert.throws(() => f.run('merge'));
    f.comments.pop();
  }
  f.comments.push(comment('miyoo-workflow {', 2));
  assert.throws(() => f.run('merge'), /记录/);
  f.comments.pop();
  f.comments[0].user.login = 'outsider';
  assert.throws(() => f.run('merge'), /记录/);
  f.comments[0].user.login = 'zhoujieh';
  f.agents.ctx_b = 'codex';
  assert.throws(() => f.run('merge'), /不独立/);
  f.agents.ctx_b = 'claude';
  f.other = 'other';
  assert.throws(() => f.run('merge'), /回执/);
  f.other = undefined;
  f.remote = base;
  assert.throws(() => f.run('merge'), /远端/);
  f.remote = sha;
  f.completed = '2026-12-11T00:00:00Z';
  assert.throws(() => f.run('merge'), /早于/);
});

test('进入人工验收须已有通过记录、真实祖先关系及新主线预览核对', () => {
  const f = fixture();
  f.record('merge', { implementations: ['ctx_a'] });
  f.main = sha;
  f.record('in-review');
  assert.match(f.run('in-review'), /通过/);
  f.diverged = true;
  assert.throws(() => f.run('in-review'), /主线不包含/);
  f.diverged = false;
  f.comments.shift();
  assert.throws(() => f.run('in-review'), /合入前通过记录/);
});

test('用临时命令替身核验真实 CLI 和 &&，拒绝后下游零动作，通过后仅一次', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'miyoo-workflow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = fixture();
  f.record('merge', { implementations: ['ctx_a'] });
  for (const pass of [false, true]) {
    const replies = {};
    workflow(['merge', '7'], (bin, args) => {
      const value = f.read(bin, args);
      replies[JSON.stringify([bin, ...args])] = !pass && args[0] === 'ls-remote'
        ? value.replace(sha, base) : value;
      return value;
    });
    for (const bin of ['orca', 'gh', 'git']) {
      writeFileSync(path.join(dir, bin), '#!' + process.execPath + '\n' +
        'const data = ' + JSON.stringify(replies) + ';\n' +
        'const result = data[JSON.stringify(["' + bin + '", ...process.argv.slice(2)])];\n' +
        'if (result === undefined) process.exit(99); process.stdout.write(result);\n', { mode: 0o700 });
    }
    const result = spawnSync('/bin/sh', ['-c', '"$1" scripts/workflow.mjs merge 7 && echo downstream', 'test', process.execPath],
      { cwd: new URL('../', import.meta.url), encoding: 'utf8', env: { PATH: dir } });
    assert.equal(result.status, pass ? 0 : 1, result.stderr);
    if (!pass) assert.match(result.stderr, /远端/);
    assert.equal(result.stdout.split('\n').filter(line => line === 'downstream').length, pass ? 1 : 0);
  }
});

test('交付核对原单引用、远端和本轮证据，拒绝后改写、重复标记和越权记录', () => {
  const f = fixture();
  const data = f.record('deliver');
  assert.match(f.run('deliver'), /通过/);
  f.message = 'Refs #7 Closes #7';
  assert.throws(() => f.run('deliver'), /提交引用/);
  f.message = 'Refs #7';
  f.comments[0].updated_at = '2026-12-11T10:00:00Z';
  assert.throws(() => f.run('deliver'), /记录/);
  f.comments[0] = comment(data);
  f.comments[0].body += '\n' + comment(data).body;
  assert.throws(() => f.run('deliver'), /记录/);
  f.comments[0] = comment({ ...data, publishable: false });
  assert.throws(() => f.run('deliver'), /记录/);
});

test('自动领单不得跳过编号更小的可领单，依赖和改动冲突由负责人逐单判断', () => {
  const f = fixture();
  f.trees[0].workspaceStatus = 'todo';
  f.rows = [row(7, 'ready', 'Ready'), row(2, 'ready', 'Ready'), row(1, 'ready', 'Ready')];
  const template = f.record('auto');
  assert.throws(() => f.run('auto'), /编号更小/);
  f.comments[0] = comment({ ...template, skipped: { 1: '依赖', 2: '冲突' } });
  assert.match(f.run('auto'), /通过/);
  f.rows.push(row(3, 'ready', 'Ready'));
  assert.throws(() => f.run('auto'), /记录/);
});

test('旧派工沿用实际启动类型，缺失、冲突及同类型评审一律拒绝', () => {
  const f = fixture();
  f.record('merge', { implementations: ['ctx_a'] });
  f.agents.ctx_a = null;
  assert.throws(() => f.run('merge'), /回执或 Agent/);
  f.effective = { ctx_a: 'antigravity' };
  assert.match(f.run('merge'), /通过/);
  f.effective.ctx_a = 'claude';
  assert.throws(() => f.run('merge'), /不独立/);
  f.agents.ctx_a = 'codex';
  assert.throws(() => f.run('merge'), /回执或 Agent/);
});
