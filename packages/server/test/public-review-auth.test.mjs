import assert from 'node:assert/strict';
import http from 'node:http';
import { connect as netConnect } from 'node:net';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { start } from '../src/server.mjs';
import { LOCAL_CAPABILITIES, PUBLIC_COMMENTER_CAPABILITIES, PUBLIC_VIEWER_CAPABILITIES } from '../src/domains/security-public/public-review-guard.mjs';
import {
  issueSessionCookie,
  reviewerCookieNameFor,
  sessionCookieNameFor,
  verifySessionCookie,
} from '../src/domains/security-public/public-auth.mjs';
import { DEFAULT_MAX_VIDEO_BYTES, DEFAULT_PUBLIC_MAX_VIDEO_BYTES } from '../src/domains/storage/review-media.mjs';
import { createRateLimiter, extractClientIp } from '../src/domains/security-public/rate-limit.mjs';

function rawReq(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function cookiePairHeader(setCookies) {
  const list = Array.isArray(setCookies) ? setCookies : (setCookies ? [setCookies] : []);
  return list.map(item => item.split(';', 1)[0]).join('; ');
}

function minimalValidMp4(padBytes = 0) {
  const ftyp = Buffer.alloc(16);
  ftyp.writeUInt32BE(16, 0);
  ftyp.write('ftypisom', 4, 'latin1');
  const moov = Buffer.alloc(16);
  moov.writeUInt32BE(16, 0);
  moov.write('moov', 4, 'latin1');
  const mdatLen = 16 + padBytes;
  const mdat = Buffer.alloc(mdatLen);
  mdat.writeUInt32BE(mdatLen, 0);
  mdat.write('mdat', 4, 'latin1');
  return Buffer.concat([ftyp, moov, mdat]);
}

async function createProjectFixture(rootDir, name, title, initialAnnotations = null) {
  const projectDir = path.join(rootDir, name);
  const descDir = path.join(projectDir, 'canvas');
  await mkdir(descDir, { recursive: true });
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title,
    scenes: [
      { id: 'home', title: 'Home', source: { kind: 'url', url: 'https://example.com/' } },
    ],
  }, null, 2));
  if (initialAnnotations) {
    await writeFile(path.join(descDir, 'annotations.json'), JSON.stringify(initialAnnotations, null, 2));
  }
  return projectDir;
}

