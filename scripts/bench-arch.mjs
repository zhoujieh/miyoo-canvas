#!/usr/bin/env node
/**
 * MiYoo Canvas 五维自动化架构压测脚本（支持任意版本 server / mcp / schema 对比）。
 * 用法：node scripts/bench-arch.mjs [--json]
 * 隔离：严格使用随机端口（port: 0）与独立临时 MIYOO_HOME，禁占 47631/47632；子进程用 process.execPath。
 */
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { SCHEMA_VERSION, validateDocument } from '@miyoo/schema';
import { projectIdFor } from '@miyoo/server/project-location';
import { routeAllEdges } from '../packages/canvas/src/flow/edge-routing.mjs';
import { saveThreadTurn } from '../packages/server/src/domains/storage/thread-store.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const SERVER_ENTRY = path.join(REPO_ROOT, 'packages', 'server', 'src', 'server.mjs');
const MCP_ENTRY = path.join(REPO_ROOT, 'packages', 'mcp', 'src', 'server.mjs');
const FORBIDDEN_PORTS = new Set([47631, 47632]);

const roundMs = value => Math.round(value * 1000) / 1000;
const padId = (num, width = 3) => String(num).padStart(width, '0');

function assertSafePort(port) {
  if (!Number.isInteger(port) || port <= 0 || FORBIDDEN_PORTS.has(port)) {
    throw new Error(`基准测试端口非法或命中常驻端口：${port}`);
  }
}

export function computeLatencyStats(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return { count: 0, totalMs: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const total = samples.reduce((sum, n) => sum + n, 0);
  const at = pct => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * pct) - 1))];
  return {
    count: samples.length,
    totalMs: roundMs(total),
    avgMs: roundMs(total / samples.length),
    p50Ms: roundMs(at(0.5)),
    p95Ms: roundMs(at(0.95)),
    maxMs: roundMs(sorted[sorted.length - 1]),
  };
}

