import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { read, SCHEMA_VERSION, write } from '@miyoo/schema';
import { createLayoutGuard, diffLayoutBoardPositions, recordLayoutWriteJournal } from '../src/domains/storage/layout-guard.mjs';
import { start } from '../src/server.mjs';
import { projectIdFor, profileDirFor } from '../src/domains/kernel/project-location.mjs';

const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

async function setupProject(t, prefix = 'miyoo-layout-guard-') {
  const tmp = await mkdtemp(path.join(tmpdir(), prefix));
  const project = path.join(tmp, 'proj');
  const descDir = path.join(project, 'canvas');
  const miyooHome = path.join(tmp, 'miyoo-home');
  const profileDir = profileDirFor(projectIdFor(project), miyooHome);
  await Promise.all([mkdir(descDir, { recursive: true }), mkdir(profileDir, { recursive: true })]);
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const canvas = {
    schema: SCHEMA_VERSION,
    title: '外部修改测试',
    groups: [{ id: 'g1', title: '流程', kind: 'flow' }],
    pages: [],
    scenes: [
      { id: 'b1', parent: 'g1', title: '画板一', source: { kind: 'placeholder' }, device: 'phone' },
      { id: 'b2', parent: 'g1', title: '画板二', source: { kind: 'placeholder' }, device: 'phone' },
      { id: 'b3', parent: 'g1', title: '画板三', source: { kind: 'placeholder' }, device: 'phone' },
    ],
    links: [],
  };
  const layout = {
    schema: SCHEMA_VERSION,
    nodes: {
      g1: { x: 0, y: 0, w: 1800, h: 1000 },
      b1: { x: 48, y: 92 },
      b2: { x: 598, y: 92 },
      b3: { x: 1148, y: 92 },
    },
  };
  await Promise.all([
    writeFile(path.join(descDir, 'canvas.json'), JSON.stringify(canvas, null, 2) + '\n'),
    writeFile(path.join(descDir, 'layout.json'), JSON.stringify(layout, null, 2) + '\n'),
  ]);
  return { tmp, project, descDir, profileDir, miyooHome, canvas, layout };
}

test('[持久化] createLayoutGuard：区分自身/MCP 写入与外部直改、连续外部修改保留首次快照、还原后不二次误报', async t => {
  const { descDir, profileDir, layout } = await setupProject(t);
  const layoutFile = path.join(descDir, 'layout.json');
  const events = [];
  const guard = createLayoutGuard({ descDir, profileDir, graceMs: 0, onChange: s => events.push(s) });
  await guard.prime();
  assert.equal(guard.snapshot().active, false);

  // 1) 自身（画布 PATCH）写入不误报
  const selfUpdated = structuredClone(layout);
  selfUpdated.nodes.b1 = { x: 80, y: 92 };
  const selfWritten = await write(layoutFile, selfUpdated, { expectedEtag: (await read(layoutFile)).etag });
  guard.recordKnownWrite(selfWritten.etag, selfWritten.data);
  await guard.observe(selfWritten.etag);
  assert.equal(guard.snapshot().active, false);
  assert.equal(events.length, 0);

  // 2) MCP 跨进程写入（经 profileDir 台账）不误报
  const mcpUpdated = structuredClone(selfUpdated);
  mcpUpdated.nodes.b2 = { x: 640, y: 92 };
  const mcpWritten = await write(layoutFile, mcpUpdated, { expectedEtag: selfWritten.etag });
  await recordLayoutWriteJournal(profileDir, mcpWritten.etag, 'mcp');
  await guard.observe(mcpWritten.etag);
  assert.equal(guard.snapshot().active, false);
  assert.equal(events.length, 0);

  // 3) 仅改格式/空白或 view 相机不误报
  const viewOnly = { ...mcpUpdated, view: { x: -50, y: -60, zoom: 0.7 } };
  await writeFile(layoutFile, JSON.stringify(viewOnly, null, 4) + '\n');
  await guard.observe((await read(layoutFile)).etag);
  assert.equal(guard.snapshot().active, false);

  // 4) 首次外部直改移动 b1 -> 触发提示（changedCount = 1），保留变更前干净快照
  const ext1 = structuredClone(viewOnly);
  ext1.nodes.b1 = { x: 999, y: 888 };
  await writeFile(layoutFile, JSON.stringify(ext1, null, 2) + '\n');
  await guard.observe((await read(layoutFile)).etag);
  assert.equal(guard.snapshot().active, true);
  assert.equal(guard.snapshot().changedCount, 1);
  assert.deepEqual(guard.snapshot().changedBoardIds, ['b1']);
  assert.equal(guard.snapshot().editCount, 1);

  // 5) 连续第二次外部直改再移动 b3 -> 仍保留首次变更前快照，累计影响 b1 与 b3（changedCount = 2）
  const ext2 = structuredClone(ext1);
  ext2.nodes.b3 = { x: 10, y: 20 };
  await writeFile(layoutFile, JSON.stringify(ext2, null, 2) + '\n');
  await guard.observe((await read(layoutFile)).etag);
  assert.equal(guard.snapshot().active, true);
  assert.equal(guard.snapshot().changedCount, 2);
  assert.deepEqual(guard.snapshot().changedBoardIds, ['b1', 'b3']);
  assert.equal(guard.snapshot().editCount, 2);

  // 6) 一键还原 -> 完整恢复至首次外部改动前（b1=80, b2=640, b3=1148），且后续 observe 不触发二次误报
  const restored = await guard.restore();
  assert.equal(restored.ok, true);
  assert.equal(restored.restoredCount, 2);
  assert.equal(guard.snapshot().active, false);
  const diskAfterRestore = await readJson(layoutFile);
  assert.deepEqual(diskAfterRestore.nodes.b1, { x: 80, y: 92 });
  assert.deepEqual(diskAfterRestore.nodes.b2, { x: 640, y: 92 });
  assert.deepEqual(diskAfterRestore.nodes.b3, { x: 1148, y: 92 });
  await guard.observe((await read(layoutFile)).etag);
  assert.equal(guard.snapshot().active, false);
});

