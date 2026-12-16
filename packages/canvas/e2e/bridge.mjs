import { projectIdFor } from '../../server/src/project-location.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { mock } from 'node:test';
import { start } from '../../server/src/server.mjs';
import { waitFor, withBrowser } from './cdp.mjs';
import { runDesignStates } from '../audit/design-states.mjs';

const artifacts = path.join(tmpdir(), 'miyoo-p4a');
const shots = path.join(artifacts, 'shots');
const fixture = new URL('../../server/test/fixtures/schema-v0/', import.meta.url);
const plane = '.canvas-plane';
const menu = '[role="menu"][aria-label="画板操作"]';
const activeMenu = '[popover]:popover-open ' + menu + ', ' + menu + '[popover]:popover-open';
const board = id => '[data-board="' + id + '"]';
const content = id => board(id) + ' .device-content';
const frame = id => content(id) + ' iframe';
const heading = id => board(id) + ' .board-title';
const nonce = 'bWl5b28tdGVzdA==';
const stateChannel = 'miyoo-bridge/1';
const comment = '长页面内容区标注';
const getJson = async filename => JSON.parse(await readFile(filename, 'utf8'));

const html = title => '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>' + title + '</title>' +
  '<style>body{margin:0;background:#f0f4fa;color:#20334e;font:16px system-ui}header{padding:20px;background:#20334e;color:white}' +
  'h1{font-size:22px;margin:0 0 12px}p{margin:0 0 12px}button{padding:8px 16px}main{padding:16px}' +
  'article{height:370px;padding:16px;margin-bottom:12px;border-radius:12px;background:white}#route{position:absolute;top:100px;left:20px}</style>' +
  '</head><body><header><h1>' + title + '</h1><p>评审页面</p></header><main>' +
  '<article><button id="route">切换到详情路由</button></article><article>订单详情</article><article>交付信息</article>' +
  '<article>历史记录</article><article>补充说明</article></main>' +
  '<script nonce="' + nonce + '">(' + String(function () {
    document.querySelector('#route').addEventListener('click', () => {
      history.pushState(null, '', '/long/sub?tab=review#detail');
    });
    window.addEventListener('miyoo:theme', event => {
      document.querySelector('header p').textContent = '评审页面 · ' + event.detail.theme;
    });
    window.addEventListener('message', event => {
      if (event.data?.type === 'miyoo-test-echo') window.parent.postMessage(event.data.reply, '*');
    });
    if (location.pathname === '/long') {
      const cookie = document.cookie.includes('miyoo_test=ready');
      fetch('/cookie').then(response => response.text()).then(value => {
        return fetch('/result?cookie=' + Number(cookie && value.includes('miyoo_test=ready')));
      });
      const ws = new WebSocket('ws://' + location.host + '/hmr');
      ws.addEventListener('open', () => ws.send('canvas'));
      ws.addEventListener('message', event => {
        void fetch('/result?ws=' + encodeURIComponent(event.data));
        ws.close();
      });
    }
  }) + ')();</script></body></html>';

