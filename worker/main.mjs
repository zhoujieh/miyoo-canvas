// src/main.mjs
import { spawn as spawn3 } from "node:child_process";
import { closeSync as closeSync2, mkdirSync, openSync as openSync2 } from "node:fs";
import { mkdir as mkdir3, readFile as readFile7, writeFile as writeFile3 } from "node:fs/promises";
import path11 from "node:path";
import { fileURLToPath as fileURLToPath3 } from "node:url";

// ../schema/src/errors.mjs
function isThenable(value) {
  return value != null && (typeof value === "object" || typeof value === "function") && typeof /** @type {{ then?: unknown }} */
  value.then === "function";
}
function isExpectedErrorCode(error, codes) {
  if (error == null || typeof error !== "object" && typeof error !== "function") {
    return false;
  }
  const code = (
    /** @type {{ code?: unknown }} */
    error.code
  );
  if (typeof code !== "string" || code.length === 0) return false;
  if (typeof codes === "string") return code === codes;
  if (codes instanceof Set) return codes.has(code);
  for (const candidate of codes) {
    if (candidate === code) return true;
  }
  return false;
}
function ignoreExpectedError(fnOrPromise, codes, fallback = (
  /** @type {F} */
  void 0
)) {
  if (typeof fnOrPromise === "function") {
    let result;
    try {
      result = fnOrPromise();
    } catch (error) {
      if (isExpectedErrorCode(error, codes)) return fallback;
      throw error;
    }
    if (isThenable(result)) {
      return Promise.resolve(result).catch((error) => {
        if (isExpectedErrorCode(error, codes)) return fallback;
        throw error;
      });
    }
    return result;
  }
  if (isThenable(fnOrPromise)) {
    return Promise.resolve(fnOrPromise).catch((error) => {
      if (isExpectedErrorCode(error, codes)) return fallback;
      throw error;
    });
  }
  throw new TypeError("ignoreExpectedError \u9700\u8981\u4F20\u5165\u51FD\u6570\u6216 Promise");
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
var SENSITIVE_HEADER_TEXT_RE = /\b(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token|x-figma-token|x-session-id|x-session-key)\s*[:=]\s*[^\r\n;,]+/gi;
var BEARER_OR_BASIC_RE = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
var JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
var FIGMA_TOKEN_RE = /(?<![A-Za-z0-9_-])figd_[A-Za-z0-9_-]{16,}/g;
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
function buildSanitizedOrcaEnv(baseEnv = process.env) {
  const next = { ...baseEnv ?? {} };
  for (const key of STRIPPED_ORCA_PARENT_ENV_KEYS) delete next[key];
  return next;
}
function redactHostText(input) {
  const raw = input instanceof Error ? input.message : String(input ?? "");
  return raw.replace(SENSITIVE_HEADER_TEXT_RE, "$1: [REDACTED]").replace(BEARER_OR_BASIC_RE, "$1 [REDACTED]").replace(JWT_RE, "[REDACTED_JWT]").replace(FIGMA_TOKEN_RE, "[REDACTED]").replace(KNOWN_TOKEN_RE, "[REDACTED]").replace(URL_USERINFO_RE, "$1[REDACTED]@");
}

// ../schema/src/host/location.mjs
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

// ../schema/src/board-subdomain.mjs
var SERVICE_ID_PATTERN = /^(?!xn-)[a-z0-9]+(?:-[a-z0-9]+)*$/;
var BUILTIN_FRAMES_SERVICE_ID = "miyoo-frames";
var RESERVED_SERVICE_IDS = Object.freeze(/* @__PURE__ */ new Set(["canvas", "www", "api", "miyoo"]));
var SYSTEM_RESERVED_SERVICE_IDS = Object.freeze(/* @__PURE__ */ new Set([BUILTIN_FRAMES_SERVICE_ID]));
var SLUG_PATTERN = /^(?!xn-)(?!.*--)[a-z0-9]+(?:-[a-z0-9]+)*$/;

// ../schema/src/host/location.mjs
var EXPECTED_FS_CODES = ["ENOENT", "ENOTDIR", "EACCES", "ELOOP"];
var execFileAsync = promisify(execFile);
var projectIdPattern = SERVICE_ID_PATTERN;
var reservedIds = RESERVED_SERVICE_IDS;
var SLUG_MIN_LENGTH = 2;
var SLUG_MAX_LENGTH = 24;
var RESERVED_SLUGS = /* @__PURE__ */ new Set([
  "api",
  "assets",
  "ui",
  "__miyoo",
  "projects",
  "status",
  "health",
  "settings",
  "static",
  "admin",
  "favicon.ico",
  "robots.txt",
  "canvas",
  "www",
  "miyoo",
  "localhost"
]);
var DEFAULT_SERVER_PORT = 47631;
function within(base, target) {
  const relative = path.relative(base, target);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}
function normalizeSlugSegment(raw) {
  return String(raw ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
function truncateSlug(slug, maxLen = SLUG_MAX_LENGTH) {
  if (typeof slug !== "string") return "";
  if (slug.length <= maxLen) return slug.replace(/^-+|-+$/g, "");
  const slice = slug.slice(0, maxLen);
  if (slug[maxLen] && slug[maxLen] !== "-") {
    const lastDash = slice.lastIndexOf("-");
    if (lastDash >= SLUG_MIN_LENGTH) {
      const boundary = slice.slice(0, lastDash).replace(/^-+|-+$/g, "");
      if (boundary.length >= 5) return boundary;
    }
  }
  return slice.replace(/^-+|-+$/g, "");
}
function isValidSlug(slug) {
  return typeof slug === "string" && slug.length >= SLUG_MIN_LENGTH && slug.length <= SLUG_MAX_LENGTH && !slug.includes(".") && !slug.includes("--") && !slug.startsWith("xn-") && SLUG_PATTERN.test(slug) && !RESERVED_SLUGS.has(slug);
}
function deriveBaseSlug(projectDir, explicitSlug) {
  if (explicitSlug !== void 0) {
    if (!isValidSlug(explicitSlug)) {
      throw new Error(
        `\u9879\u76EE\u77ED\u540D\u65E0\u6548\u300C${explicitSlug}\u300D\uFF1A\u987B\u4E3A 2\u201324 \u4E2A\u5C0F\u5199\u5B57\u6BCD/\u6570\u5B57/\u5355\u8FDE\u5B57\u7B26\uFF0C\u4E0D\u80FD\u4EE5 xn- \u5F00\u5934\uFF0C\u4E0D\u80FD\u542B -- \u6216 .\uFF0C\u4E5F\u4E0D\u80FD\u4F7F\u7528\u4FDD\u7559\u8BCD`
      );
    }
    return explicitSlug;
  }
  const rawName = path.basename(path.resolve(projectDir));
  let base = normalizeSlugSegment(rawName);
  if (base.length < SLUG_MIN_LENGTH) {
    throw new Error(
      `\u9879\u76EE\u76EE\u5F55\u540D\u300C${rawName}\u300D\u6E05\u6D17\u540E\u4E0D\u8DB3 ${SLUG_MIN_LENGTH} \u4E2A\u82F1\u6587/\u6570\u5B57\u5B57\u7B26\uFF0C\u8BF7\u5728 miyoo_init_project \u4F20\u5165\u82F1\u6587\u77ED\u540D slug\uFF082\u201324 \u4E2A\u5C0F\u5199\u5B57\u6BCD/\u6570\u5B57/\u8FDE\u5B57\u7B26\uFF09`
    );
  }
  if (base.startsWith("xn-")) base = "p-" + base;
  base = truncateSlug(base, SLUG_MAX_LENGTH);
  if (RESERVED_SLUGS.has(base)) {
    base = truncateSlug(base, SLUG_MAX_LENGTH - 4) + "-app";
  }
  if (!isValidSlug(base)) {
    throw new Error(
      `\u9879\u76EE\u76EE\u5F55\u540D\u300C${rawName}\u300D\u65E0\u6CD5\u751F\u6210\u5408\u6CD5\u77ED\u540D\uFF0C\u8BF7\u5728 miyoo_init_project \u4F20\u5165\u82F1\u6587\u77ED\u540D slug`
    );
  }
  return base;
}
function miyooHome(overrideHome) {
  return path.resolve(overrideHome || process.env.MIYOO_HOME || path.join(os.homedir(), ".miyoo"));
}
function runtimeDir(overrideHome) {
  return path.join(miyooHome(overrideHome), "runtime");
}
function lockFilePath(port = DEFAULT_SERVER_PORT, overrideHome) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("\u9501\u6587\u4EF6\u7AEF\u53E3\u65E0\u6548\uFF1A" + port);
  }
  return path.join(runtimeDir(overrideHome), `server.${port}.lock`);
}
function recentProjectsFilePath(overrideHome) {
  return path.join(miyooHome(overrideHome), "recent-projects.json");
}
function legacyLockFilePath(overrideHome) {
  return path.join(runtimeDir(overrideHome), "server.lock");
}
function legacyProbeLockFilePath(overrideHome) {
  return path.join(runtimeDir(overrideHome), "detached.lock");
}
function projectIdFor(mainRoot) {
  const normalized = path.resolve(mainRoot);
  const hash8 = createHash("sha256").update(normalized).digest("hex").slice(0, 8);
  let slug = path.basename(normalized).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!slug) slug = "proj";
  if (slug.startsWith("xn-")) slug = "p-" + slug;
  slug = slug.slice(0, 21).replace(/-+$/g, "") || "proj";
  const id = `${slug}-${hash8}`;
  if (!projectIdPattern.test(id) || reservedIds.has(id) || id.length > 30) {
    return `proj-${hash8}`;
  }
  return id;
}
function profileDirFor(projectId, overrideHome) {
  if (typeof projectId !== "string" || !projectIdPattern.test(projectId) || reservedIds.has(projectId) || projectId.length > 30) {
    throw new Error("\u9879\u76EE ID \u65E0\u6548\uFF1A" + projectId);
  }
  return path.join(miyooHome(overrideHome), "projects", projectId);
}
function isManagedProfileDir(candidateDir, overrideHome) {
  if (typeof candidateDir !== "string" || !candidateDir.trim() || !path.isAbsolute(candidateDir)) return false;
  const projectsRoot = path.resolve(miyooHome(overrideHome), "projects");
  const resolved = path.resolve(candidateDir);
  if (resolved === projectsRoot) return false;
  return within(projectsRoot, resolved);
}
var BROAD_SYSTEM_DIRS = /* @__PURE__ */ new Set([
  "/tmp",
  "/private/tmp",
  "/var",
  "/private/var",
  "/Users",
  "/home",
  "/Volumes",
  "/opt",
  "/etc",
  "/private/etc",
  "/usr"
]);
async function isBroadSystemOrHomeDir(dir, homeDir = os.homedir()) {
  if (typeof dir !== "string" || !dir.trim()) return true;
  const dirResolved = path.resolve(dir);
  const dirReal = await realpath(dirResolved).catch(() => dirResolved);
  if (dirReal === path.parse(dirReal).root) return true;
  if (BROAD_SYSTEM_DIRS.has(dirResolved) || BROAD_SYSTEM_DIRS.has(dirReal)) return true;
  if (typeof homeDir === "string" && homeDir.trim()) {
    const homeResolved = path.resolve(homeDir);
    const homeReal = await realpath(homeResolved).catch(() => homeResolved);
    if (within(dirReal, homeReal) || within(dirResolved, homeResolved)) return true;
  }
  const tmpResolved = path.resolve(os.tmpdir());
  const tmpReal = await realpath(tmpResolved).catch(() => tmpResolved);
  if (within(dirReal, tmpReal) || within(dirResolved, tmpResolved)) return true;
  return false;
}
async function hasCanvasManifest(dir) {
  try {
    const entry = await lstat(path.join(dir, "canvas", "canvas.json"));
    return entry.isFile();
  } catch {
    return false;
  }
}
async function findNearestCanvasProjectRoot(startDir, { homeDir = os.homedir(), stopAt = null } = {}) {
  if (typeof startDir !== "string" || !startDir.trim()) return null;
  let curr = await realpath(path.resolve(startDir)).catch(() => path.resolve(startDir));
  const stopReal = typeof stopAt === "string" && stopAt.trim() ? await realpath(path.resolve(stopAt)).catch(() => path.resolve(stopAt)) : null;
  for (let depth = 0; depth < 64; depth += 1) {
    if (stopReal && curr === stopReal) return null;
    if (await isBroadSystemOrHomeDir(curr, homeDir)) return null;
    if (await hasCanvasManifest(curr)) return curr;
    const parent = path.dirname(curr);
    if (!parent || parent === curr) break;
    curr = parent;
  }
  return null;
}
async function resolveGitRoot(targetDir) {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", targetDir, "rev-parse", "--git-common-dir", "--is-bare-repository", "--is-inside-work-tree"],
      { timeout: 5e3 }
    );
    const lines = stdout.trim().split(/\r?\n/);
    if (lines.length < 3) return { ok: false, notice: "Git \u4FE1\u606F\u4E0D\u5B8C\u6574\uFF0C\u5DF2\u56DE\u9000\u5230\u5F53\u524D\u76EE\u5F55" };
    const [rawCommonDir, isBare, insideWorkTree] = lines;
    if (isBare === "true" || insideWorkTree !== "true") {
      return { ok: false, notice: "\u68C0\u6D4B\u5230\u88F8\u4ED3\u6216\u975E\u5DE5\u4F5C\u6811\u76EE\u5F55\uFF0C\u5DF2\u56DE\u9000\u5230\u5F53\u524D\u76EE\u5F55" };
    }
    const { stdout: rawToplevelOut } = await execFileAsync(
      "git",
      ["-C", targetDir, "rev-parse", "--show-toplevel"],
      { timeout: 5e3 }
    );
    const toplevelReal = await realpath(path.resolve(targetDir, rawToplevelOut.trim()));
    const commonCandidate = path.resolve(targetDir, rawCommonDir);
    const commonStat = await ignoreExpectedError(lstat(commonCandidate), EXPECTED_FS_CODES, null);
    if (!commonStat?.isDirectory() || path.basename(commonCandidate) !== ".git") {
      return { ok: false, notice: "Git common-dir \u6307\u5411\u5F02\u5E38\uFF0C\u5DF2\u56DE\u9000\u5230\u5F53\u524D\u76EE\u5F55" };
    }
    const commonReal = await realpath(commonCandidate);
    const mainCandidate = path.dirname(commonCandidate);
    const mainReal = await ignoreExpectedError(realpath(mainCandidate), EXPECTED_FS_CODES, null);
    const mainGitReal = mainReal ? await ignoreExpectedError(realpath(path.join(mainReal, ".git")), EXPECTED_FS_CODES, null) : null;
    if (!mainReal || mainGitReal !== commonReal) {
      return { ok: false, notice: "Git \u4E3B\u68C0\u51FA\u76EE\u5F55\u6821\u9A8C\u5F02\u5E38\uFF0C\u5DF2\u56DE\u9000\u5230\u5F53\u524D\u76EE\u5F55" };
    }
    return { ok: true, mainReal, toplevelReal, isWorktree: mainReal !== toplevelReal };
  } catch {
    return { ok: false, notice: "\u5F53\u524D\u76EE\u5F55\u4E0D\u662F Git \u4ED3\u5E93\uFF0C\u5DF2\u56DE\u9000\u5230\u5F53\u524D\u76EE\u5F55" };
  }
}
async function resolveProjectLocation(rawProject, { homeDir = os.homedir(), preferNearestCanvas = true } = {}) {
  const inputDir = await realpath(path.resolve(rawProject));
  if (preferNearestCanvas) {
    const nearestCanvasRoot = await findNearestCanvasProjectRoot(inputDir, { homeDir });
    if (nearestCanvasRoot) {
      const gitInfo2 = await resolveGitRoot(nearestCanvasRoot);
      if (gitInfo2.ok) {
        if (nearestCanvasRoot !== gitInfo2.toplevelReal) {
          return { root: nearestCanvasRoot, inputDir, isGit: true, isWorktree: false, notice: null };
        }
        return { root: gitInfo2.mainReal, inputDir, isGit: true, isWorktree: gitInfo2.isWorktree, notice: null };
      }
      return { root: nearestCanvasRoot, inputDir, isGit: false, isWorktree: false, notice: null };
    }
  }
  const gitInfo = await resolveGitRoot(inputDir);
  if (!gitInfo.ok) {
    return { root: inputDir, inputDir, isGit: false, isWorktree: false, notice: gitInfo.notice };
  }
  if (inputDir !== gitInfo.toplevelReal && await hasCanvasManifest(inputDir)) {
    return { root: inputDir, inputDir, isGit: true, isWorktree: false, notice: null };
  }
  return { root: gitInfo.mainReal, inputDir, isGit: true, isWorktree: gitInfo.isWorktree, notice: null };
}
async function hasValidCanvasProject(projectDir) {
  if (!projectDir || typeof projectDir !== "string" || !projectDir.trim()) return false;
  const canvasFile = path.join(projectDir, "canvas", "canvas.json");
  try {
    const info = await stat(canvasFile);
    if (!info.isFile()) return false;
    const parsed = JSON.parse(await readFile(canvasFile, "utf8"));
    return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed));
  } catch {
    return false;
  }
}
function allocateSlugInList(projectDir, existingEntries, { explicitSlug, profileSlug, matchedSlug } = {}) {
  const taken = new Set(existingEntries.map((item) => item.slug).filter(Boolean));
  if (explicitSlug !== void 0) {
    const valid = deriveBaseSlug(projectDir, explicitSlug);
    if (taken.has(valid)) {
      const owner = existingEntries.find((item) => item.slug === valid);
      const err = new Error(`\u9879\u76EE\u77ED\u540D\u300C${valid}\u300D\u5DF2\u88AB\u5176\u4ED6\u9879\u76EE\uFF08${owner?.projectDir ?? "\u672A\u77E5\u8DEF\u5F84"}\uFF09\u5360\u7528\uFF0C\u8BF7\u6362\u4E00\u4E2A slug`);
      err.code = "SLUG_CONFLICT";
      throw err;
    }
    return valid;
  }
  if (matchedSlug && isValidSlug(matchedSlug) && !taken.has(matchedSlug)) return matchedSlug;
  if (profileSlug && isValidSlug(profileSlug) && !taken.has(profileSlug)) return profileSlug;
  const base = deriveBaseSlug(projectDir);
  if (!taken.has(base)) return base;
  const parentRaw = path.basename(path.dirname(path.resolve(projectDir)));
  const parentNorm = normalizeSlugSegment(parentRaw);
  if (parentNorm) {
    let withParent = truncateSlug(`${parentNorm}-${base}`, SLUG_MAX_LENGTH);
    if (withParent.startsWith("xn-")) withParent = truncateSlug("p-" + withParent, SLUG_MAX_LENGTH);
    if (RESERVED_SLUGS.has(withParent)) withParent = truncateSlug(withParent, SLUG_MAX_LENGTH - 4) + "-app";
    if (isValidSlug(withParent) && !taken.has(withParent)) return withParent;
  }
  for (let n = 2; n < 1e3; n++) {
    const suffix = `-${n}`;
    const candidate = truncateSlug(base, SLUG_MAX_LENGTH - suffix.length) + suffix;
    if (isValidSlug(candidate) && !taken.has(candidate)) return candidate;
  }
  throw new Error("\u65E0\u6CD5\u4E3A\u9879\u76EE\u5206\u914D\u4E0D\u51B2\u7A81\u7684\u77ED\u540D\uFF1A" + projectDir);
}

