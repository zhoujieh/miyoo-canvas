import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildReleaseBranch,
  buildReleaseTree,
  transformReleaseManifest,
  verifyReleaseTree,
} from './release-branch.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const scriptPath = path.join(repoRoot, 'scripts/release-branch.mjs');

async function withTempRepoCopy(run, { includeDist = true } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-rel-repo-'));
  try {
    for (const item of [
      '.gitignore',
      'package.json',
      'package-lock.json',
      'orca-plugin.json',
      'README.md',
      'CHANGELOG.md',
      'LICENSE',
      'assets',
      'packages',
      'scripts',
      'examples',
    ]) {
      await cp(path.join(repoRoot, item), path.join(dir, item), {
        recursive: true,
        filter: src => {
          if (src.includes(`${path.sep}node_modules`)) return false;
          if (!includeDist && src.endsWith(`${path.sep}dist`)) return false;
          return true;
        },
      });
    }
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('transformReleaseManifest 将 worker 与 panel 入口收敛到 Orca 发布布局', () => {
  const source = {
    id: 'miyoo-ux-canvas',
    version: '0.3.0',
    license: 'Apache-2.0',
    icon: 'assets/icon-512.png',
    main: 'packages/plugin/src/main.mjs',
    contributes: {
      panels: [{ id: 'miyoo-status', entry: 'packages/plugin/panels/panel.tsx', ui: 'components' }],
    },
  };
  const next = transformReleaseManifest(source);
  assert.equal(next.main, 'worker/main.mjs');
  assert.equal(next.contributes.panels[0].entry, 'panels/panel.tsx');
  assert.equal(next.icon, 'assets/icon-512.png');
  assert.equal(next.license, 'Apache-2.0');
  assert.equal(source.main, 'packages/plugin/src/main.mjs');
});

test('buildReleaseTree 生成严格精简发布目录、覆盖 runtime-manifest 全部运行产物且具备可重复性', async () => {
  const outDir = await mkdtemp(path.join(tmpdir(), 'miyoo-rel-out-'));
  try {
    await writeFile(path.join(outDir, 'stale-leftover.txt'), 'old', 'utf8');

    const first = buildReleaseTree({ rootDir: repoRoot, outDir });
    assert.equal(first.ok, true);
    assert.equal(first.pluginId, 'miyoo-ux-canvas');
    assert.ok(first.fileCount >= 30);
    assert.ok(first.totalBytes > 0);

    const relPaths = new Set(first.files.map(item => item.path));
    for (const required of [
      'orca-plugin.json',
      'README.md',
      'CHANGELOG.md',
      'LICENSE',
      'assets/icon-512.png',
      'assets/starter-project/canvas/canvas.json',
      'assets/starter-project/canvas/layout.json',
      'worker/main.mjs',
      'worker/update-runner.mjs',
      'panels/panel.tsx',
      'packages/server/dist/server.mjs',
      'packages/server/dist/bridge.js',
      'packages/mcp/dist/mcp-stdio.mjs',
      'packages/mcp/dist/guide.md',
      'packages/mcp/dist/runtime-manifest.json',
      'packages/canvas/dist/index.html',
      'packages/canvas/dist/workspace.js',
      'packages/canvas/dist/workspace.css',
    ]) {
      assert.ok(relPaths.has(required), `缺少发布文件: ${required}`);
    }

    for (const rel of relPaths) {
      assert.equal(/(?:^|\/)(?:node_modules|examples|test|e2e|audit|src|scripts|docs)(?:\/|$)/.test(rel), false, `禁止目录泄漏: ${rel}`);
      assert.equal(['package.json', 'package-lock.json', 'stale-leftover.txt'].includes(rel), false, `禁止文件泄漏: ${rel}`);
    }

    const releaseManifest = JSON.parse(await readFile(path.join(outDir, 'orca-plugin.json'), 'utf8'));
    assert.equal(releaseManifest.main, 'worker/main.mjs');
    assert.equal(releaseManifest.contributes.panels[0].entry, 'panels/panel.tsx');
    assert.equal(releaseManifest.icon, 'assets/icon-512.png');

    // 重复生成应得到完全一致的文件清单与字节大小。
    const second = buildReleaseTree({ rootDir: repoRoot, outDir });
    assert.deepEqual(second.files, first.files);
    assert.equal(second.totalBytes, first.totalBytes);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test('buildReleaseTree 校验 --check-dist，阻止过期或缺失 dist 输出发布包', async () => {
  await withTempRepoCopy(async dir => {
    const outDir = path.join(dir, 'out');
    await writeFile(path.join(dir, 'packages/mcp/dist/guide.md'), '# stale guide\n', 'utf8');
    assert.throws(
      () => buildReleaseTree({ rootDir: dir, outDir, checkDist: true }),
      /规范与构建校验未通过[\s\S]*dist\/guide\.md/,
    );
  });
});

test('verifyReleaseTree 拦截缺失文件、非运行目录与未打包外部依赖', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-rel-verify-'));
  try {
    buildReleaseTree({ rootDir: repoRoot, outDir: dir });
    await mkdir(path.join(dir, 'examples/demo'), { recursive: true });
    await writeFile(path.join(dir, 'examples/demo/x.txt'), 'leak', 'utf8');
    assert.throws(() => verifyReleaseTree(dir), /禁止包含非运行目录/);

    await rm(path.join(dir, 'examples'), { recursive: true, force: true });
    await writeFile(
      path.join(dir, 'worker/main.mjs'),
      "import { foo } from '@miyoo/server/control';\nexport default () => foo;\n",
      'utf8',
    );
    assert.throws(() => verifyReleaseTree(dir), /脱离 node_modules/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('buildReleaseBranch 生成孤儿精简分支、不改动工作区与 HEAD，且支持幂等更新', async () => {
  await withTempRepoCopy(async dir => {
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env: gitEnv });
    execFileSync('git', ['add', '.'], { cwd: dir, env: gitEnv });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env: gitEnv });
    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

    const res1 = buildReleaseBranch({ rootDir: dir, branch: 'release', checkDist: true });
    assert.equal(res1.ok, true);
    assert.equal(res1.branch, 'release');
    assert.equal(res1.unchanged, false);

    // HEAD、当前分支、工作区状态与 tag 均保持原样。
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim(), headBefore);
    assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: dir, encoding: 'utf8' }).trim(), 'main');
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }).trim(), '');
    assert.equal(execFileSync('git', ['tag'], { cwd: dir, encoding: 'utf8' }).trim(), '');

    const treeFiles = execFileSync('git', ['ls-tree', '-r', '--name-only', 'release'], {
      cwd: dir,
      encoding: 'utf8',
    }).trim().split('\n').sort();
    assert.deepEqual(treeFiles, res1.files.map(item => item.path).sort());
    assert.equal(execFileSync('git', ['rev-list', '--count', 'release'], { cwd: dir, encoding: 'utf8' }).trim(), '1');

    // 幂等再跑一次：treeSha 相同，不产生重复空提交。
    const res2 = buildReleaseBranch({ rootDir: dir, branch: 'release', checkDist: true });
    assert.equal(res2.unchanged, true);
    assert.equal(res2.commitSha, res1.commitSha);
    assert.equal(execFileSync('git', ['rev-list', '--count', 'release'], { cwd: dir, encoding: 'utf8' }).trim(), '1');

    // 变更发布内容后再次生成：沿 release 分支前进 1 个 commit。
    await writeFile(path.join(dir, 'README.md'), '# Updated Release README\n', 'utf8');
    const res3 = buildReleaseBranch({ rootDir: dir, branch: 'release', checkDist: true });
    assert.equal(res3.unchanged, false);
    assert.notEqual(res3.commitSha, res1.commitSha);
    assert.equal(execFileSync('git', ['rev-list', '--count', 'release'], { cwd: dir, encoding: 'utf8' }).trim(), '2');
  });
});

