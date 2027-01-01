// @ts-check
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { isValidProjectUuid, SCHEMA_VERSION, write } from '@miyoo/schema';
import { ensureCanvasGitignore, initProject } from '../../mcp/src/init-project.mjs';
import { loadProject, projectScope, reviewMediaPrimaryScope } from '../src/domains/kernel/project.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { start } from '../src/server.mjs';

const WEBP_TINY = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
  0x0e, 0x00, 0x00, 0x00, 0x30, 0x01, 0x00, 0x9d,
  0x01, 0x2a, 0x01, 0x00, 0x01, 0x00, 0x02, 0x00,
  0x34, 0x25,
]);

/** @param {string} baseUrl */
async function fetchPageToken(baseUrl) {
  const url = new URL(`${baseUrl}/`);
  const html = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: Number(url.port),
      path: url.pathname,
      method: 'GET',
      agent: false,
      headers: {
        Host: url.host,
        Connection: 'close',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'same-origin',
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
    req.end();
  });
  const match = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})"/i.exec(String(html));
  assert.ok(match, '首页 HTML 应包含可信 PageToken');
  return match[1];
}

/** @param {string} baseUrl @param {string} pathname @param {{ method?: string, headers?: Record<string, string>, body?: unknown }} [opts] */
async function httpJson(baseUrl, pathname, opts = {}) {
  const { method = 'GET', headers = {}, body } = opts;
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      Origin: new URL(baseUrl).origin,
      'Sec-Fetch-Site': 'same-origin',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}

test('[T2-P1-1] 项目目录整体改名后重启，修改单读写与媒体下载均返回 200', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-reloc-')));
  const miyooHomeDir = path.join(root, 'miyoo-home');
  const projectA = path.join(root, 'workspace-a', 'shop-demo');
  const projectB = path.join(root, 'workspace-b', 'shop-renamed');
  await mkdir(projectA, { recursive: true });
  await mkdir(path.dirname(projectB), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const initRes = await initProject({
    workspaceRoot: projectA,
    serverOrigin: 'http://miyoo.localhost:49999',
    args: { title: '电商画布', startServer: false },
    miyooHomeDir,
  });
  assert.equal(initRes.ok, true);

  // 1) canvas.json 自动生成 projectUuid 且 canvas/.gitignore 含忽略规则
  const descA = path.join(projectA, 'canvas');
  const canvasDocA = JSON.parse(await readFile(path.join(descA, 'canvas.json'), 'utf8'));
  assert.ok(isValidProjectUuid(canvasDocA.projectUuid), 'canvas.json 首次写入应自动补齐 projectUuid');
  const gitignoreText = await readFile(path.join(descA, '.gitignore'), 'utf8');
  assert.match(gitignoreText, /\*\.lock/);
  assert.match(gitignoreText, /\.miyoo-\*/);
  assert.match(gitignoreText, /\*\.bak\.v\*/);

  // 补一块画板以便创建修改单和评论媒体
  await writeFile(path.join(descA, 'canvas.json'), JSON.stringify({
    ...canvasDocA,
    scenes: [{ id: 'home', title: '首页', source: { kind: 'placeholder' } }],
  }, null, 2) + '\n');

  const appA = await start({
    project: projectA,
    profile: initRes.profileDir,
    miyooHome: miyooHomeDir,
    port: 0,
    lock: false,
  });
  let appAClosed = false;
  t.after(async () => { if (!appAClosed) await appA.close(); });
  const baseA = `${appA.origin}/${appA.slug}`;
  const pageTokenA = await fetchPageToken(baseA);

  // 2) 在路径 A 创建修改单草稿 + 上传 WebP 评论媒体 + 关联标注
  const patchA = await httpJson(baseA, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': '"missing"', 'X-Miyoo-Page-Token': pageTokenA },
    body: {
      op: 'upsertStyle',
      sceneId: 'home',
      selector: '.hero',
      changes: [{ prop: 'padding', before: '8px', after: '16px' }],
    },
  });
  assert.equal(patchA.status, 200, `patchA failed: ${patchA.text}`);
  assert.equal(patchA.json.data.items.length, 1);

  const mediaId = randomUUID();
  const uploadRes = await fetch(`${baseA}/api/annotations/media?id=${mediaId}`, {
    method: 'POST',
    headers: {
      Origin: appA.origin,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA,
      'Content-Type': 'image/webp',
    },
    body: WEBP_TINY,
  });
  assert.equal(uploadRes.status, 200, `uploadRes failed: ${await uploadRes.clone().text()}`);

  await writeFile(path.join(descA, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [{
      id: 'ann-1',
      scene: 'home',
      point: { x: 0.3, y: 0.4 },
      text: '带截图评论',
      status: 'open',
      'x-anchor': { cropRef: { id: mediaId, mime: 'image/webp' } },
    }],
  }, null, 2) + '\n');

  const getMediaA = await fetch(`${baseA}/api/annotations/media?id=${mediaId}`);
  assert.equal(getMediaA.status, 200);
  assert.deepEqual(Buffer.from(await getMediaA.arrayBuffer()), WEBP_TINY);

  await appA.close();
  appAClosed = true;

  // 3) 整体将项目目录改名至路径 B 并重启（不传旧 profileDir）
  await rename(projectA, projectB);
  const appB = await start({
    project: projectB,
    miyooHome: miyooHomeDir,
    port: 0,
    lock: false,
  });
  t.after(() => appB.close());
  const baseB = `${appB.origin}/${appB.slug}`;
  const pageTokenB = await fetchPageToken(baseB);

  // 4) 改名后修改单读取返回 200，且平滑迁移 projectId、保持同一 projectUuid
  const readB = await httpJson(baseB, '/api/changes');
  assert.equal(readB.status, 200);
  assert.equal(readB.json.projectId, projectIdFor(projectB));
  assert.equal(readB.json.data.items.filter((/** @type {{ kind?: string }} */ i) => i.kind === 'style').length, 1);

  // 5) 改名后修改单继续写入返回 200
  const writeB = await httpJson(baseB, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': `"${readB.json.etag}"`, 'X-Miyoo-Page-Token': pageTokenB },
    body: {
      op: 'upsertStyle',
      sceneId: 'home',
      selector: '.hero',
      changes: [{ prop: 'padding', before: '8px', after: '24px' }],
    },
  });
  assert.equal(writeB.status, 200);
  const persistedChanges = JSON.parse(await readFile(path.join(projectB, 'canvas', 'changes.json'), 'utf8'));
  assert.equal(persistedChanges.projectUuid, canvasDocA.projectUuid);
  assert.equal(persistedChanges.projectId, projectIdFor(projectB));

  // 6) 改名后媒体下载仍返回 200 且字节完全一致
  const getMediaB = await fetch(`${baseB}/api/annotations/media?id=${mediaId}`);
  assert.equal(getMediaB.status, 200);
  assert.deepEqual(Buffer.from(await getMediaB.arrayBuffer()), WEBP_TINY);
});

