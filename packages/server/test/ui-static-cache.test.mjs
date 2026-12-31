import assert from 'node:assert/strict';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import {
  IMMUTABLE_UI_CACHE_CONTROL,
  REVALIDATE_UI_CACHE_CONTROL,
  ifNoneMatchMatches,
  isImmutableUiFilename,
  selectUiEncoding,
} from '../src/domains/kernel/ui-static-cache.mjs';
import { start } from '../src/server.mjs';

const fixture = new URL('./fixtures/schema-v0/', import.meta.url);

function rawHttpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'GET', headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('[机制] ui-static-cache: 哈希产物与入口文件缓存策略判定及 Accept-Encoding/ETag 解析', () => {
  // 带内容哈希的 chunk 与静态资源走 immutable
  assert.equal(isImmutableUiFilename('chunk-ZC5WZ252.js'), true);
  assert.equal(isImmutableUiFilename('Inter-ABCD1234.woff2'), true);
  assert.equal(isImmutableUiFilename('status-wifi-1a2b3c4d.svg'), true);

  // 入口与固定文件名严禁走 immutable（保证 runtime:sync 换版后即时生效）
  assert.equal(isImmutableUiFilename('workspace.js'), false);
  assert.equal(isImmutableUiFilename('workspace.css'), false);
  assert.equal(isImmutableUiFilename('lucide-icons-chunk.js'), false);
  assert.equal(isImmutableUiFilename('voice-stt-worker.js'), false);
  assert.equal(isImmutableUiFilename('favicon.svg'), false);
  assert.equal(isImmutableUiFilename('icon-192.png'), false);
  assert.equal(isImmutableUiFilename('portrait-miyoo-1.png'), false);

  // Accept-Encoding 优先 br，其次 gzip，忽略 q=0
  assert.equal(selectUiEncoding('gzip, deflate, br'), 'br');
  assert.equal(selectUiEncoding('gzip, deflate'), 'gzip');
  assert.equal(selectUiEncoding('br;q=0, gzip;q=0.8'), 'gzip');
  assert.equal(selectUiEncoding('br;q=0, gzip;q=0'), null);
  assert.equal(selectUiEncoding(undefined), null);

  // If-None-Match 兼容强/弱 ETag、多值与通配符
  assert.equal(ifNoneMatchMatches('"abc123-br"', '"abc123-br"'), true);
  assert.equal(ifNoneMatchMatches('W/"abc123-br"', '"abc123-br"'), true);
  assert.equal(ifNoneMatchMatches('"other", "abc123-br"', '"abc123-br"'), true);
  assert.equal(ifNoneMatchMatches('*', '"abc123-br"'), true);
  assert.equal(ifNoneMatchMatches('"different"', '"abc123-br"'), false);
});

