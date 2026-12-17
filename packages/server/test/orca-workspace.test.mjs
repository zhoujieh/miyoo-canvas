import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createOrcaHostAdapter } from '../src/host-wakeup.mjs';
import {
  createConcurrencyLimiter,
  createOrcaListCache,
  extractLastAssistantReply,
  extractWorktreePath,
  formatOrcaWorktreeSelector,
  matchProjectOrcaSessions,
  ORCA_MAX_CONCURRENT_PROCESSES,
  parseOrcaWaitOutput,
  resolveOrcaWorktree,
} from '../src/orca-workspace.mjs';

test('#129 软链接工作区 realpath 归一化匹配：准确拿到 Orca worktreeId 与 --worktree 选择器', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-orca-wt-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const realHome = path.join(root, 'real-home');
  const linkHome = path.join(root, 'link-home');
  const realProject = path.join(realHome, 'code', 'demo-app');
  const subRepo = path.join(realProject, 'packages', 'sub-app');
  const otherRepo = path.join(realHome, 'code', 'other-app');
  await mkdir(subRepo, { recursive: true });
  await mkdir(otherRepo, { recursive: true });
  await symlink(realHome, linkHome);

  const symlinkedProject = path.join(linkHome, 'code', 'demo-app');
  const symlinkedSubRepo = path.join(linkHome, 'code', 'demo-app', 'packages', 'sub-app');

  // Orca 返回的是经软链接路径登记的 worktreeId，而画布传入的是 realpath
  const mockWorktrees = [
    { id: `repo-other::${otherRepo}`, path: otherRepo },
    { id: `repo-demo::${symlinkedProject}`, path: symlinkedProject },
    { id: 'folder:sub-folder-1', path: symlinkedSubRepo },
  ];

  const resolved = await resolveOrcaWorktree({
    projectDir: realProject,
    execFileImpl: async (_bin, args) => {
      assert.deepEqual(args.slice(0, 3), ['worktree', 'list', '--json']);
      return { stdout: JSON.stringify({ ok: true, result: { worktrees: mockWorktrees } }), stderr: '' };
    },
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.worktreeId, `repo-demo::${symlinkedProject}`);
  assert.equal(resolved.selector, `id:repo-demo::${symlinkedProject}`);
  assert.equal(resolved.realPath, await realpath(realProject));

  // folder:<id> 形式的选择器保持原样
  const resolvedFolder = await resolveOrcaWorktree({
    projectDir: subRepo,
    worktrees: mockWorktrees,
  });
  assert.equal(resolvedFolder.ok, true);
  assert.equal(resolvedFolder.selector, 'folder:sub-folder-1');

  // 匹配当前项目及子仓 Orca 会话，过滤其他仓库与终端会话
  const matched = await matchProjectOrcaSessions({
    projectDir: realProject,
    worktrees: mockWorktrees,
    agents: [
      {
        orcaSessionId: '11111111-2222-4333-8444-555555555551',
        kind: 'chat',
        agent: 'claude',
        state: 'done',
        worktreeId: `repo-demo::${symlinkedProject}`,
        title: '主仓聊天',
      },
      {
        orcaSessionId: '11111111-2222-4333-8444-555555555552',
        kind: 'chat',
        agent: 'codex',
        state: 'working',
        worktreeId: 'folder:sub-folder-1',
        title: '子仓聊天',
      },
      {
        orcaSessionId: '11111111-2222-4333-8444-555555555553',
        kind: 'terminal',
        agent: 'claude',
        state: 'done',
        worktreeId: `repo-demo::${symlinkedProject}`,
        title: '终端会话应被过滤',
      },
      {
        orcaSessionId: '11111111-2222-4333-8444-555555555554',
        kind: 'chat',
        agent: 'antigravity',
        state: 'done',
        worktreeId: `repo-other::${otherRepo}`,
        title: '其他项目无关会话',
      },
    ],
  });
  assert.equal(matched.length, 2);
  assert.deepEqual(matched.map(s => s.title), ['主仓聊天', '子仓聊天']);
  assert.equal(matched[0].relativePath, '.');
  assert.equal(matched[1].relativePath, path.join('packages', 'sub-app'));

  assert.equal(extractWorktreePath(`id:r1::${symlinkedProject}`), symlinkedProject);
  assert.equal(formatOrcaWorktreeSelector(`r1::${symlinkedProject}`), `id:r1::${symlinkedProject}`);
  assert.equal(formatOrcaWorktreeSelector('folder:abc'), 'folder:abc');
});