// ../schema/src/host/node-runtime.mjs
import { execFileSync } from "node:child_process";
import { accessSync, constants, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path2 from "node:path";
var MIN_NODE_VERSION = "22.13.0";
var PROBE_TIMEOUT_MS = 1500;
var SEMVER_VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/i;
var HOMEBREW_NODE_DIR_RE = /^node(?:@(\d+)(?:\.(\d+))?)?$/;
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
function parseNodeVersion(value) {
  if (typeof value !== "string") return null;
  const match = SEMVER_VERSION_RE.exec(value.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return { major, minor, patch, raw: `${major}.${minor}.${patch}` };
}
function compareNodeVersions(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}
function isSupportedNodeVersion(version, minVersion = MIN_NODE_VERSION) {
  const parsed = typeof version === "string" ? parseNodeVersion(version) : version ?? null;
  const minimum = parseNodeVersion(minVersion);
  if (!parsed || !minimum) return false;
  return compareNodeVersions(parsed, minimum) >= 0;
}
function normalizeComparablePath(targetPath, platform = process.platform) {
  const pathMod = platform === "win32" ? path2.win32 : path2.posix;
  let normalized = pathMod.resolve(targetPath);
  if (platform === process.platform) {
    try {
      normalized = realpathSync(normalized);
    } catch {
    }
  }
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}
function isSameOrInsideDir(excludedDir, targetDir, platform = process.platform) {
  const pathMod = platform === "win32" ? path2.win32 : path2.posix;
  const base = normalizeComparablePath(excludedDir, platform);
  const target = normalizeComparablePath(targetDir, platform);
  const rel = pathMod.relative(base, target);
  return rel === "" || !rel.startsWith("..") && !pathMod.isAbsolute(rel);
}
function resolveNeutralCwd(candidates = [], {
  excludeDir = null,
  fallbackDirs = [homedir(), tmpdir()],
  checkDir = isReadableDir,
  platform = process.platform
} = {}) {
  for (const candidate of [...candidates, ...fallbackDirs]) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    if (!checkDir(candidate)) continue;
    if (excludeDir && isSameOrInsideDir(excludeDir, candidate, platform)) continue;
    return candidate;
  }
  return void 0;
}
function isStandardNodeExecPath(execPath) {
  if (typeof execPath !== "string" || !execPath) return false;
  const base = path2.basename(execPath.replaceAll("\\", "/")).toLowerCase();
  return base === "node" || base === "node.exe";
}
function defaultCheckExecutable(candidate) {
  accessSync(candidate, constants.X_OK);
  return statSync(candidate).isFile();
}
function defaultListDir(dirPath) {
  try {
    return readdirSync(dirPath, { withFileTypes: true }).map((entry) => ({
      name: entry.name,
      isDirectory: entry.isDirectory() || entry.isSymbolicLink()
    }));
  } catch {
    return [];
  }
}
function defaultProbeNodeVersion(candidate, { cwd, env, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  try {
    const out = execFileSync(candidate, ["-v"], {
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      ...cwd ? { cwd } : {},
      ...env ? { env } : {}
    });
    return typeof out === "string" ? out.trim() : null;
  } catch {
    return null;
  }
}
function resolveEffectiveHome(env, platform, explicitHome) {
  if (typeof explicitHome === "string" && explicitHome.trim()) return explicitHome;
  if (platform === "win32") return env?.USERPROFILE || env?.HOME || homedir();
  return env?.HOME || homedir();
}
function uniqueNonEmptyStrings(items) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const item of items) {
    if (typeof item !== "string" || !item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}
function scanManagerVersionDirs(collected, listDir, { versionsRoot, manager, buildBinPath }) {
  if (!versionsRoot) return;
  for (const entry of listDir(versionsRoot)) {
    if (!entry.isDirectory || entry.name.startsWith(".")) continue;
    collected.push({
      cmd: buildBinPath(entry.name),
      how: `${manager}:${entry.name}`,
      hintVersion: parseNodeVersion(entry.name)
    });
  }
}
function collectWin32ManagerCandidates({ env, homeDir, listDir }) {
  const pathMod = path2.win32;
  const collected = [];
  const localAppData = env.LOCALAPPDATA || pathMod.join(homeDir, "AppData", "Local");
  const appData = env.APPDATA || pathMod.join(homeDir, "AppData", "Roaming");
  const voltaHome = env.VOLTA_HOME || pathMod.join(localAppData, "Volta");
  scanManagerVersionDirs(collected, listDir, {
    versionsRoot: pathMod.join(voltaHome, "tools", "image", "node"),
    manager: "volta",
    buildBinPath: (ver) => pathMod.join(voltaHome, "tools", "image", "node", ver, "node.exe")
  });
  const nvmHome = env.NVM_HOME || pathMod.join(appData, "nvm");
  scanManagerVersionDirs(collected, listDir, {
    versionsRoot: nvmHome,
    manager: "nvm",
    buildBinPath: (ver) => pathMod.join(nvmHome, ver, "node.exe")
  });
  for (const root of uniqueNonEmptyStrings([env.FNM_DIR, pathMod.join(appData, "fnm"), pathMod.join(localAppData, "fnm")])) {
    scanManagerVersionDirs(collected, listDir, {
      versionsRoot: pathMod.join(root, "node-versions"),
      manager: "fnm",
      buildBinPath: (ver) => pathMod.join(root, "node-versions", ver, "installation", "node.exe")
    });
  }
  for (const root of uniqueNonEmptyStrings([env.MISE_DATA_DIR, pathMod.join(localAppData, "mise")])) {
    scanManagerVersionDirs(collected, listDir, {
      versionsRoot: pathMod.join(root, "installs", "node"),
      manager: "mise",
      buildBinPath: (ver) => pathMod.join(root, "installs", "node", ver, "node.exe")
    });
  }
  return collected;
}
function collectPosixManagerCandidates({ env, homeDir, listDir }) {
  const pathMod = path2.posix;
  const collected = [];
  const voltaHome = env.VOLTA_HOME || pathMod.join(homeDir, ".volta");
  scanManagerVersionDirs(collected, listDir, {
    versionsRoot: pathMod.join(voltaHome, "tools", "image", "node"),
    manager: "volta",
    buildBinPath: (ver) => pathMod.join(voltaHome, "tools", "image", "node", ver, "bin", "node")
  });
  const nvmDir = env.NVM_DIR || pathMod.join(homeDir, ".nvm");
  scanManagerVersionDirs(collected, listDir, {
    versionsRoot: pathMod.join(nvmDir, "versions", "node"),
    manager: "nvm",
    buildBinPath: (ver) => pathMod.join(nvmDir, "versions", "node", ver, "bin", "node")
  });
  const fnmRoots = uniqueNonEmptyStrings([
    env.FNM_DIR,
    pathMod.join(homeDir, ".local", "share", "fnm"),
    pathMod.join(homeDir, "Library", "Application Support", "fnm"),
    pathMod.join(homeDir, ".fnm")
  ]);
  for (const root of fnmRoots) {
    scanManagerVersionDirs(collected, listDir, {
      versionsRoot: pathMod.join(root, "node-versions"),
      manager: "fnm",
      buildBinPath: (ver) => pathMod.join(root, "node-versions", ver, "installation", "bin", "node")
    });
  }
  const asdfDataDir = env.ASDF_DATA_DIR || pathMod.join(homeDir, ".asdf");
  scanManagerVersionDirs(collected, listDir, {
    versionsRoot: pathMod.join(asdfDataDir, "installs", "nodejs"),
    manager: "asdf",
    buildBinPath: (ver) => pathMod.join(asdfDataDir, "installs", "nodejs", ver, "bin", "node")
  });
  const miseRoots = uniqueNonEmptyStrings([
    env.MISE_DATA_DIR,
    env.XDG_DATA_HOME ? pathMod.join(env.XDG_DATA_HOME, "mise") : void 0,
    pathMod.join(homeDir, ".local", "share", "mise")
  ]);
  for (const root of miseRoots) {
    scanManagerVersionDirs(collected, listDir, {
      versionsRoot: pathMod.join(root, "installs", "node"),
      manager: "mise",
      buildBinPath: (ver) => pathMod.join(root, "installs", "node", ver, "bin", "node")
    });
  }
  const nodenvRoot = env.NODENV_ROOT || pathMod.join(homeDir, ".nodenv");
  scanManagerVersionDirs(collected, listDir, {
    versionsRoot: pathMod.join(nodenvRoot, "versions"),
    manager: "nodenv",
    buildBinPath: (ver) => pathMod.join(nodenvRoot, "versions", ver, "bin", "node")
  });
  const nPrefix = env.N_PREFIX || "/usr/local";
  scanManagerVersionDirs(collected, listDir, {
    versionsRoot: pathMod.join(nPrefix, "n", "versions", "node"),
    manager: "n",
    buildBinPath: (ver) => pathMod.join(nPrefix, "n", "versions", "node", ver, "bin", "node")
  });
  for (const optDir of ["/opt/homebrew/opt", "/usr/local/opt"]) {
    for (const entry of listDir(optDir)) {
      if (!entry.isDirectory) continue;
      const match = HOMEBREW_NODE_DIR_RE.exec(entry.name);
      if (!match) continue;
      const hintVersion = match[1] ? { major: Number(match[1]), minor: match[2] !== void 0 ? Number(match[2]) : 999, patch: 0, raw: `${match[1]}.${match[2] ?? "0"}.0` } : null;
      collected.push({ cmd: pathMod.join(optDir, entry.name, "bin", "node"), how: `homebrew:${entry.name}`, hintVersion });
    }
  }
  return collected;
}
function collectSystemDirCandidates({ env, platform, homeDir }) {
  const pathMod = platform === "win32" ? path2.win32 : path2.posix;
  if (platform === "win32") {
    const dirs = uniqueNonEmptyStrings([
      pathMod.join(env.ProgramFiles || "C:\\Program Files", "nodejs"),
      pathMod.join(env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "nodejs"),
      env.LOCALAPPDATA ? pathMod.join(env.LOCALAPPDATA, "Programs", "nodejs") : null,
      pathMod.join(homeDir, "scoop", "apps", "nodejs", "current"),
      pathMod.join(homeDir, "scoop", "apps", "nodejs-lts", "current")
    ]);
    return dirs.map((dir) => ({ cmd: pathMod.join(dir, "node.exe"), how: `system:${dir}`, hintVersion: null }));
  }
  return ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map((dir) => ({
    cmd: pathMod.join(dir, "node"),
    how: `system:${dir}`,
    hintVersion: null
  }));
}
function sortCandidatesByHintDesc(list) {
  return [...list].sort((a, b) => {
    if (a.hintVersion && b.hintVersion) return compareNodeVersions(b.hintVersion, a.hintVersion);
    if (a.hintVersion) return -1;
    if (b.hintVersion) return 1;
    return a.cmd.localeCompare(b.cmd);
  });
}
function findSystemNode({
  execPath = process.execPath,
  versions = process.versions,
  env = process.env,
  platform = process.platform,
  homeDir,
  cwd,
  minVersion = MIN_NODE_VERSION,
  checkExecutable = defaultCheckExecutable,
  probeVersion = defaultProbeNodeVersion,
  listDir = defaultListDir
} = {}) {
  const versionRec = (
    /** @type {Record<string, unknown>} */
    versions ?? {}
  );
  const isElectron = Boolean(versionRec.electron);
  const isBun = Boolean(versionRec.bun);
  const rejected = { highest: null };
  const recordRejected = (cmd, how, parsed) => {
    if (!rejected.highest || compareNodeVersions(parsed, rejected.highest.version) > 0) {
      rejected.highest = { cmd, how, version: parsed };
    }
  };
  if (!isElectron && !isBun && isStandardNodeExecPath(execPath)) {
    const rawCurrentVersion = typeof versionRec.node === "string" ? versionRec.node : null;
    if (!rawCurrentVersion || isSupportedNodeVersion(rawCurrentVersion, minVersion)) {
      return { cmd: execPath, env: {}, how: "execPath" };
    }
    const parsedCurrent = parseNodeVersion(rawCurrentVersion);
    if (parsedCurrent) recordRejected(execPath, "execPath", parsedCurrent);
  }
  const effectiveEnv = env ?? {};
  const effectiveHome = resolveEffectiveHome(effectiveEnv, platform, homeDir);
  const probeCwd = resolveNeutralCwd([cwd, effectiveHome], { platform });
  const probeEnv = { ...effectiveEnv };
  delete probeEnv.ELECTRON_RUN_AS_NODE;
  const pathMod = platform === "win32" ? path2.win32 : path2.posix;
  const rawPath = effectiveEnv.PATH ?? (platform === "win32" ? effectiveEnv.Path : "") ?? "";
  const pathDirs = rawPath.split(platform === "win32" ? ";" : ":").map((dir) => dir.trim()).filter(Boolean);
  const binNames = platform === "win32" ? ["node.exe", "node"] : ["node"];
  const seen = /* @__PURE__ */ new Set();
  const tryCandidate = (candidate, how) => {
    const normalized = pathMod.normalize(candidate);
    const key = platform === "win32" ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) return null;
    seen.add(key);
    let executable = false;
    try {
      executable = Boolean(checkExecutable(candidate));
    } catch {
      executable = false;
    }
    if (!executable) return null;
    const parsed = parseNodeVersion(probeVersion(candidate, { cwd: probeCwd, env: probeEnv }));
    if (!parsed) return null;
    if (isSupportedNodeVersion(parsed, minVersion)) return { cmd: candidate, env: {}, how };
    recordRejected(candidate, how, parsed);
    return null;
  };
  for (const dir of pathDirs) {
    for (const binName of binNames) {
      const hit = tryCandidate(pathMod.join(dir, binName), `PATH:${dir}`);
      if (hit) return hit;
    }
  }
  const rawManagers = platform === "win32" ? collectWin32ManagerCandidates({ env: effectiveEnv, homeDir: effectiveHome, listDir }) : collectPosixManagerCandidates({ env: effectiveEnv, homeDir: effectiveHome, listDir });
  const managerCandidates = sortCandidatesByHintDesc(rawManagers);
  const belowMinManagers = [];
  for (const item of managerCandidates) {
    if (!item.hintVersion || isSupportedNodeVersion(item.hintVersion, minVersion)) {
      const hit = tryCandidate(item.cmd, item.how);
      if (hit) return hit;
    } else {
      belowMinManagers.push(item);
    }
  }
  for (const item of collectSystemDirCandidates({ env: effectiveEnv, platform, homeDir: effectiveHome })) {
    const hit = tryCandidate(item.cmd, item.how);
    if (hit) return hit;
  }
  if (isElectron) {
    const electronNodeVersion = typeof versionRec.node === "string" ? versionRec.node : null;
    if (!electronNodeVersion || isSupportedNodeVersion(electronNodeVersion, minVersion)) {
      return { cmd: execPath, env: { ELECTRON_RUN_AS_NODE: "1" }, how: "execPath+ELECTRON_RUN_AS_NODE" };
    }
    const parsedElectron = parseNodeVersion(electronNodeVersion);
    if (parsedElectron) recordRejected(execPath, "electron", parsedElectron);
  }
  for (const item of belowMinManagers) {
    if (rejected.highest && item.hintVersion && compareNodeVersions(item.hintVersion, rejected.highest.version) <= 0) break;
    const hit = tryCandidate(item.cmd, item.how);
    if (hit) return hit;
    if (rejected.highest && item.hintVersion && compareNodeVersions(rejected.highest.version, item.hintVersion) >= 0) break;
  }
  if (rejected.highest) {
    throw new Error(
      `\u672A\u627E\u5230\u7CFB\u7EDF node \u53EF\u6267\u884C\u6587\u4EF6\u6216\u7248\u672C\u8FC7\u4F4E\uFF1A\u5DF2\u68C0\u6D4B\u5230\u6700\u9AD8\u7248\u672C v${rejected.highest.version.raw}\uFF08${rejected.highest.cmd}\uFF09\uFF0C\u8981\u6C42 Node.js >= ${minVersion}\uFF08\u5F53\u524D\u5BBF\u4E3B ${execPath || "unknown"}\uFF09\uFF0C\u8BF7\u5B89\u88C5 Node.js >= ${minVersion} \u5E76\u786E\u4FDD node \u5728 PATH \u4E2D\u3002`
    );
  }
  throw new Error(
    `\u672A\u627E\u5230\u7CFB\u7EDF node \u53EF\u6267\u884C\u6587\u4EF6\uFF08\u8981\u6C42 Node.js >= ${minVersion}\uFF0C\u5F53\u524D\u5BBF\u4E3B ${execPath || "unknown"} \u975E\u6807\u51C6 Node \u8FD0\u884C\u65F6\uFF09\uFF0C\u8BF7\u5B89\u88C5 Node.js >= ${minVersion} \u5E76\u786E\u4FDD node \u5728 PATH \u4E2D\u3002`
  );
}

// ../schema/src/host/process.mjs
import { execFile as execFile2 } from "node:child_process";
import { statSync as statSync2 } from "node:fs";
import { lstat as lstat2, readFile as readFile2 } from "node:fs/promises";
import http from "node:http";
import path3 from "node:path";
import { promisify as promisify2 } from "node:util";
var execFileAsync2 = promisify2(execFile2);
var VALUE_NODE_FLAGS = /* @__PURE__ */ new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--env-file",
  "--env-file-if-optional",
  "-C",
  "--conditions",
  "--input-type",
  "--title",
  "--redirect-warnings",
  "--diagnostic-dir",
  "--report-dir",
  "--heapsnapshot-signal",
  "--watch-path",
  "--disable-proto",
  "--openssl-config",
  "--icu-data-dir",
  "--cpu-prof-dir",
  "--cpu-prof-name",
  "--heap-prof-dir",
  "--heap-prof-name",
  "--permission-fs-read",
  "--permission-fs-write",
  "--allow-fs-read",
  "--allow-fs-write"
]);
var ENTRY_SUFFIX_RE = /(?:^|\/)(?:packages\/server\/(?:(?:src|dist)\/)?server\.mjs|runtime\/(?:(?:current|releases\/[^/]+)\/)?server\/server\.mjs)$/;
var LEGACY_ENTRY_SUFFIX_RE = /(?:^|\/)(?:packages\/server\/(?:(?:src|dist)\/)?server\.mjs|runtime\/(?:(?:current|releases\/[^/]+)\/)?server\/server\.mjs|server\/probe-server\.mjs)$/;
var CANVAS_HOSTNAME = "miyoo.localhost";
function normalizeSlashes(value) {
  return value.replaceAll("\\", "/");
}
function isExistingFileSync(filePath) {
  try {
    return statSync2(filePath).isFile();
  } catch {
    return false;
  }
}
function isNonScriptNodeFlag(tok) {
  if (/^--(?:eval|print|check|help|version|interactive)(?:=|$)/.test(tok)) return true;
  if (tok.startsWith("-") && !tok.startsWith("--") && /[epchvi]/.test(tok.slice(1))) return true;
  return false;
}
function isNodeExecutable(execPath, envText = "") {
  if (!execPath) return false;
  const base = path3.basename(execPath).toLowerCase();
  if (base === "node" || base === "node.exe") return true;
  const hasElectronRunAsNode = typeof envText === "string" && /(?:^|[\s\0])ELECTRON_RUN_AS_NODE=(?:1|true)(?:$|[\s\0])/i.test(envText);
  if (!hasElectronRunAsNode) return false;
  return Boolean(process.versions.electron && execPath === process.execPath) || /electron|orca|\.app\/Contents\//i.test(normalizeSlashes(execPath));
}
function matchesKnownEntry(scriptPath, allowLegacyProbe) {
  const re = allowLegacyProbe ? LEGACY_ENTRY_SUFFIX_RE : ENTRY_SUFFIX_RE;
  return re.test(normalizeSlashes(scriptPath));
}
function scriptFromArgv(argv) {
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok) continue;
    if (tok === "--") return argv[i + 1] ?? null;
    if (tok === "-") return null;
    if (tok.startsWith("-")) {
      if (isNonScriptNodeFlag(tok)) return null;
      if (!tok.includes("=") && VALUE_NODE_FLAGS.has(tok)) i++;
      continue;
    }
    return tok;
  }
  return null;
}
function restAfterExecPath(argsLine, execPath) {
  if (!argsLine) return "";
  if (execPath && argsLine === execPath) return "";
  if (execPath && argsLine.startsWith(execPath + " ")) {
    return argsLine.slice(execPath.length + 1).trimStart();
  }
  const base = execPath ? path3.basename(execPath) : "";
  if (base && argsLine.startsWith(base + " ")) {
    return argsLine.slice(base.length + 1).trimStart();
  }
  const firstSpace = argsLine.search(/\s/);
  return firstSpace === -1 ? "" : argsLine.slice(firstSpace + 1).trimStart();
}
function scriptRemainderFromArgsLine(argsLine, execPath) {
  let rest = restAfterExecPath(argsLine, execPath);
  while (rest.length > 0) {
    if (!rest.startsWith("-")) return rest;
    const spaceIdx = rest.search(/\s/);
    const tok = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
    if (tok === "--") return spaceIdx === -1 ? "" : rest.slice(spaceIdx + 1).trimStart();
    if (tok === "-" || isNonScriptNodeFlag(tok)) return "";
    rest = spaceIdx === -1 ? "" : rest.slice(spaceIdx + 1).trimStart();
    if (!tok.includes("=") && VALUE_NODE_FLAGS.has(tok)) {
      const valSpace = rest.search(/\s/);
      rest = valSpace === -1 ? "" : rest.slice(valSpace + 1).trimStart();
    }
  }
  return "";
}
function matchCanvasServerCommand({ execPath, argsLine, argv, envText = "", allowLegacyProbe = false }) {
  const binary = execPath || argv?.[0] || "";
  if (!isNodeExecutable(binary, envText)) return false;
  if (Array.isArray(argv) && argv.length > 1) {
    const script = scriptFromArgv(argv);
    return Boolean(script && matchesKnownEntry(script, allowLegacyProbe));
  }
  if (typeof argsLine !== "string" || !argsLine.trim()) return false;
  const remainder = scriptRemainderFromArgsLine(argsLine.trim(), binary);
  if (!remainder) return false;
  const firstTok = remainder.split(/\s+/, 1)[0];
  if (matchesKnownEntry(firstTok, allowLegacyProbe)) return true;
  const suffixFinder = allowLegacyProbe ? /(?:server\.mjs|probe-server\.mjs)(?=\s|$)/g : /server\.mjs(?=\s|$)/g;
  for (const match of remainder.matchAll(suffixFinder)) {
    const candidate = remainder.slice(0, match.index + match[0].length);
    if (matchesKnownEntry(candidate, allowLegacyProbe) && isExistingFileSync(candidate)) {
      return true;
    }
  }
  return false;
}
function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || /** @type {number} */
  pid <= 0) return false;
  try {
    process.kill(
      /** @type {number} */
      pid,
      0
    );
    return true;
  } catch (error) {
    return (
      /** @type {NodeJS.ErrnoException} */
      error?.code === "EPERM"
    );
  }
}
function portFromOrigin(origin, fallback = DEFAULT_SERVER_PORT) {
  if (!origin) return fallback;
  try {
    return Number(new URL(origin).port) || fallback;
  } catch {
    return fallback;
  }
}
async function lockFileExists(port = DEFAULT_SERVER_PORT, miyooHomeDir) {
  try {
    await lstat2(lockFilePath(port, miyooHomeDir));
    return true;
  } catch {
    return false;
  }
}
async function readServerLock(port = DEFAULT_SERVER_PORT, miyooHomeDir) {
  try {
    return JSON.parse(await readFile2(lockFilePath(port, miyooHomeDir), "utf8"));
  } catch {
    return null;
  }
}
async function readLegacyServerLock(miyooHomeDir) {
  try {
    return JSON.parse(await readFile2(legacyLockFilePath(miyooHomeDir), "utf8"));
  } catch {
    return null;
  }
}
function localRequest(origin, pathname, { method = "GET", headers = {}, body, hostHeader, timeoutMs = 1500 } = {}) {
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
    const connectHost = parsed.hostname === "localhost" || parsed.hostname.endsWith(".localhost") ? "127.0.0.1" : parsed.hostname;
    const payload = body === void 0 || typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    const reqHeaders = { Host: hostHeader ?? parsed.host, ...headers };
    if (payload !== void 0 && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === "content-type")) {
      reqHeaders["Content-Type"] = "application/json";
    }
    const req = http.request({
      agent: false,
      host: connectHost,
      port: Number(parsed.port) || 80,
      path: parsed.pathname + parsed.search,
      method,
      headers: reqHeaders
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
        }
        finish({ status: res.statusCode, json, text });
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish(null);
    });
    req.on("error", () => finish(null));
    req.end(payload);
  });
}
async function fetchServerStatus(origin, { timeoutMs = 1500 } = {}) {
  const res = await localRequest(origin, "/api/status", { timeoutMs });
  return res?.status === 200 ? (
    /** @type {ServerStatusPayload | null} */
    res.json
  ) : null;
}
async function isCanvasServerPid(pid, { allowLegacyProbe = false } = {}) {
  if (!pidAlive(pid)) return false;
  if (process.platform === "linux") {
    try {
      const rawCmdline = await readFile2(`/proc/${pid}/cmdline`);
      const argv = rawCmdline.toString("utf8").split("\0");
      if (argv.length && argv.at(-1) === "") argv.pop();
      const rawEnv = await ignoreExpectedError(() => readFile2(`/proc/${pid}/environ`, "utf8"), ["ENOENT", "EACCES", "EPERM", "ESRCH"], "");
      return matchCanvasServerCommand({ execPath: argv[0], argv, envText: rawEnv, allowLegacyProbe });
    } catch {
    }
  }
  if (process.platform === "win32") {
    try {
      const { stdout } = await execFileAsync2(
        "powershell.exe",
        ["-NoProfile", "-Command", `Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" | Select-Object ExecutablePath,CommandLine | ConvertTo-Json -Compress`],
        { timeout: 3e3 }
      );
      const info = JSON.parse(stdout || "null");
      if (!info?.CommandLine) return false;
      return matchCanvasServerCommand({ execPath: info.ExecutablePath, argsLine: info.CommandLine, allowLegacyProbe });
    } catch {
      return false;
    }
  }
  try {
    const [{ stdout: commOut }, { stdout: argsOut }] = await Promise.all([
      execFileAsync2("ps", ["-ww", "-p", String(pid), "-o", "comm="], { timeout: 2e3 }),
      execFileAsync2("ps", ["-ww", "-p", String(pid), "-o", "args="], { timeout: 2e3 })
    ]);
    const execPath = commOut.trim();
    const argsLine = argsOut.trim();
    if (!execPath || !argsLine) return false;
    let envText = "";
    const base = path3.basename(execPath).toLowerCase();
    if (base !== "node" && base !== "node.exe") {
      let envOut = "";
      try {
        const res = await execFileAsync2("ps", ["-ww", "-E", "-p", String(pid), "-o", "command="], { timeout: 2e3 });
        envOut = res.stdout.trim();
      } catch {
        envOut = "";
      }
      if (envOut.startsWith(argsLine)) {
        envText = envOut.slice(argsLine.length);
      }
    }
    return matchCanvasServerCommand({ execPath, argsLine, envText, allowLegacyProbe });
  } catch {
    return false;
  }
}
function canvasOriginFor(port, hostname = CANVAS_HOSTNAME) {
  return `http://${hostname}:${port}`;
}
function statusMatchesTargetPort(status, targetPort) {
  if (!status || typeof status !== "object") return false;
  return status.port === targetPort;
}
function isValidStatusPayload(status) {
  return Boolean(status?.ok && Number.isSafeInteger(status.pid));
}

