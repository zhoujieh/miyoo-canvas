import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  hasUnsupportedMajor,
  migrateDocumentToVersion,
  partitionScopedDiagnostics,
  patch,
  read,
  SCHEMA_VERSION,
  StoreError,
  validate,
  validateDocument,
  validateDocumentEnvelope,
  write,
} from '../src/index.mjs';

test('[业务] validateDocumentEnvelope：仅校顶层信封与容器，放行单块历史脏画板以允许读取自愈', () => {
  const dirtyCanvas = {
    schema: SCHEMA_VERSION,
    groups: [{ id: 'g-main', title: '主流程', kind: 'flow' }],
    scenes: [
      {
        id: 'legacy-dirty-board',
        source: { kind: 'url', service: 'web', path: 'invalid-no-leading-slash' },
        radius: -12,
        status: true,
        context: { statusBarColor: 'not-hex', host: 99 },
      },
      { id: 'healthy-board', source: { kind: 'placeholder' } },
    ],
    links: [{ id: 'l-1', from: 'healthy-board', to: 'healthy-board' }],
  };

  // 全量结构校验能检出脏画板错误，但轻量信封校验放行以支持读取与自愈删除
  assert.ok(validateDocument('canvas', dirtyCanvas).length > 0);
  assert.deepEqual(validateDocumentEnvelope('canvas', dirtyCanvas), []);

  // 顶层非对象、坏 JSON、重复键、缺 schema、高主版本与非法容器仍被严格拦截
  assert.equal(validateDocumentEnvelope('canvas', '{bad json')[0]?.code, 'STRUCTURE_INVALID');
  assert.equal(validateDocumentEnvelope('canvas', '{"schema":"miyoo/0","a":1,"a":2}')[0]?.code, 'DUPLICATE_KEY');
  assert.equal(validateDocumentEnvelope('canvas', [])[0]?.code, 'STRUCTURE_INVALID');
  assert.equal(validateDocumentEnvelope('canvas', {})[0]?.code, 'STRUCTURE_INVALID');
  assert.equal(validateDocumentEnvelope('canvas', { schema: 'miyoo/9' })[0]?.code, 'SCHEMA_MAJOR_UNSUPPORTED');
  assert.equal(validateDocumentEnvelope('canvas', { schema: SCHEMA_VERSION, scenes: 'not-array' })[0]?.code, 'STRUCTURE_INVALID');
  assert.equal(validateDocumentEnvelope('canvas', { schema: SCHEMA_VERSION, scenes: [null] })[0]?.code, 'STRUCTURE_INVALID');
  assert.equal(validateDocumentEnvelope('layout', { schema: SCHEMA_VERSION, nodes: [] })[0]?.code, 'STRUCTURE_INVALID');
  assert.equal(validateDocumentEnvelope('profile', { schema: SCHEMA_VERSION })[0]?.code, 'STRUCTURE_INVALID');
  assert.equal(validateDocumentEnvelope('changes', { schema: SCHEMA_VERSION })[0]?.code, 'STRUCTURE_INVALID');
});

