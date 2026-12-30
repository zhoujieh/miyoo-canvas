import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  cleanRecentProjects,
  normalizeColumnOrder,
  readRecentProjects,
  recordRecentProject,
  updateRecentProjectColumnOrder,
  updateRecentProjectStage,
} from '../src/control.mjs';
import { recentProjectsFilePath } from '../src/project-location.mjs';
import { start } from '../src/server.mjs';

const fixture = new URL('./fixtures/schema-v0/', import.meta.url);

test('[业务] recent-projects 旧数据默认回退 in-progress 且再次登记/清理不覆盖已存 stage', async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-kanban-reg-'));
  const miyooHome = path.join(tmp, 'home');
  const projA = path.join(tmp, 'proj-alpha');
  const projB = path.join(tmp, 'proj-beta');
  await cp(fixture, projA, { recursive: true });
  await cp(fixture, projB, { recursive: true });
  await mkdir(miyooHome, { recursive: true });
  t.after(() => rm(tmp, { recursive: true, force: true }));

  // 写入不含 stage / stageOrder 的历史结构
  const legacyFile = recentProjectsFilePath(miyooHome);
  await writeFile(legacyFile, JSON.stringify({
    version: 1,
    projects: [
      { slug: 'proj-alpha', projectId: 'p-a', projectDir: projA, profileDir: null, title: 'Alpha', lastUsedAt: '2026-12-01T00:00:00Z' },
      { slug: 'proj-beta', projectId: 'p-b', projectDir: projB, profileDir: null, title: 'Beta', lastUsedAt: '2026-12-02T00:00:00Z', stage: 'invalid' },
    ],
  }, null, 2), 'utf8');

  let loaded = await readRecentProjects({ miyooHomeDir: miyooHome });
  assert.equal(loaded.projects[0].stage, 'in-progress');
  assert.equal(loaded.projects[0].stageOrder, null);
  assert.equal(loaded.projects[1].stage, 'in-progress');

  // 更新阶段并设置同列顺序
  await updateRecentProjectStage({ slug: 'proj-alpha', stage: 'todo', orderedSlugs: ['proj-alpha'], miyooHomeDir: miyooHome });
  await updateRecentProjectStage({ slug: 'proj-beta', stage: 'todo', orderedSlugs: ['proj-beta', 'proj-alpha'], miyooHomeDir: miyooHome });

  // 再次登记 proj-alpha 不得覆盖其 stage 与 stageOrder
  await recordRecentProject({ projectDir: projA, slug: 'proj-alpha', title: 'Alpha Updated', miyooHomeDir: miyooHome });
  loaded = await readRecentProjects({ miyooHomeDir: miyooHome });
  const alphaAfterRecord = loaded.projects.find(item => item.slug === 'proj-alpha');
  assert.equal(alphaAfterRecord.stage, 'todo');
  assert.equal(alphaAfterRecord.stageOrder, 1);

  // cleanRecentProjects 清理无关内置示例时须无损保留真实项目 stage 与 stageOrder
  const fakeBuiltinDir = path.join(tmp, 'plugins', 'zhoujieh.miyoo-canvas', 'v1', 'examples', 'schema-v0');
  await cp(fixture, fakeBuiltinDir, { recursive: true });
  const raw = JSON.parse(await readFile(legacyFile, 'utf8'));
  raw.projects.push({ slug: 'builtin-demo', projectId: 'p-builtin', projectDir: fakeBuiltinDir, profileDir: null, title: 'Demo' });
  await writeFile(legacyFile, JSON.stringify(raw, null, 2), 'utf8');

  const cleaned = await cleanRecentProjects({ miyooHomeDir: miyooHome });
  assert.equal(cleaned.cleaned, true);
  assert.equal(cleaned.removed.length, 1);
  const alphaAfterClean = cleaned.projects.find(item => item.slug === 'proj-alpha');
  const betaAfterClean = cleaned.projects.find(item => item.slug === 'proj-beta');
  assert.equal(alphaAfterClean.stage, 'todo');
  assert.equal(alphaAfterClean.stageOrder, 1);
  assert.equal(betaAfterClean.stage, 'todo');
  assert.equal(betaAfterClean.stageOrder, 0);
});