const actual = { cookie: null, ws: null, reloads: 0, directLoads: 0 };
const upstream = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname === '/favicon.ico') return response.writeHead(204).end();
  if (url.pathname === '/cookie') return response.end(request.headers.cookie ?? '');
  if (url.pathname === '/result') {
    for (const [name, value] of url.searchParams) {
      if (name === 'cookie' || name === 'ws') actual[name] = value;
    }
    return response.end();
  }
  if (url.pathname === '/long') actual.reloads += 1;
  if (url.pathname === '/direct') actual.directLoads += 1;
  const headers = { 'Content-Type': 'text/html; charset=utf-8' };
  let title = '可滚动订单页面';
  if (url.pathname === '/nonce' && actual.nonceFailure) {
    if (actual.nonceFailure === 'hold') return;
    return response.writeHead(503, headers).end('<!doctype html><html><head></head><body>暂不可用</body></html>');
  }
  if (url.pathname === '/nonce') {
    headers['X-Frame-Options'] = 'DENY';
    headers['Content-Security-Policy'] = "script-src 'self' 'nonce-" + nonce + "' 'strict-dynamic'; frame-ancestors 'none'";
    title = 'CSP nonce 页面';
  } else if (url.pathname === '/sandbox') {
    headers['Content-Security-Policy'] = 'sandbox allow-scripts';
    title = '沙箱隔离页面';
  } else if (url.pathname === '/long') {
    headers['Set-Cookie'] = 'miyoo_test=ready; Domain=127.0.0.1; SameSite=Lax; Path=/';
  } else if (url.pathname === '/direct') {
    title = '直连页面';
  }
  response.writeHead(200, headers).end(html(title));
});
upstream.on('upgrade', (request, socket) => {
  if (request.url !== '/hmr') return socket.destroy();
  const digest = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + digest + '\r\n\r\n');
  socket.on('end', () => socket.destroy());
  socket.once('data', data => {
    const mask = data.subarray(2, 6);
    const body = data.subarray(6, 6 + (data[1] & 0x7f)).map((byte, i) => byte ^ mask[i % 4]);
    socket.write(Buffer.concat([Buffer.from([0x81, body.length]), body]));
  });
});

