import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createIdbCompanionPool } from '../src/domains/surfaces/idb-companion-client.mjs';

function encodeVarint(n) {
  let v = BigInt(n);
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function bytesField(fieldNo, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return Buffer.concat([encodeVarint((fieldNo << 3) | 2), encodeVarint(buf.length), buf]);
}

function frameGrpc(payload) {
  const out = Buffer.allocUnsafe(5 + payload.length);
  out[0] = 0;
  out.writeUInt32BE(payload.length, 1);
  payload.copy(out, 5);
  return out;
}

function splitGrpcFrames(raw) {
  const frames = [];
  let pos = 0;
  while (pos + 5 <= raw.length) {
    const len = raw.readUInt32BE(pos + 1);
    frames.push(raw.subarray(pos + 5, pos + 5 + len));
    pos += 5 + len;
  }
  return frames;
}

test('[Server] createIdbCompanionPool 直连 Unix HTTP/2 gRPC 完成截图、手势/文本/组合键与 gRPC 13 重试', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-'));
  const sockPath = path.join(dir, 'c.sock');
  const seenCalls = [];
  let a11yAttempts = 0;
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

  const server = http2.createServer();
  server.on('stream', (stream, headers) => {
    const rpcPath = headers[':path'];
    if (rpcPath === '/idb.CompanionService/video_stream') {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
      stream.once('data', () => {
        const payloadMsg = bytesField(2, fakeJpeg);
        const respMsg = bytesField(2, payloadMsg);
        stream.end(frameGrpc(respMsg));
      });
      stream.on('end', () => {});
      return;
    }
    const chunks = [];
    stream.on('data', chunk => chunks.push(chunk));
    stream.on('end', () => {
      const raw = Buffer.concat(chunks);
      const frames = splitGrpcFrames(raw);
      seenCalls.push({ rpcPath, frames });

      if (rpcPath === '/idb.CompanionService/screenshot') {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc+proto' }, { waitForTrailers: true });
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        const proto = bytesField(1, fakeJpeg);
        stream.end(frameGrpc(proto));
        return;
      }

      if (rpcPath === '/idb.CompanionService/accessibility_info') {
        a11yAttempts += 1;
        stream.respond({ ':status': 200, 'content-type': 'application/grpc+proto' }, { waitForTrailers: true });
        if (a11yAttempts === 1) {
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '13', 'grpc-message': 'AX%20busy' }));
          stream.end();
          return;
        }
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        const proto = bytesField(1, '[{"role":"AXApplication"}]');
        stream.end(frameGrpc(proto));
        return;
      }

      stream.respond({ ':status': 200, 'content-type': 'application/grpc+proto' }, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
      stream.end(frameGrpc(Buffer.alloc(0)));
    });
  });

  await new Promise(resolve => server.listen(sockPath, resolve));
  const pool = createIdbCompanionPool({ socketPathForUdid: () => sockPath });

  try {
    assert.equal(pool.isAvailable(), true);

    // 1) screenshot
    const shot = await pool.screenshot('SIM-1', { quality: 0.72 });
    assert.equal(shot.mime, 'image/jpeg');
    assert.deepEqual(shot.buffer, fakeJpeg);

    // 2) tap (DOWN + UP = 2 frames)
    await pool.tap('SIM-1', 120, 340);
    const tapCall = seenCalls.at(-1);
    assert.equal(tapCall.rpcPath, '/idb.CompanionService/hid');
    assert.equal(tapCall.frames.length, 2);

    // 3) swipe (1 frame with field 2)
    await pool.swipe('SIM-1', 100, 500, 100, 200, 0.2);
    const swipeCall = seenCalls.at(-1);
    assert.equal(swipeCall.rpcPath, '/idb.CompanionService/hid');
    assert.equal(swipeCall.frames.length, 1);
    assert.equal(swipeCall.frames[0][0], (2 << 3) | 2);

    // 4) key with command modifier (Cmd down, key down, key up, Cmd up = 4 frames)
    await pool.key('SIM-1', 25, { command: true });
    const keyCall = seenCalls.at(-1);
    assert.equal(keyCall.rpcPath, '/idb.CompanionService/hid');
    assert.equal(keyCall.frames.length, 4);

    // 5) text (1 frame with field 9)
    await pool.text('SIM-1', 'hello');
    const textCall = seenCalls.at(-1);
    assert.equal(textCall.rpcPath, '/idb.CompanionService/hid');
    assert.equal(textCall.frames.length, 1);
    assert.equal(textCall.frames[0][0], (9 << 3) | 2);
    assert.equal(textCall.frames[0].includes(Buffer.from('hello')), true);

    // 6) accessibility_info auto-retries once on gRPC 13
    const a11yJson = await pool.accessibilityInfo('SIM-1');
    assert.equal(a11yAttempts, 2);
    assert.equal(a11yJson, '[{"role":"AXApplication"}]');

    // 7) openMjpegStream emits parsed JPEG frames cleanly and closes duplex stream
    const streamed = [];
    let streamHandle = null;
    await new Promise((resolve, reject) => {
      pool.openMjpegStream('SIM-1', {
        fps: 24,
        quality: 0.62,
        scaleFactor: 0.5,
        onFrame: buf => {
          streamed.push(buf);
          setImmediate(() => {
            streamHandle?.close();
            resolve();
          });
        },
        onError: reject,
      }).then(h => { streamHandle = h; }).catch(reject);
    });
    assert.equal(streamed.length, 1);
    assert.deepEqual(streamed[0], fakeJpeg);
  } finally {
    pool.dispose();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
