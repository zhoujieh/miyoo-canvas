import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { TOOL_ORDER, toolRegistry } from '../src/tool-registry.mjs';
import { handleComponentLibraryTool } from '../src/tools/component-library.mjs';

function makeCtx(project, { miyooHomeDir, profile = null, origin = null } = {}) {
  return {
    project,
    origin,
    profile,
    miyooHomeDir,
    waitForPendingWrite: async () => {},
    runSerializedWrite: async fn => fn(),
  };
}

test('mcp component-library: 紧凑目录与详情实时读 doc、增量合并、下架及瞬态推荐', async () => {
  for (const name of ['miyoo_get_component_library', 'miyoo_upsert_component_library']) {
    assert.ok(TOOL_ORDER.includes(name), `${name} 应出现在 TOOL_ORDER`);
    assert.ok(toolRegistry.has(name), `${name} 应注册到 toolRegistry`);
  }

  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-cl-'));
  const projectDir = path.join(root, 'app');
  const repoDir = path.join(root, 'ui-repo');
  const homeDir = path.join(root, 'home');
  const profileDir = path.join(root, 'profile');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(path.join(repoDir, 'docs'), { recursive: true });
  await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'ui-repo' }));
  await writeFile(path.join(repoDir, 'docs', 'button.md'), '# 按钮组件\n仅用于主流程提交');

  const ctx = makeCtx(projectDir, { miyooHomeDir: homeDir, profile: profileDir });

  try {
    const empty = await handleComponentLibraryTool('miyoo_get_component_library', {}, ctx);
    assert.equal(empty.ok, true);
    assert.equal(empty.source, null);
    assert.equal(empty.repoMounted, false);

    const created = await handleComponentLibraryTool('miyoo_upsert_component_library', {
      localMount: { repoPath: repoDir },
      source: { name: 'Wego UI', version: '3.0.0', standard: 'latest' },
      categories: [{ id: 'base', label: '基础' }],
      components: [
        {
          id: 'btn',
          name: 'WButton',
          zhName: '主按钮',
          category: 'base',
          summary: '关键操作按钮',
          whenToUse: ['表单提交'],
          whenNotToUse: ['文字链接'],
          sourceFile: 'src/button.tsx',
          docFile: 'docs/button.md',
          props: [{ name: 'variant', type: '"primary" | "ghost"', required: false }],
          rules: [{ id: 'r1', severity: 'error', summary: '单页主按钮 <= 1' }],
        },
        {
          id: 'legacy-btn',
          name: 'OldBtn',
          category: 'base',
          summary: '待淘汰老按钮',
        },
      ],
    }, ctx);
    assert.equal(created.ok, true);
    assert.equal(created.mode, 'disk');
    assert.equal(created.repoMounted, true);
    assert.equal(created.librarySummary.componentCount, 2);

    // 默认返回紧凑目录摘要，不返回 props / rules / docContent
    const digest = await handleComponentLibraryTool('miyoo_get_component_library', {}, ctx);
    assert.equal(digest.components.length, 2);
    assert.equal('props' in digest.components[0], false);
    assert.equal('docContent' in digest.components[0], false);

    // 指定 componentIds 拉取完整详情并实时读仓内 docFile
    const detail = await handleComponentLibraryTool('miyoo_get_component_library', { componentIds: ['btn'] }, ctx);
    assert.equal(detail.components.length, 1);
    assert.equal(detail.components[0].props[0].name, 'variant');
    assert.equal(detail.components[0].rules[0].severity, 'error');
    assert.ok(detail.components[0].docContent.includes('仅用于主流程提交'));
    assert.ok(detail.components[0].resolvedSourcePath.endsWith(path.join('src', 'button.tsx')));

    // 增量合并 + removeComponentIds 显式下架
    const updated = await handleComponentLibraryTool('miyoo_upsert_component_library', {
      source: { version: '3.1.0' },
      removeComponentIds: ['legacy-btn'],
    }, ctx);
    assert.equal(updated.librarySummary.componentCount, 1);
    assert.equal(updated.librarySummary.source.version, '3.1.0');

    // 联动在线服务触发瞬态推荐 POST
    const calls = [];
    const srv = http.createServer((req, res) => {
      if (req.url === '/api/projects') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ projects: [{ slug: 'demo-app', projectDir }] }));
        return;
      }
      let buf = '';
      req.on('data', chunk => { buf += chunk; });
      req.on('end', () => {
        calls.push({ method: req.method, url: req.url, body: JSON.parse(buf || '{}') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, recommendation: { query: '提交', items: [{ componentId: 'btn', reason: '主操作' }] } }));
      });
    });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    try {
      const origin = new URL(`http://127.0.0.1:${srv.address().port}`);
      const recCtx = makeCtx(projectDir, { miyooHomeDir: homeDir, profile: profileDir, origin });
      const recRes = await handleComponentLibraryTool('miyoo_upsert_component_library', {
        recommend: { query: '提交', items: [{ componentId: 'btn', reason: '主操作' }] },
      }, recCtx);
      assert.equal(recRes.ok, true);
      assert.equal(recRes.mode, 'memory');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, 'POST');
      assert.equal(calls[0].url, '/demo-app/api/component-library/recommend');
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
