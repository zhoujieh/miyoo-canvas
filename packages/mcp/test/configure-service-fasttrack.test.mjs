import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { profileDirFor, projectIdFor } from '../../server/src/domains/kernel/project-location.mjs';
import { createCanvasTools } from '../src/server.mjs';

async function setupProjectFixture(t, services = []) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-cfg-ft-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'demo-app');
  const miyooHomeDir = path.join(root, 'miyoo-home');
  const descDir = path.join(projectDir, 'canvas');
  await mkdir(descDir, { recursive: true });
  await mkdir(miyooHomeDir, { recursive: true });
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: 'Demo App',
    groups: [],
    pages: [],
    scenes: [],
    links: [],
  }, null, 2) + '\n');
  const projectId = projectIdFor(projectDir);
  const profileDir = profileDirFor(projectId, miyooHomeDir);
  await mkdir(profileDir, { recursive: true });
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    slug: 'demo-app',
    name: 'Demo App',
    codeRoot: projectDir,
    services,
  }, null, 2) + '\n');
  return { projectDir, miyooHomeDir };
}

test('[MCP] #298 纯新增本机回环 HTTP 服务单步落盘与反向拦截', async t => {
  const f = await setupProjectFixture(t, [
    { id: 'web', origin: 'http://127.0.0.1:5173', label: 'Web', proxy: true },
  ]);
  const call = createCanvasTools({
    project: f.projectDir,
    server: 'http://miyoo.localhost:47699',
    miyooHomeDir: f.miyooHomeDir,
  });

  // 1) 正向：纯新增本机回环 HTTP + 显式端口 + #291 登录字段，省略 diffHash 单步落盘成功
  const created = await call('miyoo_configure_service', {
    serviceId: 'admin',
    origin: 'http://127.0.0.1:3000',
    label: '管理后台',
    aliases: ['http://localhost:3000', 'http://[::1]:3000'],
    loginPath: '/#/login',
    loggedInCookie: 'admin_sid',
    confirm: true,
  });
  assert.equal(created.ok, true);
  assert.equal(created.applied, true);
  assert.equal(created.fastTrack, true);
  assert.equal(created.action, 'create');
  assert.equal(created.service.loginPath, '/#/login');
  assert.equal(created.service.loggedInCookie, 'admin_sid');

  // 2) 未传 confirm 仍仅预览，不直接落盘
  const previewOnly = await call('miyoo_configure_service', {
    serviceId: 'h5',
    origin: 'http://localhost:8083',
  });
  assert.equal(previewOnly.applied, false);
  assert.equal(previewOnly.requiresConfirmation, true);
  assert.ok(previewOnly.diffHash);

  // 3) 反向：更新已有服务缺少 diffHash 依然拦截
  const updateBlocked = await call('miyoo_configure_service', {
    serviceId: 'web',
    origin: 'http://127.0.0.1:5174',
    confirm: true,
  });
  assert.equal(updateBlocked.ok, false);
  assert.equal(updateBlocked.code, 'DIFF_HASH_REQUIRED');

  // 4) 反向：非回环域名/IP 由 Schema 强拦；https 回环与缺少端口回环由 DIFF_HASH_REQUIRED 拦截
  for (const [svcId, origin] of [
    ['ext-domain', 'http://example.com:3000'],
    ['lan-ip', 'http://192.168.1.20:3000'],
  ]) {
    await assert.rejects(
      () => call('miyoo_configure_service', { serviceId: svcId, origin, confirm: true }),
      /非回环|校验失败/,
      `${svcId} (${origin}) 应被 Schema 拒绝`,
    );
  }
  for (const [svcId, origin] of [
    ['https-loop', 'https://127.0.0.1:3443'],
    ['no-port', 'http://localhost'],
  ]) {
    const blocked = await call('miyoo_configure_service', {
      serviceId: svcId,
      origin,
      confirm: true,
    });
    assert.equal(blocked.ok, false, `${svcId} (${origin}) 不应单步免审落盘`);
    assert.equal(blocked.code, 'DIFF_HASH_REQUIRED');
  }

  // 5) 反向：携带非回环 aliases 拦截
  await assert.rejects(
    () => call('miyoo_configure_service', {
      serviceId: 'bad-alias',
      origin: 'http://127.0.0.1:8081',
      aliases: ['http://10.0.0.5:8081'],
      confirm: true,
    }),
    /非回环|校验失败/,
  );

  // 6) 反向：携带 container 拦截
  const containerBlocked = await call('miyoo_configure_service', {
    serviceId: 'with-ctr',
    origin: 'http://127.0.0.1:8082',
    container: { kind: 'app' },
    confirm: true,
  });
  assert.equal(containerBlocked.ok, false);
  assert.equal(containerBlocked.code, 'DIFF_HASH_REQUIRED');

  // 7) 反向：显式传错 diffHash 即使满足回环纯新增也拒绝（DIFF_HASH_MISMATCH）
  const mismatch = await call('miyoo_configure_service', {
    serviceId: 'h5',
    origin: 'http://localhost:8083',
    confirm: true,
    diffHash: 'deadbeef00000000',
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'DIFF_HASH_MISMATCH');

  // 8) 反向：#291 敏感凭证校验依然生效
  await assert.rejects(() => call('miyoo_configure_service', {
    serviceId: 'tok-svc',
    origin: 'http://127.0.0.1:8084',
    loginPath: '/login?token=secret123',
    confirm: true,
  }), /敏感/);
});