test('[业务] partitionScopedDiagnostics：精准区分目标节点 blockingErrors 与无关存量脏节点 legacyWarnings', async () => {
  const dirtyBoard = {
    id: 'legacy-broken',
    parent: 'ancient-missing-group',
    radius: -5,
    source: { kind: 'url', service: 'web', path: '/legacy', url: 'http://127.0.0.1:3000/legacy' },
  };
  const healthyBoard = {
    id: 'target-healthy',
    source: { kind: 'url', service: 'web', path: '/ok' },
  };

  // 1) 新增/更新合法目标板时，存量脏板错误降级入 legacyWarnings，零阻塞
  const okCanvas = { schema: SCHEMA_VERSION, scenes: [dirtyBoard, healthyBoard] };
  const okDiags = await validate({ canvas: okCanvas });
  const okPart = partitionScopedDiagnostics(okDiags, { targetIds: ['target-healthy'] });
  assert.deepEqual(okPart.blockingErrors, []);
  assert.ok(okPart.legacyWarnings.length >= 2);
  assert.ok(okPart.legacyWarnings.every(item => item.level === 'warning'));

  // 2) 目标板自身引入结构或语义错误时，精准拦入 blockingErrors
  const badTargetBoard = {
    id: 'target-broken',
    parent: 'nonexistent-parent',
    radius: -20,
    source: { kind: 'placeholder' },
  };
  const badDiags = await validate({ canvas: { schema: SCHEMA_VERSION, scenes: [dirtyBoard, badTargetBoard] } });
  const badPart = partitionScopedDiagnostics(badDiags, { targetIds: ['target-broken'] });
  assert.ok(badPart.blockingErrors.some(item => item.code === 'STRUCTURE_INVALID' && item.path.includes('/scenes/1/radius')));
  assert.ok(badPart.blockingErrors.some(item => item.code === 'REF_DANGLING' && item.path.includes('/scenes/1/parent')));
  assert.ok(badPart.legacyWarnings.some(item => item.path.includes('/scenes/0/')));

  // 3) miyoo_remove 删除另一画板或删除脏画板自身时，幸存脏板不阻塞删除
  const removeOtherPart = partitionScopedDiagnostics(okDiags, { removedIds: ['removed-board'] });
  assert.deepEqual(removeOtherPart.blockingErrors, []);
  assert.ok(removeOtherPart.legacyWarnings.length >= 2);

  const removeDirtySelfPart = partitionScopedDiagnostics(okDiags, { removedIds: ['legacy-broken'] });
  assert.deepEqual(removeDirtySelfPart.blockingErrors, []);

  // 4) 若删除父容器却遗留未级联清理的子画板悬空引用，必须归入 blockingErrors
  const orphanAfterDeleteCanvas = {
    schema: SCHEMA_VERSION,
    scenes: [{ id: 'surviving-child', parent: 'deleted-group', source: { kind: 'placeholder' } }],
  };
  const orphanDiags = await validate({ canvas: orphanAfterDeleteCanvas });
  const orphanPart = partitionScopedDiagnostics(orphanDiags, { removedIds: ['deleted-group'] });
  assert.equal(orphanPart.blockingErrors.length, 1);
  assert.equal(orphanPart.blockingErrors[0].code, 'REF_DANGLING');

  // 5) 顶层版本/信封错误始终阻塞，绝不被降级吞掉
  const majorDiags = validateDocument('canvas', { schema: 'miyoo/99' });
  const majorPart = partitionScopedDiagnostics(majorDiags, { targetIds: ['any-board'] });
  assert.equal(majorPart.blockingErrors.length, 1);
  assert.equal(majorPart.blockingErrors[0].code, 'SCHEMA_MAJOR_UNSUPPORTED');
});

test('[业务] hasUnsupportedMajor 与 migrateDocumentToVersion：放行低主版本并支持无损归一化迁移', () => {
  assert.equal(hasUnsupportedMajor({ schema: 'miyoo/0' }), false);
  assert.equal(hasUnsupportedMajor({ schema: 'miyoo/1' }), true);
  assert.equal(hasUnsupportedMajor({ schema: 'invalid-ver' }), true);
  assert.equal(hasUnsupportedMajor({ schema: 123 }), true);
  assert.equal(hasUnsupportedMajor({ schema: '0.1.0' }), true);
  assert.equal(hasUnsupportedMajor({ schema: 'miyoo/0' }, { targetVersion: 'miyoo/1' }), false);
  assert.equal(hasUnsupportedMajor({ schema: 'miyoo/0' }, { targetVersion: 'miyoo/1', allowLowerMajor: false }), true);
  assert.equal(hasUnsupportedMajor({ schema: 'miyoo/2' }, { targetVersion: 'miyoo/1' }), true);

  const legacyDoc = {
    schema: 'miyoo/0',
    title: '旧版画布',
    'x-team': 'core',
    groups: null,
    scenes: [
      { id: 'legacy-no-source', title: '缺省源' },
      { id: 'legacy-url-no-kind', source: { service: 'web', path: '/home' } },
    ],
  };
  const migrated = migrateDocumentToVersion('canvas', legacyDoc, 'miyoo/1');
  assert.equal(legacyDoc.schema, 'miyoo/0');
  assert.equal(migrated.schema, 'miyoo/1');
  assert.equal(migrated['x-team'], 'core');
  assert.equal(Object.hasOwn(migrated, 'groups'), false);
  assert.deepEqual(migrated.scenes[0].source, { kind: 'placeholder' });
  assert.deepEqual(migrated.scenes[1].source, { kind: 'url', service: 'web', path: '/home' });

  assert.deepEqual(validateDocument('canvas', migrated, { targetVersion: 'miyoo/1' }), []);
  assert.deepEqual(
    validateDocument('canvas', { schema: 'miyoo/0', scenes: [] }, { targetVersion: 'miyoo/1', allowLowerMajor: true }),
    [],
  );
  assert.equal(
    validateDocument('canvas', { schema: 'miyoo/0', scenes: [] }, { targetVersion: 'miyoo/1', allowLowerMajor: false })[0]?.code,
    'SCHEMA_MAJOR_UNSUPPORTED',
  );
  assert.throws(() => migrateDocumentToVersion('canvas', { schema: 'miyoo/2' }, 'miyoo/1'), /降级/);
});

