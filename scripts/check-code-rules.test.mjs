import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkAddedDiffRules, checkCodeRules, codeRuleViolations } from './check-code-rules.mjs';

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
    'packages/server/src/domains/kernel/ok.mjs': "import { foo } from '@miyoo/schema';\nexport { foo };\n",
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
    deepImports: ['packages/server/src/domains/kernel/legacy.mjs -> ../../../../canvas/src/legacy.mjs'],
    oversizedTests: {
      'packages/server/test/legacy.test.mjs': 850,
      'packages/server/test/shrunk.test.mjs': 900,
    },
    sourceReadTests: ['packages/canvas/test/ui/legacy-css.test.mjs'],
  });
  const lines = n => Array.from({ length: n }, (_, i) => `// ${i}`).join('\n') + '\n';

  await withTempRepo({
    'scripts/code-rules-baseline.json': baselineWithEntry,
    'packages/server/src/domains/kernel/legacy.mjs': "import { a } from '../../../../canvas/src/legacy.mjs';\nexport { a };\n",
    'packages/server/src/domains/kernel/new-deep.mjs': "import { b } from '../../../../schema/src/new.mjs';\nexport { b };\n",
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
    assert.deepEqual(saved.deepImports, ['packages/server/src/domains/kernel/legacy.mjs -> ../../../../canvas/src/legacy.mjs']);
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
    assert.ok(savedAllow.deepImports.includes('packages/server/src/domains/kernel/new-deep.mjs -> ../../../../schema/src/new.mjs'));
    assert.equal(savedAllow.oversizedTests['packages/server/test/new-big.test.mjs'], 810);
    assert.equal(savedAllow.oversizedTests['packages/server/test/legacy.test.mjs'], 850);
  });
});

test('checkAddedDiffRules：拦截 4 类增量违规（只扫新增 + 行），放行合法改动与豁免文件', () => {
  const astryxCls = '.astryx' + '-button';
  const portA = '476' + '31';
  const portB = '476' + '32';
  const absHome = '/' + 'Users' + '/alice/demo.mjs';
  const absTmp = '/' + 'private' + '/tmp/scratch.json';
  const hexColor = '#' + 'ff00aa';
  const radiusCss = 'border-' + 'radius: 8px;';
  const radiusJsx = 'border' + "Radius: '12px'";
  const promptText = '<div>' + 'prompt: hello</div>';
  const longHash = 'a1b2c3d4' + 'e5f6a7b8' + 'c9d0e1f2';

  const badDiff = [
    '+++ b/packages/canvas/src/ui/custom.css',
    '@@ -1,0 +1,2 @@',
    `+${astryxCls} { display: flex; }`,
    '+color: var(--colors-text);',
    '+++ b/packages/server/test/port.test.mjs',
    '@@ -1,0 +1,2 @@',
    `+const p1 = ${portA};`,
    `+const p2 = ${portB};`,
    '+++ b/packages/server/src/path-leak.mjs',
    '@@ -1,0 +1,2 @@',
    `+const a = '${absHome}';`,
    `+const b = '${absTmp}';`,
    '+++ b/packages/canvas/src/inspector/card.jsx',
    '@@ -1,0 +1,4 @@',
    `+const color = '${hexColor}';`,
    `+const style = { ${radiusJsx} };`,
    `+const view = ${promptText};`,
    `+const id = '${longHash}';`,
    '+++ b/packages/canvas/src/inspector/card.css',
    '@@ -1,0 +1,1 @@',
    `+.card { ${radiusCss} }`,
  ].join('\n');

  const errors = checkAddedDiffRules(badDiff);
  assert.ok(errors.some(e => e.includes('[私有样式覆盖]') && e.includes('custom.css:1')));
  assert.ok(errors.some(e => e.includes('[固定预览端口]') && e.includes('port.test.mjs:1')));
  assert.ok(errors.some(e => e.includes('[固定预览端口]') && e.includes('port.test.mjs:2')));
  assert.ok(errors.some(e => e.includes('[本机绝对路径]') && e.includes('path-leak.mjs:1')));
  assert.ok(errors.some(e => e.includes('[本机绝对路径]') && e.includes('path-leak.mjs:2')));
  assert.ok(errors.some(e => e.includes('[画布硬编码色值]') && e.includes('card.jsx:1')));
  assert.ok(errors.some(e => e.includes('[画布硬编码圆角]') && e.includes('card.jsx:2')));
  assert.ok(errors.some(e => e.includes('[内部字段裸露]') && e.includes('card.jsx:3')));
  assert.ok(errors.some(e => e.includes('[内部字段裸露]') && e.includes('card.jsx:4')));
  assert.ok(errors.some(e => e.includes('[画布硬编码圆角]') && e.includes('card.css:1')));

  // 正向放行：删除行/上下文行、tokens.css、fixture 文件、var(--radius-...)、动态端口 0、对象键 prompt:
  const okDiff = [
    '+++ b/packages/canvas/src/tokens.css',
    '@@ -1,0 +1,2 @@',
    `+--colors-accent: ${hexColor};`,
    `+${radiusCss}`,
    '+++ b/packages/canvas/src/fixtures/demo-fixture.mjs',
    '@@ -1,0 +1,1 @@',
    `+export const sampleColor = '${hexColor}';`,
    '+++ b/packages/canvas/src/ui/ok.css',
    '@@ -1,0 +1,2 @@',
    `-${astryxCls} { display: block; }`,
    '+.ok { border-radius: var(--radius-md); color: var(--colors-text); }',
    '+++ b/packages/server/test/ok.test.mjs',
    '@@ -1,0 +1,1 @@',
    '+const port = 0;',
    '+++ b/packages/canvas/src/ui/ok.jsx',
    '@@ -1,0 +1,1 @@',
    '+const payload = { prompt: userText };',
  ].join('\n');

  assert.deepEqual(checkAddedDiffRules(okDiff), []);
  assert.deepEqual(checkAddedDiffRules(''), []);
});