test('[T2-P1-1] 存量 slug-hash8 修改单与旧双路径哈希媒体平滑迁移兜底，异项目 projectUuid 仍返 403', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-legacy-mig-')));
  const miyooHomeDir = path.join(root, 'miyoo-home');
  const projectDir = path.join(root, 'moved-repo');
  const descDir = path.join(projectDir, 'canvas');
  const profileDir = path.join(root, 'profile-dir');
  await mkdir(descDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const currentProjectId = projectIdFor(projectDir);
  await write(path.join(profileDir, 'profile.json'), {
    schema: SCHEMA_VERSION,
    id: currentProjectId,
    name: 'Legacy',
  }, { expectedEtag: null });

  // 存量无 projectUuid 的 canvas.json + 旧电脑路径哈希的 changes.json
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: 'Legacy Project',
    scenes: [{ id: 'home', title: '首页', source: { kind: 'placeholder' } }],
  }, null, 2) + '\n');
  const oldProjectId = 'old-mac-12345678';
  await writeFile(path.join(descDir, 'changes.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    projectId: oldProjectId,
    selectedItemId: null,
    items: [{
      id: 'style:home::.btn::color',
      kind: 'style',
      projectId: oldProjectId,
      sceneId: 'home',
      selector: '.btn',
      prop: 'color',
      before: '#000',
      after: '#fff',
      status: 'pending',
      revision: 1,
    }],
    batches: [],
  }, null, 2) + '\n');

  // 存量媒体放在旧双路径哈希目录（且不与新 primaryScope 相同）
  const legacyMediaId = randomUUID();
  const legacyScope = await projectScope(descDir, profileDir);
  const primaryBefore = await reviewMediaPrimaryScope(descDir);
  assert.notEqual(legacyScope, primaryBefore);
  const legacyMediaDir = path.join(miyooHomeDir, 'review-media', legacyScope);
  await mkdir(legacyMediaDir, { recursive: true });
  await writeFile(path.join(legacyMediaDir, `${legacyMediaId}.webp`), WEBP_TINY);
  await writeFile(path.join(descDir, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [{
      id: 'ann-legacy',
      scene: 'home',
      point: { x: 0.2, y: 0.2 },
      text: '存量媒体评论',
      status: 'open',
      'x-anchor': { cropRef: { id: legacyMediaId, mime: 'image/webp' } },
    }],
  }, null, 2) + '\n');

  const app = await start({
    project: projectDir,
    profile: profileDir,
    miyooHome: miyooHomeDir,
    port: 0,
    lock: false,
  });
  t.after(() => app.close());
  const base = `${app.origin}/${app.slug}`;

  // 存量 changes.json 平滑迁移成功（200），自动补齐 canvas.projectUuid 与 changes.projectUuid
  const changesRes = await httpJson(base, '/api/changes');
  assert.equal(changesRes.status, 200);
  const migratedCanvas = JSON.parse(await readFile(path.join(descDir, 'canvas.json'), 'utf8'));
  const migratedChanges = JSON.parse(await readFile(path.join(descDir, 'changes.json'), 'utf8'));
  assert.ok(isValidProjectUuid(migratedCanvas.projectUuid));
  assert.equal(migratedChanges.projectUuid, migratedCanvas.projectUuid);
  assert.equal(migratedChanges.projectId, currentProjectId);

  // 存量旧双路径哈希媒体兜底读取 200，且惰性硬链/复制到主 projectUuid 目录
  const mediaRes = await fetch(`${base}/api/annotations/media?id=${legacyMediaId}`);
  assert.equal(mediaRes.status, 200);
  assert.deepEqual(Buffer.from(await mediaRes.arrayBuffer()), WEBP_TINY);

  // [P1-3] 双机各自首写再 git pull（同 projectId 但不同 projectUuid）：自动对齐为 canvas.json 的 projectUuid 而非 403
  const peerUuid = randomUUID();
  await writeFile(path.join(descDir, 'changes.json'), JSON.stringify({
    ...migratedChanges,
    projectId: currentProjectId,
    projectUuid: peerUuid,
  }, null, 2) + '\n');
  const alignedRes = await httpJson(base, '/api/changes');
  assert.equal(alignedRes.status, 200);
  const alignedChanges = JSON.parse(await readFile(path.join(descDir, 'changes.json'), 'utf8'));
  assert.equal(alignedChanges.projectUuid, migratedCanvas.projectUuid);

  // 真正的异项目（projectUuid 与 projectId 均不匹配）：仍严格 403 PROJECT_MISMATCH
  const foreignUuid = randomUUID();
  await writeFile(path.join(descDir, 'changes.json'), JSON.stringify({
    ...migratedChanges,
    projectId: 'other-foreign-deadbeef',
    projectUuid: foreignUuid,
  }, null, 2) + '\n');
  const mismatchRes = await httpJson(base, '/api/changes');
  assert.equal(mismatchRes.status, 403);
  assert.equal(mismatchRes.json.code, 'PROJECT_MISMATCH');

  // [P1-3] 恢复合法 changes.json 后将项目目录整体改名并重启，历史旧哈希媒体因已惰性迁移至 projectUuid 主目录仍返回 200
  await writeFile(path.join(descDir, 'changes.json'), JSON.stringify(alignedChanges, null, 2) + '\n');
  await app.close();
  const renamedDir = path.join(root, 'moved-repo-v2');
  await rename(projectDir, renamedDir);
  const appRenamed = await start({
    project: renamedDir,
    miyooHome: miyooHomeDir,
    port: 0,
    lock: false,
  });
  t.after(() => appRenamed.close());
  const mediaAfterRename = await fetch(`${appRenamed.origin}/${appRenamed.slug}/api/annotations/media?id=${legacyMediaId}`);
  assert.equal(mediaAfterRename.status, 200);
  assert.deepEqual(Buffer.from(await mediaAfterRename.arrayBuffer()), WEBP_TINY);
});