test('[持久化] store.patch：开启 autoMigrate 时平滑将 miyoo/0 迁移至 miyoo/1 并自动生成 .bak 备份', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-patch-migrate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const file = path.join(dir, 'canvas.json');
  const v0Written = await write(
    file,
    {
      schema: 'miyoo/0',
      title: '升版前画布',
      scenes: [{ id: 'home', source: { kind: 'placeholder' } }],
    },
    { expectedEtag: null },
  );

  // 默认 autoMigrate=false 保持存量契约：未手动升版时拒绝写入且零 .bak 副作用
  await assert.rejects(
    () => patch(file, draft => { draft.title = '未开启自动升版'; }, { expectedEtag: v0Written.etag, targetVersion: 'miyoo/1' }),
    err => err instanceof StoreError && err.code === 'SCHEMA_MAJOR_UNSUPPORTED',
  );
  assert.deepEqual(await readdir(dir), ['canvas.json']);

  // 开启 autoMigrate: true 时，mutator 内可直接按 targetVersion 校验，落盘前原子生成 .bak.vmiyoo-0
  const upgraded = await patch(
    file,
    draft => {
      assert.equal(draft.schema, 'miyoo/1');
      draft.title = '平滑升版后画布';
      assert.deepEqual(validateDocument('canvas', draft, { targetVersion: 'miyoo/1', allowLowerMajor: false }), []);
    },
    { expectedEtag: v0Written.etag, targetVersion: 'miyoo/1', autoMigrate: true },
  );

  assert.equal(upgraded.data.schema, 'miyoo/1');
  assert.equal(upgraded.data.title, '平滑升版后画布');
  const files = (await readdir(dir)).sort();
  assert.deepEqual(files, ['canvas.json', 'canvas.json.bak.vmiyoo-0']);
  assert.equal(await readFile(`${file}.bak.vmiyoo-0`, 'utf8'), v0Written.raw);
  assert.equal((await read(file)).data.schema, 'miyoo/1');

  // 显式传入 docName 时对自定义文件名同样完成平滑升版与备份
  const customFile = path.join(dir, 'custom-canvas.json');
  await writeFile(customFile, JSON.stringify({ schema: 'miyoo/0', scenes: [{ id: 'legacy-item' }] }, null, 2) + '\n', 'utf8');
  const beforeCustom = await read(customFile);
  const upgradedCustom = await patch(
    customFile,
    draft => { draft.title = '自定义文件名迁移'; },
    { expectedEtag: beforeCustom.etag, targetVersion: 'miyoo/1', autoMigrate: true, docName: 'canvas' },
  );
  assert.equal(upgradedCustom.data.schema, 'miyoo/1');
  assert.deepEqual(upgradedCustom.data.scenes[0].source, { kind: 'placeholder' });
  assert.equal(await readFile(`${customFile}.bak.vmiyoo-0`, 'utf8'), beforeCustom.raw);
});
