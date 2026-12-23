// src/update-runner.mjs
import { execFile } from "node:child_process";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

// ../server/src/runtime-utils.mjs
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
function isReadableDir(dirPath) {
  if (typeof dirPath !== "string" || !dirPath.trim()) return false;
  try {
    if (!statSync(dirPath).isDirectory()) return false;
    accessSync(dirPath, constants.R_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
function resolveSafeCwd(preferredDir, fallbackDir = homedir()) {
  if (isReadableDir(preferredDir)) return preferredDir;
  if (isReadableDir(fallbackDir)) return fallbackDir;
  const home = homedir();
  if (isReadableDir(home)) return home;
  return void 0;
}

// src/update-helper.mjs
var GITHUB_REPO = "zhoujieh/miyoo-canvas";
var GITHUB_RELEASE_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
var GITHUB_REPO_GIT_URL = `https://github.com/${GITHUB_REPO}.git`;
var PLUGIN_ID = "miyoo-canvas";
var DEFAULT_PLUGIN_KEY = `zhoujieh.${PLUGIN_ID}`;
var LEGACY_PLUGIN_ID = "miyoo-ux-canvas";
var LEGACY_DEFAULT_PLUGIN_KEY = `zhoujieh.${LEGACY_PLUGIN_ID}`;
var REMOTE_CHECK_INTERVAL_MS = 3 * 60 * 60 * 1e3;
var RECEIPT_RUNNING_TIMEOUT_MS = 3 * 60 * 1e3;
var RECEIPT_MAX_AGE_MS = 24 * 60 * 60 * 1e3;
function isLegacyPluginKey(pluginKey) {
  if (typeof pluginKey !== "string") return false;
  const trimmed = pluginKey.trim();
  return trimmed === LEGACY_PLUGIN_ID || trimmed === LEGACY_DEFAULT_PLUGIN_KEY || trimmed.endsWith(`.${LEGACY_PLUGIN_ID}`);
}
function legacyMigrationCommand(pluginKey = LEGACY_DEFAULT_PLUGIN_KEY) {
  const legacyKey = typeof pluginKey === "string" && pluginKey.trim() ? pluginKey.trim() : LEGACY_DEFAULT_PLUGIN_KEY;
  return legacyKey.startsWith("local.") ? `orca plugin remove ${legacyKey}` : `orca plugin install ${GITHUB_REPO} && orca plugin remove ${legacyKey}`;
}
function formatLegacyPluginMigrationMessage(pluginKey = LEGACY_DEFAULT_PLUGIN_KEY) {
  const legacyKey = typeof pluginKey === "string" && pluginKey.trim() ? pluginKey.trim() : LEGACY_DEFAULT_PLUGIN_KEY;
  const cmd = legacyMigrationCommand(legacyKey);
  const action = legacyKey.startsWith("local.") ? `\u8BF7\u4ECE\u66F4\u540D\u540E\u7684\u672C\u5730\u4ED3\u5E93\u76EE\u5F55\u91CD\u65B0\u5B89\u88C5\u63D2\u4EF6\uFF0C\u5E76\u6267\u884C\uFF1A${cmd}` : `\u8BF7\u6267\u884C\u4EE5\u4E0B\u547D\u4EE4\u5207\u6362\u5230\u65B0\u63D2\u4EF6 ID\uFF1A${cmd}\uFF08\u5982\u9047\u6388\u6743\u63D0\u793A\uFF0C\u786E\u8BA4\u540E\u6309\u63D0\u793A\u8FFD\u52A0 --approve\uFF09`;
  return `\u68C0\u6D4B\u5230\u65E7\u7248\u63D2\u4EF6 ID\uFF08${legacyKey}\uFF09\uFF0C\u63D2\u4EF6\u5DF2\u66F4\u540D\u4E3A ${PLUGIN_ID}\uFF08\u4ED3\u5E93 ${GITHUB_REPO}\uFF09\uFF0C\u5DF2\u6709 ~/.miyoo/projects/ \u9879\u76EE\u6570\u636E\u4E0D\u53D7\u5F71\u54CD\u3002${action}`;
}
function parseOrcaUpdateOutput({ code = 0, stdout = "", stderr = "", pluginKey = DEFAULT_PLUGIN_KEY } = {}) {
  let json = null;
  const trimmedOut = String(stdout ?? "").trim();
  if (trimmedOut) {
    try {
      json = JSON.parse(trimmedOut);
    } catch {
      const lines = trimmedOut.split(/\r?\n/).reverse();
      for (const line of lines) {
        try {
          json = JSON.parse(line);
          break;
        } catch {
        }
      }
    }
  }
  const errorObj = json?.error ?? null;
  const errorCode = errorObj?.code ?? null;
  const data = errorObj?.data && typeof errorObj.data === "object" ? errorObj.data : {};
  if (code === 3 || errorCode === "approval_required" || errorCode === "approval_stale") {
    const rawCommand = typeof data.command === "string" ? data.command : typeof data.approveCommand === "string" ? data.approveCommand : "";
    const fpMatch = /--approve\s+(\S+)/.exec(rawCommand) || /--approve\s+(\S+)/.exec(String(stderr ?? ""));
    const fingerprint = typeof data.fingerprint === "string" && data.fingerprint ? data.fingerprint : typeof data.consentFingerprint === "string" && data.consentFingerprint ? data.consentFingerprint : fpMatch ? fpMatch[1] : null;
    const approveCommand = rawCommand || (fingerprint ? `orca plugin update ${pluginKey} --approve ${fingerprint}` : `orca plugin update ${pluginKey}`);
    const capabilities = Array.isArray(data.capabilities) ? data.capabilities : Array.isArray(data.grants) ? data.grants : [];
    return {
      ok: false,
      status: "approval_required",
      code: errorCode || "approval_required",
      message: errorObj?.message || "\u63D2\u4EF6\u66F4\u65B0\u6D89\u53CA\u65B0\u6743\u9650\u6216\u6E05\u5355\u53D8\u66F4\uFF0C\u9700\u8981\u4EBA\u5DE5\u6279\u51C6\u540E\u624D\u80FD\u5B8C\u6210\u66F4\u65B0\u3002",
      approval: {
        fingerprint,
        command: approveCommand,
        capabilities
      },
      raw: json
    };
  }
  if (code === 0 && json?.ok !== false) {
    return {
      ok: true,
      status: "succeeded",
      message: "\u63D2\u4EF6\u5DF2\u66F4\u65B0\u5230\u6700\u65B0\u7248\u672C\u3002",
      result: json?.result ?? json
    };
  }
  return {
    ok: false,
    status: "failed",
    code: errorCode || `exit_${code}`,
    message: errorObj?.message || String(stderr || trimmedOut || `\u66F4\u65B0\u5931\u8D25 (exit ${code})`).trim(),
    raw: json
  };
}

// src/update-runner.mjs
var ORCA_FALLBACK = "/Applications/Orca.app/Contents/Resources/bin/orca";
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--plugin-key") out.pluginKey = argv[++i];
    else if (arg === "--receipt") out.receiptPath = argv[++i];
    else if (arg === "--from") out.fromVersion = argv[++i];
    else if (arg === "--target") out.targetVersion = argv[++i];
  }
  return out;
}
function execOrcaUpdate(cmd, pluginKey, { cwd, execFileImpl = execFile } = {}) {
  const safeCwd = resolveSafeCwd(cwd);
  const execOpts = {
    timeout: 12e4,
    maxBuffer: 1024 * 1024,
    ...safeCwd ? { cwd: safeCwd } : {}
  };
  return new Promise((resolve) => {
    execFileImpl(cmd, ["plugin", "update", pluginKey, "--json"], execOpts, (err, stdout, stderr) => {
      if (err?.code === "ENOENT") {
        resolve({ enoent: true, code: 127, stdout: "", stderr: err.message });
        return;
      }
      const code = typeof err?.code === "number" ? err.code : err ? 1 : 0;
      resolve({
        enoent: false,
        code,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? "")
      });
    });
  });
}
async function writeReceiptAtomic(receiptPath, payload) {
  const dir = path.dirname(receiptPath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${receiptPath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmpPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  await rename(tmpPath, receiptPath);
}
async function runDetachedUpdate({ pluginKey, receiptPath, fromVersion = null, targetVersion = null, cwd, execFileImpl = execFile }) {
  let execResult = await execOrcaUpdate("orca", pluginKey, { cwd, execFileImpl });
  if (execResult.enoent) {
    execResult = await execOrcaUpdate(ORCA_FALLBACK, pluginKey, { cwd, execFileImpl });
  }
  const parsed = parseOrcaUpdateOutput({
    code: execResult.code,
    stdout: execResult.stdout,
    stderr: execResult.stderr,
    pluginKey
  });
  const finalParsed = parsed.status === "failed" && isLegacyPluginKey(pluginKey) ? {
    ...parsed,
    code: "plugin_renamed",
    message: `${formatLegacyPluginMigrationMessage(pluginKey)}
\u539F\u59CB\u9519\u8BEF\uFF1A${parsed.message}`
  } : parsed;
  const receipt = {
    ...finalParsed,
    pluginKey,
    fromVersion,
    targetVersion,
    exitCode: execResult.code,
    finishedAt: Date.now()
  };
  if (receiptPath) {
    await writeReceiptAtomic(receiptPath, receipt);
  }
  return receipt;
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.pluginKey || !args.receiptPath) {
    process.exitCode = 1;
  } else {
    try {
      await runDetachedUpdate(args);
    } catch (error) {
      await writeReceiptAtomic(args.receiptPath, {
        ok: false,
        status: "failed",
        code: "runner_exception",
        message: error?.message ?? String(error),
        pluginKey: args.pluginKey,
        fromVersion: args.fromVersion ?? null,
        targetVersion: args.targetVersion ?? null,
        finishedAt: Date.now()
      }).catch(() => {
      });
      process.exitCode = 1;
    }
  }
}
export {
  runDetachedUpdate
};
