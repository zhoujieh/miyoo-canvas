import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WORKSPACE_CSS_IMPORTS } from '../packages/canvas/build.mjs';
import { loadBundledModule } from '../packages/canvas/test/helpers/esbuild-test-helper.mjs';

const canvasRequire = createRequire(path.resolve(fileURLToPath(new URL('../packages/canvas/package.json', import.meta.url))));
const React = canvasRequire('react');
const { renderToStaticMarkup } = canvasRequire('react-dom/server');

const ROOT_DIR = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const SERVER_ENTRY = path.join(ROOT_DIR, 'packages', 'server', 'src', 'server.mjs');
const FORBIDDEN_PORTS = new Set([47631, 47632]);
const POLLUTED_ENV = {
  ORCA_AGENT_SESSION_ID: 'orca_session_id:fake-self',
  ORCA_BOT_TOOLS_TOKEN: 'fake-bot-tools-token',
  ORCA_AGENT_SESSION_SPAWN_TOKEN: 'fake-spawn-token',
};

function readGitSha(short = false) {
  const args = short ? ['rev-parse', '--short', 'HEAD'] : ['rev-parse', 'HEAD'];
  return execFileSync('git', args, { cwd: ROOT_DIR, encoding: 'utf8' }).trim();
}

function runPollutedNodeProbe(probeScript) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      ['--input-type=module', '-e', probeScript],
      {
        cwd: ROOT_DIR,
        env: { ...process.env, ...POLLUTED_ENV },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let out = '';
    let err = '';
    proc.stdout?.on('data', chunk => { out += String(chunk); });
    proc.stderr?.on('data', chunk => { err += String(chunk); });
    proc.once('error', reject);
    proc.once('exit', code => {
      if (code !== 0) {
        reject(new Error(`探针子进程退出码 ${code}：${err.trim().slice(-300)}`));
        return;
      }
      const lastLine = out.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? '';
      resolve(JSON.parse(lastLine));
    });
  });
}

async function runServerBootCheck() {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'miyoo-verify-rt-'));
  const miyooHome = path.join(tempRoot, 'home');
  const projectDir = path.join(tempRoot, 'proj');
  await mkdir(miyooHome, { recursive: true });
  await mkdir(projectDir, { recursive: true });

  let child = null;
  let outputTail = '';
  try {
    child = spawn(
      process.execPath,
      [SERVER_ENTRY, '--project', projectDir, '--port', '0'],
      {
        cwd: ROOT_DIR,
        env: {
          ...process.env,
          ...POLLUTED_ENV,
          MIYOO_HOME: miyooHome,
          MIYOO_IDLE_MS: '60000',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const { origin, hostHeader } = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`临时 miyoo-server 启动超时（输出尾部：${outputTail.slice(-300)}）`));
      }, 15_000);
      const onChunk = chunk => {
        const text = String(chunk);
        outputTail = (outputTail + text).slice(-2000);
        const match = outputTail.match(/http:\/\/(127\.0\.0\.1|miyoo\.localhost|localhost):(\d+)/);
        if (match) {
          const host = match[1];
          const port = Number(match[2]);
          if (FORBIDDEN_PORTS.has(port)) {
            clearTimeout(timer);
            reject(new Error(`检测到禁止端口 ${port}`));
            return;
          }
          clearTimeout(timer);
          resolve({ origin: `http://127.0.0.1:${port}`, hostHeader: `${host}:${port}` });
        }
      };
      child.stdout?.on('data', onChunk);
      child.stderr?.on('data', onChunk);
      child.once('error', err => {
        clearTimeout(timer);
        reject(err);
      });
      child.once('exit', code => {
        clearTimeout(timer);
        reject(new Error(`临时 miyoo-server 提前退出 code=${code}（输出尾部：${outputTail.slice(-300)}）`));
      });
    });

    const statusUrl = `http://${hostHeader}/api/status`;
    const res = await fetch(statusUrl, { signal: AbortSignal.timeout(5000) });
    if (res.status !== 200) {
      throw new Error(`/api/status 返回非 200 状态：${res.status} (${statusUrl})`);
    }
    const body = await res.json();
    return {
      name: 'server-boot-polluted-env',
      ok: true,
      detail: `临时服务 ${statusUrl} /api/status=200 ok=${String(body?.ok ?? true)} (origin=${origin})`,
    };
  } finally {
    if (child && child.exitCode === null && !child.killed) {
      child.kill('SIGTERM');
      await new Promise(resolve => {
        const killer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          resolve();
        }, 2000);
        child.once('exit', () => { clearTimeout(killer); resolve(); });
      });
    }
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