// ../schema/src/host/project-stage.mjs
var PROJECT_STAGES = Object.freeze(["todo", "in-progress", "in-review", "done"]);
var DEFAULT_PROJECT_STAGE = "in-progress";
var PROJECT_STAGE_SET = new Set(PROJECT_STAGES);
function isValidProjectStage(stage) {
  return typeof stage === "string" && PROJECT_STAGE_SET.has(stage);
}
function normalizeProjectStage(stage) {
  return isValidProjectStage(stage) ? (
    /** @type {string} */
    stage
  ) : DEFAULT_PROJECT_STAGE;
}
function normalizeStageOrder(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// ../schema/src/host/registry.mjs
import { randomBytes } from "node:crypto";
import { accessSync as accessSync2, constants as constants2 } from "node:fs";
import { link, lstat as lstat4, mkdir, readFile as readFile3, readlink, realpath as realpath3, rename, stat as stat2, unlink, writeFile } from "node:fs/promises";
import path5 from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// ../schema/src/uuid.mjs
var PROJECT_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isValidProjectUuid(value) {
  return typeof value === "string" && PROJECT_UUID_PATTERN.test(value.trim());
}

// ../schema/src/host/registry-relocation.mjs
import { lstat as lstat3, realpath as realpath2 } from "node:fs/promises";
import path4 from "node:path";
var FS_MISSING_CODES = ["ENOENT", "ENOTDIR"];
async function resolveValidatedManagedProfileDir(candidateDir, miyooHomeDir) {
  if (!candidateDir || typeof candidateDir !== "string" || !candidateDir.trim() || !path4.isAbsolute(candidateDir)) return null;
  const projectsRoot = path4.resolve(miyooHome(miyooHomeDir), "projects");
  const projectsRootReal = await ignoreExpectedError(() => realpath2(projectsRoot), FS_MISSING_CODES, null);
  if (!projectsRootReal) return null;
  const resolved = path4.resolve(candidateDir);
  if (!isManagedProfileDir(resolved, miyooHomeDir) && !within(projectsRootReal, resolved)) return null;
  if (resolved === projectsRoot || resolved === projectsRootReal) return null;
  const info = await ignoreExpectedError(() => lstat3(resolved), FS_MISSING_CODES, null);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return null;
  const candidateReal = await ignoreExpectedError(() => realpath2(resolved), FS_MISSING_CODES, null);
  if (!candidateReal || candidateReal === projectsRootReal || !within(projectsRootReal, candidateReal)) return null;
  return candidateReal;
}
async function resolveRelocatedRecentProjectWithDeps({
  projectDir,
  projectUuid = null,
  miyooHomeDir,
  readRecentProjects: readRecentProjects2,
  readCanvasMeta: readCanvasMeta2,
  samePath: samePath2
}) {
  if (!projectDir || typeof projectDir !== "string" || !projectDir.trim()) return null;
  const resolvedProjectDir = await ignoreExpectedError(() => realpath2(projectDir), FS_MISSING_CODES, path4.resolve(projectDir));
  const existing = await readRecentProjects2({ miyooHomeDir });
  for (const item of existing.projects) {
    if (await samePath2(item.projectDir, resolvedProjectDir)) {
      const profileDir = await resolveValidatedManagedProfileDir(item.profileDir, miyooHomeDir);
      return { entry: item, profileDir, slug: item.slug ?? null, matchedBy: (
        /** @type {const} */
        "path"
      ) };
    }
  }
  const normalizedUuid = isValidProjectUuid(projectUuid) ? projectUuid.trim().toLowerCase() : (await readCanvasMeta2(resolvedProjectDir)).projectUuid;
  if (!normalizedUuid) return null;
  for (const item of existing.projects) {
    if (item.projectUuid !== normalizedUuid) continue;
    if (await hasValidCanvasProject(item.projectDir)) continue;
    const profileDir = await resolveValidatedManagedProfileDir(item.profileDir, miyooHomeDir);
    return { entry: item, profileDir, slug: item.slug ?? null, matchedBy: (
      /** @type {const} */
      "projectUuid"
    ) };
  }
  return null;
}

// ../schema/src/host/registry.mjs
var RECENT_PROJECTS_VERSION = 1;
var MAX_RECENT_PROJECTS = 20;
var REGISTRY_LOCK_TIMEOUT_MS = 6e3;
var REGISTRY_LOCK_STALE_MS = 4e3;
var FS_MISSING_CODES2 = ["ENOENT", "ENOTDIR"];
var recentWriteQueue = Promise.resolve();
function logUnexpected(label, error) {
  console.error(`[miyoo-control-registry] ${label}: ${redactHostText(formatErrorMessage(error))}`);
}
async function unlinkQuietly(filePath, label) {
  await disposeQuietly(() => unlink(filePath), (error) => {
    if (!isExpectedErrorCode(error, ["ENOENT"])) logUnexpected(label, error);
  });
}
async function readJsonFileOptional(filePath, label) {
  try {
    const raw = await ignoreExpectedError(() => readFile3(filePath, "utf8"), FS_MISSING_CODES2, null);
    if (raw === null) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (
      /** @type {Record<string, unknown>} */
      parsed
    ) : null;
  } catch (error) {
    if (error instanceof SyntaxError) {
      logUnexpected(`${label} JSON \u635F\u574F`, error);
      return null;
    }
    throw error;
  }
}
var LockLostError = class extends Error {
  constructor() {
    super("\u767B\u8BB0\u8868\u9501\u5DF2\u88AB\u5176\u4ED6\u8FDB\u7A0B\u63A5\u7BA1");
    this.name = "LockLostError";
  }
};
function resolveRepoExampleDirs() {
  const candidates = [
    fileURLToPath(new URL("../../../../assets/starter-project/", import.meta.url)),
    fileURLToPath(new URL("../../../assets/starter-project/", import.meta.url)),
    fileURLToPath(new URL("../../../server/test/fixtures/schema-v0/", import.meta.url)),
    fileURLToPath(new URL("../test/fixtures/schema-v0/", import.meta.url))
  ];
  const existing = candidates.filter((dir) => {
    try {
      accessSync2(path5.join(dir, "canvas", "canvas.json"), constants2.R_OK);
      return true;
    } catch (error) {
      if (!isExpectedErrorCode(error, FS_MISSING_CODES2)) logUnexpected("\u68C0\u67E5\u793A\u4F8B\u76EE\u5F55\u53EF\u8BFB\u6027\u5931\u8D25", error);
      return false;
    }
  });
  return existing.length ? existing : candidates;
}
async function samePath(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  try {
    return await realpath3(a) === await realpath3(b);
  } catch (error) {
    if (!isExpectedErrorCode(error, FS_MISSING_CODES2)) logUnexpected("\u89C4\u8303\u5316\u8DEF\u5F84\u5931\u8D25\uFF0C\u56DE\u9000 resolve \u6BD4\u8F83", error);
    return path5.resolve(a) === path5.resolve(b);
  }
}
var PLUGIN_EXAMPLE_PATH_RE = /(?:^|\/)plugins\/zhoujieh\.miyoo-(?:ux-)?canvas\/[^/]+\/(?:examples|assets\/starter-project)(?:\/|$)/i;
var miyooPluginIds = /* @__PURE__ */ new Set(["miyoo-canvas", "miyoo-ux-canvas"]);
var BUNDLED_EXAMPLE_SUBDIR = "schema-v0";
var BUNDLED_STARTER_SUBDIR = "starter-project";
var cachedInstalledPluginRoot;
async function readInstalledPluginRoot() {
  if (cachedInstalledPluginRoot !== void 0) return cachedInstalledPluginRoot;
  for (const rel of ["./version.json", "../version.json"]) {
    try {
      const parsed = await readJsonFileOptional(fileURLToPath(new URL(rel, import.meta.url)), "\u8BFB\u53D6\u63D2\u4EF6\u7248\u672C\u4FE1\u606F");
      if (typeof parsed?.pluginRoot === "string" && parsed.pluginRoot.trim()) {
        cachedInstalledPluginRoot = parsed.pluginRoot.trim();
        return cachedInstalledPluginRoot;
      }
    } catch (error) {
      if (!isExpectedErrorCode(error, FS_MISSING_CODES2)) logUnexpected("\u8BFB\u53D6\u63D2\u4EF6\u6839\u76EE\u5F55\u5931\u8D25", error);
    }
  }
  cachedInstalledPluginRoot = null;
  return null;
}
async function hasBundledPluginExampleMarker(targetPath) {
  const resolvedTarget = path5.resolve(targetPath);
  const baseName = path5.basename(resolvedTarget);
  const parentDir = path5.dirname(resolvedTarget);
  const parentName = path5.basename(parentDir);
  if (baseName === BUNDLED_STARTER_SUBDIR && parentName === "assets") {
    const pluginDir2 = path5.dirname(parentDir);
    if (pluginDir2 === parentDir) return false;
    try {
      const parsed = await readJsonFileOptional(path5.join(pluginDir2, "orca-plugin.json"), "\u8BFB\u53D6\u63D2\u4EF6\u6E05\u5355");
      return typeof parsed?.id === "string" && miyooPluginIds.has(parsed.id);
    } catch (error) {
      if (!isExpectedErrorCode(error, FS_MISSING_CODES2)) logUnexpected("\u68C0\u67E5\u5185\u7F6E\u793A\u4F8B\u6E05\u5355\u5931\u8D25", error);
      return false;
    }
  }
  if (baseName !== BUNDLED_EXAMPLE_SUBDIR || parentName !== "examples") return false;
  const pluginDir = path5.dirname(parentDir);
  if (pluginDir === parentDir) return false;
  if (await ignoreExpectedError(() => lstat4(path5.join(pluginDir, ".git")), FS_MISSING_CODES2, null)) return false;
  try {
    const parsed = await readJsonFileOptional(path5.join(pluginDir, "orca-plugin.json"), "\u8BFB\u53D6\u63D2\u4EF6\u6E05\u5355");
    return typeof parsed?.id === "string" && miyooPluginIds.has(parsed.id);
  } catch (error) {
    if (!isExpectedErrorCode(error, FS_MISSING_CODES2)) logUnexpected("\u68C0\u67E5\u5185\u7F6E\u793A\u4F8B\u6E05\u5355\u5931\u8D25", error);
    return false;
  }
}
async function isBuiltinExampleProject(projectDir, { pluginRoot } = {}) {
  if (!projectDir || typeof projectDir !== "string" || !projectDir.trim()) return false;
  const rawResolved = path5.resolve(projectDir);
  const realResolved = await ignoreExpectedError(() => realpath3(projectDir), FS_MISSING_CODES2, null);
  const linkResolved = realResolved ? null : await ignoreExpectedError(
    () => readlink(rawResolved).then((target) => path5.resolve(path5.dirname(rawResolved), target)),
    ["ENOENT", "EINVAL", "ENOTDIR"],
    null
  );
  const pathsToCheck = [rawResolved];
  for (const resolved of [realResolved, linkResolved]) {
    if (resolved && !pathsToCheck.includes(resolved)) pathsToCheck.push(resolved);
  }
  for (const p of pathsToCheck) {
    if (PLUGIN_EXAMPLE_PATH_RE.test(normalizeSlashes(p))) return true;
  }
  const candidates = [...resolveRepoExampleDirs()];
  const installedRoot = await readInstalledPluginRoot();
  for (const root of [pluginRoot, installedRoot]) {
    if (typeof root === "string" && root.trim()) {
      const trimmedRoot = root.trim();
      candidates.push(
        path5.join(trimmedRoot, "assets", BUNDLED_STARTER_SUBDIR),
        path5.join(trimmedRoot, "examples", BUNDLED_EXAMPLE_SUBDIR),
        path5.join(trimmedRoot, "packages", "server", "test", "fixtures", BUNDLED_EXAMPLE_SUBDIR)
      );
    }
  }
  for (const candidate of candidates) {
    if (await samePath(projectDir, candidate)) return true;
  }
  for (const p of pathsToCheck) {
    if (await hasBundledPluginExampleMarker(p)) return true;
  }
  return false;
}
async function readProfileSlug(profileDir) {
  if (!profileDir) return null;
  try {
    const parsed = await readJsonFileOptional(path5.join(profileDir, "profile.json"), "\u8BFB\u53D6\u9879\u76EE profile.json");
    return isValidSlug(parsed?.slug) ? parsed.slug : null;
  } catch (error) {
    if (!isExpectedErrorCode(error, FS_MISSING_CODES2)) logUnexpected("\u8BFB\u53D6\u9879\u76EE\u77ED\u540D\u5931\u8D25", error);
    return null;
  }
}
var normalizeIteration = (value) => typeof value === "string" && value.trim() ? value.trim() : null;
async function readCanvasMeta(projectDir) {
  if (!projectDir) return { title: null, iteration: null, projectUuid: null };
  try {
    const parsed = await readJsonFileOptional(path5.join(projectDir, "canvas", "canvas.json"), "\u8BFB\u53D6\u9879\u76EE canvas.json");
    return {
      title: typeof parsed?.title === "string" && parsed.title.trim() ? parsed.title.trim() : null,
      iteration: normalizeIteration(parsed?.iteration),
      projectUuid: isValidProjectUuid(parsed?.projectUuid) ? parsed.projectUuid.trim().toLowerCase() : null
    };
  } catch (error) {
    if (!isExpectedErrorCode(error, FS_MISSING_CODES2)) logUnexpected("\u8BFB\u53D6\u9879\u76EE\u6807\u9898\u5931\u8D25", error);
    return { title: null, iteration: null, projectUuid: null };
  }
}
async function tryAcquireLockFile(lockFile, owner) {
  const candidate = `${lockFile}.${owner.token}.tmp`;
  await writeFile(candidate, JSON.stringify(owner), { flag: "wx", mode: 384 });
  try {
    await link(candidate, lockFile);
    return true;
  } catch (error) {
    if (
      /** @type {NodeJS.ErrnoException} */
      error?.code !== "EEXIST"
    ) throw error;
    return false;
  } finally {
    await unlinkQuietly(candidate, "\u6E05\u7406\u4E34\u65F6\u9501\u6587\u4EF6\u5931\u8D25");
  }
}
async function readLockSnapshot(lockFile) {
  const info = await ignoreExpectedError(() => lstat4(lockFile), FS_MISSING_CODES2, null);
  if (!info) return null;
  const raw = await ignoreExpectedError(() => readFile3(lockFile, "utf8"), FS_MISSING_CODES2, "");
  let parsed = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch (error) {
    if (!(error instanceof SyntaxError)) logUnexpected("\u89E3\u6790\u767B\u8BB0\u8868\u9501\u5FEB\u7167\u5931\u8D25", error);
    parsed = null;
  }
  const staleByPid = Number.isSafeInteger(parsed?.pid) && !pidAlive(parsed?.pid);
  const createdAt = typeof parsed?.createdAt === "number" ? parsed.createdAt : NaN;
  const staleByTime = Number.isFinite(createdAt) ? Date.now() - createdAt > REGISTRY_LOCK_STALE_MS : Date.now() - info.mtimeMs > 2e3;
  const token = typeof parsed?.token === "string" && parsed.token ? parsed.token : null;
  return {
    raw,
    token,
    stale: staleByPid || staleByTime,
    guardKey: token || `corrupt-${Math.floor(info.mtimeMs)}`
  };
}
async function reclaimStaleLock(lockFile) {
  const snap = await readLockSnapshot(lockFile);
  if (!snap || !snap.stale) return false;
  const guard = `${lockFile}.reap.${snap.guardKey}`;
  const reaper = { pid: process.pid, createdAt: Date.now(), token: randomBytes(12).toString("hex") };
  if (!await tryAcquireLockFile(guard, reaper)) {
    const guardSnap = await readLockSnapshot(guard);
    if (guardSnap?.stale) await unlinkQuietly(guard, "\u6E05\u7406\u8FC7\u671F\u56DE\u6536\u5B88\u536B\u9501\u5931\u8D25");
    return false;
  }
  try {
    const current = await readLockSnapshot(lockFile);
    if (!current || current.raw !== snap.raw || !current.stale) return false;
    await unlinkQuietly(lockFile, "\u6E05\u7406\u8FC7\u671F\u767B\u8BB0\u8868\u9501\u5931\u8D25");
    return true;
  } finally {
    await unlinkQuietly(guard, "\u6E05\u7406\u56DE\u6536\u5B88\u536B\u9501\u5931\u8D25");
  }
}
async function withRegistryLock(miyooHomeDir, fn) {
  const file = recentProjectsFilePath(miyooHomeDir);
  const lockFile = file + ".lock";
  await mkdir(path5.dirname(file), { recursive: true });
  const deadline = performance.now() + REGISTRY_LOCK_TIMEOUT_MS;
  while (true) {
    const token = randomBytes(12).toString("hex");
    let acquired = false;
    while (!acquired) {
      if (await tryAcquireLockFile(lockFile, { pid: process.pid, createdAt: Date.now(), token })) {
        acquired = true;
        break;
      }
      if (await reclaimStaleLock(lockFile)) continue;
      if (performance.now() >= deadline) throw new Error("\u7B49\u5F85\u9879\u76EE\u767B\u8BB0\u8868\u9501\u8D85\u65F6");
      await delay(15 + Math.floor(Math.random() * 15));
    }
    const verifyLock = async () => {
      const held = await readJsonFileOptional(lockFile, "\u6821\u9A8C\u767B\u8BB0\u8868\u9501");
      return held?.token === token;
    };
    try {
      return await fn({ verifyLock });
    } catch (error) {
      if (error instanceof LockLostError && performance.now() < deadline) {
        await delay(10 + Math.floor(Math.random() * 15));
        continue;
      }
      throw error;
    } finally {
      if (await verifyLock()) await unlinkQuietly(lockFile, "\u91CA\u653E\u767B\u8BB0\u8868\u9501\u5931\u8D25");
    }
  }
}
async function readRecentProjects({ miyooHomeDir } = {}) {
  const file = recentProjectsFilePath(miyooHomeDir);
  try {
    const info = await ignoreExpectedError(() => lstat4(file), FS_MISSING_CODES2, null);
    if (!info || !info.isFile() || info.isSymbolicLink()) {
      return { version: RECENT_PROJECTS_VERSION, projects: [] };
    }
    const parsed = JSON.parse(await readFile3(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.projects)) {
      return { version: RECENT_PROJECTS_VERSION, projects: [] };
    }
    const projects = [];
    for (const item of parsed.projects) {
      if (!item || typeof item.projectDir !== "string" || !item.projectDir.trim()) continue;
      const projectDir = item.projectDir;
      let duplicate = false;
      for (const existing of projects) {
        if (await samePath(existing.projectDir, projectDir)) {
          duplicate = true;
          break;
        }
      }
      if (duplicate) continue;
      projects.push({
        slug: isValidSlug(item.slug) ? item.slug : null,
        projectId: typeof item.projectId === "string" && item.projectId.trim() ? item.projectId.trim() : projectIdFor(path5.resolve(projectDir)),
        projectUuid: isValidProjectUuid(item.projectUuid) ? item.projectUuid.trim().toLowerCase() : null,
        projectDir,
        profileDir: typeof item.profileDir === "string" && item.profileDir.trim() ? item.profileDir : null,
        title: typeof item.title === "string" && item.title.trim() ? item.title.trim() : null,
        iteration: normalizeIteration(item.iteration),
        lastUsedAt: typeof item.lastUsedAt === "string" && item.lastUsedAt.trim() ? item.lastUsedAt : null,
        stage: normalizeProjectStage(item.stage),
        stageOrder: normalizeStageOrder(item.stageOrder)
      });
    }
    return { version: RECENT_PROJECTS_VERSION, projects };
  } catch (error) {
    if (error instanceof SyntaxError) {
      logUnexpected("\u89E3\u6790 recent-projects.json \u5931\u8D25\uFF0C\u5DF2\u964D\u7EA7\u4E3A\u7A7A\u5217\u8868", error);
      return { version: RECENT_PROJECTS_VERSION, projects: [] };
    }
    if (isExpectedErrorCode(error, FS_MISSING_CODES2)) {
      return { version: RECENT_PROJECTS_VERSION, projects: [] };
    }
    throw error;
  }
}
async function writeRecentProjectsAtomically(file, payload, verifyLock) {
  const dir = path5.dirname(file);
  await mkdir(dir, { recursive: true });
  const tmpFile = path5.join(dir, `.recent-projects.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  try {
    await writeFile(tmpFile, JSON.stringify(payload, null, 2) + "\n", { mode: 384 });
    if (!await verifyLock()) throw new LockLostError();
    await rename(tmpFile, file);
  } catch (error) {
    await unlinkQuietly(tmpFile, "\u6E05\u7406\u4E34\u65F6\u767B\u8BB0\u8868\u6587\u4EF6\u5931\u8D25");
    throw error;
  }
}
function enqueueRecentWrite(run) {
  const task = recentWriteQueue.then(run, run);
  recentWriteQueue = task.then(() => void 0, () => void 0);
  return task;
}
async function cleanRecentProjects({ miyooHomeDir, pluginRoot } = {}) {
  const file = recentProjectsFilePath(miyooHomeDir);
  const preInfo = await ignoreExpectedError(() => lstat4(file), FS_MISSING_CODES2, null);
  if (!preInfo || !preInfo.isFile() || preInfo.isSymbolicLink()) {
    return { version: RECENT_PROJECTS_VERSION, projects: [], removed: [], cleaned: false };
  }
  return enqueueRecentWrite(() => withRegistryLock(miyooHomeDir, async ({ verifyLock }) => {
    const info = await ignoreExpectedError(() => lstat4(file), FS_MISSING_CODES2, null);
    if (!info || !info.isFile() || info.isSymbolicLink()) {
      return { version: RECENT_PROJECTS_VERSION, projects: [], removed: [], cleaned: false };
    }
    let parsed;
    try {
      parsed = await readJsonFileOptional(file, "\u8BFB\u53D6 recent-projects.json");
    } catch (error) {
      if (isExpectedErrorCode(error, FS_MISSING_CODES2)) {
        return { version: RECENT_PROJECTS_VERSION, projects: [], removed: [], cleaned: false };
      }
      throw error;
    }
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.projects)) {
      return { version: RECENT_PROJECTS_VERSION, projects: [], removed: [], cleaned: false };
    }
    const existing = await readRecentProjects({ miyooHomeDir });
    const kept = [];
    const removed = [];
    for (const item of existing.projects) {
      if (await isBuiltinExampleProject(item.projectDir, { pluginRoot })) removed.push(item);
      else kept.push(item);
    }
    if (removed.length === 0 && kept.length === parsed.projects.length) {
      return { version: RECENT_PROJECTS_VERSION, projects: kept, removed: [], cleaned: false };
    }
    await writeRecentProjectsAtomically(file, { version: RECENT_PROJECTS_VERSION, projects: kept }, verifyLock);
    return { version: RECENT_PROJECTS_VERSION, projects: kept, removed, cleaned: true };
  }));
}
var resolveRelocatedRecentProject = (options = {}) => resolveRelocatedRecentProjectWithDeps({
  ...options,
  readRecentProjects,
  readCanvasMeta,
  samePath
});
function recordRecentProject({ projectDir, profileDir = null, projectId, projectUuid = null, slug, title, miyooHomeDir, pluginRoot } = {}) {
  return enqueueRecentWrite(() => withRegistryLock(miyooHomeDir, async ({ verifyLock }) => {
    if (!projectDir || typeof projectDir !== "string" || !projectDir.trim()) return null;
    if (await isBuiltinExampleProject(projectDir, { pluginRoot })) return null;
    const resolvedProjectDir = await ignoreExpectedError(() => realpath3(projectDir), FS_MISSING_CODES2, path5.resolve(projectDir));
    if (await isBuiltinExampleProject(resolvedProjectDir, { pluginRoot })) return null;
    const canvasMeta = await readCanvasMeta(resolvedProjectDir);
    const resolvedProjectUuid = isValidProjectUuid(projectUuid) ? projectUuid.trim().toLowerCase() : canvasMeta.projectUuid;
    const resolvedProjectId = typeof projectId === "string" && projectId.trim() ? projectId.trim() : projectIdFor(resolvedProjectDir);
    const existing = await readRecentProjects({ miyooHomeDir });
    let matched = null;
    const restRaw = [];
    for (const item of existing.projects) {
      if (!matched && await samePath(item.projectDir, resolvedProjectDir)) matched = item;
      else if (!await isBuiltinExampleProject(item.projectDir, { pluginRoot })) restRaw.push(item);
    }
    if (!matched && resolvedProjectUuid) {
      for (let i = 0; i < restRaw.length; i += 1) {
        const candidate = restRaw[i];
        if (candidate.projectUuid !== resolvedProjectUuid) continue;
        if (await hasValidCanvasProject(candidate.projectDir)) continue;
        matched = candidate;
        restRaw.splice(i, 1);
        break;
      }
    }
    const explicitProfileDir = profileDir ? await ignoreExpectedError(() => realpath3(profileDir), FS_MISSING_CODES2, path5.resolve(profileDir)) : null;
    const resolvedProfileDir = explicitProfileDir ?? (matched?.profileDir ? await resolveValidatedManagedProfileDir(matched.profileDir, miyooHomeDir) : null);
    const rest = [];
    const allocatedOthers = restRaw.filter((item) => item.slug);
    for (const item of restRaw) {
      if (item.slug) {
        rest.push(item);
        continue;
      }
      const itemProfileSlug = await readProfileSlug(item.profileDir);
      let backfilledSlug = null;
      try {
        backfilledSlug = allocateSlugInList(item.projectDir, allocatedOthers, { profileSlug: itemProfileSlug });
      } catch (error) {
        logUnexpected("\u56DE\u586B\u5386\u53F2\u9879\u76EE\u77ED\u540D\u5931\u8D25", error);
      }
      const updatedItem = backfilledSlug ? { ...item, slug: backfilledSlug } : item;
      if (backfilledSlug) allocatedOthers.push(updatedItem);
      rest.push(updatedItem);
    }
    const profileSlug = await readProfileSlug(resolvedProfileDir);
    const resolvedSlug = allocateSlugInList(resolvedProjectDir, rest, {
      explicitSlug: slug,
      profileSlug,
      matchedSlug: matched?.slug
    });
    const resolvedTitle = (typeof title === "string" && title.trim() ? title.trim() : null) ?? canvasMeta.title ?? matched?.title ?? path5.basename(resolvedProjectDir);
    const resolvedIteration = canvasMeta.iteration ?? normalizeIteration(matched?.iteration);
    const entry = {
      slug: resolvedSlug,
      projectId: resolvedProjectId,
      projectUuid: resolvedProjectUuid ?? (isValidProjectUuid(matched?.projectUuid) ? matched.projectUuid.trim().toLowerCase() : null),
      projectDir: resolvedProjectDir,
      profileDir: resolvedProfileDir,
      title: resolvedTitle,
      iteration: resolvedIteration,
      lastUsedAt: (/* @__PURE__ */ new Date()).toISOString(),
      stage: matched ? normalizeProjectStage(matched.stage) : DEFAULT_PROJECT_STAGE,
      stageOrder: matched ? normalizeStageOrder(matched.stageOrder) : null
    };
    const next = {
      version: RECENT_PROJECTS_VERSION,
      projects: [entry, ...rest].slice(0, MAX_RECENT_PROJECTS)
    };
    await writeRecentProjectsAtomically(recentProjectsFilePath(miyooHomeDir), next, verifyLock);
    return entry;
  }));
}

// ../schema/src/host/control.mjs
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { lstat as lstat5, readFile as readFile4, unlink as unlink2 } from "node:fs/promises";
import os2 from "node:os";
import path6 from "node:path";
import { setTimeout as delay2 } from "node:timers/promises";
var CONTROL_STDERR_TAIL_LIMIT = 2e3;
var LEGACY_CANVAS_HOSTNAME = "canvas.localhost";
function logUnexpected2(label, error) {
  console.error(`[miyoo-control] ${label}: ${redactHostText(formatErrorMessage(error))}`);
}
async function unlinkQuietly2(filePath, label) {
  await disposeQuietly(() => unlink2(filePath), (error) => {
    if (!isExpectedErrorCode(error, ["ENOENT"])) logUnexpected2(label, error);
  });
}
function killQuietly(pid, signal) {
  disposeQuietly(() => process.kill(pid, signal), (error) => {
    if (!isExpectedErrorCode(error, ["ESRCH"])) logUnexpected2(`\u5411\u8FDB\u7A0B ${pid} \u53D1\u9001 ${signal} \u5931\u8D25`, error);
  });
}
async function probeServerStatusWithLegacyFallback(primaryOrigin, port, { timeoutMs = 1500 } = {}) {
  const primaryStatus = await fetchServerStatus(primaryOrigin, { timeoutMs });
  if (isValidStatusPayload(primaryStatus)) {
    return { status: primaryStatus, origin: primaryOrigin, viaLegacyHost: false };
  }
  const primaryHost = (() => {
    try {
      return new URL(primaryOrigin).hostname;
    } catch {
      return null;
    }
  })();
  if (primaryHost === LEGACY_CANVAS_HOSTNAME) {
    return { status: primaryStatus, origin: primaryOrigin, viaLegacyHost: false };
  }
  const legacyOrigin = canvasOriginFor(port, LEGACY_CANVAS_HOSTNAME);
  const legacyStatus = await fetchServerStatus(legacyOrigin, { timeoutMs });
  if (isValidStatusPayload(legacyStatus)) {
    console.error(`[miyoo-control] \u901A\u8FC7\u65E7\u4E3B\u673A\u540D\u8DEF\u5F84(${LEGACY_CANVAS_HOSTNAME})\u63A2\u6D4B\u5230\u65E7\u7248\u753B\u5E03\u670D\u52A1: port=${port}, pid=${legacyStatus?.pid}`);
    return { status: legacyStatus, origin: legacyOrigin, viaLegacyHost: true };
  }
  return { status: primaryStatus ?? legacyStatus, origin: primaryOrigin, viaLegacyHost: false };
}
async function waitForStop({ origin, port, pid, timeoutMs = 2500, miyooHomeDir }) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const [status, lockPresent] = await Promise.all([fetchServerStatus(origin), lockFileExists(port, miyooHomeDir)]);
    const alive = pid ? pidAlive(pid) : false;
    if (!status && !alive && !lockPresent) return true;
    await delay2(50);
  }
  return false;
}
async function stopLegacyProbeIfPresent(origin, miyooHomeDir) {
  const port = portFromOrigin(origin);
  const legacyLockPath = legacyProbeLockFilePath(miyooHomeDir);
  const legacyLockStat = await ignoreExpectedError(() => lstat5(legacyLockPath), ["ENOENT", "ENOTDIR"], null);
  let legacyLock = null;
  if (legacyLockStat) {
    try {
      legacyLock = JSON.parse(await readFile4(legacyLockPath, "utf8"));
    } catch (error) {
      if (!isExpectedErrorCode(error, ["ENOENT"]) && !(error instanceof SyntaxError)) {
        logUnexpected2("\u8BFB\u53D6\u65E7\u63A2\u9488\u9501\u5931\u8D25", error);
      }
    }
  }
  if (legacyLock?.port !== void 0 && legacyLock.port !== port) return false;
  const [legacyRes, apiStatus] = await Promise.all([
    localRequest(origin, "/status", { hostHeader: `127.0.0.1:${port}` }),
    fetchServerStatus(origin)
  ]);
  const statusPayload = legacyRes?.status === 200 && Number.isSafeInteger(legacyRes.json?.pid) ? legacyRes.json : apiStatus?.ok && Number.isSafeInteger(apiStatus.pid) ? apiStatus : null;
  const portPid = typeof statusPayload?.pid === "number" ? statusPayload.pid : null;
  if (!portPid) {
    if (legacyLockStat && (legacyLock?.port === port || legacyLock?.port === void 0 && port === DEFAULT_SERVER_PORT || !legacyLock || !pidAlive(legacyLock?.pid))) {
      console.error(`[miyoo-control] \u6E05\u7406\u5931\u6548\u65E7\u63A2\u9488\u9501: port=${port}, lockPid=${legacyLock?.pid ?? "none"}, \u4F9D\u636E=\u7AEF\u53E3\u72B6\u6001\u65E0\u54CD\u5E94\u4E14\u4E0D\u6267\u884C kill`);
      await unlinkQuietly2(legacyLockPath, "\u6E05\u7406\u5931\u6548\u65E7\u63A2\u9488\u9501\u5931\u8D25");
    }
    return false;
  }
  if (!statusMatchesTargetPort(statusPayload, port)) {
    console.error(`[miyoo-control] \u62D2\u7EDD\u7EC8\u6B62\u65E7\u63A2\u9488\u670D\u52A1: pid=${portPid}, port=${port}, \u4F9D\u636E=\u72B6\u6001\u7AEF\u53E3(${statusPayload?.port ?? "\u7F3A\u5931"}) \u4E0E\u76EE\u6807\u7AEF\u53E3\u4E0D\u4E00\u81F4`);
    return false;
  }
  if (!Number.isSafeInteger(legacyLock?.pid) || legacyLock?.pid !== portPid) {
    console.error(`[miyoo-control] \u65E7\u63A2\u9488\u9501 PID(${legacyLock?.pid ?? "none"}) \u4E0E\u7AEF\u53E3 ${port} \u72B6\u6001 PID(${portPid}) \u4E0D\u4E00\u81F4\uFF0C\u8DF3\u8FC7\u7EC8\u6B62`);
    if (legacyLockStat && (legacyLock?.port === port || legacyLock?.port === void 0 && port === DEFAULT_SERVER_PORT || !legacyLock || !pidAlive(legacyLock?.pid))) {
      await unlinkQuietly2(legacyLockPath, "\u6E05\u7406\u4E0D\u4E00\u81F4\u65E7\u63A2\u9488\u9501\u5931\u8D25");
    }
    return false;
  }
  if (!await isCanvasServerPid(portPid, { allowLegacyProbe: true })) {
    console.error(`[miyoo-control] \u62D2\u7EDD\u7EC8\u6B62\u975E\u753B\u5E03\u670D\u52A1\u8FDB\u7A0B: pid=${portPid}, port=${port}, \u4F9D\u636E=isCanvasServerPid \u4E3A\u5047`);
    if (legacyLockStat) await unlinkQuietly2(legacyLockPath, "\u6E05\u7406\u65E7\u63A2\u9488\u9501\u5931\u8D25");
    return false;
  }
  console.error(`[miyoo-control] \u53D1\u9001 SIGTERM \u7EC8\u6B62\u65E7\u63A2\u9488\u670D\u52A1: pid=${portPid}, port=${port}, \u4F9D\u636E=isCanvasServerPid \u4E3A\u771F\u4E14\u7AEF\u53E3\u72B6\u6001\u8FD4\u56DE\u540C\u4E00 pid`);
  killQuietly(portPid, "SIGTERM");
  const deadline = performance.now() + 2500;
  while (performance.now() < deadline) {
    const stillAlive = pidAlive(portPid);
    const stillServing = Boolean(await localRequest(origin, "/status", { hostHeader: `127.0.0.1:${port}` })) || Boolean(await fetchServerStatus(origin));
    if (!stillAlive && !stillServing) {
      await unlinkQuietly2(legacyLockPath, "\u6E05\u7406\u5DF2\u9000\u51FA\u65E7\u63A2\u9488\u9501\u5931\u8D25");
      return true;
    }
    await delay2(50);
  }
  if (!pidAlive(portPid)) {
    await unlinkQuietly2(legacyLockPath, "\u6E05\u7406\u5DF2\u9000\u51FA\u65E7\u63A2\u9488\u9501\u5931\u8D25");
    return true;
  }
  return false;
}
async function stopRunningServer({ origin, lock, port: explicitPort, miyooHomeDir } = {}) {
  const port = explicitPort ?? (origin ? portFromOrigin(origin) : Number.isInteger(lock?.port) ? (
    /** @type {number} */
    lock?.port
  ) : DEFAULT_SERVER_PORT);
  const primaryOrigin = origin ?? canvasOriginFor(port);
  const currentLock = lock && (lock.port === void 0 || lock.port === port) ? lock : await readServerLock(port, miyooHomeDir);
  let probe = await probeServerStatusWithLegacyFallback(primaryOrigin, port);
  let status = probe.status;
  let targetOrigin = probe.origin;
  let shutdownToken = typeof currentLock?.token === "string" ? currentLock.token : void 0;
  if (!shutdownToken && status?.ok) {
    const legacy = await readLegacyServerLock(miyooHomeDir);
    if (legacy && legacy.pid === status.pid && (legacy.port === void 0 || legacy.port === port) && typeof legacy.token === "string") {
      shutdownToken = legacy.token;
    }
  }
  if (status?.ok && shutdownToken && (!currentLock?.pid || currentLock.pid === status.pid) && statusMatchesTargetPort(status, port)) {
    const hostLabel = probe.viaLegacyHost ? `\u65E7\u4E3B\u673A\u540D\u8DEF\u5F84(${LEGACY_CANVAS_HOSTNAME})` : "\u5F53\u524D\u4E3B\u673A\u540D";
    console.error(`[miyoo-control] \u53D1\u9001 /api/shutdown \u5173\u95ED\u753B\u5E03\u670D\u52A1(${hostLabel}): pid=${status.pid}, port=${port}, \u4F9D\u636E=\u63A7\u5236\u4EE4\u724C\u4E0E /api/status \u4E00\u81F4`);
    await localRequest(targetOrigin, "/api/shutdown", {
      method: "POST",
      headers: { "X-Miyoo-Control-Token": shutdownToken }
    });
    const statusPid = typeof status.pid === "number" ? status.pid : null;
    if (await waitForStop({ origin: targetOrigin, port, pid: statusPid, timeoutMs: 2500, miyooHomeDir })) return true;
    probe = await probeServerStatusWithLegacyFallback(primaryOrigin, port);
    status = probe.status;
    targetOrigin = probe.origin;
  }
  if (status?.ok && Number.isSafeInteger(status.pid)) {
    const targetPid = (
      /** @type {number} */
      status.pid
    );
    if (!statusMatchesTargetPort(status, port)) {
      console.error(`[miyoo-control] \u62D2\u7EDD\u7EC8\u6B62\u8FDB\u7A0B: pid=${targetPid}, port=${port}, \u4F9D\u636E=/api/status \u8FD4\u56DE\u7AEF\u53E3(${status.port ?? "\u7F3A\u5931"}) \u4E0E\u76EE\u6807\u7AEF\u53E3\u4E0D\u4E00\u81F4`);
    } else if (await isCanvasServerPid(targetPid)) {
      const hostLabel = probe.viaLegacyHost ? `\u65E7\u4E3B\u673A\u540D\u8DEF\u5F84(${LEGACY_CANVAS_HOSTNAME})` : "\u5F53\u524D\u4E3B\u673A\u540D";
      console.error(`[miyoo-control] \u53D1\u9001 SIGTERM \u7EC8\u6B62\u753B\u5E03\u670D\u52A1(${hostLabel}): pid=${targetPid}, port=${port}, \u4F9D\u636E=isCanvasServerPid \u4E3A\u771F\u4E14 /api/status \u8FD4\u56DE\u540C\u4E00 pid \u4E0E\u7AEF\u53E3`);
      killQuietly(targetPid, "SIGTERM");
      if (await waitForStop({ origin: targetOrigin, port, pid: targetPid, timeoutMs: 2500, miyooHomeDir })) return true;
      if (!pidAlive(targetPid) && !await fetchServerStatus(targetOrigin)) {
        await unlinkQuietly2(lockFilePath(port, miyooHomeDir), "\u6E05\u7406\u5DF2\u9000\u51FA\u753B\u5E03\u670D\u52A1\u9501\u5931\u8D25");
      }
    } else {
      console.error(`[miyoo-control] \u62D2\u7EDD\u7EC8\u6B62\u8FDB\u7A0B: pid=${targetPid}, port=${port}, \u4F9D\u636E=isCanvasServerPid \u4E3A\u5047`);
    }
  } else if (currentLock?.pid || await lockFileExists(port, miyooHomeDir)) {
    console.error(`[miyoo-control] \u8DF3\u8FC7 kill \u5E76\u6309\u5931\u6548\u9501\u5904\u7406: lockPid=${currentLock?.pid ?? "none"}, port=${port}, \u4F9D\u636E=\u672A\u83B7\u53D6\u5230\u5339\u914D\u7684 /api/status \u7B2C\u4E8C\u8BC1\u636E`);
  }
  if (!await fetchServerStatus(targetOrigin) && await lockFileExists(port, miyooHomeDir)) {
    const latestLock = await readServerLock(port, miyooHomeDir);
    const lockOwner = latestLock ?? currentLock;
    if (typeof lockOwner?.pid === "number" && pidAlive(lockOwner.pid) && await isCanvasServerPid(lockOwner.pid)) {
      console.error(`[miyoo-control] \u62D2\u7EDD\u6E05\u7406\u5B58\u6D3B\u753B\u5E03\u670D\u52A1\u9501: lockPid=${lockOwner.pid}, port=${port}, \u4F9D\u636E=\u8FDB\u7A0B\u5B58\u6D3B\u4E14\u4E3A\u753B\u5E03\u670D\u52A1`);
    } else {
      await unlinkQuietly2(lockFilePath(port, miyooHomeDir), "\u6E05\u7406\u5931\u6548\u753B\u5E03\u670D\u52A1\u9501\u5931\u8D25");
    }
  }
  return !await fetchServerStatus(targetOrigin) && !await lockFileExists(port, miyooHomeDir);
}
async function findRecentSlugForProject(projectDir, miyooHomeDir) {
  const matched = await resolveRelocatedRecentProject({ projectDir, miyooHomeDir }).catch((err) => {
    logUnexpected2("\u67E5\u8BE2\u9879\u76EE\u767B\u8BB0\u8868\u77ED\u540D\u5931\u8D25", err);
    return null;
  });
  return matched?.slug ?? void 0;
}
async function recordRecentProjectQuietly({ trackRecent, projectDir, profileDir, slug, title, miyooHomeDir, pluginRoot }) {
  if (!trackRecent || !await hasValidCanvasProject(projectDir)) {
    return { recordedEntry: null, registryWarning: null };
  }
  try {
    const entry = await recordRecentProject({ projectDir, profileDir: profileDir ?? null, slug, title, miyooHomeDir, pluginRoot });
    return { recordedEntry: entry, registryWarning: null };
  } catch (error) {
    if (
      /** @type {NodeJS.ErrnoException} */
      error?.code === "SLUG_CONFLICT"
    ) throw error;
    const warning = redactHostText(formatErrorMessage(error));
    console.error(`[miyoo-control] \u5199\u5165\u9879\u76EE\u767B\u8BB0\u8868\u5931\u8D25\uFF0C\u5DF2\u964D\u7EA7\u4E3A\u4EC5\u5185\u5B58\u767B\u8BB0: ${warning}`);
    return { recordedEntry: null, registryWarning: warning };
  }
}
async function registerProjectOnRunningServer({ origin, port, miyooHomeDir, lock, projectDir, profileDir, slug, title }) {
  const sendRegister = (activeLock) => localRequest(origin, "/api/projects/register", {
    method: "POST",
    headers: activeLock?.token ? { "X-Miyoo-Control-Token": String(activeLock.token) } : {},
    body: { projectDir, profileDir: profileDir ?? null, slug, title },
    timeoutMs: 2500
  });
  let regRes = await sendRegister(lock);
  if (regRes?.status === 403) {
    const healedLock = await readServerLock(port, miyooHomeDir);
    if (healedLock?.token && healedLock.token !== lock?.token) regRes = await sendRegister(healedLock);
  }
  if (regRes?.status === 403) {
    console.error(`[miyoo-control] \u5411\u7AEF\u53E3 ${port} \u767B\u8BB0\u9879\u76EE\u9047\u5230\u4E0D\u53EF\u81EA\u6108\u7684 403\uFF0C\u6539\u8D70\u5E73\u6ED1\u91CD\u542F\u6062\u590D`);
    return null;
  }
  if (!regRes || !regRes.status || regRes.status < 200 || regRes.status >= 300 || !regRes.json?.ok) {
    const reason = typeof regRes?.json?.message === "string" && regRes.json.message || (regRes ? `HTTP ${regRes.status}` : "\u670D\u52A1\u65E0\u54CD\u5E94");
    const err = (
      /** @type {Error & { code?: string }} */
      new Error(`\u5411\u753B\u5E03\u670D\u52A1\u767B\u8BB0\u9879\u76EE\u5931\u8D25\uFF1A${reason}`)
    );
    if (regRes?.json?.code) err.code = String(regRes.json.code);
    throw err;
  }
  return (
    /** @type {Record<string, unknown> | null} */
    regRes.json.project ?? null
  );
}
async function terminateUnlockedBootChild({ child, port, miyooHomeDir, killGraceMs = 1500 }) {
  const proc = (
    /** @type {import('node:child_process').ChildProcess} */
    child
  );
  const pid = proc?.pid;
  const currentLock = await ignoreExpectedError(() => readServerLock(port, miyooHomeDir), ["ENOENT", "ENOTDIR"], null);
  if (Number.isSafeInteger(pid) && /** @type {number} */
  pid > 0 && currentLock?.pid === pid) return false;
  const signalChild = (sig) => {
    if (!proc || proc.exitCode !== null && proc.exitCode !== void 0 || proc.signalCode !== null && proc.signalCode !== void 0) return;
    if (process.platform !== "win32" && Number.isSafeInteger(pid) && /** @type {number} */
    pid > 0) {
      let sent = false;
      disposeQuietly(() => {
        process.kill(-/** @type {number} */
        pid, sig);
        sent = true;
      });
      if (sent) return;
    }
    if (typeof proc.kill === "function") disposeQuietly(() => proc.kill(sig));
    else if (Number.isSafeInteger(pid) && /** @type {number} */
    pid > 0) killQuietly(
      /** @type {number} */
      pid,
      sig
    );
  };
  signalChild("SIGTERM");
  const forceTimer = setTimeout(() => {
    const stillAlive = Number.isSafeInteger(pid) && /** @type {number} */
    pid > 0 ? pidAlive(pid) : Boolean(proc && (proc.exitCode === null || proc.exitCode === void 0) && (proc.signalCode === null || proc.signalCode === void 0));
    if (stillAlive) signalChild("SIGKILL");
  }, killGraceMs);
  forceTimer.unref?.();
  proc?.once?.("exit", () => clearTimeout(forceTimer));
  return true;
}
async function spawnAndAwaitServer({
  origin,
  port,
  miyooHomeDir,
  hadRunningServer,
  node,
  args,
  env,
  safeCwd,
  bootTimeoutMs,
  bootKillGraceMs,
  spawnImpl,
  tryRecordRecent
}) {
  const stderrLogPath = path6.join(os2.tmpdir(), `miyoo-srv-boot-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`);
  const stderrFd = openSync(stderrLogPath, "w+", 384);
  const readStderrTail = () => ignoreExpectedError(() => {
    const text = readFileSync(stderrLogPath, "utf8").trim();
    return redactHostText(text.length > CONTROL_STDERR_TAIL_LIMIT ? text.slice(-CONTROL_STDERR_TAIL_LIMIT) : text);
  }, ["ENOENT"], "");
  let spawnFailure = "";
  let notifyEarlyExit = null;
  const earlyExitSignal = new Promise((resolve) => {
    notifyEarlyExit = () => resolve(void 0);
  });
  let child;
  try {
    child = spawnImpl(node.cmd, args, { detached: true, stdio: ["ignore", "ignore", stderrFd], env, ...safeCwd ? { cwd: safeCwd } : {} });
  } catch (error) {
    disposeQuietly(() => closeSync(stderrFd));
    disposeQuietly(() => ignoreExpectedError(() => unlinkSync(stderrLogPath), ["ENOENT", "EBUSY", "EPERM"]));
    throw error;
  }
  const onError = (error) => {
    spawnFailure = redactHostText(formatErrorMessage(error));
    notifyEarlyExit?.();
  };
  const onExit = (code, signal) => {
    if (!spawnFailure) spawnFailure = `\u8FDB\u7A0B\u63D0\u524D\u9000\u51FA\uFF08code=${code ?? "null"}, signal=${signal ?? "none"}\uFF09`;
    notifyEarlyExit?.();
  };
  child.once?.("error", onError);
  child.once?.("exit", onExit);
  child.unref?.();
  try {
    const deadline = performance.now() + bootTimeoutMs;
    while (performance.now() < deadline) {
      if (spawnFailure) {
        const finalCheck = await fetchServerStatus(origin, { timeoutMs: 300 });
        if (finalCheck?.ok) {
          const { registryWarning } = await tryRecordRecent();
          return { action: hadRunningServer ? "repointed" : "started", status: finalCheck, origin, ...registryWarning && { registryWarning } };
        }
        const tail2 = readStderrTail();
        throw new Error(`\u542F\u52A8\u753B\u5E03\u670D\u52A1\u5931\u8D25\uFF1A${origin}\uFF08${spawnFailure}${tail2 ? `\uFF0Cstderr: ${tail2}` : ""}\uFF09`);
      }
      const next = await fetchServerStatus(origin);
      if (next?.ok) {
        const { registryWarning } = await tryRecordRecent();
        return { action: hadRunningServer ? "repointed" : "started", status: next, origin, ...registryWarning && { registryWarning } };
      }
      if (spawnFailure) continue;
      await Promise.race([delay2(50), earlyExitSignal]);
    }
    await terminateUnlockedBootChild({ child, port, miyooHomeDir, killGraceMs: bootKillGraceMs });
    const tail = readStderrTail();
    throw new Error(`\u542F\u52A8\u753B\u5E03\u670D\u52A1\u8D85\u65F6\uFF1A${origin}${tail ? `\uFF08stderr: ${tail}\uFF09` : ""}`);
  } finally {
    child.off?.("error", onError);
    child.off?.("exit", onExit);
    disposeQuietly(() => closeSync(stderrFd));
    disposeQuietly(() => ignoreExpectedError(() => unlinkSync(stderrLogPath), ["ENOENT", "EBUSY", "EPERM"]));
  }
}
async function ensureProjectServer({
  projectDir,
  profileDir,
  slug,
  title,
  port,
  serverScript,
  canvasDist,
  expectedVersion,
  extraEnv = {},
  trackRecent = true,
  pluginRoot,
  bootTimeoutMs = 6e3,
  bootKillGraceMs = 1500,
  spawnImpl = spawn
}) {
  const origin = canvasOriginFor(port);
  const miyooHomeDir = extraEnv.MIYOO_HOME ? path6.resolve(extraEnv.MIYOO_HOME) : void 0;
  const tryRecordRecent = (resolvedSlug = slug, resolvedTitle = title) => recordRecentProjectQuietly({ trackRecent, projectDir, profileDir, slug: resolvedSlug, title: resolvedTitle, miyooHomeDir, pluginRoot });
  const matchedRecentSlug = slug ?? (trackRecent ? await findRecentSlugForProject(projectDir, miyooHomeDir) : void 0);
  const [probe, lock, hasLockFile] = await Promise.all([
    probeServerStatusWithLegacyFallback(origin, port),
    readServerLock(port, miyooHomeDir),
    lockFileExists(port, miyooHomeDir)
  ]);
  const status = probe.status;
  const versionMatches = expectedVersion === void 0 || status?.version === expectedVersion;
  if (status?.ok && !probe.viaLegacyHost && statusMatchesTargetPort(status, port) && versionMatches && Array.isArray(status?.projects)) {
    const project = await registerProjectOnRunningServer({
      origin,
      port,
      miyooHomeDir,
      lock,
      projectDir,
      profileDir,
      slug: matchedRecentSlug,
      title
    });
    if (project) {
      const resolvedSlug = typeof project.slug === "string" ? project.slug : matchedRecentSlug;
      const resolvedTitle = typeof project.title === "string" ? project.title : title;
      const { registryWarning } = await tryRecordRecent(resolvedSlug, resolvedTitle);
      const updatedStatus = await fetchServerStatus(origin) ?? status;
      return { action: "running", status: updatedStatus, origin, project, ...registryWarning && { registryWarning } };
    }
  }
  let hadRunningServer = Boolean(status);
  if (status || hasLockFile) {
    const stopped = await stopRunningServer({ origin, lock, port, miyooHomeDir });
    if (!stopped) throw new Error(`\u7AEF\u53E3 ${port} \u4E0A\u7684\u65E7\u753B\u5E03\u670D\u52A1\u672A\u54CD\u5E94\u5173\u95ED\u8BF7\u6C42`);
  } else if (await stopLegacyProbeIfPresent(origin, miyooHomeDir)) {
    hadRunningServer = true;
  }
  const serverScriptDir = serverScript ? path6.dirname(path6.resolve(String(serverScript))) : void 0;
  const safeCwd = resolveNeutralCwd([serverScriptDir, miyooHomeDir], { excludeDir: projectDir });
  const node = findSystemNode({ cwd: safeCwd });
  const env = buildSanitizedOrcaEnv({ ...process.env, ...extraEnv, ...node.env });
  if (!node.env.ELECTRON_RUN_AS_NODE) delete env.ELECTRON_RUN_AS_NODE;
  if (canvasDist) env.MIYOO_CANVAS_DIST = canvasDist;
  env.MIYOO_IDLE_MS ??= "300000";
  const args = [String(serverScript), "--project", projectDir, "--port", String(port), "--lock"];
  if (profileDir) args.push("--profile", profileDir);
  return spawnAndAwaitServer({
    origin,
    port,
    miyooHomeDir,
    hadRunningServer,
    node,
    args,
    env,
    safeCwd,
    bootTimeoutMs,
    bootKillGraceMs,
    spawnImpl,
    tryRecordRecent
  });
}

// package.json
var package_default = {
  name: "@miyoo/plugin",
  version: "0.20.0",
  private: true,
  license: "Apache-2.0",
  type: "module",
  engines: {
    node: ">=22.13.0"
  },
  main: "./src/main.mjs",
  exports: {
    ".": "./src/main.mjs",
    "./runtime-dropper": "./src/runtime-dropper.mjs",
    "./update-helper": "./src/update-helper.mjs"
  },
  files: [
    "src",
    "panels",
    "dist"
  ],
  scripts: {
    build: "node build.mjs",
    test: "node build.mjs && node --test --import ../../scripts/test-guard-miyoo-home.mjs"
  },
  dependencies: {
    "@miyoo/schema": "0.20.0"
  }
};

// src/plugin-version.mjs
var PLUGIN_VERSION = String(package_default.version);

// src/update-helper.mjs
var GITHUB_REPO = "zhoujieh/miyoo-canvas";
var GITHUB_RELEASE_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
var GITHUB_REPO_GIT_URL = `https://github.com/${GITHUB_REPO}.git`;
var PLUGIN_ID = "miyoo-canvas";
var DEFAULT_PLUGIN_KEY = `zhoujieh.${PLUGIN_ID}`;
var LEGACY_PLUGIN_ID = "miyoo-ux-canvas";
var LEGACY_DEFAULT_PLUGIN_KEY = `zhoujieh.${LEGACY_PLUGIN_ID}`;
var REMOTE_CHECK_INTERVAL_MS = 3 * 60 * 60 * 1e3;
var REMOTE_CHECK_TIMEOUT_MS = 8e3;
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
function buildLegacyPluginMigrationReceipt(pluginKey, { fromVersion = null, targetVersion = null } = {}) {
  const legacyKey = typeof pluginKey === "string" && pluginKey.trim() ? pluginKey.trim() : LEGACY_DEFAULT_PLUGIN_KEY;
  return {
    ok: false,
    status: "failed",
    code: "plugin_renamed",
    pluginKey: legacyKey,
    fromVersion,
    targetVersion,
    migrationCommand: legacyMigrationCommand(legacyKey),
    message: formatLegacyPluginMigrationMessage(legacyKey),
    finishedAt: Date.now()
  };
}
function resolveUpdatePrecheck({ pluginKey = "", isDev = false, fromVersion = null, targetVersion = null } = {}) {
  if (isDev) {
    return {
      ok: false,
      status: "dev_plugin",
      isDev: true,
      pluginKey,
      message: "\u5F53\u524D\u4E3A\u5F00\u53D1\u6001\u63D2\u4EF6\uFF08isDev\uFF09\uFF0C\u8BF7\u76F4\u63A5\u5728\u6E90\u7801\u5DE5\u4F5C\u533A\u62C9\u53D6\u5E76\u6784\u5EFA\uFF0C\u4E0D\u652F\u6301\u4E00\u952E\u81EA\u66F4\u65B0\u3002"
    };
  }
  if (isLegacyPluginKey(pluginKey)) {
    return buildLegacyPluginMigrationReceipt(pluginKey, { fromVersion, targetVersion });
  }
  return null;
}
var SEMVER_RE = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
function parseSemver(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4] ? match[4].split(".").filter(Boolean) : [];
  return {
    major,
    minor,
    patch,
    prerelease,
    version: `${major}.${minor}.${patch}${prerelease.length ? `-${prerelease.join(".")}` : ""}`
  };
}
function compareSemver(a, b) {
  const pa = typeof a === "string" ? parseSemver(a) : a;
  const pb = typeof b === "string" ? parseSemver(b) : b;
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  const preA = pa.prerelease;
  const preB = pb.prerelease;
  if (preA.length === 0 && preB.length === 0) return 0;
  if (preA.length === 0) return 1;
  if (preB.length === 0) return -1;
  const len = Math.max(preA.length, preB.length);
  for (let i = 0; i < len; i++) {
    const idA = preA[i];
    const idB = preB[i];
    if (idA === void 0) return -1;
    if (idB === void 0) return 1;
    const numA = /^\d+$/.test(idA) ? Number(idA) : null;
    const numB = /^\d+$/.test(idB) ? Number(idB) : null;
    if (numA !== null && numB !== null) {
      if (numA !== numB) return numA > numB ? 1 : -1;
    } else if (numA !== null) {
      return -1;
    } else if (numB !== null) {
      return 1;
    } else if (idA !== idB) {
      return idA > idB ? 1 : -1;
    }
  }
  return 0;
}
function isNewerVersion(latest, current) {
  const parsedLatest = parseSemver(latest);
  const parsedCurrent = parseSemver(current);
  if (!parsedLatest || !parsedCurrent) return false;
  return compareSemver(parsedLatest, parsedCurrent) > 0;
}
function parseGithubReleasePayload(payload) {
  if (!payload || typeof payload !== "object") return null;
  if (payload.draft === true || payload.prerelease === true) return null;
  const rawTag = typeof payload.tag_name === "string" && payload.tag_name.trim() ? payload.tag_name.trim() : typeof payload.name === "string" ? payload.name.trim() : "";
  const parsed = parseSemver(rawTag);
  if (!parsed) return null;
  const tag = rawTag.startsWith("v") || rawTag.startsWith("V") ? `v${parsed.version}` : `v${parsed.version}`;
  return {
    version: parsed.version,
    tag,
    notes: typeof payload.body === "string" ? payload.body.trim() : "",
    url: typeof payload.html_url === "string" && payload.html_url ? payload.html_url : `https://github.com/${GITHUB_REPO}/releases/tag/${tag}`,
    publishedAt: typeof payload.published_at === "string" ? payload.published_at : null,
    source: "github-release"
  };
}
function parseLsRemoteTags(stdout) {
  if (typeof stdout !== "string" || !stdout.trim()) return null;
  let best = null;
  for (const line of stdout.split(/\r?\n/)) {
    const match = /refs\/tags\/(v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\^\{\})?\s*$/.exec(line.trim());
    if (!match) continue;
    const rawTag = match[1];
    const parsed = parseSemver(rawTag);
    if (!parsed || parsed.prerelease.length > 0) continue;
    if (!best || compareSemver(parsed, best.parsed) > 0) {
      const tag = `v${parsed.version}`;
      best = {
        parsed,
        version: parsed.version,
        tag,
        notes: "",
        url: `https://github.com/${GITHUB_REPO}/releases/tag/${tag}`,
        publishedAt: null,
        source: "git-tags"
      };
    }
  }
  if (!best) return null;
  const { parsed: _ignored, ...result } = best;
  return result;
}
async function checkRemoteLatestVersion({
  currentVersion = "0.0.0",
  fetchImpl = globalThis.fetch,
  execImpl = void 0,
  timeoutMs = REMOTE_CHECK_TIMEOUT_MS,
  releaseUrl = GITHUB_RELEASE_URL,
  gitUrl = GITHUB_REPO_GIT_URL
} = {}) {
  let releaseError = null;
  if (typeof fetchImpl === "function") {
    try {
      const signal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : void 0;
      const response = await fetchImpl(releaseUrl, {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": `miyoo-canvas-orca-plugin/${currentVersion}`
        },
        signal
      });
      if (response?.ok) {
        const data = await response.json();
        const parsed = parseGithubReleasePayload(data);
        if (parsed) {
          return {
            ok: true,
            ...parsed,
            hasUpdate: isNewerVersion(parsed.version, currentVersion),
            checkedAt: Date.now()
          };
        }
        releaseError = "invalid_release_payload";
      } else {
        releaseError = `http_${response?.status ?? "error"}`;
      }
    } catch (error) {
      releaseError = formatErrorMessage(error);
    }
  }
  if (typeof execImpl === "function") {
    try {
      const res = await execImpl("git", ["ls-remote", "--tags", gitUrl], {
        timeout: timeoutMs,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
      });
      if (res?.ok) {
        const parsed = parseLsRemoteTags(res.stdout);
        if (parsed) {
          return {
            ok: true,
            ...parsed,
            hasUpdate: isNewerVersion(parsed.version, currentVersion),
            checkedAt: Date.now()
          };
        }
      }
      return {
        ok: false,
        error: res?.stderr || releaseError || "git_ls_remote_failed",
        checkedAt: Date.now()
      };
    } catch (error) {
      return {
        ok: false,
        error: formatErrorMessage(error, releaseError ?? "check_failed"),
        checkedAt: Date.now()
      };
    }
  }
  return {
    ok: false,
    error: releaseError || "no_transport",
    checkedAt: Date.now()
  };
}
function formatStatusBarState({
  status,
  port,
  label = "idle",
  currentVersion = "0.0.0",
  latestVersion = null,
  hasUpdate = false
} = {}) {
  const running = Boolean(status?.ok);
  const ver = status?.version || currentVersion;
  const updateAvailable = Boolean(hasUpdate && latestVersion && isNewerVersion(latestVersion, currentVersion));
  if (running && updateAvailable) {
    return {
      id: "miyoo-status",
      text: "MiYoo \xB7 \u6709\u65B0\u7248",
      tone: "accent",
      tooltip: `\u53D1\u73B0\u65B0\u7248\u672C v${latestVersion}\uFF08\u5F53\u524D v${currentVersion}\uFF09\xB7 \u70B9\u51FB\u67E5\u770B\u66F4\u65B0\u5185\u5BB9\u6216\u4E00\u952E\u66F4\u65B0`
    };
  }
  if (running) {
    return {
      id: "miyoo-status",
      text: "MiYoo",
      tone: "success",
      tooltip: `MiYoo v${ver} \xB7 \u8FD0\u884C\u4E2D\uFF08${label}\uFF09\xB7 \u70B9\u51FB\u67E5\u770B\u72B6\u6001\u6216\u68C0\u67E5\u66F4\u65B0`
    };
  }
  return {
    id: "miyoo-status",
    text: "MiYoo",
    tone: "warning",
    tooltip: updateAvailable ? `MiYoo \u672A\u8FD0\u884C\uFF08\u7AEF\u53E3 ${port}\uFF09\xB7 \u70B9\u51FB\u6253\u5F00\u9762\u677F\u542F\u52A8\uFF08\u6709\u65B0\u7248 v${latestVersion}\uFF09` : `MiYoo \u672A\u8FD0\u884C\uFF08\u7AEF\u53E3 ${port}\uFF09\xB7 \u70B9\u51FB\u6253\u5F00\u9762\u677F\u542F\u52A8`
  };
}
function parseOrcaPluginList(stdout, options = {}) {
  if (typeof stdout !== "string" || !stdout.trim()) return null;
  const {
    preferredKey = null,
    pluginId = PLUGIN_ID,
    legacyPluginId = pluginId === PLUGIN_ID ? LEGACY_PLUGIN_ID : null
  } = typeof options === "string" ? { pluginId: options } : options ?? {};
  try {
    const parsed = JSON.parse(stdout);
    const plugins = parsed?.result?.plugins ?? parsed?.plugins;
    if (!Array.isArray(plugins)) return null;
    const trimmedPreferred = typeof preferredKey === "string" ? preferredKey.trim() : "";
    if (trimmedPreferred) {
      const preferred = plugins.find((item) => item?.pluginKey === trimmedPreferred);
      if (preferred) return preferred;
    }
    const exact = plugins.find((item) => item?.pluginKey === DEFAULT_PLUGIN_KEY);
    if (exact) return exact;
    const byId = plugins.find((item) => typeof item?.pluginKey === "string" && item.pluginKey.endsWith(`.${pluginId}`));
    if (byId) return byId;
    if (legacyPluginId) {
      const legacyExact = plugins.find((item) => item?.pluginKey === LEGACY_DEFAULT_PLUGIN_KEY);
      if (legacyExact) return legacyExact;
      return plugins.find((item) => typeof item?.pluginKey === "string" && item.pluginKey.endsWith(`.${legacyPluginId}`)) ?? null;
    }
    return null;
  } catch {
    return null;
  }
}
function normalizeUpdateReceipt(receipt, {
  currentVersion = null,
  hasUpdate = false,
  now = Date.now(),
  runningTimeoutMs = RECEIPT_RUNNING_TIMEOUT_MS,
  maxAgeMs = RECEIPT_MAX_AGE_MS
} = {}) {
  if (!receipt || typeof receipt !== "object") return null;
  if (receipt.status === "running") {
    if (typeof receipt.startedAt === "number" && now - receipt.startedAt > runningTimeoutMs) {
      return {
        ...receipt,
        status: "failed",
        code: "timeout",
        message: "\u4E0A\u6B21\u66F4\u65B0\u8FDB\u7A0B\u8D85\u65F6\u6216\u5DF2\u4E2D\u65AD\uFF0C\u8BF7\u91CD\u8BD5\u3002"
      };
    }
    return receipt;
  }
  const ts = typeof receipt.finishedAt === "number" ? receipt.finishedAt : typeof receipt.startedAt === "number" ? receipt.startedAt : null;
  if (typeof ts === "number" && now - ts > maxAgeMs) {
    return null;
  }
  if (receipt.status === "succeeded" && currentVersion && receipt.fromVersion && currentVersion !== receipt.fromVersion && hasUpdate) {
    return null;
  }
  if (receipt.status === "approval_required" && currentVersion && receipt.targetVersion && !isNewerVersion(receipt.targetVersion, currentVersion)) {
    return null;
  }
  return receipt;
}

// src/changelog-helper.mjs
import { readFile as readFile5 } from "node:fs/promises";
import path7 from "node:path";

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

// src/changelog-helper.mjs
var VERSION_HEADER_RE = /^##\s+\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\]?(?:\s*(?:-\s*([^\s]+)|[（(]\s*([^）)]+?)\s*[）)]))?\s*$/;
var SUB_HEADING_RE = /^###\s+(.+?)\s*$/;
var BULLET_RE = /^[-*]\s+(.+)$/;
var FIX_PREFIX_RE = /^(?:修复|解决|优化|恢复|改进|修正|完善|避免|防止|消除|拿掉|去掉|清理|缓解|兼容)/;
var FEATURE_PREFIX_RE = /^(?:新增|支持|升级|合并|重构|统一|分离|建立|首个|提供|接入|实现|引入|开放|改用|改为|项目|画板|容器|流程|评论|元素|右侧|开发|画布|插件|根地址|安装版|验证)/;
var UPGRADE_TIP_RE = /^(?:升级提示|升级须知)[：:]/;
function classifyChangelogItem(text, sectionHint = null) {
  const cleaned = String(text ?? "").trim();
  if (!cleaned) return null;
  if (UPGRADE_TIP_RE.test(cleaned)) {
    return { bucket: "upgradeTips", text: cleaned.replace(UPGRADE_TIP_RE, "").trim() || cleaned };
  }
  if (sectionHint === "features" || sectionHint === "fixes") {
    return { bucket: sectionHint, text: cleaned };
  }
  if (FIX_PREFIX_RE.test(cleaned)) {
    return { bucket: "fixes", text: cleaned };
  }
  if (FEATURE_PREFIX_RE.test(cleaned)) {
    return { bucket: "features", text: cleaned };
  }
  if (/(?:修复|解决|优化|恢复|改进)/.test(cleaned)) {
    return { bucket: "fixes", text: cleaned };
  }
  return { bucket: "features", text: cleaned };
}
function detectSectionHint(heading) {
  const normalized = String(heading ?? "").trim();
  if (/(?:修复|优化|改进|bug|fix)/i.test(normalized)) return "fixes";
  if (/(?:新增|功能|特性|feature)/i.test(normalized)) return "features";
  return null;
}
function categorizeReleaseNotes(markdown) {
  if (typeof markdown !== "string" || !markdown.trim()) {
    return { features: [], fixes: [], upgradeTips: [] };
  }
  const features = [];
  const fixes = [];
  const upgradeTips = [];
  let sectionHint = null;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const subMatch = SUB_HEADING_RE.exec(line);
    if (subMatch) {
      sectionHint = detectSectionHint(subMatch[1]);
      continue;
    }
    const bulletMatch = BULLET_RE.exec(line);
    if (!bulletMatch) continue;
    const classified = classifyChangelogItem(bulletMatch[1], sectionHint);
    if (!classified) continue;
    if (classified.bucket === "features") features.push(classified.text);
    else if (classified.bucket === "fixes") fixes.push(classified.text);
    else upgradeTips.push(classified.text);
  }
  return { features, fixes, upgradeTips };
}
function parseChangelogEntries(markdown) {
  if (typeof markdown !== "string" || !markdown.trim()) return [];
  const entries = [];
  let current = null;
  let sectionHint = null;
  const flush = () => {
    if (!current) return;
    entries.push({
      version: current.version,
      date: current.date,
      ...categorizeReleaseNotes(current.lines.join("\n"))
    });
    current = null;
    sectionHint = null;
  };
  for (const rawLine of markdown.split(/\r?\n/)) {
    const headerMatch = VERSION_HEADER_RE.exec(rawLine.trim());
    if (headerMatch) {
      flush();
      current = {
        version: headerMatch[1],
        date: (headerMatch[2] || headerMatch[3] || "").trim() || null,
        lines: []
      };
      continue;
    }
    if (!current) continue;
    const subMatch = SUB_HEADING_RE.exec(rawLine.trim());
    if (subMatch) {
      sectionHint = detectSectionHint(subMatch[1]);
    }
    if (sectionHint || rawLine.trim()) {
      current.lines.push(rawLine);
    }
  }
  flush();
  return entries;
}
async function loadPluginChangelog(pluginRoot, currentVersion) {
  try {
    const content = await readFile5(path7.join(pluginRoot, "CHANGELOG.md"), "utf8");
    const entries = parseChangelogEntries(content);
    const current = entries.find((item) => item.version === currentVersion) ?? entries[0] ?? null;
    const history = entries.filter((item) => item !== current);
    return { current, history };
  } catch (error) {
    if (!isExpectedErrorCode(error, ["ENOENT", "ENOTDIR"])) {
      logPluginError("\u8BFB\u53D6 CHANGELOG.md \u5931\u8D25", error);
    }
    return { current: null, history: [] };
  }
}

