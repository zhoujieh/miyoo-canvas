import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { projectIdFor } from '../packages/server/src/project-location.mjs';
import { fixturesDir, startDemoFixtures } from '../examples/demo-shop/serve.mjs';
import { FIXTURE_MARKER, prepareDemoProject, readDemoFixturePlan, resolveDemoFixturesDir, shopDir } from './demo-project.mjs';
import { prepareDenseDemo, startInspectUpstream } from './demo.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function withDemo(run) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-demo-shop-')));
  try {
    const demoRoot = path.join(root, 'demo');
    const projectDir = path.join(demoRoot, 'project');
    const profileDir = path.join(demoRoot, 'profile');
    const webPort = await freePort();
    const rawPort = await freePort();
    const prepared = await prepareDemoProject({
      demoRoot, projectDir, profileDir,
      webOrigin: `http://127.0.0.1:${webPort}`, rawOrigin: `http://127.0.0.1:${rawPort}`,
    });
    await run({ root, demoRoot, projectDir, profileDir, webPort, rawPort, prepared });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const urlScenes = canvas => canvas.scenes.filter(scene => scene.source?.kind === 'url');

test('演示项目 profile.id 由真实路径生成并通过 schema 校验', async () => {
  await withDemo(async ({ projectDir, profileDir }) => {
    const profile = await readJson(path.join(profileDir, 'profile.json'));
    assert.equal(profile.id, projectIdFor(await realpath(projectDir)));
    assert.notEqual(profile.id, 'demo');
    const result = spawnSync(process.execPath, [
      path.join(repo, 'packages/schema/src/cli.mjs'), path.join(projectDir, 'canvas'), '--profile', profileDir,
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), []);
  });
});

test('演示项目的 url 画板引用的服务和页面都存在', async () => {
  const canvas = await readJson(path.join(shopDir, 'canvas/canvas.json'));
  const services = new Set(['demo-web', 'demo-raw']);
  const scenes = urlScenes(canvas);
  assert.equal(scenes.length, canvas.scenes.length, '所有画板都是真实本地页面，不含图片占位');
  for (const scene of scenes) {
    assert.ok(services.has(scene.source.service), `${scene.id} 的服务 ${scene.source.service} 未登记`);
    const file = path.join(fixturesDir, new URL(scene.source.path, 'http://x').pathname);
    await access(file).catch(() => assert.fail(`${scene.id} 引用的页面不存在：${scene.source.path}`));
  }
  // 页面内的站内引用（样式、脚本、链接）同样必须存在。
  const pages = new Set(scenes.map(scene => new URL(scene.source.path, 'http://x').pathname.slice(1)));
  for (const page of pages) {
    const html = await readFile(path.join(fixturesDir, page), 'utf8');
    for (const [, target] of html.matchAll(/(?:href|src)="(\/[^"#?]*)/g)) {
      // /astryx/ 由 serve.mjs 从已安装的 Astryx 主题包提供，不在 fixtures 目录里。
      if (target.startsWith('/astryx/')) {
        assert.equal(target, '/astryx/theme.css', `${page} 引用了未提供的 ${target}`);
        continue;
      }
      await access(path.join(fixturesDir, target)).catch(() => assert.fail(`${page} 引用了不存在的 ${target}`));
    }
  }
});

test('演示项目覆盖原 27 块验收点并按 6 个场景分组', async () => {
  const canvas = await readJson(path.join(shopDir, 'canvas/canvas.json'));
  assert.deepEqual(canvas.groups.map(group => group.title),
    ['购物主流程', '订单管理', '异常与边界', '容器与设备', '导航与栈', '连线与多预览']);
  const ids = new Set(canvas.scenes.map(scene => scene.id));
  assert.equal(ids.size, canvas.scenes.length, '画板 ID 唯一');
  const groupOf = id => canvas.scenes.find(scene => scene.id === id).parent;
  const expected = {
    'g-main-flow': ['cart', 'shipping', 'confirm', 'pay', 'submitted', 'result'],
    'g-orders': ['orders', 'cancel', 'order-detail', 'tracking', 'invoice'],
    'g-edge': ['pay-timeout', 'stock-change', 'addresses', 'empty-state', 'long-text'],
    'g-device': ['dc-phone-portrait-notch', 'dc-phone-landscape-island-dark', 'dc-statusbar-override', 'dc-tablet', 'dc-pc', 'device-switch-demo'],
    'g-nav-stack': ['app-ios-stack', 'app-android-stack', 'app-single-control', 'app-inner-back'],
    'g-link-preview': ['anchor-source', 'anchor-target', 'preview-a', 'preview-b'],
  };
  for (const [group, boards] of Object.entries(expected)) {
    for (const id of boards) assert.equal(groupOf(id), group, `${id} 应在 ${group}`);
  }
  assert.equal(Object.values(expected).flat().length, canvas.scenes.length);
  // 连线锚点四种形态与多预览绑定。
  const anchors = canvas.links.filter(link => link.from === 'anchor-source').map(link => Object.keys(link.anchor ?? {})[0]);
  assert.deepEqual(anchors.sort(), ['point', 'selector', 'selector', 'text']);
  assert.deepEqual(canvas.scenes.filter(scene => scene['x-preview']).map(scene => scene['x-preview']), ['preview-a', 'preview-b']);
});

test('夹具服务为每块 url 画板返回页面，多预览 A、B 内容不同', async () => {
  const canvas = await readJson(path.join(shopDir, 'canvas/canvas.json'));
  const fixtures = await startDemoFixtures({ webPort: 0, rawPort: 0, previewAPort: 0, previewBPort: 0 });
  try {
    for (const scene of urlScenes(canvas)) {
      const base = scene.source.service === 'demo-raw' ? fixtures.rawOrigin : fixtures.webOrigin;
      const response = await fetch(new URL(scene.source.path, base));
      assert.equal(response.status, 200, `${scene.id} ${scene.source.path}`);
      assert.match(response.headers.get('content-type'), /text\/html/);
    }
    const [a, b] = await Promise.all([fixtures.previewAOrigin, fixtures.previewBOrigin].map(async origin =>
      (await fetch(new URL('/cart.html', origin))).text()));
    assert.notEqual(a, b);
    assert.doesNotMatch(a + b, /\{\{promo\}\}/);
  } finally {
    await fixtures.close();
  }
});

test('生成脚本重复运行产物稳定', async () => {
  const before = await Promise.all(['canvas', 'layout', 'annotations'].map(name => readFile(path.join(shopDir, 'canvas', name + '.json'), 'utf8')));
  const result = spawnSync(process.execPath, [path.join(shopDir, 'generate.mjs')], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const after = await Promise.all(['canvas', 'layout', 'annotations'].map(name => readFile(path.join(shopDir, 'canvas', name + '.json'), 'utf8')));
  assert.deepEqual(after, before, '提交的描述文件与 generate.mjs 输出一致');
});

test('预览命令自带上游服务，修改单接口返回 200，所有 url 画板可经代理加载', async () => {
  await withDemo(async ({ root, projectDir, profileDir, webPort, rawPort }) => {
    const plan = await readDemoFixturePlan(profileDir);
    assert.deepEqual(plan, { webPort, rawPort });
    const dist = path.join(root, 'dist');
    await mkdir(dist);
    await writeFile(path.join(dist, 'index.html'), '<!doctype html><title>stub</title>');
    const child = spawn(process.execPath, [
      path.join(repo, 'scripts/preview.mjs'), '--project', projectDir, '--profile', profileDir, '--port', '0',
    ], {
      env: { ...process.env, MIYOO_HOME: path.join(root, 'home'), MIYOO_CANVAS_DIST: dist },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    try {
      const origin = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('预览启动超时：' + output)), 15000);
        const check = () => {
          const found = output.match(/画板服务 (http:\/\/miyoo\.localhost:\d+(?:\/[^\s/]+)?)/);
          if (found) { clearTimeout(timer); resolve(found[1]); }
        };
        child.stdout.on('data', check);
        child.once('exit', code => { clearTimeout(timer); reject(new Error('预览提前退出 ' + code + '：' + output)); });
      });
      const parsedOrigin = new URL(origin);
      const port = Number(parsedOrigin.port);
      const basePath = parsedOrigin.pathname.replace(/\/$/, '');
      const request = (host, pathname) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: pathname, headers: { Host: host } }, response => {
          const chunks = [];
          response.on('data', chunk => chunks.push(chunk));
          response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString() }));
        }).on('error', reject);
      });
      const changes = await request(parsedOrigin.host, basePath + '/api/changes');
      assert.equal(changes.status, 200, '/api/changes 必须返回 200：' + changes.text);
      const profile = await readJson(path.join(profileDir, 'profile.json'));
      assert.equal(JSON.parse(changes.text).projectId, profile.id);
      const slug = basePath.replace(/^\//, '');
      const canvas = await readJson(path.join(projectDir, 'canvas/canvas.json'));
      for (const scene of urlScenes(canvas)) {
        const host = `${scene.source.service}.${slug}.${parsedOrigin.host}`;
        const page = await request(host, scene.source.path);
        assert.equal(page.status, 200, `${scene.id} ${scene.source.path}`);
        assert.match(page.text, /__miyoo\/bridge\.js/, `${scene.id} 应注入页面桥`);
      }
    } finally {
      child.kill('SIGTERM');
      await once(child, 'exit').catch(() => {});
    }
    // 退出后自带的上游服务一并关闭。
    for (const port of [webPort, rawPort]) {
      await assert.rejects(fetch(`http://127.0.0.1:${port}/home.html`), '预览退出后不应残留上游服务');
    }
  });
});