test('反向拦截 5：Tarjan SCC 拦截包内循环依赖 + 同构边界锁拦截浏览器端导入 @miyoo/schema 根入口或 fs 子路径', async () => {
  const bad = await withTempRepo({
    'scripts/code-rules-baseline.json': emptyBaseline,
    'packages/canvas/package.json': { name: '@miyoo/canvas', dependencies: { '@miyoo/schema': '0.1.0' } },
    'packages/server/package.json': { name: '@miyoo/server', dependencies: { '@miyoo/schema': '0.1.0' } },
    'packages/server/src/a.mjs': "import { b } from './b.mjs';\nexport const a = b + 1;\n",
    'packages/server/src/b.mjs': "import { a } from './a.mjs';\nexport const b = a + 1;\n",
    'packages/canvas/src/bad-root-schema.mjs': "import { validate } from '@miyoo/schema';\nexport { validate };\n",
    'packages/server/src/bridge/bad-store-schema.js': "import { read } from '@miyoo/schema/store';\nexport { read };\n",
  }, dir => codeRuleViolations(dir));

  assert.ok(
    bad.some(e => e.includes('[循环依赖]') && e.includes('packages/server/src/a.mjs') && e.includes('packages/server/src/b.mjs')),
    JSON.stringify(bad),
  );
  assert.ok(
    bad.some(e => e.includes('[同构边界]') && e.includes('packages/canvas/src/bad-root-schema.mjs') && e.includes('@miyoo/schema')),
    JSON.stringify(bad),
  );
  assert.ok(
    bad.some(e => e.includes('[同构边界]') && e.includes('packages/server/src/bridge/bad-store-schema.js') && e.includes('@miyoo/schema/store')),
    JSON.stringify(bad),
  );
});