// src/canvas-open-helper.mjs
import { execFile as execFile3 } from "node:child_process";
function runExec(cmd, args, opts = {}) {
  const { maxOutputBytes = 2e3, maxBuffer = 2 * 1024 * 1024, execFileImpl = execFile3, cwd: rawCwd, ...execOpts } = opts;
  const safeCwd = resolveSafeCwd(rawCwd);
  const finalOpts = { timeout: 15e3, maxBuffer, ...execOpts, ...safeCwd ? { cwd: safeCwd } : {} };
  const sliceOutput = (text) => maxOutputBytes === null || maxOutputBytes === Infinity ? String(text) : String(text).slice(0, maxOutputBytes);
  return new Promise((resolve) => {
    execFileImpl(cmd, args, finalOpts, (err, stdout, stderr) => {
      resolve({
        cmd,
        args,
        ok: !err,
        code: err?.code ?? 0,
        stdout: sliceOutput(stdout),
        stderr: sliceOutput(stderr)
      });
    });
  });
}
function openSystemUrl(url) {
  if (process.platform === "darwin") return runExec("open", [url]);
  if (process.platform === "win32") return runExec("cmd.exe", ["/d", "/c", "start", '""', url], { windowsVerbatimArguments: true });
  return runExec("xdg-open", [url]);
}
function extractCliError(res, fallbackMsg) {
  const raw = (res?.stderr || res?.stdout || "").trim();
  if (!raw) return fallbackMsg;
  try {
    const parsed = JSON.parse(raw);
    return parsed?.error?.message || parsed?.message || fallbackMsg;
  } catch {
    return raw.split(/\r?\n/)[0].slice(0, 180) || fallbackMsg;
  }
}
async function ensureServerForOpen({ origin, fetchStatus, controller }) {
  const status = await fetchStatus(origin);
  if (status?.ok) return { ok: true, status };
  try {
    const started = await controller.ensureServerRunning();
    const refreshed = await controller.refreshStatusBar();
    if (started?.action === "skipped" || !refreshed?.ok) {
      return { ok: false, error: "\u65E0\u6CD5\u542F\u52A8\u672C\u5730\u753B\u5E03\u670D\u52A1\uFF1A\u672A\u627E\u5230\u53EF\u7528\u7684\u753B\u5E03\u9879\u76EE\u6216\u5185\u7F6E\u542F\u52A8\u793A\u4F8B\u3002" };
    }
    return { ok: true, status: refreshed };
  } catch (error) {
    return { ok: false, error: `\u542F\u52A8\u672C\u5730\u753B\u5E03\u670D\u52A1\u5931\u8D25\uFF1A${formatErrorMessage(error)}` };
  }
}

