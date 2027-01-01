// @ts-check
import { spawn as nodeSpawn } from 'node:child_process';
import path from 'node:path';
import { disposeQuietly } from '@miyoo/schema/errors';
import { pidAlive } from '@miyoo/schema/host';
import { redactHeadersAndSecrets } from '../security-public/public-redaction.mjs';

const DEFAULT_KILL_GRACE_MS = 1500;
const DEFAULT_STDERR_MAX_LINES = 20;
const DEFAULT_LINE_MAX_CHARS = 240;
const DEFAULT_MAX_RECENT_FAILURES = 10;
const DEFAULT_EXEC_MAX_BYTES = 1024 * 1024;

/**
 * @typedef {'server' | { projectSlug?: string | null, projectDir?: string | null }} SubprocessScope
 * @typedef {{
 *   id: string,
 *   label: string,
 *   kind: string,
 *   child: import('node:child_process').ChildProcess,
 *   pid: number | null,
 *   scope: SubprocessScope,
 *   detached: boolean,
 *   startedAt: number,
 *   killGraceMs: number,
 *   stderrLines: string[],
 *   stderrPartial: string,
 *   exited: boolean,
 *   stopping: boolean,
 *   stopPromise: Promise<void> | null,
 *   stop: (opts?: { graceMs?: number }) => Promise<void>,
 * }} ManagedSubprocessEntry
 * @typedef {{
 *   id: string,
 *   label: string,
 *   kind: string,
 *   pid: number | null,
 *   code: number | null,
 *   signal: string | null,
 *   exitedAt: number,
 *   stderrTail: string[],
 * }} SubprocessFailureRecord
 */

/** @param {string | null | undefined} dirPath */
function normalizeScopeDir(dirPath) {
  return typeof dirPath === 'string' && dirPath.trim() ? path.resolve(dirPath.trim()) : null;
}

/** @param {SubprocessScope | undefined} scope @returns {SubprocessScope} */
function normalizeScope(scope) {
  if (!scope || scope === 'server') return 'server';
  const projectSlug = typeof scope.projectSlug === 'string' && scope.projectSlug.trim() ? scope.projectSlug.trim() : null;
  const projectDir = normalizeScopeDir(scope.projectDir);
  return !projectSlug && !projectDir ? 'server' : { projectSlug, projectDir };
}

/** @param {SubprocessScope} scope @param {{ slug?: string | null, projectSlug?: string | null, projectDir?: string | null } | string | null | undefined} meta */
function scopeMatchesProject(scope, meta) {
  if (scope === 'server' || !meta) return false;
  if (typeof meta === 'string') {
    const targetDir = normalizeScopeDir(meta);
    return Boolean(scope.projectDir && targetDir && scope.projectDir === targetDir) || scope.projectSlug === meta.trim();
  }
  const metaDir = normalizeScopeDir(meta.projectDir);
  const metaSlug = typeof (meta.slug ?? meta.projectSlug) === 'string' ? String(meta.slug ?? meta.projectSlug).trim() : null;
  return Boolean((scope.projectDir && metaDir && scope.projectDir === metaDir) || (scope.projectSlug && metaSlug && scope.projectSlug === metaSlug));
}

/** @param {ManagedSubprocessEntry} entry @param {unknown} chunk @param {number} maxLines */
function appendStderrChunk(entry, chunk, maxLines) {
  const parts = (entry.stderrPartial + String(chunk ?? '')).split(/\r?\n/);
  entry.stderrPartial = parts.pop() ?? '';
  for (const rawLine of parts) {
    const clean = redactHeadersAndSecrets(rawLine.trim());
    if (!clean) continue;
    entry.stderrLines.push(clean.length > DEFAULT_LINE_MAX_CHARS ? clean.slice(0, DEFAULT_LINE_MAX_CHARS) + '…' : clean);
    if (entry.stderrLines.length > maxLines) entry.stderrLines.splice(0, entry.stderrLines.length - maxLines);
  }
}

/** @param {ManagedSubprocessEntry} entry @param {number} maxLines @returns {string[]} */
function readStderrTail(entry, maxLines) {
  const lines = [...entry.stderrLines];
  const tail = redactHeadersAndSecrets(entry.stderrPartial.trim());
  if (tail) lines.push(tail.length > DEFAULT_LINE_MAX_CHARS ? tail.slice(0, DEFAULT_LINE_MAX_CHARS) + '…' : tail);
  return lines.slice(-maxLines);
}