test('--prepare 只生成文件，且拒绝覆盖已存在目录', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-demo-prepare-')));
  try {
    const dir = path.join(root, 'demo');
    const run = extra => spawnSync(process.execPath, [path.join(repo, 'scripts/demo.mjs'), '--prepare', '--demo-dir', dir, ...extra], { encoding: 'utf8' });
    const first = run(['--web-port', '48173', '--raw-port', '48174']);
    assert.equal(first.status, 0, first.stderr);
    const profile = await readJson(path.join(dir, 'profile/profile.json'));
    assert.deepEqual(profile.services.map(service => service.origin), ['http://127.0.0.1:48173', 'http://127.0.0.1:48174']);
    await access(path.join(dir, 'profile', FIXTURE_MARKER));
    await access(path.join(dir, 'fixtures/home.html'));
    await writeFile(path.join(dir, 'project/canvas/changes.json'), '{}');
    const second = run([]);
    assert.notEqual(second.status, 0);
    assert.match(second.stderr, /拒绝覆盖/);
    assert.equal(await readFile(path.join(dir, 'project/canvas/changes.json'), 'utf8'), '{}', '拒绝时不得改动已有内容');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('演示与预览从副本目录提供静态页面，修改副本不影响仓库源文件', async () => {
  await withDemo(async ({ root, demoRoot, projectDir, profileDir, webPort, rawPort, prepared }) => {
    const copyFixturesDir = path.join(demoRoot, 'fixtures');
    assert.equal(prepared.fixturesDir, copyFixturesDir);
    const sourceHomePath = path.join(fixturesDir, 'home.html');
    const copyHomePath = path.join(copyFixturesDir, 'home.html');
    const sourceHomeBefore = await readFile(sourceHomePath, 'utf8');
    const marker = '<!-- demo-copy-isolated-marker -->';
    await writeFile(copyHomePath, sourceHomeBefore + '\n' + marker + '\n');

    // startDemoFixtures 指定副本目录时，修改副本即时反映到服务响应，源文件保持只读。
    const fixtures = await startDemoFixtures({
      webPort: 0,
      rawPort: 0,
      previewAPort: 0,
      previewBPort: 0,
      fixturesDir: copyFixturesDir,
    });
    try {
      assert.equal(fixtures.fixturesDir, copyFixturesDir);
      const html = await (await fetch(`${fixtures.webOrigin}/home.html`)).text();
      assert.match(html, new RegExp(marker));
      assert.equal(await readFile(sourceHomePath, 'utf8'), sourceHomeBefore, '仓库内 examples/ 源文件不得被修改');
    } finally {
      await fixtures.close();
    }

    // scripts/preview.mjs 同样从副本目录（demoRoot/fixtures）提供静态页面。
    const dist = path.join(root, 'dist');
    await mkdir(dist, { recursive: true });
    await writeFile(path.join(dist, 'index.html'), '<!doctype html><title>stub</title>');
    const child = spawn(process.execPath, [
      path.join(repo, 'scripts/preview.mjs'), '--project', projectDir, '--profile', profileDir, '--port', '0',
    ], {
      env: { ...process.env, MIYOO_HOME: path.join(root, 'home'), MIYOO_CANVAS_DIST: dist },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    try {
      const origin = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('预览启动超时：' + output)), 15000);
        const check = () => {
          const found = output.match(/画板服务 (http:\/\/miyoo\.localhost:\d+(?:\/[^\s/]+)?)/);
          if (found) { clearTimeout(timer); resolve(found[1]); }
        };
        child.stdout.on('data', check);
        child.once('exit', code => { clearTimeout(timer); reject(new Error('预览提前退出 ' + code + '：' + output)); });
      });
      const parsedOrigin = new URL(origin);
      const slug = parsedOrigin.pathname.replace(/^\//, '');
      const proxied = await new Promise((resolve, reject) => {
        http.get({
          host: '127.0.0.1',
          port: Number(parsedOrigin.port),
          path: '/home.html',
          headers: { Host: `demo-web.${slug}.${parsedOrigin.host}` },
        }, response => {
          const chunks = [];
          response.on('data', chunk => chunks.push(chunk));
          response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString() }));
        }).on('error', reject);
      });
      assert.equal(proxied.status, 200);
      assert.match(proxied.text, new RegExp(marker), '预览代理应从副本目录提供静态页面');
      const directWeb = await (await fetch(`http://127.0.0.1:${webPort}/home.html`)).text();
      assert.match(directWeb, new RegExp(marker), '预览上游服务应从副本目录提供静态页面');
      assert.equal(await readFile(sourceHomePath, 'utf8'), sourceHomeBefore, '预览运行后仓库内源文件保持只读');
    } finally {
      child.kill('SIGTERM');
      await once(child, 'exit').catch(() => {});
    }

    // 缺少 demoRoot/fixtures 时，resolveDemoFixturesDir 补齐副本目录而非回退到仓库源文件。
    await rm(copyFixturesDir, { recursive: true, force: true });
    const resolvedDir = await resolveDemoFixturesDir({ profileDir, projectDir });
    assert.equal(resolvedDir, copyFixturesDir);
    await access(copyHomePath);
    assert.ok(rawPort > 0);
  });
});

