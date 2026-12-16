import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { start } from '../../server/src/server.mjs';
import { waitFor, withBrowser } from './cdp.mjs';

const artifacts = path.join(tmpdir(), 'miyoo-p4c2');
const shots = path.join(artifacts, 'shots');
const visualShots = path.join(tmpdir(), 'miyoo-p4d', 'shots');
const fixture = new URL('../../server/test/fixtures/schema-v0/', import.meta.url);
// Six locally generated H.264 frames in an MP4 container, with no audio track.
const video = fileURLToPath(new URL('./fixtures/annotation.mp4', import.meta.url));
const scene = 'review-order';
const plane = '.canvas-plane';
const board = '[data-board="' + scene + '"]';
const content = board + ' .device-content';
const hit = board + ' .board-hit-target';
const overlay = '.canvas-inline-card';
const sheet = '#unified-change-sheet-popover';
const trigger = '[data-testid="change-sheet-trigger"]';
const tooltip = '[data-testid="inline-pin-hover-preview"]';
const replyField = overlay + ' .canvas-inline-reply-bar textarea';
const addField = '.canvas-inline-composer textarea';
const dialog = 'dialog[open]';
const cluster = '.canvas-screen-pin[data-cluster="true"]';
const parked = 'button[aria-label="恢复未发送评论"]';
const action = label => 'button[aria-label="' + label + '"]';
const pin = id => '[data-annotation-pin-id="' + id + '"]';
const row = id => '[data-annotation-id="' + id + '"]';
const more = id => '[data-reply-id="' + id + '"] ' + action('更多操作');
const when = '2026-11-25T12:00:00Z';
const reply = (id, text) => ({ id, text, author: '产品同事', createdAt: when });
const first = reply('change-this', '原回复内容');
const second = reply('remove-this', '这条回复可单独删除');
const note = (id, x, y, text, extra) => ({
  id, scene, point: { x, y }, text, author: '评审同事', createdAt: when, status: 'open', ...extra,
});
const sample = {
  schema: 'miyoo/0',
  items: [
    note('near-one', 0.26, 0.22, '确认价格与结算栏一致。'),
    note('near-two', 0.40, 0.22, '这里补一条状态提示。'),
    note('main-note', 0.68, 0.63, '支付方式默认选中，确认是否需要在提交前展示切换入口。', {
      'x-extra': { keep: [100] }, 'x-replies': [first, second],
    }),
  ],
};

