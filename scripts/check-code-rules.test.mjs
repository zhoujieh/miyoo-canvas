import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
      await writeFile(full, content, 'utf8');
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

test('check-code-rules：硬拦 @miyoo/schema 反向依赖与新增跨包深链引用', async () => {
  const bad = await withTempRepo({
    'scripts/code-rules-baseline.json': emptyBaseline,
    'packages/schema/src/bad-pkg.mjs': "import { x } from '@miyoo/canvas';\nexport { x };\n",
    'packages/schema/src/bad-rel.mjs': "import { y } from '../../server/src/y.mjs';\nexport { y };\n",
    'packages/server/src/deep.mjs': "import { z } from '../../canvas/src/ui/z.mjs';\nexport { z };\n",
  }, dir => codeRuleViolations(dir));

  assert.ok(bad.some(e => e.includes('[@miyoo/schema 反向依赖]') && e.includes('bad-pkg.mjs')));
  assert.ok(bad.some(e => e.includes('[@miyoo/schema 反向依赖]') && e.includes('bad-rel.mjs')));
  assert.ok(bad.some(e => e.includes('[跨包深链]') && e.includes('deep.mjs')));

  const ok = await withTempRepo({
    'scripts/code-rules-baseline.json': emptyBaseline,
    'packages/schema/src/ok.mjs': "import path from 'node:path';\nexport { path };\n",
    'packages/server/src/ok.mjs': "import { foo } from '@miyoo/schema';\nexport { foo };\n",
  }, dir => codeRuleViolations(dir));
  assert.deepEqual(ok, []);
});

test('check-code-rules：拦截新增超 800 行测试、硬编码 schemaVersion 与源码读取正则测试', async () => {
  const over800 = Array.from({ length: 801 }, (_, i) => `// line ${i + 1}`).join('\n') + '\n';
  const badSchemaVer = `"schema${'Version'}": "${'0.1'}.0"`;
  const bad = await withTempRepo({
    'scripts/code-rules-baseline.json': emptyBaseline,
    'packages/server/test/big.test.mjs': over800,
    'packages/server/test/ver.test.mjs': `const doc = { ${badSchemaVer} };\n`,
    'packages/canvas/test/ui/css-check.test.mjs': [
      "import { readFileSync } from 'node:fs';",
      "const css = readFileSync(new URL('../../src/tokens.css', import.meta.url), 'utf8');",
      'assert.match(css, /--foo/);',
    ].join('\n'),
  }, dir => codeRuleViolations(dir));

  assert.ok(bad.some(e => e.includes('[单测体量]') && e.includes('big.test.mjs')));
  assert.ok(bad.some(e => e.includes('[硬编码 schemaVersion]') && e.includes('ver.test.mjs')));
  assert.ok(bad.some(e => e.includes('[行为测试]') && e.includes('css-check.test.mjs')));
});

test('check-code-rules：放行 scripts 门禁测试与 design-tokens.test.mjs，支持基线只降不增', async () => {
  const baselineWithEntry = JSON.stringify({
    maxTestLines: 800,
    deepImports: ['packages/server/src/legacy.mjs -> ../../canvas/src/legacy.mjs'],
    oversizedTests: { 'packages/server/test/legacy.test.mjs': 850 },
    sourceReadTests: ['packages/canvas/test/ui/legacy-css.test.mjs'],
  });
  const lines850 = Array.from({ length: 850 }, (_, i) => `// ${i}`).join('\n') + '\n';
  const ok = await withTempRepo({
    'scripts/code-rules-baseline.json': baselineWithEntry,
    'packages/server/src/legacy.mjs': "import { a } from '../../canvas/src/legacy.mjs';\nexport { a };\n",
    'packages/server/test/legacy.test.mjs': lines850,
    'packages/canvas/test/ui/legacy-css.test.mjs': "const s = readFileSync('../../src/a.css'); assert.match(s, /x/);\n",
    'packages/canvas/test/ui/design-tokens.test.mjs': "const s = readFileSync('../../src/tokens.css'); assert.match(s, /x/);\n",
    'scripts/my-gate.test.mjs': "const s = readFileSync('packages/canvas/src/a.css'); assert.match(s, /x/);\n",
  }, dir => checkCodeRules(dir).errors);
  assert.deepEqual(ok, []);

  const lines851 = lines850 + '// extra\n';
  const grown = await withTempRepo({
    'scripts/code-rules-baseline.json': baselineWithEntry,
    'packages/server/src/legacy.mjs': "import { a } from '../../canvas/src/legacy.mjs';\nexport { a };\n",
    'packages/server/test/legacy.test.mjs': lines851,
    'packages/canvas/test/ui/legacy-css.test.mjs': "const s = readFileSync('../../src/a.css'); assert.match(s, /x/);\n",
  }, dir => codeRuleViolations(dir));
  assert.ok(grown.some(e => e.includes('基线测试文件超限（只降不增）')));
});
