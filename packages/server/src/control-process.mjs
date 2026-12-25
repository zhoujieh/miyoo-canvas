import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULT_SERVER_PORT,
  legacyLockFilePath,
  lockFilePath,
} from './project-location.mjs';
import { findSystemNode } from './runtime-utils.mjs';

export { findSystemNode };

const execFileAsync = promisify(execFile);

const VALUE_NODE_FLAGS = new Set([
  '-r', '--require',
  '--import',
  '--loader', '--experimental-loader',
  '--env-file', '--env-file-if-optional',
  '-C', '--conditions',
  '--input-type',
  '--title',
  '--redirect-warnings',
  '--diagnostic-dir',
  '--report-dir',
  '--heapsnapshot-signal',
  '--watch-path',
  '--disable-proto',
  '--openssl-config',
  '--icu-data-dir',
  '--cpu-prof-dir', '--cpu-prof-name',
  '--heap-prof-dir', '--heap-prof-name',
  '--permission-fs-read', '--permission-fs-write',
  '--allow-fs-read', '--allow-fs-write',
]);

const ENTRY_SUFFIX_RE = /(?:^|\/)(?:packages\/server\/(?:(?:src|dist)\/)?server\.mjs|runtime\/(?:(?:current|releases\/[^/]+)\/)?server\/server\.mjs)$/;
const LEGACY_ENTRY_SUFFIX_RE = /(?:^|\/)(?:packages\/server\/(?:(?:src|dist)\/)?server\.mjs|runtime\/(?:(?:current|releases\/[^/]+)\/)?server\/server\.mjs|server\/probe-server\.mjs)$/;

export function normalizeSlashes(value) {
  return value.replaceAll('\\', '/');
}

function isExistingFileSync(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isNonScriptNodeFlag(tok) {
  if (/^--(?:eval|print|check|help|version|interactive)(?:=|$)/.test(tok)) return true;
  if (tok.startsWith('-') && !tok.startsWith('--') && /[epchvi]/.test(tok.slice(1))) return true;
  return false;
}

function isNodeExecutable(execPath, envText = '') {
  if (!execPath) return false;
  const base = path.basename(execPath).toLowerCase();
  if (base === 'node' || base === 'node.exe') return true;
  const hasElectronRunAsNode = typeof envText === 'string' &&
    /(?:^|[\s\0])ELECTRON_RUN_AS_NODE=(?:1|true)(?:$|[\s\0])/i.test(envText);
  if (!hasElectronRunAsNode) return false;
  return Boolean(process.versions.electron && execPath === process.execPath) ||
    /electron|orca|\.app\/Contents\//i.test(normalizeSlashes(execPath));
}

function matchesKnownEntry(scriptPath, allowLegacyProbe) {
  const re = allowLegacyProbe ? LEGACY_ENTRY_SUFFIX_RE : ENTRY_SUFFIX_RE;
  return re.test(normalizeSlashes(scriptPath));
}

function scriptFromArgv(argv) {
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok) continue;
    if (tok === '--') return argv[i + 1] ?? null;
    if (tok === '-') return null;
    if (tok.startsWith('-')) {
      if (isNonScriptNodeFlag(tok)) return null;
      if (!tok.includes('=') && VALUE_NODE_FLAGS.has(tok)) i++;
      continue;
    }
    return tok;
  }
  return null;
}

function restAfterExecPath(argsLine, execPath) {
  if (!argsLine) return '';
  if (execPath && argsLine === execPath) return '';
  if (execPath && argsLine.startsWith(execPath + ' ')) {
    return argsLine.slice(execPath.length + 1).trimStart();
  }
  const base = execPath ? path.basename(execPath) : '';
  if (base && argsLine.startsWith(base + ' ')) {
    return argsLine.slice(base.length + 1).trimStart();
  }
  const firstSpace = argsLine.search(/\s/);
  return firstSpace === -1 ? '' : argsLine.slice(firstSpace + 1).trimStart();
}

function scriptRemainderFromArgsLine(argsLine, execPath) {
  let rest = restAfterExecPath(argsLine, execPath);
  while (rest.length > 0) {
    if (!rest.startsWith('-')) return rest;
    const spaceIdx = rest.search(/\s/);
    const tok = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
    if (tok === '--') {
      return spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1).trimStart();
    }
    if (tok === '-' || isNonScriptNodeFlag(tok)) return '';
    rest = spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1).trimStart();
    if (!tok.includes('=') && VALUE_NODE_FLAGS.has(tok)) {
      const valSpace = rest.search(/\s/);
      rest = valSpace === -1 ? '' : rest.slice(valSpace + 1).trimStart();
    }
  }
  return '';
}

