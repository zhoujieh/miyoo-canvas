import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  allocateSlugInList,
  applyProjectStageUpdate,
  buildSanitizedOrcaEnv,
  canvasOriginFor,
  cleanRecentProjects,
  DEFAULT_PROJECT_STAGE,
  DEFAULT_SERVER_PORT,
  deriveBaseSlug,
  directoryExists,
  fetchServerStatus,
  findNearestCanvasProjectRoot,
  hasValidCanvasProject,
  isBroadSystemOrHomeDir,
  isBuiltinExampleProject,
  isCanvasServerPid,
  isManagedProfileDir,
  isValidProjectStage,
  isValidSlug,
  legacyLockFilePath,
  legacyProbeLockFilePath,
  localRequest,
  lockFileExists,
  lockFilePath,
  matchCanvasServerCommand,
  miyooHome,
  normalizeProjectStage,
  normalizeSlashes,
  normalizeSlugSegment,
  normalizeStageOrder,
  pidAlive,
  portFromOrigin,
  profileDirFor,
  PROJECT_STAGES,
  projectIdFor,
  readLegacyServerLock,
  readRecentProjects,
  readServerLock,
  recentProjectsFilePath,
  recordRecentProject,
  redactHostText,
  resolveProjectLocation,
  resolveRelocatedRecentProject,
  resolveSafeCwd,
  runtimeDir,
  samePath,
  statusMatchesTargetPort,
  syncRecentProjectUuid,
  truncateSlug,
  updateRecentProjectStage,
  within,
  withRegistryLock,
} from '../src/host.mjs';

