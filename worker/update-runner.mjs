// src/update-runner.mjs
import { execFile as execFile3 } from "node:child_process";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

// ../schema/src/errors.mjs
function isThenable(value) {
  return value != null && (typeof value === "object" || typeof value === "function") && typeof /** @type {{ then?: unknown }} */
  value.then === "function";
}
function disposeQuietly(fnOrPromise, onUnexpected = null) {
  if (fnOrPromise == null) return void 0;
  const report = (error) => {
    if (typeof onUnexpected === "function") {
      onUnexpected(error);
    }
  };
  if (typeof fnOrPromise === "function") {
    let result;
    try {
      result = fnOrPromise();
    } catch (error) {
      report(error);
      return void 0;
    }
    if (isThenable(result)) {
      return Promise.resolve(result).then(
        () => void 0,
        (error) => {
          report(error);
          return void 0;
        }
      );
    }
    return void 0;
  }
  if (isThenable(fnOrPromise)) {
    return Promise.resolve(fnOrPromise).then(
      () => void 0,
      (error) => {
        report(error);
        return void 0;
      }
    );
  }
  return void 0;
}
function formatErrorMessage(error, fallback = "\u672A\u77E5\u9519\u8BEF") {
  if (error instanceof Error) {
    return error.message || error.name || fallback;
  }
  if (typeof error === "string") {
    const trimmed = error.trim();
    return trimmed || fallback;
  }
  if (error && typeof error === "object") {
    const msg = (
      /** @type {{ message?: unknown }} */
      error.message
    );
    if (typeof msg === "string" && msg.trim()) return msg.trim();
    const code = (
      /** @type {{ code?: unknown }} */
      error.code
    );
    if (typeof code === "string" && code.trim()) return code.trim();
  }
  if (error == null) return fallback;
  const text = String(error);
  return text && text !== "[object Object]" ? text : fallback;
}

// ../schema/src/redaction.mjs
var CORE_CREDENTIAL_KEY_TOKENS = Object.freeze([
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "secret",
  "token",
  "authorization",
  "cookie",
  "apikey",
  "privatekey",
  "credential",
  "credentials",
  "jwt",
  "bearer"
]);
var CORE_SENSITIVE_KEY_EXACT = Object.freeze([
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "authtoken",
  "csrftoken",
  "xsrftoken",
  "sessiontoken",
  "bearer",
  "bearertoken",
  "oauthtoken",
  "jwt",
  "secret",
  "clientsecret",
  "appsecret",
  "apisecret",
  "privatekey",
  "signingkey",
  "encryptionkey",
  "apikey",
  "accesskey",
  "secretkey",
  "authorization",
  "cookie",
  "cookies",
  "setcookie",
  "credential",
  "credentials",
  "session",
  "sessionid",
  "sessionkey",
  "sessid",
  "sesskey",
  "jsessionid",
  "phpsessid",
  "connectsid",
  "sid",
  "signature"
]);
var CORE_JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/;
var CORE_KNOWN_TOKEN_RE = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bsk-[A-Za-z0-9_-]{20,}\b|\bAKIA[0-9A-Z]{16}\b/;
var CORE_URL_USERINFO_RE = /https?:\/\/[^/\s@]+:[^/\s@]+@/i;

// ../schema/src/host/redact.mjs
var KNOWN_TOKEN_RE = new RegExp(CORE_KNOWN_TOKEN_RE.source, "g");
var URL_USERINFO_RE = new RegExp(CORE_URL_USERINFO_RE.source.replace("https?:\\/\\/", "(https?:\\/\\/)"), "gi");
var STRIPPED_ORCA_PARENT_ENV_KEYS = Object.freeze([
  "ORCA_AGENT_SESSION_ID",
  "ORCA_SESSION_ID",
  "ORCA_TERMINAL_HANDLE",
  "ORCA_DISPATCH_ID",
  "ORCA_RUN_ID",
  "ORCA_BOT_ID",
  "ORCA_BOT_TOOLS_TOKEN",
  "ORCA_AGENT_SESSION_SPAWN_TOKEN",
  "ORCA_STRUCTURED_SESSION",
  "ORCA_CHAT_SCRATCH_DIR"
]);

