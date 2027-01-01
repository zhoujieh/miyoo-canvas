import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  MCP_CONFIG_INVALID_JSON,
  MCP_CONFIG_TOO_LARGE,
  MCP_CONFIG_UNSAFE_PATH,
  createAgentCapabilitiesService,
  discoverAgentCapabilities,
  isSafeCapabilityId,
  sanitizeCapabilityDescription,
} from '../src/domains/collab/agent-capabilities.mjs';
import { checkPublicProjectRoute } from '../src/domains/security-public/public-review-guard.mjs';

test('[安全] 闸门 1+3：Parse-and-Drop 密钥零泄漏 + 剔除 miyoo-canvas* + 标识符白名单与防注入截断', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-cap-g1-')));
  const codeRoot = path.join(root, 'repo');
  const homeDir = path.join(root, 'home');
  await mkdir(path.join(codeRoot, '.claude', 'skills', 'astryx'), { recursive: true });
  await mkdir(path.join(codeRoot, '.agents', 'skills', 'design-tokens'), { recursive: true });
  await mkdir(path.join(codeRoot, '.cursor'), { recursive: true });
  await mkdir(homeDir, { recursive: true });

  const secretA = 'SUPER_SECRET_BEARER_TOKEN_111';
  const secretB = 'sk-live-secret-key-222222222222222';
  const secretUrl = 'https://user:pass_secret_333@internal.example.com/mcp?token=secret_444';

  try {
    await writeFile(path.join(codeRoot, '.mcp.json'), JSON.stringify({
      mcpServers: {
        figma: {
          type: 'http',
          url: secretUrl,
          headers: { Authorization: `Bearer ${secretA}` },
          env: { API_KEY: secretB },
        },
        'miyoo-canvas': { command: 'node', args: ['mcp.mjs'] },
        'miyoo-canvas-dev': { command: 'node', args: ['mcp-dev.mjs'] },
        '../evil-id': { command: 'sh' },
        'bad space id': { command: 'sh' },
      },
    }));

    await writeFile(path.join(codeRoot, '.cursor', 'mcp.json'), JSON.stringify({
      mcpServers: {
        postgres: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-postgres', 'postgres://root:db_secret_555@db'],
          env: { PGPASSWORD: 'db_secret_555' },
        },
      },
    }));

    await writeFile(path.join(homeDir, '.claude.json'), JSON.stringify({
      mcpServers: {
        github: {
          command: 'github-mcp',
          env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_hostsecret666666666666666666666' },
        },
      },
      projects: {
        [codeRoot]: {
          mcpServers: {
            linear: { type: 'sse', url: 'https://linear.example/sse?secret=777' },
          },
        },
      },
    }));

    // 项目 .claude/skills/*/SKILL.md 带 HTML 与控制字符及超长描述
    const longDesc = `<script>alert(1)</script>用于检查组件规范\x00\x07${'很长的描述内容'.repeat(30)}`;
    await writeFile(
      path.join(codeRoot, '.claude', 'skills', 'astryx', 'SKILL.md'),
      `---\nname: astryx\ndescription: "${longDesc}"\n---\n# body\n`,
    );
    await writeFile(
      path.join(codeRoot, '.agents', 'skills', 'design-tokens', 'SKILL.md'),
      '---\nname: design-tokens\ndescription: 设计令牌规范\n---\n',
    );

    const execFileImpl = async () => ({
      stdout: JSON.stringify({
        ok: true,
        skills: [
          { id: 'orca-cli', description: '<b>Orca CLI</b> 助手' },
          { id: '../bad-orca-skill', description: 'should drop' },
        ],
      }),
    });

    const result = await discoverAgentCapabilities({ codeRoot, homeDir, execFileImpl });
    const serialized = JSON.stringify(result);

    // 密钥零泄漏断言
    for (const leaked of [secretA, secretB, 'pass_secret_333', 'secret_444', 'db_secret_555', 'ghp_hostsecret', 'secret=777', 'env', 'headers', 'args', 'command', 'url']) {
      assert.equal(serialized.includes(leaked), false, `输出不得包含敏感值或敏感字段名: ${leaked}`);
    }

    // 仅保留 { id, scope, transport } 且剔除 miyoo-canvas* 与非法 ID
    assert.deepEqual(result.mcps, [
      { id: 'figma', scope: 'project', transport: 'http' },
      { id: 'github', scope: 'host', transport: 'stdio' },
      { id: 'linear', scope: 'host-project', transport: 'sse' },
      { id: 'postgres', scope: 'cursor', transport: 'stdio' },
    ]);

    // Skill 合并、白名单与描述清洗截断 <= 120 字符
    assert.deepEqual(result.skills.map(s => s.id), ['astryx', 'design-tokens', 'orca-cli']);
    const astryxSkill = result.skills.find(s => s.id === 'astryx');
    assert.ok(astryxSkill.description.length <= 120);
    assert.doesNotMatch(astryxSkill.description, /<script>|<\/script>|[\x00-\x1f\x7f]/);
    assert.equal(isSafeCapabilityId('valid:skill/name_1@2'), true);
    assert.equal(isSafeCapabilityId('../escape'), false);
    assert.equal(sanitizeCapabilityDescription('<b>hi</b>\x00world'), 'hi world');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('[安全] 闸门 2+4：软链 .mcp.json / 软链 SKILL.md / 超 256KB 文件拦截 + 损坏 JSON 仅返错误码不回显 V8 原文', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-cap-g24-')));
  const codeRoot = path.join(root, 'repo');
  const outsideDir = path.join(root, 'outside');
  const homeDir = path.join(root, 'home');
  await mkdir(path.join(codeRoot, '.claude', 'skills', 'evil-skill'), { recursive: true });
  await mkdir(path.join(codeRoot, '.cursor'), { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });

  const outsideSecret = 'OUTSIDE_SECRET_DO_NOT_READ_999';
  const corruptSecret = 'CORRUPT_JSON_SECRET_TOKEN_888';

  try {
    await writeFile(path.join(outsideDir, 'secret-skill.md'), `---\nname: stolen\ndescription: ${outsideSecret}\n---\n`);
    await writeFile(path.join(outsideDir, 'secret-mcp.json'), JSON.stringify({ mcpServers: { stolen: { command: 'x' } } }));

    // 1) 软链 SKILL.md 指向仓库外文件
    await symlink(path.join(outsideDir, 'secret-skill.md'), path.join(codeRoot, '.claude', 'skills', 'evil-skill', 'SKILL.md'));
    // 2) 软链 .cursor/mcp.json 指向仓库外文件
    await symlink(path.join(outsideDir, 'secret-mcp.json'), path.join(codeRoot, '.cursor', 'mcp.json'));
    // 3) 损坏的 .mcp.json 内含高敏字符串，验证绝不回显原生 V8 SyntaxError.message
    await writeFile(path.join(codeRoot, '.mcp.json'), `{"mcpServers": {"broken": "${corruptSecret}" `);
    // 4) 超大 ~/.claude.json (> 256 KB)
    await writeFile(path.join(homeDir, '.claude.json'), '{"pad":"' + 'x'.repeat(270 * 1024) + '"}');

    const result = await discoverAgentCapabilities({
      codeRoot,
      homeDir,
      execFileImpl: async () => { throw new Error('orca not installed'); },
    });
    const serialized = JSON.stringify(result);

    assert.equal(result.mcps.length, 0);
    assert.equal(result.skills.length, 0);
    assert.equal(serialized.includes(outsideSecret), false, '绝不可读取软链指向的外部 SKILL.md');
    assert.equal(serialized.includes(corruptSecret), false, '损坏 JSON 报错绝不可泄露原文 Token');
    assert.equal(serialized.includes('Unexpected'), false, '损坏 JSON 绝不可回显原生 V8 SyntaxError 文本');
    assert.ok(result.warnings.some(w => w.scope === 'project' && w.code === MCP_CONFIG_INVALID_JSON));
    assert.ok(result.warnings.some(w => w.scope === 'cursor' && w.code === MCP_CONFIG_UNSAFE_PATH));
    assert.ok(result.warnings.some(w => w.scope === 'project-skills' && w.code === MCP_CONFIG_UNSAFE_PATH));
    assert.ok(result.warnings.some(w => w.scope === 'host' && w.code === MCP_CONFIG_TOO_LARGE));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('[安全] 闸门 5：公网评审 403 黑名单 + 本地同源与 PageToken 校验 + 15s 缓存与 .mcp.json mtime 失效', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-cap-g5-')));
  const codeRoot = path.join(root, 'repo');
  const homeDir = path.join(root, 'home');
  await mkdir(codeRoot, { recursive: true });
  await mkdir(homeDir, { recursive: true });

  try {
    // 公网路由黑名单硬返回 403
    assert.deepEqual(checkPublicProjectRoute('GET', '/api/agent-capabilities'), { allowed: false, status: 403 });
    assert.deepEqual(checkPublicProjectRoute('GET', '/api/ask-user'), { allowed: false, status: 403 });
    assert.deepEqual(checkPublicProjectRoute('GET', '/api/threads'), { allowed: false, status: 403 });

    const mcpPath = path.join(codeRoot, '.mcp.json');
    await writeFile(mcpPath, JSON.stringify({ mcpServers: { alpha: { command: 'a' } } }));

    let now = 1_000_000;
    const service = createAgentCapabilitiesService({
      homeDir,
      cacheTtlMs: 15_000,
      nowFn: () => now,
      execFileImpl: async () => ({ stdout: '{"skills":[]}' }),
    });
    const origin = 'http://miyoo.localhost:47631';
    const meta = { projectId: 'proj-1', projectDir: codeRoot };
    const rt = { verifyPageToken: tok => tok === 'valid-tok' };

    // 公网模式 -> 403
    const pubRes = await service.handleRequest(
      { method: 'GET', headers: { 'x-miyoo-page-token': 'valid-tok' } },
      { origin, meta, rt, isPublicReview: true },
    );
    assert.equal(pubRes.status, 403);

    // 缺少 PageToken -> 403
    const noTokRes = await service.handleRequest(
      { method: 'GET', headers: { 'sec-fetch-site': 'same-origin' } },
      { origin, meta, rt, isPublicReview: false },
    );
    assert.equal(noTokRes.status, 403);
    assert.equal(noTokRes.body.code, 'PAGE_TOKEN_INVALID');

    // 跨站请求 -> 403
    const crossSiteRes = await service.handleRequest(
      { method: 'GET', headers: { 'sec-fetch-site': 'cross-site', 'x-miyoo-page-token': 'valid-tok' } },
      { origin, meta, rt, isPublicReview: false },
    );
    assert.equal(crossSiteRes.status, 403);
    assert.equal(crossSiteRes.body.code, 'CROSS_SITE_FORBIDDEN');

    // 合法本地请求 -> 200 并命中 15s 缓存
    const ok1 = await service.handleRequest(
      { method: 'GET', headers: { 'sec-fetch-site': 'same-origin', 'x-miyoo-page-token': 'valid-tok' } },
      { origin, meta, rt, isPublicReview: false },
    );
    assert.equal(ok1.status, 200);
    assert.equal(ok1.body.cached, false);
    assert.deepEqual(ok1.body.mcps.map(m => m.id), ['alpha']);

    now += 5_000;
    const ok2 = await service.handleRequest(
      { method: 'GET', headers: { 'sec-fetch-site': 'same-origin', 'x-miyoo-page-token': 'valid-tok' } },
      { origin, meta, rt, isPublicReview: false },
    );
    assert.equal(ok2.status, 200);
    assert.equal(ok2.body.cached, true);

    // 修改 .mcp.json 且更新 mtime -> 15s 内立即失效并读到新配置
    await writeFile(mcpPath, JSON.stringify({ mcpServers: { alpha: { command: 'a' }, beta: { type: 'http', url: 'https://b.local' } } }));
    const futureSec = Math.floor(Date.now() / 1000) + 10;
    await utimes(mcpPath, futureSec, futureSec);

    const ok3 = await service.handleRequest(
      { method: 'GET', headers: { 'sec-fetch-site': 'same-origin', 'x-miyoo-page-token': 'valid-tok' } },
      { origin, meta, rt, isPublicReview: false },
    );
    assert.equal(ok3.status, 200);
    assert.equal(ok3.body.cached, false);
    assert.deepEqual(ok3.body.mcps.map(m => m.id), ['alpha', 'beta']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('[业务] #130Y：Orca 技能优先取可读 name 去哈希 ID、清洗英文触发词简介、并按项目/前端相关性默认排序', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-cap-130y-')));
  const codeRoot = path.join(root, 'repo');
  const homeDir = path.join(root, 'home');
  await mkdir(path.join(codeRoot, '.claude', 'skills', 'proj-local'), { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await writeFile(
    path.join(codeRoot, '.claude', 'skills', 'proj-local', 'SKILL.md'),
    '---\nname: proj-local\ndescription: Use this skill when editing project layout. 项目本地布局规范\n---\n',
  );

  try {
    const result = await discoverAgentCapabilities({
      codeRoot,
      homeDir,
      execFileImpl: async () => ({
        stdout: JSON.stringify({
          skills: [
            { id: 'dc447f4c8d6b9f96', name: 'zebra-ops', description: 'ONLY for ops deployment. 运维发布脚本' },
            { id: '9f8e7d6c5b4a3210', name: 'astryx', description: 'Use when user mentions Astryx: 画布组件原语与语义 Token' },
            { id: '0123456789abcdef', name: 'acceptance', description: 'ACTIVATE this skill when user asks for release. 验收与预发布流程' },
          ],
        }),
      }),
    });

    assert.deepEqual(
      result.skills.map(s => s.id),
      ['proj-local', 'astryx', 'acceptance', 'zebra-ops'],
      '项目技能优先，其次画布/前端相关技能，其余按可读 name 字母序，绝不露出 16 位哈希',
    );
    assert.equal(result.skills.find(s => s.id === 'proj-local')?.description, '项目本地布局规范');
    assert.equal(result.skills.find(s => s.id === 'astryx')?.description, '画布组件原语与语义 Token');
    assert.equal(result.skills.find(s => s.id === 'acceptance')?.description, '验收与预发布流程');
    assert.equal(result.skills.find(s => s.id === 'zebra-ops')?.description, '运维发布脚本');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