test('[隔离] HTTP 路由：无 AI 在线放行外部变动不脏 Git、AI 在线静默保原位且保留新板、多项目隔离与自定义 profile 台账兜底', async t => {
  const projA = await setupProject(t, 'miyoo-guard-projA-');
  const projB = await setupProject(t, 'miyoo-guard-projB-');

  const app = await start({
    project: projA.project,
    port: 0,
    miyooHome: projA.miyooHome,
  });
  t.after(() => app.close());

  // 登记第二个项目验证多项目隔离
  const regRes = await fetch(`${app.origin}/api/projects/register`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(app.controlToken ? { 'X-Miyoo-Control-Token': app.controlToken } : {}),
    },
    body: JSON.stringify({ projectDir: projB.project, slug: 'proj-b', title: '项目 B' }),
  });
  assert.equal(regRes.status, 200);

  // 首次读取初始化基线
  const initA = await (await fetch(`${app.origin}/${app.slug}/api/canvas`)).json();
  const initB = await (await fetch(`${app.origin}/proj-b/api/canvas`)).json();
  assert.equal(initA.layoutExternalChange.active, false);
  assert.equal(initB.layoutExternalChange.active, false);

  // 1) 无 AI 在线（模拟 git pull）：外部变动直接放行、刷新基线、绝不覆写磁盘且不弹横幅
  const layoutFileB = path.join(projB.descDir, 'layout.json');
  const pulledB = await readJson(layoutFileB);
  pulledB.nodes.b1 = { x: 1200, y: 300 };
  await writeFile(layoutFileB, JSON.stringify(pulledB, null, 2) + '\n');
  const afterB = await (await fetch(`${app.origin}/proj-b/api/canvas`)).json();
  assert.equal(afterB.layoutExternalChange.active, false);
  assert.deepEqual((await readJson(layoutFileB)).nodes.b1, { x: 1200, y: 300 });

  // 2) 仅在项目 A 上报活跃 AI 会话：外部直改 A 的已有板并新增 b4 -> 静默保留旧板原位且保留新板坐标，不弹横幅
  const presRes = await fetch(`${app.origin}/${app.slug}/api/presence`, {
    method: 'POST',
    headers: { Origin: app.origin, 'X-Miyoo-Control-Token': app.controlToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId: 'ai-a', name: 'AI A', boardId: 'b1', action: 'editing', ttlMs: 30_000 }),
  });
  assert.equal(presRes.status, 200);

  const canvasFileA = path.join(projA.descDir, 'canvas.json');
  const canvasA = await readJson(canvasFileA);
  canvasA.scenes.push({ id: 'b4', parent: 'g1', title: '画板四', source: { kind: 'placeholder' }, device: 'phone' });
  await writeFile(canvasFileA, JSON.stringify(canvasA, null, 2) + '\n');

  const layoutFileA = path.join(projA.descDir, 'layout.json');
  const tamperedA = await readJson(layoutFileA);
  tamperedA.nodes.b1 = { x: 5000, y: 5000 };
  tamperedA.nodes.b2 = { x: 6000, y: 6000 };
  tamperedA.nodes.b4 = { x: 1700, y: 92 };
  await writeFile(layoutFileA, JSON.stringify(tamperedA, null, 2) + '\n');

  const afterA = await (await fetch(`${app.origin}/${app.slug}/api/canvas`)).json();
  assert.equal(afterA.layoutExternalChange.active, false);
  const protectedA = await readJson(layoutFileA);
  assert.deepEqual(protectedA.nodes.b1, { x: 48, y: 92 });
  assert.deepEqual(protectedA.nodes.b2, { x: 598, y: 92 });
  assert.deepEqual(protectedA.nodes.b4, { x: 1700, y: 92 });

  // 再次读取验证不会触发死循环覆写
  const etagBeforeRepeat = (await read(layoutFileA)).etag;
  const repeatA = await (await fetch(`${app.origin}/${app.slug}/api/canvas`)).json();
  assert.equal(repeatA.layoutExternalChange.active, false);
  assert.equal((await read(layoutFileA)).etag, etagBeforeRepeat);

  // 项目 B 仍无 AI 在线，再次修改 B 依旧放行不覆写（验证多项目隔离）
  const pulledB2 = await readJson(layoutFileB);
  pulledB2.nodes.b2 = { x: 2400, y: 400 };
  await writeFile(layoutFileB, JSON.stringify(pulledB2, null, 2) + '\n');
  const afterB2 = await (await fetch(`${app.origin}/proj-b/api/canvas`)).json();
  assert.equal(afterB2.layoutExternalChange.active, false);
  assert.deepEqual((await readJson(layoutFileB)).nodes.b2, { x: 2400, y: 400 });

  // 跨站 Origin 拒绝还原
  const badOrigin = await fetch(`${app.origin}/${app.slug}/api/layout/restore-external`, {
    method: 'POST',
    headers: { Origin: 'http://evil.example' },
  });
  assert.equal(badOrigin.status, 403);
});

