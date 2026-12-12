import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

const tempRoot = await mkdtemp(path.join(tmpdir(), 'miyoo-duo-'));
const homeDir = path.join(tempRoot, 'home');
const project = path.join(tempRoot, 'project');
const canvasDir = path.join(project, 'canvas');
const profileDir = path.join(tempRoot, 'profile');
const chromeDir = path.join(tempRoot, 'chrome');
process.env.MIYOO_HOME = homeDir;

await Promise.all([
  mkdir(homeDir, { recursive: true }),
  mkdir(canvasDir, { recursive: true }),
  mkdir(profileDir, { recursive: true }),
  mkdir(chromeDir, { recursive: true }),
]);

await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
  schema: 'miyoo/0',
  id: 'duo-test',
  services: [],
}, null, 2));

const canvasDoc = {
  schema: 'miyoo/0',
  title: 'iPhone Duo 状态栏验证',
  scenes: [
    {
      id: 'duo-outer',
      title: 'Duo 外屏',
      device: 'iphone-duo-outer',
      theme: 'light',
      status: 'ready',
      source: { kind: 'pending', reason: '外屏状态栏与内容区宽度验证' },
    },
    {
      id: 'duo-unfolded',
      title: 'Duo 内屏',
      device: 'iphone-duo-unfolded',
      theme: 'dark',
      status: 'ready',
      context: { orientation: 'landscape' },
      source: { kind: 'pending', reason: '内屏状态栏与内容区宽度验证' },
    },
  ],
  links: [],
  defaults: { device: 'iphone-14', theme: 'light' },
};

const layoutDoc = {
  schema: 'miyoo/0',
  nodes: {
    'duo-outer': { x: 40, y: 80 },
    'duo-unfolded': { x: 560, y: 80 },
  },
  view: { x: 40, y: 40, zoom: 0.72 },
};

await writeFile(path.join(canvasDir, 'canvas.json'), JSON.stringify(canvasDoc, null, 2));
await writeFile(path.join(canvasDir, 'layout.json'), JSON.stringify(layoutDoc, null, 2));