await mkdir(shots, { recursive: true });
const temporary = await mkdtemp(path.join(artifacts, 'e2e-'));
const project = path.join(temporary, 'project');
const profile = path.join(temporary, 'profile');
const annotationFile = path.join(project, 'canvas', 'annotations.json');
const profileFile = path.join(profile, 'profile.json');
let app;
try {
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const origin = 'http://127.0.0.1:' + upstream.address().port;
  await Promise.all([cp(fixture, project, { recursive: true }), mkdir(profile)]);
  const config = {
    schema: 'miyoo/0', id: projectIdFor(await realpath(project)), services: [{ id: 'site-web', origin, themeVia: 'query', themeParam: 'mode' }],
    policy: { liveBudget: { areaRatio: 0.9, maxFrames: 2 } },
  };
  const scenes = [
    ['long-board', '滚动评审', '/long#start'],
    ['nonce-board', 'CSP 与 nonce', '/nonce'],
    ['sandbox-board', '沙箱隔离', '/sandbox'],
    ['direct-board', '直连预览', '/direct'],
  ].map(([id, title, route]) => ({
    id, title, parent: 'review-flow',
    source: id === 'direct-board' ? { kind: 'url', url: origin + route } : { kind: 'url', service: 'site-web', path: route },
    ...(id === 'long-board' && { theme: 'dark', context: { safeArea: { top: 32, bottom: 24, left: 12, right: 10 } } }),
  }));
  await Promise.all([
    writeFile(profileFile, JSON.stringify(config)),
    writeFile(path.join(project, 'canvas', 'canvas.json'), JSON.stringify({
      schema: 'miyoo/0', title: 'P4 实时页面评审', defaults: { device: { w: 360, h: 640 } },
      groups: [{ id: 'review-flow', title: '页面嵌入', kind: 'flow' }], scenes,
    })),
    writeFile(path.join(project, 'canvas', 'layout.json'), JSON.stringify({
      schema: 'miyoo/0', view: { focus: 'long-board' },
      nodes: Object.fromEntries(scenes.map(({ id }, i) => [id, { x: i * 420, y: 0 }])),
    })),
    writeFile(annotationFile, JSON.stringify({ schema: 'miyoo/0', items: [] })),
  ]);
  app = await start({ project, profile, port: 0 });
  const proxyOrigin = app.origin.replace('miyoo.localhost', `site-web.${app.slug}.miyoo.localhost`);

  await withBrowser(path.join(temporary, 'chrome'), async b => {
    await b.call('Page.addScriptToEvaluateOnNewDocument', { source: '(' + function () {
      if (window !== window.top) return;
      const messages = [];
      window.miyooTestMessages = messages;
      window.addEventListener('message', event => {
        if (event.data?.channel !== 'miyoo-bridge/1') return;
        const id = [...document.querySelectorAll('.board-live-frame')].find(node => node.contentWindow === event.source)
          ?.closest('[data-board]')?.dataset.board;
        messages.push({ id, origin: event.origin, data: event.data });
      });
    } + ')();' });
    const state = id => b.evaluate(id => window.miyooTestMessages.findLast(message => message.id === id && message.data.type === 'state')?.data.state, id);
    const latest = (id, target) => waitFor(() => b.evaluate((id, target) =>
      window.miyooTestMessages.findLast(message => message.id === id && message.data.type === target), id, target),
    id + ' · ' + target);
    const waitState = (id, check, label) => waitFor(async () => {
      const value = await state(id);
      return value && check(value) && value;
    }, label);
    const command = async (id, cmd, payload) => {
      const { origin, data } = await latest(id, 'state');
      const requestId = randomUUID();
      await b.evaluate((selector, origin, request) => {
        document.querySelector(selector).contentWindow.postMessage(request, origin);
      }, frame(id), origin, { channel: stateChannel, type: 'request', id: requestId,
        frameId: data.frameId, token: data.token, cmd, payload });
      const reply = await waitFor(() => b.evaluate(requestId =>
        window.miyooTestMessages.find(message => message.data.type === 'response' && message.data.id === requestId)?.data,
      requestId), cmd);
      assert.equal(reply.ok, true);
      return reply.result;
    };
    const shot = name => b.shot(path.join(shots, name + '.png'));
    const select = id => b.click(heading(id));
    const ready = (id, kind = 'ready') => b.wait(frame(id) + '[data-miyoo-bridge="' + kind + '"]');
    const count = () => b.evaluate(() => document.querySelectorAll('.board-live-frame').length);
    const pixel = (id, x, y) => b.evaluate((sel, x, y) => {
      const node = document.querySelector(sel);
      const rect = node.getBoundingClientRect();
      return [rect.left + rect.width * x, rect.top + rect.height * y];
    }, content(id), x, y);
    const clickContent = async (id, x, y, button) => b.clickAt(...await pixel(id, x, y), button);
    const menuItem = label => b.evaluate((selector, label) => {
      const item = [...document.querySelectorAll(selector)].flatMap(menu => [...menu.querySelectorAll('[role="menuitem"]')])
        .find(node => node.textContent.trim() === label);
      if (!item) return null;
      const rect = item.getBoundingClientRect();
      return { point: [rect.x + rect.width / 2, rect.y + rect.height / 2], disabled: item.getAttribute('aria-disabled') === 'true' };
    }, activeMenu, label);
    const menuState = async label => waitFor(() => menuItem(label), label);
    const choose = async label => {
      const item = await menuState(label);
      assert.equal(item.disabled, false);
      await b.clickAt(...item.point);
      await waitFor(async () => !(await b.query(activeMenu)), '右键菜单关闭');
    };
    const mode = async (key, name) => {
      await b.focus(plane);
      await b.key(key);
      await b.wait(plane + '[data-mode="' + name + '"]');
    };
    const reloadCanvas = async () => {
      const before = await b.evaluate(() => performance.timeOrigin);
      await b.call('Page.reload');
      await waitFor(async () => {
        try {
          return await b.evaluate(() => performance.timeOrigin) !== before;
        } catch {
          return false;
        }
      }, '画布重新加载');
      await ready('long-board');
    };

    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await ready('long-board');
    const frameCsp = await b.evaluate(async () => {
      const html = await fetch(location.pathname);
      return html.headers.get('content-security-policy').match(/frame-src ([^;]+)/)[1].split(' ');
    });
    assert.deepEqual(frameCsp.sort(), [proxyOrigin, origin].sort());
    const first = await waitState('long-board', state => state.title === '可滚动订单页面', '正常页面标题');
    assert.equal(first.route, '/long?mode=dark#start');
    assert.deepEqual(first.viewport, { w: 360, h: 640 });
    await waitFor(() => actual.cookie === '1' && actual.ws === 'canvas', 'SameSite=Lax Cookie 与 WebSocket 回声');
    await waitFor(async () => await count() === 2, 'maxFrames 限制为 2');
    const mounted = () => b.evaluate(() => [...document.querySelectorAll('.board-live-frame')]
      .map(node => node.closest('[data-board]').dataset.board));
    const previous = await mounted();
    const outsideBudget = ['direct-board', 'nonce-board', 'sandbox-board'].find(id => !previous.includes(id));
    assert.ok(outsideBudget);
    await select(outsideBudget);
    await b.wait(frame(outsideBudget));
    const promoted = await mounted();
    assert.equal(promoted.length, 2);
    assert.ok(previous.some(id => !promoted.includes(id)), '超预算画板选中后替换现有 iframe');
    await select('direct-board');
    await b.wait(frame('direct-board'));
    assert.equal(await count(), 2);
    await b.click(heading('direct-board'), 'right');
    assert.equal((await menuState('返回上一页')).disabled, true);
    assert.equal((await menuState('前进')).disabled, true);
    assert.equal((await menuState('在新标签页打开页面')).disabled, false);
    await b.evaluate(() => {
      window.__miyooOpenedTabs = [];
      window.__origOpen = window.open;
      window.open = (url, target, features) => {
        window.__miyooOpenedTabs.push({ url, target, features });
        return null;
      };
    });
    await choose('在新标签页打开页面');
    const directOpened = await b.evaluate(() => {
      const opened = window.__miyooOpenedTabs.slice();
      window.open = window.__origOpen;
      return opened;
    });
    assert.equal(directOpened.length, 1);
    assert.equal(directOpened[0].target, '_blank');
    assert.ok(directOpened[0].features.split(',').includes('noopener'));
    assert.ok(directOpened[0].url.startsWith('http://'));
    await b.click(heading('direct-board'), 'right');
    const directLoads = actual.directLoads;
    await choose('刷新当前画板');
    await waitFor(() => actual.directLoads > directLoads, '直连 iframe 刷新');

    await select('nonce-board');
    await ready('nonce-board');
    await waitState('nonce-board', state => state.title === 'CSP nonce 页面', 'nonce CSP 握手');
    await shot('nonce');
    await select('sandbox-board');
    await ready('sandbox-board', 'sandboxed');
    const sandbox = await latest('sandbox-board', 'state');
    assert.equal(sandbox.origin, 'null');
    assert.equal(sandbox.data.state.sandboxed, true);
    await b.evaluate((selector, channel, credential, origin) => {
      const child = document.querySelector(selector).contentWindow;
      const command = { channel, frameId: credential.frameId, token: credential.token, type: 'request', id: 'test-ping', cmd: 'ping' };
      child.postMessage(command, '*');
      child.postMessage({ ...command, id: 'wrong-token', token: 'rejected' }, '*');
      child.postMessage({ type: 'miyoo-test-echo', reply: { channel, type: 'space', frameId: credential.frameId, token: 'wrong', active: true } }, '*');
      const wrongSource = { channel, type: 'space', frameId: credential.frameId, token: credential.token, active: true };
      window.dispatchEvent(new MessageEvent('message', { data: wrongSource, origin, source: window }));
    }, frame('sandbox-board'), stateChannel, { frameId: sandbox.data.frameId, token: sandbox.data.token }, sandbox.origin);
    const pong = await waitFor(() => b.evaluate(() => window.miyooTestMessages.find(message =>
      message.id === 'sandbox-board' && message.data.type === 'response' && message.data.id === 'test-ping')), '沙箱鉴权 ping');
    assert.equal(pong.data.id, 'test-ping');
    assert.equal(pong.data.result, 'pong');
    await latest('sandbox-board', 'space');
    assert.equal(await b.query(plane + '[data-space-pan]'), false, '拒绝错误口令及错误来源');
    assert.equal(await b.evaluate(() => window.miyooTestMessages.some(message => message.data.id === 'wrong-token')), false);
    await shot('sandbox');

    await select('long-board');
    await ready('long-board');
    await b.click('button[aria-label="聚焦当前页面"]');
    await waitFor(() => b.evaluate(sel => document.querySelector(sel)?.getBoundingClientRect().height > 500,
      content('long-board')), '聚焦后放大实时画板');
    await shot('live-page');
    const reloads = actual.reloads;
    const beforeReload = await latest('long-board', 'state');
    await clickContent('long-board', 0.6, 0.35, 'right');
    await choose('刷新当前画板');
    await waitFor(() => actual.reloads > reloads, '上游收到刷新请求');
    await ready('long-board');
    await waitFor(async () => {
      const current = await latest('long-board', 'state');
      return current.data.token !== beforeReload.data.token;
    }, '刷新重新握手');
    await clickContent('long-board', 0.23, 0.20);
    await waitState('long-board', state => state.route === '/long/sub?tab=review#detail', '子路由');
    await clickContent('long-board', 0.6, 0.35, 'right');
    await choose('返回上一页');
    await waitState('long-board', state => state.route === '/long?mode=dark#start', '返回上一页');
    await clickContent('long-board', 0.6, 0.35, 'right');
    await choose('前进');
    await waitState('long-board', state => state.route === '/long/sub?tab=review#detail', '前进');
    const beforeRouteReload = await latest('long-board', 'state');
    await clickContent('long-board', 0.6, 0.35, 'right');
    await choose('刷新当前画板');
    const afterRouteReload = await waitFor(async () => {
      const current = await latest('long-board', 'state');
      return current.data.token !== beforeRouteReload.data.token && current;
    }, '子路由刷新后重新握手');
    assert.equal(afterRouteReload.data.frameId, beforeRouteReload.data.frameId);
    assert.equal(afterRouteReload.data.state.route, '/long/sub?tab=review#detail');
    await b.evaluate(() => {
      window.__miyooOpenedTabs = [];
      window.__origOpen = window.open;
      window.open = (url, target, features) => {
        window.__miyooOpenedTabs.push({ url, target, features });
        return null;
      };
    });
    await clickContent('long-board', 0.6, 0.35, 'right');
    assert.equal((await menuState('在新标签页打开页面')).disabled, false);
    await choose('在新标签页打开页面');
    const proxyOpened = await b.evaluate(() => {
      const opened = window.__miyooOpenedTabs.slice();
      window.open = window.__origOpen;
      return opened;
    });
    assert.equal(proxyOpened.length, 1);
    assert.equal(proxyOpened[0].target, '_blank');
    assert.ok(proxyOpened[0].features.split(',').includes('noopener'));
    const proxyTarget = new URL(proxyOpened[0].url);
    assert.ok(proxyTarget.hostname.endsWith('.miyoo.localhost'), `期望代理域名，实际为 ${proxyTarget.hostname}`);
    assert.equal(proxyTarget.pathname + proxyTarget.search + proxyTarget.hash, '/long/sub?tab=review#detail');

    async function scroll(deltaY) {
      const [x, y] = await pixel('long-board', 0.16, 0.82);
      await waitFor(() => b.evaluate((x, y) => document.elementFromPoint(x, y)?.matches('.board-live-frame'), x, y),
        '滚轮命中实时 iframe');
      await b.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaY, deltaX: 0 });
    }
    await scroll(430);
    const atClick = await waitState('long-board', state => state.scrollY >= 300, '真实页滚动');
    await mode('c', 'comment');
    await clickContent('long-board', 0.31, 0.48);
    const composer = '.canvas-inline-composer textarea';
    await b.wait(composer);
    await b.fill(composer, comment);
    await b.key('Enter');
    const saved = await waitFor(async () => (await getJson(annotationFile)).items.find(item => item.text === comment), '标注写盘');
    assert.equal(saved.scrollY, atClick.scrollY);
    assert.equal(saved.route, '/long/sub?tab=review#detail');
    assert.equal(saved.sceneTitle, '滚动评审');
    assert.deepEqual(saved.device, { w: 360, h: 640 });
    assert.ok(Math.abs(saved.point.x - 0.31) < 0.01 && Math.abs(saved.point.y - 0.48) < 0.01);
    console.log('实测 标注写盘', JSON.stringify({ point: saved.point, scrollY: saved.scrollY, route: saved.route, device: saved.device, sceneTitle: saved.sceneTitle }));
    await shot('scrolled-comment');

    await b.click('button[aria-label="收起讨论"]');
    await waitFor(async () => !(await b.query('.canvas-inline-card')), '关闭标注详情');
    await mode('v', 'edit');
    await mode('v', 'preview');
    const pin = '.canvas-screen-pin[data-annotation-pin-id]';
    const pinBefore = await b.point(pin);
    const movedBy = await command('long-board', 'scrollTo', { x: 0, y: saved.scrollY + 100 });
    const moved = await waitState('long-board', state => state.scrollY === movedBy.scrollY, '钉子随滚动');
    const zoom = await b.evaluate(sel => document.querySelector(sel).getBoundingClientRect().height / 640, content('long-board'));
    await waitFor(async () => {
      const pinAfter = await b.point(pin);
      return Math.abs(pinAfter[1] - pinBefore[1] + (moved.scrollY - saved.scrollY) * zoom) < 2;
    }, "滚动过渡后头像跟随真实内容坐标");
    await command('long-board', 'scrollTo', { x: 0, y: moved.scrollY + 700 });
    await waitFor(async () => !(await b.query(pin)), '钉子滚出内容区后隐藏');
    await mode('c', 'comment');
    await b.click('[data-testid="change-sheet-trigger"]');
    await b.click('[data-annotation-id="' + saved.id + '"] .comment-entry-body-button');
    await waitState('long-board', state => state.scrollY === saved.scrollY, '检查器自动滚回');
    await b.wait('.canvas-inline-card');
    await b.wait(pin);
    await reloadCanvas();
    assert.deepEqual((await getJson(annotationFile)).items[0], saved);
    await mode('c', 'comment');
    await b.click('[data-testid="change-sheet-trigger"]');
    await b.click('[data-annotation-id="' + saved.id + '"] .comment-entry-body-button');
    await b.wait('.canvas-inline-card');
    assert.ok(saved['x-anchor']);
    assert.equal((await state('long-board')).route, saved.route, '锚点定位恢复原页面路由');
    assert.doesNotMatch(await b.text('.canvas-inline-card'), /位置可能有偏移/);

    config.policy.liveBudget = { areaRatio: 0.01, maxFrames: 4 };
    await writeFile(profileFile, JSON.stringify(config));
    await reloadCanvas();
    await b.click('button[aria-label="显示全部"]');
    await b.wait(plane + ':not([data-camera-moving])');
    await waitFor(() => b.evaluate(sel => {
      const rect = document.querySelector(sel)?.getBoundingClientRect();
      const item = rect && document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return item?.closest(sel) != null;
    }, heading('sandbox-board')), '沙箱画板标题可点击');
    await waitFor(async () => await count() === 1, '像素预算卸载其余 iframe');
    await select('sandbox-board');
    await ready('sandbox-board', 'sandboxed');
    assert.equal(await count(), 1);
    assert.equal(await b.query(frame('long-board')), false);
    assert.equal(await b.evaluate(() => [...document.querySelectorAll('.board-live-frame')].every(iframe => iframe.checkVisibility())), true);
    assert.equal(new URL((await latest('sandbox-board', 'state')).data.state.url).origin, proxyOrigin);
    await clickContent('sandbox-board', 0.65, 0.65);
    await b.keyEvent(' ');
    await b.wait(plane + '[data-space-pan]');
    const transform = () => b.evaluate(() => document.querySelector('.react-flow__viewport').style.transform);
    const beforePan = await transform();
    const [x, y] = await pixel('sandbox-board', 0.65, 0.65);
    await waitFor(() => b.evaluate((x, y) => document.elementFromPoint(x, y)?.matches('.canvas-plane'), x, y),
      'Space 命中层覆盖 iframe');
    await b.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await b.mouse('mouseMoved', x, y, 'none');
    await b.mouse('mousePressed', x, y, 'left', 1);
    await b.mouse('mouseMoved', x + 20, y + 10, 'left', 1);
    await b.mouse('mouseMoved', x + 40, y + 25, 'left', 1);
    await waitFor(async () => await transform() !== beforePan, 'iframe 焦点下 Space 拖动画布');
    await b.mouse('mouseReleased', x + 40, y + 25);
    await b.keyEvent(' ', 0, 'keyUp');
    await waitFor(async () => !(await b.query(plane + '[data-space-pan]')), 'Space 命中层释放');
    await b.wait(content('nonce-board') + ' img[data-content-state="snapshot"]');
    actual.nonceFailure = true;
    await select('nonce-board');
    const failed = content('nonce-board') + ' [data-content-state="failed"]';
    await b.wait(failed);
    assert.match(await b.text(failed), /加载失败/);
    assert.equal(await b.query(content('nonce-board') + ' [data-content-state="loading"]'), false);
    actual.nonceFailure = 'hold';
    await b.click(failed + ' button');
    await waitFor(async () => !await b.query(failed), '慢加载开始');
    await delay(1700);
    assert.equal(await b.query(failed), false, '1.5 秒后仍显示已有快照');
    await b.wait(content('nonce-board') + ' img[data-content-state="snapshot"]');
    await delay(13_500);
    await b.wait(failed);
    actual.nonceFailure = false;
    await b.click(failed + ' button');
    await ready('nonce-board');
    assert.equal(await b.query(failed), false);
    console.log('实测 超预算且无 poster 的画板使用真实快照，代理页面 503 显示错误并可重试');
    console.log('实测 正常、nonce CSP、沙箱桥、Cookie、WebSocket、导航、真实坐标、预算和 Space 平移通过');
  });
} finally {
  if (app) await app.close();
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  await rm(temporary, { recursive: true, force: true });
}