export async function createBenchProjectFixture(baseDir, {
  boardCount = 150,
  sceneCount = 15,
  linkCount = 200,
  changeCount = 500,
  slug = 'bench-app',
} = {}) {
  const rawProjectDir = path.join(baseDir, 'project');
  const rawMiyooHome = path.join(baseDir, 'miyoo-home');
  const rawDistDir = path.join(baseDir, 'canvas-dist');
  await Promise.all([mkdir(path.join(rawProjectDir, 'canvas'), { recursive: true }), mkdir(rawMiyooHome, { recursive: true }), mkdir(rawDistDir, { recursive: true })]);
  const [projectDir, miyooHome, distDir] = await Promise.all([
    realpath(rawProjectDir), realpath(rawMiyooHome), realpath(rawDistDir),
  ]);
  const descDir = path.join(projectDir, 'canvas');
  const projectId = projectIdFor(projectDir);
  const profileDir = path.join(miyooHome, 'projects', projectId);
  await mkdir(profileDir, { recursive: true });

  const groups = Array.from({ length: sceneCount }, (_, i) => ({
    id: `scene-${padId(i, 2)}`, title: `场景 ${padId(i, 2)}`, kind: 'flow', nav: true,
  }));
  const scenes = Array.from({ length: boardCount }, (_, i) => ({
    id: `board-${padId(i, 3)}`,
    title: `画板 ${padId(i, 3)}`,
    parent: groups[sceneCount > 0 ? i % sceneCount : 0]?.id,
    device: i % 3 === 0 ? 'desktop' : 'iphone-14',
    source: { kind: 'placeholder' },
    status: 'ready',
    context: { host: 'browser', orientation: 'portrait' },
  }));
  const links = [];
  for (let i = 0; i < linkCount; i++) {
    const fromIdx = i % boardCount;
    const toIdx = (fromIdx + 1 + Math.floor(i / boardCount) * 3 + (i % 5)) % boardCount;
    if (fromIdx === toIdx) continue;
    links.push({
      id: `link-${padId(i, 3)}`, from: scenes[fromIdx].id, to: scenes[toIdx].id, kind: 'navigate',
      label: `跳转 ${padId(i, 3)}`,
      anchor: { selector: `#btn-${padId(i % 20, 2)}`, text: `按钮 ${i % 20}`, side: 'right', point: { x: 0.5, y: 0.5 } },
    });
  }
  const nodes = {};
  for (let g = 0; g < groups.length; g++) nodes[groups[g].id] = { x: 0, y: g * 1200, w: 5400, h: 1080 };
  for (let i = 0; i < scenes.length; i++) {
    const col = Math.floor(i / Math.max(1, sceneCount)) % 10;
    nodes[scenes[i].id] = {
      x: 40 + col * 520, y: 80,
      w: scenes[i].device === 'desktop' ? 420 : 390,
      h: scenes[i].device === 'desktop' ? 300 : 844,
    };
  }

  const now = '2026-12-25T00:00:00.000Z';
  const canvasDoc = { schema: SCHEMA_VERSION, title: '架构压测项目', groups, scenes, links };
  const layoutDoc = { schema: SCHEMA_VERSION, nodes, view: { x: 0, y: 0, zoom: 1 } };
  const annotationsDoc = { schema: SCHEMA_VERSION, items: [] };
  const profileDoc = { schema: SCHEMA_VERSION, id: projectId, slug, services: [] };
  const changesDoc = {
    schema: SCHEMA_VERSION,
    projectId,
    items: Array.from({ length: changeCount }, (_, i) => ({
      id: `chg-${padId(i, 3)}`, kind: 'comment', projectId,
      sceneId: scenes[i % boardCount]?.id ?? 'board-000',
      sceneTitle: scenes[i % boardCount]?.title ?? '画板 000',
      selector: `#el-${padId(i % 40, 2)}`, elementText: `控件文案 ${i}`,
      note: `压测修改单条目 ${i}：调整间距与对比度`,
      point: { x: Number(((i * 17) % 100) / 100), y: Number(((i * 29) % 100) / 100) },
      status: i % 4 === 0 ? 'done' : 'pending', revision: 1, createdAt: now, updatedAt: now,
    })),
  };

  for (const [docName, doc] of [['canvas', canvasDoc], ['layout', layoutDoc], ['annotations', annotationsDoc], ['profile', profileDoc]]) {
    const errs = validateDocument(docName, doc).filter(d => d.level === 'error');
    if (errs.length) throw new Error(`夹具 ${docName}.json 校验失败：${JSON.stringify(errs)}`);
  }

  await Promise.all([
    writeFile(path.join(descDir, 'canvas.json'), JSON.stringify(canvasDoc, null, 2) + '\n', 'utf8'),
    writeFile(path.join(descDir, 'layout.json'), JSON.stringify(layoutDoc, null, 2) + '\n', 'utf8'),
    writeFile(path.join(descDir, 'annotations.json'), JSON.stringify(annotationsDoc, null, 2) + '\n', 'utf8'),
    writeFile(path.join(descDir, 'changes.json'), JSON.stringify(changesDoc, null, 2) + '\n', 'utf8'),
    writeFile(path.join(profileDir, 'profile.json'), JSON.stringify(profileDoc, null, 2) + '\n', 'utf8'),
    writeFile(path.join(distDir, 'index.html'), '<!doctype html><html><body>bench</body></html>\n', 'utf8'),
  ]);
  return { projectDir, descDir, profileDir, miyooHome, distDir, projectId, slug };
}

async function withServer(fixture, fn) {
  const { start } = await import(pathToFileURL(SERVER_ENTRY).href);
  const app = await start({
    project: fixture.projectDir, profile: fixture.profileDir, port: 0, lock: false,
    dist: fixture.distDir, miyooHome: fixture.miyooHome,
  });
  assertSafePort(app.port);
  try { return await fn(app); }
  finally { await app.close(); }
}

