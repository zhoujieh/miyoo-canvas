import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { repoConventionViolations } from './check-repo-conventions.mjs';
import { bumpReleaseVersion, isValidSemver } from './release-bump.mjs';
import { readJson } from './test-helpers.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const bumpScript = path.join(repoRoot, 'scripts/release-bump.mjs');

async function withRepoCopy(run, { includeDist = true } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-release-'));
  try {
    for (const item of ['.gitignore', 'package.json', 'package-lock.json', 'orca-plugin.json', 'apps/site/package.json', 'packages', 'scripts']) {
      await cp(path.join(repoRoot, item), path.join(dir, item), {
        recursive: true,
        filter: src => includeDist || !src.endsWith(`${path.sep}dist`),
      });
    }
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('isValidSemver 校验标准 semver 并拒绝非法版本号', () => {
  for (const ok of ['0.0.1', '0.2.1', '1.0.0', '0.3.0-rc.1', '1.2.3+build.4']) {
    assert.equal(isValidSemver(ok), true, ok);
  }
  for (const bad of ['', 'v0.2.1', '0.2', '0.2.1.0', '01.2.3', '0.2.x', ' 0.2.1', '0.2.1 ', null, undefined]) {
    assert.equal(isValidSemver(bad), false, String(bad));
  }
});

test('正常 bump：CLI 一次性同步全部 7 处与 package-lock.json workspace，不改第三方依赖并保留格式', async () => {
  await withRepoCopy(async dir => {
    const beforePkg = await readJson(path.join(dir, 'package.json'));
    const targetVersion = beforePkg.version === '9.9.9' ? '9.9.10' : '9.9.9';
    const beforeLock = await readJson(path.join(dir, 'package-lock.json'));
    const styleqBefore = beforeLock.packages['node_modules/styleq'];

    const stdout = execFileSync(process.execPath, [bumpScript, targetVersion, '--root', dir], { encoding: 'utf8' });
    assert.ok(stdout.includes(targetVersion));

    const rootPkg = await readJson(path.join(dir, 'package.json'));
    const schemaPkg = await readJson(path.join(dir, 'packages/schema/package.json'));
    const canvasPkg = await readJson(path.join(dir, 'packages/canvas/package.json'));
    const serverPkg = await readJson(path.join(dir, 'packages/server/package.json'));
    const mcpPkg = await readJson(path.join(dir, 'packages/mcp/package.json'));
    const pluginPkg = await readJson(path.join(dir, 'packages/plugin/package.json'));
    const plugin = await readJson(path.join(dir, 'orca-plugin.json'));
    const versionJs = await readFile(path.join(dir, 'packages/server/src/domains/kernel/version.mjs'), 'utf8');
    const afterLock = await readJson(path.join(dir, 'package-lock.json'));

    assert.equal(rootPkg.version, targetVersion);
    assert.equal(schemaPkg.version, targetVersion);
    assert.equal(canvasPkg.version, targetVersion);
    assert.equal(serverPkg.version, targetVersion);
    assert.equal(serverPkg.dependencies['@miyoo/schema'], targetVersion);
    assert.equal(mcpPkg.version, targetVersion);
    assert.equal(mcpPkg.dependencies['@miyoo/schema'], targetVersion);
    assert.equal(pluginPkg.version, targetVersion);
    assert.equal(pluginPkg.dependencies['@miyoo/schema'], targetVersion);
    assert.equal(pluginPkg.dependencies['@miyoo/server'], undefined);
    assert.equal(plugin.version, targetVersion);
    assert.ok(versionJs.includes(`RUNTIME_VERSION = '${targetVersion}'`));

    assert.equal(afterLock.version, targetVersion);
    assert.equal(afterLock.packages[''].version, targetVersion);
    for (const ws of ['packages/schema', 'packages/canvas', 'packages/server', 'packages/mcp', 'packages/plugin']) {
      assert.equal(afterLock.packages[ws].version, targetVersion);
    }
    assert.equal(afterLock.packages['packages/server'].dependencies['@miyoo/schema'], targetVersion);
    assert.equal(afterLock.packages['packages/mcp'].dependencies['@miyoo/schema'], targetVersion);
    assert.equal(afterLock.packages['packages/plugin'].dependencies['@miyoo/schema'], targetVersion);
    assert.equal(afterLock.packages['packages/plugin'].dependencies['@miyoo/server'], undefined);
    // 第三方依赖版本号碰巧与当前版本相同时，绝不能被误改。
    assert.deepEqual(afterLock.packages['node_modules/styleq'], styleqBefore);

    const pluginRaw = await readFile(path.join(dir, 'orca-plugin.json'), 'utf8');
    assert.ok(pluginRaw.includes('"engines": { "orca":'));
    const mcpRaw = await readFile(path.join(dir, 'packages/mcp/package.json'), 'utf8');
    assert.ok(mcpRaw.includes('"bin": { "miyoo-mcp": "./src/server.mjs" }'));

    // 源码与 lock 一致，未重建 dist 前普通规范检查通过，--check-dist 提示重新 build。
    assert.deepEqual(repoConventionViolations(dir, { checkDist: false }), []);
    const distErrors = repoConventionViolations(dir, { checkDist: true });
    assert.ok(distErrors.some(e => e.includes('runtime-manifest.json') && e.includes('npm run build')));
    assert.ok(distErrors.some(e => e.includes('packages/server/dist/server.mjs') && e.includes('npm run build')));
    assert.ok(distErrors.some(e => e.includes('packages/mcp/dist/mcp-stdio.mjs') && e.includes('npm run build')));

    // 支持预发布 semver，且再次 bump 保持一致。
    bumpReleaseVersion('0.3.0-rc.1', dir);
    assert.deepEqual(repoConventionViolations(dir, { checkDist: false }), []);
  });
});

test('拒绝非法版本号与错误参数，并保持仓库文件不被改动', async () => {
  await withRepoCopy(async dir => {
    const beforeRoot = await readFile(path.join(dir, 'package.json'), 'utf8');
    const beforeLock = await readFile(path.join(dir, 'package-lock.json'), 'utf8');

    for (const invalid of ['v0.2.2', '0.2', '0.2.1.0', '01.2.3', 'invalid']) {
      assert.throws(() => bumpReleaseVersion(invalid, dir), /非法版本号/);
      assert.throws(() => {
        execFileSync(process.execPath, [bumpScript, invalid, '--root', dir], { stdio: 'pipe' });
      });
    }

    assert.throws(() => {
      execFileSync(process.execPath, [bumpScript, '--root', dir], { stdio: 'pipe' });
    });

    assert.equal(await readFile(path.join(dir, 'package.json'), 'utf8'), beforeRoot);
    assert.equal(await readFile(path.join(dir, 'package-lock.json'), 'utf8'), beforeLock);
  }, { includeDist: false });
});

test('任一文件版本漂移（7 处源码、lock 与 dist 产物）均能被检出并给出修复提示', async () => {
  const driftCases = [
    {
      name: 'package.json version',
      relPath: 'package.json',
      mutate: raw => raw.replace(/"version"\s*:\s*"[^"]+"/, '"version": "9.9.9"'),
      expectIncludes: ['package.json version', 'npm run release:bump'],
    },
    {
      name: 'packages/schema/package.json version',
      relPath: 'packages/schema/package.json',
      mutate: raw => raw.replace(/"version"\s*:\s*"[^"]+"/, '"version": "9.9.9"'),
      expectIncludes: ['packages/schema/package.json version', 'npm run release:bump'],
    },
    {
      name: 'packages/canvas/package.json version',
      relPath: 'packages/canvas/package.json',
      mutate: raw => raw.replace(/"version"\s*:\s*"[^"]+"/, '"version": "9.9.9"'),
      expectIncludes: ['packages/canvas/package.json version', 'npm run release:bump'],
    },
    {
      name: 'packages/server/package.json version',
      relPath: 'packages/server/package.json',
      mutate: raw => raw.replace(/"version"\s*:\s*"[^"]+"/, '"version": "9.9.9"'),
      expectIncludes: ['packages/server/package.json version', 'npm run release:bump'],
    },
    {
      name: 'packages/server/package.json @miyoo/schema 依赖',
      relPath: 'packages/server/package.json',
      mutate: raw => raw.replace(/"@miyoo\/schema"\s*:\s*"[^"]+"/, '"@miyoo/schema": "9.9.9"'),
      expectIncludes: ['packages/server/package.json dependencies["@miyoo/schema"]', 'npm run release:bump'],
    },
    {
      name: 'packages/mcp/package.json version',
      relPath: 'packages/mcp/package.json',
      mutate: raw => raw.replace(/"version"\s*:\s*"[^"]+"/, '"version": "9.9.9"'),
      expectIncludes: ['packages/mcp/package.json version', 'npm run release:bump'],
    },
    {
      name: 'packages/mcp/package.json @miyoo/schema 依赖',
      relPath: 'packages/mcp/package.json',
      mutate: raw => raw.replace(/"@miyoo\/schema"\s*:\s*"[^"]+"/, '"@miyoo/schema": "9.9.9"'),
      expectIncludes: ['packages/mcp/package.json dependencies["@miyoo/schema"]', 'npm run release:bump'],
    },
    {
      name: 'packages/plugin/package.json version',
      relPath: 'packages/plugin/package.json',
      mutate: raw => raw.replace(/"version"\s*:\s*"[^"]+"/, '"version": "9.9.9"'),
      expectIncludes: ['packages/plugin/package.json version', 'npm run release:bump'],
    },
    {
      name: 'packages/plugin/package.json @miyoo/schema 依赖',
      relPath: 'packages/plugin/package.json',
      mutate: raw => raw.replace(/"@miyoo\/schema"\s*:\s*"[^"]+"/, '"@miyoo/schema": "9.9.9"'),
      expectIncludes: ['packages/plugin/package.json dependencies["@miyoo/schema"]', 'npm run release:bump'],
    },
    {
      name: 'orca-plugin.json version',
      relPath: 'orca-plugin.json',
      mutate: raw => raw.replace(/"version"\s*:\s*"[^"]+"/, '"version": "9.9.9"'),
      expectIncludes: ['orca-plugin.json version', 'npm run release:bump'],
    },
    {
      name: 'packages/server/src/domains/kernel/version.mjs RUNTIME_VERSION',
      relPath: 'packages/server/src/domains/kernel/version.mjs',
      mutate: () => "export const RUNTIME_VERSION = '9.9.9';\n",
      expectIncludes: ['packages/server/src/domains/kernel/version.mjs', 'npm run release:bump'],
    },
    {
      name: 'package-lock.json workspace version',
      relPath: 'package-lock.json',
      mutate: raw => {
        const lock = JSON.parse(raw);
        lock.packages['packages/server'].version = '9.9.9';
        return JSON.stringify(lock, null, 2) + '\n';
      },
      expectIncludes: ['package-lock.json packages["packages/server"].version', 'npm run release:bump'],
    },
    {
      name: 'packages/mcp/dist/runtime-manifest.json version',
      relPath: 'packages/mcp/dist/runtime-manifest.json',
      mutate: raw => raw.replace(/"version"\s*:\s*"[^"]+"/, '"version": "9.9.9"'),
      expectIncludes: ['packages/mcp/dist/runtime-manifest.json', 'npm run build'],
    },
    {
      name: 'packages/server/dist/server.mjs 运行时版本',
      relPath: 'packages/server/dist/server.mjs',
      mutate: () => 'var v="9.9.9";function s(){return {ok:!0,version:v,pid:1}}',
      expectIncludes: ['packages/server/dist/server.mjs', 'npm run build'],
    },
    {
      name: 'packages/mcp/dist/mcp-stdio.mjs 运行时版本',
      relPath: 'packages/mcp/dist/mcp-stdio.mjs',
      mutate: () => 'var v="9.9.9";const x={serverInfo:{name:"miyoo-canvas",version:v}};',
      expectIncludes: ['packages/mcp/dist/mcp-stdio.mjs', 'npm run build'],
    },
  ];

  await withRepoCopy(async dir => {
    assert.deepEqual(repoConventionViolations(dir, { checkDist: true }), []);

    for (const item of driftCases) {
      const targetPath = path.join(dir, item.relPath);
      const original = await readFile(targetPath, 'utf8');
      try {
        await writeFile(targetPath, item.mutate(original), 'utf8');
        const errors = repoConventionViolations(dir, { checkDist: true });
        assert.ok(
          errors.some(err => item.expectIncludes.every(token => err.includes(token))),
          `未检出 ${item.name} 漂移，实际报错：${JSON.stringify(errors)}`,
        );
      } finally {
        await writeFile(targetPath, original, 'utf8');
      }
    }
  });
});
