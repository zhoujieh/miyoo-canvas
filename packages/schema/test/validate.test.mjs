import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { applyOverrides, effectiveEnum, mergeProfileServicesWithCanvas, SCHEMA_VERSION, validate, validateDocument } from '../src/index.mjs';

const header = { schema: 'miyoo/0' };
const profile = { ...header, id: 'sample-shop' };
const first = { id: 'scene-one', source: { kind: 'placeholder' } };
const canvas = { ...header, scenes: [first] };
const local = { origin: 'local' };
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const examples = fileURLToPath(new URL('../../server/test/fixtures/schema-v0/', import.meta.url));
function urlScene(source, fields = {}) {
  return { ...canvas, scenes: [{ ...first, ...fields, source: { kind: 'url', ...source } }] };
}
function check(issues, code, level, at) {
  assert.ok(issues.some(item => item.code === code && item.level === level &&
    (at === undefined || item.path === at)), JSON.stringify(issues));
}
function errors(issues) {
  return issues.filter(item => item.level === 'error');
}

const fixtures = {
  'bad-status': 'STRUCTURE_INVALID',
  'both-source-forms': 'SOURCE_BOTH_FORMS',
  dangling: 'REF_DANGLING',
  duplicate: 'ID_DUPLICATE',
  'duplicate-key': 'DUPLICATE_KEY',
  'endpoint-type': 'LINK_ENDPOINT_NOT_SCENE',
  'future-major': 'SCHEMA_MAJOR_UNSUPPORTED',
  'image-traversal': 'PATH_ESCAPES_BASE',
  'parent-type': 'PARENT_INVALID',
  'repo-profile': 'PROFILE_IN_REPO',
};