async function runBotHomeChatResolveCheck() {
  const probeScript = [
    "import { createOrcaHostAdapter } from './packages/server/src/domains/agents-host/host-wakeup.mjs';",
    "import { createOrcaCliOps, tryParseOrcaJson } from './packages/server/src/domains/agents-host/orca-workspace.mjs';",
    'const adapter = createOrcaHostAdapter();',
    'const cli = createOrcaCliOps();',
    'const listed = await adapter.listBots({ force: true });',
    "if (!listed?.ok || !Array.isArray(listed.bots) || listed.bots.length === 0) { console.log(JSON.stringify({ ok: false, step: 'listBots', listed })); process.exit(0); }",
    'const target = listed.bots.find(b => b.status === "available") ?? listed.bots[0];',
    "const selector = String(target.targetAddress || target.id).replace(/^bot:/, '').trim();",
    "const { stdout } = await cli.runExec(['bot', 'chats', '--bot', selector, '--json'], { timeout: 8000 });",
    'const parsed = tryParseOrcaJson(stdout);',
    'const chats = Array.isArray(parsed?.result?.chats) ? parsed.result.chats : [];',
    "const chosen = chats.find(c => c?.home === true && c?.homeOf === 'owner') ?? chats.find(c => c?.home === true) ?? chats.find(c => !c?.closed) ?? chats[0] ?? null;",
    "if (!chosen?.id) { console.log(JSON.stringify({ ok: false, step: 'botChats', selector, count: chats.length })); process.exit(0); }",
    "const sessionId = chosen.id.startsWith('orca_session_id:') ? chosen.id : 'orca_session_id:' + chosen.id;",
    'const inspected = await adapter.inspectSession({ sessionId });',
    'console.log(JSON.stringify({ ok: inspected?.ok === true, selector, sessionId, inspectedOk: inspected?.ok, reason: inspected?.reason ?? null }));',
  ].join('\n');
  const parsed = await runPollutedNodeProbe(probeScript);
  if (!parsed?.ok) {
    throw new Error(`真实 Bot Home Chat 解析/预检失败：${JSON.stringify(parsed)}`);
  }
  return {
    name: 'bot-home-chat-resolve-polluted-env',
    ok: true,
    detail: `bot=${parsed.selector} sessionId=${parsed.sessionId} inspectSession.ok=true`,
  };
}

async function runBotSendProbeCheck() {
  const probeScript = [
    "import { createOrcaHostAdapter } from './packages/server/src/domains/agents-host/host-wakeup.mjs';",
    "import { buildSanitizedOrcaEnv, STRIPPED_ORCA_PARENT_ENV_KEYS } from './packages/server/src/domains/agents-host/orca-workspace.mjs';",
    'const cleanEnv = buildSanitizedOrcaEnv(process.env);',
    'const leaked = STRIPPED_ORCA_PARENT_ENV_KEYS.filter(k => k in cleanEnv);',
    "const res = await createOrcaHostAdapter().sendToBot({ targetAddress: 'bot:__nonexistent_probe__', subject: 'probe', text: 'probe' });",
    'console.log(JSON.stringify({ leaked, res }));',
  ].join('\n');
  const { leaked, res } = await runPollutedNodeProbe(probeScript);
  if (Array.isArray(leaked) && leaked.length > 0) {
    throw new Error(`环境变量未剥离干净：${leaked.join(', ')}`);
  }
  const msg = typeof res?.message === 'string' ? res.message.trim() : '';
  const ok = res?.ok === false
    && res?.definiteNotSent === true
    && res?.unconfirmed === false
    && res?.reason !== '1'
    && res?.reason !== 'no_active_sender_terminal'
    && msg.length > 0
    && msg !== '1';
  if (!ok) {
    throw new Error(`探针断言失败：${JSON.stringify(res)}`);
  }
  return {
    name: 'bot-send-probe-polluted-env',
    ok: true,
    detail: `reason=${res.reason} definiteNotSent=true unconfirmed=false message=${msg}`,
  };
}

