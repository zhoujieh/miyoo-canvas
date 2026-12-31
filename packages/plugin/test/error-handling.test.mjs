import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readdir, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadPluginChangelog } from '../src/changelog-helper.mjs';
import { logPluginError, redactPluginText } from '../src/plugin-log.mjs';
import { ensureRuntimeDropped } from '../src/runtime-dropper.mjs';
import { readActiveWorkspace } from '../src/server-controller.mjs';

test('redactPluginText 与 logPluginError 脱敏 URL 凭据、Token 与 JWT 且带 [miyoo-plugin] 前缀', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
  const ghToken = 'ghp_1234567890abcdefghij1234567890';
  const raw = `fail https://alice:s3cr3t@example.com/a token=${ghToken} jwt=${jwt}`;
  const redacted = redactPluginText(raw);

  assert.doesNotMatch(redacted, /s3cr3t/);
  assert.doesNotMatch(redacted, new RegExp(ghToken));
  assert.doesNotMatch(redacted, /dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U/);
  assert.match(redacted, /:\/\/\*\*\*:\*\*\*@example\.com/);
  assert.match(redacted, /\[REDACTED\]/);
  assert.match(redacted, /\[REDACTED_JWT\]/);

  const lines = [];
  const origError = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  try {
    logPluginError('同步失败', new Error(raw));
  } finally {
    console.error = origError;
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[miyoo-plugin\] 同步失败: /);
  assert.doesNotMatch(lines[0], /s3cr3t/);
});

test('loadPluginChangelog 静默忽略 ENOENT 但在 EISDIR 等非预期异常时输出诊断日志', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-plugin-changelog-err-'));
  const lines = [];
  const origError = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  try {
    const missing = await loadPluginChangelog(tmp, '1.0.0');
    assert.deepEqual(missing, { current: null, history: [] });
    assert.equal(lines.length, 0);

    await mkdir(path.join(tmp, 'CHANGELOG.md'));
    const dirErr = await loadPluginChangelog(tmp, '1.0.0');
    assert.deepEqual(dirErr, { current: null, history: [] });
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[miyoo-plugin\] 读取 CHANGELOG\.md 失败:/);
  } finally {
    console.error = origError;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('readActiveWorkspace 缺少 host.call 时静默返回 null，调用抛出异常时输出脱敏诊断日志', async () => {
  const lines = [];
  const origError = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  try {
    assert.equal(await readActiveWorkspace({}), null);
    assert.equal(lines.length, 0);

    const res = await readActiveWorkspace({
      host: {
        call: async (method) => {
          if (method === 'workspace.readContext') {
            throw new Error('bridge error https://user:secret@host/ws');
          }
          return null;
        },
      },
    });
    assert.equal(res, null);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[miyoo-plugin\] 读取当前工作区上下文失败:/);
    assert.doesNotMatch(lines[0], /user:secret/);
  } finally {
    console.error = origError;
  }
});

