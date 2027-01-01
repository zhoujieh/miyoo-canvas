import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { ensureProjectServer, stopRunningServer } from '../src/domains/kernel/control.mjs';
import { RUNTIME_VERSION } from '../src/domains/kernel/version.mjs';
import {
  compareNodeVersions,
  findSystemNode,
  isSupportedNodeVersion,
  MIN_NODE_VERSION,
  parseNodeVersion,
  resolveNeutralCwd,
} from '../src/domains/kernel/node-runtime.mjs';

/**
 * 分配本机空闲临时端口。
 * @returns {Promise<number>}
 */
async function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

describe('node-runtime 版本解析与中性 cwd 隔离', () => {
  test('[业务] node-runtime：semver 解析与最低版本边界判定准确', () => {
    assert.equal(MIN_NODE_VERSION, '22.13.0');
    assert.deepEqual(parseNodeVersion('v24.22.3\n'), { major: 24, minor: 22, patch: 3, raw: '24.22.3' });
    assert.deepEqual(parseNodeVersion('22.13.0-nightly.1'), { major: 22, minor: 13, patch: 0, raw: '22.13.0' });
    assert.equal(parseNodeVersion('not-a-version'), null);
    assert.equal(parseNodeVersion(''), null);

    assert.ok(compareNodeVersions(parseNodeVersion('24.0.0'), parseNodeVersion('22.13.0')) > 0);
    assert.ok(compareNodeVersions(parseNodeVersion('22.12.9'), parseNodeVersion('22.13.0')) < 0);
    assert.equal(compareNodeVersions(parseNodeVersion('22.13.0'), parseNodeVersion('22.13.0')), 0);

    assert.equal(isSupportedNodeVersion('v22.13.0'), true);
    assert.equal(isSupportedNodeVersion('v24.22.3'), true);
    assert.equal(isSupportedNodeVersion('v22.12.9'), false);
    assert.equal(isSupportedNodeVersion('v16.20.2'), false);
    assert.equal(isSupportedNodeVersion('v12.20.0'), false);
  });

  test('[业务] node-runtime：resolveNeutralCwd 跳过业务项目目录及子目录', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'miyoo-neutral-cwd-'));
    t.after(() => rm(root, { recursive: true, force: true }));

    const projectDir = path.join(root, 'biz-project');
    const nestedInProject = path.join(projectDir, 'packages', 'server');
    const neutralRuntimeDir = path.join(root, 'miyoo-runtime', 'server');
    await mkdir(nestedInProject, { recursive: true });
    await mkdir(neutralRuntimeDir, { recursive: true });

    assert.equal(
      resolveNeutralCwd([neutralRuntimeDir], { excludeDir: projectDir }),
      neutralRuntimeDir,
    );
    assert.equal(
      resolveNeutralCwd([projectDir, nestedInProject, neutralRuntimeDir], { excludeDir: projectDir }),
      neutralRuntimeDir,
    );
    assert.equal(
      resolveNeutralCwd([projectDir, path.join(root, 'missing-dir')], { excludeDir: projectDir }),
      homedir(),
    );
  });
});

