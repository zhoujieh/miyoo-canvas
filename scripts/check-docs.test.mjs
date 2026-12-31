import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { docGovernanceViolations } from './check-docs.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

async function withTempDocsRepo(files, run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-docs-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content, 'utf8');
    }
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('实测 当前仓库文档治理、DESIGN 预算与 Token 同步检查通过', () => {
  assert.deepEqual(docGovernanceViolations(repoRoot), []);
});

test('拦截 --strict-legacy 可精准检出 docs/tasks/ 与 docs/results/ 中的本机路径残留，正常路径通过', async () => {
  const sampleHome = '/' + 'Users' + '/alice/workspace';
  const samplePrivTmp = '/' + 'private' + '/tmp/demo';

  const legacyErrors = await withTempDocsRepo({
    'AGENTS.md': '# 规则\n',
    'docs/tasks/canvas/任务书-P99本机路径.md': `工作区路径：${sampleHome}\n`,
    'docs/results/runtime-mcp/P99结果.md': `临时目录：${samplePrivTmp}\n`,
  }, dir => docGovernanceViolations(dir, { strictLegacy: true }));

  assert.ok(legacyErrors.some(e => e.includes('历史文档出现本机用户目录前缀：docs/tasks/canvas/任务书-P99本机路径.md')));
  assert.ok(legacyErrors.some(e => e.includes('历史文档出现本机临时路径：docs/results/runtime-mcp/P99结果.md')));
  assert.equal(legacyErrors.length, 2);

  const cleanErrors = await withTempDocsRepo({
    'AGENTS.md': '# 规则\n',
    'docs/tasks/canvas/任务书-P99正常路径.md': '工作区路径：<repo-root>\n',
    'docs/results/runtime-mcp/P99正常结果.md': '临时目录：<tmp-dir>\n',
  }, dir => docGovernanceViolations(dir, { strictLegacy: true }));
  assert.deepEqual(cleanErrors, []);
});

test('拦截 指针不同步、非白名单目录、文档断链、Token 缺失、超限与未登记环境变量，修正后通过', async () => {
  const validDesign = [
    '---',
    'colors:',
    '  canvas: "#F2F2F4"',
    'rounded:',
    '  sm: 4px',
    'spacing:',
    '  grid-gap: 8px',
    'motion:',
    '  fast:',
    '    duration: 120ms',
    '---',
    '# Design',
    '见 @规格/sample.md',
  ].join('\n');

  const bad = await withTempDocsRepo({
    'AGENTS.md': '见 [缺失链接](docs/missing.md)\n',
    'CLAUDE.md': '@AGENTS.md\n',
    'GEMINI.md': '# mismatch\n',
    'docs/README.md': '# docs\n',
    'docs/extra.md': '# stray\n',
    'docs/unknown-role/foo.md': '# unknown\n',
    'docs/results/canvas/shot.png': 'binary',
    'docs/tasks/canvas/任务书-P99示例A.md': '# a\n',
    'docs/tasks/canvas/任务书-P99示例B.md': '# b\n',
    'docs/conventions/canvas/DESIGN.md': validDesign + '\n@规格/missing-spec.md\n',
    'docs/conventions/canvas/规格/sample.md': 'x'.repeat(8001),
    'packages/canvas/src/tokens.css': ':root { --colors-canvas: #F2F2F4; --rounded-sm: 4px; }\n',
    'packages/server/src/sample.mjs': 'export const v = process.env.MIYOO_UNREGISTERED_VAR;\n',
  }, dir => docGovernanceViolations(dir));

  assert.ok(bad.some(e => e.includes('GEMINI.md 必须以 @AGENTS.md 开头')));
  assert.ok(bad.some(e => e.includes('CLAUDE.md 与 GEMINI.md 内容不一致')));
  assert.ok(bad.some(e => e.includes('docs/extra.md')));
  assert.ok(bad.some(e => e.includes('docs/unknown-role')));
  assert.ok(bad.some(e => e.includes('docs/results/canvas/shot.png')));
  assert.ok(bad.some(e => e.includes('阶段编号 P99（实现任务书）重复')));
  assert.ok(bad.some(e => e.includes('@规格/missing-spec.md')));
  assert.ok(bad.some(e => e.includes('超过 8000 字符上限')));
  assert.ok(bad.some(e => e.includes('--spacing-grid-gap / --grid-gap')));
  assert.ok(bad.some(e => e.includes('--motion-fast')));
  assert.ok(bad.some(e => e.includes('文档链接断链：AGENTS.md')));
  assert.ok(bad.some(e => e.includes('MIYOO_UNREGISTERED_VAR')));

  const fixed = await withTempDocsRepo({
    'AGENTS.md': '见 [目录](docs/README.md)\n',
    'CLAUDE.md': '@AGENTS.md\n',
    'GEMINI.md': '@AGENTS.md\n',
    'docs/README.md': '# docs\n',
    'docs/results/canvas/P99结果.md': '# ok\n',
    'docs/tasks/canvas/任务书-P99示例.md': '# ok\n',
    'docs/conventions/canvas/DESIGN.md': validDesign + '\n',
    'docs/conventions/canvas/规格/sample.md': '# ok\n',
    'packages/canvas/src/tokens.css': ':root { --colors-canvas: #F2F2F4; --rounded-sm: 4px; --grid-gap: 8px; --motion-fast: 120ms; }\n',
    'packages/server/src/sample.mjs': 'export const v = process.env.MIYOO_HOME;\n',
  }, dir => docGovernanceViolations(dir));
  assert.deepEqual(fixed, []);
});

