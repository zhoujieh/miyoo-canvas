import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { loadProject } from '../src/domains/kernel/project.mjs';

test('[业务] loadProject：合并项目级 container 且本机 profile.json 优先覆盖（#181）', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'miyoo-project-container-'));
  t.after(() => rm(base, { recursive: true, force: true }));

  const projectDir = path.join(base, 'demo-proj');
  const descDir = path.join(projectDir, 'canvas');
  const profileDir = path.join(base, 'profile');
  await Promise.all([mkdir(descDir, { recursive: true }), mkdir(profileDir, { recursive: true })]);

  const canvas = {
    schema: SCHEMA_VERSION,
    services: [
      { id: 'app-web', container: { kind: 'app', label: '项目默认容器', match: 'explicit-app', defaults: { clientType: 'ios' } } },
      { id: 'override-web', container: { kind: 'app', label: '项目基线容器' } },
    ],
    scenes: [
      { id: 'ios-page', context: { host: 'app-ios' }, source: { kind: 'url', service: 'app-web', path: '/home' } },
      { id: 'missing-page', context: { host: 'app-android' }, source: { kind: 'url', service: 'plain-web', path: '/plain' } },
    ],
  };
  const profile = {
    schema: SCHEMA_VERSION,
    id: 'demo-proj',
    services: [
      { id: 'app-web', origin: 'http://127.0.0.1:4101' },
      { id: 'override-web', origin: 'http://127.0.0.1:4102', container: { kind: 'app', label: '本机覆盖容器' } },
      { id: 'plain-web', origin: 'http://127.0.0.1:4103' },
    ],
  };

  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify(canvas));
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify(profile));

  const loaded = await loadProject(projectDir, profileDir, null, '127.0.0.1:47631', [], 'demo');
  assert.equal(loaded.diagnostics.filter(item => item.level === 'error').length, 0);

  // app-web 继承项目级 container；override-web 以本机 profile.json 为准；plain-web 报漏配告警。
  const summaryServices = loaded.routing.summary.services;
  const appSvc = summaryServices.find(item => item.id === 'app-web');
  const overrideSvc = summaryServices.find(item => item.id === 'override-web');
  const plainSvc = summaryServices.find(item => item.id === 'plain-web');
  assert.equal(appSvc?.container?.label, '项目默认容器');
  assert.equal(appSvc?.container?.match, 'explicit-app');
  assert.equal(overrideSvc?.container?.label, '本机覆盖容器');
  assert.equal(plainSvc?.container, null);

  const missingWarnings = loaded.diagnostics.filter(item => item.code === 'SERVICE_CONTAINER_MISSING');
  assert.equal(missingWarnings.length, 1);
  assert.equal(missingWarnings[0].level, 'warning');
  assert.match(missingWarnings[0].message, /missing-page/);
  assert.match(missingWarnings[0].message, /plain-web/);
});

test('[业务] loadProject：App 容器模板引用缺省变量时在 diagnostics 输出 warning 提示（#227）', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'miyoo-project-container-vars-'));
  t.after(() => rm(base, { recursive: true, force: true }));

  const projectDir = path.join(base, 'demo-proj');
  const descDir = path.join(projectDir, 'canvas');
  const profileDir = path.join(base, 'profile');
  await Promise.all([mkdir(descDir, { recursive: true }), mkdir(profileDir, { recursive: true })]);

  const canvas = {
    schema: SCHEMA_VERSION,
    scenes: [
      { id: 'home', device: 'iphone-14', source: { kind: 'url', service: 'app-web', path: '/home' } },
    ],
  };
  const profile = {
    schema: SCHEMA_VERSION,
    id: 'demo-proj',
    services: [
      {
        id: 'app-web',
        origin: 'http://127.0.0.1:4101',
        container: {
          kind: 'app',
          query: { client_type: '${clientType}', version: '${version}' },
        },
      },
    ],
  };

  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify(canvas));
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify(profile));

  const loaded = await loadProject(projectDir, profileDir, null, '127.0.0.1:47631', [], 'demo');
  assert.equal(loaded.diagnostics.filter(item => item.level === 'error').length, 0);

  const varWarnings = loaded.diagnostics.filter(item => item.code === 'CONTAINER_TEMPLATE_VAR_MISSING');
  assert.equal(varWarnings.length, 1);
  assert.equal(varWarnings[0].level, 'warning');
  assert.equal(varWarnings[0].path, '/profile.json/services/0/container/defaults');
  assert.match(varWarnings[0].message, /\$\{version\}/);
  assert.match(varWarnings[0].message, /app-web/);
});
