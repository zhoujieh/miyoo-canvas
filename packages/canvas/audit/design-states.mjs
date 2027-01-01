import { projectIdFor } from '../../server/src/project-location.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http, { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { build } from "esbuild";
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvasTools } from '../../mcp/src/server.mjs';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';
import { measureDragFrames, verifyBoardDrag, verifyBoardRebounds } from './board-drag.mjs';

export const states = ['S1', 'S2', 'S3', 'S4a', 'S4b', 'S4c', 'S5a', 'S5b', 'S6', 'S6b', 'S7', 'S8', 'S9', 'S10', 'S11', 'S13', 'S14', 'S15', 'S16', 'S17', 'S18', 'S21', 'S22'];
const dimensions = [[1440, 900], [1024, 720]];
export const themeScreens = ['S1', 'S2', 'S4a', 'S6', 'S7', 'S21', 'S22'];
const source = new URL('../test/fixtures/dense-v0/', import.meta.url);
const plane = '.canvas-plane';
const first = '[data-board="board-1"]';
const frame = first + ' iframe';
const action = label => `button[aria-label="${label}"]`;
const sheetTrigger = '[data-testid="change-sheet-trigger"]';
const sheet = '#unified-change-sheet-popover';
const inspector = '#canvas-inspector:not([inert]), .workspace-review-drawer[open]';
const draftFields = [
  { section: '外观', label: '圆角', value: '10', name: 'borderRadius' },
  { section: '填充', selector: 'input[data-style-property="color"]', value: '#344858', name: 'color' },
  { section: '填充', selector: 'input[data-style-property="backgroundColor"]', value: '#E2EEE8', name: 'backgroundColor' },
  { section: '排版', label: '字号', value: '15', name: 'fontSize' },
  { section: '排版', label: '字距', value: '0.2', name: 'letterSpacing' },
];

async function writeDocument(project, name, data) {
  await writeFile(path.join(project, 'canvas', name + '.json'), JSON.stringify({ schema: 'miyoo/0', ...data }));
}

async function openInspector(b) {
  if (!await b.query(inspector)) {
    await b.focus(plane);
    await b.key('v');
    await b.wait(plane + '[data-mode="preview"]');
    await b.click(first + ' .board-title');
  }
  await b.wait(inspector);
}

async function waitReviewPanelReady(b, { drawer = false, expectedRows } = {}) {
  await waitFor(() => b.evaluate(({ drawer, expectedRows }) => {
    const container = document.querySelector('#unified-change-sheet-popover');
    if (!container) return false;
    const panel = container;
    const title = panel?.querySelector('.ui-panel-title');
    if (!title || !title.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    const rows = [...container.querySelectorAll('[data-annotation-id]')];
    if (expectedRows !== undefined && rows.length !== expectedRows) return false;
    const list = container.querySelector('.review-sidebar-list');
    if (!list) return false;
    const avatars = [...list.querySelectorAll('.review-avatar')];
    if (!avatars.some(node => node.checkVisibility({ visibilityProperty: true, opacityProperty: true }))) return false;
    if (getComputedStyle(container).opacity !== '1' || getComputedStyle(list).opacity !== '1') return false;
    return container.getAnimations().every(animation => animation.playState !== 'running') &&
      list.getAnimations().every(animation => animation.playState !== 'running');
  }, { drawer, expectedRows }), '评审面板与列表已稳定');
}

async function chooseElement(b, number, { hover = true } = {}) {
  const selector = '#detail-' + number;
  await b.wait(frame + '[data-interactive="true"]');
  const { frameTree } = await b.call('Page.getFrameTree');
  const child = frameTree.childFrames?.find(({ frame }) => new URL(frame.url).pathname === '/inspect')?.frame;
  const expression = `JSON.stringify(document.querySelector('${selector}').getBoundingClientRect())`;
  let reply;
  if (child) {
    const { executionContextId } = await b.call('Page.createIsolatedWorld', { frameId: child.id, worldName: 'miyoo-design' });
    reply = await b.call('Runtime.evaluate', { contextId: executionContextId, returnByValue: true, expression });
  } else {
    const { targetInfos } = await b.call('Target.getTargets');
    const target = targetInfos.find(info => info.type === 'iframe' && new URL(info.url).pathname === '/inspect');
    assert.ok(target, '载入检查器示例页');
    const { sessionId } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    try {
      reply = await b.call('Runtime.evaluate', { returnByValue: true, expression }, sessionId);
    } finally {
      await b.call('Target.detachFromTarget', { sessionId });
    }
  }
  assert.equal(reply.exceptionDetails, undefined);
  const { result } = reply;
  const rect = JSON.parse(result.value);
  const point = await b.evaluate((frame, rect) => {
    const node = document.querySelector(frame);
    const bounds = node.getBoundingClientRect();
    return [bounds.left + (rect.x + Math.min(28, rect.width / 2)) * bounds.width / node.clientWidth,
      bounds.top + (rect.y + rect.height / 2) * bounds.height / node.clientHeight];
  }, frame, rect);
  // 窄屏检查器可能覆盖右半画板，使用同一行内仍可见的左侧区域。
  assert.equal(await b.evaluate((x, y) => document.elementFromPoint(x, y)?.tagName, ...point), 'IFRAME');
  await b.evaluate(() => { window.miyooDesignPick = null; });
  if (hover) {
    let step = 0;
    await waitFor(async () => {
      await b.mouse('mouseMoved', point[0] + step++ % 2, point[1], 'none');
      return b.evaluate(selector => window.miyooDesignHover === selector, selector);
    }, selector + ' 悬停');
  }
  await b.clickAt(...point);
  await waitFor(() => b.evaluate(selector => window.miyooDesignPick === selector, selector), selector + ' 点选');
  await waitFor(async () => (await b.text('.ui-panel-subtitle'))?.endsWith(' · ' + selector), selector + ' 检查器已切换');
  return rect;
}

async function canvasBackground(b) {
  return b.evaluate(() => {
    for (let y = innerHeight - 100; y > 90; y -= 40) {
      for (let x = 300; x < innerWidth - 100; x += 40) {
        const hit = document.elementFromPoint(x, y);
        if (hit?.closest('.canvas-plane') && !hit.closest('[data-board], [data-guide-id], button, [data-canvas-controls]')) return [x, y];
      }
    }
  });
}

async function verifyFollow(b, origin, inspect, context, evidence) {
  const follow = '#canvas-inspector[data-floating-side]:not([inert])';
  const fixed = '#canvas-inspector.desktop-panel--right:not([inert])';
  const ready = async () => {
    await b.wait(frame + '[data-miyoo-bridge="ready"]');
    await b.focus(plane);
    await b.click(action('属性编辑'));
    await b.wait(plane + '[data-mode="edit"]');
  };
  await ready();
  const rect = await chooseElement(b, 3);
  const geometry = () => b.evaluate((frame, rect, follow) => {
    const panel = document.querySelector(follow)?.getBoundingClientRect();
    const node = document.querySelector(frame);
    if (!panel || !node) return null;
    const bounds = node.getBoundingClientRect();
    const scale = bounds.width / node.clientWidth;
    const target = { left: bounds.left + rect.left * scale, top: bounds.top + rect.top * scale,
      right: bounds.left + rect.right * scale, bottom: bounds.top + rect.bottom * scale };
    const chrome = [...document.querySelectorAll('.canvas-controls,.workspace-topbar,.workspace-tabs,.workspace-statusbar')];
    const overlap = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    return { scale, panel: panel.toJSON(), target, adjacent: Math.abs(panel.left - target.right - 16) <= 1 &&
      Math.abs(panel.top - target.top) <= 1 && chrome.every(node => !overlap(panel, node.getBoundingClientRect())) };
  }, frame, rect, follow);
  const adjacent = async () => {
    const value = await geometry();
    return value?.adjacent && value;
  };
  const initial = await waitFor(adjacent, '#detail-3 右侧 16px').catch(async error => {
    throw new Error(error.message + ' ' + JSON.stringify(await geometry()), { cause: error });
  });
  await inspect(b, { ...context, variant: 'follow' });

  const [x, y] = await canvasBackground(b);
  await b.focus(plane);
  await b.mouse('mouseMoved', x, y, 'none');
  await b.keyEvent(' ');
  await b.wait(plane + '[data-space-pan]');
  await b.mouse('mousePressed', x, y, 'left', 1);
  await b.mouse('mouseMoved', x + 56, y - 24, 'left', 1);
  await b.mouse('mouseReleased', x + 56, y - 24);
  await b.keyEvent(' ', 0, 'keyUp');
  const panned = await waitFor(async () => {
    const value = await adjacent();
    return value && Math.abs(value.panel.left - initial.panel.left - 56) <= 1 &&
      Math.abs(value.panel.top - initial.panel.top + 24) <= 1 && value;
  }, '拖动后面板跟随移动 56 × 24px');
  await evidence?.(b, { ...context, variant: 'panned' });
  await b.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: -24, modifiers: 2 });
  await waitFor(async () => {
    const value = await adjacent();
    return value && value.scale > panned.scale && Math.abs(value.panel.left - panned.panel.left) > 1;
  }, '滚轮缩放后仍贴在元素右侧').catch(async error => {
    throw new Error(error.message + ' ' + JSON.stringify(await geometry()), { cause: error });
  });
  await evidence?.(b, { ...context, variant: 'zoomed' });

  await b.click(action('固定到右侧'));
  await b.wait(fixed + ' [aria-label="调整检查器宽度"]');
  const position = await b.evaluate(selector => document.querySelector(selector).getBoundingClientRect().right, fixed);
  assert.equal(await b.evaluate(selector => document.querySelector('.canvas-controls').getBoundingClientRect().left -
    document.querySelector(selector).getBoundingClientRect().right, fixed), 8);
  await inspect(b, { ...context, variant: 'fixed' });

  await b.call('Page.reload');
  await b.wait(plane + '[data-mode="preview"]');
  await ready();
  await b.wait(fixed + ' ' + action('取消固定'));
  await chooseElement(b, 3);
  assert.equal(await b.evaluate(selector => document.querySelector(selector).getBoundingClientRect().right, fixed), position);
  await evidence?.(b, { ...context, variant: 'restored' });
  await b.click(action('取消固定'));
  await waitFor(adjacent, '取消固定后恢复跟随');

  const [panX, panY] = await canvasBackground(b);
  const panBy = deltaX => b.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: panX, y: panY, deltaX, deltaY: 0 });
  await panBy(1500);
  await b.wait('#canvas-inspector[inert][data-floating-hidden="true"]');
  await waitFor(() => b.evaluate(() => {
    const panel = document.querySelector('#canvas-inspector');
    if (!panel) return false;
    const style = getComputedStyle(panel);
    return style.opacity === '0' && style.pointerEvents === 'none';
  }), '出视口后跟随面板淡出且不接收指针');
  await evidence?.(b, { ...context, variant: 'offscreen' });
  await panBy(-1500);
  await b.wait('#canvas-inspector:not([inert]):not([data-floating-hidden])');
  await waitFor(adjacent, '移回视口后面板重新贴在已选元素右侧');

  await b.call('Emulation.setDeviceMetricsOverride', { width: 460, height: context.height, deviceScaleFactor: 1, mobile: false });
  await b.wait('dialog.workspace-review-drawer[open]');
  assert.equal(await b.query(action('固定到右侧') + ', ' + action('取消固定')), false, '抽屉内没有图钉');
  await b.call('Emulation.setDeviceMetricsOverride', {
    width: context.width, height: context.height, deviceScaleFactor: 1, mobile: false,
  });
}

