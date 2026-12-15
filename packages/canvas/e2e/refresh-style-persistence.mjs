// 刷新整页保留未验证属性修改、单条删除恢复原样、跨路由及三态（未交付/已交付未验证/已验证）端到端回归。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { projectIdFor } from '../../server/project-location.mjs';
import { start } from '../../server/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

const fixture = new URL('../../../examples/schema-v0/', import.meta.url);
const mcpEntry = fileURLToPath(new URL('../../mcp/server.mjs', import.meta.url));
const plane = '.canvas-plane';
const board = id => `[data-board="${id}"]`;
const iframe = id => `${board(id)} iframe`;
const trigger = '[data-testid="change-sheet-trigger"]';
const summary = '#unified-change-sheet-popover';

function spawnMcpClient({ project, server, profile, agentId, sessionId }) {
  const env = { ...process.env };
  delete env.ORCA_AGENT_SESSION_ID;
  delete env.ORCA_SESSION_ID;
  delete env.MIYOO_ORCA_SESSION_ID;
  delete env.MIYOO_AGENT_ID;
  delete env.MIYOO_PROFILE;
  const child = spawn(
    process.execPath,
    [mcpEntry, '--project', project, '--server', server, '--profile', profile, '--agent-id', agentId, '--session-id', sessionId],
    { env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const exited = once(child, 'exit');
  const pending = new Map();
  let serial = 0;
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('exit', code => {
    for (const { reject } of pending.values()) reject(new Error(`MCP 退出 code=${code}: ${stderr}`));
    pending.clear();
  });
  createInterface({ input: child.stdout }).on('line', line => {
    const packet = JSON.parse(line);
    const handler = pending.get(packet.id);
    if (!handler) return;
    pending.delete(packet.id);
    handler.resolve(packet);
  });
  return {
    async tool(name, args) {
      const id = ++serial;
      const response = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', arguments: undefined, params: { name, arguments: args } }) + '\n');
      const { result, error } = await response;
      assert.equal(error, undefined, `MCP error: ${JSON.stringify(error)}`);
      assert.equal(Boolean(result.isError), false, result.content[0].text);
      return JSON.parse(result.content[0].text);
    },
    async close() {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await Promise.race([exited, delay(2000)]);
      }
    },
  };
}

const serverState = {
  homeFontSize: 20,
  detailFontSize: 18,
};

const upstream = http.createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (request.url.startsWith('/favicon.ico')) return response.writeHead(204).end();
  if (request.url.startsWith('/home')) {
    return response.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>首页</title>
<style>:root{--brand-primary:#b02443}body{margin:0;font:16px system-ui}h1{font-size:${serverState.homeFontSize}px;color:rgb(0,0,0);margin:24px}</style>
<h1 id="title">首页标题</h1></html>`);
  }
  if (request.url.startsWith('/detail')) {
    return response.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>详情</title>
<style>body{margin:0;font:16px system-ui}h1{font-size:${serverState.detailFontSize}px;margin:24px}nav a{display:inline-block;margin:0 24px;padding:8px}</style>
<h1 id="title">详情标题</h1><nav><a id="back" href="/entry">回到入口</a></nav></html>`);
  }
  if (request.url.startsWith('/checkout')) {
    return response.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>结账</title>
<style>body{margin:0;font:16px system-ui}h1{font-size:20px;margin:24px}</style>
<h1 id="title">结账标题</h1></html>`);
  }
  response.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>入口</title>
<style>body{margin:0;font:16px system-ui}h1{font-size:24px;margin:24px}nav a{display:inline-block;margin:0 24px;padding:8px}</style>
<h1 id="title">入口标题</h1><nav><a id="go" href="/detail">进入详情</a></nav></html>`);
});