test('[T2-P1-1] ensureCanvasGitignore 保留既有规则且幂等补齐缺失项', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-gitignore-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const gi = path.join(dir, '.gitignore');
  await writeFile(gi, 'custom.tmp\n*.lock\n', 'utf8');
  assert.equal(await ensureCanvasGitignore(dir), true);
  const text = await readFile(gi, 'utf8');
  assert.ok(text.includes('custom.tmp'));
  assert.ok(text.includes('.miyoo-*'));
  assert.ok(text.includes('*.bak.v*'));
  assert.equal(text.match(/^\*\.lock$/gm)?.length, 1);
  // 再次调用应无变更
  assert.equal(await ensureCanvasGitignore(dir), false);
});

test('[回归][P1] 老项目补齐 projectUuid 后未先读媒体即移动目录，仍可读历史媒体且保留 profileDir/登录态/slug', async t => {
  const { recordRecentProject, resolveRelocatedRecentProject } = await import('../src/domains/kernel/control.mjs');
  const { profileDirFor, recentProjectsFilePath } = await import('../src/domains/kernel/project-location.mjs');

  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-reloc-profile-')));
  const miyooHomeDir = path.join(root, 'miyoo-home');
  const projectOld = path.join(root, 'ws-old', 'legacy-shop');
  const projectNew = path.join(root, 'ws-new', 'moved-shop');
  const descOld = path.join(projectOld, 'canvas');
  await mkdir(descOld, { recursive: true });
  await mkdir(path.dirname(projectNew), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const oldProjectId = projectIdFor(projectOld);
  const oldProfileDir = profileDirFor(oldProjectId, miyooHomeDir);
  await mkdir(oldProfileDir, { recursive: true, mode: 0o700 });
  const profilePayload = {
    schema: SCHEMA_VERSION,
    id: oldProjectId,
    slug: 'my-custom-shop',
    services: [{ id: 'web', origin: 'http://127.0.0.1:41999' }],
  };
  await writeFile(path.join(oldProfileDir, 'profile.json'), JSON.stringify(profilePayload, null, 2) + '\n');
  await writeFile(path.join(oldProfileDir, 'login-state.json'), JSON.stringify({ loggedIn: true, note: 'keep-me' }));

  // 无 projectUuid 的老项目 canvas.json + 旧 changes.json + 旧双路径哈希媒体
  await writeFile(path.join(descOld, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '老项目搬迁测试',
    scenes: [{ id: 'home', title: '首页', source: { kind: 'placeholder' } }],
  }, null, 2) + '\n');
  await writeFile(path.join(descOld, 'changes.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    projectId: oldProjectId,
    items: [],
    batches: [],
  }, null, 2) + '\n');

  const legacyMediaId = randomUUID();
  const legacyScope = await projectScope(descOld, oldProfileDir);
  const legacyMediaDir = path.join(miyooHomeDir, 'review-media', legacyScope);
  await mkdir(legacyMediaDir, { recursive: true });
  await writeFile(path.join(legacyMediaDir, `${legacyMediaId}.webp`), WEBP_TINY, { mode: 0o640 });
  await writeFile(path.join(descOld, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [{
      id: 'ann-reloc',
      scene: 'home',
      point: { x: 0.3, y: 0.3 },
      text: '搬迁前媒体',
      status: 'open',
      'x-anchor': { cropRef: { id: legacyMediaId, mime: 'image/webp' } },
    }],
  }, null, 2) + '\n');

  await recordRecentProject({
    projectDir: projectOld,
    profileDir: oldProfileDir,
    slug: 'my-custom-shop',
    miyooHomeDir,
  });

  // 1) 启动服务，仅调用 GET /api/changes 触发补齐 projectUuid（不提前读取媒体）
  const appOld = await start({
    project: projectOld,
    profile: oldProfileDir,
    miyooHome: miyooHomeDir,
    port: 0,
    lock: false,
  });
  let appOldClosed = false;
  t.after(async () => { if (!appOldClosed) await appOld.close(); });
  const changesRes = await httpJson(`${appOld.origin}/${appOld.slug}`, '/api/changes');
  assert.equal(changesRes.status, 200);
  const migratedCanvas = JSON.parse(await readFile(path.join(descOld, 'canvas.json'), 'utf8'));
  assert.ok(isValidProjectUuid(migratedCanvas.projectUuid));
  await appOld.close();
  appOldClosed = true;

  // 2) 直接把目录移动到新路径，且不传 profile 重启
  await rename(projectOld, projectNew);
  const appNew = await start({
    project: projectNew,
    miyooHome: miyooHomeDir,
    port: 0,
    lock: false,
  });
  t.after(() => appNew.close());

  // ① 历史评审媒体未提前打开过，搬迁后依然 200 可读
  const mediaRes = await fetch(`${appNew.origin}/${appNew.slug}/api/annotations/media?id=${legacyMediaId}`);
  assert.equal(mediaRes.status, 200);
  assert.deepEqual(Buffer.from(await mediaRes.arrayBuffer()), WEBP_TINY);

  // ② profileDir、profile.json 配置（id 已自动对齐至新 projectId）、登录态文件、自定义 slug 均完整保留
  assert.equal(appNew.profileDir, oldProfileDir);
  assert.equal(appNew.slug, 'my-custom-shop');
  const savedProfile = JSON.parse(await readFile(path.join(appNew.profileDir, 'profile.json'), 'utf8'));
  assert.deepEqual(savedProfile, { ...profilePayload, id: projectIdFor(projectNew) });
  const savedLogin = JSON.parse(await readFile(path.join(appNew.profileDir, 'login-state.json'), 'utf8'));
  assert.deepEqual(savedLogin, { loggedIn: true, note: 'keep-me' });

  // 3) recordRecentProject 继承旧 profileDir/slug 并更新 projectDir 为新路径
  const recorded = await recordRecentProject({ projectDir: projectNew, miyooHomeDir });
  assert.equal(recorded?.slug, 'my-custom-shop');
  assert.equal(recorded?.profileDir, oldProfileDir);
  assert.equal(recorded?.projectUuid, migratedCanvas.projectUuid);
  const recentRaw = JSON.parse(await readFile(recentProjectsFilePath(miyooHomeDir), 'utf8'));
  assert.equal(recentRaw.projects.length, 1);
  assert.equal(recentRaw.projects[0].projectDir, projectNew);

  // 4) 安全边界：位于 miyooHome/projects/ 之外的 profileDir 不予继承
  const externalProfile = path.join(root, 'outside-profile');
  await mkdir(externalProfile, { recursive: true });
  const fakeUuid = randomUUID();
  const fakeHome = path.join(root, 'fake-home');
  await mkdir(fakeHome, { recursive: true });
  await writeFile(recentProjectsFilePath(fakeHome), JSON.stringify({
    version: 1,
    projects: [{
      slug: 'ext-proj',
      projectId: 'ext-12345678',
      projectUuid: fakeUuid,
      projectDir: path.join(root, 'gone-proj'),
      profileDir: externalProfile,
    }],
  }));
  const rejected = await resolveRelocatedRecentProject({
    projectDir: projectNew,
    projectUuid: fakeUuid,
    miyooHomeDir: fakeHome,
  });
  assert.equal(rejected?.profileDir, null);
});

