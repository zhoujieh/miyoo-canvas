import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/src/server.mjs';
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
      source: { kind: 'pending', reason: '内屏状态栏与内容区宽度验证' },
    },
  ],
  links: [],
  defaults: { device: 'iphone-14', theme: 'light' },
};

const layoutDoc = {
  schema: 'miyoo/0',
  nodes: {
    'duo-outer': { x: 40, y: 160 },
    'duo-unfolded': { x: 560, y: 160 },
  },
  view: { x: 40, y: 20, zoom: 0.72 },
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
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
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
          statusOverlay: status.hasAttribute('data-overlay'),
          statusBg: getComputedStyle(status).backgroundColor,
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
          homeOverlay: home?.hasAttribute('data-overlay') ?? false,
          homeBg: home ? getComputedStyle(home).backgroundColor : null,
        };
      };
      return { outer: readBoard('duo-outer'), unfolded: readBoard('duo-unfolded') };
    });

    assert.equal(metrics.outer.screenW, 466);
    assert.equal(metrics.outer.screenH, 678);
    assert.equal(metrics.outer.contentW, 466);
    assert.equal(metrics.outer.contentH, 678);
    assert.equal(metrics.outer.hasTopStatus, false);
    assert.equal(metrics.outer.statusW, 84);
    assert.equal(metrics.outer.statusOverlay, true);
    assert.equal(metrics.outer.statusBg, 'rgba(0, 0, 0, 0)');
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
    assert.equal(metrics.outer.homeOverlay, true);
    assert.equal(metrics.outer.homeBg, 'rgba(0, 0, 0, 0)');

    assert.equal(metrics.unfolded.screenW, 951);
    assert.equal(metrics.unfolded.screenH, 669);
    assert.equal(metrics.unfolded.contentW, 951);
    assert.equal(metrics.unfolded.contentH, 669);
    assert.equal(metrics.unfolded.hasTopStatus, false);
    assert.equal(metrics.unfolded.statusW, 84);
    assert.equal(metrics.unfolded.statusOverlay, true);
    assert.equal(metrics.unfolded.statusBg, 'rgba(0, 0, 0, 0)');
    assert.equal(metrics.unfolded.statusRightAligned, true);
    assert.equal(metrics.unfolded.statusText, '9:41');
    assert.equal(metrics.unfolded.hasCamera, false);
    assert.equal(metrics.unfolded.iconCount, 3);
    assert.deepEqual(metrics.unfolded.iconWidths, [16, 16, 16]);
    assert.equal(metrics.unfolded.homeH, 34);
    assert.equal(metrics.unfolded.homeOverlay, true);
    assert.equal(metrics.unfolded.homeBg, 'rgba(0, 0, 0, 0)');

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

      await b.evaluate(() => {
        document.documentElement.dataset.theme = 'light';
        document.querySelector('[data-board="duo-outer"] .device-screen').dataset.boardTheme = 'light';
      });
    }

    const readBoardMetrics = id => b.evaluate(boardId => {
      const root = document.querySelector(`[data-board="${boardId}"]`);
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
        screenW: parseFloat(screen.style.width),
        screenH: parseFloat(screen.style.height),
        contentW: parseFloat(content.style.width),
        contentH: parseFloat(content.style.height),
        hasTopStatus: Boolean(topStatus),
        statusW: parseFloat(status.style.width),
        statusOverlay: status.hasAttribute('data-overlay'),
        statusBg: getComputedStyle(status).backgroundColor,
        statusRightAligned: Math.abs(statusRect.right - screenRect.right) < 1,
        statusTopAligned: Math.abs(statusRect.top - screenRect.top) < 1,
        statusBottomAligned: Math.abs(statusRect.bottom - screenRect.bottom) < 1,
        statusText: status.textContent.trim(),
        hasCamera: Boolean(camera),
        cameraW: camera ? Math.round(camera.getBoundingClientRect().width / scale) : 0,
        cameraH: camera ? Math.round(camera.getBoundingClientRect().height / scale) : 0,
        iconCount: icons.length,
        homeH: home ? parseFloat(home.style.height) : 0,
        homeOverlay: home?.hasAttribute('data-overlay') ?? false,
        homeBg: home ? getComputedStyle(home).backgroundColor : null,
      };
    }, id);

    const assertDuoLayout = (m, { w, h, hasCamera }) => {
      assert.equal(m.screenW, w);
      assert.equal(m.screenH, h);
      assert.equal(m.contentW, w);
      assert.equal(m.contentH, h);
      assert.equal(m.hasTopStatus, false);
      assert.equal(m.statusW, 84);
      assert.equal(m.statusOverlay, true);
      assert.equal(m.statusBg, 'rgba(0, 0, 0, 0)');
      assert.equal(m.statusRightAligned, true);
      assert.equal(m.statusTopAligned, true);
      assert.equal(m.statusBottomAligned, true);
      assert.equal(m.statusText, '9:41');
      assert.equal(m.hasCamera, hasCamera);
      if (hasCamera) {
        assert.equal(m.cameraW, 20);
        assert.equal(m.cameraH, 20);
      }
      assert.equal(m.iconCount, 3);
      assert.equal(m.homeH, 34);
      assert.equal(m.homeOverlay, true);
      assert.equal(m.homeBg, 'rgba(0, 0, 0, 0)');
    };

    const clickOrientation = async label => {
      const expectedAria = label === '横屏' ? '切换为横屏' : '切换为竖屏';
      const clicked = await b.evaluate(expected => {
        const btn = document.querySelector('.ui-board-properties .ui-board-orientation-btn');
        if (!btn || btn.getAttribute('aria-label') !== expected) return false;
        btn.click();
        return true;
      }, expectedAria);
      assert.equal(clicked, true, `未找到方向按钮: ${label}`);
    };

    const verifyOrientationToggle = async ({ boardId, defaultOrientation, toggledOrientation, defaultSize, toggledSize, hasCamera }) => {
      const selectAndWaitInspector = async (expectedW, expectedOrientation, label) => {
        await b.click(`[data-board="${boardId}"] .board-title`);
        await waitFor(
          () => b.evaluate(([id, w, orientation]) => {
            const boardSelected = document.querySelector(`[data-board="${id}"]`)?.hasAttribute('data-board-selected');
            const widthInput = document.querySelector('input[aria-label="画板宽度"]');
            const btn = document.querySelector('.ui-board-properties .ui-board-orientation-btn');
            const active = btn?.dataset.orientation;
            const enabled = Boolean(btn) && btn.getAttribute('aria-disabled') !== 'true' && !btn.hasAttribute('disabled') && btn.dataset.disabled !== 'true';
            return boardSelected && widthInput?.value === String(w) && active === orientation && enabled;
          }, [boardId, expectedW, expectedOrientation]),
          label,
        );
      };

      const orientationLabel = value => (value === 'landscape' ? '横屏' : '竖屏');

      await selectAndWaitInspector(defaultSize.w, defaultOrientation, `${boardId} 默认方向属性面板`);
      assert.equal(await b.evaluate(() => Boolean(document.querySelector('[data-testid="orientation-lock-reason"]'))), false);
      assertDuoLayout(await readBoardMetrics(boardId), { ...defaultSize, hasCamera });

      // 1. 从默认方向切到另一方向并验证刷新持久化
      await clickOrientation(orientationLabel(toggledOrientation));
      await waitFor(
        () => b.evaluate(([id, expectedW]) => {
          const el = document.querySelector(`[data-board="${id}"] .device-screen`);
          return el && parseFloat(el.style.width) === expectedW;
        }, [boardId, toggledSize.w]),
        `${boardId} 切换为 ${toggledOrientation}`,
      );
      assertDuoLayout(await readBoardMetrics(boardId), { ...toggledSize, hasCamera });

      await b.call('Page.reload');
      await waitFor(
        () => b.evaluate(([id, expectedW]) => {
          const el = document.querySelector(`[data-board="${id}"] .device-screen`);
          return el && parseFloat(el.style.width) === expectedW;
        }, [boardId, toggledSize.w]),
        `${boardId} 刷新后保持 ${toggledOrientation}`,
      );
      assertDuoLayout(await readBoardMetrics(boardId), { ...toggledSize, hasCamera });

      if (!await b.query('.canvas-plane[data-mode="edit"]')) await b.click('button[aria-label="属性编辑"]');
      await b.wait('#canvas-inspector:not([inert])');
      await selectAndWaitInspector(toggledSize.w, toggledOrientation, `${boardId} 刷新后方向控件同步`);

      // 2. 切回原方向并再次验证刷新持久化
      await clickOrientation(orientationLabel(defaultOrientation));
      await waitFor(
        () => b.evaluate(([id, expectedW]) => {
          const el = document.querySelector(`[data-board="${id}"] .device-screen`);
          return el && parseFloat(el.style.width) === expectedW;
        }, [boardId, defaultSize.w]),
        `${boardId} 切回 ${defaultOrientation}`,
      );
      assertDuoLayout(await readBoardMetrics(boardId), { ...defaultSize, hasCamera });

      await b.call('Page.reload');
      await waitFor(
        () => b.evaluate(([id, expectedW]) => {
          const el = document.querySelector(`[data-board="${id}"] .device-screen`);
          return el && parseFloat(el.style.width) === expectedW;
        }, [boardId, defaultSize.w]),
        `${boardId} 切回后刷新保持 ${defaultOrientation}`,
      );
      assertDuoLayout(await readBoardMetrics(boardId), { ...defaultSize, hasCamera });

      if (!await b.query('.canvas-plane[data-mode="edit"]')) await b.click('button[aria-label="属性编辑"]');
      await b.wait('#canvas-inspector:not([inert])');
      await selectAndWaitInspector(defaultSize.w, defaultOrientation, `${boardId} 切回后方向控件同步`);
    };

    // 进入编辑模式并验证外屏与内屏均可切换横竖屏、刷新后保持且两侧状态栏/安全区一致
    if (!await b.query('.canvas-plane[data-mode="edit"]')) await b.click('button[aria-label="属性编辑"]');
    await b.wait('#canvas-inspector:not([inert])');
    await verifyOrientationToggle({
      boardId: 'duo-outer',
      defaultOrientation: 'portrait',
      toggledOrientation: 'landscape',
      defaultSize: { w: 466, h: 678 },
      toggledSize: { w: 678, h: 466 },
      hasCamera: true,
    });
    await verifyOrientationToggle({
      boardId: 'duo-unfolded',
      defaultOrientation: 'landscape',
      toggledOrientation: 'portrait',
      defaultSize: { w: 951, h: 669 },
      toggledSize: { w: 669, h: 951 },
      hasCamera: false,
    });
  });
  console.log('实测 Duo 状态栏、内容区宽度、摄像头圆点与外屏/内屏横竖屏切换及持久化全部通过');
} finally {
  if (app) await app.close();
  await removeTempDir(tempRoot);
}
