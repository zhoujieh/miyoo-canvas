import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { start } from '../src/server.mjs';
import {
  DEFAULT_MAX_AUDIO_BYTES,
  mediaReferences,
  normalizeMediaMime,
  validAudioMp4,
  validWebm,
} from '../src/domains/storage/review-media.mjs';
import { MAX_TRANSCRIPT_LENGTH } from '../src/domains/changes/edits-annotations.mjs';
import { collectMediaItems, computeLocalProjectScope, pullFeedback } from '../../../scripts/pull-feedback.mjs';
import { reviewMediaPrimaryScope } from '../src/domains/kernel/project.mjs';

function buildMinimalWebm(docType = 'webm', { includeSegment = true } = {}) {
  const docTypeBytes = Buffer.from(docType, 'ascii');
  // DocType element: ID 0x42 0x82, VINT size (0x80 | len), ASCII payload
  const docTypeElem = Buffer.concat([
    Buffer.from([0x42, 0x82, 0x80 | docTypeBytes.length]),
    docTypeBytes,
  ]);
  // EBML header: ID 0x1A 0x45 0xDF 0xA3, VINT size, body
  const ebmlHeader = Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80 | docTypeElem.length]),
    docTypeElem,
  ]);
  if (!includeSegment) return ebmlHeader;
  // Segment ID 0x18 0x53 0x80 0x67 + unknown size 0x01 0xFF... + dummy payload
  const segment = Buffer.from([
    0x18, 0x53, 0x80, 0x67,
    0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0xec, 0x84, 0x00, 0x00, 0x00, 0x00,
  ]);
  return Buffer.concat([ebmlHeader, segment]);
}

function makeBox(type, payload) {
  const buf = Buffer.alloc(8 + payload.length);
  buf.writeUInt32BE(buf.length, 0);
  buf.write(type, 4, 4, 'latin1');
  payload.copy(buf, 8);
  return buf;
}

function buildMinimalAudioMp4({ fragmented = false } = {}) {
  const ftyp = makeBox('ftyp', Buffer.from('M4A \x00\x00\x00\x00M4A isom', 'latin1'));
  const moov = makeBox('moov', Buffer.from([0, 0, 0, 8, 0x6d, 0x76, 0x68, 0x64]));
  if (fragmented) {
    const moof = makeBox('moof', Buffer.from([0, 0, 0, 8, 0x6d, 0x66, 0x68, 0x64]));
    const mdat = makeBox('mdat', Buffer.from([1, 2, 3, 4]));
    return Buffer.concat([ftyp, moov, moof, mdat]);
  }
  const mdat = makeBox('mdat', Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
  return Buffer.concat([ftyp, moov, mdat]);
}

const FIXTURE_CANVAS_DIR = new URL('./fixtures/schema-v0/canvas/', import.meta.url);

async function createMinimalProject(rootDir) {
  const descDir = path.join(rootDir, 'canvas');
  await cp(FIXTURE_CANVAS_DIR, descDir, { recursive: true });
  await writeFile(path.join(descDir, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [],
  }, null, 2));
  return descDir;
}

test('[持久化] review-media：WebM EBML 与 Safari fMP4 魔数及基础 MIME 校验 → 合法通过、伪造拒绝', () => {
  assert.equal(normalizeMediaMime('audio/webm;codecs=opus'), 'audio/webm');
  assert.equal(normalizeMediaMime('audio/mp4; codecs="mp4a.40.2"'), 'audio/mp4');

  assert.equal(validWebm(buildMinimalWebm('webm')), true);
  assert.equal(validWebm(buildMinimalWebm('matroska')), false);
  assert.equal(validWebm(buildMinimalWebm('webm', { includeSegment: false })), false);
  assert.equal(validWebm(Buffer.from('not a webm file at all')), false);

  assert.equal(validAudioMp4(buildMinimalAudioMp4({ fragmented: false })), true);
  assert.equal(validAudioMp4(buildMinimalAudioMp4({ fragmented: true })), true);
  assert.equal(validAudioMp4(Buffer.from('not an mp4 file')), false);
});

