// @ts-check
import { execFile } from 'node:child_process';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { disposeQuietly, formatErrorMessage } from '@miyoo/schema/errors';
import { resolveSafeCwd } from '@miyoo/schema/host';
import { logPluginError } from './plugin-log.mjs';
import { formatLegacyPluginMigrationMessage, isLegacyPluginKey, parseOrcaUpdateOutput } from './update-helper.mjs';

const ORCA_FALLBACK = '/Applications/Orca.app/Contents/Resources/bin/orca';

/**
 * @typedef {{ pluginKey?: string, receiptPath?: string, fromVersion?: string, targetVersion?: string }} UpdateRunnerArgs
 */

/**
 * @param {string[]} argv
 * @returns {UpdateRunnerArgs}
 */
function parseArgs(argv) {
  /** @type {UpdateRunnerArgs} */
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--plugin-key') out.pluginKey = argv[++i];
    else if (arg === '--receipt') out.receiptPath = argv[++i];
    else if (arg === '--from') out.fromVersion = argv[++i];
    else if (arg === '--target') out.targetVersion = argv[++i];
  }
  return out;
}

/**
 * @param {string} cmd
 * @param {string} pluginKey
 * @param {{ cwd?: string, execFileImpl?: typeof execFile }} [options]
 * @returns {Promise<{ enoent: boolean, code: number, stdout: string, stderr: string }>}
 */
function execOrcaUpdate(cmd, pluginKey, { cwd, execFileImpl = execFile } = {}) {
  const safeCwd = resolveSafeCwd(cwd);
  const execOpts = {
    timeout: 120000,
    maxBuffer: 1024 * 1024,
    ...(safeCwd ? { cwd: safeCwd } : {}),
  };
  return new Promise((resolve) => {
    execFileImpl(cmd, ['plugin', 'update', pluginKey, '--json'], execOpts, (err, stdout, stderr) => {
      if (err?.code === 'ENOENT') {
        resolve({ enoent: true, code: 127, stdout: '', stderr: err.message });
        return;
      }
      const code = typeof err?.code === 'number' ? err.code : (err ? 1 : 0);
      resolve({
        enoent: false,
        code,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
      });
    });
  });
}

/**
 * @param {string} receiptPath
 * @param {Record<string, unknown>} payload
 * @returns {Promise<void>}
 */
async function writeReceiptAtomic(receiptPath, payload) {
  const dir = path.dirname(receiptPath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${receiptPath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  await rename(tmpPath, receiptPath);
}

/**
 * @param {{
 *   pluginKey: string,
 *   receiptPath?: string,
 *   fromVersion?: string | null,
 *   targetVersion?: string | null,
 *   cwd?: string,
 *   execFileImpl?: typeof execFile,
 * }} params
 * @returns {Promise<Record<string, unknown>>}
 */
export async function runDetachedUpdate({ pluginKey, receiptPath, fromVersion = null, targetVersion = null, cwd, execFileImpl = execFile }) {
  let execResult = await execOrcaUpdate('orca', pluginKey, { cwd, execFileImpl });
  if (execResult.enoent) {
    execResult = await execOrcaUpdate(ORCA_FALLBACK, pluginKey, { cwd, execFileImpl });
  }
  const parsed = parseOrcaUpdateOutput({
    code: execResult.code,
    stdout: execResult.stdout,
    stderr: execResult.stderr,
    pluginKey,
  });
  const finalParsed = parsed.status === 'failed' && isLegacyPluginKey(pluginKey)
    ? {
        ...parsed,
        code: 'plugin_renamed',
        message: `${formatLegacyPluginMigrationMessage(pluginKey)}\n原始错误：${parsed.message}`,
      }
    : parsed;
  const receipt = {
    ...finalParsed,
    pluginKey,
    fromVersion,
    targetVersion,
    exitCode: execResult.code,
    finishedAt: Date.now(),
  };
  if (receiptPath) {
    await writeReceiptAtomic(receiptPath, receipt);
  }
  return receipt;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.pluginKey || !args.receiptPath) {
    process.exitCode = 1;
  } else {
    const pluginKey = args.pluginKey;
    const receiptPath = args.receiptPath;
    try {
      await runDetachedUpdate({ ...args, pluginKey, receiptPath });
    } catch (error) {
      logPluginError('后台更新任务异常', error);
      await disposeQuietly(
        () => writeReceiptAtomic(receiptPath, {
          ok: false,
          status: 'failed',
          code: 'runner_exception',
          message: formatErrorMessage(error),
          pluginKey,
          fromVersion: args.fromVersion ?? null,
          targetVersion: args.targetVersion ?? null,
          finishedAt: Date.now(),
        }),
        (err) => logPluginError('写入更新异常回执失败', err),
      );
      process.exitCode = 1;
    }
  }
}
