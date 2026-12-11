import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { start } from '../../server/server.mjs';
import { buildMatrix, matrixScenes } from '../../../examples/safe-area-matrix/project.mjs';
import { startMatrixUpstreams } from '../../../examples/safe-area-matrix/serve.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

// 通用安全区场景矩阵（A～F + 底部横条 / 横屏左右 / 平板 / PC）。
// 画板 = 容器：页面自己处理的边由页面接管，没处理的由画布代垫；页面自己说不清楚（写死高度、读 JSBridge、跨域样式）时用显式声明或容器适配器。
// iPhone 16 Pro 竖屏 402×874，安全区 62 / 34；iPad Air 11" 820×1180，安全区 24 / 20。
const up = await startMatrixUpstreams();
const tempRoot = await mkdtemp(path.join(tmpdir(), 'miyoo-matrix-'));
const project = path.join(tempRoot, 'project');
const profileDir = path.join(tempRoot, 'profile');
const chromeDir = path.join(tempRoot, 'chrome');
await Promise.all([mkdir(path.join(project, 'canvas'), { recursive: true }), mkdir(profileDir, { recursive: true }), mkdir(chromeDir, { recursive: true })]);
const matrix = await buildMatrix({ webOrigin: up.webOrigin, appOrigin: up.appOrigin });
await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify(matrix.profile));
await writeFile(path.join(project, 'canvas/canvas.json'), JSON.stringify(matrix.canvas));
await writeFile(path.join(project, 'canvas/layout.json'), JSON.stringify(matrix.layout));
const app = await start({ project, profile: profileDir, port: 0 });

