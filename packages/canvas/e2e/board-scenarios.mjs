import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { start } from '../../server/src/server.mjs';
import { projectIdFor } from '../../server/src/project-location.mjs';
import { waitFor, withBrowser } from './cdp.mjs';

const exampleCanvas = new URL('../../server/test/fixtures/schema-v0/canvas', import.meta.url);
const rawTemp = await mkdtemp(path.join(tmpdir(), 'miyoo-board-scenarios-e2e-'));
const temporary = await realpath(rawTemp);
const miyooHome = path.join(temporary, 'miyoo-home');
const projectDir = path.join(temporary, 'demo-shop');
const profileDir = path.join(temporary, 'profile');

const prevHome = process.env.MIYOO_HOME;
process.env.MIYOO_HOME = miyooHome;

const pageHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>scenario-app</title></head>
<body>
  <pre id="me-result">loading</pre>
  <pre id="cart-result">loading</pre>
  <pre id="profile-result">loading</pre>
  <pre id="offline-result">loading</pre>
  <pre id="biz-result">loading</pre>
  <script>
    (async () => {
      const loadJson = async url => {
        const res = await fetch(url);
        return { status: res.status, mock: res.headers.get('x-miyoo-mock') || '', data: await res.json() };
      };
      document.getElementById('me-result').textContent = JSON.stringify(await loadJson('/api/me'));
      document.getElementById('cart-result').textContent = JSON.stringify(await loadJson('/api/cart'));
      document.getElementById('profile-result').textContent = JSON.stringify(await loadJson('/api/profile'));
      document.getElementById('biz-result').textContent = JSON.stringify(await loadJson('/api/biz-err'));
      try {
        await fetch('/api/offline');
        document.getElementById('offline-result').textContent = JSON.stringify({ ok: true });
      } catch (err) {
        document.getElementById('offline-result').textContent = JSON.stringify({ networkError: true, message: String(err) });
      }
      document.body.dataset.scenariosReady = 'true';
    })();
  </script>
