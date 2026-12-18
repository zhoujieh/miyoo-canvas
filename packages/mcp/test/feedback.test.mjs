import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { start as startServer } from '../../server/src/server.mjs';
import { profileDirFor, projectIdFor } from '../../server/src/project-location.mjs';
import { createCanvasTools } from '../src/server.mjs';
import { FEEDBACK_NEW_ISSUE_BASE, FEEDBACK_REPO, redactSensitiveText } from '../src/tools/feedback.mjs';

test('#36 严格脱敏：彻底移除 Cookie、Authorization、Token、JWT、账密、本机绝对路径、内网域名与私有载荷', () => {
  const macPath = '/' + 'Users' + '/alice/work/demo-project/src/app.tsx';
  const linuxPath = '/' + 'home' + '/bob/repos/service/index.js';
  const winPath = 'C:\\' + 'Users' + '\\charlie\\AppData\\Local\\miyoo\\config.json';
  const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyMTIzIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const fakeGhToken = 'ghp_' + 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4';
  const fakeSkToken = 'sk-' + 'proj1234567890abcdefghijklmno';
  const largePayload = '{"records":[' + '"item_secret_value",'.repeat(18) + '"end"]}';

  const raw = [
    `Authorization: Bearer secret_bearer_99887766`,
    `Cookie: session=abc123; sid=xyz789`,
    `Set-Cookie: auth_token=verysecret; HttpOnly`,
    `jwt=${fakeJwt}`,
    `github=${fakeGhToken} openai=${fakeSkToken}`,
    `url=https://admin:hunter2@api.corp.internal:8443/v1?access_token=tok_123&password=pw_456&ok=1`,
    `json={"username":"alice","password":"myPassword123","apiKey":"key_999"}`,
    `mac=${macPath}`,
    `linux=${linuxPath}`,
    `win=${winPath}`,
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
    'session=abc123',
    'auth_token=verysecret',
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

test('#36 参数校验：缺少必填字段或空白字符串时拒绝', async t => {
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

test('#36 完整反馈生成：采集运行态诊断、脱敏、输出标准 Markdown 与 Backlog GitHub Issue 链接且不改业务仓库', async t => {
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
    miyooHomeDir,
  });
  t.after(() => app.close());

  const call = createCanvasTools({
    project: projectDir,
    server: app.origin,
    profile: profileDir,
    miyooHomeDir,
  });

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
  assert.equal(await readFile(path.join(descDir, 'canvas.json'), 'utf8'), canvasRaw);
});
