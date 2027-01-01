import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { start } from '../src/server.mjs';
import { applyAnnotationEdit, DELETED_ANNOTATIONS_KEY, DELETED_REPLIES_KEY } from '../src/domains/changes/edits-annotations.mjs';
import { markAnnotationRemovedInChanges, unmarkAnnotationRemovedInChanges, loadChangeSheet, mutateChangeSheetDrafts } from '../src/domains/changes/changes.mjs';

function makeAudioWebm() {
  const docType = Buffer.concat([Buffer.from([0x42, 0x82, 0x84]), Buffer.from('webm', 'ascii')]);
  const header = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80 | docType.length]), docType]);
  const segment = Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xec, 0x84, 0, 0, 0, 0]);
  return Buffer.concat([header, segment]);
}

async function createTempProject(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'miyoo-restore-ann-'));
  const home = path.join(dir, 'home');
  const projectDir = path.join(dir, 'proj');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(
    path.join(projectDir, 'canvas', 'canvas.json'),
    JSON.stringify({
      schema: SCHEMA_VERSION,
      scenes: [{ id: 'home', title: '首页', source: { kind: 'placeholder' } }],
    }),
  );
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, home, projectDir };
}

test('[撤销] edits-annotations：原子 restore 与 restoreReply 原位插回、清理墓碑并完整恢复媒体回放', async t => {
  const { projectDir } = await createTempProject(t);
  const server = await start({ project: projectDir, port: 0 });
  t.after(() => server.close());
  const origin = server.origin;
  const projectBase = `${origin}/${server.slug}`;

  const audioId = randomUUID();
  const uploadRes = await fetch(`${projectBase}/api/annotations/media?id=${audioId}`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'audio/webm' },
    body: makeAudioWebm(),
  });
  assert.equal(uploadRes.status, 200);

  const getCanvas = async () => (await fetch(`${projectBase}/api/canvas`)).json();
  const patchAnn = async (etag, body) => {
    const res = await fetch(`${projectBase}/api/annotations`, {
      method: 'PATCH',
      headers: { Origin: origin, 'X-Miyoo-Control-Token': server.controlToken, 'Content-Type': 'application/json', 'If-Match': `"${etag ?? 'missing'}"` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  let etag = (await getCanvas()).etags.annotations;
  const note1 = {
    id: 'a-first', scene: 'home', point: { x: 0.2, y: 0.2 }, text: '第一条',
    author: '我', createdAt: '2026-12-23T00:00:00.000Z', status: 'open',
    'x-transcript': '语音原文内容',
    'x-attachments': [{ id: audioId, kind: 'audio', mime: 'audio/webm', name: 'voice.webm', size: 30, durationMs: 1200 }],
  };
  const note2 = {
    id: 'a-second', scene: 'home', point: { x: 0.5, y: 0.5 }, text: '第二条',
    author: '我', createdAt: '2026-12-23T00:01:00.000Z', status: 'open',
  };
  etag = (await patchAnn(etag, { op: 'add', item: note1 })).body.etag;
  etag = (await patchAnn(etag, { op: 'add', item: note2 })).body.etag;

  const reply1 = { id: 'r-1', text: '回复1', author: '我', createdAt: '2026-12-23T00:02:00.000Z' };
  const reply2 = { id: 'r-2', text: '回复2', author: '我', createdAt: '2026-12-23T00:03:00.000Z' };
  etag = (await patchAnn(etag, { op: 'reply', id: 'a-first', reply: reply1 })).body.etag;
  const afterReplies = await patchAnn(etag, { op: 'reply', id: 'a-first', reply: reply2 });
  etag = afterReplies.body.etag;
  const savedNote1 = afterReplies.body.data.items[0];

  // 1) 删除回复 r-1 并用 restoreReply 原位插回 index=0，墓碑清理
  const delReply = await patchAnn(etag, { op: 'deleteReply', id: 'a-first', replyId: 'r-1' });
  assert.equal(delReply.status, 200);
  assert.equal(delReply.body.data[DELETED_REPLIES_KEY]?.some(e => e.replyId === 'r-1'), true);

  const restoreReply = await patchAnn(delReply.body.etag, { op: 'restoreReply', id: 'a-first', reply: reply1, index: 0 });
  assert.equal(restoreReply.status, 200);
  assert.deepEqual(restoreReply.body.data.items[0]['x-replies'].map(r => r.id), ['r-1', 'r-2']);
  assert.equal(restoreReply.body.data[DELETED_REPLIES_KEY], undefined);

  // 2) 删除整条评论 a-first（含语音与回复）并用 restore 原位插回 index=0，音频立即可回放
  const delNote = await patchAnn(restoreReply.body.etag, { op: 'delete', id: 'a-first' });
  assert.equal(delNote.status, 200);
  assert.equal(delNote.body.data[DELETED_ANNOTATIONS_KEY]?.some(e => e.id === 'a-first'), true);
  assert.equal((await fetch(`${projectBase}/api/annotations/media?id=${audioId}`)).status, 404);

  const restoreNote = await patchAnn(delNote.body.etag, { op: 'restore', item: savedNote1, index: 0 });
  assert.equal(restoreNote.status, 200);
  assert.deepEqual(restoreNote.body.data.items.map(i => i.id), ['a-first', 'a-second']);
  assert.equal(restoreNote.body.data.items[0]['x-transcript'], '语音原文内容');
  assert.equal(restoreNote.body.data.items[0]['x-replies'].length, 2);
  assert.equal(restoreNote.body.data[DELETED_ANNOTATIONS_KEY], undefined);
  assert.equal((await fetch(`${projectBase}/api/annotations/media?id=${audioId}`)).status, 200);
});

test('[鉴权] edits-annotations：公网模式 restore / restoreReply 校验作者归属 → 拒绝冒名恢复', async () => {
  const reject = (status, code, at, message) => {
    const err = new Error(message);
    err.status = status;
    err.code = code;
    throw err;
  };
  const helpers = {
    requireObject: () => {},
    requireId: () => {},
    requireText: () => {},
    requireDevice: () => {},
    reject,
    publicActor: { viewerAuthorId: 'reviewer-a' },
  };
  const media = { sanitize: async v => v };
  const data = {
    items: [{ id: 'a-1', scene: 'home', point: { x: 0.1, y: 0.1 }, text: 'hi', author: 'A', createdAt: '2026-12-23T00:00:00.000Z', status: 'open', 'x-reviewer-id': 'reviewer-a' }],
  };

  await assert.rejects(
    () => applyAnnotationEdit(data, {
      op: 'restore',
      index: 0,
      item: { id: 'a-other', scene: 'home', point: { x: 0.1, y: 0.1 }, text: '偷恢复', author: 'B', createdAt: '2026-12-23T00:00:00.000Z', status: 'open', 'x-reviewer-id': 'reviewer-b' },
    }, media, helpers),
    err => err.status === 403 && err.code === 'PUBLIC_FORBIDDEN',
  );

  await assert.rejects(
    () => applyAnnotationEdit(data, {
      op: 'restoreReply',
      id: 'a-1',
      index: 0,
      reply: { id: 'r-other', text: '偷恢复回复', author: 'B', createdAt: '2026-12-23T00:00:00.000Z', 'x-reviewer-id': 'reviewer-b' },
    }, media, helpers),
    err => err.status === 403 && err.code === 'PUBLIC_FORBIDDEN',
  );
});

test('[持久化] changes：unmarkAnnotationRemovedInChanges 仅在无活跃批次时复位 removedFromSource', async t => {
  const { projectDir } = await createTempProject(t);
  await writeFile(
    path.join(projectDir, 'canvas', 'annotations.json'),
    JSON.stringify({
      schema: SCHEMA_VERSION,
      items: [{ id: 'a-1', scene: 'home', point: { x: 0.2, y: 0.2 }, text: '待修复', author: '我', createdAt: '2026-12-23T00:00:00.000Z', status: 'open' }],
    }),
  );
  // 通过修改单一次合法写入触发 changes.json 落盘（含 comment:a-1）
  const initial = await loadChangeSheet({ projectDir });
  assert.ok(initial.data.items.some(i => i.id === 'comment:a-1'));
  await mutateChangeSheetDrafts({
    projectDir,
    expectedEtag: initial.etag,
    body: { op: 'select', projectId: initial.projectId, selectedItemId: 'comment:a-1' },
  });

  const marked = await markAnnotationRemovedInChanges({ projectDir, annotationId: 'a-1', noteText: '待修复' });
  assert.equal(marked.changed, true);
  assert.equal((await loadChangeSheet({ projectDir })).data.items.find(i => i.id === 'comment:a-1')?.removedFromSource, true);

  const unmarked = await unmarkAnnotationRemovedInChanges({ projectDir, annotationId: 'a-1' });
  assert.equal(unmarked.changed, true);
  const after = (await loadChangeSheet({ projectDir })).data.items.find(i => i.id === 'comment:a-1');
  assert.equal(after?.removedFromSource, false);
  assert.equal(after?.anchorState, 'located');
});

test('[鉴权] edits-annotations：x-replies 结构校验、公网 add 禁带回复、restore 禁冒名恢复回复或擦除他人墓碑', async () => {
  const reject = (status, code, at, message) => {
    const err = new Error(message);
    err.status = status;
    err.code = code;
    throw err;
  };
  const makeHelpers = (publicActor = null) => ({
    requireObject: (obj, allowed, at) => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) reject(422, 'PATCH_INVALID', at, '必须是对象');
    },
    requireId: (id, at) => {
      if (typeof id !== 'string' || !id) reject(422, 'PATCH_INVALID', at, 'ID 无效');
    },
    requireText: (text, at, allowEmpty) => {
      if (typeof text !== 'string' || (!allowEmpty && !text.trim())) reject(422, 'PATCH_INVALID', at, '文本无效');
    },
    requireDevice: () => {},
    reject,
    publicActor,
  });
  const media = { sanitize: async v => v };
  const baseNote = {
    id: 'a-1', scene: 'home', point: { x: 0.1, y: 0.1 }, text: 'hi',
    author: 'A', createdAt: '2026-12-23T00:00:00.000Z', status: 'open', 'x-reviewer-id': 'reviewer-a',
  };

  // 1) 非数组或残缺 x-replies 拒绝 422
  await assert.rejects(
    () => applyAnnotationEdit({ items: [] }, { op: 'restore', index: 0, item: { ...baseNote, 'x-replies': 'not-array' } }, media, makeHelpers(null)),
    err => err.status === 422,
  );
  await assert.rejects(
    () => applyAnnotationEdit({ items: [] }, { op: 'restore', index: 0, item: { ...baseNote, 'x-replies': [{ id: 'r-1', text: '缺作者' }] } }, media, makeHelpers(null)),
    err => err.status === 422,
  );

  // 2) 公网 op: 'add' 严禁携带任何 x-replies（含空数组）
  await assert.rejects(
    () => applyAnnotationEdit({ items: [] }, { op: 'add', item: { ...baseNote, 'x-replies': [] } }, media, makeHelpers({ viewerAuthorId: 'reviewer-a' })),
    err => err.status === 403 && err.code === 'PUBLIC_FORBIDDEN',
  );

  // 3) 公网 op: 'restore' 若含非本人回复则拒绝 403，且不得擦除他人删回复墓碑
  const dataWithTombstone = {
    items: [],
    [DELETED_REPLIES_KEY]: [{ annotationId: 'a-1', replyId: 'r-other', deletedAt: '2026-12-23T00:00:00.000Z' }],
  };
  await assert.rejects(
    () => applyAnnotationEdit(
      dataWithTombstone,
      {
        op: 'restore',
        index: 0,
        item: {
          ...baseNote,
          'x-replies': [{ id: 'r-other', text: '他人回复', author: 'B', createdAt: '2026-12-23T00:01:00.000Z', 'x-reviewer-id': 'reviewer-b' }],
        },
      },
      media,
      makeHelpers({ viewerAuthorId: 'reviewer-a' }),
    ),
    err => err.status === 403 && err.code === 'PUBLIC_FORBIDDEN',
  );
  assert.equal(dataWithTombstone[DELETED_REPLIES_KEY].length, 1, '越权恢复失败时绝不得擦除他人删回复墓碑');
});