describe('findSystemNode 探测、多版本管理器回退与诊断', () => {
  test('[业务] node-runtime：低版本或损坏 PATH 候选跳过并回退下一达标候选', () => {
    const seenCwd = [];
    const execs = new Set(['/mock/shim/node', '/mock/broken/node', '/mock/good/node']);
    const versions = new Map([
      ['/mock/shim/node', 'v16.20.2'],
      ['/mock/broken/node', null],
      ['/mock/good/node', 'v22.13.0'],
    ]);

    const res = findSystemNode({
      execPath: '/opt/orca/orca-runtime',
      versions: { bun: '1.2.0' },
      platform: 'darwin',
      homeDir: '/mock/home',
      env: { PATH: '/mock/shim:/mock/broken:/mock/good' },
      checkExecutable: cmd => execs.has(cmd),
      probeVersion: (cmd, opts) => {
        seenCwd.push(opts.cwd);
        return versions.get(cmd) ?? null;
      },
      listDir: () => [],
    });

    assert.deepEqual(res, { cmd: '/mock/good/node', env: {}, how: 'PATH:/mock/good' });
    assert.ok(seenCwd.every(dir => typeof dir === 'string' && dir.length > 0));
  });

  test('[业务] node-runtime：多版本管理器按 semver 降序选最高达标二进制', () => {
    const tree = new Map([
      ['/mock/home/.volta/tools/image/node', ['12.20.0', '16.20.2', '20.19.6', '24.22.3']],
      ['/mock/home/.nvm/versions/node', ['v18.20.0', 'v22.14.0']],
      ['/mock/home/.local/share/fnm/node-versions', ['v22.15.0']],
      ['/mock/home/.asdf/installs/nodejs', ['20.18.0', '22.13.1']],
      ['/mock/home/.local/share/mise/installs/node', ['23.11.0']],
      ['/mock/home/.nodenv/versions', ['22.13.0']],
      ['/opt/homebrew/opt', ['node@20', 'node@22']],
    ]);
    const probedOrder = [];
    const binaryVersions = new Map([
      ['/mock/home/.volta/bin/node', 'v16.20.2'],
      ['/mock/home/.volta/tools/image/node/24.22.3/bin/node', 'v24.22.3'],
      ['/mock/home/.local/share/mise/installs/node/23.11.0/bin/node', 'v23.11.0'],
      ['/mock/home/.local/share/fnm/node-versions/v22.15.0/installation/bin/node', 'v22.15.0'],
      ['/mock/home/.nvm/versions/node/v22.14.0/bin/node', 'v22.14.0'],
      ['/mock/home/.asdf/installs/nodejs/22.13.1/bin/node', 'v22.13.1'],
      ['/mock/home/.nodenv/versions/22.13.0/bin/node', 'v22.13.0'],
      ['/opt/homebrew/opt/node@22/bin/node', 'v22.14.0'],
    ]);

    const res = findSystemNode({
      execPath: '/opt/orca/orca-runtime',
      versions: { bun: '1.2.0' },
      platform: 'darwin',
      homeDir: '/mock/home',
      env: { PATH: '/mock/home/.volta/bin' },
      checkExecutable: cmd => binaryVersions.has(cmd),
      probeVersion: cmd => {
        probedOrder.push(cmd);
        return binaryVersions.get(cmd) ?? null;
      },
      listDir: dir => (tree.get(dir) ?? []).map(name => ({ name, isDirectory: true })),
    });

    assert.deepEqual(res, {
      cmd: '/mock/home/.volta/tools/image/node/24.22.3/bin/node',
      env: {},
      how: 'volta:24.22.3',
    });
    assert.deepEqual(probedOrder, [
      '/mock/home/.volta/bin/node',
      '/mock/home/.volta/tools/image/node/24.22.3/bin/node',
    ]);
  });

  test('[业务] node-runtime：Volta/nvm 缺失时回退 Homebrew keg-only 与系统目录', () => {
    const execs = new Set(['/opt/homebrew/opt/node@22/bin/node', '/usr/local/bin/node']);
    const versions = new Map([
      ['/opt/homebrew/opt/node@22/bin/node', 'v22.14.0'],
      ['/usr/local/bin/node', 'v20.19.0'],
    ]);

    const kegRes = findSystemNode({
      execPath: '/opt/orca/orca-runtime',
      versions: { bun: '1.2.0' },
      platform: 'darwin',
      homeDir: '/mock/home',
      env: { PATH: '' },
      checkExecutable: cmd => execs.has(cmd),
      probeVersion: cmd => versions.get(cmd) ?? null,
      listDir: dir => (dir === '/opt/homebrew/opt' ? [{ name: 'node@22', isDirectory: true }] : []),
    });
    assert.equal(kegRes.cmd, '/opt/homebrew/opt/node@22/bin/node');
    assert.equal(kegRes.how, 'homebrew:node@22');

    const sysRes = findSystemNode({
      execPath: '/opt/orca/orca-runtime',
      versions: { bun: '1.2.0' },
      platform: 'linux',
      homeDir: '/mock/home',
      env: { PATH: '' },
      checkExecutable: cmd => cmd === '/usr/local/bin/node',
      probeVersion: cmd => (cmd === '/usr/local/bin/node' ? 'v22.13.0' : null),
      listDir: () => [],
    });
    assert.equal(sysRes.cmd, '/usr/local/bin/node');
    assert.equal(sysRes.how, 'system:/usr/local/bin');
  });

  test('[业务] node-runtime：Windows 平台支持分号 PATH、Volta 与 nvm-windows', () => {
    const winVoltaNode = 'C:\\Home\\dev\\AppData\\Local\\Volta\\tools\\image\\node\\24.1.0\\node.exe';
    const winPathShim = 'C:\\Home\\dev\\AppData\\Local\\Volta\\bin\\node.exe';
    const execs = new Set([winPathShim, winVoltaNode]);

    const res = findSystemNode({
      execPath: 'C:\\Program Files\\Orca\\orca-runtime.exe',
      versions: { bun: '1.2.0' },
      platform: 'win32',
      homeDir: 'C:\\Home\\dev',
      env: {
        PATH: 'C:\\Home\\dev\\AppData\\Local\\Volta\\bin;C:\\Windows\\System32',
        LOCALAPPDATA: 'C:\\Home\\dev\\AppData\\Local',
        APPDATA: 'C:\\Home\\dev\\AppData\\Roaming',
      },
      checkExecutable: cmd => execs.has(cmd),
      probeVersion: cmd => (cmd === winVoltaNode ? 'v24.1.0' : 'v16.20.2'),
      listDir: dir => {
        if (dir === 'C:\\Home\\dev\\AppData\\Local\\Volta\\tools\\image\\node') {
          return [{ name: '16.20.2', isDirectory: true }, { name: '24.1.0', isDirectory: true }];
        }
        return [];
      },
    });

    assert.deepEqual(res, {
      cmd: winVoltaNode,
      env: {},
      how: 'volta:24.1.0',
    });
  });

  test('[业务] node-runtime：低版本标准 Node 与 Electron 宿主按版本校验回退或报错', () => {
    // 1) 标准 Node 自身版本低于 22.13.0 时不盲目复用，自动扫描高版本候选
    const upgraded = findSystemNode({
      execPath: '/mock/old/node',
      versions: { node: '20.19.6' },
      platform: 'darwin',
      homeDir: '/mock/home',
      env: { PATH: '/mock/new' },
      checkExecutable: cmd => cmd === '/mock/new/node',
      probeVersion: cmd => (cmd === '/mock/new/node' ? 'v22.13.0' : null),
      listDir: () => [],
    });
    assert.deepEqual(upgraded, { cmd: '/mock/new/node', env: {}, how: 'PATH:/mock/new' });

    // 2) Electron 内置 Node >= 22.13.0 时允许回退 ELECTRON_RUN_AS_NODE=1
    const electronOk = findSystemNode({
      execPath: '/Applications/Orca.app/Contents/MacOS/Orca',
      versions: { electron: '35.0.0', node: '22.14.0' },
      platform: 'darwin',
      homeDir: '/mock/home',
      env: { PATH: '' },
      checkExecutable: () => false,
      listDir: () => [],
    });
    assert.deepEqual(electronOk, {
      cmd: '/Applications/Orca.app/Contents/MacOS/Orca',
      env: { ELECTRON_RUN_AS_NODE: '1' },
      how: 'execPath+ELECTRON_RUN_AS_NODE',
    });

    // 3) Electron 内置 Node < 22.13.0 且无达标系统 Node 时明确报错并带出最高检测版本
    assert.throws(
      () => findSystemNode({
        execPath: '/Applications/Orca.app/Contents/MacOS/Orca',
        versions: { electron: '31.0.0', node: '20.15.0' },
        platform: 'darwin',
        homeDir: '/mock/home',
        env: { PATH: '' },
        checkExecutable: () => false,
        listDir: () => [],
      }),
      error => {
        const msg = error?.message ?? '';
        return msg.includes('v20.15.0') && msg.includes('22.13.0');
      },
    );
  });

  test('[业务] node-runtime：全部候选低于最低版本时报错包含最高检测版本与最低要求', () => {
    const execs = new Set([
      '/mock/home/.volta/bin/node',
      '/mock/home/.volta/tools/image/node/20.19.6/bin/node',
      '/mock/home/.volta/tools/image/node/16.20.2/bin/node',
    ]);
    const versions = new Map([
      ['/mock/home/.volta/bin/node', 'v16.20.2'],
      ['/mock/home/.volta/tools/image/node/20.19.6/bin/node', 'v20.19.6'],
      ['/mock/home/.volta/tools/image/node/16.20.2/bin/node', 'v16.20.2'],
    ]);

    assert.throws(
      () => findSystemNode({
        execPath: '/opt/orca/orca-runtime',
        versions: { bun: '1.2.0' },
        platform: 'darwin',
        homeDir: '/mock/home',
        env: { PATH: '/mock/home/.volta/bin' },
        checkExecutable: cmd => execs.has(cmd),
        probeVersion: cmd => versions.get(cmd) ?? null,
        listDir: dir => (
          dir === '/mock/home/.volta/tools/image/node'
            ? [{ name: '16.20.2', isDirectory: true }, { name: '20.19.6', isDirectory: true }]
            : []
        ),
      }),
      error => {
        const msg = error?.message ?? '';
        return msg.includes('未找到系统 node 可执行文件')
          && msg.includes('v20.19.6')
          && msg.includes(MIN_NODE_VERSION);
      },
    );
  });

  test('[业务] node-runtime：模拟按 cwd 降级的 Volta shim 在中性 cwd 探测下通过', async t => {
    if (process.platform === 'win32') return;
    const root = await mkdtemp(path.join(tmpdir(), 'miyoo-volta-shim-'));
    t.after(() => rm(root, { recursive: true, force: true }));

    const shimDir = path.join(root, 'volta-bin');
    const neutralDir = path.join(root, 'neutral-cwd');
    const bizDir = path.join(root, 'biz-old-node');
    await mkdir(shimDir, { recursive: true });
    await mkdir(neutralDir, { recursive: true });
    await mkdir(bizDir, { recursive: true });
    await writeFile(path.join(bizDir, 'package.json'), JSON.stringify({ volta: { node: '16.20.2' } }), 'utf8');

    const shimPath = path.join(shimDir, 'node');
    await writeFile(
      shimPath,
      '#!/bin/sh\nif [ -f "./package.json" ]; then echo "v16.20.2"; else echo "v24.22.3"; fi\n',
      'utf8',
    );
    await chmod(shimPath, 0o755);

    const resolved = findSystemNode({
      execPath: '/opt/orca/orca-runtime',
      versions: { bun: '1.2.0' },
      env: { PATH: shimDir, HOME: neutralDir },
      cwd: neutralDir,
      listDir: () => [],
    });
    assert.equal(resolved.cmd, shimPath);
  });
});