test('[持久化] diffLayoutBoardPositions 感知 Section 外部平移导致的组内全部画板位移', () => {
  const canvas = {
    groups: [{ id: 'sec-a', title: 'A', kind: 'flow' }],
    pages: [],
    scenes: [
      { id: 'b1', parent: 'sec-a', device: 'phone' },
      { id: 'b2', parent: 'sec-a', device: 'phone' },
    ],
    links: [],
  };
  const beforeLayout = { nodes: { 'sec-a': { x: 0, y: 0, w: 1200, h: 1000 }, b1: { x: 48, y: 92 }, b2: { x: 598, y: 92 } } };
  const afterLayout = { nodes: { 'sec-a': { x: 400, y: 300, w: 1200, h: 1000 }, b1: { x: 48, y: 92 }, b2: { x: 598, y: 92 } } };
  assert.deepEqual(
    diffLayoutBoardPositions({ beforeCanvas: canvas, beforeLayout, afterCanvas: canvas, afterLayout }),
    ['b1', 'b2'],
  );
});

test('[持久化] 服务端自身 PATCH 新增画板后同步刷新 baseline.canvas，AI 在线时外部篡改新板与旧板坐标均静默保原位', async t => {
  const proj = await setupProject(t, 'miyoo-guard-patch-canvas-');
  const app = await start({
    project: proj.project,
    port: 0,
    miyooHome: proj.miyooHome,
  });
  t.after(() => app.close());

  const init = await (await fetch(`${app.origin}/${app.slug}/api/canvas`)).json();
  assert.equal(init.layoutExternalChange.active, false);

  // 登记活跃 AI 会话
  const presRes = await fetch(`${app.origin}/${app.slug}/api/presence`, {
    method: 'POST',
    headers: { Origin: app.origin, 'X-Miyoo-Control-Token': app.controlToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId: 'ai-patch', name: 'AI Patch', boardId: 'b1', action: 'editing', ttlMs: 30_000 }),
  });
  assert.equal(presRes.status, 200);

  // 1) 通过服务端 PATCH /api/canvas 新增画板 b4
  const addSceneRes = await fetch(`${app.origin}/${app.slug}/api/canvas`, {
    method: 'PATCH',
    headers: {
      Origin: app.origin,
      'X-Miyoo-Control-Token': app.controlToken,
      'Content-Type': 'application/json',
      'If-Match': `"${init.etags.canvas}"`,
    },
    body: JSON.stringify({
      op: 'addScene',
      scene: { id: 'b4', parent: 'g1', title: '画板四', source: { kind: 'url', url: 'http://127.0.0.1:4100/b4' }, device: 'phone' },
    }),
  });
  assert.equal(addSceneRes.status, 200);

  // 2) 通过服务端 PATCH /api/layout 为新画板 b4 写入合法坐标
  const patchLayoutRes = await fetch(`${app.origin}/${app.slug}/api/layout`, {
    method: 'PATCH',
    headers: {
      Origin: app.origin,
      'X-Miyoo-Control-Token': app.controlToken,
      'Content-Type': 'application/json',
      'If-Match': `"${init.etags.layout}"`,
    },
    body: JSON.stringify({ nodes: { b4: { x: 1700, y: 92 } } }),
  });
  assert.equal(patchLayoutRes.status, 200);

  // 3) 外部直接篡改 layout.json 中新画板 b4 的位置 -> 静默保原位为 (1700, 92)，且不弹横幅
  const layoutFile = path.join(proj.descDir, 'layout.json');
  const tampered = await readJson(layoutFile);
  tampered.nodes.b4 = { x: 4200, y: 900 };
  await writeFile(layoutFile, JSON.stringify(tampered, null, 2) + '\n');

  const detected = await (await fetch(`${app.origin}/${app.slug}/api/canvas`)).json();
  assert.equal(detected.layoutExternalChange.active, false);
  assert.deepEqual((await readJson(layoutFile)).nodes.b4, { x: 1700, y: 92 });
});