async function runAgentSendCleanEnvCheck() {
  const probeScript = [
    "import { createOrcaHostAdapter } from './packages/server/src/domains/agents-host/host-wakeup.mjs';",
    "const res = await createOrcaHostAdapter().send({ sessionId: 'orca_session_id:00000000-0000-0000-0000-000000000000', text: 'probe' });",
    'console.log(JSON.stringify({ res }));',
  ].join('\n');
  const { res } = await runPollutedNodeProbe(probeScript);
  const text = `${res?.reason ?? ''} ${res?.message ?? ''}`;
  const isNoSenderTerminal = /no_active_sender_terminal/i.test(text);
  const isAgentUnknown = /agent_unknown|unknown|not found|不在|不存在/i.test(text);
  if (res?.ok !== false || isNoSenderTerminal || !isAgentUnknown) {
    throw new Error(`独立环境 agent.send 通道异常：${JSON.stringify(res)}`);
  }
  return {
    name: 'agent-send-clean-env-no-sender-terminal',
    ok: true,
    detail: `reason=${res.reason} message=${res.message}`,
  };
}

async function runFrontendOutcomeCheck() {
  const { resolveSubmitOutcome } = await loadBundledModule('src/agents/companion-inline-error.jsx');
  const cases = [
    { label: 'unconfirmed-deliveryState', input: { deliveryState: 'notified_unconfirmed', message: '发送超时未确认', reason: 'timeout' } },
    { label: 'unconfirmed-flag', input: { unconfirmed: true, message: '未收到回执' } },
    { label: 'failed-not-sent', input: { ok: false, deliveryState: 'failed_not_sent', message: '目标不存在' } },
    { label: 'batch-delivery-failed', input: { batch: { status: 'delivery_failed', errorMessage: '投递失败' } } },
  ];
  for (const item of cases) {
    const out = resolveSubmitOutcome(item.input);
    if (out.ok !== false || !out.message) {
      throw new Error(`前端状态判定异常 (${item.label})：${JSON.stringify(out)}`);
    }
  }
  return {
    name: 'frontend-outcome-rejects-unconfirmed-and-failed',
    ok: true,
    detail: `${cases.length} 类非成功态均判定 ok=false 并透出可读错误`,
  };
}

