import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import {
  createProjectIconResolver,
  MAX_DATA_URL_IMAGE_BYTES,
  parseOrcaRepoIcon,
  serveProjectIcon,
} from '../src/domains/kernel/project-icon.mjs';
import { checkPublicProjectRoute } from '../src/domains/security-public/public-review-guard.mjs';
import { start } from '../src/server.mjs';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aW1sAAAAASUVORK5CYII=',
  'base64',
);
const SVG_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24"/></svg>';

async function makeTempProject(prefix = 'miyoo-project-icon-') {
  return mkdtemp(path.join(tmpdir(), prefix));
}

function createFakeResponse() {
  const state = { status: null, headers: {}, chunks: [], ended: false };
  const res = new Writable({
    write(chunk, _encoding, callback) {
      state.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
    final(callback) {
      state.ended = true;
      callback();
    },
  });
  res.writeHead = (status, headers = {}) => {
    state.status = status;
    state.headers = { ...state.headers, ...headers };
    return res;
  };
  res.setHeader = (name, value) => {
    state.headers[name] = value;
  };
  return {
    res,
    state,
    body() {
      return Buffer.concat(state.chunks);
    },
  };
}

function sendHelper(response, status, body, headers = {}) {
  const hasCt = Object.keys(headers).some(k => k.toLowerCase() === 'content-type');
  const nextHeaders = typeof body === 'string' && !hasCt
    ? { 'Content-Type': 'text/plain; charset=utf-8', ...headers }
    : headers;
  response.writeHead(status, nextHeaders);
  response.end(body);
}

test('parseOrcaRepoIcon：支持合规 base64 图片（<=256KB）、https URL 与短 emoji，拒绝超大与危险协议', () => {
  const dataUrl = `data:image/png;base64,${PNG_1X1.toString('base64')}`;
  assert.deepEqual(
    parseOrcaRepoIcon({ type: 'image', src: dataUrl }),
    { kind: 'url', url: dataUrl, source: 'orca' },
  );

  const oversized = Buffer.alloc(MAX_DATA_URL_IMAGE_BYTES + 1, 1).toString('base64');
  assert.equal(parseOrcaRepoIcon({ type: 'image', src: `data:image/png;base64,${oversized}` }), null);

  assert.deepEqual(
    parseOrcaRepoIcon({ type: 'image', src: 'https://example.com/icon.png' }),
    { kind: 'url', url: 'https://example.com/icon.png', source: 'orca' },
  );

  assert.equal(parseOrcaRepoIcon({ type: 'image', src: 'javascript:alert(1)' }), null);
  assert.equal(parseOrcaRepoIcon({ type: 'image', src: 'https://user:pass@example.com/icon.png' }), null);

  assert.deepEqual(
    parseOrcaRepoIcon({ type: 'emoji', value: '🚀' }),
    { kind: 'emoji', value: '🚀', source: 'orca' },
  );
});

test('Orca repoIcon：精确路径优先，其次继承拥有有效 repoIcon 的最深祖先目录，且支持内存缓存', async () => {
  const root = await makeTempProject();
  const groupDir = path.join(root, 'group');
  const childDir = path.join(groupDir, 'sub-repo');
  const siblingDir = path.join(root, 'exact-repo');
  await mkdir(childDir, { recursive: true });
  await mkdir(siblingDir, { recursive: true });

  let cliCalls = 0;
  let now = 1000;
  const parentDataUrl = `data:image/png;base64,${PNG_1X1.toString('base64')}`;
  const resolver = createProjectIconResolver({
    nowFn: () => now,
    warnFn: () => {},
    execFileImpl: async (_bin, args) => {
      cliCalls += 1;
      assert.deepEqual(args, ['repo', 'list', '--json']);
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            repos: [
              { path: root, repoIcon: { type: 'image', src: 'https://example.com/root.png' } },
              { path: groupDir, repoIcon: { type: 'image', src: parentDataUrl } },
              { path: childDir },
              { path: siblingDir, repoIcon: { type: 'image', src: 'https://example.com/exact.png' } },
            ],
          },
        }),
        stderr: '',
      };
    },
  });

  try {
    const exactMeta = await resolver.resolveMeta({ projectDir: siblingDir, slug: 'exact' });
    assert.deepEqual(exactMeta, { kind: 'url', url: 'https://example.com/exact.png', source: 'orca' });

    const inheritedMeta = await resolver.resolveMeta({ projectDir: childDir, slug: 'child' });
    assert.deepEqual(inheritedMeta, { kind: 'url', url: parentDataUrl, source: 'orca' });
    assert.equal(cliCalls, 1, 'TTL 内多项目共享 Orca repo list 缓存');

    now += 61_000;
    await resolver.resolveMeta({ projectDir: siblingDir, slug: 'exact' });
    assert.equal(cliCalls, 2, '超过 TTL 后重新拉取');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('仓内品牌资源兜底：无 Orca 配置时按序命中 assets/icon-512.png 与 apps/*/public/favicon.png', async () => {
  const projA = await makeTempProject('miyoo-icon-assets-');
  const projB = await makeTempProject('miyoo-icon-subapp-');
  await mkdir(path.join(projA, 'assets'), { recursive: true });
  await writeFile(path.join(projA, 'assets', 'icon-512.png'), PNG_1X1);

  await mkdir(path.join(projB, 'apps', 'web', 'public'), { recursive: true });
  await writeFile(path.join(projB, 'apps', 'web', 'public', 'favicon.png'), PNG_1X1);

  const warnings = [];
  const secretHostPath = ['', 'Users', 'secret', 'path'].join('/');
  const resolver = createProjectIconResolver({
    warnFn: msg => warnings.push(msg),
    execFileImpl: async () => {
      const err = new Error(`Command failed: orca repo list --json\n${secretHostPath}`);
      err.stderr = `orca unavailable at ${secretHostPath}`;
      throw err;
    },
  });

  try {
    const metaA = await resolver.resolveMeta({ projectDir: projA, slug: 'proj-a' });
    assert.deepEqual(metaA, { kind: 'asset', url: '/proj-a/api/project-icon', source: 'repo-asset' });

    const metaB = await resolver.resolveMeta({ projectDir: projB, slug: 'proj-b' });
    assert.deepEqual(metaB, { kind: 'asset', url: '/proj-b/api/project-icon', source: 'repo-asset' });
    assert.ok(warnings.length >= 1, 'CLI 失败时应透出脱敏告警日志而非静默吞错');
    assert.equal(warnings[0].includes(secretHostPath), false, '告警日志不得泄露本机绝对路径');
  } finally {
    await rm(projA, { recursive: true, force: true });
    await rm(projB, { recursive: true, force: true });
  }
});

test('symlink 路径穿越拦截：拒绝指向项目外的软链图标文件', async () => {
  const projDir = await makeTempProject('miyoo-icon-sym-proj-');
  const outsideDir = await makeTempProject('miyoo-icon-sym-out-');
  const outsideFile = path.join(outsideDir, 'secret.png');
  await writeFile(outsideFile, PNG_1X1);
  await mkdir(path.join(projDir, 'canvas', 'assets'), { recursive: true });
  await symlink(outsideFile, path.join(projDir, 'canvas', 'assets', 'icon.png'));

  const resolver = createProjectIconResolver({
    warnFn: () => {},
    execFileImpl: async () => ({ stdout: JSON.stringify({ ok: true, result: { repos: [] } }), stderr: '' }),
  });

  try {
    const meta = await resolver.resolveMeta({ projectDir: projDir, slug: 'sym-proj' });
    assert.equal(meta, null);
    const fake = createFakeResponse();
    await serveProjectIcon({ method: 'GET' }, fake.res, {
      projectDir: projDir,
      isPublicReview: false,
      resolver,
      send: sendHelper,
    });
    assert.equal(fake.state.status, 404);
  } finally {
    await rm(projDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});

test('SVG 响应必须携带 sandbox CSP、nosniff 与 private max-age=60，公网评审模式绝不调 Orca CLI', async () => {
  const projDir = await makeTempProject('miyoo-icon-svg-');
  await mkdir(path.join(projDir, 'canvas', 'assets'), { recursive: true });
  await writeFile(path.join(projDir, 'canvas', 'assets', 'icon.svg'), SVG_ICON, 'utf8');
  await mkdir(path.join(projDir, 'assets'), { recursive: true });
  await writeFile(path.join(projDir, 'assets', 'icon-512.png'), PNG_1X1);

  const pubOnlyDir = await makeTempProject('miyoo-icon-pubonly-');
  await mkdir(path.join(pubOnlyDir, 'assets'), { recursive: true });
  await writeFile(path.join(pubOnlyDir, 'assets', 'icon-512.png'), PNG_1X1);

  let cliCalls = 0;
  const resolver = createProjectIconResolver({
    warnFn: () => {},
    execFileImpl: async () => {
      cliCalls += 1;
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            repos: [{ path: projDir, repoIcon: { type: 'image', src: 'https://example.com/orca.png' } }],
          },
        }),
        stderr: '',
      };
    },
  });

  try {
    assert.deepEqual(checkPublicProjectRoute('GET', '/api/project-icon'), { allowed: true, auth: 'view' });
    assert.deepEqual(checkPublicProjectRoute('HEAD', '/api/project-icon'), { allowed: true, auth: 'view' });
    assert.equal(checkPublicProjectRoute('POST', '/api/project-icon').allowed, false);

    const publicMeta = await resolver.resolveMeta({ projectDir: projDir, slug: 'svg-proj', isPublicReview: true });
    assert.deepEqual(publicMeta, { kind: 'asset', url: '/svg-proj/api/project-icon', source: 'canvas-asset' });
    assert.equal(cliCalls, 0, '公网评审模式绝不能调用 Orca CLI');

    const pubOnlyMeta = await resolver.resolveMeta({ projectDir: pubOnlyDir, slug: 'pub-only', isPublicReview: true });
    assert.equal(pubOnlyMeta, null, '公网评审模式不得扫描 canvas/assets/ 之外的根目录资源');
    assert.equal(cliCalls, 0);

    const fake = createFakeResponse();
    await serveProjectIcon({ method: 'GET' }, fake.res, {
      projectDir: projDir,
      isPublicReview: true,
      resolver,
      send: sendHelper,
    });
    assert.equal(fake.state.status, 200);
    assert.equal(fake.state.headers['Content-Type'], 'image/svg+xml');
    assert.equal(fake.state.headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(fake.state.headers['Cache-Control'], 'private, max-age=60');
    assert.equal(fake.state.headers['Content-Security-Policy'], "sandbox; default-src 'none'");
    assert.equal(fake.body().toString('utf8'), SVG_ICON);
  } finally {
    await rm(projDir, { recursive: true, force: true });
    await rm(pubOnlyDir, { recursive: true, force: true });
  }
});