test('[Schema/Host] location：路径、slug 推导与分配、锁路径及 Git/Canvas 项目定位', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-schema-host-loc-'));
  try {
    assert.equal(miyooHome(tmp), path.resolve(tmp));
    assert.equal(runtimeDir(tmp), path.join(path.resolve(tmp), 'runtime'));
    assert.equal(lockFilePath(DEFAULT_SERVER_PORT, tmp), path.join(path.resolve(tmp), 'runtime', `server.${DEFAULT_SERVER_PORT}.lock`));
    assert.throws(() => lockFilePath(0, tmp));
    assert.equal(recentProjectsFilePath(tmp), path.join(path.resolve(tmp), 'recent-projects.json'));
    assert.equal(legacyLockFilePath(tmp), path.join(path.resolve(tmp), 'runtime', 'server.lock'));
    assert.equal(legacyProbeLockFilePath(tmp), path.join(path.resolve(tmp), 'runtime', 'detached.lock'));

    assert.equal(normalizeSlugSegment('  My_App!! 2026  '), 'my-app-2026');
    assert.equal(truncateSlug('alpha-beta-gamma-delta-epsilon', 18), 'alpha-beta-gamma');
    assert.equal(truncateSlug('abcdefghijklmnopqrstuvwx-yz', 10), 'abcdefghij');
    assert.equal(isValidSlug('demo-app'), true);
    assert.equal(isValidSlug('api'), false);
    assert.equal(isValidSlug('xn-bad'), false);
    assert.equal(isValidSlug('bad--slug'), false);

    assert.equal(deriveBaseSlug('/tmp/MyDemoApp'), 'mydemoapp');
    assert.equal(deriveBaseSlug('/tmp/xn-demo'), 'p-xn-demo');
    assert.equal(deriveBaseSlug('/tmp/api'), 'api-app');
    assert.equal(deriveBaseSlug('/tmp/whatever', 'custom-slug'), 'custom-slug');
    assert.throws(() => deriveBaseSlug('/tmp/whatever', 'INVALID!'));
    assert.throws(() => deriveBaseSlug('/tmp/___'));

    assert.equal(allocateSlugInList('/tmp/parent/app', []), 'app');
    assert.equal(allocateSlugInList('/tmp/parent/app', [{ slug: 'app', projectDir: '/other' }]), 'parent-app');
    assert.equal(
      allocateSlugInList('/tmp/parent/app', [
        { slug: 'app', projectDir: '/a' },
        { slug: 'parent-app', projectDir: '/b' },
      ]),
      'app-2',
    );
    assert.equal(allocateSlugInList('/tmp/parent/app', [], { matchedSlug: 'saved-slug' }), 'saved-slug');
    assert.equal(allocateSlugInList('/tmp/parent/app', [], { profileSlug: 'prof-slug' }), 'prof-slug');
    assert.throws(() => allocateSlugInList('/tmp/parent/app', [{ slug: 'taken', projectDir: '/x' }], { explicitSlug: 'taken' }), /SLUG_CONFLICT|已被其他项目/);

    assert.equal(within(tmp, path.join(tmp, 'sub', 'file.json')), true);
    assert.equal(within(tmp, path.resolve(tmp, '..')), false);
    assert.equal(await samePath(tmp, path.join(tmp, '.')), true);
    assert.equal(await samePath(null, null), true);
    assert.equal(await samePath(tmp, null), false);
    assert.equal(await isBroadSystemOrHomeDir('/tmp'), true);
    assert.equal(await isBroadSystemOrHomeDir(''), true);
    assert.equal(await isBroadSystemOrHomeDir(path.join(tmp, 'demo-app')), false);

    const projectDir = path.join(tmp, 'demo-app');
    const nestedDir = path.join(projectDir, 'packages', 'web');
    await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
    await mkdir(nestedDir, { recursive: true });
    await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), '{"title":"Demo"}\n', 'utf8');
    assert.equal(await hasValidCanvasProject(projectDir), true);
    assert.equal(await hasValidCanvasProject(path.join(tmp, 'missing')), false);
    assert.equal(await samePath(await findNearestCanvasProjectRoot(nestedDir), projectDir), true);
    assert.equal(await findNearestCanvasProjectRoot(''), null);

    const locNonGit = await resolveProjectLocation(nestedDir);
    assert.equal(await samePath(locNonGit.root, projectDir), true);
    assert.equal(locNonGit.isGit, false);

    execFileSync('git', ['init', '-q'], { cwd: projectDir });
    const locGit = await resolveProjectLocation(nestedDir);
    assert.equal(await samePath(locGit.root, projectDir), true);
    assert.equal(locGit.isGit, true);

    const projectId = projectIdFor(projectDir);
    assert.match(projectId, /^demo-app-[0-9a-f]{8}$/);
    assert.equal(profileDirFor(projectId, tmp), path.join(path.resolve(tmp), 'projects', projectId));
    assert.throws(() => profileDirFor('INVALID!', tmp));
    assert.equal(resolveSafeCwd(tmp), tmp);
    assert.ok(resolveSafeCwd(path.join(tmp, 'non-existent-dir')));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('[Schema/Host] process：HTTP 探活、锁读取、命令行识别与进程存活判定', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-schema-host-proc-'));
  const srv = http.createServer((req, res) => {
    if (req.url === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pid: process.pid, port: srv.address().port }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  try {
    const port = srv.address().port;
    const origin = canvasOriginFor(port);
    assert.equal(portFromOrigin(origin), port);
    assert.equal(portFromOrigin('bad-url', 1234), 1234);
    assert.equal(portFromOrigin(null, 4321), 4321);
    assert.equal(normalizeSlashes('a\\b\\c'), 'a/b/c');

    const status = await fetchServerStatus(origin);
    assert.equal(status?.ok, true);
    assert.equal(statusMatchesTargetPort(status, port), true);
    assert.equal(statusMatchesTargetPort(status, port + 1), false);
    assert.equal(statusMatchesTargetPort(null, port), false);
    const miss = await localRequest(origin, '/missing');
    assert.equal(miss?.status, 404);
    assert.equal(await localRequest('not-a-url', '/api/status'), null);

    assert.equal(await lockFileExists(port, tmp), false);
    assert.equal(await readServerLock(port, tmp), null);
    assert.equal(await readLegacyServerLock(tmp), null);
    await mkdir(runtimeDir(tmp), { recursive: true });
    await writeFile(lockFilePath(port, tmp), JSON.stringify({ pid: process.pid, port, token: 'abc' }));
    await writeFile(legacyLockFilePath(tmp), JSON.stringify({ pid: process.pid, token: 'legacy' }));
    assert.equal(await lockFileExists(port, tmp), true);
    assert.equal((await readServerLock(port, tmp))?.token, 'abc');
    assert.equal((await readLegacyServerLock(tmp))?.token, 'legacy');

    assert.equal(pidAlive(process.pid), true);
    assert.equal(pidAlive(0), false);
    assert.equal(await isCanvasServerPid(process.pid), false);
    assert.equal(await isCanvasServerPid(0), false);

    assert.equal(matchCanvasServerCommand({ execPath: '/usr/bin/node', argv: ['/usr/bin/node', '--import', 'x', '/app/packages/server/src/server.mjs'] }), true);
    assert.equal(matchCanvasServerCommand({ execPath: '/usr/bin/node', argv: ['/usr/bin/node', '-e', 'console.log(1)'] }), false);
    assert.equal(matchCanvasServerCommand({ execPath: '/usr/bin/node', argsLine: '/usr/bin/node --import foo /x/runtime/current/server/server.mjs --port 47631' }), true);
    assert.equal(matchCanvasServerCommand({ execPath: '/usr/bin/node', argsLine: '/usr/bin/node -- /x/server/probe-server.mjs', allowLegacyProbe: true }), true);
    assert.equal(matchCanvasServerCommand({ execPath: '/Applications/Orca.app/Contents/MacOS/Orca', argsLine: 'Orca /x/packages/server/dist/server.mjs', envText: 'ELECTRON_RUN_AS_NODE=1' }), true);
    assert.equal(matchCanvasServerCommand({ execPath: '/bin/bash', argsLine: 'bash server.mjs' }), false);

    const sanitizedEnv = buildSanitizedOrcaEnv({
      PATH: '/usr/bin',
      ORCA_SESSION_ID: 'secret-session',
      ORCA_BOT_TOOLS_TOKEN: 'secret-token',
    });
    assert.equal(sanitizedEnv.PATH, '/usr/bin');
    assert.equal(sanitizedEnv.ORCA_SESSION_ID, undefined);
    assert.equal(sanitizedEnv.ORCA_BOT_TOOLS_TOKEN, undefined);

    const redacted = redactHostText(new Error('Authorization: Bearer supersecret123 https://user:pass@example.com/a'));
    assert.doesNotMatch(redacted, /supersecret123|user:pass/);
    assert.match(redacted, /\[REDACTED\]/);
  } finally {
    await new Promise(resolve => srv.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});

test('[Schema/Host] registry & project-stage：recent-projects 读写清理、阶段更新与内置示例识别', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-schema-host-reg-'));
  try {
    assert.equal(PROJECT_STAGES.includes(DEFAULT_PROJECT_STAGE), true);
    assert.equal(isValidProjectStage('done'), true);
    assert.equal(isValidProjectStage('unknown'), false);
    assert.equal(normalizeProjectStage('bad'), DEFAULT_PROJECT_STAGE);
    assert.equal(normalizeStageOrder(3), 3);
    assert.equal(normalizeStageOrder('bad'), null);

    const projA = path.join(tmp, 'proj-alpha');
    const projB = path.join(tmp, 'proj-beta');
    const fakePlugin = path.join(tmp, 'fake-plugin');
    const starterDir = path.join(fakePlugin, 'assets', 'starter-project');
    await mkdir(path.join(projA, 'canvas'), { recursive: true });
    await mkdir(path.join(projB, 'canvas'), { recursive: true });
    await mkdir(path.join(starterDir, 'canvas'), { recursive: true });
    await writeFile(path.join(projA, 'canvas', 'canvas.json'), '{"title":"Alpha","iteration":"S1"}\n');
    await writeFile(path.join(projB, 'canvas', 'canvas.json'), '{"title":"Beta"}\n');
    await writeFile(path.join(starterDir, 'canvas', 'canvas.json'), '{"title":"Starter"}\n');
    await writeFile(path.join(fakePlugin, 'orca-plugin.json'), '{"id":"miyoo-canvas"}\n');

    assert.equal(await directoryExists(projA), true);
    assert.equal(await directoryExists(path.join(tmp, 'missing')), false);
    assert.equal(await isBuiltinExampleProject(projA), false);
    assert.equal(await isBuiltinExampleProject(starterDir), true);
    assert.equal(await isBuiltinExampleProject('/tmp/plugins/zhoujieh.miyoo-canvas/0.19.0/assets/starter-project'), true);

    const brokenLink = path.join(tmp, 'broken-link');
    await symlink(starterDir, brokenLink);
    assert.equal(await isBuiltinExampleProject(brokenLink), true);

    assert.equal((await readRecentProjects({ miyooHomeDir: tmp })).projects.length, 0);
    const recA = await recordRecentProject({ projectDir: projA, miyooHomeDir: tmp });
    assert.equal(recA?.slug, 'proj-alpha');
    assert.equal(recA?.title, 'Alpha');
    assert.equal(recA?.iteration, 'S1');
    const recB = await recordRecentProject({ projectDir: projB, miyooHomeDir: tmp });
    assert.equal(recB?.slug, 'proj-beta');
    assert.equal(await recordRecentProject({ projectDir: starterDir, miyooHomeDir: tmp }), null);

    // 写入一条内置示例记录并测试 cleanRecentProjects 自动剔除
    const regFile = recentProjectsFilePath(tmp);
    const before = await readRecentProjects({ miyooHomeDir: tmp });
    await writeFile(regFile, JSON.stringify({
      version: 1,
      projects: [...before.projects, { slug: 'starter', projectDir: starterDir }],
    }));
    const cleaned = await cleanRecentProjects({ miyooHomeDir: tmp, pluginRoot: fakePlugin });
    assert.equal(cleaned.cleaned, true);
    assert.equal(cleaned.removed.length, 1);

    const stageRes = await updateRecentProjectStage({
      slug: 'proj-alpha',
      stage: 'done',
      orderedSlugs: ['proj-alpha'],
      miyooHomeDir: tmp,
    });
    assert.equal(stageRes?.updated.stage, 'done');
    assert.equal(stageRes?.updated.stageOrder, 0);

    const fallbackRes = await applyProjectStageUpdate([], {
      slug: 'proj-new',
      stage: 'in-review',
      fallbackEntry: { projectDir: projB, title: 'Beta2' },
      maxProjects: 20,
      isBuiltinProject: async () => false,
      samePath,
    });
    assert.equal(fallbackRes?.updated.slug, 'proj-new');
    assert.equal(fallbackRes?.updated.stage, 'in-review');

    // 验证 updateRecentProjectStage 参数校验与 cleanRecentProjects 无变化快路径
    await assert.rejects(updateRecentProjectStage({ slug: '', stage: 'done', miyooHomeDir: tmp }), /INVALID_SLUG|项目短名无效/);
    await assert.rejects(updateRecentProjectStage({ slug: 'proj-alpha', stage: 'bad', miyooHomeDir: tmp }), /INVALID_STAGE|项目阶段参数无效/);
    await assert.rejects(updateRecentProjectStage({ slug: 'proj-alpha', stage: 'done', orderedSlugs: [123], miyooHomeDir: tmp }), /INVALID_ORDERED_SLUGS|字符串数组/);
    const cleanNoop = await cleanRecentProjects({ miyooHomeDir: tmp, pluginRoot: fakePlugin });
    assert.equal(cleanNoop.cleaned, false);

    // 验证历史无 slug 记录回填（含 profile.json slug 读取）
    const profDir = profileDirFor(projectIdFor(projB), tmp);
    await mkdir(profDir, { recursive: true });
    await writeFile(path.join(profDir, 'profile.json'), JSON.stringify({ slug: 'beta-from-profile' }));
    await writeFile(regFile, JSON.stringify({
      version: 1,
      projects: [{ projectDir: projB, profileDir: profDir }],
    }));
    await recordRecentProject({ projectDir: projA, miyooHomeDir: tmp });
    const afterBackfill = await readRecentProjects({ miyooHomeDir: tmp });
    assert.ok(afterBackfill.projects.some(p => p.slug === 'beta-from-profile'));

    // 验证损坏 JSON 降级与 withRegistryLock 过期锁回收
    const lockPath = regFile + '.lock';
    await writeFile(lockPath, JSON.stringify({ pid: 999999, createdAt: 0, token: 'stale' }));
    const lockResult = await withRegistryLock(tmp, async ({ verifyLock }) => verifyLock());
    assert.equal(lockResult, true);

    await writeFile(regFile, '{corrupt json');
    assert.deepEqual((await readRecentProjects({ miyooHomeDir: tmp })).projects, []);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('[Schema/Host] registry-relocation：projectUuid 同步、目录搬迁继承与安全边界校验', async () => {
  const { rename } = await import('node:fs/promises');
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-schema-host-reloc-'));
  try {
    const mh = path.join(tmp, 'home');
    const oldDir = path.join(tmp, 'old-proj');
    const movedDir = path.join(tmp, 'moved-proj');
    const cloneDir = path.join(tmp, 'clone-proj');
    const uuid = '11111111-2222-4333-8444-555555555555';
    await mkdir(path.join(oldDir, 'canvas'), { recursive: true });
    await writeFile(path.join(oldDir, 'canvas', 'canvas.json'), JSON.stringify({ schema: 'miyoo/0', title: 'MovedApp' }));
    const oldProf = profileDirFor(projectIdFor(oldDir), mh);
    await mkdir(oldProf, { recursive: true });
    await writeFile(path.join(oldProf, 'profile.json'), JSON.stringify({ schema: 'miyoo/0', slug: 'keep-slug' }));

    assert.equal(isManagedProfileDir(oldProf, mh), true);
    assert.equal(isManagedProfileDir(path.join(mh, 'projects'), mh), false);
    assert.equal(isManagedProfileDir(path.join(tmp, 'outside'), mh), false);
    assert.equal(isManagedProfileDir('relative/path', mh), false);
    assert.equal(await resolveRelocatedRecentProject({ projectDir: '', miyooHomeDir: mh }), null);
    assert.equal(await syncRecentProjectUuid({ projectDir: oldDir, projectUuid: 'bad', miyooHomeDir: mh }), null);
    assert.equal(await syncRecentProjectUuid({ projectDir: oldDir, projectUuid: uuid, miyooHomeDir: mh }), null);

    await recordRecentProject({ projectDir: oldDir, profileDir: oldProf, slug: 'keep-slug', miyooHomeDir: mh });
    assert.equal(await resolveRelocatedRecentProject({ projectDir: movedDir, miyooHomeDir: mh }), null);

    const synced = await syncRecentProjectUuid({ projectDir: oldDir, projectUuid: uuid.toUpperCase(), miyooHomeDir: mh });
    assert.equal(synced?.projectUuid, uuid);
    const syncedAgain = await syncRecentProjectUuid({ projectDir: oldDir, projectUuid: uuid, miyooHomeDir: mh });
    assert.equal(syncedAgain?.projectUuid, uuid);
    assert.equal(await syncRecentProjectUuid({ projectDir: movedDir, projectUuid: uuid, miyooHomeDir: mh }), null);

    const byPath = await resolveRelocatedRecentProject({ projectDir: oldDir, miyooHomeDir: mh });
    assert.equal(byPath?.matchedBy, 'path');
    assert.equal(byPath?.slug, 'keep-slug');

    // 原目录仍存在时（clone 场景），拒绝按 projectUuid 劫持
    await mkdir(path.join(cloneDir, 'canvas'), { recursive: true });
    await writeFile(path.join(cloneDir, 'canvas', 'canvas.json'), JSON.stringify({ schema: 'miyoo/0', projectUuid: uuid }));
    assert.equal(await resolveRelocatedRecentProject({ projectDir: cloneDir, miyooHomeDir: mh }), null);

    // 真实移动目录后，按 projectUuid 继承 profileDir 与 slug，并拒绝目录外/软链 profileDir
    await rename(oldDir, movedDir);
    await writeFile(path.join(movedDir, 'canvas', 'canvas.json'), JSON.stringify({ schema: 'miyoo/0', projectUuid: uuid }));
    const byUuid = await resolveRelocatedRecentProject({ projectDir: movedDir, miyooHomeDir: mh });
    assert.equal(byUuid?.matchedBy, 'projectUuid');
    assert.equal(byUuid?.slug, 'keep-slug');
    assert.ok(byUuid?.profileDir);

    const updated = await recordRecentProject({ projectDir: movedDir, miyooHomeDir: mh });
    assert.equal(updated?.slug, 'keep-slug');
    assert.equal(updated?.profileDir, byUuid?.profileDir);
    assert.equal(updated?.projectUuid, uuid);

    const symProf = path.join(mh, 'projects', 'sym-proj-12345678');
    const outsideProf = path.join(tmp, 'outside-prof');
    await mkdir(outsideProf, { recursive: true });
    await symlink(outsideProf, symProf);
    const uuid2 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    await writeFile(recentProjectsFilePath(mh), JSON.stringify({
      version: 1,
      projects: [{ projectDir: path.join(tmp, 'gone-sym'), projectUuid: uuid2, profileDir: symProf, slug: 'sym-slug' }],
    }));
    const symMatch = await resolveRelocatedRecentProject({ projectDir: movedDir, projectUuid: uuid2, miyooHomeDir: mh });
    assert.equal(symMatch?.profileDir, null);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