async function expandSection(b, title) {
  const closed = `.canvas-inspector-section[aria-label="${title}"] button.ui-section-header[aria-expanded="false"]`;
  if (await b.query(closed)) {
    await b.click(closed);
    await b.wait(`.canvas-inspector-section[aria-label="${title}"] button.ui-section-header[aria-expanded="true"]`);
  }
}

async function resolveFieldSelector(b, { selector, label }) {
  if (selector) return selector;
  return waitFor(() => b.evaluate(expected => {
    const input = [...document.querySelectorAll('input')].find(node =>
      [...(node.labels ?? [])].some(lbl => lbl.textContent.trim() === expected));
    return input?.id && '#' + CSS.escape(input.id);
  }, label), label + ' 输入框');
}

async function editDrafts(b, reopen) {
  await b.wait(frame + '[data-miyoo-bridge="ready"]');
  await b.focus(plane);
  await b.click(action('属性编辑'));
  await b.wait(plane + '[data-mode="edit"]');
  for (let number = 1; number <= 6; number++) {
    await chooseElement(b, number);
    const fields = number < 6 ? draftFields.slice(0, 4) : draftFields;
    for (const entry of fields) {
      await expandSection(b, entry.section);
      const input = await resolveFieldSelector(b, entry);
      await b.wait(input);
      await b.point(input);
      await b.fill(input, entry.value);
      await b.key('Tab');
      await waitFor(() => b.evaluate((input, value) => document.querySelector(input)?.value === value, input, entry.value), entry.name);
    }
  }
  await b.focus(plane);
  await b.key('v');
  await b.wait(plane + '[data-mode="preview"]');
  await b.click(sheetTrigger);
  const headings = () => b.evaluate(() => [...document.querySelectorAll('[data-draft-heading]')].map(row =>
    [row.dataset.draftHeading, row.textContent, row.closest('.change-sheet-element-group').querySelectorAll('[data-change-item-id^="style:"]').length]));
  await waitFor(async () => {
    const entries = await headings();
    return entries.length === 6 && entries.reduce((n, row) => n + row[2], 0) === 25;
  }, '25 项属性与 6 个元素');
  const before = await headings();
  assert.deepEqual(before.map(row => row[2]).sort(), [4, 4, 4, 4, 4, 5]);
  assert.ok(await b.evaluate(() => {
    const buttons = [...document.querySelectorAll('.change-sheet-footer button')];
    return buttons.map(button => button.textContent.trim()).join('、') === '清空未发送样式、通知 Agent 修改' &&
      buttons.every(button => {
        const box = button.getBoundingClientRect();
        return button.scrollWidth <= button.clientWidth && button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      });
  }), '清空草稿和唯一交付操作文字完整、可点击');
  if (reopen) {
    await b.click(sheetTrigger);
    assert.equal(await b.query(sheet), false);
    await b.click(sheetTrigger);
    await b.wait(sheet);
    assert.deepEqual(await headings(), before, '重新展开后仍是原有六个元素的同一份修改单');
  }
}

async function verifySlice(b, state, width, height) {
  if (!await b.query(plane + '[data-density]')) return;
  const visuals = await b.evaluate(() => {
    const shown = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
    const visible = selector => [...document.querySelectorAll(selector)].filter(shown);
    const panel = selector => document.querySelector(selector)?.getBoundingClientRect().toJSON();
    return {
      nav: panel('#desktop-scenes:not([inert]) [data-design-panel]'),
      inspector: panel('.ui-inspector-empty'),
      tools: panel('.canvas-controls'),
      edges: visible('path.flow-link[data-link-from], [data-link-from] > path.flow-link:first-child').length,
      labels: visible('.flow-link-label').filter(label => getComputedStyle(label.closest('.flow-link-label-frame')).opacity === '1').length,
      subtitles: visible('.board-subtitle').length,
      attribution: visible('.react-flow__attribution').length,
      projectTitle: document.querySelector('.workspace-title').textContent,
      duplicate: document.querySelector('.workspace-scene-heading')?.textContent,
      // 连接状态已迁入画布工具栏的修改单触发器（左下状态栏不再渲染连接文案，文案「服务已连接」已移除）。
      connection: document.querySelector('[data-testid="change-sheet-trigger"]')?.dataset.connected,
    };
  });
  assert.equal(visuals.attribution, 0, '画布水印隐藏');
  assert.equal(visuals.connection, 'true', '工具栏连接状态为已连接');
  assert.ok(!visuals.duplicate?.includes(visuals.projectTitle), '项目标题只显示在左上入口');
  if (state === 'S1') {
    assert.equal(visuals.nav, undefined);
    assert.ok(visuals.edges > 0, '仅收起导航，连线仍存在');
    assert.equal(visuals.labels, 0);
    assert.equal(visuals.subtitles, 0);
    const hover = await b.evaluate(() => {
      for (const track of document.querySelectorAll('.flow-link-hover-track')) {
        const position = track.getPointAtLength(track.getTotalLength() / 2).matrixTransform(track.getScreenCTM());
        if (document.elementFromPoint(position.x, position.y) === track) return [position.x, position.y];
      }
    });
    assert.ok(hover, '找到可悬停连线');
    await b.mouse('mouseMoved', ...hover, 'none');
    await waitFor(() => b.evaluate(() => [...document.querySelectorAll('.flow-link-label')]
      .some(label => getComputedStyle(label.closest('.flow-link-label-frame')).opacity === '1')), '悬停连线显示标签');
    await b.mouse('mouseMoved', width / 2, height - 60, 'none');
    assert.equal(await b.evaluate(() => {
      const label = document.querySelector('.flow-link-label');
      if (!label) return false;
      label.focus();
      const shown = document.activeElement === label && getComputedStyle(label.closest('.flow-link-label-frame')).opacity === '1';
      label.blur();
      return shown;
    }), true, '概览档的标签可聚焦');
  }
  if (state === 'S2') {
    assert.equal(Math.round(visuals.nav.width), 240, '导航默认宽度 240px');
    assert.ok(visuals.labels > 0 && visuals.subtitles > 0, '工作档显示标签和副标题');
  }
  if (state === 'S7') {
    assert.equal(visuals.inspector, undefined, '无画板不占用检查器空间');
    assert.equal(await b.query(sheet + ', ' + sheetTrigger + ', .ui-empty-footer-action'), false);
    assert.ok(await b.evaluate(() => {
      const button = document.querySelector('[data-testid="comment-author-chip"] button');
      const r = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    }), '零修改仍可设置作者');
  }
}

