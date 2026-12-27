import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SERVER_PORT } from '@miyoo/server/project-location';
import { ensureRuntimeDropped } from '../packages/plugin/src/runtime-dropper.mjs';
import {
  collectRunningProjects,
  formatSummary,
  parseCliArgs,
  runRuntimeSync,
} from './runtime-sync.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const syncScript = path.join(repoRoot, 'scripts/runtime-sync.mjs');

function writeFile(filePath, content) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

function createPluginDistFixture(rootDir, { version = '0.15.0', marker = 'v1' } = {}) {
  writeFile(path.join(rootDir, 'packages/mcp/dist/mcp-stdio.mjs'), `// mcp ${marker}\n`);
  writeFile(path.join(rootDir, 'packages/mcp/dist/guide.md'), `# guide ${marker}\n`);
  writeFile(path.join(rootDir, 'packages/mcp/dist/schema/canvas.schema.json'), `{"title":"${marker}"}\n`);
  writeFile(
    path.join(rootDir, 'packages/mcp/dist/runtime-manifest.json'),
    JSON.stringify({ version, requiredFiles: ['mcp-stdio.mjs', 'guide.md', 'server/server.mjs'] }, null, 2),
  );
  writeFile(path.join(rootDir, 'packages/server/dist/server.mjs'), `// server ${marker}\n`);
  writeFile(path.join(rootDir, 'packages/server/dist/bridge.js'), `// bridge ${marker}\n`);
  writeFile(path.join(rootDir, 'packages/server/dist/schema/canvas.schema.json'), `{"title":"${marker}"}\n`);
  writeFile(path.join(rootDir, 'packages/canvas/dist/index.html'), `<html>${marker}</html>\n`);
  writeFile(path.join(rootDir, 'packages/canvas/dist/workspace.js'), `console.log("${marker}");\n`);
  writeFile(path.join(rootDir, 'packages/canvas/dist/workspace.css'), `body{content:"${marker}"}\n`);
}

test('parseCliArgs 解析全部支持的参数并拦截隔离预览端口与非法值', () => {
  assert.deepEqual(parseCliArgs([]), {
    help: false,
    dryRun: false,
    build: true,
    restart: true,
    port: DEFAULT_SERVER_PORT,
    json: false,
  });

  const parsed = parseCliArgs(['--dry-run', '--no-build', '--no-restart', '--port', '49100', '--json']);
  assert.deepEqual(parsed, {
    help: false,
    dryRun: true,
    build: false,
    restart: false,
    port: 49100,
    json: true,
  });

  assert.equal(parseCliArgs(['--port=49101']).port, 49101);
  assert.equal(parseCliArgs(['--help']).help, true);

  assert.throws(() => parseCliArgs(['--port', String(DEFAULT_SERVER_PORT + 1)]), /禁止对隔离开发预览端口/);
  assert.throws(() => parseCliArgs(['--port', '0']), /超出范围/);
  assert.throws(() => parseCliArgs(['--port', 'abc']), /参数无效/);
  assert.throws(() => parseCliArgs(['--unknown']), /不支持的参数/);
});

test('collectRunningProjects 合并主项目与已登记项目并去重补全字段', () => {
  const projects = collectRunningProjects({
    projectDir: '/tmp/proj-a',
    profileDir: '/tmp/profile-a',
    slug: 'alpha',
    projects: [
      { projectDir: '/tmp/proj-a', title: 'Alpha Title', slug: 'alpha' },
      { projectDir: '/tmp/proj-b', profileDir: '/tmp/profile-b', slug: 'beta', title: 'Beta Title' },
    ],
  });
  assert.deepEqual(projects, [
    { projectDir: '/tmp/proj-a', profileDir: '/tmp/profile-a', slug: 'alpha', title: 'Alpha Title' },
    { projectDir: '/tmp/proj-b', profileDir: '/tmp/profile-b', slug: 'beta', title: 'Beta Title' },
  ]);
});

test('ensureRuntimeDropped 支持 force 强制重落盘并按需写入 source/commit 且不改 version', async () => {
  const tempHome = mkdtempSync(path.join(tmpdir(), 'miyoo-drop-force-'));
  const pluginDir = mkdtempSync(path.join(tmpdir(), 'miyoo-plugin-fixture-'));
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = tempHome;
  try {
    createPluginDistFixture(pluginDir, { version: '0.15.0', marker: 'first' });
    const first = await ensureRuntimeDropped(pluginDir);
    assert.equal(first.updated, true);
    const firstRelease = readlinkSync(path.join(tempHome, 'runtime', 'current'));
    const firstVersion = JSON.parse(readFileSync(path.join(tempHome, 'runtime', 'version.json'), 'utf8'));
    assert.equal(firstVersion.version, '0.15.0');
    assert.equal(firstVersion.source, undefined);
    assert.equal(firstVersion.commit, undefined);

    // Same version without force skips update
    createPluginDistFixture(pluginDir, { version: '0.15.0', marker: 'second' });
    const skipped = await ensureRuntimeDropped(pluginDir);
    assert.equal(skipped.updated, false);
    assert.match(readFileSync(path.join(tempHome, 'runtime', 'canvas-dist', 'index.html'), 'utf8'), /first/);

    // Same version with force replaces release and records source/commit
    const forced = await ensureRuntimeDropped(pluginDir, {
      force: true,
      source: 'local-main',
      commit: 'abc1234',
    });
    assert.equal(forced.updated, true);
    const secondRelease = readlinkSync(path.join(tempHome, 'runtime', 'current'));
    assert.notEqual(secondRelease, firstRelease);
    assert.match(readFileSync(path.join(tempHome, 'runtime', 'canvas-dist', 'index.html'), 'utf8'), /second/);
    const forcedVersion = JSON.parse(readFileSync(path.join(tempHome, 'runtime', 'version.json'), 'utf8'));
    assert.equal(forcedVersion.version, '0.15.0');
    assert.equal(forcedVersion.source, 'local-main');
    assert.equal(forcedVersion.commit, 'abc1234');
  } finally {
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    rmSync(tempHome, { recursive: true, force: true });
    rmSync(pluginDir, { recursive: true, force: true });
  }
});

