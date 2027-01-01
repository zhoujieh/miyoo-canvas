import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { start as startServer } from '../../server/src/server.mjs';
import { profileDirFor, projectIdFor } from '../../server/src/domains/kernel/project-location.mjs';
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

test('[持久化] #32 允许字段预览确认、原子落盘与清除，且不篡改其他 profile 字段或写入 canvas/', async t => {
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

  // 2) 非回环免审场景（如包含 container）confirm: true 但缺少 diffHash 或 diffHash 不匹配时拒绝落盘，并返回最新差异与 diffHash
  const missingHash = await call('miyoo_configure_service', {
    serviceId: 'mobile',
    origin: 'http://127.0.0.1:5174',
    container: { kind: 'app' },
    confirm: true,
  });
  assert.equal(missingHash.ok, false);
  assert.equal(missingHash.applied, false);
  assert.equal(missingHash.requiresConfirmation, true);
  assert.equal(missingHash.code, 'DIFF_HASH_REQUIRED');
  assert.equal(missingHash.diff.after.id, 'mobile');
  assert.ok(missingHash.diffHash);
  assert.equal(await readFile(f.profileFile, 'utf8'), beforeRaw, '缺少 diffHash 不得写入 profile.json');

  const mismatchedHash = await call('miyoo_configure_service', {
    serviceId: 'mobile',
    origin: 'http://127.0.0.1:5174',
    confirm: true,
    diffHash: '00000000deadbeef',
  });
  assert.equal(mismatchedHash.ok, false);
  assert.equal(mismatchedHash.applied, false);
  assert.equal(mismatchedHash.requiresConfirmation, true);
  assert.equal(mismatchedHash.code, 'DIFF_HASH_MISMATCH');
  assert.equal(mismatchedHash.diff.after.id, 'mobile');
  assert.ok(mismatchedHash.diffHash);
  assert.equal(await readFile(f.profileFile, 'utf8'), beforeRaw, 'diffHash 不匹配不得写入 profile.json');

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
  assert.equal(applied.hotReload.serverRunning, false);
  assert.equal(applied.hotReload.effectiveImmediately, false);

  const saved = JSON.parse(await readFile(f.profileFile, 'utf8'));
  assert.equal(saved.id, f.projectId);
  assert.equal(saved.slug, 'demo-app');
  assert.equal(saved.codeRoot, f.projectDir);
  assert.deepEqual(saved.devices, { custom: { w: 400, h: 800 } });
  assert.equal(saved.services.length, 2);
  assert.equal(saved.services[0].id, 'web');
  assert.equal(saved.services[1].id, 'mobile');
  assert.equal(saved.services[1].container.defaults.version, '1.2.0');

  // 4) 更新已有服务时允许省略 origin，并支持传 null 清除可选字段（先预览再带 diffHash 确认）
  const updatePreview = await call('miyoo_configure_service', {
    serviceId: 'mobile',
    label: 'Mobile H5 v2',
    aliases: null,
    container: null,
  });
  assert.equal(updatePreview.applied, false);
  const updated = await call('miyoo_configure_service', {
    serviceId: 'mobile',
    label: 'Mobile H5 v2',
    aliases: null,
    container: null,
    confirm: true,
    diffHash: updatePreview.diffHash,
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

test('[MCP] #32 严格安全边界：拒绝 codeRoot/项目身份/敏感凭证/未知字段与写入 canvas/', async t => {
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

  // 禁止 container 写入敏感键名（含驼峰复合键）或敏感值（Cookie/Authorization/X-API-Key/Token/JWT/Password）
  const sensitiveContainers = [
    { kind: 'app', storage: { access_token: 'abc' } },
    { kind: 'app', storage: { password: '123' } },
    { kind: 'app', storage: { cookie: 'a=b' } },
    { kind: 'app', storage: { authToken: 'tok_camel_1' } },
    { kind: 'app', storage: { clientSecret: 'sec_camel_2' } },
    { kind: 'app', storage: { userPassword: 'pwd_camel_3' } },
    { kind: 'app', storage: { sessionCookie: 'ck_camel_4' } },
    { kind: 'app', storage: { xApiKey: 'ak_camel_5' } },
    { kind: 'app', storage: { privateKey: 'pk_camel_6' } },
    { kind: 'app', query: { authorization: 'xyz' } },
    { kind: 'app', query: { authToken: 'tok_query_1' } },
    { kind: 'app', query: { xApiKey: 'ak_query_2' } },
    { kind: 'app', query: { note: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123' } },
    { kind: 'app', query: { link: 'http://127.0.0.1:5173/cb?authToken=abc' } },
    { kind: 'app', userAgentAppend: 'Authorization: Basic dXNlcjpwYXNz' },
    { kind: 'app', userAgentAppend: 'X-API-Key: secret_header_val' },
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
  // container.fullscreen.value 放行 string / number / boolean，拒绝未知字段与对象/数组/null
  for (const value of ['2', 2, true]) {
    const previewOk = await call('miyoo_configure_service', {
      serviceId: 'web',
      container: { kind: 'app', fullscreen: { param: 'navigatorType', value } },
    });
    assert.equal(previewOk.ok, true, `value=${JSON.stringify(value)}`);
    assert.equal(previewOk.applied, false);
    assert.deepEqual(previewOk.diff.after.container.fullscreen, { param: 'navigatorType', value });
  }
  await assert.rejects(
    () => call('miyoo_configure_service', {
      serviceId: 'web',
      container: { kind: 'app', fullscreen: { param: 'navigatorType', value: '2', foo: 1 } },
      confirm: true,
    }),
    /禁止或未知字段/,
  );
  for (const badValue of [{ a: 1 }, ['2'], null]) {
    await assert.rejects(
      () => call('miyoo_configure_service', {
        serviceId: 'web',
        container: { kind: 'app', fullscreen: { param: 'navigatorType', value: badValue } },
        confirm: true,
      }),
      /仅支持字符串、数字或布尔值/,
    );
  }

  // 禁止将 profile 指向业务项目根目录、canvas/ 目录、其他子目录或符号链接绕过
  const symlinkToRepo = path.join(f.root, 'symlink-into-repo');
  await symlink(f.projectDir, symlinkToRepo);
  for (const badProfileDir of [
    f.projectDir,
    path.join(f.projectDir, 'src', 'local-profile'),
    path.join(f.descDir, 'sub'),
    symlinkToRepo,
    path.join(symlinkToRepo, 'nested'),
  ]) {
    await assert.rejects(
      () => configureService({
        project: f.projectDir,
        profile: badProfileDir,
        args: { serviceId: 'web', label: 'Bad', confirm: true },
      }),
      /不得写入业务项目目录|符号链接/,
    );
  }

  assert.equal(await readFile(f.profileFile, 'utf8'), beforeRaw, '所有被拒请求均不得改动 profile.json');
});

test('[持久化] #32 schema 不合法绝不落盘（非回环/非纯 origin/冲突来源/非法 container.kind/保留 serviceId）', async t => {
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

test('[代理] #32 热生效实测：临时端口与临时 MIYOO_HOME 下无需重启即可在 /api/status、/api/canvas 与代理/容器生效', async t => {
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

  // 启动隔离的临时端口画布服务（使用正确的 miyooHome 参数）
  const app = await startServer({
    project: f.projectDir,
    profile: f.profileDir,
    port: 0,
    miyooHome: f.miyooHomeDir,
  });
  t.after(() => app.close());

  const call = createCanvasTools({
    project: f.projectDir,
    server: app.origin,
    profile: f.profileDir,
    miyooHomeDir: f.miyooHomeDir,
  });

  // 修改前：主文档 CSP 已允许同端口项目代理子域（不放宽外部来源），且根列表页保持 frame-src 'none'
  const rootPageRes = await fetch(`${app.origin}/`);
  assert.match(rootPageRes.headers.get('content-security-policy') ?? '', /\bframe-src 'none'(?:;|$)/);
  const projectPageRes = await fetch(`${app.origin}/${app.slug}/`);
  const projectCsp = projectPageRes.headers.get('content-security-policy') ?? '';
  assert.ok(
    projectCsp.includes(`http://*.${app.slug}.miyoo.localhost:${app.port}`),
    `项目主文档 CSP frame-src 应允许同端口项目代理子域，实际: ${projectCsp}`,
  );
  assert.equal(projectCsp.includes('frame-src *'), false, 'CSP 不得放宽为全局通配符');

  // 修改前：/api/status 不包含 mobile 服务，/api/canvas 暴露 profile etag，代理子域返回 421
  const beforeCanvas = await (await fetch(`${app.origin}/${app.slug}/api/canvas`)).json();
  assert.ok(beforeCanvas.etags?.profile, '/api/canvas 应返回 etags.profile');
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
  assert.equal(applied.hotReload.projectRegistered, true);
  assert.equal(applied.hotReload.restarted, false);
  assert.equal(applied.hotReload.effectiveImmediately, true);

  // 服务未重启：/api/status、/<slug>/api/status、/<slug>/api/canvas 立即反映新服务、profile etag 与 configHash
  const rootStatus = await (await fetch(`${app.origin}/api/status`)).json();
  const slugStatus = await (await fetch(`${app.origin}/${app.slug}/api/status`)).json();
  const canvasData = await (await fetch(`${app.origin}/${app.slug}/api/canvas`)).json();
  assert.notEqual(canvasData.etags?.profile, beforeCanvas.etags?.profile, '更新 profile.json 后 etags.profile 应变化');
  const mobileBeforeHash = canvasData.runtime.services.find(s => s.id === 'mobile')?.configHash;
  assert.ok(mobileBeforeHash, '服务摘要应包含 configHash');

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

  // 再次热更新容器参数（version -> 3.0.0），先预览再带 diffHash 确认，无需重启立即生效且 configHash 变化
  const updatePreview = await call('miyoo_configure_service', {
    serviceId: 'mobile',
    container: {
      kind: 'app',
      label: 'Mock App Shell v3',
      defaults: { clientType: 'android', version: '3.0.0' },
      query: { env: 'staging' },
    },
  });
  const updated = await call('miyoo_configure_service', {
    serviceId: 'mobile',
    container: {
      kind: 'app',
      label: 'Mock App Shell v3',
      defaults: { clientType: 'android', version: '3.0.0' },
      query: { env: 'staging' },
    },
    confirm: true,
    diffHash: updatePreview.diffHash,
  });
  assert.equal(updated.applied, true);
  assert.equal(updated.hotReload.effectiveImmediately, true);
  const afterStatus = await (await fetch(`${app.origin}/${app.slug}/api/status`)).json();
  const afterCanvas = await (await fetch(`${app.origin}/${app.slug}/api/canvas`)).json();
  const updatedSvc = afterStatus.services.find(s => s.id === 'mobile');
  assert.equal(updatedSvc.container?.label, 'Mock App Shell v3');
  assert.equal(updatedSvc.container?.clientType, 'android');
  assert.equal(updatedSvc.container?.version, '3.0.0');
  assert.notEqual(afterCanvas.etags?.profile, canvasData.etags?.profile, '再次更新后 etags.profile 应变化');
  assert.notEqual(
    afterCanvas.runtime.services.find(s => s.id === 'mobile')?.configHash,
    mobileBeforeHash,
    '容器参数变化后服务 configHash 应变化',
  );
});

test('[MCP] #32 无 canvas.json 时不误报校验错误，且 hotReload 如实反映项目是否已在服务注册', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-cfg-nocanvas-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bareProject = path.join(root, 'bare-app');
  const otherProject = path.join(root, 'other-app');
  const miyooHomeDir = path.join(root, 'miyoo-home');
  await mkdir(bareProject, { recursive: true });
  await mkdir(path.join(otherProject, 'canvas'), { recursive: true });
  await mkdir(miyooHomeDir, { recursive: true });

  // otherProject 有 canvas.json 并启动隔离服务，bareProject 尚未创建 canvas/canvas.json
  await writeFile(path.join(otherProject, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: 'Other App',
    groups: [],
    pages: [],
    scenes: [],
    links: [],
  }, null, 2) + '\n');

  const app = await startServer({
    project: otherProject,
    port: 0,
    miyooHome: miyooHomeDir,
  });
  t.after(() => app.close());

  const call = createCanvasTools({
    project: bareProject,
    server: app.origin,
    miyooHomeDir,
  });

  const preview = await call('miyoo_configure_service', {
    serviceId: 'web',
    origin: 'http://127.0.0.1:5178',
    label: 'Bare Web',
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.applied, false);
  assert.ok(preview.diffHash);

  const applied = await call('miyoo_configure_service', {
    serviceId: 'web',
    origin: 'http://127.0.0.1:5178',
    label: 'Bare Web',
    confirm: true,
    diffHash: preview.diffHash,
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.applied, true);
  assert.equal(applied.hotReload.serverRunning, true);
  assert.equal(applied.hotReload.projectRegistered, false);
  assert.equal(applied.hotReload.effectiveImmediately, false);

  const profileFile = path.join(profileDirFor(projectIdFor(bareProject), miyooHomeDir), 'profile.json');
  const saved = JSON.parse(await readFile(profileFile, 'utf8'));
  assert.equal(saved.services[0].id, 'web');
});

test('[鉴权] miyoo_configure_service：增/改/清 loginPath 与 loggedInCookie，拦截敏感 query、裸 JWT 与保留前缀并校验热生效', async t => {
  const f = await setupProjectFixture(t, {
    services: [{ id: 'web', origin: 'http://127.0.0.1:5173', label: 'Web', proxy: true }],
  });
  const app = await startServer({
    project: f.projectDir,
    profile: f.profileDir,
    port: 0,
    miyooHome: f.miyooHomeDir,
  });
  t.after(() => app.close());
  const call = createCanvasTools({
    project: f.projectDir,
    server: app.origin,
    profile: f.profileDir,
    miyooHomeDir: f.miyooHomeDir,
  });

  // 1) 拦截非法路径、敏感 query、保留前缀与裸 JWT / Token 值
  const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456';
  for (const badArgs of [
    { serviceId: 'web', loginPath: 'https://evil.example/login' },
    { serviceId: 'web', loginPath: '//evil.example/login' },
    { serviceId: 'web', loginPath: '/login?access_token=secret' },
    { serviceId: 'web', loginPath: '/login?%74oken=x' },
    { serviceId: 'web', loginPath: '/login?access%5Ftoken=x' },
    { serviceId: 'web', loginPath: '/cb#access_token=x' },
    { serviceId: 'web', loginPath: '/static/index.html#/login?auth=1' },
    { serviceId: 'web', loginPath: '/login?jsessionid=1' },
    { serviceId: 'web', loggedInCookie: '__Host-miyoo_sid' },
    { serviceId: 'web', loggedInCookie: 'miyoo_review_session' },
    { serviceId: 'web', loggedInCookie: fakeJwt },
    { serviceId: 'web', loggedInCookie: 'ghp_123456789012345678901234567890123456' },
  ]) {
    await assert.rejects(() => call('miyoo_configure_service', badArgs), JSON.stringify(badArgs));
  }
  // 合法含 password_login 路由名必须放行预览
  const safePreview = await call('miyoo_configure_service', {
    serviceId: 'web',
    loginPath: '/static/index.html#/password_login?from=canvas',
  });
  assert.equal(safePreview.ok, true);

  // 2) 新增 loginPath + loggedInCookie（preview -> confirm）
  const previewAdd = await call('miyoo_configure_service', {
    serviceId: 'web',
    loginPath: '/#/login',
    loggedInCookie: 'app_sid',
  });
  assert.equal(previewAdd.action, 'update');
  assert.deepEqual(previewAdd.diff.changedFields.sort(), ['loggedInCookie', 'loginPath']);
  const appliedAdd = await call('miyoo_configure_service', {
    serviceId: 'web',
    loginPath: '/#/login',
    loggedInCookie: 'app_sid',
    confirm: true,
    diffHash: previewAdd.diffHash,
  });
  assert.equal(appliedAdd.applied, true);
  assert.equal(appliedAdd.hotReload.effectiveImmediately, true);

  const statusAfterAdd = await (await fetch(`${app.origin}/${app.slug}/api/status`)).json();
  const svcAdd = statusAfterAdd.services.find(s => s.id === 'web');
  assert.equal(svcAdd.loginPath, '/#/login');
  assert.equal(svcAdd.hasLoggedInCookieCheck, true);
  assert.equal('loggedInCookie' in svcAdd, false);

  // 3) 清除 loginPath + loggedInCookie（传 null）
  const previewClear = await call('miyoo_configure_service', {
    serviceId: 'web',
    loginPath: null,
    loggedInCookie: null,
  });
  assert.equal(previewClear.action, 'update');
  assert.deepEqual(previewClear.diff.changedFields.sort(), ['loggedInCookie', 'loginPath']);
  const appliedClear = await call('miyoo_configure_service', {
    serviceId: 'web',
    loginPath: null,
    loggedInCookie: null,
    confirm: true,
    diffHash: previewClear.diffHash,
  });
  assert.equal(appliedClear.applied, true);
  assert.equal(appliedClear.hotReload.effectiveImmediately, true);
  const savedAfterClear = JSON.parse(await readFile(f.profileFile, 'utf8'));
  assert.equal('loginPath' in savedAfterClear.services[0], false);
  assert.equal('loggedInCookie' in savedAfterClear.services[0], false);
});

test('[鉴权] miyoo_init_project：透传并校验 loginPath/loggedInCookie，已有 profile 传 services 时给出警告', async t => {
  const { initProject } = await import('../src/init-project.mjs');
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-init-login-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'new-proj');
  const miyooHomeDir = path.join(root, 'miyoo-home');
  await mkdir(projectDir, { recursive: true });
  await mkdir(miyooHomeDir, { recursive: true });

  // 非法 query 与裸 JWT 须拦截
  await assert.rejects(() => initProject({
    workspaceRoot: root,
    serverOrigin: 'http://miyoo.localhost:47699',
    miyooHomeDir,
    args: {
      project: 'new-proj',
      startServer: false,
      services: [{ id: 'web', origin: 'http://127.0.0.1:5173', loginPath: '/login?token=abc' }],
    },
  }), /敏感/);
  await assert.rejects(() => initProject({
    workspaceRoot: root,
    serverOrigin: 'http://miyoo.localhost:47699',
    miyooHomeDir,
    args: {
      project: 'new-proj',
      startServer: false,
      services: [{ id: 'web', origin: 'http://127.0.0.1:5173', loggedInCookie: 'ghp_123456789012345678901234567890123456' }],
    },
  }), /凭证值/);

  // 合法创建并落盘 loginPath / loggedInCookie
  const created = await initProject({
    workspaceRoot: root,
    serverOrigin: 'http://miyoo.localhost:47699',
    miyooHomeDir,
    args: {
      project: 'new-proj',
      startServer: false,
      services: [{ id: 'web', origin: 'http://127.0.0.1:5173', loginPath: '/#/login', loggedInCookie: 'sid' }],
    },
  });
  assert.equal(created.ok, true);
  assert.equal(created.services[0].loginPath, '/#/login');
  assert.equal(created.services[0].loggedInCookie, 'sid');

  // 再次对已有 profile 传入 services 时，needsConfirmation 给出明确提示
  const rerun = await initProject({
    workspaceRoot: root,
    serverOrigin: 'http://miyoo.localhost:47699',
    miyooHomeDir,
    args: {
      project: 'new-proj',
      startServer: false,
      services: [{ id: 'web', origin: 'http://127.0.0.1:5179' }],
    },
  });
  assert.ok(
    rerun.needsConfirmation.some(msg => msg.includes('miyoo_configure_service')),
    '已有 profile.json 时传入 services 应提示改用 miyoo_configure_service',
  );
});

test('[鉴权] miyoo_configure_service：仅配 loggedInCookie 实时生效，且旧 configHash 触发假阳性拦截', async t => {
  const f = await setupProjectFixture(t, {
    services: [{ id: 'web', origin: 'http://127.0.0.1:5173', label: 'Web', proxy: true }],
  });
  const app = await startServer({
    project: f.projectDir,
    profile: f.profileDir,
    port: 0,
    miyooHome: f.miyooHomeDir,
  });
  t.after(() => app.close());
  const call = createCanvasTools({
    project: f.projectDir,
    server: app.origin,
    profile: f.profileDir,
    miyooHomeDir: f.miyooHomeDir,
  });

  const pCookie = await call('miyoo_configure_service', { serviceId: 'web', loggedInCookie: 'app_sid' });
  const aCookie = await call('miyoo_configure_service', {
    serviceId: 'web', loggedInCookie: 'app_sid', confirm: true, diffHash: pCookie.diffHash,
  });
  assert.equal(aCookie.applied, true);
  assert.equal(aCookie.hotReload.effectiveImmediately, true);

  // 模拟服务返回未刷新的旧 configHash：probeHotReloadStatus 必须返回 effectiveImmediately: false
  const staleServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/status') {
      res.end(JSON.stringify({ ok: true, slug: 'demo-app', projectId: f.projectId, projectDir: f.projectDir }));
      return;
    }
    res.end(JSON.stringify({
      ok: true,
      services: [{ id: 'web', proxy: true, label: 'Web', hasLoggedInCookieCheck: true, configHash: 'stalehash0000000' }],
    }));
  });
  await new Promise(resolve => staleServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => staleServer.close(resolve)));
  const staleOrigin = `http://127.0.0.1:${staleServer.address().port}`;
  const callStale = createCanvasTools({
    project: f.projectDir,
    server: staleOrigin,
    profile: f.profileDir,
    miyooHomeDir: f.miyooHomeDir,
  });
  const pLabel = await callStale('miyoo_configure_service', { serviceId: 'web', label: 'Web Updated' });
  const aLabel = await callStale('miyoo_configure_service', {
    serviceId: 'web', label: 'Web Updated', confirm: true, diffHash: pLabel.diffHash,
  });
  assert.equal(aLabel.applied, true);
  assert.equal(aLabel.hotReload.effectiveImmediately, false, 'configHash 未更新时不得误报热生效');
});