test('[回归][P1] 项目改名搬迁继承 profileDir 后自动对齐 profile.json#id 与账本 receipts_project_id，且非搬迁跨项目仍严守 403 PROJECT_MISMATCH', async t => {
  const { recordRecentProject } = await import('../src/domains/kernel/control.mjs');
  const { profileDirFor } = await import('../src/domains/kernel/project-location.mjs');
  const { closeAllLedgers, listLedgerDeliveryReceipts, upsertLedgerDeliveryReceipt } = await import('../src/domains/storage/sqlite-ledger.mjs');

  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-reloc-rebind-')));
  const miyooHomeDir = path.join(root, 'miyoo-home');
  const projectOld = path.join(root, 'ws-a', 'orig-app');
  const projectNew = path.join(root, 'ws-b', 'renamed-app');
  const descOld = path.join(projectOld, 'canvas');
  await mkdir(descOld, { recursive: true });
  await mkdir(path.dirname(projectNew), { recursive: true });
  t.after(async () => {
    closeAllLedgers();
    await rm(root, { recursive: true, force: true });
  });

  const projectUuid = randomUUID();
  const oldProjectId = projectIdFor(projectOld);
  const oldProfileDir = profileDirFor(oldProjectId, miyooHomeDir);
  await mkdir(oldProfileDir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(oldProfileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: oldProjectId,
    slug: 'orig-app-slug',
    services: [{ id: 'web', origin: 'http://127.0.0.1:41998' }],
  }, null, 2) + '\n');
  await writeFile(path.join(descOld, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    projectUuid,
    title: '搬迁对齐测试',
    scenes: [{ id: 'home', title: '首页', source: { kind: 'placeholder' } }],
  }, null, 2) + '\n');

  // 写入带旧 projectId 的账本回执
  upsertLedgerDeliveryReceipt({
    projectDir: projectOld,
    profileDir: oldProfileDir,
    projectId: oldProjectId,
    receipt: { batchId: 'b-reloc-1', state: 'notified', agentId: 'agent-1' },
  });
  closeAllLedgers();

  await recordRecentProject({
    projectDir: projectOld,
    profileDir: oldProfileDir,
    slug: 'orig-app-slug',
    miyooHomeDir,
  });

  // 1) 改名搬迁后重启服务（不显式传 profile）
  await rename(projectOld, projectNew);
  const newProjectId = projectIdFor(projectNew);
  assert.notEqual(newProjectId, oldProjectId);

  const appNew = await start({
    project: projectNew,
    miyooHome: miyooHomeDir,
    port: 0,
    lock: false,
  });
  t.after(() => appNew.close());

  assert.equal(appNew.profileDir, oldProfileDir);
  assert.equal(appNew.slug, 'orig-app-slug');
  const alignedProfile = JSON.parse(await readFile(path.join(oldProfileDir, 'profile.json'), 'utf8'));
  assert.equal(alignedProfile.id, newProjectId);

  // ① GET /<slug>/api/changes 返回 200
  const getChanges = await httpJson(`${appNew.origin}/${appNew.slug}`, '/api/changes');
  assert.equal(getChanges.status, 200);
  assert.equal(getChanges.json.projectId, newProjectId);

  // ② PATCH /<slug>/api/changes 返回 200（带合法页面令牌与 If-Match）
  const pageToken = await fetchPageToken(`${appNew.origin}/${appNew.slug}`);
  const patchChanges = await httpJson(`${appNew.origin}/${appNew.slug}`, '/api/changes', {
    method: 'PATCH',
    headers: {
      'If-Match': '"missing"',
      Referer: `${appNew.origin}/${appNew.slug}/`,
      'X-Miyoo-Page-Token': pageToken,
    },
    body: {
      op: 'upsertStyle',
      projectId: newProjectId,
      sceneId: 'home',
      selector: '.hero',
      changes: [{ prop: 'padding', before: '8px', after: '16px' }],
    },
  });
  assert.equal(patchChanges.status, 200);

  // ③ 登录配置接口 POST /<slug>/api/services/web/login-config 返回 200
  const loginCfgRes = await httpJson(`${appNew.origin}/${appNew.slug}`, '/api/services/web/login-config', {
    method: 'POST',
    headers: {
      Referer: `${appNew.origin}/${appNew.slug}/`,
      'X-Miyoo-Page-Token': pageToken,
    },
    body: { loginPath: '/login', loggedInCookie: 'sid' },
  });
  assert.equal(loginCfgRes.status, 200);
  assert.equal(loginCfgRes.json.ok, true);

  // ④ 账本回执 receipts_project_id 已平滑对齐至新 projectId，新 projectId 写入与读取均无误
  upsertLedgerDeliveryReceipt({
    projectDir: projectNew,
    profileDir: oldProfileDir,
    projectId: newProjectId,
    receipt: { batchId: 'b-reloc-2', state: 'notified', agentId: 'agent-1' },
  });
  const receipts = listLedgerDeliveryReceipts({
    projectDir: projectNew,
    profileDir: oldProfileDir,
  });
  assert.equal(receipts['b-reloc-1']?.batchId, 'b-reloc-1');
  assert.equal(receipts['b-reloc-2']?.batchId, 'b-reloc-2');

  // ⑤ loadProject 诊断无 PROJECT_MISMATCH
  const loaded = await loadProject(projectNew, oldProfileDir, undefined, undefined, [], appNew.slug, { miyooHomeDir });
  assert.equal(loaded.diagnostics.some(d => d.code === 'PROJECT_MISMATCH'), false);

  // 2) 非搬迁跨项目不同 projectId 仍严格报 403 PROJECT_MISMATCH 且绝不篡改对方 profile.json
  const projectOther = path.join(root, 'ws-c', 'other-app');
  await mkdir(path.join(projectOther, 'canvas'), { recursive: true });
  await writeFile(path.join(projectOther, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    projectUuid: randomUUID(),
    title: '非搬迁跨项目',
    scenes: [{ id: 'home', title: '首页', source: { kind: 'placeholder' } }],
  }, null, 2) + '\n');
  const foreignProfileDir = path.join(root, 'foreign-profile');
  await mkdir(foreignProfileDir, { recursive: true, mode: 0o700 });
  const foreignId = 'foreign-12345678';
  await writeFile(path.join(foreignProfileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: foreignId,
    slug: 'other-app',
    services: [{ id: 'web', origin: 'http://127.0.0.1:41997' }],
  }, null, 2) + '\n');

  const appMismatch = await start({
    project: projectOther,
    profile: foreignProfileDir,
    miyooHome: miyooHomeDir,
    port: 0,
    lock: false,
  });
  t.after(() => appMismatch.close());

  const mismatchChanges = await httpJson(`${appMismatch.origin}/${appMismatch.slug}`, '/api/changes');
  assert.equal(mismatchChanges.status, 403);
  assert.equal(mismatchChanges.json.code, 'PROJECT_MISMATCH');

  const mismatchToken = await fetchPageToken(`${appMismatch.origin}/${appMismatch.slug}`);
  const mismatchLogin = await httpJson(`${appMismatch.origin}/${appMismatch.slug}`, '/api/services/web/login-config', {
    method: 'POST',
    headers: {
      Referer: `${appMismatch.origin}/${appMismatch.slug}/`,
      'X-Miyoo-Page-Token': mismatchToken,
    },
    body: { loginPath: '/login' },
  });
  assert.equal(mismatchLogin.status, 403);
  assert.equal(mismatchLogin.json.code, 'PROJECT_MISMATCH');

  const untouchedForeign = JSON.parse(await readFile(path.join(foreignProfileDir, 'profile.json'), 'utf8'));
  assert.equal(untouchedForeign.id, foreignId);
});

