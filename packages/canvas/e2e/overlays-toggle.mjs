import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/server.mjs';
import { waitFor, withBrowser } from './cdp.mjs';

const fixture = new URL('../../../examples/schema-v0/', import.meta.url);
const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-overlays-e2e-'));
const project = path.join(temp, 'project');
const runtime = path.join(temp, 'home');
let app;
const oldHome = process.env.MIYOO_HOME;

try {
  await cp(fixture, project, { recursive: true });
  const desc = path.join(project, 'canvas');
  const layout = path.join(desc, 'layout.json');
  await writeFile(layout, (await readFile(layout, 'utf8')).replace('"focus": "cart-ready"', '"focus": "review-order"'));
  process.env.MIYOO_HOME = runtime;
  app = await start({ project, port: 0 });

  await withBrowser(path.join(temp, 'chrome'), async b => {
    const deskHideBtn = '.canvas-controls button[aria-label="隐藏侧栏和画布辅助内容"]';
    const deskShowBtn = '.canvas-controls button[aria-label="显示侧栏和画布辅助内容"]';
    const mobHideBtn = '.canvas-controls button[aria-label="隐藏连线和标注气泡"]';
    const mobShowBtn = '.canvas-controls button[aria-label="显示连线和标注气泡"]';

    const state = () => b.evaluate(() => ({
      sidebar: Boolean(document.querySelector('#desktop-scenes:not([inert])')),
      edges: document.querySelectorAll('.react-flow__edge').length,
      pins: [...document.querySelectorAll('.canvas-screen-pin')].filter(el => {
        const s = getComputedStyle(el);
        return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
      }).length,
      guides: document.querySelectorAll('.canvas-guide').length,
      pressed: document.querySelector('.canvas-controls [aria-keyshortcuts="Meta+. Tab"]')?.getAttribute('aria-pressed'),
      label: document.querySelector('.canvas-controls [aria-keyshortcuts="Meta+. Tab"]')?.getAttribute('aria-label'),
      iconPathCount: document.querySelectorAll('.canvas-controls [aria-keyshortcuts="Meta+. Tab"] svg path').length,
    }));

    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait(deskHideBtn);
    await waitFor(async () => (await state()).edges > 0 && (await state()).pins > 0, '等待初始连线与标注钉加载');

    // 1 & 2. 桌面端点击眼睛按钮隐藏，再点恢复，图标与 aria-pressed 同步
    const initial = await state();
    assert.equal(initial.sidebar, true);
    assert.equal(initial.pressed, 'false');
    assert.equal(initial.label, '隐藏侧栏和画布辅助内容');

    await b.click(deskHideBtn);
    await b.wait(deskShowBtn);
    await waitFor(async () => (await state()).edges === 0 && (await state()).pins === 0, '等待连线与标注钉隐藏');
    const hidden = await state();
    assert.equal(hidden.sidebar, false);
    assert.equal(hidden.edges, 0);
    assert.equal(hidden.pins, 0);
    assert.equal(hidden.guides, 0);
    assert.equal(hidden.pressed, 'true');
    assert.equal(hidden.label, '显示侧栏和画布辅助内容');
    assert.notEqual(hidden.iconPathCount, initial.iconPathCount);

    await b.click(deskShowBtn);
    await b.wait(deskHideBtn);
    await waitFor(async () => (await state()).edges > 0 && (await state()).pins > 0, '等待连线与标注钉恢复');
    const restored = await state();
    assert.equal(restored.sidebar, true);
    assert.ok(restored.edges > 0);
    assert.ok(restored.pins > 0);
    assert.equal(restored.pressed, 'false');
    assert.equal(restored.iconPathCount, initial.iconPathCount);

    // 3. 快捷键 ⌘. 触发效果与点击眼睛按钮一致
    await b.key('.', 4);
    await b.wait(deskShowBtn);
    assert.equal((await state()).sidebar, false);
    assert.equal((await state()).pressed, 'true');

    await b.key('.', 4);
    await b.wait(deskHideBtn);
    assert.equal((await state()).sidebar, true);
    assert.equal((await state()).pressed, 'false');

    // 4. 窄屏抽屉布局下按钮仍可用，且仅隐藏连线与标注气泡
    await b.call('Emulation.setDeviceMetricsOverride', { width: 480, height: 840, deviceScaleFactor: 1, mobile: true });
    await b.wait(mobHideBtn);
    await waitFor(async () => (await state()).edges > 0 && (await state()).pins > 0, '等待窄屏连线与标注钉加载');

    await b.click(mobHideBtn);
    await b.wait(mobShowBtn);
    await waitFor(async () => (await state()).edges === 0 && (await state()).pins === 0, '等待窄屏连线与标注钉隐藏');
    const mobHidden = await state();
    assert.equal(mobHidden.edges, 0);
    assert.equal(mobHidden.pins, 0);
    assert.equal(mobHidden.pressed, 'true');
    assert.equal(mobHidden.label, '显示连线和标注气泡');

    await b.click(mobShowBtn);
    await b.wait(mobHideBtn);

    // 5. Refs #61: 动态场景列表无“全部场景”、纯图标触发器、展开/收起持久化与悬浮不挤占画布
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await b.wait('#desktop-scenes:not([inert])');
    const navCheck = await b.evaluate(() => ({
      hasOverview: Boolean(document.querySelector('.scene-nav-overview-item')),
      items: [...document.querySelectorAll('#desktop-scenes .scene-nav-item')].map(el => el.textContent.trim()),
      dataDesktopScenes: document.querySelector('.workspace-core')?.hasAttribute('data-desktop-scenes'),
      panelPosition: getComputedStyle(document.querySelector('#desktop-scenes')).position,
    }));
    assert.equal(navCheck.hasOverview, false);
    assert.ok(navCheck.items.length > 0 && !navCheck.items.includes('全部场景'));
    assert.equal(navCheck.dataDesktopScenes, false);
    assert.equal(navCheck.panelPosition, 'absolute');

    await b.click('#desktop-scenes button[aria-label="收起场景菜单"]');
    await b.wait('#desktop-scenes[inert]');
    await b.wait('.scene-edge-trigger');
    const triggerCheck = await b.evaluate(() => ({
      text: document.querySelector('.scene-edge-trigger')?.textContent.trim(),
      hasSvg: Boolean(document.querySelector('.scene-edge-trigger svg')),
      persisted: localStorage.getItem('miyoo-scene-panel-expanded'),
    }));
    assert.equal(triggerCheck.text, '');
    assert.equal(triggerCheck.hasSvg, true);
    assert.equal(triggerCheck.persisted, 'false');

    await b.call('Page.reload', { ignoreCache: true });
    await b.wait('.scene-edge-trigger');
    assert.equal(await b.query('#desktop-scenes[inert]'), true);

    await b.click('.scene-edge-trigger');
    await b.wait('#desktop-scenes:not([inert])');
    await b.click('#desktop-scenes button[aria-label="展开场景菜单"]');
    await waitFor(async () => (await b.evaluate(() => localStorage.getItem('miyoo-scene-panel-expanded'))) === 'true', '展开状态已持久化');
    await b.call('Page.reload', { ignoreCache: true });
    await b.wait('#desktop-scenes:not([inert])');
    await waitFor(async () => (await state()).edges > 0 && (await state()).pins > 0, '等待窄屏连线与标注钉恢复');
    const mobRestored = await state();
    assert.ok(mobRestored.edges > 0);
    assert.ok(mobRestored.pins > 0);
    assert.equal(mobRestored.pressed, 'false');

    console.log('实测 工具栏眼睛按钮桌面端、快捷键与窄屏抽屉端 e2e 全部通过');
  });
} finally {
  await app?.close();
  if (oldHome === undefined) delete process.env.MIYOO_HOME;
  else process.env.MIYOO_HOME = oldHome;
  await rm(temp, { recursive: true, force: true });
}
