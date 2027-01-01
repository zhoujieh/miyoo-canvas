// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ensureRuntimeDropped } from '../src/runtime-dropper.mjs';

/**
 * 构造最小可通过落盘校验的虚拟插件产物目录
 * @param {string} pluginRoot
 * @param {string} version
 */
async function createMockPluginDist(pluginRoot, version) {
  const mcpDist = path.join(pluginRoot, 'packages', 'mcp', 'dist');
  const serverDist = path.join(pluginRoot, 'packages', 'server', 'dist');
  const canvasDist = path.join(pluginRoot, 'packages', 'canvas', 'dist');
  await mkdir(path.join(mcpDist, 'schema'), { recursive: true });
  await mkdir(path.join(serverDist, 'schema'), { recursive: true });
  await mkdir(canvasDist, { recursive: true });

  await Promise.all([
    writeFile(path.join(mcpDist, 'mcp-stdio.mjs'), 'export {};\n', 'utf8'),
    writeFile(path.join(mcpDist, 'guide.md'), '# guide\n', 'utf8'),
    writeFile(path.join(mcpDist, 'schema', 'canvas.schema.json'), '{}\n', 'utf8'),
    writeFile(path.join(mcpDist, 'runtime-manifest.json'), JSON.stringify({ version, requiredFiles: [] }), 'utf8'),
    writeFile(path.join(serverDist, 'server.mjs'), 'export {};\n', 'utf8'),
    writeFile(path.join(serverDist, 'bridge.js'), 'console.log(1);\n', 'utf8'),
    writeFile(path.join(serverDist, 'schema', 'canvas.schema.json'), '{}\n', 'utf8'),
    writeFile(path.join(canvasDist, 'index.html'), '<!doctype html>\n', 'utf8'),
    writeFile(path.join(canvasDist, 'workspace.js'), 'export {};\n', 'utf8'),
    writeFile(path.join(canvasDist, 'workspace.css'), 'body{}\n', 'utf8'),
  ]);
}

test('ensureRuntimeDropped 收窄 -local. 本地副本保留期至 20 分钟并保留最近 3 份与未满 24h 的正式版目录', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-plugin-local-retention-'));
  const origHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(tmp, 'miyoo-home');
  try {
    const pluginRoot = path.join(tmp, 'plugin');
    await createMockPluginDist(pluginRoot, '0.19.0-local.8');

    const nowSec = Math.floor(Date.now() / 1000);
    const releasesDir = path.join(process.env.MIYOO_HOME, 'runtime', 'releases');
    await mkdir(releasesDir, { recursive: true });

    // 1 份未满 24h（2 小时前）的正式版目录，不应被 -local. 短保留期误删
    const formalRelease = '0.18.0-1000-1000-formal';
    const formalDir = path.join(releasesDir, formalRelease);
    await mkdir(formalDir, { recursive: true });
    await utimes(formalDir, nowSec - 2 * 60 * 60, nowSec - 2 * 60 * 60);

    // 模拟连续 8 次 -local. 释放：前 7 份先落盘（其中前 5 份 mtime 早于 25 分钟前），第 8 份由 ensureRuntimeDropped 触发清理
    /** @type {string[]} */
    const localReleases = [];
    for (let i = 1; i <= 7; i += 1) {
      const name = `0.19.0-local.${i}-1000-${1000 + i}-abc00${i}`;
      localReleases.push(name);
      const dir = path.join(releasesDir, name);
      await mkdir(dir, { recursive: true });
      const ageSec = i <= 5 ? (35 - i) * 60 : (10 - i) * 60;
      await utimes(dir, nowSec - ageSec, nowSec - ageSec);
    }

    const result = await ensureRuntimeDropped(pluginRoot, {
      version: '0.19.0-local.8',
      force: true,
      source: 'local-main',
    });
    assert.equal(result.updated, true);
    assert.ok(result.release);

    const remaining = (await readdir(releasesDir)).sort();
    const remainingLocal = remaining.filter(name => name.includes('-local.'));

    assert.equal(remainingLocal.length, 3, `应仅保留最近 3 份 -local. 目录，实际：${JSON.stringify(remainingLocal)}`);
    assert.ok(remainingLocal.includes(localReleases[5]), '第 6 次 -local. 目录应保留');
    assert.ok(remainingLocal.includes(localReleases[6]), '第 7 次 -local. 目录应保留');
    assert.ok(remainingLocal.includes(result.release), '第 8 次当前活跃 -local. 目录应保留');
    for (let i = 0; i < 5; i += 1) {
      assert.ok(!remainingLocal.includes(localReleases[i]), `早于 25 分钟的第 ${i + 1} 次 -local. 目录应已清理`);
    }
    assert.ok(remaining.includes(formalRelease), '未满 24h 的正式版目录不应被误删');
  } finally {
    if (origHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = origHome;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('ensureRuntimeDropped 支持通过 localReleaseMaxAgeMs 覆盖 -local. 副本保留时长', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-plugin-local-override-'));
  const origHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(tmp, 'miyoo-home');
  try {
    const pluginRoot = path.join(tmp, 'plugin');
    await createMockPluginDist(pluginRoot, '0.19.0-local.5');

    const nowSec = Math.floor(Date.now() / 1000);
    const releasesDir = path.join(process.env.MIYOO_HOME, 'runtime', 'releases');
    await mkdir(releasesDir, { recursive: true });

    const oldLocal = '0.19.0-local.1-1000-1001-old001';
    const oldDir = path.join(releasesDir, oldLocal);
    await mkdir(oldDir, { recursive: true });
    await utimes(oldDir, nowSec - 120, nowSec - 120);

    for (let i = 2; i <= 4; i += 1) {
      const dir = path.join(releasesDir, `0.19.0-local.${i}-1000-${1000 + i}-new00${i}`);
      await mkdir(dir, { recursive: true });
      await utimes(dir, nowSec - (5 - i) * 10, nowSec - (5 - i) * 10);
    }

    await ensureRuntimeDropped(pluginRoot, {
      version: '0.19.0-local.5',
      force: true,
      keepReleases: 3,
      localReleaseMaxAgeMs: 60 * 1000,
    });

    const remaining = await readdir(releasesDir);
    assert.ok(!remaining.includes(oldLocal), '超过自定义 localReleaseMaxAgeMs 且不在最近 3 份内的 -local. 目录应被清理');
  } finally {
    if (origHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = origHome;
    await rm(tmp, { recursive: true, force: true });
  }
});