test('[鉴权] 双口令鉴权、HTML 壳与 401 约定、?token 302 剥离、Host-only Cookie、x-reviewer-id 归属与配额护栏', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-pub-auth-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const demoDir = await createProjectFixture(tmp, 'demo', 'Public Review Demo', {
    schema: 'miyoo/0',
    items: [
      {
        id: 'local-note',
        scene: 'home',
        point: { x: 0.5, y: 0.5 },
        text: '本地已有标注',
        author: 'LocalDev',
        createdAt: '2026-12-19T00:00:00.000Z',
        status: 'open',
      },
    ],
  });
  const otherDir = await createProjectFixture(tmp, 'other', 'Other Project');
  const miyooHome = path.join(tmp, 'home');

  const app = await start({
    port: 0,
    lock: false,
    miyooHome,
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    maxAnnotationItems: 3,
    maxAnnotationBytes: 4096,
    maxMediaTotalBytes: 2048,
    rateLimits: {
      auth: { max: 20, windowMs: 60_000 },
      annotations: { max: 30, windowMs: 60_000 },
      media: { max: 2, windowMs: 60_000 },
    },
    cloudConfig: {
      sessionSecret: 'auth-test-secret-0123456789',
      projects: {
        demo: { projectDir: demoDir, viewToken: 'demo-view-tok', reviewToken: 'demo-review-tok' },
        other: { projectDir: otherDir, viewToken: 'other-view-tok', reviewToken: 'other-review-tok' },
      },
    },
  });
  t.after(() => app.close());

  const mainHost = 'canvas.example.com';
  const mainOrigin = 'https://canvas.example.com';

  // 1) 未带 token 访问 GET /demo/ 返回前端 HTML 壳（无 pageToken、无画布数据、frame-src 'none'）；/api/canvas 返回 401 约定体
  const shellRes = await rawReq(app.port, { path: '/demo/', headers: { Host: mainHost } });
  assert.equal(shellRes.status, 200);
  assert.match(shellRes.headers['content-type'], /text\/html/);
  assert.doesNotMatch(shellRes.body, /miyoo-page-token/);
  assert.match(shellRes.body, /<meta name="miyoo-server-mode" content="public-review">/);
  assert.match(shellRes.headers['content-security-policy'], /frame-src 'none'/);

  const unauthCanvas = await rawReq(app.port, { path: '/demo/api/canvas', headers: { Host: mainHost } });
  assert.equal(unauthCanvas.status, 401);
  const unauthBody = JSON.parse(unauthCanvas.body);
  assert.equal(unauthBody.error, 'auth_required');
  assert.equal(unauthBody.authRequired, true);
  assert.equal(unauthBody.slug, 'demo');
  assert.equal(unauthBody.title, 'Public Review Demo');
  assert.equal(unauthBody.canvas, undefined);

  // 2) URL ?token=<viewToken> 校验通过后 302 剥离 token 保留 scene，并种 Host-only HttpOnly Secure SameSite=Lax Cookie
  const badQuery = await rawReq(app.port, { path: '/demo/?token=wrong', headers: { Host: mainHost } });
  assert.equal(badQuery.status, 401);
  assert.equal(badQuery.headers['set-cookie'], undefined);

  const viewExchange = await rawReq(app.port, { path: '/demo/?token=demo-view-tok&scene=home', headers: { Host: mainHost } });
  assert.equal(viewExchange.status, 302);
  assert.equal(viewExchange.headers.location, '/demo/?scene=home');
  assert.equal(viewExchange.headers['referrer-policy'], 'no-referrer');
  const viewSetCookies = viewExchange.headers['set-cookie'];
  assert.equal(viewSetCookies.length, 1);
  assert.match(viewSetCookies[0], new RegExp(`^${sessionCookieNameFor('demo')}=`));
  assert.match(viewSetCookies[0], /Path=\//);
  assert.match(viewSetCookies[0], /Domain=\.canvas\.example\.com/);
  assert.doesNotMatch(viewSetCookies[0], /Domain=\.example\.com(?:;|$)/i);
  assert.match(viewSetCookies[0], /HttpOnly/);
  assert.match(viewSetCookies[0], /SameSite=Lax/);
  assert.match(viewSetCookies[0], /Secure/);

  const viewCookie = cookiePairHeader(viewSetCookies);
  const viewCanvas = await rawReq(app.port, { path: '/demo/api/canvas', headers: { Host: mainHost, Cookie: viewCookie } });
  assert.equal(viewCanvas.status, 200);
  const viewData = JSON.parse(viewCanvas.body);
  assert.equal(viewData.runtime.serverMode, 'public-review');
  assert.deepEqual(viewData.runtime.capabilities, [...PUBLIC_VIEWER_CAPABILITIES]);
  assert.equal(viewData.runtime.viewerAuthorId, null);
  assert.equal(viewData.runtime.maxMediaBytes, DEFAULT_PUBLIC_MAX_VIDEO_BYTES);

  // 跨项目 Cookie 隔离：demo 的 Cookie 不能访问 other
  const crossProj = await rawReq(app.port, { path: '/other/api/canvas', headers: { Host: mainHost, Cookie: viewCookie } });
  assert.equal(crossProj.status, 401);

  // 只读 Viewer 禁止写标注，但允许携带 PageToken 访问 /api/snapshot-image（放行至 auth: 'view'，不再返回 CAPABILITY_DENIED）
  const viewerHtml = await rawReq(app.port, { path: '/demo/', headers: { Host: mainHost, Cookie: viewCookie } });
  const viewerPageToken = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})">/i.exec(viewerHtml.body)?.[1];
  assert.ok(viewerPageToken);
  const viewerWrite = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': viewerPageToken, 'Content-Type': 'application/json',
      'If-Match': `"${viewData.etags.annotations}"`, Cookie: viewCookie,
    },
    body: JSON.stringify({ op: 'add', item: { id: 'v1', scene: 'home', point: { x: 0.1, y: 0.1 }, text: 'hi' } }),
  });
  assert.equal(viewerWrite.status, 403);

  const viewerSnapshotNoToken = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/snapshot-image',
    headers: {
      Host: mainHost, Origin: mainOrigin, Referer: `${mainOrigin}/demo/`, 'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json', Cookie: viewCookie,
    },
    body: JSON.stringify({ boardId: 'home', url: 'https://cdn.example.com/a.png' }),
  });
  assert.equal(viewerSnapshotNoToken.status, 403);

  // 3) POST /demo/api/auth 校验 reviewToken 种下会话 Cookie + 匿名归属 Cookie（miyoo_reviewer_id）
  const wrongAuth = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: { Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'bad-token' }),
  });
  assert.equal(wrongAuth.status, 401);

  const authA = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: { Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'demo-review-tok' }),
  });
  assert.equal(authA.status, 200);
  const authABody = JSON.parse(authA.body);
  assert.equal(authABody.ok, true);
  assert.equal(authABody.role, 'commenter');
  assert.deepEqual(authABody.capabilities, [...PUBLIC_COMMENTER_CAPABILITIES]);
  assert.match(authABody.viewerAuthorId, /^anon-[0-9a-f]{12}$/);
  assert.equal(authA.headers['set-cookie'].length, 2);
  assert.ok(authA.headers['set-cookie'].some(c => c.startsWith(`${sessionCookieNameFor('demo')}=`) && /Domain=\.canvas\.example\.com/.test(c) && /HttpOnly/.test(c) && /Secure/.test(c)));
  assert.ok(authA.headers['set-cookie'].some(c => c.startsWith(`${reviewerCookieNameFor('demo')}=`) && /Domain=\.canvas\.example\.com/.test(c) && /HttpOnly/.test(c) && /Secure/.test(c)));
  const cookieA = cookiePairHeader(authA.headers['set-cookie']);

  // 访客 B 独立签发不同匿名归属 Cookie
  const authB = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: { Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'demo-review-tok' }),
  });
  const authBBody = JSON.parse(authB.body);
  assert.notEqual(authBBody.viewerAuthorId, authABody.viewerAuthorId);
  const cookieB = cookiePairHeader(authB.headers['set-cookie']);

  const htmlA = await rawReq(app.port, { path: '/demo/', headers: { Host: mainHost, Cookie: cookieA } });
  const pageTokenA = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})">/i.exec(htmlA.body)?.[1];
  assert.ok(pageTokenA);

  const canvasA = JSON.parse((await rawReq(app.port, { path: '/demo/api/canvas', headers: { Host: mainHost, Cookie: cookieA } })).body);
  assert.equal(canvasA.runtime.viewerAuthorId, authABody.viewerAuthorId);
  let etag = canvasA.etags.annotations;

  // 4) 缺少或伪造 X-Miyoo-Page-Token 一律 403
  const missingPt = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json', 'If-Match': `"${etag}"`, Cookie: cookieA,
    },
    body: JSON.stringify({ op: 'add', item: { id: 'note-a', scene: 'home', point: { x: 0.2, y: 0.2 }, text: 'A comment' } }),
  });
  assert.equal(missingPt.status, 403);

  // 5) 访客 A 创建标注：即使客户端试图伪造 x-reviewer-id，服务端强制覆写为真实 viewerAuthorId；禁止创建 resolved 标注
  const addResolved = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA, 'Content-Type': 'application/json',
      'If-Match': `"${etag}"`, Cookie: cookieA,
    },
    body: JSON.stringify({
      op: 'add',
      item: { id: 'note-res', scene: 'home', point: { x: 0.2, y: 0.2 }, text: 'bad', status: 'resolved' },
    }),
  });
  assert.equal(addResolved.status, 403);

  const addA = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA, 'Content-Type': 'application/json',
      'If-Match': `"${etag}"`, Cookie: cookieA,
    },
    body: JSON.stringify({
      op: 'add',
      item: {
        id: 'note-a',
        scene: 'home',
        point: { x: 0.2, y: 0.2 },
        text: 'A 的评论',
        author: '访客A',
        createdAt: '2026-12-19T01:00:00.000Z',
        'x-reviewer-id': 'anon-ffffffffffff',
      },
    }),
  });
  assert.equal(addA.status, 200);
  const addABody = JSON.parse(addA.body);
  etag = addABody.etag;
  const savedA = addABody.data.items.find(item => item.id === 'note-a');
  assert.equal(savedA['x-reviewer-id'], authABody.viewerAuthorId);

  // 6) 访客 A 可编辑本人标注文本，但禁止改为 resolved；禁止编辑/删除本地已有标注
  const resolveOwn = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA, 'Content-Type': 'application/json',
      'If-Match': `"${etag}"`, Cookie: cookieA,
    },
    body: JSON.stringify({ op: 'update', id: 'note-a', changes: { status: 'resolved' } }),
  });
  assert.equal(resolveOwn.status, 403);

  const editOwn = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA, 'Content-Type': 'application/json',
      'If-Match': `"${etag}"`, Cookie: cookieA,
    },
    body: JSON.stringify({ op: 'update', id: 'note-a', changes: { text: 'A 更新后的评论' } }),
  });
  assert.equal(editOwn.status, 200);
  etag = JSON.parse(editOwn.body).etag;

  const deleteLocal = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA, 'Content-Type': 'application/json',
      'If-Match': `"${etag}"`, Cookie: cookieA,
    },
    body: JSON.stringify({ op: 'delete', id: 'local-note' }),
  });
  assert.equal(deleteLocal.status, 403);

  // 7) 访客 B 禁止编辑/删除访客 A 的标注；可回复并仅删改本人回复
  const bEditA = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA, 'Content-Type': 'application/json',
      'If-Match': `"${etag}"`, Cookie: cookieB,
    },
    body: JSON.stringify({ op: 'update', id: 'note-a', changes: { text: '篡改' } }),
  });
  assert.equal(bEditA.status, 403);

  const bDeleteA = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA, 'Content-Type': 'application/json',
      'If-Match': `"${etag}"`, Cookie: cookieB,
    },
    body: JSON.stringify({ op: 'delete', id: 'note-a' }),
  });
  assert.equal(bDeleteA.status, 403);

  const bReply = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA, 'Content-Type': 'application/json',
      'If-Match': `"${etag}"`, Cookie: cookieB,
    },
    body: JSON.stringify({
      op: 'reply',
      id: 'note-a',
      reply: { id: 'rep-b', text: 'B 回复', author: '访客B', createdAt: '2026-12-19T01:05:00.000Z', 'x-reviewer-id': authABody.viewerAuthorId },
    }),
  });
  assert.equal(bReply.status, 200);
  const bReplyBody = JSON.parse(bReply.body);
  etag = bReplyBody.etag;
  const savedRepB = bReplyBody.data.items.find(i => i.id === 'note-a')['x-replies'][0];
  assert.equal(savedRepB['x-reviewer-id'], authBBody.viewerAuthorId);

  // 访客 A 不能编辑或删除访客 B 的回复
  const aEditRepB = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA, 'Content-Type': 'application/json',
      'If-Match': `"${etag}"`, Cookie: cookieA,
    },
    body: JSON.stringify({ op: 'editReply', id: 'note-a', replyId: 'rep-b', text: 'A 篡改' }),
  });
  assert.equal(aEditRepB.status, 403);

  // 访客 B 可以编辑并删除自己的回复
  const bEditOwnRep = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA, 'Content-Type': 'application/json',
      'If-Match': `"${etag}"`, Cookie: cookieB,
    },
    body: JSON.stringify({ op: 'editReply', id: 'note-a', replyId: 'rep-b', text: 'B 更新回复' }),
  });
  assert.equal(bEditOwnRep.status, 200);
  etag = JSON.parse(bEditOwnRep.body).etag;

  const bDelOwnRep = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA, 'Content-Type': 'application/json',
      'If-Match': `"${etag}"`, Cookie: cookieB,
    },
    body: JSON.stringify({ op: 'deleteReply', id: 'note-a', replyId: 'rep-b' }),
  });
  assert.equal(bDelOwnRep.status, 200);
  etag = JSON.parse(bDelOwnRep.body).etag;

  // 8) annotations.json 条数与体积配额护栏（maxAnnotationItems=3，已有 local-note 与 note-a 共 2 条）
  const addThird = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA, 'Content-Type': 'application/json',
      'If-Match': `"${etag}"`, Cookie: cookieA,
    },
    body: JSON.stringify({ op: 'add', item: { id: 'note-3', scene: 'home', point: { x: 0.3, y: 0.3 }, text: '第3条' } }),
  });
  assert.equal(addThird.status, 200);
  etag = JSON.parse(addThird.body).etag;

  const addFourth = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA, 'Content-Type': 'application/json',
      'If-Match': `"${etag}"`, Cookie: cookieA,
    },
    body: JSON.stringify({ op: 'add', item: { id: 'note-4', scene: 'home', point: { x: 0.4, y: 0.4 }, text: '超条数上限' } }),
  });
  assert.equal(addFourth.status, 413);

  // 删掉 note-3 后测试体积上限（maxAnnotationBytes=4096）
  const delThird = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA, 'Content-Type': 'application/json',
      'If-Match': `"${etag}"`, Cookie: cookieA,
    },
    body: JSON.stringify({ op: 'delete', id: 'note-3' }),
  });
  assert.equal(delThird.status, 200);
  etag = JSON.parse(delThird.body).etag;

  const oversizeBytes = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA, 'Content-Type': 'application/json',
      'If-Match': `"${etag}"`, Cookie: cookieA,
    },
    body: JSON.stringify({ op: 'add', item: { id: 'note-big', scene: 'home', point: { x: 0.4, y: 0.4 }, text: 'x'.repeat(4500) } }),
  });
  assert.equal(oversizeBytes.status, 413);

  // 9) POST /demo/api/annotations/media：校验 X-Miyoo-Page-Token、项目总 MP4 目录配额与单 IP 限流
  const vid1 = '11111111-1111-4111-8111-111111111111';
  const vid2 = '22222222-2222-4222-8222-222222222222';
  const vid3 = '33333333-3333-4333-8333-333333333333';
  const mediaNoToken = await rawReq(app.port, {
    method: 'POST',
    path: `/demo/api/annotations/media?id=${vid1}`,
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'video/mp4', Cookie: cookieA, 'X-Forwarded-For': '198.51.100.1',
    },
    body: minimalValidMp4(1200),
  });
  assert.equal(mediaNoToken.status, 403);

  const mediaOk = await rawReq(app.port, {
    method: 'POST',
    path: `/demo/api/annotations/media?id=${vid1}`,
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA, 'Content-Type': 'video/mp4',
      Cookie: cookieA, 'X-Forwarded-For': '198.51.100.2',
    },
    body: minimalValidMp4(1200),
  });
  assert.equal(mediaOk.status, 200);

  // 第 2 个视频累计超过 maxMediaTotalBytes=2048 -> 413
  const mediaQuota = await rawReq(app.port, {
    method: 'POST',
    path: `/demo/api/annotations/media?id=${vid2}`,
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA, 'Content-Type': 'video/mp4',
      Cookie: cookieA, 'X-Forwarded-For': '198.51.100.2',
    },
    body: minimalValidMp4(1200),
  });
  assert.equal(mediaQuota.status, 413);

  // 第 3 次来自同一 IP 的媒体上传命中单 IP 限流（max=2） -> 429
  const mediaRateLimited = await rawReq(app.port, {
    method: 'POST',
    path: `/demo/api/annotations/media?id=${vid3}`,
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageTokenA, 'Content-Type': 'video/mp4',
      Cookie: cookieA, 'X-Forwarded-For': '198.51.100.2',
    },
    body: minimalValidMp4(100),
  });
  assert.equal(mediaRateLimited.status, 429);
});

