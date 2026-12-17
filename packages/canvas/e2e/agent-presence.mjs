import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createCanvasTools } from '../../mcp/src/server.mjs';
import { start } from '../../server/src/server.mjs';
import { waitFor, withBrowser } from './cdp.mjs';
import { agentDisplayColor, agentPalette } from '../src/agents/agent-palette.mjs';

const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-presence-e2e-'));
const project = path.join(temporary, 'project');
const oldHome = process.env.MIYOO_HOME;
process.env.MIYOO_HOME = path.join(temporary, 'home');
let app;
await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), project, { recursive: true });
await writeFile(path.join(project, 'canvas', 'annotations.json'), JSON.stringify({ schema: 'miyoo/0', items: [] }, null, 2));
const local = { agentId: 'codex-checkout', name: 'Codex', color: agentPalette[0], boardId: 'incremental-checkout', sceneId: 'checkout-flow' };
const remote = { agentId: 'gemini-state', name: 'Gemini', color: agentPalette[4], boardId: 'incremental-state', sceneId: 'checkout-states' };
const reviewer = { agentId: 'claude-review', name: 'Claude', color: agentPalette[5], boardId: local.boardId, sceneId: local.sceneId };
const cursor = agent => '[data-agent-cursor="' + agent.agentId + '"]';
const board = agent => '[data-board="' + agent.boardId + '"]';
const agentTrigger = '[data-testid="agent-toolbar-trigger"]';
const agentPopover = '[data-testid="agent-toolbar-popover"]';
const sessionItem = agent => `${agentPopover} [data-agent-pick="${agent.agentId}"]`;
const changeSheetTrigger = '[data-testid="change-sheet-trigger"]';
// 工作区标签条暂时隐藏（与 edit.mjs / style-handoff.mjs 同一开关），恢复标签条后改为 true。
const workspaceTabsVisible = false;
const snapshot = () => Promise.all(['canvas', 'layout'].map(name => readFile(path.join(project, 'canvas', name + '.json'), 'utf8')));