test('runRuntimeSync --dry-run 只输出计划，不触发构建、落盘或重启', async () => {
  const calls = [];
  const res = await runRuntimeSync({
    rootDir: '/tmp/fake-repo',
    port: 49200,
    build: true,
    restart: true,
    dryRun: true,
    deps: {
      canvasOriginFor: port => `http://miyoo.localhost:${port}`,
      runtimeDir: () => '/tmp/fake-miyoo/runtime',
      fetchServerStatus: async () => ({
        ok: true,
        pid: 1234,
        projectDir: '/tmp/proj-a',
        profileDir: '/tmp/prof-a',
        slug: 'alpha',
        projects: [
          { projectDir: '/tmp/proj-a', profileDir: '/tmp/prof-a', slug: 'alpha', title: 'Alpha' },
          { projectDir: '/tmp/proj-b', profileDir: null, slug: 'beta', title: 'Beta' },
        ],
      }),
      readServerLock: async () => ({ pid: 1234, port: 49200 }),
      getShortSha: () => 'deadbeef',
      runBuild: () => calls.push('build'),
      ensureRuntimeDropped: async () => calls.push('drop'),
      stopRunningServer: async () => calls.push('stop'),
      ensureProjectServer: async () => calls.push('start'),
    },
  });

  assert.equal(res.dryRun, true);
  assert.equal(res.wasRunning, true);
  assert.equal(res.shouldRestart, true);
  assert.equal(res.projects.length, 2);
  assert.equal(res.commit, 'deadbeef');
  assert.deepEqual(calls, []);
  assert.match(formatSummary(res), /\[DRY-RUN\]/);
});

test('runRuntimeSync 强制落盘并按主项目+已登记项目顺序平滑重启与复核状态', async () => {
  const calls = [];
  let statusChecks = 0;
  const res = await runRuntimeSync({
    rootDir: '/tmp/fake-repo',
    port: 49201,
    build: true,
    restart: true,
    dryRun: false,
    deps: {
      canvasOriginFor: port => `http://miyoo.localhost:${port}`,
      runtimeDir: () => '/tmp/fake-miyoo/runtime',
      fetchServerStatus: async () => {
        statusChecks += 1;
        if (statusChecks === 1) {
          return {
            ok: true,
            pid: 1001,
            projectDir: '/tmp/proj-a',
            profileDir: '/tmp/prof-a',
            slug: 'alpha',
            projects: [
              { projectDir: '/tmp/proj-a', profileDir: '/tmp/prof-a', slug: 'alpha', title: 'Alpha' },
              { projectDir: '/tmp/proj-b', profileDir: '/tmp/prof-b', slug: 'beta', title: 'Beta' },
            ],
          };
        }
        return { ok: true, pid: 2002, version: '0.15.0' };
      },
      readServerLock: async () => ({ pid: 1001, port: 49201, token: 'tok' }),
      getShortSha: () => 'cafebabe',
      runBuild: () => calls.push({ step: 'build' }),
      ensureRuntimeDropped: async (root, opts) => {
        calls.push({ step: 'drop', root, opts });
        return { runtime: '/tmp/fake-miyoo/runtime', updated: true, version: '0.15.0', release: '0.15.0-tok' };
      },
      stopRunningServer: async args => {
        calls.push({ step: 'stop', port: args.port });
        return true;
      },
      ensureProjectServer: async args => {
        calls.push({
          step: 'start',
          projectDir: args.projectDir,
          profileDir: args.profileDir,
          slug: args.slug,
          title: args.title,
          port: args.port,
          serverScript: args.serverScript,
          canvasDist: args.canvasDist,
        });
        return { action: 'started' };
      },
    },
  });

  assert.equal(res.restarted, true);
  assert.deepEqual(res.verifiedStatus, { ok: true, pid: 2002, version: '0.15.0' });
  assert.deepEqual(calls.map(c => c.step), ['build', 'drop', 'stop', 'start', 'start']);
  assert.deepEqual(calls[1].opts, { force: true, source: 'local-main', commit: 'cafebabe' });
  assert.equal(calls[3].slug, 'alpha');
  assert.equal(calls[3].serverScript, path.join('/tmp/fake-miyoo/runtime', 'server', 'server.mjs'));
  assert.equal(calls[3].canvasDist, path.join('/tmp/fake-miyoo/runtime', 'canvas-dist'));
  assert.equal(calls[4].slug, 'beta');
  assert.equal(calls[4].profileDir, '/tmp/prof-b');
});

test('CLI --help 正常退出并输出用法', () => {
  const out = execFileSync(process.execPath, [syncScript, '--help'], { encoding: 'utf8' });
  assert.match(out, /runtime:sync/);
});
