import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkExtensionContracts,
  countScatteredSourceKindChecks,
  findFigmaFrameCrossImportViolations,
  writeExtensionContractsBaseline,
} from './check-extension-contracts.mjs';

test('[门禁] check-extension-contracts 对驱动表/schema 之外的新增散落 source.kind 判断与 figma↔frame 互引硬拦截', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-ext-contracts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await Promise.all([
    mkdir(path.join(dir, 'scripts'), { recursive: true }),
    mkdir(path.join(dir, 'packages/schema/src'), { recursive: true }),
    mkdir(path.join(dir, 'packages/canvas/src/board'), { recursive: true }),
    mkdir(path.join(dir, 'packages/canvas/src/figma'), { recursive: true }),
    mkdir(path.join(dir, 'packages/canvas/src/frame'), { recursive: true }),
    mkdir(path.join(dir, 'packages/server/src'), { recursive: true }),
  ]);

  // schema 与 surface-drivers.mjs 作为权威真源豁免统计
  await writeFile(path.join(dir, 'packages/schema/src/surface-model.mjs'), "export const f = s => s.source?.kind === 'frame';\n");
  await writeFile(path.join(dir, 'packages/canvas/src/board/surface-drivers.mjs'), "export const g = b => b.source?.kind === 'url';\n");
  // 存量文件有 1 处
  await writeFile(path.join(dir, 'packages/server/src/legacy.mjs'), "export const h = b => b.source?.kind === 'miniapp';\n");
  // 注释中的 source.kind === 不计入
  await writeFile(path.join(dir, 'packages/canvas/src/frame/clean.mjs'), "// source.kind === 'frame'\nexport const ok = true;\n");

  assert.equal(countScatteredSourceKindChecks("// source.kind === 'frame'\nconst x = a.source?.kind === 'url';"), 1);

  writeExtensionContractsBaseline({ 'packages/server/src/legacy.mjs': 1 }, dir);
  assert.deepEqual(checkExtensionContracts(dir).errors, []);

  // 反向拦截 1：新文件新增 source.kind === 必须红灯
  await writeFile(path.join(dir, 'packages/canvas/src/frame/bad.mjs'), "export const bad = b => b.source?.kind === 'frame';\n");
  const addedResult = checkExtensionContracts(dir);
  assert.equal(addedResult.errors.length, 1);
  assert.match(addedResult.errors[0], /禁止在驱动表\/schema 之外新增散落 source\.kind 判断/);
  await rm(path.join(dir, 'packages/canvas/src/frame/bad.mjs'));

  // 反向拦截 2：存量文件数量回升必须红灯
  await writeFile(
    path.join(dir, 'packages/server/src/legacy.mjs'),
    "export const h = b => b.source?.kind === 'miniapp' || b.source.kind === 'url';\n",
  );
  const regressionResult = checkExtensionContracts(dir);
  assert.equal(regressionResult.errors.length, 1);
  assert.match(regressionResult.errors[0], /当前 2 > 基线上限 1/);
  await writeFile(path.join(dir, 'packages/server/src/legacy.mjs'), "export const h = b => b.source?.kind === 'miniapp';\n");

  // 反向拦截 3：figma <-> frame 互引必须红灯
  await writeFile(path.join(dir, 'packages/canvas/src/frame/cross.mjs'), "import { x } from '../figma/figma-api-client.mjs';\nexport { x };\n");
  await writeFile(path.join(dir, 'packages/canvas/src/figma/cross.mjs'), "import { y } from '../frame/frame-api-client.mjs';\nexport { y };\n");
  const crossViolations = findFigmaFrameCrossImportViolations(dir);
  assert.equal(crossViolations.length, 2);
  assert.match(crossViolations[0], /禁止 figma 与 frame 互引/);
});

test('[门禁] 当前仓库通过 extension-contracts 基线与零 figma↔frame 互引校验', () => {
  const result = checkExtensionContracts();
  assert.deepEqual(result.errors, []);
});
