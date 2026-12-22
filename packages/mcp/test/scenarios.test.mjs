import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { projectIdFor } from '../../server/src/project-location.mjs';
import { createCanvasTools } from '../src/server.mjs';

const exampleCanvas = new URL('../../server/test/fixtures/schema-v0/canvas', import.meta.url);

async function setupMcpProject(t, upstreamHandler = null) {
  const rawDir = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-scenarios-'));
  const dir = await realpath(rawDir);
  const projectDir = path.join(dir, 'app');
  const profileDir = path.join(dir, 'profile');
  const miyooHomeDir = path.join(dir, 'home');
  await Promise.all([
    cp(exampleCanvas, path.join(projectDir, 'canvas'), { recursive: true }),
    mkdir(profileDir, { recursive: true }),
    mkdir(miyooHomeDir, { recursive: true }),
  ]);

  let upstream = null;
  let upstreamOrigin = 'http://127.0.0.1:5173';
  if (upstreamHandler) {
    upstream = http.createServer(upstreamHandler);
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
  }

  const projectId = projectIdFor(projectDir);
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: 'MCP 场景测试',
    scenes: [
      { id: 'home', title: '首页', source: { kind: 'url', service: 'web', path: '/' } },
      { id: 'cart', title: '购物车', source: { kind: 'url', service: 'web', path: '/cart' } },
    ],
  }, null, 2));
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    slug: 'mcp-shop',
    services: [{ id: 'web', origin: upstreamOrigin }],
  }, null, 2));

  t.after(async () => {
    upstream?.closeAllConnections();
    if (upstream) await new Promise(resolve => upstream.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  const call = createCanvasTools({
    project: projectDir,
    server: 'http://miyoo.localhost:49991',
    profile: profileDir,
    miyooHomeDir,
  });

  return { dir, projectDir, profileDir, miyooHomeDir, call };
}

test('[隔离] miyoo_manage_identity 严守元信息入仓与凭据仅存本机隔离', async t => {
  const { projectDir, profileDir, call } = await setupMcpProject(t);

  // 1) upsert 仅写仓库元信息，拒绝凭据参数
  await assert.rejects(
    () => call('miyoo_manage_identity', {
      action: 'upsert',
      identityId: 'vip',
      name: 'VIP 会员',
      cookies: { sid: 'forbidden-in-upsert' },
    }),
    /严禁传入 cookies\/headers/,
  );

  const upserted = await call('miyoo_manage_identity', {
    action: 'upsert',
    identityId: 'vip',
    name: 'VIP 会员',
    description: '高权益账号',
  });
  assert.equal(upserted.savedTo, 'canvas/canvas.json');
  assert.equal(upserted.identity.id, 'vip');
  assert.equal(upserted.identity.configured, false);

  // 2) set_credentials 仅写本机 profile.json，返回结果严格脱敏
  const credResult = await call('miyoo_manage_identity', {
    action: 'set_credentials',
    identityId: 'vip',
    cookies: { sid: 'local-vip-cookie-999' },
    headers: { Authorization: 'Bearer local-vip-bearer-999' },
  });
  assert.equal(credResult.storedInLocalProfileOnly, true);
  assert.equal(credResult.identity.configured, true);
  assert.deepEqual(credResult.identity.cookieNames, ['sid']);
  assert.deepEqual(credResult.identity.headerNames, ['authorization']);
  assert.doesNotMatch(JSON.stringify(credResult), /local-vip-cookie-999|local-vip-bearer-999/);

  const repoText = await readFile(path.join(projectDir, 'canvas', 'canvas.json'), 'utf8');
  assert.doesNotMatch(repoText, /local-vip-cookie-999|local-vip-bearer-999/);
  const profileText = await readFile(path.join(profileDir, 'profile.json'), 'utf8');
  assert.match(profileText, /local-vip-cookie-999/);

  // 3) 拒绝将 profile 指向项目仓库内部目录（含符号链接穿越与 /tmp 别名）
  const unsafeCall = createCanvasTools({
    project: projectDir,
    server: 'http://miyoo.localhost:49991',
    profile: path.join(projectDir, 'canvas', 'sneaky-profile'),
  });
  await assert.rejects(
    () => unsafeCall('miyoo_manage_identity', {
      action: 'set_credentials',
      identityId: 'vip',
      cookies: { sid: 'escape' },
    }),
    /安全边界拒绝/,
  );

  const linkToProject = path.join(path.dirname(projectDir), 'link-into-app');
  await symlink(projectDir, linkToProject);
  const symlinkEscapeCall = createCanvasTools({
    project: projectDir,
    server: 'http://miyoo.localhost:49991',
    profile: path.join(linkToProject, 'uncreated-sub'),
  });
  await assert.rejects(
    () => symlinkEscapeCall('miyoo_manage_identity', {
      action: 'set_credentials',
      identityId: 'vip',
      cookies: { sid: 'symlink-escape' },
    }),
    /安全边界拒绝/,
  );

  // 4) list 与 clear_credentials / delete
  const listed = await call('miyoo_manage_identity', { action: 'list' });
  assert.equal(listed.identities.length, 1);
  assert.doesNotMatch(JSON.stringify(listed), /local-vip-cookie-999/);

  // 读路径同样拦截指向仓库内的 profile.json 文件级符号链接
  const symlinkHost = path.join(path.dirname(profileDir), 'symlink-read-host');
  await mkdir(symlinkHost, { recursive: true });
  const repoProfile = path.join(projectDir, 'hidden-profile.json');
  await writeFile(repoProfile, JSON.stringify({
    schema: SCHEMA_VERSION,
    identities: { vip: { cookies: { sid: 'repo-read-symlink-secret' } } },
  }));
  await symlink(repoProfile, path.join(symlinkHost, 'profile.json'));
  const symlinkReadCall = createCanvasTools({
    project: projectDir,
    profile: symlinkHost,
    server: 'http://miyoo.localhost:49991',
    miyooHomeDir: path.dirname(profileDir),
  });
  const symlinkListed = await symlinkReadCall('miyoo_manage_identity', { action: 'list' });
  assert.equal(symlinkListed.identities[0].configured, false);
  assert.doesNotMatch(JSON.stringify(symlinkListed), /repo-read-symlink-secret/);

  await call('miyoo_manage_identity', { action: 'clear_credentials', identityId: 'vip' });
  const afterClear = await call('miyoo_manage_identity', { action: 'list' });
  assert.equal(afterClear.identities[0].configured, false);

  await call('miyoo_manage_identity', { action: 'delete', identityId: 'vip' });
  const afterDel = await call('miyoo_manage_identity', { action: 'list' });
  assert.equal(afterDel.identities.length, 0);
});

test('[鉴权] miyoo_upsert_mock、miyoo_record_mock 与 miyoo_upsert_board 完整联动并脱敏录制', async t => {
  const { projectDir, call } = await setupMcpProject(t, (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': ['sid=secret-cookie-abc; HttpOnly'],
      Authorization: 'Bearer secret-resp-token',
    });
    res.end(JSON.stringify({
      code: 0,
      data: {
        items: [{ id: 1, title: '手冲咖啡壶' }],
        password: 'raw-password-xyz',
        accessToken: 'raw-token-xyz',
        seenCookie: req.headers.cookie ?? '',
      },
    }));
  });

  // 1) 创建并挂载身份
  await call('miyoo_manage_identity', { action: 'upsert', identityId: 'vip', name: 'VIP' });
  await call('miyoo_manage_identity', {
    action: 'set_credentials',
    identityId: 'vip',
    cookies: { sid: 'vip-local-cookie' },
  });

  // 2) 脱敏录制接口底稿并挂载到 cart 画板
  const recorded = await call('miyoo_record_mock', {
    mockId: 'cart-baseline',
    name: '购物车底稿',
    boardId: 'cart',
    identityId: 'vip',
    path: '/api/cart',
    mount: true,
  });
  assert.equal(recorded.relativePath, 'canvas/mocks/cart-baseline.json');
  assert.deepEqual(recorded.mountedBoards, ['cart']);
  assert.ok(recorded.redactedFields.includes('headers.set-cookie'));
  assert.ok(recorded.redactedFields.includes('body.data.password'));

  const diskMock = await readFile(path.join(projectDir, 'canvas', 'mocks', 'cart-baseline.json'), 'utf8');
  assert.doesNotMatch(diskMock, /secret-cookie-abc|secret-resp-token|raw-password-xyz|raw-token-xyz/);
  assert.match(diskMock, /手冲咖啡壶/);

  // 3) miyoo_upsert_mock 更新为 patch + fault 方案并拒绝敏感头
  await assert.rejects(
    () => call('miyoo_upsert_mock', {
      mockId: 'bad-mock',
      rules: [{ match: { path: '/api/x' }, mode: 'replace', headers: { Authorization: 'Bearer nope' }, body: {} }],
    }),
    /严禁包含敏感凭证响应头/,
  );

  const upsertedMock = await call('miyoo_upsert_mock', {
    mockId: 'empty-cart',
    name: '空购物车',
    rules: [
      { id: 'r1', match: { method: 'GET', path: '/api/cart' }, mode: 'replace', body: { code: 0, data: { items: [] } } },
    ],
    boardIds: ['home'],
  });
  assert.deepEqual(upsertedMock.mountedBoards, ['home']);
  assert.match(upsertedMock.notice ?? '', /data\.mock/);
  assert.match(upsertedMock.notice ?? '', /Cookie/);
  assert.match(upsertedMock.notice ?? '', /localStorage/);
  assert.match(upsertedMock.notice ?? '', /data\.mock/);
  assert.match(upsertedMock.notice ?? '', /Cookie/);
  assert.match(upsertedMock.notice ?? '', /localStorage/);

  // 4) miyoo_upsert_board 绑定身份 + get_state 核对
  await call('miyoo_upsert_board', { boardId: 'home', identity: 'vip' });
  const state = await call('miyoo_get_state', {});
  const homeBoard = state.boards.find(b => b.id === 'home');
  assert.deepEqual(homeBoard.data, { mock: 'empty-cart', identity: 'vip' });
  assert.equal(state.identities.length, 1);
  assert.equal(state.mocks.length, 2);
  assert.doesNotMatch(JSON.stringify(state), /vip-local-cookie/);

  // 5) 删除模拟方案自动从画板卸载
  const deleted = await call('miyoo_upsert_mock', { mockId: 'empty-cart', delete: true });
  assert.equal(deleted.deleted, true);
  assert.deepEqual(deleted.unmountedBoards, ['home']);
  const stateAfter = await call('miyoo_get_state', {});
  assert.deepEqual(stateAfter.boards.find(b => b.id === 'home').data, { identity: 'vip' });
});
