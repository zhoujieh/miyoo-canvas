import { projectIdFor } from '../../server/src/project-location.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/src/server.mjs';
import { waitFor, withBrowser } from './cdp.mjs';

const fixture = new URL('../../server/test/fixtures/schema-v0/', import.meta.url);
const page = await readFile(new URL('./fixtures/inspect-bridge.html', import.meta.url));
const upstream = http.createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end(request.url === '/component' ? '<!doctype html><button id="child">同源子页按钮</button>' : page);
});
const artifacts = path.join(tmpdir(), 'miyoo-p4e');
const shots = path.join(artifacts, 'shots');
await mkdir(shots, { recursive: true });
const temp = await mkdtemp(path.join(artifacts, 'e2e-'));
const project = path.join(temp, 'project');
const profile = path.join(temp, 'profile');
const files = path.join(project, 'canvas');
const channel = 'miyoo-bridge/1';
const board = '[data-board="inspect"]';
const iframe = board + ' .board-live-frame';
const plane = '.canvas-plane';
const pin = id => '[data-annotation-pin-id="' + id + '"]';
const row = id => '[data-annotation-id="' + id + '"] .comment-entry-body-button';
const old = { id: 'legacy', scene: 'inspect', point: { x: 0.12, y: 0.8 }, scrollY: 0, device: { w: 390, h: 650 },
  text: '旧坐标标注', author: '验收', createdAt: '2026-12-09T12:00:00.000Z', status: 'open' };
const annotations = async () => JSON.parse(await readFile(path.join(files, 'annotations.json'), 'utf8')).items;
let app;

