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
const pill = agent => '.canvas-controls [data-testid="change-sheet-trigger"] [data-agent-avatar="' + agent.agentId + '"]';
const sheetAgent = agent => '#unified-change-sheet-popover [data-agent-target="' + agent.agentId + '"]';
const triggerPill = '[data-testid="change-sheet-trigger"]';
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
    await b.wait(triggerPill + '[data-connected="true"][data-agent-count="0"][data-single-icon="true"] .agent-placeholder-circle');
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
    const status = '.canvas-controls [data-testid="change-sheet-trigger"] [data-agent-avatar-stack]';
    for (const agent of [local, remote, reviewer]) await b.wait(pill(agent));
    assert.equal(await b.evaluate(sel => document.querySelectorAll(sel + ' [data-agent-avatar]').length, status), 3);
    const toRgb = hex => 'rgb(' + hex.slice(1).match(/../g).map(value => parseInt(value, 16)).join(', ') + ')';
    const expectedColors = [local, reviewer].map(agent => toRgb(agentDisplayColor(agent)));
    const expectedRemoteColor = toRgb(agentDisplayColor(remote));

    await b.click(triggerPill);
    await b.wait('#unified-change-sheet-popover');
    assert.match(await b.evaluate(sel => document.querySelector(sel).getAttribute('aria-label'), sheetAgent(remote)), /异常与补充状态/);
    await b.click(triggerPill);
    await waitFor(async () => !(await b.query('#unified-change-sheet-popover')), '关闭修改单');
    // 移开指针让右侧 Dock 邻近放大回落到静息宽度（32px）后再测量
    await b.mouse('mouseMoved', 20, 20, 'none');
    await waitFor(
      () => b.evaluate(sel => Math.round(document.querySelector(sel)?.getBoundingClientRect()?.width ?? 0) === 32, triggerPill),
      '等待右侧 Dock 放大回落至静息 32px',
    );

    const compactDesktop = await b.evaluate((selectors, remoteSel, triggerSel) => {
      const conn = document.querySelector(triggerSel);
      const connRect = conn.getBoundingClientRect();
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
        iconOnly: conn.getAttribute('data-icon-only'),
        agentCount: conn.getAttribute('data-agent-count'),
        compact: conn.getAttribute('data-compact-agents'),
        ariaLabel: conn.getAttribute('aria-label'),
        connWidth: Math.round(connRect.width),
        hasSrOnly: Boolean(conn.querySelector('.ui-sr-only')),
        hasDivider: Boolean(conn.querySelector('.agent-avatar-divider')),
        remoteBrand: remoteBtn.getAttribute('data-agent-brand'),
        remoteText: remoteBtn.textContent,
        remoteBg: getComputedStyle(remoteBtn).backgroundColor,
        brandAvatars,
      };
    }, [pill(local), pill(reviewer)], pill(remote), triggerPill);
    assert.equal(compactDesktop.connected, 'true');
    assert.equal(compactDesktop.iconOnly, 'true');
    assert.equal(compactDesktop.agentCount, '3');
    assert.equal(compactDesktop.compact, null);
    assert.match(compactDesktop.ariaLabel, /Codex/);
    assert.match(compactDesktop.ariaLabel, /Claude/);
    assert.equal(compactDesktop.connWidth, 32);
    assert.equal(compactDesktop.hasSrOnly, false);
    assert.equal(compactDesktop.hasDivider, false);
    assert.equal(compactDesktop.remoteBrand, 'fallback');
    assert.equal(compactDesktop.remoteText, 'G');
    assert.equal(compactDesktop.remoteBg, expectedRemoteColor);
    assert.deepEqual(compactDesktop.brandAvatars.map(a => [a.brand, a.hasSvg, a.dotBg, a.working]), [
      ['codex', true, expectedColors[0], 'true'],
      ['claude', true, expectedColors[1], 'true'],
    ]);
    assert.notEqual(compactDesktop.brandAvatars[0].btnBg, expectedColors[0]);
    assert.notEqual(compactDesktop.brandAvatars[1].btnBg, expectedColors[1]);

    // 390px 窄屏下，右侧工具栏内头像栈保持 32px 宽且纵向对齐不越界
    await b.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await waitFor(async () => (await b.evaluate(() => innerWidth)) === 390, '切换 390px 窄屏');
    const narrowLayout = await b.evaluate(() => {
      const conn = document.querySelector('.canvas-controls .change-sheet-trigger');
      const rect = conn.getBoundingClientRect();
      const buttons = [...conn.querySelectorAll('.agent-avatar-button')].map(btn => btn.getBoundingClientRect());
      return {
        width: Math.round(rect.width),
        left: rect.left,
        right: rect.right,
        innerWidth,
        singleColumn: buttons.length === 3 && buttons.every(box => Math.abs(box.left - buttons[0].left) <= 2),
      };
    });
    assert.equal(narrowLayout.width, 32);
    assert.ok(narrowLayout.left >= 0 && narrowLayout.right <= narrowLayout.innerWidth, JSON.stringify(narrowLayout));
    assert.equal(narrowLayout.singleColumn, true, JSON.stringify(narrowLayout));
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

    if (workspaceTabsVisible) {
      await b.click('button[aria-label="新建标签页"]');
      await b.wait('[role="menuitem"]');
      await b.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')]
        .find(item => item.textContent.includes('需求文档'))?.click());
      await b.wait('#workspace-panel-canvas[inert]');
      await b.click('#workspace-tab-canvas');
      await waitFor(async () => !(await b.query('#workspace-panel-canvas[inert]')), '切回画布标签');
    }
    await b.click(triggerPill);
    await b.wait('#unified-change-sheet-popover [data-agent-status-pill]');
    assert.equal(await b.evaluate(() => document.querySelectorAll('#unified-change-sheet-popover [data-agent-target]').length), 3);
    await b.click(triggerPill);
    await waitFor(async () => !(await b.query('#unified-change-sheet-popover')), '再次点击工具栏入口收起修改单');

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
    await waitFor(async () => !await b.query(pill(local)) && !await b.query(pill(reviewer)), 'DELETE 清除两位 Agent');
    await waitFor(async () => !await b.query(status) && !await b.query(cursor(remote)), 'TTL 清除最后一枚光标与头像', 3500);
    await waitFor(async () => !await b.query(board(remote) + '[data-agent-working]'), '就绪画板撤下描边');

    // Issue #95: 3 个同品牌 Agent + 中间工作态时在 28px 胶囊内外圈与角标不裁切、叠放紧凑统一、悬停展示标题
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
    await b.wait(pill(agySpecs[1]) + '[data-working="true"] .agent-avatar-activity');

    for (const theme of ['light', 'dark']) {
      await b.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
      const layoutCheck = await b.evaluate(triggerSel => {
        const conn = document.querySelector(triggerSel);
        const connRect = conn.getBoundingClientRect();
        const avatars = [...conn.querySelectorAll('.agent-avatar-button')];
        const workingBtn = avatars[1];
        const workingRect = workingBtn.getBoundingClientRect();
        const dotRect = workingBtn.querySelector('.agent-avatar-activity').getBoundingClientRect();
        const ringPad = 2.5;
        const dotHalo = 1.25;
        return {
          connWidth: Math.round(connRect.width),
          avatarCount: avatars.length,
          avatarWidths: avatars.map(el => Math.round(el.getBoundingClientRect().width)),
          avatarBgs: avatars.map(el => getComputedStyle(el).backgroundColor),
          overlap: Math.round(avatars[0].getBoundingClientRect().bottom - avatars[1].getBoundingClientRect().top),
          ringInside: (workingRect.top - ringPad) >= connRect.top
            && (workingRect.bottom + ringPad) <= connRect.bottom
            && (workingRect.left - ringPad) >= connRect.left
            && (workingRect.right + ringPad) <= connRect.right,
          dotInside: (dotRect.top - dotHalo) >= connRect.top
            && (dotRect.bottom + dotHalo) <= connRect.bottom
            && (dotRect.left - dotHalo) >= connRect.left
            && (dotRect.right + dotHalo) <= connRect.right,
          ariaLabel: conn.getAttribute('aria-label'),
        };
      }, triggerPill);
      assert.equal(layoutCheck.connWidth, 32, theme);
      assert.equal(layoutCheck.avatarCount, 3, theme);
      assert.deepEqual(layoutCheck.avatarWidths, [20, 20, 20], theme);
      assert.equal(new Set(layoutCheck.avatarBgs).size, 1, theme);
      assert.equal(layoutCheck.overlap, 6, theme);
      assert.equal(layoutCheck.ringInside, true, JSON.stringify({ theme, layoutCheck }));
      assert.equal(layoutCheck.dotInside, true, JSON.stringify({ theme, layoutCheck }));
      assert.match(layoutCheck.ariaLabel, /Antigravity #2（任务二：组件）/);
    }
    await b.evaluate(() => { delete document.documentElement.dataset.theme; });

    await Promise.all(agySpecs.map((spec, idx) => fetch(`${app.origin}/${app.slug}/api/agents/${spec.agentId}`, {
      method: 'DELETE',
      headers: { Origin: app.origin, 'x-miyoo-agent-token': agyTokens[idx] },
    })));
    await waitFor(async () => !await b.query(status), '清理 3 个同品牌 Agent 胶囊');
    console.log('实测 3 个同品牌 Agent 紧凑堆叠、28px 胶囊内工作态外圈与角标无裁切、悬停展示标题通过');
    const idleStatus = await b.evaluate(sel => {
      const conn = document.querySelector(sel);
      const rect = conn.getBoundingClientRect();
      return {
        agentCount: conn.getAttribute('data-agent-count'),
        singleIcon: conn.getAttribute('data-single-icon'),
        mode: conn.getAttribute('data-mode'),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        hasPlaceholder: Boolean(conn.querySelector('.agent-placeholder-circle svg')),
        hasLabel: Boolean(conn.querySelector('.workspace-connection-label')),
        text: conn.textContent.trim(),
      };
    }, triggerPill);
    assert.deepEqual(idleStatus, {
      agentCount: '0',
      singleIcon: 'true',
      mode: 'idle',
      width: 32,
      height: 32,
      hasPlaceholder: true,
      hasLabel: false,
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