test('[鉴权] 未设置公网环境变量时本机默认模式 100% 零回归并下发完整本地能力集', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-local-reg-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const demoDir = await createProjectFixture(tmp, 'demo', 'Local Demo');
  const app = await start({ project: demoDir, port: 0, lock: false, miyooHome: path.join(tmp, 'home') });
  t.after(() => app.close());

  assert.match(app.origin, /^http:\/\/miyoo\.localhost:\d+$/);
  const res = await fetch(`${app.origin}/${app.slug}/api/canvas`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.runtime.serverMode, 'local');
  assert.deepEqual(data.runtime.capabilities, [...LOCAL_CAPABILITIES]);
  assert.equal(data.runtime.viewerAuthorId, null);
  assert.equal(data.runtime.maxMediaBytes, DEFAULT_MAX_VIDEO_BYTES);
});

test('[鉴权] public-review 模式缺少或弱 sessionSecret 启动即 fail-fast 报错，且支持可配置单文件 MP4 体积上限', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-pub-secret-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const demoDir = await createProjectFixture(tmp, 'demo', 'Secret Demo');

  for (const badSecret of [undefined, '', 'short', '<REPLACE_WITH_SESSION_SECRET>']) {
    await assert.rejects(
      () => start({
        port: 0,
        lock: false,
        miyooHome: path.join(tmp, 'home'),
        serverMode: 'public-review',
        baseDomain: 'canvas.example.com',
        publicProtocol: 'https',
        cloudConfig: {
          ...(badSecret !== undefined ? { sessionSecret: badSecret } : {}),
          projects: { demo: { projectDir: demoDir, viewToken: 'v-tok', reviewToken: 'r-tok' } },
        },
      }),
      /sessionSecret/,
    );
  }

  // 可配置单文件 MP4 上限（如 1024 字节），超限时返回 413 且 runtime.maxMediaBytes 下发一致
  const app = await start({
    port: 0,
    lock: false,
    miyooHome: path.join(tmp, 'home-media'),
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    cloudConfig: {
      sessionSecret: 'valid-secret-0123456789abcdef',
      maxMediaBytes: 2048,
      projects: {
        demo: { projectDir: demoDir, viewToken: 'v-tok', reviewToken: 'r-tok', maxMediaBytes: 1024 },
      },
    },
  });
  t.after(() => app.close());

  const authRes = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: { Host: 'canvas.example.com', Origin: 'https://canvas.example.com', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'r-tok' }),
  });
  const cookie = cookiePairHeader(authRes.headers['set-cookie']);
  const canvasRes = await rawReq(app.port, { path: '/demo/api/canvas', headers: { Host: 'canvas.example.com', Cookie: cookie } });
  assert.equal(JSON.parse(canvasRes.body).runtime.maxMediaBytes, 1024);

  const htmlRes = await rawReq(app.port, { path: '/demo/', headers: { Host: 'canvas.example.com', Cookie: cookie } });
  const pageToken = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})">/i.exec(htmlRes.body)?.[1];
  const tooBig = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/annotations/media?id=11111111-1111-4111-8111-111111111111',
    headers: {
      Host: 'canvas.example.com', Origin: 'https://canvas.example.com', 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken, 'Content-Type': 'video/mp4', Cookie: cookie,
    },
    body: minimalValidMp4(1200),
  });
  assert.equal(tooBig.status, 413);
  assert.match(tooBig.body, /1 KiB/);

  const okUpload = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/annotations/media?id=11111111-1111-4111-8111-111111111111',
    headers: {
      Host: 'canvas.example.com', Origin: 'https://canvas.example.com', 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken, 'Content-Type': 'video/mp4', Cookie: cookie,
    },
    body: minimalValidMp4(200),
  });
  assert.equal(okUpload.status, 200);
});