test('#129 Orca 子进程并发上限（≤ 4）与 12s 共享列表缓存防子进程风暴', async () => {
  const limiter = createConcurrencyLimiter(ORCA_MAX_CONCURRENT_PROCESSES);
  assert.equal(limiter.limit, 4);

  let active = 0;
  let peak = 0;
  await Promise.all(Array.from({ length: 12 }, (_, idx) => limiter.run(async () => {
    active += 1;
    if (active > peak) peak = active;
    await new Promise(resolve => setTimeout(resolve, 15));
    active -= 1;
    return idx;
  })));
  assert.ok(peak <= 4, `并发峰值 ${peak} 不得超过 4`);
  assert.equal(limiter.stats().active, 0);

  // 共享缓存 12s 内重复拉取只触发一次底层 CLI
  let now = 1000;
  let listCalls = 0;
  const adapter = createOrcaHostAdapter({
    listCacheTtlMs: 12_000,
    nowFn: () => now,
    execFileImpl: async (_bin, args) => {
      if (args[0] === 'agent' && args[1] === 'list') {
        listCalls += 1;
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { agents: [{ orcaSessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', kind: 'chat', title: `标题-${listCalls}` }] },
          }),
          stderr: '',
        };
      }
      return { stdout: '{}', stderr: '' };
    },
  });

  const first = await adapter.listSessions();
  const second = await adapter.listSessions();
  const titles = await adapter.listSessionTitles();
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(titles.ok, true);
  assert.equal(listCalls, 1, 'TTL 内多次面板/标题刷新应共用同一份缓存');

  now += 13_000;
  await adapter.listSessions();
  assert.equal(listCalls, 2, '超过 TTL 后应重新拉取');

  await adapter.listSessions({ force: true });
  assert.equal(listCalls, 3, 'force: true 应跳过缓存');
});

test('#129 parseOrcaWaitOutput 与 extractLastAssistantReply 解析状态并过滤工具噪音', () => {
  assert.equal(parseOrcaWaitOutput({ stdout: JSON.stringify({ ok: true, result: { state: 'done', outcome: 'success' } }) }).ok, true);
  assert.equal(parseOrcaWaitOutput({ error: Object.assign(new Error('timeout'), { code: 2, stdout: JSON.stringify({ result: { state: 'timed_out' } }) }) }).state, 'timed_out');
  assert.equal(parseOrcaWaitOutput({ error: Object.assign(new Error('refused'), { code: 1, stdout: JSON.stringify({ result: { state: 'refused' } }) }) }).state, 'refused');
  assert.equal(parseOrcaWaitOutput({ stdout: JSON.stringify({ result: { state: 'fenced' } }) }).state, 'fenced');
  assert.equal(parseOrcaWaitOutput({ stdout: JSON.stringify({ result: { state: 'unproven' } }) }).state, 'unproven');

  const reply = extractLastAssistantReply({
    ok: true,
    result: {
      entries: [
        { role: 'user', text: '把按钮改圆角' },
        { role: 'assistant', kind: 'tool_call', name: 'edit_file', text: 'internal tool payload' },
        { role: 'assistant', kind: 'message', text: '已把主按钮圆角改为 12px，并同步更新了 hover 态。' },
        { kind: 'system', text: 'system noise' },
      ],
    },
  });
  assert.equal(reply, '已把主按钮圆角改为 12px，并同步更新了 hover 态。');
  const cache = createOrcaListCache({ ttlMs: 1000 });
  assert.equal(typeof cache.clear, 'function');
});
