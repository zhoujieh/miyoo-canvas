import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/src/server.mjs';
import { waitFor, withBrowser } from './cdp.mjs';

const exampleCanvas = new URL('../../server/test/fixtures/schema-v0/canvas', import.meta.url);
const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-proxy-cookies-e2e-'));
const miyooHome = path.join(temporary, 'miyoo-home');
const projectA = path.join(temporary, 'shop-a');
const profileA = path.join(temporary, 'profile-a');
const projectB = path.join(temporary, 'shop-b');
const profileB = path.join(temporary, 'profile-b');

const prevHome = process.env.MIYOO_HOME;
process.env.MIYOO_HOME = miyooHome;

const handleUpstream = (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/favicon.ico') return res.writeHead(204).end();
  if (url.pathname === '/login') {
    const mode = url.searchParams.get('mode') ?? 'shared';
    const headers = { 'Content-Type': 'text/html; charset=utf-8' };
    if (mode === 'shared') {
      headers['Set-Cookie'] = [
        'proj_shared=v_shared; Domain=miyoo.localhost; Path=/',
        'root_narrow=v_root; Domain=localhost; Path=/',
        'svc_hostonly=v_host; Path=/; HttpOnly',
      ];
    } else if (mode === 'isolated') {
      headers['Set-Cookie'] = [
        'iso_shared=v_iso; Domain=miyoo.localhost; Path=/',
        'iso_host=v_iso_host; Path=/',
      ];
    }
    res.writeHead(200, headers);
    return res.end(`<!doctype html><html><head><title>login-${mode}</title></head><body><main id="done">${mode}</main></body></html>`);
  }
  const cookieHeader = req.headers.cookie ?? '';
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(
    '<!doctype html><html><head><title>echo</title></head><body>' +
    `<pre id="cookie-echo">${JSON.stringify({ cookie: cookieHeader, path: url.pathname + url.search })}</pre>` +
    '</body></html>',
  );
};