test('[业务] /ui/* 静态资源：哈希 chunk 下发 immutable + br/gzip，入口文件走强 ETag + 304 + no-cache 且换版自动失效', async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-ui-cache-'));
  const miyooHome = path.join(tmp, 'home');
  const project = path.join(tmp, 'project');
  const distDir = path.join(tmp, 'dist');
  await cp(fixture, project, { recursive: true });
  await cp(new URL('../../canvas/dist/index.html', import.meta.url), path.join(distDir, 'index.html'));

  const chunkPayload = `export const payload = ${JSON.stringify('miyoo-chunk-'.repeat(220))};\n`;
  const entryPayloadV1 = `export const version = "v1"; // ${'pad-'.repeat(400)}\n`;
  const entryPayloadV2 = `export const version = "v2-after-runtime-sync"; // ${'pad-'.repeat(405)}\n`;
  const tinyCss = 'body{margin:0}';
  await writeFile(path.join(distDir, 'chunk-AB12CD34.js'), chunkPayload, 'utf8');
  await writeFile(path.join(distDir, 'workspace.js'), entryPayloadV1, 'utf8');
  await writeFile(path.join(distDir, 'workspace.css'), tinyCss, 'utf8');
  await writeFile(path.join(distDir, 'lucide-icons-chunk.js'), entryPayloadV1, 'utf8');

  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  let localApp = null;
  let publicApp = null;
  t.after(async () => {
    await localApp?.close().catch(() => {});
    await publicApp?.close().catch(() => {});
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  localApp = await start({ project, port: 0, lock: false, dist: distDir });

  // 1) 哈希 chunk：immutable + br 压缩
  const chunkBr = await rawHttpGet(`${localApp.origin}/ui/chunk-AB12CD34.js`, {
    'Accept-Encoding': 'gzip, deflate, br',
  });
  assert.equal(chunkBr.status, 200);
  assert.equal(chunkBr.headers['cache-control'], IMMUTABLE_UI_CACHE_CONTROL);
  assert.equal(chunkBr.headers['content-encoding'], 'br');
  assert.equal(chunkBr.headers.vary, 'Accept-Encoding');
  assert.ok(chunkBr.headers.etag?.startsWith('"'));
  assert.equal(brotliDecompressSync(chunkBr.body).toString('utf8'), chunkPayload);

  // 2) 哈希 chunk：仅接受 gzip 时输出 gzip
  const chunkGzip = await rawHttpGet(`${localApp.origin}/ui/chunk-AB12CD34.js`, {
    'Accept-Encoding': 'gzip',
  });
  assert.equal(chunkGzip.status, 200);
  assert.equal(chunkGzip.headers['content-encoding'], 'gzip');
  assert.equal(gunzipSync(chunkGzip.body).toString('utf8'), chunkPayload);

  // 3) 入口 workspace.js：no-cache + 强 ETag + If-None-Match 返回 304
  const entry1 = await rawHttpGet(`${localApp.origin}/ui/workspace.js`, {
    'Accept-Encoding': 'br',
  });
  assert.equal(entry1.status, 200);
  assert.equal(entry1.headers['cache-control'], REVALIDATE_UI_CACHE_CONTROL);
  assert.equal(entry1.headers['content-encoding'], 'br');
  assert.ok(entry1.headers.etag);

  const entry304 = await rawHttpGet(`${localApp.origin}/ui/workspace.js`, {
    'Accept-Encoding': 'br',
    'If-None-Match': entry1.headers.etag,
  });
  assert.equal(entry304.status, 304);
  assert.equal(entry304.headers['cache-control'], REVALIDATE_UI_CACHE_CONTROL);
  assert.equal(entry304.headers.etag, entry1.headers.etag);
  assert.equal(entry304.body.length, 0);

  // 4) 模拟换版覆盖 workspace.js：旧 ETag 不再命中 304，直接返回新版 200
  await writeFile(path.join(distDir, 'workspace.js'), entryPayloadV2, 'utf8');
  const entry2 = await rawHttpGet(`${localApp.origin}/ui/workspace.js`, {
    'Accept-Encoding': 'br',
    'If-None-Match': entry1.headers.etag,
  });
  assert.equal(entry2.status, 200);
  assert.notEqual(entry2.headers.etag, entry1.headers.etag);
  assert.equal(brotliDecompressSync(entry2.body).toString('utf8'), entryPayloadV2);

  // 5) ≤ 1KB 的小文件不压缩、不带 Content-Encoding，但仍走 no-cache + ETag + 304
  const smallRes = await rawHttpGet(`${localApp.origin}/ui/workspace.css`, {
    'Accept-Encoding': 'br, gzip',
  });
  assert.equal(smallRes.status, 200);
  assert.equal(smallRes.headers['cache-control'], REVALIDATE_UI_CACHE_CONTROL);
  assert.equal(smallRes.headers['content-encoding'], undefined);
  assert.equal(smallRes.body.toString('utf8'), tinyCss);

  // 6) lucide-icons-chunk.js 同样不走 immutable
  const lucideRes = await rawHttpGet(`${localApp.origin}/ui/lucide-icons-chunk.js`, {
    'Accept-Encoding': 'gzip',
  });
  assert.equal(lucideRes.status, 200);
  assert.equal(lucideRes.headers['cache-control'], REVALIDATE_UI_CACHE_CONTROL);
  assert.equal(lucideRes.headers['content-encoding'], 'gzip');

  // 7) 公网评审模式（publicReview: true）同样生效
  publicApp = await start({ project, port: 0, lock: false, dist: distDir, publicReview: true });
  const pubChunk = await rawHttpGet(`${publicApp.origin}/ui/chunk-AB12CD34.js`, {
    'Accept-Encoding': 'br',
  });
  assert.equal(pubChunk.status, 200);
  assert.equal(pubChunk.headers['cache-control'], IMMUTABLE_UI_CACHE_CONTROL);
  assert.equal(pubChunk.headers['content-encoding'], 'br');
  const pubEntry = await rawHttpGet(`${publicApp.origin}/ui/workspace.js`, {
    'Accept-Encoding': 'br',
    'If-None-Match': entry2.headers.etag,
  });
  assert.equal(pubEntry.status, 304);
  assert.equal(pubEntry.headers['cache-control'], REVALIDATE_UI_CACHE_CONTROL);
});