/** @param {import('node:child_process').ChildProcess} child @param {boolean} detached @param {NodeJS.Signals} signal */
function sendSignalCascade(child, detached, signal) {
  const pid = child?.pid;
  if (process.platform !== 'win32' && detached && Number.isSafeInteger(pid) && /** @type {number} */ (pid) > 0) {
    let sentGroup = false;
    disposeQuietly(() => {
      process.kill(-/** @type {number} */ (pid), signal);
      sentGroup = true;
    });
    if (sentGroup) return;
  }
  if (typeof child?.kill === 'function') {
    disposeQuietly(() => child.kill(signal));
    return;
  }
  if (Number.isSafeInteger(pid) && /** @type {number} */ (pid) > 0) {
    disposeQuietly(() => process.kill(/** @type {number} */ (pid), signal));
  }
}

/** @param {import('node:child_process').StdioOptions | undefined} rawStdio @returns {import('node:child_process').StdioOptions} */
function ensureStderrPipedStdio(rawStdio) {
  if (!rawStdio || rawStdio === 'ignore') return ['ignore', 'pipe', 'pipe'];
  if (typeof rawStdio === 'string') return ['ignore', rawStdio, 'pipe'];
  if (Array.isArray(rawStdio)) {
    const next = [...rawStdio];
    while (next.length < 3) next.push(next.length === 2 ? 'pipe' : 'ignore');
    if (next[2] === 'ignore' || next[2] === undefined || next[2] === null) next[2] = 'pipe';
    return next;
  }
  return ['ignore', 'pipe', 'pipe'];
}

/** @param {Map<string, ManagedSubprocessEntry>} active @param {ManagedSubprocessEntry} entry @param {{ graceMs?: number }} [opts] */
function terminateManagedEntry(active, entry, { graceMs = entry.killGraceMs } = {}) {
  if (entry.stopPromise) return entry.stopPromise;
  entry.stopping = true;
  const alreadyExited = entry.exited
    || (entry.child.exitCode !== null && entry.child.exitCode !== undefined)
    || (entry.child.signalCode !== null && entry.child.signalCode !== undefined);
  if (alreadyExited) {
    active.delete(entry.id);
    entry.stopPromise = Promise.resolve();
    return entry.stopPromise;
  }
  entry.stopPromise = new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      entry.exited = true;
      active.delete(entry.id);
      resolve(undefined);
    };
    entry.child.once?.('exit', finish);
    entry.child.once?.('close', finish);
    sendSignalCascade(entry.child, entry.detached, 'SIGTERM');
    const forceTimer = setTimeout(() => {
      const stillAlive = entry.pid ? pidAlive(entry.pid) : !entry.exited;
      if (stillAlive) sendSignalCascade(entry.child, entry.detached, 'SIGKILL');
      const hardTimer = setTimeout(finish, 150);
      hardTimer.unref?.();
    }, Math.max(20, graceMs));
    forceTimer.unref?.();
  });
  return entry.stopPromise;
}

/**
 * @param {{
 *   active: Map<string, ManagedSubprocessEntry>,
 *   recentFailures: SubprocessFailureRecord[],
 *   maxStderrLines: number,
 *   maxRecentFailures: number,
 *   defaultKillGraceMs: number,
 *   nextId: () => string,
 *   isDisposed: () => boolean,
 * }} ctx
 * @param {import('node:child_process').ChildProcess} child
 * @param {{ label: string, kind?: string, scope?: SubprocessScope, detached?: boolean, killGraceMs?: number, onExit?: (info: { code: number | null, signal: string | null, stderrTail: string[] }) => void }} meta
 */
