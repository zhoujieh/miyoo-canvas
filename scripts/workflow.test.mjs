import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { workflow } from './workflow.mjs';
import { commitState, fileState } from './workflow-files.mjs';

// 工作流替身也使用实际存在的目录，避免在采集器内为测试放宽路径检查。
const fakeRoot = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'miyoo-virtual-worktree-')));
mkdirSync(path.join(fakeRoot, '.git'));
test.after(() => rmSync(fakeRoot, { recursive: true, force: true }));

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
  const checkout = n === 7 ? fakeRoot : 'work-' + n;
  return { id: 'repo::' + checkout, path: checkout, git: { path: checkout, branch: 'refs/heads/issue-' + n + '-样例', head: sha }, repoId: 'repo', linkedIssue: n, displayName: 'issue-' + n + '-样例',
    hostId: 'local', workspaceStatus: 'in-progress', head: sha, branch: 'refs/heads/issue-' + n + '-样例' };
}
function worker(id, n = 7) {
  return { workspace: tree(n).id, dispatchId: id, taskId: 'task_' + id.slice(4), state: 'succeeded', liveness: 'exited', terminalState: 'released' };
}
function comment(data, id = 1) {
  const time = new Date(Date.parse('2026-12-10T10:00:00Z') + id * 60000).toISOString();
  return { user: { login: 'zhoujieh' }, author_association: 'OWNER', id,
    created_at: time, updated_at: time,
    html_url: 'https://github.com/zhoujieh/miyoo-ux-canvas/issues/7#issuecomment-' + id,
    body: typeof data === 'string' ? data : 'miyoo-workflow ' + JSON.stringify(data) };
}

