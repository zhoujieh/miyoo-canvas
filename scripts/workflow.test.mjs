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
  const optionId = { 'In Progress': '7eebd2fe', 'Code Review': '5c2be68c',
    'Awaiting Acceptance': 'eabba253', Ready: '53ff3fd2', Backlog: '32df0001' }[board];
  return { number, body: '## 目标\n修复\n## 范围与约束\n脚本\n## 验收标准与产出\n测试',
    labels: { nodes: [{ name: label }], pageInfo }, projectItems: { pageInfo,
      nodes: [{ project: { id: 'PVT_kwHOALfIWM4BvaXL' }, fieldValueByName: { name: board, optionId } }] } };
}
function tree(n) {
  const checkout = 'work-' + n;
  return { id: 'repo::' + checkout, path: checkout, git: { path: checkout, branch: 'refs/heads/issue-' + n + '-样例', head: sha }, repoId: 'repo', linkedIssue: n, displayName: 'issue-' + n + '-样例',
    hostId: 'local', workspaceStatus: 'in-progress', head: sha, branch: 'refs/heads/issue-' + n + '-样例' };
}
function worker(id, n = 7) {
  return { workspace: 'repo::work-' + n, dispatchId: id, taskId: 'task_' + id.slice(4), state: 'succeeded', liveness: 'exited', terminalState: 'released' };
}
function comment(data, id = 1) {
  const time = new Date(Date.parse('2026-12-10T10:00:00Z') + id * 60000).toISOString();
  return { user: { login: 'zhoujieh' }, author_association: 'OWNER', id,
    created_at: time, updated_at: time,
    html_url: 'https://github.com/zhoujieh/miyoo-ux-canvas/issues/7#issuecomment-' + id,
    body: typeof data === 'string' ? data : 'miyoo-workflow ' + JSON.stringify(data) };
}