test('反向拦截 6：禁止测试借 esbuild outputFiles[0].text 做正则或 includes 匹配源码，放行 base64 动态执行', async () => {
  const bad = await withTempRepo({
    'scripts/code-rules-baseline.json': emptyBaseline,
    'packages/canvas/package.json': { name: '@miyoo/canvas', dependencies: {} },
    'packages/canvas/test/direct-match.test.mjs': "assert.match(built.outputFiles[0].text, /secretFn/);\n",
    'packages/canvas/test/alias-includes.test.mjs': "const bundle = result.outputFiles[0].text;\nassert.ok(bundle.includes('fooBar'));\n",
    'packages/canvas/test/ok-exec.test.mjs': "const code = result.outputFiles[0].text;\nawait import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);\n",
  }, dir => codeRuleViolations(dir));

  assert.ok(
    bad.some(e => e.includes('[行为测试]') && e.includes('direct-match.test.mjs')),
    JSON.stringify(bad),
  );
  assert.ok(
    bad.some(e => e.includes('[行为测试]') && e.includes('alias-includes.test.mjs')),
    JSON.stringify(bad),
  );
  assert.ok(
    !bad.some(e => e.includes('ok-exec.test.mjs')),
    JSON.stringify(bad),
  );
});

test('反向拦截 7：knip.json 完整覆盖 5 个工作区及动态入口且能真实拦截沙箱未引用导出', async () => {
  const knipConfig = JSON.parse(await readFile(path.join(repoRoot, 'knip.json'), 'utf8'));
  const requiredWorkspaces = ['.', 'packages/schema', 'packages/canvas', 'packages/server', 'packages/mcp', 'packages/plugin'];
  for (const ws of requiredWorkspaces) {
    assert.ok(knipConfig.workspaces?.[ws], `knip.json 缺少 workspace 配置：${ws}`);
  }
  assert.ok(knipConfig.workspaces['packages/canvas'].entry.includes('src/review/voice-browser-stt-worker.mjs'));
  assert.ok(knipConfig.workspaces['packages/canvas'].entry.includes('src/workspace.jsx'));
  assert.ok(knipConfig.workspaces['packages/server'].entry.includes('src/bridge/index.js'));
  assert.ok(knipConfig.workspaces['packages/plugin'].entry.includes('src/update-runner.mjs'));

  const { spawnSync } = await import('node:child_process');
  const knipBin = path.join(repoRoot, 'node_modules/knip/bin/knip.js');
  await withTempRepo({
    'package.json': { name: 'sandbox', type: 'module' },
    'knip.json': { entry: ['src/index.mjs'], project: ['src/**/*.mjs'] },
    'src/index.mjs': "import { used } from './util.mjs';\nconsole.log(used());\n",
    'src/util.mjs': "export function used() { return 1; }\nexport function deadUnused() { return 2; }\n",
  }, dir => {
    const run = spawnSync(process.execPath, [knipBin, '--no-progress', '--reporter', 'compact'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(run.status, 1, `knip 应拦截未引用导出，实际退出码 ${run.status}: ${run.stdout}${run.stderr}`);
    assert.match(`${run.stdout}\n${run.stderr}`, /deadUnused/);
  });
});

test('反向拦截 8（门禁 ①a）：跨包子路径白名单拦截 @miyoo/mcp 与 @miyoo/plugin 未授权跨包导入', async () => {
  const bad = await withTempRepo({
    'scripts/code-rules-baseline.json': emptyBaseline,
    'packages/canvas/package.json': { name: '@miyoo/canvas', dependencies: { '@miyoo/schema': '0.1.0' } },
    'packages/canvas/src/bad-host.mjs': "import { miyooHome } from '@miyoo/schema/host';\nexport { miyooHome };\n",
    'packages/mcp/package.json': { name: '@miyoo/mcp', dependencies: { '@miyoo/schema': '0.1.0', '@miyoo/server': '0.1.0' } },
    'packages/plugin/package.json': { name: '@miyoo/plugin', dependencies: { '@miyoo/schema': '0.1.0' } },
    'packages/mcp/src/rogue.mjs': "import { secret } from '@miyoo/server/internal-secret';\nexport { secret };\n",
    'packages/plugin/src/rogue.mjs': "import { m } from '@miyoo/schema/canvas-mutations';\nexport { m };\n",
    'packages/plugin/src/rogue-server.mjs': "import { RUNTIME_VERSION } from '@miyoo/server/version';\nexport { RUNTIME_VERSION };\n",
    'packages/plugin/src/ok.mjs': "import { miyooHome } from '@miyoo/schema/host';\nexport { miyooHome };\n",
  }, dir => codeRuleViolations(dir));

  assert.ok(
    bad.some(e => e.includes('packages/canvas/src/bad-host.mjs') && e.includes('@miyoo/schema/host')),
    JSON.stringify(bad),
  );

  assert.ok(
    bad.some(e => e.includes('[跨包子路径白名单]') && e.includes('packages/mcp/src/rogue.mjs') && e.includes('@miyoo/server/internal-secret')),
    JSON.stringify(bad),
  );
  assert.ok(
    bad.some(e => e.includes('[跨包子路径白名单]') && e.includes('packages/plugin/src/rogue.mjs') && e.includes('@miyoo/schema/canvas-mutations')),
    JSON.stringify(bad),
  );
  assert.ok(
    bad.some(e => e.includes('[包依赖 DAG]') && e.includes('packages/plugin/src/rogue-server.mjs') && e.includes('@miyoo/server/version')),
    JSON.stringify(bad),
  );
  assert.ok(
    !bad.some(e => e.includes('packages/plugin/src/ok.mjs')),
    JSON.stringify(bad),
  );
});

test('反向拦截 9（门禁 ①b）：拦截对 @miyoo/schema* / @miyoo/server* 导入符号套 /** @type {any} */ 强转并执行单文件棘轮', async () => {
  const bad = await withTempRepo({
    'scripts/code-rules-baseline.json': JSON.stringify({
      maxTestLines: 800,
      deepImports: [],
      circularDeps: [],
      crossPackageAnyCasts: {
        'packages/mcp/src/ratchet-grow.mjs': 1,
        'packages/mcp/src/ratchet-cleared.mjs': 1,
      },
      oversizedTests: {},
      sourceReadTests: [],
    }),
    'packages/server/package.json': { name: '@miyoo/server', dependencies: { '@miyoo/schema': '0.1.0' } },
    'packages/mcp/package.json': { name: '@miyoo/mcp', dependencies: { '@miyoo/schema': '0.1.0', '@miyoo/server': '0.1.0' } },
    'packages/server/src/domains/kernel/new-cast.mjs': "import { read } from '@miyoo/schema';\nexport const run = () => /** @type {any} */ (read)('a');\n",
    'packages/server/src/domains/kernel/ok-local.mjs': "import { read } from '@miyoo/schema';\nconst local = () => 1;\nexport const ok = () => /** @type {any} */ (local)() && read('a');\n",
    'packages/mcp/src/ratchet-grow.mjs': "import { localRequest } from '@miyoo/server/control';\nexport const a = () => /** @type {any} */ (localRequest)();\nexport const b = () => /** @type {any} */ (localRequest)();\n",
    'packages/mcp/src/ratchet-cleared.mjs': "import { localRequest } from '@miyoo/server/control';\nexport const a = () => localRequest();\n",
  }, dir => codeRuleViolations(dir));

  assert.ok(
    bad.some(e => e.includes('[跨包裸 any 强转]') && e.includes('packages/server/src/domains/kernel/new-cast.mjs') && e.includes('read@L2')),
    JSON.stringify(bad),
  );
  assert.ok(
    bad.some(e => e.includes('[跨包裸 any 强转]') && e.includes('packages/mcp/src/ratchet-grow.mjs') && e.includes('只减不增')),
    JSON.stringify(bad),
  );
  assert.ok(
    bad.some(e => e.includes('[跨包裸 any 强转]') && e.includes('packages/mcp/src/ratchet-cleared.mjs') && e.includes('已清零')),
    JSON.stringify(bad),
  );
  assert.ok(
    !bad.some(e => e.includes('packages/server/src/domains/kernel/ok-local.mjs')),
    JSON.stringify(bad),
  );
});

test('反向拦截 10（门禁 ②）：packages/server/package.json#exports 存在 0 外部引用的死子路径时精准拦截', async () => {
  const bad = await withTempRepo({
    'scripts/code-rules-baseline.json': emptyBaseline,
    'packages/server/package.json': {
      name: '@miyoo/server',
      dependencies: {},
      exports: {
        '.': './src/server.mjs',
        './control': './src/control.mjs',
        './dead-orphan': './src/dead-orphan.mjs',
      },
    },
    'packages/mcp/package.json': { name: '@miyoo/mcp', dependencies: { '@miyoo/server': '0.1.0' } },
    'packages/mcp/src/consumer.mjs': "// 注释提及 '@miyoo/server/dead-orphan' 不算真实引用\nimport { localRequest } from '@miyoo/server/control';\nexport { localRequest };\n",
  }, dir => codeRuleViolations(dir));

  assert.ok(
    bad.some(e => e.includes('[零死子路径]') && e.includes('./dead-orphan') && e.includes('@miyoo/server/dead-orphan')),
    JSON.stringify(bad),
  );
  assert.ok(
    !bad.some(e => e.includes('./control')),
    JSON.stringify(bad),
  );
});

test('反向拦截 11：根或 workspace scripts.test 调用 node --test 缺 test-guard-miyoo-home.mjs 时拦截', async () => {
  const bad = await withTempRepo({
    'scripts/code-rules-baseline.json': emptyBaseline,
    'package.json': {
      name: 'miyoo-canvas',
      workspaces: ['packages/server', 'packages/mcp'],
      scripts: { test: 'node --test scripts/*.test.mjs' },
    },
    'packages/server/package.json': {
      name: '@miyoo/server',
      scripts: { test: 'node build.mjs && node --test' },
    },
    'packages/mcp/package.json': {
      name: '@miyoo/mcp',
      scripts: { test: 'node --test --import ../../scripts/test-guard-miyoo-home.mjs' },
    },
  }, dir => codeRuleViolations(dir));

  assert.ok(bad.some(e => e.includes('[测试隔离守卫]') && e.includes('package.json')), JSON.stringify(bad));
  assert.ok(bad.some(e => e.includes('[测试隔离守卫]') && e.includes('packages/server/package.json')), JSON.stringify(bad));
  assert.ok(!bad.some(e => e.includes('packages/mcp/package.json')), JSON.stringify(bad));
});

test('反向拦截 12：packages/server/src/ 根目录除 server.mjs、bridge/、domains/ 外禁止平铺源码或未登记目录', async () => {
  const bad = await withTempRepo({
    'scripts/code-rules-baseline.json': emptyBaseline,
    'packages/server/package.json': { name: '@miyoo/server', dependencies: {} },
    'packages/server/src/server.mjs': 'export const ok = true;\n',
    'packages/server/src/bridge/index.js': 'export const bridge = true;\n',
    'packages/server/src/domains/kernel/index.mjs': 'export const kernel = true;\n',
    'packages/server/src/temp-illegal.mjs': 'export const nope = 1;\n',
    'packages/server/src/stray-dir/foo.mjs': 'export const nope2 = 2;\n',
  }, dir => codeRuleViolations(dir));

  assert.equal(bad.length, 2, JSON.stringify(bad));
  assert.ok(
    bad.some(e => e.includes('[服务端目录收口]') && e.includes('packages/server/src/temp-illegal.mjs')),
    JSON.stringify(bad),
  );
  assert.ok(
    bad.some(e => e.includes('[服务端目录收口]') && e.includes('packages/server/src/stray-dir/')),
    JSON.stringify(bad),
  );
});
