import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { createProjectStateEngine } from '../src/domains/storage/runtime-state-engine.mjs';
import { start } from '../src/server.mjs';
import { buildProjectsListPayload, clearBoardCountCache } from '../src/domains/kernel/v14-routes.mjs';

const require = createRequire(import.meta.url);
const cjsFsPromises = require('node:fs/promises');

const fixtureDir = new URL('./fixtures/schema-v0/', import.meta.url);

async function makeWorkspace(t, prefix = 'miyoo-rse-') {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  const projectDir = path.join(root, 'project');
  const descDir = path.join(projectDir, 'canvas');
  const miyooHome = path.join(root, 'miyoo-home');
  const profileDir = path.join(miyooHome, 'projects', 'p1');
  await mkdir(descDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });
  await cp(fixtureDir, projectDir, { recursive: true });
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    name: '状态机测试',
  }, null, 2));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, projectDir, descDir, miyooHome, profileDir };
}

test('[持久化] runtime-state-engine：服务端写入 0ms 同步直推 rev/delta 且不触发多余重读', async t => {
  const { descDir, profileDir } = await makeWorkspace(t);
  const events = [];
  const engine = createProjectStateEngine({
    descDir,
    profileDir,
    debounceMs: 15,
    onEvent: ev => events.push(ev),
  });
  t.after(() => engine.dispose());

  const initial = await engine.prime();
  assert.equal(initial.rev, 1);
  assert.ok(initial.etags.canvas);
  assert.equal(events.length, 0);

  const nextEtag = 'a'.repeat(64);
  const patchPayload = { nodes: { 'review-order': { x: 120, y: 240 } } };
  const entry = engine.notifyMutation({ doc: 'layout', etag: nextEtag, patch: patchPayload });

  // 0ms 同步回调已触发，无需等待任何异步 I/O 或轮询周期
  assert.equal(events.length, 1);
  assert.equal(entry.rev, 2);
  assert.equal(events[0].rev, 2);
  assert.equal(events[0].doc, 'layout');
  assert.equal(events[0].ssePayload.layout, nextEtag);
  assert.equal(events[0].ssePayload.etags.layout, nextEtag);
  assert.deepEqual(events[0].ssePayload.delta.patch, patchPayload);
});

test('[业务] runtime-state-engine：getDeltaSince 环形缓冲支持增量切片与溢出全量重拉判定', async t => {
  const { descDir, profileDir } = await makeWorkspace(t);
  const engine = createProjectStateEngine({
    descDir,
    profileDir,
    maxDeltas: 16,
  });
  t.after(() => engine.dispose());
  await engine.prime(); // rev = 1

  for (let i = 1; i <= 5; i += 1) {
    engine.notifyMutation({
      doc: 'layout',
      etag: String(i).padStart(64, '0'),
      patch: { step: i },
    });
  }
  assert.equal(engine.getRev(), 6);

  const inc = engine.getDeltaSince(3);
  assert.equal(inc.fullReloadRequired, false);
  assert.equal(inc.currentRev, 6);
  assert.deepEqual(inc.deltas.map(d => d.rev), [4, 5, 6]);

  const upToDate = engine.getDeltaSince(6);
  assert.equal(upToDate.fullReloadRequired, false);
  assert.equal(upToDate.deltas.length, 0);

  // 连续推入超过环形缓冲容量（16）后，过旧的 rev 应标记 fullReloadRequired = true
  for (let i = 6; i <= 25; i += 1) {
    engine.notifyMutation({
      doc: 'layout',
      etag: String(i).padStart(64, '0'),
      patch: { step: i },
    });
  }
  const evicted = engine.getDeltaSince(2);
  assert.equal(evicted.fullReloadRequired, true);
  assert.equal(evicted.deltas.length, 0);
});