function fixture() {
  const f = { events: [], rows: [row(7)], main: base, trees: [tree(7)], remote: sha, comments: [],
    pool: [worker('ctx_a')], agents: { ctx_a: 'codex', ctx_b: 'claude', ctx_c: 'antigravity', ctx_d: 'claude' },
    runs: {}, specs: {}, files: {}, extra: [], commits: sha + ' 1796892600', cutoff: '1',
    message: '完成 Refs #7', owner: () => 'r', scope: 'all' };
  f.read = (bin, args) => {
    const [cmd, sub] = args;
    if (bin === 'gh') {
      assert.equal(cmd, 'api');
      if (sub === 'graphql') return JSON.stringify([{ data: { repository: { issues: { nodes: f.rows, pageInfo } } } }]);
      return JSON.stringify([sub.includes('/7/comments') ? [...f.extra, ...f.comments, ...f.events] : f.pause ?? []]);
    }
    if (bin === 'git') {
      if (cmd === '--no-optional-locks') {
        if (args[3] === 'rev-parse') return args[4] === '--show-toplevel' ? fakeRoot : sha;
        if (args[3] === 'reflog') return sha;
        if (args[3] === 'symbolic-ref') return 'refs/heads/' + branch;
        assert.equal(args[3], 'ls-files');
        return '';
      }
      if (cmd === 'diff-tree') return f.delta ?? 'M sample';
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
    if (cmd === 'agent' && sub === 'list') {
      return wrap({ hostScope: { omittedHostIds: [] }, truncated: false, agents: [] });
    }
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
    return wrap({ terminalResource: { terminalHandle: 'sender', endpointId: 'endpoint-' + id,
        endpointIncarnation: 'structured:session-' + id, worktreeId: tree(7).id, ownerDispatchId: id },
      dispatch: { id, processIncarnation: 'structured:session-' + id, status: 'completed', runId: f.runs[id] ?? 'run_test', taskId: 'task_' + id.slice(4), assigneeHandle: 'sender',
      dispatchedAt: f.times?.[id]?.[0] ?? (review ? f.started ?? '2026-12-10 10:01:10' : '2026-12-10 09:00:00'),
      completedAt: f.times?.[id]?.[1] ?? (review ? f.completed ?? '2026-12-10T10:01:40.201Z' : '2026-12-10T10:00:00Z') },
      worker: { dispatchId: id, worktreeId: f.other ?? tree(7).id, agentTerminalHandle: 'sender', state: review ? f.state ?? 'succeeded' : 'succeeded',
        startOptions: { resolvedWorktreeId: tree(7).id, agent: f.agents[id], launch: { effective: { agent: f.effective?.[id] } } } } });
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
  f.event = (body, created, id) => {
    const e = comment(body, id);
    e.created_at = e.updated_at = created;
    f.events.push(e);
    return e;
  };
  f.seal = (time = '2026-12-10T10:01:45Z', id = 102) => f.event(f.run('files-after'), time, id);
  f.archive = () => {
    const prior = f.pool.shift();
    const open = f.run('files-before', '--agent', 'claude', '--role', 'review');
    f.pool.unshift(prior);
    const failed = prior.state === 'failed';
    if (!failed) f.times = { ...f.times, ctx_d: ['2026-12-10 10:00:01', '2026-12-10T10:00:03Z'] };
    f.event(open, failed ? '2026-12-10T09:12:00Z' : '2026-12-10T10:00:00Z', 5);
    f.seal(failed ? '2026-12-10T09:25:10Z' : '2026-12-10T10:00:04Z', 6);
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
    f.trees[0].comment = note && note + ' ' + f.trees[0].head;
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
    f.seal();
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
  f.archive();
  f.approve();
  for (const [kind, expected] of [
    ['缺送审', /送审|同期文件/], ['无新派工', /记录|同期文件/], ['需返工', /通过回执/], ['远端', /远端/],
    ['漏最新', /遗漏|待核实/], ['漏早期', /遗漏|待核实/], ['伪装只读', /角色证据|同期文件/],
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
          if (!entry.body.startsWith('miyoo-workflow ')) continue;
          const record = JSON.parse(entry.body.slice(15));
          record.implementations = [kind === '漏最新' ? 'ctx_a' : 'ctx_c'];
          entry.body = 'miyoo-workflow ' + JSON.stringify(record);
        }
        response = JSON.stringify(pages);
      }
      if (args[1] === 'task-list' && kind === '伪装只读') response = value.replace('miyoo-role implement', 'miyoo-role review 只读评审');
      if (args[1] === 'task-list' && kind === '缺角色') response = value.replace('miyoo-role implement', '无角色');
      if (args[1] === 'worker-show' && args.includes('ctx_c')) {
        if (kind === '错归属') response = value.replaceAll(tree(7).id, 'repo::work-8');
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
      x => { x.checkouts = 'worktree ' + fakeRoot + '\0HEAD ' + sha + '\0branch refs/heads/issue-8-样例\0\0'; },
      x => { x.checkouts = 'worktree ' + fakeRoot + '\0HEAD ' + sha + '\0detached\0\0'; },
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
      f.archive();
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
  f.specs.ctx_c = 'miyoo-role review\nmiyoo-role implement';
  assert.throws(() => f.run('deliver'), /标记冲突/);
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

test('历史人工补证只能将实际关联提交纳入实现，不能确认过去只读', () => {
  const f = fixture();
  f.cutoff = '1800000000';
  f.specs.ctx_a = '任意文字';
  f.commits = sha + ' 1796895000';
  let proof;
  assert.throws(() => f.run('deliver'), error => {
    proof = JSON.parse(error.message.split('\nmiyoo-workflow ')[1]);
    return proof.action === 'role' && proof.dispatch === 'ctx_a';
  });
  proof.commit = sha;
  for (const change of [{ commit: base }, { role: 'verify' }, { taskProof: '错' }, { receiptProof: '错' },
    { issue: 9 }, { workspace: '错' }, { dispatch: 'ctx_b' }, { sha: base }, { base: sha }]) {
    f.extra = [comment({ ...proof, ...change })];
    assert.throws(() => f.run('deliver'), /待核实/);
  }
  f.extra = [comment(proof)];
  f.delta = '';
  assert.throws(() => f.run('deliver'), /待核实/);
  f.delta = 'M sample';
  assert.deepEqual(f.record('deliver').implementations, ['ctx_a']);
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
  f.specs.ctx_a = 'miyoo-role implement\n另行独立评审，当前不合入。\n使用只读证据复核。';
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
  assert.throws(() => f.run('code-review'), /绑定|同期文件/);
  assert.throws(() => f.run('merge'), /执行者/);
});

test('辅助审查可同型并占席，但不能放行。随后原区另派独立评审可以通过', () => {
  const f = fixture();
  f.agents.ctx_a = 'claude';
  f.plan(true);
  f.pool.unshift(worker('ctx_b'));
  f.seal();
  assert.match(f.run('code-review'), /核对通过/);
  f.phase('code-review', 'Code Review', '代码评审中');
  f.record('merge');
  assert.throws(() => f.run('merge'), /辅助复核/);
  f.comments.pop();
  // 保留辅助任务，独立复审改用另一派工和时序。
  f.pool[0] = worker('ctx_d');
  f.specs.ctx_d = f.specs.ctx_b;
  f.events = [];
  f.times = { ctx_d: ['2026-12-10 10:01:10', '2026-12-10T10:01:40Z'],
    ctx_b: ['2026-12-10 10:02:10', '2026-12-10T10:02:40Z'] };
  f.seal();
  f.agents.ctx_b = 'antigravity';
  f.runId = 'second';
  f.owner = () => 'second';
  const args = ['--agent', 'antigravity'];
  f.record('review', { passedTests: 25 }, ...args);
  const lines = f.run('review', ...args).split('\n');
  f.specs.ctx_b = 'miyoo-role review\n' + lines.find(l => l.startsWith('miyoo-review ')) + '\n只读复审';
  Object.assign(f.verdicts[0], { subject: lines.at(-1), created_at: '2026-12-10T10:02:40Z' });
  f.pool.unshift(worker('ctx_b'));
  f.seal('2026-12-10T10:02:45Z', 103);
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

// 原生聊天复用时，派工、任务与资源 ID 各不相同，当前活动会同步到旧派工。
function retained(f, n = 7) {
  const workspace = tree(n).id;
  const session = '11111111-2222-3333-4444-555555555555';
  const incarnation = 'structured:' + session;
  const pane = 'structured-agent-session-' + session + ':';
  const terminal = 'sender';
  const chat = { state: 'done', change: () => {}, calls: [], manual: [] };
  const pool = ['ctx_c', 'ctx_a'].map(id => ({
    ...worker(id, n), host: 'local', terminal, terminalState: 'retained', liveness: 'live',
  }));
  f.agents.ctx_c = 'codex';
  if (n === 7) f.pool = pool;
  else f.pool.push(...pool);
  const original = f.read;
  f.read = (bin, args) => {
    if (bin !== 'orca') return original(bin, args);
    chat.calls.push(args.join(' '));
    const [cmd, sub] = args;
    const place = { worktreeId: workspace, orcaSessionId: session, agent: 'codex',
      kind: 'chat', hostId: 'local', paneKey: pane + 'current', state: chat.state };
    let value;
    if (cmd === 'agent' && sub === 'show') {
      assert.equal(args[2], 'orca_session_id:' + session);
      value = { kind: 'chat', orcaSessionId: session, places: [place] };
    } else {
      value = JSON.parse(original(bin, args)).result;
      if (cmd === 'agent' && args.includes('id:' + workspace)) value.agents = [place, ...chat.manual];
      if (sub === 'task-list') {
        for (const task of value.tasks) {
          task.completed_at = JSON.parse(task.result).completedAt;
          if (task.id === 'task_new') Object.assign(task, { status: 'dispatched', result: null, completed_at: null });
        }
      }
      if (sub === 'worker-show' && pool.some(w => w.dispatchId === value.dispatch.id && w.terminal === terminal)) {
        const { dispatch: d, worker: w } = value;
        const current = d.id === 'ctx_new';
        if (current) {
          Object.assign(d, { status: 'dispatched', dispatchedAt: '2026-12-10 10:01:00', completedAt: null });
          w.state = 'ready';
        }
        Object.assign(d, { processIncarnation: incarnation, assigneePaneKey: pane + d.id, hostScope: { hostId: 'local' } });
        Object.assign(w, { worktreeId: workspace, agentTerminalHandle: terminal, residualResources: [],
          stage: current ? 'input_accepted' : 'settled',
          effects: [{ kind: 'terminal', id: terminal, role: 'agent' }, { kind: 'dispatch_input', id: terminal, state: 'accepted' }] });
        w.startOptions.resolvedWorktreeId = workspace;
        value.terminal = null;
        value.handedOnTo = null;
        value.observation = { status: 'live', addressable: true, exactWorker: true };
        value.terminalResource = { id: 'resource-' + d.id, endpointIncarnation: incarnation, endpointId: 'endpoint',
          terminalHandle: terminal, worktreeId: workspace, ownershipState: 'external', releaseState: 'not_requested',
          recoveryAttemptCount: 0, priorOwnerDispatchIds: [], releaseRequestedAt: null, releaseCompletedAt: null, releaseError: null, autoReleaseAt: null,
          retainedReason: 'external_terminal', ownerDispatchId: d.id, originDispatchId: d.id };
        value.projection = { dispatchId: d.id, taskId: d.taskId, runId: d.runId, workspace: { id: workspace },
          host: { id: 'local' }, provider: { id: 'codex' }, liveness: { verdict: 'live' },
          outcome: current ? 'in_progress' : 'succeeded',
          stage: { worker: w.state, dispatch: d.status, detail: w.stage, activity: chat.state },
          resource: { id: value.terminalResource.id, ownerDispatchId: d.id, state: 'external',
            releaseState: 'not_requested', terminalState: 'retained' } };
      }
    }
    chat.change(sub, value, args);
    return JSON.stringify({ ok: true, result: value });
  };
  chat.resume = () => {
    f.agents.ctx_new = 'codex';
    pool.unshift({ ...pool[0], ...worker('ctx_new', n), state: 'ready', liveness: 'live',
      terminalState: 'retained', outcome: 'in_progress' });
    chat.state = 'working';
  };
  return chat;
}

test('跨页复用的已结聊天空闲时零占用，保留两份角色、原始 liveness 并在一次快照内复用查询', () => {
  const f = fixture(), chat = retained(f);
  assert.match(f.run('audit'), /活跃派工 0/);
  assert.deepEqual(f.record('deliver').implementations, ['ctx_c', 'ctx_a']);
  chat.calls.length = 0;
  assert.match(f.run('deliver'), /核对通过/);
  assert.equal(new Set(chat.calls).size, chat.calls.length);
  for (const [name, count] of [['worker-show', 2], ['task-list', 1], ['agent show', 1], ['worker-list', 2]]) {
    assert.equal(chat.calls.filter(c => c.includes(name)).length, count, name);
  }
  assert.ok(f.pool.every(w => w.liveness === 'live'));
  chat.state = 'working';
  assert.throws(() => f.run('resume'), /已有执行者/);
  chat.resume();
  assert.match(f.run('audit'), /活跃派工 1，未匹配派工的活动会话 0/);
  assert.throws(() => f.run('review', '--agent', 'claude'), /已有执行者/);
  chat.state = 'done';
  assert.throws(() => f.run('retry'), /已有执行者/);
});

test('只读评审在途只算一笔，历史实现未丢失；交付、核准、预览转待验、退回和返工不能绕过重新工作', () => {
  const f = fixture(), chat = retained(f);
  f.plan();
  f.pool.unshift({ ...worker('ctx_b'), state: 'ready', liveness: 'live', terminalState: 'active' });
  assert.match(f.run('audit'), /活跃派工 1/);
  assert.throws(() => f.run('resume'), /已有执行者/);
  f.pool[0] = worker('ctx_b');
  f.seal();
  assert.match(f.run('code-review'), /核对通过/);
  f.phase('code-review', 'Code Review', '代码评审中');
  f.record('merge');
  assert.match(f.run('merge'), /核对通过/);
  chat.state = 'working';
  assert.throws(() => f.run('merge'), /已有执行者/);
  chat.state = 'done';
  f.main = sha;
  f.record('in-review');
  assert.match(f.run('in-review'), /核对通过/);
  chat.state = 'working';
  assert.throws(() => f.run('in-review'), /已有执行者/);
  chat.state = 'done';
  f.phase('in-review', 'Awaiting Acceptance', '待阿杰验收');
  assert.match(f.run('audit'), /活跃派工 0/);
  f.record('rework');
  assert.match(f.run('rework'), /核对通过/);
  chat.state = 'working';
  assert.throws(() => f.run('rework'), /停手|执行者/);
  chat.state = 'done';
  f.phase('in-progress', 'In Progress', '');
  f.runId = 'retry-after';
  f.owner = () => 'retry-after';
  f.record('retry', { retries: 1 });
  assert.match(f.run('retry'), /核对通过/);
  chat.state = 'working';
  assert.throws(() => f.run('retry'), /已有执行者/);
});

test('关闭单的确证空闲聊天不阻塞开放单，重新工作则拒绝，单独手动开启的新聊天也会阻止派工', () => {
  const f = fixture();
  f.pool = [worker('ctx_d')];
  f.trees.push({ ...tree(8), workspaceStatus: 'completed' });
  const old = retained(f, 8);
  assert.match(f.run('audit'), /活跃派工 0/);
  old.state = 'working';
  assert.throws(() => f.run('audit'), /未绑定开放/);
  const g = fixture(), chat = retained(g);
  chat.manual.push({ hostId: 'local', kind: 'chat', state: 'working', orcaSessionId: 'different', worktreeId: tree(7).id });
  assert.match(g.run('audit'), /未匹配派工的活动会话 1/);
  assert.throws(() => g.run('review', '--agent', 'claude'), /已有执行者/);
});

test('空闲豁免要求完整且相互一致的派工、会话、任务及终端证据', () => {
  for (const mutate of [
    x => { delete x.terminalResource.endpointIncarnation; },
    x => { x.terminalResource.endpointId = x.dispatch.id; },
    x => { x.terminalResource.terminalHandle = 'unrelated'; },
    x => { x.terminalResource.ownerDispatchId = 'other'; },
    x => { x.terminalResource.retainedReason = 'keep_open'; },
    x => { x.terminalResource.releaseState = 'pending'; },
    x => { x.terminalResource.releaseRequestedAt = 'pending'; },
    x => { x.terminalResource.worktreeId = 'other'; },
    x => { x.dispatch.processIncarnation = 'ordinary'; },
    x => { x.dispatch.assigneeHandle = 'other'; },
    x => { x.dispatch.taskId = 'wrong'; },
    x => { x.dispatch.status = 'dispatched'; },
    x => { x.projection.stage.activity = 'working'; },
    x => { x.projection.stage.activity = 'unknown'; },
    x => { x.projection.stage.detail = 'input_accepted'; },
    x => { x.projection.resource.terminalState = 'release_unknown'; },
    x => { x.worker.residualResources = ['background']; },
    x => { x.worker.worktreeId = 'other'; },
    x => { x.terminal = { pid: 1234 }; },
    x => { x.observation.exactWorker = false; },
  ]) {
    const f = fixture(), chat = retained(f);
    chat.change = (sub, value) => { if (sub === 'worker-show') mutate(value); };
    assert.throws(() => f.run('resume'), /执行者/, String(mutate));
  }
  for (const mutate of [
    x => { x.orcaSessionId = 'different'; },
    x => { x.kind = 'terminal'; },
    x => { x.places[0].kind = 'terminal'; },
    x => { x.places[0].worktreeId = 'other'; },
    x => { x.places[0].state = 'unknown'; },
    x => { x.places[0].state = 'working'; },
    x => { x.places[0].orcaSessionId = 'other'; },
    x => { x.places.push(x.places[0]); },
    x => { x.places = []; },
  ]) {
    const f = fixture(), chat = retained(f);
    chat.change = (sub, value) => { if (sub === 'show') mutate(value); };
    assert.throws(() => f.run('resume'), /执行者/, String(mutate));
  }
  for (const state of ['blocked', 'waiting', 'unknown', 'working']) {
    const f = fixture(), chat = retained(f);
    chat.state = state;
    assert.throws(() => f.run('deliver'), /执行者/);
  }
  for (const mutate of [
    t => { t.status = 'dispatched'; }, t => { t.result = null; }, t => { t.run_id = 'other'; },
    t => { t.completed_at = null; }, t => { t.result = t.result.replace('succeeded', 'failed'); },
  ]) {
    const f = fixture(), chat = retained(f);
    chat.change = (sub, value) => { if (sub === 'task-list') mutate(value.tasks[0]); };
    assert.throws(() => f.run('resume'), /执行者/);
  }
  for (const state of ['active', 'release_pending', 'release_unknown']) {
    const f = fixture();
    retained(f);
    f.pool[0].terminalState = state;
    assert.throws(() => f.run('resume'), /执行者/);
  }
});

test('三条在途加一条等待用户，只有停手的保留聊天释放第四席', () => {
  const f = fixture();
  f.pool = [];
  f.trees = [tree(4)];
  f.rows = [row(7, 'ready', 'Ready'), row(1), row(2), row(3), row(4)];
  f.rows.at(-1).labels.nodes.push({ name: 'blocked' });
  const chat = retained(f, 4);
  f.pause = [comment({ action: 'pause', sha, after: 'ctx_c', waitingForUser: true, stopped: true })];
  f.record('claim');
  assert.match(f.run('claim'), /通过/);
  chat.state = 'working';
  assert.throws(() => f.run('claim'), /无可用席位/);
});

test('保留聊天的真实 CLI：空闲放行一次，重入或查询异常下游零动作', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'miyoo-retained-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'miyoo-dispatch.lock'));
  writeFileSync(path.join(dir, 'miyoo-dispatch.lock/owner'), 'r\n');
  const f = fixture(), chat = retained(f);
  f.record('resume');
  for (const state of ['done', 'working', 'query-error']) {
    chat.state = state === 'working' ? 'working' : 'done';
    const replies = {};
    try {
      workflow(['resume', '7', '--run', 'r'], (bin, args) => {
        const value = args[0] === 'rev-parse' ? dir : f.read(bin, args);
        if (state !== 'query-error' || args[1] !== 'show') replies[JSON.stringify([bin, ...args])] = value;
        return value;
      }, f.owner);
    } catch (err) { assert.match(err.message, /执行者/); }
    for (const bin of ['orca', 'gh', 'git']) {
      writeFileSync(path.join(dir, bin), '#!' + process.execPath + '\nconst map=' + JSON.stringify(replies) +
        ';const value=map[JSON.stringify(["' + bin + '",...process.argv.slice(2)])];' +
        'if(value===undefined)process.exit(99);process.stdout.write(value);\n', { mode: 0o700 });
    }
    const result = spawnSync('/bin/sh', ['-c', '"$1" scripts/workflow.mjs resume 7 --run r && echo downstream', 'test', process.execPath],
      { cwd: new URL('../', import.meta.url), encoding: 'utf8', env: { PATH: dir } });
    assert.equal(result.status, state === 'done' ? 0 : 1, result.stderr);
    assert.equal(result.stdout.split('\n').filter(line => line === 'downstream').length, state === 'done' ? 1 : 0);
    if (state !== 'done') assert.match(result.stderr, state === 'working' ? /执行者/ : /查询失败/);
  }
});

function delayedImplementation(files) {
  const f = fixture();
  f.pool.unshift(worker('ctx_c'));
  f.runs.ctx_c = 'run_feature';
  f.agents.ctx_c = 'claude';
  f.cutoff = '1800000000';
  f.times = { ctx_a: ['2026-12-10 09:00:00', '2026-12-10T09:30:00Z'],
    ctx_c: ['2026-12-10 09:31:00', '2026-12-10T10:00:00Z'] };
  f.commits = sha + ' 1796896801\n' + 'c'.repeat(40) + ' 1796894700';
  f.specs.ctx_c = 'miyoo-role implement\n参照只读评审记录，调整脚本并交接给下一位，下一位统一提交。';
  f.taskOverrides = tasks => {
    const task = tasks.find(t => t.id === 'task_c');
    if (task) task.task_title = '#7 接续现有工作';
  };
  f.files.ctx_c = files;
  return f;
}

test('参照只读资料改脚本即参与实现，文件回执为空且后人统一提交也排除其 Agent', () => {
  for (const files of [[], ['scripts/demo.mjs']]) {
    const f = delayedImplementation(files);
    f.deliver();
    const data = JSON.parse(f.extra[0].body.slice(15));
    assert.deepEqual(data.implementations, ['ctx_c', 'ctx_a']);
    f.record('review', { passedTests: 25 }, '--agent', 'claude');
    assert.throws(() => f.run('review', '--agent', 'claude'), /不独立/);
    const g = delayedImplementation(files);
    g.agents.ctx_c = 'antigravity';
    g.approve();
    assert.match(g.run('merge'), /核对通过/);
    const h = delayedImplementation(files);
    h.specs.ctx_c = '参照只读评审记录，核对结果并交接。';
    if (!files.length) assert.throws(() => h.run('deliver'), /角色证据不足/);
    else assert.throws(() => h.run('deliver'), /待核实/);
  }
});

test('评审报告中的已修复是观察结论；同期提交或文件写入仍与只读角色冲突', () => {
  const f = fixture();
  f.taskOverrides = tasks => {
    const task = tasks.find(t => t.id === 'task_b');
    if (task) task.result = JSON.stringify({ ...JSON.parse(task.result),
      body: '经查，已修复上轮问题。复核证据保存在临时目录，未写入原区。' });
  };
  f.approve();
  assert.match(f.run('merge'), /核对通过/);
  f.files.ctx_b = ['scripts/demo.mjs'];
  assert.throws(() => f.run('merge'), /角色证据冲突/);
  f.files.ctx_b = [];
  f.commits = sha + ' ' + Date.parse('2026-12-10T10:01:15Z') / 1000;
  assert.throws(() => f.run('merge'), /角色证据冲突/);
});

function failedReview({ reported = false, archive = true } = {}) {
  const f = fixture();
  f.pool.unshift({ ...worker('ctx_d'), state: 'failed', terminal: 'sender', host: 'local' });
  f.times = { ctx_a: ['2026-12-10 09:00:00', '2026-12-10T09:10:00Z'],
    ctx_d: ['2026-12-10 09:15:00', '2026-12-10T09:25:00Z'],
    ctx_c: ['2026-12-10 09:30:00', '2026-12-10T10:00:00Z'] };
  const read = f.read;
  const runId = 'run_test', dispatchId = 'ctx_d', taskId = 'task_d', worktreeId = tree(7).id;
  const ids = { runId, dispatchId, taskId };
  const resource = { id: 'wtr_d', worktreeId, ownershipState: 'released', releaseState: 'released',
    terminalHandle: 'sender', endpointId: 'endpoint-d', endpointIncarnation: 'structured:session-d',
    ownerDispatchId: dispatchId, originDispatchId: dispatchId, priorOwnerDispatchIds: [],
    releaseCompletedAt: '2026-12-10 09:25:02', releaseError: null };
  const projection = { ...ids, id: dispatchId, outcome: 'failed', workspace: { id: worktreeId },
    host: { id: 'local' }, provider: { id: 'claude' }, liveness: { verdict: 'exited' },
    stage: { worker: 'failed', dispatch: 'failed', detail: 'settled' },
    resource: { id: 'wtr_d', ownerDispatchId: dispatchId, state: 'released',
      releaseState: 'released', terminalState: 'released' } };
  f.read = (bin, args) => {
    if (bin === 'orca' && args[1] === 'worker-list' && args.includes('--full')) {
      const full = { ...ids, workerState: 'failed', dispatchStatus: 'failed', agentTerminalHandle: 'sender',
        terminalState: 'released', resource: structuredClone(resource), projection: structuredClone(projection) };
      const page = { scope: { source: 'flag', run: runId }, workers: [full] };
      f.listChange?.(full, page);
      return JSON.stringify({ ok: true, result: page });
    }
    const reply = read(bin, args);
    if (bin !== 'orca') return reply;
    const { result } = JSON.parse(reply);
    if (args[1] === 'worker-show' && args.includes('ctx_d')) {
      Object.assign(result.dispatch, { status: 'failed', task_id: taskId, hostScope: { hostId: 'local' },
        processIncarnation: 'structured:session-d' });
      Object.assign(result.worker, { state: 'failed', stage: 'settled', agentTerminalHandle: 'sender', residualResources: [] });
      result.worker.startOptions.resolvedWorktreeId = worktreeId;
      result.projection = structuredClone(projection);
      result.terminalResource = structuredClone(resource);
      f.failChange?.(result);
    }
    if (args[1] === 'task-list') {
      const t = result.tasks.find(x => x.id === 'task_d');
      if (t) {
        t.status = reported ? 'failed' : 'blocked';
        t.result = reported ? JSON.stringify({ ...JSON.parse(t.result), outcome: 'failed' }) : null;
      }
    }
    return JSON.stringify({ ok: true, result });
  };
  if (archive) f.archive();
  return f;
}

test('失败只读旧回执保留在历史，只有退出且后续成功返修才可重新交付、送审和独立核准', () => {
  for (const reported of [false, true]) {
    const f = failedReview({ reported });
    f.record('retry', { retries: 1 });
    assert.match(f.run('retry'), /核对通过/);
    assert.throws(() => f.run('deliver'), /成功返修/);
    f.pool.unshift(worker('ctx_c'));
    f.runId = 'new-round';
    f.owner = () => 'new-round';
    const retry = f.comments.pop();
    retry.created_at = retry.updated_at = '2026-12-10T09:26:00Z';
    f.extra.push(retry);
    f.deliver();
    f.approve();
    assert.deepEqual(JSON.parse(f.extra[1].body.slice(15)).implementations, ['ctx_c', 'ctx_a']);
    assert.match(f.run('merge'), /核对通过/);
    f.pool.splice(2, 1);
    assert.throws(() => f.run('merge'), /记录/);
  }
});

test('失败历史仍活跃、未释放、错派工、写入或无法核实后续实现时拒绝', () => {
  for (const mutate of [
    f => { f.pool[1].liveness = 'live'; },
    f => { f.pool[1].liveness = 'unverifiable'; },
    f => { f.pool[1].terminalState = 'release_unknown'; },
    f => { f.pool[1].terminalState = null; },
    f => { f.pool[1].terminal = 'other'; },
    f => { f.specs.ctx_d = 'miyoo-role implement\n实现功能'; },
    f => { f.specs.ctx_d = '核对情况'; },
    f => { f.files.ctx_d = ['scripts/changed.mjs']; },
    f => { f.commits = sha + ' ' + Date.parse('2026-12-10T09:20:00Z') / 1000; },
    f => { f.times.ctx_c[0] = '2026-12-10 09:18:00'; },
    f => { f.failChange = x => { x.worker.worktreeId = 'repo::other'; }; },
    f => { f.failChange = x => { x.worker.agentTerminalHandle = 'other'; }; },
    f => { f.failChange = x => { x.terminalResource.worktreeId = 'other'; }; },
    f => { f.failChange = x => { x.projection.liveness.verdict = 'live'; }; },
    f => { f.failChange = x => { x.projection.stage.activity = 'working'; }; },
    f => { f.failChange = x => { x.terminalResource.releaseState = 'pending'; }; },
    f => { f.failChange = x => { x.worker.residualResources = ['server']; }; },
    f => { f.failChange = x => { x.dispatch.taskId = 'task_other'; }; },
  ]) {
    const f = failedReview({ reported: true });
    f.pool.unshift(worker('ctx_c'));
    mutate(f);
    assert.throws(() => f.run('deliver'), /执行者|失败|冲突|缺失|回执|归属/, String(mutate));
  }
});

test('依据旧资料的写指令不会被验证动作掩盖，先后顺序与文件清单无关', () => {
  for (const text of [
    '根据上一轮的只读评审结论，调整脚本并验证输出，保留改动交给下一位统一提交。',
    '根据只读核验记录，调整脚本并验证输出，保留改动交给下一位统一提交。',
    '验证输出后修改脚本，参考先前只读审查的建议。',
    '按之前的只读复核，先检查再调整工作流脚本，由负责人提交。',
    '核对结果，把工作流脚本调整好，改动留给下一位提交。',
    '不需要提交，只修改 scripts/workflow.mjs 并检查结果。',
  ]) {
    for (const files of [[], ['scripts/demo.mjs']]) {
      const f = delayedImplementation(files);
      f.specs.ctx_c = 'miyoo-role implement\n' + text;
      f.deliver();
      assert.deepEqual(JSON.parse(f.extra[0].body.slice(15)).implementations, ['ctx_c', 'ctx_a'], text);
      f.record('review', { passedTests: 25 }, '--agent', 'claude');
      assert.throws(() => f.run('review', '--agent', 'claude'), /不独立/, text);
      const g = delayedImplementation(files);
      g.specs.ctx_c = 'miyoo-role implement\n' + text;
      g.agents.ctx_c = 'antigravity';
      g.approve();
      assert.match(g.run('merge'), /核对通过/);

      // 让同类型的假通过回执和全部证据完全匹配，必须在合入点独立拒绝。
      g.agents.ctx_c = 'claude';
      g.extra[0] = f.extra[0];
      const plan = g.comments[0];
      plan.body = f.comments[0].body;
      g.comments.pop();
      g.events = [];
      g.seal();
      g.record('merge');
      const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 20);
      g.verdicts[0].subject = 'MiYoo #7 评审通过 ' +
        hash([7, tree(7).id, plan.id, Date.parse(plan.created_at), hash(plan.body)]);
      assert.throws(() => g.run('merge'), /不独立/, text);
    }
  }
});

test('无角色和无同期文件证据的历史记录保持待核实，不能凭标题或原文补为只读', () => {
  for (const text of ['请改脚本', '不调整脚本', '只读评审', 'Read only', '仅验证']) {
    const f = delayedImplementation([]);
    f.specs.ctx_c = text;
    assert.throws(() => f.run('deliver'), /待核实/);
  }
});

function changeReport(f, id, body) {
  const read = f.read;
  f.read = (bin, args) => {
    const raw = read(bin, args);
    if (bin !== 'orca' || args[1] !== 'task-list') return raw;
    const data = JSON.parse(raw);
    const task = data.result.tasks.find(t => t.id === id);
    if (task?.result) task.result = JSON.stringify({ ...JSON.parse(task.result), body });
    return JSON.stringify(data);
  };
}

test('候选状态、明确否定和转述不算本人写入，正常及失败只读回执都须保留结构化证据', () => {
  for (const body of [
    '经查，已修复上轮问题。复核证据保存在临时目录，未写入原区。',
    '我没有修改脚本，也未提交代码。',
    '我没改过脚本，核对了候选提交。',
    '实现者说：“我已经修改了脚本，待统一提交。”我只做了核对。',
    '我确认实现者已修改脚本，检查通过。',
    '本次修改不是我完成的，我只审查了代码。',
    '我未修改或提交任何代码。',
    '并非我修改脚本，原作者已经修复。',
    '下文引用了“我已经修改了脚本”。',
  ]) {
    const f = fixture();
    changeReport(f, 'task_b', body);
    f.approve();
    assert.match(f.run('merge'), /核对通过/, body);
    const g = failedReview({ reported: true });
    g.pool.unshift(worker('ctx_c'));
    changeReport(g, 'task_d', body);
    g.record('deliver');
    assert.match(g.run('deliver'), /核对通过/, body);
  }
});

test('只读缺证时各种语言的说法都不能放行，证据齐全时仅换报告不改变核准', () => {
  for (const body of [
    '我检查完成后对脚本做了修改。', '我未修改', 'Read only', 'I edited the script.', '変更なし',
    '我已经修改了脚本，供下一位执行者统一提交。',
    '我已经修改了脚本，工作区改动由后续实施者提交。',
    '脚本是我改的，尚未推送。',
    '修改脚本的是我。',
    '调整代码的人是本人。',
    '调整由本人完成，其他人负责提交。',
    '本人核对后修改了代码。',
    '我已对候选脚本做了调整。',
    '我是实现者，测试后已经写入文件。',
    '我先验证输出，随后调整了脚本。',
    '我没有提交，但已修改脚本。',
    '经查，已修复。另一个问题我已经在工作区处理并写入文件。',
    '实现者说：“我已经改过了。”我又改了脚本。',
  ]) {
    const f = fixture();
    f.approve();
    changeReport(f, 'task_b', body);
    assert.match(f.run('merge'), /核对通过/, body);
    f.events = [];
    assert.throws(() => f.run('merge'), /待核实/, body);
    const g = failedReview({ reported: true });
    g.pool.unshift(worker('ctx_c'));
    changeReport(g, 'task_d', body);
    g.record('deliver');
    assert.match(g.run('deliver'), /核对通过/, body);
    g.events = [];
    assert.throws(() => g.run('deliver'), /待核实/, body);
  }
});

test('失败评审退出证明的投影、资源及完整列表逐字段校验，缺失和矛盾均拒绝', () => {
  for (const [side, names] of [
    ['show', ['dispatch.id', 'dispatch.taskId', 'dispatch.task_id', 'dispatch.runId', 'dispatch.assigneeHandle',
      'dispatch.processIncarnation', 'dispatch.hostScope.hostId', 'worker.agentTerminalHandle', 'worker.worktreeId',
      'worker.startOptions.resolvedWorktreeId', 'worker.dispatchId', 'worker.stage', 'worker.residualResources']],
    ['list', ['taskId', 'runId', 'dispatchId', 'agentTerminalHandle', 'terminalState', 'workerState', 'dispatchStatus']],
    ...['show', 'list'].map(side => [side, [
      'projection.id', 'projection.dispatchId', 'projection.runId', 'projection.taskId', 'projection.workspace.id',
      'projection.host.id', 'projection.provider.id', 'projection.liveness.verdict', 'projection.stage.detail',
      'projection.stage.worker', 'projection.stage.dispatch', 'projection.outcome', 'projection.resource.id',
      'projection.resource.ownerDispatchId', 'projection.resource.releaseState', 'projection.resource.terminalState',
      ...['id', 'worktreeId', 'terminalHandle', 'ownerDispatchId', 'originDispatchId', 'endpointIncarnation',
        'endpointId', 'ownershipState', 'releaseState', 'releaseCompletedAt', 'releaseError', 'priorOwnerDispatchIds']
        .map(key => (side === 'show' ? 'terminalResource.' : 'resource.') + key),
    ]]),
  ]) {
    for (const name of names) for (const missing of [false, true]) {
      const f = failedReview({ reported: true });
      f.pool.unshift(worker('ctx_c'));
      f[side === 'show' ? 'failChange' : 'listChange'] = reply => {
        const parts = name.split('.');
        const field = parts.pop();
        const obj = parts.reduce((parent, key) => parent[key], reply);
        if (missing) delete obj[field];
        else obj[field] = 'other';
      };
      assert.throws(() => f.run('deliver'), /冲突|缺失|回执|归属|不符|重复/, side + ' ' + name + ' ' + missing);
    }
  }
});

test('失败评审完整列表分页按派工查找，错 Run、缺页和重复记录不放行', () => {
  for (const change of [
    (worker, page) => { page.scope.run = 'run_other'; },
    (worker, page) => { page.truncated = true; },
    (worker, page) => { page.workers.push(worker); },
    (worker, page) => { page.workers = []; },
  ]) {
    const f = failedReview();
    f.pool.unshift(worker('ctx_c'));
    f.listChange = change;
    assert.throws(() => f.run('deliver'), /Run|分页|重复|冲突/);
  }
});


test('任务书正文、标题和回报只改变措辞时，原机器字段和文件证据仍有效', () => {
  const f = fixture();
  f.approve();
  f.specs.ctx_b += '\n复测例句“我已经修改了脚本”。随后请执行“调整脚本并验证输出”。';
  f.taskOverrides = tasks => {
    const task = tasks[0];
    task.task_title = '无角色说明';
    task.result = JSON.stringify({ ...JSON.parse(task.result), subject: '改动完毕', body: '已修改。' });
  };
  assert.match(f.run('merge'), /核对通过/);
  f.files.ctx_b = ['scripts/demo.mjs'];
  assert.throws(() => f.run('merge'), /角色证据冲突/);
});

// 只有外部服务和远端跟踪回执用替身，文件内容、索引、历史和 HEAD 来自临时 Git。
function gitFixture(t, { failed = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'miyoo-file-proof-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: {
    ...process.env, GIT_CONFIG_GLOBAL: path.join(root, '.git', 'empty-config'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_DATE: '2026-12-10T09:03:00Z', GIT_COMMITTER_DATE: '2026-12-10T09:03:00Z',
  } }).trimEnd();
  const write = (name, contents) => writeFileSync(path.join(root, name), contents);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'MiYoo Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  write('tracked', 'base');
  git('add', 'tracked');
  git('commit', '-qm', 'base');
  const main = git('rev-parse', 'HEAD');
  git('checkout', '-qb', branch);
  write('tracked', 'candidate');
  git('commit', '-qam', '样例 Refs #7');
  const head = git('rev-parse', 'HEAD');
  const f = failed ? failedReview({ reported: true, archive: false }) : fixture();
  const original = f.read;
  f.main = main;
  const target = f.trees[0];
  Object.assign(target, { path: root, head, id: 'repo::' + root });
  Object.assign(target.git, { path: root, head });
  f.read = (bin, args) => {
    if (bin === 'git') {
      if (['--no-optional-locks', 'merge-base', 'ls-tree', 'diff-tree'].includes(args[0]) ||
          (args[0] === 'log' && args[1] !== '--reverse')) return git(...args);
      return original(bin, args).replaceAll(sha, head);
    }
    const raw = original(bin, args);
    return bin === 'orca' ? raw.replaceAll(tree(7).id, 'repo::' + root) : raw;
  };
  return { f, root, git, write, main, head };
}

test('真实 Git 采集索引、跟踪与未跟踪内容，基线遗留差异不算评审者改动', t => {
  const { f, git, write } = gitFixture(t);
  write('tracked', '已有暂存');
  git('add', 'tracked');
  write('tracked', '已有未暂存');
  write('未跟踪 文本', '已有未跟踪');
  f.approve();
  assert.match(f.run('merge'), /核对通过/);
  write('未跟踪 文本', '不同的内容');
  assert.throws(() => f.run('merge'), /已证实文件状态变化/);
});

test('工作区文件不变而仅暂存区改变也拒绝，回报否认不改变判定', t => {
  const { f, git, write } = gitFixture(t);
  write('tracked', '已有差异');
  f.approve();
  changeReport(f, 'task_b', '我从未改过任何文件。');
  git('add', 'tracked');
  assert.throws(() => f.run('merge'), /已证实文件状态变化/);
});

test('未提交、未跟踪、删除、恢复原内容和已提交案例均不放行', t => {
  for (const mutate of [
    ({ write }) => write('tracked', 'other'),
    ({ write }) => write('new file', 'untracked'),
    ({ root }) => rmSync(path.join(root, 'tracked')),
    ({ write, root }) => { rmSync(path.join(root, 'tracked')); write('tracked', 'candidate'); },
    ({ git, write }) => { write('tracked', 'committed'); git('commit', '-qam', 'unexpected'); },
  ]) {
    const sample = gitFixture(t);
    const { f } = sample;
    f.approve();
    mutate(sample);
    assert.throws(() => f.run('merge'), /文件状态变化|待核实/);
  }
});

test('失败退出后独立比较实际文件，后续执行者不能用新版本补造此前的只读结果', t => {
  const { f, write } = gitFixture(t, { failed: true });
  const failed = f.pool.shift();
  const start = f.run('files-before', '--agent', 'claude', '--role', 'review');
  f.pool.unshift(failed);
  f.event(start, '2026-12-10T09:12:00Z', 5);
  write('tracked', 'review wrote this');
  assert.throws(() => f.run('files-after'), /已证实文件状态变化/);
  f.pool.unshift(worker('ctx_c'));
  assert.throws(() => f.run('deliver'), /待核实/);
});

test('角色标记、空清单、错误版本或另一任务的封存记录均不能批准本次合入', () => {
  const update = (e, changes) => { e.body = 'miyoo-files ' + JSON.stringify({ ...JSON.parse(e.body.slice(12)), ...changes }); };
  for (const mutate of [
    f => { f.events = []; },
    f => { f.events.push({ ...f.events[0], id: 199 }); },
    f => { f.events[0].updated_at = '2026-12-10T11:00:00Z'; },
    f => { f.events[0].user.login = 'other'; },
    f => { f.events[0].created_at = f.events[0].updated_at = '2026-12-10T10:00:00Z'; },
    f => { f.comments[0].created_at = f.comments[0].updated_at = '2026-12-10T10:01:20Z'; },
    ...['dispatch', 'receipt', 'workspace', 'base', 'issue', 'sha', 'state', 'before', 'start']
      .map(key => f => update(f.events[0], { [key]: 'other' })),
  ]) {
    const f = fixture();
    f.approve();
    mutate(f);
    assert.throws(() => f.run('merge'), /待核实|文件证据/);
  }
});

test('历史人工核验须用派工期间的真实差异，不能以别的提交或普通评论替代', t => {
  const { f, head, main } = gitFixture(t);
  f.specs.ctx_a = 'Legacy description';
  f.cutoff = '1800000000';
  let proof;
  assert.throws(() => f.run('deliver'), e => {
    proof = JSON.parse(e.message.split('\nmiyoo-workflow ')[1]);
    return proof.action === 'role' && proof.dispatch === 'ctx_a';
  });
  f.extra = [comment({ ...proof, commit: main })];
  assert.throws(() => f.run('deliver'), /待核实/);
  f.extra = [comment({ ...proof, commit: head })];
  assert.deepEqual(f.record('deliver').implementations, ['ctx_a']);
  assert.match(f.run('deliver'), /核对通过/);
});

test('实际文件改变，即使报告否认且后续由他人提交，也不能封存为失败只读', t => {
  const { f, write, git } = gitFixture(t, { failed: true });
  const failed = f.pool.shift();
  const before = f.run('files-before', '--agent', 'claude', '--role', 'review');
  f.pool.unshift(failed);
  f.event(before, '2026-12-10T09:12:00Z', 5);
  changeReport(f, 'task_d', '未改文件');
  write('tracked', 'changed by someone during review');
  git('add', 'tracked');
  assert.throws(() => f.run('files-after'), /已证实文件状态变化/);
  git('commit', '-qm', 'later handoff');
  f.pool.unshift(worker('ctx_c'));
  assert.throws(() => f.run('deliver'), /待核实|不一致/);
});

test('只核对单次派工不跳过完整门禁，原始记录未采集不得伪补只读', () => {
  const f = fixture();
  f.approve();
  f.events = [];
  assert.match(f.run('files-check', '--dispatch', 'ctx_a'), /仅核对该派工/);
  assert.throws(() => f.run('files-check', '--dispatch', 'ctx_unknown'), /待核实/);
  assert.throws(() => f.run('files-check', '--dispatch', 'ctx_b'), /待核实/);
  assert.throws(() => f.run('merge'), /待核实/);
});

function measure({ git, root, head }) {
  return fileState(git, { workspace: { path: root }, branch, head });
}

function prepareIgnored(sample) {
  const { root, git, write } = sample;
  const mkdir = dir => mkdirSync(path.join(root, dir), { recursive: true });
  mkdir('node_modules/.cache');
  mkdir('.artifacts/nested');
  mkdir('nested');
  write('.gitignore', 'node_modules/\n.artifacts/\n*.log\n');
  write('nested/.gitignore', 'data/\n');
  mkdir('nested/data');
  write('.git/info/exclude', 'ignored-script.mjs\n');
  write('.git/global-rules', '.hidden/\n');
  // 该命令仅改变临时 Git 仓中专用的测试配置。
  git('config', '--file', '.git/empty-config', 'core.excludesFile', path.join(root, '.git/global-rules'));
  mkdir('.hidden');
  for (const file of ['ignored-script.mjs', '.hidden/plain', '.artifacts/nested/noext',
    'node_modules/.cache/tool', 'nested/data/.bytes', 'run.log']) {
    assert.equal(git('check-ignore', '--', file), file);
  }
}

test('全树快照覆盖本地、全局、嵌套和目录忽略规则，已有生成物允许作为基线', t => {
  const sample = gitFixture(t);
  const { root, write, git, head } = sample;
  const clean = measure(sample);
  assert.match(clean, /^wt2:/);
  assert.equal(clean.split('.')[0], commitState(git, head));
  prepareIgnored(sample);
  const tracked = measure(sample);
  write('.git/info/exclude', 'ignored-script.mjs\nother\n');
  assert.equal(measure(sample), tracked);
  for (const file of ['ignored-script.mjs', '.hidden/plain', '.artifacts/nested/noext',
    'node_modules/.cache/tool', 'nested/data/.bytes', 'run.log']) {
    const before = measure(sample);
    write(file, Buffer.from([0, 1, 255]));
    const baseline = measure(sample);
    assert.notEqual(baseline, before);
    assert.equal(measure(sample), baseline);
    write(file, Buffer.from([0, 2, 255]));
    assert.notEqual(measure(sample), baseline);
  }
  const original = path.join(root, 'run.log');
  let baseline = measure(sample);
  write('other', Buffer.from([0, 2, 255]));
  renameSync(path.join(root, 'other'), original);
  assert.notEqual(measure(sample), baseline, '同字节的替换也要可见');
  baseline = measure(sample);
  renameSync(original, path.join(root, 'renamed.log'));
  assert.notEqual(measure(sample), baseline);
  baseline = measure(sample);
  rmSync(path.join(root, 'renamed.log'));
  assert.notEqual(measure(sample), baseline);
  baseline = measure(sample);
  mkdirSync(path.join(root, '.artifacts', 'empty'));
  assert.notEqual(measure(sample), baseline);
});

test('忽略路径写入阻断普通评审封存、阶段、合入与逐派工复查；旧格式不能改前缀冒充新摘要', t => {
  const sample = gitFixture(t);
  const { f, write } = sample;
  prepareIgnored(sample);
  write('.artifacts/nested/noext', 'existing');
  f.plan();
  f.pool.unshift(worker('ctx_b'));
  changeReport(f, 'task_b', 'I did not change any files.');
  write('ignored-script.mjs', 'new');
  for (const action of ['files-after', 'code-review', 'files-check']) {
    assert.throws(() => f.run(action, '--dispatch', 'ctx_b'), /已证实文件状态变化/);
  }
  const good = gitFixture(t);
  prepareIgnored(good);
  good.write('node_modules/.cache/tool', 'preexisting');
  good.f.approve();
  assert.match(good.f.run('merge'), /核对通过/);
  assert.match(good.f.run('files-check', '--dispatch', 'ctx_b'), /仅核对/);
  const plan = good.f.comments[0];
  const original = plan.body;
  plan.body = original.replace('wt2:', '');
  assert.throws(() => good.f.run('files-check', '--dispatch', 'ctx_b'), /待核实/);
  plan.body = original.replace(/wt2:[a-f0-9]{64}/, 'wt2:' + 'a'.repeat(64));
  assert.throws(() => good.f.run('files-check', '--dispatch', 'ctx_b'), /文件状态变化|待核实/);
  plan.body = original;
  good.write('node_modules/.cache/tool', 'other');
  assert.throws(() => good.f.run('merge'), /已证实文件状态变化/);
  assert.throws(() => good.f.run('files-check', '--dispatch', 'ctx_b'), /已证实文件状态变化/);
});

test('失败只读忽略路径变动不能封存，也不能借后续派工或 Git 树重建放行', t => {
  const sample = gitFixture(t, { failed: true });
  const { f, write } = sample;
  prepareIgnored(sample);
  const failed = f.pool.shift();
  const start = f.run('files-before', '--agent', 'claude', '--role', 'review');
  f.pool.unshift(failed);
  f.event(start, '2026-12-10T09:12:00Z', 5);
  write('ignored-script.mjs', 'new');
  assert.throws(() => f.seal('2026-12-10T09:25:10Z', 6), /已证实文件状态变化/);
  f.pool.unshift(worker('ctx_c'));
  assert.throws(() => f.run('deliver'), /待核实/);

  // 已合法封存的历史即使原来跟 Git 树完全一致，也不得忽略后续新增文件。
  const clean = gitFixture(t, { failed: true });
  clean.write('.git/info/exclude', 'ignored-script.mjs\n');
  clean.f.archive();
  clean.f.pool.unshift(worker('ctx_c'));
  clean.f.record('deliver');
  assert.match(clean.f.run('deliver'), /核对通过/);
  clean.write('ignored-script.mjs', 'changed later');
  assert.throws(() => clean.f.run('deliver'), /待核实/);
});

test('链接仅核对自身，内部硬链接可采集；外部硬链接和不完整覆盖须人工核实且不泄漏路径', t => {
  const sample = gitFixture(t);
  const { root, write } = sample;
  prepareIgnored(sample);
  const outside = mkdtempSync(path.join(tmpdir(), 'miyoo-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const external = path.join(outside, 'private-value');
  writeFileSync(external, 'before');
  const link = path.join(root, '.hidden', 'pointer');
  symlinkSync(outside, link);
  symlinkSync('.', path.join(root, 'node_modules', 'cycle'));
  const state = measure(sample);
  writeFileSync(external, 'after');
  assert.equal(measure(sample), state);
  rmSync(link);
  symlinkSync(path.join(outside, 'missing'), link);
  assert.notEqual(measure(sample), state);
  const linked = path.join(root, '.hidden', 'private-value');
  write('run.log', 'inside');
  linkSync(path.join(root, 'run.log'), linked);
  assert.equal(measure(sample), measure(sample));
  rmSync(linked);
  const refused = () => assert.throws(() => measure(sample), e =>
    /待核实/.test(e.message) && !e.message.includes('private-value') && !e.message.includes(root));
  linkSync(external, linked);
  refused();
  rmSync(linked);
  execFileSync('mkfifo', [linked]);
  refused();
  rmSync(linked);
  if (process.getuid?.() !== 0) {
    mkdirSync(linked);
    chmodSync(linked, 0);
    try { refused(); } finally { chmodSync(linked, 0o700); }
    rmSync(linked, { recursive: true });
    write('.hidden/private-value', 'confidential');
    chmodSync(linked, 0);
    try { refused(); } finally { chmodSync(linked, 0o600); }
    rmSync(linked);
  }
  mkdirSync(path.join(linked, '.git'), { recursive: true });
  refused();
  rmSync(linked, { recursive: true });
  sample.git('init', '-q', '--bare', linked);
  refused();
  rmSync(linked, { recursive: true });
  mkdirSync(path.join(linked, ...Array(130).fill('d')), { recursive: true });
  refused();
});

test('跨提交复核只重建旧跟踪部分，现存忽略目录必须仍能与历史全量摘要对应', t => {
  const sample = gitFixture(t, { failed: true });
  const { f, write, git, head } = sample;
  write('.git/info/exclude', 'generated/\n');
  mkdirSync(path.join(sample.root, 'generated'));
  write('generated/value', 'preexisting');
  f.archive();
  f.pool.unshift(worker('ctx_c'));
  write('tracked', 'new implementation');
  git('commit', '-qam', '调整样例 Refs #7');
  const latest = git('rev-parse', 'HEAD');
  f.trees[0].head = f.trees[0].git.head = latest;
  const read = f.read;
  f.read = (bin, args) => {
    const result = read(bin, args);
    return bin === 'git' && ['for-each-ref', 'ls-remote'].includes(args[0]) ? result.replaceAll(head, latest) : result;
  };
  f.record('deliver');
  assert.match(f.run('deliver'), /核对通过/);
  write('generated/value', 'changed');
  assert.throws(() => f.run('deliver'), /待核实/);
  assert.throws(() => f.run('files-check', '--dispatch', 'ctx_d'), /待核实/);
});

function moveMain(git, shaForTree, parents, message) {
  const treeId = git('rev-parse', shaForTree + '^{tree}');
  const args = ['commit-tree', treeId, ...parents.flatMap(p => ['-p', p]), '-m', message];
  const next = git(...args);
  git('update-ref', 'refs/heads/main', next);
  return next;
}

test('评审期间 main 仅往前推进时，files-after、code-review、files-check、merge 与合入后 in-review 均正常通过', t => {
  const sample = gitFixture(t);
  const { f, git, main, head } = sample;
  f.plan();
  f.pool.unshift({ ...worker('ctx_b'), state: 'ready', liveness: 'live', terminalState: 'active' });
  const read = f.read;
  f.read = (bin, args) => {
    const reply = read(bin, args);
    if (bin !== 'orca' || f.pool[0].state !== 'ready') return reply;
    const value = JSON.parse(reply);
    if (args[1] === 'worker-show' && args.includes('ctx_b')) {
      Object.assign(value.result.worker, { stage: 'input_accepted', state: 'ready' });
      Object.assign(value.result.dispatch, { status: 'dispatched', completedAt: null });
    }
    if (args[1] === 'task-list') Object.assign(value.result.tasks[0], { status: 'dispatched', result: null });
    return JSON.stringify(value);
  };
  const advanced = moveMain(git, main, [main], 'other PR merged');
  f.main = advanced;
  assert.match(f.run('code-review'), /核对通过/);
  f.pool[0] = worker('ctx_b');
  f.seal();
  assert.match(f.run('code-review'), /核对通过/);
  assert.match(f.run('files-check', '--dispatch', 'ctx_b'), /仅核对/);
  f.phase('code-review', 'Code Review', '代码评审中');
  f.record('merge');
  assert.match(f.run('merge'), /核对通过/);
  const merged = moveMain(git, head, [advanced, head], 'merge #7');
  f.main = merged;
  f.record('in-review');
  assert.match(f.run('in-review'), /核对通过/);
});

test('只读核验与失败评审期间 main 前进时，files-after 与 deliver 均正常封存并通过', t => {
  // 1) 最新派工为只读（verify），期间 main 推进后 files-after 与 deliver 仍可通过
  const sample = gitFixture(t);
  const { f, git, main } = sample;
  const open = f.run('files-before', '--agent', 'claude', '--role', 'verify');
  f.pool.unshift(worker('ctx_d'));
  f.specs.ctx_d = 'miyoo-role verify\n仅核验实现与测试，不修改文件';
  f.times = { ctx_a: ['2026-12-10 09:00:00', '2026-12-10T09:30:00Z'],
    ctx_d: ['2026-12-10 10:00:01', '2026-12-10T10:00:03Z'] };
  f.event(open, '2026-12-10T10:00:00Z', 5);
  f.main = moveMain(git, main, [main], 'other PR merged during verify');
  f.seal('2026-12-10T10:00:04Z', 6);
  f.record('deliver');
  assert.match(f.run('deliver'), /核对通过/);

  // 2) 失败只读评审期间 main 前进，files-after 封存后返修提交再 deliver 仍可通过
  const failed = gitFixture(t, { failed: true });
  const prior = failed.f.pool.shift();
  const before = failed.f.run('files-before', '--agent', 'claude', '--role', 'review');
  failed.f.pool.unshift(prior);
  failed.f.event(before, '2026-12-10T09:12:00Z', 5);
  failed.f.main = moveMain(failed.git, failed.main, [failed.main], 'other PR merged during failed review');
  failed.f.seal('2026-12-10T09:25:10Z', 6);
  failed.f.pool.unshift(worker('ctx_c'));
  failed.write('tracked', 'reworked');
  failed.git('commit', '-qam', '返修 Refs #7');
  const latest = failed.git('rev-parse', 'HEAD');
  failed.f.trees[0].head = failed.f.trees[0].git.head = latest;
  const read = failed.f.read;
  failed.f.read = (bin, args) => {
    const res = read(bin, args);
    return bin === 'git' && ['for-each-ref', 'ls-remote'].includes(args[0]) ? res.replaceAll(failed.head, latest) : res;
  };
  failed.f.record('deliver');
  assert.match(failed.f.run('deliver'), /核对通过/);
});

test('main 前进场景下，基线被改写、缺 files-before、评审期改文件及重复封存均仍拒绝且附修复提示', t => {
  // 1) 基线被改写（非祖先）拒绝
  const rewrittenSample = gitFixture(t);
  rewrittenSample.f.plan();
  rewrittenSample.f.pool.unshift(worker('ctx_b'));
  const rewritten = moveMain(rewrittenSample.git, rewrittenSample.main, [], 'rewritten main');
  rewrittenSample.f.main = rewritten;
  assert.throws(() => rewrittenSample.f.run('files-after'), /待核实.*祖先.*重新 deliver/);
  assert.throws(() => rewrittenSample.f.run('code-review'), /送审.*重新 deliver/);
  assert.throws(() => rewrittenSample.f.run('files-check', '--dispatch', 'ctx_b'), /待核实.*祖先/);
  assert.throws(() => rewrittenSample.f.run('merge'), /待核实.*祖先.*重新 deliver/);

  const expectedConflictReason = /待核实：ctx_b 缺少匹配的同期文件记录或记录冲突。核对送审快照、派工和原单；若尚未续派且前置记录有效，用 files-after 采集，不能事后补造。/;

  // 2) 单变量：仅缺 files-before（review.fileState 缺失，events 保持原样）在 files-after 与 merge 均按具体原因拒绝
  const missingBeforeSeal = gitFixture(t);
  missingBeforeSeal.f.plan();
  missingBeforeSeal.f.pool.unshift(worker('ctx_b'));
  missingBeforeSeal.f.main = moveMain(missingBeforeSeal.git, missingBeforeSeal.main, [missingBeforeSeal.main], 'main forward');
  const beforeSealBody = JSON.parse(missingBeforeSeal.f.comments[0].body.slice(15));
  delete beforeSealBody.fileState;
  missingBeforeSeal.f.comments[0].body = 'miyoo-workflow ' + JSON.stringify(beforeSealBody);
  assert.throws(() => missingBeforeSeal.f.run('files-after'), expectedConflictReason);

  const missingBeforeMerge = gitFixture(t);
  missingBeforeMerge.f.plan();
  missingBeforeMerge.f.pool.unshift(worker('ctx_b'));
  missingBeforeMerge.f.main = moveMain(missingBeforeMerge.git, missingBeforeMerge.main, [missingBeforeMerge.main], 'main forward');
  missingBeforeMerge.f.seal();
  missingBeforeMerge.f.phase('code-review', 'Code Review', '代码评审中');
  missingBeforeMerge.f.record('merge');
  const beforeMergeBody = JSON.parse(missingBeforeMerge.f.comments[0].body.slice(15));
  delete beforeMergeBody.fileState;
  missingBeforeMerge.f.comments[0].body = 'miyoo-workflow ' + JSON.stringify(beforeMergeBody);
  assert.equal(missingBeforeMerge.f.events.length, 1);
  assert.throws(() => missingBeforeMerge.f.run('merge'), expectedConflictReason);

  // 3) 评审期间文件被改仍拒绝（即使 main 前进）
  const dirtySealSample = gitFixture(t);
  dirtySealSample.f.plan();
  dirtySealSample.f.pool.unshift(worker('ctx_b'));
  dirtySealSample.f.main = moveMain(dirtySealSample.git, dirtySealSample.main, [dirtySealSample.main], 'main forward');
  dirtySealSample.write('tracked', 'modified during review');
  assert.throws(() => dirtySealSample.f.run('files-after'), /已证实文件状态变化：ctx_b 前后文件、目录或暂存区状态不一致/);

  const dirtyMergeSample = gitFixture(t);
  dirtyMergeSample.f.plan();
  dirtyMergeSample.f.pool.unshift(worker('ctx_b'));
  dirtyMergeSample.f.main = moveMain(dirtyMergeSample.git, dirtyMergeSample.main, [dirtyMergeSample.main], 'main forward');
  dirtyMergeSample.f.seal();
  dirtyMergeSample.f.phase('code-review', 'Code Review', '代码评审中');
  dirtyMergeSample.f.record('merge');
  dirtyMergeSample.write('tracked', 'modified before merge');
  assert.throws(() => dirtyMergeSample.f.run('merge'), /已证实文件状态变化：ctx_b 前后文件、目录或暂存区状态不一致/);

  // 4) 同 SHA / 同 before 仅允许一次封存：CLI 二次 files-after（!end.length）与注入双 seal 均被拒
  const sealSample = gitFixture(t);
  sealSample.f.plan();
  sealSample.f.pool.unshift(worker('ctx_b'));
  sealSample.f.main = moveMain(sealSample.git, sealSample.main, [sealSample.main], 'main forward');
  sealSample.f.seal();
  assert.throws(() => sealSample.f.run('files-after'), expectedConflictReason);
  sealSample.f.phase('code-review', 'Code Review', '代码评审中');
  sealSample.f.record('merge');
  assert.match(sealSample.f.run('merge'), /核对通过/);

  // 注入第二条同 before、不同 dispatch 的 seal 评论：end.length === 1 仍成立，专门命中 rows.filter(...phase==='after' && data.before===before.id).length === 1
  const firstSealData = JSON.parse(sealSample.f.events[0].body.slice('miyoo-files '.length));
  sealSample.f.event('miyoo-files ' + JSON.stringify({ ...firstSealData, dispatch: 'ctx_other' }), '2026-12-10T10:01:46Z', 103);
  assert.throws(() => sealSample.f.run('merge'), expectedConflictReason);
  sealSample.f.events.pop();
  assert.match(sealSample.f.run('merge'), /核对通过/);

  // 5) 封存时间晚于评审完成（r.completed <= seal.created）单规则校验：早于完成时间时 merge 被拒
  sealSample.f.events[0].created_at = sealSample.f.events[0].updated_at = '2026-12-10T10:01:30Z';
  assert.throws(() => sealSample.f.run('merge'), expectedConflictReason);
  sealSample.f.events[0].created_at = sealSample.f.events[0].updated_at = '2026-12-10T10:01:45Z';
  assert.match(sealSample.f.run('merge'), /核对通过/);
});

function sharedFixture(busy = 3) {
  const f = fixture();
  f.trees[0].workspaceStatus = 'todo';
  f.rows = [row(7, 'ready', 'Ready'), ...Array.from({ length: busy }, (_, i) => row(i + 1))];
  f.shared = [];
  f.pauses = new Map();
  f.lastEvent = 2;
  f.now = Math.floor(Date.now() / 1000) * 1000;
  for (const n of [15, 16]) {
    const issue = row(n);
    issue.labels.nodes.push({ name: 'blocked' });
    issue.lastEditedAt = null;
    f.rows.push(issue);
  }
  const original = f.read;
  f.read = (bin, args) => {
    const id = Number(args[1]?.match(/issues\/(15|16)\//)?.[1]);
    if (bin === 'gh' && id) {
      if (args[1].includes('/events')) return JSON.stringify([[{ event: 'labeled', id: f.lastEvent,
        label: { name: 'blocked' }, created_at: new Date(f.now - 60000).toISOString() }]]);
      return JSON.stringify([f.pauses.has(id) ? [f.pauses.get(id)] : []]);
    }
    const raw = original(bin, args);
    if (bin !== 'orca') return raw;
    const data = JSON.parse(raw);
    if (args[0] === 'worktree') Object.assign(data.result.worktrees.at(-1), { id: 'repo::main', hostId: 'local' });
    if (args[0] === 'agent' && args.includes('id:repo::main')) Object.assign(data.result, {
      agents: f.shared, truncated: !!f.partial });
    return JSON.stringify(data);
  };
  f.reconcile = () => {
    assert.throws(() => f.run('audit'), e => {
      for (const line of e.message.split('\n').filter(s => s.startsWith('miyoo-workflow '))) {
        const data = JSON.parse(line.slice(15));
        assert.ok(!('sha' in data || 'after' in data || 'role' in data));
        const time = new Date(f.now - 5000).toISOString();
        f.pauses.set(data.issue, { ...comment({ ...data, cause: data.issue === 15 ? 'technical' : 'user',
          reason: '暂停依据', resumeWhen: '阻塞解除后重新取席', expiresAt: new Date(f.now + 3600000).toISOString() }),
        created_at: time, updated_at: time });
      }
      return f.pauses.size === 2;
    });
  };
  return f;
}

test('无区暂停先对账再释放：3+2 可再领一单，4+2 不可领，5 真在途仍拒绝', () => {
  for (const count of [3, 4, 5]) {
    const f = sharedFixture(count);
    assert.throws(() => f.run('audit'), /执行超出四席[\s\S]*pause-shared/);
    assert.throws(() => workflow(['audit', '15'], f.read), /pause-shared/);
    assert.throws(() => f.run('claim'), /四席/);
    f.reconcile();
    if (count === 5) {
      assert.throws(() => f.run('audit'), /四席/);
      assert.throws(() => f.run('claim'), /四席/);
      continue;
    }
    assert.match(workflow(['audit', '15'], f.read), /已核实释放/);
    f.record('claim');
    if (count === 3) assert.match(f.run('claim'), /通过/);
    else assert.throws(() => f.run('claim'), /无可用席位/);
    assert.throws(() => workflow(['resume', '16', '--run', 'r'], f.read, f.owner), /缺少原工作区/);
  }
});

test('无区暂停不能靠标签、过期或被改记录释放，主区活动、重新派工、缺页和状态回改都阻止', () => {
  for (const mutate of [
    f => { f.pauses.get(15).user.login = 'other'; },
    f => { f.pauses.get(15).updated_at = new Date(f.now).toISOString(); },
    f => { f.pauses.delete(15); },
    f => { f.pauses.set(15, f.pauses.get(16)); },
    f => { f.lastEvent++; },
    f => { f.rows.at(-2).body += '改动'; },
    f => { f.rows.at(-2).labels.nodes.pop(); },
    f => { f.partial = true; },
    f => { f.shared = [{ hostId: 'local', worktreeId: 'repo::main', state: 'working', orcaSessionId: 'new', updatedAt: f.now }]; },
    f => { f.pool.push({ ...worker('ctx_other'), workspace: 'repo::main', state: 'ready', liveness: 'live' }); },
    f => { f.pool.push({ ...worker('ctx_new'), workspace: 'repo::main' }); },
    ...[{ claimSettled: false }, { released: false }, { stopped: false }, { reason: '' }, { resumeWhen: '' },
      { expiresAt: '2001-01-01T00:00:00Z' }].map(change => f => {
      const e = f.pauses.get(15);
      e.body = 'miyoo-workflow ' + JSON.stringify({ ...JSON.parse(e.body.slice(15)), ...change });
    }),
  ]) {
    const f = sharedFixture();
    f.reconcile();
    f.record('claim');
    mutate(f);
    assert.throws(() => f.run('claim'), /四席|主区|无法归单|无可用席位/, String(mutate));
  }
});

// 切换前旧 Run 的派工与切换后同版重审分开计时，不用机器当前时间决定迁移资格。
function migrationFixture(state = 'succeeded') {
  const f = fixture();
  const original = f.read;
  const date = '2026-12-12T16:29:49Z';
  f.anchor = { id: 7655588595, body: '切换原始依据', issue_url: 'https://api.github.com/repos/zhoujieh/miyoo-ux-canvas/issues/27',
    user: { login: 'zhoujieh' }, author_association: 'OWNER', created_at: date, updated_at: date };
  f.runs.ctx_c = 'run_old';
  f.pool.push({ ...worker('ctx_c'), state, host: 'local', terminal: 'sender' });
  f.specs.ctx_c = '历史任务';
  f.times = { ctx_c: ['2026-12-10 09:00:00', '2026-12-10T09:10:00Z'],
    ctx_a: ['2026-12-13 09:00:00', '2026-12-13T10:00:00Z'],
    ctx_b: ['2026-12-13 10:01:10', '2026-12-13T10:01:40Z'] };
  f.taskOverrides = tasks => {
    const old = tasks.find(t => t.id === 'task_c');
    if (old && state !== 'succeeded') {
      old.status = state === 'stopped' ? 'blocked' : 'failed';
      old.result = state === 'stopped' ? null : JSON.stringify({ ...JSON.parse(old.result), outcome: 'failed' });
    }
  };
  f.read = (bin, args) => {
    if (bin === 'gh' && args[1].includes('issues/comments/')) return JSON.stringify(f.anchor);
    const raw = original(bin, args);
    if (bin !== 'orca') return raw;
    if (args[1] === 'inbox') return raw.replaceAll('2026-12-10', '2026-12-13');
    if (args[1] === 'worker-show' && args.includes('ctx_c')) {
      const info = JSON.parse(raw);
      const { worker: w, dispatch: d, terminalResource: r } = info.result;
      const status = state === 'succeeded' ? 'completed' : 'failed';
      Object.assign(w, { state, stage: state === 'stopped' ? 'process_stopped' : 'settled', residualResources: [] });
      Object.assign(d, { status, task_id: d.taskId, createdAt: d.dispatchedAt, hostScope: { hostId: 'local' } });
      Object.assign(r, { id: 'resource', originDispatchId: d.id, priorOwnerDispatchIds: [],
        ownershipState: 'released', releaseState: 'released', releaseCompletedAt: d.completedAt, releaseError: null });
      info.result.projection = { id: d.id, dispatchId: d.id, taskId: d.taskId, runId: d.runId, outcome: state,
        workspace: { id: w.worktreeId }, host: { id: 'local' }, liveness: { verdict: 'exited' },
        stage: { worker: state, dispatch: status, detail: w.stage, activity: 'unknown' },
        resource: { id: r.id, ownerDispatchId: d.id, releaseState: 'released', terminalState: 'released', state: 'released' } };
      f.edit?.(info.result);
      return JSON.stringify(info);
    }
    if (args[1] === 'worker-list' && args.includes('run_old')) {
      const { worker, dispatch, terminalResource, projection } =
        JSON.parse(f.read('orca', ['orchestration', 'worker-show', '--dispatch', 'ctx_c'])).result;
      projection.resource = { state: 'released' };
      const full = { dispatchId: dispatch.id, runId: dispatch.runId, taskId: dispatch.taskId, projection, resource: terminalResource,
        workerState: worker.state, dispatchStatus: dispatch.status, agentTerminalHandle: 'sender', terminalState: 'released' };
      f.editList?.(full);
      return JSON.stringify({ ok: true, result: { scope: { source: 'flag', run: 'run_old' }, workers: [full] } });
    }
    return raw;
  };
  const record = f.record;
  f.record = (...args) => {
    const data = record(...args);
    const e = f.comments.at(-1);
    e.created_at = e.updated_at = e.created_at.replace('2026-12-10', '2026-12-13');
    return data;
  };
  f.reconcile = (extra = {}) => {
    f.record('legacy', extra, '--dispatch', 'ctx_c');
    const entry = f.comments.pop();
    entry.created_at = entry.updated_at = '2026-12-12T16:30:00Z';
    f.extra.push(entry);
    return entry;
  };
  const deliver = f.deliver;
  f.deliver = () => {
    deliver();
    f.extra.at(-1).created_at = f.extra.at(-1).updated_at = '2026-12-13T10:00:05Z';
  };
  f.seal = () => f.event(f.run('files-after'), '2026-12-13T10:01:45Z', 102);
  return f;
}

test('历史迁移：#17 无标记、#28 失败和停止、#27 缺同期快照仅排除该类型，重新独立评审后可合入', () => {
  for (const state of ['succeeded', 'failed', 'stopped', 'review']) {
    const f = migrationFixture(state === 'review' ? 'succeeded' : state);
    if (state === 'review') f.specs.ctx_c = 'miyoo-role review';
    assert.throws(() => f.run('deliver'), /角色证据|退出|文件/);
    f.reconcile();
    assert.match(f.run('legacy', '--dispatch', 'ctx_c'), /legacy/);
    f.deliver();
    assert.match(f.run('deliver'), /通过/);
    assert.deepEqual(JSON.parse(f.extra.at(-1).body.slice(15)).implementations, ['ctx_a']);
    f.approve();
    assert.match(f.run('merge'), /通过/);
    f.specs.ctx_c += '\n被替换';
    assert.throws(() => f.run('merge'), /待核实/);
  }
});

test('历史迁移只认可仓主逐笔核实，切换、任务、身份、资源及原始证据缺项或冲突均拒绝', () => {
  for (const mutate of [
    f => { f.anchor.updated_at = '2026-12-13T11:00:00Z'; },
    f => { f.anchor.id++; },
    f => { f.anchor.body = '已被改写'; },
    f => { f.anchor.user.login = 'other'; },
    f => { f.anchor.created_at = f.anchor.updated_at = '2026-12-13T10:00:00Z'; },
    f => { f.pool.at(-1).liveness = 'unverifiable'; },
    f => { f.edit = info => { info.terminalResource.releaseError = 'busy'; }; },
    f => { f.edit = info => { info.projection.stage.activity = 'working'; }; },
    f => { f.edit = info => { info.dispatch.processIncarnation = 'other'; }; },
    f => { f.editList = w => { w.resource.ownerDispatchId = 'ctx_b'; }; },
    f => { f.editList = w => { w.resource.releaseError = 'busy'; }; },
    f => { f.editList = w => { w.projection.taskId = 'task_other'; }; },
    f => { f.editList = w => { w.runId = 'run_other'; }; },
    f => { f.files.ctx_c = ['x']; },
    f => { f.extra[0].updated_at = '2026-12-12T16:31:00Z'; },
    f => { f.extra[0].user.login = 'other'; },
    f => { f.extra.splice(1, 0, { ...f.extra[0], id: 2 }); },
    f => { f.commits += '\n' + base + ' 1796892601'; },
    ...['boundary', 'dispatch', 'issue', 'workspace', 'taskProof', 'receiptProof', 'original', 'agent', 'role', 'sha', 'base']
      .map(field => f => { f.extra[0].body = 'miyoo-workflow ' + JSON.stringify({
        ...JSON.parse(f.extra[0].body.slice(15)), [field]: 'other' }); }),
  ]) {
    const f = migrationFixture();
    f.reconcile();
    f.deliver();
    mutate(f);
    assert.throws(() => f.run('deliver'), /缺证|缺失|待核实|冲突|角色证据|未确认/, String(mutate));
  }
  const f = migrationFixture();
  f.times.ctx_c = ['2026-12-12 16:29:49', '2026-12-12T16:29:55Z'];
  f.cutoff = '9999999999';
  assert.throws(() => f.run('legacy', '--dispatch', 'ctx_c'), /缺证/);
  assert.throws(() => f.run('deliver'), /角色证据/);
  f.specs.ctx_c = 'miyoo-role review';
  assert.throws(() => f.run('deliver'), /文件/);
});

test('旧派工不能冒充成功实施或独立通过，同类型仅可辅助', () => {
  for (const state of ['failed', 'stopped']) {
    const f = migrationFixture(state);
    f.pool.reverse();
    f.times.ctx_a = ['2026-12-10 08:59:00', '2026-12-10T09:00:00Z'];
    f.reconcile();
    assert.throws(() => f.run('deliver'), /成功返修/);
  }
  for (const state of ['failed', 'stopped', 'succeeded']) {
    const f = migrationFixture(state);
    f.agents.ctx_c = 'claude';
    f.reconcile();
    f.deliver();
    f.record('review', { passedTests: 25 }, '--agent', 'claude');
    assert.throws(() => f.run('review', '--agent', 'claude'), /不独立/);
    f.comments = [];
    f.plan(true);
    f.pool.unshift(worker('ctx_b'));
    f.seal();
    f.phase('code-review', 'Code Review', '代码评审中');
    f.record('merge');
    assert.throws(() => f.run('merge'), /辅助/);
  }
  for (const state of ['failed', 'stopped', 'succeeded']) {
    const f = migrationFixture(state);
    f.pool.shift();
    f.commits = sha + ' ' + Date.parse('2026-12-10T09:05:00Z') / 1000;
    f.reconcile({ commit: sha });
    if (state !== 'succeeded') assert.throws(() => f.run('deliver'), /提交缺少/);
    else {
      f.deliver();
      assert.match(f.run('deliver'), /通过/);
      f.delta = '';
      assert.throws(() => f.run('deliver'), /提交缺少/);
    }
  }
});

test('无区复工回 Ready 后重新持锁取席，主区重入、重复工作区或无空席时拒绝', () => {
  for (const count of [3, 4]) {
    const f = sharedFixture(count);
    f.reconcile();
    f.trees = [];
    f.pool = [];
    f.extra.push(comment({ action: 'pause-shared', issue: 7 }, 0));
    f.record('claim');
    if (count === 4) {
      assert.throws(() => f.run('claim'), /无可用席位/);
      continue;
    }
    assert.match(f.run('claim'), /通过/);
    assert.throws(() => workflow(['claim', '7', '--run', 'r'], f.read, () => 'other'), /锁/);
    f.shared = [{ hostId: 'local', worktreeId: 'repo::main', state: 'working', orcaSessionId: 'new', updatedAt: f.now }];
    assert.throws(() => f.run('claim'), /主区|四席/);
    f.shared = [];
    f.trees.push({ ...tree(7), linkedIssue: null });
    assert.throws(() => f.run('claim'), /工作区/);
  }
});

test('同一历史任务停止后重派仅归属最后一笔回执，旧类型仍被排除', () => {
  const f = migrationFixture('stopped');
  const read = f.read;
  f.pool.unshift({ ...worker('ctx_e'), taskId: 'task_c', host: 'local', terminal: 'new' });
  f.runs.ctx_e = 'run_old';
  f.taskOverrides = tasks => {
    if (tasks.length !== 2) return;
    tasks.splice(0, 1);
    tasks[0].result = JSON.stringify({ messageId: 'msg_new', outcome: 'succeeded', provenance: 'worker_report',
      filesModified: [], reportedBy: 'new', completedBy: 'new', completedAt: '2026-12-10T09:30:00Z' });
    return { count: 1 };
  };
  f.read = (bin, args) => {
    if (bin !== 'orca') return read(bin, args);
    if (args[1] === 'worker-show' && args.includes('ctx_e')) {
      const info = JSON.parse(read(bin, args.map(a => a === 'ctx_e' ? 'ctx_c' : a)).replaceAll('ctx_c', 'ctx_e')
        .replaceAll('sender', 'new').replaceAll('stopped', 'succeeded').replaceAll('failed', 'completed')
        .replaceAll('process_succeeded', 'settled'));
      info.result.dispatch.dispatchedAt = '2026-12-10 09:15:00';
      info.result.dispatch.completedAt = '2026-12-10T09:30:00Z';
      return JSON.stringify(info);
    }
    const raw = read(bin, args);
    if (args[1] !== 'worker-list' || !args.includes('run_old')) return raw;
    const info = JSON.parse(raw);
    const next = JSON.parse(f.read(bin, ['orchestration', 'worker-show', '--dispatch', 'ctx_e'])).result;
    info.result.workers.push({ ...info.result.workers[0], dispatchId: 'ctx_e', workerState: 'succeeded',
      dispatchStatus: 'completed', projection: next.projection, agentTerminalHandle: 'new', resource: next.terminalResource });
    return JSON.stringify(info);
  };
  f.reconcile();
  assert.match(f.run('legacy', '--dispatch', 'ctx_c'), /legacy/);
  const record = f.record('legacy', {}, '--dispatch', 'ctx_e');
  const e = f.comments.pop();
  e.id = 2;
  e.created_at = e.updated_at = '2026-12-12T16:31:00Z';
  f.extra.push(e);
  assert.equal(record.task, 'task_c');
  f.deliver();
  assert.match(f.run('deliver'), /通过/);
  f.pool.shift();
  assert.throws(() => f.run('deliver'), /冲突|待核实/);
});

test('#29 移交端点须核对后继与最终释放，错单、活动或移交链冲突不得迁移', () => {
  const f = migrationFixture();
  const old = f.pool.at(-1);
  delete old.terminal;
  delete old.terminalState;
  f.edit = ({ terminalResource: r, projection: p }) => {
    Object.assign(r, { ownerDispatchId: 'ctx_a', priorOwnerDispatchIds: ['ctx_c'] });
    Object.assign(p.resource, { state: 'transferred', ownerDispatchId: 'ctx_a', terminalState: null });
  };
  f.editList = w => {
    w.projection.resource.state = 'transferred';
    w.agentTerminalHandle = w.resource = w.terminalState = null;
  };
  const read = f.read;
  f.read = (bin, args) => {
    const raw = read(bin, args);
    if (args[1] !== 'worker-show') return raw;
    const info = JSON.parse(raw);
    if (args.includes('ctx_c')) info.result.handedOnTo = f.next ?? 'ctx_a';
    if (args.includes('ctx_a')) {
      const previous = JSON.parse(read(bin, ['orchestration', 'worker-show', '--dispatch', 'ctx_c'])).result;
      info.result.terminalResource = previous.terminalResource;
      info.result.dispatch.processIncarnation = previous.dispatch.processIncarnation;
    }
    return JSON.stringify(info);
  };
  f.reconcile();
  f.deliver();
  assert.match(f.run('deliver'), /通过/);
  f.next = 'ctx_b';
  assert.throws(() => f.run('deliver'), /缺证/);
  f.next = 'ctx_a';
  old.liveness = 'unverifiable';
  assert.throws(() => f.run('deliver'), /执行者/);
  old.liveness = 'exited';
  f.taskOverrides = tasks => { tasks[0].task_title = '#17'; };
  assert.throws(() => f.run('deliver'), /单号/);
});

test('无区暂停和历史迁移用真实 CLI 串接下游，拒绝零次，合法领单与复审合入各一次', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'miyoo-gates-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'miyoo-dispatch.lock'));
  writeFileSync(path.join(dir, 'miyoo-dispatch.lock/owner'), 'r\n');
  function check(f, argv, refusal) {
    const replies = {};
    const invoke = () => workflow(argv, (bin, args) => {
      const raw = args[0] === 'rev-parse' ? dir : f.read(bin, args);
      replies[JSON.stringify([bin, ...args])] = raw;
      return raw;
    }, f.owner);
    if (refusal) assert.throws(invoke, refusal);
    else assert.match(invoke(), /通过/);
    for (const bin of ['orca', 'gh', 'git']) {
      writeFileSync(path.join(dir, bin), '#!' + process.execPath + '\nconst map=' + JSON.stringify(replies) +
        ';const value=map[JSON.stringify(["' + bin + '",...process.argv.slice(2)])];' +
        'if(value===undefined)process.exit(99);process.stdout.write(value);\n', { mode: 0o700 });
    }
    const result = spawnSync('/bin/sh', ['-c', '"$@" && echo downstream', 'test', process.execPath,
      'scripts/workflow.mjs', ...argv], { cwd: new URL('../', import.meta.url), encoding: 'utf8', env: { PATH: dir } });
    assert.equal(result.status, refusal ? 1 : 0, result.stderr);
    if (refusal) assert.match(result.stderr, refusal);
    assert.equal(result.stdout.split('\n').filter(line => line === 'downstream').length, refusal ? 0 : 1);
  }
  const shared = sharedFixture();
  const claim = ['claim', '7', '--run', 'r'];
  check(shared, claim, /四席/);
  shared.reconcile();
  shared.record('claim');
  check(shared, claim);
  shared.lastEvent++;
  check(shared, claim, /四席/);
  const f = migrationFixture('failed');
  f.reconcile();
  f.deliver();
  check(f, ['deliver', '7']);
  f.approve();
  check(f, ['merge', '7']);
  f.editList = w => { w.resource.endpointId = 'wrong'; };
  check(f, ['merge', '7'], /缺证/);
});

test('#48 现场1与防造假边界：首行格式错或缺标记可用仓主补登并在同区送审合入，禁止越权与自审', t => {
  for (const spec of ['先说明任务背景\nmiyoo-role implement', '忘了写角色标记的任务书']) {
    const sample = gitFixture(t);
    const { f } = sample;
    f.specs.ctx_a = spec;
    let template;
    assert.throws(() => f.run('deliver'), e => {
      template = JSON.parse(e.message.split('\nmiyoo-workflow ')[1]);
      return template.action === 'role' && template.dispatch === 'ctx_a';
    });

    // 非仓主、编辑、空理由、占位理由、未知派工、篡改只读均拒绝
    const backReg = (fields, overrides = {}) => {
      const entry = { ...comment({ ...template, ...fields }, 1), ...overrides };
      entry.created_at = entry.updated_at = '2026-12-10T10:00:02Z';
      if (overrides.updated_at) entry.updated_at = overrides.updated_at;
      return entry;
    };
    f.extra = [backReg({ role: 'implement', reason: '非仓主评论' }, { user: { login: 'outsider' }, author_association: 'NONE' })];
    assert.throws(() => f.run('deliver'), /角色证据/);
    f.extra = [backReg({ role: 'implement', reason: '已编辑评论' }, { updated_at: '2026-12-10T10:00:03Z' })];
    assert.throws(() => f.run('deliver'), /角色证据/);
    f.extra = [backReg({ role: 'implement', reason: '   ' })];
    assert.throws(() => f.run('deliver'), /角色证据/);
    f.extra = [backReg({ role: 'implement', reason: template.reason })];
    assert.throws(() => f.run('deliver'), /角色证据/);
    f.extra = [backReg({ dispatch: 'ctx_unknown', role: 'implement', reason: '未知派工' })];
    assert.throws(() => f.run('deliver'), /未知派工/);
    f.extra = [backReg({ role: 'review', reason: '尝试伪造只读' })];
    assert.throws(() => f.run('deliver'), /角色证据|同期文件|不能补登为只读/);

    // 仓主按 dispatch + role + reason 补登后，同工作区正常 deliver -> review -> code-review -> merge -> in-review
    f.extra = [backReg({ role: 'implement', reason: '任务书首行未按规范放置，核对为实际实现派工' })];
    assert.deepEqual(f.record('deliver').implementations, ['ctx_a']);
    const deliverEntry = f.comments.pop();
    deliverEntry.id = 10;
    deliverEntry.created_at = deliverEntry.updated_at = '2026-12-10T10:00:05Z';
    f.extra.push(deliverEntry);
    assert.match(f.run('deliver'), /核对通过/);
    f.approve();
    assert.match(f.run('merge'), /核对通过/);
    f.main = sample.head;
    f.record('in-review');
    assert.match(f.run('in-review'), /核对通过/);
  }

  // 安全边界：即使存在前置 files-before，也不允许将实现者或其同类型代理补登为独立评审
  const selfReview = gitFixture(t);
  const { f: g } = selfReview;
  g.agents.ctx_a = 'claude';
  g.deliver();
  const openBefore = g.run('files-before', '--agent', 'claude', '--role', 'review');
  const beforeComment = comment(openBefore, 11);
  beforeComment.created_at = beforeComment.updated_at = '2026-12-10T10:01:00Z';
  g.events.push(beforeComment);
  g.pool.unshift(worker('ctx_b'));
  g.agents.ctx_b = 'claude';
  g.specs.ctx_b = '补充背景\n只读评审';
  g.commits = selfReview.head + ' 1796892600';
  let roleTpl;
  assert.throws(() => g.seal(), e => {
    roleTpl = JSON.parse(e.message.split('\nmiyoo-workflow ')[1]);
    return roleTpl.action === 'role' && roleTpl.dispatch === 'ctx_b';
  });
  const badRole = comment({ ...roleTpl, role: 'review', reason: '试图把实现同型代理补登为独立评审' }, 99);
  badRole.created_at = badRole.updated_at = '2026-12-10T10:01:50Z';
  g.comments.push(badRole);
  g.seal();
  assert.throws(() => g.run('deliver'), /不能将实现者或其同类型代理补登为本提交的独立评审/);
});

test('#48 现场1续：首行格式错的评审派工（已有同期文件快照）补登后可送审合入，无前置快照仍拒绝', t => {
  const sample = gitFixture(t);
  const { f } = sample;
  f.plan();
  f.specs.ctx_b = '请独立评审本提交\nmiyoo-role review\n' + f.specs.ctx_b.split('\n').find(l => l.startsWith('miyoo-review '));
  f.pool.unshift(worker('ctx_b'));
  let roleTpl;
  assert.throws(() => f.seal(), e => {
    roleTpl = JSON.parse(e.message.split('\nmiyoo-workflow ')[1]);
    return roleTpl.action === 'role' && roleTpl.dispatch === 'ctx_b';
  });
  const reg = comment({ ...roleTpl, role: 'review', reason: '评审任务书首行多了说明行' }, 98);
  reg.created_at = reg.updated_at = '2026-12-10T10:01:50Z';
  f.comments.push(reg);
  f.seal();
  assert.match(f.run('code-review'), /核对通过/);
  f.phase('code-review', 'Code Review', '代码评审中');
  f.record('merge');
  assert.match(f.run('merge'), /核对通过/);

  // 去掉前置 files-before 快照后，补登 review 仍因无同期文件证据被拒
  f.comments.shift();
  assert.throws(() => f.run('merge'), /缺少本轮同版本|缺少匹配的同期文件记录/);
});

test('#48 现场2：orchestration send 追加任务自动继承原任务角色，无原角色或只读越界修改报错清晰', () => {
  const f = fixture();
  retained(f);
  f.agents.ctx_a = 'antigravity';
  f.agents.ctx_c = 'antigravity';
  const read = f.read;
  f.read = (bin, args) => {
    const raw = read(bin, args);
    if (bin !== 'orca') return raw;
    if (args[1] === 'worker-show' || args[1] === 'worker-list') {
      return raw.replaceAll('"provider":{"id":"codex"}', '"provider":{"id":"antigravity"}')
        .replaceAll('"agent":"codex"', '"agent":"antigravity"');
    }
    if (args[0] === 'agent') {
      return raw.replaceAll('"agent":"codex"', '"agent":"antigravity"');
    }
    return raw;
  };
  // ctx_c 是对已完成 ctx_a 用 orchestration send 追加的任务，未带 miyoo-role
  f.specs.ctx_c = '请顺便把测试里的空行去掉';
  f.deliver();
  assert.deepEqual(JSON.parse(f.extra[0].body.slice(15)).implementations, ['ctx_c', 'ctx_a']);
  assert.match(f.run('deliver'), /核对通过/);
  f.approve();
  assert.match(f.run('merge'), /核对通过/);

  // 原任务 ctx_a 也缺角色且未补登时，追加任务报错明确指出原派工并提供补登模板
  f.specs.ctx_a = '原任务也忘了标记';
  assert.throws(() => f.run('deliver'), /ctx_c 追加任务无法继承原派工 ctx_a 的角色/);

  // 只读会话（verify）上的追加任务若发生代码修改，拒绝继承只读并提供补登 implement 模板
  const ro = fixture();
  retained(ro);
  ro.agents.ctx_a = 'claude';
  ro.agents.ctx_c = 'claude';
  const roRead = ro.read;
  ro.read = (bin, args) => {
    const raw = roRead(bin, args);
    if (bin !== 'orca') return raw;
    return raw.replaceAll('"codex"', '"claude"');
  };
  ro.specs.ctx_a = 'miyoo-role verify\n仅只读核验';
  ro.specs.ctx_c = '顺便检查边界';
  ro.files.ctx_c = ['scripts/changed.mjs'];
  ro.times = { ctx_a: ['2026-12-10 09:00:00', '2026-12-10T09:10:00Z'],
    ctx_c: ['2026-12-10 10:00:01', '2026-12-10T10:00:03Z'] };
  const ctxC = ro.pool.shift();
  const ctxA = ro.pool.shift();
  const open = ro.run('files-before', '--agent', 'claude', '--role', 'verify');
  ro.pool.unshift(ctxA);
  ro.event(open, '2026-12-10T08:59:59Z', 5);
  ro.seal('2026-12-10T09:10:05Z', 6);
  ro.pool.unshift(ctxC);
  assert.throws(() => ro.run('deliver'), /追加任务继承了只读角色（verify），但检测到提交或文件修改/);
});

test('#48 现场3与现场4：他单待验收工作区回收、备注错位与未绑定工作区仅告警不阻塞当前单', () => {
  const f = fixture();
  // #40 待验收但工作区已回收；#41 评审中备注不一致；#42 缺看板项；#33 未绑定 Issue 的工作区活动
  const reclaimed = row(40, 'in-review', 'Awaiting Acceptance');
  const staleNote = row(41, 'code-review', 'Code Review');
  const noBoard = row(42, 'ready', 'Ready');
  noBoard.projectItems.nodes = [];
  f.rows.push(reclaimed, staleNote, noBoard);
  f.trees.push({ ...tree(41), workspaceStatus: 'in-review', comment: '旧备注' });
  f.trees.push({ ...tree(33), linkedIssue: null, displayName: 'home-33', workspaceStatus: 'in-progress' });
  f.pool.push({ workspace: 'repo::work-33', dispatchId: 'ctx_unbound', taskId: 'task_unbound',
    state: 'ready', liveness: 'live', terminalState: 'active' });

  const auditOut = f.run('audit');
  assert.match(auditOut, /三处状态一致/);
  assert.match(auditOut, /告警：/);
  assert.match(auditOut, /#40/);
  assert.match(auditOut, /#41/);
  assert.match(auditOut, /#42/);
  assert.match(auditOut, /未绑定 Issue/);

  f.deliver();
  assert.match(f.run('deliver'), /核对通过[\s\S]*告警：/);
  f.approve();
  assert.match(f.run('merge'), /核对通过[\s\S]*告警：/);

  // 当前单 #7 自身备注不一致或看板不一致时仍阻塞并给修复提示
  f.trees[0].comment = '错误备注';
  assert.throws(() => f.run('merge'), /#7 工作区备注阶段或版本不一致；下一步：/);
});

test('#48 现场5：Run 绑定会话自动剔除 ORCA_AGENT_SESSION_ID 查询全量，仍受限时输出清晰修复提示', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'miyoo-run-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = fixture();
  const replies = {};
  workflow(['audit', '7'], (bin, args) => {
    const value = f.read(bin, args);
    replies[JSON.stringify([bin, ...args])] = value;
    return value;
  }, f.owner);

  writeFileSync(path.join(dir, 'orca'), '#!' + process.execPath + '\n' +
    'if (process.argv.includes("worker-list") && !process.argv.includes("--run") && process.env.ORCA_AGENT_SESSION_ID) {\n' +
    '  process.stdout.write(JSON.stringify({ ok: true, result: { scope: { source: "bound" }, workers: [] } }));\n' +
    '  process.exit(0);\n' +
    '}\n' +
    'const map = ' + JSON.stringify(replies) + ';\n' +
    'const value = map[JSON.stringify(["orca", ...process.argv.slice(2)])];\n' +
    'if (value === undefined) process.exit(99);\n' +
    'process.stdout.write(value);\n', { mode: 0o700 });
  for (const bin of ['gh', 'git']) {
    writeFileSync(path.join(dir, bin), '#!' + process.execPath + '\n' +
      'const map = ' + JSON.stringify(replies) + ';\n' +
      'const value = map[JSON.stringify(["' + bin + '", ...process.argv.slice(2)])];\n' +
      'if (value === undefined) process.exit(99);\n' +
      'process.stdout.write(value);\n', { mode: 0o700 });
  }
  const res = spawnSync(process.execPath, ['scripts/workflow.mjs', 'audit', '7'], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8',
    env: { PATH: dir, ORCA_AGENT_SESSION_ID: 'session_bound_to_run' },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /#7 三处状态一致/);

  // 当模拟或远端环境仍然返回非 all scope 时，报错含 Run、明确提示及 env -u 用法
  f.scope = 'bound';
  assert.throws(() => f.run('audit'), /Worker 查询受当前 Run 限制.*下一步：.*env -u ORCA_AGENT_SESSION_ID/);
});

test('#48 现场6与现场7：分支任一提交含 Refs 即可、未释放 reclaimable 空闲可放行、每条拒绝含下一步修法', t => {
  // 6a: 分支首提交含 Refs #7、最新提交不含 Refs #7 仍放行；全部分支提交均缺 Refs #7 时给出精确补救命令
  const sample = gitFixture(t);
  const { f, git, write } = sample;
  write('tracked', 'second commit without refs');
  git('commit', '-qam', 'style: 整理格式');
  const latestHead = git('rev-parse', 'HEAD');
  f.trees[0].head = f.trees[0].git.head = latestHead;
  const origRead = f.read;
  f.read = (bin, args) => {
    const out = origRead(bin, args);
    return bin === 'git' && ['for-each-ref', 'ls-remote'].includes(args[0]) ? out.replaceAll(sample.head, latestHead) : out;
  };
  f.deliver();
  assert.match(f.run('deliver'), /核对通过/);
  f.approve();
  assert.match(f.run('merge'), /核对通过/);

  // 全分支无 Refs #7 时报错给出精确 git commit --allow-empty 命令
  const noRef = gitFixture(t);
  noRef.git('commit', '--amend', '-qm', '忘了写引用');
  const noRefHead = noRef.git('rev-parse', 'HEAD');
  noRef.f.trees[0].head = noRef.f.trees[0].git.head = noRefHead;
  const noRefOrig = noRef.f.read;
  noRef.f.read = (bin, args) => {
    const out = noRefOrig(bin, args);
    return bin === 'git' && ['for-each-ref', 'ls-remote'].includes(args[0]) ? out.replaceAll(noRef.head, noRefHead) : out;
  };
  noRef.f.record('deliver');
  assert.throws(() => noRef.f.run('deliver'), /提交引用不符.*git commit --allow-empty -m "chore: 补充引用 Refs #7" && git push/);

  // 6b: Worker 跑完但处于 reclaimable 且会话状态 done 时放行；仍未结束时报错含派工 ID 与 worker-release 命令
  const idle = fixture();
  const chat = retained(idle);
  idle.pool.forEach(w => { w.terminalState = 'reclaimable'; });
  const idleRead = idle.read;
  idle.read = (bin, args) => {
    const raw = idleRead(bin, args);
    if (bin !== 'orca' || args[1] !== 'worker-show') return raw;
    const data = JSON.parse(raw);
    Object.assign(data.result.terminalResource, {
      ownershipState: 'reclaimable', releaseState: 'not_requested', retainedReason: null, autoReleaseAt: '2026-12-10T11:00:00Z',
    });
    Object.assign(data.result.projection.resource, {
      state: 'reclaimable', terminalState: 'reclaimable', releaseState: 'not_requested',
    });
    return JSON.stringify(data);
  };
  assert.match(idle.run('audit'), /活跃派工 0/);
  idle.deliver();
  assert.match(idle.run('deliver'), /核对通过/);
  chat.state = 'working';
  assert.throws(() => idle.run('deliver'), /未退出派工：ctx_c, ctx_a.*下一步：.*orca orchestration worker-release --dispatch ctx_c/);

  // 7: 常见拒绝信息均以具体「下一步」修复指引结尾
  const errSamples = [
    () => workflow(['claim', '7'], f.read, f.owner),
    () => workflow(['claim', '7', '--run', 'r'], f.read, () => 'other'),
    () => workflow(['review', '7', '--run', 'r'], f.read, f.owner),
    () => { const x = fixture(); return x.run('merge'); },
  ];
  for (const fn of errSamples) {
    assert.throws(fn, /下一步：/);
  }
});

test('#48 补充验证：运行中评审可补登、错补登与未知派工防卡死、及三项反例边界', t => {
  // (b) 评审派工仍在运行（live=true，completedAt=null，result=null）且首行格式错时，仓主按 dispatch+role+reason 补登后 code-review 可通过
  const liveSample = gitFixture(t);
  const { f } = liveSample;
  f.plan();
  f.specs.ctx_b = '背景说明\n' + f.specs.ctx_b.split('\n').find(l => l.startsWith('miyoo-review ')) + '\n请独立评审本轮改动';
  f.pool.unshift({ ...worker('ctx_b'), state: 'ready', liveness: 'live', terminalState: 'active' });
  const liveOrig = f.read;
  f.read = (bin, args) => {
    const raw = liveOrig(bin, args);
    if (bin !== 'orca') return raw;
    if (args[1] === 'worker-show' && args[args.indexOf('--dispatch') + 1] === 'ctx_b') {
      const data = JSON.parse(raw);
      data.result.worker.state = 'ready';
      data.result.worker.stage = 'input_accepted';
      data.result.dispatch.status = 'dispatched';
      data.result.dispatch.completedAt = null;
      return JSON.stringify(data);
    }
    if (args[1] === 'task-list') {
      const data = JSON.parse(raw);
      const taskB = data.result.tasks.find(item => item.id === 'task_b');
      if (taskB) {
        taskB.status = 'dispatched';
        taskB.result = null;
      }
      return JSON.stringify(data);
    }
    return raw;
  };
  let liveTpl;
  assert.throws(() => f.run('code-review'), e => {
    liveTpl = JSON.parse(e.message.split('\nmiyoo-workflow ')[1]);
    return liveTpl.action === 'role' && liveTpl.dispatch === 'ctx_b';
  });
  const liveRole = comment({ ...liveTpl, role: 'review', reason: '运行中补登独立评审角色' }, 105);
  liveRole.created_at = liveRole.updated_at = '2026-12-10T10:01:15Z';
  f.comments.push(liveRole);
  assert.match(f.run('code-review'), /核对通过/);

  // (c) 补登写错或指向未知派工时，报错包含「删除该评论或换新提交后重试」及具体评论 ID / 删除或新提交命令
  const badSample = gitFixture(t);
  badSample.f.specs.ctx_a = '缺少角色标记的任务书';
  let badTpl;
  assert.throws(() => badSample.f.run('deliver'), e => {
    badTpl = JSON.parse(e.message.split('\nmiyoo-workflow ')[1]);
    return badTpl.action === 'role' && badTpl.dispatch === 'ctx_a';
  });
  const wrongSup = comment({ ...badTpl, role: 'invalid_role', reason: '错填角色' }, 77);
  wrongSup.created_at = wrongSup.updated_at = '2026-12-10T10:00:02Z';
  badSample.f.extra = [wrongSup];
  assert.throws(() => badSample.f.run('deliver'),
    /删除该评论或换新提交后重试.*77.*gh api -X DELETE repos\/zhoujieh\/miyoo-ux-canvas\/issues\/comments\/77.*git commit --allow-empty/);
  const straySup = comment({ ...badTpl, dispatch: 'ctx_typo', role: 'implement', reason: '手误写错派工' }, 88);
  straySup.created_at = straySup.updated_at = '2026-12-10T10:00:02Z';
  badSample.f.extra = [straySup];
  assert.throws(() => badSample.f.run('deliver'),
    /未知派工 ctx_typo.*删除该评论或换新提交后重试.*gh api -X DELETE repos\/zhoujieh\/miyoo-ux-canvas\/issues\/comments\/88.*git commit --allow-empty/);

  // 反例1：已声明角色被补登覆盖被拒，且给出删评或换新提交修复命令
  const declaredSample = gitFixture(t);
  const overrideEntry = comment({ ...badTpl, role: 'review', reason: '试图覆盖已声明的 implement' }, 66);
  overrideEntry.created_at = overrideEntry.updated_at = '2026-12-10T10:00:02Z';
  declaredSample.f.extra = [overrideEntry];
  assert.throws(() => declaredSample.f.run('deliver'),
    /已声明职责，不得补证覆盖.*下一步：删除该评论或换新提交后重试.*gh api -X DELETE repos\/zhoujieh\/miyoo-ux-canvas\/issues\/comments\/66/);

  // 反例2：同号未绑定工作区仍阻塞当前单
  const sameUnbound = fixture();
  sameUnbound.trees = [{ ...tree(7), linkedIssue: null }];
  assert.throws(() => sameUnbound.run('audit'), /同编号工作区绑定不符；下一步：/);
  sameUnbound.trees = [tree(7), { ...tree(7), id: 'repo::work-7-dup', path: 'work-7-dup',
    linkedIssue: null, displayName: 'issue-7-副本', branch: 'refs/heads/issue-7-副本' }];
  assert.throws(() => sameUnbound.run('audit'), /同编号工作区绑定不符；下一步：/);

  // 反例3：他单未绑定工作区与无法定位执行者均计入占席（满员时阻塞认领/超席，未满时仅告警不阻塞当前单）
  const seatCap = fixture();
  seatCap.trees = [{ ...tree(33), linkedIssue: null, displayName: 'home-33', workspaceStatus: 'in-progress' }];
  seatCap.pool = [{ workspace: 'repo::work-33', dispatchId: 'ctx_unbound', taskId: 'task_unbound',
    state: 'ready', liveness: 'live', terminalState: 'active' }];
  seatCap.rows = [row(7, 'ready', 'Ready'), row(1), row(2), row(3)];
  const warnAudit = seatCap.run('audit');
  assert.match(warnAudit, /三处状态一致/);
  assert.match(warnAudit, /告警：[\s\S]*未绑定 Issue/);
  seatCap.record('claim');
  assert.throws(() => seatCap.run('claim'), /无可用席位；下一步：/);
  seatCap.rows.push(row(4));
  assert.throws(() => seatCap.run('audit'), /执行超出四席；下一步：/);

  const unlocatedCap = fixture();
  unlocatedCap.trees = [];
  unlocatedCap.pool = [{ workspace: null, dispatchId: 'ctx_ghost', taskId: 'task_ghost',
    state: 'ready', liveness: 'live', terminalState: 'active' }];
  unlocatedCap.rows = [row(7, 'ready', 'Ready'), row(1), row(2), row(3)];
  assert.match(unlocatedCap.run('audit'), /告警：[\s\S]*无法定位的执行者/);
  unlocatedCap.record('claim');
  assert.throws(() => unlocatedCap.run('claim'), /无可用席位；下一步：/);
  unlocatedCap.rows.push(row(4));
  assert.throws(() => unlocatedCap.run('audit'), /执行超出四席；下一步：/);
});

test('#64 单条格式错误的 miyoo-role 标记可走 action=role 补登通过，多条冲突仍拒绝', t => {
  for (const spec of ['miyoo-role: implement\n实现功能', '选用：antigravity\nmiyoo-role: implement\n实现功能']) {
    const sample = gitFixture(t);
    const { f } = sample;
    f.specs.ctx_a = spec;

    // 1. 未补登时不再被 line 806 硬拒绝，而是进入 classifyRole 给出 action=role 补登模板提示
    let template;
    assert.throws(() => f.run('deliver'), e => {
      assert.match(e.message, /缺失或首行格式不符/);
      template = JSON.parse(e.message.split('\nmiyoo-workflow ')[1]);
      return template.action === 'role' && template.dispatch === 'ctx_a' && template.role === 'implement';
    });

    const backReg = (fields, overrides = {}) => {
      const entry = { ...comment({ ...template, ...fields }, 1), ...overrides };
      entry.created_at = entry.updated_at = '2026-12-10T10:00:02Z';
      return entry;
    };

    // 存在代码提交时不能补登为只读角色
    f.extra = [backReg({ role: 'review', reason: '试图将格式错误的实现派工补登为只读' })];
    assert.throws(() => f.run('deliver'), /不能补登为只读角色/);

    // 2. 补登有效 action=role (implement) 后通过 deliver -> approve -> merge 校验
    f.extra = [backReg({ role: 'implement', reason: '任务书 miyoo-role 误加冒号，核实为实现派工' })];
    assert.deepEqual(f.record('deliver').implementations, ['ctx_a']);
    const deliverEntry = f.comments.pop();
    deliverEntry.id = 10;
    deliverEntry.created_at = deliverEntry.updated_at = '2026-12-10T10:00:05Z';
    f.extra.push(deliverEntry);
    assert.match(f.run('deliver'), /核对通过/);
    f.approve();
    assert.match(f.run('merge'), /核对通过/);
  }

  // 3. 多条冲突 miyoo-role 行仍被拒绝（即使其中一条或全部格式有误）
  for (const conflictSpec of [
    'miyoo-role: implement\nmiyoo-role review',
    'miyoo-role: implement\nmiyoo-role: review',
  ]) {
    const conflict = gitFixture(t);
    conflict.f.specs.ctx_a = conflictSpec;
    assert.throws(() => conflict.f.run('deliver'), /标记冲突/);
  }
});

test('worker-stop 中断的实现派工被后续成功实现覆盖后允许交付与合入，未覆盖或同代理评审仍拒绝', t => {
  const makeStoppedScenario = ({ pool, times }) => {
    const { f } = gitFixture(t);
    f.agents.ctx_stop = 'antigravity';
    f.pool = pool;
    f.times = times;
    const origRead = f.read;
    f.read = (bin, args) => {
      const raw = origRead(bin, args);
      if (bin === 'orca' && args[1] === 'task-list') {
        const parsed = JSON.parse(raw);
        for (const task of parsed.result.tasks) {
          if (task.id === 'task_stop') {
            task.status = 'blocked';
            task.result = null;
          }
        }
        return JSON.stringify(parsed);
      }
      if (bin === 'orca' && args[1] === 'worker-show' && args[args.indexOf('--dispatch') + 1] === 'ctx_stop') {
        const parsed = JSON.parse(raw);
        parsed.result.dispatch.status = 'failed';
        parsed.result.worker.state = 'stopped';
        return JSON.stringify(parsed);
      }
      return raw;
    };
    return f;
  };

  // 1. 仅存在 stopped 实现派工（无后续成功实现覆盖）仍被拒绝
  const uncovered = makeStoppedScenario({
    pool: [{ ...worker('ctx_stop'), state: 'stopped' }],
    times: { ctx_stop: ['2026-12-10 09:00:00', '2026-12-10T09:30:00Z'] },
  });
  assert.throws(() => uncovered.run('deliver'), /存在未成功结束的实现派工/);

  // 2. stopped 实现派工晚于唯一成功实现（未被后续成功实现覆盖）仍被拒绝
  const lateStop = makeStoppedScenario({
    pool: [{ ...worker('ctx_stop'), state: 'stopped' }, worker('ctx_a')],
    times: {
      ctx_a: ['2026-12-10 09:00:00', '2026-12-10T09:30:00Z'],
      ctx_stop: ['2026-12-10 09:35:00', '2026-12-10T09:40:00Z'],
    },
  });
  assert.throws(() => lateStop.run('deliver'), /存在未成功结束的实现派工/);

  // 3. stopped 实现派工之后已有同工作区成功实现覆盖 -> 放行 deliver / review / merge，且仍禁止与 stopped 实现同代理的评审
  const covered = makeStoppedScenario({
    pool: [worker('ctx_a'), { ...worker('ctx_stop'), state: 'stopped' }],
    times: {
      ctx_stop: ['2026-12-10 09:00:00', '2026-12-10T09:30:00Z'],
      ctx_a: ['2026-12-10 09:35:00', '2026-12-10T10:00:00Z'],
    },
  });
  assert.deepEqual(covered.record('deliver').implementations, ['ctx_a', 'ctx_stop']);
  const deliverEntry = covered.comments.pop();
  deliverEntry.id = 10;
  deliverEntry.created_at = deliverEntry.updated_at = '2026-12-10T10:00:05Z';
  covered.extra.push(deliverEntry);
  assert.match(covered.run('deliver'), /核对通过/);
  covered.record('review', { passedTests: 25 }, '--agent', 'antigravity');
  assert.throws(() => covered.run('review', '--agent', 'antigravity'), /评审不独立/);
  covered.comments.pop();
  covered.approve();
  assert.match(covered.run('merge'), /核对通过/);
});
