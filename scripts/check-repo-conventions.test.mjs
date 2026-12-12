import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { repoConventionViolations } from './check-repo-conventions.mjs';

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

test('实测 删除 docs/ 后仍通过检查（兼容盲法消融 C 组）', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-conv-c-'));
  try {
    for (const item of ['package.json', 'orca-plugin.json', 'packages', 'scripts', 'worker', 'examples']) {
      await cp(path.join(repoRoot, item), path.join(dir, item), { recursive: true });
    }
    assert.deepEqual(repoConventionViolations(dir, { checkDist: true }), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('拦截 包名不合规、非 kebab-case 文件名、本机路径泄漏与过期 dist 拷贝，修正后通过', async () => {
  const homeLeak = '/' + 'Users' + '/alice/secret';
  const bad = await withTempRepo({
    'package.json': { name: 'miyoo-ux-canvas', type: 'module', engines: { node: '>=22.13.0' }, workspaces: ['packages/canvas'] },
    'packages/canvas/package.json': { name: 'wrong-name', type: 'module' },
    'orca-plugin.json': {
      id: 'miyoo-ux-canvas',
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

  assert.ok(bad.some(e => e.includes('包名必须为 @miyoo/canvas')));
  assert.ok(bad.some(e => e.includes('MyWidget.jsx')));
  assert.ok(bad.some(e => e.includes('本机用户目录前缀')));
  assert.ok(bad.some(e => e.includes('命令 ID 不符合规范：miyoo.probe.status')));
  assert.ok(bad.some(e => e.includes('状态栏 ID 非 kebab-case：Bad_Id')));
  assert.ok(bad.some(e => e.includes('MCP Server 名不符合规范：bad-mcp')));
  assert.ok(bad.some(e => e.includes('dist/guide.md')));

  const fixed = await withTempRepo({
    'package.json': { name: 'miyoo-ux-canvas', type: 'module', engines: { node: '>=22.13.0' }, workspaces: ['packages/canvas'] },
    'packages/canvas/package.json': { name: '@miyoo/canvas', type: 'module' },
    'orca-plugin.json': {
      id: 'miyoo-ux-canvas',
      execution: 'trusted-worker',
      contributes: {
        commands: [{ id: 'miyoo.canvas.status' }],
        statusBarItems: [{ id: 'miyoo-status' }],
        mcpServers: [{ name: 'miyoo-canvas' }],
      },
    },
    'packages/canvas/src/my-widget.jsx': 'export const ok = true;\n',
    'packages/mcp/guide.md': '# synced guide\n',
    'packages/mcp/dist/guide.md': '# synced guide\n',
  }, dir => repoConventionViolations(dir, { checkDist: true }));
  assert.deepEqual(fixed, []);
});