test('[持久化] server：活跃 SSE 连接静置 3 秒期间项目与本机目录磁盘 readFile 次数严格为 0', async t => {
  // 注：实等 3000ms 为实测验证废除 400ms 轮询后「静置 3 秒磁盘 readFile 次数 = 0」硬指标
  const { projectDir, profileDir, miyooHome } = await makeWorkspace(t, 'miyoo-zero-idle-');
  const app = await start({
    project: projectDir,
    profile: profileDir,
    miyooHome,
    port: 0,
    lock: false,
    hostAdapter: null,
  });
  t.after(() => app.close());

  const controller = new AbortController();
  t.after(() => controller.abort());
  const sseRes = await fetch(`${app.origin}/${app.slug}/api/events`, { signal: controller.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel().catch(() => {}));

  const firstChunk = await reader.read();
  assert.ok(firstChunk.value?.includes('data: '));

  let projectDiskReads = 0;
  const origReadFile = cjsFsPromises.readFile;
  cjsFsPromises.readFile = async (target, ...rest) => {
    const str = typeof target === 'string' ? target : String(target?.pathname ?? '');
    if (str.startsWith(projectDir) || str.startsWith(profileDir)) {
      projectDiskReads += 1;
    }
    return origReadFile.call(cjsFsPromises, target, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => {
    cjsFsPromises.readFile = origReadFile;
    syncBuiltinESMExports();
  });

  await new Promise(resolve => setTimeout(resolve, 3000));
  assert.equal(projectDiskReads, 0, '活跃 SSE 静置 3 秒期间项目与本机配置目录 readFile 次数必须为 0');
});

test('[持久化] runtime-state-engine：外部进程原子替换单文件经 fs.watch 推送新 ETag 与 rev', async t => {
  const { descDir, profileDir } = await makeWorkspace(t, 'miyoo-watch-ext-');
  let resolveNext;
  const nextEvent = new Promise(resolve => { resolveNext = resolve; });
  const engine = createProjectStateEngine({
    descDir,
    profileDir,
    debounceMs: 15,
    onEvent: ev => {
      if (ev.doc === 'layout' && ev.source === 'fs-watch') resolveNext(ev);
    },
  });
  t.after(() => engine.dispose());
  const initial = await engine.prime();
  // macOS FSEvents 在 libuv 后台线程异步完成挂载，留出挂载稳定窗口后再执行外部原子替换
  await new Promise(resolve => setTimeout(resolve, 60));

  const layoutFile = path.join(descDir, 'layout.json');
  const tmpFile = `${layoutFile}.ext.tmp`;
  await writeFile(tmpFile, JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: { 'review-order': { x: 777, y: 888 } },
  }, null, 2) + '\n');
  await rename(tmpFile, layoutFile);

  const observed = await Promise.race([
    nextEvent,
    new Promise((_, reject) => setTimeout(() => reject(new Error('等待 fs.watch 外部变更超时')), 5000)),
  ]);
  assert.equal(observed.doc, 'layout');
  assert.notEqual(observed.etag, initial.etags.layout);
  assert.ok(observed.rev > initial.rev);
});