test('[持久化] createLayoutGuard：兼查 extraProfileDirs 默认台账、AI 在线静默保原位与父组原点保护、不死循环', async t => {
  const { tmp, descDir, profileDir, layout } = await setupProject(t, 'miyoo-guard-extra-journal-');
  const customProfileDir = path.join(tmp, 'custom-profile');
  await mkdir(customProfileDir, { recursive: true });
  const layoutFile = path.join(descDir, 'layout.json');
  const events = [];
  let agentActive = true;
  const guard = createLayoutGuard({
    descDir,
    profileDir: customProfileDir,
    extraProfileDirs: [profileDir],
    hasActiveAgent: () => agentActive,
    graceMs: 0,
    onChange: s => events.push(s),
  });
  await guard.prime();

  // 1) MCP 写入默认 profileDir 台账，自定义 profileDir 的 guard 应识别为已知写入并放行
  const mcpLayout = structuredClone(layout);
  mcpLayout.nodes.b1 = { x: 120, y: 92 };
  const mcpWritten = await write(layoutFile, mcpLayout, { expectedEtag: (await read(layoutFile)).etag });
  await recordLayoutWriteJournal(profileDir, mcpWritten.etag, 'mcp');
  await guard.observe(mcpWritten.etag);
  assert.deepEqual((await readJson(layoutFile)).nodes.b1, { x: 120, y: 92 });
  assert.equal(events.length, 0);

  // 2) AI 在线时外部平移父组 g1（导致 b1/b2/b3 位移）-> 静默恢复 g1 原点且不弹提示、不死循环
  const shifted = structuredClone(mcpLayout);
  shifted.nodes.g1 = { x: 400, y: 300, w: 1800, h: 1000 };
  await writeFile(layoutFile, JSON.stringify(shifted, null, 2) + '\n');
  await guard.observe((await read(layoutFile)).etag);
  assert.deepEqual((await readJson(layoutFile)).nodes.g1, { x: 0, y: 0, w: 1800, h: 1000 });
  assert.equal(events.length, 0);
  const settledEtag = (await read(layoutFile)).etag;
  assert.equal(await guard.observe(settledEtag), false);
  assert.equal((await read(layoutFile)).etag, settledEtag);

  // 3) AI 离线时外部修改直接接受并刷新基线，不覆写磁盘
  agentActive = false;
  const gitPulled = structuredClone(mcpLayout);
  gitPulled.nodes.b3 = { x: 2048, y: 92 };
  await writeFile(layoutFile, JSON.stringify(gitPulled, null, 2) + '\n');
  await guard.observe((await read(layoutFile)).etag);
  assert.deepEqual((await readJson(layoutFile)).nodes.b3, { x: 2048, y: 92 });
  assert.equal(events.length, 0);
});