// src/clipboard-helper.mjs
import { spawn as spawn2 } from "node:child_process";
var DEFAULT_CLIPBOARD_TIMEOUT_MS = 3e3;
function pipeToCommand(cmd, args, text, { spawnImpl = spawn2, baseEnv = process.env, timeoutMs = DEFAULT_CLIPBOARD_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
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
      LANG: "en_US.UTF-8",
      LC_CTYPE: "UTF-8"
    };
    let child;
    try {
      child = spawnImpl(cmd, args, { stdio: ["pipe", "ignore", "pipe"], env });
    } catch (error) {
      finish({ ok: false, error: formatErrorMessage(error) });
      return;
    }
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timer = null;
        try {
          child.kill?.("SIGKILL");
        } catch {
        }
        finish({ ok: false, error: `${cmd} \u6267\u884C\u8D85\u65F6\uFF08${timeoutMs}ms\uFF09` });
      }, timeoutMs);
      timer.unref?.();
    }
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 1e3) stderr += String(chunk);
    });
    child.on("error", (error) => {
      finish({ ok: false, error: formatErrorMessage(error) });
    });
    child.on("close", (code) => {
      if (code === 0) {
        finish({ ok: true });
      } else {
        finish({ ok: false, error: stderr.trim() || `${cmd} exited with code ${code}` });
      }
    });
    try {
      child.stdin?.end(Buffer.from(text, "utf8"));
    } catch (error) {
      finish({ ok: false, error: formatErrorMessage(error) });
    }
  });
}
function getClipboardCommands(platform) {
  if (platform === "darwin") return [["pbcopy", []]];
  if (platform === "win32") {
    return [
      [
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; $input | Set-Clipboard"
        ]
      ],
      ["clip", []]
    ];
  }
  return [
    ["wl-copy", []],
    ["xclip", ["-selection", "clipboard"]],
    ["xsel", ["--clipboard", "--input"]]
  ];
}
async function writeClipboardText(text, deps = {}) {
  if (typeof text !== "string" || text.length === 0) {
    return { ok: false, error: "\u590D\u5236\u5185\u5BB9\u4E3A\u7A7A\u3002" };
  }
  const platform = deps.platform ?? process.platform;
  const spawnImpl = deps.spawn ?? spawn2;
  const baseEnv = deps.env ?? process.env;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_CLIPBOARD_TIMEOUT_MS;
  const commands = getClipboardCommands(platform);
  let lastError = "\u5F53\u524D\u7CFB\u7EDF\u4E0D\u652F\u6301\u526A\u8D34\u677F\u5199\u5165\u3002";
  for (const [cmd, args] of commands) {
    const res = await pipeToCommand(cmd, args, text, { spawnImpl, baseEnv, timeoutMs });
    if (res.ok) return { ok: true };
    if (res.error) lastError = res.error;
  }
  return { ok: false, error: `\u5199\u5165\u526A\u8D34\u677F\u5931\u8D25\uFF1A${lastError}` };
}