test('dense 演示上游从副本目录提供 inspect.html，不读取或修改仓库源文件', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-dense-copy-')));
  try {
    const demoRoot = path.join(root, 'demo');
    const projectDir = path.join(demoRoot, 'project');
    const profileDir = path.join(demoRoot, 'profile');
    const sourceInspectPath = path.join(repo, 'packages/canvas/test/fixtures/dense-v0/inspect.html');
    const sourceBefore = await readFile(sourceInspectPath, 'utf8');

    const upstream = await startInspectUpstream(projectDir);
    try {
      await prepareDenseDemo({ demoRoot, projectDir, profileDir, upstreamOrigin: upstream.origin });
      const copyInspectPath = path.join(projectDir, 'inspect.html');
      const marker = '<!-- dense-copy-isolated-marker -->';
      await writeFile(copyInspectPath, sourceBefore + '\n' + marker + '\n');

      const html = await (await fetch(`${upstream.origin}/inspect`)).text();
      assert.match(html, new RegExp(marker));
      assert.equal(await readFile(sourceInspectPath, 'utf8'), sourceBefore, '仓库内 dense-v0 源文件不得被修改');
    } finally {
      await upstream.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('外部 fixturesDir 缺少 theme.css 时回退内置 theme.css', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-demo-theme-fallback-')));
  try {
    const emptyFixturesDir = path.join(root, 'fixtures');
    await mkdir(emptyFixturesDir, { recursive: true });
    const fixtures = await startDemoFixtures({
      webPort: 0,
      rawPort: 0,
      previewAPort: 0,
      previewBPort: 0,
      fixturesDir: emptyFixturesDir,
    });
    try {
      const response = await fetch(`${fixtures.webOrigin}/astryx/theme.css`);
      assert.equal(response.status, 200);
      const css = await response.text();
      assert.ok(css.trim().length > 0, '/astryx/theme.css 应返回非空内容');
    } finally {
      await fixtures.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
