import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkCodeRules, codeRuleViolations } from './check-code-rules.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

async function withTempRepo(files, run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-code-rules-'));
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

const emptyBaseline = JSON.stringify({
  maxTestLines: 800,
  deepImports: [],
  oversizedTests: {},
  sourceReadTests: [],
});

test('check-code-rules：当前仓库实测通过', () => {
  assert.deepEqual(codeRuleViolations(repoRoot), []);
});

test('check-code-rules：esbuild metafile 硬拦 DAG 违规、幽灵依赖（含动态 import）与新增跨包深链', async () => {
  const bad = await withTempRepo({
    'scripts/code-rules-baseline.json': emptyBaseline,
    'packages/schema/package.json': { name: '@miyoo/schema', dependencies: {} },
    'packages/server/package.json': { name: '@miyoo/server', dependencies: { '@miyoo/schema': '0.1.0' } },
    'packages/canvas/package.json': { name: '@miyoo/canvas', dependencies: { '@miyoo/schema': '0.1.0' } },
    'packages/schema/src/bad-pkg.mjs': "import { x } from '@miyoo/canvas';\nexport { x };\n",
    'packages/schema/src/bad-rel.mjs': "import { y } from '../../server/src/y.mjs';\nexport { y };\n",
    'packages/server/src/deep.mjs': "import { z } from '../../canvas/src/ui/z.mjs';\nexport { z };\n",
    'packages/canvas/src/dag-bad.jsx': "const m = await import('@miyoo/server');\nexport { m };\n",
    'packages/server/src/ghost.mjs': "import chalk from 'chalk';\nexport { chalk };\n",
  }, dir => codeRuleViolations(dir));

  assert.ok(bad.some(e => e.includes('[@miyoo/schema 反向依赖]') && e.includes('bad-pkg.mjs')));
  assert.ok(bad.some(e => e.includes('[@miyoo/schema 反向依赖]') && e.includes('bad-rel.mjs')));
  assert.ok(bad.some(e => e.includes('[跨包深链]') && e.includes('deep.mjs')));
  assert.ok(bad.some(e => e.includes('[包依赖 DAG]') && e.includes('dag-bad.jsx') && e.includes('@miyoo/server')));
  assert.ok(bad.some(e => e.includes('[幽灵依赖]') && e.includes('ghost.mjs') && e.includes('chalk')));

  const ok = await withTempRepo({
    'scripts/code-rules-baseline.json': emptyBaseline,
    'packages/schema/package.json': { name: '@miyoo/schema', dependencies: {} },
    'packages/server/package.json': { name: '@miyoo/server', dependencies: { '@miyoo/schema': '0.1.0' } },
    'packages/schema/src/ok.mjs': "import path from 'node:path';\nexport { path };\n",
    'packages/server/src/ok.mjs': "import { foo } from '@miyoo/schema';\nexport { foo };\n",
  }, dir => codeRuleViolations(dir));
  assert.deepEqual(ok, []);
});

test('check-code-rules：相对路径跨包引用先硬拦 DAG（不可 --allow-new-exemption 绕过）并拦截全子路径深链', async () => {
  await withTempRepo({
    'scripts/code-rules-baseline.json': emptyBaseline,
    'packages/canvas/package.json': { name: '@miyoo/canvas', dependencies: { '@miyoo/schema': '0.1.0' } },
    'packages/server/package.json': { name: '@miyoo/server', dependencies: { '@miyoo/schema': '0.1.0' } },
    // 违反 DAG（canvas -> server），且为非 src 子路径
    'packages/canvas/src/ui/rel-dag.mjs': "import s from '../../../server/dist/server.mjs';\nexport { s };\n",
    // 符合 DAG（server -> schema），但走相对路径非 src 子路径
    'packages/server/src/rel-subpath.mjs': "import pkg from '../../schema/package.json';\nexport { pkg };\n",
  }, dir => {
    const violations = codeRuleViolations(dir);
    assert.ok(violations.some(e => e.includes('[包依赖 DAG]') && e.includes('rel-dag.mjs') && e.includes('@miyoo/server')));
    assert.ok(violations.some(e => e.includes('[跨包深链]') && e.includes('rel-dag.mjs')));
    assert.ok(violations.some(e => e.includes('[跨包深链]') && e.includes('rel-subpath.mjs')));

    // 即使显式 --allow-new-exemption，DAG 违规仍硬拦不可绕过
    const exemptRes = checkCodeRules(dir, { update: true, allowNewExemption: true });
    assert.ok(exemptRes.errors.some(e => e.includes('[包依赖 DAG]') && e.includes('rel-dag.mjs')));
  });
});

test('check-code-rules：拦截超 800 行测试、硬编码 schemaVersion、源码读取正则测试与 test/it/describe skip/only', async () => {
  const over800 = Array.from({ length: 801 }, (_, i) => `// line ${i + 1}`).join('\n') + '\n';
  const badSchemaVer = `"schema${'Version'}": "${'0.1'}.0"`;
  const bad = await withTempRepo({
    'scripts/code-rules-baseline.json': emptyBaseline,
    'packages/server/test/big.test.mjs': over800,
    'packages/server/test/ver.test.mjs': `const doc = { ${badSchemaVer} };\n`,
    'packages/server/test/skipped.test.mjs': `test.${'skip'}('broken', () => {});\n`,
    'packages/server/test/focused.test.mjs': `describe.${'only'}('focus', () => { it.${'only'}('a', () => {}); });\n`,
    'packages/canvas/test/ui/css-check.test.mjs': [
      "import { readFileSync } from 'node:fs';",
      "const css = readFileSync(new URL('../../src/tokens.css', import.meta.url), 'utf8');",
      'assert.match(css, /--foo/);',
    ].join('\n'),
  }, dir => codeRuleViolations(dir));

  assert.ok(bad.some(e => e.includes('[单测体量]') && e.includes('big.test.mjs')));
  assert.ok(bad.some(e => e.includes('[硬编码 schemaVersion]') && e.includes('ver.test.mjs')));
  assert.ok(bad.some(e => e.includes('[禁用 skip/only]') && e.includes('skipped.test.mjs')));
  assert.ok(bad.some(e => e.includes('[禁用 skip/only]') && e.includes('focused.test.mjs')));
  assert.ok(bad.some(e => e.includes('[行为测试]') && e.includes('css-check.test.mjs')));
});

test('check-code-rules：单向棘轮（--update 严禁新增 key 或上调阈值，仅允许下调/清零；--allow-new-exemption 才可新增）', async () => {
  const baselineWithEntry = JSON.stringify({
    maxTestLines: 800,
    deepImports: ['packages/server/src/legacy.mjs -> ../../canvas/src/legacy.mjs'],
    oversizedTests: {
      'packages/server/test/legacy.test.mjs': 850,
      'packages/server/test/shrunk.test.mjs': 900,
    },
    sourceReadTests: ['packages/canvas/test/ui/legacy-css.test.mjs'],
  });
  const lines = n => Array.from({ length: n }, (_, i) => `// ${i}`).join('\n') + '\n';

  await withTempRepo({
    'scripts/code-rules-baseline.json': baselineWithEntry,
    'packages/server/src/legacy.mjs': "import { a } from '../../canvas/src/legacy.mjs';\nexport { a };\n",
    'packages/server/src/new-deep.mjs': "import { b } from '../../schema/src/new.mjs';\nexport { b };\n",
    'packages/server/test/legacy.test.mjs': lines(851),
    'packages/server/test/shrunk.test.mjs': lines(820),
    'packages/server/test/new-big.test.mjs': lines(810),
    'packages/canvas/test/ui/legacy-css.test.mjs': "const s = readFileSync('../../src/a.css'); assert.match(s, /x/);\n",
  }, async dir => {
    // 普通 --update：下调 shrunk.test.mjs，但不新增 new-deep/new-big，不上调 legacy.test.mjs
    const res = checkCodeRules(dir, { update: true });
    assert.equal(res.changed, true);
    assert.ok(res.errors.some(e => e.includes('[跨包深链]') && e.includes('new-deep.mjs')));
    assert.ok(res.errors.some(e => e.includes('基线测试文件超限（只降不增）') && e.includes('legacy.test.mjs')));
    assert.ok(res.errors.some(e => e.includes('[单测体量]') && e.includes('new-big.test.mjs')));

    const saved = JSON.parse(await readFile(path.join(dir, 'scripts/code-rules-baseline.json'), 'utf8'));
    assert.deepEqual(saved.deepImports, ['packages/server/src/legacy.mjs -> ../../canvas/src/legacy.mjs']);
    assert.deepEqual(saved.oversizedTests, {
      'packages/server/test/legacy.test.mjs': 850,
      'packages/server/test/shrunk.test.mjs': 820,
    });

    // 显式 --allow-new-exemption 可新增 key，但仍严禁上调 legacy.test.mjs
    const resAllow = checkCodeRules(dir, { update: true, allowNewExemption: true });
    assert.ok(resAllow.errors.some(e => e.includes('基线测试文件超限（只降不增）')));
    assert.ok(!resAllow.errors.some(e => e.includes('new-deep.mjs')));
    assert.ok(!resAllow.errors.some(e => e.includes('new-big.test.mjs')));
    const savedAllow = JSON.parse(await readFile(path.join(dir, 'scripts/code-rules-baseline.json'), 'utf8'));
    assert.ok(savedAllow.deepImports.includes('packages/server/src/new-deep.mjs -> ../../schema/src/new.mjs'));
    assert.equal(savedAllow.oversizedTests['packages/server/test/new-big.test.mjs'], 810);
    assert.equal(savedAllow.oversizedTests['packages/server/test/legacy.test.mjs'], 850);
  });
});