test('[鉴权] 签名 Cookie 篡改拒认、口令轮换即时失效、匿名归属 Cookie 复用与 X-Forwarded-For 最右端防伪造', () => {
  const cfgV1 = { slug: 'demo', viewToken: 'view-v1', reviewToken: 'review-v1' };
  const cfgRotated = { slug: 'demo', viewToken: 'view-v1', reviewToken: 'review-v2' };
  const secret = 'unit-test-secret';

  const issued = issueSessionCookie({
    slug: 'demo',
    role: 'commenter',
    matchedToken: 'review-v1',
    projectConfig: cfgV1,
    globalSecret: secret,
    cookieDomain: 'canvas.example.com',
    secure: true,
  });
  const cookieHeader = issued.cookieHeaders.map(c => c.split(';', 1)[0]).join('; ');
  const verified = verifySessionCookie({ headers: { cookie: cookieHeader } }, { slug: 'demo', projectConfig: cfgV1, globalSecret: secret });
  assert.equal(verified?.role, 'commenter');
  assert.equal(verified?.viewerAuthorId, issued.session.viewerAuthorId);

  // 篡改签名或仅提供伪造的 miyoo_reviewer_id_<slug> 一律拒绝
  const reviewerCookie = reviewerCookieNameFor('demo');
  const tampered = cookieHeader.replace(new RegExp(`${reviewerCookie}=[^;]+`), `${reviewerCookie}=ZmFrZQ.invalidsig`);
  assert.equal(verifySessionCookie({ headers: { cookie: tampered } }, { slug: 'demo', projectConfig: cfgV1, globalSecret: secret }), null);

  // 轮换 reviewToken 后旧 commenter 会话即时失效
  assert.equal(verifySessionCookie({ headers: { cookie: cookieHeader } }, { slug: 'demo', projectConfig: cfgRotated, globalSecret: secret }), null);

  // X-Forwarded-For 仅在直连回环代理时采信最右端 IP，防止客户端注入伪造最左端绕过限流
  assert.equal(
    extractClientIp({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '1.1.1.1, 203.0.113.99' } }, { trustProxy: true }),
    '203.0.113.99',
  );
  assert.equal(
    extractClientIp({ socket: { remoteAddress: '198.51.100.7' }, headers: { 'x-forwarded-for': '1.1.1.1' } }, { trustProxy: true }),
    '198.51.100.7',
  );
});

