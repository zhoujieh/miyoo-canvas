import { projectIdFor } from '../../server/project-location.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/server.mjs';
import { waitFor, withBrowser } from './cdp.mjs';

const artifacts = path.join(tmpdir(), 'miyoo-p4c1');
const shots = path.join(artifacts, 'shots');
const visualShots = path.join(tmpdir(), 'miyoo-p4d', 'shots');
const fixture = new URL('../../../examples/schema-v0/', import.meta.url);
const channel = 'miyoo-bridge/1';
const plane = '.canvas-plane';
const board = id => '[data-board="' + id + '"]';
const iframe = id => board(id) + ' iframe';
const button = label => 'button[aria-label="' + label + '"]';
const trigger = '[data-testid="change-sheet-trigger"]';
const selected = '[data-testid="selected-element"]';
const summary = '#unified-change-sheet-popover';
const focus = button('聚焦当前页面');

function html(sandbox) {
  return `<!doctype html><html lang="zh-CN" style="--radius-card: 16px"><meta charset="utf-8">
    <title>${sandbox ? '沙箱结算' : '确认订单'}</title>
    <style>
      :root{--brand-primary:#b02443;--space-4:16px;--opacity-muted:0.5;--paint-resource:url(/blocked-paint)}
      @media (min-width: 200px) { a { --brand-primary:#b02443; --text-subtle:var(--brand-primary) } }
      body{margin:0;color:#152e40;background:#f4f7fa;font:16px system-ui}
      header{padding:28px 24px;background:#e2edf6} h1{font-size:24px;margin:6px 0 0}
      main{padding:20px} article{background:white;border:1px solid #d7e1e9;border-radius:16px;padding:18px}
      h2{font-size:17px;margin:0} p{margin:12px 0;color:#4b6173} small{color:#4b6173}
      a{display:inline-block;background:#e3efff;border-radius:4px;padding:10px 16px;text-decoration:none;font-size:16px;line-height:20px;letter-spacing:0;position:relative;left:0;top:0}
      button{margin-top:18px;background:white;border:1px solid #d7e1e9;border-radius:8px;padding:8px 12px;color:inherit}
      .delivery{margin-top:16px}
    </style>
    <header><small>订单结算</small><h1>${sandbox ? '沙箱结算' : '确认订单'}</h1></header>
    <main>
      <article><h2>配送信息</h2><p>选择配送方式后可查看预计送达时间。</p>
        <a id="checkout-link" href="/next" style="color: #123456 !important; --space-local: 24px">查看配送方式</a>
        <button data-testid="pay" style="padding-left: 12px !important">确认支付</button>
      </article>
      <article class="delivery" style="--padding-compact: 6px; padding:var(--padding-compact); padding-left:12px!important"><h2>订单明细</h2><p>共 2 件商品 · 实付 ¥168.00</p></article>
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

await Promise.all([mkdir(shots, { recursive: true }), mkdir(visualShots, { recursive: true })]);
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
      schema: 'miyoo/0', id: projectIdFor(await realpath(project)), devices: { 'studio-tablet': { w: 720, h: 960, kind: 'tablet' } }, services: [{ id: 'store-web', origin }],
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
    await b.call('Log.enable');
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
    const panelTitle = ".workspace-inspector .inspector-title-label";
    async function openInspector() {
      if (!await b.query(plane + '[data-mode="edit"]')) await b.click(button('编辑元素'));
      await b.wait('#canvas-inspector:not([inert])');
    }
    async function openWebTab() {
      await b.click(button('新建标签页'));
      const point = await waitFor(() => b.evaluate(() => {
        const option = [...document.querySelectorAll('[popover]:popover-open [role="menuitem"]')]
          .find(node => node.textContent.trim() === '网页');
        if (!option) return;
        const { x, y, width, height } = option.getBoundingClientRect();
        return [x + width / 2, y + height / 2];
      }), '网页菜单项');
      await b.clickAt(...point);
      await waitFor(() => b.evaluate(() => document.querySelector('.workspace-tab-content:not([hidden]) input[aria-label="网页地址"]') &&
        document.activeElement.matches('.workspace-tab [role="tab"][aria-selected="true"]')), '网页标签完成切换和聚焦');
    }
    const preview = async () => {
      await b.focus(plane);
      await b.key("z");
      await b.wait(plane + '[data-mode="preview"]');
      if (!await b.query(summary)) await b.click(trigger);
      await visibleText(summary, '待办');
    };
    const assertPressed = label => b.evaluate(selector => {
      const button = document.querySelector(selector);
      const style = getComputedStyle(button);
      const probe = document.createElement("span");
      probe.style.cssText = "color:white;background:#18181b";
      button.append(probe);
      const expected = getComputedStyle(probe);
      const result = button.getAttribute("aria-pressed") === "true" &&
        style.color === expected.color && style.backgroundColor === expected.backgroundColor;
      probe.remove();
      return result;
    }, button(label));
    async function clickNamed(name, scope) {
      const point = await waitFor(async () => {
        const target = await b.evaluate((name, scope) => {
          const parent = scope ? document.querySelector(scope) : document;
          const node = [...(parent?.querySelectorAll('button,a,[role="button"],[role="menuitem"]') ?? [])].find(node =>
            node.getClientRects().length && (node.getAttribute('aria-label') === name || node.textContent.trim() === name));
          if (!node || node.matches(':disabled, [aria-disabled="true"]')) return;
          node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          const rect = node.getBoundingClientRect();
          const point = [rect.x + rect.width / 2, rect.y + rect.height / 2];
          const hit = document.elementFromPoint(...point);
          return { point, ready: node.contains(hit), hoverField: node.closest('.canvas-inspector-field')?.contains(hit) };
        }, name, scope);
        if (target?.ready) return target.point;
        if (target?.hoverField) await b.mouse('mouseMoved', ...target.point, 'none');
      }, name);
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
      if (kind === 'hover') {
        const element = document.querySelector('[data-miyoo-canvas-hover]');
        return element &&
          getComputedStyle(element).outlineWidth === '1px' &&
          getComputedStyle(element).outlineStyle === 'dashed' &&
          getComputedStyle(element).outlineColor === 'rgb(149, 51, 236)';
      }
      return document.querySelector('[data-miyoo-overlay]')?.shadowRoot.querySelector('.measure-label.size')?.textContent;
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
    const computed = (id, css, value, selector) => waitFor(async () => (await style(id, css, selector))[0] === value, css + ' = ' + value);
    const labeledInput = name => waitFor(() => b.evaluate(name => {
      const active = document.querySelector('dialog:modal') ?? document;
      const input = [...active.querySelectorAll('input')].find(node => node.getClientRects().length &&
        !node.closest('[inert], dialog:not([open]), [popover]:not(:popover-open)') && [...node.labels ?? []].some(label => label.textContent.trim() === name));
      return input?.id && '#' + CSS.escape(input.id);
    }, name), name);

    async function fillAndEnter(selector, label, value) {
      const text = String(value);
      await b.point(selector);
      await waitFor(async () => {
        await b.focus(selector);
        const ready = await b.evaluate(sel => {
          const field = document.querySelector(sel);
          if (!field || field.disabled || document.activeElement !== field) return false;
          field.select();
          return field.selectionStart === 0 && field.selectionEnd === field.value.length;
        }, selector);
        if (!ready) return false;
        await b.insert(text);
        return b.evaluate((sel, expected) => document.querySelector(sel)?.value === expected, selector, text);
      }, label + ' = ' + text);
      await b.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      await b.key('Enter');
    }

    async function editNumber(label, value) {
      await fillAndEnter(await labeledInput(label), label, value);
    }

    async function chooseOption(name) {
      const point = await waitFor(() => b.evaluate(name => {
        const node = [...document.querySelectorAll('[role="option"]')].find(item =>
          item.getClientRects().length && item.textContent.trim() === name);
        if (!node) return;
        node.scrollIntoView({ block: 'nearest' });
        const box = node.getBoundingClientRect();
        return [box.x + box.width / 2, box.y + box.height / 2];
      }, name), name);
      await b.clickAt(...point);
    }

    const field = prop => 'input[data-style-property="' + prop + '"]';
    async function edit(prop, value) {
      await b.wait(field(prop));
      await fillAndEnter(field(prop), prop, value);
    }

    await b.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1520, height: 1320, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await ready('checkout');
    await b.click(focus);
    await b.wait(plane + ':not([data-camera-moving])');
    assert.equal(await b.query(trigger + '[data-count="0"][data-single-icon="true"]'), true, '零项时合体胶囊常驻并显示正圆占位');
    assert.equal(await b.query(trigger + ' .change-sheet-trigger-count'), false, '零项时不显示修改数量');
    assert.equal(await b.query(button('属性 / 修改单') + ', ' + button('查看评审')), false);
    assert.equal(await b.query(".inspector-title [role=combobox]"), false);
    assert.equal(await b.query('[data-testid="change-sheet-sidebar"]'), false);
    assert.deepEqual(await b.evaluate(() => {
      const capsule = document.querySelector('.canvas-controls .ui-tool-capsule');
      const groups = [...capsule.querySelectorAll(':scope > [role="group"]')];
      return {
        gaps: groups.slice(1).map((group, index) => group.getBoundingClientRect().top - groups[index].getBoundingClientRect().bottom),
        dividers: capsule.querySelectorAll('hr, [role="separator"]').length,
      };
    }), { gaps: [8], dividers: 0 });
    await b.shot(path.join(visualShots, "01-preview-handoff.png"));
    await b.focus(plane);
    await b.key('v');
    await b.wait(plane + '[data-mode="edit"]');
    await visibleText(panelTitle, '确认订单');
    // 沿用修改单回归的固定检查器布局，跟随定位由 S11 单独验证。
    await clickNamed('固定到右侧');
    await b.wait('#canvas-inspector.desktop-panel--right:not([inert])');
    await b.wait('.ui-board-properties [aria-label="设备"] [role="combobox"]');
    const titleInput = '.inspector-fields input[aria-label="标题"]';
    await b.fill(titleInput, '订单配送');
    await b.key('Enter');
    await waitFor(async () => JSON.parse(await readFile(canvasPath)).scenes[0].title === '订单配送', '画板属性面板写盘');
    await b.wait(button('撤销属性修改') + ':not([aria-disabled="true"]):not(:disabled)');
    await b.focus(plane);
    await waitFor(() => b.evaluate(s => document.activeElement === document.querySelector(s), plane), '画布聚焦');
    await b.key('z', 4);
    await waitFor(async () => JSON.parse(await readFile(canvasPath)).scenes[0].title === '确认订单', '画板属性面板撤销');
    console.log('实测 画板属性面板的 P3 属性写盘与撤销通过');

    assert.equal(await b.query(button("点选页面元素")), false);
    assert.equal(await b.query('[aria-label="检查器分栏"]'), false);
    const point = await hoverAt('checkout', '#checkout-link');
    await waitFor(() => highlight('checkout', 'hover'), '悬停高亮');
    await b.clickAt(...point);
    await b.wait(selected);
    await visibleText(panelTitle, '查看配送方式');
    assert.equal(await b.query('[aria-label="字段筛选"]'), false);
    await visibleText('.workspace-inspector .ui-panel-subtitle', 'a · #checkout-link');
    const picked = await latest('checkout', 'inspect-select');
    assert.equal(picked.data.element.selector, '#checkout-link');
    assert.equal(picked.data.element.styles.fontSize.computed, '16px');
    assert.equal(picked.data.element.styles.color.inline, 'rgb(18, 52, 86)');
    assert.equal((await latest('checkout', 'state')).data.state.route, '/checkout');
    assert.ok(await highlight('checkout', 'selected'));
    assert.equal(await dom('checkout', () => document.querySelector('a').hasAttribute('data-click-dispatched')), false);

    for (const title of ['位置', '布局', '外观', '排版', '填充']) {
      await b.wait('.canvas-inspector-section[aria-label="' + title + '"]');
      const group = '.canvas-inspector-section[aria-label="' + title + '"] .ui-section-header';
      if (await b.query(group + '[aria-expanded="false"]')) await b.click(group);
    }
    assert.equal(await b.query('.canvas-inspector-section[aria-label="描边"]'), false, '无边框非 SVG 元素不显示描边区');
    assert.equal(Object.keys(picked.data.element.styles).length, 22);
    const tokens = new Map(picked.data.element.tokens.map(({ name, value }) => [name, value]));
    assert.equal(tokens.get('--brand-primary'), '#b02443');
    assert.equal(tokens.get('--text-subtle'), '#b02443');
    assert.equal(tokens.get('--space-4'), '16px');
    assert.equal(tokens.get('--radius-card'), '16px');
    assert.equal(tokens.get('--space-local'), '24px');
    await labeledInput('字号');
    await labeledInput('上内边距');
    await labeledInput('右内边距');
    await labeledInput('下内边距');
    await labeledInput('左内边距');
    await labeledInput('圆角');
    await visibleText('[aria-label="排版"]', '400');
    await b.wait(button('左对齐'));
    await b.wait(button('选取文字颜色'));
    const topOfInspector = () => b.evaluate(() => {
      document.querySelector('[data-testid="element-editor"]').closest('.inspector-content').scrollTop = 0;
    });
    await topOfInspector();
    assert.ok(await assertPressed("编辑元素"));
    await shot("figma-inspector");
    await b.shot(path.join(visualShots, "02-edit-style-inspector.png"));


    await b.click(button('选取文字颜色'));
    const colorPlane = '.canvas-inspector-color-plane';
    await b.wait(colorPlane);
    await shot('color-picker');
    const [colorX, colorY] = await b.point(colorPlane);
    await b.mouse('mouseMoved', colorX - 20, colorY - 25, 'none');
    await b.mouse('mousePressed', colorX - 20, colorY - 25, 'left', 1);
    await waitFor(async () => (await style('checkout', 'color'))[0] !== 'rgb(18, 52, 86)', '拖动中的实时颜色');
    const initialDrag = (await style('checkout', 'color'))[0];
    await b.mouse('mouseMoved', colorX, colorY, 'left', 1);
    await b.mouse('mouseMoved', colorX + 28, colorY + 30, 'left', 1);
    await b.mouse('mouseReleased', colorX + 28, colorY + 30);
    await waitFor(async () => (await style('checkout', 'color'))[0] !== initialDrag, '拖动后的颜色');
    await b.focus(colorPlane);
    await b.key('z', 4);
    await computed('checkout', 'color', 'rgb(18, 52, 86)');
    await waitFor(async () => !(await b.query(colorPlane)), '色盘撤销关闭');
    assert.deepEqual(await style('checkout', 'color'), ['rgb(18, 52, 86)', 'rgb(18, 52, 86)', 'important']);

    const fontSize = await labeledInput('字号');
    assert.equal(await b.evaluate(() => document.querySelectorAll(
      '[data-testid="element-editor"] button:is([aria-label^="Increment "], [aria-label^="Decrement "]), [data-testid="element-editor"] [class*="stepper" i], [data-testid="element-editor"] input[type="number"]'
    ).length), 0);
    await b.focus(fontSize);
    await b.key('ArrowUp');
    await computed('checkout', 'font-size', '17px');
    await b.key('ArrowUp', 8);
    await computed('checkout', 'font-size', '27px');
    await b.click(button('选择字号预设'));
    await chooseOption('20');
    await computed('checkout', 'font-size', '20px');
    await editNumber('字号', '22');
    await computed('checkout', 'font-size', '22px');
    await editNumber('不透明度', '65');
    await computed('checkout', 'opacity', '0.65');
    assert.deepEqual(await b.evaluate(() => ({
      dots: document.querySelectorAll('.canvas-inspector-field[data-changed]').length,
      inlineResets: document.querySelectorAll('.canvas-inspector-field button[aria-label^="还原"]').length,
      panelUndo: document.querySelectorAll('.canvas-style-inspector button[aria-label^="撤销"], .canvas-style-inspector button[aria-label^="重做"]').length,
    })), { dots: 0, inlineResets: 0, panelUndo: 0 });
    await clickNamed('撤销样式修改', '[data-slot="status-right"]');
    await computed('checkout', 'opacity', '1');
    const toggleState = await b.evaluate(() => {
      const pad = document.querySelector('button[aria-label="分别设置内边距"]');
      const rad = document.querySelector('button[aria-label="分别设置圆角"]');
      const pRect = pad?.getBoundingClientRect();
      const rRect = rad?.getBoundingClientRect();
      return {
        padPressed: pad?.getAttribute('aria-pressed'),
        radPressed: rad?.getAttribute('aria-pressed'),
        sameCol: Boolean(pRect && rRect && Math.abs(pRect.left - rRect.left) <= 1 && Math.abs(pRect.right - rRect.right) <= 1),
        padBg: pad && getComputedStyle(pad).backgroundColor,
        radBg: rad && getComputedStyle(rad).backgroundColor,
      };
    });
    assert.equal(toggleState.padPressed, 'true', '四值不同的内边距应默认展开');
    assert.equal(toggleState.radPressed, 'false', '四值相同的圆角应默认折叠');
    assert.equal(toggleState.sameCol, true, '内边距与圆角切换按钮须位于同一操作列');
    assert.notEqual(toggleState.padBg, toggleState.radBg, '展开态按钮须显示选中填充');

    const search = 'input[aria-label="搜索 Token"]';
    async function openTokenPicker(label) {
      const selector = button(label);
      await waitFor(() => b.evaluate((selector, search) => {
        if (document.querySelector(search)) return false;
        const node = document.querySelector(selector);
        if (!node || node.matches(':disabled, [aria-disabled="true"]')) return false;
        node.scrollIntoView({ block: 'center', inline: 'nearest' });
        node.focus({ preventScroll: true });
        return document.activeElement === node;
      }, selector, search), label + ' 入口可聚焦');
      await b.key('Enter');
      await b.wait(search);
    }

    // 圆角：首行不透明度 | 统一圆角 | 分别设置圆角；展开不移位；四角映射；混合态再统一；单角修改及撤销
    const appearanceGeometry = () => b.evaluate(() => {
      const box = selector => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      };
      const inputBox = label => {
        const input = [...document.querySelectorAll('input')].find(node =>
          node.getClientRects().length &&
          [...(node.labels ?? [])].some(lbl => lbl.textContent.trim() === label));
        const field = input?.closest('.ui-panel-field-cell, .canvas-inspector-field');
        if (!field) return null;
        const r = field.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, value: input.value, placeholder: input.placeholder };
      };
      const tokenBox = label => {
        const btn = document.querySelector(`button[aria-label^="为${label}选择 Token"]`);
        const field = btn?.closest('.ui-panel-field-cell, .canvas-inspector-field');
        if (!field) return null;
        const r = field.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, token: btn.textContent.trim() };
      };
      return {
        opacity: inputBox('不透明度') ?? tokenBox('不透明度'),
        radius: inputBox('圆角'),
        toggle: box('button[aria-label="分别设置圆角"]'),
        tl: inputBox('左上圆角'),
        tr: inputBox('右上圆角'),
        bl: inputBox('左下圆角'),
        br: inputBox('右下圆角'),
        pressed: document.querySelector('button[aria-label="分别设置圆角"]')?.getAttribute('aria-pressed'),
      };
    });

    await b.evaluate(() => {
      document.querySelector('[aria-label="外观"]')?.scrollIntoView({ block: 'center', inline: 'nearest' });
    });
    await b.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const collapsedGeom = await appearanceGeometry();
    assert.ok(collapsedGeom.opacity && collapsedGeom.radius && collapsedGeom.toggle);
    assert.ok(Math.abs(collapsedGeom.opacity.top - collapsedGeom.radius.top) <= 1, '不透明度与统一圆角须在同一首行');
    assert.ok(Math.abs(collapsedGeom.radius.top - collapsedGeom.toggle.top) <= 3, '分别设置按钮须与首行同排');
    assert.ok(collapsedGeom.opacity.right < collapsedGeom.radius.left && collapsedGeom.radius.right < collapsedGeom.toggle.left,
      '首行排列须为 左列不透明度 -> 右列统一圆角 -> 最右操作列分别设置');
    await b.shot(path.join(shots, 'radius-collapsed.png'));

    await b.click(button('分别设置圆角'));
    await waitFor(() => b.evaluate(() => document.querySelector('button[aria-label="分别设置圆角"]')?.getAttribute('aria-pressed') === 'true'), '圆角展开');
    await computed('checkout', 'border-radius', '4px');
    assert.equal((await style('checkout', 'border-radius'))[1], '', '仅展开圆角不得写入内联样式');

    const expandedGeom = await appearanceGeometry();
    for (const key of ['opacity', 'radius', 'toggle']) {
      for (const edge of ['left', 'top', 'width', 'height']) {
        assert.ok(Math.abs(expandedGeom[key][edge] - collapsedGeom[key][edge]) <= 1,
          `展开后首行 ${key}.${edge} 发生偏移：${collapsedGeom[key][edge]} -> ${expandedGeom[key][edge]}`);
      }
    }
    assert.ok(expandedGeom.tl && expandedGeom.tr && expandedGeom.bl && expandedGeom.br, '展开后须显示四角输入框');
    assert.ok(Math.abs(expandedGeom.tl.top - expandedGeom.tr.top) <= 1 && expandedGeom.tl.top > expandedGeom.radius.bottom,
      '左上与右上须位于首行下方第一排');
    assert.ok(Math.abs(expandedGeom.bl.top - expandedGeom.br.top) <= 1 && expandedGeom.bl.top > expandedGeom.tl.bottom,
      '左下与右下须位于第二排');
    assert.ok(Math.abs(expandedGeom.tl.left - expandedGeom.opacity.left) <= 1 && Math.abs(expandedGeom.bl.left - expandedGeom.opacity.left) <= 1,
      '左上与左下须对齐左列');
    assert.ok(Math.abs(expandedGeom.tr.left - expandedGeom.radius.left) <= 1 && Math.abs(expandedGeom.br.left - expandedGeom.radius.left) <= 1,
      '右上与右下须对齐右列');
    await b.shot(path.join(shots, 'radius-expanded.png'));

    // 四角映射（尤其左下与右下，CSS 顺序为 TL TR BR BL）
    await editNumber('左下圆角', '18');
    await computed('checkout', 'border-bottom-left-radius', '18px');
    await computed('checkout', 'border-bottom-right-radius', '4px');
    await computed('checkout', 'border-radius', '4px 4px 4px 18px');
    assert.equal((await style('checkout', 'border-radius'))[1], '4px 4px 4px 18px');

    await editNumber('右下圆角', '22');
    await computed('checkout', 'border-bottom-right-radius', '22px');
    await computed('checkout', 'border-radius', '4px 4px 22px 18px');
    assert.equal((await style('checkout', 'border-radius'))[1], '4px 4px 22px 18px');

    await editNumber('左上圆角', '10');
    await editNumber('右上圆角', '14');
    await computed('checkout', 'border-radius', '10px 14px 22px 18px');
    assert.equal((await style('checkout', 'border-radius'))[1], '10px 14px 22px 18px');

    const mixedGeom = await appearanceGeometry();
    assert.equal(mixedGeom.pressed, 'true', '编辑单角时不自动收起');
    assert.equal(mixedGeom.radius.value, '', '混合态统一圆角框不应填入单值');
    assert.equal(mixedGeom.radius.placeholder, '—', '混合态统一圆角框须显示 — 占位');

    // 收起与再展开不写入样式，保持混合态
    await b.click(button('分别设置圆角'));
    await waitFor(() => b.evaluate(() => document.querySelector('button[aria-label="分别设置圆角"]')?.getAttribute('aria-pressed') === 'false'), '圆角收起');
    await computed('checkout', 'border-radius', '10px 14px 22px 18px');
    assert.equal((await style('checkout', 'border-radius'))[1], '10px 14px 22px 18px');
    assert.equal((await appearanceGeometry()).radius.placeholder, '—', '收起后混合态仍保留 — 占位');
    await b.click(button('分别设置圆角'));
    await waitFor(() => b.evaluate(() => document.querySelector('button[aria-label="分别设置圆角"]')?.getAttribute('aria-pressed') === 'true'), '圆角再次展开');
    await computed('checkout', 'border-radius', '10px 14px 22px 18px');
    assert.equal((await style('checkout', 'border-radius'))[1], '10px 14px 22px 18px');

    // 混合态通过统一框再统一，且编辑时不自动收起
    await editNumber('圆角', '12');
    await computed('checkout', 'border-radius', '12px');
    assert.equal((await style('checkout', 'border-radius'))[1], '12px');
    await waitFor(async () => (await appearanceGeometry()).tl?.value === '12', '混合态再统一已同步四角输入框');
    const reunifiedGeom = await appearanceGeometry();
    assert.equal(reunifiedGeom.pressed, 'true', '混合态统一输入时不自动收起');
    assert.equal(reunifiedGeom.radius.value, '12');
    assert.equal(reunifiedGeom.tl.value, '12');
    assert.equal(reunifiedGeom.tr.value, '12');
    assert.equal(reunifiedGeom.bl.value, '12');
    assert.equal(reunifiedGeom.br.value, '12');

    // 撤销与重做：从统一 12px 撤回 10px 14px 22px 18px，再撤回初始 4px
    await clickNamed('撤销样式修改', '[data-slot="status-right"]');
    await computed('checkout', 'border-radius', '10px 14px 22px 18px');
    assert.equal((await style('checkout', 'border-radius'))[1], '10px 14px 22px 18px');
    await clickNamed('重做样式修改', '[data-slot="status-right"]');
    await computed('checkout', 'border-radius', '12px');
    assert.equal((await style('checkout', 'border-radius'))[1], '12px');
    for (let step = 0; step < 5; step++) {
      await clickNamed('撤销样式修改', '[data-slot="status-right"]');
    }
    await computed('checkout', 'border-radius', '4px');
    assert.equal((await style('checkout', 'border-radius'))[1], '');
    if (await b.query('button[aria-label="分别设置圆角"][aria-pressed="true"]')) {
      await b.click(button('分别设置圆角'));
      await waitFor(() => b.evaluate(() => document.querySelector('button[aria-label="分别设置圆角"]')?.getAttribute('aria-pressed') === 'false'), '圆角收起恢复');
    }

    // 不透明度 Token 同排折叠/展开几何：不换行、不挤占圆角列
    await openTokenPicker('为外观选择 Token');
    await b.fill(search, 'opacity-muted');
    await visibleText('.canvas-token-options', '0.5');
    await b.key('Enter');
    await computed('checkout', 'opacity', '0.5');
    assert.equal((await style('checkout', 'opacity'))[1], 'var(--opacity-muted)');
    await b.evaluate(() => {
      document.querySelector('[aria-label="外观"]')?.scrollIntoView({ block: 'center', inline: 'nearest' });
    });
    await b.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const tokenCollapsed = await appearanceGeometry();
    assert.equal(tokenCollapsed.opacity?.token, '--opacity-muted');
    assert.ok(tokenCollapsed.radius && tokenCollapsed.toggle);
    assert.ok(Math.abs(tokenCollapsed.opacity.top - tokenCollapsed.radius.top) <= 1, 'Token 折叠态：不透明度与统一圆角须同排');
    assert.ok(Math.abs(tokenCollapsed.radius.top - tokenCollapsed.toggle.top) <= 3, 'Token 折叠态：分别设置按钮须同排');
    assert.ok(Math.abs(tokenCollapsed.opacity.height - tokenCollapsed.radius.height) <= 1, 'Token 折叠态：不透明度与统一圆角须等高');
    assert.ok(tokenCollapsed.opacity.right < tokenCollapsed.radius.left && tokenCollapsed.radius.right < tokenCollapsed.toggle.left,
      'Token 折叠态：左列不透明度 Token -> 右列统一圆角 -> 操作列');
    assert.ok(Math.abs(tokenCollapsed.opacity.width - tokenCollapsed.radius.width) <= 2 && tokenCollapsed.radius.width > 40,
      'Token 折叠态：不透明度 Token 只占左列单列宽，不得挤占圆角列');

    await b.click(button('分别设置圆角'));
    await waitFor(() => b.evaluate(() => document.querySelector('button[aria-label="分别设置圆角"]')?.getAttribute('aria-pressed') === 'true'), 'Token 态圆角展开');
    const tokenExpanded = await appearanceGeometry();
    for (const key of ['opacity', 'radius', 'toggle']) {
      for (const edge of ['left', 'top', 'width', 'height']) {
        assert.ok(Math.abs(tokenExpanded[key][edge] - tokenCollapsed[key][edge]) <= 1,
          `Token 展开后首行 ${key}.${edge} 发生偏移：${tokenCollapsed[key][edge]} -> ${tokenExpanded[key][edge]}`);
      }
    }
    assert.ok(tokenExpanded.tl && tokenExpanded.tr && tokenExpanded.bl && tokenExpanded.br);
    assert.ok(Math.abs(tokenExpanded.tl.left - tokenExpanded.opacity.left) <= 1 && Math.abs(tokenExpanded.bl.left - tokenExpanded.opacity.left) <= 1);
    assert.ok(Math.abs(tokenExpanded.tr.left - tokenExpanded.radius.left) <= 1 && Math.abs(tokenExpanded.br.left - tokenExpanded.radius.left) <= 1);
    await b.click(button('分别设置圆角'));
    await waitFor(() => b.evaluate(() => document.querySelector('button[aria-label="分别设置圆角"]')?.getAttribute('aria-pressed') === 'false'), 'Token 态圆角收起');
    await clickNamed('撤销样式修改', '[data-slot="status-right"]');
    await computed('checkout', 'opacity', '1');

    // 小数精度保留：改左下 18 时其余未编辑角保持 4.25px / 8.25px / 12.25px
    await b.click(button('分别设置圆角'));
    await waitFor(() => b.evaluate(() => document.querySelector('button[aria-label="分别设置圆角"]')?.getAttribute('aria-pressed') === 'true'), '小数验证前展开圆角');
    await editNumber('左上圆角', '4.25');
    await editNumber('右上圆角', '8.25');
    await editNumber('右下圆角', '12.25');
    await editNumber('左下圆角', '16.25');
    await waitFor(async () => (await style('checkout', 'border-radius'))[1] === '4.25px 8.25px 12.25px 16.25px', '四角小数初值');
    await editNumber('左下圆角', '18');
    await waitFor(async () => (await style('checkout', 'border-radius'))[1] === '4.25px 8.25px 12.25px 18px', '改单角保留其余小数精度');
    while ((await style('checkout', 'border-radius'))[1] !== '') {
      await clickNamed('撤销样式修改', '[data-slot="status-right"]');
    }
    await computed('checkout', 'border-radius', '4px');
    assert.equal((await style('checkout', 'border-radius'))[1], '');
    if (await b.query('button[aria-label="分别设置圆角"][aria-pressed="true"]')) {
      await b.click(button('分别设置圆角'));
      await waitFor(() => b.evaluate(() => document.querySelector('button[aria-label="分别设置圆角"]')?.getAttribute('aria-pressed') === 'false'), '小数验证后收起圆角');
    }

    // 内边距：四值不同直接展开，逐边编辑后一次撤销还原
    await editNumber('上内边距', '14');
    await computed('checkout', 'padding', '14px 16px 10px');
    await editNumber('右内边距', '20');
    await computed('checkout', 'padding', '14px 20px 10px 16px');
    await editNumber('下内边距', '14');
    await computed('checkout', 'padding', '14px 20px 14px 16px');
    await editNumber('左内边距', '20');
    await computed('checkout', 'padding', '14px 20px');
    await b.focus(plane);
    await editNumber('左内边距', '24');
    await computed('checkout', 'padding', '14px 20px 14px 24px');
    await clickNamed('撤销样式修改', '[data-slot="status-right"]');
    await computed('checkout', 'padding', '14px 20px');
    await edit('color', 'rgb(160, 35, 70)');
    await computed('checkout', 'color', 'rgb(160, 35, 70)');
    await edit('color', '#b02346');
    await computed('checkout', 'color', 'rgb(176, 35, 70)');
    await b.focus(plane);
    await waitFor(() => b.evaluate(s => document.activeElement === document.querySelector(s), plane), '画布聚焦');
    await b.key('z', 4);
    await computed('checkout', 'color', 'rgb(18, 52, 86)');
    await waitFor(() => b.evaluate(selector => document.querySelector(selector).value === '#123456', field('color')),
      '撤销后颜色框显示十六进制');

    await openTokenPicker('为布局选择 Token');
    await b.click('[popover]:popover-open button[role="combobox"]');
    await chooseOption('内边距');
    await b.fill(search, 'space-4');
    await visibleText('.canvas-token-options', '16px');
    await b.key('Enter');
    await computed('checkout', 'padding', '16px');
    await b.focus(plane);
    await waitFor(() => b.evaluate(s => document.activeElement === document.querySelector(s), plane), '画布聚焦');
    await b.key('z', 4);
    await computed('checkout', 'padding', '14px 20px');

    await openTokenPicker('为填充选择 Token');
    await b.fill(search, 'brand');
    await visibleText('.canvas-token-options', '状态与品牌');
    const openToken = '[popover]:popover-open .canvas-token-picker--sidebar';
    await b.wait(openToken);
    assert.ok(await b.evaluate(selector => {
      const popup = document.querySelector(selector).getBoundingClientRect();
      const sidebar = document.querySelector('.workspace-inspector').getBoundingClientRect();
      return popup.right <= sidebar.left && popup.left > 0 && popup.top >= 0 && popup.bottom <= innerHeight;
    }, openToken), 'Token 浮层放在检查器左侧且不裁切');
    await shot('token-picker');
    await b.key('ArrowDown');
    await b.key('ArrowUp');
    await b.key('Enter');
    await computed('checkout', 'color', 'rgb(176, 36, 67)');
    assert.deepEqual(await style('checkout', 'color'), ['rgb(176, 36, 67)', 'var(--brand-primary)', 'important']);
    await openTokenPicker('为文字颜色选择 Token · --brand-primary');
    await b.wait('.canvas-token-options [aria-selected="true"]');
    await b.key('Escape');
    await waitFor(async () => !(await b.query(openToken)), 'Esc 关闭 Token 选择器');

    const blank = await b.evaluate(() => {
      const bounds = document.querySelector('.canvas-plane').getBoundingClientRect();
      return [bounds.left + 345, bounds.top + bounds.height / 2];
    });
    await b.clickAt(...blank);
    await waitFor(async () => !(await highlight('checkout', 'selected')) && !(await b.query(selected)), '画布空白清除高亮与元素状态');
    await b.clickAt(...await hoverAt('checkout', '#checkout-link'));
    await b.wait(selected);
    await visibleText(panelTitle, '查看配送方式');
    await visibleText('.workspace-inspector .ui-panel-subtitle', 'a · #checkout-link');
    console.log('实测 六组双列检查器、HSV 拖动一次撤销、字号步进、透明度、内边距、Token 键盘绑定和空白清除通过');

    const rejected = await command('checkout', 'applyStyles', { selector: '#checkout-link', patch: { color: 'url(/blocked)' } });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /样式值或属性无效/);
    assert.equal((await style('checkout', 'color'))[0], 'rgb(176, 36, 67)');
    for (const [prop, value] of [
      ['fill', 'var(--paint-resource)'], ['color', 'var(--missing)'], ['color', 'var(--brand-primary, red)'],
      ['width', 'attr(data-width px)'], ['fill', 'image(red)'], ['color', 'red;opacity:0'],
    ]) {
      assert.equal((await command('checkout', 'applyStyles', { selector: '#checkout-link', patch: { [prop]: value } })).ok, false);
    }

    await editNumber('字号', '16');
    await computed('checkout', 'font-size', '16px');
    assert.deepEqual(await style('checkout', 'font-size'), ['16px', '', '']);
    await b.focus(plane);
    await waitFor(() => b.evaluate(s => document.activeElement === document.querySelector(s), plane), '画布聚焦');
    await b.key('z', 4);
    await computed('checkout', 'font-size', '22px');
    await b.key('z', 12);
    await computed('checkout', 'font-size', '16px');
    assert.deepEqual(await style('checkout', 'font-size'), ['16px', '', '']);
    await waitFor(async () => {
      const selector = await labeledInput('字号');
      return b.evaluate(sel => document.querySelector(sel)?.value === '16', selector);
    }, '重做已同步到表单');
    await editNumber('字号', '22');
    await computed('checkout', 'font-size', '22px');
    await clickNamed('撤销样式修改', '[data-slot="status-right"]');
    await computed('checkout', 'font-size', '16px');
    await clickNamed('重做样式修改', '[data-slot="status-right"]');
    await computed('checkout', 'font-size', '22px');
    console.log('实测 点选、计算样式、三项实时覆写、非法 CSS 拒绝与样式撤销重做通过');

    // #6 动态填充与描边：纯文字段落 / 纯容器 / 有背景有边框卡片（移除与四边展开）
    await command('checkout', 'selectElement', { selector: 'article:nth-of-type(1) > p' });
    await b.wait('[data-style-property="color"]');
    assert.equal(await b.query('[data-style-property="backgroundColor"]'), false, '无背景段落不显示背景色');
    assert.equal(await b.query('[data-style-property="fill"]'), false, '非 SVG 段落不显示图形填色');
    assert.equal(await b.query('button[aria-label="移除文字颜色"]'), false, '文字颜色不出移除按钮');
    assert.equal(await b.query('.canvas-inspector-section[aria-label="描边"]'), false, '无边框段落不显示描边区');

    await command('checkout', 'selectElement', { selector: 'main' });
    await b.wait('.canvas-inspector-section[aria-label="布局"]');
    assert.equal(await b.query('.canvas-inspector-section[aria-label="填充"]'), false, '无文字无背景纯容器不显示填充区');
    assert.equal(await b.query('.canvas-inspector-section[aria-label="描边"]'), false, '无边框纯容器不显示描边区');

    await command('checkout', 'selectElement', { selector: 'article:nth-of-type(1)' });
    await b.wait('[data-style-property="backgroundColor"]');
    assert.equal(await b.query('[data-style-property="color"]'), false, '无直接文字的卡片不显示文字颜色');
    assert.equal(await b.query('[data-style-property="fill"]'), false, '非 SVG 卡片不显示图形填色');
    const strokeGroup = '.canvas-inspector-section[aria-label="描边"] .ui-section-header';
    if (await b.query(strokeGroup + '[aria-expanded="false"]')) await b.click(strokeGroup);
    await b.wait('[data-style-property="borderColor"]');
    await visibleText('.canvas-inspector-section[aria-label="描边"]', '内部');

    const bgAlpha = await labeledInput('背景色不透明度');
    await b.focus(bgAlpha);
    await b.fill(bgAlpha, '50');
    await b.key('Enter');
    await computed('checkout', 'background-color', 'rgba(255, 255, 255, 0.5)', 'article:nth-of-type(1)');
    await clickNamed('撤销样式修改', '[data-slot="status-right"]');
    await computed('checkout', 'background-color', 'rgb(255, 255, 255)', 'article:nth-of-type(1)');

    await b.click(button('分别设置边框宽度'));
    await editNumber('上边框宽度', '3');
    await computed('checkout', 'border-top-width', '3px', 'article:nth-of-type(1)');
    await clickNamed('撤销样式修改', '[data-slot="status-right"]');
    await computed('checkout', 'border-top-width', '1px', 'article:nth-of-type(1)');

    await b.click(button('移除背景色'));
    await computed('checkout', 'background-color', 'rgba(0, 0, 0, 0)', 'article:nth-of-type(1)');
    await waitFor(async () => !(await b.query('.canvas-inspector-section[aria-label="填充"]')), '移除背景色后填充区消失');
    await clickNamed('撤销样式修改', '[data-slot="status-right"]');
    await computed('checkout', 'background-color', 'rgb(255, 255, 255)', 'article:nth-of-type(1)');
    await b.wait('[data-style-property="backgroundColor"]');

    await b.click(button('移除边框'));
    await computed('checkout', 'border-top-width', '0px', 'article:nth-of-type(1)');
    await waitFor(async () => !(await b.query('.canvas-inspector-section[aria-label="描边"]')), '移除边框后描边区消失');
    await clickNamed('撤销样式修改', '[data-slot="status-right"]');
    await computed('checkout', 'border-top-width', '1px', 'article:nth-of-type(1)');
    await b.wait('[data-style-property="borderColor"]');

    const viewport = () => b.evaluate(() => document.querySelector('.react-flow__viewport').style.transform);
    const savedCamera = await viewport();
    const webUrl = await b.evaluate(sel => {
      const url = new URL(document.querySelector(sel).src);
      url.searchParams.set('workspace-tab', '1');
      return url.href;
    }, iframe('checkout'));
    await openWebTab();
    const address = 'input[aria-label="网页地址"]';
    await waitFor(async () => !await b.query('.board-live-frame'), '切离画布时暂停实时 iframe 预算');
    await b.fill(address, 'javascript:alert(1)');
    await b.key('Enter');
    await visibleText('.workspace-webpage [role="alert"]', 'http:// 或 https://');
    await b.fill(address, webUrl);
    await b.key('Enter');
    const embedded = '.workspace-webpage iframe[sandbox="allow-scripts allow-forms"]';
    await b.wait(embedded);
    await waitFor(async () => {
      const { targetInfos } = await b.call('Target.getTargets');
      const { frameTree } = await b.call('Page.getFrameTree');
      return targetInfos.some(target => target.type === 'iframe' && target.url === webUrl) ||
        frameTree.childFrames?.some(({ frame }) => frame.url === webUrl && !frame.unreachableUrl);
    }, '已登记来源的网页实际内嵌');
    await visibleText('.workspace-webpage', '如果网站限制内嵌');
    const fallback = '.workspace-webpage a[target="_blank"][rel="noopener noreferrer"]';
    assert.equal(await b.evaluate(sel => document.querySelector(sel).href, fallback), webUrl);
    await shot('p5a-webpage');
    await b.click('#workspace-tab-canvas');
    await b.click('.workspace-tab[data-active="false"] button[aria-label^="关闭 "]');
    await ready('checkout');
    await b.wait(selected);
    await waitFor(() => highlight('checkout', 'selected'), '切回画布恢复元素点选');
    await computed('checkout', 'font-size', '22px');
    assert.equal(await viewport(), savedCamera);
    console.log('实测 网页标签地址校验与已登记来源内嵌、切离画布暂停实时帧、切回恢复相机与元素选中及样式草稿通过');

    await preview();
    await visibleText(trigger, '3 项修改');
    await waitFor(async () => !(await highlight('checkout', 'selected')), '回到预览后清除元素高亮');
    const rows = summary + ' [data-change-item-id^="style:"]';
    await b.click(rows + ' .comment-entry-body-button');
    await waitFor(() => highlight('checkout', 'selected'), '修改单定位高亮');
    assert.equal(await b.evaluate(sel => document.querySelectorAll(sel).length, rows), 3);
    await b.wait(summary + ' [data-testid="change-sheet-scene-header"][data-scene-route="/checkout"]');
    for (const expected of ['确认订单', '查看配送方式', '16px', '22px', 'rgb(176, 36, 67)']) await visibleText(summary, expected);
    const persisted = await waitFor(async () => {
      const { items } = JSON.parse(await readFile(path.join(project, 'canvas', 'changes.json'), 'utf8'));
      return items.length === 3 && items;
    }, '三项修改已持久化');
    assert.deepEqual([...new Set(persisted.map(item => item.sceneId))], ['checkout']);
    assert.deepEqual([...new Set(persisted.map(item => item.selector))], ['#checkout-link']);
    assert.ok(persisted.every(item => item.route === '/checkout' && item.status === 'pending'));
    const colorChange = persisted.find(item => item.prop === 'color');
    assert.equal(colorChange.token, 'var(--brand-primary)');
    assert.equal(colorChange.after, 'rgb(176, 36, 67)');
    assert.equal(await dom('checkout', () => getComputedStyle(document.querySelector('#checkout-link'))
      .getPropertyValue('--brand-primary').trim()), '#b02443');
    assert.ok(persisted.some(item => item.prop === 'fontSize' && item.before === '16px' && item.after === '22px'));
    await b.shot(path.join(visualShots, '04-unified-handoff.png'));
    await b.key('Escape');
    if (await b.query(summary)) await b.key('Escape');
    await waitFor(async () => !(await b.query(summary)), 'Esc 收起修改单');
    await b.click(trigger);
    await visibleText(summary, 'rgb(176, 36, 67)');
    assert.doesNotMatch(await b.text(summary), /复制修改单|查看与导出|下载文件|复制当前格式/);
    assert.equal(await b.query('dialog[open][aria-label="样式修改单"]'), false);
    await b.click(trigger);
    await waitFor(async () => !(await b.query(summary)), '再次点击收起');
    await b.wait(plane + '[data-mode="preview"]');
    assert.equal(await b.query('.workspace-inspector .inspector-title button[role="combobox"]'), false);
    await b.focus(plane);
    await b.key('v');
    await b.wait(plane + '[data-mode="edit"]');
    await visibleText(panelTitle, '确认订单');
    const device = '.workspace-inspector [aria-label="设备"] button[role="combobox"]';
    const savedDevice = async () => JSON.parse(await readFile(canvasPath)).scenes[0].device;
    await b.click(device);
    await visibleText('[popover]:popover-open [role="listbox"]', '项目预设');
    await shot('device-selector-and-handoff');
    await chooseOption('studio-tablet · 720 × 960');
    await waitFor(async () => await savedDevice() === 'studio-tablet', '设备预设写盘');
    await visibleText(device, "studio-tablet");
    await waitFor(() => b.evaluate(selector => {
      const frame = document.querySelector(selector);
      return frame.offsetWidth === 720 && frame.offsetHeight === 960;
    }, iframe("checkout")), "预设画板渲染为 720 × 960");
    await b.click(device);
    await chooseOption('自定义尺寸…');
    await visibleText('dialog[open]', '自定义画板尺寸');
    const widthField = await labeledInput('宽度（px）');
    const heightField = await labeledInput('高度（px）');
    await b.fill(widthField, '4097');
    await b.fill(heightField, '768');
    await waitFor(() => b.evaluate(([width, height]) => document.querySelector(width)?.value === '4097' &&
      document.querySelector(height)?.value === '768', [widthField, heightField]), '自定义尺寸输入完毕');
    await b.key('Enter');
    await visibleText('dialog[open]', '请输入 1 到 4096 的整数。');
    assert.equal(await savedDevice(), 'studio-tablet');
    await b.fill(await labeledInput('宽度（px）'), '512');
    const external = (await readFile(canvasPath, 'utf8')) + '\n';
    await writeFile(canvasPath, external);
    await b.key('Enter');
    await visibleText('.workspace-inspector', '文件已变化。请核对最新内容，再重新开始编辑。');
    assert.equal(await readFile(canvasPath, 'utf8'), external);
    await b.click(device);
    await chooseOption('自定义尺寸…');
    await b.fill(await labeledInput('宽度（px）'), '512');
    await b.fill(await labeledInput('高度（px）'), '768');
    await b.key('Enter');
    await waitFor(async () => (await savedDevice())?.w === 512 && (await savedDevice())?.h === 768, '自定义设备写盘');
    await visibleText('.workspace-inspector', '512 × 768');
    await b.focus(plane);
    await b.key('v');
    await visibleText(panelTitle, '确认订单');
    assert.deepEqual(await b.evaluate(() => ({
      historyMenu: document.querySelectorAll('.workspace-inspector [aria-label="属性修改记录"]').length,
      panelUndo: document.querySelectorAll('.workspace-inspector button[aria-label^="撤销"], .workspace-inspector button[aria-label^="重做"]').length,
    })), { historyMenu: 0, panelUndo: 0 });
    await clickNamed('撤销属性修改', '[data-slot="status-right"]');
    await waitFor(async () => await savedDevice() === 'studio-tablet', '撤销自定义设备');
    await visibleText(device, "studio-tablet");
    await waitFor(() => b.evaluate(selector => {
      const frame = document.querySelector(selector);
      return frame.offsetWidth === 720 && frame.offsetHeight === 960;
    }, iframe("checkout")), "预设画板渲染为 720 × 960");
    await clickNamed('撤销属性修改', '[data-slot="status-right"]');
    await waitFor(async () => (await savedDevice()) === undefined, '撤销设备预设');
    await visibleText('.workspace-inspector', '390 × 700');

    await preview();
    await b.click(button("编辑元素"));
    await b.click(summary + ' .comment-entry-body-button');
    await b.wait(plane + '[data-mode="edit"]');
    await b.wait(selected);
    assert.ok(await highlight("checkout", "selected"));
    await preview();
    assert.doesNotMatch(await b.text(summary), /复制修改单|查看与导出/);
    await b.click(trigger);

    const edge = button('打开场景菜单');
    await b.focus(plane);
    await b.key('.', 4);
    await b.wait(edge + '[aria-expanded="false"]');
    await b.mouse('mouseMoved', ...await b.point(edge), 'none');
    await b.wait('#desktop-scenes:not([inert])');
    await b.key('Escape');
    await b.wait('#desktop-scenes[inert]');
    await b.mouse('mouseMoved', ...blank, 'none');
    await b.mouse('mouseMoved', ...await b.point(edge), 'none');
    await b.wait('#desktop-scenes:not([inert])');
    await b.mouse('mouseMoved', ...blank, 'none');
    await b.wait('#desktop-scenes[inert]');
    await b.focus(edge);
    await b.wait('#desktop-scenes:not([inert])');
    await b.focus(plane);
    await b.wait('#desktop-scenes[inert]');
    await b.key('.', 4);
    await b.wait('#desktop-scenes:not([inert])');
    await b.key('v');
    await b.wait(plane + '[data-mode="edit"]');
    console.log('实测 预览态修改单、设备预设与自定义尺寸写盘和撤销、左缘鼠标与键盘交互通过');
    console.log('实测 修改单定位、备注、按页与元素归组、持久化、唯一交付与 Esc 收起通过');

    const originalToken = (await latest('checkout', 'state')).data.token;
    assert.equal((await command('checkout', 'navigate', { action: 'reload' })).ok, true);
    await waitFor(async () => (await latest('checkout', 'state'))?.data.token !== originalToken, '页面重新握手');
    await visibleText('.workspace-inspector', '页面已刷新');
    await computed('checkout', 'font-size', '16px');
    await clickNamed('重新应用草稿');
    await computed('checkout', 'font-size', '22px');
    await computed('checkout', 'padding', '14px 20px');
    await computed('checkout', 'color', 'rgb(176, 36, 67)');
    await preview();
    await clickNamed('清空未发送样式', summary);
    const alert = 'dialog[open]';
    await visibleText(alert, '清空未发送样式？');
    await waitFor(() => b.evaluate(() => {
      const btn = [...document.querySelectorAll('dialog[open] button')].find(node => node.textContent.trim() === '确认清空');
      if (!btn || !btn.getClientRects().length) return false;
      btn.click();
      return true;
    }), '确认清空');
    await waitFor(async () => await b.query(trigger + '[data-count="0"]') && !await b.query(trigger + ' .change-sheet-trigger-count') && !await b.query(summary), '未发送样式清空后修改数归零且面板收起');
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
    const mixed = '.delivery';
    assert.deepEqual(await style('checkout', 'padding-top', mixed), ['6px', '', '']);
    assert.equal((await command('checkout', 'applyStyles', { selector: mixed, patch: { padding: '19px' } })).ok, true);
    assert.equal((await command('checkout', 'applyStyles', { selector: mixed, reset: true })).ok, true);
    assert.deepEqual(await style('checkout', 'padding-top', mixed), ['6px', '', '']);
    assert.deepEqual(await style('checkout', 'padding-left', mixed), ['12px', '12px', 'important']);
    console.log('实测 原有变量简写与 !important 长写混用可精准还原');
    await command('checkout', 'clearSelection');

    await b.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await b.evaluate(() => { try { localStorage.removeItem('miyoo-inspector-groups'); } catch {} });
    await b.focus(plane);
    await b.key('v');
    await b.wait(plane + '[data-mode="edit"]');
    await openInspector();
    if (await b.query(button('取消固定'))) {
      await b.click(button('取消固定'));
      await b.wait('#canvas-inspector.desktop-panel--floating');
    }
    await b.click(focus);
    await new Promise(resolve => setTimeout(resolve, 350));
    await b.wait(plane + ':not([data-camera-moving])');
    const rapidTargets = ['h1', 'article:nth-of-type(1) > h2', 'article:nth-of-type(1) > p', '[data-testid="pay"]', '#checkout-link'];
    let panelRootFlag = false;
    for (let index = 0; index < rapidTargets.length; index++) {
      const target = rapidTargets[index];
      const pt = await hoverAt('checkout', target);
      if (index > 0) {
        await b.evaluate(() => {
          window.__panelRoot = document.querySelector('#canvas-inspector .canvas-style-inspector');
          window.__collapseAnims = 0;
          window.__trackCollapse = true;
          const tick = () => {
            window.__collapseAnims += document.getAnimations().filter(animation =>
              animation.playState === 'running' && animation.effect?.target?.matches?.('#canvas-inspector [data-motion-collapse]')).length;
            if (window.__trackCollapse) requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
      }
      await b.clickAt(...pt);
      await waitFor(async () => {
        const sub = await b.text('.workspace-inspector .ui-panel-subtitle');
        return sub && sub.includes(target.replace(/^.*\s/, '').replace(/\[.*\]/, ''));
      }, '切换到 ' + target);
      if (index > 0) {
        await new Promise(resolve => setTimeout(resolve, 60));
        const switched = await b.evaluate(() => {
          window.__trackCollapse = false;
          return {
            sameRoot: window.__panelRoot === document.querySelector('#canvas-inspector .canvas-style-inspector'),
            collapseAnims: window.__collapseAnims,
          };
        });
        assert.equal(switched.sameRoot, true, '切换元素时面板根节点保持同一个：' + target);
        assert.equal(switched.collapseAnims, 0, '切换元素后无展开动画在跑：' + target);
        panelRootFlag = true;
      }
      const expectedSections = target === '[data-testid="pay"]' ? 6 : 5;
      await waitFor(() => b.evaluate(expectedSections => {
        const content = document.querySelector('#canvas-inspector .inspector-content');
        const panel = document.querySelector('#canvas-inspector');
        if (!content || !panel) return false;
        const sections = [...panel.querySelectorAll('.canvas-inspector-section')];
        const panelRect = panel.getBoundingClientRect();
        const lastRect = sections.at(-1)?.getBoundingClientRect();
        return content.scrollHeight <= content.clientHeight + 1 &&
          sections.length === expectedSections &&
          sections.every(section => section.getBoundingClientRect().height > 0) &&
          lastRect && lastRect.bottom <= panelRect.bottom + 1;
      }, expectedSections), '面板内容完整可见无截断：' + target);
      if (index === 0) {
        await waitFor(() => b.evaluate(() => !document.querySelector('#canvas-inspector')?.getAnimations({ subtree: true })
          .some(a => a.playState === 'running' && a.effect?.target?.matches?.('[data-motion-collapse]'))), '首个元素初始展开完成');
      }
      await new Promise(resolve => setTimeout(resolve, Math.floor(Math.random() * 301)));
    }
    assert.ok(panelRootFlag);

    // 验证受视口高度限制时出现内部滚动，且切换元素后 scrollTop 不回顶
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 520, deviceScaleFactor: 1, mobile: false });
    await b.wait('#canvas-inspector:not([data-floating-moving])');
    await waitFor(() => b.evaluate(() => {
      const content = document.querySelector('#canvas-inspector .inspector-content');
      return content && content.scrollHeight > content.clientHeight + 20;
    }), '窄高视口出现内部滚动');
    await b.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await b.wait('#canvas-inspector:not([data-floating-moving])');
    await b.evaluate(() => {
      document.querySelector('#canvas-inspector .inspector-content').scrollTop = 48;
    });
    const ptBeforeScroll = await hoverAt('checkout', 'article:nth-of-type(1) > h2');
    await b.wait('#canvas-inspector:not([data-floating-moving])');
    await b.clickAt(...ptBeforeScroll);
    await waitFor(async () => (await b.text('.workspace-inspector .ui-panel-subtitle'))?.includes('h2'), '滚动后切换到 h2');
    const keptScroll = await b.evaluate(() => document.querySelector('#canvas-inspector .inspector-content')?.scrollTop);
    assert.ok(keptScroll >= 40, '切换元素后 scrollTop 不回顶，实际：' + keptScroll);

    // 验证程序化切换元素时输入焦点不丢失
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const marginInput = await labeledInput('外边距');
    await b.focus(marginInput);
    assert.equal(await b.evaluate(() => [...document.activeElement?.labels ?? []].some(label => label.textContent.trim() === '外边距')), true, '聚焦外边距输入框');
    // 通过真实桥接选中另一元素时，保持焦点不丢失
    await command('checkout', 'selectElement', { selector: '#checkout-link' });
    await waitFor(async () => (await b.text('.workspace-inspector .ui-panel-subtitle'))?.includes('#checkout-link'), '切回 #checkout-link');
    assert.equal(await b.evaluate(() => [...document.activeElement?.labels ?? []].some(label => label.textContent.trim() === '外边距')), true, '切换元素后输入焦点不丢失');
    console.log('实测 连续点选 5 个不同元素（0-300ms 随机间隔）面板完整展开、根节点不重建、无展开动画、scrollTop 与输入焦点均保留');

    await command('checkout', 'clearSelection');
    await b.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    if (await b.query(button('固定到右侧'))) {
      await b.click(button('固定到右侧'));
      await b.wait('#canvas-inspector:not(.desktop-panel--floating)');
    }
    await b.focus(plane);
    await b.key('z');
    await b.wait(plane + '[data-mode="preview"]');
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1520, height: 1320, deviceScaleFactor: 1, mobile: false });

    await b.click('[data-scene-order-id="sandbox-flow"] .scene-nav-item');
    await ready('isolation', 'sandboxed');
    await b.click(focus);
    await b.wait(plane + ':not([data-camera-moving])');
    await openInspector();
    assert.equal(await b.query(button('去选择元素')), false);
    await b.wait(plane + '[data-mode="edit"]');
    const sandboxPoint = await hoverAt('isolation', '#checkout-link');
    await b.clickAt(...sandboxPoint);
    await b.wait(selected);
    await visibleText(panelTitle, '查看配送方式');
    await visibleText('.workspace-inspector .ui-panel-subtitle', 'a · #checkout-link');
    assert.equal((await latest('isolation', 'inspect-select')).origin, 'null');
    await editNumber('字号', '24');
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
    await b.click('.workspace-scene-trigger');
    const sceneDrawer = 'dialog[open][aria-label="场景"]';
    await b.wait(sceneDrawer + ' .workspace-scene-directory');
    const drawerScene = sceneDrawer + ' [data-scene-order-id="sandbox-flow"] .scene-nav-item';
    await waitFor(() => b.evaluate(selector => {
      const element = document.querySelector(selector);
      const rect = element?.getBoundingClientRect();
      return rect && element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    }, drawerScene), '窄屏场景抽屉就位');
    await shot('p5a-narrow-scenes');
    await b.click(drawerScene);
    await waitFor(async () => !await b.query(sceneDrawer), '窄屏场景抽屉选择后关闭');
    await b.click(trigger);
    await b.wait(summary);
    assert.equal(await b.query('dialog[open]'), false);
    await visibleText(summary, '沙箱结算');
    assert.ok(await b.evaluate(selector => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return rect.width < innerWidth && rect.left > 0 && rect.right < innerWidth && rect.height < innerHeight;
    }, summary));
    console.log('实测 460px 窄屏修改单弹窗位于视口内');
    const expectedConflict = entry => entry.source === 'network' && entry.url === app.origin + '/' + app.slug + '/api/canvas' &&
      entry.text.includes('409 (Conflict)');
    assert.equal(b.consoleIssues.filter(expectedConflict).length, 1, '预期的 If-Match 409');
    assert.deepEqual(b.consoleIssues.filter(entry => !expectedConflict(entry)), [], '浏览器控制台无其他警告及错误');
    console.log('实测 除并发用例预期的 HTTP 409，既有样式回归控制台警告与错误 0 条，4 张视觉截图：' + shots);
    await b.key('Escape');
    await waitFor(async () => !await b.query(summary), '关闭窄屏修改单');
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1520, height: 1320, deviceScaleFactor: 1, mobile: false });
    await openWebTab();
    const unlistedOriginUrl = new URL('/checkout?workspace-tab=fallback', origin).href;
    const activeAddress = '.workspace-tab-content:not([hidden]) ' + address;
    await b.evaluate(() => {
      window.miyooFrameViolations = [];
      document.addEventListener('securitypolicyviolation', event => {
        if (event.effectiveDirective === 'frame-src') window.miyooFrameViolations.push(event.blockedURI);
      });
    });
    const enterUrl = new URL("/checkout?workspace-tab=enter", origin).href;
    await b.fill(activeAddress, enterUrl);
    await b.key("Enter");
    await waitFor(() => b.evaluate((selector, url) => document.querySelector(".workspace-tab-content:not([hidden]) " + selector)?.src === url,
      embedded, enterUrl), "地址栏 Enter 提交到当前网页标签");
    await b.fill(activeAddress, unlistedOriginUrl);
    await clickNamed('加载', '.workspace-tab-content:not([hidden])');
    await waitFor(() => b.evaluate((selector, url) => document.querySelector('.workspace-tab-content:not([hidden]) ' + selector)?.src === url,
      embedded, unlistedOriginUrl), '未登记来源已提交到当前网页标签');
    await waitFor(() => b.evaluate(origin => window.miyooFrameViolations.some(uri => uri.startsWith(origin)),
      new URL(unlistedOriginUrl).origin), '收到该来源的 frame-src 拒绝事件');
    await waitFor(() => b.consoleIssues.some(entry => entry.text?.includes('frame-src') && entry.text.includes('Content Security Policy')),
      '宿主 CSP 阻止未登记来源内嵌');
    await b.click('.workspace-tab-content:not([hidden]) ' + fallback);
    const opened = await waitFor(async () => (await b.call('Target.getTargets')).targetInfos
      .find(target => target.type === 'page' && target.url === unlistedOriginUrl), '新窗口兜底链接');
    await b.call('Target.closeTarget', { targetId: opened.targetId });
    console.log('实测 地址栏 Enter 和加载按钮均提交，未登记来源被宿主 CSP 拦截后，兜底链接实际打开新窗口');
  });
} finally {
  await app?.close();
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  await rm(temporary, { recursive: true, force: true });
}