let app;
try {
  app = await start({ project, profile: profileDir, port: 0 });
  const screenshotDir = process.env.DUO_SCREENSHOT_DIR;
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

  await withBrowser(chromeDir, async b => {
    await b.call('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await b.call('Page.addScriptToEvaluateOnNewDocument', {
      source: `if (window === window.top) {
        localStorage.setItem(${JSON.stringify('miyoo-canvas-view:' + app.projectId)}, ${JSON.stringify(JSON.stringify({
          sceneId: ':overview', views: { ':overview': { x: 40, y: 40, zoom: 0.72 } },
        }))});
      }`,
    });
    await b.call('Page.navigate', { url: app.origin });
    await waitFor(
      () => b.evaluate(() => Boolean(document.querySelector('[data-board="duo-outer"] .device-duo-status') &&
        document.querySelector('[data-board="duo-unfolded"] .device-duo-status'))),
      'Duo 画板渲染',
    );

    const metrics = await b.evaluate(() => {
      const readBoard = id => {
        const root = document.querySelector(`[data-board="${id}"]`);
        const screen = root.querySelector('.device-screen');
        const content = root.querySelector('.device-content');
        const status = root.querySelector('.device-duo-status');
        const topStatus = root.querySelector('.device-status');
        const camera = root.querySelector('.device-duo-camera');
        const icons = [...root.querySelectorAll('.device-duo-icons img')];
        const home = root.querySelector('.device-home');
        const screenRect = screen.getBoundingClientRect();
        const statusRect = status.getBoundingClientRect();
        const scale = screenRect.width / parseFloat(screen.style.width);
        return {
          theme: screen.dataset.boardTheme,
          screenW: parseFloat(screen.style.width),
          screenH: parseFloat(screen.style.height),
          contentW: parseFloat(content.style.width),
          contentH: parseFloat(content.style.height),
          hasTopStatus: Boolean(topStatus),
          statusW: parseFloat(status.style.width),
          statusRightAligned: Math.abs(statusRect.right - screenRect.right) < 1,
          statusTopAligned: Math.abs(statusRect.top - screenRect.top) < 1,
          statusBottomAligned: Math.abs(statusRect.bottom - screenRect.bottom) < 1,
          statusText: status.textContent.trim(),
          hasCamera: Boolean(camera),
          cameraW: camera ? Math.round(camera.getBoundingClientRect().width / scale) : 0,
          cameraH: camera ? Math.round(camera.getBoundingClientRect().height / scale) : 0,
          iconCount: icons.length,
          iconWidths: icons.map(img => Math.round(img.getBoundingClientRect().width / scale)),
          homeH: home ? parseFloat(home.style.height) : 0,
        };
      };
      return { outer: readBoard('duo-outer'), unfolded: readBoard('duo-unfolded') };
    });

    assert.equal(metrics.outer.screenW, 466);
    assert.equal(metrics.outer.screenH, 678);
    assert.equal(metrics.outer.contentW, 382);
    assert.equal(metrics.outer.contentH, 644);
    assert.equal(metrics.outer.hasTopStatus, false);
    assert.equal(metrics.outer.statusW, 84);
    assert.equal(metrics.outer.statusRightAligned, true);
    assert.equal(metrics.outer.statusTopAligned, true);
    assert.equal(metrics.outer.statusBottomAligned, true);
    assert.equal(metrics.outer.statusText, '9:41');
    assert.equal(metrics.outer.hasCamera, true);
    assert.equal(metrics.outer.cameraW, 20);
    assert.equal(metrics.outer.cameraH, 20);
    assert.equal(metrics.outer.iconCount, 3);
    assert.deepEqual(metrics.outer.iconWidths, [16, 16, 16]);
    assert.equal(metrics.outer.homeH, 34);

    assert.equal(metrics.unfolded.screenW, 951);
    assert.equal(metrics.unfolded.screenH, 669);
    assert.equal(metrics.unfolded.contentW, 867);
    assert.equal(metrics.unfolded.contentH, 635);
    assert.equal(metrics.unfolded.hasTopStatus, false);
    assert.equal(metrics.unfolded.statusW, 84);
    assert.equal(metrics.unfolded.statusRightAligned, true);
    assert.equal(metrics.unfolded.statusText, '9:41');
    assert.equal(metrics.unfolded.hasCamera, false);
    assert.equal(metrics.unfolded.iconCount, 3);
    assert.deepEqual(metrics.unfolded.iconWidths, [16, 16, 16]);
    assert.equal(metrics.unfolded.homeH, 34);

    // 进入编辑模式并选中 Duo 外屏，检查属性面板横竖屏开关置灰与悬停提示
    await b.key('v');
    await b.wait('#canvas-inspector:not([inert])');
    await b.click('[data-board="duo-outer"] .board-title');
    await waitFor(
      () => b.evaluate(() => Boolean(document.querySelector('[aria-label="屏幕方向"]'))),
      'Duo 属性面板横屏控制渲染',
    );
    const lockInfo = await b.evaluate(() => {
      const seg = document.querySelector('[aria-label="屏幕方向"]');
      const reason = seg?.parentElement?.getAttribute('title') ?? null;
      const radios = [...document.querySelectorAll('[aria-label="屏幕方向"] [role="radio"]')];
      return {
        reason,
        radioCount: radios.length,
        allDisabled: radios.every(el => el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled') || el.dataset.disabled === 'true'),
      };
    });
    assert.equal(lockInfo.reason, 'iPhone Duo 不支持横竖屏切换');
    assert.equal(lockInfo.radioCount, 2);
    assert.equal(lockInfo.allDisabled, true);

    if (screenshotDir) {
      await b.evaluate(() => {
        document.documentElement.dataset.theme = 'light';
      });
      await b.shot(path.join(screenshotDir, 'duo-light.png'));

      await b.evaluate(() => {
        document.documentElement.dataset.theme = 'dark';
        document.querySelector('[data-board="duo-outer"] .device-screen').dataset.boardTheme = 'dark';
      });
      await b.shot(path.join(screenshotDir, 'duo-dark.png'));
    }
  });
  console.log('实测 Duo 状态栏、内容区宽度、摄像头圆点、横屏锁定与属性面板提示全部通过');
} finally {
  if (app) await app.close();
  await removeTempDir(tempRoot);
}
