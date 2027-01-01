import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createBlankFrameHtml } from '../src/domains/surfaces/frames/frame-html-store.mjs';
import {
  BUILTIN_FRAMES_SERVICE_ID,
  buildFrameCspHeader,
  buildFrameStaticResponseHeaders,
  createBuiltinFramesStaticService,
  isAllowedFrameStaticPath,
  resolveFrameStaticFile,
} from '../src/domains/surfaces/frames/frame-static-service.mjs';
import { handleFramesApiRequest } from '../src/domains/surfaces/frames/frames-api-handler.mjs';

function createMockRequest(method, url, headers = {}, jsonBody = undefined) {
  const chunks = jsonBody === undefined ? [] : [Buffer.from(JSON.stringify(jsonBody), 'utf8')];
  const stream = Readable.from(chunks);
  return Object.assign(stream, {
    method,
    url,
    headers,
  });
}

function createMockResponse() {
  const state = { status: 0, headers: {}, bodyText: '' };
  return {
    state,
    writeHead(status, headers = {}) {
      state.status = status;
      state.headers = headers;
      return this;
    },
    end(payload = '') {
      state.bodyText = typeof payload === 'string' ? payload : Buffer.from(payload).toString('utf8');
    },
  };
}

test('isAllowedFrameStaticPath only allows frames/<validId>.html and assets/figma/<safeFilename>', () => {
  assert.equal(isAllowedFrameStaticPath('/frames/frame-home-hero.html'), true);
  assert.equal(isAllowedFrameStaticPath('/frames/frame-home-hero.html?v=1'), true);
  assert.equal(isAllowedFrameStaticPath('/assets/figma/icon_01.svg'), true);
  assert.equal(isAllowedFrameStaticPath('/assets/figma/hero-bg.png'), true);

  const blocked = [
    '/canvas.json',
    '/changes.json',
    '/annotations.json',
    '/layout.json',
    '/.env',
    '/frames/.hidden.html',
    '/frames/../canvas.json',
    '/frames/%2e%2e/canvas.json',
    '/frames/%2e%2e%2fcanvas.json',
    '/frames/not-valid-id.html',
    '/assets/figma/../canvas.json',
    '/assets/figma/evil.html',
    '/assets/figma/evil.js',
    '/assets/other/pic.png',
  ];
  for (const p of blocked) {
    assert.equal(isAllowedFrameStaticPath(p), false, `expected blocked: ${p}`);
  }
});

test('resolveFrameStaticFile enforces whitelist, blocks symlinks, and resolves valid files', async () => {
  const descDir = await mkdtemp(path.join(os.tmpdir(), 'miyoo-frame-static-'));
  const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'miyoo-frame-outside-'));
  try {
    await createBlankFrameHtml(descDir, { frameId: 'frame-home-1' });
    await writeFile(path.join(descDir, 'canvas.json'), '{"schema":"miyoo/0"}', 'utf8');
    const figmaDir = path.join(descDir, 'assets', 'figma');
    await mkdir(figmaDir, { recursive: true });
    await writeFile(path.join(figmaDir, 'logo.png'), 'pngdata', 'utf8');

    const secretPath = path.join(outsideDir, 'secret.html');
    await writeFile(secretPath, 'secret', 'utf8');
    await symlink(secretPath, path.join(descDir, 'frames', 'frame-symlink1.html'));

    const okHtml = await resolveFrameStaticFile(descDir, '/frames/frame-home-1.html');
    assert.equal(okHtml.ok, true);
    if (okHtml.ok) assert.equal(okHtml.kind, 'frame-html');

    const okAsset = await resolveFrameStaticFile(descDir, '/assets/figma/logo.png');
    assert.equal(okAsset.ok, true);
    if (okAsset.ok) assert.equal(okAsset.kind, 'figma-asset');

    const blockedCanvas = await resolveFrameStaticFile(descDir, '/canvas.json');
    assert.deepEqual(blockedCanvas, { ok: false, status: 403, code: 'FRAME_PATH_FORBIDDEN' });

    const blockedEncoded = await resolveFrameStaticFile(descDir, '/frames/%2e%2e/canvas.json');
    assert.deepEqual(blockedEncoded, { ok: false, status: 403, code: 'FRAME_PATH_FORBIDDEN' });

    const blockedSymlink = await resolveFrameStaticFile(descDir, '/frames/frame-symlink1.html');
    assert.deepEqual(blockedSymlink, { ok: false, status: 403, code: 'SYMLINK_FORBIDDEN' });

    const missing = await resolveFrameStaticFile(descDir, '/frames/frame-missing1.html');
    assert.deepEqual(missing, { ok: false, status: 404, code: 'NOT_FOUND' });
  } finally {
    await rm(descDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});