test('[持久化] review-media：音频上传、Range 流式回听、x-transcript 落盘与删除 GC → 全链路闭环', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-audio-media-'));
  const projectDir = path.join(tmp, 'proj');
  const homeDir = path.join(tmp, 'home');
  await createMinimalProject(projectDir);

  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = homeDir;
  let server;
  try {
    server = await start({ project: projectDir, port: 0 });
  } finally {
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
  }
  t.after(async () => {
    await server.close();
    await rm(tmp, { recursive: true, force: true });
  });
  const origin = server.origin;
  const projectBase = `${origin}/${server.slug}`;

  const webmBytes = buildMinimalWebm('webm');
  const m4aBytes = buildMinimalAudioMp4({ fragmented: true });
  const webmId = randomUUID();
  const m4aId = randomUUID();

  // 1. 上传 WebM（带 ;codecs=opus 参数）
  const upWebm = await fetch(`${projectBase}/api/annotations/media?id=${webmId}`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'audio/webm;codecs=opus' },
    body: webmBytes,
  });
  assert.equal(upWebm.status, 200);

  // 2. 上传 Safari fMP4
  const upM4a = await fetch(`${projectBase}/api/annotations/media?id=${m4aId}`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'audio/mp4' },
    body: m4aBytes,
  });
  assert.equal(upM4a.status, 200);

  // 3. 超过 10 MiB 上限拒绝（通过 Content-Length 触发 413）
  const oversizedStatus = await new Promise((resolve, reject) => {
    const req = http.request(`${projectBase}/api/annotations/media?id=${randomUUID()}`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'audio/webm',
        'Content-Length': String(DEFAULT_MAX_AUDIO_BYTES + 1),
      },
    }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', err => {
      if (err.code === 'EPIPE' || err.code === 'ECONNRESET') return;
      reject(err);
    });
    req.write(webmBytes);
  });
  assert.equal(oversizedStatus, 413);

  // 4. x-transcript 超出 10000 字拒绝
  const canvasRes = await fetch(`${projectBase}/api/canvas`);
  assert.equal(canvasRes.status, 200);
  const canvasData = await canvasRes.json();
  const sceneId = canvasData.canvas.scenes[0].id;
  const initialEtag = `"${canvasData.etags.annotations}"`;
  const tooLongRes = await fetch(`${projectBase}/api/annotations`, {
    method: 'PATCH',
    headers: {
      Origin: origin,
      'X-Miyoo-Control-Token': server.controlToken,
      'Content-Type': 'application/json',
      'If-Match': initialEtag,
    },
    body: JSON.stringify({
      op: 'add',
      item: {
        id: 'a-long-transcript',
        scene: sceneId,
        point: { x: 0.5, y: 0.5 },
        text: '调整按钮间距',
        'x-transcript': '字'.repeat(MAX_TRANSCRIPT_LENGTH + 1),
      },
    }),
  });
  assert.equal(tooLongRes.status, 422);

  // 5. 原子写入带音频附件（含 durationMs）与 x-transcript 的评论
  const addRes = await fetch(`${projectBase}/api/annotations`, {
    method: 'PATCH',
    headers: {
      Origin: origin,
      'X-Miyoo-Control-Token': server.controlToken,
      'Content-Type': 'application/json',
      'If-Match': initialEtag,
    },
    body: JSON.stringify({
      op: 'add',
      item: {
        id: 'a-voice-1',
        scene: sceneId,
        point: { x: 0.4, y: 0.3 },
        text: '主按钮间距改小一点',
        'x-transcript': '嗯我觉得这个主按钮间距有点大，可以改小一点',
        'x-attachments': [
          { id: webmId, kind: 'audio', name: '语音.webm', mime: 'audio/webm', durationMs: 4200 },
          { id: m4aId, kind: 'audio', name: '语音.m4a', mime: 'audio/mp4', durationMs: 3100 },
        ],
      },
    }),
  });
  assert.equal(addRes.status, 200);
  const afterAdd = await addRes.json();
  const savedItem = afterAdd.data.items.find(i => i.id === 'a-voice-1');
  assert.equal(savedItem['x-transcript'], '嗯我觉得这个主按钮间距有点大，可以改小一点');
  assert.equal(savedItem['x-attachments'][0].durationMs, 4200);
  assert.equal(savedItem['x-attachments'][1].mime, 'audio/mp4');

  // 6. Range 206 流式回听与正确 Content-Type
  const rangeRes = await fetch(`${projectBase}/api/annotations/media?id=${webmId}`, {
    headers: { Range: 'bytes=0-7' },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-type'), 'audio/webm');
  assert.equal(rangeRes.headers.get('content-range'), `bytes 0-7/${webmBytes.length}`);
  assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), webmBytes.subarray(0, 8));

  const m4aGetRes = await fetch(`${projectBase}/api/annotations/media?id=${m4aId}`);
  assert.equal(m4aGetRes.status, 200);
  assert.equal(m4aGetRes.headers.get('content-type'), 'audio/mp4');

  // 7. 删除评论采用延迟媒体 GC：磁盘保留音频供撤销回放，显式 cleanup 回收未引用媒体
  const delRes = await fetch(`${projectBase}/api/annotations`, {
    method: 'PATCH',
    headers: {
      Origin: origin,
      'X-Miyoo-Control-Token': server.controlToken,
      'Content-Type': 'application/json',
      'If-Match': `"${afterAdd.etag}"`,
    },
    body: JSON.stringify({ op: 'delete', id: 'a-voice-1' }),
  });
  assert.equal(delRes.status, 200);

  const scope = await reviewMediaPrimaryScope(path.join(projectDir, 'canvas'));
  const afterDelete = await readdir(path.join(homeDir, 'review-media', scope));
  assert.equal(afterDelete.includes(`${webmId}.webm`), true, '删评论后暂留磁盘供撤销回放');
  assert.equal(afterDelete.includes(`${m4aId}.m4a`), true, '删评论后暂留磁盘供撤销回放');

  const cleanupRes = await fetch(`${projectBase}/api/annotations/media?action=cleanup`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ targetIds: [webmId, m4aId], protectedIds: [] }),
  });
  assert.equal(cleanupRes.status, 200);
  const remaining = await readdir(path.join(homeDir, 'review-media', scope));
  assert.equal(remaining.includes(`${webmId}.webm`), false);
  assert.equal(remaining.includes(`${m4aId}.m4a`), false);
});

