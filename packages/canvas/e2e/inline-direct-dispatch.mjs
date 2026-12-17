import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { expectedOrcaAgentId } from '../../server/src/agents.mjs';
import { projectIdFor } from '../../server/src/project-location.mjs';
import { waitFor, withBrowser } from './cdp.mjs';

const packaged = process.argv.includes('--packaged');
const { start } = packaged ? await import('../../server/dist/server.mjs') : await import('../../server/src/server.mjs');
const mcpEntry = fileURLToPath(new URL(packaged ? '../../mcp/dist/mcp-stdio.mjs' : '../../mcp/src/server.mjs', import.meta.url));

const plane = '.canvas-plane';
const board = id => `[data-board="${id}"]`;
const iframe = id => `${board(id)} iframe`;
const triggerPill = '[data-testid="change-sheet-trigger"]';
const agentTrigger = '[data-testid="agent-toolbar-trigger"]';
const sheetPopover = '#unified-change-sheet-popover';
const inlineComposer = '[data-testid="inline-comment-composer"]';
const inlineBubble = '[data-testid="inline-comment-bubble"]';
const directCommentBtn = '[data-testid="comment-direct-dispatch"]';
const directStyleBtn = '[data-testid="inspector-direct-dispatch"]';
const pinSelector = '[data-testid="inline-screen-pin"]';
const metaKey = 4;

function spawnMcpClient({ project, server, profile, agentId, sessionId, clientName = 'claude-code' }) {
  const env = { ...process.env };
  delete env.ORCA_AGENT_SESSION_ID;
  delete env.ORCA_SESSION_ID;
  delete env.MIYOO_ORCA_SESSION_ID;
  delete env.MIYOO_AGENT_ID;
  delete env.MIYOO_PROFILE;

  const args = [
    mcpEntry,
    '--project', project,
    '--server', server,
    '--profile', profile,
    '--session-id', sessionId,
  ];
  if (agentId) args.push('--agent-id', agentId);
  const child = spawn(
    process.execPath,
    args,
    { env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const exited = once(child, 'exit');
  const pending = new Map();
  let serial = 0;
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('exit', code => {
    for (const { reject } of pending.values()) {
      reject(new Error(`MCP 进程退出 code=${code}: ${stderr}`));
    }
    pending.clear();
  });
  createInterface({ input: child.stdout }).on('line', line => {
    const packet = JSON.parse(line);
    const handler = pending.get(packet.id);
    if (!handler) return;
    pending.delete(packet.id);
    handler.resolve(packet);
  });

  async function rpc(method, params) {
    const id = ++serial;
    const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return result;
  }

  async function tool(name, args) {
    const { result, error } = await rpc('tools/call', { name, arguments: args });
    assert.equal(error, undefined);
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(result.isError, undefined, `MCP 工具 ${name} 不应失败: ${JSON.stringify(parsed)}`);
    return parsed;
  }

  return {
    async init() {
      await rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: clientName, version: '1.0.0' },
      });
      await rpc('notifications/initialized', {});
    },
    tool,
    async close() {
      if (child.exitCode === null) {
        child.stdin.end();
        await Promise.race([exited, delay(1500)]);
        if (child.exitCode === null) {
          child.kill('SIGTERM');
          await Promise.race([exited, delay(1000)]);
        }
      }
    },
  };
}