test('[持久化] 外部写入 Schema 非法字段绝不污染有效回滚快照，且可安全回滚到最近一次合法快照', async t => {
  const { descDir, profileDir, layout } = await setupProject(t, 'miyoo-guard-schema-');
  const layoutFile = path.join(descDir, 'layout.json');
  const guard = createLayoutGuard({ descDir, profileDir, graceMs: 0 });
  await guard.prime();
  assert.equal(guard.snapshot().active, false);

  // 1) 外部写入含非法字段类型的 layout.json（view.zoom <= 0，nodes 坐标不变）：
  //    Schema 校验必须拦下，绝不覆盖干净 baseline。
  const invalidView = { ...structuredClone(layout), view: { x: 0, y: 0, zoom: -1 } };
  await writeFile(layoutFile, JSON.stringify(invalidView, null, 2) + '\n');
  await guard.observe((await read(layoutFile)).etag);
  assert.equal(guard.snapshot().active, false);

  // 2) 随后外部写入合法但篡改了 b1 位置的 layout.json -> 应相对最初干净快照检出 b1
  const tamperedValid = structuredClone(layout);
  tamperedValid.nodes.b1 = { x: 3333, y: 2222 };
  await writeFile(layoutFile, JSON.stringify(tamperedValid, null, 2) + '\n');
  await guard.observe((await read(layoutFile)).etag);
  assert.equal(guard.snapshot().active, true);
  assert.deepEqual(guard.snapshot().changedBoardIds, ['b1']);

  // 3) 即使磁盘再次被外部写入 Schema 畸形节点（x 为字符串），回滚快照仍保持干净且可安全还原
  const corruptedNode = structuredClone(tamperedValid);
  corruptedNode.nodes.b1 = { x: 'not-a-number', y: 92 };
  await writeFile(layoutFile, JSON.stringify(corruptedNode, null, 2) + '\n');
  await guard.observe((await read(layoutFile)).etag);
  assert.equal(guard.snapshot().active, true);

  const restored = await guard.restore();
  assert.equal(restored.ok, true);
  assert.equal(guard.snapshot().active, false);
  const disk = await readJson(layoutFile);
  assert.deepEqual(disk.nodes.b1, { x: 48, y: 92 });
  assert.equal(disk.view, undefined);
});