test('ensureRuntimeDropped 遇损坏 manifest 会记录 [miyoo-plugin] 诊断且不吞掉缺失产物异常', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-plugin-dropper-err-'));
  const origHome = process.env.MIYOO_HOME;
  const lines = [];
  const origError = console.error;
  process.env.MIYOO_HOME = path.join(tmp, 'miyoo-home');
  console.error = (...args) => lines.push(args.join(' '));
  try {
    const pluginRoot = path.join(tmp, 'plugin');
    const mcpDist = path.join(pluginRoot, 'packages', 'mcp', 'dist');
    await mkdir(path.join(mcpDist, 'schema'), { recursive: true });
    await writeFile(path.join(mcpDist, 'runtime-manifest.json'), '{not-json', 'utf8');
    await writeFile(path.join(mcpDist, 'mcp-stdio.mjs'), 'export {};\n', 'utf8');
    await writeFile(path.join(mcpDist, 'guide.md'), '# guide\n', 'utf8');

    await assert.rejects(() => ensureRuntimeDropped(pluginRoot, { force: true }));
    assert.ok(
      lines.some((line) => line.startsWith('[miyoo-plugin] 读取 runtime-manifest.json 失败:')),
      `期望记录损坏 manifest 诊断，实际日志：${JSON.stringify(lines)}`,
    );
  } finally {
    console.error = origError;
    if (origHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = origHome;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('ensureRuntimeDropped 创建 stage-kit 顶层软链且二次激活 allPresent 命中不再全量重拷', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-plugin-stagekit-'));
  const origHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(tmp, 'miyoo-home');
  try {
    const pluginRoot = path.join(tmp, 'plugin');
    const mcpDist = path.join(pluginRoot, 'packages', 'mcp', 'dist');
    const serverDist = path.join(pluginRoot, 'packages', 'server', 'dist');
    const canvasDist = path.join(pluginRoot, 'packages', 'canvas', 'dist');
    await mkdir(path.join(mcpDist, 'schema'), { recursive: true });
    await mkdir(path.join(mcpDist, 'stage-kit'), { recursive: true });
    await mkdir(path.join(serverDist, 'schema'), { recursive: true });
    await mkdir(canvasDist, { recursive: true });

    await writeFile(path.join(mcpDist, 'mcp-stdio.mjs'), 'export {};\n', 'utf8');
    await writeFile(path.join(mcpDist, 'guide.md'), '# guide\n', 'utf8');
    await writeFile(path.join(mcpDist, 'schema', 'canvas.schema.json'), '{}\n', 'utf8');
    await writeFile(path.join(mcpDist, 'stage-kit', 'miyoo-stage-kit.js'), 'window.__miyooStageKit = 1;\n', 'utf8');
    await writeFile(path.join(mcpDist, 'stage-kit', 'miyoo-stage-kit.css'), '.stage{}\n', 'utf8');
    await writeFile(path.join(mcpDist, 'runtime-manifest.json'), JSON.stringify({
      version: '0.19.0',
      requiredFiles: [
        'mcp-stdio.mjs',
        'guide.md',
        'stage-kit/miyoo-stage-kit.js',
        'stage-kit/miyoo-stage-kit.css',
        'server/server.mjs',
        'server/bridge.js',
        'canvas-dist/index.html',
        'canvas-dist/workspace.js',
        'canvas-dist/workspace.css',
      ],
    }), 'utf8');
    await writeFile(path.join(serverDist, 'server.mjs'), 'export {};\n', 'utf8');
    await writeFile(path.join(serverDist, 'bridge.js'), 'window.__bridge = 1;\n', 'utf8');
    await writeFile(path.join(serverDist, 'schema', 'canvas.schema.json'), '{}\n', 'utf8');
    await writeFile(path.join(canvasDist, 'index.html'), '<!doctype html>\n', 'utf8');
    await writeFile(path.join(canvasDist, 'workspace.js'), 'console.log(1);\n', 'utf8');
    await writeFile(path.join(canvasDist, 'workspace.css'), 'body{}\n', 'utf8');

    const first = await ensureRuntimeDropped(pluginRoot, { version: '0.19.0' });
    assert.equal(first.updated, true);
    const stageKitLink = path.join(first.runtime, 'stage-kit');
    const linkStat = await lstat(stageKitLink);
    assert.equal(linkStat.isSymbolicLink(), true, '应创建 <runtime>/stage-kit 顶层软链');
    assert.equal(await readlink(stageKitLink), path.join('current', 'stage-kit'));

    const second = await ensureRuntimeDropped(pluginRoot, { version: '0.19.0' });
    assert.equal(second.updated, false, 'stage-kit 就绪后二次激活应命中 allPresent 跳过全量重拷');
    const releases = await readdir(path.join(first.runtime, 'releases'));
    assert.equal(releases.length, 1, '二次激活不应堆积新 releases 目录');
  } finally {
    if (origHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = origHome;
    await rm(tmp, { recursive: true, force: true });
  }
});