test('buildFrameCspHeader and createBuiltinFramesStaticService produce strict script-blocking CSP', () => {
  const csp = buildFrameCspHeader('Abc123NonceXYZ');
  assert.equal(
    csp,
    "default-src 'none'; script-src 'self' 'nonce-Abc123NonceXYZ'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'none'",
  );

  // 非法 nonce 注入被剥离
  const sanitizedCsp = buildFrameCspHeader("bad; script-src 'unsafe-inline'");
  assert.doesNotMatch(sanitizedCsp, /script-src[^;]*unsafe-inline/);
  assert.doesNotMatch(sanitizedCsp, /nonce-/);
  assert.match(sanitizedCsp, /script-src 'self';/);

  const headers = buildFrameStaticResponseHeaders({ kind: 'frame-html', nonce: 'Nonce12345678' });
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['content-security-policy'], buildFrameCspHeader('Nonce12345678'));

  const svc = createBuiltinFramesStaticService('/tmp/mock-desc', {
    proxyOrigin: 'http://miyoo-frames.demo.miyoo.localhost:47631',
  });
  assert.equal(svc.id, BUILTIN_FRAMES_SERVICE_ID);
  assert.equal(svc.upstreamType, 'static');
  assert.equal(svc.readOnly, true);
  assert.equal(svc.spaFallback, false);
});

test('handleFramesApiRequest enforces same-origin + page token and serves POST/PATCH/DELETE', async () => {
  const descDir = await mkdtemp(path.join(os.tmpdir(), 'miyoo-frames-api-'));
  const origin = 'http://127.0.0.1:47631';
  const validToken = 'page-token-valid-123';
  const rt = {
    descDir,
    verifyPageToken: token => token === validToken,
  };
  try {
    // 1. 跨站请求被拦截 403
    const crossSiteRes = createMockResponse();
    await handleFramesApiRequest({
      request: createMockRequest('POST', '/api/frames', {
        'sec-fetch-site': 'cross-site',
        origin: 'https://evil.example',
      }, { title: 'Evil' }),
      response: crossSiteRes,
      rt,
      subpath: '/api/frames',
      origin,
    });
    assert.equal(crossSiteRes.state.status, 403);

    // 2. 缺 PageToken 浏览器请求被拦截 403
    const noTokenRes = createMockResponse();
    await handleFramesApiRequest({
      request: createMockRequest('POST', '/api/frames', {
        'sec-fetch-site': 'same-origin',
        origin,
      }, { title: 'No Token' }),
      response: noTokenRes,
      rt,
      subpath: '/api/frames',
      origin,
    });
    assert.equal(noTokenRes.state.status, 403);

    // 3. POST /api/frames 正常创建
    const createRes = createMockResponse();
    await handleFramesApiRequest({
      request: createMockRequest('POST', '/api/frames', {
        'sec-fetch-site': 'same-origin',
        origin,
        'x-miyoo-page-token': validToken,
      }, { frameId: 'frame-api-1', title: 'API Frame' }),
      response: createRes,
      rt,
      subpath: '/api/frames',
      origin,
    });
    assert.equal(createRes.state.status, 201);
    const createdBody = JSON.parse(createRes.state.bodyText);
    assert.equal(createdBody.ok, true);
    assert.equal(createdBody.frameId, 'frame-api-1');
    assert.equal(createdBody.path, 'frames/frame-api-1.html');
    assert.ok(typeof createdBody.etag === 'string' && createdBody.etag.startsWith('W/"'));
    assert.equal(createRes.state.headers.ETag, createdBody.etag);

    // 4. PATCH /api/frames/:frameId 正常覆写
    const patchRes = createMockResponse();
    await handleFramesApiRequest({
      request: createMockRequest('PATCH', '/api/frames/frame-api-1', {
        'sec-fetch-site': 'same-origin',
        origin,
        'x-miyoo-page-token': validToken,
      }, { ops: [{ nodeId: 'root', styles: { backgroundColor: '#123456' } }] }),
      response: patchRes,
      rt,
      subpath: '/api/frames/frame-api-1',
      origin,
    });
    assert.equal(patchRes.state.status, 200);
    const patchBody = JSON.parse(patchRes.state.bodyText);
    assert.equal(patchBody.ok, true);
    assert.equal(patchBody.frameId, 'frame-api-1');
    assert.ok(patchBody.etag);

    // 5. PATCH 违规注入返回 422
    const injectRes = createMockResponse();
    await handleFramesApiRequest({
      request: createMockRequest('PATCH', '/api/frames/frame-api-1', {
        'sec-fetch-site': 'same-origin',
        origin,
        'x-miyoo-page-token': validToken,
      }, { ops: [{ nodeId: 'root', styles: { color: 'red; } body { display:none' } }] }),
      response: injectRes,
      rt,
      subpath: '/api/frames/frame-api-1',
      origin,
    });
    assert.equal(injectRes.state.status, 422);

    // 6. DELETE /api/frames/:frameId 正常删除
    const deleteRes = createMockResponse();
    await handleFramesApiRequest({
      request: createMockRequest('DELETE', '/api/frames/frame-api-1', {
        'sec-fetch-site': 'same-origin',
        origin,
        'x-miyoo-page-token': validToken,
      }),
      response: deleteRes,
      rt,
      subpath: '/api/frames/frame-api-1',
      origin,
    });
    assert.equal(deleteRes.state.status, 200);
    assert.deepEqual(JSON.parse(deleteRes.state.bodyText), {
      ok: true,
      frameId: 'frame-api-1',
      deleted: true,
    });
  } finally {
    await rm(descDir, { recursive: true, force: true });
  }
});
