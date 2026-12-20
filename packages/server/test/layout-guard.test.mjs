import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { read, SCHEMA_VERSION, write } from '@miyoo/schema';
import { createLayoutGuard, diffLayoutBoardPositions, recordLayoutWriteJournal } from '../src/layout-guard.mjs';
import { start } from '../src/server.mjs';
import { projectIdFor, profileDirFor } from '../src/project-location.mjs';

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

test('[隔离] HTTP 路由：Origin 校验、多项目隔离、外部改回原值自动消警与一键还原闭环', async t => {
  const projA = await setupProject(t, 'miyoo-guard-projA-');
  const projB = await setupProject(t, 'miyoo-guard-projB-');

  const app = await start({
    project: projA.project,
    port: 0,
    miyooHomeDir: projA.miyooHome,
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

  // 仅外部直改项目 A 的 layout.json
  const layoutFileA = path.join(projA.descDir, 'layout.json');
  const tamperedA = await readJson(layoutFileA);
  tamperedA.nodes.b1 = { x: 5000, y: 5000 };
  tamperedA.nodes.b2 = { x: 6000, y: 6000 };
  await writeFile(layoutFileA, JSON.stringify(tamperedA, null, 2) + '\n');

  const afterA = await (await fetch(`${app.origin}/${app.slug}/api/canvas`)).json();
  const afterB = await (await fetch(`${app.origin}/proj-b/api/canvas`)).json();
  assert.equal(afterA.layoutExternalChange.active, true);
  assert.equal(afterA.layoutExternalChange.changedCount, 2);
  assert.equal(afterB.layoutExternalChange.active, false);

  // 跨站 Origin 拒绝还原
  const badOrigin = await fetch(`${app.origin}/${app.slug}/api/layout/restore-external`, {
    method: 'POST',
    headers: { Origin: 'http://evil.example' },
  });
  assert.equal(badOrigin.status, 403);

  // 同源一键还原成功并彻底恢复磁盘坐标
  const restoreRes = await fetch(`${app.origin}/${app.slug}/api/layout/restore-external`, {
    method: 'POST',
    headers: { Origin: app.origin },
  });
  assert.equal(restoreRes.status, 200);
  const restoredBody = await restoreRes.json();
  assert.equal(restoredBody.ok, true);
  assert.equal(restoredBody.restoredCount, 2);

  const checkA = await (await fetch(`${app.origin}/${app.slug}/api/canvas`)).json();
  assert.equal(checkA.layoutExternalChange.active, false);
  assert.deepEqual((await readJson(layoutFileA)).nodes.b1, { x: 48, y: 92 });
  assert.deepEqual((await readJson(layoutFileA)).nodes.b2, { x: 598, y: 92 });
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

test('[持久化] 服务端自身 PATCH 新增画板后同步刷新 baseline.canvas，外部篡改新画板坐标必检出并可一键还原', async t => {
  const proj = await setupProject(t, 'miyoo-guard-patch-canvas-');
  const app = await start({
    project: proj.project,
    port: 0,
    miyooHomeDir: proj.miyooHome,
  });
  t.after(() => app.close());

  const init = await (await fetch(`${app.origin}/${app.slug}/api/canvas`)).json();
  assert.equal(init.layoutExternalChange.active, false);

  // 1) 通过服务端 PATCH /api/canvas 新增画板 b4
  const addSceneRes = await fetch(`${app.origin}/${app.slug}/api/canvas`, {
    method: 'PATCH',
    headers: {
      Origin: app.origin,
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
      'Content-Type': 'application/json',
      'If-Match': `"${init.etags.layout}"`,
    },
    body: JSON.stringify({ nodes: { b4: { x: 1700, y: 92 } } }),
  });
  assert.equal(patchLayoutRes.status, 200);

  // 3) 外部直接篡改 layout.json 中新画板 b4 的位置 -> 必须准确检出 b4
  const layoutFile = path.join(proj.descDir, 'layout.json');
  const tampered = await readJson(layoutFile);
  tampered.nodes.b4 = { x: 4200, y: 900 };
  await writeFile(layoutFile, JSON.stringify(tampered, null, 2) + '\n');

  const detected = await (await fetch(`${app.origin}/${app.slug}/api/canvas`)).json();
  assert.equal(detected.layoutExternalChange.active, true);
  assert.deepEqual(detected.layoutExternalChange.changedBoardIds, ['b4']);
  assert.equal(detected.layoutExternalChange.changedCount, 1);

  // 4) 一键还原 -> b4 坐标精准恢复为 (1700, 92)
  const restoreRes = await fetch(`${app.origin}/${app.slug}/api/layout/restore-external`, {
    method: 'POST',
    headers: { Origin: app.origin },
  });
  assert.equal(restoreRes.status, 200);
  const restoredBody = await restoreRes.json();
  assert.equal(restoredBody.ok, true);
  assert.equal(restoredBody.restoredCount, 1);
  assert.deepEqual((await readJson(layoutFile)).nodes.b4, { x: 1700, y: 92 });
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