test('[持久化] pull-feedback：跨机拉回音频附件与 x-transcript → 按扩展名重映射复制并保留字段', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-pull-audio-'));
  const localDir = path.join(tmp, 'local');
  const remoteDir = path.join(tmp, 'remote');
  const localHome = path.join(tmp, 'local-home');
  const remoteHome = path.join(tmp, 'remote-home');
  await createMinimalProject(localDir);
  await createMinimalProject(remoteDir);
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const webmId = randomUUID();
  const m4aId = randomUUID();
  const webmBytes = buildMinimalWebm('webm');
  const m4aBytes = buildMinimalAudioMp4();

  const remoteScope = await computeLocalProjectScope(path.join(remoteDir, 'canvas'));
  const remoteMediaDir = path.join(remoteHome, 'review-media', remoteScope);
  await mkdir(remoteMediaDir, { recursive: true });
  await writeFile(path.join(remoteMediaDir, `${webmId}.webm`), webmBytes);
  await writeFile(path.join(remoteMediaDir, `${m4aId}.m4a`), m4aBytes);

  const remoteAnnotations = {
    schema: SCHEMA_VERSION,
    items: [{
      id: 'a-remote-voice',
      scene: 'home',
      point: { x: 0.2, y: 0.2 },
      text: '标题改大 2px',
      'x-transcript': '标题再改大两个像素',
      'x-attachments': [
        { id: webmId, kind: 'audio', name: '语音.webm', mime: 'audio/webm', durationMs: 2500 },
        { id: m4aId, kind: 'audio', name: '语音.m4a', mime: 'audio/mp4', durationMs: 1800 },
      ],
    }],
  };
  await writeFile(path.join(remoteDir, 'canvas', 'annotations.json'), JSON.stringify(remoteAnnotations, null, 2));

  assert.equal(collectMediaItems(remoteAnnotations).length, 2);

  const result = await pullFeedback({
    projectDir: localDir,
    remote: remoteDir,
    homeDir: localHome,
    remoteHome,
  });

  assert.equal(result.stats.addedItems, 1);
  assert.deepEqual(new Set(result.media.copied), new Set([webmId, m4aId]));

  const localScope = await computeLocalProjectScope(path.join(localDir, 'canvas'));
  const copiedWebm = await readFile(path.join(localHome, 'review-media', localScope, `${webmId}.webm`));
  const copiedM4a = await readFile(path.join(localHome, 'review-media', localScope, `${m4aId}.m4a`));
  assert.deepEqual(copiedWebm, webmBytes);
  assert.deepEqual(copiedM4a, m4aBytes);

  const localDoc = JSON.parse(await readFile(path.join(localDir, 'canvas', 'annotations.json'), 'utf8'));
  const pulled = localDoc.items.find(i => i.id === 'a-remote-voice');
  assert.equal(pulled['x-transcript'], '标题再改大两个像素');
  assert.equal(pulled['x-attachments'].length, 2);
});