test('允许移除索引和单个或全部指针，保留文档仍核查链接与环境变量', async () => {
  for (const files of [{}, { 'CLAUDE.md': '@AGENTS.md' }]) {
    assert.deepEqual(await withTempDocsRepo({ ...files, 'AGENTS.md': '# 规则',
      'scripts/preview.mjs': 'process.env.MIYOO_HOME' }, dir => docGovernanceViolations(dir)), []);
  }
  const errors = await withTempDocsRepo({
    'GEMINI.md': '@AGENTS.md',
    'README.md': '[越界](../foo.md) [移除](docs/README.md)',
    'scripts/preview.mjs': 'process.env.MIYOO_UNKNOWN',
  }, dir => docGovernanceViolations(dir));
  for (const reason of ['目标 AGENTS.md 缺失', '越界', '断链', 'MIYOO_UNKNOWN']) {
    assert.ok(errors.some(error => error.includes(reason)), reason);
  }
});

test('双指针均删除后仍要求根 AGENTS.md 存在且有内容', async () => {
  for (const files of [{}, { 'AGENTS.md': '  \n' }]) {
    const errors = await withTempDocsRepo(files, dir => docGovernanceViolations(dir));
    assert.ok(errors.some(e => e.includes('AGENTS.md')));
  }
});

test('跳过 .DS_Store 与 Thumbs.db 等系统元数据文件，同时仍拦截真实非法文件', async () => {
  const cleanFiles = {
    'AGENTS.md': '# 规则\n',
    'docs/.DS_Store': 'finder-meta',
    'docs/tasks/.DS_Store': 'finder-meta',
    'docs/results/canvas/.DS_Store': 'finder-meta',
    'docs/release/.DS_Store': 'finder-meta',
    'docs/results/canvas/Thumbs.db': 'thumbs-meta',
  };
  assert.deepEqual(await withTempDocsRepo(cleanFiles, dir => docGovernanceViolations(dir)), []);
  assert.deepEqual(await withTempDocsRepo(cleanFiles, dir => docGovernanceViolations(dir, { strictLegacy: true })), []);

  const badErrors = await withTempDocsRepo({
    ...cleanFiles,
    'docs/extra.md': '# stray\n',
    'docs/results/canvas/shot.png': 'binary',
  }, dir => docGovernanceViolations(dir));
  assert.ok(badErrors.some(e => e.includes('docs/extra.md')));
  assert.ok(badErrors.some(e => e.includes('docs/results/canvas/shot.png')));
  assert.equal(badErrors.length, 2);
});