for (const [fixture, code] of Object.entries(fixtures)) {
  test('[业务] CLI 反例 ' + fixture + ' => ' + code, () => {
    const result = spawnSync(process.execPath, [cli, path.join(examples, 'invalid', fixture)], { encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(errors(JSON.parse(result.stdout)).map(item => item.code), [code]);
  });
}

test('[业务] CLI 校验中性样例，显式本机配置单独加载', () => {
  const portable = JSON.parse(execFileSync(process.execPath, [cli, examples], { encoding: 'utf8' }));
  check(portable, 'LOCAL_PROFILE_MISSING', 'info');
  check(portable, 'SOURCE_DIRECT_URL', 'warning');
  check(portable, 'ANNOTATION_SCENE_MISSING', 'warning');
  const trusted = JSON.parse(execFileSync(process.execPath, [cli, path.join(examples, 'canvas'),
    '--profile', path.join(examples, 'local')], { encoding: 'utf8' }));
  check(trusted, 'DIRECT_LOSES_LAX_COOKIES', 'warning');
  assert.ok(!trusted.some(item => ['LOCAL_PROFILE_MISSING', 'SERVICE_UNREGISTERED', 'PATH_MISSING'].includes(item.code)));
});

test('[业务] CLI 读取失败时输出诊断', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [cli, dir], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  check(JSON.parse(result.stdout), 'FILE_READ_ERROR', 'error', '/canvas.json');
});

test('[业务] CLI 不从描述目录的子目录加载本机配置', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nested = path.join(dir, 'nested');
  await mkdir(nested);
  await Promise.all([
    writeFile(path.join(dir, 'canvas.json'), JSON.stringify(canvas)),
    writeFile(path.join(nested, 'profile.json'), '无效内容'),
  ]);
  const result = spawnSync(process.execPath, [cli, dir, '--profile', nested], { encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(errors(JSON.parse(result.stdout)).map(item => item.code), ['PROFILE_IN_REPO']);
});

test('[业务] 重复键识别转义等价名、嵌套和数组，不混淆兄弟对象', async () => {
  const raw = String.raw`{"schema":"miyoo/0","x-a":[{"a/b":0,"\u0061/b":1},{"a/b":2}],"x-b":{"~a":1,"~a":2}}`;
  const result = await validate({ canvas: raw });
  assert.deepEqual(errors(result).map(item => [item.code, item.path]), [
    ['DUPLICATE_KEY', '/canvas.json/x-a/0/a~1b'],
    ['DUPLICATE_KEY', '/canvas.json/x-b/~0a'],
  ]);
  assert.deepEqual(validateDocument('canvas', '{"schema":"miyoo/0","x-a":[1,]}')[0].code, 'STRUCTURE_INVALID');
});

test('[业务] 未知字段和开放枚举产生 info 或 warning，保留原始值', async () => {
  const source = { kind: 'future-kind', other: 'future-data' };
  const data = { ...canvas, 'x-project': { arbitrary: true }, scenes: [{
    ...first, source, theme: 'other-theme', status: 'another-status', context: { 'x-context': 1, unknownChild: true },
  }] };
  const issues = await validate({ canvas: data });
  assert.deepEqual(errors(issues), []);
  check(issues, 'ENUM_UNKNOWN', 'warning', '/canvas.json/scenes/0/source/kind');
  check(issues, 'ENUM_UNKNOWN', 'warning', '/canvas.json/scenes/0/theme');
  check(issues, 'ENUM_UNKNOWN', 'warning', '/canvas.json/scenes/0/status');
  check(issues, 'UNKNOWN_FIELD', 'info', '/canvas.json/scenes/0/context/unknownChild');
  check(issues, 'UNKNOWN_FIELD', 'info', '/canvas.json/scenes/0/source/other');
  assert.ok(!issues.some(item => item.path.includes('/x-')));
  assert.equal(data.scenes[0].source.kind, 'future-kind');
  assert.equal(effectiveEnum('source.kind', 'future-kind'), 'placeholder');
  assert.equal(effectiveEnum('writes.mode', 'future-writes'), 'block');
});

test('[业务] 旧配置 services[].writes（mode/allow）兼容读取不报错', async () => {
  for (const writes of [
    { mode: 'block' },
    { mode: 'allow', allow: [{ method: 'POST', path: '/api/save', match: 'exact' }, { method: 'PUT', path: '/api', match: 'prefix' }] },
  ]) {
    const issues = await validate({
      profile: { ...profile, services: [{ id: 'sample-web', origin: 'http://127.0.0.1:5173', writes }] },
      canvas,
    }, local);
    assert.deepEqual(issues, [], JSON.stringify(writes));
  }
});

test('[鉴权] services[].shareCookies 仅接受布尔值', async () => {
  for (const shareCookies of [true, false]) {
    const issues = await validate({
      profile: { ...profile, services: [{ id: 'sample-web', origin: 'http://127.0.0.1:5173', shareCookies }] },
      canvas,
    }, local);
    assert.deepEqual(issues, [], JSON.stringify(shareCookies));
  }
  check(validateDocument('profile', {
    ...profile,
    services: [{ id: 'sample-web', origin: 'http://127.0.0.1:5173', shareCookies: 'no' }],
  }), 'STRUCTURE_INVALID', 'error', '/profile.json/services/0/shareCookies');
});

test('[业务] 宿主 ID 接受自定义字符串，只检查字段类型', async () => {
  for (const host of ['browser', 'app-android', 'app-ios', 'custom-host']) {
    const custom = { ...canvas, scenes: [{ ...first, context: { host } }] };
    assert.deepEqual(await validate({ canvas: custom, profile }, local), []);
  }
  check(validateDocument('canvas', { ...canvas, scenes: [{ ...first, context: { host: 42 } }] }),
    'STRUCTURE_INVALID', 'error', '/canvas.json/scenes/0/context/host');
});

test('[业务] profile 不可信时不参与解析或服务匹配', async () => {
  const project = { profile: '{"invalid JSON', overrides: '{"invalid}', canvas: urlScene({ service: 'sample-web', path: '/' }) };
  const issues = await validate(project);
  assert.deepEqual(errors(issues).map(item => item.code), ['PROFILE_IN_REPO', 'PROFILE_IN_REPO']);
  assert.ok(!issues.some(item => item.code === 'SERVICE_UNREGISTERED'));
  const portable = await validate({ canvas: project.canvas });
  assert.deepEqual(portable.map(item => item.code), ['LOCAL_PROFILE_MISSING']);
  const trusted = await validate({ profile, canvas: project.canvas }, local);
  check(trusted, 'SERVICE_UNREGISTERED', 'warning');
});

test('[业务] 纯来源、回环限制和所有 aliases 各自校验', async () => {
  const service = { id: 'sample-web', origin: 'http://127.0.0.1:5173' };
  const registered = services => ({ ...profile, services });
  for (const origin of ['http://127.0.0.1/', 'http://user@127.0.0.1', 'http://127.0.0.1:80', 'http://127.0.0.1/x', 'ws://localhost']) {
    check(await validate({ canvas, profile: registered([{ ...service, origin }]) }, local),
      'ORIGIN_NOT_PURE', 'error', '/profile.json/services/0/origin');
  }
  const alias = 'https://example.invalid';
  const prof = registered([{ ...service, aliases: [alias] }]);
  const data = { profile: prof, canvas: urlScene({ url: alias + '/checkout' }) };
  check(await validate(data, local), 'ORIGIN_NOT_LOOPBACK', 'error', '/profile.json/services/0/aliases/0');
  const permitted = await validate(data, { ...local, allowNonLoopback: true });
  assert.deepEqual(errors(permitted), []);
  check(permitted, 'SOURCE_URL_MATCHES_SERVICE', 'warning');
  check(await validate(data, { ...local, allowNonLoopback: 'false' }), 'ORIGIN_NOT_LOOPBACK', 'error');
  const lookalike = await validate({ profile: prof, canvas: urlScene({ url: 'https://example.invalid.evil.invalid/' }) },
    { ...local, allowNonLoopback: true });
  check(lookalike, 'SOURCE_DIRECT_URL', 'warning');
  assert.ok(!lookalike.some(item => item.code === 'SOURCE_URL_MATCHES_SERVICE'));
  const good = await validate({ canvas, profile: registered([{ ...service, aliases: ['http://localhost', 'http://[::1]'] }]) }, local);
  assert.deepEqual(good, []);
});

test('[业务] DNS 标签规则适用于项目、服务和服务引用', () => {
  for (const id of ['x','-web','web-','we--b','xn-preview','canvas','www','api','miyoo','a'.repeat(31),'we_b','web\n']) {
    check(validateDocument('profile', { ...profile, id }), 'STRUCTURE_INVALID', 'error', '/profile.json/id');
    check(validateDocument('profile', { ...profile, services: [{ id, origin: 'http://localhost' }] }),
      'STRUCTURE_INVALID', 'error', '/profile.json/services/0/id');
  }
  assert.deepEqual(validateDocument('profile', { ...profile, id: '12-shop' }), []);
  for (const invalid of ['//example.invalid/', '/\\example.invalid', '/has space', 'relative']) {
    check(validateDocument('canvas', urlScene({ service: 'sample-web', path: invalid })), 'STRUCTURE_INVALID', 'error');
  }
});

test('[业务] 内容引用、设备预设、布局悬空键与孤立标注独立校验', async () => {
  const data = { ...canvas, defaults: { device: 'future-phone' },
    scenes: [{ ...first, variantOf: first.id }, { id: 'scene-two', source: first.source, parent: 'missing-page' }],
    groups: [{ id: 'group-one', parent: 'group-two' }], pages: [{ id: 'page-one' }],
    links: [{ id: 'link-one', from: first.id, to: first.id }],
  };
  const layout = { ...header, nodes: { 'page-one': { x: 1, y: 2 }, 'link-one': { x: 3, y: 4 } }, view: { focus: 'missing-view' } };
  const annotations = { ...header, items: [{ id: 'note-one', scene: 'missing-scene', point: { x: 0, y: 1 }, text: '示例' }] };
  const issues = await validate({ canvas: data, layout, annotations, profile }, local);
  check(issues, 'VARIANT_SELF_REFERENCE', 'error', '/canvas.json/scenes/0/variantOf');
  check(issues, 'REF_DANGLING', 'error', '/canvas.json/scenes/1/parent');
  check(issues, 'PARENT_INVALID', 'error', '/canvas.json/groups/0/parent');
  check(issues, 'DEVICE_PRESET_UNKNOWN', 'warning', '/canvas.json/defaults/device');
  check(issues, 'LAYOUT_KEY_DANGLING', 'warning', '/layout.json/view/focus');
  check(issues, 'LAYOUT_KEY_DANGLING', 'warning', '/layout.json/nodes/link-one');
  assert.ok(!issues.some(item => item.path === '/layout.json/nodes/page-one'));
  check(issues, 'ANNOTATION_SCENE_MISSING', 'warning', '/annotations.json/items/0/scene');
});

test('[业务] Section 允许挂载在顶层场景下（parent + nav: false），拒绝非法嵌套', async () => {
  const validCanvas = {
    ...canvas,
    groups: [
      { id: 'sc-main', title: '主场景', kind: 'flow' },
      { id: 'sec-sub', title: '子分组', kind: 'section', nav: false, parent: 'sc-main' },
    ],
  };
  const validIssues = await validate({ canvas: validCanvas }, local);
  assert.deepEqual(errors(validIssues), []);
  assert.equal(validIssues.some(i => i.code === 'UNKNOWN_FIELD' && i.path.includes('/nav')), false);

  const invalidCanvas = {
    ...canvas,
    groups: [
      { id: 'sc-main', title: '主场景', kind: 'flow' },
      { id: 'sec-sub', title: '子分组', kind: 'section', parent: 'sc-main' },
      { id: 'sec-deep', title: '三层', kind: 'section', parent: 'sec-sub' },
      { id: 'sec-missing', title: '悬空', kind: 'section', parent: 'no-such' },
      { id: 'sec-self', title: '自引用', kind: 'section', parent: 'sec-self' },
    ],
  };
  const invalidIssues = await validate({ canvas: invalidCanvas }, local);
  check(invalidIssues, 'PARENT_INVALID', 'error', '/canvas.json/groups/2/parent');
  check(invalidIssues, 'PARENT_INVALID', 'error', '/canvas.json/groups/3/parent');
  check(invalidIssues, 'PARENT_INVALID', 'error', '/canvas.json/groups/4/parent');
});

test('[代理] 既有 data.mode 不再误报 MOCK_WITHOUT_BRIDGE，直连身份与模拟给出代理提示，代码根只提示', async () => {
  const service = { id: 'sample-web', origin: 'http://127.0.0.1:5173', proxy: false };
  const legacyIssues = await validate({
    profile: { ...profile, codeRoot: '../code', services: [service] },
    canvas: urlScene({ service: service.id, path: '/' }, { data: { mode: 'mock' } }),
  }, local);
  assert.ok(!legacyIssues.some(item => item.code === 'MOCK_WITHOUT_BRIDGE'), '收口 data.mode 后不得再误报 MOCK_WITHOUT_BRIDGE');
  check(legacyIssues, 'CODEROOT_RELATIVE_ESCAPE', 'warning');
  check(legacyIssues, 'DIRECT_LOSES_LAX_COOKIES', 'warning');
  assert.deepEqual(errors(legacyIssues), []);

  const scenarioIssues = await validate({
    profile: { ...profile, services: [service] },
    canvas: {
      ...urlScene({ service: service.id, path: '/' }, { data: { identity: 'vip', mock: 'empty-cart' } }),
      identities: [{ id: 'vip', name: 'VIP 会员' }],
    },
  }, local);
  check(scenarioIssues, 'IDENTITY_REQUIRES_PROXY', 'warning');
  check(scenarioIssues, 'MOCK_REQUIRES_PROXY', 'warning');
  assert.deepEqual(errors(scenarioIssues), []);
});

test('[业务] 仓库 canvas.json 严禁携带场景账号凭据，本机 profile.json 校验凭据头合法性', async () => {
  const leakedIdentity = await validate({
    canvas: {
      ...canvas,
      identities: [{ id: 'vip', name: 'VIP', cookie: 'sid=secret' }],
    },
  });
  check(leakedIdentity, 'CREDENTIAL_IN_REPO', 'error', '/canvas.json/identities/0/cookie');

  const leakedSceneData = await validate({
    canvas: {
      ...canvas,
      scenes: [{ ...first, data: { note: 'Authorization: Bearer supersecret123456' } }],
    },
  });
  check(leakedSceneData, 'CREDENTIAL_IN_REPO', 'error', '/canvas.json/scenes/0/data/note');

  const validLocal = await validate({
    profile: {
      ...profile,
      identities: {
        vip: {
          cookies: { sid: 'vip-123' },
          headers: { Authorization: 'Bearer local-only-token' },
          updatedAt: '2026-12-18T10:00:00Z',
        },
      },
    },
    canvas: {
      ...canvas,
      identities: [{ id: 'vip', name: 'VIP 会员' }],
      scenes: [{ ...first, data: { identity: 'vip', mock: 'empty-cart' } }],
    },
  }, local);
  assert.deepEqual(errors(validLocal), []);
  assert.ok(!validLocal.some(item => item.code === 'IDENTITY_UNREGISTERED'));

  const badHeader = await validate({
    profile: {
      ...profile,
      identities: {
        vip: {
          cookies: 'sid=bad\r\nInjected: 1',
          headers: { Host: 'evil.example', 'X-Bad': 'a\nb', 'Proxy-Authorization': 'Basic YWRtaW46c2VjcmV0' },
        },
      },
    },
    canvas,
  }, local);
  check(badHeader, 'HEADER_INVALID', 'error', '/profile.json/identities/vip/cookies');
  check(badHeader, 'HEADER_INVALID', 'error', '/profile.json/identities/vip/headers/Host');
  check(badHeader, 'HEADER_INVALID', 'error', '/profile.json/identities/vip/headers/X-Bad');
  check(badHeader, 'HEADER_INVALID', 'error', '/profile.json/identities/vip/headers/Proxy-Authorization');
});

test('[业务] P0-2: CREDENTIAL_IN_REPO 覆盖 x-*/驼峰键与 scenes[].notes，且不误杀 Basic account 等普通英文', async () => {
  const leakedVariants = await validate({
    canvas: {
      ...canvas,
      identities: [
        { id: 'vip', name: 'VIP', xApiKey: 'key-1', 'x-auth-token': 'tok-1' },
      ],
      scenes: [{
        ...first,
        notes: '调试时请用 Basic YWRtaW46c2VjcmV0 登录',
        data: {
          accessToken: 'at-1',
          refreshToken: 'rt-1',
          sessionId: 'sess-1',
          loginPwd: 'p123',
        },
      }],
    },
  });
  check(leakedVariants, 'CREDENTIAL_IN_REPO', 'error', '/canvas.json/identities/0/xApiKey');
  check(leakedVariants, 'CREDENTIAL_IN_REPO', 'error', '/canvas.json/identities/0/x-auth-token');
  check(leakedVariants, 'CREDENTIAL_IN_REPO', 'error', '/canvas.json/scenes/0/notes');
  check(leakedVariants, 'CREDENTIAL_IN_REPO', 'error', '/canvas.json/scenes/0/data/accessToken');
  check(leakedVariants, 'CREDENTIAL_IN_REPO', 'error', '/canvas.json/scenes/0/data/refreshToken');
  check(leakedVariants, 'CREDENTIAL_IN_REPO', 'error', '/canvas.json/scenes/0/data/sessionId');
  check(leakedVariants, 'CREDENTIAL_IN_REPO', 'error', '/canvas.json/scenes/0/data/loginPwd');

  const safeEnglish = await validate({
    canvas: {
      ...canvas,
      title: 'Basic account overview',
      identities: [
        { id: 'basic-user', name: 'Basic account', description: 'Use basic layout and Basic settings for onboarding' },
      ],
      scenes: [{
        ...first,
        title: 'Basic layout screen',
        notes: 'This is a basic layout for Basic account with Basic settings and Basic overview.',
        data: {
          identity: 'basic-user',
          note: 'Basic account default view',
        },
      }],
    },
  });
  assert.deepEqual(errors(safeEnglish), []);
});

test('[业务] 真实路径 hook 拒绝符号链接越界，缺失文件只警告', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-path-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const descDir = path.join(dir, 'desc');
  const codeRoot = path.join(dir, 'code');
  const outside = path.join(dir, 'outside.txt');
  await Promise.all([mkdir(descDir), mkdir(codeRoot), writeFile(outside, 'sample')]);
  await Promise.all([symlink(outside, path.join(descDir, 'image.svg')), symlink(outside, path.join(codeRoot, 'source.mjs')),
    symlink(dir, path.join(descDir, 'escape')), writeFile(path.join(descDir, 'ok.svg'), '<svg/>')]);
  const issues = await validate({
    profile: { ...profile, codeRoot },
    canvas: { ...canvas, scenes: [{ ...first, source: { kind: 'image', src: 'image.svg' },
      poster: 'foo/../ok.svg', code: [{ path: 'source.mjs' }, { path: 'new.mjs' }, { path: 'C:\\outside.mjs' }] },
    { ...first, id: 'scene-two', poster: 'escape/absent.svg' },
    { ...first, id: 'scene-three', poster: 'file:///tmp/example.png' }] },
  }, { ...local, descDir, profileDir: dir, realpath });
  check(issues, 'PATH_ESCAPES_BASE', 'error', '/canvas.json/scenes/0/source/src');
  check(issues, 'PATH_ESCAPES_BASE', 'error', '/canvas.json/scenes/0/code/0/path');
  check(issues, 'PATH_MISSING', 'warning', '/canvas.json/scenes/0/code/1/path');
  check(issues, 'PATH_ESCAPES_BASE', 'error', '/canvas.json/scenes/0/code/2/path');
  check(issues, 'PATH_ESCAPES_BASE', 'error', '/canvas.json/scenes/1/poster');
  check(issues, 'STRUCTURE_INVALID', 'error', '/canvas.json/scenes/2/poster');
  assert.ok(!issues.some(item => item.path === '/canvas.json/scenes/0/poster'));
  const failure = await validate({ canvas: { ...canvas, scenes: [{ ...first, poster: 'ok.svg' }] } },
    { descDir, realpath: async () => { throw Object.assign(new Error('blocked'), { code: 'EACCES' }); } });
  check(failure, 'PATH_CHECK_FAILED', 'error');
});

test('画板与自定义设备支持非负圆角（含 0），负数或超限拒绝', () => {
  assert.deepEqual(validateDocument('canvas', { ...canvas, scenes: [{ ...first, radius: 0 }] }), []);
  assert.deepEqual(validateDocument('canvas', { ...canvas, scenes: [{ ...first, device: { w: 375, h: 667, radius: 0 } }] }), []);
  assert.deepEqual(validateDocument('canvas', { ...canvas, defaults: { device: 'phone', radius: 12 } }), []);
  check(validateDocument('canvas', { ...canvas, scenes: [{ ...first, radius: -1 }] }), 'STRUCTURE_INVALID', 'error', '/canvas.json/scenes/0/radius');
  check(validateDocument('canvas', { ...canvas, scenes: [{ ...first, device: { w: 375, h: 667, radius: -2 } }] }), 'STRUCTURE_INVALID', 'error', '/canvas.json/scenes/0/device/radius');
});

test('[业务] 覆盖层整体替换 source 和 device，按顶层键合并 context', async () => {
  const override = { ...header, scenes: {
    [first.id]: { source: { kind: 'url', service: 'sample-web', path: '/path?q=one#/state' },
      status: 'ready', theme: 'dark', device: { w: 360, h: 640 },
      context: { host: 'custom-host', safeArea: { top: 20 }, 'x-preview': true },
      id: 'different-id', parent: 'different-parent', links: [] },
    'missing-scene': { status: 'ready' },
  } };
  const links = [{ id: 'link-one', from: first.id, to: first.id }];
  const data = { ...canvas, links, scenes: [{ ...first, source: { kind: 'placeholder', reason: '等待' },
    title: '原场景', device: 'phone', context: { host: 'browser', safeArea: { top: 16, bottom: 8 }, clientType: 'mobile' } }] };
  const result = applyOverrides(data, override);
  assert.deepEqual(result.scenes, [{ id: first.id, title: '原场景', source: override.scenes[first.id].source,
    status: 'ready', theme: 'dark', device: { w: 360, h: 640 },
    context: { host: 'custom-host', safeArea: { top: 20 }, clientType: 'mobile', 'x-preview': true } }]);
  assert.equal(result.links, links);
  assert.equal(data.scenes[0].source.kind, 'placeholder');
  assert.equal(data.scenes[0].context.host, 'browser');
  assert.equal(override.scenes[first.id].context.clientType, undefined);
  const issues = await validate({ canvas: data, profile, overrides: JSON.stringify(override) }, local);
  for (const key of ['id', 'parent', 'links']) {
    check(issues, 'OVERRIDE_KEY_NOT_ALLOWED', 'error', '/overrides.json/scenes/scene-one/' + key);
  }
  assert.ok(!issues.some(item => item.code === 'ENUM_UNKNOWN'));
  check(issues, 'OVERRIDE_SCENE_MISSING', 'warning', '/overrides.json/scenes/missing-scene');
  check(issues, 'SERVICE_UNREGISTERED', 'warning', '/overrides.json/scenes/scene-one/source/service');
});

test('[业务] 覆盖层设备和上下文沿用场景的结构与预设校验', async () => {
  const forScene = change => ({ ...header, scenes: { [first.id]: change } });
  check(validateDocument('overrides', forScene({ device: { w: 360 } })), 'STRUCTURE_INVALID', 'error');
  check(validateDocument('overrides', forScene({ context: { host: 42 } })), 'STRUCTURE_INVALID', 'error');
  const issues = await validate({ canvas, profile, overrides: forScene({
    device: 'missing-preset', context: { host: 'my-app', unknownKey: true, 'x-preset': true },
  }) }, local);
  check(issues, 'DEVICE_PRESET_UNKNOWN', 'warning', '/overrides.json/scenes/scene-one/device');
  assert.deepEqual(issues.filter(item => item.code === 'UNKNOWN_FIELD').map(item => item.path),
    ['/overrides.json/scenes/scene-one/context/unknownKey']);
});

test('[业务] 标注 ID 在本文件内唯一，允许与场景 ID 同名', async () => {
  const note = { id: first.id, scene: first.id, point: { x: 0, y: 1 }, text: ' 正常 ' };
  for (const [items, paths] of [
    [[note, { ...note, id: 'another-note' }], []],
    [[note, { ...note }], ['/annotations.json/items/1/id']],
  ]) {
    const issues = await validate({ canvas, annotations: { ...header, items } });
    assert.deepEqual(errors(issues).map(({ path, code }) => [path, code]), paths.map(path => [path, 'ID_DUPLICATE']));
  }
});

test('[业务] 历史标注空文本只报 warning，非空文本可含首尾空白', async () => {
  const items = ['', ' \t\n', ' 有内容 '].map((text, i) => ({
    id: 'note-' + i, scene: first.id, point: { x: 0, y: 1 }, text,
  }));
  const issues = await validate({ canvas, annotations: { ...header, items } });
  assert.deepEqual(errors(issues), []);
  assert.deepEqual(issues.filter(item => item.code === 'ANNOTATION_TEXT_EMPTY').map(({ level, path }) => [level, path]), [
    ['warning', '/annotations.json/items/0/text'], ['warning', '/annotations.json/items/1/text'],
  ]);
});

test('[业务] 连线 anchor.side 支持四向开放枚举并向后兼容', async () => {
  for (const side of ['top', 'right', 'bottom', 'left', undefined]) {
    const anchor = side ? { selector: '#next', side } : { selector: '#next' };
    const issues = await validate({ canvas: { ...canvas, links: [{ id: 'link-1', from: first.id, to: first.id, anchor }] } });
    assert.deepEqual(issues.filter(item => item.path.includes('/anchor')), []);
  }
  const unknown = await validate({ canvas: { ...canvas, links: [{ id: 'link-1', from: first.id, to: first.id, anchor: { side: 'diagonal' } }] } });
  assert.deepEqual(errors(unknown), []);
  check(unknown, 'ENUM_UNKNOWN', 'warning', '/canvas.json/links/0/anchor/side');
  assert.equal(effectiveEnum('link.anchor.side', 'diagonal'), undefined);
  check(validateDocument('canvas', { ...canvas, links: [{ id: 'link-1', from: first.id, to: first.id, anchor: { side: 123 } }] }),
    'STRUCTURE_INVALID', 'error', '/canvas.json/links/0/anchor/side');
});

test('[业务] P24a 新增设备预设、context.orientation/statusBarColor 与 safeAreaRewrite 校验', async () => {
  const newDevices = [
    'iphone-se', 'iphone-13-mini', 'iphone-14', 'iphone-15-pro', 'iphone-15-pro-max',
    'iphone-16-pro', 'iphone-16-pro-max', 'pixel-8', 'galaxy-s24', 'ipad-mini', 'ipad-air-11', 'ipad-pro-13',
  ];
  for (const device of newDevices) {
    const issues = await validate({
      profile: { ...profile, services: [{ id: 'sample-web', origin: 'http://127.0.0.1:5173', safeAreaRewrite: true }] },
      canvas: {
        ...canvas,
        scenes: [{
          ...first, device,
          context: { host: 'browser', orientation: 'landscape', statusBarColor: '#1a2B3c' },
        }],
      },
    }, local);
    assert.deepEqual(issues, [], device);
  }
  const shortHex = validateDocument('canvas', {
    ...canvas,
    scenes: [{ ...first, device: 'iphone-16-pro', context: { orientation: 'portrait', statusBarColor: '#fff' } }],
  });
  assert.deepEqual(shortHex, []);

  const badEnum = await validate({
    canvas: { ...canvas, scenes: [{ ...first, context: { orientation: 'sideways' } }] },
  });
  check(badEnum, 'ENUM_UNKNOWN', 'warning', '/canvas.json/scenes/0/context/orientation');

  for (const badColor of ['red', '#12', '#12345', 'rgb(0,0,0)', 123]) {
    const bad = validateDocument('canvas', {
      ...canvas,
      scenes: [{ ...first, context: { statusBarColor: badColor } }],
    });
    check(bad, 'STRUCTURE_INVALID', 'error', '/canvas.json/scenes/0/context/statusBarColor');
  }

  check(validateDocument('profile', {
    ...profile,
    services: [{ id: 'sample-web', origin: 'http://127.0.0.1:5173', safeAreaRewrite: 'yes' }],
  }), 'STRUCTURE_INVALID', 'error', '/profile.json/services/0/safeAreaRewrite');
});

test('[业务] P24b context.navigation 与 tabBar（path/icon/id/active）及 overrides 校验', async () => {
  const validTabBar = {
    active: 'home',
    items: [
      { id: 'home', label: '首页', icon: 'LayoutGrid', path: '/home?tab=1#top' },
      { id: 'shop', label: '商城', icon: 'ShoppingBag', path: '/shop' },
      { id: 'me', label: '我的', icon: 'User' },
    ],
  };
  assert.deepEqual(await validate({
    profile,
    canvas: {
      ...canvas,
      scenes: [{
        ...first, device: 'iphone-15-pro',
        context: { host: 'app-ios', navigation: 'stack', tabBar: validTabBar },
      }],
    },
  }, local), []);

  // 数量限制 2..5
  for (const items of [[{ id: 'a', label: 'A', icon: 'User' }], Array.from({ length: 6 }, (_, i) => ({ id: 't' + i, label: 'T' + i, icon: 'User' }))]) {
    check(validateDocument('canvas', {
      ...canvas,
      scenes: [{ ...first, context: { tabBar: { items } } }],
    }), 'STRUCTURE_INVALID', 'error', '/canvas.json/scenes/0/context/tabBar/items');
  }

  // path 越界、未知 icon、重复 id、未知 active、未知 navigation 均给 warning（非 error）
  const warned = await validate({
    profile,
    canvas: {
      ...canvas,
      scenes: [{
        ...first,
        context: {
          host: 'app-android',
          navigation: 'custom-nav',
          tabBar: {
            active: 'missing',
            items: [
              { id: 'dup', label: 'A', icon: 'LayoutGrid', path: 'https://evil.example/p' },
              { id: 'dup', label: 'B', icon: 'NotAnIcon', path: 'relative/path' },
              { id: 'user', label: 'C', icon: 'User', path: '//user:pass@evil.example/c' },
            ],
          },
        },
      }],
    },
  }, local);
  assert.deepEqual(errors(warned), []);
  check(warned, 'ENUM_UNKNOWN', 'warning', '/canvas.json/scenes/0/context/navigation');
  check(warned, 'TAB_ITEM_PATH_INVALID', 'warning', '/canvas.json/scenes/0/context/tabBar/items/0/path');
  check(warned, 'TAB_ITEM_PATH_INVALID', 'warning', '/canvas.json/scenes/0/context/tabBar/items/1/path');
  check(warned, 'TAB_ITEM_PATH_INVALID', 'warning', '/canvas.json/scenes/0/context/tabBar/items/2/path');
  check(warned, 'TAB_ID_DUPLICATE', 'warning', '/canvas.json/scenes/0/context/tabBar/items/1/id');
  check(warned, 'TAB_ICON_UNKNOWN', 'warning', '/canvas.json/scenes/0/context/tabBar/items/1/icon');
  check(warned, 'TAB_ACTIVE_UNKNOWN', 'warning', '/canvas.json/scenes/0/context/tabBar/active');

  // overrides.scenes[].context 也复用同一套校验
  const overrideWarned = await validate({
    profile,
    canvas,
    overrides: {
      schema: 'miyoo/0',
      scenes: {
        [first.id]: {
          context: {
            host: 'app-ios',
            tabBar: {
              active: 'missing',
              items: [
                { id: 'a', label: 'A', icon: 'BadIcon', path: 'http://example.com' },
                { id: 'b', label: 'B', icon: 'User', path: '/b' },
              ],
            },
          },
        },
      },
    },
  }, local);
  assert.deepEqual(errors(overrideWarned), []);
  check(overrideWarned, 'TAB_ICON_UNKNOWN', 'warning', '/overrides.json/scenes/scene-one/context/tabBar/items/0/icon');
  check(overrideWarned, 'TAB_ITEM_PATH_INVALID', 'warning', '/overrides.json/scenes/scene-one/context/tabBar/items/0/path');
  check(overrideWarned, 'TAB_ACTIVE_UNKNOWN', 'warning', '/overrides.json/scenes/scene-one/context/tabBar/active');
});

test('[业务] canvas.defaults.orientation 支持横竖屏合法值并警告未知枚举', async () => {
  for (const orientation of ['portrait', 'landscape']) {
    const valid = await validate({
      profile,
      canvas: { ...canvas, defaults: { device: 'iphone-14', orientation } },
    }, local);
    assert.deepEqual(valid, []);
  }
  const warned = await validate({
    profile,
    canvas: { ...canvas, defaults: { device: 'iphone-14', orientation: 'diagonal' } },
  }, local);
  assert.deepEqual(errors(warned), []);
  check(warned, 'ENUM_UNKNOWN', 'warning', '/canvas.json/defaults/orientation');

  check(validateDocument('canvas', { ...canvas, defaults: { orientation: 123 } }),
    'STRUCTURE_INVALID', 'error', '/canvas.json/defaults/orientation');
});

test('[业务] canvas.groups[].defaults 支持场景级默认设备/方向/主题校验', async () => {
  const valid = await validate({
    profile,
    canvas: {
      ...canvas,
      groups: [{ id: 'g-1', title: '订单', kind: 'flow', defaults: { device: 'tablet', orientation: 'landscape', theme: 'dark' } }],
    },
  }, local);
  assert.deepEqual(valid, []);

  const warned = await validate({
    profile,
    canvas: {
      ...canvas,
      groups: [{ id: 'g-1', title: '订单', kind: 'flow', defaults: { device: 'future-pad', orientation: 'diagonal' } }],
    },
  }, local);
  assert.deepEqual(errors(warned), []);
  check(warned, 'DEVICE_PRESET_UNKNOWN', 'warning', '/canvas.json/groups/0/defaults/device');
  check(warned, 'ENUM_UNKNOWN', 'warning', '/canvas.json/groups/0/defaults/orientation');

  check(validateDocument('canvas', {
    ...canvas,
    groups: [{ id: 'g-1', defaults: { radius: -5 } }],
  }), 'STRUCTURE_INVALID', 'error', '/canvas.json/groups/0/defaults/radius');
});

test('[鉴权] canvas.groups[].navIcon 校验精选 Lucide 白名单与历史键，未知值给 warning', async () => {
  const valid = await validate({
    profile,
    canvas: {
      ...canvas,
      groups: [
        { id: 'g-1', title: '购物', kind: 'flow', navIcon: 'ShoppingCart' },
        { id: 'g-2', title: '导航', kind: 'flow', navIcon: 'icon-daohang' },
      ],
    },
  }, local);
  assert.deepEqual(valid, []);

  const warned = await validate({
    profile,
    canvas: {
      ...canvas,
      groups: [{ id: 'g-1', title: '未知', kind: 'flow', navIcon: 'UnknownGlyphName' }],
    },
  }, local);
  assert.deepEqual(errors(warned), []);
  check(warned, 'ENUM_UNKNOWN', 'warning', '/canvas.json/groups/0/navIcon');
});

test('[业务] canvas.groups[].category 校验非空无首尾空白字符串且禁止用于 Section（#160）', async () => {
  const valid = await validate({
    profile,
    canvas: {
      ...canvas,
      groups: [{ id: 'g-1', title: '购物', kind: 'free', category: '核心流程' }],
    },
  }, local);
  assert.deepEqual(valid, []);

  for (const bad of ['', '   ', ' 带空格 ', 'a'.repeat(65)]) {
    const res = await validate({
      profile,
      canvas: { ...canvas, groups: [{ id: 'g-1', title: '购物', kind: 'free', category: bad }] },
    }, local);
    check(res, 'STRUCTURE_INVALID', 'error', '/canvas.json/groups/0/category');
  }
  const onSection = await validate({
    profile,
    canvas: {
      ...canvas,
      groups: [{ id: 'sec-1', title: '子区块', kind: 'section', nav: false, category: '核心流程' }],
    },
  }, local);
  check(onSection, 'STRUCTURE_INVALID', 'error', '/canvas.json/groups/0/category');
});

test('[业务] container.bridge methods 与 legacy.calls 的静态 url 校验', async () => {
  const makeProfile = (methodSpec, legacySpec) => ({
    ...profile,
    services: [{
      id: 'app-web',
      origin: 'http://127.0.0.1:5173',
      container: {
        kind: 'app',
        bridge: {
          global: 'WebViewJavascriptBridge',
          handlers: {
            nav: {
              methodPath: 'method',
              methods: {
                open: { action: 'openPage', ...methodSpec },
              },
            },
          },
          legacy: {
            webkitHandler: 'nativeBridge',
            calls: {
              openLogin: { action: 'openPage', ...legacySpec },
            },
          },
        },
      },
    }],
  });

  for (const validUrl of ['/login', '/login?next=/home#top', 'http://127.0.0.1:5173/login', 'https://example.com/login']) {
    const issues = await validate({
      profile: makeProfile({ urlPath: 'url', url: validUrl }, { url: validUrl }),
      canvas,
    }, local);
    assert.deepEqual(issues, [], validUrl);
  }

  const invalidCases = [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    '//evil.com/login',
    '/login space',
    '/login\n',
    '/\\evil',
    'https://user:pass@example.com/login',
    'login',
    '',
    '/' + 'a'.repeat(2048),
    123,
  ];
  for (const badUrl of invalidCases) {
    const issues = await validate({
      profile: makeProfile({ url: badUrl }, { url: badUrl }),
      canvas,
    }, local);
    check(issues, 'STRUCTURE_INVALID', 'error', '/profile.json/services/0/container/bridge/handlers/nav/methods/open/url');
    check(issues, 'STRUCTURE_INVALID', 'error', '/profile.json/services/0/container/bridge/legacy/calls/openLogin/url');
  }
});

test('[隔离] 跨站外部 source.url 与 app-* 宿主上下文输出 Cookie 隔离与无桥诊断告警', async () => {
  const externalIssues = await validate({
    profile,
    canvas: urlScene({ url: 'https://example.invalid/checkout' }, { context: { host: 'app-ios' } }),
  }, local);
  assert.deepEqual(errors(externalIssues), []);
  check(externalIssues, 'SOURCE_DIRECT_URL', 'warning', '/canvas.json/scenes/0/source/url');
  check(externalIssues, 'DIRECT_LOSES_LAX_COOKIES', 'warning', '/canvas.json/scenes/0/source/url');
  check(externalIssues, 'APP_HOST_WITHOUT_BRIDGE', 'warning', '/canvas.json/scenes/0/context/host');

  const loopbackIssues = await validate({
    profile,
    canvas: urlScene({ url: 'http://127.0.0.1:5173/checkout' }, { context: { host: 'app-android' } }),
  }, local);
  assert.deepEqual(errors(loopbackIssues), []);
  check(loopbackIssues, 'SOURCE_DIRECT_URL', 'warning', '/canvas.json/scenes/0/source/url');
  assert.ok(!loopbackIssues.some(item => item.code === 'DIRECT_LOSES_LAX_COOKIES'), JSON.stringify(loopbackIssues));
  check(loopbackIssues, 'APP_HOST_WITHOUT_BRIDGE', 'warning', '/canvas.json/scenes/0/context/host');

  const proxiedIssues = await validate({
    profile: { ...profile, services: [{ id: 'sample-web', origin: 'http://127.0.0.1:5173', container: { kind: 'app' } }] },
    canvas: urlScene({ service: 'sample-web', path: '/checkout' }, { context: { host: 'app-ios' } }),
  }, local);
  assert.deepEqual(proxiedIssues, []);

  const unbridgedOverride = await validate({
    profile: { ...profile, services: [{ id: 'sample-web', origin: 'http://127.0.0.1:5173' }] },
    canvas: urlScene({ service: 'sample-web', path: '/checkout' }),
    overrides: {
      ...header,
      scenes: {
        [first.id]: {
          source: { kind: 'url', url: 'https://example.invalid/override' },
          context: { host: 'app-ios' },
        },
      },
    },
  }, local);
  check(unbridgedOverride, 'APP_HOST_WITHOUT_BRIDGE', 'warning', '/overrides.json/scenes/scene-one/context/host');
  check(unbridgedOverride, 'DIRECT_LOSES_LAX_COOKIES', 'warning', '/overrides.json/scenes/scene-one/source/url');
});

test('[业务] 连线 labelPosition 支持 0..1 区间数值并拦截越界值', () => {
  const withPos = {
    ...canvas,
    scenes: [first, { ...first, id: 'scene-two' }],
    links: [{ id: 'link-pos', from: 'scene-one', to: 'scene-two', label: '前往', labelPosition: 0.35 }],
  };
  assert.deepEqual(validateDocument('canvas', withPos), []);
  check(
    validateDocument('canvas', { ...withPos, links: [{ ...withPos.links[0], labelPosition: -0.1 }] }),
    'STRUCTURE_INVALID', 'error', '/canvas.json/links/0/labelPosition',
  );
  check(
    validateDocument('canvas', { ...withPos, links: [{ ...withPos.links[0], labelPosition: 1.2 }] }),
    'STRUCTURE_INVALID', 'error', '/canvas.json/links/0/labelPosition',
  );
});

test('[鉴权] canvas.json identities[] 严检白名单（仅允许 id/name/description/isDefault），额外字段直接报错', async () => {
  const valid = await validate({
    canvas: {
      ...canvas,
      identities: [
        { id: 'vip', name: 'VIP 会员', description: '预配测试号', isDefault: true },
      ],
    },
  });
  assert.deepEqual(errors(valid), []);

  const extraFields = await validate({
    canvas: {
      ...canvas,
      identities: [
        { id: 'vip', name: 'VIP', note: 'internal-note', updatedAt: '2026-12-19T00:00:00Z', 'x-extra': 'raw' },
      ],
    },
  });
  check(extraFields, 'IDENTITY_FIELD_NOT_ALLOWED', 'error', '/canvas.json/identities/0/note');
  check(extraFields, 'IDENTITY_FIELD_NOT_ALLOWED', 'error', '/canvas.json/identities/0/updatedAt');
  check(extraFields, 'IDENTITY_FIELD_NOT_ALLOWED', 'error', '/canvas.json/identities/0/x-extra');

  const credFields = await validate({
    canvas: {
      ...canvas,
      identities: [
        { id: 'vip', name: 'VIP', cookies: { sid: 's1' }, headers: { Authorization: 'Bearer tok123456' } },
      ],
    },
  });
  check(credFields, 'CREDENTIAL_IN_REPO', 'error', '/canvas.json/identities/0/cookies');
  check(credFields, 'CREDENTIAL_IN_REPO', 'error', '/canvas.json/identities/0/headers');
});

test('[业务] validate：画板声明 App 上下文但服务缺 container → 输出 SERVICE_CONTAINER_MISSING 告警（#181）', async () => {
  const baseProfile = {
    schema: SCHEMA_VERSION,
    id: 'sample-shop',
    services: [{ id: 'web-app', origin: 'http://127.0.0.1:3000' }],
  };
  const missingCanvas = {
    schema: SCHEMA_VERSION,
    scenes: [
      { id: 'ios-home', context: { host: 'app-ios' }, source: { kind: 'url', service: 'web-app', path: '/a' } },
      { id: 'android-home', context: { host: 'app-android' }, source: { kind: 'url', service: 'web-app', path: '/b' } },
      { id: 'ver-only', context: { clientType: 'ios', version: '7.1.0' }, source: { kind: 'url', service: 'web-app', path: '/c' } },
      { id: 'plain-web', source: { kind: 'url', service: 'web-app', path: '/d' } },
    ],
  };
  const missingIssues = await validate({ canvas: missingCanvas, profile: baseProfile }, local);
  assert.deepEqual(errors(missingIssues), []);
  check(missingIssues, 'SERVICE_CONTAINER_MISSING', 'warning', '/canvas.json/scenes/0/context');
  check(missingIssues, 'SERVICE_CONTAINER_MISSING', 'warning', '/canvas.json/scenes/1/context');
  check(missingIssues, 'SERVICE_CONTAINER_MISSING', 'warning', '/canvas.json/scenes/2/context');
  assert.equal(missingIssues.filter(item => item.code === 'SERVICE_CONTAINER_MISSING').length, 3);
  assert.match(missingIssues.find(item => item.path === '/canvas.json/scenes/0/context').message, /ios-home.*web-app|web-app.*ios-home/);

  const withProjectContainer = {
    ...missingCanvas,
    services: [{
      id: 'web-app',
      container: { kind: 'app', match: 'explicit-app', defaults: { clientType: 'ios', version: '7.1.0' } },
    }],
  };
  const resolvedIssues = await validate({ canvas: withProjectContainer, profile: baseProfile }, local);
  assert.deepEqual(errors(resolvedIssues), []);
  assert.equal(resolvedIssues.filter(item => item.code === 'SERVICE_CONTAINER_MISSING').length, 0);
});

test('[鉴权] validate：canvas.services 仅允许无凭证容器字段并拒绝 origin/敏感字段（#181）', async () => {
  const withOrigin = await validate({
    canvas: {
      schema: SCHEMA_VERSION,
      services: [{ id: 'web-app', origin: 'http://127.0.0.1:3000', container: { kind: 'app' } }],
      scenes: [first],
    },
  });
  check(withOrigin, 'STRUCTURE_INVALID', 'error', '/canvas.json/services/0');

  const withHeaders = await validate({
    canvas: {
      schema: SCHEMA_VERSION,
      services: [{ id: 'web-app', container: { kind: 'app', headers: { Authorization: 'Bearer abc123456' } } }],
      scenes: [first],
    },
  });
  check(withHeaders, 'STRUCTURE_INVALID', 'error', '/canvas.json/services/0/container');

  const withTokenStorage = await validate({
    canvas: {
      schema: SCHEMA_VERSION,
      services: [{ id: 'web-app', container: { kind: 'app', storage: { authToken: 'secret-value' } } }],
      scenes: [first],
    },
  });
  check(withTokenStorage, 'CREDENTIAL_IN_REPO', 'error', '/canvas.json/services/0/container/storage/authToken');

  // 原型污染键与 URL 敏感查询参数硬拦截（P1-3）。
  const withProtoGlobal = await validate({
    canvas: {
      schema: SCHEMA_VERSION,
      services: [{ id: 'web-app', container: { kind: 'app', bridge: { global: '__proto__' } } }],
      scenes: [first],
    },
  });
  assert.ok(errors(withProtoGlobal).length > 0);

  const withProtoKey = await validate({
    canvas: JSON.parse(JSON.stringify({
      schema: SCHEMA_VERSION,
      services: [{ id: 'web-app', container: { kind: 'app', query: JSON.parse('{"__proto__":"1"}') } }],
      scenes: [first],
    })),
  });
  assert.ok(errors(withProtoKey).length > 0);

  const withUrlToken = await validate({
    canvas: {
      schema: SCHEMA_VERSION,
      services: [{
        id: 'web-app',
        container: {
          kind: 'app',
          bridge: { global: 'MyBridge', legacy: { calls: { open: { action: 'openPage', url: '/detail?access_token=abc123' } } } },
        },
      }],
      scenes: [first],
    },
  });
  check(withUrlToken, 'CREDENTIAL_IN_REPO', 'error', '/canvas.json/services/0/container/bridge/legacy/calls/open/url');

  // overrides 覆盖为 app-* 上下文且服务缺 container 时同样触发 SERVICE_CONTAINER_MISSING（P2-2）。
  const overrideMissing = await validate({
    profile: { schema: SCHEMA_VERSION, id: 'sample-shop', services: [{ id: 'web-app', origin: 'http://127.0.0.1:3000' }] },
    canvas: { schema: SCHEMA_VERSION, scenes: [{ id: 'plain-one', source: { kind: 'url', service: 'web-app', path: '/p' } }] },
    overrides: { schema: SCHEMA_VERSION, scenes: { 'plain-one': { context: { host: 'app-ios' } } } },
  }, local);
  check(overrideMissing, 'SERVICE_CONTAINER_MISSING', 'warning', '/overrides.json/scenes/plain-one/context');

  const merged = mergeProfileServicesWithCanvas(
    {
      schema: SCHEMA_VERSION,
      id: 'sample-shop',
      services: [
        { id: 'web-a', origin: 'http://127.0.0.1:3001' },
        { id: 'web-b', origin: 'http://127.0.0.1:3002', container: { kind: 'app', label: 'local-override' } },
      ],
    },
    {
      schema: SCHEMA_VERSION,
      services: [
        { id: 'web-a', container: { kind: 'app', label: 'project-default', match: 'explicit-app' } },
        { id: 'web-b', container: { kind: 'app', label: 'project-base' } },
      ],
    },
  );
  assert.equal(merged.services[0].container.label, 'project-default');
  assert.equal(merged.services[0].container.match, 'explicit-app');
  assert.equal(merged.services[1].container.label, 'local-override');
});