let app;
let upServers = [];
try {
  await Promise.all([
    cp(exampleCanvas, path.join(projectA, 'canvas'), { recursive: true }),
    cp(exampleCanvas, path.join(projectB, 'canvas'), { recursive: true }),
    mkdir(profileA, { recursive: true }),
    mkdir(profileB, { recursive: true }),
  ]);
  upServers = await Promise.all(['portal', 'app', 'isolated', 'preview'].map(async () => {
    const srv = http.createServer(handleUpstream);
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    return srv;
  }));
  const [upPortal, upApp, upIsolated, upPreview] = upServers.map(srv => 'http://127.0.0.1:' + srv.address().port);

  await writeFile(path.join(profileA, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: 'legacy-a',
    slug: 'shopa',
    services: [
      { id: 'portal', origin: upPortal },
      { id: 'app', origin: upApp },
      { id: 'isolated', origin: upIsolated, shareCookies: false },
    ],
  }));
  await writeFile(path.join(profileB, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: 'legacy-b',
    slug: 'shopb',
    services: [{ id: 'portal', origin: upPortal }],
  }));

  app = await start({ project: projectA, profile: profileA, port: 0 });
  const regB = await fetch(app.origin + '/api/projects/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectDir: projectB, profileDir: profileB, slug: 'shopb' }),
  });
  assert.equal(regB.status, 200);

  const prevReg = await fetch(app.origin + '/shopa/api/previews', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ previewId: 'wt-1', serviceId: 'app', origin: upPreview, agentName: 'Codex', label: 'wt-1' }),
  });
  assert.equal(prevReg.status, 200);

  const port = app.port;
  await withBrowser(path.join(temporary, 'chrome'), async b => {
    const visit = async (url, selector = '#cookie-echo') => {
      await b.call('Page.navigate', { url });
      await b.wait(selector);
      return await b.evaluate(sel => ({
        href: location.href,
        text: document.querySelector(sel)?.textContent ?? '',
      }), selector);
    };

    // 1) portal.shopa 登录写下 Domain=miyoo.localhost、Domain=localhost 和 Host-only Cookie。
    const loginRes = await visit(`http://portal.shopa.miyoo.localhost:${port}/login?mode=shared`, '#done');
    assert.equal(loginRes.text, 'shared');

    // 2) portal.shopa 自身同时收到共享 Cookie 与 Host-only Cookie。
    const selfEcho = JSON.parse((await visit(`http://portal.shopa.miyoo.localhost:${port}/echo`)).text);
    assert.match(selfEcho.cookie, /proj_shared=v_shared/);
    assert.match(selfEcho.cookie, /root_narrow=v_root/);
    assert.match(selfEcho.cookie, /svc_hostonly=v_host/);

    // 3) 同项目 app.shopa 与预览 wt-1.app.shopa 收到共享 Cookie，收不到 Host-only。
    for (const targetUrl of [
      `http://app.shopa.miyoo.localhost:${port}/echo`,
      `http://wt-1.app.shopa.miyoo.localhost:${port}/echo`,
    ]) {
      const siblingEcho = JSON.parse((await visit(targetUrl)).text);
      assert.match(siblingEcho.cookie, /proj_shared=v_shared/, `${targetUrl} 应收到项目共享 Cookie`);
      assert.match(siblingEcho.cookie, /root_narrow=v_root/, `${targetUrl} 应收到被收窄的 root_narrow`);
      assert.doesNotMatch(siblingEcho.cookie, /svc_hostonly=/, `${targetUrl} 不得收到 Host-only Cookie`);
    }

    // 4) 跨项目 portal.shopb 与画布宿主 miyoo.localhost 均完全收不到 shopa 的任何 Cookie。
    const otherProjEcho = JSON.parse((await visit(`http://portal.shopb.miyoo.localhost:${port}/echo`)).text);
    assert.equal(otherProjEcho.cookie, '', '其他项目不得收到任何 shopa Cookie');

    await b.call('Page.navigate', { url: `http://miyoo.localhost:${port}/` });
    await waitFor(() => b.evaluate(() => document.readyState === 'complete'), '加载画布宿主页面');
    const hostCookies = await b.call('Network.getCookies', { urls: [`http://miyoo.localhost:${port}/`] });
    assert.deepEqual(hostCookies.cookies ?? [], [], '画布宿主 miyoo.localhost 不得收到任何代理 Cookie');

    // 5) 单服务关闭共享 (shareCookies: false) 后，即使上游设了 Domain=miyoo.localhost 也只留给自己。
    const isoLogin = await visit(`http://isolated.shopa.miyoo.localhost:${port}/login?mode=isolated`, '#done');
    assert.equal(isoLogin.text, 'isolated');
    const isoSelf = JSON.parse((await visit(`http://isolated.shopa.miyoo.localhost:${port}/echo`)).text);
    assert.match(isoSelf.cookie, /iso_shared=v_iso/);
    assert.match(isoSelf.cookie, /iso_host=v_iso_host/);
    const appAfterIso = JSON.parse((await visit(`http://app.shopa.miyoo.localhost:${port}/echo`)).text);
    assert.doesNotMatch(appAfterIso.cookie, /iso_shared=/, 'shareCookies:false 的 Cookie 不得共享给同项目其他服务');
    assert.doesNotMatch(appAfterIso.cookie, /iso_host=/);

    // 6) 旧 `--` 地址在真实浏览器自动 302 跳转到新域名并保持请求路径与 Cookie。
    const legacyRedir = await visit(`http://portal--legacy-a.miyoo.localhost:${port}/echo?from=legacy`);
    assert.equal(legacyRedir.href, `http://portal.shopa.miyoo.localhost:${port}/echo?from=legacy`);
    const redirPayload = JSON.parse(legacyRedir.text);
    assert.equal(redirPayload.path, '/echo?from=legacy');
    assert.match(redirPayload.cookie, /proj_shared=v_shared/);
    assert.match(redirPayload.cookie, /svc_hostonly=v_host/);
  });

  console.log('实测 Chrome CDP 验证多级子域共享 Cookie、Host-only 隔离、跨项目/宿主隔离、单服务关闭共享与旧地址 302 跳转全部通过');
} finally {
  app?.server?.closeAllConnections();
  for (const srv of upServers) srv.closeAllConnections();
  await Promise.all([
    app?.close().catch(() => {}),
    ...upServers.map(srv => new Promise(resolve => srv.close(resolve))),
  ]);
  if (prevHome === undefined) delete process.env.MIYOO_HOME;
  else process.env.MIYOO_HOME = prevHome;
  await rm(temporary, { recursive: true, force: true });
}
