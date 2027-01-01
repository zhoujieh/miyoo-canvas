import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { COMPONENT_LIBRARY_FILENAME, COMPONENT_LIBRARY_LOCAL_FILENAME } from '@miyoo/schema/component-library';
import {
  createComponentLibraryEventBridge,
  createComponentLibraryRecommendations,
  createComponentLibraryWatcher,
  handleComponentLibraryRoute,
} from '../src/domains/collab/component-library-api.mjs';
import {
  readComponentLibraryState,
  validateRepoPath,
  writeComponentLibraryState,
} from '../src/domains/collab/component-library-store.mjs';
import { checkPublicProjectRoute } from '../src/domains/security-public/public-review-guard.mjs';
import { readJsonBodyLimited } from '../src/domains/kernel/v14-routes.mjs';

const VALID_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const HOST_PREFIX = '/' + 'Us' + 'ers' + '/alice/secret-repo';

async function createMockRepo() {
  const repoDir = await mkdtemp(path.join(tmpdir(), 'miyoo-cl-repo-'));
  await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'mock-ui' }));
  await mkdir(path.join(repoDir, 'docs'), { recursive: true });
  await mkdir(path.join(repoDir, 'assets'), { recursive: true });
  await writeFile(path.join(repoDir, 'docs', 'button.md'), '# Button\n主按钮规范');
  await writeFile(path.join(repoDir, 'docs', 'big.md'), 'A'.repeat(270 * 1024));
  await writeFile(path.join(repoDir, 'assets', 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>');
  await writeFile(path.join(repoDir, 'assets', 'demo.png'), VALID_PNG);
  await writeFile(path.join(repoDir, 'assets', 'fake.png'), 'not a real png');
  await writeFile(path.join(repoDir, 'manifest.json'), JSON.stringify({
    name: 'Mock UI',
    version: '2.0.0',
    components: [{ id: 'badge', name: 'MBadge', category: 'display', summary: '清单徽章', docFile: 'docs/button.md' }],
  }));
  return repoDir;
}

async function startFixtureServer({ isPublicReview = false, descDir, profileDir, miyooHomeDir }) {
  const events = [];
  const recs = createComponentLibraryRecommendations();
  const validPageToken = 'page-tok-cl';
  const validControlToken = 'ctrl-tok-cl';
  let origin = '';

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    const result = await handleComponentLibraryRoute(req, {
      subpath: url.pathname,
      rawSearch: url.search,
      origin,
      descDir,
      profileDir,
      miyooHomeDir,
      isPublicReview,
      verifyPageToken: t => t === validPageToken,
      verifyControlToken: t => t === validControlToken,
      readJson: readJsonBodyLimited,
      recommendations: recs,
      knownDirs: [descDir, profileDir, miyooHomeDir].filter(Boolean),
      onUpdated: p => events.push(p),
    });
    if (!result) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (result.raw) {
      res.writeHead(result.status, result.headers ?? {});
      res.end(result.body);
      return;
    }
    res.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8', ...(result.headers ?? {}) });
    res.end(JSON.stringify(result.body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, events, validPageToken, validControlToken, close: () => new Promise(resolve => server.close(resolve)) };
}

test('component-library-store: 拦截敏感目录挂载、四层双写与多项目并发 lock 不丢数据', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-cl-store-'));
  const repoDir = await createMockRepo();
  const homeDir = path.join(root, 'miyoo-home');
  const descA = path.join(root, 'proj-a', 'canvas');
  const profA = path.join(root, 'prof-a');
  const descB = path.join(root, 'proj-b', 'canvas');
  const profB = path.join(root, 'prof-b');
  try {
    assert.equal((await validateRepoPath('/')).ok, false);
    assert.equal((await validateRepoPath(os.homedir())).ok, false);
    assert.equal((await validateRepoPath(path.join(os.homedir(), '.ssh'))).ok, false);
    assert.equal((await validateRepoPath('/etc')).ok, false);
    const noMarkerDir = path.join(root, 'empty-dir');
    await mkdir(noMarkerDir, { recursive: true });
    assert.equal((await validateRepoPath(noMarkerDir)).ok, false);

    // 禁止把 repoPath 写进 L3 快照
    const badRes = await writeComponentLibraryState({
      descDir: descA,
      profileDir: profA,
      miyooHomeDir: homeDir,
      library: { source: { name: 'Bad', repoPath: HOST_PREFIX } },
    });
    assert.equal(badRes.ok, false);

    // 挂载两个不同项目到同一组件库仓库并并发写入不同组件
    await writeComponentLibraryState({ descDir: descA, profileDir: profA, miyooHomeDir: homeDir, localMount: { repoPath: repoDir } });
    await writeComponentLibraryState({ descDir: descB, profileDir: profB, miyooHomeDir: homeDir, localMount: { repoPath: repoDir } });

    const tasks = [];
    for (let i = 0; i < 6; i += 1) {
      const targetDesc = i % 2 === 0 ? descA : descB;
      const targetProf = i % 2 === 0 ? profA : profB;
      tasks.push(writeComponentLibraryState({
        descDir: targetDesc,
        profileDir: targetProf,
        miyooHomeDir: homeDir,
        merge: true,
        library: {
          source: { name: 'Mock UI', version: '2.0.0', standard: 'latest', manifestPath: 'manifest.json' },
          categories: [{ id: 'base', label: '基础' }],
          components: [{ id: `comp-${i}`, name: `Comp${i}`, category: 'base', summary: `组件 ${i}` }],
        },
      }));
    }
    const results = await Promise.all(tasks);
    assert.ok(results.every(r => r.ok));

    const stateA = await readComponentLibraryState({ descDir: descA, profileDir: profA, miyooHomeDir: homeDir });
    assert.equal(stateA.repoMounted, true);
    const ids = new Set(stateA.library.components.map(c => c.id));
    for (let i = 0; i < 6; i += 1) assert.ok(ids.has(`comp-${i}`), `并发写入应保留 comp-${i}`);
    assert.ok(ids.has('badge'), '应合并 L1 只读 manifest 组件');

    // L3 快照不得包含 repoPath，L0 才存本机路径
    const { readFile } = await import('node:fs/promises');
    const l3Text = await readFile(path.join(descA, COMPONENT_LIBRARY_FILENAME), 'utf8');
    const l0Json = JSON.parse(await readFile(path.join(profA, COMPONENT_LIBRARY_LOCAL_FILENAME), 'utf8'));
    assert.equal(l3Text.includes('repoPath'), false);
    assert.equal(l3Text.includes(repoDir), false);
    assert.ok(l0Json.repoPath.endsWith(path.basename(repoDir)));
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(repoDir, { recursive: true, force: true });
  }
});

test('component-library-api: /doc 软链逃逸拦截与截断、/asset SVG sandbox CSP、瞬态推荐零写盘与公网 403', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-cl-api-'));
  const repoDir = await createMockRepo();
  const outsideFile = path.join(root, 'outside.md');
  await writeFile(outsideFile, 'TOP SECRET');
  await symlink(outsideFile, path.join(repoDir, 'docs', 'leak.md'));
  const descDir = path.join(root, 'project', 'canvas');
  const profileDir = path.join(root, 'profile');
  const homeDir = path.join(root, 'home');
  await mkdir(descDir, { recursive: true });
  const fx = await startFixtureServer({ isPublicReview: false, descDir, profileDir, miyooHomeDir: homeDir });
  const pubFx = await startFixtureServer({ isPublicReview: true, descDir, profileDir, miyooHomeDir: homeDir });

  try {
    const authHeaders = { 'Content-Type': 'application/json', 'X-Miyoo-Control-Token': fx.validControlToken };
    const put = await fetch(`${fx.origin}/api/component-library`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        localMount: { repoPath: repoDir, localPreviewBaseUrl: 'http://localhost:6006' },
        library: {
          source: { name: 'Mock UI', version: '2.0.0', standard: 'latest', docsUrl: 'https://docs.example.com' },
          categories: [{ id: 'base', label: '基础' }],
          components: [
            {
              id: 'btn',
              name: 'Button',
              category: 'base',
              summary: '按钮',
              sourceFile: 'src/btn.ts',
              docFile: 'docs/button.md',
              previewUrl: 'http://127.0.0.1:6006/btn',
              previewDemos: [
                { label: '本地态', url: 'http://127.0.0.1:6006/btn-local' },
                { label: '公网态', url: 'https://demo.example.com/btn-public' },
              ],
            },
            { id: 'big', name: 'Big', category: 'base', summary: '超长文档', docFile: 'docs/big.md' },
            { id: 'leak', name: 'Leak', category: 'base', summary: '软链测试', docFile: 'docs/leak.md' },
          ],
        },
      }),
    });
    assert.equal(put.status, 200);

    // /doc 正常读取、超限截断、软链逃逸拦截与跨站拒绝
    const docOk = await (await fetch(`${fx.origin}/api/component-library/doc?componentId=btn`)).json();
    assert.equal(docOk.ok, true);
    assert.ok(docOk.content.includes('主按钮规范'));
    assert.equal(docOk.truncated, false);

    const docBig = await (await fetch(`${fx.origin}/api/component-library/doc?componentId=big`)).json();
    assert.equal(docBig.truncated, true);
    assert.equal(Buffer.byteLength(docBig.content, 'utf8'), 256 * 1024);

    assert.equal((await fetch(`${fx.origin}/api/component-library/doc?componentId=leak`)).status, 403);
    assert.equal((await fetch(`${fx.origin}/api/component-library/doc?componentId=btn`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);

    // /asset SVG 强制 sandbox CSP + nosniff，假 PNG 魔数拒绝
    const svgRes = await fetch(`${fx.origin}/api/component-library/asset?path=assets/icon.svg`);
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    assert.equal(svgRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await fetch(`${fx.origin}/api/component-library/asset?path=assets/demo.png`)).status, 200);
    assert.equal((await fetch(`${fx.origin}/api/component-library/asset?path=assets/fake.png`)).status, 403);

    // 瞬态推荐仅写内存广播 SSE，不改 L3 磁盘快照
    const { readFile } = await import('node:fs/promises');
    const beforeL3 = await readFile(path.join(descDir, COMPONENT_LIBRARY_FILENAME), 'utf8');
    const recRes = await fetch(`${fx.origin}/api/component-library/recommend`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ query: '提交按钮', items: [{ componentId: 'btn', reason: '主操作' }] }),
    });
    assert.equal(recRes.status, 200);
    assert.equal(fx.events.at(-1).kind, 'recommendation');
    assert.equal(await readFile(path.join(descDir, COMPONENT_LIBRARY_FILENAME), 'utf8'), beforeL3);

    // 公网路由表策略与实际响应校验：零本机路径、零私网 URL、写/doc/asset 全 403
    assert.deepEqual(checkPublicProjectRoute('GET', '/api/component-library'), { allowed: true, auth: 'view' });
    assert.deepEqual(checkPublicProjectRoute('PUT', '/api/component-library'), { allowed: false, status: 403 });
    assert.deepEqual(checkPublicProjectRoute('POST', '/api/component-library/recommend'), { allowed: false, status: 403 });
    assert.deepEqual(checkPublicProjectRoute('GET', '/api/component-library/doc'), { allowed: false, status: 403 });
    assert.deepEqual(checkPublicProjectRoute('GET', '/api/component-library/asset'), { allowed: false, status: 403 });

    const pubGet = await (await fetch(`${pubFx.origin}/api/component-library`)).json();
    assert.equal(pubGet.mountStatus, 'public-readonly');
    assert.equal(pubGet.repoMounted, false);
    assert.deepEqual(pubGet.allowedFrameOrigins, ['https://demo.example.com:443']);
    assert.equal('sourceFile' in pubGet.library.components[0], false);
    assert.equal('previewUrl' in pubGet.library.components[0], false);
    assert.deepEqual(pubGet.library.components[0].previewDemos, [{ url: 'https://demo.example.com/btn-public', label: '公网态' }]);
    assert.equal((await fetch(`${pubFx.origin}/api/component-library/doc?componentId=btn`)).status, 403);
    assert.equal((await fetch(`${pubFx.origin}/api/component-library/asset?path=assets/icon.svg`)).status, 403);
  } finally {
    await fx.close();
    await pubFx.close();
    await rm(root, { recursive: true, force: true });
    await rm(repoDir, { recursive: true, force: true });
  }
});

