import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ensureSafeProcessCwd, resolveSafeCwd } from '../src/domains/kernel/runtime-utils.mjs';
import { createOrcaHostAdapter } from '../src/domains/agents-host/host-wakeup.mjs';
import {
  bareOrcaSessionId,
  buildSanitizedOrcaEnv,
  createConcurrencyLimiter,
  createOrcaCliOps,
  createOrcaListCache,
  extractLastAssistantReply,
  extractWorktreePath,
  formatOrcaWorktreeSelector,
  matchProjectOrcaSessions,
  ORCA_MAX_CONCURRENT_PROCESSES,
  parseOrcaWaitOutput,
  resolveOrcaWorktree,
  sanitizeOrcaCliErrorMessage,
  STRIPPED_ORCA_PARENT_ENV_KEYS,
  VALID_ORCA_REQUEST_ID_RE,
} from '../src/domains/agents-host/orca-workspace.mjs';

test('[业务] #129 软链接工作区 realpath 归一化匹配：准确拿到 Orca worktreeId 与 --worktree 选择器', async t => {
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

test('[业务] #129 Orca 子进程并发上限（≤ 4）与 12s 共享列表缓存防子进程风暴', async () => {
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

test('[业务] #129 parseOrcaWaitOutput 与 extractLastAssistantReply 解析状态并过滤工具噪音', () => {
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
});

test('[业务] S1: 长 wait 独立并发信号量不占交互槽位，且 limiter 支持队列上限与排队超时', async () => {
  const releaseWaits = [];
  const cli = createOrcaCliOps({
    maxConcurrent: 4,
    maxConcurrentWaits: 3,
    execFileImpl: async (_bin, args) => {
      if (args[1] === 'wait') {
        await new Promise(resolve => releaseWaits.push(resolve));
        return { stdout: JSON.stringify({ ok: true, result: { state: 'done', outcome: 'success' } }), stderr: '' };
      }
      if (args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' };
      }
      return { stdout: '{}', stderr: '' };
    },
  });

  // 占满全部 3 个长 wait 槽位
  const w1 = cli.waitForRequest({ requestId: 'req-1' });
  const w2 = cli.waitForRequest({ requestId: 'req-2' });
  const w3 = cli.waitForRequest({ requestId: 'req-3' });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(cli.waitLimiter.stats().active, 3);
  assert.equal(cli.limiter.stats().active, 0, '长 wait 不得占用交互式 CLI 的 4 个槽位');

  // 交互式命令同时并发 4 个立即完成，不被长 wait 饿死
  const interactive = await Promise.all([
    cli.listSessions({ force: true }),
    cli.runExec(['agent', 'show', 'sess-1']),
    cli.runExec(['agent', 'show', 'sess-2']),
    cli.runExec(['agent', 'show', 'sess-3']),
  ]);
  assert.equal(interactive[0].ok, true);
  assert.equal(cli.waitLimiter.stats().active, 3);

  while (releaseWaits.length) releaseWaits.shift()();
  const waitResults = await Promise.all([w1, w2, w3]);
  assert.equal(waitResults.every(r => r.ok && r.state === 'done'), true);

  // limiter 队列上限与排队超时
  const tight = createConcurrencyLimiter(1, { maxQueueSize: 1, queueTimeoutMs: 40 });
  let releaseFirst;
  const p1 = tight.run(() => new Promise(resolve => { releaseFirst = resolve; }));
  const p2 = tight.run(() => 'second');
  await assert.rejects(() => tight.run(() => 'third'), { code: 'ORCA_QUEUE_FULL' });
  await assert.rejects(() => p2, { code: 'ORCA_QUEUE_TIMEOUT' });
  releaseFirst('first');
  assert.equal(await p1, 'first');
});

test('[业务] S3 / S9 / N5: 拒绝 - 开头参数注入、收紧 wait 判定并剥离本机绝对路径与 Command failed 行', async () => {
  // S3: bareOrcaSessionId 与 requestId / readSession 拒绝 - 开头
  assert.equal(bareOrcaSessionId('-foo'), null);
  assert.equal(bareOrcaSessionId('--worktree'), null);
  assert.equal(bareOrcaSessionId('orca_session_id:-bad'), null);
  assert.equal(bareOrcaSessionId('orca_session_id:11111111-2222-4333-8444-555555555555'), '11111111-2222-4333-8444-555555555555');
  assert.equal(VALID_ORCA_REQUEST_ID_RE.test('-req'), false);
  assert.equal(VALID_ORCA_REQUEST_ID_RE.test('--worktree'), false);
  assert.equal(VALID_ORCA_REQUEST_ID_RE.test('req-123'), true);

  let execCalls = 0;
  const cli = createOrcaCliOps({
    execFileImpl: async () => {
      execCalls += 1;
      return { stdout: '{}', stderr: '' };
    },
  });
  const badWait = await cli.waitForRequest({ requestId: '--worktree' });
  assert.equal(badWait.ok, false);
  assert.equal(badWait.state, 'error');
  const badRead = await cli.readSession({ sessionId: '-foo' });
  assert.equal(badRead.ok, false);
  assert.equal(execCalls, 0, '非法 - 开头参数必须在调用子进程前被拦截');

  // S9: 退出码 0 但输出为空或无法解析 -> 必须是 unproven，绝不当 done
  const emptyOk = parseOrcaWaitOutput({ stdout: '' });
  assert.equal(emptyOk.ok, false);
  assert.equal(emptyOk.state, 'unproven');
  const noState = parseOrcaWaitOutput({ stdout: JSON.stringify({ ok: true }) });
  assert.equal(noState.ok, false);
  assert.equal(noState.state, 'unproven');

  // S9: CLI 用法错误（exitCode=2 但 stderr 含 unknown option / usage:）不得误判为 timed_out
  const usageErr = parseOrcaWaitOutput({
    error: Object.assign(new Error('Command failed: orca agent wait --bad\nunknown option: --bad'), {
      code: 2,
      stderr: 'usage: orca agent wait <requestId>\nunknown option: --bad',
    }),
  });
  assert.equal(usageErr.ok, false);
  assert.equal(usageErr.state, 'error');
  assert.doesNotMatch(usageErr.message, /Command failed:/);

  // N5: 错误消息剥离 Command failed: 行及本机绝对路径
  const fakeLocalDir = ['', 'Users', 'alice', 'secret', 'project'].join('/');
  const leaked = `Command failed: orca agent launch --worktree id:repo::${fakeLocalDir}\nFailed to open ${fakeLocalDir}/canvas/changes.json`;
  const cleaned = sanitizeOrcaCliErrorMessage(leaked);
  assert.doesNotMatch(cleaned, /Command failed:/);
  assert.equal(cleaned.includes(fakeLocalDir), false);
});

test('[业务] #101 #129 resolveOrcaWorktree 优先级：精确匹配 > 最深非家目录父工作区 > 排除 ~ 与 /', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-orca-parent-wt-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const realHome = path.join(root, 'users', 'vikes');
  const linkHome = path.join(root, 'users', 'dk');
  const monoRoot = path.join(realHome, 'orca', 'workspaces', 'mono');
  const pkgRoot = path.join(monoRoot, 'packages', 'web');
  const deepSubdir = path.join(pkgRoot, 'src', 'demo');
  const unmountedProject = path.join(realHome, 'scratch', 'standalone');
  await mkdir(deepSubdir, { recursive: true });
  await mkdir(unmountedProject, { recursive: true });
  await symlink(realHome, linkHome);

  const fsRoot = path.parse(await realpath(realHome)).root;
  const worktrees = [
    { id: `root::${fsRoot}`, path: fsRoot },
    { id: `home::${linkHome}`, path: linkHome },
    { id: `mono::${monoRoot}`, path: monoRoot },
    { id: `pkg::${pkgRoot}`, path: pkgRoot },
  ];

  // 1. 精确匹配最高优先
  const exact = await resolveOrcaWorktree({
    projectDir: pkgRoot,
    worktrees,
    homeDir: linkHome,
  });
  assert.equal(exact.ok, true);
  assert.equal(exact.worktreeId, `pkg::${pkgRoot}`);

  // 2. 子目录向上匹配路径最深的非家目录父工作区（pkgRoot 优先于 monoRoot）
  const parentMatched = await resolveOrcaWorktree({
    projectDir: deepSubdir,
    worktrees,
    homeDir: linkHome,
  });
  assert.equal(parentMatched.ok, true);
  assert.equal(parentMatched.worktreeId, `pkg::${pkgRoot}`);
  assert.equal(parentMatched.realPath, await realpath(pkgRoot));

  // 3. 位于 ~ 下但未挂载到任何业务工作区的项目，必须排除 ~（含软链接家目录）与 /，返回 worktree_not_found
  const unmounted = await resolveOrcaWorktree({
    projectDir: unmountedProject,
    worktrees,
    homeDir: linkHome,
  });
  assert.equal(unmounted.ok, false);
  assert.equal(unmounted.reason, 'worktree_not_found');
});

test('[业务] runtime-utils：resolveSafeCwd 与 ensureSafeProcessCwd 校验目录并在失效时回退家目录（#213）', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-safe-cwd-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const validDir = path.join(root, 'valid');
  const missingDir = path.join(root, 'missing-shipit-dir');
  await mkdir(validDir, { recursive: true });

  assert.equal(resolveSafeCwd(validDir), validDir);
  assert.equal(resolveSafeCwd(missingDir), homedir());
  assert.equal(resolveSafeCwd(undefined, validDir), validDir);
  assert.equal(resolveSafeCwd(missingDir, path.join(root, 'also-missing')), homedir());

  const chdirCalls = [];
  const keepRes = ensureSafeProcessCwd(homedir(), {
    getCwd: () => validDir,
    chdir: dir => chdirCalls.push(dir),
  });
  assert.deepEqual(keepRes, { changed: false, cwd: validDir });
  assert.equal(chdirCalls.length, 0);

  const fallbackRes = ensureSafeProcessCwd(homedir(), {
    getCwd: () => {
      const err = new Error('ENOENT: uv_cwd');
      err.code = 'ENOENT';
      throw err;
    },
    chdir: dir => chdirCalls.push(dir),
  });
  assert.deepEqual(fallbackRes, { changed: true, cwd: homedir() });
  assert.deepEqual(chdirCalls, [homedir()]);

  const silentErrRes = ensureSafeProcessCwd(homedir(), {
    getCwd: () => missingDir,
    chdir: () => {
      throw new Error('EACCES');
    },
  });
  assert.deepEqual(silentErrRes, { changed: false, cwd: null });
});

test('[业务] orca-workspace：resolveOrcaWorktree 与 createOrcaCliOps 默认传入有效 cwd（#213）', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-orca-cwd-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const projectDir = path.join(root, 'proj');
  const missingDir = path.join(root, 'gone');
  await mkdir(projectDir, { recursive: true });

  const recordedOpts = [];
  const mockExec = async (_bin, _args, opts) => {
    recordedOpts.push(opts);
    return { stdout: JSON.stringify({ ok: true, result: { worktrees: [] } }), stderr: '' };
  };

  await resolveOrcaWorktree({
    projectDir,
    execFileImpl: mockExec,
  });
  assert.equal(recordedOpts.at(-1)?.cwd, await realpath(projectDir));

  const cli = createOrcaCliOps({ execFileImpl: mockExec });
  await cli.runExec(['agent', 'list', '--json']);
  assert.equal(recordedOpts.at(-1)?.cwd, homedir());

  await cli.runExec(['agent', 'list', '--json'], { cwd: missingDir });
  assert.equal(recordedOpts.at(-1)?.cwd, homedir());

  await cli.runExec(['agent', 'list', '--json'], { cwd: projectDir });
  assert.equal(recordedOpts.at(-1)?.cwd, projectDir);

  await cli.runWaitExec(['agent', 'wait', 'req-1'], { cwd: missingDir });
  assert.equal(recordedOpts.at(-1)?.cwd, homedir());

  // 即使极端环境下 resolveSafeCwd 不可用（返回 undefined），也应剔除调用方传入的失效 cwd
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  process.env.HOME = missingDir;
  process.env.USERPROFILE = missingDir;
  t.after(() => {
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
  });
  await cli.runExec(['agent', 'list', '--json'], { cwd: missingDir });
  assert.equal('cwd' in (recordedOpts.at(-1) ?? {}), false);
});

test('[边界] #266 buildSanitizedOrcaEnv 与 createOrcaCliOps 剥离父会话/Bot 身份变量并保留本机定位变量', async () => {
  const dirtyEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/tmp/home',
    ORCA_CLI_COMMAND: 'orca',
    ORCA_CLI_BIN_DIR: '/tmp/orca-bin',
    ORCA_USER_DATA_PATH: '/tmp/orca-data',
    ORCA_APP_VERSION: '1.2.3',
    ORCA_ENVIRONMENT: 'local',
    ORCA_PAIRING_CODE: 'pair-1',
    ORCA_REMOTE_PAIRING: 'remote-1',
    ORCA_AGENT_SESSION_ID: 'orca_session_id:fake-self',
    ORCA_SESSION_ID: 'sess-1',
    ORCA_TERMINAL_HANDLE: 'term-1',
    ORCA_DISPATCH_ID: 'ctx-1',
    ORCA_RUN_ID: 'run-1',
    ORCA_BOT_ID: 'bot-wego',
    ORCA_BOT_TOOLS_TOKEN: 'secret-tok',
    ORCA_AGENT_SESSION_SPAWN_TOKEN: 'spawn-tok',
    ORCA_STRUCTURED_SESSION: '1',
    ORCA_CHAT_SCRATCH_DIR: '/tmp/scratch',
  };
  const clean = buildSanitizedOrcaEnv(dirtyEnv);
  for (const key of STRIPPED_ORCA_PARENT_ENV_KEYS) {
    assert.equal(key in clean, false, `必须剥离 ${key}`);
  }
  for (const keepKey of [
    'PATH',
    'HOME',
    'ORCA_CLI_COMMAND',
    'ORCA_CLI_BIN_DIR',
    'ORCA_USER_DATA_PATH',
    'ORCA_APP_VERSION',
    'ORCA_ENVIRONMENT',
    'ORCA_PAIRING_CODE',
    'ORCA_REMOTE_PAIRING',
  ]) {
    assert.equal(clean[keepKey], dirtyEnv[keepKey], `必须保留 ${keepKey}`);
  }

  let receivedEnv = null;
  const cli = createOrcaCliOps({
    execFileImpl: async (_bin, _args, opts) => {
      receivedEnv = opts?.env ?? null;
      return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' };
    },
  });
  await cli.runExec(['orchestration', 'send', '--to', 'bot:probe', '--json'], { env: dirtyEnv });
  assert.ok(receivedEnv, '应向 execFileImpl 传入清洗后的 env');
  assert.equal('ORCA_AGENT_SESSION_ID' in receivedEnv, false);
  assert.equal('ORCA_BOT_TOOLS_TOKEN' in receivedEnv, false);
  assert.equal(receivedEnv.ORCA_CLI_COMMAND, 'orca');
});

