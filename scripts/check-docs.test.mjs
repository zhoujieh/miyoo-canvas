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

test('实测 --strict-legacy 可核查出基线历史文档中已登记的本机路径残留', () => {
  const legacyErrors = docGovernanceViolations(repoRoot, { strictLegacy: true });
  assert.ok(legacyErrors.some(e => e.includes('docs/tasks/canvas/任务书-P5a框架重构与Stitch视觉升级.md')));
  assert.ok(legacyErrors.some(e => e.includes('docs/tasks/runtime-mcp/任务书-P22演示命令-预览接入真实页面.md')));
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
    'docs/conventions/命名规范.md': '- `MIYOO_HOME`\n',
    'docs/conventions/canvas/DESIGN.md': validDesign + '\n@规格/missing-spec.md\n',
    'docs/conventions/canvas/规格/sample.md': 'x'.repeat(8001),
    'packages/canvas/src/tokens.css': ':root { --colors-canvas: #F2F2F4; --rounded-sm: 4px; }\n',
    'packages/server/sample.mjs': 'export const v = process.env.MIYOO_UNREGISTERED_VAR;\n',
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
    'docs/conventions/命名规范.md': '- `MIYOO_REGISTERED_VAR`\n',
    'docs/conventions/canvas/DESIGN.md': validDesign + '\n',
    'docs/conventions/canvas/规格/sample.md': '# ok\n',
    'packages/canvas/src/tokens.css': ':root { --colors-canvas: #F2F2F4; --rounded-sm: 4px; --grid-gap: 8px; --motion-fast: 120ms; }\n',
    'packages/server/sample.mjs': 'export const v = process.env.MIYOO_REGISTERED_VAR;\n',
  }, dir => docGovernanceViolations(dir));
  assert.deepEqual(fixed, []);
});

test('允许移除索引和单个或全部指针，保留文档仍核查链接与环境变量', async () => {
  for (const files of [{}, { 'CLAUDE.md': '@AGENTS.md' }]) {
    assert.deepEqual(await withTempDocsRepo({ ...files, 'AGENTS.md': '# 规则',
      'scripts/demo.mjs': 'process.env.MIYOO_HOME' }, dir => docGovernanceViolations(dir)), []);
  }
  const errors = await withTempDocsRepo({
    'GEMINI.md': '@AGENTS.md',
    'README.md': '[越界](../foo.md) [移除](docs/README.md)',
    'scripts/demo.mjs': 'process.env.MIYOO_UNKNOWN',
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