test('[业务] v14-routes：buildProjectsListPayload 按 (mtimeMs, size) 缓存 boardCount 避免重复读盘', async t => {
  clearBoardCountCache();
  const { projectDir } = await makeWorkspace(t, 'miyoo-bcount-');
  const canvasFile = path.join(projectDir, 'canvas', 'canvas.json');
  const metas = [{
    slug: 'demo',
    projectId: 'p-demo',
    projectDir,
    profileDir: null,
    title: '缓存测试',
    lastUsedAt: null,
  }];

  let canvasReads = 0;
  const origReadFile = cjsFsPromises.readFile;
  cjsFsPromises.readFile = async (target, ...rest) => {
    if (String(target) === canvasFile) canvasReads += 1;
    return origReadFile.call(cjsFsPromises, target, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => {
    cjsFsPromises.readFile = origReadFile;
    syncBuiltinESMExports();
  });

  const first = await buildProjectsListPayload({
    syncRegistry: async () => {},
    getVisibleMetas: async () => metas,
    runtimes: new Map(),
  });
  assert.equal(canvasReads, 1);
  assert.ok(first[0].boardCount > 0);

  // 未改动文件时连续调用 5 次项目列表，canvas.json 重读次数保持 0 新增
  for (let i = 0; i < 5; i += 1) {
    const cached = await buildProjectsListPayload({
      syncRegistry: async () => {},
      getVisibleMetas: async () => metas,
      runtimes: new Map(),
    });
    assert.equal(cached[0].boardCount, first[0].boardCount);
  }
  assert.equal(canvasReads, 1);

  // 修改 mtime 后自动失效重读一次
  const future = new Date(Date.now() + 5000);
  await utimes(canvasFile, future, future);
  await buildProjectsListPayload({
    syncRegistry: async () => {},
    getVisibleMetas: async () => metas,
    runtimes: new Map(),
  });
  assert.equal(canvasReads, 2);
});

test('[持久化] runtime-state-engine：beginInternalWrite 抑制跨 await 慢速双文件写入期间的 fs.watch 抢跑双推与冗余读盘', async t => {
  // 注：实等 60ms（> 3 倍 debounceMs=15ms）用于稳定复现双文件落盘间隔超过 fs.watch 防抖窗口的场景
  const { descDir, profileDir } = await makeWorkspace(t, 'miyoo-rse-suppress-');
  const events = [];
  const engine = createProjectStateEngine({
    descDir,
    profileDir,
    debounceMs: 15,
    onEvent: ev => events.push(ev),
  });
  t.after(() => engine.dispose());
  await engine.prime();

  const statsBefore = engine.getStats();
  const canvasFile = path.join(descDir, 'canvas.json');
  const layoutFile = path.join(descDir, 'layout.json');
  const sha = raw => createHash('sha256').update(raw, 'utf8').digest('hex');

  engine.beginInternalWrite(['canvas', 'layout']);
  try {
    const rawCanvas = JSON.stringify({
      schema: SCHEMA_VERSION,
      title: '抑制窗口测试',
      groups: [],
      pages: [],
      scenes: [{ id: 'b-sup', title: '测试板', source: { kind: 'placeholder' } }],
      links: [],
    }, null, 2) + '\n';
    const tmpCanvas = `${canvasFile}.sup.tmp`;
    await writeFile(tmpCanvas, rawCanvas, 'utf8');
    await rename(tmpCanvas, canvasFile);

    // 跨越超过 15ms 防抖窗口后再写第二个文件，期间不得发生 fs-watch 抢跑或读盘
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(events.length, 0, '内部写窗口未结束前 fs.watch 不得抢跑推送');
    assert.equal(engine.getStats().diskReads, statsBefore.diskReads);

    const rawLayout = JSON.stringify({
      schema: SCHEMA_VERSION,
      nodes: { 'b-sup': { x: 160, y: 240 } },
    }, null, 2) + '\n';
    const tmpLayout = `${layoutFile}.sup.tmp`;
    await writeFile(tmpLayout, rawLayout, 'utf8');
    await rename(tmpLayout, layoutFile);

    engine.notifyMutation({ doc: 'canvas', etag: sha(rawCanvas), patch: { op: 'batch_mutate' } });
    engine.notifyMutation({ doc: 'layout', etag: sha(rawLayout), patch: { op: 'batch_mutate' } });
  } finally {
    engine.endInternalWrite(['canvas', 'layout']);
  }

  // 等待防抖后置队列排空，确认无二次 fs-watch 事件与无冗余 readFile
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(events.length, 2);
  assert.deepEqual(events.map(e => e.source), ['mutation', 'mutation']);
  assert.equal(engine.getStats().externalChanges, 0);
  assert.equal(engine.getStats().diskReads, statsBefore.diskReads);
});
