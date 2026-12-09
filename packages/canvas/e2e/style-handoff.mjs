import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/server.mjs';
import { waitFor, withBrowser } from './cdp.mjs';

const artifacts = path.join(tmpdir(), 'miyoo-p4b');
const shots = path.join(artifacts, 'shots');
const fixture = new URL('../../../examples/schema-v0/', import.meta.url);
const channel = 'miyoo-bridge/1';
const plane = '.canvas-plane';
const board = id => '[data-board="' + id + '"]';
const iframe = id => board(id) + ' iframe';
const button = label => 'button[aria-label="' + label + '"]';
const dialog = 'dialog[open][aria-label="样式修改单"]';
const selected = '[data-testid="selected-element"]';
const summary = '[data-testid="change-sheet-sidebar"]';
const focus = button('聚焦当前页面');

function html(sandbox) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
    <title>${sandbox ? '沙箱结算' : '确认订单'}</title>
    <style>
      body{margin:0;color:#152e40;background:#f4f7fa;font:16px system-ui}
      header{padding:28px 24px;background:#e2edf6} h1{font-size:24px;margin:6px 0 0}
      main{padding:20px} article{background:white;border:1px solid #d7e1e9;border-radius:16px;padding:18px}
      h2{font-size:17px;margin:0} p{margin:12px 0;color:#4b6173} small{color:#4b6173}
      a{display:inline-block;background:#e3efff;border-radius:4px;padding:10px 16px;text-decoration:none;font-size:16px}
      button{margin-top:18px;background:white;border:1px solid #d7e1e9;border-radius:8px;padding:8px 12px;color:inherit}
      .delivery{margin-top:16px}
    </style>
    <header><small>订单结算</small><h1>${sandbox ? '沙箱结算' : '确认订单'}</h1></header>
    <main>
      <article><h2>配送信息</h2><p>选择配送方式后可查看预计送达时间。</p>
        <a id="checkout-link" href="/next" style="color: #123456 !important">查看配送方式</a>
        <button data-testid="pay" style="padding-left: 12px !important">确认支付</button>
      </article>
      <article class="delivery"><h2>订单明细</h2><p>共 2 件商品 · 实付 ¥168.00</p></article>
    </main>
    <script>
      document.querySelector('a').addEventListener('click', event => {
        event.currentTarget.dataset.clickDispatched = 'true';
      });
    </script></html>`;
}

const upstream = http.createServer((request, response) => {
  const sandbox = request.url.startsWith('/sandbox');
  if (request.url.startsWith('/favicon.ico')) return response.writeHead(204).end();
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (sandbox) response.setHeader('Content-Security-Policy', 'sandbox allow-scripts');
  response.end(html(sandbox));
});

await mkdir(shots, { recursive: true });
const temporary = await mkdtemp(path.join(artifacts, 'e2e-'));
const project = path.join(temporary, 'project');
const profile = path.join(temporary, 'profile');
let app;
try {
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const origin = 'http://127.0.0.1:' + upstream.address().port;
  await cp(fixture, project, { recursive: true });
  await mkdir(path.join(profile, 'src'), { recursive: true });
  const scenes = [
    ['checkout', '确认订单', '/checkout', 'checkout-flow'],
    ['isolation', '沙箱结算', '/sandbox', 'sandbox-flow'],
  ].map(([id, title, route, parent]) => ({
    id, title, parent, source: { kind: 'url', service: 'store-web', path: route },
    code: [{ path: 'src/checkout.jsx', line: 2 }],
  }));
  const canvasPath = path.join(project, 'canvas', 'canvas.json');
  await Promise.all([
    writeFile(path.join(profile, 'src', 'checkout.jsx'), '// CDP 样式验收源码定位\nexport const route = "/checkout";\n'),
    writeFile(path.join(profile, 'profile.json'), JSON.stringify({
      schema: 'miyoo/0', id: 'handoff', services: [{ id: 'store-web', origin }],
    })),
    writeFile(canvasPath, JSON.stringify({
      schema: 'miyoo/0', title: '页面样式评审', defaults: { device: { w: 390, h: 700 } },
      groups: [
        { id: 'checkout-flow', title: '订单结算流程', kind: 'flow' },
        { id: 'sandbox-flow', title: '隔离页面流程', kind: 'flow' },
      ],
      scenes,
    }, null, 2)),
    writeFile(path.join(project, 'canvas', 'layout.json'), JSON.stringify({
      schema: 'miyoo/0', view: { focus: 'checkout' }, nodes: {},
    })),
    writeFile(path.join(project, 'canvas', 'annotations.json'), JSON.stringify({ schema: 'miyoo/0', items: [] })),
  ]);
  app = await start({ project, profile, port: 0 });

  await withBrowser(path.join(temporary, 'chrome'), async b => {
    await b.call('Page.addScriptToEvaluateOnNewDocument', { source: '(' + function () {
      if (window !== window.top) return;
      window.miyooTestReplies = [];
      window.addEventListener('message', event => {
        if (event.data?.channel !== 'miyoo-bridge/1') return;
        const id = [...document.querySelectorAll('.board-live-frame')]
          .find(node => node.contentWindow === event.source)?.closest('[data-board]')?.dataset.board;
        window.miyooTestReplies.push({ id, origin: event.origin, data: event.data });
      });
    } + ')();' });

    const visibleText = (selector, text) => waitFor(async () => (await b.text(selector))?.includes(text), text);
    const shot = name => b.shot(path.join(shots, name + '.png'));
    const ready = (id, state = 'ready') => b.wait(iframe(id) + '[data-miyoo-bridge="' + state + '"]');
    const latest = (id, type) => b.evaluate((id, type) =>
      window.miyooTestReplies.findLast(reply => reply.id === id && reply.data.type === type), id, type);
    const segment = value => 'button[role="radio"][data-value="' + value + '"]';
    const assertTab = name => b.wait(segment(name) + '[aria-checked="true"]');
    const tab = async name => {
      await b.click(segment(name));
      await assertTab(name);
    };
    async function clickNamed(name, scope) {
      const point = await waitFor(() => b.evaluate((name, scope) => {
        const parent = scope ? document.querySelector(scope) : document;
        const node = [...(parent?.querySelectorAll('button,a,[role="button"]') ?? [])].find(node =>
          node.getClientRects().length && (node.getAttribute('aria-label') === name || node.textContent.trim() === name));
        if (!node) return;
        node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const rect = node.getBoundingClientRect();
        return [rect.x + rect.width / 2, rect.y + rect.height / 2];
      }, name, scope), name);
      await b.clickAt(...point);
    }
    const sessions = new Map();
    async function dom(id, fn, ...args) {
      const route = id === 'checkout' ? '/checkout' : '/sandbox';
      const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
      const { frameTree } = await b.call('Page.getFrameTree');
      const frame = frameTree.childFrames?.find(({ frame }) => new URL(frame.url).pathname === route)?.frame;
      let result;
      if (frame) {
        const { executionContextId: contextId } = await b.call('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'miyoo-test' });
        result = await b.call('Runtime.evaluate', { contextId, expression, returnByValue: true });
      } else {
        const { targetInfos } = await b.call('Target.getTargets');
        const target = targetInfos.find(info => info.type === 'iframe' && new URL(info.url).pathname === route);
        assert.ok(target, '找到画板的 CDP 帧：' + id);
        if (!sessions.has(target.targetId)) {
          const { sessionId } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
          sessions.set(target.targetId, sessionId);
        }
        result = await b.call('Runtime.evaluate', { expression, returnByValue: true }, sessions.get(target.targetId));
      }
      assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
      return result.result.value;
    }

    async function command(id, cmd, payload) {
      const bound = await waitFor(() => latest(id, 'state'), '页面桥绑定');
      const requestId = randomUUID();
      await b.evaluate((selector, target, request) => {
        document.querySelector(selector).contentWindow.postMessage(request, target);
      }, iframe(id), bound.origin === 'null' ? '*' : bound.origin, {
        channel, type: 'request', id: requestId, frameId: bound.data.frameId, token: bound.data.token, cmd, payload,
      });
      return waitFor(() => b.evaluate(requestId =>
        window.miyooTestReplies.find(reply => reply.data.id === requestId)?.data, requestId), cmd);
    }

    async function coordinates(id, selector) {
      const [x, y, w, h] = await dom(id, selector => {
        const bounds = document.querySelector(selector).getBoundingClientRect();
        return [bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, innerWidth, innerHeight];
      }, selector);
      return b.evaluate((selector, x, y, w, h) => {
        const bounds = document.querySelector(selector).getBoundingClientRect();
        return [bounds.x + x * bounds.width / w, bounds.y + y * bounds.height / h];
      }, iframe(id), x, y, w, h);
    }

    const highlight = (id, kind) => dom(id, kind => {
      const box = document.querySelector('[data-miyoo-overlay] [data-highlight="' + kind + '"]');
      return box?.style.display === 'block' && box.textContent;
    }, kind);
    async function hoverAt(id, selector) {
      await b.wait(iframe(id) + '[data-interactive="true"]');
      let shift = 0;
      return waitFor(async () => {
        const [x, y] = await coordinates(id, selector);
        const point = [x + (shift++ % 2), y];
        if (await b.evaluate((x, y) => document.elementFromPoint(x, y)?.tagName, ...point) !== 'IFRAME') return;
        await b.mouse('mouseMoved', ...point, 'none');
        return (await latest(id, 'inspect-hover'))?.data.element?.selector === selector && point;
      }, id + ' · 悬停高亮');
    }
    const style = (id, css, selector = '#checkout-link') => dom(id, (css, selector) => {
      const node = document.querySelector(selector);
      return [getComputedStyle(node).getPropertyValue(css), node.style.getPropertyValue(css), node.style.getPropertyPriority(css)];
    }, css, selector);
    const computed = (id, css, value) => waitFor(async () => (await style(id, css))[0] === value, css + ' = ' + value);
    const field = prop => 'input[data-style-property="' + prop + '"]';
    async function edit(prop, value) {
      await b.wait(field(prop));
      await b.point(field(prop));
      await b.fill(field(prop), value);
      await b.key('Enter');
    }

    await b.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await b.call('Page.navigate', { url: app.origin });
    await ready('checkout');
    await b.click(focus);
    await b.focus(plane);
    await b.key('v');
    await b.wait(plane + '[data-mode="edit"]');
    await assertTab('board');
    const titleInput = '.inspector-fields input[aria-label="标题"], .inspector-fields input';
    await b.fill(titleInput, '订单配送');
    await b.key('Enter');
    await waitFor(async () => JSON.parse(await readFile(canvasPath)).scenes[0].title === '订单配送', '默认画板分栏写盘');
    await b.wait(button('撤销属性修改') + ':not([aria-disabled="true"]):not(:disabled)');
    await b.focus(plane);
    await b.key('z', 4);
    await waitFor(async () => JSON.parse(await readFile(canvasPath)).scenes[0].title === '确认订单', '默认画板分栏撤销');
    console.log('实测 默认画板分栏的 P3 属性写盘与撤销通过');

    await tab('element');
    await clickNamed('点选页面元素');
    const point = await hoverAt('checkout', '#checkout-link');
    assert.ok(await highlight('checkout', 'hover'));
    await b.clickAt(...point);
    await visibleText(selected, '#checkout-link');
    const picked = await latest('checkout', 'inspect-select');
    assert.equal(picked.data.element.styles.fontSize.computed, '16px');
    assert.equal(picked.data.element.styles.color.inline, 'rgb(18, 52, 86)');
    assert.equal((await latest('checkout', 'state')).data.state.route, '/checkout');
    assert.ok(await highlight('checkout', 'selected'));
    assert.equal(await dom('checkout', () => document.querySelector('a').hasAttribute('data-click-dispatched')), false);

    await edit('fontSize', '22px');
    await computed('checkout', 'font-size', '22px');
    await edit('color', '#b02443');
    await computed('checkout', 'color', 'rgb(176, 36, 67)');
    await edit('padding', '14px 20px');
    await computed('checkout', 'padding', '14px 20px');
    await b.evaluate(() => document.querySelector('[data-testid="element-editor"]').closest('.inspector-content').scrollTop = 0);
    await shot('element-inspect');

    const rejected = await command('checkout', 'applyStyles', { selector: '#checkout-link', patch: { color: 'url(/blocked)' } });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /样式值或属性无效/);
    assert.equal((await style('checkout', 'color'))[0], 'rgb(176, 36, 67)');

    await clickNamed('还原字号');
    await computed('checkout', 'font-size', '16px');
    assert.deepEqual(await style('checkout', 'font-size'), ['16px', '', '']);
    await b.focus(plane);
    await b.key('z', 4);
    await computed('checkout', 'font-size', '22px');
    await b.key('z', 12);
    await computed('checkout', 'font-size', '16px');
    assert.deepEqual(await style('checkout', 'font-size'), ['16px', '', '']);
    await waitFor(() => b.evaluate(sel => document.querySelector(sel)?.value === '16px', field('fontSize')), '重做已同步到表单');
    await edit('fontSize', '22px');
    await computed('checkout', 'font-size', '22px');
    console.log('实测 点选、计算样式、三项实时覆写、非法 CSS 拒绝与样式撤销重做通过');

    await tab('handoff');
    await visibleText(summary, '3 属性');
    await waitFor(async () => !(await highlight('checkout', 'selected')), '切离元素分栏清除高亮');
    const note = '提高可读性 | 保留配送链接';
    await b.fill('input[placeholder="补充修改意图，将写入修改单…"]', note);
    await clickNamed('定位元素');
    await waitFor(() => highlight('checkout', 'selected'), '修改单定位高亮');
    await shot('handoff-sidebar');
    await clickNamed('查看与导出');
    await b.wait(dialog);
    for (const expected of ['确认订单', '/checkout', '390 × 700', 'src/checkout.jsx:2', '#checkout-link', note, '16px', '22px']) {
      await visibleText(dialog, expected);
    }
    await shot('handoff-dialog-structured');
    await b.click(dialog + ' ' + segment('markdown'));
    const markdown = dialog + ' pre';
    for (const expected of ['/checkout', 'src/checkout\\.jsx:2', '\\#checkout-link', '提高可读性 \\| 保留配送链接', '| 字号 (fontSize) | 16px | 22px |']) {
      await visibleText(markdown, expected);
    }
    await shot('handoff-dialog-markdown');
    await b.click(dialog + ' ' + segment('json'));
    await visibleText(dialog + ' pre', 'miyoo-style-handoff/1');
    const json = JSON.parse(await b.text(dialog + ' pre code'));
    assert.deepEqual(json.summary, { pages: 1, elements: 1, properties: 3 });
    assert.deepEqual(json.pages[0].code, [{ path: 'src/checkout.jsx', line: 2 }]);
    assert.equal(json.pages[0].route, '/checkout');
    assert.equal(json.pages[0].elements[0].selector, '#checkout-link');
    assert.equal(json.pages[0].elements[0].note, note);
    assert.ok(json.pages[0].elements[0].changes.some(({ before, after }) => before === '16px' && after === '22px'));
    const downloads = path.join(temporary, 'downloads');
    await mkdir(downloads);
    await b.call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    await clickNamed('下载文件', dialog);
    const downloaded = await waitFor(() => readFile(path.join(downloads, 'miyoo-style-handoff.json'), 'utf8').catch(() => null), '下载 JSON');
    assert.deepEqual(JSON.parse(downloaded), json);
    await clickNamed('复制当前格式', dialog);
    await visibleText(dialog + ' [data-testid="handoff-copy-status"]', '已复制到剪贴板');
    await b.key('Escape');
    await waitFor(async () => !(await b.query(dialog)), 'Esc 关闭修改单弹窗');
    await b.wait(plane + '[data-mode="edit"]');
    console.log('实测 修改单定位、备注、三种视图、下载、剪贴板与 Esc 弹窗关闭通过');

    const originalToken = (await latest('checkout', 'state')).data.token;
    assert.equal((await command('checkout', 'navigate', { action: 'reload' })).ok, true);
    await waitFor(async () => (await latest('checkout', 'state'))?.data.token !== originalToken, '页面重新握手');
    await tab('element');
    await visibleText('[data-testid="element-editor"]', '页面已刷新');
    await computed('checkout', 'font-size', '16px');
    await clickNamed('重新应用草稿');
    await computed('checkout', 'font-size', '22px');
    await computed('checkout', 'padding', '14px 20px');
    await tab('handoff');
    await clickNamed('清空');
    const alert = 'dialog[open]';
    await visibleText(alert, '清空样式修改单？');
    await clickNamed('确认清空', alert);
    await visibleText('.workspace-inspector', '暂无样式修改');
    assert.deepEqual(await style('checkout', 'font-size'), ['16px', '', '']);
    assert.deepEqual(await style('checkout', 'color'), ['rgb(18, 52, 86)', 'rgb(18, 52, 86)', 'important']);
    assert.deepEqual(await style('checkout', 'padding'), ['10px 16px', '', '']);
    console.log('实测 刷新提示、重新应用和确认清空通过，内联属性优先级完整还原');

    const pickTest = await command('checkout', 'selectElement', { selector: '[data-testid="pay"]' });
    assert.equal(pickTest.result.selector, '[data-testid="pay"]');
    const buttonRect = pickTest.result.rect;
    const byPoint = await command('checkout', 'pickAt', { x: buttonRect.x + 3, y: buttonRect.y + 3 });
    assert.equal(byPoint.result.selector, '[data-testid="pay"]');
    await command('checkout', 'applyStyles', { selector: byPoint.result.selector, patch: { padding: '23px' } });
    await command('checkout', 'applyStyles', { selector: byPoint.result.selector, reset: true });
    assert.deepEqual(await style('checkout', 'padding-left', byPoint.result.selector), ['12px', '12px', 'important']);
    assert.equal((await style('checkout', 'padding-right', byPoint.result.selector))[1], '');
    await command('checkout', 'clearSelection');

    await b.click('[data-scene-order-id="sandbox-flow"] .scene-nav-item');
    await ready('isolation', 'sandboxed');
    await b.click(focus);
    await clickNamed('去选择元素');
    await assertTab('element');
    const sandboxPoint = await hoverAt('isolation', '#checkout-link');
    await b.clickAt(...sandboxPoint);
    await visibleText(selected, '#checkout-link');
    assert.equal((await latest('isolation', 'inspect-select')).origin, 'null');
    await edit('fontSize', '24px');
    await computed('isolation', 'font-size', '24px');
    await b.focus(plane);
    await b.key('Escape');
    await b.wait(plane + '[data-mode="edit"]');
    await waitFor(async () => !(await highlight('isolation', 'selected')), '退出点选后清除高亮');
    await b.key('Escape');
    await b.wait(plane + '[data-mode="preview"]');
    console.log('实测 沙箱点选、实时样式和 Esc 逐层退出通过');

    await b.call('Emulation.setDeviceMetricsOverride', { width: 460, height: 800, deviceScaleFactor: 1, mobile: false });
    await waitFor(async () => !(await b.query('.workspace-inspector')), '进入窄屏抽屉布局');
    await b.focus(plane);
    await b.key('v');
    await b.wait(plane + '[data-mode="edit"]');
    await waitFor(() => b.evaluate(selector => {
      const element = document.querySelector(selector);
      const rect = element?.getBoundingClientRect();
      return rect && rect.right < innerWidth &&
        document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.closest('button') === element;
    }, segment('handoff')), '检查器抽屉就位');
    await tab('handoff');
    await clickNamed('查看与导出');
    await b.wait(dialog);
    await visibleText(dialog, '沙箱结算');
    assert.ok(await b.evaluate(selector => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return rect.width < innerWidth && rect.left > 0 && rect.right < innerWidth && rect.height < innerHeight;
    }, dialog));
    console.log('实测 460px 窄屏修改单弹窗位于视口内');
    console.log('实测 4 张视觉截图：' + shots);
  });
} finally {
  await app?.close();
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  await rm(temporary, { recursive: true, force: true });
}