function registerManagedChild(ctx, child, meta) {
  const id = ctx.nextId();
  /** @type {ManagedSubprocessEntry} */
  const entry = {
    id,
    label: String(meta.label || meta.kind || id),
    kind: String(meta.kind || 'daemon'),
    child,
    pid: Number.isSafeInteger(child?.pid) ? /** @type {number} */ (child.pid) : null,
    scope: normalizeScope(meta.scope),
    detached: Boolean(meta.detached),
    startedAt: Date.now(),
    killGraceMs: meta.killGraceMs ?? ctx.defaultKillGraceMs,
    stderrLines: [],
    stderrPartial: '',
    exited: false,
    stopping: false,
    stopPromise: null,
    stop: opts => terminateManagedEntry(ctx.active, entry, opts),
  };
  ctx.active.set(id, entry);
  if (child?.stderr) {
    child.stderr.on?.('data', chunk => appendStderrChunk(entry, chunk, ctx.maxStderrLines));
    child.stderr.on?.('error', () => {});
  }
  let exitRecorded = false;
  /** @param {number | null} code @param {string | null} signal */
  const handleExit = (code, signal) => {
    if (exitRecorded) return;
    exitRecorded = true;
    entry.exited = true;
    ctx.active.delete(id);
    if (!entry.stopping && ((code !== null && code !== 0) || Boolean(signal))) {
      ctx.recentFailures.push({
        id: entry.id,
        label: entry.label,
        kind: entry.kind,
        pid: entry.pid,
        code,
        signal,
        exitedAt: Date.now(),
        stderrTail: readStderrTail(entry, ctx.maxStderrLines),
      });
      if (ctx.recentFailures.length > ctx.maxRecentFailures) {
        ctx.recentFailures.splice(0, ctx.recentFailures.length - ctx.maxRecentFailures);
      }
    }
    if (typeof meta.onExit === 'function') {
      disposeQuietly(() => meta.onExit?.({ code, signal, stderrTail: readStderrTail(entry, ctx.maxStderrLines) }));
    }
  };
  child?.once?.('exit', (code, signal) => handleExit(code ?? null, signal ?? null));
  child?.once?.('error', err => {
    appendStderrChunk(entry, `${err?.message || String(err)}\n`, ctx.maxStderrLines);
    handleExit(1, null);
  });
  if (ctx.isDisposed()) void entry.stop();
  return {
    id,
    label: entry.label,
    kind: entry.kind,
    child,
    pid: entry.pid,
    scope: entry.scope,
    startedAt: entry.startedAt,
    getStderrTail: () => readStderrTail(entry, ctx.maxStderrLines),
    stop: (/** @type {{ graceMs?: number }} */ opts = {}) => entry.stop(opts),
    untrack: () => {
      entry.stopping = true;
      ctx.active.delete(id);
    },
  };
}

/**
 * @param {ReturnType<typeof registerManagedChild>} handle
 * @param {{ timeoutMs: number, maxOutputBytes: number }} limits
 */
function awaitExecCommand(handle, { timeoutMs, maxOutputBytes }) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const done = (/** @type {Error | null} */ err, /** @type {{ ok: boolean, code: number | null, signal: string | null, stdout: string, stderr: string, stderrTail: string[] } | undefined} */ value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      void handle.stop().finally(() => {
        const tail = handle.getStderrTail();
        done(new Error(`子进程 "${handle.label}" 执行超时（${timeoutMs}ms）${tail.length ? `：${tail.join(' | ')}` : ''}`), undefined);
      });
    }, timeoutMs);
    timer.unref?.();
    handle.child.stdout?.on('data', chunk => {
      if (stdout.length < maxOutputBytes) stdout += String(chunk ?? '').slice(0, maxOutputBytes - stdout.length);
    });
    handle.child.stderr?.on('data', chunk => {
      if (stderr.length < maxOutputBytes) stderr += String(chunk ?? '').slice(0, maxOutputBytes - stderr.length);
    });
    handle.child.once('error', err => done(err, undefined));
    handle.child.once('close', (code, signal) => {
      if (timedOut) return;
      done(null, {
        ok: code === 0 && !signal,
        code: code ?? null,
        signal: signal ?? null,
        stdout,
        stderr,
        stderrTail: handle.getStderrTail(),
      });
    });
  });
}

/**
 * 创建服务端常驻/重型外部子进程统一监督器。
 * @param {{
 *   spawnImpl?: typeof nodeSpawn,
 *   killGraceMs?: number,
 *   maxStderrLines?: number,
 *   maxRecentFailures?: number,
 * }} [options]
 */
