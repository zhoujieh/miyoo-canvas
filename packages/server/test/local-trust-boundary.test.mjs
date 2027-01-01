// @ts-check
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { boardSnapshot } from '../src/domains/proxy-snapshot/board-snapshots.mjs';
import { start } from '../src/server.mjs';
import { fetchPageToken } from './helpers/fetch-page-token.mjs';

const PNG_1X1 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x60, 0x00, 0x00, 0x00,
  0x02, 0x00, 0x01, 0xe2, 0x21, 0xbc, 0x33, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

const WEBP_TINY = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
  0x0e, 0x00, 0x00, 0x00, 0x30, 0x01, 0x00, 0x9d,
  0x01, 0x2a, 0x01, 0x00, 0x01, 0x00, 0x02, 0x00,
  0x34, 0x25,
]);

/**
 * @param {string} origin
 * @param {string} pathname
 * @param {{ method?: string, headers?: Record<string, string>, body?: string | Buffer }} [opts]
 * @returns {Promise<{ status: number, headers: import('node:http').IncomingHttpHeaders, text: string, json: Record<string, unknown> | null }>}
 */
function rawHttp(origin, pathname, { method = 'GET', headers = {}, body } = {}) {
  const url = new URL(pathname, origin);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: Number(url.port),
      path: url.pathname + url.search,
      method,
      agent: false,
      headers: { Host: url.host, Connection: 'close', ...headers },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('[T2-P1-6] 本机信任边界：裸请求禁签 PageToken、无令牌敏感写路由全 403、存量写路由统一验 PageToken 且响应含 CORP', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-trust-boundary-')));
  const projectDir = path.join(root, 'proj');
  const descDir = path.join(projectDir, 'canvas');
  const miyooHome = path.join(root, 'miyoo-home');
  await mkdir(path.join(descDir, 'assets'), { recursive: true });
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: 'Trust Boundary Test',
    scenes: [{ id: 'home', title: '首页', source: { kind: 'placeholder' } }],
  }, null, 2) + '\n');
  await writeFile(path.join(descDir, 'layout.json'), JSON.stringify({ schema: SCHEMA_VERSION, nodes: {} }, null, 2) + '\n');
  await writeFile(path.join(descDir, 'assets', 'sample.png'), PNG_1X1);

  const app = await start({ project: projectDir, miyooHome, port: 0, lock: true });
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const prefix = `/${app.slug}`;

  // 1) 非 Sec-Fetch-Dest: document 的裸请求不再签发 PageToken；旧 Safari/WebView（无 Sec-Fetch-* 且 Accept 明确含 text/html 且无 Origin）兼容签发
  const bareIndex = await rawHttp(app.origin, `${prefix}/`);
  assert.equal(bareIndex.status, 200);
  assert.doesNotMatch(bareIndex.text, /name="miyoo-page-token"/i, '裸 CLI 请求首页不得下发 PageToken');

  const bareCurlAccept = await rawHttp(app.origin, `${prefix}/`, { headers: { Accept: '*/*' } });
  assert.equal(bareCurlAccept.status, 200);
  assert.doesNotMatch(bareCurlAccept.text, /name="miyoo-page-token"/i, 'Accept: */* 裸请求不得下发 PageToken');

  const legacySafariNav = await rawHttp(app.origin, `${prefix}/`, {
    headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
  });
  assert.equal(legacySafariNav.status, 200);
  assert.match(legacySafariNav.text, /name="miyoo-page-token"/i, '无 Sec-Fetch-* 且 Accept 含 text/html 的旧 WebView/Safari 导航应签发 PageToken');

  const legacyWithOrigin = await rawHttp(app.origin, `${prefix}/`, {
    headers: { Accept: 'text/html', Origin: 'https://evil.example' },
  });
  assert.equal(legacyWithOrigin.status, 200);
  assert.doesNotMatch(legacyWithOrigin.text, /name="miyoo-page-token"/i, '携带 Origin 的请求不得经旧导航分支签发 PageToken');

  const bareRefresh = await rawHttp(app.origin, `${prefix}/`, { headers: { 'X-Miyoo-Token-Refresh': '1' } });
  assert.equal(bareRefresh.status, 200);
  assert.doesNotMatch(bareRefresh.text, /name="miyoo-page-token"/i, '无 Sec-Fetch-Site: same-origin 的续签请求不得下发 PageToken');

  // 合法浏览器文档导航请求正常签发 PageToken
  const pageToken = await fetchPageToken(app.origin, app.slug);
  assert.match(pageToken, /^[a-f0-9]{64}$/);

  // 2) 无浏览器 Sec-Fetch-* 头且无 ControlToken/AgentToken 的裸本地进程访问全部高危与写路由均返 403
  /** @type {Array<[string, string, string | Buffer | undefined, Record<string, string>?]>} */
  const bareBlockedCases = [
    ['POST', `${prefix}/api/agents`, JSON.stringify({ agentId: 'rogue-agent', name: 'Rogue' }), { 'Content-Type': 'application/json' }],
    ['DELETE', `${prefix}/api/agents/rogue-agent`, undefined, {}],
    ['POST', `${prefix}/api/frames`, JSON.stringify({ title: 'Rogue Frame' }), { 'Content-Type': 'application/json' }],
    ['PATCH', `${prefix}/api/frames/frame-test01`, JSON.stringify({ ops: [] }), { 'Content-Type': 'application/json' }],
    ['DELETE', `${prefix}/api/frames/frame-test01`, undefined, {}],
    ['POST', `${prefix}/api/identities`, JSON.stringify({ id: 'vip', name: 'VIP' }), { 'Content-Type': 'application/json' }],
    ['PUT', `${prefix}/api/mocks/m1`, JSON.stringify({ rules: [] }), { 'Content-Type': 'application/json' }],
    ['PATCH', `${prefix}/api/changes`, JSON.stringify({ op: 'upsertStyle' }), { 'Content-Type': 'application/json', 'If-Match': '"missing"' }],
    ['POST', `${prefix}/api/changes/notify`, JSON.stringify({}), { 'Content-Type': 'application/json' }],
    ['POST', `${prefix}/api/mcp-fastpath`, JSON.stringify({ action: 'get_state' }), { 'Content-Type': 'application/json' }],
    ['POST', `${prefix}/api/agents/launch`, JSON.stringify({}), { 'Content-Type': 'application/json' }],
    ['POST', `${prefix}/api/agents/sessions/launch`, JSON.stringify({}), { 'Content-Type': 'application/json' }],
    ['GET', `${prefix}/api/figma/token`, undefined, {}],
    ['POST', `${prefix}/api/figma/inspect`, JSON.stringify({ url: 'https://www.figma.com/file/abc' }), { 'Content-Type': 'application/json' }],
    ['PUT', `${prefix}/api/component-library`, JSON.stringify({ localMount: { repoPath: '/tmp' } }), { 'Content-Type': 'application/json' }],
    ['PUT', `${prefix}/api/requirement-board`, JSON.stringify({ board: { title: 'x' } }), { 'Content-Type': 'application/json' }],
    ['PATCH', `${prefix}/api/canvas`, JSON.stringify({ scene: 'home', changes: { title: 'X' } }), { 'Content-Type': 'application/json', 'If-Match': '"missing"' }],
    ['PATCH', `${prefix}/api/layout`, JSON.stringify({ nodes: { home: { x: 1, y: 2 } } }), { 'Content-Type': 'application/json', 'If-Match': '"missing"' }],
    ['POST', `${prefix}/api/assets`, PNG_1X1, { 'Content-Type': 'image/png' }],
    ['POST', `${prefix}/api/assets/cleanup`, JSON.stringify({}), { 'Content-Type': 'application/json' }],
    ['POST', `${prefix}/api/open-external`, JSON.stringify({ scene: 'home' }), { 'Content-Type': 'application/json' }],
    ['POST', `${prefix}/api/layout/restore-external`, JSON.stringify({}), { 'Content-Type': 'application/json' }],
    ['POST', `${prefix}/api/layout/dismiss-external`, JSON.stringify({}), { 'Content-Type': 'application/json' }],
    ['POST', `${prefix}/api/previews`, JSON.stringify({ previewId: 'p1', serviceId: 'web', origin: 'http://127.0.0.1:5173' }), { 'Content-Type': 'application/json' }],
    ['POST', `${prefix}/api/presence`, JSON.stringify({ agentId: 'a1', name: 'A1', boardId: 'home' }), { 'Content-Type': 'application/json' }],
  ];
  for (const [method, route, body, extraHeaders] of bareBlockedCases) {
    const res = await rawHttp(app.origin, route, { method, headers: extraHeaders, body });
    assert.equal(res.status, 403, `裸进程 ${method} ${route} 必须返回 403，实际 ${res.status}: ${res.text}`);
  }

  // 3) 存量浏览器写路由缺 PageToken（即使带同源 Origin + Sec-Fetch-Site: same-origin）一律返回 403
  const browserNoTokenHeaders = { Origin: app.origin, 'Sec-Fetch-Site': 'same-origin' };
  /** @type {Array<[string, string, string | Buffer, Record<string, string>?]>} */
  const missingPageTokenCases = [
    ['POST', `${prefix}/api/agents`, JSON.stringify({ agentId: 'browser-no-tok', name: 'NoTok' }), { 'Content-Type': 'application/json' }],
    ['POST', `${prefix}/api/frames`, JSON.stringify({ title: 'NoTok Frame' }), { 'Content-Type': 'application/json' }],
    ['POST', `${prefix}/api/identities`, JSON.stringify({ id: 'vip', name: 'VIP' }), { 'Content-Type': 'application/json' }],
    ['PATCH', `${prefix}/api/changes`, JSON.stringify({ op: 'upsertStyle' }), { 'Content-Type': 'application/json', 'If-Match': '"missing"' }],
    ['POST', `${prefix}/api/changes/notify`, JSON.stringify({}), { 'Content-Type': 'application/json' }],
    ['PATCH', `${prefix}/api/canvas`, JSON.stringify({ scene: 'home', changes: { title: 'NoTok' } }), { 'Content-Type': 'application/json', 'If-Match': '"missing"' }],
    ['PATCH', `${prefix}/api/layout`, JSON.stringify({ nodes: { home: { x: 1, y: 2 } } }), { 'Content-Type': 'application/json', 'If-Match': '"missing"' }],
    ['POST', `${prefix}/api/assets`, PNG_1X1, { 'Content-Type': 'image/png' }],
    ['POST', `${prefix}/api/open-external`, JSON.stringify({ scene: 'home' }), { 'Content-Type': 'application/json' }],
    ['POST', `${prefix}/api/layout/dismiss-external`, JSON.stringify({}), { 'Content-Type': 'application/json' }],
    ['POST', `${prefix}/api/previews`, JSON.stringify({ previewId: 'p1', serviceId: 'web', origin: 'http://127.0.0.1:5173' }), { 'Content-Type': 'application/json' }],
    ['POST', `${prefix}/api/presence`, JSON.stringify({ agentId: 'a1', name: 'A1', boardId: 'home' }), { 'Content-Type': 'application/json' }],
  ];
  for (const [method, route, body, extraHeaders] of missingPageTokenCases) {
    const res = await rawHttp(app.origin, route, { method, headers: { ...browserNoTokenHeaders, ...extraHeaders }, body });
    assert.equal(res.status, 403, `缺 PageToken 浏览器请求 ${method} ${route} 必须返回 403，实际 ${res.status}: ${res.text}`);
  }

  // 4) 出示合法 ControlToken 访问 /api/agents（首次注册拿 leaseToken）、续租与注销、以及 /api/mcp-fastpath 均正常放行
  const agentRegOk = await rawHttp(app.origin, `${prefix}/api/agents`, {
    method: 'POST',
    headers: { 'X-Miyoo-Control-Token': app.controlToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId: 'trusted-agent-1', name: 'Trusted' }),
  });
  assert.equal(agentRegOk.status, 200, agentRegOk.text);
  const leaseToken = String(agentRegOk.json?.leaseToken ?? '');
  assert.ok(leaseToken.length >= 32, '带 ControlToken 首次注册应签发 leaseToken');

  const agentRenewOk = await rawHttp(app.origin, `${prefix}/api/agents`, {
    method: 'POST',
    headers: { 'X-Miyoo-Agent-Token': leaseToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId: 'trusted-agent-1', name: 'Trusted' }),
  });
  assert.equal(agentRenewOk.status, 200, agentRenewOk.text);

  const agentDelOk = await rawHttp(app.origin, `${prefix}/api/agents/trusted-agent-1`, {
    method: 'DELETE',
    headers: { 'X-Miyoo-Agent-Token': leaseToken },
  });
  assert.equal(agentDelOk.status, 200, agentDelOk.text);

  const fastpathOk = await rawHttp(app.origin, `${prefix}/api/mcp-fastpath`, {
    method: 'POST',
    headers: { 'X-Miyoo-Control-Token': app.controlToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'get_state', scope: 'summary', projectDir }),
  });
  assert.equal(fastpathOk.status, 200, fastpathOk.text);

  // 5) 携带合法 PageToken 上传素材成功，且项目素材/评审媒体/画板快照响应带 Cross-Origin-Resource-Policy: same-origin
  const uploadAsset = await rawHttp(app.origin, `${prefix}/api/assets`, {
    method: 'POST',
    headers: { ...browserNoTokenHeaders, 'X-Miyoo-Page-Token': pageToken, 'Content-Type': 'image/png' },
    body: PNG_1X1,
  });
  assert.equal(uploadAsset.status, 201, uploadAsset.text);
  const assetGet = await rawHttp(app.origin, `${prefix}/assets/sample.png`);
  assert.equal(assetGet.status, 200);
  assert.equal(assetGet.headers['cross-origin-resource-policy'], 'same-origin');

  const mediaId = randomUUID();
  const uploadMedia = await rawHttp(app.origin, `${prefix}/api/annotations/media?id=${mediaId}`, {
    method: 'POST',
    headers: { ...browserNoTokenHeaders, 'X-Miyoo-Page-Token': pageToken, 'Content-Type': 'image/webp' },
    body: WEBP_TINY,
  });
  assert.equal(uploadMedia.status, 200, uploadMedia.text);
  await writeFile(path.join(descDir, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [{ id: 'a-corp', scene: 'home', point: { x: 0.2, y: 0.2 }, text: 'CORP 检查', status: 'open', 'x-anchor': { cropRef: { id: mediaId, mime: 'image/webp' } } }],
  }, null, 2) + '\n');
  const mediaGet = await rawHttp(app.origin, `${prefix}/api/annotations/media?id=${mediaId}`);
  assert.equal(mediaGet.status, 200);
  assert.equal(mediaGet.headers['cross-origin-resource-policy'], 'same-origin');

  // 画板快照响应带 Cross-Origin-Resource-Policy: same-origin
  const snapRes = await boardSnapshot(
    { method: 'POST', headers: { origin: app.origin, 'sec-fetch-site': 'same-origin' } },
    new URL(`${app.origin}${prefix}/api/board-snapshot?id=b-web`),
    app.origin,
    async () => ({
      canvas: { scenes: [{ id: 'b-web', title: 'Web', source: { kind: 'url', service: 'web', path: '/' } }] },
      view: { scenes: [{ id: 'b-web', title: 'Web', source: { kind: 'url', service: 'web', path: '/' } }] },
      layout: { nodes: {} },
      devices: {},
      etags: { canvas: 'e1' },
      routing: {
        summary: {
          services: [{ id: 'web', proxyOrigin: 'http://web.demo.miyoo.localhost:47631', origin: 'http://127.0.0.1:5173' }],
          previews: [],
          identities: [],
          mocks: [],
        },
        services: new Map([['web', { id: 'web', origin: 'http://127.0.0.1:5173', shareCookies: true }]]),
      },
    }),
    { get: async () => WEBP_TINY, peek: () => WEBP_TINY },
    { slug: app.slug },
  );
  assert.equal(snapRes.status, 200);
  assert.equal(snapRes.headers?.['Cross-Origin-Resource-Policy'], 'same-origin');
});