try {
  await withBrowser(chromeDir, async b => {
    await b.call('Page.enable');
    await b.call('Runtime.enable');
    await b.call('Emulation.setDeviceMetricsOverride', { width: 2400, height: 1500, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.addScriptToEvaluateOnNewDocument', {
      source: `if (window === window.top) localStorage.setItem(${JSON.stringify('miyoo-canvas-view:' + app.projectId)}, ${JSON.stringify(JSON.stringify({
        sceneId: ':overview', views: { ':overview': { x: 40, y: 40, zoom: 0.36 } } }))});`,
    });
    await b.call('Page.navigate', { url: app.origin });
    await b.wait('.canvas-plane');

    const isReady = id => b.query(`[data-board="${id}"] iframe[data-miyoo-bridge="ready"]`);
    const ensureLive = async id => {
      if (await isReady(id)) return;
      await b.evaluate(boardId => document.querySelector(`[data-board="${boardId}"] .board-title`)?.click(), id);
      await waitFor(() => isReady(id), id + ' 画板就绪', 30000);
    };
    const evalIn = async (match, expression) => {
      const { targetInfos } = await b.call('Target.getTargets');
      const target = targetInfos.findLast(info => info.type === 'iframe' && match(new URL(info.url)));
      assert.ok(target, '找不到 iframe target');
      const { sessionId } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      try {
        const reply = await b.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
        assert.equal(reply.exceptionDetails, undefined, JSON.stringify(reply.exceptionDetails));
        return reply.result.value;
      } finally { await b.call('Target.detachFromTarget', { sessionId }); }
    };
    const inBoard = id => url => url.searchParams.get('b') === id;
    const shell = id => b.evaluate(selector => {
      const root = document.querySelector(selector);
      const content = root.querySelector('.device-content');
      return {
        w: content.offsetWidth, h: content.offsetHeight,
        top: root.querySelector('.device-status')?.hasAttribute('data-overlay') ?? null,
        home: root.querySelector('.device-home')?.hasAttribute('data-overlay') ?? null,
      };
    }, `[data-board="${id}"]`);
    const settled = async (id, expected, label) => waitFor(async () => {
      const state = await shell(id);
      return Object.entries(expected).every(([key, value]) => state[key] === value) && state;
    }, `${id}：${label}`, 8000);
    const patch = async (scene, context) => {
      const status = await b.evaluate(async (scene, context) => {
        const current = await fetch('/api/canvas').then(r => r.json());
        const response = await fetch('/api/canvas', {
          method: 'PATCH', headers: { 'Content-Type': 'application/json', 'If-Match': `"${current.etags.canvas}"` },
          body: JSON.stringify({ scene, changes: { context } }),
        });
        return response.status;
      }, scene, context);
      assert.equal(status, 200, '画板属性写入成功');
    };
    const probe = `(() => { const q = id => document.getElementById(id); const r = e => e && e.getBoundingClientRect();
      return { navTop: Math.round(r(q('nav')).top), padTop: getComputedStyle(q('nav')).paddingTop, sbh: q('nav').dataset.sbh ?? null, search: location.search, vw: innerWidth, vh: innerHeight }; })()`;

    // A. 完全不处理安全区的普通网页：画布代垫（内容区缩进，上下各一次）。
    await ensureLive('a-plain');
    await settled('a-plain', { top: false, home: false, h: 874 - 62 - 34 }, '普通网页由画布代垫');

    // B. cover + env() / 旧写法 constant()：页面自理，只提供数值，不代垫。
    for (const id of ['b-env', 'b-constant']) {
      await ensureLive(id);
      await settled(id, { top: true, home: true, h: 874 }, '页面自理，内容区铺满');
      const frame = await evalIn(inBoard(id), probe);
      assert.equal(frame.padTop, '62px', id + '：页面按画布给的 62px 缩进');
      assert.equal(frame.navTop, 0);
    }

    // C. 写死高度：自动检测不到，宿主缩进后与页面写死的高度叠加；显式声明「页面自理」后只占位一次。
    await ensureLive('c-hardcoded');
    await settled('c-hardcoded', { top: false, h: 874 - 62 }, '写死高度的页面自动模式下无法识别');
    await ensureLive('c-hardcoded-page');
    await settled('c-hardcoded-page', { top: true, home: true, h: 874 }, '画板声明 safeAreaMode: page');
    // 画板设置的优先级最高：改成 host 立即变回代垫，清掉后恢复自动。
    await patch('c-hardcoded-page', { safeAreaMode: 'host' });
    await settled('c-hardcoded-page', { top: false, home: false, h: 874 - 62 - 34 }, 'override=host 立即代垫');
    await patch('c-hardcoded', { safeAreaMode: 'page' });
    await settled('c-hardcoded', { top: true, home: true, h: 874 }, '在线改成 page 立即生效');
    await patch('c-hardcoded', { safeAreaMode: null });
    await patch('c-hardcoded-page', { safeAreaMode: 'page' });

    // C′. App 容器 + JSBridge：URL 带 App 标识、缓存预置、桥返回与设备框一致的数值，从第一帧起页面自理。
    await ensureLive('c-jsbridge');
    await settled('c-jsbridge', { top: true, home: true, h: 874 }, 'App 容器适配器默认页面自理');
    const bridgeProbe = await evalIn(inBoard('c-jsbridge'), probe);
    assert.equal(bridgeProbe.sbh, '62', '页面通过 JSBridge 拿到与设备框一致的状态栏高度');
    assert.equal(bridgeProbe.padTop, '62px');
    assert.match(bridgeProbe.search, /client_type=ios/);
    assert.match(bridgeProbe.search, /version=3000/);
    const stored = await evalIn(inBoard('c-jsbridge'), `JSON.stringify({ client: localStorage.getItem('client_type'), cache: JSON.parse(localStorage.getItem('statusBarCache')) })`);
    assert.deepEqual(JSON.parse(stored), { client: 'ios', cache: { statusBarHeight: 62, bottomSafeHeight: 34 } });

    // D. 同一个 SPA：#/home 用 env()、#/list 不用。第二次回到 #/home 时沿用上次判定，第一帧就铺满。
    await ensureLive('d-spa');
    await settled('d-spa', { top: true, home: true, h: 874 }, 'SPA 首页自理');
    const flips = async (id, action, ms) => {
      const log = []; let last = ''; let t0 = Date.now();
      const sample = async () => { const s = await shell(id); const key = JSON.stringify([s.top, s.h]); if (key !== last) { log.push({ t: Date.now() - t0, ...s }); last = key; } };
      await sample(); t0 = Date.now(); await action();
      while (Date.now() - t0 < ms) { await sample(); await delay(40); }
      return log;
    };
    const click = (id, element) => evalIn(inBoard(id), `document.getElementById('${element}').click()`);
    await click('d-spa', 'go-list');
    await settled('d-spa', { top: false, h: 874 - 62 }, '列表路由不用 env：撤销接管');
    await click('d-spa', 'go-home');
    await settled('d-spa', { top: true, h: 874 }, '回到首页重新接管');
    await click('d-spa', 'go-list');
    await settled('d-spa', { top: false, h: 874 - 62 }, '再次进入列表');
    const back = await flips('d-spa', () => click('d-spa', 'go-home'), 800);
    assert.ok(back.at(-1).top && back.at(-1).h === 874, '回首页后铺满');
    assert.ok(back.length <= 2 && (back[1]?.t ?? 0) < 250, '回到记住的路由时在 250ms 内完成，且只变化一次：' + JSON.stringify(back));

    // E. 多页应用整页跳转：一级（普通，代垫）→ 二级（cover + env，页面自理）→ 返回（立即恢复代垫）。
    await ensureLive('e-mpa');
    await settled('e-mpa', { top: false, home: false, h: 874 - 62 - 34 }, '一级页由画布代垫');
    await click('e-mpa', 'next');
    await settled('e-mpa', { top: true, home: true, h: 874 }, '二级页自理');
    const eBack = await flips('e-mpa', () => evalIn(url => url.pathname === '/e-mpa-2', `document.getElementById('back').click()`), 1200);
    assert.deepEqual([eBack.at(-1).top, eBack.at(-1).h], [false, 874 - 62 - 34], '返回一级页后恢复代垫');
    await settled('e-mpa', { top: false, home: false, h: 874 - 62 - 34 }, '返回后底部也恢复代垫');
    // 再次进入二级页：该路由已被记住，整页载入的第一帧起就铺满。
    await click('e-mpa', 'next');
    const second = await settled('e-mpa', { top: true, home: true, h: 874 }, '再次进入二级页');
    assert.ok(second);

    // F. 安全区写在跨域样式里：桥读不到也改写不到，页面里的 env() 恒为 0。自动模式无法识别；显式声明代垫后外观正确。
    await ensureLive('f-cdn');
    const cdn = await evalIn(inBoard('f-cdn'), probe);
    assert.equal(cdn.padTop, '0px', '跨域样式里的 env() 无法被改写');
    await patch('f-cdn', { safeAreaMode: 'host' });
    await settled('f-cdn', { top: false, home: false, h: 874 - 62 - 34 }, '声明 host 后由画布代垫');

    // 底部横条 / 横屏左右 / 平板 / PC。
    await ensureLive('b-landscape');
    const landscape = await settled('b-landscape', { w: 874, h: 402 }, '横屏 env 左右：内容区全宽');
    assert.equal(landscape.home, true);
    await ensureLive('b-tablet');
    await settled('b-tablet', { top: true, h: 1180 }, '平板 env 页面自理');
    await ensureLive('a-tablet');
    await settled('a-tablet', { top: false, h: 1180 - 24 - 20 }, '平板普通网页由画布代垫');
    await ensureLive('a-pc');
    const pc = await shell('a-pc');
    assert.deepEqual([pc.w, pc.h, pc.top, pc.home], [1440, 900, null, null], 'PC 没有安全区、状态栏和横条');

    // G. 老页面（App 里最常见的一类）：画布按每个页面自己的 URL 模拟两种 WebView 形态。
    const layers = id => b.evaluate(selector => {
      const root = document.querySelector(selector);
      const all = [...root.querySelectorAll('.device-stack-layer')];
      const top = all.at(-1);
      return {
        count: all.length, titlebar: Boolean(top?.querySelector('.device-titlebar')),
        title: top?.querySelector('.device-titlebar-title')?.textContent ?? null,
        headerH: top?.querySelector('.device-titlebar')?.offsetHeight ?? 0,
        topOverlay: root.querySelector('.device-status')?.hasAttribute('data-overlay') ?? null,
      };
    }, `[data-board="${id}"]`);
    const layerIs = async (id, expected, label) => {
      let last;
      try {
        return await waitFor(async () => {
          last = await layers(id);
          return Object.entries(expected).every(([key, value]) => last[key] === value) && last;
        }, `${id}：${label}`, 8000);
      } catch (error) {
        error.message += ' · 实际 ' + JSON.stringify(last) + ' · 期望 ' + JSON.stringify(expected);
        throw error;
      }
    };
    // 新层的页面桥握手完成（页面桥就绪后才知道自己有上一层）。
    const topReady = id => waitFor(() => b.query(`[data-board="${id}"] .device-stack-layer[data-stack-top="true"] iframe[data-miyoo-bridge="ready"]`), id + '：顶层页面桥就绪', 8000);
    const hostBack = id => b.evaluate(selector => document.querySelector(selector + ' .device-stack-layer[data-stack-top="true"] .device-titlebar-back')?.click(), `[data-board="${id}"]`);
    // 压栈出来的层没有 ?b= 参数；画板自己的页面带 ?b=<画板id>。按这点区分同一路径的两个 iframe。
    const inFrame = (pathname, expression, board = null) => evalIn(url => url.pathname === pathname && (board ? url.searchParams.get('b') === board : !url.searchParams.has('b')), expression);

    // G1 原生标题栏形态：URL 不带全屏参数。画布画状态栏 + 标题栏（标题取页面 title），网页从标题栏下面开始，顶部 env() 为 0，页面不需要适配。
    await ensureLive('g-titlebar');
    await layerIs('g-titlebar', { count: 1, titlebar: true, title: '老页面标题', headerH: 62 + 44, topOverlay: true }, '原生标题栏形态');
    const titlePage = await evalIn(url => url.pathname === '/g-titlebar' && url.searchParams.get('b') === 'g-titlebar', `({ safeTop: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-top').trim(), navTop: Math.round(document.getElementById('nav').getBoundingClientRect().top), search: location.search })`);
    assert.equal(titlePage.safeTop, '0px', '标题栏形态下网页顶部安全区为 0');
    assert.match(titlePage.search, /client_type=ios/);
    assert.doesNotMatch(titlePage.search, /navigatorType/, '适配器不替页面决定是否全屏');

    // G2 标题栏页 → 全屏页（压栈）→ 页面自己的返回（appShare 29 → webkit.messageHandlers.webViewApp）→ 回到标题栏页。
    await inFrame('/g-titlebar', `document.getElementById('to-full').click()`, 'g-titlebar');
    await layerIs('g-titlebar', { count: 2, titlebar: false }, '跳到全屏页：新层没有标题栏');
    await topReady('g-titlebar');
    const fullPage = await waitFor(async () => {
      const page = await inFrame('/g-fullscreen', `document.getElementById('nav') ? { sbh: document.getElementById('nav').dataset.sbh, search: location.search } : null`).catch(() => null);
      return page?.sbh === '62' && page;
    }, '全屏页加载并通过桥拿到状态栏高度', 8000);
    assert.match(fullPage.search, /navigatorType=2/);
    await waitFor(() => inFrame('/g-fullscreen', `document.getElementById('back29')?.click() ?? false`).then(() => true, () => false), 'back29');
    await layerIs('g-titlebar', { count: 1, titlebar: true, title: '老页面标题' }, 'appShare(29) 弹栈回到标题栏页');

    // G3 全屏页 → 关闭 WebView（67）弹栈；标题栏页 → 标题栏页 → 画布标题栏的返回键。
    await inFrame('/g-titlebar', `document.getElementById('to-full').click()`, 'g-titlebar');
    await layerIs('g-titlebar', { count: 2, titlebar: false }, '再次进入全屏页');
    await topReady('g-titlebar');
    await inFrame('/g-fullscreen', `document.getElementById('close67').click()`);
    await layerIs('g-titlebar', { count: 1, titlebar: true }, 'appShare(67) 关闭当前层');
    await inFrame('/g-titlebar', `document.getElementById('to-title').click()`, 'g-titlebar');
    await layerIs('g-titlebar', { count: 2, titlebar: true, title: '第二个标题栏页' }, '标题栏页之间跳转，新层有自己的标题');
    await topReady('g-titlebar');
    await hostBack('g-titlebar');
    await layerIs('g-titlebar', { count: 1, titlebar: true, title: '老页面标题' }, '标题栏返回键弹栈');
    await hostBack('g-titlebar');
    await delay(400);
    assert.equal((await layers('g-titlebar')).count, 1, '最底层点返回不报错、不丢页面');

    // G3b 转场：默认从右侧移入（push）、向右退出；URL 带适配器声明的「弹出」参数时从底部移入（present）、关闭向下退出。
    const topPresentation = id => b.evaluate(selector => document.querySelector(selector + ' .device-stack-layer[data-stack-top="true"]')?.dataset.stackPresentation ?? 'push', `[data-board="${id}"]`);
    await inFrame('/g-titlebar', `document.getElementById('to-title').click()`, 'g-titlebar');
    await layerIs('g-titlebar', { count: 2 }, '普通跳转压栈');
    assert.equal(await topPresentation('g-titlebar'), 'push', '普通跳转从右侧移入');
    await topReady('g-titlebar');
    await inFrame('/g-titlebar-2', `document.getElementById('back29').click()`);
    await layerIs('g-titlebar', { count: 1 }, '返回');
    await inFrame('/g-titlebar', `document.getElementById('open-present').click()`, 'g-titlebar');
    await layerIs('g-titlebar', { count: 2, titlebar: true, title: '第二个标题栏页' }, '弹出页压栈');
    assert.equal(await topPresentation('g-titlebar'), 'present', '带弹出参数的页面从底部移入');
    const exitingTransform = await waitFor(() => b.evaluate(selector => getComputedStyle(document.querySelector(selector + ' .device-stack-layer[data-stack-top="true"]')).transform, '[data-board="g-titlebar"]'), '弹出页进入后位移');
    assert.ok(exitingTransform);
    await topReady('g-titlebar');
    await inFrame('/g-titlebar-2', `document.getElementById('close67').click()`);
    await layerIs('g-titlebar', { count: 1, title: '老页面标题' }, '关闭弹出页');
    // G4 未模拟的原生方法在检查器里留痕（同时页面控制台告警）。
    await inFrame('/g-titlebar', `document.getElementById('native-unknown').click()`, 'g-titlebar');
    await b.evaluate(() => document.querySelector('[data-board="g-titlebar"] .board-title')?.click());
    await b.key('v');
    const unmocked = await waitFor(() => b.evaluate(() => [...document.querySelectorAll('[data-testid="native-unmocked"]')].map(e => e.textContent)), '检查器显示未模拟的原生方法').then(list => list.length ? list : null);
    assert.ok(unmocked.some(text => text.includes('get_device_id')), '检查器提示「未模拟的原生方法 get_device_id」：' + JSON.stringify(unmocked));
    const decisionText = () => b.evaluate(() => document.querySelector('[data-testid="safe-area-decision"]')?.textContent ?? '');
    assert.match(await decisionText(), /非全屏（未检测到适配，已退回）/, '检查器显示退回原因');

    // G4b 全屏判定规则：默认全屏；页面有适配证据保持全屏，没有就退回非全屏。证据不止 URL 参数：用了 env()、通过桥取状态栏高度、主动声明都算。
    for (const [id, source, label] of [['g-env-app', 'env', '用了 env()'], ['g-bridge-app', 'bridge', '通过桥取状态栏高度'], ['g-ack-app', 'ack', '主动声明']]) {
      await ensureLive(id);
      await layerIs(id, { count: 1, titlebar: false, topOverlay: true }, label + '：网址没有全屏参数也保持全屏');
      await b.evaluate(boardId => document.querySelector(`[data-board="${boardId}"] .board-title`)?.click(), id);
      await waitFor(async () => (await decisionText()).startsWith('全屏（检测到适配：'), id + '：检查器显示「全屏（检测到适配）」', 6000).catch(async error => { error.message += ' · ' + await decisionText(); throw error; });
      assert.match(await decisionText(), new RegExp(label === '用了 env()' ? 'env\\(\\)' : label === '通过桥取状态栏高度' ? '桥' : '声明'), id + ' 的判定来源');
    }
    const bridgeSbh = await evalIn(url => url.searchParams.get('b') === 'g-bridge-app', `document.getElementById('nav').dataset.sbh`);
    assert.equal(bridgeSbh, '62', '全屏页通过桥拿到的是设备框的状态栏高度');

    // G4c 手动覆盖：非全屏 ↔ 全屏立即生效，写进画板；清掉后恢复自动。
    await patch('g-env-app', { safeAreaMode: 'host' });
    await ensureLive('g-env-app');
    await layerIs('g-env-app', { count: 1, titlebar: true, headerH: 62 + 44 }, '覆盖为非全屏：有原生标题栏');
    await patch('g-titlebar', { safeAreaMode: 'page' });
    await ensureLive('g-titlebar');
    await layerIs('g-titlebar', { count: 1, titlebar: false }, '覆盖为全屏：没有标题栏');
    await patch('g-titlebar', { safeAreaMode: null });
    await ensureLive('g-titlebar');
    await layerIs('g-titlebar', { count: 1, titlebar: true }, '清除覆盖后重新自动判定');
    await patch('g-env-app', { safeAreaMode: null });
    await ensureLive('g-env-app');
    await layerIs('g-env-app', { count: 1, titlebar: false }, '清除覆盖后重新判定为全屏');

    // G4d 不跳动：同一条路由第二次进入时第一帧沿用上次判定（记忆）。可见内容出现之后，标题栏不能再变化。
    const visibleFlips = async action => {
      const log = []; let last = '';
      const sample = async () => {
        const state = await b.evaluate(selector => {
          const top = document.querySelector(selector + ' .device-stack-layer[data-stack-top="true"]');
          const frame = top?.querySelector('iframe');
          return { layers: document.querySelectorAll(selector + ' .device-stack-layer').length, visible: Boolean(frame) && getComputedStyle(frame).visibility !== 'hidden', titlebar: Boolean(top?.querySelector('.device-titlebar')) };
        }, '[data-board="g-titlebar"]');
        const key = JSON.stringify([state.layers, state.visible, state.titlebar]);
        if (key !== last) { log.push(state); last = key; }
      };
      await action();
      const end = Date.now() + 5000;
      while (Date.now() < end) { await sample(); await delay(30); }
      return log;
    };
    const flipsOf = log => log.filter(entry => entry.layers === 2).reduce((acc, entry, index, all) => acc + (index > 0 && entry.visible && all[index - 1].visible && entry.titlebar !== all[index - 1].titlebar ? 1 : 0), 0);
    const firstVisit = await visibleFlips(async () => {
      await inFrame('/g-titlebar', `document.getElementById('to-title').click()`, 'g-titlebar');
    });
    assert.equal(flipsOf(firstVisit), 0, '首次进入没适配的页面：判定期间留在加载遮罩后面，露出时已是最终形态：' + JSON.stringify(firstVisit));
    assert.equal(firstVisit.filter(entry => entry.layers === 2 && entry.visible).every(entry => entry.titlebar), true, '露出时就是非全屏');
    await hostBack('g-titlebar');
    await layerIs('g-titlebar', { count: 1, titlebar: true }, '返回');
    await delay(800);
    const secondVisit = await visibleFlips(async () => {
      await inFrame('/g-titlebar', `document.getElementById('to-title').click()`, 'g-titlebar');
    });
    const firstVisibleSecond = secondVisit.find(entry => entry.layers === 2 && entry.visible);
    assert.ok(firstVisibleSecond?.titlebar, '第二次进入：第一帧可见时就已是非全屏（路由记忆）：' + JSON.stringify(secondVisit));
    await hostBack('g-titlebar');
    await layerIs('g-titlebar', { count: 1, titlebar: true }, '返回');

    // G5 全屏形态：第一页本身就带全屏参数（C′ 场景）没有标题栏；浏览器模式下的老页面（不配容器）与老画板一致：宿主缩进，没有标题栏。
    assert.equal((await layers('c-jsbridge')).titlebar, false);
    await ensureLive('g-browser-old');
    await settled('g-browser-old', { top: false, home: false, h: 874 - 62 - 34 }, '浏览器模式老页面由画布代垫，与老画板一致');
    assert.equal((await layers('g-browser-old')).count, 0, '浏览器模式不压栈、没有标题栏');

    assert.equal(matrixScenes.length, 19);
  });
  console.log('实测 安全区场景矩阵（A～F、底部横条、横屏左右、平板、PC、App 容器 + JSBridge、SPA 与整页跳转的往返）通过');
} finally {
  await app.close();
  await up.close();
  await removeTempDir(tempRoot);
}