// src/runtime-dropper.mjs
import { constants as constants3, existsSync } from "node:fs";
import {
  access,
  copyFile,
  lstat as lstat6,
  mkdir as mkdir2,
  readdir,
  readFile as readFile6,
  readlink as readlink2,
  rename as rename2,
  rm,
  stat as stat3,
  symlink,
  writeFile as writeFile2
} from "node:fs/promises";
import os3 from "node:os";
import path8 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
var HERE = path8.dirname(fileURLToPath2(import.meta.url));
var MISSING_PATH_CODES = (
  /** @type {const} */
  ["ENOENT", "ENOTDIR"]
);
var MISSING_LINK_CODES = (
  /** @type {const} */
  ["ENOENT", "EINVAL"]
);
function resolvePluginRoot(here = HERE) {
  const parent = path8.resolve(here, "..");
  if (existsSync(path8.join(parent, "orca-plugin.json")) || existsSync(path8.join(parent, "packages", "mcp", "dist"))) {
    return parent;
  }
  const workspaceRoot = path8.resolve(here, "..", "..", "..");
  if (existsSync(path8.join(workspaceRoot, "orca-plugin.json")) || existsSync(path8.join(workspaceRoot, "packages", "mcp", "dist"))) {
    return workspaceRoot;
  }
  return parent;
}
var PLUGIN_ROOT = resolvePluginRoot(HERE);
var CORE_RUNTIME_FILES = [
  "mcp-stdio.mjs",
  "guide.md",
  "server/server.mjs",
  "server/bridge.js",
  "canvas-dist/index.html",
  "canvas-dist/workspace.js",
  "canvas-dist/workspace.css"
];
var RUNTIME_ENTRYPOINTS = ["mcp-stdio.mjs", "guide.md", "schema", "stage-kit", "server", "canvas-dist", "version.json"];
var DEFAULT_KEEP_RELEASES = 3;
var DEFAULT_RELEASE_MAX_AGE_MS = 24 * 60 * 60 * 1e3;
var DEFAULT_LOCAL_RELEASE_MAX_AGE_MS = 20 * 60 * 1e3;
function isLocalDevRelease(nameOrVersion) {
  return typeof nameOrVersion === "string" && nameOrVersion.includes("-local.");
}
function parseTempRuntimeOwnerPid(name) {
  if (typeof name !== "string" || !name) return null;
  const stagingOrCurrent = /^\.?(?:staging|current\.tmp)-(\d+)(?:-|$)/.exec(name);
  if (stagingOrCurrent) {
    const pid = Number(stagingOrCurrent[1]);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  }
  const linkWithTs = /^\.?link\.tmp-.+?-(\d+)-\d+-[A-Za-z0-9]+$/.exec(name);
  if (linkWithTs) {
    const pid = Number(linkWithTs[1]);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  }
  const linkFallback = /^\.?link\.tmp-.+?-(\d+)-[^-]+$/.exec(name);
  if (linkFallback) {
    const pid = Number(linkFallback[1]);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  }
  return null;
}
async function existsNonEmptyReadable(targetPath) {
  try {
    await access(targetPath, constants3.R_OK);
    const info = await stat3(targetPath);
    return info.isFile() && info.size > 0;
  } catch (error) {
    if (!isExpectedErrorCode(error, MISSING_PATH_CODES)) {
      logPluginError(`\u68C0\u67E5\u8FD0\u884C\u65F6\u6587\u4EF6\u53EF\u8BFB\u6027\u5931\u8D25 (${path8.basename(targetPath)})`, error);
    }
    return false;
  }
}
async function copyDirFiles(srcDir, dstDir) {
  await mkdir2(dstDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const src = path8.join(srcDir, entry.name);
    const dst = path8.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirFiles(src, dst);
    } else if (entry.isFile()) {
      await copyFile(src, dst);
    }
  }
}
async function listRelativeFiles(dir, prefix = "", exclude = /* @__PURE__ */ new Set()) {
  const entries = await ignoreExpectedError(
    () => readdir(dir, { withFileTypes: true }),
    MISSING_PATH_CODES,
    /** @type {import('node:fs').Dirent[]} */
    []
  );
  const files = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (exclude.has(rel)) continue;
    const full = path8.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listRelativeFiles(full, rel, exclude));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files;
}
async function atomicSymlink(target, linkPath, type = void 0) {
  const dir = path8.dirname(linkPath);
  const name = path8.basename(linkPath);
  const tmpLink = path8.join(dir, `.link.tmp-${name}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  const existing = await ignoreExpectedError(() => lstat6(linkPath), MISSING_PATH_CODES, null);
  if (existing?.isSymbolicLink()) {
    const currentTarget = await ignoreExpectedError(() => readlink2(linkPath), MISSING_LINK_CODES, null);
    if (currentTarget === target) return;
  }
  await symlink(target, tmpLink, type);
  if (existing && !existing.isSymbolicLink()) {
    await rm(linkPath, { recursive: true, force: true });
  }
  try {
    await rename2(tmpLink, linkPath);
  } catch (error) {
    await disposeQuietly(
      () => rm(tmpLink, { force: true }),
      (err) => logPluginError(`\u6E05\u7406\u4E34\u65F6\u7B26\u53F7\u94FE\u63A5\u5931\u8D25 (${name})`, err)
    );
    throw error;
  }
}
async function cleanupRuntimeLeftovers(runtime, activeReleaseName, {
  keepReleases = DEFAULT_KEEP_RELEASES,
  releaseMaxAgeMs = DEFAULT_RELEASE_MAX_AGE_MS,
  localReleaseMaxAgeMs = DEFAULT_LOCAL_RELEASE_MAX_AGE_MS
} = {}) {
  const now = Date.now();
  const topEntries = await ignoreExpectedError(
    () => readdir(runtime, { withFileTypes: true }),
    MISSING_PATH_CODES,
    /** @type {import('node:fs').Dirent[]} */
    []
  );
  for (const entry of topEntries) {
    const ownerPid = parseTempRuntimeOwnerPid(entry.name);
    if (!ownerPid) continue;
    const full = path8.join(runtime, entry.name);
    const info = await ignoreExpectedError(() => lstat6(full), MISSING_PATH_CODES, null);
    if (!info) continue;
    if (!pidAlive(ownerPid) || now - info.mtimeMs > 5e3) {
      await disposeQuietly(
        () => rm(full, { recursive: true, force: true }),
        (err) => logPluginError(`\u6E05\u7406\u8FC7\u671F\u4E34\u65F6\u8FD0\u884C\u65F6\u76EE\u5F55\u5931\u8D25 (${entry.name})`, err)
      );
    }
  }
  const releasesDir = path8.join(runtime, "releases");
  const activeTarget = await ignoreExpectedError(
    () => readlink2(path8.join(runtime, "current")),
    MISSING_LINK_CODES,
    null
  );
  const activeFromLink = activeTarget ? path8.basename(activeTarget) : activeReleaseName;
  const releases = await ignoreExpectedError(
    () => readdir(releasesDir, { withFileTypes: true }),
    MISSING_PATH_CODES,
    /** @type {import('node:fs').Dirent[]} */
    []
  );
  const releaseEntries = [];
  for (const entry of releases) {
    if (!entry.isDirectory()) continue;
    const full = path8.join(releasesDir, entry.name);
    const info = await ignoreExpectedError(() => lstat6(full), MISSING_PATH_CODES, null);
    if (!info) continue;
    releaseEntries.push({ name: entry.name, full, mtimeMs: info.mtimeMs });
  }
  releaseEntries.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  const recentNames = new Set(releaseEntries.slice(0, Math.max(0, keepReleases)).map((item) => item.name));
  for (const item of releaseEntries) {
    if (item.name === activeReleaseName || item.name === activeFromLink) continue;
    if (recentNames.has(item.name)) continue;
    const maxAgeMs = isLocalDevRelease(item.name) ? localReleaseMaxAgeMs : releaseMaxAgeMs;
    if (now - item.mtimeMs >= maxAgeMs) {
      await disposeQuietly(
        () => rm(item.full, { recursive: true, force: true }),
        (err) => logPluginError(`\u6E05\u7406\u5386\u53F2\u8FD0\u884C\u65F6\u7248\u672C\u5931\u8D25 (${item.name})`, err)
      );
    }
  }
}
async function checkSkipRuntimeDrop({
  pluginRoot,
  runtime,
  installedVersion,
  installedSource,
  targetVersion,
  source,
  currentStat,
  allPresent,
  corePresent
}) {
  if (installedVersion && compareSemver(installedVersion, targetVersion) > 0) {
    return { runtime, updated: false, version: installedVersion, skippedReason: "older-version" };
  }
  const gitEntryStat = await ignoreExpectedError(() => lstat6(path8.join(pluginRoot, ".git")), MISSING_PATH_CODES, null);
  const isDefaultGlobalRuntime = path8.resolve(runtime) === path8.resolve(os3.homedir(), ".miyoo", "runtime");
  const hasExistingRuntime = installedVersion !== null || Boolean(currentStat?.isSymbolicLink());
  if (gitEntryStat?.isFile() && (isDefaultGlobalRuntime || hasExistingRuntime)) {
    return { runtime, updated: false, version: installedVersion ?? targetVersion, skippedReason: "linked-worktree" };
  }
  if (installedSource === "local-main" && installedVersion === targetVersion && !source && corePresent) {
    return { runtime, updated: false, version: installedVersion, skippedReason: "local-main-protected" };
  }
  if (installedVersion === targetVersion && allPresent) {
    return { runtime, updated: false, version: targetVersion };
  }
  return null;
}
async function stageRuntimeRelease({
  runtime,
  releasesDir,
  pluginRoot,
  mcpDist,
  serverDist,
  canvasDist,
  manifestPath,
  manifest,
  requiredRelatives,
  targetVersion,
  releaseName,
  token,
  source,
  commit
}) {
  const stagingDir = path8.join(runtime, `.staging-${token}`);
  const releaseDir = path8.join(releasesDir, releaseName);
  try {
    await mkdir2(stagingDir, { recursive: true });
    await Promise.all([
      copyFile(path8.join(mcpDist, "mcp-stdio.mjs"), path8.join(stagingDir, "mcp-stdio.mjs")),
      copyFile(path8.join(mcpDist, "guide.md"), path8.join(stagingDir, "guide.md")),
      ...manifest ? [copyFile(manifestPath, path8.join(stagingDir, "runtime-manifest.json"))] : [],
      copyDirFiles(path8.join(mcpDist, "schema"), path8.join(stagingDir, "schema")),
      ...await existsNonEmptyReadable(path8.join(mcpDist, "stage-kit", "miyoo-stage-kit.js")) ? [copyDirFiles(path8.join(mcpDist, "stage-kit"), path8.join(stagingDir, "stage-kit"))] : [],
      copyDirFiles(serverDist, path8.join(stagingDir, "server")),
      copyDirFiles(canvasDist, path8.join(stagingDir, "canvas-dist"))
    ]);
    const checks = await Promise.all(requiredRelatives.map(async (rel) => ({
      rel,
      ok: await existsNonEmptyReadable(path8.join(stagingDir, rel))
    })));
    const missing = checks.filter((item) => !item.ok).map((item) => item.rel);
    if (missing.length) {
      throw new Error(`\u8FD0\u884C\u65F6\u843D\u76D8\u6821\u9A8C\u5931\u8D25\uFF0C\u7F3A\u5C11\u6216\u4E3A\u7A7A\u7684\u6587\u4EF6: ${missing.join(", ")}`);
    }
    const versionPayload = {
      version: targetVersion,
      release: releaseName,
      pluginRoot: path8.resolve(pluginRoot),
      ...source ? { source } : {},
      ...commit ? { commit } : {}
    };
    await writeFile2(
      path8.join(stagingDir, "version.json"),
      JSON.stringify(versionPayload, null, 2) + "\n",
      "utf8"
    );
    await rename2(stagingDir, releaseDir);
  } catch (error) {
    await disposeQuietly(
      () => rm(stagingDir, { recursive: true, force: true }),
      (err) => logPluginError("\u6E05\u7406 staging \u76EE\u5F55\u5931\u8D25", err)
    );
    throw error;
  }
}
async function ensureRuntimeDropped(pluginRoot = PLUGIN_ROOT, options = {}) {
  const runtime = runtimeDir(void 0);
  const mcpDist = path8.join(pluginRoot, "packages", "mcp", "dist");
  const serverDist = path8.join(pluginRoot, "packages", "server", "dist");
  const canvasDist = path8.join(pluginRoot, "packages", "canvas", "dist");
  const manifestPath = path8.join(mcpDist, "runtime-manifest.json");
  let manifest = null;
  try {
    manifest = JSON.parse(await readFile6(manifestPath, "utf8"));
  } catch (error) {
    if (!isExpectedErrorCode(error, MISSING_PATH_CODES)) {
      logPluginError("\u8BFB\u53D6 runtime-manifest.json \u5931\u8D25", error);
    }
  }
  const targetVersion = options.version ?? manifest?.version ?? PLUGIN_VERSION;
  const force = options.force === true;
  const source = typeof options.source === "string" && options.source.trim() ? options.source.trim() : null;
  const commit = typeof options.commit === "string" && options.commit.trim() ? options.commit.trim() : null;
  const keepReleases = options.keepReleases ?? DEFAULT_KEEP_RELEASES;
  const releaseMaxAgeMs = options.releaseMaxAgeMs ?? DEFAULT_RELEASE_MAX_AGE_MS;
  const localReleaseMaxAgeMs = options.localReleaseMaxAgeMs ?? DEFAULT_LOCAL_RELEASE_MAX_AGE_MS;
  const discoveredFiles = [
    ...await listRelativeFiles(mcpDist, "", /* @__PURE__ */ new Set(["runtime-manifest.json"])),
    ...await listRelativeFiles(serverDist, "server"),
    ...await listRelativeFiles(canvasDist, "canvas-dist")
  ];
  const hasSchemaFiles = discoveredFiles.some((rel) => /^schema\/.+\.schema\.json$/.test(rel));
  const hasServerSchemaFiles = discoveredFiles.some((rel) => /^server\/schema\/.+\.schema\.json$/.test(rel));
  const requiredRelatives = Array.from(/* @__PURE__ */ new Set([
    ...CORE_RUNTIME_FILES,
    ...Array.isArray(manifest?.requiredFiles) ? manifest.requiredFiles : [],
    ...discoveredFiles
  ]));
  const versionFile = path8.join(runtime, "version.json");
  const currentLink = path8.join(runtime, "current");
  let installedVersion = null;
  let installedSource = null;
  try {
    const versionData = JSON.parse(await readFile6(versionFile, "utf8"));
    installedVersion = typeof versionData?.version === "string" ? versionData.version : null;
    installedSource = typeof versionData?.source === "string" ? versionData.source : null;
  } catch (error) {
    if (!isExpectedErrorCode(error, MISSING_PATH_CODES)) {
      logPluginError("\u8BFB\u53D6\u5DF2\u5B89\u88C5 version.json \u5931\u8D25\uFF0C\u5C06\u91CD\u65B0\u843D\u76D8", error);
    }
  }
  const currentStat = await ignoreExpectedError(() => lstat6(currentLink), MISSING_PATH_CODES, null);
  const coreRelativeSet = new Set(CORE_RUNTIME_FILES);
  const extraRelatives = requiredRelatives.filter((rel) => !coreRelativeSet.has(rel));
  const corePresent = hasSchemaFiles && hasServerSchemaFiles && Boolean(currentStat?.isSymbolicLink()) && (await Promise.all(CORE_RUNTIME_FILES.map((rel) => existsNonEmptyReadable(path8.join(runtime, rel))))).every(Boolean);
  const allPresent = corePresent && (await Promise.all(extraRelatives.map((rel) => existsNonEmptyReadable(path8.join(runtime, rel))))).every(Boolean);
  if (!force) {
    const skipped = await checkSkipRuntimeDrop({
      pluginRoot,
      runtime,
      installedVersion,
      installedSource,
      targetVersion,
      source,
      currentStat,
      allPresent,
      corePresent
    });
    if (skipped) return skipped;
  }
  await mkdir2(runtime, { recursive: true });
  const releasesDir = path8.join(runtime, "releases");
  await mkdir2(releasesDir, { recursive: true });
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const safeVer = String(targetVersion).replace(/[^a-zA-Z0-9._-]+/g, "_") || "v0";
  const releaseName = `${safeVer}-${token}`;
  await stageRuntimeRelease({
    runtime,
    releasesDir,
    pluginRoot,
    mcpDist,
    serverDist,
    canvasDist,
    manifestPath,
    manifest,
    requiredRelatives,
    targetVersion,
    releaseName,
    token,
    source,
    commit
  });
  const symlinkType = process.platform === "win32" ? "junction" : void 0;
  const tmpCurrent = path8.join(runtime, `.current.tmp-${token}`);
  try {
    await symlink(path8.join("releases", releaseName), tmpCurrent, symlinkType);
    await rename2(tmpCurrent, currentLink);
  } catch (error) {
    await disposeQuietly(
      () => rm(tmpCurrent, { force: true }),
      (err) => logPluginError("\u6E05\u7406\u4E34\u65F6 current \u94FE\u63A5\u5931\u8D25", err)
    );
    throw error;
  }
  for (const name of RUNTIME_ENTRYPOINTS) {
    const target = path8.join("current", name);
    const linkType = process.platform === "win32" && !name.includes(".") ? "junction" : void 0;
    await atomicSymlink(target, path8.join(runtime, name), linkType);
  }
  await cleanupRuntimeLeftovers(runtime, releaseName, { keepReleases, releaseMaxAgeMs, localReleaseMaxAgeMs });
  return { runtime, updated: true, version: targetVersion, release: releaseName };
}

// src/panel-state-helper.mjs
import path9 from "node:path";
function normalizeProjectSlug(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed || trimmed === "." || trimmed === "..") return null;
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..") || trimmed.includes("\0")) {
    return null;
  }
  return trimmed;
}
function normalizeServices(rawServices) {
  if (!Array.isArray(rawServices)) return [];
  return rawServices.filter((item) => item && typeof item === "object").map((item) => {
    const s = (
      /** @type {Record<string, any>} */
      item
    );
    const id = typeof s.id === "string" ? s.id : typeof s.name === "string" ? s.name : "default";
    const label = typeof s.label === "string" && s.label.trim() ? s.label.trim() : typeof s.name === "string" && s.name.trim() ? s.name.trim() : id;
    const proxy = s.proxy !== false;
    const origin = typeof s.origin === "string" && s.origin ? s.origin : null;
    const proxyOrigin = typeof s.proxyOrigin === "string" && s.proxyOrigin ? s.proxyOrigin : null;
    return {
      id,
      name: typeof s.name === "string" && s.name.trim() ? s.name.trim() : id,
      label,
      proxy,
      status: proxy ? "proxied" : "direct",
      origin,
      proxyOrigin
    };
  });
}
function normalizeDiagnostics(rawDiagnostics) {
  if (!Array.isArray(rawDiagnostics)) {
    return { count: 0, summary: null, items: [] };
  }
  const items = rawDiagnostics.filter((item) => item && typeof item === "object").map((item) => {
    const d = (
      /** @type {Record<string, any>} */
      item
    );
    return {
      level: typeof d.level === "string" ? d.level : "warning",
      code: typeof d.code === "string" ? d.code : "UNKNOWN",
      path: typeof d.path === "string" ? d.path : "/",
      message: typeof d.message === "string" ? d.message : ""
    };
  });
  const firstMessage = items.find((item) => item.message)?.message ?? null;
  return {
    count: items.length,
    summary: firstMessage,
    items: items.slice(0, 5)
  };
}
function normalizeProjects(rawProjects) {
  if (!Array.isArray(rawProjects)) return [];
  return rawProjects.filter((item) => item && typeof item === "object").map((item) => {
    const p = (
      /** @type {Record<string, any>} */
      item
    );
    const slug = normalizeProjectSlug(p.slug);
    const projectDir = typeof p.projectDir === "string" && p.projectDir ? p.projectDir : null;
    const fallbackTitle = projectDir ? path9.basename(projectDir) : slug || "\u672A\u547D\u540D\u9879\u76EE";
    return {
      slug: slug ?? void 0,
      title: typeof p.title === "string" && p.title.trim() ? p.title.trim() : fallbackTitle,
      projectDir: projectDir ?? void 0,
      boardCount: typeof p.boardCount === "number" && Number.isFinite(p.boardCount) ? p.boardCount : null,
      loaded: typeof p.loaded === "boolean" ? p.loaded : void 0,
      url: typeof p.url === "string" && p.url ? p.url : slug ? `/${slug}/` : "/"
    };
  });
}
async function fetchPendingChangesCount(origin, slug, { fetchImpl = fetch, timeoutMs = 1200 } = {}) {
  const safeSlug = normalizeProjectSlug(slug);
  if (!origin || !safeSlug) return null;
  const base = origin.replace(/\/+$/, "");
  const url = `${base}/${encodeURIComponent(safeSlug)}/api/changes`;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Referer: `${base}/${encodeURIComponent(safeSlug)}/`
      },
      ...controller ? { signal: controller.signal } : {}
    });
    if (!res?.ok) return null;
    const payload = await res.json();
    const items = payload?.data?.items;
    if (Array.isArray(items)) {
      return items.filter((item) => item && typeof item === "object" && item.status !== "verified" && item.removedFromSource !== true && item.anchorState !== "removed" && !item.legacyResolved).length;
    }
    const remaining = payload?.summary?.counts?.remaining;
    if (typeof remaining === "number" && Number.isFinite(remaining)) {
      return Math.max(0, remaining);
    }
    return null;
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
function buildPanelStatePayload({
  status,
  port,
  origin,
  currentVersion,
  pluginKey,
  isDev,
  remoteState,
  updating,
  receipt,
  changelog = null,
  pendingChangesCount = null
}) {
  const projects = normalizeProjects(status?.projects);
  const slug = normalizeProjectSlug(status?.slug);
  const projectDir = typeof status?.projectDir === "string" && status.projectDir ? status.projectDir : null;
  const activeProject = slug ? projects.find((item) => item.slug === slug) : void 0;
  const projectName = activeProject?.title || (projectDir ? path9.basename(projectDir) : null);
  const boardCount = typeof status?.boardCount === "number" && Number.isFinite(status.boardCount) ? status.boardCount : typeof activeProject?.boardCount === "number" ? activeProject.boardCount : null;
  return {
    currentVersion,
    pluginKey,
    isDev: Boolean(isDev),
    server: {
      ok: Boolean(status?.ok),
      port: typeof status?.port === "number" ? status.port : port,
      origin: typeof status?.origin === "string" && status.origin ? status.origin : origin,
      version: status?.version ?? null,
      pid: Number.isSafeInteger(status?.pid) ? status.pid : null,
      slug,
      projectDir,
      projectName,
      boardCount,
      pendingChangesCount: typeof pendingChangesCount === "number" && Number.isFinite(pendingChangesCount) ? Math.max(0, pendingChangesCount) : null,
      services: normalizeServices(status?.services),
      diagnostics: normalizeDiagnostics(status?.diagnostics),
      projects
    },
    remote: { ...remoteState },
    updating: Boolean(updating),
    receipt,
    ...changelog ? { changelog } : {}
  };
}

// src/server-controller.mjs
import { lstat as lstat7 } from "node:fs/promises";
import path10 from "node:path";
var SERVER_PORT = DEFAULT_SERVER_PORT;
var MISSING_PATH_CODES2 = (
  /** @type {const} */
  ["ENOENT", "ENOTDIR"]
);
async function resolveProfileIfPresent(projectRoot, miyooHomeDir) {
  const projectId = projectIdFor(projectRoot);
  const profileDir = profileDirFor(projectId, miyooHomeDir);
  const entry = await ignoreExpectedError(
    () => lstat7(path10.join(profileDir, "profile.json")),
    MISSING_PATH_CODES2,
    null
  );
  return entry?.isFile() ? profileDir : null;
}
async function resolveEffectiveProfile(candidateProfileDir, projectRoot, miyooHomeDir) {
  if (candidateProfileDir) {
    const entry = await ignoreExpectedError(
      () => lstat7(path10.join(candidateProfileDir, "profile.json")),
      MISSING_PATH_CODES2,
      null
    );
    if (entry?.isFile()) return candidateProfileDir;
  }
  return resolveProfileIfPresent(projectRoot, miyooHomeDir);
}
async function resolveRecentRealProject(pluginRoot, miyooHomeDir) {
  const recent = await readRecentProjects({ miyooHomeDir });
  for (const item of recent.projects) {
    if (!item?.projectDir) continue;
    if (await isBuiltinExampleProject(item.projectDir, { pluginRoot })) continue;
    if (!await hasCanvasProject(item.projectDir)) continue;
    return {
      projectDir: item.projectDir,
      profileDir: await resolveEffectiveProfile(item.profileDir, item.projectDir, miyooHomeDir)
    };
  }
  return null;
}
async function hasCanvasProject(projectRoot) {
  const entry = await ignoreExpectedError(
    () => lstat7(path10.join(projectRoot, "canvas", "canvas.json")),
    MISSING_PATH_CODES2,
    null
  );
  return Boolean(entry?.isFile());
}
async function readActiveWorkspace(orca) {
  if (typeof orca?.host?.call !== "function") return null;
  try {
    const ctx = await orca.host.call("workspace.readContext", {});
    if (!ctx?.workspaceId) return null;
    const listed = await orca.host.call("workspace.list", {}).catch((error) => {
      logPluginError("\u8BFB\u53D6\u5DE5\u4F5C\u533A\u5217\u8868\u5931\u8D25", error);
      return null;
    });
    const match = Array.isArray(listed?.workspaces) ? listed.workspaces.find((ws) => ws.id === ctx.workspaceId) : void 0;
    return {
      workspaceId: ctx.workspaceId,
      branch: ctx.branch,
      displayName: ctx.displayName,
      path: match && (!match.hostId || match.hostId === "local") ? match.path : null
    };
  } catch (error) {
    logPluginError("\u8BFB\u53D6\u5F53\u524D\u5DE5\u4F5C\u533A\u4E0A\u4E0B\u6587\u5931\u8D25", error);
    return null;
  }
}
async function resolveInitialTarget(orca, pluginRoot, port = SERVER_PORT, miyooHomeDir = void 0) {
  try {
    await cleanRecentProjects({ miyooHomeDir, pluginRoot });
  } catch (error) {
    const message = `\u6E05\u7406\u9879\u76EE\u767B\u8BB0\u8868\u5931\u8D25\uFF0C\u5DF2\u8DF3\u8FC7\u7EE7\u7EED\u542F\u52A8: ${formatErrorMessage(error)}`;
    orca?.log?.(message);
    console.warn(`[miyoo-worker] ${message}`);
  }
  const origin = canvasOriginFor(port);
  const ws = await readActiveWorkspace(orca);
  if (ws?.path) {
    const location = await resolveProjectLocation(ws.path).catch((error) => {
      if (!isExpectedErrorCode(error, MISSING_PATH_CODES2)) {
        logPluginError("\u89E3\u6790\u5DE5\u4F5C\u533A\u9879\u76EE\u8DEF\u5F84\u5931\u8D25", error);
      }
      return null;
    });
    if (location?.root && await hasCanvasProject(location.root)) {
      return {
        projectDir: location.root,
        profileDir: await resolveProfileIfPresent(location.root, miyooHomeDir),
        workspace: ws,
        isExample: await isBuiltinExampleProject(location.root, { pluginRoot })
      };
    }
  }
  const running = await fetchServerStatus(origin);
  if (running?.ok && running.projectDir && await hasCanvasProject(running.projectDir)) {
    if (!await isBuiltinExampleProject(running.projectDir, { pluginRoot })) {
      return {
        projectDir: running.projectDir,
        profileDir: await resolveEffectiveProfile(running.profileDir, running.projectDir, miyooHomeDir),
        workspace: ws,
        isExample: false
      };
    }
  }
  const lock = await readServerLock(port, miyooHomeDir);
  if (lock?.projectDir && await hasCanvasProject(lock.projectDir)) {
    if (!await isBuiltinExampleProject(lock.projectDir, { pluginRoot })) {
      return {
        projectDir: lock.projectDir,
        profileDir: await resolveEffectiveProfile(lock.profileDir, lock.projectDir, miyooHomeDir),
        workspace: ws,
        isExample: false
      };
    }
  }
  const recent = await resolveRecentRealProject(pluginRoot, miyooHomeDir);
  if (recent) {
    return {
      projectDir: recent.projectDir,
      profileDir: recent.profileDir,
      workspace: ws,
      isExample: false
    };
  }
  for (const fallback of [
    path10.join(pluginRoot, "assets", "starter-project"),
    path10.join(pluginRoot, "packages", "server", "test", "fixtures", "schema-v0"),
    path10.join(pluginRoot, "examples", "schema-v0")
  ]) {
    if (await hasCanvasProject(fallback)) {
      return { projectDir: fallback, profileDir: null, workspace: ws, isExample: true };
    }
  }
  if (running?.ok && running.projectDir && await hasCanvasProject(running.projectDir)) {
    return {
      projectDir: running.projectDir,
      profileDir: await resolveEffectiveProfile(running.profileDir, running.projectDir, miyooHomeDir),
      workspace: ws,
      isExample: true
    };
  }
  if (lock?.projectDir && await hasCanvasProject(lock.projectDir)) {
    return {
      projectDir: lock.projectDir,
      profileDir: await resolveEffectiveProfile(lock.profileDir, lock.projectDir, miyooHomeDir),
      workspace: ws,
      isExample: true
    };
  }
  return null;
}
function createServerController({
  orca = null,
  pluginRoot = PLUGIN_ROOT,
  port = SERVER_PORT,
  serverScript,
  canvasDist,
  expectedVersion = PLUGIN_VERSION,
  extraEnv = {},
  getUpdateState = null
} = {}) {
  const origin = canvasOriginFor(port);
  const scopedHome = extraEnv.MIYOO_HOME ? path10.resolve(extraEnv.MIYOO_HOME) : miyooHome(void 0);
  const scopedEnv = { MIYOO_HOME: scopedHome, ...extraEnv };
  async function ensureServerRunning() {
    const target = await resolveInitialTarget(orca, pluginRoot, port, scopedHome);
    if (!target) return { action: "skipped", origin, status: await fetchServerStatus(origin) };
    return ensureProjectServer({
      projectDir: target.projectDir,
      profileDir: target.profileDir,
      slug: void 0,
      title: void 0,
      port,
      serverScript,
      canvasDist,
      expectedVersion,
      extraEnv: scopedEnv,
      trackRecent: !target.isExample,
      pluginRoot
    });
  }
  async function checkAndRestartIfNeeded() {
    const current = await fetchServerStatus(origin);
    if (!current?.ok || current.port !== port || current.version !== expectedVersion || !Array.isArray(current.projects)) {
      return ensureServerRunning();
    }
    return { action: "running", status: current, origin };
  }
  async function refreshStatusBar() {
    const status = await fetchServerStatus(origin);
    const count = Array.isArray(status?.projects) ? status.projects.length : 0;
    const label = count > 1 ? `${count} \u4E2A\u9879\u76EE` : status?.projectDir ? path10.basename(status.projectDir) : "idle";
    const updateState = typeof getUpdateState === "function" ? getUpdateState() : null;
    const bar = formatStatusBarState({
      status,
      port,
      label,
      currentVersion: expectedVersion,
      latestVersion: updateState?.latestVersion ?? null,
      hasUpdate: Boolean(updateState?.hasUpdate)
    });
    if (orca?.host?.call) {
      try {
        await orca.host.call("statusBar.update", bar);
      } catch (error) {
        orca.log?.(`statusBar.update failed: ${formatErrorMessage(error)}`);
      }
    }
    return status;
  }
  return {
    port,
    origin,
    ensureServerRunning,
    checkAndRestartIfNeeded,
    refreshStatusBar
  };
}
async function fetchEnvironmentReport({ origin, port, online, projectDir }) {
  if (online) {
    const lock = await readServerLock(port);
    const query = projectDir ? `?projectDir=${encodeURIComponent(projectDir)}` : "";
    const res = await localRequest(origin, `/api/environment${query}`, {
      headers: lock?.token ? { "X-Miyoo-Control-Token": String(lock.token) } : {},
      timeoutMs: 8e3
    });
    if (res?.status === 200 && res.json?.surfaces) return res.json;
  }
  return {
    ok: true,
    offline: true,
    checkedAt: Date.now(),
    projectName: projectDir ? path10.basename(projectDir) : null,
    surfaces: {
      web: { status: "missing", summary: "\u672C\u5730\u753B\u5E03\u670D\u52A1\u672A\u542F\u52A8\uFF0C\u8BF7\u5148\u542F\u52A8\u753B\u5E03\u670D\u52A1\u540E\u91CD\u65B0\u4F53\u68C0" },
      miniapp: { status: "missing", summary: "\u7B49\u5F85\u672C\u5730\u753B\u5E03\u670D\u52A1\u542F\u52A8\u540E\u5728\u7EBF\u4F53\u68C0" },
      ios: { status: "missing", summary: "\u7B49\u5F85\u672C\u5730\u753B\u5E03\u670D\u52A1\u542F\u52A8\u540E\u5728\u7EBF\u4F53\u68C0" },
      android: { status: "missing", summary: "\u7B49\u5F85\u672C\u5730\u753B\u5E03\u670D\u52A1\u542F\u52A8\u540E\u5728\u7EBF\u4F53\u68C0" },
      harmony: { status: "missing", summary: "\u7B49\u5F85\u672C\u5730\u753B\u5E03\u670D\u52A1\u542F\u52A8\u540E\u5728\u7EBF\u4F53\u68C0" }
    },
    autoActions: [],
    consentActions: [],
    manualGuides: [
      {
        title: "\u542F\u52A8\u672C\u5730\u753B\u5E03\u670D\u52A1\u4EE5\u6267\u884C\u5B8C\u6574\u591A\u7AEF\u4F53\u68C0",
        why: "\u63D2\u4EF6\u4FA7\u5DF2\u5265\u79BB\u79BB\u7EBF\u5B50\u8FDB\u7A0B\u63A2\u6D4B\uFF0C\u5B8C\u6574\u73AF\u5883\u4F53\u68C0\u7531\u672C\u673A\u753B\u5E03\u670D\u52A1\u7EDF\u4E00\u6267\u884C",
        steps: ["\u5728\u63D2\u4EF6\u9762\u677F\u70B9\u51FB\u300C\u6253\u5F00\u753B\u5E03\u300D\u6216\u300C\u91CD\u542F\u670D\u52A1\u300D\u542F\u52A8\u672C\u5730\u753B\u5E03\u670D\u52A1", "\u670D\u52A1\u5C31\u7EEA\u540E\u518D\u70B9\u51FB\u300C\u91CD\u65B0\u4F53\u68C0\u300D"]
      }
    ],
    redLines: []
  };
}

// src/main.mjs
var CANVAS_ORIGIN = canvasOriginFor(SERVER_PORT);
var ORCA_FALLBACK = "/Applications/Orca.app/Contents/Resources/bin/orca";
var HERE2 = path11.dirname(fileURLToPath3(import.meta.url));
var MISSING_PATH_CODES3 = (
  /** @type {const} */
  ["ENOENT", "ENOTDIR"]
);
var activeTimers = /* @__PURE__ */ new Set();
async function runOrcaCli(args, opts = {}) {
  const cliOpts = { maxOutputBytes: null, maxBuffer: 2 * 1024 * 1024, ...opts };
  const attempts = [];
  for (const cmd of ["orca", ORCA_FALLBACK]) {
    const result = await runExec(cmd, args, cliOpts);
    attempts.push(result);
    if (result.ok || result.code !== "ENOENT") {
      return { ...result, attempts };
    }
  }
  const last = attempts[attempts.length - 1] ?? { cmd: ORCA_FALLBACK, args, ok: false, code: "ENOENT", stdout: "", stderr: "orca not found" };
  return { ...last, attempts };
}
async function resolveInstalledPluginInfo(preferredKey = process.env.ORCA_PLUGIN_KEY?.trim() || null) {
  const res = await runOrcaCli(["plugin", "list", "--json"]);
  if (!res.ok) return null;
  return parseOrcaPluginList(res.stdout, { preferredKey });
}
async function resolvePluginKey() {
  const fromEnv = process.env.ORCA_PLUGIN_KEY?.trim();
  if (fromEnv) {
    const info2 = await resolveInstalledPluginInfo(fromEnv);
    return { pluginKey: fromEnv, fromEnv: true, info: info2 };
  }
  const info = await resolveInstalledPluginInfo(null);
  if (info?.pluginKey) {
    return { pluginKey: String(info.pluginKey), fromEnv: false, info };
  }
  return { pluginKey: DEFAULT_PLUGIN_KEY, fromEnv: false, info: null };
}
async function readUpdateReceipt(receiptPath, { currentVersion = PLUGIN_VERSION, hasUpdate = false } = {}) {
  try {
    const raw = await readFile7(receiptPath, "utf8");
    const data = JSON.parse(raw);
    return normalizeUpdateReceipt(data, { currentVersion, hasUpdate });
  } catch (error) {
    if (!isExpectedErrorCode(error, MISSING_PATH_CODES3)) {
      logPluginError("\u8BFB\u53D6\u66F4\u65B0\u56DE\u6267\u5931\u8D25", error);
    }
    return null;
  }
}
async function activate(orca, activateOptions = {}) {
  const effectivePort = activateOptions.port ?? SERVER_PORT;
  const effectiveOrigin = effectivePort === SERVER_PORT ? CANVAS_ORIGIN : canvasOriginFor(effectivePort);
  const runtimeInfo = await ensureRuntimeDropped(PLUGIN_ROOT);
  const serverScript = path11.join(runtimeInfo.runtime, "server", "server.mjs");
  const canvasDist = path11.join(runtimeInfo.runtime, "canvas-dist");
  const changelogData = await loadPluginChangelog(PLUGIN_ROOT, PLUGIN_VERSION);
  const remoteState = {
    checking: false,
    checkedAt: null,
    latestVersion: null,
    latestTag: null,
    notes: "",
    releaseUrl: null,
    source: null,
    hasUpdate: false,
    error: null
  };
  let remoteCheckPromise = null;
  let updateInFlight = false;
  let pluginInfoCache = null;
  const receiptPath = path11.join(miyooHome(void 0), "plugin-update-receipt.json");
  const controller = createServerController({
    orca,
    pluginRoot: PLUGIN_ROOT,
    port: effectivePort,
    serverScript,
    canvasDist,
    expectedVersion: runtimeInfo.version,
    getUpdateState: () => remoteState
  });
  async function buildPanelState(statusOverride = null) {
    const status = statusOverride ?? await fetchServerStatus(effectiveOrigin);
    if (!pluginInfoCache) {
      pluginInfoCache = await resolveInstalledPluginInfo().catch((error) => {
        logPluginError("\u89E3\u6790\u5DF2\u5B89\u88C5\u63D2\u4EF6\u4FE1\u606F\u5931\u8D25", error);
        return null;
      });
    }
    const receipt = await readUpdateReceipt(receiptPath, {
      currentVersion: PLUGIN_VERSION,
      hasUpdate: Boolean(remoteState.hasUpdate)
    });
    const activeUpdating = updateInFlight || receipt?.status === "running";
    const activeSlug = status?.ok ? normalizeProjectSlug(status?.slug) : null;
    const pendingChangesCount = activeSlug ? await fetchPendingChangesCount(effectiveOrigin, activeSlug, { timeoutMs: 1200 }) : null;
    return buildPanelStatePayload({
      status,
      port: effectivePort,
      origin: effectiveOrigin,
      currentVersion: PLUGIN_VERSION,
      pluginKey: process.env.ORCA_PLUGIN_KEY?.trim() || pluginInfoCache?.pluginKey || DEFAULT_PLUGIN_KEY,
      isDev: Boolean(pluginInfoCache?.isDev),
      remoteState,
      updating: activeUpdating,
      receipt,
      pendingChangesCount,
      changelog: {
        current: changelogData.current,
        history: changelogData.history,
        remote: remoteState.notes ? categorizeReleaseNotes(remoteState.notes) : null
      }
    });
  }
  async function notifyPanelState(statusOverride = null) {
    if (!orca?.panels?.post) return;
    try {
      const payload = await buildPanelState(statusOverride);
      await orca.panels.post("miyoo.stateChanged", payload);
    } catch (error) {
      orca.log?.(`panels.post failed: ${formatErrorMessage(error)}`);
    }
  }
  async function refreshRemoteVersion() {
    if (remoteCheckPromise) return remoteCheckPromise;
    remoteCheckPromise = (async () => {
      remoteState.checking = true;
      await notifyPanelState();
      try {
        const res = await checkRemoteLatestVersion({
          currentVersion: PLUGIN_VERSION,
          execImpl: (cmd, args, opts) => runExec(cmd, args, { maxOutputBytes: null, ...opts })
        });
        remoteState.checkedAt = res.checkedAt ?? Date.now();
        if (res.ok) {
          remoteState.latestVersion = res.version ?? null;
          remoteState.latestTag = res.tag ?? null;
          remoteState.notes = res.notes ?? "";
          remoteState.releaseUrl = res.url ?? null;
          remoteState.source = res.source ?? null;
          remoteState.hasUpdate = Boolean(res.hasUpdate);
          remoteState.error = null;
        } else {
          remoteState.error = res.error ?? "check_failed";
        }
      } catch (error) {
        remoteState.error = formatErrorMessage(error);
      } finally {
        remoteState.checking = false;
        remoteCheckPromise = null;
      }
      const status = await controller.refreshStatusBar();
      await notifyPanelState(status);
      return { ...remoteState };
    })();
    return remoteCheckPromise;
  }
  if (!activateOptions.skipBoot) {
    try {
      await controller.ensureServerRunning();
    } catch (error) {
      orca.log?.(`initial server start failed: ${formatErrorMessage(error)}`);
    }
    await controller.refreshStatusBar();
  }
  const heartbeat = setInterval(async () => {
    try {
      await controller.checkAndRestartIfNeeded();
      await controller.refreshStatusBar();
    } catch (error) {
      orca.log(`heartbeat error: ${formatErrorMessage(error)}`);
    }
  }, 6e4);
  heartbeat.unref?.();
  activeTimers.add(heartbeat);
  const initialRemoteTimer = setTimeout(() => {
    void refreshRemoteVersion();
  }, 0);
  initialRemoteTimer.unref?.();
  activeTimers.add(initialRemoteTimer);
  const remoteCheckTimer = setInterval(() => {
    void refreshRemoteVersion();
  }, REMOTE_CHECK_INTERVAL_MS);
  remoteCheckTimer.unref?.();
  activeTimers.add(remoteCheckTimer);
  orca.commands.register("miyoo.canvas.openPanel", async () => {
    const resolved = await resolvePluginKey();
    let res = await runOrcaCli(["plugin", "open", resolved.pluginKey, "--panel", "miyoo-status", "--json"]);
    if (!res.ok && resolved.fromEnv) {
      const info = await resolveInstalledPluginInfo();
      if (info?.pluginKey && info.pluginKey !== resolved.pluginKey) {
        res = await runOrcaCli(["plugin", "open", String(info.pluginKey), "--panel", "miyoo-status", "--json"]);
      }
    }
    return JSON.stringify({ ok: Boolean(res.ok), pluginKey: resolved.pluginKey, attempts: res.attempts }, null, 2);
  });
  orca.commands.register("miyoo.canvas.status", async () => {
    const [status, workspace] = await Promise.all([controller.refreshStatusBar(), readActiveWorkspace(orca)]);
    return JSON.stringify({
      ok: Boolean(status?.ok),
      runtimeVersion: PLUGIN_VERSION,
      runtimeDir: runtimeInfo.runtime,
      server: status,
      workspace,
      remote: { ...remoteState }
    }, null, 2);
  });
  async function resolveOpenUrl(workspace) {
    const status = await fetchServerStatus(CANVAS_ORIGIN);
    if (workspace?.path && Array.isArray(status?.projects)) {
      const location = await resolveProjectLocation(workspace.path).catch((error) => {
        if (!isExpectedErrorCode(error, MISSING_PATH_CODES3)) {
          logPluginError("\u89E3\u6790\u6253\u5F00\u94FE\u63A5\u9879\u76EE\u8DEF\u5F84\u5931\u8D25", error);
        }
        return null;
      });
      if (location?.root) {
        for (const item of status.projects) {
          if (item?.slug && item?.projectDir && await samePath(item.projectDir, location.root)) {
            return `${CANVAS_ORIGIN}/${item.slug}/`;
          }
        }
      }
    }
    return CANVAS_ORIGIN + "/";
  }
  async function openCanvasInOrcaTab() {
    const prep = await ensureServerForOpen({ origin: CANVAS_ORIGIN, fetchStatus: fetchServerStatus, controller });
    if (!prep.ok) {
      return { ok: false, error: prep.error, origin: CANVAS_ORIGIN };
    }
    const workspace = await readActiveWorkspace(orca);
    const targetUrl = await resolveOpenUrl(workspace);
    const selector = workspace?.workspaceId || "active";
    const res = await runOrcaCli(["tab", "create", "--url", targetUrl, "--worktree", selector, "--focus", "--json"]);
    if (!res.ok) {
      return {
        ok: false,
        error: extractCliError(res, "\u5728 Orca \u4E2D\u6253\u5F00\u753B\u5E03\u6807\u7B7E\u9875\u5931\u8D25\u3002"),
        origin: CANVAS_ORIGIN,
        url: targetUrl,
        workspace,
        attempts: res.attempts
      };
    }
    return { ok: true, origin: CANVAS_ORIGIN, url: targetUrl, workspace, attempts: res.attempts };
  }
  async function openCanvasInSystemBrowser() {
    const prep = await ensureServerForOpen({ origin: CANVAS_ORIGIN, fetchStatus: fetchServerStatus, controller });
    if (!prep.ok) {
      return { ok: false, error: prep.error, origin: CANVAS_ORIGIN };
    }
    const workspace = await readActiveWorkspace(orca);
    const targetUrl = await resolveOpenUrl(workspace);
    const result = await openSystemUrl(targetUrl);
    if (!result?.ok) {
      return {
        ok: false,
        error: extractCliError(result, "\u65E0\u6CD5\u5524\u8D77\u7CFB\u7EDF\u6D4F\u89C8\u5668\u6253\u5F00\u753B\u5E03\u3002"),
        origin: CANVAS_ORIGIN,
        url: targetUrl,
        result
      };
    }
    return { ok: true, origin: CANVAS_ORIGIN, url: targetUrl, result };
  }
  orca.commands.register("miyoo.canvas.openOrcaTab", async () => {
    const res = await openCanvasInOrcaTab();
    return JSON.stringify(res, null, 2);
  });
  orca.commands.register("miyoo.canvas.openSystem", async () => {
    const res = await openCanvasInSystemBrowser();
    return JSON.stringify(res, null, 2);
  });
  if (orca?.panels?.handle) {
    orca.panels.handle("miyoo.getState", async () => buildPanelState());
    orca.panels.handle("miyoo.checkUpdate", async () => {
      await refreshRemoteVersion();
      return buildPanelState();
    });
    orca.panels.handle("miyoo.ensureServer", async () => {
      const started = await controller.ensureServerRunning();
      const status = await controller.refreshStatusBar();
      if (started?.action === "skipped" || !status?.ok) {
        return { ok: false, error: "\u65E0\u6CD5\u542F\u52A8\u672C\u5730\u753B\u5E03\u670D\u52A1\uFF1A\u672A\u627E\u5230\u53EF\u7528\u7684\u753B\u5E03\u9879\u76EE\u6216\u5185\u7F6E\u542F\u52A8\u793A\u4F8B\u3002", state: await buildPanelState(status) };
      }
      return { ok: true, state: await buildPanelState(status) };
    });
    orca.panels.handle("miyoo.openOrcaTab", async () => openCanvasInOrcaTab());
    orca.panels.handle("miyoo.openSystem", async () => openCanvasInSystemBrowser());
    orca.panels.handle("miyoo.openProject", async (input) => {
      const target = input?.target === "system" ? "system" : "orca";
      const prep = await ensureServerForOpen({ origin: CANVAS_ORIGIN, fetchStatus: fetchServerStatus, controller });
      if (!prep.ok) {
        return { ok: false, error: prep.error, origin: CANVAS_ORIGIN, target };
      }
      const status = prep.status ?? await fetchServerStatus(CANVAS_ORIGIN);
      const projects = Array.isArray(status?.projects) ? status.projects : [];
      const requestedSlug = normalizeProjectSlug(input?.slug);
      const requestedDir = typeof input?.projectDir === "string" && input.projectDir.trim() ? input.projectDir.trim() : null;
      let resolvedSlug = null;
      if (requestedSlug) {
        const matched = projects.find((item) => normalizeProjectSlug(item?.slug) === requestedSlug);
        resolvedSlug = matched?.slug ? normalizeProjectSlug(matched.slug) : requestedSlug;
      } else if (requestedDir) {
        for (const item of projects) {
          if (item?.slug && item?.projectDir && await samePath(item.projectDir, requestedDir)) {
            resolvedSlug = normalizeProjectSlug(item.slug);
            break;
          }
        }
      }
      const workspace = await readActiveWorkspace(orca);
      const targetUrl = resolvedSlug ? `${CANVAS_ORIGIN}/${encodeURIComponent(resolvedSlug)}/` : await resolveOpenUrl(workspace);
      if (target === "system") {
        const result = await openSystemUrl(targetUrl);
        if (!result?.ok) {
          return {
            ok: false,
            error: extractCliError(result, "\u65E0\u6CD5\u5524\u8D77\u7CFB\u7EDF\u6D4F\u89C8\u5668\u6253\u5F00\u753B\u5E03"),
            origin: CANVAS_ORIGIN,
            url: targetUrl,
            slug: resolvedSlug,
            target,
            result
          };
        }
        return { ok: true, origin: CANVAS_ORIGIN, url: targetUrl, slug: resolvedSlug, target, result };
      }
      const selector = workspace?.workspaceId || "active";
      const res = await runOrcaCli(["tab", "create", "--url", targetUrl, "--worktree", selector, "--focus", "--json"]);
      if (!res.ok) {
        return {
          ok: false,
          error: extractCliError(res, "\u5728 Orca \u4E2D\u6253\u5F00\u753B\u5E03\u6807\u7B7E\u9875\u5931\u8D25"),
          origin: CANVAS_ORIGIN,
          url: targetUrl,
          slug: resolvedSlug,
          target,
          workspace,
          attempts: res.attempts
        };
      }
      return { ok: true, origin: CANVAS_ORIGIN, url: targetUrl, slug: resolvedSlug, target, workspace, attempts: res.attempts };
    });
    orca.panels.handle("miyoo.restartServer", async () => {
      try {
        await stopRunningServer({
          origin: CANVAS_ORIGIN,
          port: SERVER_PORT,
          miyooHomeDir: miyooHome(void 0)
        });
        const started = await controller.ensureServerRunning();
        const status = await controller.refreshStatusBar();
        if (started?.action === "skipped" || !status?.ok) {
          return {
            ok: false,
            error: "\u91CD\u542F\u672C\u5730\u753B\u5E03\u670D\u52A1\u5931\u8D25\uFF1A\u672A\u627E\u5230\u53EF\u7528\u7684\u753B\u5E03\u9879\u76EE\u6216\u5185\u7F6E\u542F\u52A8\u793A\u4F8B",
            state: await buildPanelState(status)
          };
        }
        const state = await buildPanelState(status);
        await notifyPanelState(status);
        return { ok: true, state };
      } catch (error) {
        const status = await fetchServerStatus(CANVAS_ORIGIN).catch((statusError) => {
          logPluginError("\u91CD\u542F\u5931\u8D25\u540E\u56DE\u8BFB\u753B\u5E03\u670D\u52A1\u72B6\u6001\u5931\u8D25", statusError);
          return null;
        });
        return {
          ok: false,
          error: `\u91CD\u542F\u672C\u5730\u753B\u5E03\u670D\u52A1\u5931\u8D25\uFF1A${formatErrorMessage(error)}`,
          state: await buildPanelState(status)
        };
      }
    });
    orca.panels.handle("miyoo.copyText", async (input) => {
      const text = typeof input?.text === "string" ? input.text : "";
      return writeClipboardText(text);
    });
    orca.panels.handle("miyoo.checkEnvironment", async () => {
      const [status, workspace] = await Promise.all([
        fetchServerStatus(CANVAS_ORIGIN).catch((error) => {
          logPluginError("\u68C0\u67E5\u753B\u5E03\u670D\u52A1\u72B6\u6001\u5931\u8D25", error);
          return null;
        }),
        readActiveWorkspace(orca).catch((error) => {
          logPluginError("\u8BFB\u53D6\u5F53\u524D\u5DE5\u4F5C\u533A\u5931\u8D25", error);
          return null;
        })
      ]);
      const candidates = [workspace?.path, status?.projectDir].filter(
        /** @returns {item is string} */
        (item) => typeof item === "string" && item.length > 0
      );
      let projectDir = null;
      for (const candidate of candidates) {
        const location = await resolveProjectLocation(candidate).catch((error) => {
          if (!isExpectedErrorCode(error, MISSING_PATH_CODES3)) {
            logPluginError("\u89E3\u6790\u73AF\u5883\u4F53\u68C0\u9879\u76EE\u8DEF\u5F84\u5931\u8D25", error);
          }
          return null;
        });
        const root = location?.root ?? null;
        if (!root) continue;
        const isStarter = await isBuiltinExampleProject(root, { pluginRoot: PLUGIN_ROOT }).catch((error) => {
          logPluginError("\u68C0\u67E5\u5185\u7F6E\u793A\u4F8B\u9879\u76EE\u5931\u8D25", error);
          return false;
        });
        if (!isStarter) {
          projectDir = root;
          break;
        }
      }
      return fetchEnvironmentReport({
        origin: effectiveOrigin,
        port: effectivePort,
        online: Boolean(status?.ok),
        projectDir
      });
    });
    orca.panels.handle("miyoo.runUpdate", async (input) => {
      if (updateInFlight) {
        return { ok: false, status: "in_progress", message: "\u6B63\u5728\u66F4\u65B0\u4E2D\uFF0C\u8BF7\u52FF\u91CD\u590D\u64CD\u4F5C\u3002" };
      }
      const existingReceipt = await readUpdateReceipt(receiptPath, {
        currentVersion: PLUGIN_VERSION,
        hasUpdate: Boolean(remoteState.hasUpdate)
      });
      if (existingReceipt?.status === "running") {
        return { ok: false, status: "in_progress", message: "\u540E\u53F0\u66F4\u65B0\u4EFB\u52A1\u6B63\u5728\u8FD0\u884C\u4E2D\uFF0C\u8BF7\u7A0D\u5019\u3002", receipt: existingReceipt };
      }
      const resolved = await resolvePluginKey();
      const info = resolved.info ?? await resolveInstalledPluginInfo();
      pluginInfoCache = info ?? pluginInfoCache;
      const targetVersion = typeof input?.targetVersion === "string" && input.targetVersion ? input.targetVersion : remoteState.latestVersion ?? null;
      const blocked = resolveUpdatePrecheck({
        pluginKey: resolved.pluginKey,
        isDev: Boolean(info?.isDev),
        fromVersion: PLUGIN_VERSION,
        targetVersion
      });
      if (blocked) return blocked;
      updateInFlight = true;
      const initialReceipt = { status: "running", pluginKey: resolved.pluginKey, fromVersion: PLUGIN_VERSION, targetVersion, startedAt: Date.now() };
      await mkdir3(path11.dirname(receiptPath), { recursive: true });
      await writeFile3(receiptPath, JSON.stringify(initialReceipt, null, 2) + "\n", "utf8");
      await notifyPanelState();
      try {
        spawnUpdateRunner({ pluginKey: resolved.pluginKey, receiptPath, fromVersion: PLUGIN_VERSION, targetVersion });
        const deadline = Date.now() + 2e4;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          const current = await readUpdateReceipt(receiptPath, { currentVersion: PLUGIN_VERSION, hasUpdate: Boolean(remoteState.hasUpdate) });
          if (current && current.status !== "running") return current;
        }
        return await readUpdateReceipt(receiptPath, { currentVersion: PLUGIN_VERSION, hasUpdate: Boolean(remoteState.hasUpdate) }) ?? initialReceipt;
      } finally {
        updateInFlight = false;
        await notifyPanelState();
      }
    });
  }
}
function buildUpdateRunnerLaunch({
  findNode = findSystemNode,
  baseEnv = process.env,
  runnerScript = path11.join(HERE2, "update-runner.mjs"),
  pluginKey = DEFAULT_PLUGIN_KEY,
  receiptPath = "",
  fromVersion = PLUGIN_VERSION,
  targetVersion = null,
  preferredCwd = void 0,
  stderrFd = void 0
} = {}) {
  const node = findNode();
  const env = { ...baseEnv, ...node.env };
  if (!node.env?.ELECTRON_RUN_AS_NODE) delete env.ELECTRON_RUN_AS_NODE;
  const args = [runnerScript, "--plugin-key", pluginKey, "--receipt", receiptPath, "--from", fromVersion];
  if (targetVersion) args.push("--target", targetVersion);
  const safeCwd = resolveSafeCwd(preferredCwd);
  const stdio = ["ignore", "ignore", typeof stderrFd === "number" ? stderrFd : "pipe"];
  return {
    cmd: node.cmd,
    args,
    spawnOpts: { detached: true, stdio, env, ...safeCwd ? { cwd: safeCwd } : {} }
  };
}
function spawnUpdateRunner(options = {}) {
  const { spawnImpl = spawn3, logPath: explicitLogPath, ...launchOpts } = options;
  const logFile = explicitLogPath || (launchOpts.receiptPath ? path11.join(path11.dirname(launchOpts.receiptPath), "plugin-update-runner.log") : path11.join(miyooHome(void 0), "plugin-update-runner.log"));
  mkdirSync(path11.dirname(logFile), { recursive: true });
  const stderrFd = openSync2(logFile, "a", 384);
  try {
    const launch = buildUpdateRunnerLaunch({ ...launchOpts, stderrFd });
    const child = spawnImpl(launch.cmd, launch.args, launch.spawnOpts);
    child.on?.("error", (err) => logPluginError("\u542F\u52A8\u540E\u53F0\u66F4\u65B0\u8FDB\u7A0B\u5931\u8D25", err));
    child.unref?.();
    return { child, logFile, launch };
  } finally {
    try {
      closeSync2(stderrFd);
    } catch {
    }
  }
}
async function deactivate() {
  for (const timer of activeTimers) {
    clearInterval(timer);
    clearTimeout(timer);
  }
  activeTimers.clear();
}
export {
  SERVER_PORT,
  buildPanelStatePayload,
  buildUpdateRunnerLaunch,
  createServerController,
  deactivate,
  activate as default,
  ensureRuntimeDropped,
  fetchPendingChangesCount,
  normalizeProjectSlug,
  parseTempRuntimeOwnerPid,
  resolveInitialTarget,
  resolvePluginRoot,
  runExec,
  runOrcaCli,
  spawnUpdateRunner
};
