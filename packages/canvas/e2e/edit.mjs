import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { start } from '../../server/src/server.mjs';
import { waitFor, withBrowser } from './cdp.mjs';

const smoke = process.argv.includes('--smoke');
const artifacts = path.join(tmpdir(), 'miyoo-p3');
const shots = path.join(artifacts, 'shots');
const fixShots = path.join(tmpdir(), 'miyoo-p3-fix', 'shots');
const fixture = new URL('../../server/test/fixtures/schema-v0/', import.meta.url);
const meta = 4, shift = 8, alt = 1, ctrl = 2;
const scene = '[data-board="review-order"]';
const titleButton = scene + ' .board-title';
const hit = scene + ' .board-hit-target';
const plane = '.canvas-plane';
const menu = '[role="menu"][aria-label="画板操作"]';
const liveMenu = '[popover]:popover-open ' + menu + ', ' + menu + '[popover]:popover-open';
const composer = '.ui-annotation-presence:not([inert]) :is(.canvas-inline-composer, .annotation-edit-form) textarea';
const replyComposer = '.ui-annotation-presence:not([inert]) .canvas-inline-reply-bar textarea';
const sheet = '#unified-change-sheet-popover';
const trigger = '[data-testid="change-sheet-trigger"]';
const titleInput = '.inspector-fields input[aria-label="标题"]';
const needle = item => item.scene === 'review-order' && item.id !== 'check-total';
const rawRead = file => readFile(file, 'utf8');
const parse = async file => JSON.parse(await rawRead(file));

await mkdir(artifacts, { recursive: true });
if (!smoke) await Promise.all([mkdir(shots, { recursive: true }), mkdir(fixShots, { recursive: true })]);
const temporary = await mkdtemp(path.join(artifacts, 'e2e-'));
const project = path.join(temporary, 'project');
const canvas = path.join(project, 'canvas', 'canvas.json');
const annotations = path.join(project, 'canvas', 'annotations.json');
const layout = path.join(project, 'canvas', 'layout.json');
await cp(fixture, project, { recursive: true });
const raw = await rawRead(canvas);
const testRaw = raw.replace(/("kind": "flow"\n    }),/, '$1,\n    {"id":"secondary-flow","title":"排序验证","kind":"flow","navIcon":"icon-suo"},')
  .replace('"title": "确认订单"', '"title": "确认订单",\n      "x-extra" : [ 1e2, "保留" ]')
  .replace('"device": "phone-small"', '"device": {"w":360,"h":640,"legacy":[ 1e2 ]}');
await writeFile(canvas, testRaw);
const testNotes = (await rawRead(annotations)).replace('"text": "已核对重试提示"', '"x-extra" : { "keep": [ 1e2 ] },\n      "text": "已核对重试提示"');
await writeFile(annotations, testNotes);
const testLayout = (await rawRead(layout)).replace('"focus": "cart-ready"', '"focus": "review-order"');
await writeFile(layout, testLayout);
const app = await start({ project, port: 0 });