test('[鉴权] review-media：公网模式禁用客户端 ?action=cleanup 返回 403 并保留待撤销媒体', async t => {
  const { projectDir, home } = await createTempProject(t);
  const { realpath } = await import('node:fs/promises');
  const { createReviewMedia } = await import('../src/domains/storage/review-media.mjs');
  const realProject = await realpath(projectDir);
  const realHome = await realpath(home);
  const media = createReviewMedia({ descDir: path.join(realProject, 'canvas'), projectDir: realProject, homeDir: realHome });
  const origin = 'https://review.example.test';
  const audioId = randomUUID();
  const makeReq = (url, contentType, buf) => ({
    method: 'POST',
    url,
    headers: { origin, 'content-type': contentType, 'sec-fetch-site': 'same-origin', 'x-miyoo-page-token': 'tok' },
    iterator: () => (async function* () { yield buf; })(),
  });
  const makeRes = () => ({ status: 0, body: '', headers: {}, setHeader() {}, writeHead(s, h) { this.status = s; this.headers = h; }, end(b) { this.body = b ?? ''; } });
  const upRes = makeRes();
  await media.handle(makeReq(`/api/annotations/media?id=${audioId}`, 'audio/webm', makeAudioWebm()), upRes, origin, { verifyPageToken: tok => tok === 'tok', requirePageToken: true });
  assert.equal(upRes.status, 200);

  const cleanupRes = makeRes();
  await media.handle(makeReq('/api/annotations/media?action=cleanup', 'application/json', Buffer.from(JSON.stringify({ targetIds: [audioId], protectedIds: [] }))), cleanupRes, origin, { verifyPageToken: tok => tok === 'tok', requirePageToken: true });
  assert.equal(cleanupRes.status, 403);
});