test('[持久化] createLayoutGuard：并发 observe 撞上 recordKnownWrite 不倒灌旧基线且不误回滚合法拖拽', async t => {
  const { descDir, profileDir, layout } = await setupProject(t, 'miyoo-guard-race-');
  const layoutFile = path.join(descDir, 'layout.json');
  const events = [];
  const guard = createLayoutGuard({
    descDir,
    profileDir,
    hasActiveAgent: () => true,
    graceMs: 80,
    onChange: s => events.push(s),
  });
  await guard.prime();

  // 1) 模拟用户合法拖拽写出 E1，但在 recordKnownWrite 登记前并发 observe(E1) 已启动并进入 graceMs 等待。
  const drag1 = structuredClone(layout);
  drag1.nodes.b1 = { x: 320, y: 140 };
  const written1 = await write(layoutFile, drag1, { expectedEtag: (await read(layoutFile)).etag });
  const obs1 = guard.observe(written1.etag);
  // 紧随落盘登记已知写入（模拟 editDocument 完成后立即 recordKnownPatch）
  guard.recordKnownWrite(written1.etag, written1.data);

  // 2) 再模拟连续一次合法拖拽写出 E2，并同时触发第二个并发 observe(E2)
  const drag2 = structuredClone(drag1);
  drag2.nodes.b2 = { x: 760, y: 210 };
  const written2 = await write(layoutFile, drag2, { expectedEtag: written1.etag });
  const obs2 = guard.observe(written2.etag);
  guard.recordKnownWrite(written2.etag, written2.data);

  const [r1, r2] = await Promise.all([obs1, obs2]);
  assert.equal(r1, false);
  assert.equal(r2, false);
  assert.equal(events.length, 0);
  assert.equal(guard.snapshot().active, false);

  // 磁盘必须保留最新的合法拖拽结果，未被旧 observe 回滚
  const disk = await readJson(layoutFile);
  assert.deepEqual(disk.nodes.b1, { x: 320, y: 140 });
  assert.deepEqual(disk.nodes.b2, { x: 760, y: 210 });

  // 后续若外部仅篡改 b3，应相对最新 E2 基线护盘而不回滚 b1/b2（证明基线未被旧 observe 倒灌）
  const tampered = structuredClone(disk);
  tampered.nodes.b3 = { x: 9999, y: 9999 };
  await writeFile(layoutFile, JSON.stringify(tampered, null, 2) + '\n');
  await guard.observe((await read(layoutFile)).etag);
  const afterProtect = await readJson(layoutFile);
  assert.deepEqual(afterProtect.nodes.b1, { x: 320, y: 140 });
  assert.deepEqual(afterProtect.nodes.b2, { x: 760, y: 210 });
  assert.deepEqual(afterProtect.nodes.b3, { x: 1148, y: 92 });
});

test('[持久化] createLayoutGuard：AI 在线时外部给未落盘父分组注入坐标会被静默清除还原', async t => {
  const { descDir, profileDir } = await setupProject(t, 'miyoo-guard-unplaced-parent-');
  const layoutFile = path.join(descDir, 'layout.json');
  const unplacedLayout = {
    schema: SCHEMA_VERSION,
    nodes: {
      b1: { x: 48, y: 92 },
      b2: { x: 598, y: 92 },
    },
  };
  await writeFile(layoutFile, JSON.stringify(unplacedLayout, null, 2) + '\n');
  const guard = createLayoutGuard({
    descDir,
    profileDir,
    hasActiveAgent: () => true,
    graceMs: 0,
  });
  await guard.prime();

  // 1) 外部仅注入 { x, y } 给原本未落盘的父分组 g1 -> 应静默删除 g1 键
  const injectedOriginOnly = structuredClone(unplacedLayout);
  injectedOriginOnly.nodes.g1 = { x: 400, y: 300 };
  await writeFile(layoutFile, JSON.stringify(injectedOriginOnly, null, 2) + '\n');
  await guard.observe((await read(layoutFile)).etag);
  const afterOnly = await readJson(layoutFile);
  assert.equal(Object.hasOwn(afterOnly.nodes, 'g1'), false);
  assert.deepEqual(afterOnly.nodes.b1, { x: 48, y: 92 });

  // 2) 外部注入 { x, y, w, h } 给未落盘的父分组 g1 -> 原点归零 (0,0) 且通过 schema 校验
  const injectedWithSize = structuredClone(unplacedLayout);
  injectedWithSize.nodes.g1 = { x: 500, y: 250, w: 1800, h: 1000 };
  await writeFile(layoutFile, JSON.stringify(injectedWithSize, null, 2) + '\n');
  await guard.observe((await read(layoutFile)).etag);
  const afterSize = await readJson(layoutFile);
  assert.deepEqual(afterSize.nodes.g1, { x: 0, y: 0, w: 1800, h: 1000 });
  assert.deepEqual(afterSize.nodes.b1, { x: 48, y: 92 });
});

