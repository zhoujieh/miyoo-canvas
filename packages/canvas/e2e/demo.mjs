import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareDenseDemo } from '../../../scripts/demo.mjs';
import { prepareDemoProject, shopDir } from '../../../scripts/demo-project.mjs';
import { startDemoFixtures } from '../../../examples/demo-shop/serve.mjs';
import { projectIdFor } from '../../server/src/project-location.mjs';
import { start } from '../../server/src/server.mjs';
import { waitFor, withBrowser } from './cdp.mjs';

const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-demo-')));
const denseDir = fileURLToPath(new URL('../../../examples/dense-v0/', import.meta.url));
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
const oldHome = process.env.MIYOO_HOME;
const html = await readFile(path.join(denseDir, 'inspect.html'));
const upstream = http.createServer((req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(html));

const board = id => '[data-board="' + id + '"]';
const iframe = id => board(id) + ' iframe';
const plane = '.canvas-plane';
const selected = '[data-testid="selected-element"]';
const trigger = '[data-testid="change-sheet-trigger"]';

let fixtures, sends = 0;
const hostAdapter = { name: 'orca', async send() { sends++; throw new Error('禁止投递'); } };

async function request(url, options = {}) {
  const { host, port, pathname, search } = new URL(url);
  const response = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname + search, ...options,
      headers: { Host: host, ...options.headers } }, resolve);
    req.on('error', reject);
    req.end(options.body);
  });
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return { status: response.statusCode, text: Buffer.concat(chunks).toString() };
}

