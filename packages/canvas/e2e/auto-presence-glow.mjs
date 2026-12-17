import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '../../mcp/src/server.mjs';
import { expectedOrcaAgentId } from '../../server/src/agents.mjs';
import { hashDeliveryPayload } from '../../server/src/host-wakeup.mjs';
import { profileDirFor, projectIdFor } from '../../server/src/project-location.mjs';
import { start } from '../../server/src/server.mjs';
import { waitFor, withBrowser } from './cdp.mjs';

async function sendRpc(input, output, message) {
  return new Promise(resolve => {
    let buffer = '';
    const onData = chunk => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const parsed = JSON.parse(line);
        if (parsed.id === message.id) {
          output.off('data', onData);
          resolve(parsed);
          return;
        }
      }
    };
    output.on('data', onData);
    input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  });
}

const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-auto-glow-e2e-'));
const oldHome = process.env.MIYOO_HOME;
const miyooHome = path.join(temporary, 'home');
process.env.MIYOO_HOME = miyooHome;

const upstream = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html>
  <html>
    <body style="margin:0;padding:24px;font-family:sans-serif;">
      <h2 class="order-title" style="margin:0 0 16px 0;width:220px;height:36px;">订单确认</h2>
      <button class="pay-btn" style="width:180px;height:44px;">立即支付</button>
    </body>
  </html>`);
});

let app;
let mcpInstance;
const mcpInput = new PassThrough();
const mcpOutput = new PassThrough();

try {
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;

  const projectRaw = path.join(temporary, 'project');
  await cp(new URL('../../server/test/fixtures/schema-v0/', import.meta.url), projectRaw, { recursive: true });
  const project = await realpath(projectRaw);
  const projectId = projectIdFor(project);
  const sessionId = 'orca_session_id:bbbb1111-2222-4333-8444-555566667777';
  const agentId = expectedOrcaAgentId(sessionId);

  const canvasDoc = {
    schema: 'miyoo/0',
    title: '自动协作光标与流光测试',
    defaults: { device: { w: 390, h: 844 } },
    groups: [{ id: 'checkout-flow', title: '结算流程', kind: 'flow' }],
    scenes: [
      {
        id: 'checkout-page',
        title: '结算页',
        parent: 'checkout-flow',
        source: { kind: 'url', service: 'web', path: '/checkout' },
      },
    ],
  };
  await writeFile(path.join(project, 'canvas', 'canvas.json'), JSON.stringify(canvasDoc, null, 2));
  await writeFile(path.join(project, 'canvas', 'layout.json'), JSON.stringify({
    schema: 'miyoo/0',
    view: { focus: 'checkout-page' },
    nodes: { 'checkout-page': { x: 80, y: 80 } },
  }, null, 2));
  await writeFile(path.join(project, 'canvas', 'annotations.json'), JSON.stringify({ schema: 'miyoo/0', items: [] }, null, 2));

  const profileDir = profileDirFor(projectId, miyooHome);
  await mkdir(profileDir, { recursive: true });
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: projectId,
    name: '自动协作光标测试项目',
    services: [{ id: 'web', origin: `http://127.0.0.1:${upstreamPort}` }],
    agentBindings: {
      projectId,
      defaultAgent: {
        agentId,
        sessionId,
        host: 'orca',
        environment: 'local',
      },
    },
  }, null, 2));

  const item1 = {
    id: 'style:checkout-page::.pay-btn::backgroundColor',
    kind: 'style',
    projectId,
    revision: 1,
    sceneId: 'checkout-page',
    sceneTitle: '结算页',
    route: '/checkout',
    selector: '.pay-btn',
    prop: 'backgroundColor',
    label: '背景色',
    before: '#eee',
    after: '#111',
    status: 'notified',
    activeBatchId: 'batch-e2e-69',
    handledBy: agentId,
  };
  const item2 = {
    id: 'style:checkout-page::.order-title::fontSize',
    kind: 'style',
    projectId,
    revision: 1,
    sceneId: 'checkout-page',
    sceneTitle: '结算页',
    route: '/checkout',
    selector: '.order-title',
    prop: 'fontSize',
    label: '字号',
    before: '20px',
    after: '24px',
    status: 'notified',
    activeBatchId: 'batch-e2e-69',
    handledBy: agentId,
  };
  const frozenItems = [item1, item2].map(it => ({
    id: it.id,
    kind: it.kind,
    revision: it.revision,
    sceneId: it.sceneId,
    sceneTitle: it.sceneTitle,
    route: it.route,
    serviceId: null,
    selector: it.selector,
    elementText: null,
    point: null,
    anchor: null,
    prop: it.prop,
    label: it.label,
    before: it.before,
    after: it.after,
    token: null,
    note: '',
  }));
  const payloadHash = hashDeliveryPayload({ projectId, agentId, frozenItems });
  const nowIso = new Date().toISOString();
  await writeFile(path.join(project, 'canvas', 'changes.json'), JSON.stringify({
    schema: 'miyoo/0',
    projectId,
    items: [item1, item2],
    batches: [{
      batchId: 'batch-e2e-69',
      projectId,
      agentId,
      agentLabel: 'Claude',
      status: 'notified',
      deliveryState: 'notified',
      frozenAt: nowIso,
      payloadHash,
      frozenItems,
      createdAt: nowIso,
      updatedAt: nowIso,
    }],
  }, null, 2));

  app = await start({ project, profile: profileDir, port: 0 });
  const canvasCheck = await fetch(`${app.origin}/${app.slug}/api/canvas`);
  if (!canvasCheck.ok) {
    throw new Error('api/canvas failed: ' + canvasCheck.status + ' ' + await canvasCheck.text());
  }
  mcpInstance = serve({
    input: mcpInput,
    output: mcpOutput,
    project,
    server: app.origin,
    profile: profileDir,
    miyooHomeDir: miyooHome,
    sessionId,
  });

  await sendRpc(mcpInput, mcpOutput, {
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', clientInfo: { name: 'Claude Code', version: '1.0.0' } },
  });

  const cursorSel = `[data-agent-cursor="${agentId}"]`;
  const boardAuroraSel = '[data-board="checkout-page"] .board-surface-wrap > .agent-board-aurora';
  const toolbarAuroraSel = '[data-testid="agent-toolbar-trigger"] [data-agent-toolbar-aurora="true"] .agent-aurora-glow';

  await withBrowser(path.join(temporary, 'chrome'), async b => {
    await b.call('Page.navigate', { url: `${app.origin}/${app.slug}/` });
    await b.wait('.canvas-plane');
    await delay(200);
    const diag = await b.evaluate(() => ({
      boards: [...document.querySelectorAll('[data-board]')].map(n => n.getAttribute('data-board')),
      nav: [...document.querySelectorAll('.scene-nav-item')].map(n => n.textContent.trim()),
    }));
    if (!diag.boards.includes('checkout-page')) {
      throw new Error('未找到 checkout-page 画板: ' + JSON.stringify(diag));
    }
    await b.wait('[data-board="checkout-page"] iframe');
    await delay(250);

    // 1. 只读查询不触发光标与流光
    await sendRpc(mcpInput, mcpOutput, { id: 2, method: 'tools/call', params: { name: 'miyoo_get_changes', arguments: {} } });
    await delay(100);
    assert.equal(await b.query(cursorSel), false);
    assert.equal(await b.query(boardAuroraSel), false);

    // 2. 接单 miyoo_ack_changes 自动亮起光标与整板光效（严格包裹 .board-surface，不包含标题行，且无元素级光效）
    const ackRes = await sendRpc(mcpInput, mcpOutput, {
      id: 3,
      method: 'tools/call',
      params: { name: 'miyoo_ack_changes', arguments: { batchId: 'batch-e2e-69', payloadHash } },
    });
    assert.equal(ackRes.result.isError, undefined);
    await b.wait(cursorSel);
    await b.wait(boardAuroraSel);
    await b.wait(toolbarAuroraSel);
    const ackState = await b.evaluate((cSel, aSel) => {
      const cursor = document.querySelector(cSel);
      const aurora = document.querySelector(aSel);
      const glow = aurora?.querySelector('.agent-aurora-glow');
      const wrap = document.querySelector('[data-board="checkout-page"] .board-surface-wrap');
      const surface = document.querySelector('[data-board="checkout-page"] [data-board-surface]');
      const heading = document.querySelector('[data-board="checkout-page"] .board-heading');
      const auroraRect = aurora?.getBoundingClientRect();
      const surfaceRect = surface?.getBoundingClientRect();
      const headingRect = heading?.getBoundingClientRect();
      const glowRect = glow?.getBoundingClientRect();
      return {
        brand: cursor.getAttribute('data-agent-brand'),
        hasBrandSvg: Boolean(cursor.querySelector('svg.agent-brand-svg')),
        cursorText: cursor.textContent,
        hasElementGlowLayer: Boolean(document.querySelector('[data-agent-glow-layer]')),
        hasElementGlow: Boolean(document.querySelector('[data-agent-glow]')),
        auroraInWrap: Boolean(wrap && aurora && wrap.contains(aurora)),
        headingOutsideWrap: Boolean(wrap && heading && !wrap.contains(heading)),
        wrapOverflow: wrap ? getComputedStyle(wrap).overflow : null,
        auroraPointerEvents: aurora ? getComputedStyle(aurora).pointerEvents : null,
        auroraMatchesSurface: Boolean(
          auroraRect && surfaceRect
          && Math.abs(auroraRect.left - surfaceRect.left) <= 1.5
          && Math.abs(auroraRect.top - surfaceRect.top) <= 1.5
          && Math.abs(auroraRect.width - surfaceRect.width) <= 1.5
          && Math.abs(auroraRect.height - surfaceRect.height) <= 1.5
        ),
        auroraExcludesHeading: Boolean(auroraRect && headingRect && auroraRect.top >= headingRect.bottom - 1),
        glowVisible: Boolean(glowRect && glowRect.width > 0 && glowRect.height > 0),
        glowCenteredOnSurface: Boolean(
          glowRect && surfaceRect
          && Math.abs((glowRect.left + glowRect.right) / 2 - (surfaceRect.left + surfaceRect.right) / 2) <= 2
          && Math.abs((glowRect.top + glowRect.bottom) / 2 - (surfaceRect.top + surfaceRect.bottom) / 2) <= 2
        ),
      };
    }, cursorSel, boardAuroraSel);
    assert.equal(ackState.brand, 'claude');
    assert.equal(ackState.hasBrandSvg, true);
    assert.match(ackState.cursorText, /Claude/);
    assert.match(ackState.cursorText, /修改中/);
    assert.equal(ackState.hasElementGlowLayer, false);
    assert.equal(ackState.hasElementGlow, false);
    assert.equal(ackState.auroraInWrap, true);
    assert.equal(ackState.headingOutsideWrap, true);
    assert.equal(ackState.wrapOverflow, 'visible');
    assert.equal(ackState.auroraPointerEvents, 'none');
    assert.equal(ackState.auroraMatchesSurface, true);
    assert.equal(ackState.auroraExcludesHeading, true);
    assert.equal(ackState.glowVisible, true);
    assert.equal(ackState.glowCenteredOnSurface, true);

    // 3. 回执第 1 项，仍有第 2 项处理中，整板光效保持亮起且无元素级光效
    await sendRpc(mcpInput, mcpOutput, {
      id: 4,
      method: 'tools/call',
      params: { name: 'miyoo_report_changes', arguments: { batchId: 'batch-e2e-69', results: [{ id: item1.id, revision: 1 }] } },
    });
    await delay(150);
    assert.equal(await b.query(boardAuroraSel), true);
    assert.equal(await b.query('[data-agent-glow]'), false);

    // 4. 回执第 2 项，进入已完成短暂停留，整板光效关闭，随后光标自然离开
    await sendRpc(mcpInput, mcpOutput, {
      id: 5,
      method: 'tools/call',
      params: { name: 'miyoo_report_changes', arguments: { batchId: 'batch-e2e-69', results: [{ id: item2.id, revision: 1 }] } },
    });
    await waitFor(() => b.evaluate(sel => document.querySelector(sel)?.getAttribute('data-action') === 'done', cursorSel), '进入已完成态');
    await waitFor(async () => !(await b.query(boardAuroraSel)), '批次完成后整板光效关闭', 2500);
    await waitFor(async () => !(await b.query(toolbarAuroraSel)), '批次完成后右侧工具栏 Agent 光效同步关闭', 2500);
    await waitFor(async () => !(await b.query(cursorSel)), '批次完成后光标自然淡出离开', 4500);

    // 5. 手动亮起光标后关闭 MCP 会话，立即清理不残留
    await sendRpc(mcpInput, mcpOutput, {
      id: 6,
      method: 'tools/call',
      params: { name: 'miyoo_set_presence', arguments: { agentId, name: 'Claude', boardId: 'checkout-page' } },
    });
    await b.wait(cursorSel);
    await b.wait(boardAuroraSel);
    await b.wait(toolbarAuroraSel);
    mcpInput.end();
    await waitFor(async () => !(await b.query(cursorSel)), 'MCP 会话断开立即清理光标', 2500);
    await waitFor(async () => !(await b.query(boardAuroraSel)), 'MCP 会话断开立即清理整板光效', 2500);
    await waitFor(async () => !(await b.query(toolbarAuroraSel)), 'MCP 会话断开立即清理右侧工具栏光效', 2500);
    console.log('实测 Issue #132 整板光效严格锚定 .board-surface、无元素级光效与会话退出清理全流程通过');
  });
} finally {
  mcpInstance?.close();
  await new Promise(resolve => upstream.close(resolve));
  await app?.close();
  if (oldHome === undefined) delete process.env.MIYOO_HOME;
  else process.env.MIYOO_HOME = oldHome;
  await rm(temporary, { recursive: true, force: true });
}