test('HTTP 集成：/api/canvas 透出 projectIcon 且 /api/project-icon 正确输出图片并阻止非主 Host', async () => {
  const projDir = await makeTempProject('miyoo-icon-http-');
  const homeDir = await makeTempProject('miyoo-icon-home-');
  await mkdir(path.join(projDir, 'canvas', 'assets'), { recursive: true });
  await writeFile(path.join(projDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'Icon Test',
    groups: [],
    pages: [],
    scenes: [],
  }));
  await writeFile(path.join(projDir, 'canvas', 'assets', 'icon.svg'), SVG_ICON, 'utf8');
  const fakeDist = await makeTempProject('miyoo-icon-dist-');
  await writeFile(path.join(fakeDist, 'index.html'), '<!doctype html><html><head></head><body></body></html>');

  const app = await start({
    project: projDir,
    slug: 'icon-demo',
    port: 0,
    lock: false,
    dist: fakeDist,
    miyooHome: homeDir,
    projectIconOptions: {
      warnFn: () => {},
      execFileImpl: async () => ({ stdout: JSON.stringify({ ok: true, result: { repos: [] } }), stderr: '' }),
    },
  });

  try {
    const canvasRes = await fetch(`${app.origin}/icon-demo/api/canvas`);
    assert.equal(canvasRes.status, 200);
    const canvasBody = await canvasRes.json();
    assert.deepEqual(canvasBody.projectIcon, {
      kind: 'asset',
      url: '/icon-demo/api/project-icon',
      source: 'canvas-asset',
    });

    const iconRes = await fetch(`${app.origin}/icon-demo/api/project-icon`);
    assert.equal(iconRes.status, 200);
    assert.equal(iconRes.headers.get('content-type'), 'image/svg+xml');
    assert.equal(iconRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(iconRes.headers.get('cache-control'), 'private, max-age=60');
    assert.equal(iconRes.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    assert.equal(await iconRes.text(), SVG_ICON);

    const nonMainStatus = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: app.port,
        path: '/icon-demo/api/project-icon',
        headers: { Host: `evil.localhost:${app.port}` },
      }, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(nonMainStatus, 421);
  } finally {
    await app.close();
    await rm(projDir, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
    await rm(fakeDist, { recursive: true, force: true });
  }
});