test('支持 docs/architecture/ 白名单与 200 行上限，拦截已删除旧白名单条目及文档中不存在的仓库路径', async () => {
  const overLimit = Array.from({ length: 201 }, (_, i) => `第 ${i + 1} 行`).join('\n') + '\n';
  const bad = await withTempDocsRepo({
    'AGENTS.md': '# 规则\n',
    'docs/architecture/架构与功能地图.md': [
      overLimit.trimEnd(),
      '入口：`packages/server/src/changes.mjs` 与 `packages/server/src/not-exist.mjs`',
      '相对链接：[缺失](../../packages/mcp/src/missing-tool.mjs)',
    ].join('\n'),
    'docs/conventions/canvas/DESIGN.md': '参考 `packages/canvas/src/missing-tokens.css`。\n',
    'docs/conventions/命名规范.md': '# legacy\n',
    'docs/conventions/分支与工作树管理约定.md': '# legacy\n',
    'packages/server/src/changes.mjs': 'export {};\n',
  }, dir => docGovernanceViolations(dir));

  assert.ok(bad.some(e => e.includes('架构文档超过 200 行上限') && e.includes('docs/architecture/架构与功能地图.md')));
  assert.ok(bad.some(e => e.includes('文档引用路径不存在：docs/architecture/架构与功能地图.md') && e.includes('packages/server/src/not-exist.mjs')));
  assert.ok(bad.some(e => e.includes('文档链接断链：docs/architecture/架构与功能地图.md')));
  assert.ok(bad.some(e => e.includes('文档引用路径不存在：docs/conventions/canvas/DESIGN.md') && e.includes('packages/canvas/src/missing-tokens.css')));
  assert.ok(bad.some(e => e.includes('docs/conventions/命名规范.md')));
  assert.ok(bad.some(e => e.includes('docs/conventions/分支与工作树管理约定.md')));

  const exactly200 = Array.from({ length: 198 }, (_, i) => `说明 ${i + 1}`).join('\n');
  const ok = await withTempDocsRepo({
    'AGENTS.md': '# 规则\n',
    'docs/architecture/架构与功能地图.md': [
      exactly200,
      '入口：`packages/server/src/changes.mjs` 与 `packages/canvas/src/workspace/`',
      '相对链接：[令牌](../../packages/canvas/src/tokens.css)',
    ].join('\n') + '\n',
    'docs/conventions/canvas/DESIGN.md': '参考 [`packages/canvas/src/tokens.css`](../../../packages/canvas/src/tokens.css)。\n',
    'packages/server/src/changes.mjs': 'export {};\n',
    'packages/canvas/src/workspace/model.mjs': 'export {};\n',
    'packages/canvas/src/tokens.css': ':root {}\n',
  }, dir => docGovernanceViolations(dir));

  assert.deepEqual(ok, []);
});

test('check-docs：补扫 .ts/.tsx 中的未登记 MIYOO_* 环境变量并拒绝已清理的历史根文件白名单', async () => {
  const bad = await withTempDocsRepo({
    'AGENTS.md': '# 规则\n',
    'packages/plugin/panels/panel.tsx': 'export const flag = process.env.MIYOO_TS_UNREGISTERED;\n',
    'docs/plan/方案v5.md': '# old\n',
  }, dir => docGovernanceViolations(dir));
  assert.ok(bad.some(e => e.includes('panel.tsx -> MIYOO_TS_UNREGISTERED')));
  assert.ok(bad.some(e => e.includes('docs/plan/方案v5.md')));
});

test('check-docs：拦截 AGENTS.md 超 120 行或超 6000 字符，并放行 engineering 模块目录', async () => {
  const overLines = Array.from({ length: 121 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  const badLines = await withTempDocsRepo({
    'AGENTS.md': overLines,
  }, dir => docGovernanceViolations(dir));
  assert.ok(badLines.some(e => e.includes('AGENTS.md 超过 120 行上限（121 行）')));

  const overChars = '规'.repeat(6001) + '\n';
  const badChars = await withTempDocsRepo({
    'AGENTS.md': overChars,
  }, dir => docGovernanceViolations(dir));
  assert.ok(badChars.some(e => e.includes('AGENTS.md 超过 6000 字符上限（6002 字符）')));

  const exactly120 = Array.from({ length: 120 }, (_, i) => `r${i + 1}`).join('\n') + '\n';
  const ok = await withTempDocsRepo({
    'AGENTS.md': exactly120,
    'docs/conventions/engineering/testing.md': '# testing\n',
  }, dir => docGovernanceViolations(dir));
  assert.deepEqual(ok, []);

  const okChars = await withTempDocsRepo({
    'AGENTS.md': '规'.repeat(6000),
  }, dir => docGovernanceViolations(dir));
  assert.deepEqual(okChars, []);
});

test('check-docs：拦截架构地图漏登记 packages/canvas/src/* 与 packages/server/src/domains/* 一级子目录', async () => {
  const bad = await withTempDocsRepo({
    'AGENTS.md': '# 规则\n',
    'docs/architecture/架构与功能地图.md': '# 地图\n已登记 `packages/canvas/src/ui/` 与 `packages/server/src/domains/kernel/`\n',
    'packages/canvas/src/ui/button.jsx': 'export {};\n',
    'packages/canvas/src/unlisted-mod/index.jsx': 'export {};\n',
    'packages/server/src/domains/kernel/index.mjs': 'export {};\n',
    'packages/server/src/domains/unlisted-domain/index.mjs': 'export {};\n',
  }, dir => docGovernanceViolations(dir));

  assert.ok(bad.some(e => e.includes('packages/canvas/src/unlisted-mod')), JSON.stringify(bad));
  assert.ok(bad.some(e => e.includes('packages/server/src/domains/unlisted-domain')), JSON.stringify(bad));
  assert.ok(!bad.some(e => e.includes('packages/canvas/src/ui')), JSON.stringify(bad));
  assert.ok(!bad.some(e => e.includes('packages/server/src/domains/kernel')), JSON.stringify(bad));
});
