// 同一画板内两个页面对同一选择器、同一属性各改一次：修改单分页展示、各自归位、撤销只影响所在页面。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { projectIdFor } from '../../server/project-location.mjs';
import { start } from '../../server/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

const fixture = new URL('../../../examples/schema-v0/', import.meta.url);
const plane = '.canvas-plane';
const board = id => '[data-board="' + id + '"]';
const iframe = id => board(id) + ' iframe';
const trigger = '[data-testid="change-sheet-trigger"]';
const summary = '#unified-change-sheet-popover';
const rows = summary + ' [data-change-item-id^="style:"]';

const page = (name, links) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${name}</title>
<style>body{margin:0;font:16px system-ui}h1{font-size:${name === '入口' ? 24 : 18}px;margin:24px}nav a{display:inline-block;margin:0 24px;padding:8px}</style>
<h1 id="title">${name}标题</h1><nav>${links}</nav></html>`;
const upstream = http.createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (request.url.startsWith('/favicon.ico')) return response.writeHead(204).end();
  response.end(request.url.startsWith('/detail')
    ? page('详情', '<a id="back" href="/entry">回到入口</a>')
    : page('入口', '<a id="go" href="/detail">进入详情</a>'));
});

const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-cross-page-'));
const home = path.join(temporary, 'home');
const project = path.join(temporary, 'project');
const profile = path.join(temporary, 'profile');
process.env.MIYOO_HOME = home;
let app;
try {
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const origin = 'http://127.0.0.1:' + upstream.address().port;
  await cp(fixture, project, { recursive: true });
  await mkdir(path.join(profile, 'src'), { recursive: true });
  await Promise.all([
    writeFile(path.join(profile, 'profile.json'), JSON.stringify({
      schema: 'miyoo/0', id: projectIdFor(await realpath(project)), services: [{ id: 'store-web', origin }],
    })),
    writeFile(path.join(project, 'canvas', 'canvas.json'), JSON.stringify({
      schema: 'miyoo/0', title: '跨页面样式草稿', defaults: { device: { w: 390, h: 700 } },
      groups: [{ id: 'shop-flow', title: '购物流程', kind: 'flow' }],
      scenes: [{ id: 'shop', title: '购物', parent: 'shop-flow', source: { kind: 'url', service: 'store-web', path: '/entry' } }],
    }, null, 2)),
    writeFile(path.join(project, 'canvas', 'layout.json'), JSON.stringify({ schema: 'miyoo/0', view: { focus: 'shop' }, nodes: {} })),
    writeFile(path.join(project, 'canvas', 'annotations.json'), JSON.stringify({ schema: 'miyoo/0', items: [] })),
  ]);
  app = await start({ project, profile, port: 0 });
  const changesFile = path.join(project, 'canvas', 'changes.json');
  const styleItems = async () => JSON.parse(await readFile(changesFile, 'utf8').catch(() => '{"items":[]}')).items.filter(item => item.kind === 'style');

  await withBrowser(path.join(temporary, 'chrome'), async b => {
    await b.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1520, height: 1320, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait(iframe('shop') + '[data-miyoo-bridge="ready"]');
    await b.click('button[aria-label="聚焦当前页面"]');
    await delay(200);
    await b.wait(plane + ':not([data-camera-moving])');

    const sessions = new Map();
    async function dom(route, fn, ...args) {
      const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
      const { targetInfos } = await b.call('Target.getTargets');
      const { frameTree } = await b.call('Page.getFrameTree');
      const frame = frameTree.childFrames?.find(({ frame }) => new URL(frame.url).pathname === route)?.frame;
      let result;
      if (frame) {
        const { executionContextId: contextId } = await b.call('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'miyoo-test' });
        result = await b.call('Runtime.evaluate', { contextId, expression, returnByValue: true });
      } else {
        const target = targetInfos.find(info => info.type === 'iframe' && new URL(info.url).pathname === route);
        assert.ok(target, '找到页面帧：' + route);
        if (!sessions.has(target.targetId)) {
          const { sessionId } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
          sessions.set(target.targetId, sessionId);
        }
        result = await b.call('Runtime.evaluate', { expression, returnByValue: true }, sessions.get(target.targetId));
      }
      assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
      return result.result.value;
    }
    const fontSize = route => dom(route, () => getComputedStyle(document.querySelector('#title')).fontSize);
    const computed = (route, value) => waitFor(async () => (await fontSize(route).catch(() => null)) === value, route + ' 字号 ' + value, 6000);
    async function pointOf(route, selector) {
      const [x, y, w, h] = await dom(route, selector => {
        const rect = document.querySelector(selector).getBoundingClientRect();
        return [rect.x + rect.width / 2, rect.y + rect.height / 2, innerWidth, innerHeight];
      }, selector);
      return b.evaluate((selector, x, y, w, h) => {
        const rect = document.querySelector(selector).getBoundingClientRect();
        return [rect.x + x * rect.width / w, rect.y + y * rect.height / h];
      }, iframe('shop'), x, y, w, h);
    }
    const mode = async name => {
      await b.focus(plane);
      await b.key(name === 'edit' ? 'v' : 'z');
      await b.wait(plane + '[data-mode="' + name + '"]');
    };
    async function navigate(route, selector) {
      await mode('preview');
      await b.clickAt(...await pointOf(route, selector));
    }
    async function selectTitle(route) {
      await mode('edit');
      await b.wait(iframe('shop') + '[data-interactive="true"]');
      await waitFor(async () => {
        const point = await pointOf(route, '#title');
        await b.mouse('mouseMoved', ...point, 'none');
        await delay(150);
        await b.clickAt(...point);
        await delay(150);
        return (await b.text('.workspace-inspector .ui-panel-subtitle'))?.includes('#title');
      }, route + ' 选中标题', 8000);
    }
    async function changeTitle(route, value) {
      await selectTitle(route);
      await b.wait('.canvas-inspector-section');
      for (const title of ['位置', '布局', '外观', '排版', '填充', '描边']) {
        const group = '.canvas-inspector-section[aria-label="' + title + '"] .ui-section-header';
        if (await b.query(group + '[aria-expanded="false"]')) await b.click(group);
      }
      const input = await waitFor(() => b.evaluate(name => {
        const node = [...document.querySelectorAll('input')].find(item => item.getClientRects().length &&
          !item.closest('[inert]') && [...item.labels ?? []].some(label => label.textContent.trim() === name));
        return node?.id && '#' + CSS.escape(node.id);
      }, '字号'), '字号输入框');
      await b.point(input);
      await b.fill(input, value);
      await b.key('Enter');
    }
    const openSheet = async () => {
      await mode('preview');
      if (!await b.query(summary)) await b.click(trigger);
      await b.wait(summary);
    };

    await computed('/entry', '24px');
    await changeTitle('/entry', '30');
    await computed('/entry', '30px');
    await navigate('/entry', '#go');
    await computed('/detail', '18px');
    await changeTitle('/detail', '26');
    await computed('/detail', '26px');

    // 两页的同选择器同属性是两条草稿，各自带完整路由，修改单分页展示。
    await openSheet();
    await waitFor(async () => (await styleItems()).length === 2, '两条草稿落盘', 8000);
    const persisted = await styleItems();
    assert.deepEqual(persisted.map(item => [item.route, item.selector, item.prop, item.before, item.after]),
      [['/entry', '#title', 'fontSize', '24px', '30px'], ['/detail', '#title', 'fontSize', '18px', '26px']]);
    assert.equal(new Set(persisted.map(item => item.id)).size, 2);
    await waitFor(async () => (await b.evaluate(sel => document.querySelectorAll(sel).length, rows)) === 2, '修改单两行');
    const sceneRoutes = await b.evaluate(sel => [...document.querySelectorAll(sel)].map(node => node.getAttribute('data-scene-route')),
      summary + ' [data-testid="change-sheet-scene-header"]');
    assert.ok(sceneRoutes.includes('/entry') && sceneRoutes.includes('/detail'), '修改单分别标出两个页面路由');
    // 当前在详情页：定位入口页的条目提示先打开对应页面，定位详情页的条目不提示。
    const rowOf = route => summary + ' [data-change-item-id="' + persisted.find(item => item.route === route).id.replace(/"/g, '\\"') + '"]';
    await b.click(rowOf('/entry') + ' .comment-entry-body-button');
    await waitFor(async () => (await b.text(rowOf('/entry')))?.includes('请先打开修改对应的页面'), '入口页条目提示先打开对应页面');
    await b.click(rowOf('/detail') + ' .comment-entry-body-button');
    await delay(300);
    assert.ok(!(await b.text(rowOf('/detail')))?.includes('请先打开修改对应的页面'));
    console.log('实测 同画板两页同选择器同属性：两条草稿各带路由落盘，修改单分页展示');

    // 撤销只还原所在页面，另一页草稿和落盘记录保留。
    const status = label => '[data-slot="status-right"] button[aria-label="' + label + '"]:not([aria-disabled="true"]):not(:disabled)';
    await selectTitle('/detail');
    await b.wait(status('撤销样式修改'));
    await b.click(status('撤销样式修改'));
    await computed('/detail', '18px');
    await waitFor(async () => (await styleItems()).length === 1, '撤销后只剩入口页草稿', 8000);
    assert.deepEqual((await styleItems()).map(item => [item.route, item.after]), [['/entry', '30px']]);
    await b.wait(status('重做样式修改'));
    await b.click(status('重做样式修改'));
    await computed('/detail', '26px');
    await waitFor(async () => (await styleItems()).length === 2, '重做后详情页草稿回到修改单', 8000);
    console.log('实测 撤销与重做只影响所在页面，修改单与落盘同步');

    // 切回入口页，草稿重放到新文档。
    await navigate('/detail', '#back');
    await computed('/entry', '30px');
    console.log('实测 回到入口页后草稿按路由重放');

    // 清空未发送样式：两页草稿一并移除，修改单入口消失。
    await openSheet();
    await b.click(summary + ' button[aria-label="清空未发送样式"], ' + summary + ' .change-sheet-footer button');
    await b.wait('dialog[open]');
    await waitFor(() => b.evaluate(() => {
      const btn = [...document.querySelectorAll('dialog[open] button')].find(node => node.textContent.trim() === '确认清空');
      if (!btn || !btn.getClientRects().length) return false;
      btn.click();
      return true;
    }), '点击确认清空');
    await waitFor(async () => (await styleItems()).length === 0, '清空后落盘无样式草稿', 8000);
    await computed('/entry', '24px');
    console.log('实测 清空未发送样式后页面还原、修改单无草稿');
  });
  console.log('实测 跨页面样式草稿专项通过');
} finally {
  await app?.close();
  upstream.close();
  await removeTempDir(temporary);
}