function buildFsCounterWrapperSource() {
  return `
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [serverEntry, projectDir, profileDir, miyooHome, distDir] = process.argv.slice(2);
const projectAbs = path.resolve(projectDir);
const homeAbs = path.resolve(miyooHome);
const makeBucket = () => ({ count: 0, bytes: 0, byFile: {} });
let state = { project: makeBucket(), home: makeBucket(), other: makeBucket() };
const isWithin = (base, target) => {
  const rel = path.relative(base, target);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
};
const bytesOf = res => typeof res === 'string' ? Buffer.byteLength(res, 'utf8') : (res?.byteLength ?? 0);
function record(target, res) {
  if (typeof target !== 'string' && !(target instanceof URL)) return;
  const resolved = path.resolve(target instanceof URL ? fileURLToPath(target) : target);
  const bytes = bytesOf(res);
  const bucket = isWithin(projectAbs, resolved) ? state.project : (isWithin(homeAbs, resolved) ? state.home : state.other);
  bucket.count += 1; bucket.bytes += bytes;
  const key = path.basename(resolved);
  bucket.byFile[key] ??= { count: 0, bytes: 0 };
  bucket.byFile[key].count += 1; bucket.byFile[key].bytes += bytes;
}
const origPromise = fsPromises.readFile;
fsPromises.readFile = async function patchedReadFile(target, ...rest) {
  const res = await origPromise.call(this, target, ...rest); record(target, res); return res;
};
const origSync = fs.readFileSync;
fs.readFileSync = function patchedReadFileSync(target, ...rest) {
  const res = origSync.call(this, target, ...rest); record(target, res); return res;
};
syncBuiltinESMExports();

const { start } = await import(pathToFileURL(serverEntry).href);
const app = await start({ project: projectDir, profile: profileDir, port: 0, lock: false, dist: distDir, miyooHome });
process.on('message', async msg => {
  if (msg?.cmd === 'reset') { state = { project: makeBucket(), home: makeBucket(), other: makeBucket() }; process.send?.({ event: 'reset-ok' }); }
  else if (msg?.cmd === 'report') { process.send?.({ event: 'report', stats: state }); }
  else if (msg?.cmd === 'close') { await app.close().catch(() => {}); process.send?.({ event: 'closed' }); process.exit(0); }
});
process.send?.({ event: 'ready', port: app.port, origin: app.origin, slug: app.slug });
`;
}

function waitForChildEvent(child, expectedEvent, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); child.off('message', onMsg); child.off('exit', onExit); };
    const timer = setTimeout(() => { cleanup(); reject(new Error(`等待子进程事件 ${expectedEvent} 超时`)); }, timeoutMs);
    timer.unref?.();
    const onMsg = msg => { if (msg?.event === expectedEvent) { cleanup(); resolve(msg); } };
    const onExit = (code, signal) => { cleanup(); reject(new Error(`子进程提前退出：code=${code}, signal=${signal}`)); };
    child.on('message', onMsg);
    child.on('exit', onExit);
  });
}

function openSseStream(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, res => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`SSE 连接失败：HTTP ${res.statusCode}`)); return; }
      let settled = false;
      res.on('data', chunk => {
        if (!settled && chunk.toString('utf8').includes('data:')) { settled = true; resolve({ req, res }); }
      });
      res.on('error', err => { if (!settled) { settled = true; reject(err); } });
    });
    req.on('error', reject);
  });
}

