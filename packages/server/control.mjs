import { execFile, spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { readFile, realpath, unlink } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { lockFilePath, runtimeDir } from './project-location.mjs';
import { RUNTIME_VERSION } from './version.mjs';

const execFileAsync = promisify(execFile);

export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export function findSystemNode() {
  if (!process.versions.electron) {
    return { cmd: process.execPath, env: {}, how: 'execPath' };
  }
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of [...dirs, '/usr/local/bin', '/opt/homebrew/bin']) {
    const candidate = path.join(dir, 'node');
    try {
      accessSync(candidate, constants.X_OK);
      return { cmd: candidate, env: {}, how: `PATH:${dir}` };
    } catch { /* 尝试下一个目录。 */ }
  }
  return { cmd: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' }, how: 'execPath+ELECTRON_RUN_AS_NODE' };
}

export async function readServerLock() {
  try {
    return JSON.parse(await readFile(lockFilePath(), 'utf8'));
  } catch {
    return null;
  }
}

export function localRequest(origin, pathname, { method = 'GET', headers = {}, body, hostHeader, timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let parsed;
    try {
      parsed = new URL(pathname, origin);
    } catch {
      return finish(null);
    }
    const connectHost = parsed.hostname === 'localhost' || parsed.hostname.endsWith('.localhost') ? '127.0.0.1' : parsed.hostname;
    const payload = body === undefined || typeof body === 'string' || Buffer.isBuffer(body)
      ? body
      : JSON.stringify(body);
    const reqHeaders = { Host: hostHeader ?? parsed.host, ...headers };
    if (payload !== undefined && !Object.keys(reqHeaders).some(k => k.toLowerCase() === 'content-type')) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    const req = http.request({
      host: connectHost,
      port: Number(parsed.port) || 80,
      path: parsed.pathname + parsed.search,
      method,
      headers: reqHeaders,
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON 响应。 */ }
        finish({ status: res.statusCode, json, text });
      });
    });
    req.setTimeout(timeoutMs, () => { req.destroy(); finish(null); });
    req.on('error', () => finish(null));
    req.end(payload);
  });
}

export async function fetchServerStatus(origin) {
  const res = await localRequest(origin, '/api/status');
  return res?.status === 200 ? res.json : null;
}

export async function isCanvasServerPid(pid) {
  if (!pidAlive(pid)) return false;
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'command='], { timeout: 2000 });
    return /(?:packages\/server\/server\.mjs|server\/dist\/server\.mjs|runtime\/server\/server\.mjs|probe-server\.mjs)/.test(stdout);
  } catch {
    return false;
  }
}

async function samePath(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  try {
    return await realpath(a) === await realpath(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

async function waitForStop({ origin, pid, timeoutMs = 2500 }) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const [status, lock] = await Promise.all([fetchServerStatus(origin), readServerLock()]);
    const alive = pid ? pidAlive(pid) : false;
    if (!status && !alive && !lock) return true;
    await delay(50);
  }
  return false;
}

async function stopLegacyProbeIfPresent(origin) {
  const port = Number(new URL(origin).port) || 47631;
  const legacyRes = await localRequest(origin, '/status', { hostHeader: `127.0.0.1:${port}` });
  const legacyLockPath = path.join(runtimeDir(), 'detached.lock');
  const legacyLock = await readFile(legacyLockPath, 'utf8').then(JSON.parse).catch(() => null);
  const pid = legacyRes?.status === 200 ? legacyRes.json?.pid : legacyLock?.pid;
  if (!pid || !await isCanvasServerPid(pid)) return false;
  try { process.kill(pid, 'SIGTERM'); } catch { /* 已退出。 */ }
  const deadline = performance.now() + 2500;
  while (performance.now() < deadline) {
    if (!pidAlive(pid)) {
      await unlink(legacyLockPath).catch(() => {});
      return true;
    }
    await delay(50);
  }
  return !pidAlive(pid);
}

export async function stopRunningServer({ origin, lock } = {}) {
  const currentLock = lock ?? await readServerLock();
  if (currentLock?.token && origin) {
    await localRequest(origin, '/api/shutdown', {
      method: 'POST',
      headers: { 'X-Miyoo-Control-Token': currentLock.token },
    });
  }
  if (await waitForStop({ origin, pid: currentLock?.pid, timeoutMs: 2500 })) {
    return true;
  }
  if (currentLock?.pid && await isCanvasServerPid(currentLock.pid)) {
    try { process.kill(currentLock.pid, 'SIGTERM'); } catch { /* 已退出。 */ }
    if (await waitForStop({ origin, pid: currentLock.pid, timeoutMs: 2500 })) {
      return true;
    }
  }
  // 若锁已无对应存活的服务进程，清理残留锁。
  const leftover = await readServerLock();
  if (leftover && !pidAlive(leftover.pid)) {
    await unlink(lockFilePath()).catch(() => {});
  }
  return !(await fetchServerStatus(origin));
}

export async function ensureProjectServer({ projectDir, profileDir, port, serverScript, canvasDist, extraEnv = {} }) {
  const origin = `http://canvas.localhost:${port}`;
  const [status, lock] = await Promise.all([fetchServerStatus(origin), readServerLock()]);
  if (status?.ok && status.version === RUNTIME_VERSION &&
      await samePath(status.projectDir, projectDir) &&
      await samePath(status.profileDir, profileDir)) {
    return { action: 'running', status, origin };
  }

  let hadExisting = Boolean(status) || Boolean(lock && pidAlive(lock.pid));
  if (hadExisting) {
    const stopped = await stopRunningServer({ origin, lock });
    if (!stopped) {
      throw new Error(`端口 ${port} 上的旧画布服务未响应关闭请求`);
    }
  } else if (await stopLegacyProbeIfPresent(origin)) {
    hadExisting = true;
  }

  const node = findSystemNode();
  const env = { ...process.env, ...extraEnv, ...node.env };
  if (!node.env.ELECTRON_RUN_AS_NODE) delete env.ELECTRON_RUN_AS_NODE;
  if (canvasDist) env.MIYOO_CANVAS_DIST = canvasDist;
  env.MIYOO_IDLE_MS ??= '300000';

  const args = [serverScript, '--project', projectDir, '--port', String(port), '--lock'];
  if (profileDir) args.push('--profile', profileDir);

  const child = spawn(node.cmd, args, { detached: true, stdio: 'ignore', env });
  child.unref();

  const deadline = performance.now() + 6000;
  while (performance.now() < deadline) {
    const next = await fetchServerStatus(origin);
    if (next?.ok) {
      return { action: hadExisting ? 'repointed' : 'started', status: next, origin };
    }
    await delay(50);
  }
  throw new Error('启动画布服务超时：' + origin);
}
