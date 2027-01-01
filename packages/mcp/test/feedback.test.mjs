import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { start as startServer } from '../../server/src/server.mjs';
import { profileDirFor, projectIdFor } from '../../server/src/domains/kernel/project-location.mjs';
import { createCanvasTools } from '../src/server.mjs';
import { FEEDBACK_NEW_ISSUE_BASE, FEEDBACK_REPO, redactSensitiveText } from '../src/tools/feedback.mjs';

test('[鉴权] #36 严格脱敏：彻底移除 Cookie、Authorization、Token、JWT、账密、本机绝对路径、内网域名与私有载荷', () => {
  const macPath = '/' + 'Users' + '/alice/work/demo-project/src/app.tsx';
  const macSpaceRoutePath = '/' + 'Users' + '/alice/My Projects/next-app/src/app/(auth)/[id]/page.tsx';
  const linuxPath = '/' + 'home' + '/bob/repos/service/index.js';
  const linuxSpaceRoutePath = '/' + 'home' + '/bob/Client Work/portal/(marketing)/[...slug]/index.ts';
  const winPath = 'C:\\' + 'Users' + '\\charlie\\AppData\\Local\\miyoo\\config.json';
  const winSpaceRoutePath = 'C:\\' + 'Users' + '\\charlie\\My Projects\\app\\(group)\\[id]\\settings.json';
  const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyMTIzIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const fakeGhToken = 'ghp_' + 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4';
  const fakeSkToken = 'sk-' + 'proj1234567890abcdefghijklmno';
  const largePayload = '{"records":[' + '"item_secret_value",'.repeat(18) + '"end"]}';
  const nestedJson = JSON.stringify({
    meta: { requestId: 'req-1' },
    headers: {
      'X-API-Key': 'x_api_secret_111',
      'set-cookie': ['sid=arr_cookie_a; HttpOnly', 'csrf=arr_cookie_b'],
    },
    auth: {
      authToken: 'camel_auth_tok_1',
      clientSecret: 'camel_client_sec_2',
      userPassword: 'camel_user_pwd_3',
      sessionCookie: 'camel_sess_ck_4',
      xApiKey: 'camel_x_api_5',
      nestedString: JSON.stringify({ authToken: 'inner_stringified_tok_6' }),
    },
  });

  const raw = [
    `Authorization: Bearer secret_bearer_99887766`,
    `'authorization': 'Bearer single_quoted_auth_777'`,
    `authorization='single_eq_auth_888'`,
    `X-API-Key: header_x_api_key_666`,
    `Cookie: session=abc123; sid=xyz789`,
    `Set-Cookie: auth_token=verysecret; HttpOnly`,
    `"set-cookie": [\n  "ml_sid=multiline_cookie_1; HttpOnly",\n  "ml_csrf=multiline_cookie_2"\n]`,
    `jwt=${fakeJwt}`,
    `github=${fakeGhToken} openai=${fakeSkToken}`,
    `url=https://admin:hunter2@api.corp.internal:8443/v1?access_token=tok_123&authToken=tok_camel_url&password=pw_456&ok=1`,
    `json={"username":"alice","password":"myPassword123","apiKey":"key_999"}`,
    `nested=${nestedJson}`,
    `jsObj={'authToken': 'js_tok_1', 'clientSecret': 'js_sec_2', 'userPassword': 'js_pwd_3', 'sessionCookie': 'js_ck_4', 'xApiKey': 'js_ak_5'}`,
    `mac=${macPath}`,
    `macRoute=打开 ${macSpaceRoutePath} 失败`,
    `linux=${linuxPath}`,
    `linuxRoute=打开 ${linuxSpaceRoutePath} 失败`,
    `win=${winPath}`,
    `winRoute=打开 ${winSpaceRoutePath} 失败`,
    `ip=http://10.24.8.15:8080/health and 192.168.1.42:3000`,
    `email=alice@corp.example.com`,
    `canvas=http://web.demo.miyoo.localhost:47631/home`,
    `payload=${largePayload}`,
  ].join('\n');

  const tracker = { count: 0, categories: new Set() };
  const cleaned = redactSensitiveText(raw, tracker);

  // 绝不能残留任何敏感信息
  for (const leak of [
    'secret_bearer_99887766',
    'single_quoted_auth_777',
    'single_eq_auth_888',
    'header_x_api_key_666',
    'session=abc123',
    'auth_token=verysecret',
    'multiline_cookie_1',
    'multiline_cookie_2',
    'arr_cookie_a',
    'arr_cookie_b',
    'x_api_secret_111',
    'camel_auth_tok_1',
    'camel_client_sec_2',
    'camel_user_pwd_3',
    'camel_sess_ck_4',
    'camel_x_api_5',
    'inner_stringified_tok_6',
    'js_tok_1',
    'js_sec_2',
    'js_pwd_3',
    'js_ck_4',
    'js_ak_5',
    'tok_camel_url',
    'My Projects',
    'Client Work',
    '(auth)',
    '[id]',
    '(marketing)',
    '[...slug]',
    '(group)',
    fakeJwt,
    fakeGhToken,
    fakeSkToken,
    'hunter2',
    'tok_123',
    'pw_456',
    'myPassword123',
    'key_999',
    'alice',
    'bob',
    'charlie',
    'api.corp.internal',
    '10.24.8.15',
    '192.168.1.42',
    'item_secret_value',
  ]) {
    assert.equal(cleaned.includes(leak), false, `脱敏后不应残留敏感片段: ${leak}`);
  }

  // 应保留公开的 MiYoo 本机回环画布域名
  assert.match(cleaned, /miyoo\.localhost:47631/);
  assert.ok(tracker.count >= 10);
  assert.ok(tracker.categories.has('cookie'));
  assert.ok(tracker.categories.has('auth-header'));
  assert.ok(tracker.categories.has('jwt'));
  assert.ok(tracker.categories.has('unix-path'));
  assert.ok(tracker.categories.has('windows-path'));
  assert.ok(tracker.categories.has('private-ip'));
  assert.ok(tracker.categories.has('intranet-domain'));
});