export async function runM1IdleDiskReads({
  boardCount = 150, sceneCount = 15, linkCount = 200, changeCount = 500, idleMs = 3000,
} = {}) {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'miyoo-bench-m1-'));
  try {
    const fixture = await createBenchProjectFixture(tmpRoot, { boardCount, sceneCount, linkCount, changeCount });
    const wrapperFile = path.join(tmpRoot, 'fs-counter-wrapper.mjs');
    await writeFile(wrapperFile, buildFsCounterWrapperSource(), 'utf8');
    const child = spawn(
      process.execPath,
      [wrapperFile, SERVER_ENTRY, fixture.projectDir, fixture.profileDir, fixture.miyooHome, fixture.distDir],
      { env: { ...process.env, MIYOO_HOME: fixture.miyooHome }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
    );
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    try {
      const ready = await waitForChildEvent(child, 'ready');
      assertSafePort(ready.port);
      const sse = await openSseStream(`${ready.origin}/${ready.slug}/api/events`);
      try {
        await delay(250);
        const resetAck = waitForChildEvent(child, 'reset-ok');
        child.send({ cmd: 'reset' });
        await resetAck;
        await delay(idleMs);
        const reportMsg = waitForChildEvent(child, 'report');
        child.send({ cmd: 'report' });
        const { stats } = await reportMsg;
        return {
          port: ready.port, idleMs, fixture: { boardCount, sceneCount, linkCount, changeCount },
          readCount: stats.project.count + stats.home.count,
          readBytes: stats.project.bytes + stats.home.bytes,
          projectDirReads: stats.project, miyooHomeReads: stats.home,
          otherReads: { count: stats.other.count, bytes: stats.other.bytes },
        };
      } finally { sse.req.destroy(); }
    } catch (error) {
      if (stderr) error.message += ` | stderr: ${stderr.trim().slice(0, 400)}`;
      throw error;
    } finally {
      if (child.exitCode === null && !child.killed) {
        try { const closed = waitForChildEvent(child, 'closed', 5000); child.send({ cmd: 'close' }); await closed; }
        catch { child.kill('SIGKILL'); }
      }
    }
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

async function httpJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

export async function runM2HighFreqWriteLatency({
  boardCount = 150, sceneCount = 15, linkCount = 200, changeCount = 500, layoutWrites = 100, threadWrites = 100,
} = {}) {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'miyoo-bench-m2-'));
  try {
    const fixture = await createBenchProjectFixture(tmpRoot, { boardCount, sceneCount, linkCount, changeCount });
    return await withServer(fixture, async app => {
      const initial = await httpJson(`${app.origin}/${app.slug}/api/canvas`);
      let etag = initial.etags?.layout;
      if (!etag) throw new Error('未能获取初始 layout etag');

      const layoutSamples = [];
      for (let i = 0; i < layoutWrites; i++) {
        const t0 = performance.now();
        const res = await httpJson(`${app.origin}/${app.slug}/api/layout`, {
          method: 'PATCH',
          headers: { Origin: app.origin, 'X-Miyoo-Control-Token': app.controlToken, 'Content-Type': 'application/json', 'If-Match': `"${etag}"` },
          body: JSON.stringify({ nodes: { 'board-000': { x: 40 + (i % 50) * 8, y: 80 + (i % 20) * 6 } } }),
        });
        layoutSamples.push(performance.now() - t0);
        etag = res.etag;
      }

      const threadSamples = [];
      for (let i = 0; i < threadWrites; i++) {
        const t0 = performance.now();
        await saveThreadTurn({
          projectDir: fixture.projectDir, profileDir: fixture.profileDir, projectId: fixture.projectId,
          turn: {
            turnId: `bench_turn_${padId(i, 4)}`, sessionId: 'sess-bench-001', agentId: 'agent-bench',
            itemIds: [`chg-${padId(i % changeCount, 3)}`], anchorIds: [`anc-${padId(i % 20, 2)}`],
            messages: [
              { index: 0, id: `m-u-${i}`, role: 'user', kind: 'message', text: `请优化画板 ${i} 的按钮间距` },
              { index: 1, id: `m-a-${i}`, role: 'assistant', kind: 'message', text: `已完成第 ${i} 轮调整` },
            ],
            replyExcerpt: `已完成第 ${i} 轮调整`, status: 'replied',
          },
        });
        threadSamples.push(performance.now() - t0);
      }

      return {
        port: app.port,
        layoutPatch: computeLatencyStats(layoutSamples),
        threadTurnWrite: computeLatencyStats(threadSamples),
      };
    });
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

class McpStdioClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    child.stdout.on('data', chunk => {
      this.buffer += chunk.toString('utf8');
      let nl;
      while ((nl = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const entry = this.pending.get(msg.id);
        if (!entry) continue;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      }
    });
  }

  request(method, params = {}, timeoutMs = 30000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`MCP 请求超时：${method}`)); }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: res => { clearTimeout(timer); resolve(res); },
        reject: err => { clearTimeout(timer); reject(err); },
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async callTool(name, args = {}) {
    const t0 = performance.now();
    const res = await this.request('tools/call', { name, arguments: args });
    const ms = performance.now() - t0;
    const text = res?.content?.[0]?.text ?? '';
    if (res?.isError) throw new Error(`MCP 工具 ${name} 失败：${text.slice(0, 200)}`);
    return { text, bytes: Buffer.byteLength(text, 'utf8'), ms };
  }
}