test('[业务] PATCH /api/projects/:slug 持久化阶段与顺序、重启重读不丢及校验边界', async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-kanban-api-'));
  const miyooHome = path.join(tmp, 'home');
  const projA = path.join(tmp, 'proj-alpha');
  const projB = path.join(tmp, 'proj-beta');
  await cp(fixture, projA, { recursive: true });
  await cp(fixture, projB, { recursive: true });
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  let app = null;
  let restarted = null;
  t.after(async () => {
    await restarted?.close().catch(() => {});
    await app?.close().catch(() => {});
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  await recordRecentProject({ projectDir: projA, slug: 'proj-alpha', title: 'Alpha', miyooHomeDir: miyooHome });
  await recordRecentProject({ projectDir: projB, slug: 'proj-beta', title: 'Beta', miyooHomeDir: miyooHome });

  app = await start({ port: 0, lock: true });

  // GET 默认返回 in-progress 与 stageOrder: null
  const listRes = await fetch(app.origin + '/api/projects');
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(listBody.projects.length, 2);
  for (const item of listBody.projects) {
    assert.equal(item.stage, 'in-progress');
    assert.equal(item.stageOrder, null);
  }

  // 非法参数返回 400
  const badStage = await fetch(app.origin + '/api/projects/proj-alpha', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stage: 'unknown' }),
  });
  assert.equal(badStage.status, 400);

  const badOrder = await fetch(app.origin + '/api/projects/proj-alpha', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stage: 'todo', orderedSlugs: [123] }),
  });
  assert.equal(badOrder.status, 400);

  const badJson = await fetch(app.origin + '/api/projects/proj-alpha', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: '{invalid',
  });
  assert.equal(badJson.status, 400);

  // 不存在的 slug 返回 404
  const missing = await fetch(app.origin + '/api/projects/no-such-project', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stage: 'done' }),
  });
  assert.equal(missing.status, 404);

  // 正常改阶段与列内排序
  const moveA = await fetch(app.origin + '/api/projects/proj-alpha', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stage: 'in-review', orderedSlugs: ['proj-alpha'] }),
  });
  assert.equal(moveA.status, 200);

  const moveB = await fetch(app.origin + '/api/projects/proj-beta', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stage: 'in-review', orderedSlugs: ['proj-beta', 'proj-alpha'] }),
  });
  assert.equal(moveB.status, 200);
  const moveBBody = await moveB.json();
  assert.equal(moveBBody.ok, true);
  assert.equal(moveBBody.projects.find(p => p.slug === 'proj-beta').stage, 'in-review');
  assert.equal(moveBBody.projects.find(p => p.slug === 'proj-beta').stageOrder, 0);
  assert.equal(moveBBody.projects.find(p => p.slug === 'proj-alpha').stage, 'in-review');
  assert.equal(moveBBody.projects.find(p => p.slug === 'proj-alpha').stageOrder, 1);

  // 重启服务后重读不丢
  await app.close();
  app = null;
  restarted = await start({ port: 0, lock: true });
  const afterRestart = await fetch(restarted.origin + '/api/projects');
  assert.equal(afterRestart.status, 200);
  const afterBody = await afterRestart.json();
  assert.equal(afterBody.projects.find(p => p.slug === 'proj-beta').stage, 'in-review');
  assert.equal(afterBody.projects.find(p => p.slug === 'proj-beta').stageOrder, 0);
  assert.equal(afterBody.projects.find(p => p.slug === 'proj-alpha').stage, 'in-review');
  assert.equal(afterBody.projects.find(p => p.slug === 'proj-alpha').stageOrder, 1);
});

test('[鉴权] 公网评审模式下 PATCH /api/projects/:slug 返回 403', async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-kanban-pub-'));
  const miyooHome = path.join(tmp, 'home');
  const projA = path.join(tmp, 'proj-alpha');
  await cp(fixture, projA, { recursive: true });
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  let app = null;
  t.after(async () => {
    await app?.close().catch(() => {});
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  app = await start({
    port: 0,
    lock: false,
    miyooHome,
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    cloudConfig: {
      sessionSecret: 'test-session-secret-0123456789abcdef',
      projects: {
        'proj-alpha': {
          projectDir: projA,
          viewToken: 'view-secret-token',
          reviewToken: 'review-secret-token',
          upstreams: {},
        },
      },
    },
  });

  const status = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: app.port,
      path: '/api/projects/proj-alpha',
      method: 'PATCH',
      headers: {
        Host: 'canvas.example.com',
        'Content-Type': 'application/json',
      },
    }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ stage: 'done' }));
  });
  assert.equal(status, 403);
});