test('[MCP] #36 参数校验：缺少必填字段或空白字符串时拒绝', async t => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-fb-val-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const call = createCanvasTools({
    project: tmp,
    server: 'http://miyoo.localhost:47699',
    miyooHomeDir: path.join(tmp, 'home'),
  });

  await assert.rejects(() => call('miyoo_report_feedback', { category: 'bug', title: 'Missing fields' }), /缺少必填工具参数/);
  await assert.rejects(() => call('miyoo_report_feedback', {
    category: 'invalid',
    title: 'Bad category',
    steps: '1. open canvas',
    expected: 'works',
    actual: 'fails',
  }), /工具参数无效/);
  await assert.rejects(() => call('miyoo_report_feedback', {
    category: 'bug',
    title: '    ',
    steps: '1. open canvas',
    expected: 'works',
    actual: 'fails',
  }), /不能为空/);
});

test('[鉴权] #36 完整反馈生成：采集运行态诊断、脱敏、输出标准 Markdown 与 Backlog GitHub Issue 链接且不改业务仓库', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-fb-live-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'biz-repo');
  const miyooHomeDir = path.join(root, 'miyoo-home');
  const descDir = path.join(projectDir, 'canvas');
  await mkdir(descDir, { recursive: true });
  await mkdir(miyooHomeDir, { recursive: true });

  const canvasRaw = JSON.stringify({
    schema: SCHEMA_VERSION,
    title: 'Biz Demo',
    groups: [],
    pages: [],
    scenes: [{ id: 'home', title: 'Home', source: { kind: 'placeholder' } }],
    links: [],
  }, null, 2) + '\n';
  await writeFile(path.join(descDir, 'canvas.json'), canvasRaw);

  const projectId = projectIdFor(projectDir);
  const profileDir = profileDirFor(projectId, miyooHomeDir);
  await mkdir(profileDir, { recursive: true });
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    slug: 'biz-demo',
    name: 'Biz Demo',
    codeRoot: projectDir,
    services: [
      {
        id: 'web',
        origin: 'http://127.0.0.1:5173',
        container: { kind: 'app', defaults: { clientType: 'ios' } },
      },
    ],
  }, null, 2) + '\n');

  const app = await startServer({
    project: projectDir,
    profile: profileDir,
    port: 0,
    miyooHome: miyooHomeDir,
  });
  t.after(() => app.close());

  const call = createCanvasTools({
    project: projectDir,
    server: app.origin,
    profile: profileDir,
    miyooHomeDir,
  });

  const canvasBeforeFeedback = await readFile(path.join(descDir, 'canvas.json'), 'utf8');
  const macPath = '/' + 'Users' + '/tester/biz-repo/src/main.ts';
  const result = await call('miyoo_report_feedback', {
    category: 'bug',
    title: '打开画板后控制台出现报错',
    steps: `1. 在 ${macPath} 启动服务\n2. 携带 Authorization: Bearer tok_999888777 打开画板`,
    expected: '画板正常加载',
    actual: '请求 http://10.12.34.56:8080 失败并打印 Cookie: sid=secret_cookie_val',
    notes: '补充日志：access_token=abc_secret_xyz',
  });

  assert.equal(result.ok, true);
  assert.equal(result.repository, FEEDBACK_REPO);
  assert.equal(result.title, '[Bug] 打开画板后控制台出现报错');
  assert.equal(result.redaction.applied, true);
  assert.ok(result.redaction.redactedCount >= 4);

  // 验证 GitHub Issue 新建链接格式：指向正确仓库，默认导向 Backlog，绝不打 ready 标签
  assert.ok(result.issueUrl.startsWith(FEEDBACK_NEW_ISSUE_BASE + '?'));
  const parsed = new URL(result.issueUrl);
  assert.equal(parsed.origin + parsed.pathname, FEEDBACK_NEW_ISSUE_BASE);
  assert.equal(parsed.searchParams.get('title'), result.title);
  assert.ok(parsed.searchParams.get('body')?.includes('## 触发步骤'));
  const labelsParam = (parsed.searchParams.get('labels') ?? '').split(',').filter(Boolean);
  assert.equal(labelsParam.includes('ready'), false, '绝不可自动打 ready 标签');
  assert.equal(result.labels.includes('ready'), false, '返回 labels 绝不可包含 ready');

  // 验证运行态诊断已自动采集且不含本机路径或敏感凭证
  assert.equal(result.diagnostics.serverRunning, true);
  assert.equal(result.diagnostics.port, app.port);
  assert.equal(result.diagnostics.boardCount, 1);
  assert.equal(result.diagnostics.serviceCount, 1);
  assert.equal(result.diagnostics.services[0].id, 'web');
  assert.equal(result.diagnostics.services[0].container.kind, 'app');

  for (const leak of ['tester', 'tok_999888777', '10.12.34.56', 'secret_cookie_val', 'abc_secret_xyz', projectDir, profileDir]) {
    assert.equal(result.markdown.includes(leak), false, `Markdown 不得泄露: ${leak}`);
    assert.equal(result.issueUrl.includes(encodeURIComponent(leak)), false, `Issue URL 不得泄露: ${leak}`);
  }

  // 验证未修改业务项目仓库代码
  assert.equal(await readFile(path.join(descDir, 'canvas.json'), 'utf8'), canvasBeforeFeedback);
});