try {
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  await Promise.all([cp(fixture, project, { recursive: true }), mkdir(profile)]);
  await Promise.all([
    writeFile(path.join(profile, 'profile.json'), JSON.stringify({
      schema: 'miyoo/0', id: projectIdFor(await realpath(project)), services: [{ id: 'inspect-web', origin: 'http://127.0.0.1:' + upstream.address().port }],
    })),
    writeFile(path.join(files, 'canvas.json'), JSON.stringify({
      schema: 'miyoo/0', defaults: { device: { w: 390, h: 650 } },
      groups: [{ id: 'inspect-flow', title: '页面桥验收', kind: 'flow' }],
      scenes: [{ id: 'inspect', title: '页面桥验收', parent: 'inspect-flow', source: { kind: 'url', service: 'inspect-web', path: '/inspect' } }],
    })),
    writeFile(path.join(files, 'layout.json'), JSON.stringify({
      schema: 'miyoo/0', view: { focus: 'inspect' }, nodes: { inspect: { x: 0, y: 0 } },
    })),
    writeFile(path.join(files, 'annotations.json'), JSON.stringify({ schema: 'miyoo/0', items: [old] })),
  ]);
  app = await start({ project, profile, port: 0 });
  await withBrowser(path.join(temp, 'chrome'), async b => {
    await b.call('Page.addScriptToEvaluateOnNewDocument', { source: '(' + function () {
      if (window !== window.top) return;
      window.miyooInspectMessages = [];
      window.addEventListener('message', event => {
        if (event.data?.channel === 'miyoo-bridge/1') window.miyooInspectMessages.push({ origin: event.origin, ...event.data });
      });
    } + ')();' });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait(iframe + '[data-miyoo-bridge="ready"]');
    const { targetInfos } = await b.call('Target.getTargets');
    const target = targetInfos.find(info => info.type === 'iframe' && new URL(info.url).pathname === '/inspect');
    assert.ok(target);
    const { sessionId } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });

    async function dom(fn, ...args) {
      const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
      const result = await b.call('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
      assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
      return result.result.value;
    }

    const latest = (type, key) => b.evaluate((type, key) =>
      window.miyooInspectMessages.findLast(message => message.type === type && (!key || message.key === key)), type, key);
    async function post(cmd, payload, token) {
      const state = await latest('state');
      const id = randomUUID();
      await b.evaluate((frame, origin, message) => document.querySelector(frame).contentWindow.postMessage(message, origin),
        iframe, state.origin, { channel, frameId: state.frameId, token: token ?? state.token, type: 'request', id, cmd, payload });
      return id;
    }
    async function command(cmd, payload) {
      const id = await post(cmd, payload);
      return waitFor(() => b.evaluate(id => window.miyooInspectMessages.find(message => message.id === id), id), cmd);
    }
    async function screen(selector, child = false, [fx, fy] = [.5, .5]) {
      await b.wait(plane + ':not([data-camera-moving])');
      const [x,y,w,h] = await dom((selector, child, fx, fy) => {
        const frame = child && document.querySelector('#component');
        const { left, top, width, height } = (frame ? frame.contentDocument : document).querySelector(selector).getBoundingClientRect();
        const bounds = frame && frame.getBoundingClientRect();
        return [left + (selector === '#card' ? 7 : width * fx) + (bounds ? bounds.left + frame.clientLeft : 0),
          top + height * fy + (bounds ? bounds.top + frame.clientTop : 0), innerWidth, innerHeight];
      }, selector, child, fx, fy);
      return b.evaluate((iframe,x,y,w,h) => {
        const rect = document.querySelector(iframe).getBoundingClientRect();
        return [rect.left + x * rect.width / w, rect.top + y * rect.height / h];
      }, iframe,x,y,w,h);
    }
    async function mode(name) {
      await b.wait(plane + '[data-mode="' + name + '"]');
      await waitFor(() => dom(name => document.documentElement.dataset.miyooCanvasTool === name, name), name);
    }
    async function key(key, expected, next, modifier) {
      const count = () => b.evaluate(expected => window.miyooInspectMessages.filter(message =>
        message.type === 'shortcut' && message.key === expected).length, expected);
      const previous = await count();
      await b.key(key, modifier);
      const message = await waitFor(async () => await count() > previous && await latest('shortcut', expected), '快捷键 ' + expected);
      assert.equal(message.key, expected);
      if (next) await mode(next);
    }
    async function clickFrame(selector, child = false) {
      const coords = await waitFor(async () => {
        for (const fractions of [[.5, .5], [.25, .5], [.75, .5]]) {
          const point = await screen(selector, child, fractions);
          if (await b.evaluate(([x, y], frame) => document.elementFromPoint(x, y)?.matches(frame), point, iframe)) return point;
        }
        return false;
      }, selector + ' 位于可点击画板内');
      await b.clickAt(...coords);
    }
    async function select(selector, expected, child) {
      await clickFrame(selector, child);
      const message = await waitFor(async () => {
        const event = await latest('inspect-select');
        return event?.element?.selector.endsWith(expected) && event.element;
      }, expected);
      return message;
    }
    const measure = () => dom(() => {
      const shadow = document.querySelector('[data-miyoo-overlay]').shadowRoot;
      return { size: shadow.querySelector('.measure-label.size')?.textContent,
        gap: shadow.querySelector('.measure-label.gap')?.textContent,
        padding: shadow.querySelectorAll('[fill="url(#measure-padding)"]').length,
        stripes: Boolean(shadow.querySelector('#measure-gap path') && shadow.querySelector('#measure-padding path')),
        gapWidth: Number(shadow.querySelector('[fill="url(#measure-gap)"]')?.getAttribute('width')),
        border: shadow.querySelector('[fill="#9533ec"]')?.getAttribute('fill') };
    });
    const shot = name => b.shot(path.join(shots, name + '.png'));
    const hover = async selector => {
      let shift = 0;
      await waitFor(async () => {
        const [x,y] = await screen(selector);
        await b.mouse('mouseMoved', x + shift++ % 2, y, 'none');
        return dom(selector => {
          const style = getComputedStyle(document.querySelector(selector));
          return style.outlineWidth === '1px' && style.outlineStyle === 'dashed' && style.outlineColor === 'rgb(149, 51, 236)';
        }, selector);
      }, '紫色虚线 ' + selector);
    };

    await b.click('button[aria-label="聚焦当前页面"]');
    await mode('preview');
    await dom(() => document.body.focus());
    // #49 实测：默认 V 常态下 Cmd 悬停拾取、Cmd+Click 进入属性编辑并拦截 <a> 跳转、Cmd+滚轮缩放收起高亮、裸 Z 不切换
    await dom(() => {
      const link = document.createElement('a');
      link.id = 'cmd-link';
      link.href = '/component';
      link.target = '_blank';
      link.textContent = '外链';
      link.addEventListener('click', () => { window.linkClicked = (window.linkClicked ?? 0) + 1; });
      document.querySelector('#card').append(link);
    });
    const meta = process.platform === 'darwin' ? 4 : 2;
    const metaKey = process.platform === 'darwin' ? 'Meta' : 'Control';
    const metaCode = process.platform === 'darwin' ? 'MetaLeft' : 'ControlLeft';
    const metaVk = process.platform === 'darwin' ? 91 : 17;
    const sendMeta = type => b.call('Input.dispatchKeyEvent', { type, key: metaKey, code: metaCode, windowsVirtualKeyCode: metaVk, modifiers: type === 'keyUp' ? 0 : meta });
    const [lx, ly] = await screen('#cmd-link');
    await sendMeta('rawKeyDown');
    await waitFor(() => dom(() => document.documentElement.getAttribute('data-miyoo-canvas-pick') === 'true'), 'Cmd 悬停开启拾取');
    await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: lx, y: ly, button: 'none', buttons: 0, modifiers: meta });
    await waitFor(() => dom(() => {
      const style = getComputedStyle(document.querySelector('#cmd-link'));
      return style.outlineWidth === '1px' && style.outlineStyle === 'dashed' && style.outlineColor === 'rgb(149, 51, 236)';
    }), 'Cmd 悬停高亮链接元素');
    await sendMeta('keyUp');
    await waitFor(() => dom(() => !document.documentElement.hasAttribute('data-miyoo-canvas-pick') &&
      getComputedStyle(document.querySelector('#cmd-link')).outlineStyle === 'none'), '松开 Cmd 收起悬停高亮');

    // Cmd + 滚轮缩放：悬停立刻收起且缩放生效、内部不滚动
    const widthBeforeCmdWheel = await b.evaluate(sel => document.querySelector(sel).getBoundingClientRect().width, iframe);
    const [sx, sy] = await screen('#scrolled');
    await sendMeta('rawKeyDown');
    await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx, y: sy, button: 'none', buttons: 0, modifiers: meta });
    await waitFor(() => dom(() => {
      const style = getComputedStyle(document.querySelector('#scrolled'));
      return style.outlineStyle === 'dashed';
    }), 'Cmd 悬停高亮滚动区');
    await b.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: sx, y: sy, deltaX: 0, deltaY: -120, modifiers: meta });
    await waitFor(() => dom(() => getComputedStyle(document.querySelector('#scrolled')).outlineStyle === 'none'), 'Cmd+滚轮开始立即收起悬停高亮');
    await sendMeta('keyUp');
    await waitFor(async () => Math.abs(await b.evaluate(sel => document.querySelector(sel).getBoundingClientRect().width, iframe) - widthBeforeCmdWheel) > 2, '画板内 Cmd+滚轮缩放画布');
    assert.equal(await dom(() => document.querySelector('#scroll').scrollTop), 0, 'Cmd+滚轮不滚动内部容器');
    await b.focus(plane);
    await b.key('0', 4);
    await waitFor(async () => Math.abs(await b.evaluate(sel => document.querySelector(sel).getBoundingClientRect().width, iframe) - widthBeforeCmdWheel) < 2, '恢复 100% 缩放');

    // Cmd + Click 点击 <a> 拦截新页跳转并切入 edit 模式选中该元素
    await dom(() => document.body.focus());
    const targetsBefore = (await b.call('Target.getTargets')).targetInfos.length;
    const [cxLink, cyLink] = await screen('#cmd-link');
    await sendMeta('rawKeyDown');
    await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cxLink, y: cyLink, button: 'none', buttons: 0, modifiers: meta });
    await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: cxLink, y: cyLink, button: 'left', buttons: 1, clickCount: 1, modifiers: meta });
    await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cxLink, y: cyLink, button: 'left', buttons: 0, clickCount: 1, modifiers: meta });
    await sendMeta('keyUp');
    await mode('edit');
    await waitFor(async () => (await latest('inspect-select'))?.element?.selector.endsWith('#cmd-link'), 'Cmd+Click 选中链接元素');
    assert.equal(await dom(() => window.linkClicked ?? 0), 0, 'Cmd+Click 拦截 <a> 点击处理器');
    assert.equal((await b.call('Target.getTargets')).targetInfos.length, targetsBefore, 'Cmd+Click 不打开新标签页');
    await dom(() => document.querySelector('#cmd-link')?.remove());

    await b.focus(plane);
    await b.key('z');
    await new Promise(resolve => setTimeout(resolve, 60));
    await mode('edit');
    await b.click('button[aria-label="预览 / 抓手"]');
    await mode('preview');
    assert.equal(await b.query('.canvas-controls button[aria-label="预览 / 抓手"]'), true, '右侧工具栏应渲染抓手按钮');
    assert.equal(await b.query('.canvas-controls button[aria-pressed="true"]'), false, '默认常态下右侧工具栏所有按钮均不选中');
    // 画板 iframe 聚焦时按住空格：立刻激活抓手并高亮抓手按钮、屏蔽画板内部点击、拖动平移画布、松开立即退出并取消高亮
    await dom(() => document.body.focus());
    const [pxStart, pyStart] = await screen('#card');
    const transformBefore = await b.evaluate(() => document.querySelector('.react-flow__viewport')?.style.transform);
    await b.keyEvent(' ');
    await b.wait(plane + '[data-space-pan]');
    await b.wait('button[aria-label="预览 / 抓手"][aria-pressed="true"]');
    await b.mouse('mouseMoved', pxStart, pyStart, 'none');
    await b.mouse('mousePressed', pxStart, pyStart, 'left', 1);
    await b.mouse('mouseMoved', pxStart + 40, pyStart + 20, 'left', 1);
    await waitFor(async () => (await b.evaluate(() => document.querySelector('.react-flow__viewport')?.style.transform)) !== transformBefore, '画板内按住空格拖动平移画布');
    await b.mouse('mouseReleased', pxStart + 40, pyStart + 20);
    await b.keyEvent(' ', 0, 'keyUp');
    await waitFor(async () => !await b.query(plane + '[data-space-pan]'), '松开空格恢复常态');
    await b.wait('button[aria-label="预览 / 抓手"][aria-pressed="false"]');
    assert.equal(await dom(() => window.clickCount), 0, '空格抓手期间屏蔽画板点击');
    await b.click('button[aria-label="聚焦当前页面"]');
    await b.click('button[aria-label="属性编辑"]');
    await mode('edit');
    await dom(() => document.body.focus());
    await select('#card', '#card');
    const padding = await measure();
    assert.match(padding.size, /^\d+(\.\d+)? Fill × \d+(\.\d+)? Hug$/);
    assert.equal(padding.padding, 4);
    assert.equal(padding.border, '#9533ec');
    assert.equal(padding.stripes, true);
    await select('#cards', '#cards');
    const gap = await measure();
    assert.equal(gap.gap, '12');
    assert.ok(Math.abs(gap.gapWidth - 12) < 0.01);
    await shot('01-measure-padding-gap');
    await hover('#card');
    await shot('02-hover-dashed');

    assert.equal((await select('#icon', '#control')).tag, 'button');
    assert.equal((await select('#icon', '#control-group')).canSelectParent, true);
    await shot('03-select-parent');
    assert.equal((await command('canvas-select-parent')).result.selector, '#card');
    assert.equal(await dom(() => window.clickCount), 0);
    async function wheel() {
      const [x,y] = await screen('#scroll');
      await b.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaY: 80, deltaX: 0 });
    }
    await wheel();
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(await dom(() => document.querySelector('#scroll').scrollTop), 0);
    const child = await select('#child', '#child"]', true);
    assert.equal(child.tag, 'button');
    assert.ok(child.selector.startsWith('miyoo-frame:'));
    assert.equal((await command('applyStyles', { selector: child.selector, patch: { opacity: '0.6' } })).ok, true);
    assert.equal(await dom(() => document.querySelector('#component').contentDocument.querySelector('#child').style.opacity), '0.6');

    await dom(() => document.body.focus());
    await key('Escape', 'escape');
    await key('.', 'toggle-panels', null, 4);
    await key('0', 'zoom-fit', null, 4);
    await key('c', 'c', 'comment');
    await hover('#card');
    await dom(() => document.querySelector('#input').focus());
    const count = await b.evaluate(() => window.miyooInspectMessages.filter(message => message.type === 'shortcut').length);
    await b.key(' ');
    await b.key('v');
    await b.key('c');
    await b.key('Backspace');
    assert.equal(await dom(() => document.querySelector('#input').value), ' vc'.slice(0, 2));
    assert.equal(await b.query(plane + '[data-space-pan]'), false, '输入框内按空格不触发画布抓手');
    assert.equal(await b.evaluate(() => window.miyooInspectMessages.filter(message => message.type === 'shortcut').length), count);
    await mode('comment');
    await dom(() => document.body.focus());
    await key('v', 'v', 'edit');
    await key('v', 'v', 'preview');
    await key('v', 'v', 'edit');
    await key('v', 'v', 'preview');
    await clickFrame('#icon');
    assert.equal(await dom(() => window.clickCount), 1);
    await wheel();
    await waitFor(() => dom(() => document.querySelector('#scroll').scrollTop > 0), '预览滚轮放行');
    await dom(() => document.querySelector('#scroll').scrollTop = 0);
    console.log('实测 测量、两种工具紫色虚线、点选归并与选父、键盘、输入隔离、同源子页改样式通过', padding.size);

    await dom(() => document.body.focus());
    await b.click('button[aria-label="属性编辑"]');
    await mode('edit');
    await select('#card', '#card');
    await dom(() => document.querySelector('#modal').showModal());
    await waitFor(() => dom(() => document.querySelector('dialog:modal > [data-miyoo-overlay]')?.checkVisibility()), '提升到顶层弹窗');
    await select('#modal-target', '#modal-target');
    await waitFor(async () => /^\d+(\.\d+)?( (Fill|Hug))? × \d+(\.\d+)?( (Fill|Hug))?$/.test((await measure()).size ?? ''), '弹窗内尺寸标签');
    await shot('04-modal-overlay');
    await dom(() => document.querySelector('#modal').close());
    await waitFor(() => dom(() => Boolean(document.querySelector('body > [data-miyoo-overlay]'))), '叠层返回 body');

    assert.equal((await command('applyStyles', { selector: '#card', patch: { opacity: '0.36' } })).ok, true);
    await dom(() => {
      const card = document.querySelector('#card');
      document.querySelector('#destination').append(card);
      card.removeAttribute('style');
    });
    await waitFor(() => dom(() => document.querySelector('#card').style.opacity === '0.36'), 'DOM 变更后重放');
    const invalidToken = await post('applyStyles', { selector: '#card', patch: { opacity: '0.99' } }, '其它帧口令');
    assert.equal((await command('ping')).result, 'pong');
    assert.equal(await b.evaluate(id => window.miyooInspectMessages.some(message => message.id === id), invalidToken), false);
    assert.equal(await dom(() => document.querySelector('#card').style.opacity), '0.36');
    for (const fill of ['url(/test)', 'attr(data-fill)', 'expression(test)']) {
      assert.equal((await command('applyStyles', { selector: '#card', patch: { fill } })).ok, false);
    }
    console.log('实测 模态叠层提升及归位、样式重放、错误帧口令、危险 CSS 拒绝通过');

    const cursor = '[data-testid="comment-pointer-avatar"]';
    const cursorGone = () => waitFor(async () => !await b.query(cursor), '清除头像指针');
    async function movePointer(x, y) {
      let shift = 0;
      await waitFor(async () => {
        const px = x + (shift++ % 2 ? 0.5 : 0);
        await b.mouse('mouseMoved', px, y, 'none');
        return b.evaluate((selector, px, y) => {
          const rects = document.querySelectorAll(selector);
          const rect = rects[0]?.getBoundingClientRect();
          return rects.length === 1 && Math.hypot(rect.left - px, rect.bottom - y) < 2;
        }, cursor, px, y);
      }, '唯一的头像尖角跟随实际命中点');
    }
    async function checkPointer(selector, child = false) {
      for (const fraction of [.35, .65]) {
        const [x, y] = await screen(selector, child, [fraction, .5]);
        await movePointer(x, y);
        assert.equal(await dom((selector, child) => {
          const doc = child ? document.querySelector('#component').contentDocument : document;
          return getComputedStyle(doc.querySelector(selector)).cursor;
        }, selector, child), 'none');
      }
    }
    async function checkPointerLifecycle() {
      const width = () => b.evaluate(sel => document.querySelector(sel).getBoundingClientRect().width, iframe);
      const before = await width();
      await b.focus(plane);
      await b.key('-', 4);
      await waitFor(async () => await width() < before, '缩放实时画板');
      await checkPointer('#cards');
      const position = () => b.evaluate(sel => document.querySelector(sel)?.style.translate, cursor);
      const valid = await position();
      const { frameId, token } = await latest('state');
      // 使用本测试页面的真实消息来源与绑定，只改变坐标；不打印凭据。
      await dom((channel, frameId, token, origin) => {
        for (const point of [{ x: -1, y: 10 }, { x: innerWidth, y: 1 }, { x: 1, y: innerHeight },
          { x: NaN, y: 5 }, { x: 10, y: Infinity }, { x: '15', y: 10 }, {}]) {
          parent.postMessage({ channel, frameId, token, type: 'comment-pointer', point }, origin);
        }
      }, channel, frameId, token, app.origin);
      await command('ping');
      assert.equal(await position(), valid, '无效坐标不改写有效指针');

      await b.keyEvent(' ');
      await b.wait(plane + '[data-space-pan]');
      await cursorGone();
      assert.equal(await b.evaluate(sel => getComputedStyle(document.querySelector(sel), '::after').cursor, plane), 'grab');
      await b.keyEvent(' ', 0, 'keyUp');
      await waitFor(async () => !await b.query(plane + '[data-space-pan]'), '释放平移');
      await waitFor(() => b.evaluate(sel => {
        const frame = document.querySelector(sel);
        if (!frame || document.querySelector('.canvas-plane[data-space-pan]')) return false;
        const rect = frame.getBoundingClientRect();
        return getComputedStyle(frame).pointerEvents !== 'none' &&
          document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === frame;
      }, iframe), '画板恢复指针命中');
      await checkPointer('#cards');

      await dom(() => document.body.focus());
      await b.focus(plane);
      await cursorGone();
      assert.notEqual(await dom(() => getComputedStyle(document.body).cursor), 'none');
      await checkPointer('#cards');
      const [x, y] = await screen('#cards');
      await b.call('Emulation.setTouchEmulationEnabled', { enabled: true });
      try {
        await b.call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await b.call('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + 12, y }] });
        await cursorGone();
        await b.call('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
      } finally {
        await b.call('Emulation.setTouchEmulationEnabled', { enabled: false });
      }
      await checkPointer('#cards');
      await b.mouse('mouseMoved', 1, 1, 'none');
      await cursorGone();
      await b.focus(plane);
      await b.key('=', 4);
      await waitFor(async () => Math.abs(await width() - before) < 1, '恢复原缩放');
      console.log('实测 评论指针缩放、无效消息、空格、失焦、触摸和离开');
    }
    async function note(selector, content, child) {
      await checkPointer(selector, child);
      await clickFrame(selector, child);
      const composer = '.canvas-inline-composer textarea';
      await b.wait(composer);
      if (selector === '#scrolled') {
        await cursorGone();
        await b.wait('[data-testid="inline-draft-pin"]');
        await checkPointer('#cards');
        assert.ok(await b.evaluate(sel => document.activeElement.matches(sel), composer), '草稿打开后移动仍保留输入焦点');
      }
      await b.fill(composer, content);
      await b.key('Enter');
      const saved = await waitFor(async () => (await annotations()).find(item => item.text === content), content);
      await waitFor(async () => !await b.query(composer), '提交后关闭新建标注');
      await b.focus(plane);
      await b.key('Escape');
      await mode('comment');
      return saved;
    }
    await b.focus(plane);
    await b.key('c');
    await mode('comment');
    const restore = 'button[aria-label="显示侧栏和画布辅助内容"]';
    if (await b.query(restore)) await b.click(restore);
    await checkPointerLifecycle();
    if (!await b.query('#unified-change-sheet-popover')) await b.click('[data-testid="change-sheet-trigger"]');
    await dom(() => document.querySelector('#scroll').scrollTop = 12);
    const scrolled = await note('#scrolled', '滚动容器内标注');
    assert.equal(scrolled['x-anchor'].target.css, '#scrolled');
    await b.wait(pin(scrolled.id));
    const before = await b.point(pin(scrolled.id));
    await dom(() => document.querySelector('#scroll').scrollTop = 34);
    await waitFor(async () => {
      const moved = await b.point(pin(scrolled.id));
      return Math.abs(moved[1] - before[1]) > 8;
    }, '容器滚动后锚点跟随元素');
    const clickRow = async id => {
      const sel = row(id);
      await b.evaluate(s => document.querySelector(s)?.scrollIntoView({ block: 'center', inline: 'nearest' }), sel);
      await waitFor(async () => {
        const a = await b.point(sel);
        await new Promise(r => setTimeout(r, 80));
        const p = await b.point(sel);
        return a && p && Math.abs(a[1] - p[1]) < 1;
      }, '列表项位置稳定');
      await b.click(sel);
    };
    await clickRow(scrolled.id);
    await waitFor(() => dom(() => document.querySelector('#scroll').scrollTop === 12), '恢复容器滚动位置');
    await b.wait('.ui-annotation-presence:not([inert]) .canvas-inline-card');
    await b.click('button[aria-label="收起讨论"]');
    await waitFor(async () => !await b.query('.canvas-inline-card'), '标注详情退场完成');
    await b.wait(pin(old.id));
    const settleLegacyPin = () => waitFor(() => b.evaluate(selector => {
      const pin = document.querySelector(selector);
      return pin && !pin.closest('[inert]') && !document.querySelector('[data-camera-moving]') &&
        !pin.getAnimations().length && !pin.parentElement.getAnimations().length;
    }, pin(old.id)), '旧标注钉位置稳定');
    await settleLegacyPin();
    const legacy = await b.point(pin(old.id));
    await b.focus(plane);
    await b.key('v');
    await mode('preview');
    await waitFor(async () => !await b.query(cursor), '退出评论移除指针');
    assert.notEqual(await dom(() => getComputedStyle(document.querySelector('#open')).cursor), 'none');
    await clickFrame('#open');
    await waitFor(() => dom(() => document.querySelector('#modal').matches(':modal')), '可信点击打开弹窗');
    await waitFor(async () => !await b.query(pin(scrolled.id)), '遮挡后隐藏钉子');
    await settleLegacyPin();
    assert.deepEqual(await b.point(pin(old.id)), legacy);
    const modalPoint = await dom(() => {
      document.querySelector('#modal-scroll').scrollTop = 16;
      const { x, y, width, height } = document.querySelector('#modal-target').getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    });
    await waitFor(async () => {
      const reply = await command('captureAnchor', modalPoint);
      return reply.result?.trail[0]?.target.css === '#open';
    }, '桥接已采集可信弹窗入口');
    await b.focus(plane);
    await b.key('c');
    await mode('comment');
    if (!await b.query('#unified-change-sheet-popover')) await b.click('[data-testid="change-sheet-trigger"]');
    const inside = await note('#modal-target', '弹窗内标注');
    assert.equal(inside['x-anchor'].overlay.css, '#modal');
    assert.equal(inside['x-anchor'].trail[0].target.css, '#open');
    await dom(() => {
      document.querySelector('#modal').close();
      document.querySelector('#modal-scroll').scrollTop = 0;
    });
    await clickRow(inside.id);
    await waitFor(() => dom(() => document.querySelector('#modal').matches(':modal') &&
      document.querySelector('#modal-scroll').scrollTop === 16), '列表定位自动打开弹窗并恢复容器滚动');
    await b.wait(pin(inside.id));
    await b.wait('.ui-annotation-presence:not([inert]) .canvas-inline-card');
    await b.click('button[aria-label="收起讨论"]');
    await waitFor(async () => !await b.query('.canvas-inline-card'), '弹窗标注详情退场完成');
    const previousFrame = await latest('state');
    await post('navigate', { action: 'reload' });
    await waitFor(async () => (await latest('state'))?.token !== previousFrame.token, '弹窗标注页重新加载');
    await mode('comment');
    assert.equal(await dom(() => document.querySelector('#modal').open), false);
    await clickRow(inside.id);
    await waitFor(() => dom(() => document.querySelector('#modal').matches(':modal') &&
      document.querySelector('#modal-scroll').scrollTop === 16), '重载后列表恢复弹窗和滚动位置');
    await b.wait(pin(inside.id));
    await b.wait('.ui-annotation-presence:not([inert]) .canvas-inline-card');
    await b.click('button[aria-label="收起讨论"]');
    await waitFor(async () => !await b.query('.canvas-inline-card'), '弹窗标注详情退场完成');
    await dom(() => document.querySelector('#modal').close());
    const nested = await note('#child', '同源子页内标注', true);
    assert.equal(nested['x-anchor'].target.css, '#child');
    assert.deepEqual(nested['x-anchor'].frames, [{ selector: '#component', route: '/component' }]);
    await b.wait(pin(nested.id));
    assert.deepEqual((await annotations()).find(item => item.id === old.id), old);
    console.log('实测 x-anchor 写盘、容器滚动跟随与恢复、遮挡隐藏、重载前后列表自动打开弹窗、同源子页标注、旧标注仍按坐标通过');

    await b.click('button[aria-label="属性编辑"]');
    await mode('edit');
    await dom(() => {
      const box = document.createElement('div');
      box.id = 'layout-size-probe';
      box.innerHTML = `
        <style>
          #layout-size-probe .probe-fixed { width: 280px; height: 39px; }
          #layout-size-probe .probe-btn { display: inline-block; padding: 6px 12px; }
          #layout-size-probe .probe-flex { display: flex; width: 200px; height: 60px; }
          #layout-size-probe .probe-grow { flex-grow: 1; align-self: stretch; }
          #layout-size-probe .probe-pct-wrap { width: 200px; height: 80px; }
          #layout-size-probe .probe-pct { width: 100%; height: 100%; }
          #layout-size-probe .probe-tiny { position: fixed; width: 8px; height: 8px; }
        </style>
        <p id="probe-block">块级文本</p>
        <button id="probe-btn" class="probe-btn">按钮</button>
        <div class="probe-flex"><div id="probe-grow" class="probe-grow">弹性子项</div></div>
        <div id="probe-fixed" class="probe-fixed">固定尺寸</div>
        <div class="probe-pct-wrap"><div id="probe-pct" class="probe-pct">百分比</div></div>
        <div id="probe-edge-tl" class="probe-tiny" style="left:0;top:0"></div>
        <div id="probe-edge-tr" class="probe-tiny" style="right:0;top:0"></div>
        <div id="probe-edge-bl" class="probe-tiny" style="left:0;bottom:0"></div>
        <div id="probe-edge-br" class="probe-tiny" style="right:0;bottom:0"></div>
      `;
      document.body.append(box);
    });
    for (const [id, pattern] of [
      ['#probe-block', /^\d+(\.\d+)? Fill × \d+(\.\d+)? Hug$/],
      ['#probe-btn', /^\d+(\.\d+)? Hug × \d+(\.\d+)? Hug$/],
      ['#probe-grow', /^\d+(\.\d+)? Fill × 60 Fill$/],
      ['#probe-fixed', /^280 × 39$/],
      ['#probe-pct', /^200 Fill × 80 Fill$/],
    ]) {
      await command('selectElement', { selector: id });
      const label = (await measure()).size;
      assert.match(label ?? '', pattern, id + ' 布局标签');
    }
    for (const id of ['#probe-edge-tl', '#probe-edge-tr', '#probe-edge-bl', '#probe-edge-br']) {
      await command('selectElement', { selector: id });
      const box = await dom(() => {
        const node = document.querySelector('[data-miyoo-overlay]')?.shadowRoot?.querySelector('.measure-label.size');
        const r = node?.getBoundingClientRect();
        return r && { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: innerWidth, h: innerHeight };
      });
      assert.ok(box && box.left >= -0.5 && box.right <= box.w + 0.5 && box.top >= -0.5 && box.bottom <= box.h + 0.5,
        id + ' 四边小元素标签完整可见: ' + JSON.stringify(box));
    }
    await dom(() => {
      const sheet = document.styleSheets[0];
      Object.defineProperty(sheet, 'cssRules', { configurable: true, get() { throw new DOMException('', 'SecurityError'); } });
    });
    await command('selectElement', { selector: '#probe-block' });
    assert.match((await measure()).size ?? '', /^\d+(\.\d+)? × \d+(\.\d+)?$/, '不可读样式表回退数字');
    console.log('实测 布局宽高(Fill/Hug/数字)、不可读样式表回退与四边小元素完整可见通过');
    console.log('实测 四张截图 ' + shots);
  });
} finally {
  if (app) await app.close();
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  await rm(temp, { recursive: true, force: true });
}