const upstreamShop = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/favicon.ico') return res.writeHead(204).end();
  if (url.pathname === '/cart') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>购物车</title>
      <style>body{margin:0;padding:24px;font:16px system-ui;background:#fff;color:#0f172a}
      #cart-title{font-size:20px;margin:0 0 16px}
      #buy-btn{display:inline-flex;align-items:center;justify-content:center;padding:10px 18px;border:0;background:#111827;color:#fff;font-size:16px;border-radius:4px;cursor:pointer}</style>
      <main>
        <h1 id="cart-title">我的购物车</h1>
        <p>共 2 件商品 · 合计 ¥198.00</p>
        <button id="buy-btn" type="button">去结算</button>
      </main></html>`);
  }
  if (url.pathname === '/checkout') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>结算页</title>
      <style>body{margin:0;padding:24px;font:16px system-ui;background:#fff;color:#0f172a}</style>
      <main><h1>确认订单</h1><button id="pay-btn" type="button">立即支付</button></main></html>`);
  }
  if (url.pathname === '/settings') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>设置页</title>
      <style>body{margin:0;padding:24px;font:16px system-ui;background:#fff;color:#0f172a}</style>
      <main><h1>偏好设置</h1><p>尚未关联任何 Agent 会话的新场景</p></main></html>`);
  }
  res.writeHead(404).end('not found');
});

const tempRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-e2e-direct-')));
const projectDir = path.join(tempRoot, 'project');
const canvasDir = path.join(projectDir, 'canvas');
const miyooHome = path.join(tempRoot, 'miyoo-home');
const projectId = projectIdFor(projectDir);
const profileDir = path.join(miyooHome, 'projects', projectId);
const chromeDir = path.join(tempRoot, 'chrome');
const oldHome = process.env.MIYOO_HOME;

const sessionClaude = 'orca_session_id:aaaaaaaa-1111-4111-8111-111111111111';
const sessionCodex = 'orca_session_id:bbbbbbbb-2222-4222-8222-222222222222';

let app;
const mcpClients = [];
try {
  await Promise.all([
    mkdir(canvasDir, { recursive: true }),
    mkdir(profileDir, { recursive: true }),
    mkdir(chromeDir, { recursive: true }),
  ]);

  upstreamShop.listen(0, '127.0.0.1');
  await once(upstreamShop, 'listening');
  const shopOrigin = `http://127.0.0.1:${upstreamShop.address().port}`;

  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    name: '就地直发与排队验证项目',
    services: [{ id: 'shop-web', origin: shopOrigin }],
  }, null, 2));

  await writeFile(path.join(canvasDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '直发排队画板',
    scenes: [
      {
        id: 'cart',
        title: '购物车',
        device: 'mobile',
        w: 390,
        h: 360,
        source: { kind: 'url', service: 'shop-web', path: '/cart' },
      },
      {
        id: 'checkout',
        title: '结算页',
        device: 'desktop',
        w: 440,
        h: 320,
        source: { kind: 'url', service: 'shop-web', path: '/checkout' },
      },
      {
        id: 'settings',
        title: '设置页',
        device: 'desktop',
        w: 440,
        h: 320,
        source: { kind: 'url', service: 'shop-web', path: '/settings' },
      },
    ],
  }, null, 2));

  process.env.MIYOO_HOME = miyooHome;

  const sendCalls = [];
  const launchCalls = [];
  let launchSeq = 0;
  const launchedSessionId = 'orca_session_id:cccccccc-3333-4333-8333-333333333333';
  let catalogEnabled = false;
  const hostAdapter = {
    name: 'orca',
    async inspectSession() {
      return { ok: true, verified: true };
    },
    async getLaunchCapability() {
      if (!catalogEnabled) {
        return { available: false, reason: 'disabled_in_step1', agents: [], defaultAgentId: null };
      }
      return {
        available: true,
        defaultAgentId: 'antigravity',
        agents: [
          { id: 'antigravity', name: 'Antigravity', isDefault: true },
          { id: 'claude', name: 'Claude', isDefault: false },
        ],
      };
    },
    async listAgentModels({ agentId }) {
      if (agentId === 'claude') {
        return {
          ok: true,
          models: [{ id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', isDefault: true, efforts: [] }],
        };
      }
      return {
        ok: true,
        models: [
          {
            id: 'gemini-4-neon',
            label: 'Gemini 4 Neon',
            isDefault: true,
            efforts: [
              { value: 'low', label: 'Low' },
              { value: 'medium', label: 'Medium' },
              { value: 'high', label: 'High' },
            ],
          },
        ],
      };
    },
    async launchSession(payload) {
      launchSeq += 1;
      launchCalls.push(payload);
      return { ok: true, sessionId: launchedSessionId, operationId: `op-launch-${launchSeq}` };
    },
    async send(payload) {
      assert.doesNotMatch(payload.text ?? '', /batchId=|payloadHash=|agentId=/, '唤醒消息文本不得包含机器字段');
      const changesDoc = JSON.parse(await readFile(path.join(canvasDir, 'changes.json'), 'utf8'));
      const activeBatch = [...(changesDoc.batches ?? [])].reverse().find(b => b.status === 'sending' || b.status === 'notified');
      assert.ok(activeBatch?.batchId, 'changes.json 应存在当前唤醒批次');
      sendCalls.push({ ...payload, wokenBatchId: activeBatch.batchId });
      return { ok: true, accepted: true, requestId: `req-direct-${sendCalls.length}` };
    },
  };

  app = await start({ project: projectDir, profile: profileDir, port: 0, hostAdapter });

  await withBrowser(chromeDir, async b => {
    await b.call('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait(`${iframe('cart')}[data-miyoo-bridge="ready"]`);
    await b.wait(`${iframe('checkout')}[data-miyoo-bridge="ready"]`);

    const frameSessions = new Map();
    const frameDom = async (boardId, fn, ...args) => {
      const route = '/cart';
      const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
      const { frameTree } = await b.call('Page.getFrameTree');
      const frame = frameTree.childFrames?.find(({ frame: f }) => {
        try { return new URL(f.url).pathname === route; } catch { return false; }
      })?.frame;
      if (frame) {
        const { executionContextId: contextId } = await b.call('Page.createIsolatedWorld', {
          frameId: frame.id, worldName: 'miyoo-direct-e2e',
        });
        const res = await b.call('Runtime.evaluate', { contextId, expression, returnByValue: true });
        return res.result.value;
      }
      const { targetInfos } = await b.call('Target.getTargets');
      const target = targetInfos.find(info => {
        if (info.type !== 'iframe' || !info.url) return false;
        try { return new URL(info.url).pathname === route; } catch { return false; }
      });
      assert.ok(target);
      if (!frameSessions.has(target.targetId)) {
        const { sessionId } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
        frameSessions.set(target.targetId, sessionId);
      }
      const res = await b.call('Runtime.evaluate', { expression, returnByValue: true }, frameSessions.get(target.targetId));
      return res.result.value;
    };

    const childPoint = (boardId, selector) => waitFor(async () => {
      const [x, y, w, h] = await frameDom(boardId, sel => {
        const el = document.querySelector(sel);
        if (!el) return [0, 0, 0, 0];
        const r = el.getBoundingClientRect();
        return [r.x + r.width / 2, r.y + r.height / 2, innerWidth, innerHeight];
      }, selector);
      if (!w || !h) return null;
      return b.evaluate((frameSel, px, py, pw, ph) => {
        const fr = document.querySelector(frameSel)?.getBoundingClientRect();
        return fr ? [fr.left + (px * fr.width) / pw, fr.top + (py * fr.height) / ph] : null;
      }, iframe(boardId), x, y, w, h);
    }, `获取 ${selector} 坐标`);

    const clickChildInFrame = async (boardId, selector) => {
      const coords = await childPoint(boardId, selector);
      await b.mouse('mouseMoved', coords[0], coords[1], 'none');
      await delay(60);
      await b.clickAt(...coords);
    };

    const getBoardPoint = (rx, ry, boardId = 'cart') => b.evaluate((sel, px, py) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return [r.left + r.width * px, r.top + r.height * py];
    }, iframe(boardId), rx, ry);

    const readSheet = () => b.evaluate(async () => (await fetch(location.pathname.replace(/\/$/, '') + '/api/changes')).json());

    const verifyZeroOverflow = async (selectors = []) => {
      const report = await b.evaluate(sels => {
        const vw = window.innerWidth;
        const pageOverflowX = document.documentElement.scrollWidth > vw + 1;
        const items = sels.map(sel => {
          const el = document.querySelector(sel);
          if (!el) return { sel, missing: true };
          const r = el.getBoundingClientRect();
          const clippedButtons = [...el.querySelectorAll('button')].filter(btn => {
            if (!btn.getClientRects().length) return false;
            const br = btn.getBoundingClientRect();
            return br.left < r.left - 1 || br.right > r.right + 1;
          }).map(btn => btn.getAttribute('aria-label') || btn.textContent.trim());
          return {
            sel,
            missing: false,
            inViewport: r.width > 0 && r.height > 0 && r.left >= -1 && r.right <= vw + 1,
            clippedButtons,
          };
        });
        return { pageOverflowX, items };
      }, selectors);
      assert.equal(report.pageOverflowX, false, '页面不得出现横向溢出');
      for (const item of report.items) {
        assert.equal(item.missing, false, `缺少控件: ${item.sel}`);
        assert.equal(item.inViewport, true, `控件应完整位于视口内: ${item.sel}`);
        assert.deepEqual(item.clippedButtons, [], `控件内按钮不得被裁切: ${item.sel}`);
      }
    };

    const editStyleNumericInput = async (sectionLabel, inputLabel, nextVal) => {
      const sectionHeader = `.canvas-inspector-section[aria-label="${sectionLabel}"] .ui-section-header`;
      await b.wait(sectionHeader);
      if (await b.query(`${sectionHeader}[aria-expanded="false"]`)) {
        await b.click(sectionHeader);
      }
      const inputSel = await waitFor(() => b.evaluate(lbl => {
        const input = [...document.querySelectorAll('#canvas-inspector input, dialog.workspace-review-drawer[open] input')].find(el =>
          el.getClientRects().length
          && !el.closest('[inert]')
          && [...(el.labels ?? [])].some(l => l.textContent.trim() === lbl));
        return input?.id ? `#${CSS.escape(input.id)}` : null;
      }, inputLabel), `找到 ${inputLabel} 输入框`);
      await b.click(inputSel);
      await b.fill(inputSel, String(nextVal));
      await b.key('Enter');
    };

    const stable = async () => {
      await b.wait(plane + ':not([data-camera-moving])');
      await b.evaluate(async () => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        await Promise.allSettled(document.getAnimations().filter(animation =>
          animation.effect?.getComputedTiming().iterations !== Infinity).map(animation => animation.finished));
        await new Promise(requestAnimationFrame);
      });
    };

    await b.click('button[aria-label="显示全部"]');
    await stable();

    // 1. 未连接任何 Agent 时点击「交给 Agent」：给出轻提示，保留在独立修改单待发送（原本隐藏的修改单入口随未发送条目出现）
    assert.equal(await b.query(triggerPill), false, '无待发送/失败条目时独立修改单入口默认隐藏');
    await b.key('c');
    await b.wait(`${plane}[data-mode="comment"]`);
    const pt1 = await getBoardPoint(0.32, 0.25);
    await b.clickAt(...pt1);
    await b.wait(inlineComposer);
    await stable();
    await verifyZeroOverflow([inlineComposer, directCommentBtn]);
    assert.equal(await b.query(`${directCommentBtn} .agent-brand-svg`), false, '未连接 Agent 时入口按钮回退通用图标');
    await b.insert('未连接 Agent 时保留待发送');
    await stable();
    await b.click(directCommentBtn);
    await b.wait(inlineBubble);
    await waitFor(async () => (await b.text('[data-testid="workspace-toast"]'))?.includes('已存到修改单，暂未连接 Agent'),
      '无可用连接时在底部居中轻 Toast 显示提示');
    await b.wait(`${triggerPill} .change-sheet-trigger-count`);
    assert.equal((await b.text(`${triggerPill} .change-sheet-trigger-count`))?.trim(), '1', '存在未发送评论后独立修改单入口显现且计数为 1');
    await b.wait('[data-testid="workspace-toast-action"]');
    await b.click('[data-testid="workspace-toast-action"]');
    await b.wait(sheetPopover);
    assert.equal(await b.query(`${sheetPopover} [data-testid="agent-connect-guide"]`), false, '#133 修改单不再保留复制连接提示词引导');
    await b.click(triggerPill);
    await waitFor(async () => !(await b.query(sheetPopover)), '收起修改单');
    assert.equal(sendCalls.length, 0);
    assert.equal((await readSheet()).summary.unifiedCounts.pending, 1);
    await b.key('Escape');

    // 2. 启动 1 个 Claude MCP 会话（自动唯一匹配）+ Enter 直发新评论 -> 排队态且图钉保持纯头像无状态角标
    const claudeAgentId = expectedOrcaAgentId(sessionClaude);
    const claudeClient = spawnMcpClient({
      project: projectDir,
      server: app.origin,
      profile: profileDir,
      sessionId: sessionClaude,
      clientName: 'claude-code',
    });
    mcpClients.push(claudeClient);
    await claudeClient.init();
    await waitFor(() => b.query(`${agentTrigger} [data-agent-avatar="${claudeAgentId}"]`), '右侧工具栏顶部纯 Agent 入口出现已连接 Claude 图标');

    const pt2 = await getBoardPoint(0.65, 0.35);
    await b.clickAt(...pt2);
    await b.wait(inlineComposer + ' textarea');
    await waitFor(() => b.query(`${directCommentBtn}[data-target-agent-brand="claude"] .agent-brand-svg`),
      '已知接单 Agent 时评论直发按钮直接展示 Claude 图标');
    await b.insert('快捷键直接交给 Agent');
    await stable();
    await b.key('Enter');
    await waitFor(() => sendCalls.length === 1, 'Enter 立即唤醒 Agent');
    await waitFor(async () => !(await b.query(inlineBubble)), '直发成功后自动收起评论气泡');
    const batch1 = sendCalls[0].wokenBatchId;

    await waitFor(async () => {
      const sheetNow = await readSheet();
      const pinsHidden = await b.evaluate(() => document.querySelectorAll('[data-testid="inline-screen-pin"]').length === 0);
      return pinsHidden && sheetNow.data.items.some(item => item.unifiedState === 'queued');
    }, '直发进入排队态后画板标注图钉彻底隐藏');

    // 第 1 条「未连接 Agent 时保留待发送」仍留在 pending，且独立修改单仅计未发送条目（不计正常排队条目）
    let sheet = await readSheet();
    assert.equal(sheet.summary.unifiedCounts.pending, 1);
    assert.equal(sheet.summary.unifiedCounts.queued, 1);
    assert.equal((await b.text(`${triggerPill} .change-sheet-trigger-count`))?.trim(), '1', '正常直发排队条目不计入独立修改单角标');

    // 3. Agent 尚未 ack 前再直发一条评论：自动合并入 batch1，不重复唤醒
    const pt3 = await getBoardPoint(0.45, 0.72);
    await b.clickAt(...pt3);
    await b.wait(inlineComposer + ' textarea');
    await stable();
    await b.insert('接单前合并进入同批次');
    await stable();
    await b.click(directCommentBtn);
    await stable();
    await waitFor(async () => (await readSheet()).summary.unifiedCounts.queued === 2, '第二条直发进入排队态');
    await waitFor(async () => !(await b.query(inlineBubble)), '第二条直发后气泡同样收起');
    assert.equal(sendCalls.length, 1, '接单前合并不得重复唤醒同一会话');
    const gotMerged = await claudeClient.tool('miyoo_get_changes', { batchId: batch1 });
    assert.equal(gotMerged.batch.items.length, 2, 'batch1 内已合并两条直发评论');

    // 4. 在未接单前通过后端 recall API 撤回其中一条，退回待发送后独立修改单角标从 1 -> 2
    const recallTarget = gotMerged.batch.items[1].id;
    const recallStatus = await b.evaluate(async id => {
      const sheetNow = await (await fetch(location.pathname.replace(/\/$/, '') + '/api/changes')).json();
      const res = await fetch(location.pathname.replace(/\/$/, '') + '/api/changes/recall', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': '"' + sheetNow.etag + '"',
          'X-Miyoo-Page-Token': document.querySelector('meta[name="miyoo-page-token"]').content,
        },
        body: JSON.stringify({ projectId: sheetNow.projectId, itemIds: [id] }),
      });
      return res.status;
    }, recallTarget);
    assert.equal(recallStatus, 200);
    await waitFor(async () => {
      const current = await readSheet();
      const badge = (await b.text(`${triggerPill} .change-sheet-trigger-count`))?.trim();
      return current.summary.unifiedCounts.queued === 1 && current.summary.unifiedCounts.pending === 2 && badge === '2';
    }, '撤回后退回待发送且独立修改单角标同步增为 2');

    // 5. V 编辑模式改两处属性（#buy-btn 圆角 & #cart-title 字号），Agent ack 后进入处理中（图钉仍保持干净），属性编辑器只直发当前选中元素
    await claudeClient.tool('miyoo_ack_changes', { batchId: batch1 });
    await waitFor(async () => {
      const sheetNow = await readSheet();
      const pinsHidden = await b.evaluate(() => document.querySelectorAll('[data-testid="inline-screen-pin"]').length === 0);
      return pinsHidden && sheetNow.data.items.some(item => item.unifiedState === 'processing');
    }, '接单后修改单进入处理中，画板标注图钉继续保持彻底隐藏');

    await b.focus(plane);
    if (!await b.query(`${plane}[data-mode="edit"]`)) await b.click('button[aria-label="属性编辑"]');
    await b.wait(`${plane}[data-mode="edit"]`);
    await b.wait(`${iframe('cart')}[data-interactive="true"]`);
    await stable();

    await clickChildInFrame('cart', '#cart-title');
    await b.wait('#canvas-inspector [data-testid="selected-element"]');
    await editStyleNumericInput('排版', '字号', '24');
    await waitFor(async () => (await readSheet()).summary.unifiedCounts.pending === 3, '新增字号修改进左下角');

    await clickChildInFrame('cart', '#buy-btn');
    await b.wait('#canvas-inspector [data-testid="selected-element"]');
    await editStyleNumericInput('外观', '圆角', '12');
    await waitFor(async () => (await readSheet()).summary.unifiedCounts.pending === 4, '新增圆角修改进左下角');

    await b.wait(`${directStyleBtn}:not([disabled]):not([aria-disabled="true"])`);
    await waitFor(() => b.query(`${directStyleBtn}[data-target-agent-brand="claude"] .agent-brand-svg`),
      '已知接单 Agent 时属性直发按钮直接展示 Claude 图标');
    await verifyZeroOverflow(['#canvas-inspector', directStyleBtn]);
    await b.click(directStyleBtn);

    await waitFor(() => sendCalls.length === 2, '处理中连续直发发出下一批');
    assert.equal(sendCalls[1].now, false, 'Agent 正在处理 batch1 时下一批绝不传 now=true 打断');
    const batch2 = sendCalls[1].wokenBatchId;
    const got2 = await claudeClient.tool('miyoo_get_changes', { batchId: batch2 });
    assert.equal(got2.batch.items.length, 1, '属性直发只送出当前选中元素（#buy-btn 圆角）');
    assert.equal(got2.batch.items[0].selector, '#buy-btn');

    // 其他元素的未发送修改仍留在左下角修改单中
    sheet = await readSheet();
    assert.equal(sheet.summary.unifiedCounts.pending, 3);
    assert.equal(sheet.summary.unifiedCounts.queued, 1);
    assert.equal(sheet.summary.unifiedCounts.processing, 1);

    // 6. Agent 上报 batch1 完成后返回 nextBatchIds=[batch2]，图钉进入待验证，再接单并完成 batch2
    const got1Now = await claudeClient.tool('miyoo_get_changes', { batchId: batch1 });
    const report1 = await claudeClient.tool('miyoo_report_changes', {
      batchId: batch1,
      results: got1Now.batch.items.map(({ id, revision }) => ({ id, revision, summary: '第一批已完成' })),
    });
    assert.equal(report1.pendingBatchCount, 1);
    assert.deepEqual(report1.nextBatchIds, [batch2]);
    await b.focus(plane);
    await b.key('v');
    await b.wait(`${plane}[data-mode="preview"]`);
    await waitFor(async () => {
      const sheetNow = await readSheet();
      const noStatusBadge = !(await b.query('.canvas-screen-pin-status'));
      return noStatusBadge && sheetNow.data.items.some(item => item.unifiedState === 'awaiting_verify');
    }, '修改单进入待验证状态且画布图钉无状态角标');

    await claudeClient.tool('miyoo_ack_changes', { batchId: batch2 });
    await claudeClient.tool('miyoo_report_changes', {
      batchId: batch2,
      results: got2.batch.items.map(({ id, revision }) => ({ id, revision, summary: '第二批已完成' })),
    });

    // 7. 再连接第二个 Agent（Codex），在无归属的 checkout 画板上触发原生轻量悬浮面板、Esc/空白关闭保字回焦与 1440/390 布局
    const codexAgentId = expectedOrcaAgentId(sessionCodex);
    const codexClient = spawnMcpClient({
      project: projectDir,
      server: app.origin,
      profile: profileDir,
      sessionId: sessionCodex,
      clientName: 'codex-cli',
    });
    mcpClients.push(codexClient);
    await codexClient.init();
    await waitFor(() => b.evaluate(sel => document.querySelector(sel)?.getAttribute('data-agent-count') === '2', agentTrigger), '右侧工具栏 Agent 入口检测到 2 个已连接会话');

    await b.focus(plane);
    await b.key('c');
    await b.wait(`${plane}[data-mode="comment"]`);
    await stable();
    const ptCheckout = await getBoardPoint(0.25, 0.45, 'checkout');
    await b.mouse('mouseMoved', ptCheckout[0], ptCheckout[1], 'none');
    await b.clickAt(...ptCheckout);
    await b.wait(inlineComposer + ' textarea');
    await stable();
    const btnCenter = await b.evaluate(sel => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2];
    }, directCommentBtn);
    await b.mouse('mouseMoved', btnCenter[0], btnCenter[1], 'none');
    await waitFor(() => b.query('[data-testid="agent-send-picker"] [data-testid="agent-send-option"]'), '悬停发送按钮弹出 Agent 切换列表');
    const pickerGeometry = await b.evaluate(sel => {
      const btn = document.querySelector(sel).getBoundingClientRect();
      const picker = document.querySelector('[data-testid="agent-send-picker"]').getBoundingClientRect();
      return {
        btnLeft: btn.left,
        btnRight: btn.right,
        btnTop: btn.top,
        pickerLeft: picker.left,
        pickerRight: picker.right,
        pickerBottom: picker.bottom,
        pickerWidth: picker.width,
        tooltipCount: [...document.querySelectorAll('[role="tooltip"]')].filter(el => {
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.opacity !== '0';
        }).length,
      };
    }, directCommentBtn);
    assert.ok(pickerGeometry.pickerWidth >= 180 && pickerGeometry.pickerWidth <= 340, '切换列表宽度紧凑合理');
    assert.ok(pickerGeometry.pickerLeft > 40 && Math.abs(pickerGeometry.pickerRight - pickerGeometry.btnRight) <= 24, '切换列表右对齐紧贴发送按钮，未飞到视口最左侧 left:0');
    assert.ok(pickerGeometry.pickerBottom <= pickerGeometry.btnTop + 2, '切换列表位于发送按钮上方');
    assert.equal(pickerGeometry.tooltipCount, 0, '弹出切换列表时不显示打架的 Tooltip');
    await b.mouse('mouseMoved', ptCheckout[0], ptCheckout[1], 'none');
    await b.insert('多会话点选发送给 Codex');
    await stable();
    await b.key('Enter');
    await waitFor(() => b.query(`[data-testid="agent-send-picker"] [data-agent-pick="${codexAgentId}"]`), '多会话无归属时按 Enter 在评论框原地弹出 Agent 选择列表');
    assert.equal(sendCalls.length, 2, '未显式选择 Agent 时按 Enter 不得静默发给首个 Agent');
    assert.ok(await b.query(inlineComposer + ' textarea'), '弹出选择列表期间评论框保持打开，未提前关闭');

    // 按 Esc 关闭浮窗：输入文字保留且焦点回到输入框
    await b.key('Escape');
    await waitFor(async () => !(await b.query('[data-testid="agent-send-picker"] [data-testid="agent-send-option"]')), '按 Esc 关闭悬浮面板');
    const afterEsc = await b.evaluate(sel => {
      const ta = document.querySelector(sel + ' textarea');
      return { value: ta?.value ?? '', focused: document.activeElement === ta };
    }, inlineComposer);
    assert.equal(afterEsc.value, '多会话点选发送给 Codex', '按 Esc 关闭浮窗后评论文字保留不丢失');
    assert.equal(afterEsc.focused, true, '按 Esc 关闭浮窗后焦点回到评论输入框');

    // 再次按 Enter 展开后点击空白画布关闭：输入文字同样保留且焦点回到输入框
    await b.key('Enter');
    await waitFor(() => b.query(`[data-testid="agent-send-picker"] [data-agent-pick="${codexAgentId}"]`), '再次按 Enter 展开选择列表');
    await b.clickAt(24, 24);
    await waitFor(async () => !(await b.query('[data-testid="agent-send-picker"] [data-testid="agent-send-option"]')), '点击空白画布关闭悬浮面板');
    const afterOutside = await b.evaluate(sel => {
      const ta = document.querySelector(sel + ' textarea');
      return { value: ta?.value ?? '', focused: document.activeElement === ta };
    }, inlineComposer);
    assert.equal(afterOutside.value, '多会话点选发送给 Codex', '点击空白关闭浮窗后评论文字保留不丢失');
    assert.equal(afterOutside.focused, true, '点击空白关闭浮窗后焦点回到评论输入框');

    await b.key('Enter');
    await waitFor(() => b.query(`[data-testid="agent-send-picker"] [data-agent-pick="${codexAgentId}"]`), '第三次按 Enter 展开选择列表');
    await b.click(`[data-testid="agent-send-picker"] [data-agent-pick="${codexAgentId}"]`);
    await waitFor(() => sendCalls.length === 3, '点选 Codex 后立即唤醒 Codex');
    assert.equal(sendCalls[2].sessionId, sessionCodex, '第 3 批应派发给点选的 Codex 会话');
    await waitFor(async () => !(await b.query(inlineComposer)), '派发完成后关闭评论框');
    await stable();

    // 8. 验证 #133 开启本机目录后，在未关联会话的新场景（settings）按 Enter 自动展开极简深色两栏新建浮窗 + 确认拉起绑定直发
    catalogEnabled = true;
    await b.call('Page.reload');
    await b.wait(`${iframe('settings')}[data-miyoo-bridge="ready"]`);
    await waitFor(() => b.evaluate(sel => document.querySelector(sel)?.getAttribute('data-agent-count') === '2', agentTrigger), '刷新后恢复已连接会话');
    await b.click('button[aria-label="显示全部"]');
    await stable();
    await b.focus(plane);
    await b.key('c');
    await b.wait(`${plane}[data-mode="comment"]`);
    const ptNewLaunch = await getBoardPoint(0.5, 0.35, 'settings');
    await b.clickAt(...ptNewLaunch);
    await b.wait(inlineComposer + ' textarea');
    await b.insert('未关联场景按回车拉起新会话');
    await stable();
    await b.key('Enter');
    await waitFor(() => b.query('[data-testid="agent-send-picker"][data-agent-picker-view="create"] [data-testid="agent-launch-submit"]:not(:disabled)'),
      '未关联场景按 Enter 自动在发送入口旁展开极简深色两栏新建浮窗');
    assert.equal(await b.evaluate(() => document.querySelectorAll('dialog[open]').length), 0, '不得弹出屏幕居中模态 Dialog');
    assert.ok(await b.query('[data-testid="agent-send-picker"] [data-testid="agent-picker-switch-sessions"]'), '存在其他在线会话时提供轻量次级切换入口');
    await b.click('[data-testid="agent-send-picker"] [data-testid="agent-launch-submit"]');
    await waitFor(() => launchCalls.length === 1 && sendCalls.length === 4, '点确认后拉起新会话并自动派发待发评论');
    assert.equal(launchCalls[0].agent, 'antigravity');
    assert.equal(launchCalls[0].model, 'gemini-4-neon');
    await waitFor(async () => !(await b.query(inlineComposer)), '新建并发送完成后关闭评论框');
    await stable();

    // 验证 Cmd/Ctrl+Enter 在已连接 Agent 时仅保存评论、不触发直发唤醒
    const ptSaveOnly = await getBoardPoint(0.75, 0.72, 'checkout');
    await b.clickAt(...ptSaveOnly);
    await b.wait(inlineComposer + ' textarea');
    await stable();
    await b.insert('快捷键仅保存不直发');
    await stable();
    await b.key('Enter', metaKey);
    await waitFor(async () => (await readSheet()).summary.unifiedCounts.pending === 4, 'Cmd/Ctrl+Enter 保存的评论计入 pending');
    assert.equal(sendCalls.length, 4, 'Cmd/Ctrl+Enter 仅保存评论，不触发 Agent 唤醒');
    await b.key('Escape');

    await b.focus(plane);
    await b.key('v');
    await b.wait(`${plane}[data-mode="edit"]`);
    await b.key('v');
    await b.wait(`${plane}[data-mode="preview"]`);
    await b.click(triggerPill);
    await b.wait(sheetPopover);
    await verifyZeroOverflow([sheetPopover, triggerPill, agentTrigger]);

    await b.call('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
    });
    await delay(200);
    await verifyZeroOverflow([sheetPopover, triggerPill, agentTrigger]);

    console.log('实测 #71 & #133 就地直发、未关联场景回车展开轻量浮窗、Esc/空白保字回焦、按需独立修改单及 1440/390 布局全部通过');
  });
} finally {
  await Promise.allSettled(mcpClients.map(client => client.close()));
  await app?.close();
  upstreamShop.close();
  if (oldHome === undefined) delete process.env.MIYOO_HOME;
  else process.env.MIYOO_HOME = oldHome;
  await rm(tempRoot, { recursive: true, force: true });
}