const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-refresh-style-'));
const home = path.join(temporary, 'home');
const project = path.join(temporary, 'project');
const profile = path.join(temporary, 'profile');
process.env.MIYOO_HOME = home;
let app;
let mcpClient;
try {
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const origin = 'http://127.0.0.1:' + upstream.address().port;
  await cp(fixture, project, { recursive: true });
  await mkdir(path.join(profile, 'src'), { recursive: true });
  const projectId = projectIdFor(await realpath(project));
  const sessionId = 'orca_session_id:11111111-1111-4111-8111-111111111111';

  await Promise.all([
    writeFile(path.join(profile, 'profile.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      id: projectId,
      services: [{ id: 'web', origin }],
      agentBindings: {
        projectId,
        defaultAgent: {
          agentId: 'agent-style',
          label: '样式代理',
          host: 'orca',
          sessionId,
          environment: 'local',
        },
      },
    })),
    writeFile(path.join(project, 'canvas', 'canvas.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      title: '刷新持久性专项',
      defaults: { device: { w: 390, h: 520 } },
      groups: [
        { id: 'flow', title: '主流程', kind: 'flow' },
        { id: 'other-flow', title: '副流程', kind: 'flow' },
      ],
      scenes: [
        { id: 'home', title: '首页', parent: 'flow', source: { kind: 'url', service: 'web', path: '/home' } },
        { id: 'shop', title: '商城', parent: 'flow', source: { kind: 'url', service: 'web', path: '/entry' } },
        { id: 'checkout', title: '结账', parent: 'other-flow', source: { kind: 'url', service: 'web', path: '/checkout' } },
      ],
    }, null, 2)),
    writeFile(path.join(project, 'canvas', 'layout.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      view: { focus: 'home' },
      nodes: { home: { x: 0, y: 0 }, shop: { x: 460, y: 0 }, checkout: { x: 0, y: 0 } },
    })),
    writeFile(path.join(project, 'canvas', 'annotations.json'), JSON.stringify({ schema: SCHEMA_VERSION, items: [] })),
  ]);

  const sendCalls = [];
  const hostAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send(payload) {
      sendCalls.push(payload);
      return { ok: true, requestId: 'req-' + sendCalls.length };
    },
  };
  app = await start({ project, profile, port: 0, hostAdapter });
  const changesFile = path.join(project, 'canvas', 'changes.json');
  const styleItems = async () => JSON.parse(await readFile(changesFile, 'utf8').catch(() => '{"items":[]}')).items.filter(item => item.kind === 'style');
  mcpClient = spawnMcpClient({ project, server: app.origin, profile, agentId: 'agent-style', sessionId });

  await withBrowser(path.join(temporary, 'chrome'), async b => {
    await b.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1520, height: 1120, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait(iframe('home') + '[data-miyoo-bridge="ready"]');
    await b.wait(iframe('shop') + '[data-miyoo-bridge="ready"]');

    const sessions = new Map();
    async function dom(route, fn, ...args) {
      const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
      const { targetInfos } = await b.call('Target.getTargets');
      const { frameTree } = await b.call('Page.getFrameTree');
      const frame = frameTree.childFrames?.find(({ frame }) => new URL(frame.url).pathname === route)?.frame;
      let result;
      if (frame) {
        const { executionContextId: contextId } = await b.call('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'miyoo-test' });
        result = await b.call('Runtime.evaluate', { contextId, expression, returnByValue: true });
      } else {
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

    const titleState = route => dom(route, () => {
      const el = document.querySelector('#title');
      if (!el) return null;
      const computed = getComputedStyle(el);
      return { fontSize: computed.fontSize, color: computed.color, inlineFontSize: el.style.fontSize, inlineColor: el.style.color };
    });

    async function pointOf(boardId, route, selector) {
      const [x, y, w, h] = await dom(route, sel => {
        const rect = document.querySelector(sel).getBoundingClientRect();
        return [rect.x + rect.width / 2, rect.y + rect.height / 2, innerWidth, innerHeight];
      }, selector);
      return b.evaluate((sel, x, y, w, h) => {
        const rect = document.querySelector(sel).getBoundingClientRect();
        return [rect.x + x * rect.width / w, rect.y + y * rect.height / h];
      }, iframe(boardId), x, y, w, h);
    }

    async function selectBoard(boardId) {
      await b.click(`${board(boardId)} .board-heading`);
      await waitFor(async () => await b.query(`${board(boardId)} [data-selected="true"]`), '选中画板 ' + boardId, 6000);
    }

    const mode = async name => {
      await b.focus(plane);
      await b.key(name === 'edit' ? 'v' : 'z');
      await b.wait(plane + `[data-mode="${name}"]`);
    };

    async function selectTitle(boardId, route) {
      await selectBoard(boardId);
      await mode('edit');
      await b.wait(iframe(boardId) + '[data-interactive="true"]');
      await waitFor(async () => {
        const pt = await pointOf(boardId, route, '#title');
        await b.mouse('mouseMoved', ...pt, 'none');
        await delay(120);
        await b.clickAt(...pt);
        await delay(120);
        return (await b.text('.workspace-inspector .ui-panel-subtitle'))?.includes('#title');
      }, `${boardId}(${route}) 选中 #title`, 8000);
      for (const section of ['排版', '填充']) {
        const header = `.canvas-inspector-section[aria-label="${section}"] .ui-section-header`;
        if (await b.query(header + '[aria-expanded="false"]')) await b.click(header);
      }
    }

    async function setNumericInput(labelName, value) {
      const input = await waitFor(() => b.evaluate(name => {
        const node = [...document.querySelectorAll('input')].find(item => item.getClientRects().length &&
          !item.closest('[inert]') && [...item.labels ?? []].some(label => label.textContent.trim() === name));
        return node?.id && '#' + CSS.escape(node.id);
      }, labelName), '输入框 ' + labelName);
      await b.point(input);
      await b.fill(input, value);
      await b.key('Enter');
    }

    async function openSheet() {
      await mode('preview');
      if (!await b.query(summary)) await b.click(trigger);
      await b.wait(summary);
    }

    async function closeSheet() {
      if (await b.query(summary)) {
        await b.click(trigger);
        await waitFor(async () => !(await b.query(summary)), '关闭修改单', 4000);
      }
    }

    async function navigate(boardId, route, selector, expectedRoute) {
      await closeSheet();
      await selectBoard(boardId);
      await mode('preview');
      await b.wait(iframe(boardId) + '[data-interactive="true"]');
      await waitFor(() => b.evaluate(sel => {
        const node = document.querySelector(sel);
        if (!node) return false;
        const planeNode = node.closest('.workspace')?.querySelector('.canvas-plane');
        if (planeNode?.hasAttribute('data-camera-moving')) return false;
        for (let parent = node; parent; parent = parent.parentElement) {
          if (parent.getAnimations().some(animation => animation.playState === 'running' &&
            (animation.transitionProperty === 'transform' ||
              animation.effect?.getKeyframes().some(frame => Object.hasOwn(frame, 'transform'))))) return false;
        }
        return true;
      }, iframe(boardId)), '画板 ' + boardId + ' 坐标稳定', 6000);
      const hasRoute = async targetRoute => {
        const [{ targetInfos }, { frameTree }] = await Promise.all([b.call('Target.getTargets'), b.call('Page.getFrameTree')]);
        return Boolean(
          frameTree.childFrames?.some(({ frame }) => new URL(frame.url).pathname === targetRoute) ||
          targetInfos.some(info => info.type === 'iframe' && new URL(info.url).pathname === targetRoute),
        );
      };
      if (!expectedRoute) {
        const pt = await pointOf(boardId, route, selector);
        await b.mouse('mouseMoved', ...pt, 'none');
        await delay(100);
        await b.clickAt(...pt);
        return;
      }
      await waitFor(async () => {
        if (await hasRoute(expectedRoute)) return true;
        const pt = await pointOf(boardId, route, selector).catch(() => null);
        if (pt) {
          await b.mouse('mouseMoved', ...pt, 'none');
          await delay(100);
          await b.clickAt(...pt);
        }
        await delay(180);
        return hasRoute(expectedRoute);
      }, `路由切换 ${route} -> ${expectedRoute}`, 8000);
    }

    async function clickButtonByText(text, container = summary) {
      const locate = () => b.evaluate((rootSel, targetText) => {
        const root = document.querySelector(rootSel);
        const visibleText = btn => {
          const clone = btn.cloneNode(true);
          clone.querySelectorAll('[aria-hidden="true"]').forEach(el => el.remove());
          return clone.textContent.trim();
        };
        const btn = [...(root?.querySelectorAll('button') ?? [])].find(node =>
          node.textContent.trim() === targetText || visibleText(node) === targetText);
        if (!btn) return null;
        btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const r = btn.getBoundingClientRect();
        return r.width > 0 ? [r.left + r.width / 2, r.top + r.height / 2] : null;
      }, container, text);
      const point = await waitFor(locate, '按钮 ' + text);
      await delay(60);
      await b.clickAt(...((await locate()) ?? point));
    }

    async function switchScene(groupId, readyBoards) {
      await b.click(`[data-scene-order-id="${groupId}"] .scene-nav-item`);
      for (const boardId of readyBoards) {
        await b.wait(iframe(boardId) + '[data-miyoo-bridge="ready"]');
      }
    }

    // 1. 在两个画板与两个路由上修改属性（含 Token 与修改意图）
    await selectTitle('home', '/home');
    await setNumericInput('字号', '28');
    await waitFor(async () => (await titleState('/home')).fontSize === '28px', 'home 字号变为 28px');
    await b.click('button[aria-label="为填充选择 Token"]');
    await b.wait('[popover]:popover-open input[aria-label="搜索 Token"]');
    await b.fill('[popover]:popover-open input[aria-label="搜索 Token"]', 'brand');
    await b.wait('.canvas-token-options [role="option"]');
    await b.key('Enter');
    await waitFor(async () => (await titleState('/home')).color === 'rgb(176, 36, 67)', 'home 绑定 Token 颜色');

    await selectTitle('shop', '/entry');
    await setNumericInput('字号', '32');
    await waitFor(async () => (await titleState('/entry')).fontSize === '32px', 'shop(/entry) 字号变为 32px');

    await navigate('shop', '/entry', '#go', '/detail');
    await waitFor(async () => (await titleState('/detail').catch(() => null))?.fontSize === '18px', 'shop 进入 /detail');
    await selectTitle('shop', '/detail');
    await setNumericInput('字号', '26');
    await waitFor(async () => (await titleState('/detail')).fontSize === '26px', 'shop(/detail) 字号变为 26px');
    await navigate('shop', '/detail', '#back', '/entry');
    await waitFor(async () => (await titleState('/entry').catch(() => null))?.fontSize === '32px', '回到 /entry 保留 32px');

    await openSheet();
    await b.click('[data-testid="style-intent-toggle"]');
    const noteInput = await waitFor(() => b.evaluate(() => {
      const node = [...document.querySelectorAll('#unified-change-sheet-popover input')].find(item =>
        [...item.labels ?? []].some(label => label.textContent.trim() === '修改意图'));
      return node?.id && '#' + CSS.escape(node.id);
    }), '修改意图输入框');
    await b.fill(noteInput, '首页标题加大');
    await waitFor(async () => (await styleItems()).filter(item => item.sceneId === 'home' && item.note === '首页标题加大').length === 2, 'home 修改意图落盘');

    // 1.5 切换场景 tab（flow -> other-flow -> flow）无需手动刷新，属性修改自动重放
    await switchScene('other-flow', ['checkout']);
    await switchScene('flow', ['home', 'shop']);
    await waitFor(async () => {
      const state = await titleState('/home').catch(() => null);
      return state?.fontSize === '28px' && state?.color === 'rgb(176, 36, 67)';
    }, '切换场景 tab 回主流程后无需刷新，home 自动保留 28px 与 Token 颜色', 8000);
    await waitFor(async () => (await titleState('/entry').catch(() => null))?.fontSize === '32px',
      '切换场景 tab 回主流程后无需刷新，shop(/entry) 自动保留 32px', 8000);
    console.log('实测 pending 状态切换场景 tab 后无需手动刷新即恢复修改效果');

    // 2. 未交付（pending）状态整页刷新：两个画板 + 跨路由效果、Token 与修改意图均保留
    await b.call('Page.reload');
    await b.wait(iframe('home') + '[data-miyoo-bridge="ready"]');
    await b.wait(iframe('shop') + '[data-miyoo-bridge="ready"]');
    await waitFor(async () => {
      const state = await titleState('/home').catch(() => null);
      return state?.fontSize === '28px' && state?.color === 'rgb(176, 36, 67)';
    }, 'pending 整页刷新后 home 保留 28px 与 Token 颜色', 8000);
    await waitFor(async () => (await titleState('/entry').catch(() => null))?.fontSize === '32px', 'pending 整页刷新后 shop(/entry) 保留 32px', 8000);

    // 跳转到 /detail 仍按路由重放 26px
    await navigate('shop', '/entry', '#go', '/detail');
    await waitFor(async () => (await titleState('/detail').catch(() => null))?.fontSize === '26px', '刷新后进入 /detail 自动重放 26px', 8000);

    await openSheet();
    assert.ok((await b.text(summary)).includes('清空未发送样式'), '刷新后恢复清空未发送样式按钮');
    assert.equal(await b.evaluate(() => {
      const input = [...document.querySelectorAll('#unified-change-sheet-popover input')].find(item =>
        [...item.labels ?? []].some(label => label.textContent.trim() === '修改意图'));
      return input?.value;
    }), '首页标题加大');
    await selectTitle('home', '/home');
    await b.wait('button[aria-label="为文字颜色选择 Token · --brand-primary"]');
    await openSheet();
    console.log('实测 pending 整页刷新后多画板、跨路由、Token 与修改意图全部保留');

    // 3. 修改单单条删除（hover/focus 展开更多菜单）：删 home 颜色恢复原黑字但保留 28px；删 /entry 记录后回到 /entry 恢复 24px 且 /detail 保留 26px
    const deleteStyleRow = async itemId => {
      await b.focus(`[data-change-item-more="${itemId}"]`);
      await b.click(`[data-change-item-more="${itemId}"]`);
      await b.wait('[popover]:popover-open [role="menuitem"]');
      await b.click('[popover]:popover-open [role="menuitem"]');
    };
    await deleteStyleRow('style:home::#title::color');
    await waitFor(async () => (await titleState('/home')).color === 'rgb(0, 0, 0)' && (await titleState('/home')).fontSize === '28px',
      '单条删除 home 颜色后仅恢复颜色，字号保持 28px', 8000);
    const entryItem = (await styleItems()).find(item => item.sceneId === 'shop' && item.route === '/entry');
    await deleteStyleRow(entryItem.id);
    await waitFor(async () => (await styleItems()).length === 2, '删除两条记录后磁盘剩余 2 项', 8000);
    await navigate('shop', '/detail', '#back', '/entry');
    await waitFor(async () => (await titleState('/entry').catch(() => null))?.fontSize === '24px', '删除 /entry 记录后回到入口恢复 24px', 8000);
    await navigate('shop', '/entry', '#go', '/detail');
    await waitFor(async () => (await titleState('/detail').catch(() => null))?.fontSize === '26px', '未删除的 /detail 仍保留 26px', 8000);

    await b.call('Page.reload');
    await b.wait(iframe('home') + '[data-miyoo-bridge="ready"]');
    await b.wait(iframe('shop') + '[data-miyoo-bridge="ready"]');
    await waitFor(async () => (await titleState('/home').catch(() => null))?.fontSize === '28px' &&
      (await titleState('/home').catch(() => null))?.color === 'rgb(0, 0, 0)', '再刷新后已删除颜色保持原样，未删字号保持 28px', 8000);
    await waitFor(async () => (await titleState('/entry').catch(() => null))?.fontSize === '24px', '再刷新后已删除 /entry 保持 24px', 8000);
    console.log('实测 修改单单条删除即恢复对应页面属性且刷新后不回退');

    // 4. 已交付未验证（notified / acked）：整页刷新仍保留效果，直到 Agent 改代码并回报 done
    await openSheet();
    assert.equal(await b.query('[data-change-item-more]'), true);
    await clickButtonByText('通知修改');
    await waitFor(() => b.query(`${summary} [data-unified-state="queued"]`), '派单后进入待接单 notified');
    assert.equal(await b.query('[data-change-item-more]'), false, '已交付条目不显示更多删除入口');

    await b.call('Page.reload');
    await b.wait(iframe('home') + '[data-miyoo-bridge="ready"]');
    await b.wait(iframe('shop') + '[data-miyoo-bridge="ready"]');
    await waitFor(async () => (await titleState('/home').catch(() => null))?.fontSize === '28px', 'notified 整页刷新后 home 保持 28px', 8000);
    await navigate('shop', '/entry', '#go', '/detail');
    try {
      await waitFor(async () => (await titleState('/detail').catch(() => null))?.fontSize === '26px', 'notified 整页刷新后进入 /detail 保持 26px', 8000);
    } catch (err) {
      const ft = await b.call('Page.getFrameTree');
      console.error('DEBUG childFrames:', ft.frameTree.childFrames?.map(c => c.frame.url));
      console.error('DEBUG detail:', await titleState('/detail').catch(e => e.message));
      console.error('DEBUG entry:', await titleState('/entry').catch(e => e.message));
      console.error('DEBUG shop interactive:', await b.evaluate(s => document.querySelector(s)?.outerHTML, iframe('shop')));
      throw err;
    }

    const batchId = (await styleItems())[0].activeBatchId;
    await mcpClient.tool('miyoo_ack_changes', { batchId });
    await b.call('Page.reload');
    await b.wait(iframe('home') + '[data-miyoo-bridge="ready"]');
    await waitFor(async () => (await titleState('/home').catch(() => null))?.fontSize === '28px', 'acked 整页刷新后 home 保持 28px', 8000);
    await switchScene('other-flow', ['checkout']);
    await switchScene('flow', ['home', 'shop']);
    await waitFor(async () => (await titleState('/home').catch(() => null))?.fontSize === '28px',
      'acked 状态切换场景 tab 回主流程后无需刷新，home 自动保留 28px', 8000);
    console.log('实测 notified 与 acked 状态整页刷新及切换场景 tab 均保留效果');

    // 5. done（无返修新改看真实上游）与 hasUnverifiedFollowUp（返修编辑刷新保留）与 verified
    const delivered = await styleItems();
    serverState.homeFontSize = 28;
    serverState.detailFontSize = 26;
    await mcpClient.tool('miyoo_report_changes', {
      batchId,
      results: delivered.map(item => ({ id: item.id, revision: item.revision, summary: '代码已落地' })),
    });
    await b.call('Page.reload');
    await b.wait(iframe('home') + '[data-miyoo-bridge="ready"]');
    await waitFor(async () => {
      const state = await titleState('/home').catch(() => null);
      return state?.fontSize === '28px' && !state.inlineFontSize;
    }, 'done 状态整页刷新不叠加假草稿，显示上游真实 28px', 8000);
    await switchScene('other-flow', ['checkout']);
    await switchScene('flow', ['home', 'shop']);
    await waitFor(async () => {
      const state = await titleState('/home').catch(() => null);
      return state?.fontSize === '28px' && !state.inlineFontSize;
    }, 'done 状态切换场景 tab 回主流程不叠加假草稿', 8000);

    // 在 done 基础上追加未交付返修编辑（28px -> 30px），刷新后必须保留 30px
    await selectTitle('home', '/home');
    await setNumericInput('字号', '30');
    await waitFor(async () => (await styleItems()).find(item => item.sceneId === 'home')?.after === '30px', '返修编辑落盘 30px');
    await b.call('Page.reload');
    await b.wait(iframe('home') + '[data-miyoo-bridge="ready"]');
    await waitFor(async () => (await titleState('/home').catch(() => null))?.fontSize === '30px', 'done 后返修未交付编辑刷新保留 30px', 8000);

    // 返修交付并全部验证后进入 verified，刷新保持上游真实 30px 且入口切为历史修改单
    await openSheet();
    await clickButtonByText('通知返修');
    await waitFor(async () => (await styleItems()).find(item => item.sceneId === 'home')?.status === 'notified', '返修派单');
    const reworkHome = (await styleItems()).find(item => item.sceneId === 'home');
    await mcpClient.tool('miyoo_ack_changes', { batchId: reworkHome.activeBatchId });
    serverState.homeFontSize = 30;
    await mcpClient.tool('miyoo_report_changes', {
      batchId: reworkHome.activeBatchId,
      results: [{ id: reworkHome.id, revision: reworkHome.revision, summary: '返修完成' }],
    });
    await waitFor(async () => (await b.text(summary))?.includes('标记已验证'), '待验证按钮出现');
    const detailItem = (await styleItems()).find(item => item.sceneId === 'shop');
    await clickButtonByText('标记已验证', `[data-change-item-id="${reworkHome.id}"]`);
    await waitFor(async () => (await b.text(trigger))?.includes('1 项修改'), '验证 1 项后剩余 1 项');
    await clickButtonByText('标记已验证', `[data-change-item-id="${detailItem.id}"]`);
    await waitFor(async () => (await b.evaluate(sel => document.querySelector(sel)?.dataset.mode, trigger)) === 'history'
      && (await b.text(trigger))?.trim() === ''
      && !(await b.query(summary)), '全部 verified 后入口切换为 history 正圆态且浮层收起');

    await b.call('Page.reload');
    await b.wait(iframe('home') + '[data-miyoo-bridge="ready"]');
    await waitFor(async () => {
      const state = await titleState('/home').catch(() => null);
      return state?.fontSize === '30px' && !state.inlineFontSize;
    }, 'verified 状态刷新保持上游真实 30px 且无草稿叠加', 8000);
    assert.equal(await b.evaluate(sel => document.querySelector(sel)?.dataset.mode, trigger), 'history');
    assert.equal((await b.text(trigger))?.trim(), '');
    console.log('实测 done / 返修未交付 / verified 三态刷新与删除恢复全部通过');
  });
} finally {
  await mcpClient?.close();
  await app?.close();
  upstream.close();
  await removeTempDir(temporary);
}
