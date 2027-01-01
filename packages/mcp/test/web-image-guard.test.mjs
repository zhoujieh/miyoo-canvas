import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { start } from '@miyoo/server';
import { profileDirFor, projectIdFor } from '@miyoo/server/project-location';
import { closeAllLedgers } from '../../server/src/domains/storage/sqlite-ledger.mjs';
import { createCanvasTools } from '../src/server.mjs';

async function makeProject(t, services = []) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-img-guard-')));
  const projectDir = path.join(root, 'app');
  const miyooHomeDir = path.join(root, 'miyoo-home');
  const descDir = path.join(projectDir, 'canvas');
  await mkdir(path.join(descDir, 'assets'), { recursive: true });
  await writeFile(path.join(descDir, 'assets', 'shot.png'), 'png');
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: 'Image Guard Test',
    groups: [{ id: 'main', title: '主流程', kind: 'free', nav: true }],
    pages: [],
    scenes: [],
    links: [],
  }, null, 2) + '\n');
  await writeFile(path.join(descDir, 'layout.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: {},
  }, null, 2) + '\n');
  const projectId = projectIdFor(projectDir);
  const profileDir = profileDirFor(projectId, miyooHomeDir);
  await mkdir(profileDir, { recursive: true });
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    slug: 'img-guard',
    name: 'Image Guard Test',
    codeRoot: projectDir,
    services,
  }, null, 2) + '\n');
  t.after(async () => {
    closeAllLedgers();
    await rm(root, { recursive: true, force: true });
  });
  return { projectDir, miyooHomeDir, profileDir };
}

test('[MCP] #298 WEB_PROJECT_IMAGE_BOARD：upsert 与 batch 离线/在线双路径告警与免误报边界', { timeout: 15000 }, async t => {
  const { projectDir, miyooHomeDir, profileDir } = await makeProject(t, [
    { id: 'web', origin: 'http://127.0.0.1:5173', proxy: true },
  ]);
  const offlineCall = createCanvasTools({
    project: projectDir,
    server: 'http://miyoo.localhost:47699',
    miyooHomeDir,
  });

  // 1) upsert_board 写 kind: "image" -> 返回非阻断 WEB_PROJECT_IMAGE_BOARD
  const upImg = await offlineCall('miyoo_upsert_board', {
    boardId: 'shot-board',
    title: '截图板',
    parent: 'main',
    source: { kind: 'image', src: 'assets/shot.png' },
  });
  assert.equal(upImg.board.id, 'shot-board');
  assert.ok(upImg.warnings?.some(w => w.level === 'warning' && w.code === 'WEB_PROJECT_IMAGE_BOARD'));

  // 2) 免误报：status: "draft"
  const upDraft = await offlineCall('miyoo_upsert_board', {
    boardId: 'draft-shot',
    title: '草稿参考',
    parent: 'main',
    status: 'draft',
    source: { kind: 'image', src: 'assets/shot.png' },
  });
  assert.ok(!upDraft.warnings?.some(w => w.code === 'WEB_PROJECT_IMAGE_BOARD'));

  // 3) 免误报：context['x-image-role'] === 'design-ref'
  const upRef = await offlineCall('miyoo_upsert_board', {
    boardId: 'ref-shot',
    title: '设计稿',
    parent: 'main',
    context: { 'x-image-role': 'design-ref' },
    source: { kind: 'image', src: 'assets/shot.png' },
  });
  assert.ok(!upRef.warnings?.some(w => w.code === 'WEB_PROJECT_IMAGE_BOARD'));

  // 4) 免误报：native-app / miniapp
  const upNative = await offlineCall('miyoo_upsert_board', {
    boardId: 'native-shot',
    title: '原生页',
    parent: 'main',
    source: { kind: 'native-app', platform: 'ios', route: '/home' },
  });
  assert.ok(!upNative.warnings?.some(w => w.code === 'WEB_PROJECT_IMAGE_BOARD'));

  // 5) batch_mutate 离线路径告警 + 免误报
  const batchOff = await offlineCall('miyoo_batch_mutate', {
    boards: [
      { boardId: 'off-img', title: '离线图', parent: 'main', source: { kind: 'image', src: 'assets/shot.png' } },
      { boardId: 'off-ref', title: '离线参考', parent: 'main', context: { 'x-image-role': 'design-ref' }, source: { kind: 'image', src: 'assets/shot.png' } },
    ],
  });
  assert.equal(batchOff.ok, true);
  assert.equal(batchOff.fastpath, false);
  const offWarns = (batchOff.warnings ?? []).filter(w => w.code === 'WEB_PROJECT_IMAGE_BOARD');
  assert.equal(offWarns.length, 1);

  // 6) batch_mutate 在线 fastpath 告警 + 免误报
  const app = await start({ project: projectDir, profile: profileDir, port: 0, lock: true, miyooHome: miyooHomeDir });
  t.after(() => app.close().catch(() => {}));
  const onlineCall = createCanvasTools({ project: projectDir, server: app.origin, profile: profileDir, miyooHomeDir });
  const batchOn = await onlineCall('miyoo_batch_mutate', {
    boards: [
      { boardId: 'on-img', title: '在线图', parent: 'main', source: { kind: 'image', src: 'assets/shot.png' } },
      { boardId: 'on-draft', title: '在线草稿', parent: 'main', status: 'draft', source: { kind: 'image', src: 'assets/shot.png' } },
    ],
  });
  assert.equal(batchOn.ok, true);
  assert.equal(batchOn.fastpath, true);
  const onWarns = (batchOn.warnings ?? []).filter(w => w.code === 'WEB_PROJECT_IMAGE_BOARD');
  assert.equal(onWarns.length, 1);

  // 7) 仅静态服务或无 Web 服务时不误报
  const staticProj = await makeProject(t, [
    { id: 'static-svc', origin: 'http://127.0.0.1:5174', proxy: false },
  ]);
  const staticCall = createCanvasTools({
    project: staticProj.projectDir,
    server: 'http://miyoo.localhost:47699',
    miyooHomeDir: staticProj.miyooHomeDir,
  });
  const staticRes = await staticCall('miyoo_upsert_board', {
    boardId: 'static-shot',
    title: '静态图',
    parent: 'main',
    source: { kind: 'image', src: 'assets/shot.png' },
  });
  assert.ok(!staticRes.warnings?.some(w => w.code === 'WEB_PROJECT_IMAGE_BOARD'));

  const emptyProj = await makeProject(t, []);
  const emptyCall = createCanvasTools({
    project: emptyProj.projectDir,
    server: 'http://miyoo.localhost:47699',
    miyooHomeDir: emptyProj.miyooHomeDir,
  });
  const emptyRes = await emptyCall('miyoo_upsert_board', {
    boardId: 'empty-shot',
    title: '无服务图',
    parent: 'main',
    source: { kind: 'image', src: 'assets/shot.png' },
  });
  assert.ok(!emptyRes.warnings?.some(w => w.code === 'WEB_PROJECT_IMAGE_BOARD'));
});