// Try the actual hover track or arrow, including routes mostly outside the viewport.
export async function hoverDesignLink(browser, id) {
  const point = await browser.evaluate(id => {
    const edge = document.querySelector(`.react-flow__edge[data-id="${CSS.escape(id)}"]`);
    const targets = [edge?.querySelector(".flow-link-hover-track"),
      document.querySelector(`[data-link-adornment="${CSS.escape(id)}"] .flow-link-hit`)];
    for (const target of targets.filter(Boolean)) {
      const matrix = target.getScreenCTM(), length = target.getTotalLength();
      const steps = Math.ceil(length * Math.abs(matrix.a) / 3);
      for (let i = 0; i <= steps; i++) {
        const p = target.getPointAtLength(length * i / steps).matrixTransform(matrix);
        // 紧邻连线的命中轨迹可能覆盖中心线，继续寻找仍可命中的描边像素。
        for (const [dx, dy] of [[0, 0], [0, -4], [0, 4], [-4, 0], [4, 0], [0, -5], [0, 5], [-5, 0], [5, 0]]) {
          const x = Math.round(p.x + dx), y = Math.round(p.y + dy);
          if (document.elementFromPoint(x, y) === target) return [x, y];
        }
      }
    }
  }, id);
  if (!point) return false;
  await browser.mouse("mouseMoved", ...point, "none");
  await browser.evaluate(() => new Promise(requestAnimationFrame));
  return browser.evaluate(id => {
    const label = document.querySelector(`.react-flow__edge[data-id="${CSS.escape(id)}"] .flow-link-label`);
    if (!label || !label.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    const { left, right, top, bottom } = label.getBoundingClientRect();
    return left < innerWidth && right > 0 && top < innerHeight && bottom > 0;
  }, id);
}

async function verifyFollowLink(b, state) {
  const edge = '[data-link-from="board-1"][data-link-to="board-2"]';
  const arrow = '[data-link-adornment="link-1"] .flow-link-hit';
  if (state === 'S1') {
    const result = await b.evaluate(selector => {
      const hit = document.querySelector(selector);
      const length = hit.getTotalLength(), matrix = hit.getScreenCTM();
      const width = parseFloat(getComputedStyle(hit).strokeWidth) * Math.hypot(matrix.a, matrix.b);
      const [start, tip, end] = [0, length / 2, length].map(offset => hit.getPointAtLength(offset).matrixTransform(matrix));
      function distance(a, b, x, y) {
        const dx = b.x - a.x, dy = b.y - a.y;
        const t = Math.min(1, Math.max(0, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy)));
        return Math.hypot(x - a.x - t * dx, y - a.y - t * dy);
      }
      // 最小距离大于实际线宽，鼠标只能命中透明的 12px 区域。
      for (let x = Math.floor(tip.x) - 12; x < tip.x; x++) {
        for (let y = Math.round(tip.y) - 10; y <= Math.round(tip.y) + 10; y++) {
          const offset = Math.min(distance(start, tip, x, y), distance(tip, end, x, y));
          if (offset > 2 && document.elementFromPoint(x, y) === hit) return { point: [x, y], width };
        }
      }
      return { width, tip: tip.toJSON(), hit: document.elementFromPoint(tip.x, tip.y)?.outerHTML.slice(0, 250) };
    }, arrow);
    assert.ok(Math.abs(result.width - 12) < 0.01, '箭头透明命中区屏幕宽度为 12px');
    assert.ok(result.point, '箭头旁的 12px 透明区域可独立命中 ' + JSON.stringify(result));
    await b.clickAt(...result.point);
  } else {
    await b.click(edge + ' .flow-link-label');
  }
  await b.wait('[data-board="board-2"] .board-title[aria-pressed="true"]');
  console.log(state === 'S1' ? '实测 概览档箭头命中后跳转' : '实测 工作档标签点击后跳转');
}

