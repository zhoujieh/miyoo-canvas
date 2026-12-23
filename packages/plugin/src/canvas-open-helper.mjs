import { execFile } from 'node:child_process';
import { resolveSafeCwd } from '@miyoo/server/runtime-utils';

export function runExec(cmd, args, opts = {}) {
  const { maxOutputBytes = 2000, maxBuffer = 2 * 1024 * 1024, execFileImpl = execFile, cwd: rawCwd, ...execOpts } = opts;
  const safeCwd = resolveSafeCwd(rawCwd);
  const finalOpts = { timeout: 15000, maxBuffer, ...execOpts, ...(safeCwd ? { cwd: safeCwd } : {}) };
  const sliceOutput = (text) => (maxOutputBytes === null || maxOutputBytes === Infinity
    ? String(text)
    : String(text).slice(0, maxOutputBytes));
  return new Promise((resolve) => {
    execFileImpl(cmd, args, finalOpts, (err, stdout, stderr) => {
      resolve({
        cmd,
        args,
        ok: !err,
        code: err?.code ?? 0,
        stdout: sliceOutput(stdout),
        stderr: sliceOutput(stderr),
      });
    });
  });
}

export function openSystemUrl(url) {
  if (process.platform === 'darwin') return runExec('open', [url]);
  if (process.platform === 'win32') return runExec('cmd.exe', ['/d', '/c', 'start', '""', url], { windowsVerbatimArguments: true });
  return runExec('xdg-open', [url]);
}

export function extractCliError(res, fallbackMsg) {
  const raw = (res?.stderr || res?.stdout || '').trim();
  if (!raw) return fallbackMsg;
  try {
    const parsed = JSON.parse(raw);
    return parsed?.error?.message || parsed?.message || fallbackMsg;
  } catch {
    return raw.split(/\r?\n/)[0].slice(0, 180) || fallbackMsg;
  }
}

export async function ensureServerForOpen({ origin, fetchStatus, controller }) {
  const status = await fetchStatus(origin);
  if (status?.ok) return { ok: true, status };
  try {
    const started = await controller.ensureServerRunning();
    const refreshed = await controller.refreshStatusBar();
    if (started?.action === 'skipped' || !refreshed?.ok) {
      return { ok: false, error: '无法启动本地画布服务：未找到可用的画布项目或内置启动示例。' };
    }
    return { ok: true, status: refreshed };
  } catch (error) {
    return { ok: false, error: `启动本地画布服务失败：${error?.message ?? error}` };
  }
}
