import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

const meta = 4;
const ctrl = 2;
const shift = 8;
const mod = process.platform === 'darwin' ? meta : ctrl;
const plane = '.canvas-plane';
const inspector = '#canvas-inspector:not([inert])';
const board = id => `[data-board="${id}"]`;
const titleOf = id => `${board(id)} .board-title`;
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-board-selection-'));
const project = path.join(temporary, 'project');
const canvasDir = path.join(project, 'canvas');
const assetsDir = path.join(project, 'assets');
await Promise.all([mkdir(canvasDir, { recursive: true }), mkdir(assetsDir, { recursive: true })]);

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="390" height="844"><rect width="390" height="844" fill="#e2e8f0"/></svg>';
await writeFile(path.join(assetsDir, 'screen.svg'), svg);

const initialCanvas = {
  schema: 'miyoo/0',
  title: '多选验收',
  groups: [{ id: 'flow-main', title: '主流程', kind: 'flow' }],
  pages: [],
  scenes: [
    { id: 'b1', parent: 'flow-main', title: '首页', status: 'ready', source: { kind: 'image', src: 'assets/screen.svg' }, device: 'phone' },
    { id: 'b2', parent: 'flow-main', title: '列表', status: 'ready', source: { kind: 'image', src: 'assets/screen.svg' }, device: 'phone' },
    { id: 'b3', parent: 'flow-main', title: '详情', status: 'ready', source: { kind: 'image', src: 'assets/screen.svg' }, device: 'phone', variantOf: 'b2' },
  ],
  links: [
    { id: 'l1', from: 'b1', to: 'b2', kind: 'flow' },
    { id: 'l2', from: 'b2', to: 'b3', kind: 'flow' },
  ],
};

const initialLayout = {
  schema: 'miyoo/0',
  nodes: {
    'flow-main': { x: -40, y: -80 },
    b1: { x: 0, y: 0 },
    b2: { x: 470, y: 120 },
    b3: { x: 1020, y: 60 },
  },
  view: { x: 0, y: 0, zoom: 0.45 },
};

const canvasFile = path.join(canvasDir, 'canvas.json');
const layoutFile = path.join(canvasDir, 'layout.json');
await Promise.all([
  writeFile(canvasFile, JSON.stringify(initialCanvas, null, 2) + '\n'),
  writeFile(layoutFile, JSON.stringify(initialLayout, null, 2) + '\n'),
]);

const app = await start({ project, port: 0 });