async function withMcpClient(fixture, origin, fn) {
  const child = spawn(
    process.execPath,
    [MCP_ENTRY, '--project', fixture.projectDir, '--server', origin, '--profile', fixture.profileDir],
    { env: { ...process.env, MIYOO_HOME: fixture.miyooHome }, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const client = new McpStdioClient(child);
  try {
    await client.request('initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bench-gate', version: '1.0.0' },
    });
    return await fn(client);
  } finally {
    child.stdin.end();
    await Promise.race([
      new Promise(resolve => child.once('exit', resolve)),
      delay(1000).then(() => { if (child.exitCode === null) child.kill('SIGKILL'); }),
    ]);
  }
}

export async function runM3McpContextAndBatch({
  boardCount = 150, sceneCount = 15, linkCount = 200, changeCount = 500, batchBoards = 10, batchLinks = 15,
} = {}) {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'miyoo-bench-m3-'));
  try {
    const fixture = await createBenchProjectFixture(tmpRoot, { boardCount, sceneCount, linkCount, changeCount });
    return await withServer(fixture, async app => {
      const primary = await withMcpClient(fixture, app.origin, async client => {
        const listRes = await client.request('tools/list', {});
        const toolMap = new Map((listRes.tools ?? []).map(t => [t.name, t]));
        const supportsSummary = Boolean(toolMap.get('miyoo_get_state')?.inputSchema?.properties?.scope);
        const supportsBatchMutate = toolMap.has('miyoo_batch_mutate');

        const fullRes = await client.callTool('miyoo_get_state', {});
        const summaryRes = supportsSummary ? await client.callTool('miyoo_get_state', { scope: 'summary' }) : null;

        const tSeqStart = performance.now();
        let toolCalls = 0;
        for (let i = 0; i < batchBoards; i++) {
          await client.callTool('miyoo_upsert_board', {
            boardId: `bench-new-${padId(i, 2)}`, title: `新增压测页 ${i}`,
            parent: 'scene-00', device: 'iphone-14', source: { kind: 'placeholder' },
          });
          toolCalls += 1;
        }
        for (let i = 0; i < batchLinks; i++) {
          const fromIdx = i % batchBoards;
          const toIdx = (fromIdx + 1 + Math.floor(i / batchBoards)) % batchBoards;
          await client.callTool('miyoo_upsert_link', {
            linkId: `bench-lnk-${padId(i, 2)}`, from: `bench-new-${padId(fromIdx, 2)}`,
            to: `bench-new-${padId(toIdx, 2)}`, kind: 'navigate', label: `批量连线 ${i}`,
          });
          toolCalls += 1;
        }
        return {
          supportsSummary, supportsBatchMutate,
          fullBytes: fullRes.bytes, fullMs: roundMs(fullRes.ms),
          summaryBytes: summaryRes ? summaryRes.bytes : null, summaryMs: summaryRes ? roundMs(summaryRes.ms) : null,
          sequentialBatch: { boards: batchBoards, links: batchLinks, toolCalls, totalMs: roundMs(performance.now() - tSeqStart) },
        };
      });

      let batchMutate = null;
      if (primary.supportsBatchMutate) {
        const tmpBatch = await mkdtemp(path.join(os.tmpdir(), 'miyoo-bench-m3b-'));
        try {
          const batchFixture = await createBenchProjectFixture(tmpBatch, { boardCount, sceneCount, linkCount, changeCount });
          batchMutate = await withServer(batchFixture, batchApp => withMcpClient(batchFixture, batchApp.origin, async client => {
            const ops = [
              ...Array.from({ length: batchBoards }, (_, i) => ({
                tool: 'miyoo_upsert_board',
                args: { boardId: `bench-bat-${padId(i, 2)}`, title: `批量页 ${i}`, parent: 'scene-00', device: 'iphone-14', source: { kind: 'placeholder' } },
              })),
              ...Array.from({ length: batchLinks }, (_, i) => ({
                tool: 'miyoo_upsert_link',
                args: {
                  linkId: `bench-blnk-${padId(i, 2)}`, from: `bench-bat-${padId(i % batchBoards, 2)}`,
                  to: `bench-bat-${padId((i + 1 + Math.floor(i / batchBoards)) % batchBoards, 2)}`, kind: 'navigate', label: `批量连线 ${i}`,
                },
              })),
            ];
            const callRes = await client.callTool('miyoo_batch_mutate', { ops });
            return { boards: batchBoards, links: batchLinks, toolCalls: 1, totalMs: roundMs(callRes.ms) };
          }));
        } finally { await rm(tmpBatch, { recursive: true, force: true }); }
      }
      return { port: app.port, ...primary, batchMutate };
    });
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

export function runM4SpatialRoutingAndFanout({ boardCount = 200, edgeCount = 300, frames = 60 } = {}) {
  const cols = 20;
  const boards = Array.from({ length: boardCount }, (_, i) => ({
    id: `rb-${padId(i, 3)}`, x: (i % cols) * 520, y: Math.floor(i / cols) * 1020, w: 390, h: 844,
  }));
  const edges = [];
  for (let i = 0; i < edgeCount; i++) {
    const fromIdx = i % boardCount;
    const toIdx = (fromIdx + (i % 5 === 0 ? 3 : (i % 7 === 0 ? cols + 2 : 1))) % boardCount;
    if (fromIdx !== toIdx) edges.push({ id: `re-${padId(i, 3)}`, from: boards[fromIdx].id, to: boards[toIdx].id });
  }
  const dragIdx = Math.floor(boardCount / 2);
  const baseX = boards[dragIdx].x;
  const baseY = boards[dragIdx].y;
  const runPass = moving => {
    const samples = [];
    for (let f = 0; f < frames; f++) {
      boards[dragIdx].x = baseX + f * 4;
      boards[dragIdx].y = baseY + Math.sin(f / 6) * 30;
      const t0 = performance.now();
      routeAllEdges(boards, edges, null, { moving });
      samples.push(performance.now() - t0);
    }
    boards[dragIdx].x = baseX;
    boards[dragIdx].y = baseY;
    return computeLatencyStats(samples);
  };
  const full = runPass(false);
  const movingPreview = runPass(true);
  return { boardCount, edgeCount: edges.length, frames, totalMs: full.totalMs, avgFrameMs: full.avgMs, full, movingPreview };
}

function baselineConvertSurfaceUnit(value, fromUnit, toUnit, viewport = { width: 375, designWidth: 750 }) {
  if (fromUnit === toUnit) return value;
  const dw = viewport.designWidth || 750;
  const w = viewport.width || 375;
  const px = fromUnit === 'rpx' ? (value * w) / dw : value;
  return toUnit === 'rpx' ? (px * dw) / w : px;
}

function buildMultiSurfaceUiFixtures(boardCount, nodesPerBoard) {
  const surfaces = [
    { kind: 'web', unit: 'px', width: 1440, height: 900, designWidth: 1440 },
    { kind: 'miniapp', unit: 'rpx', width: 375, height: 812, designWidth: 750 },
    { kind: 'native-app', unit: 'pt', width: 390, height: 844, designWidth: 390 },
  ];
  return Array.from({ length: boardCount }, (_, b) => {
    const surface = surfaces[b % surfaces.length];
    const scale = surface.unit === 'rpx' ? surface.designWidth / surface.width : 1;
    const rootW = surface.width * scale;
    const rootH = surface.height * scale;
    const nodes = [{ nodeId: 'n-000', parentId: null, role: 'root', bounds: { x: 0, y: 0, w: rootW, h: rootH }, unit: surface.unit }];
    const rows = Math.ceil(nodesPerBoard / 10);
    for (let n = 1; n < nodesPerBoard; n++) {
      const col = (n - 1) % 10;
      const row = Math.floor((n - 1) / 10);
      const cellW = rootW / 10;
      const cellH = rootH / rows;
      const isNested = n % 5 === 0;
      const inset = isNested ? cellW * 0.15 : 2 * scale;
      nodes.push({
        nodeId: `n-${padId(n, 3)}`, parentId: isNested ? `n-${padId(n - 1, 3)}` : 'n-000',
        role: isNested ? 'button' : 'container', text: `Node ${n}`,
        bounds: { x: col * cellW + inset, y: row * cellH + inset, w: Math.max(4, cellW - inset * 2), h: Math.max(4, cellH - inset * 2) },
        unit: surface.unit,
      });
    }
    return { boardId: `ms-${padId(b, 3)}`, surface, nodes };
  });
}

function linearHitTestBoard(nodes, x, y) {
  let best = null;
  let bestArea = Infinity;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const { x: nx, y: ny, w: nw, h: nh } = node.bounds;
    if (x >= nx && x <= nx + nw && y >= ny && y <= ny + nh && nw * nh <= bestArea) {
      bestArea = nw * nh;
      best = node;
    }
  }
  return best;
}

