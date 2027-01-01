import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  canvasOriginFor,
  compareNodeVersions,
  ensureProjectServer,
  ensureSafeProcessCwd,
  findSystemNode,
  isReadableDir,
  isSupportedNodeVersion,
  lockFilePath,
  parseNodeVersion,
  resolveNeutralCwd,
  runtimeDir,
  stopLegacyProbeIfPresent,
  stopRunningServer,
  verifyLockHolder,
} from '../src/host.mjs';

test('[Schema/Host] node-runtime：semver、中性 cwd、POSIX/Win32/Electron/Bun 节点探测', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-schema-host-node-'));
  try {
    assert.deepEqual(parseNodeVersion('v24.19.0'), { major: 24, minor: 19, patch: 0, raw: '24.19.0' });
    assert.equal(parseNodeVersion('not-a-ver'), null);
    assert.ok(compareNodeVersions(parseNodeVersion('24.0.0'), parseNodeVersion('22.13.0')) > 0);
    assert.equal(isSupportedNodeVersion('v22.13.0'), true);
    assert.equal(isSupportedNodeVersion('v20.11.0'), false);
    assert.equal(isReadableDir(tmp), true);
    assert.equal(isReadableDir(path.join(tmp, 'nope')), false);

    const projDir = path.join(tmp, 'proj');
    const otherDir = path.join(tmp, 'other');
    await mkdir(projDir, { recursive: true });
    await mkdir(otherDir, { recursive: true });
    assert.equal(resolveNeutralCwd([projDir, otherDir], { excludeDir: projDir }), otherDir);

    let changedTo = null;
    const cwdRes = ensureSafeProcessCwd(otherDir, {
      getCwd: () => path.join(tmp, 'deleted-cwd'),
      chdir: dir => { changedTo = dir; },
    });
    assert.equal(cwdRes.changed, true);
    assert.equal(changedTo, otherDir);

    // 1) 标准 Node 达标直接复用 execPath
    const direct = findSystemNode({ execPath: '/usr/local/bin/node', versions: { node: '24.1.0' } });
    assert.equal(direct.how, 'execPath');

    // 2) POSIX 路径与版本管理器（nvm/volta/fnm/asdf/mise/nodenv/n/homebrew）降序选取
    const posixHome = path.join(tmp, 'posix-home');
    const posixHit = findSystemNode({
      execPath: '/Applications/Orca.app/Contents/MacOS/orca-runtime',
      versions: { bun: '1.2.0' },
      platform: 'darwin',
      homeDir: posixHome,
      env: { PATH: '/bad/bin' },
      listDir: dir => {
        if (dir.endsWith('.nvm/versions/node')) {
          return [{ name: 'v20.10.0', isDirectory: true }, { name: 'v24.2.0', isDirectory: true }];
        }
        if (dir === '/opt/homebrew/opt') return [{ name: 'node@22', isDirectory: true }];
        return [];
      },
      checkExecutable: cmd => cmd.includes('v24.2.0') || cmd.includes('/bad/bin'),
      probeVersion: cmd => (cmd.includes('v24.2.0') ? 'v24.2.0' : 'v18.0.0'),
    });
    assert.equal(posixHit.how, 'nvm:v24.2.0');

    // 3) Win32 扫描版本管理器与系统目录
    const winHome = 'D:\\mock-home\\tester';
    const winHit = findSystemNode({
      execPath: 'C:\\orca\\orca-runtime.exe',
      versions: { bun: '1.2.0' },
      platform: 'win32',
      homeDir: winHome,
      env: { Path: 'C:\\old', LOCALAPPDATA: `${winHome}\\AppData\\Local`, APPDATA: `${winHome}\\AppData\\Roaming` },
      listDir: dir => (dir.endsWith('nvm') ? [{ name: 'v22.15.0', isDirectory: true }] : []),
      checkExecutable: cmd => cmd.includes('v22.15.0'),
      probeVersion: () => 'v22.15.0',
    });
    assert.equal(winHit.how, 'nvm:v22.15.0');

    // 4) Electron 回退 ELECTRON_RUN_AS_NODE=1
    const electronHit = findSystemNode({
      execPath: '/Applications/Orca.app/Contents/MacOS/Orca',
      versions: { electron: '34.0.0', node: '22.14.0' },
      platform: 'darwin',
      homeDir: posixHome,
      env: { PATH: '' },
      listDir: () => [],
      checkExecutable: () => false,
      probeVersion: () => null,
    });
    assert.equal(electronHit.how, 'execPath+ELECTRON_RUN_AS_NODE');
    assert.equal(electronHit.env.ELECTRON_RUN_AS_NODE, '1');

    // 5) 全部不达标抛出清晰诊断（含 belowMinManagers 与系统目录兜底）
    assert.throws(() => findSystemNode({
      execPath: '/usr/bin/node',
      versions: { node: '18.0.0' },
      platform: 'linux',
      homeDir: posixHome,
      env: { PATH: '' },
      listDir: dir => (dir.endsWith('.nvm/versions/node') ? [{ name: 'v20.0.0', isDirectory: true }] : []),
      checkExecutable: cmd => cmd.includes('v20.0.0'),
      probeVersion: () => 'v20.0.0',
    }), /v20\.0\.0/);

    // 6) Win32 系统目录命中与无任何可用节点报错
    const winSysHit = findSystemNode({
      execPath: 'C:\\orca\\orca-runtime.exe',
      versions: { bun: '1.2.0' },
      platform: 'win32',
      homeDir: winHome,
      env: { Path: '', ProgramFiles: 'C:\\Program Files' },
      listDir: () => [],
      checkExecutable: cmd => cmd.includes('Program Files\\nodejs\\node.exe'),
      probeVersion: () => 'v22.14.0',
    });
    assert.match(winSysHit.how, /^system:/);

    assert.throws(() => findSystemNode({
      execPath: '/opt/orca/orca-runtime',
      versions: { bun: '1.2.0' },
      platform: 'darwin',
      homeDir: posixHome,
      env: { PATH: '' },
      listDir: () => [],
      checkExecutable: () => false,
      probeVersion: () => null,
    }), /未找到系统 node 可执行文件/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('[Schema/Host] control：verifyLockHolder、stopRunningServer、stopLegacyProbeIfPresent 与 ensureProjectServer', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-schema-host-ctrl-'));
  const projDir = path.join(tmp, 'demo-proj');
  await mkdir(path.join(projDir, 'canvas'), { recursive: true });
  await writeFile(path.join(projDir, 'canvas', 'canvas.json'), '{"title":"Demo"}\n');

  let shutdownCalled = false;
  let registerCalled = false;
  let serverOnline = true;
  const controlToken = 'tok-123456';

  const srv = http.createServer((req, res) => {
    const port = srv.address().port;
    if (!serverOnline) {
      res.writeHead(503);
      res.end('down');
      return;
    }
    if (req.url === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        version: '0.19.0',
        pid: process.pid,
        port,
        projectDir: projDir,
        projects: [{ slug: 'demo-proj', projectDir: projDir }],
      }));
      return;
    }
    if (req.url === '/api/projects/register' && req.method === 'POST') {
      registerCalled = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, project: { slug: 'demo-proj', title: 'Demo', projectDir: projDir } }));
      return;
    }
    if (req.url === '/api/shutdown' && req.method === 'POST') {
      if (req.headers['x-miyoo-control-token'] === controlToken) {
        shutdownCalled = true;
        serverOnline = false;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        void rm(lockFilePath(port, tmp), { force: true });
        return;
      }
      res.writeHead(403);
      res.end(JSON.stringify({ message: 'bad token' }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));

  try {
    const port = srv.address().port;
    const origin = canvasOriginFor(port);
    await mkdir(runtimeDir(tmp), { recursive: true });
    await writeFile(lockFilePath(port, tmp), JSON.stringify({ pid: process.pid, port, token: controlToken }));

    const badLock = await verifyLockHolder(null, port);
    assert.equal(badLock.valid, false);
    const wrongPortLock = await verifyLockHolder({ pid: process.pid, port: port + 1 }, port);
    assert.equal(wrongPortLock.valid, false);
    const deadPidLock = await verifyLockHolder({ pid: 999999, port }, port);
    assert.equal(deadPidLock.valid, false);
    const nonCanvasLock = await verifyLockHolder({ pid: process.pid, port }, port);
    assert.equal(nonCanvasLock.valid, false);

    // 1) 在线且版本匹配：ensureProjectServer 直接复用并登记项目
    const reused = await ensureProjectServer({
      projectDir: projDir,
      port,
      expectedVersion: '0.19.0',
      extraEnv: { MIYOO_HOME: tmp },
    });
    assert.equal(reused.action, 'running');
    assert.equal(registerCalled, true);

    // 2) stopRunningServer 通过控制令牌发送 /api/shutdown
    const stopped = await stopRunningServer({ origin, port, miyooHomeDir: tmp });
    assert.equal(shutdownCalled, true);
    assert.equal(stopped, true);

    // 3) stopLegacyProbeIfPresent 清理无响应的失效旧探针锁
    await writeFile(path.join(runtimeDir(tmp), 'detached.lock'), JSON.stringify({ pid: 999999, port }));
    assert.equal(await stopLegacyProbeIfPresent(origin, tmp), false);

    // 4) ensureProjectServer 启动子进程并处理提前退出错误与 stderr 透出
    const earlyFail = ensureProjectServer({
      projectDir: projDir,
      port,
      serverScript: '/tmp/fake-server.mjs',
      extraEnv: { MIYOO_HOME: tmp },
      bootTimeoutMs: 500,
      spawnImpl: () => {
        const fake = new EventEmitter();
        fake.pid = 0;
        fake.unref = () => {};
        setTimeout(() => fake.emit('exit', 1, null), 20);
        return fake;
      },
    });
    await assert.rejects(earlyFail, /启动画布服务失败/);

    // 5) ensureProjectServer 启动超时后触发 terminateUnlockedBootChild
    let killSignals = [];
    const timeoutFail = ensureProjectServer({
      projectDir: projDir,
      port,
      serverScript: '/tmp/fake-server.mjs',
      extraEnv: { MIYOO_HOME: tmp },
      bootTimeoutMs: 80,
      bootKillGraceMs: 20,
      spawnImpl: () => {
        const fake = new EventEmitter();
        fake.pid = 0;
        fake.exitCode = null;
        fake.signalCode = null;
        fake.unref = () => {};
        fake.kill = sig => { killSignals.push(sig); };
        return fake;
      },
    });
    await assert.rejects(timeoutFail, /启动画布服务超时/);
    assert.ok(killSignals.includes('SIGTERM'));

    // 6) ensureProjectServer 拉起子进程后探活成功返回 started
    const booted = await ensureProjectServer({
      projectDir: projDir,
      port,
      serverScript: '/tmp/fake-server.mjs',
      extraEnv: { MIYOO_HOME: tmp },
      bootTimeoutMs: 1000,
      spawnImpl: () => {
        const fake = new EventEmitter();
        fake.pid = 0;
        fake.unref = () => {};
        setTimeout(() => { serverOnline = true; }, 30);
        return fake;
      },
    });
    assert.equal(booted.action, 'started');

    // 7) stopRunningServer 遇到不匹配端口的状态时拒绝终止
    const wrongPortRes = await stopRunningServer({ origin, port: port + 1, miyooHomeDir: tmp });
    assert.equal(wrongPortRes, false);

    // 8) stopRunningServer 无 token 且 isCanvasServerPid 为假时拒绝 kill
    await rm(lockFilePath(port, tmp), { force: true });
    const noTokenRes = await stopRunningServer({ origin, port, miyooHomeDir: tmp });
    assert.equal(noTokenRes, false);

    // 9) stopLegacyProbeIfPresent 覆盖端口不匹配、PID 不一致、非画布服务拒绝分支
    const detachedPath = path.join(runtimeDir(tmp), 'detached.lock');
    await writeFile(detachedPath, JSON.stringify({ pid: process.pid, port: port + 5 }));
    assert.equal(await stopLegacyProbeIfPresent(origin, tmp), false);
    await writeFile(detachedPath, JSON.stringify({ pid: 999999, port }));
    assert.equal(await stopLegacyProbeIfPresent(origin, tmp), false);
    await writeFile(detachedPath, JSON.stringify({ pid: process.pid, port }));
    assert.equal(await stopLegacyProbeIfPresent(origin, tmp), false);

    // 10) ensureProjectServer 遇到 spawn 同步抛错与 child error 事件
    serverOnline = false;
    await assert.rejects(
      ensureProjectServer({
        projectDir: projDir,
        port,
        serverScript: '/tmp/fake-server.mjs',
        extraEnv: { MIYOO_HOME: tmp },
        spawnImpl: () => { throw new Error('spawn boom'); },
      }),
      /spawn boom/,
    );
    await assert.rejects(
      ensureProjectServer({
        projectDir: projDir,
        port,
        serverScript: '/tmp/fake-server.mjs',
        extraEnv: { MIYOO_HOME: tmp },
        bootTimeoutMs: 400,
        spawnImpl: () => {
          const fake = new EventEmitter();
          fake.pid = 0;
          fake.unref = () => {};
          setTimeout(() => fake.emit('error', new Error('ENOENT fake')), 15);
          return fake;
        },
      }),
      /启动画布服务失败/,
    );

    // 11) ensureProjectServer 登记遇到 500 抛出带 code 的错误
    serverOnline = true;
    let forceRegisterStatus = 500;
    const errSrv = http.createServer((req, res) => {
      const p = errSrv.address().port;
      if (req.url === '/api/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, version: '0.19.0', pid: process.pid, port: p, projects: [] }));
        return;
      }
      if (req.url === '/api/projects/register') {
        res.writeHead(forceRegisterStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'REG_ERR', message: 'register failed' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise(resolve => errSrv.listen(0, '127.0.0.1', resolve));
    try {
      const errPort = errSrv.address().port;
      await assert.rejects(
        ensureProjectServer({ projectDir: projDir, port: errPort, expectedVersion: '0.19.0', extraEnv: { MIYOO_HOME: tmp } }),
        err => err?.code === 'REG_ERR',
      );
      // 403 不可自愈时走平滑重启路径，然后因为 stopRunningServer 返回 false 抛出旧服务未响应
      forceRegisterStatus = 403;
      await assert.rejects(
        ensureProjectServer({ projectDir: projDir, port: errPort, expectedVersion: '0.19.0', extraEnv: { MIYOO_HOME: tmp } }),
        /旧画布服务未响应关闭请求/,
      );
    } finally {
      await new Promise(resolve => errSrv.close(resolve));
    }

    // 12) 默认真实 PATH 探测（覆盖 defaultCheckExecutable / defaultProbeNodeVersion / defaultListDir）
    const realNode = findSystemNode({
      execPath: '/opt/orca/orca-runtime',
      versions: { bun: '1.2.0' },
      env: { ...process.env, PATH: path.dirname(process.execPath) },
    });
    assert.ok(realNode.cmd);
    assert.equal(ensureSafeProcessCwd(tmp, { getCwd: () => tmp }).changed, false);
    assert.equal(ensureSafeProcessCwd(tmp, { getCwd: () => '/nonexistent-cwd-xyz', chdir: () => { throw new Error('EACCES'); } }).changed, false);
  } finally {
    await new Promise(resolve => srv.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});

test('[回归][P1] ensureProjectServer 等待 unref 子进程启动期间保持事件循环活跃不静默早退', async t => {
  const { spawn } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-boot-ref-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const projDir = path.join(tmp, 'proj');
  await mkdir(path.join(projDir, 'canvas'), { recursive: true });
  await writeFile(path.join(projDir, 'canvas', 'canvas.json'), JSON.stringify({ schema: 'miyoo/0', scenes: [] }));

  let statusHits = 0;
  const srv = http.createServer((req, res) => {
    const addr = srv.address();
    if (req.url === '/api/status') {
      statusHits += 1;
      // 前 3 次探测未就绪（含启动前探测），迫使 ensureProjectServer 进入 spawnAndAwaitServer 的 delay(50) 轮询
      if (statusHits <= 3) {
        res.writeHead(503).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pid: process.pid, port: addr.port, version: '0.19.0', projects: [] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => srv.close(resolve)));
  const port = srv.address().port;

  const hostUrl = new URL('../src/host.mjs', import.meta.url).href;
  const script = `
    import { EventEmitter } from 'node:events';
    import { ensureProjectServer } from ${JSON.stringify(hostUrl)};
    const res = await ensureProjectServer({
      projectDir: ${JSON.stringify(projDir)},
      port: ${port},
      serverScript: '/tmp/fake-server.mjs',
      extraEnv: { MIYOO_HOME: ${JSON.stringify(tmp)} },
      bootTimeoutMs: 2500,
      spawnImpl: () => {
        const fake = new EventEmitter();
        fake.pid = 0;
        fake.unref = () => {};
        return fake;
      },
    });
    console.log(JSON.stringify({ action: res.action }));
  `;
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', c => { stdout += c; });
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
  assert.equal(result.code, 0, `子进程退出异常 stderr=${result.stderr}`);
  assert.ok(result.stdout.includes('"action":"started"'), `事件循环不应在服务就绪前静默早退 stdout=${result.stdout}`);
});