describe('ensureProjectServer 中性 cwd 隔离与早退诊断', () => {
  test('[业务] control：ensureProjectServer 在中性 cwd 拉起服务且不落入业务项目目录', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'miyoo-spawn-cwd-'));
    t.after(() => rm(root, { recursive: true, force: true }));

    const miyooHomeDir = path.join(root, 'miyoo-home');
    const runtimeServerDir = path.join(root, 'runtime-server');
    const projectDir = path.join(root, 'wsxc-portal');
    await mkdir(miyooHomeDir, { recursive: true });
    await mkdir(runtimeServerDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ volta: { node: '16.20.2' } }), 'utf8');

    const cwdRecordFile = path.join(root, 'observed-cwd.txt');
    const stubServerScript = path.join(runtimeServerDir, 'stub-server.mjs');
    await writeFile(
      stubServerScript,
      [
        "import { writeFileSync } from 'node:fs';",
        "import http from 'node:http';",
        `writeFileSync(${JSON.stringify(cwdRecordFile)}, process.cwd(), 'utf8');`,
        "const portIdx = process.argv.indexOf('--port');",
        'const port = Number(process.argv[portIdx + 1]);',
        'const server = http.createServer((req, res) => {',
        "  if (req.url === '/api/status') {",
        "    res.writeHead(200, { 'Content-Type': 'application/json' });",
        `    res.end(JSON.stringify({ ok: true, pid: process.pid, port, version: ${JSON.stringify(RUNTIME_VERSION)}, projects: [] }));`,
        '    return;',
        '  }',
        "  if (req.url === '/api/shutdown' && req.method === 'POST') {",
        "    res.writeHead(200, { 'Content-Type': 'application/json' });",
        "    res.end(JSON.stringify({ ok: true }));",
        '    setTimeout(() => process.exit(0), 10);',
        '    return;',
        '  }',
        '  res.writeHead(404); res.end();',
        '});',
        "server.listen(port, '127.0.0.1');",
      ].join('\n'),
      'utf8',
    );

    const port = await allocateFreePort();
    let startedOrigin = null;
    let startedPid = null;
    t.after(async () => {
      if (startedOrigin) {
        try {
          await stopRunningServer({ origin: startedOrigin, port, miyooHomeDir });
        } catch { /* 测试收尾时忽略已停止服务错误。 */ }
      }
      if (startedPid) {
        try { process.kill(startedPid, 'SIGTERM'); } catch { /* 进程已退出。 */ }
      }
    });

    const result = await ensureProjectServer({
      projectDir,
      port,
      serverScript: stubServerScript,
      trackRecent: false,
      extraEnv: { MIYOO_HOME: miyooHomeDir },
    });
    startedOrigin = result.origin;
    startedPid = result.status?.pid ?? null;

    assert.equal(result.action, 'started');
    assert.equal(result.status?.ok, true);
    const observedCwd = await realpath(await readFile(cwdRecordFile, 'utf8'));
    const expectedNeutralCwd = await realpath(runtimeServerDir);
    const resolvedProjectDir = await realpath(projectDir);
    assert.equal(observedCwd, expectedNeutralCwd);
    assert.notEqual(observedCwd, resolvedProjectDir);
  });

  test('[业务] control：子进程以 code=0 提前退出且无服务就绪时立即失败不卡超时', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'miyoo-early-exit-'));
    t.after(() => rm(root, { recursive: true, force: true }));

    const projectDir = path.join(root, 'proj');
    await mkdir(projectDir, { recursive: true });
    const exitZeroScript = path.join(root, 'exit-zero.mjs');
    await writeFile(exitZeroScript, "process.stderr.write('noop shim exited\\n'); process.exit(0);\n", 'utf8');

    const port = await allocateFreePort();
    const startMs = Date.now();
    await assert.rejects(
      () => ensureProjectServer({
        projectDir,
        port,
        serverScript: exitZeroScript,
        trackRecent: false,
        extraEnv: { MIYOO_HOME: root },
      }),
      error => {
        const msg = error?.message ?? '';
        return msg.includes('进程提前退出') && msg.includes('code=0') && msg.includes('noop shim exited');
      },
    );
    assert.ok(Date.now() - startMs < 2500, 'code=0 提前退出不应等满 6 秒超时');
  });
});