// ../schema/src/host/location.mjs
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// ../schema/src/board-subdomain.mjs
var BUILTIN_FRAMES_SERVICE_ID = "miyoo-frames";
var RESERVED_SERVICE_IDS = Object.freeze(/* @__PURE__ */ new Set(["canvas", "www", "api", "miyoo"]));
var SYSTEM_RESERVED_SERVICE_IDS = Object.freeze(/* @__PURE__ */ new Set([BUILTIN_FRAMES_SERVICE_ID]));

// ../schema/src/host/location.mjs
var execFileAsync = promisify(execFile);

// ../schema/src/host/node-runtime.mjs
import { accessSync, constants, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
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
  if (typeof preferredDir === "string" && isReadableDir(preferredDir)) return preferredDir;
  if (isReadableDir(fallbackDir)) return fallbackDir;
  const home = homedir();
  if (isReadableDir(home)) return home;
  return void 0;
}

// ../schema/src/host/process.mjs
import { execFile as execFile2 } from "node:child_process";
import { promisify as promisify2 } from "node:util";
var execFileAsync2 = promisify2(execFile2);

// ../schema/src/host/project-stage.mjs
var PROJECT_STAGES = Object.freeze(["todo", "in-progress", "in-review", "done"]);
var PROJECT_STAGE_SET = new Set(PROJECT_STAGES);

// ../schema/src/host/registry.mjs
var recentWriteQueue = Promise.resolve();

// src/plugin-log.mjs
var GLOBAL_URL_USERINFO_RE = new RegExp(CORE_URL_USERINFO_RE.source, "gi");
var GLOBAL_KNOWN_TOKEN_RE = new RegExp(CORE_KNOWN_TOKEN_RE.source, "g");
var GLOBAL_JWT_RE = new RegExp(CORE_JWT_RE.source, "g");
function redactPluginText(text) {
  return String(text ?? "").replace(GLOBAL_URL_USERINFO_RE, (match) => match.replace(/:\/\/[^/\s@]+:[^/\s@]+@/, "://***:***@")).replace(GLOBAL_KNOWN_TOKEN_RE, "[REDACTED]").replace(GLOBAL_JWT_RE, "[REDACTED_JWT]");
}
function logPluginError(label, error) {
  const safeMessage = redactPluginText(formatErrorMessage(error));
  console.error(`[miyoo-plugin] ${label}: ${safeMessage}`);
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
      message: "\u63D2\u4EF6\u5DF2\u66F4\u65B0\u5230\u6700\u65B0\u7248\u672C",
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
function execOrcaUpdate(cmd, pluginKey, { cwd, execFileImpl = execFile3 } = {}) {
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
async function runDetachedUpdate({ pluginKey, receiptPath, fromVersion = null, targetVersion = null, cwd, execFileImpl = execFile3 }) {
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
    const pluginKey = args.pluginKey;
    const receiptPath = args.receiptPath;
    try {
      await runDetachedUpdate({ ...args, pluginKey, receiptPath });
    } catch (error) {
      logPluginError("\u540E\u53F0\u66F4\u65B0\u4EFB\u52A1\u5F02\u5E38", error);
      await disposeQuietly(
        () => writeReceiptAtomic(receiptPath, {
          ok: false,
          status: "failed",
          code: "runner_exception",
          message: formatErrorMessage(error),
          pluginKey,
          fromVersion: args.fromVersion ?? null,
          targetVersion: args.targetVersion ?? null,
          finishedAt: Date.now()
        }),
        (err) => logPluginError("\u5199\u5165\u66F4\u65B0\u5F02\u5E38\u56DE\u6267\u5931\u8D25", err)
      );
      process.exitCode = 1;
    }
  }
}
export {
  runDetachedUpdate
};
