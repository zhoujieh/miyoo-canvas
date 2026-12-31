import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildAndStop } from '../helpers/esbuild-test-helper.mjs';
import { WORKSPACE_CSS_IMPORTS, createValidatedNoopCssPlugin } from '../../build.mjs';

test('[门禁] canvas build CSS 插件拦截未登记的本地/依赖 .css 并放行已登记样式表', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-build-css-gate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const srcDir = path.join(dir, 'src');
  await mkdir(srcDir, { recursive: true });
  await writeFile(path.join(srcDir, 'registered.css'), '.ok { color: inherit; }\n', 'utf8');
  await writeFile(path.join(srcDir, 'forgotten.css'), '.missing { color: inherit; }\n', 'utf8');

  const okEntry = path.join(srcDir, 'ok.mjs');
  const badLocalEntry = path.join(srcDir, 'bad-local.mjs');
  const badPkgEntry = path.join(srcDir, 'bad-pkg.mjs');
  await Promise.all([
    writeFile(okEntry, "import './registered.css';\nexport const ok = true;\n", 'utf8'),
    writeFile(badLocalEntry, "import './forgotten.css';\nexport const ok = false;\n", 'utf8'),
    writeFile(badPkgEntry, "import '@unregistered/pkg/style.css';\nexport const ok = false;\n", 'utf8'),
  ]);

  const plugin = createValidatedNoopCssPlugin({
    baseDir: dir,
    registeredImports: ['./src/registered.css'],
  });

  // 已登记样式表构建成功
  const okResult = await buildAndStop({
    absWorkingDir: dir,
    entryPoints: [okEntry],
    bundle: true,
    write: false,
    format: 'esm',
    plugins: [plugin],
  });
  assert.equal(okResult.errors.length, 0);

  // 未登记本地 .css 必须 fail-fast 报错
  await assert.rejects(
    () => buildAndStop({
      absWorkingDir: dir,
      entryPoints: [badLocalEntry],
      bundle: true,
      write: false,
      format: 'esm',
      logLevel: 'silent',
      plugins: [plugin],
    }),
    err => {
      assert.match(String(err?.message ?? err), /未登记的本地样式表.*src\/forgotten\.css/);
      return true;
    },
  );

  // 未登记依赖 .css 同样 fail-fast 报错
  await assert.rejects(
    () => buildAndStop({
      absWorkingDir: dir,
      entryPoints: [badPkgEntry],
      bundle: true,
      write: false,
      format: 'esm',
      logLevel: 'silent',
      plugins: [plugin],
    }),
    err => {
      assert.match(String(err?.message ?? err), /未登记的依赖样式表.*@unregistered\/pkg\/style\.css/);
      return true;
    },
  );

  assert.ok(WORKSPACE_CSS_IMPORTS.includes('./src/figma/figma.css'));
  assert.ok(WORKSPACE_CSS_IMPORTS.includes('./src/frame/frame-draw.css'));
});

test('[业务] WorkspaceRightPane 拖拽宽度按当前扩展声明的 minWidth/maxWidth 与视口上限夹紧', async () => {
  const { loadBundledModule } = await import('../helpers/esbuild-test-helper.mjs');
  const { resolveActiveRightPaneBounds } = await loadBundledModule('src/workspace/workspace-right-pane.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { createRightPaneRegistry } = await import('../../src/workspace/workspace-registry.mjs');

  const registry = createRightPaneRegistry([
    { kind: 'inspector', label: '属性', minWidth: 260, maxWidth: 460, render: () => null },
    { kind: 'requirement-board', label: '需求看板', minWidth: 420, maxWidth: 1120, render: () => null },
    { kind: 'custom-unbounded', label: '默认', render: () => null },
  ]);

  assert.deepEqual(
    resolveActiveRightPaneBounds({ activeTab: { id: 'inspector', kind: 'inspector' }, registry, viewportMaxWidth: 900 }),
    { minWidth: 260, maxWidth: 460 },
  );
  assert.deepEqual(
    resolveActiveRightPaneBounds({ activeTab: { id: 'req', kind: 'requirement-board' }, registry, viewportMaxWidth: 1200 }),
    { minWidth: 420, maxWidth: 1120 },
  );
  // 视口收窄时上界不得超过 viewportMaxWidth，且 minWidth 安全不超 maxWidth
  assert.deepEqual(
    resolveActiveRightPaneBounds({ activeTab: { id: 'req', kind: 'requirement-board' }, registry, viewportMaxWidth: 380 }),
    { minWidth: 380, maxWidth: 380 },
  );
  // 注册表默认边界生效，未注册 kind 回退全局默认 [300, 960]
  assert.deepEqual(
    resolveActiveRightPaneBounds({ activeTab: { id: 'c', kind: 'custom-unbounded' }, registry, viewportMaxWidth: 1200 }),
    { minWidth: 260, maxWidth: 640 },
  );
  assert.deepEqual(
    resolveActiveRightPaneBounds({ activeTab: { id: 'u', kind: 'unregistered' }, registry, viewportMaxWidth: 1200 }),
    { minWidth: 300, maxWidth: 960 },
  );
});