export function createSubprocessSupervisor({
  spawnImpl = nodeSpawn,
  killGraceMs: defaultKillGraceMs = DEFAULT_KILL_GRACE_MS,
  maxStderrLines = DEFAULT_STDERR_MAX_LINES,
  maxRecentFailures = DEFAULT_MAX_RECENT_FAILURES,
} = {}) {
  /** @type {Map<string, ManagedSubprocessEntry>} */
  const active = new Map();
  /** @type {SubprocessFailureRecord[]} */
  const recentFailures = [];
  let seq = 0;
  let disposed = false;
  const ctx = {
    active,
    recentFailures,
    maxStderrLines,
    maxRecentFailures,
    defaultKillGraceMs,
    nextId: () => `proc-${++seq}`,
    isDisposed: () => disposed,
  };

  /** @param {import('node:child_process').ChildProcess} child @param {Parameters<typeof registerManagedChild>[2]} meta */
  const trackProcess = (child, meta) => registerManagedChild(ctx, child, meta);

  /**
   * @param {{
   *   label: string,
   *   kind?: string,
   *   cmd: string,
   *   args?: string[],
   *   cwd?: string,
   *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
   *   scope?: SubprocessScope,
   *   stdio?: import('node:child_process').StdioOptions,
   *   detached?: boolean,
   *   windowsHide?: boolean,
   *   killGraceMs?: number,
   *   spawnImpl?: typeof nodeSpawn,
   *   onExit?: (info: { code: number | null, signal: string | null, stderrTail: string[] }) => void,
   * }} spec
   */
  function spawnDaemon(spec) {
    if (disposed) throw new Error(`子进程监督器已销毁，拒绝启动 "${spec.label}"`);
    const detached = spec.detached ?? (process.platform !== 'win32');
    const runner = spec.spawnImpl ?? spawnImpl;
    const child = runner(spec.cmd, spec.args ?? [], {
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
      ...(spec.env ? { env: spec.env } : {}),
      stdio: ensureStderrPipedStdio(spec.stdio),
      detached,
      windowsHide: spec.windowsHide ?? true,
    });
    return trackProcess(child, {
      label: spec.label,
      kind: spec.kind ?? 'daemon',
      scope: spec.scope ?? 'server',
      detached,
      killGraceMs: spec.killGraceMs ?? defaultKillGraceMs,
      onExit: spec.onExit,
    });
  }

  /**
   * @param {string} cmd
   * @param {string[]} [args]
   * @param {{
   *   label?: string,
   *   kind?: string,
   *   cwd?: string,
   *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
   *   scope?: SubprocessScope,
   *   timeoutMs?: number,
   *   killGraceMs?: number,
   *   maxOutputBytes?: number,
   *   spawnImpl?: typeof nodeSpawn,
   * }} [opts]
   */
  function execCommand(cmd, args = [], opts = {}) {
    if (disposed) return Promise.reject(new Error('子进程监督器已销毁，拒绝执行命令'));
    const handle = spawnDaemon({
      label: opts.label ?? path.basename(cmd),
      kind: opts.kind ?? 'command',
      cmd,
      args,
      cwd: opts.cwd,
      env: opts.env,
      scope: opts.scope ?? 'server',
      stdio: ['ignore', 'pipe', 'pipe'],
      killGraceMs: opts.killGraceMs ?? defaultKillGraceMs,
      spawnImpl: opts.spawnImpl,
    });
    return awaitExecCommand(handle, {
      timeoutMs: opts.timeoutMs ?? 30_000,
      maxOutputBytes: opts.maxOutputBytes ?? DEFAULT_EXEC_MAX_BYTES,
    });
  }

  /** @param {{ slug?: string | null, projectSlug?: string | null, projectDir?: string | null } | string | null | undefined} meta */
  async function unloadProject(meta) {
    const matched = [...active.values()].filter(entry => scopeMatchesProject(entry.scope, meta));
    await Promise.allSettled(matched.map(entry => entry.stop()));
  }

  async function dispose() {
    disposed = true;
    await Promise.allSettled([...active.values()].map(entry => entry.stop()));
    active.clear();
  }

  function getSnapshot() {
    const now = Date.now();
    return {
      activeCount: active.size,
      active: [...active.values()].map(entry => ({
        id: entry.id,
        label: entry.label,
        kind: entry.kind,
        pid: entry.pid,
        scopeType: entry.scope === 'server' ? 'server' : 'project',
        projectSlug: entry.scope === 'server' ? null : (entry.scope.projectSlug ?? null),
        uptimeMs: Math.max(0, now - entry.startedAt),
        stderrTail: readStderrTail(entry, 5),
      })),
      recentFailures: recentFailures.map(item => ({ ...item, stderrTail: [...item.stderrTail] })),
    };
  }

  return { spawnDaemon, trackProcess, execCommand, unloadProject, dispose, getSnapshot };
}
