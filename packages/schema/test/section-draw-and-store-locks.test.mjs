// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  isValidProjectUuid,
  patch,
  read,
  SCHEMA_VERSION,
  withFileLocks,
  write,
  writeLockedJson,
} from '../src/index.mjs';
import {
  COMPONENT_LIBRARY_SCHEMA_UNSUPPORTED_CODE,
  isUnsupportedComponentLibrarySchemaVersion,
  normalizeComponentLibrary,
  validateComponentLibrary,
} from '../src/component-library.mjs';
import {
  boardsCapturedBySectionRect,
  classifySectionDrawCapture,
  createSectionId,
  findContainingSection,
  isSectionGroup,
  mergeSectionPreview,
  nextSectionTitle,
  planSectionDrawPreview,
  rectsIntersect,
  resolveDrawnSectionFrame,
  resolveGroupParentForBoards,
  sectionContentBounds,
  unionRects,
} from '../src/layout/section-draw.mjs';
import {
  isUnsupportedRequirementSchemaVersion,
  normalizeMetricsSnapshotsDoc,
  normalizeRequirementBoard,
  SCHEMA_VERSION_UNSUPPORTED_CODE,
  upsertMetricsSnapshotInDoc,
  validateMetricsSnapshotsDoc,
  validateRequirementBoard,
} from '../src/requirement-board.mjs';

test('[schema] layout/section-draw 框选命中、冲突过滤、拖动预览、ID 与标题生成', () => {
  assert.equal(isSectionGroup({ type: 'group', kind: 'section', id: 'sec-1' }), true);
  assert.equal(isSectionGroup({ type: 'group', kind: 'section', id: ':ungrouped' }), false);
  assert.equal(isSectionGroup({ type: 'group', kind: 'flow', id: 'g1' }), false);

  assert.equal(sectionContentBounds([]), null);
  const b1 = { id: 'b1', x: 100, y: 100, w: 300, h: 600 };
  const b2 = { id: 'b2', x: 500, y: 100, w: 300, h: 600 };
  const boundsWithHead = sectionContentBounds([b1, b2], { includeHeading: true });
  const boundsNoHead = sectionContentBounds([b1, b2], { includeHeading: false });
  assert.ok(boundsWithHead && boundsNoHead && boundsWithHead.h > boundsNoHead.h);

  assert.equal(unionRects(null, null), null);
  assert.deepEqual(unionRects(null, { x: 1, y: 2, w: 3, h: 4 }), { x: 1, y: 2, w: 3, h: 4 });
  assert.deepEqual(unionRects({ x: 1, y: 2, w: 3, h: 4 }, null), { x: 1, y: 2, w: 3, h: 4 });
  assert.deepEqual(unionRects({ x: 0, y: 0, w: 10, h: 10 }, { x: 5, y: 5, w: 20, h: 10 }), { x: 0, y: 0, w: 25, h: 15 });

  assert.equal(rectsIntersect(null, b1), false);
  assert.equal(rectsIntersect({ x: 0, y: 0, w: 0, h: 10 }, b1), false);
  assert.equal(rectsIntersect({ x: 0, y: 0, w: 100, h: 100 }, b1), true);
  assert.equal(rectsIntersect({ x: 0, y: 0, w: 50, h: 50 }, b1), false);

  assert.deepEqual(boardsCapturedBySectionRect([b1, b2], { x: 0, y: 0, w: 0, h: 0 }), []);
  assert.deepEqual(boardsCapturedBySectionRect([b1, b2], { x: 50, y: 50, w: 400, h: 200 }).map(b => b.id), ['b1']);

  const classified = classifySectionDrawCapture([b1, b2], { x: 50, y: 50, w: 600, h: 200 }, {
    sectionOf: id => (id === 'b2' ? 'sec-existing' : null),
  });
  assert.deepEqual(classified.eligible.map(b => b.id), ['b1']);
  assert.deepEqual(classified.blocked.map(b => b.id), ['b2']);
  assert.deepEqual(classified.blockedSectionIds, ['sec-existing']);

  assert.equal(resolveDrawnSectionFrame(null, []), null);
  const emptyFrame = resolveDrawnSectionFrame({ x: 10, y: 20, w: 50, h: 50 }, []);
  assert.ok(emptyFrame && emptyFrame.w >= 160 && emptyFrame.h >= 100);
  const contentFrame = resolveDrawnSectionFrame({ x: 10, y: 20, w: 50, h: 50 }, [b1]);
  assert.ok(contentFrame && contentFrame.x <= 0);
  const mixedPreview = planSectionDrawPreview({
    boards: [b1, b2],
    worldRect: { x: 50, y: 50, w: 600, h: 200 },
    sectionOf: id => (id === 'b2' ? 'sec-existing' : null),
  });
  assert.deepEqual(mixedPreview.capturedIds, ['b1']);
  assert.deepEqual(mixedPreview.blockedIds, ['b2']);

  // resolveGroupParentForBoards：空列表、同场景、跨场景冲突
  const fakeModel = {
    sections: new Set(['sec-1']),
    groupOf: (/** @type {string} */ id) => (id === 'b1' ? 'scene-a' : 'scene-b'),
    sectionOf: (/** @type {string} */ id) => (id === 'b1' ? 'sec-1' : null),
  };
  assert.deepEqual(resolveGroupParentForBoards({ boardIds: [], model: fakeModel, activeSceneId: 'scene-a' }), {
    ok: true, parentSceneId: 'scene-a', conflictSceneIds: [],
  });
  assert.equal(resolveGroupParentForBoards({ boardIds: ['b1', 'b2'], model: fakeModel }).ok, false);
  assert.equal(resolveGroupParentForBoards({ boardIds: ['b1'], model: fakeModel }).parentSceneId, 'scene-a');

  // findContainingSection 优先面积最小
  const bigSec = { id: 'sec-big', type: 'group', kind: 'section', frame: { x: 0, y: 0, w: 1000, h: 1000 } };
  const smallSec = { id: 'sec-small', type: 'group', kind: 'section', frame: { x: 100, y: 100, w: 400, h: 400 } };
  const found = findContainingSection({ x: 200, y: 200, w: 100, h: 100 }, [bigSec, smallSec]);
  assert.equal(found?.id, 'sec-small');
  assert.equal(findContainingSection({ x: 200, y: 200, w: 100, h: 100 }, [bigSec, smallSec], 'sec-small')?.id, 'sec-big');

  // mergeSectionPreview：平移 Section 及其成员画板、页标题与 dropTarget 高亮
  const scene = {
    captions: [
      { id: 'sec-1', type: 'group', kind: 'section', frame: { x: 0, y: 0, w: 500, h: 500 } },
      { id: 'sec-drop', type: 'group', kind: 'section', frame: { x: 700, y: 0, w: 500, h: 500 } },
      { id: 'b1', type: 'page', x: 100, y: 100 },
    ],
    boards: [b1, b2],
  };
  assert.equal(mergeSectionPreview(scene, null, fakeModel), scene);
  const previewed = mergeSectionPreview(scene, {
    id: 'sec-1',
    frame: { x: 50, y: 60, w: 500, h: 500 },
    delta: { x: 50, y: 60 },
    dropTargetId: 'sec-drop',
  }, fakeModel);
  assert.equal(previewed.captions[0].frame.x, 50);
  assert.equal(previewed.captions[1].dropTarget, true);
  assert.equal(previewed.captions[2].x, 150);
  assert.equal(previewed.boards[0].x, 150);
  assert.equal(previewed.boards[1].x, 500);

  const previewMap = mergeSectionPreview(scene, {
    framesById: new Map([['sec-1', { x: 20, y: 30 }]]),
    delta: { x: 20, y: 30 },
  }, fakeModel);
  assert.equal(previewMap.captions[0].frame.x, 20);

  // ID 与标题生成
  const sid = createSectionId(new Set(['section-existing']), 'section');
  assert.match(sid, /^section-[a-z0-9]+$/);
  assert.equal(nextSectionTitle([]), '新分组');
  assert.equal(nextSectionTitle([{ title: '新分组' }, { title: '新分组 2' }]), '新分组 3');
});

