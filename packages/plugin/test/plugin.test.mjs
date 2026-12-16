import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolvePluginRoot } from '../src/main.mjs';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

test('resolvePluginRoot 同时兼容源码包路径与精简发布布局', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-plugin-root-'));
  try {
    const releaseWorkerDir = path.join(tmp, 'release', 'worker');
    await mkdir(releaseWorkerDir, { recursive: true });
    await writeFile(path.join(tmp, 'release', 'orca-plugin.json'), '{}', 'utf8');
    assert.equal(resolvePluginRoot(releaseWorkerDir), path.join(tmp, 'release'));

    const monoSrcDir = path.join(tmp, 'mono', 'packages', 'plugin', 'src');
    await mkdir(monoSrcDir, { recursive: true });
    await writeFile(path.join(tmp, 'mono', 'orca-plugin.json'), '{}', 'utf8');
    assert.equal(resolvePluginRoot(monoSrcDir), path.join(tmp, 'mono'));

    assert.equal(resolvePluginRoot(path.join(pkgRoot, 'src')), repoRoot.replace(/\/$/, ''));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('packages/plugin 源码不再使用相对路径直连服务端内部文件', async () => {
  const mainSource = await readFile(path.join(pkgRoot, 'src', 'main.mjs'), 'utf8');
  assert.doesNotMatch(mainSource, /\.\.\/.*packages\/server\/src/);
  assert.match(mainSource, /from\s+['"]@miyoo\/server\/control['"]/);
  assert.match(mainSource, /from\s+['"]@miyoo\/server\/project-location['"]/);
  assert.match(mainSource, /from\s+['"]@miyoo\/server\/version['"]/);
});

test('构建后的 plugin/dist 产物可在无 node_modules 的隔离目录独立导入执行', async () => {
  const distMain = path.join(pkgRoot, 'dist', 'main.mjs');
  const distRunner = path.join(pkgRoot, 'dist', 'update-runner.mjs');
  const mainCode = await readFile(distMain, 'utf8');
  const runnerCode = await readFile(distRunner, 'utf8');

  for (const code of [mainCode, runnerCode]) {
    assert.doesNotMatch(code, /from\s+['"]@miyoo\//);
    assert.doesNotMatch(code, /from\s+['"]\.\.?\//);
  }

  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-plugin-isolated-'));
  try {
    const workerDir = path.join(tmp, 'worker');
    await mkdir(workerDir, { recursive: true });
    await writeFile(path.join(tmp, 'orca-plugin.json'), '{}', 'utf8');
    await copyFile(distMain, path.join(workerDir, 'main.mjs'));
    await copyFile(distRunner, path.join(workerDir, 'update-runner.mjs'));

    const isolatedMainUrl = pathToFileURL(path.join(workerDir, 'main.mjs')).href;
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import activate, { resolvePluginRoot, createServerController } from ${JSON.stringify(isolatedMainUrl)}; console.log(JSON.stringify({ hasActivate: typeof activate === 'function', hasController: typeof createServerController === 'function', root: resolvePluginRoot() }));`,
      ],
      { encoding: 'utf8', cwd: tmp },
    );
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.hasActivate, true);
    assert.equal(parsed.hasController, true);
    assert.equal(path.basename(parsed.root), path.basename(tmp));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