export function matchCanvasServerCommand({ execPath, argsLine, argv, envText = '', allowLegacyProbe = false }) {
  const binary = execPath || argv?.[0] || '';
  if (!isNodeExecutable(binary, envText)) return false;

  if (Array.isArray(argv) && argv.length > 1) {
    const script = scriptFromArgv(argv);
    return Boolean(script && matchesKnownEntry(script, allowLegacyProbe));
  }

  if (typeof argsLine !== 'string' || !argsLine.trim()) return false;
  const remainder = scriptRemainderFromArgsLine(argsLine.trim(), binary);
  if (!remainder) return false;

  const firstTok = remainder.split(/\s+/, 1)[0];
  if (matchesKnownEntry(firstTok, allowLegacyProbe)) return true;

  const suffixFinder = allowLegacyProbe
    ? /(?:server\.mjs|probe-server\.mjs)(?=\s|$)/g
    : /server\.mjs(?=\s|$)/g;
  for (const match of remainder.matchAll(suffixFinder)) {
    const candidate = remainder.slice(0, match.index + match[0].length);
    if (matchesKnownEntry(candidate, allowLegacyProbe) && isExistingFileSync(candidate)) {
      return true;
    }
  }
  return false;
}

export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export function portFromOrigin(origin, fallback = DEFAULT_SERVER_PORT) {
  if (!origin) return fallback;
  try {
    return Number(new URL(origin).port) || fallback;
  } catch {
    return fallback;
  }
}

export async function lockFileExists(port = DEFAULT_SERVER_PORT, miyooHomeDir) {
  try {
    await lstat(lockFilePath(port, miyooHomeDir));
    return true;
  } catch {
    return false;
  }
}

export async function readServerLock(port = DEFAULT_SERVER_PORT, miyooHomeDir) {
  try {
    return JSON.parse(await readFile(lockFilePath(port, miyooHomeDir), 'utf8'));
  } catch {
    return null;
  }
}

export async function readLegacyServerLock(miyooHomeDir) {
  try {
    return JSON.parse(await readFile(legacyLockFilePath(miyooHomeDir), 'utf8'));
  } catch {
    return null;
  }
}

export function localRequest(origin, pathname, { method = 'GET', headers = {}, body, hostHeader, timeoutMs = 1500 } = {}) {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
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
      agent: false,
      host: connectHost,
      port: Number(parsed.port) || 80,
      path: parsed.pathname + parsed.search,
      method,
      headers: reqHeaders,
    }, res => {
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

export async function fetchServerStatus(origin, { timeoutMs = 1500 } = {}) {
  const res = await localRequest(origin, '/api/status', { timeoutMs });
  return res?.status === 200 ? res.json : null;
}

export async function isCanvasServerPid(pid, { allowLegacyProbe = false } = {}) {
  if (!pidAlive(pid)) return false;

  if (process.platform === 'linux') {
    try {
      const rawCmdline = await readFile(`/proc/${pid}/cmdline`);
      const argv = rawCmdline.toString('utf8').split('\0');
      if (argv.length && argv.at(-1) === '') argv.pop();
      const rawEnv = await readFile(`/proc/${pid}/environ`, 'utf8').catch(() => '');
      return matchCanvasServerCommand({ execPath: argv[0], argv, envText: rawEnv, allowLegacyProbe });
    } catch { /* 回退到 ps。 */ }
  }

  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" | Select-Object ExecutablePath,CommandLine | ConvertTo-Json -Compress`],
        { timeout: 3000 },
      );
      const info = JSON.parse(stdout || 'null');
      if (!info?.CommandLine) return false;
      return matchCanvasServerCommand({ execPath: info.ExecutablePath, argsLine: info.CommandLine, allowLegacyProbe });
    } catch {
      return false;
    }
  }

  try {
    const [{ stdout: commOut }, { stdout: argsOut }] = await Promise.all([
      execFileAsync('ps', ['-ww', '-p', String(pid), '-o', 'comm='], { timeout: 2000 }),
      execFileAsync('ps', ['-ww', '-p', String(pid), '-o', 'args='], { timeout: 2000 }),
    ]);
    const execPath = commOut.trim();
    const argsLine = argsOut.trim();
    if (!execPath || !argsLine) return false;

    let envText = '';
    const base = path.basename(execPath).toLowerCase();
    if (base !== 'node' && base !== 'node.exe') {
      const envOut = await execFileAsync('ps', ['-ww', '-E', '-p', String(pid), '-o', 'command='], { timeout: 2000 })
        .then(res => res.stdout.trim())
        .catch(() => '');
      if (envOut.startsWith(argsLine)) {
        envText = envOut.slice(argsLine.length);
      }
    }
    return matchCanvasServerCommand({ execPath, argsLine, envText, allowLegacyProbe });
  } catch {
    return false;
  }
}

export const CANVAS_HOSTNAME = 'miyoo.localhost';

export function canvasOriginFor(port, hostname = CANVAS_HOSTNAME) {
  return `http://${hostname}:${port}`;
}

export function statusMatchesTargetPort(status, targetPort) {
  if (!status || typeof status !== 'object') return false;
  return status.port === targetPort;
}

export function isValidStatusPayload(status) {
  return Boolean(status?.ok && Number.isSafeInteger(status.pid));
}