try {
  app = await start({ project, port: 0 });
  const tools = createCanvasTools({ project, server: app.origin, agentId: null, sessionId: null });
  const set = (agent, patch = {}) => tools('miyoo_set_presence', { ...agent, ...patch });
  const clear = agent => tools('miyoo_clear_presence', { agentId: agent.agentId });
  await withBrowser(path.join(temporary, 'chrome'), async b => {
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait('[data-board="cart-ready"]');
    assert.equal(await b.query('[data-agent-status-pill]'), false);
    assert.equal(await b.query(changeSheetTrigger), false, '无待发/失败修改单条目时独立修改单入口完全隐藏');
    await b.wait(`${agentTrigger}[data-connected="true"][data-agent-count="0"] .agent-placeholder-circle`);
    await Promise.all([
      tools('miyoo_upsert_board', { boardId: local.boardId, parent: local.sceneId, title: '增量结算页',
        x: 2180, y: 130, device: { w: 340, h: 630 }, 'x-agent-status': 'building', agentId: local.agentId,
        agentName: local.name, label: '构建结算页' }),
      tools('miyoo_upsert_board', { boardId: remote.boardId, parent: remote.sceneId, title: '支付异常页',
        x: 2800, y: 100, device: { w: 340, h: 630 }, 'x-agent-status': 'building', agentId: remote.agentId,
        agentName: remote.name, label: '补齐异常状态' }),
    ]);
    for (const x of [0.15, 0.25, 0.35]) {
      await Promise.all([
        set(local, { x, y: 0.3, action: 'generating', label: '构建结算页' }),
        set(remote, { x, y: 0.3, action: 'generating', label: '补齐异常状态' }),
        set(reviewer, { x: 1 - x, y: 0.6, action: 'reviewing', label: '核对结算' }),
      ]);
      await delay(65);
    }
    await b.wait(`${agentTrigger}[data-agent-count="3"][data-working="true"] [data-agent-toolbar-aurora="true"] .agent-aurora-glow`);
    assert.equal(await b.query(changeSheetTrigger), false, '仅在场协作且无待发条目时修改单入口仍隐藏');
    const toRgb = hex => 'rgb(' + hex.slice(1).match(/../g).map(value => parseInt(value, 16)).join(', ') + ')';
    const expectedColors = [local, reviewer].map(agent => toRgb(agentDisplayColor(agent)));

    await b.click(agentTrigger);
    await b.wait(`${agentPopover} [data-testid="agent-session-list"]`);
    for (const agent of [local, remote, reviewer]) {
      await b.wait(sessionItem(agent));
    }
    assert.equal(await b.evaluate(sel => document.querySelectorAll(`${sel} [data-testid="agent-toolbar-session-item"]`).length, agentPopover), 3);
    await b.click(agentTrigger);
    await waitFor(async () => !(await b.query(agentPopover)), '关闭已连接会话列表浮窗');
    // 移开指针让右侧 Dock 邻近放大回落到静息宽度（32px）后再测量
    await b.mouse('mouseMoved', 20, 20, 'none');
    await waitFor(
      () => b.evaluate(sel => Math.round(document.querySelector(sel)?.getBoundingClientRect()?.width ?? 0) === 32, agentTrigger),
      '等待右侧 Dock 放大回落至静息 32px',
    );

    const compactDesktop = await b.evaluate(triggerSel => {
      const conn = document.querySelector(triggerSel);
      const connRect = conn.getBoundingClientRect();
      const avatars = [...conn.querySelectorAll('[data-agent-avatar]')];
      const aurora = conn.querySelector('[data-agent-toolbar-aurora="true"] .agent-aurora-glow');
      const auroraRect = aurora?.getBoundingClientRect();
      return {
        connected: conn.getAttribute('data-connected'),
        agentCount: conn.getAttribute('data-agent-count'),
        working: conn.getAttribute('data-working'),
        connWidth: Math.round(connRect.width),
        connHeight: Math.round(connRect.height),
        avatarCount: avatars.length,
        hasCountBadge: Boolean(conn.querySelector('.change-sheet-trigger-count')),
        auroraVariant: aurora?.getAttribute('data-aurora-variant') ?? null,
        auroraVisible: Boolean(auroraRect && auroraRect.width > 0 && auroraRect.height > 0),
      };
    }, agentTrigger);
    assert.equal(compactDesktop.connected, 'true');
    assert.equal(compactDesktop.agentCount, '3');
    assert.equal(compactDesktop.working, 'true');
    assert.equal(compactDesktop.connWidth, 32);
    assert.equal(compactDesktop.connHeight, 32);
    assert.equal(compactDesktop.avatarCount, 1, '右侧工具栏 Agent 入口仅展示单个图标，不堆叠多头像');
    assert.equal(compactDesktop.hasCountBadge, false, '右侧工具栏 Agent 入口不展示修改单数字角标');
    assert.equal(compactDesktop.auroraVariant, 'toolbar');
    assert.equal(compactDesktop.auroraVisible, true);

    // 390px 窄屏下，右侧工具栏 Agent 入口保持 32px 宽不越界
    await b.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await waitFor(async () => (await b.evaluate(() => innerWidth)) === 390, '切换 390px 窄屏');
    const narrowLayout = await b.evaluate(triggerSel => {
      const conn = document.querySelector(triggerSel);
      const rect = conn.getBoundingClientRect();
      return {
        width: Math.round(rect.width),
        left: rect.left,
        right: rect.right,
        innerWidth,
        avatarCount: conn.querySelectorAll('[data-agent-avatar]').length,
      };
    }, agentTrigger);
    assert.equal(narrowLayout.width, 32);
    assert.ok(narrowLayout.left >= 0 && narrowLayout.right <= narrowLayout.innerWidth, JSON.stringify(narrowLayout));
    assert.equal(narrowLayout.avatarCount, 1, JSON.stringify(narrowLayout));
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1520, height: 980, deviceScaleFactor: 1, mobile: false });
    await waitFor(async () => (await b.evaluate(() => innerWidth)) === 1520, '恢复桌面视口');
    await waitFor(() => b.query(board(local) + '[data-agent-working]'), board(local) + '[data-agent-working]', 8000);
    await b.wait(cursor(local));
    await b.wait(cursor(reviewer));
    assert.equal(await b.query(cursor(remote)), false);
    assert.equal(await b.query(board(remote)), false);
    assert.match(await b.text(cursor(local)), /Codex.*构建结算页/);
    assert.match(await b.text(cursor(reviewer)), /Claude.*核对结算/);
    assert.equal(await b.query(board(local) + ' .board-title .agent-board-badge:not([data-preview-source])'), false);
    assert.equal(await b.evaluate(sel => {
      const aurora = document.querySelector(sel + ' .agent-board-aurora .agent-aurora-glow');
      if (!aurora) return false;
      const box = aurora.getBoundingClientRect();
      return aurora.hasAttribute('data-rainbow') && aurora.getAttribute('data-aurora-variant') === 'board' && box.width > 0 && box.height > 0;
    }, board(local)), true);
    const paints = await waitFor(async () => {
      const state = await b.evaluate((a, c, boardSelector) => {
        const nodes = [document.querySelector(a), document.querySelector(c)];
        const boardEl = document.querySelector(boardSelector + ' [data-board-surface]');
        if (!nodes[0] || !nodes[1] || !boardEl) return null;
        const box = boardEl.getBoundingClientRect();
        if (!box.width || !box.height) return null;
        const pointer = nodes[0].getBoundingClientRect();
        return {
          fills: nodes.map(node => getComputedStyle(node.querySelector('path')).fill),
          brandIcons: nodes.map(node => {
            const brandSvg = node.querySelector('.agent-cursor-brand svg.agent-brand-svg');
            const dot = node.querySelector('.agent-status-dot');
            if (brandSvg) {
              const box = brandSvg.getBoundingClientRect();
              return [node.getAttribute('data-agent-brand'), Math.round(box.width), Math.round(box.height)];
            }
            return dot ? [getComputedStyle(dot).backgroundColor, dot.offsetWidth, dot.offsetHeight] : null;
          }),
          pointerEvents: getComputedStyle(nodes[0]).pointerEvents,
          skeleton: getComputedStyle(document.querySelector(boardSelector + ' .agent-board-skeleton')).display,
          x: (pointer.x - box.x) / box.width, y: (pointer.y - box.y) / box.height,
        };
      }, cursor(local), cursor(reviewer), board(local));
      return state && Math.abs(state.x - 0.35) < 0.15 && Math.abs(state.y - 0.3) < 0.02 ? state : null;
    }, '协作光标定位到目标坐标', 6000);
    assert.deepEqual(paints.fills, expectedColors);
    assert.deepEqual(paints.brandIcons, [['codex', 13, 13], ['claude', 13, 13]]);
    assert.equal(paints.pointerEvents, 'none');
    assert.equal(paints.skeleton, 'flex');
    assert.ok(Math.abs(paints.x - 0.35) < 0.15 && Math.abs(paints.y - 0.3) < 0.02, JSON.stringify(paints));
    await b.evaluate(sel => {
      window.agentCursorFrames = [];
      function collect() {
        window.agentCursorFrames.push(document.querySelector(sel)?.style.getPropertyValue('--agent-world-x'));
        if (window.agentCursorFrames.length < 60) requestAnimationFrame(collect);
      }
      requestAnimationFrame(collect);
    }, cursor(local));
    await delay(150);
    await set(local, { x: 0.8, y: 0.3, action: 'generating', label: '构建结算页' });
    await waitFor(() => b.evaluate(() => new Set(window.agentCursorFrames.filter(Boolean)).size >= 4), '光标样条插值的中间帧');
    console.log('实测 同场景两枚彩色光标、异场景可见状态、构建描边及占位、坐标投影和样条中间帧通过');

    if (workspaceTabsVisible) {
      await b.click('button[aria-label="新建标签页"]');
      await b.wait('[role="menuitem"]');
      await b.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')]
        .find(item => item.textContent.includes('需求文档'))?.click());
      await b.wait('#workspace-panel-canvas[inert]');
      await b.click('#workspace-tab-canvas');
      await waitFor(async () => !(await b.query('#workspace-panel-canvas[inert]')), '切回画布标签');
    }
    await b.click(agentTrigger);
    await b.wait(`${agentPopover} [data-testid="agent-session-list"]`);
    assert.equal(await b.evaluate(sel => document.querySelectorAll(`${sel} [data-testid="agent-toolbar-session-item"]`).length, agentPopover), 3);
    await b.click(agentTrigger);
    await waitFor(async () => !(await b.query(agentPopover)), '再次点击工具栏 Agent 入口收起会话列表');

    await b.evaluate(() => {
      [...document.querySelectorAll('button.scene-nav-item')].find(item => item.textContent.trim() === '异常与补充状态')?.click();
    });
    await b.wait(board(remote));
    await b.wait(cursor(remote));
    assert.equal(await b.query(cursor(local)), false);
    assert.equal(await b.query(cursor(reviewer)), false);
    console.log('实测 点击合体胶囊从扩展标签切回画布并开关修改单，切换场景后仅展示当前场景协作光标');

    await tools('miyoo_upsert_board', { boardId: remote.boardId, 'x-agent-status': 'ready',
      source: { kind: 'image', src: 'assets/payment-timeout.svg' } });
    await waitFor(() => b.evaluate(sel => !document.querySelector(sel + ' .agent-board-skeleton'), board(remote)), '完成态撤下骨架');
    await waitFor(() => b.evaluate(sel => document.querySelector(sel + ' img.board-image')?.naturalWidth > 0, board(remote)), '真实源图像就绪');
    const before = await snapshot();
    await Promise.all([clear(local), clear(reviewer), set(remote, { x: 0.35, y: 0.3, ttlMs: 1000 })]);
    await waitFor(async () => await b.evaluate(sel => document.querySelector(sel)?.getAttribute('data-agent-count') === '1', agentTrigger), 'DELETE 清除两位 Agent');
    await waitFor(async () => await b.evaluate(sel => document.querySelector(sel)?.getAttribute('data-agent-count') === '0', agentTrigger) && !await b.query(cursor(remote)), 'TTL 清除最后一枚光标与状态', 3500);
    await waitFor(async () => !await b.query(board(remote) + '[data-agent-working]'), '就绪画板撤下描边');

    // Issue #133 + #95: 3 个同品牌 Agent + 中间工作态时，右侧工具栏单图标 + 复用 #132 PulsingBorder 光效，点击展开已连接会话列表展示各自标题
    const agySpecs = [
      { agentId: 'agy-e2e-1', name: 'Antigravity', agentType: 'antigravity', sessionTitle: '任务一：样式' },
      { agentId: 'agy-e2e-2', name: 'Antigravity', agentType: 'antigravity', sessionTitle: '任务二：组件' },
      { agentId: 'agy-e2e-3', name: 'Antigravity', agentType: 'antigravity', sessionTitle: '任务三：测试' },
    ];
    const agyTokens = [];
    for (const spec of agySpecs) {
      const res = await fetch(`${app.origin}/${app.slug}/api/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: app.origin },
        body: JSON.stringify(spec),
      });
      assert.equal(res.status, 200);
      agyTokens.push((await res.json()).leaseToken);
    }
    const presRes = await fetch(`${app.origin}/${app.slug}/api/presence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: app.origin, 'x-miyoo-agent-token': agyTokens[1] },
      body: JSON.stringify({ agentId: 'agy-e2e-2', name: 'Antigravity', action: 'editing' }),
    });
    assert.equal(presRes.status, 200);
    await b.wait(`${agentTrigger}[data-working="true"] [data-agent-avatar="agy-e2e-2"]`);

    for (const theme of ['light', 'dark']) {
      await b.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
      const layoutCheck = await b.evaluate(triggerSel => {
        const conn = document.querySelector(triggerSel);
        const connRect = conn.getBoundingClientRect();
        const avatars = [...conn.querySelectorAll('[data-agent-avatar]')];
        const aurora = conn.querySelector('[data-agent-toolbar-aurora="true"] .agent-aurora-glow');
        return {
          connWidth: Math.round(connRect.width),
          connHeight: Math.round(connRect.height),
          avatarCount: avatars.length,
          avatarId: avatars[0]?.getAttribute('data-agent-avatar') ?? null,
          hasAurora: Boolean(aurora && aurora.getBoundingClientRect().width > 0),
        };
      }, agentTrigger);
      assert.equal(layoutCheck.connWidth, 32, theme);
      assert.equal(layoutCheck.connHeight, 32, theme);
      assert.equal(layoutCheck.avatarCount, 1, theme);
      assert.equal(layoutCheck.avatarId, 'agy-e2e-2', theme);
      assert.equal(layoutCheck.hasAurora, true, theme);
    }
    await b.click(agentTrigger);
    await b.wait(`${agentPopover} [data-testid="agent-session-list"]`);
    const listText = await b.text(agentPopover);
    assert.match(listText, /任务一：样式/);
    assert.match(listText, /任务二：组件/);
    assert.match(listText, /任务三：测试/);
    await b.click(agentTrigger);
    await waitFor(async () => !(await b.query(agentPopover)), '收起同品牌会话列表');
    await b.mouse('mouseMoved', 20, 20, 'none');
    await waitFor(async () => await b.evaluate(sel => Math.round(document.querySelector(sel)?.getBoundingClientRect().width ?? 0) === 32, agentTrigger), '移开鼠标后 Dock 图标恢复 32px');
    await b.evaluate(() => { delete document.documentElement.dataset.theme; });

    await Promise.all(agySpecs.map((spec, idx) => fetch(`${app.origin}/${app.slug}/api/agents/${spec.agentId}`, {
      method: 'DELETE',
      headers: { Origin: app.origin, 'x-miyoo-agent-token': agyTokens[idx] },
    })));
    await waitFor(async () => await b.evaluate(sel => document.querySelector(sel)?.getAttribute('data-agent-count') === '0', agentTrigger), '清理 3 个同品牌 Agent');
    console.log('实测 #133 工具栏纯单图标 Agent 入口、工作态 PulsingBorder 光效与已连接会话浮窗通过');
    const idleStatus = await b.evaluate(sel => {
      const conn = document.querySelector(sel);
      const rect = conn.getBoundingClientRect();
      return {
        agentCount: conn.getAttribute('data-agent-count'),
        working: conn.getAttribute('data-working'),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        hasPlaceholder: Boolean(conn.querySelector('.agent-placeholder-circle svg')),
        hasAurora: Boolean(conn.querySelector('[data-agent-toolbar-aurora]')),
        hasSheetTrigger: Boolean(document.querySelector('[data-testid="change-sheet-trigger"]')),
        text: conn.textContent.trim(),
      };
    }, agentTrigger);
    assert.deepEqual(idleStatus, {
      agentCount: '0',
      working: null,
      width: 32,
      height: 32,
      hasPlaceholder: true,
      hasAurora: false,
      hasSheetTrigger: false,
      text: '',
    });
    assert.deepEqual(await snapshot(), before);
    for (const file of before) assert.doesNotMatch(file, /agentId|expiresAt|codex-checkout|gemini-state|claude-review/);
    assert.deepEqual(b.consoleIssues.filter(issue => issue.source === 'console'), []);
    console.log('实测 完成态切换、TTL 与 DELETE 回收、项目描述文件字节无 Presence 残留通过');
  });
} finally {
  await app?.close();
  if (oldHome === undefined) delete process.env.MIYOO_HOME;
  else process.env.MIYOO_HOME = oldHome;
  await rm(temporary, { recursive: true, force: true });
}