</body>
</html>`;

const upstream = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/favicon.ico') return res.writeHead(204).end();
  if (url.pathname === '/login-default') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Set-Cookie': ['parent_sess=default_shared; Domain=miyoo.localhost; Path=/'],
    });
    return res.end('<!doctype html><html><body><div id="logged-in">ok</div></body></html>');
  }
  if (url.pathname === '/api/me') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
    });
    return res.end(JSON.stringify({
      cookie: req.headers.cookie ?? '',
      auth: req.headers.authorization ?? '',
      tier: req.headers['x-user-tier'] ?? '',
    }));
  }
  if (url.pathname === '/api/secret-me') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': ['upstream_secret=raw-secret-cookie; HttpOnly; Path=/'],
      Authorization: 'Bearer upstream-secret-header',
    });
    return res.end(JSON.stringify({
      cookie: req.headers.cookie ?? '',
      password: 'plain-secret-password',
      accessToken: 'raw-access-token-secret',
    }));
  }
  if (url.pathname === '/api/cart') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ code: 0, items: ['real-item'], source: 'real' }));
  }
  if (url.pathname === '/api/profile') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ code: 0, user: { name: '小雅', isVip: false, points: 10 } }));
  }
  if (url.pathname === '/api/offline') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ online: true }));
  }
  if (url.pathname === '/api/biz-err') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ code: 0, ok: true }));
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(pageHtml);
});

let app;
try {
  await Promise.all([
    cp(exampleCanvas, path.join(projectDir, 'canvas'), { recursive: true }),
    mkdir(profileDir, { recursive: true }),
    mkdir(miyooHome, { recursive: true }),
  ]);
  await mkdir(path.join(projectDir, 'canvas', 'mocks'), { recursive: true });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
  const projectId = projectIdFor(projectDir);

  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '场景账号与模拟 E2E',
    identities: [
      { id: 'normal', name: '普通用户', isDefault: true },
      { id: 'vip', name: 'VIP 会员', description: '高权益视角' },
      { id: 'guest', name: '未登录', description: '游客视角' },
    ],
    scenes: [
      { id: 'home-default', title: '默认首页', device: { w: 320, h: 420 }, source: { kind: 'url', service: 'shop-web', path: '/' } },
      { id: 'home-vip', title: 'VIP 首页', device: { w: 320, h: 420 }, source: { kind: 'url', service: 'shop-web', path: '/' }, data: { identity: 'vip' } },
      { id: 'home-guest', title: '游客首页', device: { w: 320, h: 420 }, source: { kind: 'url', service: 'shop-web', path: '/' }, data: { identity: 'guest' } },
      { id: 'home-mock', title: '模拟首页', device: { w: 320, h: 420 }, source: { kind: 'url', service: 'shop-web', path: '/' }, data: { identity: 'vip', mock: 'demo-mock' } },
    ],
  }, null, 2));

  await writeFile(path.join(projectDir, 'canvas', 'layout.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: {
      'home-default': { x: 0, y: 0 },
      'home-vip': { x: 380, y: 0 },
      'home-guest': { x: 760, y: 0 },
      'home-mock': { x: 1140, y: 0 },
    },
  }, null, 2));

  await writeFile(path.join(projectDir, 'canvas', 'mocks', 'demo-mock.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: 'demo-mock',
    name: '演示模拟',
    rules: [
      { id: 'cart-empty', match: { method: 'GET', path: '/api/cart' }, mode: 'replace', status: 200, body: { code: 0, items: [], source: 'mock-replace' } },
      { id: 'profile-vip', match: { method: 'GET', path: '/api/profile' }, mode: 'patch', patch: { user: { isVip: true, points: 999 } } },
      { id: 'offline', match: { method: 'GET', path: '/api/offline' }, mode: 'fault', fault: 'disconnect' },
      { id: 'biz-err', match: { method: 'GET', path: '/api/biz-err' }, mode: 'fault', fault: 'business-error', businessCode: 40001, businessMessage: '余额不足' },
    ],
  }, null, 2));

  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    slug: 'demo',
    services: [{ id: 'shop-web', origin: upstreamOrigin }],
    identities: {
      vip: {
        cookies: { sid: 'vip-cookie-1' },
        headers: { Authorization: 'Bearer vip-token-1', 'X-User-Tier': 'vip' },
      },
    },
  }, null, 2));

  app = await start({ project: projectDir, profile: profileDir, port: 0, miyooHome });
  const port = app.port;

  await withBrowser(path.join(temporary, 'chrome'), async b => {
    // 1) 在默认代理域种下父域共享 Cookie（Domain=demo.miyoo.localhost），验证隔离画板不会串号
    await b.call('Page.navigate', { url: `http://shop-web.demo.miyoo.localhost:${port}/login-default` });
    await b.wait('#logged-in');

    // 2) 打开画布，缩小视口外视野让 4 块画板同时处于实时加载态
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.navigate', { url: `http://miyoo.localhost:${port}/demo/` });
    await b.wait('[data-board="home-mock"]');

    // 等待 4 块画板全部挂载 iframe 并校验子域和角标
    const boardMeta = await waitFor(async () => {
      const info = await b.evaluate(() => {
        const ids = ['home-default', 'home-vip', 'home-guest', 'home-mock'];
        const out = {};
        for (const id of ids) {
          const el = document.querySelector(`[data-board="${id}"]`);
          const iframe = el?.querySelector('iframe');
          const badges = [...(el?.querySelectorAll('.scenario-board-badge') ?? [])].map(node => ({
            kind: node.dataset.scenarioBadge,
            text: node.textContent?.trim(),
          }));
          out[id] = { src: iframe?.getAttribute('src') ?? '', badges };
        }
        return out;
      });
      return Object.values(info).every(item => item.src) ? info : null;
    }, '等待 4 块画板 iframe 挂载', 12_000);

    assert.equal(new URL(boardMeta['home-default'].src).host, `shop-web.demo.miyoo.localhost:${port}`);
    assert.deepEqual(boardMeta['home-default'].badges, [], '未配置画板不得显示场景角标');

    assert.equal(new URL(boardMeta['home-vip'].src).host, `b--home-vip.shop-web.demo.miyoo.localhost:${port}`);
    assert.deepEqual(boardMeta['home-vip'].badges, [{ kind: 'identity', text: 'VIP 会员' }]);

    assert.equal(new URL(boardMeta['home-guest'].src).host, `b--home-guest.shop-web.demo.miyoo.localhost:${port}`);
    assert.deepEqual(boardMeta['home-guest'].badges, [{ kind: 'identity', text: '未登录' }]);

    assert.equal(new URL(boardMeta['home-mock'].src).host, `b--home-mock.shop-web.demo.miyoo.localhost:${port}`);
    assert.deepEqual(boardMeta['home-mock'].badges, [
      { kind: 'identity', text: 'VIP 会员' },
      { kind: 'mock', text: '模拟' },
    ]);

    // 3) 校验 4 个独立子域 iframe 的真实浏览器执行结果（身份隔离 + 3 种代理模拟模式）
    const readFrameResults = async url => {
      await b.call('Page.navigate', { url });
      await waitFor(() => b.evaluate(() => document.body?.dataset?.scenariosReady === 'true'), '等待场景页脚本就绪', 8000);
      return await b.evaluate(() => ({
        me: JSON.parse(document.getElementById('me-result').textContent),
        cart: JSON.parse(document.getElementById('cart-result').textContent),
        profile: JSON.parse(document.getElementById('profile-result').textContent),
        offline: JSON.parse(document.getElementById('offline-result').textContent),
        biz: JSON.parse(document.getElementById('biz-result').textContent),
      }));
    };

    const defaultResult = await readFrameResults(`http://shop-web.demo.miyoo.localhost:${port}/`);
    assert.match(defaultResult.me.data.cookie, /parent_sess=default_shared/);
    assert.equal(defaultResult.cart.data.source, 'real');

    const vipResult = await readFrameResults(`http://b--home-vip.shop-web.demo.miyoo.localhost:${port}/`);
    assert.match(vipResult.me.data.cookie, /sid=vip-cookie-1/);
    assert.doesNotMatch(vipResult.me.data.cookie, /parent_sess=default_shared/, 'VIP 画板不得串入父域默认 Cookie');
    assert.equal(vipResult.me.data.auth, 'Bearer vip-token-1');
    assert.equal(vipResult.cart.data.source, 'real');

    const guestResult = await readFrameResults(`http://b--home-guest.shop-web.demo.miyoo.localhost:${port}/`);
    assert.equal(guestResult.me.data.cookie, '', '游客画板不得携带任何父域或 VIP Cookie');
    assert.equal(guestResult.me.data.auth, '');

    const mockResult = await readFrameResults(`http://b--home-mock.shop-web.demo.miyoo.localhost:${port}/`);
    assert.match(mockResult.me.data.cookie, /sid=vip-cookie-1/);
    assert.equal(mockResult.cart.data.source, 'mock-replace');
    assert.deepEqual(mockResult.cart.data.items, []);
    assert.equal(mockResult.cart.mock, 'demo-mock/cart-empty');
    assert.deepEqual(mockResult.profile.data, { code: 0, user: { name: '小雅', isVip: true, points: 999 } });
    assert.equal(mockResult.profile.mock, 'demo-mock/profile-vip');
    assert.equal(mockResult.offline.networkError, true);
    assert.deepEqual(mockResult.biz.data, { code: 40001, message: '余额不足', data: null });

    // 4) 返回画布，通过右侧属性面板「场景数据」给 home-default 挂载模拟方案并验证即时角标与子域切换
    await b.call('Page.navigate', { url: `http://miyoo.localhost:${port}/demo/` });
    await b.wait('[data-board="home-default"]');
    await b.evaluate(() => {
      document.querySelector('[data-board="home-default"] .board-title')?.click();
      document.querySelector('[data-board="home-default"] [data-testid="board-title-info"]')?.click();
    });
    await b.wait('[data-testid="board-scenario-section"]');

    // 点击「接口模拟」Selector 并选中「演示模拟」
    await b.evaluate(() => {
      const btn = document.querySelector('[data-testid="board-scenario-section"] button[aria-label="接口模拟"]');
      btn?.click();
    });
    await waitFor(async () => {
      return await b.evaluate(() => {
        const options = [...document.querySelectorAll('[role="option"]')];
        const target = options.find(opt => opt.textContent?.includes('演示模拟'));
        if (!target) return false;
        target.click();
        return true;
      });
    }, '选择接口模拟方案');

    const switched = await waitFor(async () => {
      const state = await b.evaluate(() => {
        const el = document.querySelector('[data-board="home-default"]');
        const badge = el?.querySelector('.scenario-board-badge[data-scenario-badge="mock"]')?.textContent?.trim() ?? '';
        const src = el?.querySelector('iframe')?.getAttribute('src') ?? '';
        return { badge, src };
      });
      return state.badge === '模拟' && state.src.includes('b--home-default.') ? state : null;
    }, '等待 home-default 切换为模拟角标与画板子域', 8000);
    assert.equal(switched.badge, '模拟');

    // 5) 脱敏录制真实接口并核验落盘底稿不含敏感值
    const recRes = await fetch(`${app.origin}/demo/api/mocks/record`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mockId: 'recorded-me', boardId: 'home-vip', path: '/api/secret-me', fromRecent: false }),
    });
    assert.equal(recRes.status, 200);
    const recordedDisk = await readFile(path.join(projectDir, 'canvas', 'mocks', 'recorded-me.json'), 'utf8');
    assert.doesNotMatch(recordedDisk, /raw-secret-cookie|upstream-secret-header|plain-secret-password|raw-access-token-secret/);
  });

  console.log('实测 Chrome CDP 验证多画板子域身份 Cookie 隔离、3 种代理模拟模式、UI 切换与角标展示、脱敏录制全部通过');
} finally {
  app?.server?.closeAllConnections();
  upstream.closeAllConnections();
  await Promise.all([
    app?.close().catch(() => {}),
    new Promise(resolve => upstream.close(resolve)),
  ]);
  if (prevHome === undefined) delete process.env.MIYOO_HOME;
  else process.env.MIYOO_HOME = prevHome;
  await rm(temporary, { recursive: true, force: true });
}
