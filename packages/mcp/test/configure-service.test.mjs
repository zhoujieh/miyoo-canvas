import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { start as startServer } from '../../server/src/server.mjs';
import { profileDirFor, projectIdFor } from '../../server/src/project-location.mjs';
import { createCanvasTools } from '../src/server.mjs';
import { configureService } from '../src/tools/services.mjs';

async function setupProjectFixture(t, { withProfile = true, services = [] } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-cfg-svc-')));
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
  const profileFile = path.join(profileDir, 'profile.json');
  if (withProfile) {
    await mkdir(profileDir, { recursive: true });
    await writeFile(profileFile, JSON.stringify({
      schema: SCHEMA_VERSION,
      id: projectId,
      slug: 'demo-app',
      name: 'Demo App',
      codeRoot: projectDir,
      services,
      devices: { custom: { w: 400, h: 800 } },
    }, null, 2) + '\n');
  }

  return { root, projectDir, descDir, miyooHomeDir, projectId, profileDir, profileFile };
}

test('#32 允许字段预览确认、原子落盘与清除，且不篡改其他 profile 字段或写入 canvas/', async t => {
  const f = await setupProjectFixture(t, {
    services: [{ id: 'web', origin: 'http://127.0.0.1:5173', label: 'Web', proxy: true }],
  });
  const call = createCanvasTools({
    project: f.projectDir,
    server: 'http://miyoo.localhost:47699',
    miyooHomeDir: f.miyooHomeDir,
  });

  const beforeRaw = await readFile(f.profileFile, 'utf8');

  // 1) 默认 confirm 未传时仅返回 diff 预览，绝不落盘
  const preview = await call('miyoo_configure_service', {
    serviceId: 'mobile',
    origin: 'http://127.0.0.1:5174',
    label: 'Mobile H5',
    aliases: ['http://localhost:5174'],
    container: {
      kind: 'app',
      label: 'App WebView',
      defaults: { clientType: 'ios', version: '1.2.0' },
      query: { lang: 'zh-CN' },
      storage: { theme: 'light' },
      userAgentAppend: 'DemoShell/1.2',
      fullscreen: { param: 'full' },
      presentation: { param: 'mode' },
    },
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.applied, false);
  assert.equal(preview.requiresConfirmation, true);
  assert.equal(preview.action, 'create');
  assert.equal(preview.diff.before, null);
  assert.equal(preview.diff.after.id, 'mobile');
  assert.ok(preview.diffHash);
  assert.equal(await readFile(f.profileFile, 'utf8'), beforeRaw, '预览阶段不得写入 profile.json');

  // 2) diffHash 不匹配时拒绝落盘
  await assert.rejects(
    () => call('miyoo_configure_service', {
      serviceId: 'mobile',
      origin: 'http://127.0.0.1:5174',
      confirm: true,
      diffHash: '00000000deadbeef',
    }),
    /变更差异已漂移/,
  );

  // 3) confirm: true 且 diffHash 匹配时落盘
  const applied = await call('miyoo_configure_service', {
    serviceId: 'mobile',
    origin: 'http://127.0.0.1:5174',
    label: 'Mobile H5',
    aliases: ['http://localhost:5174'],
    container: {
      kind: 'app',
      label: 'App WebView',
      defaults: { clientType: 'ios', version: '1.2.0' },
      query: { lang: 'zh-CN' },
      storage: { theme: 'light' },
      userAgentAppend: 'DemoShell/1.2',
      fullscreen: { param: 'full' },
      presentation: { param: 'mode' },
    },
    confirm: true,
    diffHash: preview.diffHash,
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.applied, true);
  assert.equal(applied.action, 'create');

  const saved = JSON.parse(await readFile(f.profileFile, 'utf8'));
  assert.equal(saved.id, f.projectId);
  assert.equal(saved.slug, 'demo-app');
  assert.equal(saved.codeRoot, f.projectDir);
  assert.deepEqual(saved.devices, { custom: { w: 400, h: 800 } });
  assert.equal(saved.services.length, 2);
  assert.equal(saved.services[0].id, 'web');
  assert.equal(saved.services[1].id, 'mobile');
  assert.equal(saved.services[1].container.defaults.version, '1.2.0');

  // 4) 更新已有服务时允许省略 origin，并支持传 null 清除可选字段
  const updated = await call('miyoo_configure_service', {
    serviceId: 'mobile',
    label: 'Mobile H5 v2',
    aliases: null,
    container: null,
    confirm: true,
  });
  assert.equal(updated.applied, true);
  assert.equal(updated.action, 'update');
  const saved2 = JSON.parse(await readFile(f.profileFile, 'utf8'));
  const mobile = saved2.services.find(s => s.id === 'mobile');
  assert.equal(mobile.origin, 'http://127.0.0.1:5174');
  assert.equal(mobile.label, 'Mobile H5 v2');
  assert.equal(mobile.aliases, undefined);
  assert.equal(mobile.container, undefined);

  // 5) canvas/ 目录不得出现 profile.json
  await assert.rejects(() => readFile(path.join(f.descDir, 'profile.json'), 'utf8'), { code: 'ENOENT' });
});

test('#32 严格安全边界：拒绝 codeRoot/项目身份/敏感凭证/未知字段与写入 canvas/', async t => {
  const f = await setupProjectFixture(t, {
    services: [{ id: 'web', origin: 'http://127.0.0.1:5173' }],
  });
  const call = createCanvasTools({
    project: f.projectDir,
    server: 'http://miyoo.localhost:47699',
    miyooHomeDir: f.miyooHomeDir,
  });
  const beforeRaw = await readFile(f.profileFile, 'utf8');

  // 禁止修改 codeRoot / id / projectId / slug / 凭证顶层字段
  for (const forbidden of [
    { serviceId: 'web', codeRoot: '/tmp/other', confirm: true },
    { serviceId: 'web', id: 'other-id', confirm: true },
    { serviceId: 'web', projectId: 'other-proj', confirm: true },
    { serviceId: 'web', slug: 'hacked', confirm: true },
    { serviceId: 'web', password: 'secret', confirm: true },
    { serviceId: 'web', cookie: 'sid=123', confirm: true },
    { serviceId: 'web', token: 'abc', confirm: true },
  ]) {
    await assert.rejects(() => call('miyoo_configure_service', forbidden));
    await assert.rejects(() => configureService({
      project: f.projectDir,
      miyooHomeDir: f.miyooHomeDir,
      args: forbidden,
    }));
  }

  // 禁止 origin/aliases 携带账密
  await assert.rejects(
    () => call('miyoo_configure_service', { serviceId: 'web', origin: 'http://admin:123456@127.0.0.1:5173', confirm: true }),
    /账号或密码|无账密/,
  );

  // 禁止 container 写入敏感键名或敏感值（Cookie/Authorization/Token/JWT/Password）
  const sensitiveContainers = [
    { kind: 'app', storage: { access_token: 'abc' } },
    { kind: 'app', storage: { password: '123' } },
    { kind: 'app', storage: { cookie: 'a=b' } },
    { kind: 'app', query: { authorization: 'xyz' } },
    { kind: 'app', query: { note: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123' } },
    { kind: 'app', userAgentAppend: 'Authorization: Basic dXNlcjpwYXNz' },
    { kind: 'app', label: 'ghp_1234567890abcdefghij1234567890' },
  ];
  for (const container of sensitiveContainers) {
    await assert.rejects(
      () => call('miyoo_configure_service', { serviceId: 'web', container, confirm: true }),
      /敏感凭证/,
    );
  }

  // 禁止 container 内未知危险字段
  await assert.rejects(
    () => call('miyoo_configure_service', { serviceId: 'web', container: { kind: 'app', exec: 'rm -rf /' }, confirm: true }),
    /禁止或未知字段/,
  );

  // 禁止将 profile 指向项目 canvas/ 目录内
  await assert.rejects(
    () => configureService({
      project: f.projectDir,
      profile: path.join(f.descDir, 'sub'),
      args: { serviceId: 'web', label: 'Bad', confirm: true },
    }),
    /不得写入项目 canvas/,
  );

  assert.equal(await readFile(f.profileFile, 'utf8'), beforeRaw, '所有被拒请求均不得改动 profile.json');
});

test('#32 schema 不合法绝不落盘（非回环/非纯 origin/冲突来源/非法 container.kind/保留 serviceId）', async t => {
  const f = await setupProjectFixture(t, {
    services: [{ id: 'web', origin: 'http://127.0.0.1:5173' }],
  });
  const call = createCanvasTools({
    project: f.projectDir,
    server: 'http://miyoo.localhost:47699',
    miyooHomeDir: f.miyooHomeDir,
  });
  const beforeRaw = await readFile(f.profileFile, 'utf8');

  // 非回环 origin
  await assert.rejects(
    () => call('miyoo_configure_service', { serviceId: 'ext', origin: 'https://example.com', confirm: true }),
    /非回环|校验失败/,
  );
  // 带路径的非纯 origin
  await assert.rejects(
    () => call('miyoo_configure_service', { serviceId: 'ext', origin: 'http://127.0.0.1:5174/app', confirm: true }),
    /纯 origin/,
  );
  // 多个服务登记相同 origin 冲突
  await assert.rejects(
    () => call('miyoo_configure_service', { serviceId: 'dup', origin: 'http://127.0.0.1:5173', confirm: true }),
    /相同的来源|校验失败/,
  );
  // 非法 container.kind
  await assert.rejects(
    () => call('miyoo_configure_service', { serviceId: 'web', container: { kind: 'desktop' }, confirm: true }),
    /校验失败/,
  );
  // 保留字 serviceId
  await assert.rejects(
    () => call('miyoo_configure_service', { serviceId: 'api', origin: 'http://127.0.0.1:5179', confirm: true }),
    /保留字|无效/,
  );

  assert.equal(await readFile(f.profileFile, 'utf8'), beforeRaw, 'schema 不合法绝不落盘');
});

test('#32 热生效实测：临时端口与临时 MIYOO_HOME 下无需重启即可在 /api/status、/api/canvas 与代理/容器生效', async t => {
  const f = await setupProjectFixture(t, {
    services: [{ id: 'web', origin: 'http://127.0.0.1:5173', label: 'Web' }],
  });

  // 启动一个隔离的本地模拟上游业务页面服务
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>App</title></head><body><h1>Hello Hot Reload</h1></body></html>');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const upstreamPort = upstream.address().port;
  const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;

  // 启动隔离的临时端口画布服务
  const app = await startServer({
    project: f.projectDir,
    profile: f.profileDir,
    port: 0,
    miyooHomeDir: f.miyooHomeDir,
  });
  t.after(() => app.close());

  const call = createCanvasTools({
    project: f.projectDir,
    server: app.origin,
    profile: f.profileDir,
    miyooHomeDir: f.miyooHomeDir,
  });

  // 修改前：/api/status 不包含 mobile 服务，代理子域返回 421
  const beforeStatus = await (await fetch(`${app.origin}/${app.slug}/api/status`)).json();
  assert.equal(beforeStatus.services.some(s => s.id === 'mobile'), false);
  const proxyHost = `mobile.${app.slug}.miyoo.localhost:${app.port}`;
  const beforeProxyRes = await fetch(`http://${proxyHost}/`);
  assert.equal(beforeProxyRes.status, 421);

  // 通过 MCP 新增 mobile 服务并配置 container（preview -> confirm）
  const preview = await call('miyoo_configure_service', {
    serviceId: 'mobile',
    origin: upstreamOrigin,
    label: 'Mobile Shell',
    aliases: [`http://localhost:${upstreamPort}`],
    container: {
      kind: 'app',
      label: 'Mock App Shell',
      defaults: { clientType: 'ios', version: '2.1.0' },
      query: { env: 'preview' },
      userAgentAppend: 'MockShell/2.1',
    },
  });
  assert.equal(preview.applied, false);

  const applied = await call('miyoo_configure_service', {
    serviceId: 'mobile',
    origin: upstreamOrigin,
    label: 'Mobile Shell',
    aliases: [`http://localhost:${upstreamPort}`],
    container: {
      kind: 'app',
      label: 'Mock App Shell',
      defaults: { clientType: 'ios', version: '2.1.0' },
      query: { env: 'preview' },
      userAgentAppend: 'MockShell/2.1',
    },
    confirm: true,
    diffHash: preview.diffHash,
  });
  assert.equal(applied.applied, true);
  assert.equal(applied.hotReload.serverRunning, true);
  assert.equal(applied.hotReload.restarted, false);

  // 服务未重启：/api/status、/<slug>/api/status、/<slug>/api/canvas 立即反映新服务与容器参数
  const rootStatus = await (await fetch(`${app.origin}/api/status`)).json();
  const slugStatus = await (await fetch(`${app.origin}/${app.slug}/api/status`)).json();
  const canvasData = await (await fetch(`${app.origin}/${app.slug}/api/canvas`)).json();

  for (const list of [rootStatus.services, slugStatus.services, canvasData.runtime.services]) {
    const svc = list.find(s => s.id === 'mobile');
    assert.ok(svc, '应立即可见新增的 mobile 服务');
    assert.equal(svc.label, 'Mobile Shell');
    assert.equal(svc.proxy, true);
    assert.equal(svc.proxyOrigin, `http://${proxyHost}`);
    assert.equal(svc.container?.kind, 'app');
    assert.equal(svc.container?.label, 'Mock App Shell');
    assert.equal(svc.container?.clientType, 'ios');
    assert.equal(svc.container?.version, '2.1.0');
  }
  const savedHotProfile = JSON.parse(await readFile(f.profileFile, 'utf8'));
  assert.deepEqual(savedHotProfile.services.find(s => s.id === 'mobile')?.aliases, [`http://localhost:${upstreamPort}`]);

  // 服务未重启：代理路由立即转发上游页面并注入画布桥
  const proxiedRes = await fetch(`http://${proxyHost}/`);
  assert.equal(proxiedRes.status, 200);
  const proxiedHtml = await proxiedRes.text();
  assert.match(proxiedHtml, /Hello Hot Reload/);
  assert.match(proxiedHtml, /\/__miyoo\/bridge\.js/);

  // 再次热更新容器参数（version -> 3.0.0），无需重启立即生效
  const updated = await call('miyoo_configure_service', {
    serviceId: 'mobile',
    container: {
      kind: 'app',
      label: 'Mock App Shell v3',
      defaults: { clientType: 'android', version: '3.0.0' },
    },
    confirm: true,
  });
  assert.equal(updated.applied, true);
  const afterStatus = await (await fetch(`${app.origin}/${app.slug}/api/status`)).json();
  const updatedSvc = afterStatus.services.find(s => s.id === 'mobile');
  assert.equal(updatedSvc.container?.label, 'Mock App Shell v3');
  assert.equal(updatedSvc.container?.clientType, 'android');
  assert.equal(updatedSvc.container?.version, '3.0.0');
});
