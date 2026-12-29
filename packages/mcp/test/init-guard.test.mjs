import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { profileDirFor, projectIdFor } from '@miyoo/server/project-location';
import { inferWebServicesFromProject, initProject, isMiyooSourceRepoRoot } from '../src/init-project.mjs';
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
  assert.equal(await isMiyooSourceRepoRoot(path.join(repoRoot, 'assets', 'starter-project')), false);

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

test('[MCP][隔离] initProject：父目录已有画布时在子目录与独立子 Git 仓初始化不吸附且不覆写父 slug（#201）', async t => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-init-nested-')));
  const miyooHome = path.join(temp, 'miyoo-home');
  t.after(async () => rm(temp, { recursive: true, force: true }));

  const parentProject = path.join(temp, 'shop-parent');
  await mkdir(parentProject, { recursive: true });
  const parentRes = await initProject({
    workspaceRoot: parentProject,
    serverOrigin: 'http://127.0.0.1:49991',
    miyooHomeDir: miyooHome,
    args: { startServer: false, slug: 'parent-shop', title: '父项目' },
  });
  assert.equal(parentRes.ok, true);
  assert.equal(parentRes.projectDir, parentProject);

  const parentProfileFile = path.join(profileDirFor(projectIdFor(parentProject), miyooHome), 'profile.json');
  const readSlug = async file => JSON.parse(await readFile(file, 'utf8')).slug;
  assert.equal(await readSlug(parentProfileFile), 'parent-shop');

  // 1) 父目录已有 canvas/canvas.json，在独立子 Git 仓内初始化不得向上吸附或改写父 slug
  const subRepo = path.join(parentProject, 'wsxc_album');
  await mkdir(subRepo, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: subRepo });
  const subGitRes = await initProject({
    workspaceRoot: subRepo,
    serverOrigin: 'http://127.0.0.1:49991',
    miyooHomeDir: miyooHome,
    args: { startServer: false, slug: 'sub-album', title: '子相册' },
  });
  assert.equal(subGitRes.ok, true);
  assert.equal(subGitRes.projectDir, subRepo);
  assert.equal(await readSlug(parentProfileFile), 'parent-shop');
  const subGitProfileFile = path.join(profileDirFor(projectIdFor(subRepo), miyooHome), 'profile.json');
  assert.equal(await readSlug(subGitProfileFile), 'sub-album');
  const subGitCanvas = JSON.parse(await readFile(path.join(subRepo, 'canvas', 'canvas.json'), 'utf8'));
  assert.equal(subGitCanvas.schema, SCHEMA_VERSION);
  assert.equal(subGitCanvas.title, '子相册');

  // 2) 父目录已有 canvas/canvas.json（非 Git），在普通子目录内初始化同样不吸附父项目
  const subDir = path.join(parentProject, 'sub-app');
  await mkdir(subDir, { recursive: true });
  const subDirRes = await initProject({
    workspaceRoot: subDir,
    serverOrigin: 'http://127.0.0.1:49991',
    miyooHomeDir: miyooHome,
    args: { startServer: false, slug: 'sub-app-slug', title: '子目录项目' },
  });
  assert.equal(subDirRes.ok, true);
  assert.equal(subDirRes.projectDir, subDir);
  assert.equal(await readSlug(parentProfileFile), 'parent-shop');
  const subDirProfileFile = path.join(profileDirFor(projectIdFor(subDir), miyooHome), 'profile.json');
  assert.equal(await readSlug(subDirProfileFile), 'sub-app-slug');
});

test('[MCP] #298 inferWebServicesFromProject 一层子目录探测、多端口消歧与符号链接跳过', async t => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-init-web-')));
  const miyooHome = path.join(temp, 'miyoo-home');
  t.after(async () => rm(temp, { recursive: true, force: true }));

  // 1) 单子目录 Web 服务自动命中并写入 profile.json
  const singleProj = path.join(temp, 'single-sub');
  await mkdir(path.join(singleProj, 'web'), { recursive: true });
  await writeFile(path.join(singleProj, 'web', 'package.json'), JSON.stringify({
    name: 'single-web',
    scripts: { dev: 'vite --port 4177' },
  }));
  const singleRes = await initProject({
    workspaceRoot: singleProj,
    serverOrigin: 'http://127.0.0.1:49991',
    miyooHomeDir: miyooHome,
    args: { startServer: false },
  });
  assert.equal(singleRes.ok, true);
  assert.equal(singleRes.services.length, 1);
  assert.equal(singleRes.services[0].origin, 'http://127.0.0.1:4177');
  assert.equal(singleRes.inferredCandidates, undefined);

  // 2) 多子目录不同端口：返回 inferredCandidates 且不盲猜单选
  const multiProj = path.join(temp, 'multi-sub');
  await mkdir(path.join(multiProj, 'admin'), { recursive: true });
  await mkdir(path.join(multiProj, 'h5'), { recursive: true });
  await writeFile(path.join(multiProj, 'admin', 'package.json'), JSON.stringify({
    name: 'admin-app',
    scripts: { dev: 'next dev -p 3000' },
  }));
  await writeFile(path.join(multiProj, 'h5', 'package.json'), JSON.stringify({
    name: 'h5-app',
    scripts: { dev: 'vite --port 8083' },
  }));
  const multiRes = await initProject({
    workspaceRoot: multiProj,
    serverOrigin: 'http://127.0.0.1:49991',
    miyooHomeDir: miyooHome,
    args: { startServer: false },
  });
  assert.equal(multiRes.ok, true);
  assert.equal(multiRes.services.length, 0);
  assert.equal(multiRes.inferredCandidates.length, 2);
  const dirs = multiRes.inferredCandidates.map(c => c.dir).sort();
  assert.deepEqual(dirs, ['admin', 'h5']);
  assert.ok(multiRes.needsConfirmation.some(msg => msg.includes('3000') && msg.includes('8083')));

  // 3) 符号链接子目录必须跳过，不得误识别外部目录
  const externalDir = path.join(temp, 'external-web');
  await mkdir(externalDir, { recursive: true });
  await writeFile(path.join(externalDir, 'package.json'), JSON.stringify({
    name: 'ext-web',
    scripts: { dev: 'vite --port 9999' },
  }));
  const linkProj = path.join(temp, 'symlink-sub');
  await mkdir(linkProj, { recursive: true });
  await symlink(externalDir, path.join(linkProj, 'linked-web'));
  const linkScan = await inferWebServicesFromProject(linkProj);
  assert.equal(linkScan.selected, null);
  assert.equal(linkScan.candidates.length, 0);

  // 4) 兼容 packages/<pkg>/package.json 单层工作区子包
  const monoProj = path.join(temp, 'mono-sub');
  await mkdir(path.join(monoProj, 'packages', 'portal'), { recursive: true });
  await writeFile(path.join(monoProj, 'packages', 'portal', 'package.json'), JSON.stringify({
    name: 'portal',
    scripts: { dev: 'vite --port 5288' },
  }));
  const monoScan = await inferWebServicesFromProject(monoProj);
  assert.equal(monoScan.selected?.origin, 'http://127.0.0.1:5288');
  assert.equal(monoScan.selected?.dir, 'packages/portal');
});