await Promise.all([mkdir(shots, { recursive: true }), mkdir(visualShots, { recursive: true })]);
const temp = await mkdtemp(path.join(artifacts, 'e2e-'));
const project = path.join(temp, 'project');
const runtime = path.join(temp, 'home');
const desc = path.join(project, 'canvas');
const file = path.join(desc, 'annotations.json');
const screenshot = path.join(temp, '评审截图.png');
let app;
const oldHome = process.env.MIYOO_HOME;
try {
  await cp(fixture, project, { recursive: true });
  const layout = path.join(desc, 'layout.json');
  await writeFile(layout, (await readFile(layout, 'utf8')).replace('"focus": "cart-ready"', '"focus": "' + scene + '"'));
  const raw = data => JSON.stringify(data, null, 2).replace(/"keep": \[\s*100\s*\]/, '"keep" : [ 1e2 ]') + '\n';
  await writeFile(file, raw(sample));
  process.env.MIYOO_HOME = runtime;
  app = await start({ project, port: 0 });

  await withBrowser(path.join(temp, 'chrome'), async b => {
    const waitGone = selector => waitFor(async () => !(await b.query(selector)), '收起 ' + selector);
    const shot = name => b.shot(path.join(shots, name + '.png'));
    const currentSource = () => readFile(file, 'utf8');
    const getNotes = async () => JSON.parse(await currentSource()).items;
    const findNote = async id => (await getNotes()).find(item => item.id === id);
    const getReplies = async () => (await findNote('main-note'))['x-replies'];
    const enabled = selector => selector + ':not(:disabled):not([aria-disabled="true"])';
    const zoom = () => b.evaluate(() => Number(document.querySelector('.canvas-plane').style.getPropertyValue('--miyoo-camera-zoom')));
    const hover = async selector => {
      await b.wait(selector);
      await b.evaluate(sel => Promise.all(document.querySelector(sel).getAnimations().map(animation =>
        animation.finished.catch(() => {}))), selector);
      await b.mouse('mouseMoved', ...await b.point(selector), 'none');
    };
    const openMenu = async selector => {
      await b.wait(selector);
      await b.focus(selector);
      await b.key('ArrowDown');
      await b.wait('[popover]:popover-open [role="menuitem"]');
      await waitFor(() => b.evaluate(() => document.activeElement?.getAttribute('role') === 'menuitem'), '菜单键盘焦点');
    };
    const focused = () => b.evaluate(() => document.activeElement?.textContent.trim());
    const preview = name => overlay + ' .annotation-attachment[title="' + name + '"]';
    async function chooseFiles(files) {
      const { root } = await b.call('DOM.getDocument');
      const { nodeId } = await b.call('DOM.querySelector', { nodeId: root.nodeId, selector: overlay + ' input[type="file"]' });
      assert.ok(nodeId);
      await b.call('DOM.setFileInputFiles', { nodeId, files });
    }

    await b.call('Emulation.setDeviceMetricsOverride', { width: 1520, height: 980, deviceScaleFactor: 2, mobile: false });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait(board + ' .board-title');
    await b.click(action('聚焦当前页面'));
    await b.focus(plane);
    await b.key('c');
    await b.wait(plane + '[data-mode="comment"]');
    await waitGone('#canvas-inspector:not([inert])');
    assert.equal(await b.query(sheet + ', #canvas-inspector:not([inert])'), false, '进入标注模式不得自动打开评审列表');
    const [nx, ny] = await b.point(hit);
    await b.clickAt(nx - 60, ny + 40);
    await b.wait(addField);
    await b.fill(addField, '主动触发前新建标注');
    await b.key('Enter');
    await waitFor(async () => (await getNotes()).find(item => item.text === '主动触发前新建标注'), '主动触发前新建标注写盘');
    await waitGone(addField);
    assert.equal(await b.query(sheet + ', #canvas-inspector:not([inert])'), false, '提交标注不得自动打开评审列表');
    await b.wait(overlay);
    await b.click(action('收起讨论'));
    await waitGone(overlay);
    await b.click(pin('main-note'));
    await b.wait(overlay);
    assert.equal(await b.query(sheet + ', #canvas-inspector:not([inert])'), false, '点击已有图钉不得自动打开评审列表');
    await b.key('Escape');
    await waitGone(overlay);
    if (!await b.query(sheet)) await b.click(trigger);
    await b.wait(sheet);
    await b.click(trigger);
    await waitGone(sheet);
    await waitGone('#canvas-inspector:not([inert])');
    if (!await b.query(sheet)) await b.click(trigger);
    await b.wait(sheet);
    await b.click(action('画布缩放'));
    await b.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].find(node => node.textContent.trim() === '50%').click());
    await waitFor(async () => await zoom() === 0.5, '画布缩放到 50%');
    await b.wait(cluster);
    assert.equal(await b.text(cluster), '2');
    await waitGone(pin('near-one'));

    const mainPin = pin("main-note");
    const pinWidth = () => b.evaluate(selector => document.querySelector(selector).offsetWidth, mainPin);
    assert.equal(await pinWidth(), 28);
    assert.equal(await b.evaluate(selector => document.querySelector(selector).offsetHeight, mainPin), 28);
    await hover(row("main-note"));
    await b.wait(pin('main-note') + '[data-nudge="true"]');
    await hover(pin('main-note'));
    await b.wait(tooltip);
    await b.wait(row('main-note') + '[data-review-highlighted="true"]');
    assert.equal(await pinWidth(), 28);
    assert.ok(await b.evaluate(sel => document.querySelector(sel).offsetWidth > 100, tooltip));
    assert.match(await b.text(tooltip), /评审同事.*支付方式默认选中/);
    await shot('pin-hover-and-cluster');
    await b.click(cluster);
    await waitFor(async () => await zoom() >= 1, '聚合点放大到至少 100%');
    await waitGone(cluster);
    await b.wait(pin('near-one'));
    await b.wait(pin('near-two'));
    await b.focus(pin('main-note'));
    await b.wait(tooltip);
    await b.wait(row('main-note') + '[data-review-highlighted="true"]');
    console.log('实测 50% 聚合两钉、放大后拆分，悬停和焦点摘要及列表双向联动通过');

    const [x, y] = await b.point(hit);
    await b.clickAt(x - 78, y + 25);
    await b.wait(addField);
    const draftText = '切走后依然保留的标注草稿';
    await b.fill(addField, draftText);
    const assertComposerAppearance = async (submit, container = submit === '交给 Agent' ? '.canvas-inline-composer' : overlay) => {
      const appearance = () => b.evaluate((overlay, submit) => {
        const card = document.querySelector(overlay);
        const button = card.querySelector(submit);
        const box = card.getBoundingClientRect();
        const send = button.getBoundingClientRect();
        return [card.offsetWidth, send.left >= box.left && send.right <= box.right, getComputedStyle(button).backgroundColor];
      }, container, action(submit));
      await waitFor(async () => (await appearance())[2] === "rgb(149, 51, 236)", "发送按钮显示紫色");
      assert.deepEqual(await appearance(), [320, true, "rgb(149, 51, 236)"]);
    };
    await assertComposerAppearance("交给 Agent");
    await b.key('Escape');
    await waitGone(addField);
    assert.equal(await b.evaluate(selector => document.querySelectorAll(selector).length, parked), 0, '按 Esc 直接取消本次评论且不残留挂起图钉');

    await b.clickAt(x - 78, y + 25);
    await b.wait(addField);
    await b.fill(addField, draftText);
    await b.clickAt(x - 50, y + 35);
    await b.wait(parked);
    await shot('parked-draft');
    await b.click(parked);
    await b.wait(addField);
    assert.equal(await b.evaluate(selector => document.querySelector(selector).value, addField), draftText);
    await b.key('Enter');
    await waitFor(async () => (await getNotes()).find(item => item.text === draftText), '恢复草稿后写盘');
    await waitGone(parked);
    await waitGone(addField);

    await b.click(row('main-note') + ' .comment-entry-body-button');
    await b.wait(more(first.id));
    assert.equal(await b.evaluate(selector => document.querySelector(selector).closest('#workspace') === null, overlay), true);
    assert.ok(await b.evaluate((selector, viewport) => {
      const card = document.querySelector(selector).getBoundingClientRect();
      const plane = document.querySelector(viewport).getBoundingClientRect();
      return card.left >= plane.left && card.right <= plane.right && card.top >= plane.top && card.bottom <= plane.bottom;
    }, overlay, plane));
    await openMenu(more(first.id));
    await b.key('End');
    assert.equal(await focused(), '删除');
    await b.key('ArrowUp');
    assert.equal(await focused(), '编辑');
    await b.key('ArrowDown');
    assert.equal(await focused(), '删除');
    await b.key('Home');
    assert.equal(await focused(), '编辑');
    await b.key('Escape');
    await waitGone('[popover]:popover-open [role="menuitem"]');
    await b.wait(replyField);
    await openMenu(more(first.id));
    await b.key('Home');
    await b.key('Enter');
    const inline = '[data-reply-id="' + first.id + '"] textarea';
    await b.wait(inline);
    await b.fill(inline, '取消这次输入');
    await b.key('Escape');
    await waitGone(inline);
    const before = await currentSource();
    await openMenu(more(first.id));
    await b.key('Home');
    await b.key('Enter');
    await b.wait(inline);
    await b.fill(inline, '已在行内编辑');
    await b.key('Enter');
    await waitFor(async () => (await getReplies())[0].text === '已在行内编辑', '编辑回复写盘');
    await waitGone(inline);
    const edited = before.replace('"原回复内容"', '"已在行内编辑"');
    assert.equal(await currentSource(), edited);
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

    await openMenu(more(second.id));
    await b.key('End');
    await b.key('Enter');
    await b.wait(dialog);
    assert.match(await b.text(dialog), /删除回复？/);
    await clickDialogButton('取消');
    await waitGone(dialog);
    assert.equal((await getReplies()).length, 2, '取消删除回复后保留原回复');
    await openMenu(more(second.id));
    await b.key('End');
    await b.key('Enter');
    await b.wait(dialog);
    assert.match(await b.text(dialog), /删除回复？/);
    await clickDialogButton('删除');
    await waitFor(async () => (await getReplies()).length === 1, '删除第二条回复');
    await waitGone(dialog);
    const expected = JSON.parse(edited);
    expected.items.find(item => item.id === 'main-note')['x-replies'].pop();
    assert.deepEqual(JSON.parse(await currentSource()), expected);
    assert.equal(await currentSource(), edited.replace(/,\n        \{\n          "id": "remove-this",[\s\S]*?\n        \}/, ''));
    console.log('实测 Esc 停泊并恢复提交、菜单完整键盘导航、行内取消／编辑及单条回复删除的字节差异通过');

    const closeAnnotation = async () => {
      await waitFor(async () => {
        const selector = action('收起讨论');
        const point = await b.point(selector);
        if (!point) return false;
        await b.mouse('mouseMoved', ...point, 'none');
        const hits = await b.evaluate((selector, x, y) => new Promise(resolve => requestAnimationFrame(() => {
          resolve(Boolean(document.elementFromPoint(x, y)?.closest(selector)));
        })), selector, ...point);
        if (!hits) return false;
        await b.clickAt(...point);
        return true;
      }, '关闭标注按钮可点击');
    };
    await closeAnnotation();
    await waitGone(overlay);
    await b.focus(plane);
    if (!await b.query(plane + '[data-mode="edit"]')) await b.click(action('属性编辑'));
    await waitGone('.canvas-pin-layer');
    if (await b.query(sheet)) await b.click(trigger);
    const clip = await b.evaluate(selector => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return { x: Math.ceil(rect.x), y: Math.ceil(rect.y), width: Math.floor(rect.width) - 1,
        height: Math.floor(rect.height) - 1, scale: 1 };
    }, content);
    await b.shot(screenshot, clip);
    await b.key('c');
    await b.wait(plane + '[data-mode="comment"]');
    await waitGone('#canvas-inspector:not([inert])');
    if (!await b.query(sheet)) await b.click(trigger);
    await b.wait(sheet);
    await b.click(row('main-note') + ' .comment-entry-body-button');
    await b.wait(replyField);
    await b.evaluate((selector, encoded) => {
      const image = new File([Uint8Array.from(atob(encoded), char => char.charCodeAt(0))], '评审截图.png', { type: 'image/png' });
      const clipboardData = new DataTransfer();
      clipboardData.items.add(image);
      document.querySelector(selector).dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, replyField, (await readFile(screenshot)).toString('base64'));
    await b.wait(preview('评审截图.png'));

    await b.click(preview('评审截图.png'));
    await waitFor(() => b.evaluate(() => document.querySelector('dialog[open] img')?.naturalWidth > 0), '待发送 PNG 预览');
    await b.key('Escape');
    await waitGone(dialog);
    await b.wait(replyField);
    await chooseFiles([video]);
    await b.wait(preview('annotation.mp4'));
    await b.click(preview('annotation.mp4'));
    await waitFor(() => b.evaluate(() => document.querySelector('dialog[open] video')?.videoWidth === 96), '待发送 MP4 预览');
    await b.key('Escape');
    await waitGone(dialog);
    await chooseFiles([screenshot]);
    await waitFor(() => b.evaluate(() => document.querySelectorAll('[aria-label="待发送附件"] .annotation-attachment').length === 3), '同时支持文件选图');
    await b.click(overlay + ' .annotation-image-draft:last-child ' + action('移除附件 评审截图.png'));
    await waitFor(() => b.evaluate(() => document.querySelectorAll('[aria-label="待发送附件"] .annotation-attachment').length === 2), '移除重复图片');

    await b.fill(replyField, '换一条标注后仍保留');
    await b.click(pin('near-one'));
    await b.wait(replyField);
    assert.equal(await b.evaluate(selector => document.querySelector(selector).value, replyField), '');
    await b.click(row('main-note') + ' .comment-entry-body-button');
    await b.wait(preview("annotation.mp4"));
    assert.equal(await b.evaluate(selector => document.querySelector(selector).value, replyField), "换一条标注后仍保留");
    await assertComposerAppearance("交给 Agent", overlay);
    assert.match(await b.text(sheet), /待办/);
    assert.equal(await b.query(sheet + " input"), false);
    const commentTool = action("添加标注") + '[aria-pressed="true"]';
    await b.wait(commentTool);
    assert.ok(await b.evaluate(selector => {
      const button = document.querySelector(selector);
      const style = getComputedStyle(button);
      const color = name => {
        const probe = document.createElement("span");
        probe.style.color = name;
        button.append(probe);
        const value = getComputedStyle(probe).color;
        probe.remove();
        return value;
      };
      return style.backgroundColor === color("#18181B") &&
        style.color === color("white");
    }, commentTool));
    await b.click(action('收起讨论'));
    await waitGone(overlay);
    await hover(pin("near-two"));
    await waitFor(() => b.evaluate(selector => {
      const button = document.querySelector(selector);
      const summary = document.querySelector('[data-testid="inline-pin-hover-preview"]');
      return button.offsetWidth === 28 && getComputedStyle(button).backgroundColor === 'rgb(255, 255, 255)' &&
        summary?.textContent.includes('这里补一条状态提示') && getComputedStyle(summary).opacity === '1';
    }, pin("near-two")), "圆头像旁显示白底摘要");
    await b.shot(path.join(visualShots, "03-comment-pin-and-detail.png"));
    assert.equal(await b.query(replyField), false, '悬停显示正文，不显示回复输入框');
    await b.click(row('main-note') + ' .comment-entry-body-button');
    await b.wait(replyField);
    await b.wait(preview('annotation.mp4'));
    await b.focus(replyField);
    await b.evaluate(selector => document.querySelector(selector).select(), replyField);
    await b.key('Backspace');
    await b.wait(enabled(action('交给 Agent')));
    await b.click(action('交给 Agent'));
    const saved = await waitFor(async () => (await getReplies()).find(item => item['x-attachments']?.length === 2), '纯附件回复写盘');
    assert.equal(saved.text, '');
    const uuid = saved['x-attachments'].find(item => item.kind === 'video').id;
    const { scope } = await (await fetch(app.origin + '/' + app.slug + '/api/canvas')).json();
    const media = path.join(runtime, 'review-media', scope);
    const location = '/' + app.slug + '/api/annotations/media?id=' + uuid;
    assert.deepEqual(await readdir(media), [uuid + '.mp4']);
    assert.equal((await readdir(desc)).some(entry => entry.endsWith('.mp4')), false);

    await b.wait('[aria-label="回复附件"] .annotation-attachment');
    await openMenu(overlay + ' > header ' + action('更多操作'));
    await shot('detail-with-attachments');
    await b.key('Escape');
    await b.click(preview('评审截图.png'));
    await waitFor(() => b.evaluate(() => {
      const img = document.querySelector('dialog[open] img');
      return img?.complete && img.naturalWidth > 0;
    }), '已发送 PNG 完整加载');
    await b.evaluate(() => Promise.allSettled(document.querySelector('dialog[open]')
      .getAnimations({ subtree: true }).map(animation => animation.finished)));
    await shot('attachment-preview-dialog');
    await b.key('Escape');
    await waitGone(dialog);
    await b.click(preview('annotation.mp4'));
    await waitFor(() => b.evaluate(() => document.querySelector('dialog[open] video')?.videoWidth === 96), '已发送 MP4 元数据加载');
    const status = await b.evaluate(url => performance.getEntriesByName(location.origin + url).at(-1)?.responseStatus, location);
    assert.ok([200, 206].includes(status), '浏览器视频请求 HTTP ' + status);
    await b.evaluate(() => document.querySelector('dialog[open] video').play());
    await waitFor(() => b.evaluate(() => document.querySelector('dialog[open] video').currentTime > 0.1), '视频可播放');
    await b.key('Escape');
    await waitGone(dialog);
    await openMenu(more(saved.id));
    await b.key('End');
    await b.key('Enter');
    await b.wait(dialog);
    assert.match(await b.text(dialog), /删除回复？/);
    await clickDialogButton('取消');
    await waitGone(dialog);
    await openMenu(more(saved.id));
    await b.key('End');
    await b.key('Enter');
    await b.wait(dialog);
    assert.match(await b.text(dialog), /删除回复？/);
    await clickDialogButton('删除');
    await waitFor(async () => !(await readdir(media)).length, '视频磁盘回收');
    assert.equal((await fetch(app.origin + location)).status, 404);
    await waitGone(dialog);
    console.log('实测 粘贴／选取附件、跨标注记忆、纯附件发送、发送前后预览和删除回收通过，视频 HTTP ' + status);

    await closeAnnotation();
    await waitGone(overlay);
    await b.focus(plane);
    await b.evaluate(() => {
      window.reviewCaptureAttempted = false;
      for (const method of ['getUserMedia', 'getDisplayMedia']) {
        if (navigator.mediaDevices?.[method]) navigator.mediaDevices[method] = () => {
          window.reviewCaptureAttempted = true;
          throw new Error('意外触发媒体采集');
        };
      }
    });
    await b.key('r');
    await b.wait(plane + '[data-mode="comment"]');
    assert.equal(await b.evaluate(() => window.reviewCaptureAttempted), false);
    assert.equal(await b.query(dialog + ', [aria-label*="录音"]'), false);
    await b.click(row('main-note') + ' .comment-entry-body-button');
    await b.wait(overlay);
    const background = await b.evaluate(() => {
      for (const y of [84, 120, 820]) {
        for (const x of [830, 720, 680, 650, 600]) {
          if (document.elementFromPoint(x, y)?.matches('.canvas-plane, .react-flow__pane')) return [x, y];
        }
      }
    });
    assert.ok(background, '画布空白可点击');
    await b.clickAt(...background);
    await waitGone(overlay);
    if (!await b.query(plane + '[data-mode="edit"]')) await b.click(action('属性编辑'));
    await b.wait(plane + '[data-mode="edit"]');
    await waitGone('.canvas-pin-layer');
    console.log('实测 R 无采集行为，点画布空白收起详情，编辑态隐藏评注钉');
    const titleHit = () => b.evaluate(selector => {
      const title = document.querySelector(selector);
      const rect = title.getBoundingClientRect();
      const y = rect.top + rect.height / 2;
      for (const fraction of [0.5, 0.25, 0.75, 0.1, 0.9]) {
        const x = rect.left + rect.width * fraction;
        if (title.contains(document.elementFromPoint(x, y))) return [x, y];
      }
    }, board + ' .board-title');
    let titlePoint = await titleHit();
    if (!titlePoint) {
      const transform = () => b.evaluate(() => document.querySelector('.react-flow__viewport').style.transform);
      const before = await transform();
      const [x, y] = background;
      await b.focus(plane);
      await b.keyEvent(' ');
      await b.wait(plane + '[data-space-pan]');
      await b.mouse('mouseMoved', x, y, 'none');
      await b.mouse('mousePressed', x, y, 'left', 1);
      await b.mouse('mouseMoved', x, y + 140, 'left', 1);
      await b.mouse('mouseReleased', x, y + 140);
      await b.keyEvent(' ', 0, 'keyUp');
      await waitFor(async () => await transform() !== before, '空格拖动把画板标题移入视口');
      titlePoint = await titleHit();
    }
    assert.ok(titlePoint, '标题露出的区域可用鼠标点击');
    await b.clickAt(...titlePoint);
    await b.wait(board + '[data-board-selected]');
    await b.click(action('添加标注'));
    await b.wait(plane + '[data-mode="comment"]');
    await waitGone('#canvas-inspector:not([inert])');
    if (!await b.query(sheet)) await b.click(trigger);
    await b.wait(sheet);
    await b.wait(row('main-note'));
    await b.wait(pin('main-note'));
    await hover(row('main-note'));
    await b.click(row('main-note') + ' button[aria-label="标记已完结"]');
    await waitGone(row('main-note'));
    await waitGone(pin('main-note'));
    assert.equal((JSON.parse(await readFile(file, 'utf8'))).items.find(item => item.id === 'main-note').status, 'resolved');
    console.log('实测 已处理标注的钉子与侧栏项同时消失，文件保留 resolved');
  });
  console.log('实测 视觉截图 ' + shots);
} finally {
  if (oldHome === undefined) delete process.env.MIYOO_HOME;
  else process.env.MIYOO_HOME = oldHome;
  if (app) await app.close();
  await rm(temp, { recursive: true, force: true });
}