test('component-library watcher: 父目录非递归 watch 在原子 rename 替换后持续触发热更新', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-cl-watch-'));
  const target = path.join(dir, COMPONENT_LIBRARY_FILENAME);
  await writeFile(target, '{"v":1}');
  const hits = [];
  const watcher = createComponentLibraryWatcher(payload => hits.push(payload));
  try {
    watcher.bind([target]);
    await new Promise(r => setTimeout(r, 80));

    // 第 1 次原子 rename
    const tmp1 = path.join(dir, '.tmp-1');
    await writeFile(tmp1, '{"v":2}');
    await rename(tmp1, target);
    await new Promise(r => setTimeout(r, 220));
    assert.ok(hits.length >= 1, '首次原子 rename 应触发 watcher');

    const countAfterFirst = hits.length;
    // 无关文件变化不应触发
    await writeFile(path.join(dir, 'unrelated.txt'), 'ignore');
    // 第 2 次原子 rename 验证未失联
    const tmp2 = path.join(dir, '.tmp-2');
    await writeFile(tmp2, '{"v":3}');
    await rename(tmp2, target);
    await new Promise(r => setTimeout(r, 220));
    assert.ok(hits.length > countAfterFirst, '第二次原子 rename 后 watcher 仍应存活');
    assert.ok(hits.every(h => h.file === target));
  } finally {
    watcher.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('component-library buildFrameSources (#326): 本地模式追加 https: 通配，公网评审模式严格不放开', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-cl-csp-'));
  const homeDir = path.join(dir, 'home');
  try {
    const localBridge = createComponentLibraryEventBridge({
      descDir: dir,
      profileDir: null,
      miyooHomeDir: homeDir,
      isPublicReview: false,
      broadcast: () => {},
    });
    const publicBridge = createComponentLibraryEventBridge({
      descDir: dir,
      profileDir: null,
      miyooHomeDir: homeDir,
      isPublicReview: true,
      broadcast: () => {},
    });
    assert.equal(await localBridge.buildFrameSources("'none'"), 'https:');
    assert.equal(
      await localBridge.buildFrameSources('http://app-web.demo.local'),
      'http://app-web.demo.local https:',
    );
    assert.equal(await publicBridge.buildFrameSources("'none'"), "'none'");
    assert.equal(
      await publicBridge.buildFrameSources('https://review.example.com'),
      'https://review.example.com',
    );
    localBridge.close();
    publicBridge.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