try {
  process.env.MIYOO_HOME = path.join(root, 'home');
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  fixtures = await startDemoFixtures({ webPort: 0, rawPort: 0, previewAPort: 0, previewBPort: 0 });
  const alias = path.join(root, 'alias');
  await mkdir(path.join(root, 'real'));
  await symlink(path.join(root, 'real'), alias, 'dir');
  const ids = new Set();

  for (const dense of [true, false]) {
    const name = dense ? 'dense' : 'shop';
    const expectedNotes = (await Promise.all((dense ? [denseDir] : [shopDir])
      .map(dir => readJson(path.join(dir, 'canvas/annotations.json'))))).flatMap(doc => doc.items);
    const count = expectedNotes.filter(item => item.status === 'open').length;
    const create = async demoRoot => {
      const projectDir = path.join(demoRoot, 'project');
      const profileDir = path.join(demoRoot, 'profile');
      await (dense ? prepareDenseDemo : prepareDemoProject)({
        demoRoot, projectDir, profileDir,
        upstreamOrigin: 'http://127.0.0.1:' + upstream.address().port,
        webOrigin: fixtures.webOrigin, rawOrigin: fixtures.rawOrigin,
      });
      const config = await readJson(path.join(profileDir, 'profile.json'));
      assert.equal(config.id, projectIdFor(await realpath(projectDir)));
      assert.deepEqual(config.services.map(s => s.id), dense ? ['design'] : ['demo-web', 'demo-raw']);
      assert.deepEqual((await readJson(path.join(projectDir, 'canvas/annotations.json'))).items, expectedNotes);
      return { config, project: projectDir, profile: profileDir };
    };
    const first = await create(path.join(alias, name));
    const { config, project, profile } = await create(path.join(root, 'real', name));
    assert.equal(config.id, first.config.id);
    const other = await create(path.join(root, 'other', name));
    assert.notEqual(config.id, other.config.id);
    ids.add(config.id);

    const app = await start({ port: 0, project, profile, hostAdapter });
    try {
      if (!dense) await fixtures.startPreviewHeartbeat(app.origin + '/' + app.slug);
      const canvas = await request(app.origin + '/' + app.slug + '/api/canvas');
      assert.equal(canvas.status, 200);
      const { canvas: doc, runtime } = JSON.parse(canvas.text);
      assert.equal(doc.scenes.length, dense ? 14 : 30);
      for (const service of runtime.services) {
        const scene = doc.scenes.find(entry => entry.source?.service === service.id);
        const target = new URL(scene.source.path, service.proxyOrigin);
        assert.equal(target.host, `${service.id}.${app.slug}.${new URL(app.origin).host}`);
        const page = await request(target);
        assert.equal(page.status, 200);
        assert.match(page.text, /__miyoo\/bridge\.js/);
      }
      const changes = await request(app.origin + '/' + app.slug + '/api/changes');
      assert.equal(changes.status, 200, '修改单接口必须可用');
      assert.equal(JSON.parse(changes.text).summary.remaining, count);

      await withBrowser(path.join(root, 'chrome-' + name), async b => {
        if (!dense) {
          await b.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
          await b.call('Emulation.setDeviceMetricsOverride', { width: 1800, height: 1100, deviceScaleFactor: 1, mobile: false });
        }
        await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
        if (dense) {
          if (count === 0) {
            await b.wait('[data-board]');
            assert.equal(await b.query(`${trigger}[data-count="0"][data-single-icon="true"]`), true, '无待办时合体胶囊常驻并显示正圆占位');
            assert.equal(await b.query(`${trigger} .change-sheet-trigger-count`), false, '无待办时不显示修改数量');
          } else {
            await waitFor(async () => await b.text(trigger) === count + ' 项修改', '左下修改数量');
            await b.click(trigger);
            await b.wait('#unified-change-sheet-popover');
          }
          console.log('实测', name, doc.scenes.length, '画板，原评论', expectedNotes.length, '条，待办', count, '项，同路径重建、别名、异路径、代理与入口通过');
          return;
        }

        await b.wait(iframe('cart') + '[data-miyoo-bridge="ready"]');
        await b.wait(plane + ':not([data-camera-moving])');
        if (count === 0) {
          assert.equal(await b.query(`${trigger}[data-count="0"][data-single-icon="true"]`), true, '干净起点：没有评论与属性修改时显示正圆合体胶囊');
          assert.equal(await b.query(`${trigger} .change-sheet-trigger-count`), false, '无待办时不显示修改数量');
        } else {
          await waitFor(async () => await b.text(trigger) === count + ' 项修改', '左下修改数量');
          await b.click(trigger);
          await b.wait('#unified-change-sheet-popover');
          await b.click(trigger);
        }

        const sessions = new Map();
        const boardFrameDom = (boardId, fn, ...args) => waitFor(async () => {
          const { root: domDoc } = await b.call('DOM.getDocument', { depth: 0 });
          const { nodeId } = await b.call('DOM.querySelector', { nodeId: domDoc.nodeId, selector: iframe(boardId) });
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
        const target = 'footer.dock';
        const center = async () => {
          const [x, y, w, h] = await boardFrameDom('cart', selector => {
            const bounds = document.querySelector(selector).getBoundingClientRect();
            return [bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, innerWidth, innerHeight];
          }, target);
          return b.evaluate((selector, x, y, w, h) => {
            const bounds = document.querySelector(selector).getBoundingClientRect();
            return [bounds.x + x * bounds.width / w, bounds.y + y * bounds.height / h];
          }, iframe('cart'), x, y, w, h);
        };
        await b.focus(plane);
        if (!await b.query(plane + '[data-mode="edit"]')) await b.click('button[aria-label="属性编辑"]');
        await b.wait(plane + '[data-mode="edit"]');
        await b.wait(iframe('cart') + '[data-interactive="true"]');
        await waitFor(async () => {
          const [x, y] = await center();
          if (await b.evaluate((x, y) => document.elementFromPoint(x, y)?.tagName, x, y) !== 'IFRAME') return;
          await b.clickAt(x, y);
          return b.query(selected);
        }, '选中购物车的底部结算栏');
        const before = await boardFrameDom('cart', selector => getComputedStyle(document.querySelector(selector)).fontSize, target);
        const field = await waitFor(() => b.evaluate(() => {
          const input = [...document.querySelectorAll('input')].find(node => node.getClientRects().length &&
            [...node.labels ?? []].some(label => label.textContent.trim() === '字号'));
          return input?.id && '#' + CSS.escape(input.id);
        }), '字号输入框');
        await b.point(field);
        await b.fill(field, '22');
        await b.key('Enter');
        await waitFor(async () => await boardFrameDom('cart', selector => getComputedStyle(document.querySelector(selector)).fontSize, target) === '22px', '字号改为 22px');
        assert.notEqual(before, '22px');
        await waitFor(async () => (await b.text(trigger)) === (count + 1) + ' 项修改', '修改后左下修改单入口出现');
        console.log('实测 检查器在购物车画板选中底部结算栏并把字号', before, '改为 22px');

        // 退出编辑模式后逐组巡检：所有 url 画板的页面桥就绪，且无加载失败。
        await b.focus(plane);
        await b.key('v');
        await b.wait(plane + '[data-mode="preview"]');
        let loaded = 0;
        for (const group of doc.groups) {
          const groupIds = doc.scenes.filter(scene => scene.parent === group.id).map(scene => scene.id);
          const open = () => b.evaluate(title => {
            [...document.querySelectorAll('button.scene-nav-item')].find(item => item.textContent.trim() === title)?.click();
          }, group.title);
          await open();
          let retried = 0;
          await waitFor(async () => {
            if (await b.query(board(groupIds[0]))) return true;
            if (++retried % 80 === 0) await open();
          }, group.title + ' 切换', 15000);
          for (const id of groupIds) await waitFor(() => b.query(iframe(id) + '[data-miyoo-bridge="ready"]'), group.title + ' · ' + id, 15000);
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
                const boardRoot = document.querySelector(`[data-board="${bid}"]`);
                const screen = boardRoot?.querySelector('.device-screen');
                const body = boardRoot?.querySelector('.device-layer-body');
                const tabbar = boardRoot?.querySelector('.device-tabbar');
                const home = boardRoot?.querySelector('.device-home');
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
          loaded += groupIds.length;
        }
        assert.equal(loaded, doc.scenes.length);
        console.log('实测', name, loaded, '画板（6 组页面桥就绪）、原评论', expectedNotes.length, '条、同路径/别名/异路径与代理通过');
      });
    } finally {
      await app.close();
    }

    const wrong = await start({ port: 0, project, profile: other.profile, hostAdapter });
    try {
      for (const [endpoint, options] of [['', {}], ['/notify', {
        method: 'POST', headers: { Origin: wrong.origin, 'Content-Type': 'application/json' }, body: '{}',
      }]]) {
        const result = await request(wrong.origin + '/' + wrong.slug + '/api/changes' + endpoint, options);
        assert.equal(result.status, 403);
        assert.equal(JSON.parse(result.text).code, 'PROJECT_MISMATCH');
      }
    } finally {
      await wrong.close();
    }
  }
  assert.equal(ids.size, 2);
  assert.equal(sends, 0);
  console.log('实测两类演示错配读和通知均为 403 PROJECT_MISMATCH，替身宿主调用 0 次');
} finally {
  if (oldHome === undefined) delete process.env.MIYOO_HOME;
  else process.env.MIYOO_HOME = oldHome;
  await fixtures?.close();
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  await rm(root, { recursive: true, force: true });
}