test('[schema] store 跨进程多锁 writeLockedJson / ensureProjectUuid 与次级文档高版本拒写守卫', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-schema-locks-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const canvasFile = path.join(dir, 'canvas.json');
  const created = await write(canvasFile, { schema: SCHEMA_VERSION, title: 'UUID Demo' }, { expectedEtag: null, ensureProjectUuid: true });
  assert.equal(isValidProjectUuid(created.data.projectUuid), true);

  // patch 保留既有 projectUuid 不被意外清除
  const patched = await patch(canvasFile, draft => {
    delete draft.projectUuid;
    draft.title = 'UUID Kept';
  }, { expectedEtag: created.etag, ensureProjectUuid: true });
  assert.equal(patched.data.projectUuid, created.data.projectUuid);
  assert.equal((await read(canvasFile)).data.title, 'UUID Kept');

  // writeLockedJson + withFileLocks 字典序多锁并发串行
  const f1 = path.join(dir, 'sub', 'a.json');
  const f2 = path.join(dir, 'sub', 'b.json');
  await withFileLocks([f2, f1, null], async () => {
    const r1 = await writeLockedJson(f1, { ok: 1 }, { holdLock: false });
    const r2 = await writeLockedJson(f2, { ok: 2 }, { holdLock: false });
    assert.match(r1.etag, /^[a-f0-9]{64}$/);
    assert.match(r2.etag, /^[a-f0-9]{64}$/);
  });
  const direct = await writeLockedJson(f1, { ok: 3 });
  assert.deepEqual(JSON.parse(await readFile(f1, 'utf8')), { ok: 3 });
  assert.match(direct.etag, /^[a-f0-9]{64}$/);

  // 次级文档 schemaVersion > 1 守卫：只读保留版本号，strict/write 拒绝
  const v2Board = { schemaVersion: 2, title: 'V2', overview: { summary: 's', background: '', goals: [], scopeItems: [] }, tracking: [], references: [] };
  assert.equal(isUnsupportedRequirementSchemaVersion(v2Board), true);
  assert.equal(normalizeRequirementBoard(v2Board, { strict: false }).schemaVersion, 2);
  assert.equal(validateRequirementBoard(v2Board).code, SCHEMA_VERSION_UNSUPPORTED_CODE);

  const v2Metrics = { schemaVersion: 2, snapshots: [] };
  assert.equal(normalizeMetricsSnapshotsDoc(v2Metrics, { strict: false }).schemaVersion, 2);
  assert.equal(validateMetricsSnapshotsDoc(v2Metrics).code, SCHEMA_VERSION_UNSUPPORTED_CODE);
  assert.equal(upsertMetricsSnapshotInDoc(v2Metrics, { id: 's1', label: 'x', phase: 'custom', kpis: [] }).code, SCHEMA_VERSION_UNSUPPORTED_CODE);

  const v2Lib = { schemaVersion: 2, source: { name: 'V2Lib' }, categories: [], components: [] };
  assert.equal(isUnsupportedComponentLibrarySchemaVersion(v2Lib), true);
  assert.equal(normalizeComponentLibrary(v2Lib, { strict: false }).schemaVersion, 2);
  assert.equal(validateComponentLibrary(v2Lib).code, COMPONENT_LIBRARY_SCHEMA_UNSUPPORTED_CODE);
});