test('CLI --out --json 输出精简清单 JSON', async () => {
  const outDir = await mkdtemp(path.join(tmpdir(), 'miyoo-rel-cli-'));
  try {
    const stdout = execFileSync(process.execPath, [scriptPath, '--out', outDir, '--json'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.outDir, outDir);
    assert.ok(parsed.fileCount >= 30);
    assert.ok(Array.isArray(parsed.files));
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

async function getFreePort() {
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

test('精简发布包在全新空 MIYOO_HOME 下冷启动可自动落盘并拉起内置启动示例服务', async () => {
  const releaseDir = await mkdtemp(path.join(tmpdir(), 'miyoo-rel-coldstart-'));
  const miyooHomeDir = await mkdtemp(path.join(tmpdir(), 'miyoo-home-coldstart-'));
  const prevHome = process.env.MIYOO_HOME;
  let serverPid = null;
  try {
    buildReleaseTree({ rootDir: repoRoot, outDir: releaseDir });
    const port = await getFreePort();
    process.env.MIYOO_HOME = miyooHomeDir;

    const workerUrl = pathToFileURL(path.join(releaseDir, 'worker', 'main.mjs')).href;
    const {
      ensureRuntimeDropped,
      resolveInitialTarget,
      createServerController,
    } = await import(`${workerUrl}?t=${Date.now()}`);

    const runtimeInfo = await ensureRuntimeDropped(releaseDir);
    const target = await resolveInitialTarget(null, releaseDir, port, miyooHomeDir);
    assert.ok(target, '新用户冷启动应命中内置启动示例');
    assert.equal(target.isExample, true);
    assert.equal(target.projectDir, path.join(releaseDir, 'assets', 'starter-project'));

    const controller = createServerController({
      orca: null,
      pluginRoot: releaseDir,
      port,
      serverScript: path.join(runtimeInfo.runtime, 'server', 'server.mjs'),
      canvasDist: path.join(runtimeInfo.runtime, 'canvas-dist'),
      extraEnv: { MIYOO_HOME: miyooHomeDir },
    });

    const result = await controller.ensureServerRunning();
    assert.notEqual(result.action, 'skipped');
    serverPid = result.status?.pid ?? null;
    assert.ok(result.status?.ok, 'ensureServerRunning 应成功拉起服务');

    const statusRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/status',
          method: 'GET',
          headers: { Host: `miyoo.localhost:${port}` },
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', chunk => { body += chunk; });
          res.on('end', () => resolve({ status: res.statusCode, body }));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(statusRes.status, 200);
    const statusJson = JSON.parse(statusRes.body);
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.port, port);
  } finally {
    if (serverPid) {
      try {
        process.kill(serverPid, 'SIGTERM');
      } catch { /* ignore */ }
    }
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(releaseDir, { recursive: true, force: true });
    await rm(miyooHomeDir, { recursive: true, force: true });
  }
});
