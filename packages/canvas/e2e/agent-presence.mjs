import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createCanvasTools } from '../../mcp/server.mjs';
import { start } from '../../server/server.mjs';
import { waitFor, withBrowser } from './cdp.mjs';
import { agentDisplayColor, agentPalette } from '../src/agents/agent-palette.mjs';

const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-presence-e2e-'));
const project = path.join(temporary, 'project');
const oldHome = process.env.MIYOO_HOME;
process.env.MIYOO_HOME = path.join(temporary, 'home');
let app;
await cp(new URL('../../../examples/schema-v0/', import.meta.url), project, { recursive: true });
const local = { agentId: 'codex-checkout', name: 'Codex', color: agentPalette[0], boardId: 'incremental-checkout', sceneId: 'checkout-flow' };
const remote = { agentId: 'gemini-state', name: 'Gemini', color: agentPalette[4], boardId: 'incremental-state', sceneId: 'checkout-states' };
const reviewer = { agentId: 'claude-review', name: 'Claude', color: agentPalette[5], boardId: local.boardId, sceneId: local.sceneId };
const cursor = agent => '[data-agent-cursor="' + agent.agentId + '"]';
const board = agent => '[data-board="' + agent.boardId + '"]';
const pill = agent => '[data-agent-follow="' + agent.agentId + '"]';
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
    const status = '[data-slot="status-left"] [data-agent-avatar-stack]';
    for (const agent of [local, remote, reviewer]) await b.wait(pill(agent));
    assert.equal(await b.evaluate(sel => document.querySelectorAll(sel + ' [data-agent-follow]').length, status), 3);
    const toRgb = hex => 'rgb(' + hex.slice(1).match(/../g).map(value => parseInt(value, 16)).join(', ') + ')';
    const expectedColors = [local, reviewer].map(agent => toRgb(agentDisplayColor(agent)));
    const expectedRemoteColor = toRgb(agentDisplayColor(remote));
    assert.match(await b.evaluate(sel => document.querySelector(sel).getAttribute('aria-label'), pill(remote)), /异常与补充状态/);

    const compactDesktop = await b.evaluate((selectors, remoteSel) => {
      const conn = document.querySelector('.workspace-connection');
      const role = conn.querySelector('[role="status"]');
      const divider = conn.querySelector('.agent-avatar-divider');
      const connRect = conn.getBoundingClientRect();
      const roleRect = role.getBoundingClientRect();
      const remoteBtn = document.querySelector(remoteSel);
      const brandAvatars = selectors.map(sel => {
        const btn = document.querySelector(sel);
        const dot = btn.querySelector('.agent-avatar-activity');
        return {
          brand: btn.getAttribute('data-agent-brand'),
          hasSvg: Boolean(btn.querySelector('svg.agent-brand-svg')),
          btnBg: getComputedStyle(btn).backgroundColor,
          dotBg: dot ? getComputedStyle(dot).backgroundColor : null,
          working: btn.getAttribute('data-working'),
        };
      });
      return {
        connected: conn.getAttribute('data-connected'),
        compact: conn.getAttribute('data-compact-agents'),
        ariaLabel: conn.getAttribute('aria-label'),
        connHeight: Math.round(connRect.height),
        roleClass: role.className,
        roleText: role.textContent,
        roleAria: role.getAttribute('aria-label'),
        roleSize: [Math.round(roleRect.width), Math.round(roleRect.height)],
        dividerDisplay: getComputedStyle(divider).display,
        remoteBrand: remoteBtn.getAttribute('data-agent-brand'),
        remoteText: remoteBtn.textContent,
        remoteBg: getComputedStyle(remoteBtn).backgroundColor,
        brandAvatars,
      };
    }, [pill(local), pill(reviewer)], pill(remote));
    assert.equal(compactDesktop.connected, 'true');
    assert.equal(compactDesktop.compact, 'true');
    assert.equal(compactDesktop.ariaLabel, '服务已连接，已连接 Agent');
    assert.equal(compactDesktop.connHeight, 28);
    assert.equal(compactDesktop.roleClass, 'ui-sr-only');
    assert.equal(compactDesktop.roleText, '服务已连接');
    assert.equal(compactDesktop.roleAria, '服务已连接');
    assert.ok(compactDesktop.roleSize[0] <= 2 && compactDesktop.roleSize[1] <= 2);
    assert.equal(compactDesktop.dividerDisplay, 'none');
    assert.equal(compactDesktop.remoteBrand, 'fallback');
    assert.equal(compactDesktop.remoteText, 'G');
    assert.equal(compactDesktop.remoteBg, expectedRemoteColor);
    assert.deepEqual(compactDesktop.brandAvatars.map(a => [a.brand, a.hasSvg, a.dotBg, a.working]), [
      ['codex', true, expectedColors[0], 'true'],
      ['claude', true, expectedColors[1], 'true'],
    ]);
    assert.notEqual(compactDesktop.brandAvatars[0].btnBg, expectedColors[0]);
    assert.notEqual(compactDesktop.brandAvatars[1].btnBg, expectedColors[1]);

    // 390px 窄屏下，左下角纯头像胶囊保持 28px 高且不折行
    await b.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await waitFor(async () => (await b.evaluate(() => innerWidth)) === 390, '切换 390px 窄屏');
    const narrowLayout = await b.evaluate(() => {
      const conn = document.querySelector('.workspace-connection');
      const rect = conn.getBoundingClientRect();
      const buttons = [...conn.querySelectorAll('.agent-avatar-button')].map(btn => btn.getBoundingClientRect());
      return {
        height: Math.round(rect.height),
        left: rect.left,
        right: rect.right,
        innerWidth,
        singleLine: buttons.length === 3 && buttons.every(box => Math.abs(box.top - buttons[0].top) <= 2),
      };
    });
    assert.equal(narrowLayout.height, 28);
    assert.ok(narrowLayout.left >= 0 && narrowLayout.right <= narrowLayout.innerWidth, JSON.stringify(narrowLayout));
    assert.equal(narrowLayout.singleLine, true, JSON.stringify(narrowLayout));
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1520, height: 980, deviceScaleFactor: 1, mobile: false });
    await waitFor(async () => (await b.evaluate(() => innerWidth)) === 1520, '恢复桌面视口');
    await waitFor(() => b.query(board(local) + '[data-agent-working]'), board(local) + '[data-agent-working]', 8000);
    await b.wait(cursor(local));
    await b.wait(cursor(reviewer));
    assert.equal(await b.query(cursor(remote)), false);
    assert.equal(await b.query(board(remote)), false);
    assert.match(await b.text(cursor(local)), /Codex.*构建结算页/);
    assert.match(await b.text(cursor(reviewer)), /Claude.*核对结算/);
    assert.match(await b.text(board(local) + ' .agent-board-badge'), /Claude.*评审中/);
    assert.equal(await b.evaluate(sel => getComputedStyle(document.querySelector(sel), '::after').outlineStyle, board(local)), 'solid');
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
          labelDots: nodes.map(node => {
            const dot = node.querySelector('.agent-status-dot');
            return [getComputedStyle(dot).backgroundColor, dot.offsetWidth, dot.offsetHeight];
          }),
          pointerEvents: getComputedStyle(nodes[0]).pointerEvents,
          skeleton: getComputedStyle(document.querySelector(boardSelector + ' .agent-board-skeleton')).display,
          x: (pointer.x - box.x) / box.width, y: (pointer.y - box.y) / box.height,
        };
      }, cursor(local), cursor(reviewer), board(local));
      return state && Math.abs(state.x - 0.35) < 0.15 && Math.abs(state.y - 0.3) < 0.02 ? state : null;
    }, '协作光标定位到目标坐标');
    assert.deepEqual(paints.fills, expectedColors);
    assert.deepEqual(paints.labelDots, expectedColors.map(color => [color, 6, 6]));
    assert.deepEqual(await b.evaluate(selectors => selectors.map(sel => {
      const btn = document.querySelector(sel);
      const dot = btn.querySelector('.agent-avatar-activity');
      return [dot ? getComputedStyle(dot).backgroundColor : null, btn.getAttribute('data-working')];
    }), [pill(local), pill(reviewer)]), expectedColors.map(color => [color, 'true']));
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

    await b.click('button[aria-label="新建标签页"]');
    await b.click('[role="menuitem"]');
    await b.wait('#workspace-panel-canvas[inert]');
    await b.click(pill(local));
    await waitFor(async () => !(await b.query('#workspace-panel-canvas[inert]')), '点击 Agent 胶囊从扩展标签切回画布');
    await waitFor(() => b.evaluate(sel => document.querySelector(sel + ' button')?.getAttribute('aria-pressed') === 'true', board(local)), '同场景选中');
    await b.evaluate(() => {
      window.agentCameraFrames = [];
      let count = 0;
      function collect() {
        window.agentCameraFrames.push(document.querySelector('.canvas-plane')?.style.getPropertyValue('--miyoo-camera-x'));
        if (++count < 45) requestAnimationFrame(collect);
      }
      requestAnimationFrame(collect);
    });
    await b.click(pill(remote));
    const positioned = async () => b.evaluate(sel => {
      const node = document.querySelector(sel);
      const title = node?.querySelector('button');
      if (title?.getAttribute('aria-pressed') !== 'true') return false;
      const plane = document.querySelector('.canvas-plane').getBoundingClientRect();
      const visible = edge => [...document.querySelectorAll('[data-viewport-edge="' + edge + '"]')]
        .filter(item => !item.closest('[hidden], [inert]') && getComputedStyle(item).visibility === 'visible')
        .map(item => item.getBoundingClientRect());
      const left = Math.max(plane.left, ...visible('left').map(item => item.right));
      const right = Math.min(plane.right, ...visible('right').map(item => item.left));
      const box = node.getBoundingClientRect();
      return Math.abs(box.x + box.width / 2 - (left + right) / 2) < 35 && box.y > 35;
    }, board(remote));
    await waitFor(positioned, '跨场景平滑聚焦');
    await b.wait(cursor(remote));
    assert.equal(await b.query(cursor(local)), false);
    assert.equal(await b.query(cursor(reviewer)), false);
    assert.ok(await b.evaluate(() => new Set(window.agentCameraFrames.filter(Boolean)).size >= 4), '跨场景相机有多个中间帧');
    console.log('实测 点击胶囊在当前场景选中，并跨场景平滑定位目标画板');

    await tools('miyoo_upsert_board', { boardId: remote.boardId, 'x-agent-status': 'ready',
      source: { kind: 'image', src: 'assets/payment-timeout.svg' } });
    await waitFor(() => b.evaluate(sel => !document.querySelector(sel + ' .agent-board-skeleton'), board(remote)), '完成态撤下骨架');
    await waitFor(() => b.evaluate(sel => document.querySelector(sel + ' img.board-image')?.naturalWidth > 0, board(remote)), '真实源图像就绪');
    const before = await snapshot();
    await Promise.all([clear(local), clear(reviewer), set(remote, { x: 0.35, y: 0.3, ttlMs: 1000 })]);
    await waitFor(async () => !await b.query(pill(local)) && !await b.query(pill(reviewer)), 'DELETE 清除两位 Agent');
    await waitFor(async () => !await b.query(status) && !await b.query(cursor(remote)), 'TTL 清除最后一枚光标与胶囊', 3500);
    await waitFor(async () => !await b.query(board(remote) + '[data-agent-working]'), '就绪画板撤下描边');
    const idleStatus = await b.evaluate(() => {
      const conn = document.querySelector('.workspace-connection');
      const label = conn.querySelector('.workspace-connection-label');
      return {
        compact: conn.hasAttribute('data-compact-agents'),
        visible: Boolean(label?.checkVisibility({ opacityProperty: true })),
        text: label?.textContent,
      };
    });
    assert.deepEqual(idleStatus, { compact: false, visible: true, text: '服务已连接' });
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