test('[边界] #266 sendToBot 解析 exit 1 的 stdout JSON 错误且保持 definiteNotSent/unconfirmed 互斥', async () => {
  const jsonErrAdapter = createOrcaHostAdapter({
    execFileImpl: async () => {
      throw Object.assign(new Error('Command failed: orca orchestration send'), {
        code: 1,
        stdout: JSON.stringify({
          ok: false,
          error: { code: 'runtime_error', message: 'Cannot send to self session' },
        }),
        stderr: '',
      });
    },
  });
  const jsonRes = await jsonErrAdapter.sendToBot({
    targetAddress: 'bot:__probe__',
    subject: 'probe',
    text: 'probe',
  });
  assert.equal(jsonRes.ok, false);
  assert.equal(jsonRes.definiteNotSent, true);
  assert.equal(jsonRes.unconfirmed, false);
  assert.equal(jsonRes.reason, 'runtime_error');
  assert.notEqual(jsonRes.reason, '1');
  assert.match(jsonRes.message, /Cannot send to self session/);

  const stderrErrAdapter = createOrcaHostAdapter({
    execFileImpl: async () => {
      throw Object.assign(new Error('1'), {
        code: 1,
        stdout: '',
        stderr: 'line-1\nTarget bot mailbox rejected payload',
      });
    },
  });
  const stderrRes = await stderrErrAdapter.sendToBot({
    targetAddress: 'bot:__probe__',
    subject: 'probe',
    text: 'probe',
  });
  assert.equal(stderrRes.ok, false);
  assert.equal(stderrRes.definiteNotSent, true);
  assert.equal(stderrRes.unconfirmed, false);
  assert.equal(stderrRes.reason, 'delivery_failed');
  assert.notEqual(stderrRes.reason, '1');
  assert.match(stderrRes.message, /Target bot mailbox rejected payload/);

  const timeoutAdapter = createOrcaHostAdapter({
    execFileImpl: async () => {
      throw Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM', code: 'ETIMEDOUT' });
    },
  });
  const timeoutRes = await timeoutAdapter.sendToBot({
    targetAddress: 'bot:__probe__',
    subject: 'probe',
    text: 'probe',
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.definiteNotSent, false);
  assert.equal(timeoutRes.unconfirmed, true);
  assert.equal(timeoutRes.reason, 'signal_interrupted');
});