try {
  await withBrowser(path.join(temporary, 'chrome'), async b => {
    const shot = name => smoke ? Promise.resolve() : b.shot(path.join(shots, name + '.png'));
    const fixShot = (name, clip) => smoke ? Promise.resolve() : b.shot(path.join(fixShots, name + '.png'), clip);
    const replaceFile = async (file, raw) => {
      await writeFile(file + '.tmp', raw);
      await rename(file + '.tmp', file);
    };
    const externalNotes = async change => {
      const notes = await parse(annotations);
      change(notes.items);
      await replaceFile(annotations, JSON.stringify(notes, null, 2) + '\n');
    };
    const action = name => 'button[aria-label="' + name + '"]';
    const clickProjected = async selector => {
      await b.wait(selector);
      const point = await waitFor(async () => {
        const xy = await b.point(selector);
        await b.mouse('mouseMoved', ...xy, 'none');
        return await b.evaluate((selector, x, y) => new Promise(resolve => requestAnimationFrame(() => {
          resolve(document.elementFromPoint(x, y)?.closest(selector) === document.querySelector(selector));
        })), selector, ...xy) && xy;
      }, '相机移动后浮动控件可点击：' + selector);
      await b.clickAt(...point);
    };
    const noteAction = async label => {
      await clickProjected('.canvas-inline-card > header ' + action('更多操作'));
      await selectMenuItem(label);
    };
    const selectMenuItem = async label => {
      const menuItem = '[popover]:popover-open [role="menuitem"]';
      await b.wait(menuItem);
      const target = await b.evaluate((selector, text) => {
        const item = [...document.querySelectorAll(selector)].find(node => node.textContent.trim() === text);
        return item && [(item.getBoundingClientRect().left + item.getBoundingClientRect().right) / 2,
          (item.getBoundingClientRect().top + item.getBoundingClientRect().bottom) / 2];
      }, menuItem, label);
      assert.ok(target, '标注菜单项：' + label);
      await b.clickAt(...target);
    };
    async function propertyShortcut(modifiers) {
      const label = modifiers & shift ? '重做属性修改' : '撤销属性修改';
      await b.wait(action(label) + ':not([aria-disabled="true"]):not(:disabled)');
      await b.key('z', modifiers);
    }
    const mode = value => b.wait(plane + '[data-mode="' + value + '"]');
    const camera = () => b.evaluate(() => document.querySelector('.react-flow__viewport')?.style.transform);
    const focusBoard = async () => {
      await b.click(action('聚焦当前页面'));
      await b.wait(plane + ':not([data-camera-moving])');
    };
    const openMenu = () => b.wait(liveMenu);
    const closeMenu = () => waitFor(async () => !(await b.query(liveMenu)), '菜单关闭');
    const countGuide = () => b.evaluate(() => document.querySelectorAll('[data-guide-id]').length);
    const waitGuide = n => waitFor(async () => await countGuide() === n, '辅助线数量 ' + n);
    const visibleText = async (selector, expected) => waitFor(async () => (await b.text(selector))?.includes(expected), expected);
    const selectMenu = async label => {
      const target = await b.evaluate((sel, label) => {
        const menus = [...document.querySelectorAll(sel)];
        const item = menus.flatMap(menu => [...menu.querySelectorAll('[role="menuitem"]')])
          .find(node => node.textContent.trim() === label);
        if (!item) throw new Error('菜单项缺失：' + label);
        const rect = item.getBoundingClientRect();
        return [rect.x + rect.width / 2, rect.y + rect.height / 2];
      }, liveMenu, label);
      await b.clickAt(...target);
      await closeMenu();
    };

    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait(titleButton);
    const canvasTab = '#workspace-tab-canvas';
    const canvasPanel = '#workspace-panel-canvas';
    // 工作区标签条暂时隐藏（未发布变更，阿杰已验收）：界面无法切到需求文档标签，依赖标签的断言在隐藏期内跳过；恢复标签条后改为 true。
    const workspaceTabsVisible = false;
    const inspectorPanel = '#canvas-inspector';
    const statusHelp = '[data-slot="status-right"] ' + action('打开快捷键一览');
    const planeRect = () => b.evaluate(sel => document.querySelector(sel).getBoundingClientRect().toJSON(), plane);
    const selectedBoard = () => b.evaluate(() => document.querySelector('[data-board-surface][data-selected="true"]')?.closest('[data-board]').dataset.board);
    await b.wait(inspectorPanel + '[inert]');
    await b.wait('.canvas-controls [data-testid="agent-toolbar-trigger"][data-connected="true"]');
    assert.equal(await b.evaluate(() => document.querySelector('[data-slot="right-dock"]').getBoundingClientRect().width), 0);
    assert.equal(await b.evaluate(() => document.querySelector('[data-slot="status-agents"]').getBoundingClientRect().width), 0);
    await shot('p5a-preview');
    const originalRect = await planeRect();
    await b.click(action('属性编辑'));
    await b.wait(inspectorPanel + ':not([inert])');
    assert.deepEqual(await planeRect(), originalRect);
    await shot('p5a-inspector');
    await b.click(action('关闭检查器'));
    await b.wait(inspectorPanel + '[inert]');
    assert.deepEqual(await planeRect(), originalRect);
    await b.key('v');
    await b.click(scene + ' [data-testid="board-title-info"]');
    await b.wait(inspectorPanel + ':not([inert])');
    await b.key('Escape');
    await b.wait(inspectorPanel + '[inert]');
    await b.click(statusHelp);
    await b.wait('dialog[open][aria-label="快捷键一览"]');
    await b.key('Escape');
    await focusBoard();
    const tabCamera = await camera();
    const tabSelection = await selectedBoard();
    await b.evaluate(() => { window.miyooTestCanvasNode = document.querySelector('.canvas-plane'); });
    const menuTrigger = action('切换场景菜单');
    await b.click(menuTrigger);
    await b.wait('#desktop-scenes[inert]');
    await b.click(menuTrigger);
    await b.wait('#desktop-scenes:not([inert])');
    // 标签条隐藏期内跳过「新建需求文档标签」全流程（标签条暂时隐藏）
    if (!smoke && workspaceTabsVisible) {
      await b.click(action('新建标签页'));
      await selectMenuItem('需求文档');
      await b.wait(canvasPanel + '[inert]');
      assert.equal(await b.query(statusHelp), false);
      assert.equal(await b.evaluate(sel => document.querySelector(sel) === window.miyooTestCanvasNode
        && getComputedStyle(document.querySelector(sel).parentNode).opacity === '0', plane), true);
      const documentPanel = '.workspace-tab-content:not([hidden])';
      const tabById = '#workspace-tab-extension-1';
      await b.fill('input[aria-label="文档标题"]', '本机需求');
      await b.fill(documentPanel + ' textarea', '# Markdown 验收');
      await b.click(documentPanel + ' button[data-variant="secondary"]');
      await visibleText(documentPanel + ' .workspace-markdown h1', 'Markdown 验收');
      await visibleText(tabById, '本机需求');
      await shot('p5a-markdown');
      await b.click(canvasTab);
      assert.equal(await camera(), tabCamera);
      assert.equal(await selectedBoard(), tabSelection);
      await b.click(tabById);
      await visibleText(documentPanel + ' .workspace-markdown h1', 'Markdown 验收');
      const localMd = path.join(temporary, '本地需求.md');
      await writeFile(localMd, '# 从本地读取');
      const { root: dom } = await b.call('DOM.getDocument');
      const { nodeId: fileInput } = await b.call('DOM.querySelector', { nodeId: dom.nodeId, selector: documentPanel + ' input[type="file"]' });
      await b.call('DOM.setFileInputFiles', { files: [localMd], nodeId: fileInput });
      await visibleText(documentPanel + ' .workspace-markdown h1', '从本地读取');
      await visibleText(tabById, '本地需求');
    }
    const configuredIcon = '[data-scene-order-id="secondary-flow"] [data-glyph="LockKeyhole"]';
    await b.wait(configuredIcon);
    await b.click('[data-scene-order-id="secondary-flow"] .scene-nav-item');
    // 画布主体就绪（标签条隐藏时不依赖 #workspace-tab-canvas）
    await b.wait(canvasPanel + ':not([inert])');
    await b.wait(plane + '[aria-label="排序验证 · 场景画布"]');
    await b.click('[data-scene-order-id="checkout-flow"] .scene-nav-item');
    await b.wait(titleButton);
    if (!smoke && workspaceTabsVisible) {
      await b.click(action('关闭 本地需求'));
      assert.equal(await b.query('#workspace-tab-extension-1'), false);
    }
    console.log('实测 场景菜单收放和跨标签切场景' + (smoke || !workspaceTabsVisible ? '' : '、Markdown 粘贴与本地读取、画布节点与相机及选中状态保留') + '、状态栏入口和按需检查器通过');
    let outsideBoard, titleRaw, addedRaw, editedRaw;
    if (!smoke) {
    await focusBoard();
    await b.focus(plane);
    await b.key('c');
    await mode('comment');
    await b.click(trigger);
    await visibleText(sheet, '孤立标注（1）');
    assert.equal(await b.query(sheet + ' input[placeholder="我"]'), false);
    await b.click('[data-testid="comment-author-chip"] .review-author-trigger');
    await b.wait('[data-testid="global-settings-drawer"][open] [data-testid="global-settings-profile-panel"] input[placeholder="我"]');
    await b.fill('[data-testid="global-settings-profile-panel"] input[placeholder="我"]', "本机作者");
    await b.key("Escape");
    await waitFor(async () => !await b.query('[data-testid="global-settings-drawer"][open]'), '关闭全局设置侧边栏');
    await b.click(trigger);
    await b.click(hit);
    await b.wait(composer);
    await b.key('v');
    await b.key('c');
    await b.key('z');
    await b.key('?', shift);
    await mode('comment');
    assert.equal(await b.query('dialog[open]'), false);
    await b.fill(composer, 'P3 首行');
    await b.key('Enter', shift);
    await b.insert('第二行');
    assert.equal(await b.evaluate(sel => document.querySelector(sel).value, composer), 'P3 首行\n第二行');
    await b.call('Input.imeSetComposition', { text: '中', selectionStart: 1, selectionEnd: 1 });
    await b.call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Process', code: 'Enter', windowsVirtualKeyCode: 229 });
    assert.equal((await parse(annotations)).items.length, 2);
    await b.call('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
    await b.click(composer, 'right');
    assert.equal(await b.query(liveMenu), false);
    await shot('comment');
    await b.key('Enter');
    const added = await waitFor(async () => (await parse(annotations)).items.find(needle), '评论写盘');
    assert.deepEqual([added.text, added.author], ['P3 首行\n第二行', '本机作者']);
    assert.ok(Math.abs(added.point.x - 0.5) < 0.01 && Math.abs(added.point.y - 0.5) < 0.01);
    addedRaw = await rawRead(annotations);
    const addedPin = '[data-annotation-pin-id="' + added.id + '"]';
    await b.wait(addedPin);
    const pinOffset = () => b.evaluate((pin, board) => {
      const tip = document.querySelector(pin).getBoundingClientRect();
      const box = document.querySelector(board).getBoundingClientRect();
      return Math.hypot(tip.left + tip.width / 2 - (box.left + box.width / 2), tip.top + tip.height / 2 - (box.top + box.height / 2));
    }, addedPin, scene + ' .device-content');
    assert.ok(await pinOffset() < 2);
    const beforeZoom = await camera();
    await b.focus(plane);
    await b.key('=', meta);
    await waitFor(async () => (await camera()) !== beforeZoom && (await camera())?.includes('scale('), '相机缩放');
    await waitFor(async () => await pinOffset() < 2, '缩放后圆头像中心保持对齐');
    assert.ok(await pinOffset() < 2);
    await noteAction('编辑');
    await b.fill(composer, 'P3 已编辑');
    await b.key('Enter');
    await waitFor(async () => (await parse(annotations)).items.find(needle).text === 'P3 已编辑', '编辑评论写盘');
    await waitFor(async () => !(await b.query(composer)), '编辑评论收起输入框');
    editedRaw = await rawRead(annotations);
    assert.equal(editedRaw, addedRaw.replace('"P3 首行\\n第二行"', '"P3 已编辑"'));
    assert.equal(await b.query(replyComposer), false);
    await b.click('.canvas-inline-card .canvas-annotation-message');
    await b.wait(replyComposer);
    await b.fill(replyComposer, 'P3 回复');
    await b.key('Enter');
    await waitFor(async () => (await parse(annotations)).items.find(needle)['x-replies']?.length, '回复写盘');
    await waitFor(() => b.evaluate(selector => document.querySelector(selector)?.value === '', replyComposer), '回复发送后清空');
    await visibleText('.canvas-inline-card', 'P3 回复');
    const replied = (await parse(annotations)).items.find(needle);
    assert.deepEqual([replied['x-replies'][0].text, replied['x-replies'][0].author], ['P3 回复', '本机作者']);

    await b.call('Page.reload');
    await b.wait(titleButton);
    await focusBoard();
    await b.wait(addedPin);
    await clickProjected(addedPin);
    await visibleText('.canvas-inline-card', 'P3 回复');
    const clickDialogButton = async label => {
      await waitFor(async () => {
        const point = await b.evaluate(targetLabel => {
          const btn = [...document.querySelectorAll('dialog[open] button')].find(node => node.textContent?.trim() === targetLabel);
          if (!btn) return null;
          const rect = btn.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return null;
          return [rect.left + rect.width / 2, rect.top + rect.height / 2];
        }, label);
        if (!point) return false;
        await b.mouse('mouseMoved', ...point, 'none');
        const hits = await b.evaluate((targetLabel, x, y) => new Promise(resolve => requestAnimationFrame(() => {
          const hit = document.elementFromPoint(x, y)?.closest('button');
          resolve(Boolean(hit && hit.closest('dialog[open]') && hit.textContent?.trim() === targetLabel));
        })), label, ...point);
        if (!hits) return false;
        await b.clickAt(...point);
        return true;
      }, `确认弹窗按钮「${label}」可悬停并点击`);
    };
    await noteAction('删除');
    await b.wait('dialog[open]');
    await visibleText('dialog[open]', '删除评论？');
    await clickDialogButton('取消');
    await waitFor(async () => !(await b.query('dialog[open]')), '点击取消关闭删除对话框');
    assert.equal((await parse(annotations)).items.length, 3);
    await noteAction('删除');
    await b.wait('dialog[open]');
    await visibleText('dialog[open]', '删除评论？');
    await clickDialogButton('删除');
    await waitFor(async () => (await parse(annotations)).items.length === 2, '删除评论');
    assert.equal(await rawRead(annotations), testNotes);
    await waitFor(async () => !(await b.query('dialog[open]')), '删除后关闭对话框');
    await b.focus(plane);
    await b.key('c');
    await focusBoard();
    await b.click(hit);
    await b.wait(composer);
    await b.fill(composer, '保留中的草稿');
    const previousCamera = await camera();
    const previousSelection = await b.evaluate(() => document.querySelector('[data-selected="true"][data-board-surface]').closest('[data-board]').dataset.board);
    const started = performance.now();
    outsideBoard = testRaw.replace('"title": "异常与补充状态"', '"title": "来自外部的更新"');
    await writeFile(canvas + '.tmp', outsideBoard);
    await rename(canvas + '.tmp', canvas);
    await visibleText('.workspace-scene-directory .scene-nav', '来自外部的更新');
    const elapsed = Math.round(performance.now() - started);
    assert.ok(elapsed < 2000);
    assert.equal(await camera(), previousCamera);
    assert.equal(await b.evaluate(sel => document.querySelector(sel).value, composer), '保留中的草稿');
    assert.equal(await b.evaluate(() => document.querySelector('[data-selected="true"][data-board-surface]').closest('[data-board]').dataset.board), previousSelection);
    await b.key('Escape');
    await waitFor(async () => !await b.query(composer), '输入退场完成');
    await mode('comment');
    assert.ok(await b.evaluate(selector => document.activeElement?.matches(selector), plane),
      '关闭标注草稿立即交还画布焦点');
    await b.key('Escape');
    await mode('preview');
    console.log('评论增删改回、重载、输入法保护、版面锚点和外部刷新通过（' + elapsed + ' ms，相机、选中、草稿保留）');

    await b.key('c');
    await mode('comment');
    await b.click(trigger);
    await b.click(hit);
    await b.wait(composer);
    await b.fill(composer, '并发追加时的本机草稿');
    const remoteNote = { id: 'external-note', scene: 'review-order', point: { x: 0.3, y: 0.3 },
      text: '外部追加评论', status: 'open' };
    await externalNotes(items => items.push(remoteNote));
    await visibleText(sheet, remoteNote.text);
    assert.equal(await b.evaluate(sel => document.querySelector(sel).value, composer), '并发追加时的本机草稿');
    await b.key('Enter');
    const localNote = await waitFor(async () => (await parse(annotations)).items.find(
      item => item.text === '并发追加时的本机草稿'), '本机草稿与外部追加共存');
    assert.deepEqual((await parse(annotations)).items.find(item => item.id === remoteNote.id), remoteNote);
    await waitFor(async () => !(await b.query(composer)), '新建草稿提交成功');
    console.log('① 起草期间外部追加后，首提交成功，两条评论均在文件中');

    await noteAction('编辑');
    await b.fill(composer, '原文不变时自动重放');
    await externalNotes(items => { items[2].author = '外部作者'; });
    await b.key('Enter');
    await waitFor(async () => (await parse(annotations)).items.find(item => item.id === localNote.id).text ===
      '原文不变时自动重放', '编辑 409 后自动重放');
    await waitFor(async () => !(await b.query(composer)), '重放成功后的编辑关闭');
    await noteAction('编辑');
    await b.fill(composer, '与外部编辑冲突的草稿');
    await externalNotes(items => { items.find(item => item.id === localNote.id).text = '外部修改了原文'; });
    await visibleText(sheet, '外部修改了原文');
    await b.focus(composer);
    await b.key('Enter');
    await visibleText('.canvas-inline-card', '草稿已保留');
    assert.equal(await b.evaluate(sel => document.querySelector(sel).value, composer), '与外部编辑冲突的草稿');
    assert.equal((await parse(annotations)).items.find(item => item.id === localNote.id).text, '外部修改了原文');
    await b.fill(composer, '核对外部内容后的编辑');
    await b.key('Enter');
    await waitFor(async () => (await parse(annotations)).items.find(item => item.id === localNote.id).text ===
      '核对外部内容后的编辑', '编辑冲突后更新基线再提交');
    await waitFor(async () => !(await b.query(composer)), '冲突解决后编辑关闭');
    console.log('补充：编辑 409 在原文不变时自动重放，原文变化时保留草稿并可再次提交');

    await noteAction('编辑');
    await b.wait(composer);
    const statusButton = (where, label) => where + ' button[data-annotation-status-action="' + label + '"]';
    const overlay = '.canvas-inline-card';
    const inspector = sheet;
    const statusInEditor = label => statusButton(overlay, label);
    const commentRow = id => inspector + ' [data-annotation-id="' + id + '"]';
    const statusForLocalNote = label => statusButton(commentRow(localNote.id), label);
    await b.wait(statusInEditor('标记已完结'));
    await fixShot('annotation-edit');
    const openBytes = await rawRead(annotations);
    const resolvedBytes = openBytes.replace(/("text": "核对外部内容后的编辑"[\s\S]*?"status": )"open"/, '$1"resolved",\n      "x-verified": true');
    assert.notEqual(openBytes, resolvedBytes);
    await b.click(statusInEditor('标记已完结'));
    const resolvedPin = '[data-annotation-pin-id="' + localNote.id + '"]';
    await waitFor(async () => !(await b.query(overlay)) && !(await b.query(resolvedPin)) &&
      !(await b.query(commentRow(localNote.id))), '已处理后详情、钉子和列表项消失');
    assert.equal(await rawRead(annotations), resolvedBytes);
    assert.equal(await b.query('[data-annotation-status-action="重新打开"]'), false);
    await fixShot('resolved-pin');
    const inspectorClip = await b.evaluate(selector => {
      const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
      return { x, y, width, height, scale: 1 };
    }, inspector);
    await fixShot('inspector-comments', inspectorClip);
    await replaceFile(annotations, openBytes);
    console.log('⑤ 编辑区标记已完结后进入历史，落盘的字节差异仅是该条状态与 x-verified');

    await b.click(commentRow(remoteNote.id) + ' button.comment-entry-body-button');
    await b.wait(replyComposer);
    await b.fill(replyComposer, '目标将被外部删除的回复');
    await externalNotes(items => items.splice(items.findIndex(item => item.id === remoteNote.id), 1));
    await visibleText(sheet, '目标标注已删除，草稿已关闭。');
    await waitFor(async () => !await b.query(composer), '输入退场完成');
    await b.clickAt(...(await b.point(hit)).map((value, index) => value - (index === 0 ? 35 : 20)));
    await b.wait(composer);
    assert.equal(await b.evaluate(sel => document.querySelector(sel).value, composer), '');
    console.log('② 回复目标外部删除后检查器有提示，直接点板即可新建空草稿');
    await b.key('Escape');
    await replaceFile(annotations, testNotes);
    await b.click(trigger);
    await waitFor(async () => !(await b.query(commentRow(localNote.id))), '恢复原评论夹具，缺失的历史记录可收起');
    await b.focus(plane);
    await b.click(action('属性编辑'));
    await mode('edit');
    await b.wait(titleInput);
    await shot('edit');
    await b.fill(titleInput, 'P3 属性修改');
    await b.key('Enter');
    await visibleText(titleButton, 'P3 属性修改');
    titleRaw = await rawRead(canvas);
    assert.equal(titleRaw, outsideBoard.replace('"title": "确认订单"', '"title": "P3 属性修改"'));
    await b.focus(plane);
    await propertyShortcut(meta);
    await visibleText(titleButton, '确认订单');
    assert.equal(await rawRead(canvas), outsideBoard);
    await propertyShortcut(meta | shift);
    await visibleText(titleButton, 'P3 属性修改');
    assert.equal(await rawRead(canvas), titleRaw);
    await propertyShortcut(ctrl);
    await visibleText(titleButton, '确认订单');
    await propertyShortcut(ctrl | shift);
    await visibleText(titleButton, 'P3 属性修改');
    const statusHistory = label => '[data-slot="status-right"] ' + action(label) + ':not(:disabled):not([aria-disabled="true"])';
    await b.click(statusHistory('撤销属性修改'));
    await visibleText(titleButton, '确认订单');
    assert.equal(await rawRead(canvas), outsideBoard);
    await b.click(statusHistory('重做属性修改'));
    await visibleText(titleButton, 'P3 属性修改');
    assert.equal(await rawRead(canvas), titleRaw);
    const unrelated = titleRaw.replace('"title": "购物车有商品"', '"title": "外部修改另一画板"');
    assert.notEqual(unrelated, titleRaw);
    await replaceFile(canvas, unrelated);
    await visibleText('[data-board="cart-ready"] .board-title', '外部修改另一画板');
    await b.focus(titleInput);
    await b.evaluate(() => {
      const keys = [];
      window.miyooTestUndoKeys = keys;
      window.addEventListener('keydown', event => {
        if (event.metaKey && event.key.toLowerCase() === 'z') keys.push(event.defaultPrevented);
      });
    });
    await b.key('z', meta);
    await b.key('z', meta | shift);
    assert.deepEqual(await b.evaluate(() => window.miyooTestUndoKeys), [false, false]);
    assert.equal(await rawRead(canvas), unrelated);
    console.log('④ 检查器未修改输入框内 ⌘Z / ⌘⇧Z 保留浏览器默认处理，画板文件字节未变');
    await b.focus(plane);
    await propertyShortcut(meta);
    await visibleText(titleButton, '确认订单');
    assert.equal(await rawRead(canvas), unrelated.replace('"title": "P3 属性修改"', '"title": "确认订单"'));
    await propertyShortcut(meta | shift);
    await visibleText(titleButton, 'P3 属性修改');
    assert.equal(await rawRead(canvas), unrelated);
    console.log('③ 无关画板外部修改后仍可撤销、重做，外部字段字节保持原样');
    const deviceWidth = 'input[aria-label="画板宽度"]';
    const deviceHeight = 'input[aria-label="画板高度"]';
    await b.fill(deviceWidth, '0');
    await b.fill(deviceHeight, '844');
    await b.key('Enter');
    await visibleText('[role="alert"]', '宽和高必须大于 0');
    assert.equal(await rawRead(canvas), unrelated);
    await b.fill(deviceWidth, '400');
    await b.fill(deviceHeight, '700');
    await b.key('Enter');
    await waitFor(async () => (await parse(canvas)).scenes.find(item => item.id === 'review-order').device?.h === 700, '自定义设备写盘');
    await waitFor(async () => !(await b.query('[data-board-dirty]')), '设备表单提交完毕');
    const customDeviceBytes = await rawRead(canvas);
    assert.ok(customDeviceBytes.includes('"legacy":[ 1e2 ]'));
    await b.focus(plane);
    await propertyShortcut(meta);
    await waitFor(async () => (await rawRead(canvas)) === unrelated, '撤销尺寸保留旧设备字段原字节');
    await propertyShortcut(meta | shift);
    await waitFor(async () => (await rawRead(canvas)) === customDeviceBytes, '重做尺寸保留旧设备字段原字节');
    console.log('补充：自定义尺寸撤销与重做保留旧设备字段字节');
    await b.wait(deviceWidth + ":not([readonly])");
    const enumControl = name => `.ui-board-properties [role="combobox"][aria-label="${name}"]`;
    await visibleText(enumControl('状态'), '就绪');
    await visibleText(enumControl('主题'), '深色');
    for (const [name, value] of [['状态', 'archived'], ['主题', 'contrast']]) {
      await b.click(enumControl(name));
      const option = await waitFor(() => b.evaluate(() => {
        const item = [...document.querySelectorAll('[popover]:popover-open [role="option"]')]
          .find(option => option.textContent.trim() === '自定义…');
        if (!item) return;
        const box = item.getBoundingClientRect();
        return [box.left + box.width / 2, box.top + box.height / 2];
      }), name + '自定义选项');
      await b.clickAt(...option);
      await b.fill(`.ui-board-properties input[aria-label="${name}"]`, value);
    }
    await b.wait('.ui-board-properties input[aria-label="主题"]');
    await b.key('Enter');
    await waitFor(async () => (await parse(canvas)).scenes.some(item => item.id === 'review-order' &&
      item.status === 'archived' && item.theme === 'contrast'), '开放枚举写盘');
    await waitFor(async () => !(await b.query('[data-board-dirty]')), '枚举表单提交完毕');
    const cli = execFileSync(process.execPath, ['packages/schema/src/cli.mjs', path.dirname(canvas)], { encoding: 'utf8' });
    assert.doesNotMatch(cli, /(^|\n)error\b/i);
    const externalTheme = (await rawRead(canvas)).replace('"theme": "contrast"', '"theme": "dark"');
    await replaceFile(canvas, externalTheme);
    await waitFor(() => b.evaluate(() => document.querySelector('.ui-board-properties [role="combobox"][aria-label="主题"]')?.textContent?.includes('深色')), '外部修改同一个待撤销字段');
    await b.focus(plane);
    await b.key('z', meta);
    await visibleText('.workspace-inspector', '无法安全地撤销');
    assert.equal(await rawRead(canvas), externalTheme);
    await b.focus(plane);
    await b.key('v');
    await mode('preview');
    console.log('属性局部写盘、输入诊断、撤销重做和 schema CLI 通过');
    }

    await b.key('?', shift);
    await b.wait('dialog[open][aria-label="快捷键一览"]');
    assert.equal(await b.evaluate(() => [...document.querySelectorAll('dialog[open] .ui-shortcut-row')]
      .filter(row => row.getClientRects().length && row.querySelector('kbd')).length), 24);
    assert.ok(await b.evaluate(() => document.querySelectorAll('dialog[open] .ui-shortcut-hint').length > 0), '快捷键弹窗包含 Tooltip 补充说明图标');
    await shot('shortcuts');
    await b.key('Escape');
    await waitFor(async () => !(await b.query('dialog[open]')), '快捷键面板关闭');
    assert.equal(await b.query('.canvas-controls ' + action('打开快捷键一览')), false);
    await b.focus(plane);
    await b.key('?', shift);
    await b.wait('dialog[open][aria-label="快捷键一览"]');
    await b.key('Escape');
    await b.focus(plane);
    const fittedBefore = await camera();
    await b.key('0', meta);
    const fitted = await waitFor(async () => {
      if (await b.query(plane + '[data-camera-moving]')) return false;
      const value = await camera();
      return value !== fittedBefore && value;
    }, '⌘0 显示全部');
    await b.key('+', meta | shift);
    const larger = await waitFor(async () => {
      const value = await camera();
      return value !== fitted && value;
    }, '⌘+ 放大');
    await b.key('-', meta);
    await waitFor(async () => (await camera()) !== larger, '⌘- 缩小');
    await b.key('=', meta);
    await waitFor(async () => (await camera()) === larger, '⌘= 放大');
    await b.key('−', meta);
    await waitFor(async () => (await camera()) !== larger, '⌘− 缩小');
    await b.key('Tab');
    await b.wait('.desktop-panel--left[inert]');
    await b.key('.');
    await b.wait('.desktop-panel--left[inert]');
    await b.key('.', meta);
    await waitFor(async () => !(await b.query('.desktop-panel--left[inert]')), '⌘. 显示两侧面板');
    const reorder = '[data-scene-order-id="checkout-flow"] .scene-nav-item';
    const firstScene = '[data-scene-reorderable="true"]';
    await b.focus(reorder);
    await b.key('ArrowDown', alt);
    assert.equal(await b.evaluate(sel => document.querySelector(sel).dataset.sceneOrderId, firstScene), 'secondary-flow');
    await b.key('ArrowUp', alt);
    assert.equal(await b.evaluate(sel => document.querySelector(sel).dataset.sceneOrderId, firstScene), 'checkout-flow');
    await b.focus(plane);
    const unchanged = await camera();
    await b.key('r');
    await delay(80);
    assert.equal(await camera(), unchanged);
    await mode('preview');
    assert.equal(await b.query('dialog[open]'), false);
    await b.mouse('mouseMoved', 750, 170, 'none');
    await b.focus(plane);
    await b.keyEvent(' ');
    await b.wait(plane + '[data-space-pan]');
    await b.mouse('mousePressed', 750, 170, 'left', 1);
    await b.mouse('mouseMoved', 780, 180, 'left', 1);
    await b.mouse('mouseMoved', 810, 190, 'left', 1);
    await waitFor(async () => (await camera()) !== unchanged, 'Space 拖动平移');
    await b.mouse('mouseReleased', 810, 190);
    await b.keyEvent(' ', 0, 'keyUp');
    assert.equal(await b.query(plane + '[data-space-pan]'), false);
    console.log('模式、缩放、面板、排序、拖动、快捷键一览与 R 无行为通过');

    const findBlank = () => b.evaluate(() => {
      const isBlank = (px, py) => {
        const node = document.elementFromPoint(px, py);
        return Boolean(node?.closest('.canvas-plane') && !node.closest('[data-board], [data-canvas-controls], [data-guide-id], a, button'));
      };
      for (let y = 170; y < 740; y += 50) {
        for (let x = 520; x < 1120; x += 45) {
          if (isBlank(x, y) && isBlank(x + 30, y + 30) && isBlank(x + 60, y + 60) && isBlank(x, y + 45)) {
            return [x, y];
          }
        }
      }
      throw new Error('找不到空白画布');
    });
    const blank = await findBlank();
    const blankRight = async () => { await b.clickAt(...blank, 'right'); await openMenu(); };
    await blankRight();
    await shot('context-canvas');
    await b.click(liveMenu, 'right');
    await openMenu();
    await selectMenu('添加竖向辅助线');
    await waitGuide(1);
    await b.clickAt(blank[0] + 30, blank[1] + 30, 'right');
    await openMenu();
    await selectMenu('添加横向辅助线');
    await waitGuide(2);
    await b.clickAt(blank[0] + 60, blank[1] + 60, 'right');
    await openMenu();
    await selectMenu('隐藏辅助线');
    await waitGuide(0);
    await blankRight();
    await selectMenu('显示辅助线');
    await waitGuide(2);
    const guide = '[data-guide-axis="x"]';
    await b.clickAt(blank[0], blank[1] + 45, 'right');
    await openMenu();
    await shot('context-guide');
    await selectMenu('删除此辅助线');
    await waitGuide(1);
    await b.clickAt(blank[0] + 60, blank[1] + 60, 'right');
    await openMenu();
    await selectMenu('清空辅助线');
    await waitGuide(0);
    await blankRight();
    await selectMenu('添加竖向辅助线');
    await waitGuide(1);
    await b.clickAt(blank[0], blank[1] + 45);
    await b.key('Delete');
    await waitGuide(0);
    await blankRight();
    await selectMenu('添加竖向辅助线');
    await waitGuide(1);
    await b.clickAt(blank[0], blank[1] + 45);
    await b.key('Backspace');
    await waitGuide(0);
    assert.equal(await b.query(guide), false);

    await focusBoard();
    await b.wait(titleButton);
    await b.click(titleButton, 'right');
    await openMenu();
    await shot('context-board');

    // 从 drag-boards 承接：标题带拖动落盘 + 刷新保留 + Cmd+Z 撤销 / Cmd+Shift+Z 重做
    await b.key('Escape');
    await closeMenu();
    await b.wait(plane + '[data-board-move-enabled]');
    const boardPos = () => b.evaluate(() => {
      const el = document.querySelector('.react-flow__node[data-id="review-order"]');
      if (!el) return null;
      const { e, f } = new DOMMatrix(el.style.transform);
      return { x: e, y: f };
    });
    const moveHistory = () => b.evaluate(() => Object.keys(sessionStorage)
      .filter(name => name.startsWith('miyoo-board-moves:'))
      .sort()
      .map(name => `${name}=${sessionStorage.getItem(name)}`)
      .join('\n'));
    const origPos = (await parse(layout)).nodes['review-order'];
    const origDom = await waitFor(() => boardPos(), '读取画板初始坐标');
    const dragDelta = { x: 0, y: 120 };
    const waitBoardAt = (domExpected, diskExpected, checkDisk = true) => waitFor(async () => {
      const domPos = await boardPos();
      if (!domPos || domPos.x !== domExpected.x || domPos.y !== domExpected.y) return false;
      if (!checkDisk) return true;
      const disk = (await parse(layout)).nodes['review-order'];
      return disk?.x === diskExpected.x && disk?.y === diskExpected.y;
    }, '画板位置与落盘 ' + JSON.stringify(diskExpected));
    await waitBoardAt(origDom, origPos);
    const scale = await b.evaluate(sel => Number(document.querySelector(sel).style.getPropertyValue('--miyoo-camera-zoom')), plane);
    const dragStart = await waitFor(async () => {
      const xy = await b.point(titleButton);
      await b.mouse('mouseMoved', ...xy, 'none');
      return await b.evaluate((x, y) => Boolean(document.elementFromPoint(x, y)?.closest('[data-board-move-handle]')), ...xy) && xy;
    }, '画板标题带可拖动手柄');
    const lastHistory = await moveHistory();
    await b.mouse('mousePressed', dragStart[0], dragStart[1], 'left', 1);
    await b.wait(plane + '[data-board-press]');
    const dropPoint = [dragStart[0] + dragDelta.x * scale, dragStart[1] + dragDelta.y * scale];
    await b.mouse('mouseMoved', dropPoint[0], dropPoint[1], 'left', 1);
    await b.wait(plane + '[data-board-moving]');
    await waitFor(async () => {
      const domPos = await boardPos();
      return domPos && Math.abs(domPos.y - origDom.y) >= 80;
    }, '拖动预览位移生效');
    assert.deepEqual((await parse(layout)).nodes['review-order'], origPos, '松手前不写入 layout.json');
    await b.mouse('mouseReleased', dropPoint[0], dropPoint[1]);
    await waitFor(async () => !(await b.query(plane + '[data-board-moving]')), '退出拖动预览');
    const movedDisk = await waitFor(async () => {
      const disk = (await parse(layout)).nodes['review-order'];
      return disk && (disk.x !== origPos.x || disk.y !== origPos.y) && disk;
    }, '松手后拖动坐标落盘');
    const movedDom = { x: origDom.x + (movedDisk.x - origPos.x), y: origDom.y + (movedDisk.y - origPos.y) };
    await waitBoardAt(movedDom, movedDisk, true);
    await waitFor(async () => (await moveHistory()) !== lastHistory, '移动历史已记录');
    await b.call('Page.reload');
    await b.wait(titleButton);
    await waitBoardAt(movedDom, movedDisk, true);
    await b.focus(plane);
    await b.key('z', meta);
    await waitBoardAt(origDom, origPos, true);
    await b.key('z', meta | shift);
    await waitBoardAt(movedDom, movedDisk, true);
    await b.key('z', meta);
    await waitBoardAt(origDom, origPos, true);
    console.log('画板标题带拖动落盘、刷新保留与 ⌘Z 撤销重做通过');

    if (!smoke) {
    await b.click(titleButton, 'right');
    await openMenu();
    const disabled = await b.evaluate(sel => [...document.querySelector(sel).querySelectorAll('[role="menuitem"]')].filter(
      node => node.matches('[aria-disabled="true"], :disabled')).map(node => node.textContent.trim()), liveMenu);
    assert.deepEqual(disabled, ['返回上一页', '前进', '刷新当前画板', '在新标签页打开页面']);
    const disabledCenters = await b.evaluate(sel => {
      const items = document.querySelector(sel).querySelectorAll('[role="menuitem"][aria-disabled="true"], [role="menuitem"]:disabled');
      return [...items].map(item => {
        const r = item.getBoundingClientRect();
        return [r.x + r.width / 2, r.y + r.height / 2];
      });
    }, liveMenu);
    for (const center of disabledCenters) {
      await b.clickAt(...center);
      await openMenu();
    }
    await b.key('Escape');
    await closeMenu();
    for (const [key, mods] of [['ContextMenu', 0], ['F10', shift]]) {
      await b.focus(titleButton);
      await b.key(key, mods);
      await openMenu();
      await waitFor(() => b.evaluate(() => Boolean(document.activeElement.closest('[role="menu"]'))), '菜单接收焦点');
      assert.ok(await b.evaluate((sel, trigger) => {
        const menuRect = document.querySelector(sel).getBoundingClientRect();
        const triggerRect = document.querySelector(trigger).getBoundingClientRect();
        return Math.abs(menuRect.left - triggerRect.left) <= 8 && Math.abs(menuRect.top - triggerRect.bottom) <= 8;
      }, liveMenu, titleButton));
      await b.key('Home');
      const first = await b.evaluate(() => document.activeElement.textContent.trim());
      assert.equal(first, '聚焦此画板');
      await b.key('ArrowDown');
      assert.equal(await b.evaluate(() => document.activeElement.textContent.trim()), '添加竖向辅助线');
      await b.key('ArrowUp');
      assert.equal(await b.evaluate(() => document.activeElement.textContent.trim()), '聚焦此画板');
      await b.key('End');
      assert.equal(await b.evaluate(() => document.activeElement.textContent.trim()), '添加横向辅助线');
      await b.key('Home');
      await b.key(key === 'ContextMenu' ? 'Enter' : ' ');
      await closeMenu();
      await waitFor(() => b.evaluate(sel => document.activeElement.matches(sel), titleButton), '焦点回到画板标题');
    }
    await b.click(scene + ' .pending-board', 'right');
    assert.equal(await b.query(liveMenu), false);
    await b.click(action('画布缩放'), 'right');
    assert.equal(await b.query(liveMenu), false);
    assert.equal(await b.query('.canvas-controls ' + action('打开快捷键一览')), false);
    await b.focus(plane);
    await b.key('?', shift);
    await b.click('dialog[open]', 'right');
    assert.equal(await b.query(liveMenu), false);
    await b.key('Escape');
    const blankAfter = await findBlank();
    await b.clickAt(...blankAfter, 'right');
    await openMenu();
    await selectMenu('添加竖向辅助线');
    await waitGuide(1);
    await b.clickAt(blankAfter[0] + 40, blankAfter[1] + 40, 'right');
    await openMenu();
    await selectMenu('隐藏辅助线');
    await waitGuide(0);
    await b.call('Page.reload');
    await b.wait(titleButton);
    await waitGuide(0);
    const blankReload = await findBlank();
    await b.clickAt(...blankReload, 'right');
    await openMenu();
    await selectMenu('显示辅助线');
    await waitGuide(1);
    const guidePrefs = await b.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('miyoo-canvas-guides:')));
    assert.equal(guidePrefs.length, 1);
    const layoutDiff = await rawRead(layout);
    assert.equal(layoutDiff, testLayout);
    await writeFile(path.join(artifacts, 'canvas-before.json'), outsideBoard);
    await writeFile(path.join(artifacts, 'canvas-after.json'), titleRaw);
    await writeFile(path.join(artifacts, 'annotations-before.json'), testNotes);
    await writeFile(path.join(artifacts, 'annotations-added.json'), addedRaw);
    await writeFile(path.join(artifacts, 'annotations-edited.json'), editedRaw);
    console.log('三种右键菜单、原生菜单让路、键盘位置、禁用项、辅助线和焦点回位通过');

    const flowGroup = '.scene-nav-group[aria-label="用户使用场景"]';
    const flowHeader = flowGroup + ' .scene-nav-group-heading';
    const checkoutRow = '[data-scene-order-id="checkout-flow"]';
    const secondaryRow = '[data-scene-order-id="secondary-flow"]';
    const order = () => b.evaluate(selector => [...document.querySelectorAll(selector + ' [data-scene-order-id]')]
      .map(row => row.dataset.sceneOrderId).join(','), flowGroup);
    const waitOrder = expected => waitFor(async () => await order() === expected.join(','), '场景次序 ' + expected.join('、'));
    const waitDisplaced = row => waitFor(() => b.evaluate(selector => Boolean(document.querySelector(selector)?.style.transform), row),
      '拖动到另一场景');
    const [mouseFromX, mouseFromY] = await b.point(checkoutRow + ' .scene-nav-item');
    const [mouseToX, mouseToY] = await b.point(secondaryRow + ' .scene-nav-item');
    await b.mouse('mouseMoved', mouseFromX, mouseFromY, 'none');
    await b.mouse('mousePressed', mouseFromX, mouseFromY, 'left', 1);
    await b.wait(checkoutRow + '[data-scene-dragging="true"]');
    await b.mouse('mouseMoved', mouseToX, mouseToY, 'left', 1);
    await waitDisplaced(secondaryRow);
    await b.mouse('mouseReleased', mouseToX, mouseToY);
    await waitOrder(['secondary-flow', 'checkout-flow']);
    // @dnd-kit 在放下后的 50ms 内拦截 click，模拟下一次独立操作。
    await delay(60);
    await b.click(flowHeader + ' .ui-section-title');
    await b.wait(flowHeader + '[aria-expanded="false"]');
    assert.equal((await b.text(flowHeader + ' .ui-section-count')).trim(), '2');
    await b.call('Page.reload');
    await b.wait(flowHeader + '[aria-expanded="false"]');
    await waitFor(() => b.evaluate(selector => document.querySelector(selector).getClientRects().length === 0, checkoutRow), '折叠动效结束');

    await b.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await b.call('Emulation.setDeviceMetricsOverride', { width: 560, height: 720, deviceScaleFactor: 1, mobile: true });
    await b.call('Emulation.setTouchEmulationEnabled', { enabled: true });
    const drawer = '.workspace-drawer[open][aria-label="场景"]';
    const touch = (type, touchPoints = []) => b.call('Input.dispatchTouchEvent', { type, touchPoints });
    async function tap(selector) {
      await b.wait(selector);
      const [x, y] = await waitFor(async () => {
        const point = await b.point(selector);
        return b.evaluate(async (selector, [x, y]) => {
          await new Promise(requestAnimationFrame);
          const node = document.querySelector(selector);
          const { left, top, width, height } = node.getBoundingClientRect();
          const stable = Math.abs(x - (left + width / 2)) < 1 && Math.abs(y - (top + height / 2)) < 1;
          return stable && document.elementFromPoint(x, y)?.closest(selector) === node && [x, y];
        }, selector, point);
      }, '触摸目标可点：' + selector);
      await touch('touchStart', [{ x, y }]);
      await touch('touchEnd');
    }
    await tap(action('切换场景'));
    await b.wait(drawer + ' ' + flowHeader + '[aria-expanded="false"]');
    await tap(flowHeader);
    await b.wait(flowHeader + '[aria-expanded="true"]');
    await waitOrder(['secondary-flow', 'checkout-flow']);
    const [touchFromX, touchFromY] = await b.point(secondaryRow + ' .scene-nav-item');
    const [touchToX, touchToY] = await b.point(checkoutRow + ' .scene-nav-item');
    await touch('touchStart', [{ x: touchFromX, y: touchFromY }]);
    await b.wait(secondaryRow + '[data-scene-dragging="true"]');
    await touch('touchMove', [{ x: touchToX, y: touchToY }]);
    await waitDisplaced(checkoutRow);
    await touch('touchEnd');
    await waitOrder(['checkout-flow', 'secondary-flow']);
    await delay(60);
    await tap(secondaryRow + ' .scene-nav-item');
    await b.wait(plane + '[aria-label="排序验证 · 场景画布"]');
    await waitFor(async () => !await b.query(drawer), '导航抽屉选中后关闭');
    console.log('实测 鼠标拖动、折叠刷新记忆、触摸拖动、窄屏抽屉切场景和配置图标通过');
    }
  });
  if (!smoke) console.log('截图与字节比对样本：' + artifacts);
} finally {
  app.server.closeAllConnections();
  await app.close();
  await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function CSSescape(value) {
  return value.replace(/[^a-zA-Z0-9_-]/g, char => '\\' + char);
}