await runDesignStates(shots, () => {}, ['S4a'], {
  sizes: [[1440, 900]], cameraZoom: 0.8,
  async loadingFixture(b, { board }) {
    await b.wait(board + ' iframe:not([hidden])');
    assert.equal(await b.query(board + ' [data-content-state="failed"]'), false);
    assert.equal(await b.evaluate(() => Boolean(window.miyooLoadingFailed)), false);
    console.log('实测 2.5 秒实时页在 1.5 秒后显示慢加载，再进入就绪');
  },
});

await runDesignStates(shots, () => {}, ['S4a'], {
  sizes: [[1440, 900]], cameraZoom: 0.2,
  async loadingFixture(b, { board }) {
    const image = board + ' img[data-content-state="snapshot"]';
    await b.wait(image);
    assert.equal(await b.query(board + ' [data-content-state="failed"]'), false);
    assert.equal(await b.evaluate(() => Boolean(window.miyooLoadingFailed)), false);
    console.log('实测 冷快照在 1.5 秒后保留骨架，生成后显示真实图片');
    mock.timers.enable({ apis: ['Date'] });
    try {
      mock.timers.tick(61_000);
      const start = performance.now();
      await b.call('Page.reload');
      await b.wait(image);
      assert.ok(performance.now() - start < 2500, '过期快照由旧缓存直接返回，不等待 2.5 秒上游');
      assert.equal(await b.query(board + ' [data-content-state="failed"]'), false);
      console.log('实测 过期快照立即显示旧图，无失败文案');
    } finally {
      mock.timers.reset();
    }
  },
});

await runDesignStates(shots, () => {}, ['S4a'], {
  sizes: [[1440, 900]], cameraZoom: 0.2, posterFixture: true,
});
console.log('实测 快照 HTTP 失败时解码并显示画板 poster');
