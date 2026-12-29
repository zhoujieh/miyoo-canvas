import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { IGNORED_SYSTEM_FILES, walkFiles } from './fs-utils.mjs';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
export const SMOKE_BUDGET_MS = 3000;
export const FLAT_CANVAS_DIST_FILE_RE = /^[\w.-]+\.(?:html|js|css|svg|png|woff2?|ttf)$/;
// Wave 5A 首屏入口体积预算硬上限（基线 4,256.7 KB → 拆包实测 179.9 KB，留 170 KB 缓冲且严格 <= 2,150 KB）
export const WORKSPACE_ENTRY_MAX_BYTES = 350 * 1024;

// Astryx / StyleX runtime-generated internal CSS custom property prefixes
const INTERNAL_FRAMEWORK_VAR_RE = /^--(?:_|x-)/;
const CSS_VAR_CONSUMED_NO_FALLBACK_RE = /var\(\s*(--[a-zA-Z0-9_-]+)\s*\)/g;
const CSS_VAR_DEFINED_RE = /(--[a-zA-Z0-9_-]+)\s*:/g;
const JS_CSS_VAR_LITERAL_RE = /['"](--[a-zA-Z0-9_-]+)['"]/g;

function collectCssDefinitions(text, targetSet) {
  for (const m of text.matchAll(CSS_VAR_DEFINED_RE)) {
    targetSet.add(m[1]);
  }
}

/**
 * Static CSS token closure check on built `packages/canvas/dist/workspace.css`.
 * Verifies every `var(--*)` without fallback is defined in workspace.css,
 * tokens.css, @zhoujieh/miyoo-design themes, @astryxdesign theme CSS, or
 * dynamically bound in workspace.js.
 */
export function checkCssTokenClosure(rootDir = defaultRoot) {
  const errors = [];
  const distCssPath = path.join(rootDir, 'packages/canvas/dist/workspace.css');
  if (!existsSync(distCssPath)) {
    return ['缺少构建产物 packages/canvas/dist/workspace.css，请先运行 npm run build'];
  }

  const distCss = readFileSync(distCssPath, 'utf8');
  const consumed = new Set();
  for (const m of distCss.matchAll(CSS_VAR_CONSUMED_NO_FALLBACK_RE)) {
    const name = m[1];
    if (!INTERNAL_FRAMEWORK_VAR_RE.test(name)) {
      consumed.add(name);
    }
  }

  const defined = new Set();
  collectCssDefinitions(distCss, defined);

  const tokensCssPath = path.join(rootDir, 'packages/canvas/src/tokens.css');
  if (existsSync(tokensCssPath)) {
    collectCssDefinitions(readFileSync(tokensCssPath, 'utf8'), defined);
  }

  const cssDirs = [
    path.join(rootDir, 'node_modules/@zhoujieh/miyoo-design/themes'),
    path.join(rootDir, 'node_modules/@astryxdesign/core'),
    path.join(rootDir, 'node_modules/@astryxdesign/theme-neutral'),
  ];
  for (const dir of cssDirs) {
    if (!existsSync(dir)) continue;
    for (const rel of walkFiles(dir, { skipDirs: new Set(['node_modules']) })) {
      if (rel.endsWith('.css')) {
        collectCssDefinitions(readFileSync(path.join(dir, rel), 'utf8'), defined);
      }
    }
  }

  const distDir = path.join(rootDir, 'packages/canvas/dist');
  if (existsSync(distDir)) {
    for (const entry of readdirSync(distDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
      const distJs = readFileSync(path.join(distDir, entry.name), 'utf8');
      for (const m of distJs.matchAll(JS_CSS_VAR_LITERAL_RE)) {
        defined.add(m[1]);
      }
    }
  }

  const missing = [...consumed].filter(name => !defined.has(name)).sort();
  for (const name of missing) {
    errors.push(`[CSS Token 闭合] packages/canvas/dist/workspace.css 消费了未定义变量：${name}`);
  }
  return errors;
}

/**
 * Verify packages/canvas/dist/ flat file contract, single workspace.css invariant,
 * and workspace.js initial entry bundle size budget.
 */
export function checkCanvasDistArtifacts(rootDir = defaultRoot, { maxEntryBytes = WORKSPACE_ENTRY_MAX_BYTES } = {}) {
  const errors = [];
  const distDir = path.join(rootDir, 'packages/canvas/dist');
  if (!existsSync(distDir)) {
    return ['缺少构建产物目录 packages/canvas/dist，请先运行 npm run build'];
  }

  for (const entry of readdirSync(distDir, { withFileTypes: true })) {
    if (IGNORED_SYSTEM_FILES.has(entry.name)) continue;
    if (entry.isDirectory()) {
      errors.push(`[canvas dist 扁平结构] 禁止出现子目录：packages/canvas/dist/${entry.name}`);
      continue;
    }
    if (!FLAT_CANVAS_DIST_FILE_RE.test(entry.name)) {
      errors.push(`[canvas dist 文件名门禁] 文件名不符合扁平安全正则：packages/canvas/dist/${entry.name}`);
    }
    if (entry.name.endsWith('.css') && entry.name !== 'workspace.css') {
      errors.push(`[canvas dist 单一 CSS 门禁] 禁止生成除 workspace.css 外的孤立 CSS 分块：packages/canvas/dist/${entry.name}`);
    }
  }

  const entryJsPath = path.join(distDir, 'workspace.js');
  if (!existsSync(entryJsPath)) {
    errors.push('缺少构建产物 packages/canvas/dist/workspace.js，请先运行 npm run build');
  } else {
    const size = statSync(entryJsPath).size;
    if (size > maxEntryBytes) {
      const actualKb = (size / 1024).toFixed(1);
      const limitKb = (maxEntryBytes / 1024).toFixed(1);
      errors.push(`[canvas 首屏体积预算] packages/canvas/dist/workspace.js 体积 ${actualKb} KB 超出上限 ${limitKb} KB`);
    }
  }
  return errors;
}

function terminateChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
      resolve();
    }, 800);
    timer.unref();
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function smokeServerDist(rootDir, miyooHome, timeoutMs) {
  const entry = path.join(rootDir, 'packages/server/dist/server.mjs');
  if (!existsSync(entry)) {
    throw new Error('缺少构建产物 packages/server/dist/server.mjs，请先运行 npm run build');
  }

  const child = spawn(process.execPath, [entry, '--port', '0'], {
    cwd: rootDir,
    env: {
      ...process.env,
      MIYOO_HOME: miyooHome,
      MIYOO_PORT: '',
      MIYOO_PUBLIC_PORT: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr += chunk.toString('utf8');
  });

  try {
    const origin = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`server 冷启动超时（>${timeoutMs}ms）：${stderr}`)), timeoutMs);
      timer.unref();
      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', line => {
        const match = /(http:\/\/(?:127\.0\.0\.1|localhost|miyoo\.localhost):\d+)/.exec(line);
        if (match) {
          clearTimeout(timer);
          rl.close();
          resolve(match[1]);
        }
      });
      child.once('exit', code => {
        clearTimeout(timer);
        rl.close();
        reject(new Error(`server 提前退出（code=${code}）：${stderr}`));
      });
    });

    const url = new URL(origin);
    if (url.port === '47631' || url.port === '47632') {
      throw new Error(`冒烟测试严禁占用常驻端口：${url.port}`);
    }

    const loopbackOrigin = `http://127.0.0.1:${url.port}`;
    const { statusCode, body } = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: Number(url.port),
          path: '/api/status',
          method: 'GET',
          headers: { host: url.host },
          timeout: timeoutMs,
        },
        res => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', chunk => {
            text += chunk;
          });
          res.on('end', () => {
            try {
              resolve({ statusCode: res.statusCode, body: JSON.parse(text) });
            } catch (error) {
              reject(new Error(`server /api/status 返回非 JSON（status=${res.statusCode}）：${text}`));
            }
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error(`server /api/status 超时（>${timeoutMs}ms）`)));
      req.on('error', reject);
      req.end();
    });
    if (statusCode !== 200) {
      throw new Error(`server /api/status 返回非 200：${statusCode}`);
    }
    if (!body?.ok) {
      throw new Error(`server /api/status 载荷异常：${JSON.stringify(body)}`);
    }
    return { origin: loopbackOrigin, version: body.version ?? null };
  } finally {
    await terminateChild(child);
  }
}