function fixture() {
  const f = { rows: [row(7)], main: base, trees: [tree(7)], remote: sha, comments: [],
    pool: [worker('ctx_a')], agents: { ctx_a: 'codex', ctx_b: 'claude', ctx_c: 'antigravity', ctx_d: 'claude' },
    runs: {}, specs: {}, files: {}, extra: [], commits: sha + ' 1796892600', cutoff: '1',
    message: '完成 Refs #7', owner: () => 'r', scope: 'all' };
  f.read = (bin, args) => {
    const [cmd, sub] = args;
    if (bin === 'gh') {
      assert.equal(cmd, 'api');
      if (sub === 'graphql') return JSON.stringify([{ data: { repository: { issues: { nodes: f.rows, pageInfo } } } }]);
      return JSON.stringify([sub.includes('/7/comments') ? [...f.extra, ...f.comments] : f.pause ?? []]);
    }
    if (bin === 'git') {
      if (cmd === 'rev-parse') return '模拟公用目录';
      if (cmd === 'worktree') return f.checkouts ?? f.trees.map(t =>
        'worktree ' + t.path + '\0HEAD ' + t.head + '\0branch ' + t.branch + '\0\0').join('');
      if (cmd === 'log' && sub === '--format=%H %ct') return f.commits;
      if (cmd === 'log' && sub === '--reverse') return f.cutoff;
      if (cmd === 'log') return f.message;
      if (cmd === 'merge-base') {
        if (f.diverged) throw Error('主线不包含');
        return '';
      }
      const ref = 'refs/heads/' + (f.branch ?? branch);
      if (cmd === 'ls-remote') return f.main + '\trefs/heads/main' + (f.trees.some(t => t.linkedIssue === 7) ? '\n' + f.remote + '\t' + ref : '');
      assert.equal(cmd, 'for-each-ref');
      return 'refs/heads/main ' + f.main + ' refs/remotes/origin/main' +
        (f.trees.some(t => t.linkedIssue === 7) ? '\n' + ref + ' ' + sha + ' ' + (f.tracking ?? 'refs/remotes/origin/' + (f.branch ?? branch)) : '');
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
    if (sub === 'inbox') {
      assert.equal(args[args.indexOf('--terminal') + 1], 'run:run_test');
      return wrap({ messages: f.verdicts });
    }
    if (sub === 'task-list') {
      const runId = args[args.indexOf('--run') + 1];
      const tasks = f.pool.filter(w => (f.runs[w.dispatchId] ?? 'run_test') === runId).map(w => {
        const id = w.dispatchId;
        const readOnly = ['ctx_b', 'ctx_d'].includes(id);
        return { id: w.taskId, run_id: runId, task_title: '#7 ' + (readOnly ? '只读复审' : '开发实现'),
          spec: f.specs[id] ?? (readOnly ? '选用：评审\nmiyoo-role review\n只读评审，不修改文件' :
            'miyoo-role implement\n实现功能并提交'), status: 'completed', created_at: '2026-12-10 08:59:00',
          result: JSON.stringify({ provenance: 'worker_report', filesModified: f.files[id] ?? [], outcome: 'succeeded',
            completedAt: f.times?.[id]?.[1] ?? (id === 'ctx_b' ? f.completed ?? '2026-12-10T10:01:40.201Z' : '2026-12-10T10:00:00Z'),
            reportedBy: 'sender', completedBy: 'sender', messageId: id === 'ctx_b' ? 'msg_review' : 'msg_' + id }) };
      });
      return wrap({ runId, count: tasks.length, tasks, ...f.taskOverrides?.(tasks) });
    }
    assert.equal(sub, 'worker-show');
    const id = args[args.indexOf('--dispatch') + 1];
    const review = id === 'ctx_b';
    return wrap({ dispatch: { id, status: 'completed', runId: f.runs[id] ?? 'run_test', taskId: 'task_' + id.slice(4), assigneeHandle: 'sender',
      dispatchedAt: f.times?.[id]?.[0] ?? (review ? f.started ?? '2026-12-10 10:01:10' : '2026-12-10 09:00:00'),
      completedAt: f.times?.[id]?.[1] ?? (review ? f.completed ?? '2026-12-10T10:01:40.201Z' : '2026-12-10T10:00:00Z') },
      worker: { dispatchId: id, worktreeId: f.other ?? 'repo::work-7', state: review ? f.state ?? 'succeeded' : 'succeeded',
        startOptions: { agent: f.agents[id], launch: { effective: { agent: f.effective?.[id] } } } } });
  };
  f.run = (action, ...more) => workflow([action, '7', '--run', f.runId ?? 'r', ...more], f.read, f.owner);
  f.record = (action, extra = {}, ...args) => {
    let template;
    assert.throws(() => f.run(action, ...args), e => {
      if (!e.message.includes('miyoo-workflow ')) return false;
      template = JSON.parse(e.message.split('\nmiyoo-workflow ')[1]);
      return true;
    });
    if (action === 'in-review') template.scene = '样例场景实测通过';
    const entry = comment({ ...template, ...extra }, f.comments.length + 1);
    if (f.extra.length) entry.id += 10;
    f.comments.push(entry);
    return template;
  };
  f.deliver = () => {
    f.record('deliver');
    const entry = f.comments.pop();
    entry.id = 10;
    entry.created_at = entry.updated_at = '2026-12-10T10:00:05Z';
    f.extra.push(entry);
  };
  f.phase = (label, board, note) => {
    f.rows[0] = row(7, label, board);
    f.trees[0].workspaceStatus = label === 'in-progress' ? label : 'in-review';
    f.trees[0].comment = note && note + ' ' + sha;
  };
  f.plan = (auxiliary = false) => {
    if (!f.extra.length) f.deliver();
    const args = ['--agent', 'claude', ...(auxiliary ? ['--auxiliary'] : [])];
    f.record('review', { passedTests: 25 }, ...args);
    const output = f.run('review', ...args).split('\n');
    const subject = output.at(-1);
    if (!auxiliary) assert.match(subject, /^MiYoo #7 评审通过 [0-9a-f]{20}$/);
    else assert.ok(!subject.includes('评审通过'));
    f.specs.ctx_b = '选用：claude\nmiyoo-role review\n' + output.find(line => line.startsWith('miyoo-review ')) + '\n只读评审，不修改文件';
    f.verdicts = [{ id: 'msg_review', type: 'worker_done', subject, run_id: 'run_test', from_handle: 'sender',
      to_handle: 'run:run_test', created_at: '2026-12-10T10:01:40Z',
      payload: JSON.stringify({ dispatchId: 'ctx_b', taskId: 'task_b', outcome: 'succeeded' }) }];
  };
  f.approve = () => {
    f.plan();
    f.pool.unshift(worker('ctx_b'));
    assert.match(f.run('code-review'), /核对通过/);
    f.phase('code-review', 'Code Review', '代码评审中');
    f.record('merge');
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
  f.rows = [row(7, 'ready', 'Ready'), ...[10, 11, 12, 13, 14].map(n => row(n, 'in-review', 'Awaiting Acceptance'))];
  f.trees = [10, 11, 12, 13, 14].map(n => ({ ...tree(n), workspaceStatus: 'in-review', comment: '待阿杰验收 ' + sha }));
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
  f.deliver();
  const review = ['--agent', 'claude'];
  f.record('review', { implementations: ['ctx_a'], passedTests: 25 }, ...review);
  assert.match(f.run('review', ...review), /通过/);
  f.agents.ctx_a = 'claude';
  assert.throws(() => f.run('review', ...review), /记录/);
  const same = fixture();
  same.agents.ctx_a = 'claude';
  same.deliver();
  same.record('review', { passedTests: 25 }, ...review);
  assert.throws(() => same.run('review', ...review), /不独立/);
  f.record('retry', { retries: 1 });
  assert.match(f.run('retry'), /通过/);
  f.pool.unshift(worker('ctx_new'));
  assert.throws(() => f.run('retry'), /记录/);
  f.record('retry', { retries: 1 });
  assert.throws(() => f.run('retry'), /重复启动/);
});

test('超过两轮须有本轮特批和本单依据，禁止默认零轮', () => {
  const f = fixture();
  f.comments = [comment('普通仓主评论')];
  const template = f.record('retry', { retries: 2 });
  assert.throws(() => f.run('retry'), /特批/);
  const retry = { ...template, retries: 2, approvedRound: 3, approvedByAjie: true, approval: f.comments[0].html_url };
  f.comments[1] = comment(retry, 2);
  assert.throws(() => f.run('retry'), /专项授权/);
  const { context, round, after } = template;
  const grant = { action: 'approve-retry', issue: 7, base, sha, context, round, after, approvedRound: 3, approvedByAjie: true };
  f.comments[0] = comment(grant);
  assert.match(f.run('retry'), /通过/);
  for (const change of [{ issue: 8 }, { round: 'old' }, { sha: base }, { approvedRound: 4 }, { action: 'resume' }]) {
    f.comments[0] = comment({ ...grant, ...change });
    assert.throws(() => f.run('retry'), /专项授权/);
  }
  f.comments[0] = comment(grant);
  f.comments[1] = comment({ ...retry, approvedRound: 4 }, 2);
  assert.throws(() => f.run('retry'), /特批/);
  f.comments[1] = comment(template, 2);
  assert.throws(() => f.run('retry'), /轮次/);
  f.comments[1] = comment(retry, 2);
  f.comments.push(comment(retry, 3));
  assert.throws(() => f.run('retry'), /专项授权/);
});

test('合入核对真实派工、评论、SHA 与来源，不回退旧通过记录', () => {
  const f = fixture();
  f.approve();
  assert.match(f.run('merge'), /通过/);
  for (const change of [{ sha: base }, { testsPassed: false }, { reviewPassed: false }, { readOnly: false },
    { base: sha }, { after: 'ctx_a' }, { implementations: ['ctx_b'] }]) {
    const bad = { ...JSON.parse(f.comments[1].body.slice(15)), ...change };
    f.comments.push(comment(bad, 3));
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
  assert.throws(() => f.run('merge'), /不独立|评审类型|记录/);
  f.agents.ctx_b = 'claude';
  f.other = 'other';
  assert.throws(() => f.run('merge'), /回执/);
  f.other = undefined;
  f.remote = base;
  assert.throws(() => f.run('merge'), /远端/);
  f.remote = sha;
  f.completed = '2026-12-11T00:00:00Z';
  assert.throws(() => f.run('merge'), /早于|记录/);
});

test('进入人工验收须已有通过记录、真实祖先关系及新主线预览核对', () => {
  const f = fixture();
  f.approve();
  f.main = sha;
  f.record('in-review');
  assert.match(f.run('in-review'), /通过/);
  f.diverged = true;
  assert.throws(() => f.run('in-review'), /主线不包含/);
  f.diverged = false;
  f.comments.splice(1, 1);
  assert.throws(() => f.run('in-review'), /合入前通过记录/);
});

test('用临时命令替身核验真实 CLI 和 &&，拒绝后下游零动作，通过后仅一次', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'miyoo-workflow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = fixture();
  f.pool.unshift(worker('ctx_d'), worker('ctx_c'));
  f.runs.ctx_c = 'run_other';
  f.approve();
  for (const [kind, expected] of [
    ['缺送审', /送审/], ['无新派工', /记录/], ['需返工', /通过回执/], ['远端', /远端/],
    ['漏最新', /遗漏/], ['漏早期', /遗漏/], ['伪装只读', /角色证据/],
    ['缺角色', /角色证据/], ['错归属', /回执/], ['同类型', /记录|不独立/], ['正例', null],
  ]) {
    const pass = !expected;
    const replies = {};
    workflow(['merge', '7'], (bin, args) => {
      const value = f.read(bin, args);
      let response = value;
      if (kind.startsWith('漏') && args[1].includes('/comments')) {
        const pages = JSON.parse(value);
        for (const entry of pages.flat()) {
          const record = JSON.parse(entry.body.slice(15));
          record.implementations = [kind === '漏最新' ? 'ctx_a' : 'ctx_c'];
          entry.body = 'miyoo-workflow ' + JSON.stringify(record);
        }
        response = JSON.stringify(pages);
      }
      if (args[1] === 'task-list' && kind === '伪装只读') response = value.replace('miyoo-role implement', 'miyoo-role review 只读评审');
      if (args[1] === 'task-list' && kind === '缺角色') response = value.replace('miyoo-role implement', '无角色');
      if (args[1] === 'worker-show' && args.includes('ctx_c')) {
        if (kind === '错归属') response = value.replace('repo::work-7', 'repo::work-8');
        if (kind === '同类型') response = value.replace('antigravity', 'claude');
      }
      if (kind === '远端' && args[0] === 'ls-remote') response = value.replace(sha, base);
      if (kind === '缺送审' && args[1].includes('/comments')) response = JSON.stringify([[...f.extra, ...f.comments.slice(1)]]);
      if (kind === '无新派工' && args[1] === 'worker-list') {
        const page = JSON.parse(value);
        page.result.workers = args.includes('--cursor') ? [] : [worker('ctx_a')];
        response = JSON.stringify(page);
      }
      if (kind === '需返工' && args[1] === 'inbox') response = value.replace('评审通过', '需返工');
      replies[JSON.stringify([bin, ...args])] = response;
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
    if (!pass) assert.match(result.stderr, expected);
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
  f.approve();
  f.agents.ctx_a = null;
  assert.throws(() => f.run('merge'), /回执或 Agent/);
  f.effective = { ctx_a: 'codex' };
  assert.match(f.run('merge'), /通过/);
  f.effective.ctx_a = 'claude';
  assert.throws(() => f.run('merge'), /记录/);
  f.agents.ctx_a = 'codex';
  assert.throws(() => f.run('merge'), /回执或 Agent/);
});

test('audit、resume、retry 必须先核对 Git 实际检出、Orca 绑定、任务编号和同名上游', () => {
  for (const action of ['audit', 'resume', 'retry']) {
    const f = fixture();
    if (action !== 'audit') f.record(action, { retries: 0 });
    assert.match(f.run(action), /通过|一致/);
    for (const mutate of [
      x => { x.trees[0].linkedIssue = 8; },
      x => { x.trees[0].git.path = 'wrong'; },
      x => { x.trees[0].git.head = base; },
      x => { x.trees[0].path = 'wrong'; },
      x => { x.trees[0].repoId = 'other'; },
      x => { x.checkouts = ''; },
      x => { x.checkouts = 'worktree work-7\0HEAD ' + sha + '\0branch refs/heads/issue-8-样例\0\0'; },
      x => { x.checkouts = 'worktree work-7\0HEAD ' + sha + '\0detached\0\0'; },
      x => { x.tracking = ''; },
      x => { x.tracking = 'refs/remotes/origin/issue-7-不同名'; },
      x => { x.tracking = 'refs/remotes/backup/' + branch; },
      x => { x.remote = base; },
      x => { x.remote = ''; },
      x => {
        x.branch = 'issue-8-样例';
        x.trees[0].branch = x.trees[0].git.branch = 'refs/heads/' + x.branch;
      },
    ]) {
      const x = fixture();
      x.comments = f.comments;
      mutate(x);
      assert.throws(() => x.run(action), /工作树|分支|上游|远端|绑定|工作区/, String(mutate));
    }
  }
});

test('合入拒绝无送审、旧派工、错提交、证据改写、未实测和非本轮独立通过回执', () => {
  const update = (entry, fields) => {
    entry.body = 'miyoo-workflow ' + JSON.stringify({ ...JSON.parse(entry.body.slice(15)), ...fields });
  };
  for (const mutate of [
    f => { f.comments.shift(); },
    f => { f.pool.shift(); update(f.comments[1], { after: 'ctx_a' }); },
    f => { f.started = '2026-12-10 10:00:59'; },
    f => { f.state = 'stopped'; },
    f => { f.pool[0].state = 'stopped'; },
    f => { f.pool[0].workspace = 'repo::work-9'; },
    f => { f.pool.splice(1, 0, worker('ctx_intervening')); },
    f => { f.comments[0].updated_at = '2026-12-10T10:01:01Z'; },
    f => { f.comments[0].body += '\n事后改写'; },
    f => { f.verdicts = []; },
    f => { f.verdicts.push(f.verdicts[0]); },
    f => { f.verdicts[0].subject = '完成评审，需返工'; },
    f => { f.verdicts[0].from_handle = 'other'; },
    f => { f.verdicts[0].run_id = 'run_other'; },
    f => { f.verdicts[0].payload = f.verdicts[0].payload.replace('ctx_b', 'ctx_old'); },
    f => { f.verdicts[0].payload = f.verdicts[0].payload.replace('task_b', 'task_other'); },
    f => { f.verdicts[0].payload = f.verdicts[0].payload.replace('succeeded', 'failed'); },
    f => { f.verdicts[0].created_at = '2026-12-10T10:00:59Z'; },
    f => { f.rows[0].body += '新增验收项'; },
    ...[{ issue: 8 }, { sha: base }, { base: sha }, { reviewer: 'codex' }, { after: 'ctx_b' },
      { passedTests: 0 }, { passedTests: 26 }, { testsPassed: false }, { implementations: [] },
      { context: '错工作区' }].map(change => f => update(f.comments[0], change)),
    ...[{ plan: 0 }, { round: '其它轮次' }, { after: 'ctx_a' }, { implementations: ['ctx_b'] },
      { testsPassed: false }].map(change => f => update(f.comments[1], change)),
  ]) {
    const f = fixture();
    f.approve();
    mutate(f);
    assert.throws(() => f.run('merge'), undefined, String(mutate));
  }
});

test('完整派工核验覆盖跨 Run 多实现、最近为只读、各阶段漏列和伪造角色', () => {
  for (const stage of ['deliver', 'review', 'merge']) {
    for (const omit of ['ctx_a', 'ctx_c']) {
      const f = fixture();
      f.pool.unshift(worker('ctx_d'), worker('ctx_c'));
      f.runs.ctx_c = 'run_other';
      if (stage === 'deliver') f.record(stage);
      else if (stage === 'review') f.plan();
      else f.approve();
      const args = stage === 'review' ? ['--agent', 'claude'] : [];
      assert.match(f.run(stage, ...args), /通过/);
      for (const entry of [...f.extra, ...f.comments]) {
        const data = JSON.parse(entry.body.slice(15));
        assert.deepEqual(data.implementations, ['ctx_c', 'ctx_a']);
        data.implementations = data.implementations.filter(id => id !== omit);
        entry.body = 'miyoo-workflow ' + JSON.stringify(data);
      }
      assert.throws(() => f.run(stage, ...args), /遗漏/);
    }
  }
  const f = fixture();
  f.pool.unshift(worker('ctx_c'));
  f.agents.ctx_c = 'claude';
  f.deliver();
  f.record('review', { passedTests: 25 }, '--agent', 'claude');
  assert.throws(() => f.run('review', '--agent', 'claude'), /不独立/);
  f.specs.ctx_c = 'miyoo-role review\n只读评审，但需实现功能';
  assert.throws(() => f.run('deliver'), /角色证据冲突/);
});

test('原任务与回执交叉核验，已知实现不可被补证降级，禁止以未提交推断只读', () => {
  for (const mutate of [
    f => { f.specs.ctx_a = '未声明用途'; },
    f => { f.specs.ctx_a = 'miyoo-role review\nmiyoo-role implement'; },
    f => { f.taskOverrides = () => ({ count: 10 }); },
    f => { f.taskOverrides = () => ({ nextCursor: 'more' }); },
    f => { f.taskOverrides = tasks => { tasks[0].run_id = 'run_wrong'; }; },
    f => { f.taskOverrides = tasks => { tasks[0].task_title = '#8 跨单'; }; },
    f => { f.taskOverrides = tasks => { tasks[0].result = null; }; },
    f => { f.specs.ctx_a = 'miyoo-role review\n只读评审'; f.files.ctx_a = ['scripts/sample.mjs']; },
    f => { f.specs.ctx_a = 'miyoo-role review\n只读评审'; f.commits = sha + ' 1796895000'; },
    f => { f.extra.push(comment({ action: 'role', role: 'verify', dispatch: 'ctx_a', base, sha })); },
  ]) {
    const f = fixture();
    mutate(f);
    assert.throws(() => f.run('deliver'), /角色证据|任务列表|任务书|任务和回执/);
  }
});

test('历史模糊任务须逐条补证，校验行号、任务与回执摘要、工作区和版本', () => {
  const f = fixture();
  f.cutoff = '1800000000';
  f.specs.ctx_a = '实现功能并提交';
  f.pool.unshift(worker('ctx_d'));
  f.specs.ctx_d = '校对结果，禁止修改';
  f.taskOverrides = tasks => {
    tasks[0].task_title = '#7 校对';
    const result = JSON.parse(tasks[0].result);
    result.body = '未修改任何文件';
    tasks[0].result = JSON.stringify(result);
  };
  let proof;
  assert.throws(() => f.run('deliver'), error => {
    proof = JSON.parse(error.message.split('\nmiyoo-workflow ')[1]);
    return proof.action === 'role' && proof.dispatch === 'ctx_d';
  });
  for (const change of [{ taskLine: 2 }, { role: 'implement' }, { taskProof: '错' }, { receiptProof: '错' },
    { issue: 9 }, { workspace: '错' }, { sha: base }, { base: sha }]) {
    f.extra = [comment({ ...proof, role: 'verify', ...change })];
    assert.throws(() => f.run('deliver'), /角色证据不足/);
  }
  f.extra = [comment({ ...proof, role: 'verify' })];
  f.record('deliver');
  assert.match(f.run('deliver'), /通过/);
});

test('停止不等于未执行，确无派发和执行副作用的记录才可排除', () => {
  const f = fixture();
  f.pool.unshift({ ...worker('ctx_c'), state: 'stopped' });
  f.taskOverrides = tasks => Object.assign(tasks[0], { status: 'blocked', result: null }) && {};
  const read = f.read;
  let started = true;
  f.read = (bin, args) => {
    const reply = read(bin, args);
    if (args[1] !== 'worker-show' || !args.includes('ctx_c')) return reply;
    const value = JSON.parse(reply);
    Object.assign(value.result.worker, { state: 'stopped', effects: [] });
    value.result.dispatch.status = 'failed';
    if (!started) Object.assign(value.result.dispatch, { dispatchedAt: null, assigneeHandle: null, createdAt: '2026-12-10 09:00:00' });
    return JSON.stringify(value);
  };
  assert.throws(() => f.run('deliver'), /未成功结束|实现|记录/);
  started = false;
  assert.deepEqual(f.record('deliver').implementations, ['ctx_a']);
  assert.match(f.run('deliver'), /通过/);
});

test('历史实现任务提到另派独立评审和只读证据，不得绕过真实提交归属', () => {
  const f = fixture();
  f.cutoff = '1800000000';
  f.specs.ctx_a = '另行独立评审，当前不合入。\n使用只读证据复核。';
  f.commits = sha + ' 1796895000';
  f.taskOverrides = tasks => { tasks[0].task_title = '#7 接续工作'; };
  assert.deepEqual(f.record('deliver').implementations, ['ctx_a']);
  assert.match(f.run('deliver'), /通过/);
});

test('只读评审已实际启动才可转阶段，任务的版本、派工与计划必须匹配', () => {
  const f = fixture();
  f.plan();
  assert.throws(() => f.run('code-review'), /送审/);
  f.pool.unshift({ ...worker('ctx_b'), state: 'ready', liveness: 'live', terminalState: 'active' });
  const read = f.read;
  let stage = 'input_accepted';
  f.read = (bin, args) => {
    const reply = read(bin, args);
    if (bin !== 'orca') return reply;
    const value = JSON.parse(reply);
    if (args[1] === 'worker-show' && args.includes('ctx_b')) {
      Object.assign(value.result.worker, { stage, state: 'ready' });
      Object.assign(value.result.dispatch, { status: 'dispatched', completedAt: null });
    }
    if (args[1] === 'task-list') Object.assign(value.result.tasks[0], { status: 'dispatched', result: null });
    return JSON.stringify(value);
  };
  assert.match(f.run('code-review'), /核对通过/);
  stage = 'waiting';
  assert.throws(() => f.run('code-review'), /未结束/);
  stage = 'input_accepted';
  f.specs.ctx_b = f.specs.ctx_b.replace(sha, base);
  assert.throws(() => f.run('code-review'), /绑定/);
  assert.throws(() => f.run('merge'), /执行者/);
});

test('辅助审查可同型并占席，但不能放行。随后原区另派独立评审可以通过', () => {
  const f = fixture();
  f.agents.ctx_a = 'claude';
  f.plan(true);
  f.pool.unshift(worker('ctx_b'));
  assert.match(f.run('code-review'), /核对通过/);
  f.phase('code-review', 'Code Review', '代码评审中');
  f.record('merge');
  assert.throws(() => f.run('merge'), /辅助复核/);
  f.comments.pop();
  // 保留辅助任务，独立复审改用另一派工和时序。
  f.pool[0] = worker('ctx_d');
  f.specs.ctx_d = f.specs.ctx_b;
  f.times = { ctx_d: ['2026-12-10 10:01:10', '2026-12-10T10:01:40Z'],
    ctx_b: ['2026-12-10 10:02:10', '2026-12-10T10:02:40Z'] };
  f.agents.ctx_b = 'antigravity';
  f.runId = 'second';
  f.owner = () => 'second';
  const args = ['--agent', 'antigravity'];
  f.record('review', { passedTests: 25 }, ...args);
  const lines = f.run('review', ...args).split('\n');
  f.specs.ctx_b = 'miyoo-role review\n' + lines.find(l => l.startsWith('miyoo-review ')) + '\n只读复审';
  Object.assign(f.verdicts[0], { subject: lines.at(-1), created_at: '2026-12-10T10:02:40Z' });
  f.pool.unshift(worker('ctx_b'));
  assert.match(f.run('code-review'), /核对通过/);
  f.record('merge');
  assert.match(f.run('merge'), /核对通过/);
});

test('送审后合法换标签，变更正文、工作区或提交失效，候合与预览前都留评审中', () => {
  const f = fixture();
  f.approve();
  assert.match(f.run('merge'), /通过/);
  f.phase('in-progress', 'In Progress', '');
  assert.throws(() => f.run('merge'), /可交付/);
  f.phase('code-review', 'Code Review', '代码评审中');
  f.rows[0].body += '新要求';
  assert.throws(() => f.run('merge'), /送审/);
  f.phase('code-review', 'Code Review', '代码评审中');
  f.record('in-review');
  assert.throws(() => f.run('in-review'), /合入前/);
  f.comments.pop();
  f.main = sha;
  f.record('in-review', { sceneVerified: false });
  assert.throws(() => f.run('in-review'), /记录/);
  f.comments.pop();
  f.record('in-review', { previewPort: 47631 });
  assert.throws(() => f.run('in-review'), /记录/);
  f.comments.pop();
  f.record('in-review');
  assert.match(f.run('in-review'), /核对通过/);
  f.phase('in-review', 'Awaiting Acceptance', '待阿杰验收');
  assert.match(f.run('audit'), /一致/);
  f.record('rework');
  assert.match(f.run('rework'), /通过/);
  f.runId = 'feedback';
  f.owner = () => 'feedback';
  f.record('retry', { retries: 0 });
  assert.throws(() => f.run('retry'), /退回开发/);
  f.phase('in-progress', 'In Progress', '');
  assert.throws(() => f.run('retry'), /记录/);
  f.record('retry', { retries: 0, supersedes: f.comments.at(-1).id });
  assert.match(f.run('retry'), /核对通过/);
});

test('评审中退回开发后才能返工，blocked 仅保留阶段，不授权启动', () => {
  const f = fixture();
  f.approve();
  f.record('rework');
  assert.match(f.run('rework'), /核对通过/);
  f.phase('in-progress', 'In Progress', '');
  f.rows[0].labels.nodes.push({ name: 'blocked' });
  assert.match(f.run('audit'), /一致/);
  f.runId = 'retry';
  f.owner = () => 'retry';
  f.record('retry', { retries: 1 });
  assert.throws(() => f.run('retry'), /阻塞/);
  f.rows[0].labels.nodes.pop();
  assert.throws(() => f.run('retry'), /记录/);
  f.record('retry', { retries: 1, supersedes: f.comments.at(-1).id });
  assert.match(f.run('retry'), /核对通过/);
});

test('完整角色页与真实预览场景缺一不可', () => {
  const f = fixture();
  f.approve();
  f.main = sha;
  f.record('in-review', { scene: ' ' });
  assert.throws(() => f.run('in-review'), /实测场景/);
  const read = f.read;
  f.read = (bin, args) => {
    const response = read(bin, args);
    if (args[1] !== 'worker-list' || args.includes('--cursor')) return response;
    const page = JSON.parse(response);
    page.result.warnings = ['Showing 1 of 3 Dispatches, newest first; more are on later pages.'];
    return JSON.stringify(page);
  };
  assert.throws(() => f.run('audit'), /分页不全/);
});