try {
  await withBrowser(path.join(temporary, 'chrome'), async b => {
    const errors = [];
    b.on('Runtime.exceptionThrown', params => errors.push(params.exceptionDetails.exception?.description || 'exception'));
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait(plane + '[data-mode="preview"]');
    const sceneBtn = '[data-testid="scene-item-flow-main"], [aria-label="主流程"]';
    await waitFor(() => b.evaluate(() => {
      const btn = [...document.querySelectorAll('button, [role="treeitem"]')].find(el => el.textContent?.trim() === '主流程');
      if (!btn) return false;
      btn.click();
      return true;
    }), '进入主流程场景');
    await b.wait(plane + '[data-board-move-enabled="true"]');
    await b.wait(titleOf('b1'));
    await b.wait(titleOf('b2'));
    await b.wait(titleOf('b3'));

    const shiftClick = async selector => {
      await b.wait(selector);
      await waitFor(() => b.evaluate(sel => {
        const node = document.querySelector(sel);
        if (!node) return false;
        const r = node.getBoundingClientRect();
        const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        return Boolean(top && (top === node || node.contains(top)));
      }, selector), selector + ' 可点击未被遮挡');
      const [x, y] = await b.point(selector);
      await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0, modifiers: shift });
      await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1, modifiers: shift });
      await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1, modifiers: shift });
    };

    const selectedIds = () => b.evaluate(() => [...document.querySelectorAll('[data-board][data-board-selected="true"]')].map(el => el.dataset.board));
    const blankPoint = () => b.evaluate(() => {
      for (let y = 110; y < 840; y += 35) {
        for (let x = 320; x < 1100; x += 40) {
          const hit = document.elementFromPoint(x, y);
          if (hit?.closest('.canvas-plane') && !hit.closest('[data-board], [data-canvas-controls], button, a')) return [x, y];
        }
      }
      throw new Error('找不到空白画布点');
    });

    // 1. Shift + Click 加选、反选，2/3 板时分布按钮状态切换，空白点击/Esc 取消
    await b.click(titleOf('b1'));
    await waitFor(async () => (await selectedIds()).join(',') === 'b1', '单选 b1');
    await b.wait(board('b1') + ' [data-testid="board-title-info"]');
    await shiftClick(titleOf('b2'));
    await waitFor(async () => (await selectedIds()).length === 2, 'Shift 加选 b2');
    const [b3x, b3y] = await b.point(titleOf('b3'));
    await b.mouse('mouseMoved', b3x, b3y, 'none');
    const infoCountOnMulti = await b.evaluate(() => document.querySelectorAll('[data-testid="board-title-info"]').length);
    assert.equal(infoCountOnMulti, 0, '多选 >= 2 块画板时彻底隐藏所有画板 (i) 按钮（含悬停态）');
    await b.wait(inspector);
    await b.wait('[data-batch-arrange="horizontal"]:is(:disabled, [aria-disabled="true"])');
    // 固定右侧检查器，避免浮动面板遮挡右侧 b3
    await b.click(inspector + ' button[aria-label="固定到右侧"]');
    await b.wait(inspector + ' button[aria-label="取消固定"]');

    await shiftClick(titleOf('b3'));
    await waitFor(async () => (await selectedIds()).length === 3, 'Shift 加选 b3');
    await b.wait('[data-batch-arrange="horizontal"]:not(:disabled):not([aria-disabled="true"])');

    await shiftClick(titleOf('b2'));
    await waitFor(async () => (await selectedIds()).join(',') === 'b1,b3', 'Shift 反选取消 b2');

    await b.focus(plane);
    await b.key('Escape');
    await waitFor(async () => (await selectedIds()).length === 0, 'Esc 清空多选');
    await b.wait(board('b1') + ' [data-testid="board-title-info"]');

    // 2. 空格抓手与框选互斥；V 态空白框选多选
    const camBeforeSpace = await b.evaluate(() => getComputedStyle(document.querySelector('.canvas-plane')).getPropertyValue('--miyoo-camera-x'));
    const [bx, by] = await blankPoint();
    await b.focus(plane);
    await b.keyEvent(' ');
    await b.wait(plane + '[data-space-pan]');
    await b.mouse('mousePressed', bx, by, 'left', 1);
    await b.mouse('mouseMoved', bx + 70, by + 40, 'left', 1);
    assert.equal(await b.query('[data-testid="canvas-marquee"]'), false, '空格抓手期间不触发框选');
    await b.mouse('mouseReleased', bx + 70, by + 40);
    const camAfterSpace = await b.evaluate(() => getComputedStyle(document.querySelector('.canvas-plane')).getPropertyValue('--miyoo-camera-x'));
    assert.notEqual(camAfterSpace, camBeforeSpace, '空格抓手平移画布');
    await b.mouse('mousePressed', bx + 70, by + 40, 'left', 1);
    await b.mouse('mouseMoved', bx, by, 'left', 1);
    await b.mouse('mouseReleased', bx, by);
    await b.keyEvent(' ', 0, 'keyUp');

    const marqueeBounds = await b.evaluate(() => {
      const r1 = document.querySelector('[data-board="b1"]').getBoundingClientRect();
      const r2 = document.querySelector('[data-board="b2"]').getBoundingClientRect();
      const pad = 18;
      return {
        x1: Math.max(40, Math.min(r1.left, r2.left) - pad),
        y1: Math.max(60, Math.min(r1.top, r2.top) - pad),
        x2: Math.min(window.innerWidth - 40, Math.max(r1.right, r2.right) + pad),
        y2: Math.min(window.innerHeight - 40, Math.max(r1.bottom, r2.bottom) + pad),
      };
    });
    await b.mouse('mousePressed', marqueeBounds.x1, marqueeBounds.y1, 'left', 1);
    await b.mouse('mouseMoved', marqueeBounds.x2, marqueeBounds.y2, 'left', 1);
    await b.wait('[data-testid="canvas-marquee"]');
    await b.mouse('mouseReleased', marqueeBounds.x2, marqueeBounds.y2);
    await waitFor(async () => {
      const ids = await selectedIds();
      return ids.includes('b1') && ids.includes('b2');
    }, '框选同时选中 b1 与 b2');

    // 3. 多选同步拖动 + Cmd/Ctrl+Z 撤销
    const layoutBeforeDrag = await readJson(layoutFile);
    const [tx, ty] = await b.point(titleOf('b1'));
    await b.mouse('mouseMoved', tx, ty, 'none');
    await b.mouse('mousePressed', tx, ty, 'left', 1);
    await b.mouse('mouseMoved', tx + 40, ty + 60, 'left', 1);
    await b.mouse('mouseMoved', tx + 80, ty + 110, 'left', 1);
    await b.mouse('mouseReleased', tx + 80, ty + 110);
    await waitFor(async () => {
      const next = await readJson(layoutFile);
      return next.nodes.b1.x !== layoutBeforeDrag.nodes.b1.x && next.nodes.b2.x !== layoutBeforeDrag.nodes.b2.x;
    }, '多选拖动同步落盘 b1 与 b2');
    await b.wait('[data-batch-arrange="top"]:not(:disabled):not([aria-disabled="true"])');
    const layoutAfterDrag = await readJson(layoutFile);
    assert.equal(
      layoutAfterDrag.nodes.b2.x - layoutAfterDrag.nodes.b1.x,
      layoutBeforeDrag.nodes.b2.x - layoutBeforeDrag.nodes.b1.x,
      '多选同步拖动保持相对水平间距',
    );
    assert.equal(
      layoutAfterDrag.nodes.b2.y - layoutAfterDrag.nodes.b1.y,
      layoutBeforeDrag.nodes.b2.y - layoutBeforeDrag.nodes.b1.y,
      '多选同步拖动保持相对垂直间距',
    );

    await b.focus(plane);
    await b.key('z', mod);
    await waitFor(async () => {
      const undone = await readJson(layoutFile);
      return undone.nodes.b1.x === layoutBeforeDrag.nodes.b1.x && undone.nodes.b2.x === layoutBeforeDrag.nodes.b2.x;
    }, 'Cmd/Ctrl+Z 撤销多选移动');

    // 4. 选中 3 个画板：顶对齐 & 水平等距分布
    await shiftClick(titleOf('b3'));
    await waitFor(async () => (await selectedIds()).length === 3, 'Shift 加选 b3 准备对齐与分布');
    await b.click('[data-batch-arrange="top"]');
    await waitFor(async () => {
      const l = await readJson(layoutFile);
      return l.nodes.b1.y === l.nodes.b2.y && l.nodes.b2.y === l.nodes.b3.y;
    }, '批量顶对齐生效');
    await b.wait('[data-batch-arrange="horizontal"]:not(:disabled):not([aria-disabled="true"])');
    await b.click('[data-batch-arrange="horizontal"]');
    await waitFor(async () => {
      const l = await readJson(layoutFile);
      const mid = Math.round((l.nodes.b1.x + l.nodes.b3.x) / 2);
      return Math.abs(l.nodes.b2.x - mid) <= 1;
    }, '批量水平等距分布生效');

    // 5. 批量修改设备宽度触发局部避让无重叠，批量圆角下拉即选即存，Cmd/Ctrl+Z 撤销
    await b.click(titleOf('b1'));
    await shiftClick(titleOf('b2'));
    await waitFor(async () => (await selectedIds()).length === 2, '仅选 b1/b2 修改宽度');
    const widthSel = `${inspector} input[aria-label="画板宽度"]`;
    await b.wait(widthSel);
    await b.fill(widthSel, '700');
    assert.equal(
      await b.evaluate(sel => [...document.querySelectorAll(`${sel} button`)].some(btn => ['保存', '取消'].includes(btn.textContent?.trim())), inspector),
      false,
      '多选画板属性面板不应再显示保存/取消按钮',
    );
    await b.key('Enter');
    await waitFor(async () => {
      const c = await readJson(canvasFile);
      const l = await readJson(layoutFile);
      const s1 = c.scenes.find(s => s.id === 'b1');
      const s2 = c.scenes.find(s => s.id === 'b2');
      return s1?.device?.w === 700 && s2?.device?.w === 700 && l.nodes.b2.x >= l.nodes.b1.x + 700 + 48 && l.nodes.b3.x >= l.nodes.b2.x + 700 + 48;
    }, '批量改宽触发多画板与邻居局部避让无重叠');
    assert.equal(
      await b.evaluate(() => Boolean(document.querySelector('[data-batch-delete], [data-batch-group], .ui-board-batch-actions'))),
      false,
      '多选画板属性面板应彻底移除底部操作按钮栏',
    );
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])');

    // 批量圆角下拉：选中 24px 立即持久化，再 Cmd/Ctrl+Z 撤销
    const selectRadiusOption = async (label, optionText) => {
      const triggerSel = `${inspector} button[role="combobox"][aria-label="${label}"]:not(:disabled):not([aria-disabled="true"])`;
      await b.wait(triggerSel);
      await waitFor(() => b.evaluate(sel => {
        const node = document.querySelector(sel);
        if (!node) return false;
        for (let el = node; el; el = el.parentElement) {
          if (el.getAnimations().some(a => a.playState === 'running')) return false;
        }
        return true;
      }, triggerSel), `${label} 按钮位置稳定`);
      await b.click(triggerSel);
      const optPt = await waitFor(() => b.evaluate(text => {
        const item = [...document.querySelectorAll('[popover]:popover-open [role="option"]')]
          .find(node => node.textContent?.trim() === text);
        if (!item) return null;
        const pop = item.closest('[popover]');
        if (pop?.getAnimations().some(a => a.playState === 'running')) return null;
        const r = item.getBoundingClientRect();
        return r.width > 0 ? [r.left + r.width / 2, r.top + r.height / 2] : null;
      }, optionText), `圆角下拉选项 ${optionText} 出现`);
      await b.clickAt(...optPt);
    };
    await selectRadiusOption('画板圆角', '24px');
    await waitFor(async () => {
      const c = await readJson(canvasFile);
      return c.scenes.find(s => s.id === 'b1')?.radius === 24 && c.scenes.find(s => s.id === 'b2')?.radius === 24;
    }, '批量选择画板圆角 24px 立即保存');
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])');

    await b.focus(plane);
    await b.key('z', mod);
    await waitFor(async () => {
      const c = await readJson(canvasFile);
      return c.scenes.find(s => s.id === 'b1')?.radius === undefined && c.scenes.find(s => s.id === 'b2')?.radius === undefined;
    }, 'Cmd/Ctrl+Z 撤销批量圆角修改');
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])');

    await b.focus(plane);
    await b.key('z', mod);
    await waitFor(async () => {
      const c = await readJson(canvasFile);
      return c.scenes.find(s => s.id === 'b1')?.device === 'phone' && c.scenes.find(s => s.id === 'b2')?.device === 'phone';
    }, 'Cmd/Ctrl+Z 撤销批量设备尺寸修改');
    await b.wait('button[aria-label="重做属性修改"]:not(:disabled):not([aria-disabled="true"])');

    // 5a. 单选画板属性面板：无保存/取消按钮与提示文字，标题失焦自动保存、非法宽度失焦静默复原、圆角下拉即选即存
    await b.click(titleOf('b1'));
    await waitFor(async () => (await selectedIds()).join(',') === 'b1', '单选 b1 检验极简属性面板');
    const singleTitleSel = `${inspector} input[aria-label="标题"]`;
    await b.wait(singleTitleSel);
    await b.fill(singleTitleSel, '首页已改');
    assert.equal(
      await b.evaluate(sel => ({
        hasSaveCancel: [...document.querySelectorAll(`${sel} button`)].some(btn => ['保存', '取消'].includes(btn.textContent?.trim())),
        hasAlerts: document.querySelectorAll(`${sel} [role="alert"], ${sel} .ui-text[role="status"], ${sel} [data-testid="tab-diagnostic"]`).length,
      }), inspector).then(r => r.hasSaveCancel || r.hasAlerts > 0),
      false,
      '单选画板属性面板不应出现保存/取消按钮或内联提示文字',
    );
    await b.evaluate(sel => document.querySelector(sel)?.blur(), singleTitleSel);
    await waitFor(async () => (await readJson(canvasFile)).scenes.find(s => s.id === 'b1')?.title === '首页已改', '画板标题失焦自动保存');

    // 非法宽度失焦静默复原（不弹提示文字、不落盘）
    await b.fill(widthSel, 'abc');
    await b.evaluate(sel => document.querySelector(sel)?.blur(), widthSel);
    await waitFor(() => b.evaluate(sel => document.querySelector(sel)?.value === '390', widthSel), '非法宽度失焦静默复原为 390');
    assert.equal(await b.query(`${inspector} [role="alert"]`), false, '非法数值静默复原不弹提示文字');

    // 单选圆角下拉：选中 16px 立即落盘，再选「默认」恢复未显式覆盖
    await selectRadiusOption('画板圆角', '16px');
    await waitFor(async () => (await readJson(canvasFile)).scenes.find(s => s.id === 'b1')?.radius === 16, '单选画板圆角 16px 即选即存');
    await selectRadiusOption('画板圆角', '默认');
    await waitFor(async () => (await readJson(canvasFile)).scenes.find(s => s.id === 'b1')?.radius === undefined, '单选画板圆角切回默认即选即存');

    // 恢复标题与多选状态，继续后续测试
    await b.wait(singleTitleSel + ':not([readonly])');
    await b.fill(singleTitleSel, '首页');
    await b.key('Enter');
    await waitFor(async () => (await readJson(canvasFile)).scenes.find(s => s.id === 'b1')?.title === '首页', '恢复 b1 原标题');
    await shiftClick(titleOf('b2'));
    await waitFor(async () => (await selectedIds()).length === 2, '恢复多选 b1/b2');

    // 5b. 验证多选右键菜单包含分组后的「创建分组」「自动整理所选画板」「删除所选画板」，且右键批量删除支持撤销
    await b.click(titleOf('b1'), 'right');
    const deleteMenuPt = await waitFor(() => b.evaluate(() => {
      const menu = document.querySelector('[popover]:popover-open [role="menu"][aria-label="画板操作"], [role="menu"][aria-label="画板操作"][popover]:popover-open');
      if (!menu) return null;
      const items = [...menu.querySelectorAll('[role="menuitem"]')];
      const labels = items.map(el => el.textContent?.trim());
      if (!labels.includes('创建分组') || !labels.includes('自动整理所选画板') || !labels.includes('删除所选画板')) return null;
      const item = items.find(el => el.textContent?.trim() === '删除所选画板');
      const r = item.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || (hit !== item && !item.contains(hit))) return null;
      return [cx, cy];
    }), '多选画板右键菜单按类型分组展示且「删除所选画板」完整可点击');
    await b.clickAt(...deleteMenuPt);
    await waitFor(async () => (await readJson(canvasFile)).scenes.length === 1, '右键「删除所选画板」删除 b1/b2');
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])');
    await b.focus(plane);
    await b.key('z', mod);
    await waitFor(async () => (await readJson(canvasFile)).scenes.length === 3, 'Cmd/Ctrl+Z 撤销右键批量删除');
    await b.wait('button[aria-label="重做属性修改"]:not(:disabled):not([aria-disabled="true"])');
    await b.wait('[data-batch-board-panel]');

    // 6. 输入框聚焦不触发 Delete/Backspace 删除；Esc 静默复原草稿；画布聚焦按 Delete 批量删除 + Cmd/Ctrl+Z 恢复画板与连线
    await b.focus(widthSel);
    await b.key('Backspace');
    assert.equal((await readJson(canvasFile)).scenes.length, 3, '输入框聚焦时 Backspace 不删除画板');
    await b.key('Escape');

    await b.focus(plane);
    await b.key('Delete');
    await waitFor(async () => {
      const c = await readJson(canvasFile);
      const l = await readJson(layoutFile);
      return c.scenes.length === 1 && c.scenes[0].id === 'b3' && (c.links ?? []).length === 0
        && !l.nodes?.b1 && !l.nodes?.b2 && !(await b.query('[data-batch-board-panel]'));
    }, 'Delete 批量删除 b1/b2 并清理关联连线');
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])');

    await b.focus(plane);
    await b.key('z', mod);
    await waitFor(async () => {
      const c = await readJson(canvasFile);
      const l = await readJson(layoutFile);
      return c.scenes.map(s => s.id).join(',') === 'b1,b2,b3'
        && (c.links ?? []).length === 2
        && c.scenes[2].variantOf === 'b2'
        && Boolean(l.nodes.b1 && l.nodes.b2);
    }, 'Cmd/Ctrl+Z 一步完整恢复被删画板、连线、变体引用与坐标');
    await b.wait('button[aria-label="重做属性修改"]:not(:disabled):not([aria-disabled="true"])');
    await b.wait(titleOf('b1'));

    // 7. 回归 #143：单选画板按 Backspace / Delete 快捷删除并清理关联连线，Cmd/Ctrl+Z 一步恢复，面板输入框聚焦防误删
    await b.click(titleOf('b1'));
    await waitFor(async () => (await selectedIds()).join(',') === 'b1', '单选画板 b1');
    const singleTitleInput = `${inspector} input[aria-label="画板名称"]`;
    if (await b.query(singleTitleInput)) {
      await b.focus(singleTitleInput);
      await b.key('Backspace');
      await b.key('Delete');
      assert.equal((await readJson(canvasFile)).scenes.length, 3, '单选画板面板输入框聚焦时 Backspace/Delete 不误删画板');
    }

    await b.focus(plane);
    await b.key('Backspace');
    await waitFor(async () => {
      const c = await readJson(canvasFile);
      const l = await readJson(layoutFile);
      return c.scenes.map(s => s.id).join(',') === 'b2,b3'
        && (c.links ?? []).length === 1
        && !l.nodes?.b1;
    }, '单选画板 b1 按 Backspace 删除并清理关联连线');
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])');

    await b.focus(plane);
    await b.key('z', mod);
    await waitFor(async () => {
      const c = await readJson(canvasFile);
      const l = await readJson(layoutFile);
      return c.scenes.map(s => s.id).join(',') === 'b1,b2,b3'
        && (c.links ?? []).length === 2
        && Boolean(l.nodes?.b1);
    }, 'Cmd/Ctrl+Z 一步恢复单删画板 b1、关联连线与坐标');
    await b.wait('button[aria-label="重做属性修改"]:not(:disabled):not([aria-disabled="true"])');

    await b.click(titleOf('b2'));
    await waitFor(async () => (await selectedIds()).join(',') === 'b2', '单选画板 b2');
    await b.focus(plane);
    await b.key('Delete');
    await waitFor(async () => {
      const c = await readJson(canvasFile);
      const l = await readJson(layoutFile);
      return c.scenes.map(s => s.id).join(',') === 'b1,b3'
        && (c.links ?? []).length === 0
        && !l.nodes?.b2;
    }, '单选画板 b2 按 Delete 删除并清理关联连线');
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled):not([aria-disabled="true"])');

    await b.focus(plane);
    await b.key('z', mod);
    await waitFor(async () => {
      const c = await readJson(canvasFile);
      const l = await readJson(layoutFile);
      return c.scenes.map(s => s.id).join(',') === 'b1,b2,b3'
        && (c.links ?? []).length === 2
        && Boolean(l.nodes?.b2);
    }, 'Cmd/Ctrl+Z 一步恢复单删画板 b2 与连线');

    assert.deepEqual(errors, [], '浏览器过程无未捕获异常');
    console.log('画板框选、Shift 多选、批量拖动、对齐分布、改尺寸避让、删除与撤销端到端测试全部通过');
  });
} finally {
  await app.close();
  await removeTempDir(temporary);
}