export async function runM5MultiSurfaceHitTest({ boardCount = 150, nodesPerBoard = 200, queries = 1000 } = {}) {
  const boards = buildMultiSurfaceUiFixtures(boardCount, nodesPerBoard);
  let uiTreeMod = null;
  let surfaceMod = null;
  try { uiTreeMod = await import('@miyoo/schema/ui-node-tree'); } catch { /* 基线尚未导出 */ }
  try { surfaceMod = await import('@miyoo/schema/surface-model'); } catch { /* 基线尚未导出 */ }

  const hasSpatialIndex = typeof uiTreeMod?.createUiTreeSpatialIndex === 'function' && typeof uiTreeMod?.hitTestUiNodeTree === 'function';
  const convertUnit = typeof surfaceMod?.convertSurfaceUnit === 'function' ? surfaceMod.convertSurfaceUnit : baselineConvertSurfaceUnit;
  const tBuildStart = performance.now();
  const indices = hasSpatialIndex
    ? boards.map(b => uiTreeMod.createUiTreeSpatialIndex({ nodes: b.nodes }, { cellSize: b.surface.unit === 'rpx' ? 128 : 64 }))
    : null;
  const indexBuildMs = roundMs(performance.now() - tBuildStart);

  let hitCount = 0;
  let checksum = 0;
  const samples = [];
  for (let q = 0; q < queries; q++) {
    const bIdx = (q * 7) % boardCount;
    const board = boards[bIdx];
    const qxPx = ((q * 37) % board.surface.width) + 0.5;
    const qyPx = ((q * 53) % board.surface.height) + 0.5;
    const t0 = performance.now();
    const qx = convertUnit(qxPx, 'px', board.surface.unit, board.surface);
    const qy = convertUnit(qyPx, 'px', board.surface.unit, board.surface);
    const hit = hasSpatialIndex ? uiTreeMod.hitTestUiNodeTree(indices[bIdx], qx, qy) : linearHitTestBoard(board.nodes, qx, qy);
    samples.push(performance.now() - t0);
    if (hit) hitCount += 1;
    checksum += qx + qy;
  }
  const qStats = computeLatencyStats(samples);
  return {
    mode: hasSpatialIndex ? 'spatial-index' : 'linear-baseline',
    boardCount, nodesPerBoard, totalNodes: boardCount * nodesPerBoard, queries, hitCount,
    indexBuildMs, queryTotalMs: qStats.totalMs, totalMs: roundMs(indexBuildMs + qStats.totalMs),
    avgQueryMs: qStats.avgMs, p95QueryMs: qStats.p95Ms, checksum: Math.round(checksum),
  };
}