async function smokeMcpDist(rootDir, miyooHome, timeoutMs) {
  const entry = path.join(rootDir, 'packages/mcp/dist/mcp-stdio.mjs');
  if (!existsSync(entry)) {
    throw new Error('缺少构建产物 packages/mcp/dist/mcp-stdio.mjs，请先运行 npm run build');
  }

  const child = spawn(process.execPath, [entry], {
    cwd: rootDir,
    env: {
      ...process.env,
      MIYOO_HOME: miyooHome,
      MIYOO_PORT: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr += chunk.toString('utf8');
  });

  try {
    const responses = new Map();
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`mcp-stdio 冒烟超时（>${timeoutMs}ms）：${stderr}`)), timeoutMs);
      timer.unref();
      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', line => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (msg?.id === 1 || msg?.id === 2) {
          responses.set(msg.id, msg);
          if (responses.has(1) && responses.has(2)) {
            clearTimeout(timer);
            rl.close();
            resolve();
          }
        }
      });
      child.once('exit', code => {
        if (responses.has(1) && responses.has(2)) return;
        clearTimeout(timer);
        rl.close();
        reject(new Error(`mcp-stdio 提前退出（code=${code}）：${stderr}`));
      });
    });

    const initReq = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'miyoo-dist-smoke', version: '0.0.0' },
      },
    };
    const listReq = {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    };
    child.stdin.write(`${JSON.stringify(initReq)}\n${JSON.stringify(listReq)}\n`);
    await done;

    const initRes = responses.get(1);
    const listRes = responses.get(2);
    if (initRes?.result?.serverInfo?.name !== 'miyoo-canvas') {
      throw new Error(`mcp initialize 响应异常：${JSON.stringify(initRes)}`);
    }
    const tools = listRes?.result?.tools;
    if (!Array.isArray(tools) || tools.length === 0) {
      throw new Error(`mcp tools/list 响应异常：${JSON.stringify(listRes)}`);
    }
    return { serverName: initRes.result.serverInfo.name, toolCount: tools.length };
  } finally {
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    await terminateChild(child);
  }
}

