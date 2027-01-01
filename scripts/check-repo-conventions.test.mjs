import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { repoConventionViolations, satisfiesSemverRange } from './check-repo-conventions.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

async function withTempRepo(files, run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-conv-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
    }
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('实测 当前仓库通过 repoConventionViolations 检查（含 --check-dist）', () => {
  assert.deepEqual(repoConventionViolations(repoRoot, { checkDist: true }), []);
});

test('实测 仅保留代码与包清单目录时仍通过检查', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-conv-c-'));
  try {
    for (const item of ['package.json', 'orca-plugin.json', 'packages', 'scripts']) {
      await cp(path.join(repoRoot, item), path.join(dir, item), { recursive: true });
    }
    assert.deepEqual(repoConventionViolations(dir, { checkDist: true }), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('拦截 包名不合规、非 kebab-case 文件名、本机路径泄漏、版本/路由/MCP/临时目录/忽略配置违规与过期 dist 拷贝，修正后通过', async () => {
  const homeLeak = '/' + 'Users' + '/alice/secret';
  const bad = await withTempRepo({
    '.gitignore': 'node_modules/\n',
    'package.json': { name: 'miyoo-canvas', version: '0.0.0', type: 'module', engines: { node: '>=22.13.0' }, workspaces: ['packages/canvas'] },
    'packages/canvas/package.json': { name: 'wrong-name', version: '0.2.0', type: 'module' },
    'packages/server/src/domains/kernel/version.mjs': "export const RUNTIME_VERSION = '0.9.9';\n",
    'packages/server/src/bad-api.mjs': `const r = '/api/badRoute';\n` + ['const d = mkdtemp', `(path.join(tmpdir(), 'other-'));\n`].join(''),
    'packages/mcp/src/server.mjs': "const tools = [tool('bad_tool', 'x')];\nconst prompts = [{ name: 'miyoo_init' }];\n",
    'orca-plugin.json': {
      id: 'miyoo-canvas',
      version: '0.1.0',
      execution: 'trusted-worker',
      contributes: {
        commands: [{ id: 'miyoo.probe.status' }],
        statusBarItems: [{ id: 'Bad_Id' }],
        mcpServers: [{ name: 'bad-mcp' }],
      },
    },
    'packages/canvas/src/MyWidget.jsx': `export const p = '${homeLeak}';\n`,
    'packages/mcp/guide.md': '# new guide\n',
    'packages/mcp/dist/guide.md': '# old guide\n',
  }, dir => repoConventionViolations(dir, { checkDist: true }));

  assert.ok(bad.some(e => e.includes('.gitignore 缺少隔离/隐私目录规则')));
  assert.ok(bad.some(e => e.includes('包名必须为 @miyoo/canvas')));
  assert.ok(bad.some(e => e.includes('packages/canvas/package.json version')));
  assert.ok(bad.some(e => e.includes('RUNTIME_VERSION') || e.includes('version.mjs')));
  assert.ok(bad.some(e => e.includes('HTTP API 路径不符合小写 kebab-case 规范')));
  assert.ok(bad.some(e => e.includes('系统临时目录前缀必须为 miyoo-')));
  assert.ok(bad.some(e => e.includes('MCP 工具名不符合')));
  assert.ok(bad.some(e => e.includes('MCP Prompt 名不能带 miyoo_ 前缀')));
  assert.ok(bad.some(e => e.includes('MyWidget.jsx')));
  assert.ok(bad.some(e => e.includes('本机用户目录前缀')));
  assert.ok(bad.some(e => e.includes('命令 ID 不符合规范：miyoo.probe.status')));
  assert.ok(bad.some(e => e.includes('状态栏 ID 非 kebab-case：Bad_Id')));
  assert.ok(bad.some(e => e.includes('MCP Server 名不符合规范：bad-mcp')));
  assert.ok(bad.some(e => e.includes('dist/guide.md')));

  const fixed = await withTempRepo({
    '.gitignore': '.artifacts/\n.miyoo-local/\n/docs/local/\npackages/*/dist/\n',
    'package.json': { name: 'miyoo-canvas', version: '0.1.0', type: 'module', engines: { node: '>=22.13.0' }, workspaces: ['packages/canvas'] },
    'packages/canvas/package.json': { name: '@miyoo/canvas', version: '0.1.0', type: 'module', engines: { node: '>=22.13.0' } },
    'packages/server/src/domains/kernel/version.mjs': "export const RUNTIME_VERSION = '0.1.0';\n",
    'packages/server/src/good-api.mjs': "const r = '/api/board-snapshot';\nconst d = mkdtemp(path.join(tmpdir(), 'miyoo-tmp-'));\n",
    'packages/mcp/src/server.mjs': "const tools = [tool('miyoo_status', 'x')];\nconst prompts = [{ name: 'init' }];\n",
    'orca-plugin.json': {
      id: 'miyoo-canvas',
      version: '0.1.0',
      execution: 'trusted-worker',
      contributes: {
        commands: [{ id: 'miyoo.canvas.status' }],
        statusBarItems: [{ id: 'miyoo-status' }],
        mcpServers: [{ name: 'miyoo-canvas' }],
      },
    },
    'packages/canvas/src/my-widget.jsx': 'export const ok = true;\n',
    'packages/schema/src/schema-types.d.mts': 'export interface CanvasDoc {}\n',
    'packages/mcp/guide.md': '# synced guide\n',
    'packages/mcp/dist/guide.md': '# synced guide\n',
  }, dir => repoConventionViolations(dir, { checkDist: true }));
  assert.deepEqual(fixed, []);
});

test('检查包根代码路径与缺失的发布副本', async () => {
  const bad = await withTempRepo({
    'packages/server/BadName.mjs': '',
    'packages/mcp/guide.md': '说明书',
    'packages/schema/schema/item.schema.json': {},
  }, dir => repoConventionViolations(dir, { checkDist: true }));
  for (const key of ['BadName.mjs', 'dist/guide.md', 'mcp/dist/schema', 'server/dist/schema']) {
    assert.ok(bad.some(message => message.includes(key)), JSON.stringify(bad));
  }
});

test('跳过 .DS_Store 与 Thumbs.db 等系统元数据文件，同时仍拦截真实非 kebab-case 文件', async () => {
  const cleanErrors = await withTempRepo({
    'scripts/.DS_Store': 'finder-meta',
    'packages/canvas/.DS_Store': 'finder-meta',
    'packages/canvas/src/.DS_Store': 'finder-meta',
    'packages/canvas/src/Thumbs.db': 'thumbs-meta',
  }, dir => repoConventionViolations(dir));
  assert.deepEqual(cleanErrors, []);

  const badErrors = await withTempRepo({
    'scripts/.DS_Store': 'finder-meta',
    'packages/canvas/src/.DS_Store': 'finder-meta',
    'scripts/BadScript.mjs': 'export const x = 1;\n',
    'packages/canvas/src/BadWidget.jsx': 'export const y = 2;\n',
  }, dir => repoConventionViolations(dir));
  assert.ok(badErrors.some(e => e.includes('scripts/BadScript.mjs')));
  assert.ok(badErrors.some(e => e.includes('packages/canvas/src/BadWidget.jsx')));
  assert.equal(badErrors.length, 2);
});

test('日常检查不强制要求 packages/*/dist 存在，显式 --check-dist 时校验缺失构建产物', async () => {
  const files = {
    '.gitignore': '.artifacts/\n.miyoo-local/\n/docs/local/\npackages/*/dist/\n',
    'package.json': { name: 'miyoo-canvas', version: '0.3.0', type: 'module', engines: { node: '>=22.13.0' }, workspaces: ['packages/plugin'] },
    'packages/plugin/package.json': { name: '@miyoo/plugin', version: '0.3.0', type: 'module', engines: { node: '>=22.13.0' } },
    'packages/plugin/src/main.mjs': 'export default function activate() {}\n',
  };
  const normalErrors = await withTempRepo(files, dir => repoConventionViolations(dir, { checkDist: false }));
  assert.deepEqual(normalErrors, []);

  const distErrors = await withTempRepo(files, dir => repoConventionViolations(dir, { checkDist: true }));
  assert.ok(distErrors.some(e => e.includes('packages/plugin/dist/main.mjs') && e.includes('npm run build')));
});

test('check-repo-conventions：补扫 .ts/.tsx 中的本机路径泄漏、X-Miyoo-* 头与 server 路由', async () => {
  const homeLeak = '/' + 'Users' + '/bob/secret';
  const badHeader = 'X-' + 'Miyoo-badHeader';
  const bad = await withTempRepo({
    'packages/plugin/panels/panel.tsx': `export const h = '${badHeader}';\nexport const p = '${homeLeak}';\n`,
    'packages/server/src/bad-route.ts': "export const r = '/api/badRoute';\n",
  }, dir => repoConventionViolations(dir));
  assert.ok(bad.some(e => e.includes('panel.tsx') && e.includes(badHeader)));
  assert.ok(bad.some(e => e.includes('panel.tsx') && e.includes('本机用户目录前缀')));
  assert.ok(bad.some(e => e.includes('bad-route.ts') && e.includes('HTTP API 路径不符合小写 kebab-case 规范')));
});

test('check-repo-conventions：校验 @zhoujieh/miyoo-design peerDependencies、品牌图标 SHA-256 与禁止 *.v0.* 残留', async () => {
  const { createHash } = await import('node:crypto');
  const sha = content => createHash('sha256').update(content).digest('hex');
  const svg = '<svg/>';
  const png = 'png-bytes';
  const truth = {
    version: 1,
    brandAssets: {
      'favicon.svg': { sha256: sha(svg) },
      'apple-touch-icon.png': { sha256: sha(png) },
      'icon-192.png': { sha256: sha(png) },
      'icon-512.png': { sha256: sha(png) },
    },
  };
  const designPkg = {
    name: '@zhoujieh/miyoo-design',
    version: '0.2.1',
    peerDependencies: {
      '@astryxdesign/core': '0.7.28',
      '@astryxdesign/theme-neutral': '0.7.28',
    },
  };

  const bad = await withTempRepo({
    'node_modules/@zhoujieh/miyoo-design/package.json': designPkg,
    'node_modules/@zhoujieh/miyoo-design/design-truth.json': truth,
    'node_modules/@astryxdesign/core/package.json': { name: '@astryxdesign/core', version: '0.7.27' },
    'node_modules/@astryxdesign/theme-neutral/package.json': { name: '@astryxdesign/theme-neutral', version: '0.7.28' },
    'packages/canvas/assets/favicon.svg': '<svg>stale</svg>',
    'packages/canvas/assets/apple-touch-icon.png': png,
    'packages/canvas/assets/icon-192.png': png,
    'packages/canvas/assets/icon-512.png': png,
    'assets/icon-512.png': png,
    'assets/brand.v0.svg': '<svg/>',
  }, dir => repoConventionViolations(dir));

  assert.ok(bad.some(e => e.includes('@astryxdesign/core') && e.includes('0.7.28') && e.includes('0.7.27')));
  assert.ok(bad.some(e => e.includes('packages/canvas/assets/favicon.svg') && e.includes('SHA-256')));
  assert.ok(bad.some(e => e.includes('assets/brand.v0.svg')));

  const ok = await withTempRepo({
    'node_modules/@zhoujieh/miyoo-design/package.json': designPkg,
    'node_modules/@zhoujieh/miyoo-design/design-truth.json': truth,
    'node_modules/@astryxdesign/core/package.json': { name: '@astryxdesign/core', version: '0.7.28' },
    'node_modules/@astryxdesign/theme-neutral/package.json': { name: '@astryxdesign/theme-neutral', version: '0.7.28' },
    'packages/canvas/assets/favicon.svg': svg,
    'packages/canvas/assets/apple-touch-icon.png': png,
    'packages/canvas/assets/icon-192.png': png,
    'packages/canvas/assets/icon-512.png': png,
    'assets/icon-512.png': png,
  }, dir => repoConventionViolations(dir));
  assert.deepEqual(ok, []);
});

test('check-repo-conventions：semver 区间真实比较与 node_modules 缺 @zhoujieh/miyoo-design 时不静默跳过', async () => {
  assert.equal(satisfiesSemverRange('0.7.29', '>=0.7.28'), true);
  assert.equal(satisfiesSemverRange('0.7.27', '>=0.7.28'), false);
  assert.equal(satisfiesSemverRange('0.7.29', '>=0.7.28 <0.8.0'), true);
  assert.equal(satisfiesSemverRange('0.8.0', '>=0.7.28 <0.8.0'), false);
  assert.equal(satisfiesSemverRange('0.7.29', '^0.7.28'), true);
  assert.equal(satisfiesSemverRange('0.8.0', '^0.7.28'), false);
  assert.equal(satisfiesSemverRange('1.2.3', '1.2.0 || >=1.2.3 <2.0.0'), true);

  // 1) node_modules 存在且 canvas 声明依赖 @zhoujieh/miyoo-design 但缺包 -> 直接报错
  const missingDesign = await withTempRepo({
    'packages/canvas/package.json': {
      name: '@miyoo/canvas',
      version: '0.1.0',
      type: 'module',
      dependencies: { '@zhoujieh/miyoo-design': '0.2.1' },
    },
    'node_modules/.keep': '',
  }, dir => repoConventionViolations(dir));
  assert.ok(missingDesign.some(e => e.includes('@zhoujieh/miyoo-design') && e.includes('缺少已安装包')));

  // 2) peerDependencies 使用 >=0.7.28 <0.8.0 区间时，0.7.29 正常放行，0.8.0 被拦截
  const { createHash } = await import('node:crypto');
  const sha = content => createHash('sha256').update(content).digest('hex');
  const svg = '<svg/>';
  const png = 'png-bytes';
  const truth = {
    version: 1,
    brandAssets: {
      'favicon.svg': { sha256: sha(svg) },
      'apple-touch-icon.png': { sha256: sha(png) },
      'icon-192.png': { sha256: sha(png) },
      'icon-512.png': { sha256: sha(png) },
    },
  };
  const rangeDesignPkg = {
    name: '@zhoujieh/miyoo-design',
    version: '0.2.1',
    peerDependencies: { '@astryxdesign/cli': '>=0.7.28 <0.8.0' },
  };
  const rangeOk = await withTempRepo({
    'node_modules/@zhoujieh/miyoo-design/package.json': rangeDesignPkg,
    'node_modules/@zhoujieh/miyoo-design/design-truth.json': truth,
    'node_modules/@astryxdesign/cli/package.json': { name: '@astryxdesign/cli', version: '0.7.29' },
    'packages/canvas/assets/favicon.svg': svg,
    'packages/canvas/assets/apple-touch-icon.png': png,
    'packages/canvas/assets/icon-192.png': png,
    'packages/canvas/assets/icon-512.png': png,
    'assets/icon-512.png': png,
  }, dir => repoConventionViolations(dir));
  assert.deepEqual(rangeOk, []);

  const rangeBad = await withTempRepo({
    'node_modules/@zhoujieh/miyoo-design/package.json': rangeDesignPkg,
    'node_modules/@zhoujieh/miyoo-design/design-truth.json': truth,
    'node_modules/@astryxdesign/cli/package.json': { name: '@astryxdesign/cli', version: '0.8.0' },
    'packages/canvas/assets/favicon.svg': svg,
    'packages/canvas/assets/apple-touch-icon.png': png,
    'packages/canvas/assets/icon-192.png': png,
    'packages/canvas/assets/icon-512.png': png,
    'assets/icon-512.png': png,
  }, dir => repoConventionViolations(dir));
  assert.ok(rangeBad.some(e => e.includes('@astryxdesign/cli') && e.includes('>=0.7.28 <0.8.0') && e.includes('0.8.0')));
});

test('check-repo-conventions：拦截子包 engines.node 与最低 Node 常量漂移', async () => {
  const bad = await withTempRepo({
    '.gitignore': '.artifacts/\n.miyoo-local/\n/docs/local/\npackages/*/dist/\n',
    'package.json': { name: 'miyoo-canvas', version: '0.1.0', type: 'module', engines: { node: '>=22.13.0' }, workspaces: ['packages/server'] },
    'packages/server/package.json': { name: '@miyoo/server', version: '0.1.0', type: 'module', engines: { node: '>=20.0.0' } },
    'packages/server/src/domains/kernel/version.mjs': "export const RUNTIME_VERSION = '0.1.0';\nexport const MIN_NODE_VERSION = '20.0.0';\n",
    'scripts/check-node-version.mjs': 'export var MIN_NODE_MAJOR = 20;\nexport var MIN_NODE_MINOR = 0;\n',
  }, dir => repoConventionViolations(dir));
  assert.ok(bad.some(e => e.includes('packages/server/package.json engines.node')));
  assert.ok(bad.some(e => e.includes('MIN_NODE_VERSION')));
  assert.ok(bad.some(e => e.includes('scripts/check-node-version.mjs')));
});