async function runChangeSheetBoundaryCheck() {
  const sheetCss = await readFile(path.join(ROOT_DIR, 'packages', 'canvas', 'src', 'inspector', 'unified-change-sheet.css'), 'utf8');
  const workspaceCss = await readFile(path.join(ROOT_DIR, 'packages', 'canvas', 'src', 'workspace-panels.css'), 'utf8');
  const layerBlock = sheetCss.match(/\.change-sheet-popover-layer\s*\{([^}]*)\}/)?.[1] ?? '';
  const basePopoverBlock = sheetCss.match(/\.change-sheet-popover\s*\{([^}]*)\}/)?.[1] ?? '';
  const floatingPopoverBlock = sheetCss.match(/\.change-sheet-popover:not\(\.change-sheet-popover--embedded\)\s*\{([^}]*)\}/)?.[1] ?? '';
  const embeddedBlock = workspaceCss.match(/\.change-sheet-popover--embedded\s*\{([^}]*)\}/)?.[1] ?? '';

  const checks = [
    ['layer-left-width', /--workspace-left-width/.test(layerBlock)],
    ['layer-toolbar-width', /--workspace-toolbar-width/.test(layerBlock)],
    ['layer-dock-width', /--workspace-dock-width/.test(layerBlock)],
    ['layer-left-offset', /left:\s*calc\(var\(--workspace-left-width/.test(layerBlock)],
    ['layer-max-inline-size', /max-inline-size/.test(layerBlock)],
    ['layer-min-inline-zero', /min-inline-size:\s*0/.test(layerBlock)],
    ['popover-left-width', /--workspace-left-width/.test(floatingPopoverBlock)],
    ['popover-inline-min-340', /inline-size:\s*min\(340px/.test(floatingPopoverBlock)],
    ['popover-max-inline-size', /max-inline-size:/.test(floatingPopoverBlock)],
    ['popover-min-inline-zero', /min-inline-size:\s*0/.test(basePopoverBlock)],
    ['popover-overflow-wrap', /overflow-wrap:\s*anywhere/.test(basePopoverBlock)],
    ['popover-base-not-fixed', !/position:\s*fixed/.test(basePopoverBlock)],
    ['narrow-excludes-embedded', /\.change-sheet-popover:not\(\.change-sheet-popover--embedded\)/.test(sheetCss)],
    ['embedded-full-width', /inline-size:\s*100%/.test(embeddedBlock) && /max-inline-size:\s*none/.test(embeddedBlock)],
    ['embedded-resets-fixed-position', /position:\s*static/.test(embeddedBlock) && /translate:\s*none/.test(embeddedBlock)],
  ];
  const failed = checks.filter(([, ok]) => !ok).map(([name]) => name);
  if (failed.length) {
    throw new Error(`修改单边界约束缺失：${failed.join(', ')}`);
  }
  return {
    name: 'change-sheet-width-and-boundary-guards',
    ok: true,
    detail: `悬浮层/卡片/内嵌态 ${checks.length} 项宽度与防溢出边界全部满足`,
  };
}

async function runSpotlightGuideBoundsCheck() {
  const { computeSpotlightBubblePosition } = await loadBundledModule('src/ui/spotlight-guide.jsx');
  const margin = 12;
  const bubbleWidth = 216;
  const bubbleHeight = 36;
  const cases = [
    { label: 'expanded-240-bottom-left', rect: { left: 16, top: 672, right: 44, bottom: 700, width: 28, height: 28, vw: 1280, vh: 720 }, expected: 'right' },
    { label: 'collapsed-52-bottom-left', rect: { left: 10, top: 672, right: 38, bottom: 700, width: 28, height: 28, vw: 1280, vh: 720 }, expected: 'right' },
    { label: 'narrow-bottom-left', rect: { left: 8, top: 520, right: 36, bottom: 548, width: 28, height: 28, vw: 240, vh: 568 }, expected: 'top' },
    { label: 'desktop-top-right', rect: { left: 1220, top: 12, right: 1260, bottom: 44, width: 40, height: 32, vw: 1280, vh: 720 }, expected: 'bottom' },
  ];
  for (const item of cases) {
    const pos = computeSpotlightBubblePosition(item.rect, {
      bubbleWidth,
      bubbleHeight,
      viewportWidth: item.rect.vw,
      viewportHeight: item.rect.vh,
      margin,
    });
    if (!pos || pos.placement !== item.expected) {
      throw new Error(`SpotlightGuide 方向异常 (${item.label})：expected=${item.expected} actual=${pos?.placement}`);
    }
    const maxW = Math.min(bubbleWidth, item.rect.vw - 2 * margin);
    if (pos.left < margin || pos.left + maxW > item.rect.vw - margin + 1 || pos.top < margin || pos.top + bubbleHeight > item.rect.vh - margin + 1) {
      throw new Error(`SpotlightGuide 越界 (${item.label})：${JSON.stringify(pos)}`);
    }
  }
  return {
    name: 'spotlight-guide-quadrant-clamping',
    ok: true,
    detail: `左栏展开/收起/窄屏/右上 ${cases.length} 种场景全部落在视口安全区内`,
  };
}

async function runOrphanAndActionRowCheck() {
  const { deriveUnifiedAvatarPins } = await loadBundledModule('src/review/unified-avatar-pin-model.mjs');
  const { ChangeItemActionRow, resolveChangeItemActionCopy } = await loadBundledModule('src/agents/companion-inline-error.jsx');
  const pins = deriveUnifiedAvatarPins({
    changeItems: [
      { id: 'orphan-no-target', kind: 'prompt', status: 'pending', text: '' },
      { id: 'orphan-empty-comment', kind: 'comment', annotationId: 'gone', sceneId: 'b-1', status: 'pending' },
      { id: 'orphan-resolved', kind: 'prompt', sceneId: 'b-1', status: 'resolved', text: '已解决' },
      { id: 'active-item', kind: 'prompt', sceneId: 'b-1', targetType: 'board', status: 'notified', text: '活跃待办' },
    ],
    annotations: [],
    boardIds: new Set(['b-1']),
  });
  if (pins.length !== 1 || pins[0]?.items?.[0]?.id !== 'active-item') {
    throw new Error(`孤儿头像钉过滤异常：${JSON.stringify(pins.map(p => p.id))}`);
  }
  const pendingHtml = renderToStaticMarkup(React.createElement(ChangeItemActionRow, {
    item: { id: 'p1', status: 'pending' },
    onVerifyItem: () => true,
    onDismissItem: () => true,
  }));
  const orphanDoneHtml = renderToStaticMarkup(React.createElement(ChangeItemActionRow, {
    item: { id: 'd1', status: 'done' },
    onVerifyItem: null,
    onDismissItem: () => true,
  }));
  const verifiableHtml = renderToStaticMarkup(React.createElement(ChangeItemActionRow, {
    item: { id: 'd2', status: 'done' },
    onVerifyItem: () => true,
    onDismissItem: () => true,
  }));
  if (pendingHtml.includes('请确认此改动是否验收通过？') || !pendingHtml.includes('companion-dismiss-item')) {
    throw new Error(`pending 行误显验收文案或缺少清除出口：${pendingHtml}`);
  }
  if (orphanDoneHtml.includes('请确认此改动是否验收通过？') || !orphanDoneHtml.includes('companion-dismiss-item')) {
    throw new Error(`孤立 done 行误显验收文案或缺少清除出口：${orphanDoneHtml}`);
  }
  if (!verifiableHtml.includes('请确认此改动是否验收通过？') || !verifiableHtml.includes('companion-verify-item')) {
    throw new Error(`可验收 done 行缺少确认文案或验收按钮：${verifiableHtml}`);
  }
  if (resolveChangeItemActionCopy({ status: 'done' }, { canVerify: false }) !== '此改动项已孤立，可清除') {
    throw new Error('孤立状态文案不匹配');
  }
  return {
    name: 'change-item-action-row-no-deadlock',
    ok: true,
    detail: '僵尸孤儿项已过滤，非待验/孤立行不误显验收提示且具备清除出口',
  };
}

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

async function findChromeExecutable() {
  const candidates = process.env.MIYOO_CHROME !== undefined
    ? [process.env.MIYOO_CHROME].filter(Boolean)
    : CHROME_CANDIDATES;
  for (const executable of candidates) {
    try {
      await access(executable);
      return executable;
    } catch {
      // 尝试下一路径
    }
  }
  return null;
}

async function collectRegisteredCssFingerprints() {
  const canvasDir = path.join(ROOT_DIR, 'packages', 'canvas');
  const fingerprints = [];
  for (const spec of WORKSPACE_CSS_IMPORTS) {
    if (!spec.startsWith('./src/')) continue;
    if (spec === './src/tokens.css' || spec === './src/workspace.css') continue;
    const cssPath = path.join(canvasDir, spec);
    const cssText = await readFile(cssPath, 'utf8');
    const clean = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
    // 提取该样式表中首个顶层类选择器（排除 @import/@media 块和裸标签），用于真实浏览器 CSSOM 存在性验证
    let picked = null;
    for (const [, rawSel] of clean.matchAll(/(?:^|[}\s])(\.[a-z][a-z0-9_-]{3,})(?=[\s,:{.[>~+])/gi)) {
      if (rawSel === '.workspace' || rawSel === '.canvas-plane') continue;
      picked = rawSel;
      break;
    }
    if (picked) fingerprints.push({ file: spec, classSelector: picked });
  }
  return fingerprints;
}

async function waitUntil(probe, label, timeoutMs = 3000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const val = await probe();
    if (val) return val;
    await delay(25);
  }
  throw new Error(`等待超时：${label}`);
}

async function runDistCanvasCdpSmokeCheck() {
  const chromeBin = await findChromeExecutable();
  if (!chromeBin) {
    return {
      name: 'dist-canvas-cdp-smoke',
      ok: true,
      skipped: true,
      detail: 'SKIPPED: 未检测到本机 Chrome/Chromium（可设置 MIYOO_CHROME），已明确跳过无头浏览器真产物冒烟',
    };
  }

  const tempRoot = await mkdtemp(path.join(tmpdir(), 'miyoo-dist-cdp-smoke-'));
  const miyooHome = path.join(tempRoot, 'home');
  const projectDir = path.join(tempRoot, 'smoke-proj');
  const chromeProfile = path.join(tempRoot, 'chrome-profile');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(miyooHome, { recursive: true });
  await mkdir(chromeProfile, { recursive: true });
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    project: { name: 'smoke-proj' },
    groups: [{ id: 'main', title: '主流程' }],
    scenes: [{ id: 'b-smoke', title: '冒烟页', group: 'main', source: { kind: 'placeholder' } }],
  }, null, 2), 'utf8');

  let serverChild = null;
  let chromeChild = null;
  let socket = null;
  let serverTail = '';
  let chromeTail = '';
  try {
    serverChild = spawn(
      process.execPath,
      [SERVER_ENTRY, '--project', projectDir, '--port', '0'],
      {
        cwd: ROOT_DIR,
        env: { ...process.env, MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const { hostHeader } = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`冒烟服务启动超时：${serverTail.slice(-300)}`)), 10_000);
      const onData = chunk => {
        serverTail = (serverTail + String(chunk)).slice(-2000);
        const match = serverTail.match(/http:\/\/(127\.0\.0\.1|miyoo\.localhost|localhost):(\d+)/);
        if (!match) return;
        const port = Number(match[2]);
        if (FORBIDDEN_PORTS.has(port)) {
          clearTimeout(timer);
          reject(new Error(`检测到禁止端口 ${port}`));
          return;
        }
        clearTimeout(timer);
        resolve({ hostHeader: `${match[1]}:${port}` });
      };
      serverChild.stdout?.on('data', onData);
      serverChild.stderr?.on('data', onData);
      serverChild.once('error', err => { clearTimeout(timer); reject(err); });
      serverChild.once('exit', code => { clearTimeout(timer); reject(new Error(`冒烟服务提前退出 code=${code}：${serverTail.slice(-300)}`)); });
    });

    const fingerprints = await collectRegisteredCssFingerprints();
    const smokeStart = performance.now();
    chromeChild = spawn(chromeBin, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--remote-debugging-port=0',
      `--user-data-dir=${chromeProfile}`,
      'about:blank',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    const chromeExited = once(chromeChild, 'exit');
    chromeChild.stdout?.on('data', chunk => { chromeTail = (chromeTail + String(chunk)).slice(-2000); });
    chromeChild.stderr?.on('data', chunk => { chromeTail = (chromeTail + String(chunk)).slice(-2000); });

    const cdpPort = await waitUntil(async () => {
      if (chromeChild.exitCode !== null) {
        throw new Error(`无头 Chrome 提前退出 code=${chromeChild.exitCode}：${chromeTail.slice(-300)}`);
      }
      const raw = await readFile(path.join(chromeProfile, 'DevToolsActivePort'), 'utf8').catch(() => '');
      return raw.split('\n')[0]?.trim() || '';
    }, 'Chrome CDP 端口', 6000);

    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0];
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error('未获取到 Chrome CDP 页面目标');
    }
    socket = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });

    let serial = 0;
    const pending = new Map();
    const consoleErrors = [];
    const pageErrors = [];
    socket.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(String(data));
      if (msg.method === 'Runtime.exceptionThrown') {
        pageErrors.push(msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'Runtime.exceptionThrown');
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        consoleErrors.push((msg.params.args ?? []).map(a => a.value ?? a.description ?? '').join(' '));
      }
      if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
        consoleErrors.push(msg.params.entry.text || 'Log.error');
      }
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message));
      else entry.resolve(msg.result);
    });
    const call = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP 超时：${method}`)); }, 5000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (fn, ...args) => {
      const reply = await call('Runtime.evaluate', {
        expression: `(${fn.toString()})(...${JSON.stringify(args)})`,
        returnByValue: true,
        awaitPromise: true,
      });
      if (reply.exceptionDetails) {
        throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
      }
      return reply.result?.value;
    };

    await call('Runtime.enable');
    await call('Page.enable');
    await call('Log.enable');
    await call('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.__miyooCspViolations = [];
document.addEventListener('securitypolicyviolation', event => {
  window.__miyooCspViolations.push({
    violatedDirective: event.violatedDirective || '',
    effectiveDirective: event.effectiveDirective || '',
    blockedURI: event.blockedURI || '',
  });
}, true);`,
    });

    const targetUrl = `http://${hostHeader}/smoke-proj/`;
    await call('Page.navigate', { url: targetUrl });
    await waitUntil(() => evaluate(() => Boolean(document.querySelector('.workspace') && document.querySelector('.canvas-plane'))), '构建产物画布首屏渲染', 3000);

    const report = await evaluate(cssFingerprints => {
      const rootStyle = getComputedStyle(document.documentElement);
      const workspaceEl = document.querySelector('.workspace');
      const leftShellEl = document.querySelector('.workspace-left-shell');
      const planeEl = document.querySelector('.canvas-plane');
      const wsStyle = workspaceEl ? getComputedStyle(workspaceEl) : null;
      const leftStyle = leftShellEl ? getComputedStyle(leftShellEl) : null;
      const planeRect = planeEl ? planeEl.getBoundingClientRect() : null;

      // 探针节点验证关键懒加载/浮层特性 CSS 计算样式真实生效
      const probeSpecs = [
        { cls: 'frame-draw-preview', checks: { position: 'absolute', pointerEvents: 'none' } },
        { cls: 'figma-token-card', checks: { display: 'flex', flexDirection: 'column' } },
        { cls: 'runner-overlay', checks: { position: 'absolute', zIndex: '20' } },
        { cls: 'ui-voice-pill', checks: { display: 'flex', height: '28px' } },
      ];
      const probeFailures = [];
      const host = workspaceEl || document.body;
      for (const spec of probeSpecs) {
        const el = document.createElement('div');
        el.className = spec.cls;
        host.appendChild(el);
        const cs = getComputedStyle(el);
        for (const [prop, expected] of Object.entries(spec.checks)) {
          if (cs[prop] !== expected) {
            probeFailures.push(`.${spec.cls} ${prop}=${cs[prop]} (预期 ${expected})`);
          }
        }
        el.remove();
      }

      // 扫描真实加载的 document.styleSheets CSSOM，确认每条已登记样式表均未静默剥离
      const selectorTexts = [];
      const collectRules = rules => {
        for (const rule of rules ?? []) {
          if (typeof rule.selectorText === 'string') selectorTexts.push(rule.selectorText);
          if (rule.cssRules) collectRules(rule.cssRules);
        }
      };
      for (const sheet of document.styleSheets) {
        try { collectRules(sheet.cssRules); } catch { /* 忽略不可读跨域样式表 */ }
      }
      const joinedSelectors = selectorTexts.join('\n');
      const missingRegisteredCss = [];
      for (const item of cssFingerprints) {
        if (!joinedSelectors.includes(item.classSelector)) {
          missingRegisteredCss.push(`${item.file} (${item.classSelector})`);
        }
      }

      return {
        colorsCanvas: rootStyle.getPropertyValue('--colors-canvas').trim(),
        colorsSurface: rootStyle.getPropertyValue('--colors-surface').trim(),
        wsDisplay: wsStyle?.display || '',
        wsOverflow: wsStyle?.overflow || '',
        wsBg: wsStyle?.backgroundColor || '',
        leftPosition: leftStyle?.position || '',
        planeWidth: planeRect?.width ?? 0,
        stylesheetCount: document.styleSheets.length,
        probeFailures,
        missingRegisteredCss,
        cspViolations: Array.isArray(window.__miyooCspViolations) ? window.__miyooCspViolations : [],
      };
    }, fingerprints);

    const elapsedMs = Math.round(performance.now() - smokeStart);
    await call('Browser.close').catch(() => {});
    if (!report.colorsCanvas || !report.colorsSurface) {
      throw new Error(`核心主题 Token 未生效：--colors-canvas="${report.colorsCanvas}", --colors-surface="${report.colorsSurface}"`);
    }
    if (report.wsDisplay !== 'flex' || report.wsOverflow !== 'hidden' || report.wsBg === 'rgba(0, 0, 0, 0)') {
      throw new Error(`.workspace 计算样式异常：display=${report.wsDisplay}, overflow=${report.wsOverflow}, bg=${report.wsBg}`);
    }
    if (report.leftPosition !== 'relative' || !(report.planeWidth > 0)) {
      throw new Error(`画布壳层布局异常：leftPosition=${report.leftPosition}, planeWidth=${report.planeWidth}`);
    }
    if (report.probeFailures.length > 0) {
      throw new Error(`特性样式计算值失效：${report.probeFailures.join('; ')}`);
    }
    if (report.missingRegisteredCss.length > 0) {
      throw new Error(`构建产物缺失已登记样式表：${report.missingRegisteredCss.join(', ')}`);
    }
    if (pageErrors.length > 0) {
      throw new Error(`浏览器运行时未捕获异常：${pageErrors.join(' | ')}`);
    }
    if (consoleErrors.length > 0) {
      throw new Error(`检测到 console.error：${consoleErrors.join(' | ')}`);
    }
    if (report.cspViolations.length > 0) {
      throw new Error(`检测到 securitypolicyviolation：${JSON.stringify(report.cspViolations)}`);
    }
    if (elapsedMs > 3000) {
      throw new Error(`真产物无头冒烟耗时超预算：${elapsedMs}ms > 3000ms`);
    }

    return {
      name: 'dist-canvas-cdp-smoke',
      ok: true,
      detail: `${targetUrl} 加载与计算样式通过（${fingerprints.length} 份已登记 CSS 全部生效，0 console.error，0 CSP 违规，耗时 ${elapsedMs}ms）`,
    };
  } finally {
    socket?.close();
    if (chromeChild && chromeChild.exitCode === null) {
      chromeChild.kill('SIGTERM');
      await Promise.race([once(chromeChild, 'exit').catch(() => {}), delay(1500)]);
      if (chromeChild.exitCode === null) chromeChild.kill('SIGKILL');
    }
    if (serverChild && serverChild.exitCode === null && !serverChild.killed) {
      serverChild.kill('SIGTERM');
      await Promise.race([once(serverChild, 'exit').catch(() => {}), delay(1500)]);
      if (serverChild.exitCode === null) serverChild.kill('SIGKILL');
    }
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const sha = readGitSha(false);
  const shortSha = readGitSha(true);
  const receiptPath = path.join('/tmp', `miyoo-verify-receipt-${shortSha}.json`);
  const checks = [];
  for (const runner of [
    { name: 'server-boot-polluted-env', fn: runServerBootCheck },
    { name: 'dist-canvas-cdp-smoke', fn: runDistCanvasCdpSmokeCheck },
    { name: 'bot-home-chat-resolve-polluted-env', fn: runBotHomeChatResolveCheck },
    { name: 'bot-send-probe-polluted-env', fn: runBotSendProbeCheck },
    { name: 'agent-send-clean-env-no-sender-terminal', fn: runAgentSendCleanEnvCheck },
    { name: 'frontend-outcome-rejects-unconfirmed-and-failed', fn: runFrontendOutcomeCheck },
    { name: 'change-sheet-width-and-boundary-guards', fn: runChangeSheetBoundaryCheck },
    { name: 'spotlight-guide-quadrant-clamping', fn: runSpotlightGuideBoundsCheck },
    { name: 'change-item-action-row-no-deadlock', fn: runOrphanAndActionRowCheck },
  ]) {
    try {
      checks.push(await runner.fn());
    } catch (error) {
      checks.push({
        name: runner.name,
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const passed = checks.every(c => c.ok);
  const receipt = {
    passed,
    sha,
    timestamp: new Date().toISOString(),
    checks,
  };
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  console.log(`verify:runtime ${passed ? 'PASS' : 'FAIL'} receipt=${receiptPath}`);
  for (const c of checks) {
    const badge = c.skipped ? 'SKIP' : (c.ok ? 'PASS' : 'FAIL');
    console.log(`- [${badge}] ${c.name}: ${c.detail}`);
  }
  if (!passed) process.exit(1);
}

await main();
