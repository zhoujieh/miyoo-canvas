// @ts-check
import { spawn } from 'node:child_process';
import { formatErrorMessage } from '@miyoo/schema/errors';

/**
 * @typedef {{ ok: true } | { ok: false, error: string }} ClipboardWriteResult
 */

export const DEFAULT_CLIPBOARD_TIMEOUT_MS = 3000;

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {string} text
 * @param {{ spawnImpl?: typeof spawn, baseEnv?: NodeJS.ProcessEnv, timeoutMs?: number }} [opts]
 * @returns {Promise<ClipboardWriteResult>}
 */
function pipeToCommand(cmd, args, text, { spawnImpl = spawn, baseEnv = process.env, timeoutMs = DEFAULT_CLIPBOARD_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;
    /** @param {ClipboardWriteResult} result */
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(result);
    };

    const env = {
      ...baseEnv,
      LANG: 'en_US.UTF-8',
      LC_CTYPE: 'UTF-8',
    };

    /** @type {ReturnType<typeof spawn>} */
    let child;
    try {
      child = spawnImpl(cmd, args, { stdio: ['pipe', 'ignore', 'pipe'], env });
    } catch (error) {
      finish({ ok: false, error: formatErrorMessage(error) });
      return;
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timer = null;
        try { child.kill?.('SIGKILL'); } catch { /* 忽略已退出子进程 */ }
        finish({ ok: false, error: `${cmd} 执行超时（${timeoutMs}ms）` });
      }, timeoutMs);
      timer.unref?.();
    }

    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 1000) stderr += String(chunk);
    });
    child.on('error', (error) => {
      finish({ ok: false, error: formatErrorMessage(error) });
    });
    child.on('close', (code) => {
      if (code === 0) {
        finish({ ok: true });
      } else {
        finish({ ok: false, error: stderr.trim() || `${cmd} exited with code ${code}` });
      }
    });

    try {
      child.stdin?.end(Buffer.from(text, 'utf8'));
    } catch (error) {
      finish({ ok: false, error: formatErrorMessage(error) });
    }
  });
}

/**
 * @param {NodeJS.Platform | string} platform
 * @returns {Array<[string, string[]]>}
 */
function getClipboardCommands(platform) {
  if (platform === 'darwin') return [['pbcopy', []]];
  if (platform === 'win32') {
    return [
      [
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '[Console]::InputEncoding = [System.Text.Encoding]::UTF8; $input | Set-Clipboard',
        ],
      ],
      ['clip', []],
    ];
  }
  return [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']],
  ];
}

/**
 * @param {unknown} text
 * @param {{ platform?: NodeJS.Platform | string, spawn?: typeof spawn, env?: NodeJS.ProcessEnv, timeoutMs?: number }} [deps]
 * @returns {Promise<ClipboardWriteResult>}
 */
export async function writeClipboardText(text, deps = {}) {
  if (typeof text !== 'string' || text.length === 0) {
    return { ok: false, error: '复制内容为空。' };
  }

  const platform = deps.platform ?? process.platform;
  const spawnImpl = deps.spawn ?? spawn;
  const baseEnv = deps.env ?? process.env;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_CLIPBOARD_TIMEOUT_MS;
  const commands = getClipboardCommands(platform);

  let lastError = '当前系统不支持剪贴板写入。';
  for (const [cmd, args] of commands) {
    const res = await pipeToCommand(cmd, args, text, { spawnImpl, baseEnv, timeoutMs });
    if (res.ok) return { ok: true };
    if (res.error) lastError = res.error;
  }

  return { ok: false, error: `写入剪贴板失败：${lastError}` };
}
