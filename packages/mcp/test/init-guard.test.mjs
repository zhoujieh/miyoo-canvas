import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { initProject, isMiyooSourceRepoRoot } from '../src/init-project.mjs';
import { handleStatusTool } from '../src/tools/status.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = await realpath(fileURLToPath(new URL('../../../', import.meta.url)));

async function createFakeMiyooRepo(dir) {
  const packages = ['packages/schema', 'packages/canvas', 'packages/server', 'packages/mcp'];
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: 'miyoo-canvas',
    private: true,
    type: 'module',
    workspaces: packages,
  }, null, 2) + '\n');
  for (const ws of packages) {
    await mkdir(path.join(dir, ws), { recursive: true });
    await writeFile(path.join(dir, ws, 'package.json'), JSON.stringify({
      name: `@miyoo/${path.basename(ws)}`,
      version: '0.0.0',
    }, null, 2) + '\n');
  }
}

test('[MCP] isMiyooSourceRepoRoot 识别 MiYoo 源码仓并排除普通项目与子目录', async t => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-init-guard-')));
  t.after(async () => rm(temp, { recursive: true, force: true }));

  assert.equal(await isMiyooSourceRepoRoot(repoRoot), true);
  assert.equal(await isMiyooSourceRepoRoot(path.join(repoRoot, 'examples', 'demo-shop')), false);

  const normalProj = path.join(temp, 'normal-app');
  await mkdir(normalProj, { recursive: true });
  await writeFile(path.join(normalProj, 'package.json'), JSON.stringify({ name: 'normal-app', workspaces: ['packages/web'] }));
  assert.equal(await isMiyooSourceRepoRoot(normalProj), false);

  const partialMiyoo = path.join(temp, 'partial-miyoo');
  await mkdir(partialMiyoo, { recursive: true });
  await writeFile(path.join(partialMiyoo, 'package.json'), JSON.stringify({ name: 'miyoo-canvas' }));
  assert.equal(await isMiyooSourceRepoRoot(partialMiyoo), false);

  const legacyRepo = path.join(temp, 'legacy-miyoo-repo');
  await createFakeMiyooRepo(legacyRepo);
  const legacyPkgPath = path.join(legacyRepo, 'package.json');
  const legacyPkg = JSON.parse(await readFile(legacyPkgPath, 'utf8'));
  await writeFile(legacyPkgPath, JSON.stringify({ ...legacyPkg, name: 'miyoo-ux-canvas' }, null, 2) + '\n');
  assert.equal(await isMiyooSourceRepoRoot(legacyRepo), true);
});

test('[MCP] initProject 与 miyoo_init_project 拒绝把 MiYoo 自身源码仓初始化为画布项目', async t => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-self-reject-')));
  const miyooHome = path.join(temp, 'miyoo-home');
  t.after(async () => rm(temp, { recursive: true, force: true }));

  await assert.rejects(
    () => initProject({
      workspaceRoot: repoRoot,
      serverOrigin: 'http://127.0.0.1:49991',
      miyooHomeDir: miyooHome,
      args: { startServer: false },
    }),
    /拒绝将 MiYoo 自身源码仓库根目录初始化为画布项目/,
  );

  // 通过 MCP 工具入口调用也必须拒绝，且不得在源码仓根目录创建 canvas/。
  let writeSerialized = false;
  await assert.rejects(
    () => handleStatusTool('miyoo_init_project', { startServer: false }, {
      project: repoRoot,
      origin: new URL('http://127.0.0.1:49991'),
      miyooHomeDir: miyooHome,
      runSerializedWrite: fn => {
        writeSerialized = true;
        return fn();
      },
    }),
    /拒绝将 MiYoo 自身源码仓库根目录初始化为画布项目/,
  );
  assert.equal(writeSerialized, true);
  await assert.rejects(() => access(path.join(repoRoot, 'canvas', 'canvas.json')));
});

test('[MCP] initProject 拒绝 MiYoo 伪造仓库及工作树，但允许正常项目与 .demo/project 子目录', async t => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-init-scope-')));
  const miyooHome = path.join(temp, 'miyoo-home');
  t.after(async () => rm(temp, { recursive: true, force: true }));

  const fakeRepo = path.join(temp, 'fake-miyoo');
  await createFakeMiyooRepo(fakeRepo);
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: fakeRepo });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: fakeRepo });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: fakeRepo });
  await execFileAsync('git', ['add', '.'], { cwd: fakeRepo });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: fakeRepo });

  // MiYoo 自身工作树根目录同样应被拒绝。
  const worktreeDir = path.join(temp, 'fake-miyoo-wt');
  await execFileAsync('git', ['worktree', 'add', '-b', 'feat-test', worktreeDir], { cwd: fakeRepo });
  await assert.rejects(
    () => initProject({
      workspaceRoot: worktreeDir,
      serverOrigin: 'http://127.0.0.1:49991',
      miyooHomeDir: miyooHome,
      args: { startServer: false },
    }),
    /拒绝将 MiYoo 自身源码仓库根目录初始化为画布项目/,
  );
  await assert.rejects(() => access(path.join(fakeRepo, 'canvas')));

  // .demo/project 子目录（已生成 canvas/canvas.json）不受影响，仍可正常初始化/接管。
  const demoProject = path.join(fakeRepo, '.demo', 'project');
  await mkdir(path.join(demoProject, 'canvas'), { recursive: true });
  await writeFile(path.join(demoProject, 'canvas', 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'demo-shop',
    groups: [],
    pages: [],
    scenes: [],
    links: [],
  }, null, 2) + '\n');
  const demoRes = await initProject({
    workspaceRoot: demoProject,
    serverOrigin: 'http://127.0.0.1:49991',
    miyooHomeDir: miyooHome,
    args: { startServer: false, serviceOrigin: 'http://127.0.0.1:4173' },
  });
  assert.equal(demoRes.ok, true);
  assert.equal(demoRes.projectDir, demoProject);

  // 普通业务项目目录不受影响，可正常初始化。
  const normalProject = path.join(temp, 'biz-app');
  await mkdir(normalProject, { recursive: true });
  await writeFile(path.join(normalProject, 'package.json'), JSON.stringify({ name: 'biz-app', scripts: { dev: 'vite' } }));
  const normalRes = await initProject({
    workspaceRoot: normalProject,
    serverOrigin: 'http://127.0.0.1:49991',
    miyooHomeDir: miyooHome,
    args: { startServer: false },
  });
  assert.equal(normalRes.ok, true);
  assert.equal(normalRes.projectDir, normalProject);
  const canvasAfter = JSON.parse(await readFile(path.join(normalProject, 'canvas', 'canvas.json'), 'utf8'));
  assert.equal(canvasAfter.title, 'biz-app');
});
