// #7 共享样式同步改动 E2E：
// 1. 改卡片圆角同规则多画板同步 + 淡色轮廓与受影响个数；
// 2. 撤销一次全部还原；
// 3. Agent 完工后跨画板自动刷新；
// 4. 工具类（.p-4）只改自身。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { agentAckChanges, agentReportChanges, notifyChanges } from '../../server/src/changes.mjs';
import { projectIdFor } from '../../server/src/project-location.mjs';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

const fixture = new URL('../../server/test/fixtures/schema-v0/', import.meta.url);
const plane = '.canvas-plane';
const board = id => `[data-board="${id}"]`;
const iframe = id => `${board(id)} iframe`;

let cardRadius = '8px';
const renderPage = (name) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${name}</title>
<style>
  body { margin: 0; font: 16px system-ui; padding: 16px; background: #f8fafc; }
  .grid { display: flex; flex-direction: column; gap: 12px; }
  .card { border-radius: ${cardRadius}; background: #ffffff; border: 1px solid #cbd5e1; padding: 16px; }
  .p-4 { padding: 16px; }
  .pill { margin-top: 8px; background: #e2e8f0; }
  .rounded-\\[4px\\] { border-radius: 4px; }
  .w-1\\/2 { width: 50%; }
  .truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .border-card { border-radius: 10px; border: 1px solid #94a3b8; }
</style>
<div class="grid">
  <div id="${name}-c1" class="card">${name}卡片一</div>
  <div id="${name}-c2" class="card">${name}卡片二</div>
  <div id="${name}-u1" class="p-4 pill">${name}工具类一</div>
  <div id="${name}-u2" class="p-4 pill">${name}工具类二</div>
  <div id="${name}-tw1" class="rounded-[4px] pill">${name}转义圆角一</div>
  <div id="${name}-tw2" class="rounded-[4px] pill">${name}转义圆角二</div>
  <div id="${name}-bc1" class="border-card">${name}语义边框卡一</div>
  <div id="${name}-bc2" class="border-card">${name}语义边框卡二</div>
</div>
</html>`;

const upstream = http.createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (request.url.startsWith('/favicon.ico')) return response.writeHead(204).end();
  if (request.url.startsWith('/detail')) return response.end(renderPage('detail'));
  return response.end(renderPage('home'));
});

const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-shared-style-'));
const home = path.join(temporary, 'home');
const project = path.join(temporary, 'project');
const profile = path.join(temporary, 'profile');
process.env.MIYOO_HOME = home;

let app;
try {
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const origin = 'http://127.0.0.1:' + upstream.address().port;
  await cp(fixture, project, { recursive: true });
  await mkdir(path.join(profile, 'src'), { recursive: true });
  const projectId = projectIdFor(await realpath(project));
  const sessionId = 'orca_session_id:e2e-shared-style';
  await Promise.all([
    writeFile(path.join(profile, 'profile.json'), JSON.stringify({
      schema: 'miyoo/0',
      id: projectId,
      services: [{ id: 'store-web', origin }],
    })),
    writeFile(path.join(project, 'canvas', 'canvas.json'), JSON.stringify({
      schema: 'miyoo/0',
      title: '共享样式同步验证',
      defaults: { device: { w: 390, h: 700 } },
      groups: [{ id: 'shop-flow', title: '购物流程', kind: 'flow' }],
      scenes: [
        { id: 'home', title: '首页', parent: 'shop-flow', source: { kind: 'url', service: 'store-web', path: '/entry' } },
        { id: 'detail', title: '详情', parent: 'shop-flow', source: { kind: 'url', service: 'store-web', path: '/detail' } },
      ],
    }, null, 2)),
    writeFile(path.join(project, 'canvas', 'layout.json'), JSON.stringify({
      schema: 'miyoo/0',
      view: { focus: 'home' },
      nodes: {},
    })),
    writeFile(path.join(project, 'canvas', 'annotations.json'), JSON.stringify({ schema: 'miyoo/0', items: [] })),
  ]);

  app = await start({ project, profile, port: 0 });
  const changesFile = path.join(project, 'canvas', 'changes.json');
  const readStyleItems = async () => JSON.parse(await readFile(changesFile, 'utf8').catch(() => '{"items":[]}')).items.filter(i => i.kind === 'style');

  await withBrowser(path.join(temporary, 'chrome'), async b => {
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1520, height: 1320, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait(iframe('home') + '[data-miyoo-bridge="ready"]');
    await b.wait(iframe('detail') + '[data-miyoo-bridge="ready"]');
    await b.click('button[aria-label="聚焦当前页面"]');
    await delay(200);
    await b.wait(plane + ':not([data-camera-moving])');

    const sessions = new Map();
    async function dom(route, fn, ...args) {
      const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
      const { frameTree } = await b.call('Page.getFrameTree');
      const frame = frameTree.childFrames?.find(({ frame }) => new URL(frame.url).pathname === route)?.frame;
      let result;
      if (frame) {
        const { executionContextId: contextId } = await b.call('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'miyoo-test' });
        result = await b.call('Runtime.evaluate', { contextId, expression, returnByValue: true });
      } else {
        const { targetInfos } = await b.call('Target.getTargets');
        const target = targetInfos.find(info => info.type === 'iframe' && new URL(info.url).pathname === route);
        assert.ok(target, '找到页面帧：' + route);
        if (!sessions.has(target.targetId)) {
          const { sessionId: sid } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
          sessions.set(target.targetId, sid);
        }
        result = await b.call('Runtime.evaluate', { expression, returnByValue: true }, sessions.get(target.targetId));
      }
      assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
      return result.result.value;
    }

    async function pointOf(boardId, route, selector) {
      const coords = await dom(route, selector => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return [rect.x + rect.width / 2, rect.y + rect.height / 2, innerWidth, innerHeight];
      }, selector);
      if (!coords) return null;
      const [x, y, w, h] = coords;
      return b.evaluate((sel, x, y, w, h) => {
        const frame = document.querySelector(sel);
        if (!frame) return null;
        const rect = frame.getBoundingClientRect();
        return [rect.x + x * rect.width / w, rect.y + y * rect.height / h];
      }, iframe(boardId), x, y, w, h);
    }

    async function selectElement(boardId, route, selector) {
      await b.focus(plane);
      if (!await b.query(plane + '[data-mode="edit"]')) await b.click('button[aria-label="属性编辑"]');
      await b.wait(plane + '[data-mode="edit"]');
      await b.wait(iframe(boardId) + '[data-interactive="true"]');
      await delay(150);
      await waitFor(async () => {
        const point = await pointOf(boardId, route, selector);
        if (!point) return false;
        await b.mouse('mouseMoved', ...point, 'none');
        await delay(150);
        await b.clickAt(...point);
        await delay(150);
        return b.query('.canvas-style-inspector');
      }, '选中 ' + selector, 8000);
    }

    async function editProp(prop, value) {
      const sectionMap = { borderRadius: '外观', padding: '布局' };
      const section = sectionMap[prop];
      if (section) {
        await b.wait(`.canvas-inspector-section[aria-label="${section}"]`);
        const header = `.canvas-inspector-section[aria-label="${section}"] .ui-section-header`;
        if (await b.query(header + '[aria-expanded="false"]')) await b.click(header);
      }
      const labelMap = { borderRadius: '圆角', padding: '内边距' };
      const label = labelMap[prop];
      const text = label ? String(value).replace(/px$/i, '') : String(value);
      const sel = label
        ? await waitFor(() => b.evaluate(name => {
          const input = [...document.querySelectorAll('input')].find(node => node.getClientRects().length &&
            !node.closest('[inert], dialog:not([open]), [popover]:not(:popover-open)') &&
            [...node.labels ?? []].some(l => l.textContent.trim() === name));
          return input?.id && '#' + CSS.escape(input.id);
        }, label), `${prop} 输入框 (${label})`)
        : `input[data-style-property="${prop}"]`;
      await b.wait(sel);
      await b.point(sel);
      await waitFor(async () => {
        await b.focus(sel);
        const ok = await b.evaluate(s => {
          const field = document.querySelector(s);
          if (!field || field.disabled || document.activeElement !== field) return false;
          field.select();
          return field.selectionStart === 0 && field.selectionEnd === field.value.length;
        }, sel);
        if (!ok) return false;
        await b.insert(text);
        return b.evaluate((s, v) => document.querySelector(s)?.value === v, sel, text);
      }, `${prop} = ${text}`);
      await b.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      await b.key('Enter');
    }

    // 1. 连续两次改卡片圆角（16px -> 24px）：同规则多画板同步 + 淡色轮廓与个数 + 规则级修改单条目
    console.log('步骤 1：连续两次改卡片圆角同规则多画板同步');
    await selectElement('home', '/entry', '#home-c1');
    const c2Point = await pointOf('home', '/entry', '#home-c2');
    assert.ok(c2Point, '找到 #home-c2 坐标');
    await b.mouse('mouseMoved', ...c2Point, 'none');
    await waitFor(async () => await dom('/entry', () => {
      const surface = document.querySelector('miyoo-review-surface')?.shadowRoot;
      const lines = surface?.querySelectorAll('[data-spacing-axis]').length ?? 0;
      const labels = [...(surface?.querySelectorAll('.measure-label.spacing') ?? [])].map(n => n.textContent);
      return lines > 0 && labels.length > 0;
    }), '选中 #home-c1 后 hover #home-c2 应显示元素间距标尺与数值');
    await b.mouse('mouseMoved', ...(await pointOf('home', '/entry', '#home-c1')), 'none');
    await waitFor(async () => await dom('/entry', () => {
      const surface = document.querySelector('miyoo-review-surface')?.shadowRoot;
      return (surface?.querySelectorAll('.measure-label.spacing').length ?? 0) === 0;
    }), '移回选中元素后清除间距标尺');
    console.log('已选中 #home-c1，开始修改 borderRadius=16px');
    await editProp('borderRadius', '16px');
    await waitFor(async () => {
      const rHome1 = await dom('/entry', () => getComputedStyle(document.querySelector('#home-c1')).borderRadius);
      const rHome2 = await dom('/entry', () => getComputedStyle(document.querySelector('#home-c2')).borderRadius);
      const rDetail1 = await dom('/detail', () => getComputedStyle(document.querySelector('#detail-c1')).borderRadius);
      const rDetail2 = await dom('/detail', () => getComputedStyle(document.querySelector('#detail-c2')).borderRadius);
      return rHome1 === '16px' && rHome2 === '16px' && rDetail1 === '16px' && rDetail2 === '16px';
    }, '首次编辑同规则 .card 在 home 与 detail 同步为 16px', 8000);

    console.log('二次连续编辑 borderRadius=24px');
    await editProp('borderRadius', '24px');
    await waitFor(async () => {
      const rHome1 = await dom('/entry', () => getComputedStyle(document.querySelector('#home-c1')).borderRadius);
      const rHome2 = await dom('/entry', () => getComputedStyle(document.querySelector('#home-c2')).borderRadius);
      const rDetail1 = await dom('/detail', () => getComputedStyle(document.querySelector('#detail-c1')).borderRadius);
      const rDetail2 = await dom('/detail', () => getComputedStyle(document.querySelector('#detail-c2')).borderRadius);
      return rHome1 === '24px' && rHome2 === '24px' && rDetail1 === '24px' && rDetail2 === '24px';
    }, '二次编辑同规则 .card 在 home 与 detail 仍同步为 24px', 8000);

    const outlineCount = await dom('/entry', () => {
      const layer = document.querySelector('[data-miyoo-overlay="shared-outlines"]');
      return layer?.shadowRoot?.querySelectorAll('.shared-outline').length ?? 0;
    });
    assert.equal(outlineCount, 1, 'home 画板应为同规则兄弟卡片渲染 1 个淡色轮廓');

    await waitFor(async () => {
      const items = await readStyleItems();
      return items.length === 1 && items[0].scopeMode === 'rule' && items[0].ruleSelector === '.card' && items[0].after === '24px';
    }, 'changes.json 持久化 1 条规则级条目且终值为 24px', 6000);

    const [savedItem] = await readStyleItems();
    assert.equal(savedItem.affectedCount, 4);
    assert.deepEqual(savedItem.affectedScenes, ['home', 'detail']);
    assert.equal(savedItem.note ?? '', '', '规则说明不应写入用户可编辑的 note 字段');

    // 2. 撤销一次全部还原
    console.log('步骤 2：撤销一次全部还原');
    const undoBtn = '[data-slot="status-right"] button[aria-label="撤销样式修改"]';
    await b.wait(undoBtn + ':not([disabled]):not([aria-disabled="true"])');
    await b.click(undoBtn);
    await waitFor(async () => {
      const rHome1 = await dom('/entry', () => getComputedStyle(document.querySelector('#home-c1')).borderRadius);
      const rHome2 = await dom('/entry', () => getComputedStyle(document.querySelector('#home-c2')).borderRadius);
      const rDetail1 = await dom('/detail', () => getComputedStyle(document.querySelector('#detail-c1')).borderRadius);
      const rDetail2 = await dom('/detail', () => getComputedStyle(document.querySelector('#detail-c2')).borderRadius);
      return rHome1 === '8px' && rHome2 === '8px' && rDetail1 === '8px' && rDetail2 === '8px';
    }, '撤销一次后 home 与 detail 全部还原为 8px', 8000);
    await waitFor(async () => (await readStyleItems()).length === 0, '撤销还原后规则级修改单条目移除', 6000);

    // 3. Agent 完工后跨画板自动刷新
    console.log('步骤 3：Agent 完工后跨画板自动刷新');
    await editProp('borderRadius', '20px');
    await waitFor(async () => {
      const items = await readStyleItems();
      return items.length === 1 && items[0].after === '20px';
    }, '重新修改为 20px 并写入修改单', 6000);

    const [toDeliver] = await readStyleItems();
    const notifyRes = await notifyChanges({
      projectDir: project,
      profileDir: profile,
      body: {
        itemIds: [toDeliver.id],
        targetAgentId: 'agent-shop',
      },
      connectedAgents: [{ agentId: 'agent-shop', host: 'orca', sessionId, name: 'Shop Agent', status: 'online' }],
      hostAdapter: {
        name: 'orca',
        inspectSession: async () => ({ ok: true, verified: true, data: {} }),
        send: async () => ({ ok: true, accepted: true, requestId: 'req-e2e-shared' }),
      },
    });
    assert.ok(notifyRes.batchId);

    // 模拟 Agent 修改源码后上报完工
    cardRadius = '20px';
    const caller = { agentId: 'agent-shop', sessionId };
    await agentAckChanges({ projectDir: project, profileDir: profile, trustedCaller: caller, batchId: notifyRes.batchId });
    await agentReportChanges({
      projectDir: project,
      profileDir: profile,
      trustedCaller: caller,
      batchId: notifyRes.batchId,
      results: [{ id: toDeliver.id, revision: toDeliver.revision, summary: '已修改 .card 圆角源码' }],
    });

    // 验证 home 与 detail 两张画板均自动刷新为新源码结果
    await delay(300);
    sessions.clear();
    await b.wait(iframe('home') + '[data-miyoo-bridge="ready"]');
    await b.wait(iframe('detail') + '[data-miyoo-bridge="ready"]');
    await waitFor(async () => {
      const rHome = await dom('/entry', () => {
        const el = document.querySelector('#home-c1');
        return el ? getComputedStyle(el).borderRadius : null;
      }).catch(() => null);
      const rDetail = await dom('/detail', () => {
        const el = document.querySelector('#detail-c1');
        return el ? getComputedStyle(el).borderRadius : null;
      }).catch(() => null);
      return rHome === '20px' && rDetail === '20px';
    }, 'Agent 完工后 home 与 detail 自动刷新并呈现 20px', 10000);

    // 4. 工具类（.p-4）只改自身
    console.log('步骤 4：工具类（.p-4）只改自身');
    await selectElement('home', '/entry', '#home-u1');
    await editProp('padding', '24px');
    await waitFor(async () => {
      const p1 = await dom('/entry', () => getComputedStyle(document.querySelector('#home-u1')).paddingTop);
      const p2 = await dom('/entry', () => getComputedStyle(document.querySelector('#home-u2')).paddingTop);
      return p1 === '24px' && p2 === '16px';
    }, '工具类 .p-4 只改自身 #home-u1，不影响 #home-u2', 6000);

    const utilOutlines = await dom('/entry', () => {
      const layer = document.querySelector('[data-miyoo-overlay="shared-outlines"]');
      return layer?.shadowRoot?.querySelectorAll('.shared-outline').length ?? 0;
    });
    assert.equal(utilOutlines, 0, '工具类防护时不应渲染共享轮廓');

    // 5. Tailwind 转义类（.rounded-[4px]）退回单元素，多声明语义类（.border-card）正常同步
    console.log('步骤 5：Tailwind 转义类退回单元素与多声明语义类不误杀');
    await selectElement('home', '/entry', '#home-tw1');
    await editProp('borderRadius', '12px');
    await waitFor(async () => {
      const r1 = await dom('/entry', () => getComputedStyle(document.querySelector('#home-tw1')).borderRadius);
      const r2 = await dom('/entry', () => getComputedStyle(document.querySelector('#home-tw2')).borderRadius);
      return r1 === '12px' && r2 === '4px';
    }, 'Tailwind 转义类 .rounded-[4px] 只改自身，不影响兄弟元素', 6000);

    await selectElement('home', '/entry', '#home-bc1');
    await editProp('borderRadius', '18px');
    await waitFor(async () => {
      const b1 = await dom('/entry', () => getComputedStyle(document.querySelector('#home-bc1')).borderRadius);
      const b2 = await dom('/entry', () => getComputedStyle(document.querySelector('#home-bc2')).borderRadius);
      const bd1 = await dom('/detail', () => getComputedStyle(document.querySelector('#detail-bc1')).borderRadius);
      return b1 === '18px' && b2 === '18px' && bd1 === '18px';
    }, '多声明语义类 .border-card 同步到同规则所有画板', 8000);
  });
  console.log('E2E 共享样式同步改动全场景验证通过');
} finally {
  if (app) await app.close();
  if (upstream.listening) await new Promise(resolve => upstream.close(resolve));
  await removeTempDir(temporary);
}
