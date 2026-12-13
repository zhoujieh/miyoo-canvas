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

    assert.equal(await b.query('[data-testid="change-sheet-trigger"]'), false, '干净起点：没有评论与属性修改时不显示修改单入口');

    // 检查器：在购物流程的购物车画板选中底部结算栏并改字号。
    const sessions = new Map();
    const frameDom = (id, fn, ...args) => waitFor(async () => {
      const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
      const route = '/' + id + '.html';
      const { frameTree } = await b.call('Page.getFrameTree');
      const frame = frameTree.childFrames?.find(({ frame }) => new URL(frame.url).pathname === route)?.frame;
      let result;
      if (frame) {
        const { executionContextId: contextId } = await b.call('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'miyoo-test' });
        result = await b.call('Runtime.evaluate', { contextId, expression, returnByValue: true });
      } else {
        const { targetInfos } = await b.call('Target.getTargets');
        const info = targetInfos.find(item => item.type === 'iframe' && new URL(item.url).pathname === route);
        if (!info) return;
        if (!sessions.has(info.targetId)) {
          const { sessionId } = await b.call('Target.attachToTarget', { targetId: info.targetId, flatten: true });
          sessions.set(info.targetId, sessionId);
        }
        result = await b.call('Runtime.evaluate', { expression, returnByValue: true }, sessions.get(info.targetId));
      }
      assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
      return { value: result.result.value };
    }, id).then(result => result.value);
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
