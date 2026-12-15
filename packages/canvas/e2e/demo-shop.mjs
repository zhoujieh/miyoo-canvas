import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startDemoFixtures } from '../../../examples/demo-shop/serve.mjs';
import { prepareDemoProject } from '../../../scripts/demo-project.mjs';
import { start } from '../../server/server.mjs';
import { waitFor, withBrowser } from './cdp.mjs';

const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-demo-shop-')));
const oldHome = process.env.MIYOO_HOME;
const shots = process.env.MIYOO_E2E_SHOT_DIR;
const board = id => '[data-board="' + id + '"]';
const iframe = id => board(id) + ' iframe';
const button = label => 'button[aria-label="' + label + '"]';
const plane = '.canvas-plane';
const selected = '[data-testid="selected-element"]';
let fixtures, app;

try {
  process.env.MIYOO_HOME = path.join(root, 'home');
  if (shots) await mkdir(shots, { recursive: true });
  fixtures = await startDemoFixtures({ webPort: 0, rawPort: 0, previewAPort: 0, previewBPort: 0 });
  const demoRoot = path.join(root, 'demo');
  const project = path.join(demoRoot, 'project');
  const profile = path.join(demoRoot, 'profile');
  const { groups } = await prepareDemoProject({
    demoRoot, projectDir: project, profileDir: profile, webOrigin: fixtures.webOrigin, rawOrigin: fixtures.rawOrigin,
  });
  const canvas = JSON.parse(await readFile(path.join(project, 'canvas/canvas.json'), 'utf8'));
  app = await start({ port: 0, project, profile });
  await fixtures.startPreviewHeartbeat(app.origin + '/' + app.slug);

  const changes = await fetch(app.origin + '/' + app.slug + '/api/changes');
  assert.equal(changes.status, 200, '修改单接口必须可用');

  await withBrowser(path.join(root, 'chrome'), async b => {
    await b.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1800, height: 1100, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait(iframe('cart') + '[data-miyoo-bridge="ready"]');
    await b.wait(plane + ':not([data-camera-moving])');

    assert.equal(await b.query('[data-testid="change-sheet-trigger"][data-count="0"][data-single-icon="true"]'), true, '干净起点：没有评论与属性修改时显示正圆合体胶囊');

    const sessions = new Map();
    const boardFrameDom = (boardId, fn, ...args) => waitFor(async () => {
      const { root: doc } = await b.call('DOM.getDocument', { depth: 0 });
      const { nodeId } = await b.call('DOM.querySelector', { nodeId: doc.nodeId, selector: iframe(boardId) });
      if (!nodeId) return;
      const { node } = await b.call('DOM.describeNode', { nodeId });
      const frameId = node?.frameId;
      if (!frameId) return;
      const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
      const { targetInfos } = await b.call('Target.getTargets');
      const info = targetInfos.find(item => item.type === 'iframe' && item.targetId === frameId);
      let result;
      if (info) {
        if (!sessions.has(info.targetId)) {
          const { sessionId } = await b.call('Target.attachToTarget', { targetId: info.targetId, flatten: true });
          sessions.set(info.targetId, sessionId);
        }
        result = await b.call('Runtime.evaluate', { expression, returnByValue: true }, sessions.get(info.targetId));
      } else {
        const { executionContextId: contextId } = await b.call('Page.createIsolatedWorld', { frameId, worldName: 'miyoo-test' });
        result = await b.call('Runtime.evaluate', { contextId, expression, returnByValue: true });
      }
      assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
      return { value: result.result.value };
    }, boardId).then(result => result.value);

    // 手机画板底栏安全区检查：注入的底部安全区必须生效，底栏内边距 >= 底部安全区高度，且内容不被 Home 条遮挡。
    const cartSafeArea = await boardFrameDom('cart', () => {
      const rootStyle = getComputedStyle(document.documentElement);
      const safeBottom = Number.parseFloat(rootStyle.getPropertyValue('--miyoo-safe-bottom'));
      const safeTop = Number.parseFloat(rootStyle.getPropertyValue('--miyoo-safe-top'));
      const dock = document.querySelector('footer.dock');
      const bar = document.querySelector('header.bar');
      const btn = dock?.querySelector('.btn');
      const dockPaddingBottom = dock ? Number.parseFloat(getComputedStyle(dock).paddingBottom) : NaN;
      const barPaddingTop = bar ? Number.parseFloat(getComputedStyle(bar).paddingTop) : NaN;
      return {
        safeBottom,
        safeTop,
        dockPaddingBottom,
        barPaddingTop,
        innerHeight,
        btnBottom: btn?.getBoundingClientRect().bottom ?? NaN,
      };
    });
    assert.ok(cartSafeArea.safeBottom > 0, 'iphone-14 画板必须注入底部安全区: ' + JSON.stringify(cartSafeArea));
    assert.ok(cartSafeArea.dockPaddingBottom >= cartSafeArea.safeBottom,
      '购物车底栏 padding-bottom 必须 >= 底部安全区: ' + JSON.stringify(cartSafeArea));
    assert.ok(cartSafeArea.btnBottom <= cartSafeArea.innerHeight - cartSafeArea.safeBottom,
      '购物车底栏内容不能被底部 Home 条遮挡: ' + JSON.stringify(cartSafeArea));
    assert.ok(cartSafeArea.barPaddingTop >= cartSafeArea.safeTop,
      '购物车顶栏 padding-top 必须 >= 顶部安全区: ' + JSON.stringify(cartSafeArea));
    console.log('实测 手机画板购物车底栏适配底部安全区', cartSafeArea.dockPaddingBottom, '>=', cartSafeArea.safeBottom);

    // 检查器：在购物流程的购物车画板选中底部结算栏并改字号。
    const frameDom = boardFrameDom;
    const target = 'footer.dock';
    const center = async () => {
      const [x, y, w, h] = await frameDom('cart', selector => {
        const bounds = document.querySelector(selector).getBoundingClientRect();
        return [bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, innerWidth, innerHeight];
      }, target);
      return b.evaluate((selector, x, y, w, h) => {
        const bounds = document.querySelector(selector).getBoundingClientRect();
        return [bounds.x + x * bounds.width / w, bounds.y + y * bounds.height / h];
      }, iframe('cart'), x, y, w, h);
    };
    await b.focus(plane);
    await b.key('v');
    await b.wait(plane + '[data-mode="edit"]');
    await b.wait(iframe('cart') + '[data-interactive="true"]');
    await waitFor(async () => {
      const [x, y] = await center();
      if (await b.evaluate((x, y) => document.elementFromPoint(x, y)?.tagName, x, y) !== 'IFRAME') return;
      await b.clickAt(x, y);
      return b.query(selected);
    }, '选中购物车的底部结算栏');
    const before = await frameDom('cart', selector => getComputedStyle(document.querySelector(selector)).fontSize, target);
    const field = await waitFor(() => b.evaluate(() => {
      const input = [...document.querySelectorAll('input')].find(node => node.getClientRects().length &&
        [...node.labels ?? []].some(label => label.textContent.trim() === '字号'));
      return input?.id && '#' + CSS.escape(input.id);
    }), '字号输入框');
    await b.point(field);
    await b.fill(field, '22');
    await b.key('Enter');
    await waitFor(async () => await frameDom('cart', selector => getComputedStyle(document.querySelector(selector)).fontSize, target) === '22px', '字号改为 22px');
    assert.notEqual(before, '22px');
    await waitFor(async () => (await b.text('[data-testid="change-sheet-trigger"]')) === '1 项修改', '修改后左下修改单入口出现');
    if (shots) await b.shot(path.join(shots, 'demo-shop-inspector.png'));
    console.log('实测 检查器在购物车画板选中底部结算栏并把字号', before, '改为 22px');

    // 退出编辑模式后逐组巡检：所有 url 画板的页面桥就绪，且无加载失败。
    await b.focus(plane);
    await b.key('z');
    await b.wait(plane + '[data-mode="preview"]');
    let loaded = 0;
    for (const group of groups) {
      const ids = canvas.scenes.filter(scene => scene.parent === group.id).map(scene => scene.id);
      const open = () => b.evaluate(title => {
        [...document.querySelectorAll('button.scene-nav-item')].find(item => item.textContent.trim() === title)?.click();
      }, group.title);
      await open();
      let retried = 0;
      await waitFor(async () => {
        if (await b.query(board(ids[0]))) return true;
        if (++retried % 80 === 0) await open();
      }, group.title + ' 切换', 15000);
      for (const id of ids) await waitFor(() => b.query(iframe(id) + '[data-miyoo-bridge="ready"]'), group.title + ' · ' + id, 15000);
      const failed = await b.evaluate(() => [...document.querySelectorAll('[data-board]')]
        .filter(node => /加载失败|已下线/.test(node.textContent)).map(node => node.dataset.board));
      assert.deepEqual(failed, [], group.title + ' 存在加载失败的画板');
      if (group.id === 'g-device') {
        const homeSafeArea = await boardFrameDom('dc-phone-portrait-notch', () => {
          const rootStyle = getComputedStyle(document.documentElement);
          const safeBottom = Number.parseFloat(rootStyle.getPropertyValue('--miyoo-safe-bottom'));
          const safeTop = Number.parseFloat(rootStyle.getPropertyValue('--miyoo-safe-top'));
          const main = document.querySelector('main.page');
          const bar = document.querySelector('header.bar');
          return {
            safeBottom,
            safeTop,
            mainPaddingBottom: main ? Number.parseFloat(getComputedStyle(main).paddingBottom) : NaN,
            barPaddingTop: bar ? Number.parseFloat(getComputedStyle(bar).paddingTop) : NaN,
          };
        });
        assert.ok(homeSafeArea.safeBottom > 0 && homeSafeArea.mainPaddingBottom >= homeSafeArea.safeBottom,
          '首页底部留白必须 >= 底部安全区: ' + JSON.stringify(homeSafeArea));
        assert.ok(homeSafeArea.barPaddingTop >= homeSafeArea.safeTop,
          '首页顶栏 padding-top 必须 >= 顶部安全区: ' + JSON.stringify(homeSafeArea));
      } else if (group.id === 'g-nav-stack') {
        const expected = [
          { id: 'app-ios-stack', bottomInset: 34, screenH: 844 },
          { id: 'app-android-stack', bottomInset: 24, screenH: 915 },
          { id: 'app-single-control', bottomInset: 34, screenH: 844 },
          { id: 'app-inner-back', bottomInset: 34, screenH: 844 },
        ];
        for (const spec of expected) {
          const tabMetrics = await b.evaluate(bid => {
            const root = document.querySelector(`[data-board="${bid}"]`);
            const screen = root?.querySelector('.device-screen');
            const body = root?.querySelector('.device-layer-body');
            const tabbar = root?.querySelector('.device-tabbar');
            const home = root?.querySelector('.device-home');
            const tabs = [...(tabbar?.querySelectorAll('.device-tab') ?? [])];
            if (!screen || !body || !tabbar || !home || !tabs.length) return null;
            const sr = screen.getBoundingClientRect();
            const br = body.getBoundingClientRect();
            const tr = tabbar.getBoundingClientRect();
            const hr = home.getBoundingClientRect();
            const scale = sr.width / parseFloat(screen.style.width);
            return {
              scale,
              screenBottom: sr.bottom,
              bodyH: br.height / scale,
              tabBarH: tr.height / scale,
              tabBarBottom: tr.bottom,
              homeTop: hr.top,
              tabHeights: tabs.map(el => el.getBoundingClientRect().height / scale),
              maxTabBottom: Math.max(...tabs.map(el => el.getBoundingClientRect().bottom)),
            };
          }, spec.id);
          assert.ok(tabMetrics, `${spec.id} 必须渲染 .device-tabbar 与 .device-home`);
          assert.ok(Math.abs(tabMetrics.tabBarH - (49 + spec.bottomInset)) < 0.5,
            `${spec.id} tabBar 总高应为 49 + ${spec.bottomInset}: ${tabMetrics.tabBarH}`);
          assert.ok(Math.abs(tabMetrics.bodyH - (spec.screenH - 49 - spec.bottomInset)) < 0.5,
            `${spec.id} 内容区高度应扣除 tabBar 与安全区: ${tabMetrics.bodyH}`);
          assert.ok(Math.abs(tabMetrics.tabBarBottom - tabMetrics.screenBottom) < 0.5,
            `${spec.id} tabBar 背景应延伸至屏幕底边`);
          for (const h of tabMetrics.tabHeights) {
            assert.ok(Math.abs(h - 49) < 0.5, `${spec.id} 图标行高度应保持 49px: ${h}`);
          }
          assert.ok(tabMetrics.maxTabBottom <= tabMetrics.screenBottom - spec.bottomInset * tabMetrics.scale + 0.5,
            `${spec.id} 图标行底边必须 <= 屏幕底边 - ${spec.bottomInset}px 安全区`);
          assert.ok(tabMetrics.maxTabBottom <= tabMetrics.homeTop + 0.5,
            `${spec.id} 图标行底边不能压入 Home 条区域`);
          const innerH = await boardFrameDom(spec.id, () => window.innerHeight);
          assert.equal(innerH, spec.screenH - 49 - spec.bottomInset,
            `${spec.id} iframe 视口高度应同步缩小为 ${spec.screenH - 49 - spec.bottomInset}`);
        }
      }
      loaded += ids.length;
      if (shots) await b.shot(path.join(shots, 'demo-shop-' + group.id + '.png'));
    }
    assert.equal(loaded, canvas.scenes.length);
    console.log('实测 6 组', loaded, '块画板页面桥全部就绪，无加载失败');
  });
} finally {
  if (oldHome === undefined) delete process.env.MIYOO_HOME;
  else process.env.MIYOO_HOME = oldHome;
  await app?.close();
  await fixtures?.close();
  await rm(root, { recursive: true, force: true });
}