/**
 * Run full dist contract smoke (<3s budget):
 * 1) CSS token closure on packages/canvas/dist/workspace.css
 * 2) Parallel cold-start smoke of packages/server/dist/server.mjs & packages/mcp/dist/mcp-stdio.mjs
 */
export async function runDistSmoke(rootDir = defaultRoot, { timeoutMs = 2800 } = {}) {
  const startedAt = performance.now();
  const errors = [
    ...checkCssTokenClosure(rootDir),
    ...checkCanvasDistArtifacts(rootDir),
  ];

  let serverInfo = null;
  let mcpInfo = null;
  if (errors.length === 0) {
    const tmpHome = await mkdtemp(path.join(tmpdir(), 'miyoo-dist-smoke-'));
    try {
      const [srv, mcp] = await Promise.all([
        smokeServerDist(rootDir, tmpHome, timeoutMs),
        smokeMcpDist(rootDir, tmpHome, timeoutMs),
      ]);
      serverInfo = srv;
      mcpInfo = mcp;
    } catch (error) {
      errors.push(`[dist 进程冒烟] ${error.message}`);
    } finally {
      await rm(tmpHome, { recursive: true, force: true });
    }
  }

  const elapsedMs = Math.round(performance.now() - startedAt);
  return { errors, elapsedMs, serverInfo, mcpInfo };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const rootArg = process.argv.slice(2).find(a => !a.startsWith('--'));
  const result = await runDistSmoke(rootArg || defaultRoot);
  if (result.errors.length > 0) {
    console.error(result.errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log(
      `实测 dist 产物契约冒烟通过（耗时 ${result.elapsedMs}ms，CSS Token 闭合，server /api/status 200，MCP tools=${result.mcpInfo.toolCount}）`,
    );
  }
}