async function detectVersionLabel() {
  const pkg = JSON.parse(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  let commit = 'unknown';
  try { commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim(); } catch { /* 忽略 */ }
  return { version: pkg.version, commit };
}

export async function runBenchArch(options = {}) {
  const startedAt = new Date().toISOString();
  const meta = await detectVersionLabel();
  const M1_idleDiskReads = await runM1IdleDiskReads(options.m1);
  const M2_highFreqWriteLatency = await runM2HighFreqWriteLatency(options.m2);
  const M3_mcpContextAndBatch = await runM3McpContextAndBatch(options.m3);
  const M4_spatialRoutingAndFanout = runM4SpatialRoutingAndFanout(options.m4);
  const M5_multiSurfaceHitTest = await runM5MultiSurfaceHitTest(options.m5);
  return {
    startedAt, nodeVersion: process.version, ...meta,
    metrics: { M1_idleDiskReads, M2_highFreqWriteLatency, M3_mcpContextAndBatch, M4_spatialRoutingAndFanout, M5_multiSurfaceHitTest },
  };
}

export function formatBenchTable(report) {
  const { metrics: m } = report;
  return [
    `MiYoo Arch Benchmark (v${report.version} @ ${report.commit}, Node ${report.nodeVersion})`,
    '--------------------------------------------------------------------------------',
    `${'M1_idleDiskReads'.padEnd(28)} ${m.M1_idleDiskReads.readCount} reads / ${m.M1_idleDiskReads.readBytes} B (${m.M1_idleDiskReads.idleMs}ms idle)`,
    `${'M2_highFreqWriteLatency'.padEnd(28)} layout avg=${m.M2_highFreqWriteLatency.layoutPatch.avgMs}ms p95=${m.M2_highFreqWriteLatency.layoutPatch.p95Ms}ms; thread avg=${m.M2_highFreqWriteLatency.threadTurnWrite.avgMs}ms p95=${m.M2_highFreqWriteLatency.threadTurnWrite.p95Ms}ms`,
    `${'M3_mcpContextAndBatch'.padEnd(28)} full=${m.M3_mcpContextAndBatch.fullBytes}B summary=${m.M3_mcpContextAndBatch.summaryBytes ?? 'N/A'}; seq=${m.M3_mcpContextAndBatch.sequentialBatch.toolCalls}calls/${m.M3_mcpContextAndBatch.sequentialBatch.totalMs}ms`,
    `${'M4_spatialRoutingAndFanout'.padEnd(28)} ${m.M4_spatialRoutingAndFanout.frames}f total=${m.M4_spatialRoutingAndFanout.totalMs}ms avg=${m.M4_spatialRoutingAndFanout.avgFrameMs}ms/f (preview=${m.M4_spatialRoutingAndFanout.movingPreview.avgMs}ms/f)`,
    `${'M5_multiSurfaceHitTest'.padEnd(28)} ${m.M5_multiSurfaceHitTest.mode} ${m.M5_multiSurfaceHitTest.queries}q total=${m.M5_multiSurfaceHitTest.totalMs}ms avg=${m.M5_multiSurfaceHitTest.avgQueryMs}ms/q`,
  ].join('\n');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { values } = parseArgs({ options: { json: { type: 'boolean', default: false } } });
  runBenchArch().then(
    report => process.stdout.write((values.json ? JSON.stringify(report, null, 2) : formatBenchTable(report)) + '\n'),
    err => { console.error('[miyoo-bench]', err.message); process.exitCode = 1; },
  );
}