test('[隔离] #36 多项目隔离：feedback 仅采集当前目标项目状态，绝不串味泄漏其他项目的服务或诊断', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-fb-multi-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const miyooHomeDir = path.join(root, 'miyoo-home');
  await mkdir(miyooHomeDir, { recursive: true });

  const setupProj = async (name, slug, scenes, services, extraProfile = {}) => {
    const dir = path.join(root, name);
    const desc = path.join(dir, 'canvas');
    await mkdir(desc, { recursive: true });
    await writeFile(path.join(desc, 'canvas.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      title: name,
      groups: [],
      pages: [],
      scenes,
      links: [],
    }, null, 2) + '\n');
    const id = projectIdFor(dir);
    const profDir = profileDirFor(id, miyooHomeDir);
    await mkdir(profDir, { recursive: true });
    await writeFile(path.join(profDir, 'profile.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      id,
      slug,
      name,
      codeRoot: dir,
      services,
      ...extraProfile,
    }, null, 2) + '\n');
    return { dir, profDir, id, slug };
  };

  // 项目 A 作为主项目启动，故意带一个 PROJECT_MISMATCH warning 诊断和专属服务 alpha-secret-svc
  const projA = await setupProj(
    'alpha-proj',
    'alpha',
    [
      { id: 'a1', title: 'A1', source: { kind: 'placeholder' } },
      { id: 'a2', title: 'A2', source: { kind: 'placeholder' } },
    ],
    [{ id: 'alpha-svc', origin: 'http://127.0.0.1:5171' }],
    { id: 'wrong-alpha-id' },
  );
  // 项目 B 登记在同一服务上，有自己独立的画板数与服务
  const projB = await setupProj(
    'beta-proj',
    'beta',
    [{ id: 'b1', title: 'B1', source: { kind: 'placeholder' } }],
    [{ id: 'beta-svc', origin: 'http://127.0.0.1:5172' }],
  );
  // 项目 C 未登记到该服务，仅有本地 profile.json
  const projC = await setupProj(
    'gamma-proj',
    'gamma',
    [],
    [{ id: 'gamma-svc', origin: 'http://127.0.0.1:5173' }],
  );

  const app = await startServer({
    project: projA.dir,
    profile: projA.profDir,
    port: 0,
    miyooHome: miyooHomeDir,
  });
  t.after(() => app.close());

  const regRes = await fetch(`${app.origin}/api/projects/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectDir: projB.dir, profileDir: projB.profDir, slug: projB.slug }),
  });
  assert.equal(regRes.status, 200);

  // 1) 为项目 B 生成反馈：只包含 beta-svc 与 1 个画板，绝不串味 alpha-svc 或 alpha 的诊断
  const callB = createCanvasTools({
    project: projB.dir,
    server: app.origin,
    profile: projB.profDir,
    miyooHomeDir,
  });
  const fbB = await callB('miyoo_report_feedback', {
    category: 'bug',
    title: 'Beta 项目反馈测试',
    steps: '1. 打开 beta 画布',
    expected: '正常显示',
    actual: '出现异常',
  });
  assert.equal(fbB.diagnostics.boardCount, 1);
  assert.deepEqual(fbB.diagnostics.services.map(s => s.id), ['beta-svc']);
  assert.equal(fbB.diagnostics.recentErrors.length, 0);
  assert.equal(fbB.markdown.includes('alpha-svc'), false, '项目 B 反馈不得串味项目 A 服务');
  assert.equal(fbB.markdown.includes('wrong-alpha-id'), false, '项目 B 反馈不得串味项目 A 诊断');

  // 2) 为未登记的项目 C 生成反馈：仅回退到本地 gamma-svc，绝不串味项目 A 服务/画板/诊断
  const callC = createCanvasTools({
    project: projC.dir,
    server: app.origin,
    profile: projC.profDir,
    miyooHomeDir,
  });
  const fbC = await callC('miyoo_report_feedback', {
    category: 'other',
    title: 'Gamma 未登记项目反馈测试',
    steps: '1. 在未登记项目生成反馈',
    expected: '不串味其他项目',
    actual: '验证隔离结果',
  });
  assert.equal(fbC.diagnostics.serverRunning, true);
  assert.equal(fbC.diagnostics.boardCount, null);
  assert.deepEqual(fbC.diagnostics.services.map(s => s.id), ['gamma-svc']);
  assert.equal(fbC.diagnostics.recentErrors.length, 0);
  assert.equal(fbC.markdown.includes('alpha-svc'), false, '未登记项目 C 不得串味项目 A 服务');
  assert.equal(fbC.markdown.includes('wrong-alpha-id'), false, '未登记项目 C 不得串味项目 A 诊断');
});