test('[业务] columnOrder 默认归一化、PATCH /api/projects/columns 持久化、重登/清理/改阶段不丢与校验边界', async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-kanban-cols-'));
  const miyooHome = path.join(tmp, 'home');
  const projA = path.join(tmp, 'proj-alpha');
  await cp(fixture, projA, { recursive: true });
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  let app = null;
  let restarted = null;
  let pubApp = null;
  t.after(async () => {
    await pubApp?.close().catch(() => {});
    await restarted?.close().catch(() => {});
    await app?.close().catch(() => {});
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  // normalizeColumnOrder 容错
  assert.deepEqual(normalizeColumnOrder(undefined), ['todo', 'in-progress', 'in-review', 'done']);
  assert.deepEqual(normalizeColumnOrder(['done', 'done', 'bad']), ['done', 'todo', 'in-progress', 'in-review']);

  await recordRecentProject({ projectDir: projA, slug: 'proj-alpha', title: 'Alpha', miyooHomeDir: miyooHome });
  app = await start({ port: 0, lock: true });

  // GET 默认返回标准 4 列顺序
  const initialRes = await (await fetch(app.origin + '/api/projects')).json();
  assert.deepEqual(initialRes.columnOrder, ['todo', 'in-progress', 'in-review', 'done']);

  // 非法请求体返回 400
  for (const badBody of [
    {},
    { columnOrder: 'todo' },
    { columnOrder: ['todo', 'in-progress', 'done'] },
    { columnOrder: ['todo', 'todo', 'in-progress', 'done'] },
    { columnOrder: ['todo', 'in-progress', 'in-review', 'bad'] },
  ]) {
    const res = await fetch(app.origin + '/api/projects/columns', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(badBody),
    });
    assert.equal(res.status, 400);
  }

  // 正常修改列顺序并落盘
  const desired = ['in-progress', 'todo', 'done', 'in-review'];
  const patchRes = await fetch(app.origin + '/api/projects/columns', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ columnOrder: desired }),
  });
  assert.equal(patchRes.status, 200);
  assert.deepEqual((await patchRes.json()).columnOrder, desired);

  // 再次登记项目、更新项目阶段、清理内置示例均不丢失 columnOrder
  await recordRecentProject({ projectDir: projA, slug: 'proj-alpha', title: 'Alpha 2', miyooHomeDir: miyooHome });
  await updateRecentProjectStage({ slug: 'proj-alpha', stage: 'done', miyooHomeDir: miyooHome });
  const fakeBuiltin = path.join(tmp, 'plugins', 'zhoujieh.miyoo-canvas', 'v1', 'examples', 'schema-v0');
  await cp(fixture, fakeBuiltin, { recursive: true });
  const regFile = recentProjectsFilePath(miyooHome);
  const raw = JSON.parse(await readFile(regFile, 'utf8'));
  raw.projects.push({ slug: 'demo', projectId: 'p-d', projectDir: fakeBuiltin, profileDir: null, title: 'Demo' });
  await writeFile(regFile, JSON.stringify(raw, null, 2), 'utf8');
  await cleanRecentProjects({ miyooHomeDir: miyooHome });

  // 重启服务仍返回 persisted columnOrder
  await app.close();
  app = null;
  restarted = await start({ port: 0, lock: true });
  const afterRestart = await (await fetch(restarted.origin + '/api/projects')).json();
  assert.deepEqual(afterRestart.columnOrder, desired);

  // 直调 updateRecentProjectColumnOrder 非法值抛错
  await assert.rejects(() => updateRecentProjectColumnOrder({ miyooHomeDir: miyooHome, columnOrder: ['todo'] }), { code: 'INVALID_COLUMN_ORDER' });

  // 公网评审模式 403
  pubApp = await start({
    port: 0, lock: false, miyooHome, serverMode: 'public-review',
    baseDomain: 'canvas.example.com', publicProtocol: 'https',
    cloudConfig: {
      sessionSecret: 'test-session-secret-0123456789abcdef',
      projects: { 'proj-alpha': { projectDir: projA, viewToken: 'v', reviewToken: 'r', upstreams: {} } },
    },
  });
  const pubStatus = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: pubApp.port, path: '/api/projects/columns', method: 'PATCH',
      headers: { Host: 'canvas.example.com', 'Content-Type': 'application/json' },
    }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(JSON.stringify({ columnOrder: desired }));
  });
  assert.equal(pubStatus, 403);
});