function buildMinimalWebp() {
  // Minimal valid RIFF....WEBPVP8 header (24 bytes)
  const buf = Buffer.alloc(24);
  buf.write('RIFF', 0, 4, 'ascii');
  buf.writeUInt32LE(16, 4);
  buf.write('WEBP', 8, 4, 'ascii');
  buf.write('VP8 ', 12, 4, 'ascii');
  buf.writeUInt32LE(4, 16);
  return buf;
}

test('[持久化] review-media：mediaReferences 扫描 frozenItems 且删除原评论后 changes/archive 媒体仍 200 并受 cleanup 保护', async t => {
  const cropId = randomUUID();
  const audioId = randomUUID();
  const replyAudioId = randomUUID();
  const archiveCropId = randomUUID();
  const archiveAudioId = randomUUID();
  const orphanAudioId = randomUUID();

  // 1) 单元测试：mediaReferences 同时覆盖 items 与 batches[].frozenItems（含 anchor/x-anchor cropRef 与 attachments/x-attachments/replies）
  const scanned = mediaReferences({
    items: [],
    batches: [{
      batchId: 'batch-1',
      frozenItems: [{
        id: 'chg-1',
        anchor: { cropRef: { id: cropId } },
        attachments: [{ id: audioId, kind: 'audio', mime: 'audio/webm' }],
        replies: [{ id: 'r1', attachments: [{ id: replyAudioId, kind: 'audio', mime: 'audio/mp4' }] }],
      }],
    }],
  });
  assert.equal(scanned.get(cropId.toLowerCase())?.ext, 'webp');
  assert.equal(scanned.get(audioId.toLowerCase())?.ext, 'webm');
  assert.equal(scanned.get(replyAudioId.toLowerCase())?.ext, 'm4a');

  // 2) 端到端 HTTP 验证：上传媒体 → 删除原评论（annotations.json 清空）→ 仅 changes.json 与 changes.archive.json 持有冻结引用
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-frozen-media-'));
  const projectDir = path.join(tmp, 'proj');
  const homeDir = path.join(tmp, 'home');
  const descDir = await createMinimalProject(projectDir);

  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = homeDir;
  let server;
  try {
    server = await start({ project: projectDir, port: 0 });
  } finally {
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
  }
  t.after(async () => {
    await server.close();
    await rm(tmp, { recursive: true, force: true });
  });
  const origin = server.origin;
  const projectBase = `${origin}/${server.slug}`;

  const pageUrl = new URL(`${projectBase}/`);
  const pageHtml = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: Number(pageUrl.port),
      path: pageUrl.pathname,
      method: 'GET',
      agent: false,
      headers: { Host: pageUrl.host, Connection: 'close', 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'same-origin' },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
    req.end();
  });
  const tokenMatch = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})"/i.exec(pageHtml);
  assert.ok(tokenMatch?.[1]);
  const authHeaders = {
    Origin: origin,
    'Sec-Fetch-Site': 'same-origin',
    'X-Miyoo-Page-Token': tokenMatch[1],
  };

  const webpBytes = buildMinimalWebp();
  const webmBytes = buildMinimalWebm('webm');
  const m4aBytes = buildMinimalAudioMp4({ fragmented: true });

  for (const [id, mime, bytes] of [
    [cropId, 'image/webp', webpBytes],
    [audioId, 'audio/webm', webmBytes],
    [replyAudioId, 'audio/mp4', m4aBytes],
    [archiveCropId, 'image/webp', webpBytes],
    [archiveAudioId, 'audio/webm', webmBytes],
    [orphanAudioId, 'audio/webm', webmBytes],
  ]) {
    const up = await fetch(`${projectBase}/api/annotations/media?id=${id}`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': mime },
      body: bytes,
    });
    assert.equal(up.status, 200, `上传 ${id} 应成功`);
  }

  // 原评论已从 annotations.json 删除，仅保留在 changes.json 与 changes.archive.json 的 frozenItems 中
  await writeFile(path.join(descDir, 'annotations.json'), JSON.stringify({ schema: SCHEMA_VERSION, items: [] }, null, 2));
  await writeFile(path.join(descDir, 'changes.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [],
    batches: [{
      batchId: 'batch-live',
      status: 'done',
      frozenItems: [{
        id: 'chg-live-1',
        kind: 'comment',
        anchor: { cropRef: { id: cropId } },
        attachments: [{ id: audioId, kind: 'audio', mime: 'audio/webm' }],
        replies: [{ id: 'rep-1', attachments: [{ id: replyAudioId, kind: 'audio', mime: 'audio/mp4' }] }],
      }],
    }],
  }, null, 2));
  await writeFile(path.join(descDir, 'changes.archive.json'), JSON.stringify({
    schemaVersion: 1,
    batches: [{
      batchId: 'batch-arch',
      status: 'done',
      frozenItems: [{
        id: 'chg-arch-1',
        kind: 'comment',
        'x-anchor': { cropRef: { id: archiveCropId } },
        'x-attachments': [{ id: archiveAudioId, kind: 'audio', mime: 'audio/webm' }],
      }],
    }],
  }, null, 2));

  // 读取全部冻结/归档媒体均返回 200（非 404）
  for (const id of [cropId, audioId, replyAudioId, archiveCropId, archiveAudioId]) {
    const res = await fetch(`${projectBase}/api/annotations/media?id=${id}`);
    assert.equal(res.status, 200, `冻结/归档引用媒体 ${id} 应仍可读`);
  }

  // 触发 cleanup：传入全部 ID，仅真正孤儿 orphanAudioId 可被删除，冻结/归档引用全部受保护
  const cleanupRes = await fetch(`${projectBase}/api/annotations/media?action=cleanup`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      targetIds: [cropId, audioId, replyAudioId, archiveCropId, archiveAudioId, orphanAudioId],
      protectedIds: [],
    }),
  });
  assert.equal(cleanupRes.status, 200);
  const cleanupBody = await cleanupRes.json();
  assert.deepEqual(cleanupBody.removed, [orphanAudioId.toLowerCase()]);

  // cleanup 之后冻结与归档媒体依然 200 可读
  for (const id of [cropId, audioId, replyAudioId, archiveCropId, archiveAudioId]) {
    const res = await fetch(`${projectBase}/api/annotations/media?id=${id}`);
    assert.equal(res.status, 200, `cleanup 后冻结/归档引用媒体 ${id} 仍应可读`);
  }
});