test('[鉴权] serveHtml：本地模式不注入 miyoo-server-mode meta 标签（#158）', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-local-meta-'));
  const oldHome = process.env.MIYOO_HOME;
  const miyooHome = path.join(tmp, 'home');
  process.env.MIYOO_HOME = miyooHome;
  const projectDir = await createProjectFixture(tmp, 'local-demo', 'Local Demo');
  const app = await start({ port: 0, lock: false, project: projectDir, miyooHome });
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await rm(tmp, { recursive: true, force: true });
  });
  const res = await rawReq(app.port, {
    path: `/${app.slug}/`,
    headers: { Host: new URL(app.origin).host, 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(res.status, 200);
  assert.match(res.body, /<meta name="miyoo-page-token"/);
  assert.doesNotMatch(res.body, /name="miyoo-server-mode"/);
});

test('[鉴权] public-review：只读访客调外链代理 → 放行不缓存、拦内网并独立限流（#198、#210）', async t => {
  let upstreamHits = 0;
  const png1x1 = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
    'hex',
  );
  const imgServer = http.createServer((req, res) => {
    upstreamHits++;
    if (req.url.endsWith('.css')) return res.writeHead(200, { 'Content-Type': 'text/css' }).end('body{margin:0}');
    res.writeHead(200, { 'Content-Type': 'image/png' }).end(png1x1);
  });
  await new Promise(resolve => imgServer.listen(0, '127.0.0.1', resolve));
  const imgPort = imgServer.address().port;
  t.after(() => new Promise(resolve => imgServer.close(resolve)));

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-pub-snap-viewer-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const projectDir = path.join(tmp, 'demo');
  const staticRoot = path.join(tmp, 'static-app');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(staticRoot, { recursive: true });
  await writeFile(path.join(staticRoot, 'index.html'), '<!doctype html><html><body>ok</body></html>');
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'Viewer Snapshot Demo',
    scenes: [{ id: 'home', title: 'Home', source: { kind: 'url', service: 'web', path: '/' } }],
  }));

  const app = await start({
    port: 0,
    lock: false,
    miyooHome: path.join(tmp, 'home'),
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    snapshotImageOptions: {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      createConnection: () => netConnect({ host: '127.0.0.1', port: imgPort }),
    },
    snapshotAssetOptions: {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      createConnection: () => netConnect({ host: '127.0.0.1', port: imgPort }),
    },
    cloudConfig: {
      sessionSecret: 'viewer-snap-secret-0123456789abcdef',
      projects: {
        demo: {
          projectDir,
          viewToken: 'viewer-only-tok',
          reviewToken: 'reviewer-tok',
          upstreams: { web: { type: 'static', root: staticRoot } },
        },
      },
    },
  });
  t.after(() => app.close());

  const mainHost = 'canvas.example.com';
  const mainOrigin = 'https://canvas.example.com';
  const exchange = await rawReq(app.port, { path: '/demo/?token=viewer-only-tok', headers: { Host: mainHost } });
  assert.equal(exchange.status, 302);
  const viewCookie = cookiePairHeader(exchange.headers['set-cookie']);

  const html = await rawReq(app.port, { path: '/demo/', headers: { Host: mainHost, Cookie: viewCookie } });
  const pageToken = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})">/i.exec(html.body)?.[1];
  assert.ok(pageToken);

  const okRes = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/snapshot-image',
    headers: {
      Host: mainHost, Origin: mainOrigin, Referer: `${mainOrigin}/demo/`, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken, 'Content-Type': 'application/json', Cookie: viewCookie,
    },
    body: JSON.stringify({ boardId: 'home', url: 'http://cdn.example.com/ok.png' }),
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers['content-type'], 'image/png');

  // SSRF 内网地址仍严格拦截
  const ssrfRes = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/snapshot-image',
    headers: {
      Host: mainHost, Origin: mainOrigin, Referer: `${mainOrigin}/demo/`, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken, 'Content-Type': 'application/json', Cookie: viewCookie,
    },
    body: JSON.stringify({ boardId: 'home', url: 'http://127.0.0.1/secret.png' }),
  });
  assert.equal(ssrfRes.status, 403);
  assert.doesNotMatch(ssrfRes.body, /CAPABILITY_DENIED/);

  // 外链 CSS 代理：Viewer 带 PageToken 放行，公网模式不缓存（同 URL 两次都回源，避免跨访客共享）
  const assetCall = body => rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/snapshot-asset',
    headers: {
      Host: mainHost, Origin: mainOrigin, Referer: `${mainOrigin}/demo/`, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken, 'Content-Type': 'application/json', Cookie: viewCookie,
    },
    body: JSON.stringify(body),
  });
  const hitsBefore = upstreamHits;
  for (let i = 0; i < 2; i++) {
    const cssRes = await assetCall({ boardId: 'home', url: 'http://cdn.example.com/a.css', kind: 'css' });
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers['content-type'], /^text\/css/);
    assert.equal(cssRes.headers['cache-control'], 'no-store');
  }
  assert.equal(upstreamHits - hitsBefore, 2, '公网模式不启用服务端缓存');
  assert.equal((await assetCall({ boardId: 'home', url: 'http://127.0.0.1/a.css', kind: 'css' })).status, 403);
  assert.equal((await assetCall({ boardId: 'home', url: 'http://cdn.example.com/a.css' })).status, 422);
  const assetGet = await rawReq(app.port, { path: '/demo/api/snapshot-asset', headers: { Host: mainHost, Cookie: viewCookie } });
  assert.equal(assetGet.status, 403);

  // 默认突发限流窗口：图片 180/min，外链资源 240/min
  const limiter = createRateLimiter();
  for (let i = 0; i < 180; i++) {
    assert.equal(limiter.check('snapshot-image', '203.0.113.10', 1000).allowed, true);
  }
  assert.equal(limiter.check('snapshot-image', '203.0.113.10', 1000).allowed, false);
  for (let i = 0; i < 240; i++) {
    assert.equal(limiter.check('snapshot-asset', '203.0.113.10', 1000).allowed, true);
  }
  assert.equal(limiter.check('snapshot-asset', '203.0.113.10', 1000).allowed, false);
});