export async function verifyBoardContent(b, { snapshotOnly = false } = {}) {
  const boards = await waitFor(() => b.evaluate((plane, snapshotOnly) => {
    const rect = document.querySelector(plane).getBoundingClientRect();
    const bounds = { left: Math.max(0, rect.left), right: Math.min(innerWidth, rect.right),
      top: Math.max(0, rect.top), bottom: Math.min(innerHeight, rect.bottom) };
    const visible = [...document.querySelectorAll('.device-content')].flatMap(node => {
      const r = node.getBoundingClientRect();
      const left = Math.ceil(Math.max(bounds.left, r.left) + 2);
      const right = Math.floor(Math.min(bounds.right, r.right) - 2);
      const top = Math.ceil(Math.max(bounds.top, r.top) + 2);
      const bottom = Math.floor(Math.min(bounds.bottom, r.bottom) - 2);
      if (left >= right || top >= bottom) return [];
      const live = node.querySelector('iframe');
      const img = node.querySelector('.board-image');
      const rendered = live?.checkVisibility({ visibilityProperty: true }) ? 'live' :
        img?.complete && img.naturalWidth ? img.dataset.contentState ?? 'image' : null;
      return [{ id: node.closest('[data-board]').dataset.board, left, right, top, bottom, rendered,
        selected: node.closest('[data-board-surface]').dataset.selected === 'true',
        interactive: live && getComputedStyle(live).pointerEvents !== 'none' }];
    });
    if (!visible.length || visible.some(board => !board.rendered || board.selected || board.interactive ||
      (snapshotOnly && board.rendered === 'live'))) return;
    if (!visible.some(board => board.rendered === (snapshotOnly ? 'snapshot' : 'live'))) return;
    return visible;
  }, plane, snapshotOnly), '视口内未选中画板显示真实内容');
  const { data } = await b.call('Page.captureScreenshot', { format: 'png' });
  const blank = await b.evaluate(async (data, boards) => {
    const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(image.width, image.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(image, 0, 0);
    image.close();
    return boards.filter(({ left, top, right, bottom }) => {
      const pixels = ctx.getImageData(left, top, right - left, bottom - top).data;
      for (let i = 4; i < pixels.length; i += 4) {
        if (Math.abs(pixels[i] - pixels[0]) >= 12 || Math.abs(pixels[i + 1] - pixels[1]) >= 12 ||
          Math.abs(pixels[i + 2] - pixels[2]) >= 12) return false;
      }
      return true;
    }).map(({ id }) => id);
  }, data, boards);
  return { visible: boards.map(({ id, rendered }) => ({ id, rendered })), blank };
}

async function verifyFirstPick(b) {
  await b.focus(plane);
  await b.click(action('属性编辑'));
  await b.wait(plane + '[data-mode="edit"]');
  await b.evaluate(selector => { window.miyooBeforePick = document.querySelector(selector); }, frame);
  await b.click(first + ' .board-title');
  await chooseElement(b, 1, { hover: false });
  assert.equal(await b.evaluate(selector => document.querySelector(selector) === window.miyooBeforePick, frame), true,
    '选中和第一次元素点击保持同一个 iframe');
  await b.focus(plane);
  await b.key('v');
  await b.wait(plane + '[data-mode="preview"]');
  await waitFor(async () => !await b.query(inspector), '元素点选后恢复预览机位');
}

function cameraFor(state, width, scale) {
  const positions = {
    S1: [width === 1440 ? 166 : 46, width === 1440 ? 96 : 88, 0.35, ':overview'], S2: [285, 97, 0.8, ':overview'],
    S3: [335, 75, 1.6, 'flow-1'], S4a: [295, 85, 0.8, 'flow-1'], S4b: [295, 85, 0.8, 'flow-1'],
    S4c: [295, 85, 0.8, 'flow-1'], S5a: [295, 85, 0.8, 'flow-1'], S5b: [295, 85, 0.8, 'flow-1'],
    S6: [290, 80, 0.8, 'flow-1'], S6b: [290, 80, 0.8, 'flow-1'], S7: [0, 0, 0.8, ':overview'],
    S8: [300, 100, 0.8, 'flow-1'], S9: [290, 80, 0.8, 'flow-1'],
    S10: [295, 85, 0.8, 'flow-1'], S11: [295, 32, 0.8, 'flow-1'],
    S13: [285, 97, 0.8, ':overview'], S14: [290, 80, 0.8, 'flow-1'],
    S15: [285, 84, width === 1440 ? 0.625 : 0.5, 'flow-1'],
    S19: [320, 82, 0.7, 'flow-1'],
    S16: [290, 80, 0.8, 'flow-1'], S17: [295, 85, 0.8, 'flow-1'],
    S18: [scale === 2 ? 105 : 270, 84, 1, 'flow-1'],
    S21: [295, 85, 0.8, 'flow-1'],
    S22: [295, 85, 0.8, 'flow-1'],
  };
  const [x, y, zoom, sceneId] = positions[state];
  return { sceneId, views: { [sceneId]: { x, y, zoom: scale ?? zoom } } };
}

// 保留实际定位、图层与裁切，只替换画布背板再读浏览器像素。
export async function sampleOriginalGlassEdges(browser, selectors, capture) {
  const probes = await browser.evaluate(selectors => {
    const modal = [...document.querySelectorAll('dialog:modal')].at(-1);
    const excluded = '.canvas-grid, .flow-viewport, .canvas-guides, .canvas-pin-layer, [data-agent-cursor]';
    const nodes = [...document.querySelectorAll(selectors)].filter(node =>
      (!modal || modal.contains(node)) && !node.closest('[inert], [hidden]') &&
      node.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
    const surfaces = nodes.map(node => ({ node, rect: node.getBoundingClientRect() }));
    return surfaces.flatMap(({ node, rect }) => {
      const { left, right, top, bottom, width, height } = rect;
      if (!width || !height || right <= 0 || bottom <= 0 || left >= innerWidth || top >= innerHeight) return [];
      const rays = [
        ['left', left, top + height / 2, 1, 0], ['right', right, top + height / 2, -1, 0],
        ['top', left + width / 2, top, 0, 1], ['bottom', left + width / 2, bottom, 0, -1],
      ].flatMap(([side, x, y, dx, dy]) => {
        if (x < 3 || x > innerWidth - 3 || y < 3 || y > innerHeight - 3) return [];
        const hit = document.elementFromPoint(x + dx * 4, y + dy * 4);
        if (getComputedStyle(node).pointerEvents !== 'none' && !node.contains(hit) && !hit?.closest(excluded)) return [];
        const obscured = surfaces.some(({ node: adjacent, rect: bounds }) => {
          if (node === adjacent || adjacent.contains(node) || node.contains(adjacent)) return false;
          return [0, 3, 6].some(offset => {
            const px = x - dx * offset, py = y - dy * offset;
            return px > bounds.left && px < bounds.right && py > bounds.top && py < bounds.bottom;
          });
        });
        if (obscured) return [];
        let bareFace = true;
        for (let child = hit; child !== node && node.contains(child); child = child.parentElement) {
          const style = getComputedStyle(child);
          if (style.backgroundColor !== 'rgba(0, 0, 0, 0)' || style.backgroundImage !== 'none') bareFace = false;
        }
        return [{ side, x, y, dx, dy, bareFace }];
      });
      return rays.length ? [{ surface: node.classList.contains('ui-tool-capsule') && node.closest('.canvas-controls')
        ? 'canvas-controls capsule' : node.classList[0] || node.localName, rays }] : [];
    });
  }, selectors);
  const results = [];
  try {
    for (const [name, background] of [['canvas', 'var(--colors-canvas)'], ['white', '#fff'], ['black', '#000']]) {
      await browser.evaluate(background => {
        let style = document.getElementById('design-original-edge-probe');
        if (!style) {
          style = Object.assign(document.createElement('style'), { id: 'design-original-edge-probe' });
          document.head.append(style);
        }
        style.textContent = `html:root, .workspace, .canvas-plane { background: ${background} !important; }
          .workspace-core, dialog::backdrop { background: transparent !important; }
          .canvas-grid, .flow-viewport, .canvas-guides, .canvas-pin-layer, [data-agent-cursor] { opacity: 0 !important; }`;
      }, background);
      const { data } = await browser.call('Page.captureScreenshot', { format: 'png' });
      if (capture && name === 'black') await writeFile(capture, Buffer.from(data, 'base64'));
      results.push(...await browser.evaluate(async (data, probes, name) => {
        const pixels = Uint8Array.from(atob(data), char => char.charCodeAt(0));
        const image = await createImageBitmap(new Blob([pixels], { type: 'image/png' }));
        const canvas = new OffscreenCanvas(image.width, image.height);
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(image, 0, 0);
        image.close();
        const linear = n => n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
        const luminance = (x, y) => [...context.getImageData(x, y, 1, 1).data].slice(0, 3)
          .reduce((sum, value, index) => sum + linear(value / 255) * [0.2126, 0.7152, 0.0722][index], 0);
        // 统一背板的远处参照取左上角，避免沿射线读到相邻控件。
        const background = luminance(0, 0);
        const contrast = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        return probes.map(({ surface, rays }) => {
          const readings = rays.map(({ side, x, y, dx, dy, bareFace }) => {
            const at = (offset, exterior = false) => {
              const px = Math.floor(x + offset * dx), py = Math.floor(y + offset * dy);
              if (px < 0 || py < 0 || px >= canvas.width || py >= canvas.height) return null;
              const inward = (px + 0.5 - x) * dx + (py + 0.5 - y) * dy;
              if (exterior && (inward > 0 || inward < -6)) return null;
              return luminance(px, py);
            };
            const exterior = Array.from({ length: 25 }, (_, index) => at(-index / 4, true))
              .filter(value => value !== null);
            const face = bareFace ? at(4) : null;
            return [side, {
              face: face !== null && exterior.length ? contrast(face, exterior[0]) : 0,
              edge: Math.max(0, ...exterior.map(value => contrast(value, background))),
            }];
          });
          return {
            name, surface,
            faces: Object.fromEntries(readings.map(([side, reading]) => [side, reading.face])),
            edges: Object.fromEntries(readings.map(([side, reading]) => [side, reading.edge])),
          };
        });
      }, data, probes, name));
    }
    return results;
  } finally {
    await browser.evaluate(() => document.getElementById('design-original-edge-probe')?.remove());
  }
}

// 400% 超出产品相机上限，只在专用普查构建中放宽上限。
async function buildLinkZoomProbe() {
  const root = new URL("../", import.meta.url);
  const limits = {
    "flow-adapter.jsx": ["const maximumZoom = 2;", "const maximumZoom = 4;"],
    "camera-session.mjs": ["value.zoom <= 2", "value.zoom <= 4"],
  };
  const { outputFiles } = await build({
    absWorkingDir: fileURLToPath(root), entryPoints: ["src/workspace.jsx"], bundle: true,
    publicPath: "/ui", loader: { ".svg": "file", ".woff2": "file", ".woff": "file", ".ttf": "file" },
    outfile: "dist/workspace.js", write: false,
    plugins: [{ name: "design-link-zoom", setup(builder) {
      builder.onLoad({ filter: /(?:flow-adapter\.jsx|camera-session\.mjs)$/ }, async ({ path: filename }) => {
        const [before, after] = limits[path.basename(filename)];
        const contents = await readFile(filename, "utf8");
        assert.ok(contents.includes(before), "连线普查相机上限探针须匹配生产源码");
        return { contents: contents.replace(before, after), loader: filename.endsWith(".jsx") ? "jsx" : "js" };
      });
    } }],
  });
  return outputFiles.find(file => path.basename(file.path) === "workspace.js").contents;
}

export async function runLinkZoomStates(output, inspect, { theme = "light", zooms = [0.09, 0.25, 0.5, 1, 2, 4] } = {}) {
  const probe = zooms.includes(4) ? await buildLinkZoomProbe() : undefined;
  await runDesignStates(output, inspect, ["S2"], { theme, sizes: [[1440, 900]], linkZooms: zooms, linkZoomProbe: probe });
}

export async function runSelectionLabelZoomStates(output, inspect, { theme = "light", zooms = [0.25, 1, 4] } = {}) {
  const probe = zooms.includes(4) ? await buildLinkZoomProbe() : undefined;
  await runDesignStates(output, inspect, ["S2"], { theme, sizes: [[1440, 900]], selectionLabelZooms: zooms, linkZoomProbe: probe });
}

export async function runDesignStates(output, inspect, selected = states, options = {}) {
  const standard = selected.filter(state => state !== 'S18' && state !== 'S22');
  if (standard.length) await runDesignSession(output, inspect, standard, options);
  if (selected.includes('S18')) {
    for (const cameraZoom of [0.25, 0.42, 1, 2]) {
      await runDesignSession(output, inspect, ['S18'], { ...options, cameraZoom, sizes: [[1440, 900]], drawers: false });
    }
  }
  if (selected.includes('S22')) {
    await runDesignSession(output, inspect, ['S22'], options);
  }
}

async function runDesignSession(output, inspect, selected, {
  theme = 'light', sizes = dimensions, drawers = false, evidence, cameraZoom, verifyLinks = false, linkZooms, selectionLabelZooms, linkZoomProbe, panelVariants = false, dragChecks = false, measureDragPerformance = dragChecks, captureDrag, reboundChecks = false, verifyBoards = false, performanceFixture, edgeStripFixture = false, loadingFixture, posterFixture = false, motionPreference = 'reduce', motionDrag,
} = {}) {
  const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-design-runtime-'));
  const project = path.join(temporary, 'dense');
  const empty = path.join(temporary, 'empty');
  const profile = path.join(temporary, 'profile');
  const upstream = createServer(async (request, response) => {
    if (linkZoomProbe && request.url === "/link-zoom.js") {
      return response.writeHead(200, { "Content-Type": "text/javascript" }).end(linkZoomProbe);
    }
    if (new URL(request.url, 'http://localhost').pathname !== '/inspect') return response.writeHead(404).end();
    if (posterFixture) return response.writeHead(503).end();
    if (loadingFixture || selected.includes('S19')) await new Promise(resolve => setTimeout(resolve, 2500));
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(await readFile(new URL('inspect.html', source)));
  });
  let app, blank;
  try {
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    await Promise.all([cp(new URL('canvas/', source), path.join(project, 'canvas'), { recursive: true }),
      mkdir(path.join(empty, 'canvas'), { recursive: true }), mkdir(profile)]);
    const canvas = JSON.parse(await readFile(new URL('canvas/canvas.json', source)));
    canvas.groups.find(group => group.id === 'flow-1').navIcon = 'icon-daohang';
    for (const [index, board] of canvas.scenes.slice(0, performanceFixture?.urlBoards ?? (verifyBoards ? 5 : 1)).entries()) {
      if (posterFixture && index === 0) board.poster = board.source.src;
      else delete board.poster;
      board.source = { kind: 'url', service: 'design', path: index ? '/inspect?board=' + board.id : '/inspect' };
    }
    if (selected.includes('S22')) {
      canvas.scenes[0].device = 'iphone-14';
      canvas.scenes[0].context = {
        host: 'app-ios',
        tabBar: {
          items: [
            { id: 'home', label: '首页', icon: 'LayoutGrid', path: '/inspect' },
            { id: 'bag', label: '购物袋', icon: 'ShoppingBag', path: '/inspect?tab=bag' },
            { id: 'me', label: '我的', icon: 'User' },
          ],
          active: 'home',
        },
      };
    }
    if (selected.includes('S18')) {
      const layout = JSON.parse(await readFile(new URL('canvas/layout.json', source)));
      const [wide, narrow] = canvas.scenes;
      wide.title = '配送方式与多件商品分批交付时段说明';
      narrow.title = '偏远地区配送限制补充说明';
      narrow.device = { w: 224, h: 400 };
      layout.nodes[wide.id] = { x: 0, y: 60 };
      layout.nodes[narrow.id] = { x: 435, y: 60 };
      await writeDocument(project, 'layout', layout);
    }
    if (edgeStripFixture) {
      const layout = JSON.parse(await readFile(new URL('canvas/layout.json', source)));
      canvas.scenes.forEach((board, index) => {
        layout.nodes[board.id] = [{ x: 1416, y: 194 }, { x: 776, y: -372 }, { x: 724, y: 876 }][index] ??
          { x: 4400 + index * 400, y: 800 };
        if (index < 3) board.parent = 'flow-1';
      });
      await writeDocument(project, 'layout', layout);
    }
    if (performanceFixture) {
      const layout = JSON.parse(await readFile(new URL('canvas/layout.json', source)));
      canvas.scenes.forEach((board, index) => {
        board.parent = 'flow-1';
        layout.nodes[board.id] = { x: 32 + index % 5 * 346, y: 90 + Math.floor(index / 5) * 443 };
      });
      await writeDocument(project, 'layout', layout);
    }
    await Promise.all([
      writeDocument(project, 'canvas', canvas), writeDocument(empty, 'canvas', { title: '空项目', scenes: [] }),
      writeFile(path.join(profile, 'profile.json'), JSON.stringify({ schema: 'miyoo/0', id: projectIdFor(await realpath(project)),
        services: [{ id: 'design', origin: `http://127.0.0.1:${upstream.address().port}` }],
        ...(performanceFixture?.policy && { policy: { liveBudget: performanceFixture.policy } }),
      })),
    ]);
    const auditHome = path.join(temporary, 'miyoo-home');
    app = await start({ port: 0, lock: true, miyooHome: auditHome, project, profile }); blank = await start({ port: 0, lock: true, miyooHome: auditHome, project: empty });
    const tools = createCanvasTools({ project, server: app.origin, miyooHomeDir: auditHome, agentId: null, sessionId: null }); const fetchPageHtml = targetUrl => new Promise((resolve, reject) => { const u = new URL(targetUrl); http.request({ host: '127.0.0.1', port: Number(u.port), path: u.pathname + u.search, method: 'GET', agent: false, headers: { Host: u.host, Connection: 'close', Accept: 'text/html', 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'same-origin' } }, res => { const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8'))); }).on('error', reject).end(); });
    const apps = await Promise.all([app, blank].map(async server => {
      const response = await fetch(server.origin + '/' + server.slug + '/api/canvas');
      const data = await response.json();
      assert.equal(response.status, 200, JSON.stringify(data.diagnostics));
      return { origin: server.origin + '/' + server.slug, scope: data.scope };
    }));
    await withBrowser(path.join(temporary, 'chrome'), async b => {
      await b.call('Network.enable');
      await b.call('Page.addScriptToEvaluateOnNewDocument', { source: '(' + function () {
        if (window !== window.top) return;
        window.addEventListener('message', event => {
          if (event.data?.channel !== 'miyoo-bridge/1' || event.source !== document.querySelector('[data-board="board-1"] iframe')?.contentWindow) return;
          if (event.data.type === 'inspect-hover') window.miyooDesignHover = event.data.element?.selector;
          if (event.data.type === 'inspect-select') window.miyooDesignPick = event.data.element?.selector;
        });
      }.toString() + ')();' });
      if (linkZooms) {
        const { origin, scope } = apps[0];
        const [width, height] = sizes[0];
        await b.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
        await b.call("Emulation.setEmulatedMedia", { features: [
          { name: "prefers-reduced-motion", value: "reduce" }, { name: "prefers-color-scheme", value: theme },
        ] });
        await b.call("Page.setBypassCSP", { enabled: true });
        // 用生产页面机位把同一对互连端口放在视口中央，400% 单独加载探针脚本。
        const html = await fetchPageHtml(origin + '/');
        const probeURL = "http://127.0.0.1:" + upstream.address().port + "/link-zoom.js";
        for (const zoom of linkZooms) {
          await b.call("Page.navigate", { url: origin + "/link-zoom-fixture" });
          await waitFor(() => b.evaluate(url => location.href === url, origin + "/link-zoom-fixture"), "连线量测入口");
          await b.evaluate((scope, zoom, html, probeURL) => {
            localStorage.removeItem("miyoo-theme");
            localStorage.setItem("miyoo-canvas-view:" + scope, JSON.stringify({ sceneId: "flow-1",
              views: { "flow-1": { x: 720 - 439 * zoom, y: 450 - 272 * zoom, zoom } } }));
            document.open();
            document.write(zoom === 4 ? html.replace("/ui/workspace.js", probeURL) : html);
            document.close();
            window.addEventListener('message', event => {
              if (event.data?.channel !== 'miyoo-bridge/1' || event.source !== document.querySelector('[data-board="board-1"] iframe')?.contentWindow) return;
              if (event.data.type === 'inspect-hover') window.miyooDesignHover = event.data.element?.selector;
              if (event.data.type === 'inspect-select') window.miyooDesignPick = event.data.element?.selector;
            });
          }, scope, zoom, html, probeURL);
          await waitFor(async () => (await b.text(".workspace-zoom"))?.trim() === Math.round(zoom * 100) + "%", "连线量测缩放 " + zoom);
          await b.wait(".react-flow__edge[data-id=link-1] path.flow-link");
          await b.evaluate(async () => { await document.fonts.ready; await new Promise(requestAnimationFrame); });
          await inspect(b, { state: "link-zoom", width, height, theme, zoom, output });
        }
        return;
      }
      if (selectionLabelZooms) {
        const { origin, scope } = apps[0];
        const [width, height] = sizes[0];
        await b.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
        await b.call("Emulation.setEmulatedMedia", { features: [
          { name: "prefers-reduced-motion", value: "reduce" }, { name: "prefers-color-scheme", value: theme },
        ] });
        await b.call("Page.setBypassCSP", { enabled: true });
        const html = await fetchPageHtml(origin + '/');
        const probeURL = "http://127.0.0.1:" + upstream.address().port + "/link-zoom.js";
        for (const zoom of selectionLabelZooms) {
          await b.call("Page.navigate", { url: origin + "/selection-label-zoom-fixture" });
          await waitFor(() => b.evaluate(url => location.href === url, origin + "/selection-label-zoom-fixture"), "选中标签量测入口");
          await b.evaluate((scope, zoom, html, probeURL) => {
            localStorage.removeItem("miyoo-theme");
            localStorage.setItem("miyoo-canvas-view:" + scope, JSON.stringify({ sceneId: "flow-1",
              views: { "flow-1": { x: 720 - 184 * zoom, y: 450 - 222 * zoom, zoom } } }));
            document.open();
            document.write(zoom === 4 ? html.replace("/ui/workspace.js", probeURL) : html);
            document.close();
            window.addEventListener('message', event => {
              if (event.data?.channel !== 'miyoo-bridge/1' || event.source !== document.querySelector('[data-board="board-1"] iframe')?.contentWindow) return;
              if (event.data.type === 'inspect-hover') window.miyooDesignHover = event.data.element?.selector;
              if (event.data.type === 'inspect-select') window.miyooDesignPick = event.data.element?.selector;
            });
          }, scope, zoom, html, probeURL);
          await waitFor(async () => (await b.text(".workspace-zoom"))?.trim() === Math.round(zoom * 100) + "%", "选中标签量测缩放 " + zoom);
          const board = '[data-board="board-1"]';
          await b.wait(board + ' .board-title');
          await b.click(board + ' .board-title');
          await b.click(action('属性编辑'));
          await b.wait('.canvas-plane[data-mode="edit"]');
          await chooseElement(b, 1, { hover: false });
          await b.evaluate(async () => { await document.fonts.ready; await new Promise(requestAnimationFrame); });
          await inspect(b, { state: "selection-label-zoom", width, height, theme, zoom, board, output });
        }
        return;
      }
      const layouts = sizes.map(([width, height]) => ({ width, height, drawer: false }));
      if (selected.includes('S13') && !sizes.some(([width]) => width === 560)) layouts.push({ width: 560, height: 720, drawer: false });
      if (drawers) layouts.push({ width: 1024, height: 720, drawer: true });
      for (const { width, height, drawer } of layouts) {
        await b.call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
        for (const state of selected) {
          if (width === 560 && !['S13', 'S19'].includes(state)) continue;
          if (['S11', 'S14'].includes(state) && width !== 1440) continue;
          if (state === 'S13' && ![1440, 560].includes(width)) continue;
          if (drawer && !['S2', 'S4c', 'S5a', 'S6', 'S21', 'S22'].includes(state)) continue;
          try {
            await b.call('Emulation.setEmulatedMedia', { features: [
              { name: 'prefers-reduced-motion', value: motionPreference }, { name: 'prefers-color-scheme', value: theme },
            ] });
            const { scope, origin } = apps[state === 'S7' ? 1 : 0];
            const key = 'miyoo-canvas-view:' + scope;
            const camera = edgeStripFixture ? { sceneId: 'flow-1', views: { 'flow-1': { x: 0, y: 0, zoom: 1 } } }
              : performanceFixture ? { sceneId: ':overview', views: { ':overview': { x: 85, y: 35, zoom: 1 } } }
              : cameraFor(state, width, cameraZoom);
            const add = await b.call('Page.addScriptToEvaluateOnNewDocument', {
              source: `if (window === window.top) {
                localStorage.removeItem('miyoo-theme');
                localStorage.removeItem('miyoo-scene-groups');
                localStorage.removeItem('miyoo-inspector-groups');
                localStorage.removeItem('miyoo-board-property-groups');
                localStorage.removeItem('miyoo-inspector-pinned-v2');
                localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(JSON.stringify(camera))});
                if (${state === 'S19' || reboundChecks}) {
                  window.EventSource = class extends EventSource {
                    constructor(url) { super(url); window.p20Events = this; }
                  };
                }
                if (${Boolean(loadingFixture)}) {
                  new MutationObserver(() => {
                    if (document.querySelector('[data-board="board-1"] [data-content-state="failed"]')) {
                      window.miyooLoadingFailed = true;
                    }
                  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-content-state'] });
                }
                if (${drawer}) {
                  const matchMedia = window.matchMedia.bind(window);
                  let useDrawer = ${state !== 'S5a'};
                  window.matchMedia = query => {
                    const result = matchMedia(query);
                    // 在同一视口切换到触控设备的抽屉分支，保留 CDP 鼠标驱动。
                    if (query.includes('(any-pointer: coarse)')) {
                      Object.defineProperty(result, 'matches', { get: () => useDrawer });
                      window.miyooOpenDesignDrawer = () => {
                        useDrawer = true;
                        result.dispatchEvent(new Event('change'));
                      };
                    }
                    return result;
                  };
                }
              }`,
            });
            // 每个审计样本从同一份临时示例开始，避免前一机位的持久化草稿混入。
            await rm(path.join(project, 'canvas', 'changes.json'), { force: true });
            b.networkRequests.length = 0;
            await b.call('Page.navigate', { url: origin });
            await b.wait('.workspace-zoom');
            assert.equal(await b.evaluate(() => document.documentElement.dataset.theme), theme, '主题已应用');
            await b.call('Page.removeScriptToEvaluateOnNewDocument', { identifier: add.identifier });
            const zoomText = Math.round(Object.values(camera.views)[0].zoom * 100) + '%';
            await waitFor(async () => (await b.text('.workspace-zoom'))?.trim() === zoomText, zoomText);
            if (state !== 'S7') await b.wait(first);
            if (posterFixture) {
              await waitFor(() => b.evaluate(selector => Boolean(document.querySelector(selector + ' img[data-content-state="poster"]')?.naturalWidth), first),
                '快照 HTTP 失败后真实 poster 解码完成');
              assert.equal(await b.query(first + ' [data-content-state="failed"]'), false);
              continue;
            }
            if (edgeStripFixture) {
              const edgeStrip = await waitFor(() => b.evaluate(() => {
                const ids = ['board-1', 'board-2', 'board-3'];
                const frames = ids.map(id => document.querySelector(`[data-board="${id}"] .device-content`));
                if (frames.some(node => !node)) return;
                const states = frames.map(node => {
                  const rect = node.getBoundingClientRect();
                  const iframe = node.querySelector('iframe:not([hidden])');
                  const image = node.querySelector('img[data-content-state="snapshot"]');
                  return { right: rect.right, left: rect.left, top: rect.top, bottom: rect.bottom,
                    painted: Boolean(iframe || image?.naturalWidth) };
                });
                const [right, top, bottom] = states;
                const covered = right.left > innerWidth - 48 && right.left < innerWidth &&
                  top.bottom > 0 && top.bottom < 48 && bottom.top > innerHeight - 48 && bottom.top < innerHeight;
                return covered && states.every(state => state.painted) && states;
              }), '整块画布右、上、下三条窄边均显示页面或真实快照');
              await inspect(b, { state, width, height, output, theme, variant: 'edge-strip', edgeStrip });
              continue;
            }
            if (loadingFixture) {
              await b.wait(first + ' :is([data-content-state="slow"], [data-content-state="failed"])');
              assert.equal(await b.query(first + ' [data-content-state="failed"]'), false,
                '1.5 秒时不可显示加载失败');
              await loadingFixture(b, { state, width, height, output, theme, origin, board: first });
              continue;
            }
            if (state === 'S19') {
              await b.evaluate(() => document.fonts.ready.then(() => true));
              await inspect(b, { state, width, height, theme, origin, tools, project });
              continue;
            }
            if (state === 'S15') {
              const file = path.join(project, 'canvas', 'layout.json');
              const originalLayout = await readFile(file);
              const context = { state, width, height, output, drawer, theme };
              if (!(cameraZoom < 0.25)) {
                await b.clickAt(...await canvasBackground(b));
                await b.wait(frame + '[data-interactive="false"]:not([hidden])');
                assert.equal(await b.evaluate(selector => getComputedStyle(document.querySelector(selector)).pointerEvents, frame),
                  'none', '未选中实时页不拦截拖动手势');
                await b.click(first + ' .board-title');
              }
              if (reboundChecks) {
                await verifyBoardRebounds(b, {
                  file, capture: captureDrag && (name => captureDrag(b, name)),
                  inspect: data => inspect(b, { ...context, ...data, variant: 'dropped' }),
                });
                continue;
              }
              if (measureDragPerformance) console.log('画板拖动帧耗时 ' + JSON.stringify(await measureDragFrames(b)));
              try {
                await verifyBoardDrag(b, { file, full: dragChecks, theme, snapshot: cameraZoom < 0.25,
                  capture: captureDrag && (name => captureDrag(b, name)), motion: motionDrag && ((name, run) => motionDrag(b, name, run)),
                  during: layout => inspect(b, { ...context, layout, variant: 'dragging' }),
                  after: layout => inspect(b, { ...context, layout, variant: 'dropped', boardDraggable: true }),
                });
              } finally {
                if (dragChecks) await writeFile(file, originalLayout);
              }
              continue;
            } else if (state === 'S10') {
              await b.focus(plane);
              await b.click(action('属性编辑'));
              await b.wait('#canvas-inspector[data-floating-side]:not([inert])');
              const point = await canvasBackground(b);
              await b.clickAt(...point);
              assert.equal(await b.query('#canvas-inspector'), false, '跟随模式无选中时卸载面板');
              await b.click(sheetTrigger);
              await b.click(sheetTrigger);
              await b.click(first + ' .board-title');
              await b.wait('#canvas-inspector[data-floating-side]:not([inert])');
              await waitFor(() => b.evaluate(() => {
                const button = document.querySelector('#canvas-inspector button[aria-label="固定到右侧"]');
                if (!button) return false;
                const { x, y, width, height } = button.getBoundingClientRect();
                return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
              }), '固定按钮可点击');
              await b.click(action('固定到右侧'));
              await b.wait('#canvas-inspector.desktop-panel--right:not([inert])');
              await b.clickAt(...point);
              assert.equal(await b.query('#canvas-inspector'), false, '固定模式无选中时卸载面板');
            } else if (state === 'S13') {
              await b.click(action('打开快捷键一览'));
              await b.wait('dialog[open].ui-shortcut-guide');
            } else if (state === 'S16') {
              await b.focus(plane);
              await b.key('c');
              await b.click(sheetTrigger);
              await waitReviewPanelReady(b, { drawer });
              await b.click('.change-sheet-popover button[data-value="all"]');
              await waitReviewPanelReady(b, { drawer });
              await b.mouse('mouseMoved', width / 2, height - 70, 'none');
              await b.focus(plane);
              const context = { state, width, height, output, drawer, theme };
              const sample = (variant, row) => inspect(b, { ...context, variant, reviewRow: row });
              const firstRow = '[data-annotation-id="note-1"]';
              const ordinaryRow = '[data-annotation-id="note-2"]';
              const resolvedRow = '.review-row[data-resolved]';
              const target = firstRow + ' .ui-list-row';
              await sample('default', ordinaryRow);
              await sample('attachment-row', firstRow);
              await b.mouse('mouseMoved', ...await b.point(target), 'none');
              await sample('hover', firstRow);
              await b.mouse('mouseMoved', width / 2, height - 70, 'none');
              await b.focus(target);
              await b.key('ArrowDown');
              await sample('focus', firstRow);
              await b.key('Enter');
              await waitFor(() => b.evaluate(() => {
                const card = document.querySelector(".canvas-inline-card");
                return card?.querySelector("textarea") && card.checkVisibility({ opacityProperty: true }) &&
                  card.getAnimations().every(animation => animation.playState !== "running");
              }), "选中的标注气泡完成入场");
              await sample("selected", firstRow);
              await b.click('.canvas-inline-card ' + action('收起讨论'));
              await b.focus(plane);
              const filter = '.change-sheet-popover .ui-segmented';
              const author = '.change-sheet-author-bar .review-author-trigger';
              await b.mouse('mouseMoved', ...await b.point(author), 'none');
              await waitFor(() => b.evaluate(() => [...document.querySelectorAll('[role="tooltip"]')]
                .some(node => node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && node.textContent === '设置评论作者与头像')),
              '评论作者悬停提示');
              await sample('author-tooltip');
              await b.mouse('mouseMoved', width / 2, height - 70, 'none');
              await sample('before-scroll');
              await b.evaluate(() => { document.querySelector('.review-scroll').scrollTop = 120; });
              await b.wait('.review-scroll[data-list-scrolled]');
              await sample('scrolled');
              await b.point(resolvedRow);
              await sample('resolved', resolvedRow);
              await b.click(filter + ' button[data-value="resolved"]');
              await waitReviewPanelReady(b, { drawer });
              assert.equal(await b.query('.review-avatar-status'), false, '已处理筛选不重复显示角标');
              continue;
            } else if (state === 'S17') {
              await b.focus(plane);
              await b.key('v');
              await openInspector(b);
              await b.wait('.ui-board-properties');
              const context = { state, width, height, output, drawer, theme };
              await inspect(b, { ...context, variant: 'board-properties' });
              await b.click('.workspace-zoom');
              await b.wait('[popover]:popover-open [role="menu"]');
              await inspect(b, { ...context, variant: 'zoom-menu' });
              await b.key('Escape');
              const tool = action('预览 / 抓手');
              await b.mouse('mouseMoved', ...await b.point(tool), 'none');
              await waitFor(() => b.evaluate(() => [...document.querySelectorAll('[role="tooltip"][popover]:popover-open')]
                .some(tip => !tip.closest('[inert]') && Number(getComputedStyle(tip).opacity) === 1)), '工具提示入场结束');
              await inspect(b, { ...context, variant: 'tool-tooltip' });
              if (!await b.query('#desktop-scenes:not([inert])')) await b.click(action('切换场景菜单'));
              await b.wait('#desktop-scenes:not([inert]) .scene-nav');
              await b.mouse('mouseMoved', width / 2, height - 70, 'none');
              await inspect(b, { ...context, variant: 'scenes' });
              continue;
            } else if (state === 'S18') {
              if (await b.query('#desktop-scenes:not([inert])')) await b.click(action('切换场景菜单'));
              await b.wait('[data-board="board-2"] .board-title');
              await b.evaluate(() => {
                for (const button of document.querySelectorAll('.board-title')) button.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
              });
              await inspect(b, { state, width, height, output, theme, variant: String(cameraZoom * 100) });
              continue;
            } else if (state === 'S14') {
              await b.focus(plane);
              await b.key('c');
              await b.click(sheetTrigger);
              await waitReviewPanelReady(b, { drawer });
              const row = '.review-sidebar-list [data-annotation-id="note-1"] .review-row-main';
              await b.wait(frame + '[data-miyoo-bridge="ready"]');
              await b.point(row);
              await waitFor(() => b.evaluate(selector => {
                const button = document.querySelector(selector);
                if (!button) return false;
                const { x, y, width, height } = button.getBoundingClientRect();
                return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
              }, row), '首条标注可点击');
              await b.click(row);
              await b.wait('.canvas-inline-card textarea');
            } else if (state === 'S11') {
              await verifyFollow(b, origin, inspect, { state, width, height, output, drawer, theme }, evidence);
              continue;
            } else if (state === 'S1') {
              if (await b.query('#desktop-scenes:not([inert])')) await b.click(action('切换场景菜单'));
              await b.mouse('mouseMoved', width / 2, height - 65, 'none');
            } else if (drawer && state === 'S2') {
              await b.click(action('切换场景'));
              await b.wait('.workspace-drawer[open] .workspace-scene-heading');
            } else if (state === 'S4a' || state === 'S4b') {
              await b.wait(frame + '[data-miyoo-bridge="ready"]');
              await b.focus(plane);
              await b.click(action('属性编辑'));
              await b.wait(plane + '[data-mode="edit"]');
              await chooseElement(b, 1);
              const changed = await resolveFieldSelector(b, { label: '字号' });
              await b.point(changed);
              await b.fill(changed, '15');
              await b.key('Tab');
              await b.wait('.canvas-inspector-section[aria-label="排版"] .ui-section-count');
              const toggles = '.canvas-inspector-section button.ui-section-header[aria-expanded][aria-controls]';
              const group = title => `.canvas-inspector-section[aria-label="${title}"] button.ui-section-header`;
              await b.wait(group('布局') + '[aria-expanded="true"]');
              await b.wait(group('排版') + '[aria-expanded="true"]');
              const closed = await b.evaluate(sel => [...document.querySelectorAll(sel + '[aria-expanded="false"]')]
                .map(node => node.closest('section').getAttribute('aria-label')), toggles);
              assert.equal(closed.length, 4);
              if (state === 'S4a') {
                for (const title of closed) {
                  await b.focus(group(title));
                  await b.key('Enter');
                  await b.wait(group(title) + '[aria-expanded="true"]');
                }
                assert.equal(await b.query(toggles + '[aria-expanded="false"]'), false);
                await b.evaluate(() => { document.querySelector('.inspector-content').scrollTop = 0; });
                assert.equal(await b.evaluate(() => {
                  const field = document.querySelector('input[data-style-property="color"]');
                  const style = getComputedStyle(field);
                  return /^#[A-F\d]{6}$/.test(field.value) && style.fontSize === '11px' && style.fontFamily.includes('monospace');
                }), true, '颜色以大写十六进制和 mono-sm 显示');
              }
            } else if (state === 'S4c' || state === 'S21' || state === 'S22') {
              await b.focus(plane);
              await b.click(action('属性编辑'));
              await b.wait(plane + '[data-mode="edit"]');
              await openInspector(b);
              assert.equal(await b.text('.inspector-title-label'), '购物车');
              for (const title of ['基本', '设备', '连线']) {
                await b.wait(`.ui-board-properties [aria-label="${title}"] [aria-expanded="true"]`);
              }
              await b.wait('.ui-board-properties [aria-label="画板宽度"]');
              if (state === 'S21' || state === 'S22') {
                await b.wait('.ui-board-properties button[role="radio"][data-value="mobile"]');
                await b.wait('.ui-board-properties button[role="radio"][data-value="portrait"]');
              }
              if (state === 'S22') {
                await b.wait(first + ' .device-tabbar .device-tab[data-tab-active="true"]');
              }
              assert.match(await b.text('.ui-board-properties'), /就绪/);
            } else if (state === 'S5a' || state === 'S5b') {
              await editDrafts(b, state === 'S5b');
              if (drawer) {
                await b.evaluate(() => window.miyooOpenDesignDrawer());
                await b.wait(sheet + ' [data-draft-heading]');
              }
            }
            else if (['S6', 'S6b', 'S9'].includes(state)) {
              await b.focus(plane);
              await b.key('c');
              await b.click(sheetTrigger);
              await waitReviewPanelReady(b, { drawer, expectedRows: 30 });
              const count = () => b.evaluate(() => document.querySelectorAll('[data-annotation-id]').length);
              assert.equal(await count(), 30);
              if (drawer) await waitFor(() => b.evaluate(() => {
                const control = document.querySelector('.change-sheet-popover button[data-value="all"]');
                const box = control.getBoundingClientRect();
                return control.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
              }), '评审抽屉筛选按钮可点击');
              for (const [filter, expected] of [['all', 36], ['resolved', 6], ['open', 30]]) {
                const selector = `.change-sheet-popover button[data-value="${filter}"]`;
                if (state === 'S9' && !drawer) {
                  const hit = await b.evaluate(selector => {
                    const button = document.querySelector(selector);
                    const box = button.getBoundingClientRect();
                    const x = box.left + box.width / 2, y = box.top + box.height / 2;
                    const target = document.elementFromPoint(x, y);
                    return { x, y, ready: button.contains(target), element: target?.outerHTML.slice(0, 160) };
                  }, selector);
                  assert.ok(hit.ready, '筛选按钮立即可点击 ' + JSON.stringify(hit));
                  await b.clickAt(hit.x, hit.y);
                } else await b.click(selector);
                await waitFor(async () => await count() === expected, '筛选结果 ' + filter);
              }
              if (state === 'S6b') {
                await b.click('.change-sheet-popover button[data-value="all"]');
                await waitFor(async () => await count() === 36, '全部评审');
                assert.deepEqual(await b.evaluate(() => {
                  const scroll = document.querySelector('.review-scroll');
                  const boundary = scroll.querySelector('[data-resolved]');
                  scroll.scrollTop += boundary.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 96;
                  const { top, bottom } = scroll.getBoundingClientRect();
                  return [...new Set([...scroll.querySelectorAll('.review-avatar')].filter(mark => {
                    const rect = mark.getBoundingClientRect();
                    return rect.top >= top && rect.bottom <= bottom;
                  }).map(mark => mark.querySelector('.review-avatar-status') ? '已处理' : '未处理'))];
                }), ['未处理', '已处理'], '同屏显示两种评审状态和筛选');
              }
              assert.equal(await b.evaluate(() => document.querySelectorAll('.change-sheet-popover .review-avatar-status').length), state === 'S6b' ? 6 : 0);
              await waitReviewPanelReady(b, { drawer, expectedRows: state === 'S6b' ? 36 : 30 });
            } else if (state === 'S7') {
              await b.focus(plane);
              await b.key('c');
              await b.wait('[data-testid="comment-author-chip"] button');
            }
            else if (state === 'S8') {
              for (const [index, name] of ['设计', '开发', '评审'].entries()) await tools('miyoo_set_presence', {
                agentId: 'design-demo-' + index, name, color: ['#C83722', '#147E72', '#435AA8'][index],
                boardId: 'board-1', sceneId: 'flow-1', x: 0.25 + index * 0.24, y: 0.23 + index * 0.22,
                action: 'reviewing', label: '核对结算', ttlMs: 30000,
              });
              await waitFor(() => b.evaluate(() => document.querySelectorAll('[data-agent-cursor]').length === 3), '三枚协作光标');
              await b.wait('[data-agent-status-pill]');
              await b.wait('.workspace-connection[data-compact-agents="true"]');
              await waitFor(() => b.evaluate(() => {
                const statuses = [...document.querySelectorAll('.agent-avatar-button')];
                const pins = [...document.querySelectorAll('.canvas-screen-pin')].map(node => node.getBoundingClientRect());
                return statuses.length === 3 && statuses.every(node => node.getAttribute('data-working') === 'true')
                  && pins.length > 0 && [...document.querySelectorAll('.agent-cursor-title')].every(node => {
                  const label = node.getBoundingClientRect();
                  const cursor = node.previousElementSibling.getBoundingClientRect();
                  const dx = Math.max(0, label.left - cursor.right, cursor.left - label.right);
                  const dy = Math.max(0, label.top - cursor.bottom, cursor.top - label.bottom);
                  return node.checkVisibility({ visibilityProperty: true }) && Math.hypot(dx, dy) <= 8
                    && pins.every(pin => label.right <= pin.left || label.left >= pin.right
                    || label.bottom <= pin.top || label.top >= pin.bottom);
                });
              }), '协作者标签避开可见标注钉');
            }
            await b.mouse('mouseMoved', width / 2, height - 60, 'none');
            if (state === 'S4a' || state === 'S4b') {
              await b.focus(plane);
              await waitFor(() => b.evaluate(() => ![...document.querySelectorAll('[role="tooltip"]')]
                .some(node => node.checkVisibility({ opacityProperty: true, visibilityProperty: true }))), '检查器提示已收起');
            }
            if (drawer) await waitFor(() => b.evaluate(() => {
              const dialog = document.querySelector('dialog.workspace-drawer:modal, #unified-change-sheet-popover');
              const header = dialog?.querySelector('[data-design-panel-header]');
              if (!header || dialog.getAnimations().some(animation => animation.playState === 'running')) return false;
              const { x, y, width, height } = header.getBoundingClientRect();
              return header.contains(document.elementFromPoint(x + width / 2, y + height / 2));
            }), '抽屉标题进入视口');
            await b.evaluate(async () => { await document.fonts.ready; await new Promise(requestAnimationFrame); });
            if (!performanceFixture && !drawer && ['S1', 'S2', 'S7'].includes(state)) await verifySlice(b, state, width, height);
            if (state === 'S9') {
              const tool = action('添加标注');
              await b.mouse('mouseMoved', ...await b.point(tool), 'none');
              await waitFor(() => b.evaluate(() => [...document.querySelectorAll('[role="tooltip"]')]
                .some(node => node.checkVisibility() && /添加标注.*C/.test(node.textContent))), '真实工具悬停显示快捷键');
              await b.mouse('mouseMoved', ...await b.point('.review-sidebar-list .ui-list-row'), 'none');
              await b.focus(tool);
              await waitFor(() => b.evaluate(() => Boolean(document.querySelector('.review-row:hover .review-row-actions')?.checkVisibility({ opacityProperty: true }))), '真实评审行悬停显示操作');
              assert.equal(await b.evaluate(() => {
                const row = document.querySelector('.review-row:hover');
                const text = row.querySelector('.review-row-text');
                return getComputedStyle(text).webkitLineClamp === '2' &&
                  text.scrollHeight > text.clientHeight &&
                  text.getBoundingClientRect().top >= row.querySelector('.review-row-actions').getBoundingClientRect().bottom - 4;
              }), true, '长正文截为两行，操作位于首行');
              await waitFor(() => b.evaluate(() => [...document.querySelectorAll('[role="tooltip"]')]
                .some(node => node.checkVisibility() && /添加标注.*C/.test(node.textContent))), '工具提示与评审行操作同时可见');
            }
            let boardContent;
            if (verifyBoards && !drawer && ['S1', 'S2'].includes(state)) {
              await b.clickAt(...await canvasBackground(b));
              boardContent = await verifyBoardContent(b, { snapshotOnly: cameraZoom < 0.25 });
            }
            await inspect(b, { state, width, height, output, drawer, theme, boardContent });
            if (panelVariants && width === 1440 && !drawer) {
              const inspectVariant = async variant => {
                await b.evaluate(() => Promise.allSettled(document.getAnimations().filter(animation =>
                  animation.effect?.getComputedTiming().iterations !== Infinity).map(animation => animation.finished)));
                await waitFor(() => b.evaluate(() => {
                  const dialog = [...document.querySelectorAll('dialog:modal')].at(-1);
                  const surface = dialog ?? document.querySelector('.canvas-inline-composer, .canvas-inline-card');
                  if (!surface) return false;
                  const header = surface.querySelector('[data-design-panel-header], textarea');
                  return header?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
                    surface.getAnimations().every(animation => animation.playState !== 'running');
                }), variant + ' 完成入场');
                await inspect(b, { state, width, height, output, drawer, theme, variant });
              };
              if (state === 'S4c') {
                await b.click('.ui-board-properties [aria-label="设备"] button[role="combobox"]');
                await b.wait('[role="option"]');
                const point = await b.evaluate(() => {
                  const option = [...document.querySelectorAll('[role="option"]')]
                    .find(node => node.textContent.trim() === '自定义尺寸…');
                  option.scrollIntoView({ block: 'nearest' });
                  const { x, y, width, height } = option.getBoundingClientRect();
                  return [x + width / 2, y + height / 2];
                });
                await b.clickAt(...point);
                await b.wait('dialog[open][aria-label="自定义画板尺寸"]');
                await inspectVariant('custom-size');
              } else if (state === 'S5a') {
                await b.click('.change-sheet-footer > button:first-child');
                await b.wait('dialog[open][role="alertdialog"]');
                await inspectVariant('clear-confirm');
              } else if (state === 'S14') {
                await b.click('.canvas-inline-card .annotation-attachment');
                await b.wait('dialog[open].ui-dialog');
                await inspectVariant('attachment');
                await b.key('Escape');
                await b.wait('.canvas-inline-card ' + action('收起讨论'));
                await b.click('.canvas-inline-card ' + action('收起讨论'));
                await waitFor(async () => !await b.query('.canvas-inline-card'), '讨论卡收起');
                const point = await b.evaluate(selector => {
                  const { x, y } = document.querySelector(selector).getBoundingClientRect();
                  return [x + 60, y + 96];
                }, frame);
                await b.clickAt(...point);
                await b.wait('.canvas-inline-composer textarea');
                await inspectVariant('new-annotation');
              }
            }
            if (verifyBoards && !drawer && state === 'S2' && width === 1440 && !(cameraZoom < 0.25)) await verifyFirstPick(b);
            if (verifyLinks && !drawer && ['S1', 'S2'].includes(state)) {
              await verifyFollowLink(b, state);
            }
            if (state === 'S8') await Promise.all([0, 1, 2].map(index => tools('miyoo_clear_presence', { agentId: 'design-demo-' + index })));
          } catch (error) {
            throw new Error(`${state} ${width}×${height}${drawer ? ' 抽屉' : ''}：${error.message}`, { cause: error });
          }
        }
      }
    });
  } finally {
    await Promise.all([app?.close(), blank?.close()]);
    upstream.close();
    await removeTempDir(temporary);
  }
}