test('[回归][P1] 无 changes.json 老项目加载与 initProject 均自动补齐 projectUuid、刷新登记表并迁移旧媒体，搬迁后零丢失', async t => {
  const { recordRecentProject } = await import('../src/domains/kernel/control.mjs');
  const { profileDirFor, recentProjectsFilePath } = await import('../src/domains/kernel/project-location.mjs');

  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-reloc-nochanges-')));
  const miyooHomeA = path.join(root, 'home-a');
  const miyooHomeB = path.join(root, 'home-b');
  t.after(() => rm(root, { recursive: true, force: true }));

  // --- 子场景 A：服务加载 + GET /api/changes（无 changes.json）---
  const projAOld = path.join(root, 'a-old', 'legacy-a');
  const projANew = path.join(root, 'a-new', 'moved-a');
  await mkdir(path.join(projAOld, 'canvas'), { recursive: true });
  await mkdir(path.dirname(projANew), { recursive: true });
  const oldIdA = projectIdFor(projAOld);
  const profA = profileDirFor(oldIdA, miyooHomeA);
  await mkdir(profA, { recursive: true, mode: 0o700 });
  await writeFile(path.join(profA, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION, id: oldIdA, slug: 'legacy-a-slug',
    services: [{ id: 'web', origin: 'http://127.0.0.1:41996' }],
  }, null, 2) + '\n');
  await writeFile(path.join(projAOld, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION, title: '无 changes.json 老项目 A',
    scenes: [{ id: 'home', title: '首页', source: { kind: 'placeholder' } }],
  }, null, 2) + '\n');
  const mediaIdA = randomUUID();
  const legacyScopeA = await projectScope(path.join(projAOld, 'canvas'), profA);
  await mkdir(path.join(miyooHomeA, 'review-media', legacyScopeA), { recursive: true });
  await writeFile(path.join(miyooHomeA, 'review-media', legacyScopeA, `${mediaIdA}.webp`), WEBP_TINY, { mode: 0o640 });
  await writeFile(path.join(projAOld, 'canvas', 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [{ id: 'ann-a', scene: 'home', point: { x: 0.2, y: 0.2 }, text: '旧媒体A', status: 'open', 'x-anchor': { cropRef: { id: mediaIdA, mime: 'image/webp' } } }],
  }, null, 2) + '\n');
  await recordRecentProject({ projectDir: projAOld, profileDir: profA, slug: 'legacy-a-slug', miyooHomeDir: miyooHomeA });

  const appA = await start({ project: projAOld, profile: profA, miyooHome: miyooHomeA, port: 0, lock: false });
  let appAClosed = false;
  t.after(async () => { if (!appAClosed) await appA.close(); });
  const changesResA = await httpJson(`${appA.origin}/${appA.slug}`, '/api/changes');
  assert.equal(changesResA.status, 200);
  const canvasA = JSON.parse(await readFile(path.join(projAOld, 'canvas', 'canvas.json'), 'utf8'));
  assert.ok(isValidProjectUuid(canvasA.projectUuid));
  const recentA = JSON.parse(await readFile(recentProjectsFilePath(miyooHomeA), 'utf8'));
  assert.equal(recentA.projects[0].projectUuid, canvasA.projectUuid);
  await appA.close();
  appAClosed = true;

  await rename(projAOld, projANew);
  const appAMoved = await start({ project: projANew, miyooHome: miyooHomeA, port: 0, lock: false });
  t.after(() => appAMoved.close());
  assert.equal(appAMoved.profileDir, profA);
  assert.equal(appAMoved.slug, 'legacy-a-slug');
  const mediaResA = await fetch(`${appAMoved.origin}/${appAMoved.slug}/api/annotations/media?id=${mediaIdA}`);
  assert.equal(mediaResA.status, 200);
  assert.deepEqual(Buffer.from(await mediaResA.arrayBuffer()), WEBP_TINY);

  // --- 子场景 B：initProject（无 changes.json 老项目）---
  const projBOld = path.join(root, 'b-old', 'legacy-b');
  const projBNew = path.join(root, 'b-new', 'moved-b');
  await mkdir(path.join(projBOld, 'canvas'), { recursive: true });
  await mkdir(path.dirname(projBNew), { recursive: true });
  const oldIdB = projectIdFor(projBOld);
  const profB = profileDirFor(oldIdB, miyooHomeB);
  await mkdir(profB, { recursive: true, mode: 0o700 });
  await writeFile(path.join(profB, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION, id: oldIdB, slug: 'legacy-b-slug',
    services: [{ id: 'web', origin: 'http://127.0.0.1:41995' }],
  }, null, 2) + '\n');
  await writeFile(path.join(projBOld, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION, title: '无 changes.json 老项目 B',
    scenes: [{ id: 'home', title: '首页', source: { kind: 'placeholder' } }],
  }, null, 2) + '\n');
  const mediaIdB = randomUUID();
  const legacyScopeB = await projectScope(path.join(projBOld, 'canvas'), profB);
  await mkdir(path.join(miyooHomeB, 'review-media', legacyScopeB), { recursive: true });
  await writeFile(path.join(miyooHomeB, 'review-media', legacyScopeB, `${mediaIdB}.webp`), WEBP_TINY, { mode: 0o640 });
  await writeFile(path.join(projBOld, 'canvas', 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [{ id: 'ann-b', scene: 'home', point: { x: 0.4, y: 0.4 }, text: '旧媒体B', status: 'open', 'x-anchor': { cropRef: { id: mediaIdB, mime: 'image/webp' } } }],
  }, null, 2) + '\n');
  await recordRecentProject({ projectDir: projBOld, profileDir: profB, slug: 'legacy-b-slug', miyooHomeDir: miyooHomeB });

  await initProject({
    workspaceRoot: projBOld,
    serverOrigin: 'http://127.0.0.1:1',
    args: { startServer: false },
    miyooHomeDir: miyooHomeB,
  });
  const canvasB = JSON.parse(await readFile(path.join(projBOld, 'canvas', 'canvas.json'), 'utf8'));
  assert.ok(isValidProjectUuid(canvasB.projectUuid));
  const recentB = JSON.parse(await readFile(recentProjectsFilePath(miyooHomeB), 'utf8'));
  assert.equal(recentB.projects[0].projectUuid, canvasB.projectUuid);

  await rename(projBOld, projBNew);
  const appBMoved = await start({ project: projBNew, miyooHome: miyooHomeB, port: 0, lock: false });
  t.after(() => appBMoved.close());
  assert.equal(appBMoved.profileDir, profB);
  assert.equal(appBMoved.slug, 'legacy-b-slug');
  const mediaResB = await fetch(`${appBMoved.origin}/${appBMoved.slug}/api/annotations/media?id=${mediaIdB}`);
  assert.equal(mediaResB.status, 200);
  assert.deepEqual(Buffer.from(await mediaResB.arrayBuffer()), WEBP_TINY);
});
