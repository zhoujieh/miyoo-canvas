// src/main.mjs
import { spawn as spawn3 } from "node:child_process";
import { closeSync as closeSync2, mkdirSync, openSync as openSync2 } from "node:fs";
import { mkdir as mkdir4, readFile as readFile8, writeFile as writeFile4 } from "node:fs/promises";
import path12 from "node:path";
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

// ../server/src/control.mjs
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { lstat as lstat4, readFile as readFile4, unlink as unlink2 } from "node:fs/promises";
import os2 from "node:os";
import path5 from "node:path";
import { setTimeout as delay2 } from "node:timers/promises";

// ../server/src/control-process.mjs
import { execFile as execFile2 } from "node:child_process";
import { statSync as statSync2 } from "node:fs";
import { lstat as lstat2, readFile as readFile2 } from "node:fs/promises";
import http from "node:http";
import path3 from "node:path";
import { promisify as promisify2 } from "node:util";

// ../server/src/project-location.mjs
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

// ../schema/src/board-subdomain.mjs
var SERVICE_ID_PATTERN = /^(?!xn-)[a-z0-9]+(?:-[a-z0-9]+)*$/;
var RESERVED_SERVICE_IDS = Object.freeze(/* @__PURE__ */ new Set(["canvas", "www", "api", "miyoo"]));
var SLUG_PATTERN = /^(?!xn-)(?!.*--)[a-z0-9]+(?:-[a-z0-9]+)*$/;

// ../server/src/project-location.mjs
var EXPECTED_FS_CODES = ["ENOENT", "ENOTDIR", "EACCES", "ELOOP"];
function within(base, target) {
  const relative = path.relative(base, target);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}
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
  if (base.startsWith("xn-")) {
    base = "p-" + base;
  }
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
var DEFAULT_SERVER_PORT = 47631;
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
    if (lines.length < 3) {
      return { ok: false, notice: "Git \u4FE1\u606F\u4E0D\u5B8C\u6574\uFF0C\u5DF2\u56DE\u9000\u5230\u5F53\u524D\u76EE\u5F55" };
    }
    const [rawCommonDir, isBare, insideWorkTree] = lines;
    if (isBare === "true" || insideWorkTree !== "true") {
      return { ok: false, notice: "\u68C0\u6D4B\u5230\u88F8\u4ED3\u6216\u975E\u5DE5\u4F5C\u6811\u76EE\u5F55\uFF0C\u5DF2\u56DE\u9000\u5230\u5F53\u524D\u76EE\u5F55" };
    }
    const { stdout: rawToplevelOut } = await execFileAsync(
      "git",
      ["-C", targetDir, "rev-parse", "--show-toplevel"],
      { timeout: 5e3 }
    );
    const rawToplevel = rawToplevelOut.trim();
    const toplevelReal = await realpath(path.resolve(targetDir, rawToplevel));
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
    return {
      ok: true,
      mainReal,
      toplevelReal,
      isWorktree: mainReal !== toplevelReal
    };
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
        return {
          root: gitInfo2.mainReal,
          inputDir,
          isGit: true,
          isWorktree: gitInfo2.isWorktree,
          notice: null
        };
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
  return {
    root: gitInfo.mainReal,
    inputDir,
    isGit: true,
    isWorktree: gitInfo.isWorktree,
    notice: null
  };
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

// ../server/src/runtime-utils.mjs
import { homedir as homedir2 } from "node:os";

// ../server/src/node-runtime.mjs
import { execFileSync } from "node:child_process";
import { accessSync, constants, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path2 from "node:path";

// ../server/src/version.mjs
var RUNTIME_VERSION = "0.19.0";
var MIN_NODE_VERSION = "22.13.0";
var MIN_NODE_ENGINE = `>=${MIN_NODE_VERSION}`;

// ../server/src/node-runtime.mjs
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
function parseNodeVersion(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const match = SEMVER_VERSION_RE.exec(trimmed);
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
  const allCandidates = [...candidates, ...fallbackDirs];
  for (const candidate of allCandidates) {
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
  if (platform === "win32") {
    return env?.USERPROFILE || env?.HOME || homedir();
  }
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
function collectVersionManagerCandidates({ env, platform, homeDir, listDir }) {
  const pathMod = platform === "win32" ? path2.win32 : path2.posix;
  const collected = [];
  const scanVersionDirs = (versionsRoot, manager, buildBinPath) => {
    if (!versionsRoot) return;
    for (const entry of listDir(versionsRoot)) {
      if (!entry.isDirectory || entry.name.startsWith(".")) continue;
      const hintVersion = parseNodeVersion(entry.name);
      collected.push({
        cmd: buildBinPath(entry.name),
        how: `${manager}:${entry.name}`,
        hintVersion
      });
    }
  };
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || pathMod.join(homeDir, "AppData", "Local");
    const appData = env.APPDATA || pathMod.join(homeDir, "AppData", "Roaming");
    const voltaHome2 = env.VOLTA_HOME || pathMod.join(localAppData, "Volta");
    scanVersionDirs(
      pathMod.join(voltaHome2, "tools", "image", "node"),
      "volta",
      (ver) => pathMod.join(voltaHome2, "tools", "image", "node", ver, "node.exe")
    );
    const nvmHome = env.NVM_HOME || pathMod.join(appData, "nvm");
    scanVersionDirs(nvmHome, "nvm", (ver) => pathMod.join(nvmHome, ver, "node.exe"));
    const fnmRoots2 = uniqueNonEmptyStrings([
      env.FNM_DIR,
      pathMod.join(appData, "fnm"),
      pathMod.join(localAppData, "fnm")
    ]);
    for (const root of fnmRoots2) {
      scanVersionDirs(
        pathMod.join(root, "node-versions"),
        "fnm",
        (ver) => pathMod.join(root, "node-versions", ver, "installation", "node.exe")
      );
    }
    const miseRoots2 = uniqueNonEmptyStrings([
      env.MISE_DATA_DIR,
      pathMod.join(localAppData, "mise")
    ]);
    for (const root of miseRoots2) {
      scanVersionDirs(
        pathMod.join(root, "installs", "node"),
        "mise",
        (ver) => pathMod.join(root, "installs", "node", ver, "node.exe")
      );
    }
    return collected;
  }
  const voltaHome = env.VOLTA_HOME || pathMod.join(homeDir, ".volta");
  scanVersionDirs(
    pathMod.join(voltaHome, "tools", "image", "node"),
    "volta",
    (ver) => pathMod.join(voltaHome, "tools", "image", "node", ver, "bin", "node")
  );
  const nvmDir = env.NVM_DIR || pathMod.join(homeDir, ".nvm");
  scanVersionDirs(
    pathMod.join(nvmDir, "versions", "node"),
    "nvm",
    (ver) => pathMod.join(nvmDir, "versions", "node", ver, "bin", "node")
  );
  const fnmRoots = uniqueNonEmptyStrings([
    env.FNM_DIR,
    pathMod.join(homeDir, ".local", "share", "fnm"),
    pathMod.join(homeDir, "Library", "Application Support", "fnm"),
    pathMod.join(homeDir, ".fnm")
  ]);
  for (const root of fnmRoots) {
    scanVersionDirs(
      pathMod.join(root, "node-versions"),
      "fnm",
      (ver) => pathMod.join(root, "node-versions", ver, "installation", "bin", "node")
    );
  }
  const asdfDataDir = env.ASDF_DATA_DIR || pathMod.join(homeDir, ".asdf");
  scanVersionDirs(
    pathMod.join(asdfDataDir, "installs", "nodejs"),
    "asdf",
    (ver) => pathMod.join(asdfDataDir, "installs", "nodejs", ver, "bin", "node")
  );
  const miseRoots = uniqueNonEmptyStrings([
    env.MISE_DATA_DIR,
    env.XDG_DATA_HOME ? pathMod.join(env.XDG_DATA_HOME, "mise") : void 0,
    pathMod.join(homeDir, ".local", "share", "mise")
  ]);
  for (const root of miseRoots) {
    scanVersionDirs(
      pathMod.join(root, "installs", "node"),
      "mise",
      (ver) => pathMod.join(root, "installs", "node", ver, "bin", "node")
    );
  }
  const nodenvRoot = env.NODENV_ROOT || pathMod.join(homeDir, ".nodenv");
  scanVersionDirs(
    pathMod.join(nodenvRoot, "versions"),
    "nodenv",
    (ver) => pathMod.join(nodenvRoot, "versions", ver, "bin", "node")
  );
  const nPrefix = env.N_PREFIX || "/usr/local";
  scanVersionDirs(
    pathMod.join(nPrefix, "n", "versions", "node"),
    "n",
    (ver) => pathMod.join(nPrefix, "n", "versions", "node", ver, "bin", "node")
  );
  for (const optDir of ["/opt/homebrew/opt", "/usr/local/opt"]) {
    for (const entry of listDir(optDir)) {
      if (!entry.isDirectory) continue;
      const match = HOMEBREW_NODE_DIR_RE.exec(entry.name);
      if (!match) continue;
      const hintVersion = match[1] ? {
        major: Number(match[1]),
        minor: match[2] !== void 0 ? Number(match[2]) : 999,
        patch: 0,
        raw: `${match[1]}.${match[2] ?? "0"}.0`
      } : null;
      collected.push({
        cmd: pathMod.join(optDir, entry.name, "bin", "node"),
        how: `homebrew:${entry.name}`,
        hintVersion
      });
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
    return dirs.map((dir) => ({
      cmd: pathMod.join(dir, "node.exe"),
      how: `system:${dir}`,
      hintVersion: null
    }));
  }
  return ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map((dir) => ({
    cmd: pathMod.join(dir, "node"),
    how: `system:${dir}`,
    hintVersion: null
  }));
}
function sortCandidatesByHintDesc(list) {
  return [...list].sort((a, b) => {
    if (a.hintVersion && b.hintVersion) {
      return compareNodeVersions(b.hintVersion, a.hintVersion);
    }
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
  const isElectron = Boolean(
    /** @type {any} */
    versions?.electron
  );
  const isBun = Boolean(
    /** @type {any} */
    versions?.bun
  );
  const rejected = { highest: null };
  const recordRejected = (cmd, how, parsed) => {
    if (!rejected.highest || compareNodeVersions(parsed, rejected.highest.version) > 0) {
      rejected.highest = { cmd, how, version: parsed };
    }
  };
  if (!isElectron && !isBun && isStandardNodeExecPath(execPath)) {
    const rawCurrentVersion = typeof versions?.node === "string" ? versions.node : null;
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
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const rawPath = effectiveEnv.PATH ?? (platform === "win32" ? effectiveEnv.Path : "") ?? "";
  const pathDirs = rawPath.split(pathDelimiter).map((dir) => dir.trim()).filter(Boolean);
  const binNames = platform === "win32" ? ["node.exe", "node"] : ["node"];
  const seen = /* @__PURE__ */ new Set();
  const dedupeKey = (candidate) => {
    const normalized = pathMod.normalize(candidate);
    return platform === "win32" ? normalized.toLowerCase() : normalized;
  };
  const tryCandidate = (candidate, how) => {
    const key = dedupeKey(candidate);
    if (seen.has(key)) return null;
    seen.add(key);
    let executable = false;
    try {
      executable = Boolean(checkExecutable(candidate));
    } catch {
      executable = false;
    }
    if (!executable) return null;
    const probedRaw = probeVersion(candidate, { cwd: probeCwd, env: probeEnv });
    const parsed = parseNodeVersion(probedRaw);
    if (!parsed) return null;
    if (isSupportedNodeVersion(parsed, minVersion)) {
      return { cmd: candidate, env: {}, how };
    }
    recordRejected(candidate, how, parsed);
    return null;
  };
  for (const dir of pathDirs) {
    for (const binName of binNames) {
      const hit = tryCandidate(pathMod.join(dir, binName), `PATH:${dir}`);
      if (hit) return hit;
    }
  }
  const managerCandidates = sortCandidatesByHintDesc(
    collectVersionManagerCandidates({ env: effectiveEnv, platform, homeDir: effectiveHome, listDir })
  );
  const eligibleManagers = [];
  const belowMinManagers = [];
  for (const item of managerCandidates) {
    if (!item.hintVersion || isSupportedNodeVersion(item.hintVersion, minVersion)) {
      eligibleManagers.push(item);
    } else {
      belowMinManagers.push(item);
    }
  }
  for (const item of eligibleManagers) {
    const hit = tryCandidate(item.cmd, item.how);
    if (hit) return hit;
  }
  for (const item of collectSystemDirCandidates({ env: effectiveEnv, platform, homeDir: effectiveHome })) {
    const hit = tryCandidate(item.cmd, item.how);
    if (hit) return hit;
  }
  if (isElectron) {
    const electronNodeVersion = typeof versions?.node === "string" ? versions.node : null;
    if (!electronNodeVersion || isSupportedNodeVersion(electronNodeVersion, minVersion)) {
      return { cmd: execPath, env: { ELECTRON_RUN_AS_NODE: "1" }, how: "execPath+ELECTRON_RUN_AS_NODE" };
    }
    const parsedElectron = parseNodeVersion(electronNodeVersion);
    if (parsedElectron) recordRejected(execPath, "electron", parsedElectron);
  }
  for (const item of belowMinManagers) {
    if (rejected.highest && item.hintVersion && compareNodeVersions(item.hintVersion, rejected.highest.version) <= 0) {
      break;
    }
    const hit = tryCandidate(item.cmd, item.how);
    if (hit) return hit;
    if (rejected.highest && item.hintVersion && compareNodeVersions(rejected.highest.version, item.hintVersion) >= 0) {
      break;
    }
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

// ../server/src/runtime-utils.mjs
function resolveSafeCwd(preferredDir, fallbackDir = homedir2()) {
  if (typeof preferredDir === "string" && isReadableDir(preferredDir)) return preferredDir;
  if (isReadableDir(fallbackDir)) return fallbackDir;
  const home = homedir2();
  if (isReadableDir(home)) return home;
  return void 0;
}

// ../server/src/control-process.mjs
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
    if (tok === "--") {
      return spaceIdx === -1 ? "" : rest.slice(spaceIdx + 1).trimStart();
    }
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
  return res?.status === 200 ? res.json : null;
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
var CANVAS_HOSTNAME = "miyoo.localhost";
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

// ../server/src/orca-workspace.mjs
import { execFile as execFile3 } from "node:child_process";
import { promisify as promisify3 } from "node:util";

// ../schema/src/presence.mjs
var BUILDING_LEASE_MAX_AGE_MS = 20 * 6e4;

// ../server/src/presence.mjs
var maxBytes = 64 * 1024;

// ../server/src/orca-workspace.mjs
var execFileAsync3 = promisify3(execFile3);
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

// ../server/src/control-registry.mjs
import { randomBytes } from "node:crypto";
import { accessSync as accessSync2, constants as constants2 } from "node:fs";
import { link, lstat as lstat3, mkdir, readFile as readFile3, readlink, realpath as realpath2, rename, stat as stat2, unlink, writeFile } from "node:fs/promises";
import path4 from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// ../server/src/project-stage.mjs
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

// ../server/src/public-redaction.mjs
var SENSITIVE_KEY_RE = /^(?:cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token|x-session-id|x-session-key|x-csrf-token|x-xsrf-token|viewtoken|reviewtoken|synctoken|sessionsecret|password|passwd|secret|token|apikey|accesskey|secretkey|privatekey)$/i;
var SENSITIVE_HEADER_TEXT_RE = /\b(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token|x-session-id|x-session-key)\s*[:=]\s*[^\r\n;,]+/gi;
var BEARER_OR_BASIC_RE = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
var JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
var KNOWN_TOKEN_RE = new RegExp(CORE_KNOWN_TOKEN_RE.source, "g");
var URL_USERINFO_RE = new RegExp(CORE_URL_USERINFO_RE.source.replace("https?:\\/\\/", "(https?:\\/\\/)"), "gi");
function redactHeadersAndSecrets(input, secrets = []) {
  if (input === null || input === void 0) return input;
  if (input instanceof Error) {
    return redactHeadersAndSecrets(input.message, secrets);
  }
  if (typeof input === "string") {
    let out = input.replace(SENSITIVE_HEADER_TEXT_RE, "$1: [REDACTED]").replace(BEARER_OR_BASIC_RE, "$1 [REDACTED]").replace(JWT_RE, "[REDACTED_JWT]").replace(KNOWN_TOKEN_RE, "[REDACTED]").replace(URL_USERINFO_RE, "$1[REDACTED]@");
    for (const secret of Array.isArray(secrets) ? secrets : []) {
      if (typeof secret === "string" && secret.length >= 4) {
        out = out.split(secret).join("[REDACTED]");
      }
    }
    return out;
  }
  if (Array.isArray(input)) {
    return input.map((item) => redactHeadersAndSecrets(item, secrets));
  }
  if (typeof input === "object") {
    const out = {};
    for (const [key, value] of Object.entries(input)) {
      const compactKey = key.toLowerCase().replace(/[-_\s]+/g, "");
      if (SENSITIVE_KEY_RE.test(key) || SENSITIVE_KEY_RE.test(compactKey)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactHeadersAndSecrets(value, secrets);
      }
    }
    return out;
  }
  return input;
}

// ../server/src/control-registry.mjs
var RECENT_PROJECTS_VERSION = 1;
var MAX_RECENT_PROJECTS = 20;
var REGISTRY_LOCK_TIMEOUT_MS = 6e3;
var REGISTRY_LOCK_STALE_MS = 4e3;
var FS_MISSING_CODES = ["ENOENT", "ENOTDIR"];
var recentWriteQueue = Promise.resolve();
function logUnexpected(label, error) {
  console.error(`[miyoo-control-registry] ${label}: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
}
async function unlinkQuietly(filePath, label) {
  await disposeQuietly(() => unlink(filePath), (error) => {
    if (!isExpectedErrorCode(error, ["ENOENT"])) logUnexpected(label, error);
  });
}
async function readJsonFileOptional(filePath, label) {
  try {
    const raw = await ignoreExpectedError(() => readFile3(filePath, "utf8"), FS_MISSING_CODES, null);
    if (raw === null) return null;
    return JSON.parse(raw);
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
    fileURLToPath(new URL("../../../assets/starter-project/", import.meta.url)),
    fileURLToPath(new URL("../../assets/starter-project/", import.meta.url)),
    fileURLToPath(new URL("../test/fixtures/schema-v0/", import.meta.url))
  ];
  const existing = candidates.filter((dir) => {
    try {
      accessSync2(path4.join(dir, "canvas", "canvas.json"), constants2.R_OK);
      return true;
    } catch (error) {
      if (!isExpectedErrorCode(error, FS_MISSING_CODES)) logUnexpected("\u68C0\u67E5\u793A\u4F8B\u76EE\u5F55\u53EF\u8BFB\u6027\u5931\u8D25", error);
      return false;
    }
  });
  return existing.length ? existing : candidates;
}
async function samePath(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  try {
    return await realpath2(a) === await realpath2(b);
  } catch (error) {
    if (!isExpectedErrorCode(error, FS_MISSING_CODES)) logUnexpected("\u89C4\u8303\u5316\u8DEF\u5F84\u5931\u8D25\uFF0C\u56DE\u9000 resolve \u6BD4\u8F83", error);
    return path4.resolve(a) === path4.resolve(b);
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
      if (!isExpectedErrorCode(error, FS_MISSING_CODES)) logUnexpected("\u8BFB\u53D6\u63D2\u4EF6\u6839\u76EE\u5F55\u5931\u8D25", error);
    }
  }
  cachedInstalledPluginRoot = null;
  return null;
}
async function hasBundledPluginExampleMarker(targetPath) {
  const resolvedTarget = path4.resolve(targetPath);
  const baseName = path4.basename(resolvedTarget);
  const parentDir = path4.dirname(resolvedTarget);
  const parentName = path4.basename(parentDir);
  if (baseName === BUNDLED_STARTER_SUBDIR && parentName === "assets") {
    const pluginDir2 = path4.dirname(parentDir);
    if (pluginDir2 === parentDir) return false;
    try {
      const parsed = await readJsonFileOptional(path4.join(pluginDir2, "orca-plugin.json"), "\u8BFB\u53D6\u63D2\u4EF6\u6E05\u5355");
      return miyooPluginIds.has(parsed?.id);
    } catch (error) {
      if (!isExpectedErrorCode(error, FS_MISSING_CODES)) logUnexpected("\u68C0\u67E5\u5185\u7F6E\u793A\u4F8B\u6E05\u5355\u5931\u8D25", error);
      return false;
    }
  }
  if (baseName !== BUNDLED_EXAMPLE_SUBDIR || parentName !== "examples") return false;
  const pluginDir = path4.dirname(parentDir);
  if (pluginDir === parentDir) return false;
  if (await ignoreExpectedError(() => lstat3(path4.join(pluginDir, ".git")), FS_MISSING_CODES, null)) return false;
  try {
    const parsed = await readJsonFileOptional(path4.join(pluginDir, "orca-plugin.json"), "\u8BFB\u53D6\u63D2\u4EF6\u6E05\u5355");
    return miyooPluginIds.has(parsed?.id);
  } catch (error) {
    if (!isExpectedErrorCode(error, FS_MISSING_CODES)) logUnexpected("\u68C0\u67E5\u5185\u7F6E\u793A\u4F8B\u6E05\u5355\u5931\u8D25", error);
    return false;
  }
}
async function isBuiltinExampleProject(projectDir, { pluginRoot } = {}) {
  if (!projectDir || typeof projectDir !== "string" || !projectDir.trim()) return false;
  const rawResolved = path4.resolve(projectDir);
  const realResolved = await ignoreExpectedError(() => realpath2(projectDir), FS_MISSING_CODES, null);
  const linkResolved = realResolved ? null : await ignoreExpectedError(
    () => readlink(rawResolved).then((target) => path4.resolve(path4.dirname(rawResolved), target)),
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
        path4.join(trimmedRoot, "assets", BUNDLED_STARTER_SUBDIR),
        path4.join(trimmedRoot, "examples", BUNDLED_EXAMPLE_SUBDIR)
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
    const parsed = await readJsonFileOptional(path4.join(profileDir, "profile.json"), "\u8BFB\u53D6\u9879\u76EE profile.json");
    return isValidSlug(parsed?.slug) ? parsed.slug : null;
  } catch (error) {
    if (!isExpectedErrorCode(error, FS_MISSING_CODES)) logUnexpected("\u8BFB\u53D6\u9879\u76EE\u77ED\u540D\u5931\u8D25", error);
    return null;
  }
}
var normalizeIteration = (value) => typeof value === "string" && value.trim() ? value.trim() : null;
async function readCanvasMeta(projectDir) {
  if (!projectDir) return { title: null, iteration: null };
  try {
    const parsed = await readJsonFileOptional(path4.join(projectDir, "canvas", "canvas.json"), "\u8BFB\u53D6\u9879\u76EE canvas.json");
    return {
      title: typeof parsed?.title === "string" && parsed.title.trim() ? parsed.title.trim() : null,
      iteration: normalizeIteration(parsed?.iteration)
    };
  } catch (error) {
    if (!isExpectedErrorCode(error, FS_MISSING_CODES)) logUnexpected("\u8BFB\u53D6\u9879\u76EE\u6807\u9898\u5931\u8D25", error);
    return { title: null, iteration: null };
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
  const info = await ignoreExpectedError(() => lstat3(lockFile), FS_MISSING_CODES, null);
  if (!info) return null;
  const raw = await ignoreExpectedError(() => readFile3(lockFile, "utf8"), FS_MISSING_CODES, "");
  let parsed = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch (error) {
    if (!(error instanceof SyntaxError)) logUnexpected("\u89E3\u6790\u767B\u8BB0\u8868\u9501\u5FEB\u7167\u5931\u8D25", error);
    parsed = null;
  }
  const staleByPid = Number.isSafeInteger(parsed?.pid) && !pidAlive(parsed.pid);
  const staleByTime = Number.isFinite(parsed?.createdAt) ? Date.now() - parsed.createdAt > REGISTRY_LOCK_STALE_MS : Date.now() - info.mtimeMs > 2e3;
  return {
    raw,
    token: typeof parsed?.token === "string" && parsed.token ? parsed.token : null,
    stale: staleByPid || staleByTime,
    guardKey: typeof parsed?.token === "string" && parsed.token || `corrupt-${Math.floor(info.mtimeMs)}`
  };
}
async function reclaimStaleLock(lockFile) {
  const snap = await readLockSnapshot(lockFile);
  if (!snap || !snap.stale) return false;
  const guard = `${lockFile}.reap.${snap.guardKey}`;
  const reaper = { pid: process.pid, createdAt: Date.now(), token: randomBytes(12).toString("hex") };
  if (!await tryAcquireLockFile(guard, reaper)) {
    const guardSnap = await readLockSnapshot(guard);
    if (guardSnap?.stale) {
      await unlinkQuietly(guard, "\u6E05\u7406\u8FC7\u671F\u56DE\u6536\u5B88\u536B\u9501\u5931\u8D25");
    }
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
  const dir = path4.dirname(file);
  const lockFile = file + ".lock";
  await mkdir(dir, { recursive: true });
  const deadline = performance.now() + REGISTRY_LOCK_TIMEOUT_MS;
  while (true) {
    const token = randomBytes(12).toString("hex");
    let acquired = false;
    while (!acquired) {
      const owner = { pid: process.pid, createdAt: Date.now(), token };
      if (await tryAcquireLockFile(lockFile, owner)) {
        acquired = true;
        break;
      }
      if (await reclaimStaleLock(lockFile)) continue;
      if (performance.now() >= deadline) {
        throw new Error("\u7B49\u5F85\u9879\u76EE\u767B\u8BB0\u8868\u9501\u8D85\u65F6");
      }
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
      if (await verifyLock()) {
        await unlinkQuietly(lockFile, "\u91CA\u653E\u767B\u8BB0\u8868\u9501\u5931\u8D25");
      }
    }
  }
}
async function readRecentProjects({ miyooHomeDir } = {}) {
  const file = recentProjectsFilePath(miyooHomeDir);
  try {
    const info = await ignoreExpectedError(() => lstat3(file), FS_MISSING_CODES, null);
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
      const resolvedId = typeof item.projectId === "string" && item.projectId.trim() ? item.projectId.trim() : projectIdFor(path4.resolve(projectDir));
      const profileDir = typeof item.profileDir === "string" && item.profileDir.trim() ? item.profileDir : null;
      const slug = isValidSlug(item.slug) ? item.slug : null;
      const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : null;
      projects.push({
        slug,
        projectId: resolvedId,
        projectDir,
        profileDir,
        title,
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
    if (isExpectedErrorCode(error, FS_MISSING_CODES)) {
      return { version: RECENT_PROJECTS_VERSION, projects: [] };
    }
    throw error;
  }
}
async function writeRecentProjectsAtomically(file, payload, verifyLock) {
  const dir = path4.dirname(file);
  await mkdir(dir, { recursive: true });
  const tmpFile = path4.join(dir, `.recent-projects.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  try {
    await writeFile(tmpFile, JSON.stringify(payload, null, 2) + "\n", { mode: 384 });
    if (!await verifyLock()) throw new LockLostError();
    await rename(tmpFile, file);
  } catch (error) {
    await unlinkQuietly(tmpFile, "\u6E05\u7406\u4E34\u65F6\u767B\u8BB0\u8868\u6587\u4EF6\u5931\u8D25");
    throw error;
  }
}
async function cleanRecentProjects({ miyooHomeDir, pluginRoot } = {}) {
  const file = recentProjectsFilePath(miyooHomeDir);
  const preInfo = await ignoreExpectedError(() => lstat3(file), FS_MISSING_CODES, null);
  if (!preInfo || !preInfo.isFile() || preInfo.isSymbolicLink()) {
    return { version: RECENT_PROJECTS_VERSION, projects: [], removed: [], cleaned: false };
  }
  const run = () => withRegistryLock(miyooHomeDir, async ({ verifyLock }) => {
    const info = await ignoreExpectedError(() => lstat3(file), FS_MISSING_CODES, null);
    if (!info || !info.isFile() || info.isSymbolicLink()) {
      return { version: RECENT_PROJECTS_VERSION, projects: [], removed: [], cleaned: false };
    }
    let parsed;
    try {
      parsed = await readJsonFileOptional(file, "\u8BFB\u53D6 recent-projects.json");
    } catch (error) {
      if (isExpectedErrorCode(error, FS_MISSING_CODES)) {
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
  });
  return enqueueRecentWrite(run);
}
function enqueueRecentWrite(run) {
  const task = recentWriteQueue.then(run, run);
  recentWriteQueue = task.then(() => void 0, () => void 0);
  return task;
}
function recordRecentProject({ projectDir, profileDir = null, projectId, slug, title, miyooHomeDir, pluginRoot } = {}) {
  const run = () => withRegistryLock(miyooHomeDir, async ({ verifyLock }) => {
    if (!projectDir || typeof projectDir !== "string" || !projectDir.trim()) return null;
    if (await isBuiltinExampleProject(projectDir, { pluginRoot })) return null;
    const resolvedProjectDir = await ignoreExpectedError(() => realpath2(projectDir), FS_MISSING_CODES, path4.resolve(projectDir));
    if (await isBuiltinExampleProject(resolvedProjectDir, { pluginRoot })) return null;
    const resolvedProfileDir = profileDir ? await ignoreExpectedError(() => realpath2(profileDir), FS_MISSING_CODES, path4.resolve(profileDir)) : null;
    const resolvedProjectId = typeof projectId === "string" && projectId.trim() ? projectId.trim() : projectIdFor(resolvedProjectDir);
    const existing = await readRecentProjects({ miyooHomeDir });
    let matched = null;
    const restRaw = [];
    for (const item of existing.projects) {
      if (!matched && await samePath(item.projectDir, resolvedProjectDir)) {
        matched = item;
      } else if (!await isBuiltinExampleProject(item.projectDir, { pluginRoot })) {
        restRaw.push(item);
      }
    }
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
        backfilledSlug = null;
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
    const canvasMeta = await readCanvasMeta(resolvedProjectDir);
    const resolvedTitle = (typeof title === "string" && title.trim() ? title.trim() : null) ?? canvasMeta.title ?? matched?.title ?? path4.basename(resolvedProjectDir);
    const resolvedIteration = canvasMeta.iteration ?? normalizeIteration(matched?.iteration);
    const entry = {
      slug: resolvedSlug,
      projectId: resolvedProjectId,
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
    const file = recentProjectsFilePath(miyooHomeDir);
    await writeRecentProjectsAtomically(file, next, verifyLock);
    return entry;
  });
  return enqueueRecentWrite(run);
}

// ../server/src/control.mjs
var CONTROL_STDERR_TAIL_LIMIT = 2e3;
function logUnexpected2(label, error) {
  console.error(`[miyoo-control] ${label}: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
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
var LEGACY_CANVAS_HOSTNAME = "canvas.localhost";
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
    console.error(`[miyoo-control] \u901A\u8FC7\u65E7\u4E3B\u673A\u540D\u8DEF\u5F84(${LEGACY_CANVAS_HOSTNAME})\u63A2\u6D4B\u5230\u65E7\u7248\u753B\u5E03\u670D\u52A1: port=${port}, pid=${legacyStatus.pid}`);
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
  const legacyLockStat = await ignoreExpectedError(() => lstat4(legacyLockPath), ["ENOENT", "ENOTDIR"], null);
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
  if (legacyLock?.port !== void 0 && legacyLock.port !== port) {
    return false;
  }
  const [legacyRes, apiStatus] = await Promise.all([
    localRequest(origin, "/status", { hostHeader: `127.0.0.1:${port}` }),
    fetchServerStatus(origin)
  ]);
  const statusPayload = legacyRes?.status === 200 && Number.isSafeInteger(legacyRes.json?.pid) ? legacyRes.json : apiStatus?.ok && Number.isSafeInteger(apiStatus.pid) ? apiStatus : null;
  const portPid = statusPayload?.pid ?? null;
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
  if (!Number.isSafeInteger(legacyLock?.pid) || legacyLock.pid !== portPid) {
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
  const port = explicitPort ?? (origin ? portFromOrigin(origin) : Number.isInteger(lock?.port) ? lock.port : DEFAULT_SERVER_PORT);
  const primaryOrigin = origin ?? canvasOriginFor(port);
  const currentLock = lock && (lock.port === void 0 || lock.port === port) ? lock : await readServerLock(port, miyooHomeDir);
  let probe = await probeServerStatusWithLegacyFallback(primaryOrigin, port);
  let status = probe.status;
  let targetOrigin = probe.origin;
  let shutdownToken = currentLock?.token;
  if (!shutdownToken && status?.ok) {
    const legacy = await readLegacyServerLock(miyooHomeDir);
    if (legacy?.pid === status.pid && (legacy.port === void 0 || legacy.port === port)) {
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
    if (await waitForStop({ origin: targetOrigin, port, pid: status.pid, timeoutMs: 2500, miyooHomeDir })) {
      return true;
    }
    probe = await probeServerStatusWithLegacyFallback(primaryOrigin, port);
    status = probe.status;
    targetOrigin = probe.origin;
  }
  if (status?.ok && Number.isSafeInteger(status.pid)) {
    if (!statusMatchesTargetPort(status, port)) {
      console.error(`[miyoo-control] \u62D2\u7EDD\u7EC8\u6B62\u8FDB\u7A0B: pid=${status.pid}, port=${port}, \u4F9D\u636E=/api/status \u8FD4\u56DE\u7AEF\u53E3(${status.port ?? "\u7F3A\u5931"}) \u4E0E\u76EE\u6807\u7AEF\u53E3\u4E0D\u4E00\u81F4`);
    } else {
      const targetPid = status.pid;
      if (await isCanvasServerPid(targetPid)) {
        const hostLabel = probe.viaLegacyHost ? `\u65E7\u4E3B\u673A\u540D\u8DEF\u5F84(${LEGACY_CANVAS_HOSTNAME})` : "\u5F53\u524D\u4E3B\u673A\u540D";
        console.error(`[miyoo-control] \u53D1\u9001 SIGTERM \u7EC8\u6B62\u753B\u5E03\u670D\u52A1(${hostLabel}): pid=${targetPid}, port=${port}, \u4F9D\u636E=isCanvasServerPid \u4E3A\u771F\u4E14 /api/status \u8FD4\u56DE\u540C\u4E00 pid \u4E0E\u7AEF\u53E3`);
        killQuietly(targetPid, "SIGTERM");
        if (await waitForStop({ origin: targetOrigin, port, pid: targetPid, timeoutMs: 2500, miyooHomeDir })) {
          return true;
        }
        if (!pidAlive(targetPid) && !await fetchServerStatus(targetOrigin)) {
          await unlinkQuietly2(lockFilePath(port, miyooHomeDir), "\u6E05\u7406\u5DF2\u9000\u51FA\u753B\u5E03\u670D\u52A1\u9501\u5931\u8D25");
        }
      } else {
        console.error(`[miyoo-control] \u62D2\u7EDD\u7EC8\u6B62\u8FDB\u7A0B: pid=${targetPid}, port=${port}, \u4F9D\u636E=isCanvasServerPid \u4E3A\u5047`);
      }
    }
  } else if (currentLock?.pid || await lockFileExists(port, miyooHomeDir)) {
    console.error(`[miyoo-control] \u8DF3\u8FC7 kill \u5E76\u6309\u5931\u6548\u9501\u5904\u7406: lockPid=${currentLock?.pid ?? "none"}, port=${port}, \u4F9D\u636E=\u672A\u83B7\u53D6\u5230\u5339\u914D\u7684 /api/status \u7B2C\u4E8C\u8BC1\u636E`);
  }
  if (!await fetchServerStatus(targetOrigin)) {
    if (await lockFileExists(port, miyooHomeDir)) {
      const latestLock = await readServerLock(port, miyooHomeDir);
      const lockOwner = latestLock ?? currentLock;
      if (lockOwner?.pid && pidAlive(lockOwner.pid) && await isCanvasServerPid(lockOwner.pid)) {
        console.error(`[miyoo-control] \u62D2\u7EDD\u6E05\u7406\u5B58\u6D3B\u753B\u5E03\u670D\u52A1\u9501: lockPid=${lockOwner.pid}, port=${port}, \u4F9D\u636E=\u8FDB\u7A0B\u5B58\u6D3B\u4E14\u4E3A\u753B\u5E03\u670D\u52A1`);
      } else {
        await unlinkQuietly2(lockFilePath(port, miyooHomeDir), "\u6E05\u7406\u5931\u6548\u753B\u5E03\u670D\u52A1\u9501\u5931\u8D25");
      }
    }
  }
  return !await fetchServerStatus(targetOrigin) && !await lockFileExists(port, miyooHomeDir);
}
async function findRecentSlugForProject(projectDir, miyooHomeDir) {
  const existingRecent = await readRecentProjects({ miyooHomeDir }).catch(() => ({ projects: [] }));
  for (const item of existingRecent.projects) {
    if (await samePath(item.projectDir, projectDir)) return item.slug ?? void 0;
  }
  return void 0;
}
async function recordRecentProjectQuietly({ trackRecent, projectDir, profileDir, slug, title, miyooHomeDir, pluginRoot }) {
  if (!trackRecent || !await hasValidCanvasProject(projectDir)) {
    return { recordedEntry: null, registryWarning: null };
  }
  try {
    const entry = await recordRecentProject({
      projectDir,
      profileDir: profileDir ?? null,
      slug,
      title,
      miyooHomeDir,
      pluginRoot
    });
    return { recordedEntry: entry, registryWarning: null };
  } catch (error) {
    if (
      /** @type {NodeJS.ErrnoException} */
      error?.code === "SLUG_CONFLICT"
    ) throw error;
    const warning = redactHeadersAndSecrets(formatErrorMessage(error));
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
    if (healedLock?.token && healedLock.token !== lock?.token) {
      regRes = await sendRegister(healedLock);
    }
  }
  if (regRes?.status === 403) {
    console.error(`[miyoo-control] \u5411\u7AEF\u53E3 ${port} \u767B\u8BB0\u9879\u76EE\u9047\u5230\u4E0D\u53EF\u81EA\u6108\u7684 403\uFF0C\u6539\u8D70\u5E73\u6ED1\u91CD\u542F\u6062\u590D`);
    return null;
  }
  if (!regRes || !regRes.status || regRes.status < 200 || regRes.status >= 300 || !regRes.json?.ok) {
    const reason = regRes?.json?.message || (regRes ? `HTTP ${regRes.status}` : "\u670D\u52A1\u65E0\u54CD\u5E94");
    const err = (
      /** @type {Error & { code?: string }} */
      new Error(`\u5411\u753B\u5E03\u670D\u52A1\u767B\u8BB0\u9879\u76EE\u5931\u8D25\uFF1A${reason}`)
    );
    if (regRes?.json?.code) err.code = String(regRes.json.code);
    throw err;
  }
  return regRes.json.project;
}
async function terminateUnlockedBootChild({ child, port, miyooHomeDir, killGraceMs = 1500 }) {
  const pid = child?.pid;
  const currentLock = await ignoreExpectedError(() => readServerLock(port, miyooHomeDir), ["ENOENT", "ENOTDIR"], null);
  if (Number.isSafeInteger(pid) && pid > 0 && currentLock?.pid === pid) return false;
  const signalChild = (sig) => {
    if (!child || child.exitCode !== null && child.exitCode !== void 0 || child.signalCode !== null && child.signalCode !== void 0) return;
    if (process.platform !== "win32" && Number.isSafeInteger(pid) && pid > 0) {
      let sent = false;
      disposeQuietly(() => {
        process.kill(-pid, sig);
        sent = true;
      });
      if (sent) return;
    }
    if (typeof child.kill === "function") disposeQuietly(() => child.kill(sig));
    else if (Number.isSafeInteger(pid) && pid > 0) killQuietly(pid, sig);
  };
  signalChild("SIGTERM");
  const forceTimer = setTimeout(() => {
    const stillAlive = Number.isSafeInteger(pid) && pid > 0 ? pidAlive(pid) : Boolean(child && (child.exitCode === null || child.exitCode === void 0) && (child.signalCode === null || child.signalCode === void 0));
    if (stillAlive) signalChild("SIGKILL");
  }, killGraceMs);
  forceTimer.unref?.();
  child?.once?.("exit", () => clearTimeout(forceTimer));
  return true;
}
async function ensureProjectServer({
  projectDir,
  profileDir,
  slug,
  title,
  port,
  serverScript,
  canvasDist,
  expectedVersion = RUNTIME_VERSION,
  extraEnv = {},
  trackRecent = true,
  pluginRoot,
  bootTimeoutMs = 6e3,
  bootKillGraceMs = 1500,
  spawnImpl = spawn
}) {
  const origin = canvasOriginFor(port);
  const miyooHomeDir = extraEnv.MIYOO_HOME ? path5.resolve(extraEnv.MIYOO_HOME) : void 0;
  const tryRecordRecent = (resolvedSlug = slug, resolvedTitle = title) => recordRecentProjectQuietly({ trackRecent, projectDir, profileDir, slug: resolvedSlug, title: resolvedTitle, miyooHomeDir, pluginRoot });
  const matchedRecentSlug = slug ?? (trackRecent ? await findRecentSlugForProject(projectDir, miyooHomeDir) : void 0);
  const [probe, lock, hasLockFile] = await Promise.all([
    probeServerStatusWithLegacyFallback(origin, port),
    readServerLock(port, miyooHomeDir),
    lockFileExists(port, miyooHomeDir)
  ]);
  const status = probe.status;
  const supportsMultiProject = Array.isArray(status?.projects);
  if (status?.ok && !probe.viaLegacyHost && statusMatchesTargetPort(status, port) && status.version === expectedVersion && supportsMultiProject) {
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
      const { registryWarning } = await tryRecordRecent(project?.slug ?? matchedRecentSlug, project?.title ?? title);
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
  const serverScriptDir = serverScript ? path5.dirname(path5.resolve(String(serverScript))) : void 0;
  const safeCwd = resolveNeutralCwd([serverScriptDir, miyooHomeDir], { excludeDir: projectDir });
  const node = findSystemNode({ cwd: safeCwd });
  const env = buildSanitizedOrcaEnv({ ...process.env, ...extraEnv, ...node.env });
  if (!node.env.ELECTRON_RUN_AS_NODE) delete env.ELECTRON_RUN_AS_NODE;
  if (canvasDist) env.MIYOO_CANVAS_DIST = canvasDist;
  env.MIYOO_IDLE_MS ??= "300000";
  const args = [String(serverScript), "--project", projectDir, "--port", String(port), "--lock"];
  if (profileDir) args.push("--profile", profileDir);
  const stderrLogPath = path5.join(os2.tmpdir(), `miyoo-srv-boot-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`);
  const stderrFd = openSync(stderrLogPath, "w+", 384);
  const readStderrTail = () => ignoreExpectedError(() => {
    const text = readFileSync(stderrLogPath, "utf8").trim();
    return redactHeadersAndSecrets(text.length > CONTROL_STDERR_TAIL_LIMIT ? text.slice(-CONTROL_STDERR_TAIL_LIMIT) : text);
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
    spawnFailure = redactHeadersAndSecrets(formatErrorMessage(error));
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
      await Promise.race([delay2(50, void 0, { ref: false }), earlyExitSignal]);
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

// ../server/src/surface-doctor.mjs
import { existsSync } from "node:fs";
import { access, readdir } from "node:fs/promises";
import path7 from "node:path";

// ../server/src/surface-capture.mjs
import { execFile as execFile4 } from "node:child_process";
import { lstat as lstat5, mkdir as mkdir2, readFile as readFile5, realpath as realpath3, rm, writeFile as writeFile2 } from "node:fs/promises";
import os3 from "node:os";
import path6 from "node:path";
import { promisify as promisify4 } from "node:util";

// ../schema/src/native-apps.mjs
var NATIVE_PLATFORM_LIST = Object.freeze(["ios", "android", "harmony"]);
var NATIVE_PLATFORM_SET = new Set(NATIVE_PLATFORM_LIST);

// ../schema/src/surface-model.mjs
var SURFACE_KINDS = Object.freeze(["web", "miniapp", "native-app", "image", "placeholder"]);
var SOURCE_KINDS = Object.freeze(["url", "miniapp", "native-app", "image", "placeholder"]);
var SURFACE_UNITS = Object.freeze(["px", "rpx", "pt", "dp", "vp"]);
var NATIVE_PLATFORMS = Object.freeze(["ios", "android", "harmony"]);
var NATIVE_PRESENTATIONS = Object.freeze(["page", "sheet", "modal"]);
var DEFAULT_MINIAPP_CAPSULE = Object.freeze({
  enabled: true,
  width: 87,
  height: 32,
  top: 48,
  right: 7
});
var SURFACE_KIND_SET = new Set(SURFACE_KINDS);
var SURFACE_UNIT_SET = new Set(SURFACE_UNITS);
var NATIVE_PLATFORM_SET2 = new Set(NATIVE_PLATFORMS);
var PLATFORM_DEFAULT_UNIT = Object.freeze({
  ios: "pt",
  android: "dp",
  harmony: "vp"
});

// ../schema/src/safe-area-adapt.mjs
var SAFE_AREA_ADAPT_EDGES = Object.freeze(["top", "right", "bottom", "left"]);
var SAFE_AREA_ADAPT_MODES = Object.freeze(["padding", "margin", "offset", "translate", "height-add"]);
var EDGE_SET = new Set(SAFE_AREA_ADAPT_EDGES);
var MODE_SET = new Set(SAFE_AREA_ADAPT_MODES);
var FORBIDDEN_CSS_TOKENS = Object.freeze([
  { re: /\0/, message: "css \u7981\u6B62\u5305\u542B\u7A7A\u5B57\u7B26" },
  { re: /\\/, message: "css \u7981\u6B62\u5305\u542B\u53CD\u659C\u6760\u8F6C\u4E49" },
  { re: /<\//, message: 'css \u7981\u6B62\u5305\u542B "</" \u6807\u7B7E\u95ED\u5408\u5E8F\u5217' },
  { re: /<!--/, message: 'css \u7981\u6B62\u5305\u542B HTML \u6CE8\u91CA\u8D77\u59CB\u7B26 "<!--"' },
  { re: /-->/, message: 'css \u7981\u6B62\u5305\u542B HTML \u6CE8\u91CA\u7ED3\u675F\u7B26 "-->"' },
  { re: /@import\b/i, message: "css \u7981\u6B62\u4F7F\u7528 @import" },
  { re: /@charset\b/i, message: "css \u7981\u6B62\u4F7F\u7528 @charset" },
  { re: /@namespace\b/i, message: "css \u7981\u6B62\u4F7F\u7528 @namespace" },
  { re: /@font-face\b/i, message: "css \u7981\u6B62\u4F7F\u7528 @font-face" },
  { re: /\burl\s*\(/i, message: "css \u7981\u6B62\u4F7F\u7528 url()" },
  { re: /\bimage-set\s*\(/i, message: "css \u7981\u6B62\u4F7F\u7528 image-set()" },
  { re: /\bexpression\s*\(/i, message: "css \u7981\u6B62\u4F7F\u7528 expression()" },
  { re: /\bbehavior\s*:/i, message: "css \u7981\u6B62\u4F7F\u7528 behavior:" },
  { re: /-moz-binding\b/i, message: "css \u7981\u6B62\u4F7F\u7528 -moz-binding" },
  { re: /\bjavascript\s*:/i, message: "css \u7981\u6B62\u4F7F\u7528 javascript:" },
  { re: /\bvbscript\s*:/i, message: "css \u7981\u6B62\u4F7F\u7528 vbscript:" },
  { re: /\bdata\s*:/i, message: "css \u7981\u6B62\u4F7F\u7528 data:" }
]);

// ../schema/src/container.mjs
var CONTAINER_MATCH_VALUES = Object.freeze(["all", "explicit-app"]);
var SAFE_AREA_MODES = Object.freeze(["auto", "inset", "cover"]);
var FORBIDDEN_PROTOTYPE_KEYS = Object.freeze(/* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]));
var BUILTIN_CONTAINER_TEMPLATE_VARS = Object.freeze(/* @__PURE__ */ new Set(["top", "right", "bottom", "left"]));
var NATIVE_PRESENTATION_SET = new Set(NATIVE_PRESENTATIONS);
var PLATFORM_DEFAULT_SAFE_AREAS = Object.freeze({
  ios: Object.freeze({
    portrait: Object.freeze({ top: 47, right: 0, bottom: 34, left: 0 }),
    landscape: Object.freeze({ top: 0, right: 47, bottom: 21, left: 47 }),
    tablet: Object.freeze({ top: 24, right: 0, bottom: 20, left: 0 })
  }),
  android: Object.freeze({
    portrait: Object.freeze({ top: 24, right: 0, bottom: 24, left: 0 }),
    landscape: Object.freeze({ top: 24, right: 0, bottom: 24, left: 0 }),
    tablet: Object.freeze({ top: 24, right: 0, bottom: 24, left: 0 })
  }),
  harmony: Object.freeze({
    portrait: Object.freeze({ top: 38, right: 0, bottom: 28, left: 0 }),
    landscape: Object.freeze({ top: 0, right: 38, bottom: 28, left: 38 }),
    tablet: Object.freeze({ top: 24, right: 0, bottom: 24, left: 0 })
  })
});
var ZERO_SAFE_AREA = Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 });

// ../schema/src/element-anchor-sanitize.mjs
var SUPPORTED_SOURCE_REF_EXTENSIONS = Object.freeze([
  ".tsx",
  ".jsx",
  ".vue",
  ".wxml",
  ".wxss",
  ".swift",
  ".kt",
  ".ets",
  ".ts",
  ".js",
  ".mjs",
  ".css",
  ".scss",
  ".less",
  ".html"
]);
var SENSITIVE_KEY_EXACT_SET = new Set(CORE_SENSITIVE_KEY_EXACT);

// ../schema/src/ui-node-tree.mjs
var SURFACE_UNIT_SET2 = new Set(SURFACE_UNITS);
var EMPTY_STYLE_TOKENS = Object.freeze({});

// ../schema/src/layout/lucide-icon-names.mjs
var LUCIDE_ICON_NAMES = Object.freeze(
  "AArrowDown,AArrowUp,ALargeSmall,Accessibility,Activity,ActivitySquare,Ad,AirVent,Airplay,AlarmCheck,AlarmClock,AlarmClockCheck,AlarmClockMinus,AlarmClockOff,AlarmClockPlus,AlarmMinus,AlarmPlus,AlarmSmoke,Album,AlertCircle,AlertOctagon,AlertTriangle,AlignCenter,AlignCenterHorizontal,AlignCenterVertical,AlignEndHorizontal,AlignEndVertical,AlignHorizontalDistributeCenter,AlignHorizontalDistributeEnd,AlignHorizontalDistributeStart,AlignHorizontalJustifyCenter,AlignHorizontalJustifyEnd,AlignHorizontalJustifyStart,AlignHorizontalSpaceAround,AlignHorizontalSpaceBetween,AlignJustify,AlignLeft,AlignRight,AlignStartHorizontal,AlignStartVertical,AlignVerticalDistributeCenter,AlignVerticalDistributeEnd,AlignVerticalDistributeStart,AlignVerticalJustifyCenter,AlignVerticalJustifyEnd,AlignVerticalJustifyStart,AlignVerticalSpaceAround,AlignVerticalSpaceBetween,Ambulance,Ampersand,Ampersands,Amphora,Anchor,Angle,Angry,Annoyed,Antenna,Anvil,Aperture,AppWindow,AppWindowMac,Apple,Archive,ArchiveArrowDown,ArchiveArrowUp,ArchiveRestore,ArchiveX,AreaChart,Armchair,ArmenianDram,ArrowBigDown,ArrowBigDownDash,ArrowBigLeft,ArrowBigLeftDash,ArrowBigRight,ArrowBigRightDash,ArrowBigUp,ArrowBigUpDash,ArrowDown,ArrowDown01,ArrowDown10,ArrowDownAZ,ArrowDownAz,ArrowDownCircle,ArrowDownFromLine,ArrowDownLeft,ArrowDownLeftFromCircle,ArrowDownLeftFromSquare,ArrowDownLeftSquare,ArrowDownNarrowWide,ArrowDownRight,ArrowDownRightFromCircle,ArrowDownRightFromSquare,ArrowDownRightSquare,ArrowDownSquare,ArrowDownToDot,ArrowDownToLine,ArrowDownUp,ArrowDownWideNarrow,ArrowDownZA,ArrowDownZa,ArrowLeft,ArrowLeftCircle,ArrowLeftFromLine,ArrowLeftRight,ArrowLeftSquare,ArrowLeftToLine,ArrowRight,ArrowRightCircle,ArrowRightFromLine,ArrowRightLeft,ArrowRightSquare,ArrowRightToLine,ArrowUp,ArrowUp01,ArrowUp10,ArrowUpAZ,ArrowUpAz,ArrowUpCircle,ArrowUpDown,ArrowUpFromDot,ArrowUpFromLine,ArrowUpLeft,ArrowUpLeftFromCircle,ArrowUpLeftFromSquare,ArrowUpLeftSquare,ArrowUpNarrowWide,ArrowUpRight,ArrowUpRightFromCircle,ArrowUpRightFromSquare,ArrowUpRightSquare,ArrowUpSquare,ArrowUpToLine,ArrowUpWideNarrow,ArrowUpZA,ArrowUpZa,ArrowsUpFromLine,Asterisk,AsteriskSquare,Asterism,Astroid,AtSign,Atom,AudioLines,AudioLinesOff,AudioLinesX,AudioWaveform,Avocado,Award,Axe,Axis3D,Axis3d,AzerbaijaniManat,Baby,Backpack,Bacon,Badge,BadgeAlert,BadgeCent,BadgeCheck,BadgeDollarSign,BadgeEuro,BadgeExclamationPoint,BadgeHelp,BadgeIndianRupee,BadgeInfo,BadgeJapaneseYen,BadgeMinus,BadgePercent,BadgePlus,BadgePoundSterling,BadgeQuestionMark,BadgeRussianRuble,BadgeSwissFranc,BadgeTurkishLira,BadgeX,BaggageClaim,BallWave,Balloon,Ban,Banana,Bandage,BangladeshiTaka,Banknote,BanknoteArrowDown,BanknoteArrowUp,BanknoteCheck,BanknoteX,BarChart,BarChart2,BarChart3,BarChart4,BarChartBig,BarChartHorizontal,BarChartHorizontalBig,Barcode,Barrel,Baseline,Bath,Battery,BatteryCharging,BatteryExclamationPoint,BatteryFull,BatteryLow,BatteryMedium,BatteryPlus,BatteryWarning,Beaker,Bean,BeanOff,Bed,BedDouble,BedSingle,Beef,BeefOff,Beer,BeerOff,BelarusianRuble,Bell,BellCheck,BellDot,BellElectric,BellMinus,BellOff,BellPlus,BellRing,BetweenHorizonalEnd,BetweenHorizonalStart,BetweenHorizontalEnd,BetweenHorizontalStart,BetweenVerticalEnd,BetweenVerticalStart,BicepsFlexed,Bike,Binary,Binoculars,Biohazard,Bird,Birdhouse,Bitcoin,Blend,Blender,Blinds,Blocks,Bluetooth,BluetoothConnected,BluetoothOff,BluetoothSearching,Bold,Bolt,Bomb,Bone,BoneFracture,Book,BookA,BookAlert,BookAudio,BookBookmark,BookCheck,BookCopy,BookDashed,BookDown,BookExclamationPoint,BookHeadphones,BookHeart,BookImage,BookKey,BookLock,BookMarked,BookMinus,BookOpen,BookOpenCheck,BookOpenText,BookPlus,BookSearch,BookTemplate,BookText,BookType,BookUp,BookUp2,BookUser,BookX,Bookmark,BookmarkCheck,BookmarkMinus,BookmarkOff,BookmarkPlus,BookmarkX,BoomBox,Bot,BotMessageSquare,BotOff,BottleWine,BowArrow,Box,BoxSelect,Boxes,BoxesLinked,Braces,Brackets,Brain,BrainCircuit,BrainCog,BrainOff,BrickWall,BrickWallFire,BrickWallShield,Bridge,Briefcase,BriefcaseBusiness,BriefcaseConveyorBelt,BriefcaseMedical,BriefcasePlus,BringToFront,Broccoli,Broom,BroomSparkles,Brush,BrushCleaning,Bubbles,Bug,BugOff,BugPlay,Building,Building2,BuildingComplex,BuildingComplexPlus,Bus,BusFront,Cable,CableCar,Cake,CakeSlice,Calculator,Calendar,Calendar1,CalendarArrowDown,CalendarArrowLeft,CalendarArrowRight,CalendarArrowUp,CalendarCheck,CalendarCheck2,CalendarChevronsLeft,CalendarChevronsRight,CalendarClock,CalendarCog,CalendarDays,CalendarFold,CalendarHeart,CalendarMinus,CalendarMinus2,CalendarOff,CalendarPlus,CalendarPlus2,CalendarRange,CalendarSearch,CalendarSync,CalendarX,CalendarX2,Calendars,Camera,CameraOff,Can,CanSoda,CandlestickChart,Candy,CandyCane,CandyOff,Cannabis,CannabisOff,Cap,Captions,CaptionsOff,Car,CarBattery,CarFront,CarTaxiFront,Caravan,CardSim,Carrot,Carton,CartonOff,CaseLower,CaseSensitive,CaseUpper,CassetteTape,Cast,Castle,Cat,Cctv,CctvOff,Certificate,ChartArea,ChartBar,ChartBarBig,ChartBarDecreasing,ChartBarIncreasing,ChartBarStacked,ChartBellCurve,ChartCandlestick,ChartColumn,ChartColumnBig,ChartColumnDecreasing,ChartColumnIncreasing,ChartColumnStacked,ChartGantt,ChartLine,ChartNetwork,ChartNoAxesColumn,ChartNoAxesColumnDecreasing,ChartNoAxesColumnIncreasing,ChartNoAxesCombined,ChartNoAxesGantt,ChartPie,ChartQuadrant,ChartRadar,ChartScatter,ChartSpline,Check,CheckCheck,CheckCircle,CheckCircle2,CheckLine,CheckSquare,CheckSquare2,Cheese,ChefHat,Cherry,ChessBishop,ChessKing,ChessKnight,ChessPawn,ChessQueen,ChessRook,ChevronDown,ChevronDownCircle,ChevronDownSquare,ChevronFirst,ChevronLast,ChevronLeft,ChevronLeftCircle,ChevronLeftSquare,ChevronRight,ChevronRightCircle,ChevronRightSquare,ChevronUp,ChevronUpCircle,ChevronUpSquare,ChevronsDown,ChevronsDownUp,ChevronsLeft,ChevronsLeftRight,ChevronsLeftRightEllipsis,ChevronsRight,ChevronsRightLeft,ChevronsUp,ChevronsUpDown,Church,Cigarette,CigaretteOff,Circle,CircleAlert,CircleArrowDown,CircleArrowDownLeftExit,CircleArrowDownRightExit,CircleArrowLeft,CircleArrowOutDownLeft,CircleArrowOutDownRight,CircleArrowOutUpLeft,CircleArrowOutUpRight,CircleArrowRight,CircleArrowUp,CircleArrowUpLeftExit,CircleArrowUpRightExit,CircleCheck,CircleCheckBig,CircleChevronDown,CircleChevronLeft,CircleChevronRight,CircleChevronUp,CircleChevronsDown,CircleChevronsLeft,CircleChevronsRight,CircleChevronsUp,CircleDashed,CircleDashedCheck,CircleDivide,CircleDollarSign,CircleDot,CircleDotDashed,CircleEllipsis,CircleEqual,CircleEuro,CircleExclamationPoint,CircleFadingArrowUp,CircleFadingCheck,CircleFadingPlay,CircleFadingPlus,CircleGauge,CircleHelp,CircleLetterA,CircleLetterB,CircleLetterC,CircleLetterD,CircleLetterE,CircleLetterF,CircleLetterG,CircleLetterH,CircleLetterI,CircleLetterJ,CircleLetterK,CircleLetterL,CircleLetterM,CircleLetterN,CircleLetterO,CircleLetterP,CircleLetterPOff,CircleLetterQ,CircleLetterR,CircleLetterS,CircleLetterT,CircleLetterU,CircleLetterV,CircleLetterW,CircleLetterX,CircleLetterY,CircleLetterZ,CircleMinus,CircleOff,CircleParking,CircleParkingOff,CirclePause,CirclePercent,CirclePile,CirclePlay,CirclePlus,CirclePoundSterling,CirclePower,CircleQuestionMark,CircleSlash,CircleSlash2,CircleSlashed,CircleSmall,CircleStar,CircleStop,CircleUser,CircleUserRound,CircleX,CircuitBoard,Citrus,Clapperboard,ClefAlto,ClefBass,ClefTreble,Clipboard,ClipboardCheck,ClipboardClock,ClipboardCopy,ClipboardEdit,ClipboardList,ClipboardMinus,ClipboardPaste,ClipboardPen,ClipboardPenLine,ClipboardPlus,ClipboardSignature,ClipboardType,ClipboardX,Clock,Clock1,Clock10,Clock11,Clock12,Clock2,Clock3,Clock4,Clock5,Clock6,Clock7,Clock8,Clock9,ClockAlert,ClockArrowDown,ClockArrowLeft,ClockArrowRight,ClockArrowUp,ClockCheck,ClockExclamationPoint,ClockFading,ClockPlus,ClosedCaption,Cloud,CloudAlert,CloudBackup,CloudCheck,CloudCog,CloudDownload,CloudDrizzle,CloudExclamationPoint,CloudFog,CloudHail,CloudLightning,CloudMoon,CloudMoonRain,CloudOff,CloudRain,CloudRainWind,CloudSnow,CloudSun,CloudSunRain,CloudSync,CloudUpload,Cloudy,Clover,Club,Code,Code2,CodeSquare,CodeXml,Coffee,Cog,Coins,Columns,Columns2,Columns3,Columns3Cog,Columns4,ColumnsSettings,Combine,Command,Compass,Component,Computer,ConciergeBell,Cone,Construction,Contact,Contact2,ContactRound,Container,Contrast,Cookie,CookingPot,Copy,CopyCheck,CopyMinus,CopyPlus,CopySlash,CopyX,Copyleft,Copyright,CornerDownLeft,CornerDownRight,CornerLeftDown,CornerLeftUp,CornerRightDown,CornerRightUp,CornerUpLeft,CornerUpRight,Cpu,CpuAi,CreativeCommons,CreditCard,CreditCardCheck,CreditCardMinus,CreditCardPlus,CreditCardReader,CreditCardX,Croissant,Crop,Cross,Crosshair,Crown,Cuboid,CupSoda,Cupcake,CurlyBraces,Currency,Cylinder,Dam,Database,DatabaseArrowDown,DatabaseArrowUp,DatabaseBackup,DatabaseCheck,DatabaseCog,DatabaseMinus,DatabasePlus,DatabaseSearch,DatabaseX,DatabaseZap,DecimalsArrowLeft,DecimalsArrowRight,Delete,Dessert,DiagramFlowHorizontal,DiagramFlowVertical,Diameter,Diamond,DiamondMinus,DiamondPercent,DiamondPlus,Dice1,Dice2,Dice3,Dice4,Dice5,Dice6,Dices,Diff,Disc,Disc2,Disc3,DiscAlbum,Divide,DivideCircle,DivideSquare,Dna,DnaOff,Dock,Dog,DollarSign,Dome,Donut,DoorClosed,DoorClosedCog,DoorClosedLocked,DoorClosedPackage,DoorOpen,DoorStairwell,Dot,DotSquare,Download,DownloadCloud,DraftingCompass,Drama,Drill,Drone,Droplet,DropletOff,Droplets,Drum,Drumstick,Dumbbell,Ear,EarOff,Earbuds,EarbudsOff,Earth,EarthLock,Eclipse,Edit,Edit2,Edit3,Egg,EggFried,EggOff,EighthNote,EighthNotes,Eject,Ellipse,Ellipsis,EllipsisVertical,EmiratiDirham,Engine,Equal,EqualApproximately,EqualApproximatelyNot,EqualNot,EqualSquare,Eraser,EthernetPort,Euro,EvCharger,ExclamationMark,Expand,ExternalLink,Eye,EyeClosed,EyeDashed,EyeOff,FaceAngry,FaceExpressionless,FaceGrinning,FaceNeutral,FaceSlightlyFrowning,FaceSlightlySmiling,FaceSlightlySmilingPlus,Factory,Fan,FastForward,Faucet,Feather,Fence,FerrisWheel,File,FileArchive,FileAudio,FileAudio2,FileAxis3D,FileAxis3d,FileBadge,FileBadge2,FileBarChart,FileBarChart2,FileBox,FileBraces,FileBracesCorner,FileChartColumn,FileChartColumnIncreasing,FileChartLine,FileChartPie,FileCheck,FileCheck2,FileCheckCorner,FileClock,FileCode,FileCode2,FileCodeCorner,FileCog,FileCog2,FileDatabase,FileDiff,FileDigit,FileDown,FileEdit,FileExclamationPoint,FileHeadphone,FileHeart,FileImage,FileInput,FileJson,FileJson2,FileKey,FileKey2,FileLineChart,FileLock,FileLock2,FileMinus,FileMinus2,FileMinusCorner,FileMusic,FileOutput,FilePen,FilePenLine,FilePieChart,FilePlay,FilePlus,FilePlus2,FilePlusCorner,FileQuestion,FileQuestionMark,FileScan,FileSearch,FileSearch2,FileSearchCorner,FileSignal,FileSignature,FileSliders,FileSpreadsheet,FileStack,FileSymlink,FileTerminal,FileText,FileType,FileType2,FileTypeCorner,FileUp,FileUser,FileVideo,FileVideo2,FileVideoCamera,FileVolume,FileVolume2,FileWarning,FileX,FileX2,FileXCorner,Files,Film,Filter,FilterX,Fingerprint,FingerprintPattern,FireExtinguisher,Fish,FishOff,FishSymbol,FishingHook,FishingRod,Flag,FlagOff,FlagTriangleLeft,FlagTriangleRight,Flame,FlameKindling,Flashlight,FlashlightOff,FlaskConical,FlaskConicalOff,FlaskRound,FlipHorizontal,FlipHorizontal2,FlipVertical,FlipVertical2,Flower,Flower2,Focus,FoldHorizontal,FoldVertical,Folder,FolderArchive,FolderBookmark,FolderCheck,FolderClock,FolderClosed,FolderCode,FolderCog,FolderCog2,FolderDot,FolderDown,FolderEdit,FolderGit,FolderGit2,FolderHeart,FolderInput,FolderKanban,FolderKey,FolderLock,FolderMinus,FolderOpen,FolderOpenDot,FolderOutput,FolderPen,FolderPlus,FolderRoot,FolderSearch,FolderSearch2,FolderSymlink,FolderSync,FolderTree,FolderUp,FolderUser,FolderUsers,FolderX,Folders,Footprints,ForkKnife,ForkKnifeCrossed,Forklift,Form,FormInput,Forward,Frame,Frown,Fuel,Fullscreen,FunctionSquare,Funnel,FunnelPlus,FunnelX,Galaxy,GalleryHorizontal,GalleryHorizontalEnd,GalleryThumbnails,GalleryVertical,GalleryVerticalEnd,Gamepad,Gamepad2,GamepadDirectional,GanttChart,GanttChartSquare,GapHorizontal,GapVertical,Gauge,GaugeCircle,Gavel,Gem,GeorgianLari,Germ,GermOff,Ghost,Gift,GitBranch,GitBranchMinus,GitBranchPlus,GitCommit,GitCommitHorizontal,GitCommitVertical,GitCompare,GitCompareArrows,GitFork,GitGraph,GitMerge,GitMergeConflict,GitPullRequest,GitPullRequestArrow,GitPullRequestClosed,GitPullRequestCreate,GitPullRequestCreateArrow,GitPullRequestDraft,GlassWater,Glasses,Globe,Globe2,GlobeBan,GlobeCheck,GlobeCode,GlobeLock,GlobeOff,GlobePlus,GlobeX,Goal,Gpu,Grab,GraduationCap,Grape,GraphHub,GraphRing,GraphStar,Grid,Grid2X2,Grid2X2Check,Grid2X2Plus,Grid2X2X,Grid2x2,Grid2x2Check,Grid2x2Plus,Grid2x2X,Grid3X2,Grid3X3,Grid3X3Off,Grid3x2,Grid3x3,Grid3x3Off,Grip,GripHorizontal,GripVertical,Groceries,Group,Guitar,GuitarElectric,HalfNote,Ham,Hamburger,Hammer,Hand,HandCoins,HandFist,HandGrab,HandHeart,HandHelping,HandMetal,HandPlatter,Handbag,HandleBottomRight,Handshake,HardDrive,HardDriveDownload,HardDriveUpload,HardHat,Hash,HatGlasses,Haze,Hd,HdmiPort,Heading,Heading1,Heading2,Heading3,Heading4,Heading5,Heading6,HeadphoneOff,Headphones,Headset,Heart,HeartCrack,HeartHandshake,HeartMinus,HeartOff,HeartPlus,HeartPulse,HeartX,Heater,Helicopter,HelpCircle,HelpingHand,Hexagon,Highlighter,HikingStick,History,HockeyStick,Home,Hop,HopOff,Hospital,HotAirBalloon,Hotel,Hourglass,HourglassCog,House,HouseCog,HouseHeart,HousePlug,HousePlus,HouseWifi,Houses,IceCream,IceCream2,IceCreamBowl,IceCreamCone,IdCard,IdCardLanyard,Image,ImageDown,ImageMinus,ImageOff,ImagePlay,ImagePlus,ImageUp,ImageUpscale,Images,Import,Inbox,Indent,IndentDecrease,IndentIncrease,IndianRupee,Infinity,Info,Inspect,InspectionPanel,Italic,IterationCcw,IterationCw,IvBag,JapaneseYen,Joystick,Kanban,KanbanSquare,KanbanSquareDashed,Kayak,KazakhTenge,Key,KeyRound,KeySquare,Keyboard,KeyboardMusic,KeyboardOff,Lambda,Lamp,LampCeiling,LampDesk,LampFloor,LampWallDown,LampWallUp,LandPlot,Landmark,Languages,Laptop,Laptop2,LaptopMinimal,LaptopMinimalCheck,Laser,Lasso,LassoSelect,Laugh,LayerArrowDown,LayerArrowUp,Layers,Layers2,Layers3,LayersArrowDown,LayersArrowUp,LayersMinus,LayersPlus,Layout,LayoutArrowDown,LayoutArrowRight,LayoutDashboard,LayoutFreeform,LayoutGrid,LayoutGridCircles,LayoutGridPlus,LayoutList,LayoutPanelLeft,LayoutPanelTop,LayoutTemplate,Leaf,LeafyGreen,Lectern,Lens,LensConcave,LensConvex,LetterA,LetterB,LetterC,LetterD,LetterE,LetterF,LetterG,LetterH,LetterI,LetterJ,LetterK,LetterL,LetterM,LetterN,LetterO,LetterP,LetterQ,LetterR,LetterS,LetterSpacing,LetterT,LetterText,LetterU,LetterV,LetterW,LetterX,LetterY,LetterZ,Letters,Library,LibraryBig,LibrarySquare,LifeBuoy,Ligature,Lightbulb,LightbulbOff,Lighthouse,LineChart,LineDotBottomVertical,LineDotLeftHorizontal,LineDotRightHorizontal,LineDotTopVertical,LineHeight,LineSquiggle,LineStyle,Link,Link2,Link2Off,List,ListCheck,ListChecks,ListChevronsDownUp,ListChevronsUpDown,ListClock,ListCollapse,ListEnd,ListFilter,ListFilterPlus,ListIndentDecrease,ListIndentIncrease,ListMinus,ListMusic,ListOrdered,ListPlus,ListRestart,ListSortAscending,ListSortDescending,ListStart,ListTodo,ListTree,ListVideo,ListX,Loader,Loader2,LoaderCircle,LoaderPinwheel,Locate,LocateFixed,LocateOff,LocationEdit,Lock,LockKeyhole,LockKeyholeOpen,LockOpen,LogIn,LogOut,Logs,Lollipop,Luggage,MSquare,Magnet,Mail,MailAlert,MailBadge,MailCheck,MailClock,MailDot,MailExclamationPoint,MailMinus,MailOpen,MailPen,MailPlus,MailQuestion,MailQuestionMark,MailSearch,MailWarning,MailX,Mailbox,Mails,Mango,Map,MapMinus,MapPin,MapPinCheck,MapPinCheckInside,MapPinHouse,MapPinMinus,MapPinMinusInside,MapPinOff,MapPinPen,MapPinPlus,MapPinPlusInside,MapPinSearch,MapPinX,MapPinXInside,MapPinned,MapPlus,Margin,MarginBottom,MarginHorizontal,MarginLeft,MarginRight,MarginTop,MarginVertical,Mars,MarsStroke,Martini,Maximize,Maximize2,Medal,Megaphone,MegaphoneOff,Meh,MemoryStick,Menu,MenuSquare,Merge,MessageCircle,MessageCircleAlert,MessageCircleCheck,MessageCircleCode,MessageCircleDashed,MessageCircleDashedCheck,MessageCircleExclamationPoint,MessageCircleHeart,MessageCircleMore,MessageCircleOff,MessageCirclePlus,MessageCircleQuestion,MessageCircleQuestionMark,MessageCircleReply,MessageCircleText,MessageCircleWarning,MessageCircleX,MessageSquare,MessageSquareAlert,MessageSquareCheck,MessageSquareCode,MessageSquareDashed,MessageSquareDiff,MessageSquareDot,MessageSquareExclamationPoint,MessageSquareHeart,MessageSquareLock,MessageSquareMore,MessageSquareOff,MessageSquarePlus,MessageSquareQuote,MessageSquareReply,MessageSquareShare,MessageSquareText,MessageSquareWarning,MessageSquareX,MessagesCircle,MessagesSquare,Metronome,Mic,Mic2,MicAudioLines,MicOff,MicSignal,MicVocal,Microchip,Microscope,Microwave,MidiPort,Milestone,Milk,MilkOff,Minimize,Minimize2,Minus,MinusCircle,MinusSquare,MirrorRectangular,MirrorRound,Monitor,MonitorActivity,MonitorCheck,MonitorCloud,MonitorCog,MonitorDot,MonitorDown,MonitorOff,MonitorPause,MonitorPc,MonitorPlay,MonitorSmartphone,MonitorSpeaker,MonitorStop,MonitorUp,MonitorX,Moon,MoonStar,Mop,MopSparkles,Moped,MoreHorizontal,MoreVertical,Mosque,Motorbike,MoundShovel,Mountain,MountainSnow,Mouse,MouseLeft,MouseOff,MousePointer,MousePointer2,MousePointer2Off,MousePointerBan,MousePointerClick,MousePointerSquareDashed,MouseRight,Mouth,MouthOff,Move,Move3D,Move3d,MoveDiagonal,MoveDiagonal2,MoveDown,MoveDownLeft,MoveDownRight,MoveHorizontal,MoveLeft,MoveRight,MoveUp,MoveUpLeft,MoveUpRight,MoveVertical,Music,Music2,Music3,Music4,Navigation,Navigation2,Navigation2Off,NavigationOff,NepaliRupee,Network,Newspaper,Nfc,NonBinary,Notebook,NotebookDot,NotebookPen,NotebookTabs,NotebookText,NotepadText,NotepadTextDashed,Numbers,Nut,NutOff,Octagon,OctagonAlert,OctagonExclamationPoint,OctagonMinus,OctagonPause,OctagonX,Omega,Opacity,Option,Orbit,Origami,Outdent,Package,Package2,PackageCheck,PackageMinus,PackageOpen,PackagePen,PackagePlus,PackageQuestionMark,PackageSearch,PackageX,PaintBucket,PaintRoller,Paintbrush,Paintbrush2,PaintbrushVertical,Palette,Palmtree,Panda,PanelBottom,PanelBottomClose,PanelBottomDashed,PanelBottomInactive,PanelBottomOpen,PanelLeft,PanelLeftClose,PanelLeftDashed,PanelLeftInactive,PanelLeftOpen,PanelLeftRightDashed,PanelRight,PanelRightClose,PanelRightDashed,PanelRightInactive,PanelRightOpen,PanelTop,PanelTopBottomDashed,PanelTopClose,PanelTopDashed,PanelTopInactive,PanelTopOpen,PanelsLeftBottom,PanelsLeftRight,PanelsRightBottom,PanelsTopBottom,PanelsTopLeft,PaperBag,Paperclip,Parasol,Parentheses,Park,ParkingCircle,ParkingCircleOff,ParkingMeter,ParkingSquare,ParkingSquareOff,PartyPopper,Pause,PauseCircle,PauseOctagon,PawPrint,PcCase,Pen,PenBox,PenLine,PenOff,PenSquare,PenTool,Pencil,PencilLine,PencilOff,PencilRuler,PencilSparkles,Pentagon,Percent,PercentCircle,PercentDiamond,PercentSquare,PerfumeBottle,PersonStanding,Phi,PhilippinePeso,Phone,PhoneCall,PhoneForwarded,PhoneIncoming,PhoneLog,PhoneMissed,PhoneOff,PhoneOutgoing,Pi,PiSquare,Piano,Pickaxe,PictureInPicture,PictureInPicture2,PieChart,PiggyBank,Pilcrow,PilcrowLeft,PilcrowRight,PilcrowSquare,Pill,PillBottle,Pin,PinOff,Pipette,Pizza,Plane,PlaneLanding,PlaneTakeoff,PlantPot,Play,PlayCircle,PlayOff,PlaySquare,PlayingCard,PlayingCards,PlayingCardsFan,Plug,Plug2,PlugZap,PlugZap2,Plus,PlusCircle,PlusSquare,PocketKnife,Podcast,Podium,Pointer,PointerOff,Popcorn,Popsicle,PoundSterling,Power,PowerCircle,PowerOff,PowerSquare,Presentation,Printer,Printer3D,Printer3d,PrinterCheck,PrinterX,Projector,Proportions,Puzzle,Pyramid,QrCode,QuestionMark,Quote,Rabbit,Radar,Radiation,Radical,Radio,RadioOff,RadioReceiver,RadioTower,Radius,Rainbow,Rat,Ratio,Receipt,ReceiptCent,ReceiptEuro,ReceiptIndianRupee,ReceiptJapaneseYen,ReceiptPoundSterling,ReceiptRussianRuble,ReceiptSwissFranc,ReceiptText,ReceiptTurkishLira,RectangleCircle,RectangleEllipsis,RectangleGoggles,RectangleHorizontal,RectangleVertical,Recycle,Redo,Redo2,RedoDot,RefreshCcw,RefreshCcwDot,RefreshCw,RefreshCwOff,Refrigerator,Regex,RemoveFormatting,Repeat,Repeat1,Repeat2,RepeatOff,Replace,ReplaceAll,Reply,ReplyAll,Rewind,Ribbon,Road,RobotArm,RobotVacuum,Rocket,RockingChair,RollerCoaster,Rose,Rotate3D,Rotate3d,RotateCcw,RotateCcwClock,RotateCcwKey,RotateCcwSquare,RotateCw,RotateCwClock,RotateCwFadingClock,RotateCwSquare,Route,RouteArrowRight,RouteOff,Router,Rows,Rows2,Rows3,Rows4,Rss,RugbyBall,Ruler,RulerDimensionLine,RussianRuble,Sailboat,Salad,Sandwich,Satellite,SatelliteDish,SaudiRiyal,Save,SaveAll,SaveCheck,SaveOff,SavePen,SavePlus,Scale,Scale3D,Scale3d,Scaling,Scan,ScanBarcode,ScanBox,ScanEye,ScanFace,ScanHeart,ScanLine,ScanQrCode,ScanSearch,ScanSquare,ScanText,ScatterChart,School,School2,Scissors,ScissorsLineDashed,ScissorsSquare,ScissorsSquareDashedBottom,Scooter,ScratchBlocks,ScreenShare,ScreenShareOff,Screw,Scroll,ScrollText,Search,SearchAlert,SearchCheck,SearchCode,SearchExclamationPoint,SearchSlash,SearchX,Section,Send,SendHorizonal,SendHorizontal,SendToBack,SeparatorHorizontal,SeparatorVertical,Server,ServerCog,ServerCrash,ServerNas,ServerOff,ServerPlus,Settings,Settings2,Shapes,Share,Share2,Sheet,Shell,ShelvingUnit,Shield,ShieldAlert,ShieldBan,ShieldCheck,ShieldClose,ShieldCog,ShieldCogCorner,ShieldEllipsis,ShieldExclamationPoint,ShieldHalf,ShieldHouse,ShieldKeyhole,ShieldLock,ShieldMinus,ShieldOff,ShieldPlus,ShieldQuestion,ShieldQuestionMark,ShieldUser,ShieldX,Ship,ShipCargo,ShipWheel,Shirt,ShoppingBag,ShoppingBasket,ShoppingCart,ShoppingCartMinus,ShoppingCartPlus,Shovel,ShowerHead,Shredder,Shrimp,ShrimpOff,Shrink,Shrub,Shuffle,Sidebar,SidebarClose,SidebarOpen,Sigma,SigmaSquare,Signal,SignalHigh,SignalLow,SignalMedium,SignalZero,Signature,Signpost,SignpostBig,Siren,SirenOff,SixteenthNotes,SkipBack,SkipForward,Skull,Slash,SlashSquare,Slice,Sliders,SlidersHorizontal,SlidersVertical,Smartphone,SmartphoneCharging,SmartphoneNfc,SmartphoneUserRound,Smile,SmilePlus,Snail,Snowflake,SoapDispenserDroplet,Sofa,SolarPanel,SortAsc,SortDesc,Soup,Space,Spade,Sparkle,Sparkles,Speaker,Speech,SpellCheck,SpellCheck2,Spline,SplinePointer,Split,SplitSquareHorizontal,SplitSquareVertical,Spool,SportShoe,Spotlight,SprayCan,Sprout,Square,SquareActivity,SquareArrowDown,SquareArrowDownEnter,SquareArrowDownExit,SquareArrowDownLeft,SquareArrowDownLeftEnter,SquareArrowDownLeftExit,SquareArrowDownRight,SquareArrowDownRightEnter,SquareArrowDownRightExit,SquareArrowLeft,SquareArrowLeftEnter,SquareArrowLeftExit,SquareArrowOutDownLeft,SquareArrowOutDownRight,SquareArrowOutUpLeft,SquareArrowOutUpRight,SquareArrowRight,SquareArrowRightEnter,SquareArrowRightExit,SquareArrowUp,SquareArrowUpEnter,SquareArrowUpExit,SquareArrowUpLeft,SquareArrowUpLeftEnter,SquareArrowUpLeftExit,SquareArrowUpRight,SquareArrowUpRightEnter,SquareArrowUpRightExit,SquareAsterisk,SquareBookmark,SquareBottomDashedScissors,SquareCenterlineDashedHorizontal,SquareCenterlineDashedVertical,SquareChartGantt,SquareCheck,SquareCheckBig,SquareChevronDown,SquareChevronLeft,SquareChevronRight,SquareChevronUp,SquareChevronsDown,SquareChevronsLeft,SquareChevronsRight,SquareChevronsUp,SquareCode,SquareDashed,SquareDashedBottom,SquareDashedBottomCode,SquareDashedKanban,SquareDashedMousePointer,SquareDashedPlus,SquareDashedSearch,SquareDashedText,SquareDashedTopSolid,SquareDashedX,SquareDashedXCorner,SquareDimensions,SquareDivide,SquareDot,SquareEqual,SquareExclamationPoint,SquareFunction,SquareGanttChart,SquareKanban,SquareKanbanPlus,SquareLetterA,SquareLetterB,SquareLetterC,SquareLetterD,SquareLetterE,SquareLetterF,SquareLetterG,SquareLetterH,SquareLetterI,SquareLetterJ,SquareLetterK,SquareLetterL,SquareLetterM,SquareLetterN,SquareLetterO,SquareLetterP,SquareLetterPOff,SquareLetterQ,SquareLetterR,SquareLetterS,SquareLetterT,SquareLetterU,SquareLetterV,SquareLetterW,SquareLetterX,SquareLetterY,SquareLetterZ,SquareLibrary,SquareM,SquareMenu,SquareMinus,SquareMousePointer,SquareOff,SquarePadding,SquarePaddingBottom,SquarePaddingHorizontal,SquarePaddingLeft,SquarePaddingRight,SquarePaddingTop,SquarePaddingVertical,SquareParking,SquareParkingOff,SquarePause,SquarePen,SquarePercent,SquarePi,SquarePilcrow,SquarePlay,SquarePlus,SquarePower,SquareRadical,SquareRoundCorner,SquareScissors,SquareSigma,SquareSlash,SquareSparkles,SquareSplitHorizontal,SquareSplitVertical,SquareSquare,SquareStack,SquareStar,SquareStop,SquareTerminal,SquareText,SquareUser,SquareUserRound,SquareX,SquaresExclude,SquaresIntersect,SquaresSubtract,SquaresUnite,Squircle,SquircleDashed,Squirrel,Stamp,Star,StarCheck,StarHalf,StarMinus,StarOff,StarPlus,StarX,Stars,StepBack,StepForward,Stethoscope,Sticker,StickyNote,StickyNoteCheck,StickyNoteMinus,StickyNoteOff,StickyNotePlus,StickyNoteX,StickyNotes,Stone,StopCircle,Store,StretchHorizontal,StretchVertical,Strikethrough,StrokeLineCapButt,StrokeLineCapRound,StrokeLineCapSquare,StrokeLineJoinBevel,StrokeLineJoinMiter,StrokeLineJoinRound,Subscript,Subtitles,Summary,Sun,SunDim,SunMedium,SunMoon,SunSnow,Sunrise,Sunset,Superscript,SwatchBook,SwissFranc,SwitchCamera,Sword,Swords,Syringe,Table,Table2,TableCellsMerge,TableCellsSplit,TableColumnsSplit,TableConfig,TableOfContents,TableProperties,TableRowsSplit,Tablet,TabletSmartphone,Tablets,Tag,TagPlus,TagX,Tags,Tally1,Tally2,Tally3,Tally4,Tally5,Tangent,Target,Telescope,Tent,TentTree,Terminal,TerminalSquare,TestTube,TestTube2,TestTubeDiagonal,TestTubes,Text,TextAlignCenter,TextAlignEnd,TextAlignJustify,TextAlignJustifyCenter,TextAlignJustifyEnd,TextAlignJustifyStart,TextAlignStart,TextCursor,TextCursorInput,TextInitial,TextPen,TextQuote,TextSearch,TextSelect,TextSelection,TextWrap,Theater,Thermometer,ThermometerSnowflake,ThermometerSun,ThumbsDown,ThumbsUp,TicTacToe,Ticket,TicketCheck,TicketMinus,TicketPercent,TicketPlus,TicketSlash,TicketX,Tickets,TicketsPlane,Timeline,Timer,TimerOff,TimerReset,ToggleLeft,ToggleRight,Toilet,Tombstone,ToolCase,Toolbox,Toothbrush,ToothbrushSparkles,Tornado,Torus,Touchpad,TouchpadOff,TowelRack,TowerControl,ToyBrick,Tractor,TrafficCone,Trailer,Train,TrainFront,TrainFrontTunnel,TrainTrack,TramFront,Transgender,Trash,Trash2,TrashOff,TreeDeciduous,TreePalm,TreePine,Trees,TrendingDown,TrendingUp,TrendingUpDown,Triangle,TriangleAlert,TriangleDashed,TriangleExclamationPoint,TriangleRight,TrianglesCenterlineDashedHorizontal,TrianglesCenterlineDashedVertical,Trophy,Truck,TruckElectric,TubeLotion,TurkishLira,Turntable,Turtle,Tv,Tv2,TvMinimal,TvMinimalPlay,Type,TypeOutline,Umbrella,UmbrellaOff,Underline,Undo,Undo2,UndoDot,UnfoldHorizontal,UnfoldVertical,Ungroup,University,Unlink,Unlink2,Unlock,UnlockKeyhole,Unplug,Upload,UploadCloud,Usb,UsbCPort,User,User2,UserCheck,UserCheck2,UserCircle,UserCircle2,UserCog,UserCog2,UserExclamationPoint,UserGroup,UserKey,UserLock,UserMinus,UserMinus2,UserPen,UserPlus,UserPlus2,UserRound,UserRoundArrowLeft,UserRoundCheck,UserRoundCog,UserRoundExclamationPoint,UserRoundGroup,UserRoundKey,UserRoundMinus,UserRoundPen,UserRoundPlus,UserRoundSearch,UserRoundShield,UserRoundStar,UserRoundX,UserSearch,UserShield,UserSquare,UserSquare2,UserStar,UserX,UserX2,Users,Users2,UsersCollaboration,UsersRound,UsersRoundCollaboration,Utensils,UtensilsCrossed,UtilityPole,Van,Variable,Vault,VectorPolygon,VectorSquare,Vegan,VenetianMask,Venus,VenusAndMars,Verified,Vibrate,VibrateOff,Video,VideoOff,Videotape,View,Virus,VirusOff,Voicemail,Volleyball,Volume,Volume1,Volume2,VolumeOff,VolumeX,Vote,Wallet,Wallet2,WalletCards,WalletMinimal,Wallpaper,Wand,Wand2,WandSparkles,Warehouse,WashingMachine,Watch,Waves,WavesArrowDown,WavesArrowUp,WavesHorizontal,WavesLadder,WavesVertical,Waypoints,Webcam,WebcamOff,Webhook,WebhookOff,Weight,WeightTilde,Wheat,WheatOff,Whistle,WholeWord,Wifi,WifiCog,WifiHigh,WifiLock,WifiLow,WifiOff,WifiPen,WifiSync,WifiZero,Wind,WindArrowDown,WindArrowUp,Wine,WineOff,Workflow,Worm,WrapText,Wrench,WrenchOff,X,XCircle,XLineTop,XOctagon,XSquare,Zap,ZapOff,ZodiacAquarius,ZodiacAries,ZodiacCancer,ZodiacCapricorn,ZodiacGemini,ZodiacLeo,ZodiacLibra,ZodiacOphiuchus,ZodiacPisces,ZodiacSagittarius,ZodiacScorpio,ZodiacTaurus,ZodiacVirgo,ZoomIn,ZoomOut".split(",")
);
var LUCIDE_ICON_NAME_SET = new Set(LUCIDE_ICON_NAMES);

// ../schema/src/layout/scene-icons.mjs
var LEGACY_SCENE_NAV_ICONS = Object.freeze({
  daohang: "Navigation",
  ren: "User",
  duoren: "Users",
  xiaochuanghuifu: "PictureInPicture2",
  suo: "LockKeyhole",
  fenxiangjiu: "Share",
  zhuangxiu: "PaintbrushVertical",
  renwu: "ClipboardCheck",
  guidang: "FolderOpen",
  mulu: "List",
  lianjie: "Link",
  shijian: "Clock",
  biji: "FileText",
  biaoqianfenzu: "Tags",
  bijiheji: "Layers",
  fabushangpin: "ShoppingBag"
});
var SCENE_ICON_CATALOG = Object.freeze([
  { name: "Home", label: "\u9996\u9875", keywords: "\u9996\u9875 \u4E3B\u9875 \u5927\u5385 \u5165\u53E3 home index" },
  { name: "ShoppingBag", label: "\u8D2D\u7269", keywords: "\u8D2D\u7269 \u5546\u57CE \u5546\u54C1 \u4E70 \u52A0\u8D2D \u7ED3\u7B97 shopping bag store product" },
  { name: "ShoppingCart", label: "\u8D2D\u7269\u8F66", keywords: "\u8D2D\u7269\u8F66 \u4E0B\u5355 \u7ED3\u7B97 \u7535\u5546 cart checkout" },
  { name: "Store", label: "\u5E97\u94FA", keywords: "\u5E97\u94FA \u95E8\u5E97 \u5546\u5BB6 \u5546\u57CE store shop merchant" },
  { name: "ClipboardCheck", label: "\u8BA2\u5355", keywords: "\u8BA2\u5355 \u4EFB\u52A1 \u5BA1\u6279 \u6E05\u5355 \u9A8C\u6536 \u5F85\u529E order task checklist" },
  { name: "CreditCard", label: "\u652F\u4ED8", keywords: "\u652F\u4ED8 \u4ED8\u6B3E \u8D26\u5355 \u94F6\u884C\u5361 \u4EA4\u6613 pay payment billing card" },
  { name: "Wallet", label: "\u94B1\u5305", keywords: "\u94B1\u5305 \u4F59\u989D \u8D44\u4EA7 \u8D22\u52A1 \u63D0\u73B0 wallet finance balance" },
  { name: "Package", label: "\u7269\u6D41", keywords: "\u7269\u6D41 \u5305\u88F9 \u914D\u9001 \u53D1\u8D27 \u5E93\u5B58 \u4ED3\u5E93 package delivery logistics" },
  { name: "User", label: "\u7528\u6237", keywords: "\u7528\u6237 \u4E2A\u4EBA \u8D26\u53F7 \u6211\u7684 \u767B\u5F55 \u6CE8\u518C \u5934\u50CF user profile account login" },
  { name: "Users", label: "\u56E2\u961F", keywords: "\u56E2\u961F \u6210\u5458 \u591A\u4EBA \u7FA4\u7EC4 \u793E\u533A \u534F\u4F5C users team member group" },
  { name: "Settings", label: "\u8BBE\u7F6E", keywords: "\u8BBE\u7F6E \u914D\u7F6E \u7CFB\u7EDF \u504F\u597D \u9009\u9879 settings config preferences" },
  { name: "SlidersHorizontal", label: "\u7B5B\u9009", keywords: "\u7B5B\u9009 \u53C2\u6570 \u8C03\u8282 \u9AD8\u7EA7\u8BBE\u7F6E \u8FC7\u6EE4 filter sliders options" },
  { name: "MessagesSquare", label: "\u6D88\u606F", keywords: "\u6D88\u606F \u804A\u5929 \u8BC4\u8BBA \u5BA2\u670D \u6C9F\u901A \u53CD\u9988 message chat comment support" },
  { name: "Bell", label: "\u901A\u77E5", keywords: "\u901A\u77E5 \u63D0\u9192 \u516C\u544A \u9884\u8B66 \u94C3\u94DB bell notification alert" },
  { name: "Mail", label: "\u90AE\u4EF6", keywords: "\u90AE\u4EF6 \u6536\u4EF6\u7BB1 \u7AD9\u5185\u4FE1 \u8054\u7CFB mail email inbox" },
  { name: "Phone", label: "\u7535\u8BDD", keywords: "\u7535\u8BDD \u5BA2\u670D \u8054\u7CFB \u62E8\u53F7 phone call contact" },
  { name: "Search", label: "\u641C\u7D22", keywords: "\u641C\u7D22 \u67E5\u627E \u68C0\u7D22 \u53D1\u73B0 \u63A2\u7D22 search find query" },
  { name: "BarChart3", label: "\u6570\u636E", keywords: "\u6570\u636E \u7EDF\u8BA1 \u62A5\u8868 \u5206\u6790 \u770B\u677F \u6307\u6807 data analytics chart report" },
  { name: "Activity", label: "\u76D1\u63A7", keywords: "\u76D1\u63A7 \u5F02\u5E38 \u8FB9\u754C \u72B6\u6001 \u8BCA\u65AD \u6027\u80FD activity monitor status metric" },
  { name: "FileText", label: "\u6587\u6863", keywords: "\u6587\u6863 \u8BE6\u60C5 \u7B14\u8BB0 \u6587\u7AE0 \u534F\u8BAE \u6587\u672C doc document note text article" },
  { name: "BookOpen", label: "\u624B\u518C", keywords: "\u624B\u518C \u77E5\u8BC6\u5E93 \u5E2E\u52A9 \u6307\u5357 \u6559\u7A0B book guide wiki manual" },
  { name: "Workflow", label: "\u6D41\u7A0B", keywords: "\u6D41\u7A0B \u5DE5\u4F5C\u6D41 \u8282\u70B9 \u7F16\u6392 \u8DEF\u5F84 workflow flow process" },
  { name: "Navigation", label: "\u5BFC\u822A", keywords: "\u5BFC\u822A \u8DEF\u7531 \u8DF3\u8F6C \u5F15\u5BFC \u83DC\u5355 navigation nav route" },
  { name: "Compass", label: "\u53D1\u73B0", keywords: "\u53D1\u73B0 \u63A2\u7D22 \u63A8\u8350 \u9891\u9053 \u901B\u4E00\u901B compass discover explore" },
  { name: "MapPin", label: "\u5730\u5740", keywords: "\u5730\u5740 \u5B9A\u4F4D \u4F4D\u7F6E \u95E8\u5E97 \u5730\u56FE map pin location address" },
  { name: "Layers", label: "\u56FE\u5C42", keywords: "\u56FE\u5C42 \u7EC4\u4EF6 \u5408\u96C6 \u6A21\u5757 \u72B6\u6001 layers component module" },
  { name: "LayoutGrid", label: "\u603B\u89C8", keywords: "\u603B\u89C8 \u5BAB\u683C \u770B\u677F \u5206\u7C7B \u4EEA\u8868\u76D8 grid dashboard overview" },
  { name: "List", label: "\u5217\u8868", keywords: "\u5217\u8868 \u76EE\u5F55 \u83DC\u5355 \u660E\u7EC6 \u6E05\u5355 list catalog menu" },
  { name: "Folder", label: "\u6587\u4EF6\u5939", keywords: "\u6587\u4EF6\u5939 \u5206\u7EC4 \u76EE\u5F55 \u5206\u7C7B folder group" },
  { name: "FolderOpen", label: "\u5F52\u6863", keywords: "\u5F52\u6863 \u5386\u53F2 \u6253\u5F00 \u76EE\u5F55 archive folder open" },
  { name: "Tags", label: "\u6807\u7B7E", keywords: "\u6807\u7B7E \u5206\u7C7B \u9891\u9053 \u5C5E\u6027 tags label category" },
  { name: "Bookmark", label: "\u4E66\u7B7E", keywords: "\u4E66\u7B7E \u6536\u85CF \u6807\u8BB0 \u7A0D\u540E bookmark save" },
  { name: "Heart", label: "\u6536\u85CF", keywords: "\u6536\u85CF \u559C\u6B22 \u5173\u6CE8 \u70B9\u8D5E \u79CD\u8349 heart favorite like" },
  { name: "Star", label: "\u7CBE\u9009", keywords: "\u7CBE\u9009 \u8BC4\u5206 \u63A8\u8350 \u661F\u6807 \u8BC4\u4EF7 star featured rating" },
  { name: "Gift", label: "\u6D3B\u52A8", keywords: "\u6D3B\u52A8 \u8425\u9500 \u798F\u5229 \u793C\u7269 \u4FC3\u9500 gift promo campaign" },
  { name: "Ticket", label: "\u4F18\u60E0\u5238", keywords: "\u4F18\u60E0\u5238 \u5361\u5238 \u95E8\u7968 \u5DE5\u5355 \u6743\u76CA ticket coupon voucher" },
  { name: "Calendar", label: "\u65E5\u5386", keywords: "\u65E5\u5386 \u6392\u671F \u9884\u7EA6 \u65E5\u7A0B \u8BA1\u5212 calendar schedule date" },
  { name: "Clock", label: "\u65F6\u95F4", keywords: "\u65F6\u95F4 \u5386\u53F2 \u8BB0\u5F55 \u5012\u8BA1\u65F6 \u8D85\u65F6 clock time history" },
  { name: "LockKeyhole", label: "\u6743\u9650", keywords: "\u6743\u9650 \u5BC6\u7801 \u5B89\u5168 \u9690\u79C1 \u52A0\u5BC6 \u9501 lock security privacy auth" },
  { name: "Shield", label: "\u98CE\u63A7", keywords: "\u98CE\u63A7 \u8BA4\u8BC1 \u9632\u62A4 \u5BA1\u6838 \u4FDD\u969C shield guard verify" },
  { name: "Sparkles", label: "AI", keywords: "AI \u667A\u80FD \u751F\u6210 \u63A8\u8350 \u4EAE\u70B9 \u9B54\u6CD5 sparkles ai magic" },
  { name: "Zap", label: "\u5FEB\u6377", keywords: "\u5FEB\u6377 \u81EA\u52A8\u5316 \u89E6\u53D1 \u6781\u901F \u6027\u80FD zap fast automation" },
  { name: "Rocket", label: "\u53D1\u5E03", keywords: "\u53D1\u5E03 \u4E0A\u7EBF \u589E\u957F \u542F\u52A8 \u63A8\u5E7F rocket launch growth" },
  { name: "Flag", label: "\u76EE\u6807", keywords: "\u76EE\u6807 \u91CC\u7A0B\u7891 \u6807\u8BB0 \u4E3E\u62A5 \u91CD\u70B9 flag goal milestone" },
  { name: "Code", label: "\u5F00\u53D1", keywords: "\u5F00\u53D1 \u4EE3\u7801 \u63A5\u53E3 \u6C99\u7BB1 \u8C03\u8BD5 code dev api sandbox" },
  { name: "Terminal", label: "\u7EC8\u7AEF", keywords: "\u7EC8\u7AEF \u547D\u4EE4\u884C \u811A\u672C \u63A7\u5236\u53F0 terminal cli console" },
  { name: "Database", label: "\u5B58\u50A8", keywords: "\u5B58\u50A8 \u6570\u636E\u5E93 \u8D44\u4EA7 \u8868 \u6570\u636E\u6E90 database storage" },
  { name: "Cpu", label: "\u5F15\u64CE", keywords: "\u5F15\u64CE \u7CFB\u7EDF \u8BA1\u7B97 \u786C\u4EF6 \u5185\u6838 cpu system engine" },
  { name: "Cloud", label: "\u4E91\u7AEF", keywords: "\u4E91\u7AEF \u540C\u6B65 \u5907\u4EFD \u670D\u52A1 \u4E0A\u4F20 cloud sync backup" },
  { name: "Globe", label: "\u7F51\u9875", keywords: "\u7F51\u9875 \u56FD\u9645 \u591A\u8BED\u8A00 \u5916\u90E8 \u7AD9\u70B9 globe web i18n" },
  { name: "Link", label: "\u94FE\u63A5", keywords: "\u94FE\u63A5 \u8FDE\u7EBF \u7ED1\u5B9A \u5173\u8054 \u6865\u63A5 link bridge" },
  { name: "Share", label: "\u5206\u4EAB", keywords: "\u5206\u4EAB \u9080\u8BF7 \u8F6C\u53D1 \u63A8\u5E7F \u6D77\u62A5 share invite" },
  { name: "PaintbrushVertical", label: "\u88C5\u4FEE", keywords: "\u88C5\u4FEE \u6837\u5F0F \u4E3B\u9898 \u6362\u80A4 \u8BBE\u8BA1 paint style design" },
  { name: "Palette", label: "\u914D\u8272", keywords: "\u914D\u8272 \u89C6\u89C9 \u8272\u5F69 \u54C1\u724C \u76AE\u80A4 palette color theme" },
  { name: "Monitor", label: "\u684C\u9762", keywords: "\u684C\u9762 \u7535\u8111 \u8BBE\u5907 \u5BB9\u5668 \u5DE5\u4F5C\u53F0 monitor desktop device" },
  { name: "Smartphone", label: "\u624B\u673A", keywords: "\u624B\u673A \u79FB\u52A8\u7AEF H5 \u5C0F\u7A0B\u5E8F App smartphone mobile app" },
  { name: "Tablet", label: "\u5E73\u677F", keywords: "\u5E73\u677F iPad \u6298\u53E0\u5C4F \u6A2A\u5C4F tablet pad" },
  { name: "Tv", label: "\u5927\u5C4F", keywords: "\u5927\u5C4F \u7535\u89C6 \u6295\u5C4F \u5C55\u793A tv screen" },
  { name: "Camera", label: "\u76F8\u673A", keywords: "\u76F8\u673A \u62CD\u7167 \u626B\u63CF \u8BC6\u522B \u89C6\u89C9 camera photo scan" },
  { name: "Video", label: "\u89C6\u9891", keywords: "\u89C6\u9891 \u76F4\u64AD \u64AD\u653E \u77ED\u89C6\u9891 \u5A92\u4F53 video live media" },
  { name: "Music", label: "\u97F3\u9891", keywords: "\u97F3\u9891 \u97F3\u4E50 \u8BED\u97F3 \u64AD\u5BA2 \u58F0\u97F3 music audio voice" },
  { name: "ImagePlus", label: "\u56FE\u7247", keywords: "\u56FE\u7247 \u76F8\u518C \u7D20\u6750 \u5C01\u9762 \u4E0A\u4F20 image photo gallery" },
  { name: "Briefcase", label: "\u4F01\u4E1A", keywords: "\u4F01\u4E1A \u5DE5\u4F5C \u529E\u516C \u5546\u5BB6 B\u7AEF \u5546\u52A1 briefcase business work" },
  { name: "CircleHelp", label: "\u5E2E\u52A9", keywords: "\u5E2E\u52A9 \u95EE\u7B54 \u5BA2\u670D FAQ \u8BF4\u660E help faq support" },
  { name: "Eye", label: "\u9884\u89C8", keywords: "\u9884\u89C8 \u67E5\u770B \u5C55\u793A \u89C6\u89C9 \u5BA1\u6838 eye preview view" },
  { name: "Download", label: "\u4E0B\u8F7D", keywords: "\u4E0B\u8F7D \u5BFC\u51FA \u83B7\u53D6 \u79BB\u7EBF download export" },
  { name: "Upload", label: "\u4E0A\u4F20", keywords: "\u4E0A\u4F20 \u5BFC\u5165 \u63D0\u4EA4 \u53D1\u5E03 upload import" },
  { name: "Wifi", label: "\u7F51\u7EDC", keywords: "\u7F51\u7EDC \u8FDE\u63A5 \u5728\u7EBF \u4FE1\u53F7 \u79BB\u7EBF wifi network online" },
  { name: "PictureInPicture2", label: "\u5C0F\u7A97", keywords: "\u5C0F\u7A97 \u6D6E\u7A97 \u753B\u4E2D\u753B \u56DE\u590D pip floating" }
]);
var SCENE_ICON_NAME_SET = new Set(SCENE_ICON_CATALOG.map((entry) => entry.name));

// ../schema/src/layout/icon-names.mjs
var iconNames = Object.freeze([
  "Activity",
  "AlignCenter",
  "AlignCenterHorizontal",
  "AlignCenterVertical",
  "AlignEndHorizontal",
  "AlignEndVertical",
  "AlignHorizontalSpaceBetween",
  "AlignJustify",
  "AlignLeft",
  "AlignRight",
  "AlignStartHorizontal",
  "AlignStartVertical",
  "AlignVerticalSpaceBetween",
  "ArrowDown",
  "ArrowDownUp",
  "ArrowLeft",
  "ArrowLeftRight",
  "ArrowRight",
  "ArrowUp",
  "BarChart3",
  "Bell",
  "BetweenHorizontalStart",
  "Bold",
  "Bookmark",
  "BookOpen",
  "Briefcase",
  "Calendar",
  "Camera",
  "Check",
  "ChevronDown",
  "ChevronRight",
  "ChevronsLeft",
  "ChevronsRight",
  "CircleHelp",
  "ClipboardCheck",
  "Clock",
  "Cloud",
  "Code",
  "Compass",
  "Component",
  "Cpu",
  "CreditCard",
  "Copy",
  "Crosshair",
  "Database",
  "Download",
  "Ellipsis",
  "Eraser",
  "ExternalLink",
  "Eye",
  "EyeOff",
  "FileText",
  "Film",
  "Flag",
  "Focus",
  "Folder",
  "FolderOpen",
  "Gift",
  "Globe",
  "Hand",
  "Heart",
  "Home",
  "ImagePlus",
  "Info",
  "Layers",
  "LayoutGrid",
  "Link",
  "Link2",
  "List",
  "ListTodo",
  "LockKeyhole",
  "Mail",
  "MapPin",
  "Maximize2",
  "Menu",
  "MessageSquare",
  "MessageSquarePlus",
  "MessagesSquare",
  "Minimize2",
  "Minus",
  "Monitor",
  "MonitorSmartphone",
  "Moon",
  "MousePointer2",
  "Music",
  "Navigation",
  "Package",
  "PaintbrushVertical",
  "PaintBucket",
  "Palette",
  "PanelLeft",
  "PanelLeftClose",
  "PanelLeftOpen",
  "PanelRight",
  "Paperclip",
  "Phone",
  "PictureInPicture2",
  "Pencil",
  "Pin",
  "PinOff",
  "Plug",
  "Plus",
  "RectangleHorizontal",
  "RectangleVertical",
  "Redo2",
  "RefreshCw",
  "Rocket",
  "RotateCcw",
  "Scan",
  "Search",
  "SendHorizontal",
  "SeparatorHorizontal",
  "SeparatorVertical",
  "Settings",
  "Share",
  "Shield",
  "ShoppingBag",
  "ShoppingCart",
  "SlidersHorizontal",
  "Smartphone",
  "Sparkles",
  "Square",
  "SquareDashed",
  "SquareSquare",
  "Star",
  "Store",
  "Sun",
  "Tablet",
  "Tags",
  "Terminal",
  "Ticket",
  "Trash2",
  "Tv",
  "Type",
  "Undo2",
  "Upload",
  "User",
  "Users",
  "Video",
  "Wallet",
  "Wifi",
  "Workflow",
  "X",
  "Zap"
]);
var iconNameSet = new Set(iconNames);

// ../server/src/surface-capture-parsers.mjs
var PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
var MINIAPP_TAB_ICONS = [
  [/首页|home|主页|推荐/i, "Home"],
  [/分类|category|发现|grid|全部/i, "LayoutGrid"],
  [/搜索|search|找/i, "Search"],
  [/购物车|购物袋|cart|bag/i, "ShoppingCart"],
  [/订单|order|清单/i, "ListTodo"],
  [/消息|通知|message|chat/i, "MessageSquare"],
  [/我的|个人|user|me|profile/i, "User"],
  [/设置|setting/i, "Settings"],
  [/收藏|喜欢|heart/i, "Heart"],
  [/门店|店铺|store|shop/i, "Store"]
];
function guessTabIcon(text = "") {
  for (const [pattern, icon] of MINIAPP_TAB_ICONS) {
    if (pattern.test(text)) return icon;
  }
  return "LayoutGrid";
}
function normalizeEntryPage(raw = "") {
  return String(raw).trim().replace(/^\/+/, "").replace(/\.(?:wxml|json|js|ts|axml|swan|ttml)$/i, "");
}
function parseMiniappProjectConfigs({ projectConfig = null, appConfig = null, pageConfig = null, entryPath = "" } = {}) {
  const pages = [];
  for (const p of Array.isArray(appConfig?.pages) ? appConfig.pages : []) {
    if (typeof p === "string" && p.trim()) pages.push(normalizeEntryPage(p));
  }
  for (const sub of [...appConfig?.subPackages ?? [], ...appConfig?.subpackages ?? []]) {
    const root = typeof sub?.root === "string" ? sub.root.replace(/^\/+|\/+$/g, "") : "";
    for (const p of Array.isArray(sub?.pages) ? sub.pages : []) {
      if (typeof p === "string" && p.trim()) pages.push(normalizeEntryPage(root ? `${root}/${p}` : p));
    }
  }
  const uniquePages = [...new Set(pages)];
  const resolvedEntry = normalizeEntryPage(entryPath) || uniquePages[0] || "pages/index/index";
  const appWindow = appConfig?.window && typeof appConfig.window === "object" ? appConfig.window : {};
  const win = { ...appWindow, ...pageConfig && typeof pageConfig === "object" ? pageConfig : {} };
  const navigationStyle = win.navigationStyle === "custom" ? "custom" : "default";
  const titleText = typeof win.navigationBarTitleText === "string" && win.navigationBarTitleText.trim() ? win.navigationBarTitleText.trim() : null;
  const statusBarColor = typeof win.navigationBarBackgroundColor === "string" && /^#[0-9a-f]{3,6}$/i.test(win.navigationBarBackgroundColor) ? win.navigationBarBackgroundColor : null;
  let tabBar = null;
  const rawTabs = Array.isArray(appConfig?.tabBar?.list) ? appConfig.tabBar.list : [];
  if (rawTabs.length >= 2 && rawTabs.length <= 5) {
    const items = rawTabs.map(
      /** @param {any} item @param {number} idx */
      (item, idx) => {
        const pagePath = normalizeEntryPage(item?.pagePath ?? "");
        const label = String(item?.text ?? `Tab ${idx + 1}`).trim() || `Tab ${idx + 1}`;
        return {
          id: `tab-${idx + 1}`,
          label,
          icon: guessTabIcon(label),
          ...pagePath ? { path: "/" + pagePath } : {}
        };
      }
    );
    const activeItem = items.find(
      /** @param {any} item */
      (item) => item.path === "/" + resolvedEntry
    );
    tabBar = { items, ...activeItem ? { active: activeItem.id } : {} };
  }
  return {
    appId: typeof projectConfig?.appid === "string" && projectConfig.appid.trim() ? projectConfig.appid.trim() : null,
    miniprogramRoot: typeof projectConfig?.miniprogramRoot === "string" && projectConfig.miniprogramRoot.trim() ? projectConfig.miniprogramRoot.trim().replace(/^\/+|\/+$/g, "") : null,
    pages: uniquePages,
    entryPath: resolvedEntry,
    title: titleText,
    statusBarColor,
    pageStack: {
      mode: "stack",
      maxDepth: 10,
      ...uniquePages.length ? { pages: uniquePages.slice(0, 32) } : {},
      navigationStyle,
      ...titleText ? { navigationBarTitleText: titleText } : {}
    },
    ...tabBar ? { tabBar } : {}
  };
}

// ../server/src/surface-capture.mjs
var execFileAsync4 = promisify4(execFile4);
var DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
var MAX_SNAPSHOT_BYTES = 20 * 1024 * 1024;
var EXEC_TIMEOUT_MS = 15e3;
function defaultToolSearchDirs() {
  const home = os3.homedir();
  const androidRoots = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path6.join(home, "Library", "Android", "sdk"),
    path6.join(home, "Android", "Sdk")
  ].filter(
    /** @param {string | undefined} v @returns {v is string} */
    (v) => Boolean(v)
  );
  const dirs = [
    path6.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin"
  ];
  for (const sdkRoot of androidRoots) {
    dirs.push(
      path6.join(sdkRoot, "platform-tools"),
      path6.join(sdkRoot, "emulator"),
      path6.join(sdkRoot, "cmdline-tools", "latest", "bin")
    );
  }
  dirs.push(
    path6.join(home, "Library", "OpenHarmony", "Sdk", "toolchains"),
    "/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains",
    "/Applications/DevEco-Studio.app/Contents/tools/hvigor/bin",
    "/Applications/wechatwebdevtools.app/Contents/MacOS"
  );
  return [...new Set(dirs)];
}
function buildToolExecEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  const existing = typeof env.PATH === "string" && env.PATH ? env.PATH.split(path6.delimiter).filter(Boolean) : [];
  const merged = [...existing];
  for (const dir of defaultToolSearchDirs()) {
    if (!merged.includes(dir)) merged.push(dir);
  }
  env.PATH = merged.join(path6.delimiter);
  return env;
}
function defaultExecFile(cmd, args, options = {}) {
  return execFileAsync4(cmd, args, {
    timeout: EXEC_TIMEOUT_MS,
    maxBuffer: MAX_SNAPSHOT_BYTES + 1024 * 1024,
    windowsHide: true,
    ...options,
    env: buildToolExecEnv(options.env ?? process.env)
  });
}
async function runCmd(execFileImpl, cmd, args, options = {}) {
  const fn = execFileImpl ?? defaultExecFile;
  return fn(cmd, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: MAX_SNAPSHOT_BYTES + 1024 * 1024, ...options });
}
var FS_MISSING_CODES2 = ["ENOENT", "ENOTDIR"];
var EXPECTED_PROBE_MSG_RE = /\b(?:ENOENT|not\s+(?:found|installed)|No such file|command not found|unable to find utility)\b/i;
function logUnexpected3(label, error) {
  console.error(`[miyoo-surface-capture] ${label}: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
}
function reportUnexpected(label, error) {
  if (isExpectedErrorCode(error, FS_MISSING_CODES2)) return;
  const msg = formatErrorMessage(error);
  if (typeof /** @type {any} */
  error?.code === "number" || EXPECTED_PROBE_MSG_RE.test(msg)) return;
  console.error(`[miyoo-surface-capture] ${label}: ${redactHeadersAndSecrets(msg)}`);
}
function probeQuietly(promise, label) {
  return promise.catch((error) => reportUnexpected(label, error));
}
async function readJsonOptional(filePath) {
  return ignoreExpectedError(async () => {
    const raw = await readFile5(filePath, "utf8");
    return JSON.parse(raw);
  }, ["ENOENT"], null);
}
function parseIosSimctlDevices(stdout) {
  try {
    const parsed = JSON.parse(String(stdout ?? "{}"));
    const result = [];
    for (const [runtime, list] of Object.entries(parsed?.devices ?? {})) {
      for (const dev of Array.isArray(list) ? list : []) {
        if (dev?.state === "Booted" && dev.udid) {
          result.push({ id: dev.udid, name: dev.name || dev.udid, runtime, platform: "ios" });
        }
      }
    }
    return result;
  } catch (error) {
    logUnexpected3("\u89E3\u6790 simctl \u8BBE\u5907\u5217\u8868\u5931\u8D25", error);
    return [];
  }
}
function parseAdbDevices(stdout) {
  const lines = String(stdout ?? "").split(/\r?\n/).slice(1);
  const out = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2 || parts[1] !== "device") continue;
    const model = parts.find((p) => p.startsWith("model:"))?.slice(6)?.replaceAll("_", " ") || parts[0];
    out.push({ id: parts[0], name: model, platform: "android" });
  }
  return out;
}
function parseHdcTargets(stdout) {
  return String(stdout ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && l !== "[Empty]" && DEVICE_ID_RE.test(l)).map((id) => ({ id, name: id, platform: "harmony" }));
}
async function resolveMiniappRoot(baseDir, miniappDir) {
  const baseReal = await realpath3(baseDir);
  if (!miniappDir) return { rootDir: baseReal, relDir: "" };
  if (path6.isAbsolute(miniappDir)) throw new Error("miniappDir \u5FC5\u987B\u662F\u9879\u76EE\u5185\u76F8\u5BF9\u8DEF\u5F84");
  const candidate = path6.resolve(baseReal, miniappDir);
  if (candidate !== baseReal && !within(baseReal, candidate)) {
    throw new Error("miniappDir \u4E0D\u5F97\u8D8A\u51FA\u9879\u76EE\u76EE\u5F55");
  }
  const candReal = await realpath3(candidate);
  if (candReal !== baseReal && !within(baseReal, candReal)) {
    throw new Error("miniappDir \u4E0D\u5F97\u8D8A\u51FA\u9879\u76EE\u76EE\u5F55");
  }
  return { rootDir: candReal, relDir: path6.relative(baseReal, candReal).replaceAll("\\", "/") };
}
async function probeSurfaceEnvironment({ projectDir, codeRoot, miniappDir, execFileImpl } = {}) {
  const ios = [];
  const android = [];
  const harmony = [];
  let hasIdb = false;
  await Promise.all([
    probeQuietly(runCmd(execFileImpl, "xcrun", ["simctl", "list", "devices", "booted", "-j"]).then(
      /** @param {any} r */
      ({ stdout }) => ios.push(...parseIosSimctlDevices(stdout))
    ), "\u63A2\u6D4B\u5DF2\u542F\u52A8 iOS \u6A21\u62DF\u5668\u5931\u8D25"),
    probeQuietly(runCmd(execFileImpl, "adb", ["devices", "-l"]).then(
      /** @param {any} r */
      ({ stdout }) => android.push(...parseAdbDevices(stdout))
    ), "\u63A2\u6D4B Android \u8BBE\u5907\u5931\u8D25"),
    probeQuietly(runCmd(execFileImpl, "hdc", ["list", "targets"]).then(
      /** @param {any} r */
      ({ stdout }) => harmony.push(...parseHdcTargets(stdout))
    ), "\u63A2\u6D4B HarmonyOS \u8BBE\u5907\u5931\u8D25"),
    probeQuietly(runCmd(execFileImpl, "idb", ["--help"]).then(() => {
      hasIdb = true;
    }), "\u63A2\u6D4B idb \u5931\u8D25")
  ]);
  let miniapp = null;
  const searchBase = codeRoot || projectDir;
  if (searchBase) {
    try {
      const { rootDir, relDir } = await resolveMiniappRoot(searchBase, miniappDir);
      const projectConfig = await readJsonOptional(path6.join(rootDir, "project.config.json"));
      const appRoot = projectConfig?.miniprogramRoot ? path6.resolve(rootDir, String(projectConfig.miniprogramRoot).replace(/^\/+/, "")) : rootDir;
      const safeAppRoot = appRoot === rootDir || within(rootDir, appRoot) ? appRoot : rootDir;
      const appConfig = await readJsonOptional(path6.join(safeAppRoot, "app.json"));
      if (projectConfig || appConfig) {
        const parsed = parseMiniappProjectConfigs({ projectConfig, appConfig });
        miniapp = {
          detected: true,
          dir: relDir || ".",
          appId: parsed.appId,
          pages: parsed.pages.slice(0, 50),
          pageCount: parsed.pages.length
        };
      }
    } catch (error) {
      reportUnexpected("\u63A2\u6D4B\u5C0F\u7A0B\u5E8F\u914D\u7F6E\u5931\u8D25", error);
      miniapp = { detected: false };
    }
  }
  return {
    ios: { booted: ios, hasIdb },
    android: { devices: android },
    harmony: { devices: harmony },
    miniapp: miniapp ?? { detected: false }
  };
}

// ../server/src/surface-doctor-plans.mjs
import { execFile as execFile5 } from "node:child_process";
import { createHash as createHash2 } from "node:crypto";
import { promisify as promisify5 } from "node:util";
var execFileAsync5 = promisify5(execFile5);
var PROBE_TIMEOUT_MS2 = 8e3;
var ALLOWED_TOOL_IDS = /* @__PURE__ */ new Set(["ios_idb", "android_platform_tools", "cocoapods"]);
var AVD_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;
var DEVICE_ID_RE2 = /^[A-Za-z0-9._:-]{1,128}$/;
var ANDROID_EMULATOR_RE = /^emulator-\d+$/;
var RED_LINE_POLICY = Object.freeze({
  neverModifyBusinessCodeSilently: true,
  neverFabricateCredentialsOrBypassAuth: true,
  neverWriteProjectOutsideCanvasDir: true,
  singleSurfaceSerialExecution: true,
  requireExplicitUserConsentForToolsAndProjectEdits: true,
  rules: Object.freeze([
    "\u7EDD\u4E0D\u9759\u9ED8\u4FEE\u6539\u4E1A\u52A1\u9879\u76EE\u4EE3\u7801\u6216\u5DE5\u7A0B\u914D\u7F6E\uFF1B\u4EFB\u4F55\u8C03\u8BD5/\u6A21\u62DF\u9002\u914D\u987B\u5148\u5217\u6E05\u6539\u52A8\u6587\u4EF6\u3001\u884C\u6570\u3001\u5F71\u54CD\u4E0E\u8FD8\u539F\u65B9\u5F0F\u5E76\u53D6\u5F97\u7528\u6237\u660E\u786E\u540C\u610F\u3002",
    "\u7EDD\u4E0D\u4F2A\u9020\u767B\u5F55\u6001\u3001\u8D26\u53F7\u3001\u4EE4\u724C\u3001\u7B7E\u540D\u6216\u79C1\u6709\u6388\u6743\u6587\u4EF6\uFF0C\u4E5F\u7EDD\u4E0D\u5220\u9664\u9274\u6743\u903B\u8F91\u7ED5\u8FC7\u767B\u5F55\u3002",
    "\u753B\u5E03\u6570\u636E\u4E0E\u622A\u56FE\u4EC5\u5199\u5165\u9879\u76EE canvas/ \u76EE\u5F55\uFF1B\u4E34\u65F6\u516C\u5171\u955C\u50CF\u914D\u7F6E\u4EC5\u5141\u8BB8\u653E\u7CFB\u7EDF\u4E34\u65F6\u76EE\u5F55\u5E76\u5728\u5B8C\u6210\u540E\u7ACB\u5373\u6E05\u7406\u3002",
    "\u591A\u7AEF\u4E00\u6B21\u53EA\u6FC0\u6D3B\u4E00\u53F0\u5171\u4EAB\u6A21\u62DF\u5668\uFF0C\u4EA4\u4E92\u4E2D\u70B9\u51FB\u54EA\u5757\u753B\u677F\u5C31\u63A5\u7BA1\u54EA\u5757\uFF0C\u7A7A\u95F2\u540E\u81EA\u52A8\u4F11\u7720\u91CA\u653E\u5185\u5B58\u4E0E CPU\u3002",
    "\u672C\u673A\u5DE5\u5177\u8865\u88C5\u5FC5\u987B\u5148\u8FD4\u56DE\u8BA1\u5212\u6458\u8981\u4E0E planHash \u7ECF\u7528\u6237\u786E\u8BA4\uFF0C\u518D\u4EE5 confirm: true + \u5339\u914D planHash \u653E\u884C\uFF1B\u4E25\u7981\u6267\u884C\u672A\u767B\u8BB0\u7684\u4EFB\u610F\u547D\u4EE4\u3002"
  ])
});
var STATUS_BADGES = Object.freeze({
  ready: "\u5DF2\u5C31\u7EEA",
  auto_fixable: "\u53EF\u81EA\u52A8\u62C9\u8D77",
  needs_consent: "\u9700\u786E\u8BA4\u8865\u88C5",
  manual_required: "\u9700\u4EBA\u5DE5\u534F\u52A9",
  unsupported_os: "\u7CFB\u7EDF\u4E0D\u652F\u6301"
});
function parseSimctlAvailable(stdout) {
  try {
    const parsed = JSON.parse(String(stdout ?? "{}"));
    const booted = [];
    const available = [];
    for (const [runtime, list] of Object.entries(parsed?.devices ?? {})) {
      if (!Array.isArray(list)) continue;
      for (const dev of list) {
        if (!dev?.udid || dev.isAvailable === false) continue;
        const item = {
          id: dev.udid,
          name: dev.name || dev.udid,
          runtime,
          state: dev.state || "Shutdown",
          platform: "ios",
          ...typeof dev.dataPath === "string" && dev.dataPath ? { dataPath: dev.dataPath } : {},
          ...typeof dev.lastUsedAt === "string" && dev.lastUsedAt ? { lastUsedAt: dev.lastUsedAt } : {}
        };
        if (dev.state === "Booted") booted.push(item);
        else available.push(item);
      }
    }
    return { booted, available };
  } catch {
    return { booted: [], available: [] };
  }
}
function toPublicDeviceInfo(dev) {
  if (!dev || typeof dev !== "object") return dev;
  const out = {
    id: dev.id,
    name: dev.name || dev.id,
    platform: dev.platform,
    state: dev.state || "Unknown"
  };
  if (dev.runtime) out.runtime = dev.runtime;
  if (dev.platform === "android" && typeof dev.id === "string") {
    out.isPhysical = dev.state !== "Shutdown" && !ANDROID_EMULATOR_RE.test(dev.id);
  }
  return out;
}
function sortIosCandidates(devices = []) {
  return [...devices].sort((a, b) => {
    const aPhone = /iphone/i.test(String(a?.name ?? "")) ? 1 : 0;
    const bPhone = /iphone/i.test(String(b?.name ?? "")) ? 1 : 0;
    if (aPhone !== bPhone) return bPhone - aPhone;
    const aUsed = a?.lastUsedAt ? Date.parse(a.lastUsedAt) || 0 : 0;
    const bUsed = b?.lastUsedAt ? Date.parse(b.lastUsedAt) || 0 : 0;
    return bUsed - aUsed;
  });
}
function parseAdbDeviceStates(stdout) {
  const online = [];
  const unauthorized = [];
  const offline = [];
  const lines = String(stdout ?? "").split(/\r?\n/).slice(1);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const id = parts[0];
    const state = parts[1];
    const model = parts.find((p) => p.startsWith("model:"))?.slice(6)?.replaceAll("_", " ") || id;
    const entry = { id, name: model, state, platform: "android" };
    if (state === "device") online.push(entry);
    else if (state === "unauthorized") unauthorized.push(entry);
    else offline.push(entry);
  }
  return { online, unauthorized, offline };
}
function parseAvdList(stdout) {
  return String(stdout ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("INFO") && AVD_NAME_RE.test(l));
}
function parseHdcTargets2(stdout) {
  return String(stdout ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && l !== "[Empty]" && DEVICE_ID_RE2.test(l)).map((id) => ({ id, name: id, platform: "harmony" }));
}
function computePlanHash(payload) {
  return createHash2("sha256").update(JSON.stringify(payload)).digest("hex");
}
function buildToolInstallPlan(toolId, installers, platform = process.platform) {
  if (!ALLOWED_TOOL_IDS.has(toolId)) return null;
  if (toolId === "ios_idb") {
    if (platform !== "darwin") return null;
    if (installers.pipx) {
      return {
        toolId,
        title: "\u8865\u88C5 iOS \u63A7\u4EF6\u6811\u91C7\u96C6\u5DE5\u5177\uFF08idb\uFF09",
        what: "\u901A\u8FC7 pipx \u5B89\u88C5 fb-idb",
        why: "\u7528\u4E8E\u6293\u53D6 iOS \u6A21\u62DF\u5668\u753B\u9762\u4E0A\u5404\u6309\u94AE\u3001\u8F93\u5165\u6846\u4E0E\u6587\u672C\u7684\u7CBE\u786E pt \u5750\u6807\u6811\uFF1B\u672A\u5B89\u88C5\u65F6\u4ECD\u53EF\u6293\u622A\u56FE\uFF0C\u4F46\u65E0\u6CD5\u60AC\u505C\u62FE\u53D6\u63A7\u4EF6\u3002",
        diskEstimate: "\u7EA6 30 MB",
        steps: [["pipx", ["install", "fb-idb"]]]
      };
    }
    if (installers.pip) {
      return {
        toolId,
        title: "\u8865\u88C5 iOS \u63A7\u4EF6\u6811\u91C7\u96C6\u5DE5\u5177\uFF08idb\uFF09",
        what: "\u901A\u8FC7\u7528\u6237\u7EA7 pip \u5B89\u88C5 fb-idb",
        why: "\u7528\u4E8E\u6293\u53D6 iOS \u6A21\u62DF\u5668\u753B\u9762\u4E0A\u5404\u6309\u94AE\u3001\u8F93\u5165\u6846\u4E0E\u6587\u672C\u7684\u7CBE\u786E pt \u5750\u6807\u6811\uFF1B\u672A\u5B89\u88C5\u65F6\u4ECD\u53EF\u6293\u622A\u56FE\uFF0C\u4F46\u65E0\u6CD5\u60AC\u505C\u62FE\u53D6\u63A7\u4EF6\u3002",
        diskEstimate: "\u7EA6 30 MB",
        steps: [["python3", ["-m", "pip", "install", "--user", "fb-idb"]]]
      };
    }
    return null;
  }
  if (toolId === "android_platform_tools") {
    if (!installers.brew) return null;
    return {
      toolId,
      title: "\u8865\u88C5 Android \u8C03\u8BD5\u5DE5\u5177\uFF08adb\uFF09",
      what: "\u901A\u8FC7 Homebrew \u5B89\u88C5 android-platform-tools",
      why: "\u7528\u4E8E\u8FDE\u63A5 Android \u771F\u673A\u6216\u6A21\u62DF\u5668\u3001\u6293\u53D6\u9AD8\u6E05\u622A\u56FE\u4E0E dp \u63A7\u4EF6\u6811\u3002",
      diskEstimate: "\u7EA6 60 MB",
      steps: [["brew", ["install", "--cask", "android-platform-tools"]]]
    };
  }
  if (toolId === "cocoapods") {
    if (platform !== "darwin") return null;
    if (installers.brew) {
      return {
        toolId,
        title: "\u8865\u88C5 iOS \u4F9D\u8D56\u7BA1\u7406\u5DE5\u5177\uFF08CocoaPods\uFF09",
        what: "\u901A\u8FC7 Homebrew \u5B89\u88C5 cocoapods",
        why: "\u76EE\u6807 iOS \u5DE5\u7A0B\u5305\u542B Podfile\uFF0C\u9700\u8981 CocoaPods \u8FD8\u539F\u539F\u751F\u4F9D\u8D56\u540E\u624D\u80FD\u5728\u6A21\u62DF\u5668\u7F16\u8BD1\u8FD0\u884C\u3002",
        diskEstimate: "\u7EA6 80 MB",
        steps: [["brew", ["install", "cocoapods"]]]
      };
    }
    if (installers.gem) {
      return {
        toolId,
        title: "\u8865\u88C5 iOS \u4F9D\u8D56\u7BA1\u7406\u5DE5\u5177\uFF08CocoaPods\uFF09",
        what: "\u901A\u8FC7\u7528\u6237\u7EA7 gem \u5B89\u88C5 cocoapods",
        why: "\u76EE\u6807 iOS \u5DE5\u7A0B\u5305\u542B Podfile\uFF0C\u9700\u8981 CocoaPods \u8FD8\u539F\u539F\u751F\u4F9D\u8D56\u540E\u624D\u80FD\u5728\u6A21\u62DF\u5668\u7F16\u8BD1\u8FD0\u884C\u3002",
        diskEstimate: "\u7EA6 60 MB",
        steps: [["gem", ["install", "--user-install", "cocoapods"]]]
      };
    }
    return null;
  }
  return null;
}
function finalizeConsentPlan(rawPlan) {
  const commands = rawPlan.steps.map(
    /** @param {[string, string[]]} pair */
    ([cmd, args]) => [cmd, ...args].join(" ")
  );
  const planHash = computePlanHash({ toolId: rawPlan.toolId, steps: rawPlan.steps });
  return {
    toolId: rawPlan.toolId,
    title: rawPlan.title,
    what: rawPlan.what,
    why: rawPlan.why,
    diskEstimate: rawPlan.diskEstimate,
    commands,
    planHash
  };
}
function makeGuide(id, surface, title, why, steps, resumeHint = "\u5B8C\u6210\u540E\u544A\u8BC9\u6211\u201C\u7EE7\u7EED\u201D\uFF0C\u6211\u5C06\u91CD\u65B0\u4F53\u68C0\u5E76\u7EE7\u7EED\u4E0A\u5899\u3002") {
  return { id, surface, title, why, steps, resumeHint };
}
function resolveSurfaceStatus(key, checks, relevanceSet) {
  const relevant = relevanceSet.size === 0 || relevanceSet.has(key);
  let status = "ready";
  let summary = "\u5DF2\u5C31\u7EEA\uFF0C\u53EF\u76F4\u63A5\u91C7\u96C6\u4E0A\u5899";
  if (checks.unsupportedOs) {
    status = "unsupported_os";
    summary = "\u5F53\u524D\u64CD\u4F5C\u7CFB\u7EDF\u4E0D\u652F\u6301\u672C\u5730\u7F16\u8BD1/\u542F\u52A8\u8BE5\u7AEF\u6A21\u62DF\u5668";
  } else if (checks.manualRequired) {
    status = "manual_required";
    summary = checks.manualSummary;
  } else if (checks.needsConsent) {
    status = "needs_consent";
    summary = checks.consentSummary;
  } else if (checks.autoFixable) {
    status = "auto_fixable";
    summary = checks.autoSummary;
  } else if (checks.readySummary) {
    summary = checks.readySummary;
  }
  return {
    relevant,
    status,
    badge: STATUS_BADGES[status],
    summary,
    ...checks.bootedDevices ? { bootedDevices: checks.bootedDevices } : {},
    ...checks.availableSimulators ? { availableSimulators: checks.availableSimulators } : {}
  };
}
function defaultExecFile2(cmd, args, options = {}) {
  return execFileAsync5(cmd, args, {
    timeout: PROBE_TIMEOUT_MS2,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    ...options,
    env: buildToolExecEnv(options.env ?? process.env)
  });
}
function runProbe(execFileImpl, cmd, args, timeout = PROBE_TIMEOUT_MS2) {
  const fn = execFileImpl ?? defaultExecFile2;
  return fn(cmd, args, { timeout, maxBuffer: 4 * 1024 * 1024 });
}

// ../server/src/surface-doctor.mjs
var FS_OPTIONAL_CODES = ["ENOENT", "ENOTDIR"];
var EXPECTED_PROBE_MSG_RE2 = /\b(?:ENOENT|not\s+(?:found|installed)|No such file|command not found|unable to find utility)\b/i;
function reportUnexpected2(label, error) {
  if (isExpectedErrorCode(error, FS_OPTIONAL_CODES)) return;
  const msg = formatErrorMessage(error);
  if (typeof /** @type {any} */
  error?.code === "number" || EXPECTED_PROBE_MSG_RE2.test(msg)) return;
  console.error(`[miyoo-surface-doctor] ${label}: ${redactHeadersAndSecrets(msg)}`);
}
function probeQuietly2(promise, label) {
  return promise.catch((error) => reportUnexpected2(label, error));
}
async function pathReadable(target) {
  try {
    return await ignoreExpectedError(() => access(target).then(() => true), FS_OPTIONAL_CODES, false);
  } catch (error) {
    reportUnexpected2("\u68C0\u67E5\u8DEF\u5F84\u53EF\u8BFB\u6027\u5931\u8D25", error);
    return false;
  }
}
async function hasProjectFileShallow(projectDir, fileName) {
  if (!projectDir) return false;
  if (await pathReadable(path7.join(projectDir, fileName))) return true;
  let entries = [];
  try {
    entries = await ignoreExpectedError(() => readdir(projectDir, { withFileTypes: true }), FS_OPTIONAL_CODES, []);
  } catch (error) {
    reportUnexpected2("\u626B\u63CF\u9879\u76EE\u76EE\u5F55\u5931\u8D25", error);
    return false;
  }
  for (const item of entries) {
    if (!item.isDirectory() || item.isSymbolicLink() || item.name.startsWith(".") || item.name === "node_modules") continue;
    if (await pathReadable(path7.join(projectDir, item.name, fileName))) return true;
  }
  return false;
}
async function detectInstallers(execFileImpl) {
  const result = { pipx: false, pip: false, brew: false, gem: false };
  await Promise.all([
    probeQuietly2(runProbe(execFileImpl, "pipx", ["--version"]).then(() => {
      result.pipx = true;
    }), "\u63A2\u6D4B pipx \u5931\u8D25"),
    probeQuietly2(runProbe(execFileImpl, "python3", ["-m", "pip", "--version"]).then(() => {
      result.pip = true;
    }), "\u63A2\u6D4B pip \u5931\u8D25"),
    probeQuietly2(runProbe(execFileImpl, "brew", ["--version"]).then(() => {
      result.brew = true;
    }), "\u63A2\u6D4B brew \u5931\u8D25"),
    probeQuietly2(runProbe(execFileImpl, "gem", ["--version"]).then(() => {
      result.gem = true;
    }), "\u63A2\u6D4B gem \u5931\u8D25")
  ]);
  return result;
}
async function diagnoseSurfaceEnvironment({
  projectDir = null,
  detectedSurfaces = [],
  miniappDir,
  execFileImpl,
  platform = process.platform
} = {}) {
  const relevanceSet = new Set(Array.isArray(detectedSurfaces) ? detectedSurfaces : []);
  const isDarwin = platform === "darwin";
  let hasPkgJson = false;
  let hasNodeModules = false;
  let hasPodfile = false;
  if (projectDir) {
    [hasPkgJson, hasNodeModules, hasPodfile] = await Promise.all([
      pathReadable(path7.join(projectDir, "package.json")),
      pathReadable(path7.join(projectDir, "node_modules")),
      hasProjectFileShallow(projectDir, "Podfile")
    ]);
  }
  let xcodePath = "";
  let iosDevices = { booted: [], available: [] };
  let hasIdb = false;
  let hasPod = false;
  let adbAvailable = false;
  let androidStates = { online: [], unauthorized: [], offline: [] };
  let androidAvds = [];
  let hasJava = false;
  let hdcAvailable = false;
  let harmonyTargets = [];
  let hasHvigor = false;
  let miniappProbe = { detected: false };
  const wechatCliPath = "/Applications/wechatwebdevtools.app/Contents/MacOS/cli";
  const hasWechatCli = isDarwin && existsSync(wechatCliPath);
  const tasks = [
    probeQuietly2(runProbe(execFileImpl, "adb", ["devices", "-l"]).then(
      /** @param {any} r */
      ({ stdout }) => {
        adbAvailable = true;
        androidStates = parseAdbDeviceStates(stdout);
      }
    ), "\u63A2\u6D4B adb \u8BBE\u5907\u5931\u8D25"),
    probeQuietly2(runProbe(execFileImpl, "emulator", ["-list-avds"]).then(
      /** @param {any} r */
      ({ stdout }) => {
        androidAvds = parseAvdList(stdout);
      }
    ), "\u8BFB\u53D6 AVD \u5217\u8868\u5931\u8D25"),
    probeQuietly2(runProbe(execFileImpl, "java", ["-version"]).then(() => {
      hasJava = true;
    }), "\u63A2\u6D4B java \u5931\u8D25"),
    probeQuietly2(runProbe(execFileImpl, "hdc", ["list", "targets"]).then(
      /** @param {any} r */
      ({ stdout }) => {
        hdcAvailable = true;
        harmonyTargets = parseHdcTargets2(stdout);
      }
    ), "\u63A2\u6D4B hdc \u76EE\u6807\u5931\u8D25"),
    probeQuietly2(runProbe(execFileImpl, "hvigorw", ["--version"]).then(() => {
      hasHvigor = true;
    }), "\u63A2\u6D4B hvigorw \u5931\u8D25"),
    probeQuietly2(probeSurfaceEnvironment({ projectDir: projectDir || void 0, miniappDir, execFileImpl }).then((res) => {
      if (res?.miniapp) miniappProbe = res.miniapp;
    }), "\u63A2\u6D4B\u5C0F\u7A0B\u5E8F\u73AF\u5883\u5931\u8D25")
  ];
  if (isDarwin) {
    tasks.push(
      probeQuietly2(runProbe(execFileImpl, "xcode-select", ["-p"]).then(
        /** @param {any} r */
        ({ stdout }) => {
          xcodePath = String(stdout ?? "").trim();
        }
      ), "\u63A2\u6D4B Xcode \u8DEF\u5F84\u5931\u8D25"),
      probeQuietly2(runProbe(execFileImpl, "xcrun", ["simctl", "list", "devices", "available", "-j"]).then(
        /** @param {any} r */
        ({ stdout }) => {
          iosDevices = parseSimctlAvailable(stdout);
        }
      ), "\u63A2\u6D4B iOS \u6A21\u62DF\u5668\u5217\u8868\u5931\u8D25"),
      probeQuietly2(runProbe(execFileImpl, "idb", ["--help"]).then(() => {
        hasIdb = true;
      }), "\u63A2\u6D4B idb \u5931\u8D25"),
      probeQuietly2(runProbe(execFileImpl, "pod", ["--version"]).then(() => {
        hasPod = true;
      }), "\u63A2\u6D4B CocoaPods \u5931\u8D25")
    );
  }
  const [installers] = await Promise.all([detectInstallers(execFileImpl), ...tasks]);
  const autoActions = [];
  const consentActions = [];
  const manualGuides = [];
  const webMissingDeps = hasPkgJson && !hasNodeModules;
  const webStatus = resolveSurfaceStatus("web", {
    manualRequired: false,
    needsConsent: webMissingDeps,
    consentSummary: "\u68C0\u6D4B\u5230 Web \u5DE5\u7A0B\u5C1A\u672A\u5B89\u88C5\u4F9D\u8D56\uFF08node_modules\uFF09\uFF0C\u9700\u5148\u5F81\u5F97\u540C\u610F\u540E\u5B89\u88C5\u5E76\u542F\u52A8\u5F00\u53D1\u670D",
    readySummary: "\u672C\u5730\u6D4F\u89C8\u5668\u4E0E\u4EE3\u7406\u94FE\u8DEF\u5C31\u7EEA"
  }, relevanceSet);
  if (webMissingDeps) {
    manualGuides.push(makeGuide(
      "web-deps-consent",
      "web",
      "Web \u9879\u76EE\u7F3A\u5C11\u4F9D\u8D56\u76EE\u5F55",
      "\u4E3A\u907F\u514D\u9759\u9ED8\u6539\u52A8\u4E1A\u52A1\u4F9D\u8D56\u73AF\u5883\uFF0C\u8BF7\u5148\u786E\u8BA4\u662F\u5426\u5141\u8BB8\u5B89\u88C5\u4F9D\u8D56\u5E76\u542F\u52A8\u672C\u5730\u5F00\u53D1\u670D\u52A1\u3002",
      ["\u544A\u77E5 AI \u4F7F\u7528\u54EA\u4E2A\u5305\u7BA1\u7406\u5668\uFF08npm / pnpm / yarn\uFF09\u5B89\u88C5\u4F9D\u8D56", "\u6216\u624B\u52A8\u5728\u9879\u76EE\u6839\u76EE\u5F55\u5B8C\u6210\u5B89\u88C5\u5E76\u542F\u52A8\u5F00\u53D1\u670D\u540E\u544A\u77E5\u7AEF\u53E3"]
    ));
  }
  const miniappLiveReady = hasWechatCli || Boolean(miniappProbe.detected && hasNodeModules);
  const miniappStatus = resolveSurfaceStatus("miniapp", {
    manualRequired: Boolean(miniappProbe.detected && !hasWechatCli && !hasNodeModules),
    manualSummary: "\u5DF2\u8BC6\u522B\u5C0F\u7A0B\u5E8F\u5DE5\u7A0B\uFF0C\u4F46\u672C\u673A\u672A\u68C0\u6D4B\u5230\u5FAE\u4FE1\u5F00\u53D1\u8005\u5DE5\u5177 CLI\uFF0C\u4E5F\u672A\u5C31\u7EEA\u672C\u5730\u9884\u89C8\u670D\u52A1",
    readySummary: miniappProbe.detected ? hasWechatCli ? "\u5DF2\u8BC6\u522B\u5C0F\u7A0B\u5E8F\u5DE5\u7A0B\u5E76\u68C0\u6D4B\u5230\u5FAE\u4FE1\u5F00\u53D1\u8005\u5DE5\u5177 CLI" : "\u5DF2\u8BC6\u522B\u5C0F\u7A0B\u5E8F\u5DE5\u7A0B\uFF0C\u53EF\u76F4\u63A5\u63A5\u5165\u672C\u5730\u9884\u89C8\u670D\u6216\u505A WXML \u5730\u6807\u4E0E\u80F6\u56CA\u4F53\u68C0" : hasWechatCli ? "\u5DF2\u68C0\u6D4B\u5230\u5FAE\u4FE1\u5F00\u53D1\u8005\u5DE5\u5177 CLI" : "\u53EF\u901A\u8FC7\u672C\u5730\u9884\u89C8\u670D\u6216 WXML \u914D\u7F6E\u63A5\u5165\u5C0F\u7A0B\u5E8F\u753B\u677F",
    bootedDevices: miniappLiveReady ? [{ id: "miniapp-local", name: "\u5C0F\u7A0B\u5E8F\u672C\u5730\u9884\u89C8" }] : []
  }, relevanceSet);
  if (relevanceSet.has("miniapp") || miniappProbe.detected && !hasWechatCli) {
    manualGuides.push(makeGuide(
      "miniapp-devtools-setup",
      "miniapp",
      "\u5C0F\u7A0B\u5E8F\u5F00\u53D1\u8005\u5DE5\u5177\u670D\u52A1\u7AEF\u53E3\u4E0E\u767B\u5F55\u6388\u6743",
      "\u5FAE\u4FE1\u5F00\u53D1\u8005\u5DE5\u5177\u9700\u8981\u7528\u6237\u4EB2\u81EA\u626B\u7801\u767B\u5F55\u5E76\u5F00\u542F\u672C\u5730\u670D\u52A1\u7AEF\u53E3\uFF0C\u63D2\u4EF6\u7EDD\u4E0D\u4F1A\u4EE3\u4E3A\u767B\u5F55\u6216\u7ED5\u8FC7\u6821\u9A8C\u3002",
      [
        "\u6253\u5F00\u5FAE\u4FE1\u5F00\u53D1\u8005\u5DE5\u5177\u5E76\u7528\u4F60\u7684\u8D26\u53F7\u626B\u7801\u767B\u5F55",
        "\u8FDB\u5165\u300C\u8BBE\u7F6E \u2192 \u5B89\u5168\u8BBE\u7F6E\u300D\uFF0C\u5F00\u542F\u300C\u670D\u52A1\u7AEF\u53E3\u300D\u5F00\u5173",
        "\u82E5\u4EC5\u9700\u770B\u754C\u9762\u4E0E\u80F6\u56CA\u7981\u533A\uFF0C\u4E5F\u53EF\u76F4\u63A5\u542F\u52A8\u5C0F\u7A0B\u5E8F\u672C\u5730\u7F51\u9875\u9884\u89C8\u670D\u540E\u544A\u77E5\u5730\u5740"
      ]
    ));
  }
  const hasFullXcode = isDarwin && Boolean(xcodePath) && !xcodePath.includes("CommandLineTools");
  const iosHasRuntime = iosDevices.booted.length > 0 || iosDevices.available.length > 0;
  let iosChecks;
  if (!isDarwin) {
    iosChecks = { unsupportedOs: true };
  } else if (!hasFullXcode) {
    iosChecks = {
      manualRequired: true,
      manualSummary: xcodePath.includes("CommandLineTools") ? "\u5F53\u524D\u4EC5\u5B89\u88C5\u4E86\u547D\u4EE4\u884C\u5DE5\u5177\uFF0C\u7F3A\u5C11\u5B8C\u6574 Xcode \u4E0E iOS \u6A21\u62DF\u5668" : "\u672A\u68C0\u6D4B\u5230 Xcode \u5F00\u53D1\u73AF\u5883"
    };
    manualGuides.push(makeGuide(
      "ios-xcode-required",
      "ios",
      "\u5B89\u88C5 Xcode \u5E76\u5B8C\u6210\u9996\u6B21\u6388\u6743",
      "iOS \u6A21\u62DF\u5668\u7531\u82F9\u679C\u5B98\u65B9 Xcode \u63D0\u4F9B\uFF0C\u9700\u8981\u7BA1\u7406\u5458\u5BC6\u7801\u4E0E\u534F\u8BAE\u786E\u8BA4\uFF0C\u63D2\u4EF6\u65E0\u6CD5\u9759\u9ED8\u4EE3\u88C5\u3002",
      [
        "\u5728 App Store \u5B89\u88C5 Xcode\uFF0C\u6216\u6253\u5F00\u5DF2\u5B89\u88C5\u7684 Xcode \u5B8C\u6210\u9996\u6B21\u7EC4\u4EF6\u521D\u59CB\u5316",
        "\u5728\u7EC8\u7AEF\u6309\u63D0\u793A\u8F93\u5165\u7BA1\u7406\u5458\u5BC6\u7801\u786E\u8BA4\u8BB8\u53EF\u534F\u8BAE\uFF08xcodebuild -license accept\uFF09",
        "\u8FDB\u5165\u300CXcode \u2192 Settings \u2192 Components\u300D\u4E0B\u8F7D\u81F3\u5C11\u4E00\u4E2A iOS \u6A21\u62DF\u5668\u7CFB\u7EDF\u955C\u50CF"
      ]
    ));
  } else if (!iosHasRuntime) {
    iosChecks = {
      manualRequired: true,
      manualSummary: "Xcode \u5DF2\u5C31\u7EEA\uFF0C\u4F46\u672C\u673A\u8FD8\u6CA1\u6709\u53EF\u7528\u7684 iOS \u6A21\u62DF\u5668\u7CFB\u7EDF\u955C\u50CF"
    };
    manualGuides.push(makeGuide(
      "ios-runtime-missing",
      "ios",
      "\u4E0B\u8F7D iOS \u6A21\u62DF\u5668\u7CFB\u7EDF\u955C\u50CF",
      "\u9700\u8981\u4ECE\u82F9\u679C\u5B98\u65B9\u901A\u9053\u4E0B\u8F7D\u8F83\u5927\u4F53\u79EF\u7684\u7CFB\u7EDF\u955C\u50CF\uFF0C\u5FC5\u987B\u7531\u4F60\u5728 Xcode \u4E2D\u89E6\u53D1\u3002",
      [
        "\u6253\u5F00 Xcode \u2192 Settings \u2192 Components\uFF08\u6216 Platforms\uFF09",
        "\u9009\u62E9\u4E00\u4E2A iOS \u7248\u672C\u70B9\u51FB\u4E0B\u8F7D\u5E76\u7B49\u5F85\u5B89\u88C5\u5B8C\u6210"
      ]
    ));
  } else {
    const idbPlan = !hasIdb ? buildToolInstallPlan("ios_idb", installers, platform) : null;
    const podPlan = hasPodfile && !hasPod ? buildToolInstallPlan("cocoapods", installers, platform) : null;
    if (idbPlan) consentActions.push(finalizeConsentPlan(idbPlan));
    if (podPlan) consentActions.push(finalizeConsentPlan(podPlan));
    if (iosDevices.booted.length === 0) {
      autoActions.push({
        action: "auto_prepare",
        surface: "ios",
        deviceId: iosDevices.available[0].id,
        title: `\u81EA\u52A8\u62C9\u8D77\u5DF2\u5B89\u88C5\u7684 iOS \u6A21\u62DF\u5668\uFF08${iosDevices.available[0].name}\uFF09`,
        risk: "zero"
      });
    } else {
      autoActions.push({
        action: "cleanup_resources",
        surface: "ios",
        title: "\u91C7\u96C6\u5B8C\u6210\u540E\u81EA\u52A8\u5173\u95ED iOS \u6A21\u62DF\u5668\u91CA\u653E\u5185\u5B58",
        risk: "zero"
      });
    }
    iosChecks = {
      autoFixable: iosDevices.booted.length === 0,
      autoSummary: `\u5DF2\u68C0\u6D4B\u5230\u53EF\u7528\u6A21\u62DF\u5668 ${iosDevices.available[0].name}\uFF0C\u91C7\u96C6\u65F6\u53EF\u81EA\u52A8\u62C9\u8D77${hasIdb ? "" : "\uFF08\u672A\u88C5 idb\uFF0C\u53EF\u8865\u88C5\u63A7\u4EF6\u6811\u5DE5\u5177\u6216\u5148\u6293\u622A\u56FE\uFF09"}`,
      needsConsent: iosDevices.booted.length > 0 && Boolean(idbPlan || podPlan),
      consentSummary: idbPlan ? "\u6A21\u62DF\u5668\u5DF2\u8FD0\u884C\uFF0C\u5EFA\u8BAE\u7ECF\u786E\u8BA4\u540E\u8865\u88C5 idb \u4EE5\u542F\u7528\u63A7\u4EF6\u6811\u7CBE\u786E\u62FE\u53D6\uFF08\u4E5F\u53EF\u76F4\u63A5\u6293\u622A\u56FE\uFF09" : "\u5DE5\u7A0B\u542B Podfile \u4E14\u672A\u68C0\u6D4B\u5230 CocoaPods\uFF0C\u5EFA\u8BAE\u7ECF\u786E\u8BA4\u540E\u8865\u88C5",
      readySummary: `\u6A21\u62DF\u5668 ${iosDevices.booted[0]?.name || ""} \u5DF2\u8FD0\u884C\u4E14 idb \u63A7\u4EF6\u6811\u5DE5\u5177\u5C31\u7EEA`.trim(),
      bootedDevices: iosDevices.booted.map(toPublicDeviceInfo),
      availableSimulators: sortIosCandidates(iosDevices.available).slice(0, 8).map(toPublicDeviceInfo)
    };
  }
  const iosStatus = resolveSurfaceStatus("ios", iosChecks, relevanceSet);
  let androidChecks;
  if (!adbAvailable) {
    const adbPlan = buildToolInstallPlan("android_platform_tools", installers, platform);
    if (adbPlan) consentActions.push(finalizeConsentPlan(adbPlan));
    androidChecks = {
      needsConsent: Boolean(adbPlan),
      consentSummary: "\u672A\u68C0\u6D4B\u5230 adb \u8C03\u8BD5\u5DE5\u5177\uFF0C\u53EF\u7ECF\u4F60\u786E\u8BA4\u540E\u4E00\u952E\u8865\u88C5",
      manualRequired: !adbPlan,
      manualSummary: "\u672A\u68C0\u6D4B\u5230 adb \u8C03\u8BD5\u5DE5\u5177\uFF0C\u4E14\u672C\u673A\u7F3A\u5C11\u53EF\u81EA\u52A8\u8865\u88C5\u7684\u5305\u7BA1\u7406\u5668\uFF08\u5982 Homebrew\uFF09"
    };
    if (!adbPlan) {
      manualGuides.push(makeGuide(
        "android-sdk-missing",
        "android",
        "\u5B89\u88C5 Android Studio \u6216 Platform Tools\uFF08adb\uFF09",
        "\u9700\u8981\u5B89\u88C5\u5B98\u65B9 Android \u8C03\u8BD5\u5DE5\u5177\u94FE\u540E\u624D\u80FD\u8FDE\u63A5\u771F\u673A\u6216\u6A21\u62DF\u5668\u91C7\u96C6\u3002",
        [
          "\u5B89\u88C5 Android Studio\uFF08\u63A8\u8350\uFF0C\u81EA\u5E26 adb \u4E0E\u6A21\u62DF\u5668\u7BA1\u7406\u5668\uFF09\uFF0C\u6216\u4E0B\u8F7D\u5B98\u65B9 Platform Tools",
          "\u786E\u4FDD adb \u6240\u5728\u76EE\u5F55\u5DF2\u52A0\u5165\u73AF\u5883\u53D8\u91CF\uFF0C\u6216\u5728 SDK Manager \u4E0B\u8F7D\u4E00\u4E2A\u6A21\u62DF\u5668\u955C\u50CF"
        ]
      ));
    }
  } else if (androidStates.online.length > 0) {
    if (androidStates.online.some((d) => ANDROID_EMULATOR_RE.test(d.id))) {
      autoActions.push({
        action: "cleanup_resources",
        surface: "android",
        title: "\u91C7\u96C6\u5B8C\u6210\u540E\u81EA\u52A8\u5173\u95ED Android \u6A21\u62DF\u5668\u91CA\u653E\u5185\u5B58\uFF08\u4E0D\u89E6\u78B0\u771F\u673A\uFF09",
        risk: "zero"
      });
    }
    androidChecks = {
      readySummary: `\u5DF2\u8FDE\u63A5 ${androidStates.online.length} \u53F0 Android \u8BBE\u5907/\u6A21\u62DF\u5668\uFF08${androidStates.online[0].name}\uFF09`,
      bootedDevices: androidStates.online,
      availableSimulators: androidAvds.slice(0, 8).map((name) => ({ id: name, name, state: "Shutdown", platform: "android" }))
    };
  } else if (androidStates.unauthorized.length > 0) {
    androidChecks = {
      manualRequired: true,
      manualSummary: `\u68C0\u6D4B\u5230 ${androidStates.unauthorized.length} \u53F0\u624B\u673A\u5C1A\u672A\u6388\u6743 USB \u8C03\u8BD5`
    };
    manualGuides.push(makeGuide(
      "android-usb-trust",
      "android",
      "\u5728 Android \u624B\u673A\u5C4F\u5E55\u4E0A\u786E\u8BA4 USB \u8C03\u8BD5\u6388\u6743",
      "\u624B\u673A\u7AEF\u5F39\u7A97\u6388\u6743\u5C5E\u4E8E\u8BBE\u5907\u9690\u79C1\u5B89\u5168\u63A7\u5236\uFF0C\u5FC5\u987B\u7531\u4F60\u4EB2\u81EA\u70B9\u51FB\u5141\u8BB8\u3002",
      [
        "\u89E3\u9501\u5DF2\u8FDE\u63A5\u7684 Android \u624B\u673A\u5C4F\u5E55",
        "\u5728\u300C\u5141\u8BB8 USB \u8C03\u8BD5\u5417\uFF1F\u300D\u5F39\u7A97\u4E2D\u52FE\u9009\u4FE1\u4EFB\u5E76\u70B9\u51FB\u300C\u5141\u8BB8\u300D"
      ]
    ));
  } else if (androidAvds.length > 0) {
    autoActions.push({
      action: "auto_prepare",
      surface: "android",
      deviceId: androidAvds[0],
      title: `\u81EA\u52A8\u62C9\u8D77\u5DF2\u5B89\u88C5\u7684 Android \u6A21\u62DF\u5668\uFF08${androidAvds[0]}\uFF09`,
      risk: "zero"
    });
    androidChecks = {
      autoFixable: true,
      autoSummary: `\u5DF2\u68C0\u6D4B\u5230\u672C\u5730\u6A21\u62DF\u5668\u955C\u50CF ${androidAvds[0]}\uFF0C\u91C7\u96C6\u65F6\u53EF\u81EA\u52A8\u62C9\u8D77${hasJava ? "" : "\uFF08\u82E5\u9700\u672C\u5730\u7F16\u8BD1\u8BF7\u53E6\u884C\u786E\u8BA4 JDK \u73AF\u5883\uFF09"}`,
      availableSimulators: androidAvds.slice(0, 8).map((name) => ({ id: name, name, state: "Shutdown", platform: "android" }))
    };
  } else {
    androidChecks = {
      manualRequired: true,
      manualSummary: "adb \u5DF2\u5C31\u7EEA\uFF0C\u4F46\u672A\u8FDE\u63A5 Android \u771F\u673A\u4E14\u672A\u521B\u5EFA\u672C\u5730\u6A21\u62DF\u5668\u955C\u50CF"
    };
    manualGuides.push(makeGuide(
      "android-no-device",
      "android",
      "\u8FDE\u63A5 Android \u771F\u673A\u6216\u521B\u5EFA\u4E00\u53F0\u6A21\u62DF\u5668",
      "\u63D2\u4EF6\u4E0D\u4F1A\u64C5\u81EA\u4E0B\u8F7D\u6570 GB \u7684 Android \u7CFB\u7EDF\u955C\u50CF\u3002",
      [
        "\u65B9\u6848 A\uFF1A\u63D2\u4E0A Android \u771F\u673A\uFF0C\u6253\u5F00\u300C\u5F00\u53D1\u8005\u9009\u9879 \u2192 USB \u8C03\u8BD5\u300D\u5E76\u5728\u624B\u673A\u4E0A\u70B9\u300C\u5141\u8BB8\u300D",
        "\u65B9\u6848 B\uFF1A\u5728 Android Studio \u7684 Device Manager \u4E2D\u65B0\u5EFA\u4E00\u53F0\u6A21\u62DF\u5668\u540E\uFF0C\u63D2\u4EF6\u5373\u53EF\u81EA\u52A8\u62C9\u8D77"
      ]
    ));
  }
  const androidStatus = resolveSurfaceStatus("android", androidChecks, relevanceSet);
  let harmonyChecks;
  if (!hdcAvailable) {
    harmonyChecks = {
      manualRequired: true,
      manualSummary: "\u672A\u68C0\u6D4B\u5230\u9E3F\u8499 hdc \u8C03\u8BD5\u5DE5\u5177\uFF08\u901A\u5E38\u968F DevEco Studio \u63D0\u4F9B\uFF09"
    };
    manualGuides.push(makeGuide(
      "harmony-deveco-missing",
      "harmony",
      "\u5B89\u88C5 DevEco Studio \u6216\u9E3F\u8499 hdc \u5DE5\u5177",
      "\u9E3F\u8499\u8C03\u8BD5\u5DE5\u5177\u4E0E\u6A21\u62DF\u5668\u9700\u8981\u901A\u8FC7\u5B98\u65B9 DevEco Studio \u5B89\u88C5\u5E76\u540C\u610F\u8BB8\u53EF\u534F\u8BAE\u3002",
      [
        "\u524D\u5F80\u534E\u4E3A\u5F00\u53D1\u8005\u8054\u76DF\u4E0B\u8F7D\u5B89\u88C5 DevEco Studio\uFF08\u542B hdc \u4E0E\u672C\u5730\u6A21\u62DF\u5668\uFF09",
        "\u6216\u5C06\u5DF2\u6709 OpenHarmony SDK \u7684 toolchains \u76EE\u5F55\u52A0\u5165\u73AF\u5883\u53D8\u91CF",
        "\u4E5F\u53EF\u5148\u5728\u771F\u673A\u622A\u56FE\u540E\u76F4\u63A5\u5BFC\u5165\u753B\u677F\u4F5C\u4E3A\u65E0\u4FB5\u5165\u66FF\u4EE3\u65B9\u6848"
      ]
    ));
  } else if (harmonyTargets.length > 0) {
    harmonyChecks = {
      readySummary: `\u5DF2\u8FDE\u63A5 ${harmonyTargets.length} \u53F0\u9E3F\u8499\u8BBE\u5907/\u6A21\u62DF\u5668`,
      bootedDevices: harmonyTargets
    };
  } else {
    harmonyChecks = {
      manualRequired: true,
      manualSummary: hasHvigor ? "\u9E3F\u8499\u5DE5\u5177\u94FE\u5DF2\u5C31\u7EEA\uFF0C\u4F46\u5F53\u524D\u672A\u8FDE\u63A5\u9E3F\u8499\u771F\u673A\u6216\u542F\u52A8\u6A21\u62DF\u5668" : "\u5DF2\u68C0\u6D4B\u5230 hdc\uFF0C\u4F46\u672A\u8FDE\u63A5\u9E3F\u8499\u771F\u673A\u6216\u6A21\u62DF\u5668"
    };
    manualGuides.push(makeGuide(
      "harmony-device-missing",
      "harmony",
      "\u8FDE\u63A5\u9E3F\u8499\u771F\u673A\u6216\u542F\u52A8 DevEco \u6A21\u62DF\u5668",
      "\u9700\u8981\u8BBE\u5907\u4FA7\u5F00\u542F\u5F00\u53D1\u8005\u6A21\u5F0F\u5E76\u4FE1\u4EFB\u7535\u8111\uFF0C\u6216\u5148\u5728 DevEco Studio \u542F\u52A8\u6A21\u62DF\u5668\u3002",
      [
        "\u5728\u9E3F\u8499\u771F\u673A\u300C\u8BBE\u7F6E \u2192 \u7CFB\u7EDF \u2192 \u5F00\u53D1\u8005\u9009\u9879\u300D\u5F00\u542F USB \u8C03\u8BD5\u5E76\u5141\u8BB8\u4FE1\u4EFB\u6B64\u7535\u8111",
        "\u6216\u5728 DevEco Studio \u2192 Device Manager \u4E2D\u542F\u52A8\u672C\u5730\u6A21\u62DF\u5668"
      ]
    ));
  }
  const harmonyStatus = resolveSurfaceStatus("harmony", harmonyChecks, relevanceSet);
  if (relevanceSet.has("ios") || relevanceSet.has("android") || relevanceSet.has("harmony")) {
    manualGuides.push(makeGuide(
      "permissions-and-credentials",
      "all",
      "\u7CFB\u7EDF\u6743\u9650\u3001\u5185\u7F51 VPN \u4E0E\u79C1\u6709\u51ED\u8BC1\u63D0\u9192",
      "\u6D89\u53CA\u5BC6\u7801\u3001\u79C1\u6709\u4ED3\u5E93\u51ED\u636E\u3001SDK \u6388\u6743\u6587\u4EF6\u6216\u7CFB\u7EDF\u9690\u79C1\u6388\u6743\u65F6\uFF0C\u63D2\u4EF6\u7EDD\u4E0D\u4F1A\u4EE3\u4E3A\u4F2A\u9020\u6216\u5199\u5165\u4EE3\u7801\u4ED3\u3002",
      [
        "\u5982\u9047\u79C1\u6709\u4F9D\u8D56\u6216\u5185\u90E8\u5E93\u62C9\u53D6\u5931\u8D25\uFF0C\u8BF7\u786E\u8BA4\u672C\u673A\u5DF2\u8FDE\u63A5\u6240\u9700\u7F51\u7EDC/VPN \u4E14\u5DF2\u5728\u672C\u5730\u5B8C\u6210\u8BA4\u8BC1",
        "\u5982\u6709\u7B2C\u4E09\u65B9 SDK \u6388\u6743\u6587\u4EF6\uFF0C\u4EC5\u653E\u5165\u88AB .gitignore \u5FFD\u7565\u7684\u672C\u5730\u8DEF\u5F84\uFF0C\u5207\u52FF\u63D0\u4EA4\u5230\u4ED3\u5E93",
        "\u82E5\u7CFB\u7EDF\u5F39\u51FA\u300C\u5F55\u5C4F / \u8F85\u52A9\u529F\u80FD / \u6587\u4EF6\u8BBF\u95EE\u300D\u6743\u9650\u63D0\u793A\uFF0C\u8BF7\u4EB2\u81EA\u5728\u7CFB\u7EDF\u8BBE\u7F6E\u4E2D\u52FE\u9009\u5141\u8BB8"
      ]
    ));
  }
  return {
    ok: true,
    platform,
    detectedSurfaces: [...relevanceSet],
    surfaces: {
      web: webStatus,
      miniapp: miniappStatus,
      ios: iosStatus,
      android: androidStatus,
      harmony: harmonyStatus
    },
    autoActions,
    consentActions,
    manualGuides,
    projectConsentProtocol: {
      rule: "\u82E5\u9700\u4E3A\u6A21\u62DF\u5668\u8FD0\u884C/\u672A\u767B\u5F55\u76F4\u8FBE\u9875\u9762\u5FAE\u8C03\u4E1A\u52A1\u9879\u76EE\u6587\u4EF6\uFF0C\u5FC5\u987B\u5148\u7528 miyoo_ask_user \u5411\u7528\u6237\u5217\u51FA\u300C\u6539\u54EA\u4E9B\u6587\u4EF6\u3001\u6539\u51E0\u884C\u3001\u662F\u5426\u5F71\u54CD\u6B63\u5F0F\u903B\u8F91\u3001\u6293\u5B8C\u662F\u5426\u8FD8\u539F\u300D\uFF0C\u4EC5\u5728\u7528\u6237\u660E\u786E\u540C\u610F\u540E\u624D\u53EF\u6539\u52A8\uFF1B\u82E5\u7528\u6237\u62D2\u7EDD\uFF0C\u9000\u56DE\u8BF7\u7528\u6237\u5728\u8BBE\u5907\u624B\u52A8\u70B9\u5230\u76EE\u6807\u9875\uFF0C\u4EC5\u505A\u65E0\u4FB5\u5165\u6293\u56FE\u4E0A\u5899\u3002",
      requiresExplicitConsent: true
    },
    resourcePolicy: {
      serialSingleSurface: true,
      note: "\u4E00\u6B21\u53EA\u62C9\u8D77\u5E76\u91C7\u96C6\u4E00\u7AEF\uFF0C\u5B8C\u6210\u540E\u7ACB\u523B\u8C03\u7528 cleanup_resources \u5173\u95ED\u6A21\u62DF\u5668\u4E0E\u7F16\u8BD1\u540E\u53F0\u4EE5\u91CA\u653E\u5185\u5B58\u548C CPU\u3002"
    },
    redLines: RED_LINE_POLICY
  };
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
import { readFile as readFile6 } from "node:fs/promises";
import path8 from "node:path";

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
    const content = await readFile6(path8.join(pluginRoot, "CHANGELOG.md"), "utf8");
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
import { execFile as execFile6 } from "node:child_process";
function runExec(cmd, args, opts = {}) {
  const { maxOutputBytes = 2e3, maxBuffer = 2 * 1024 * 1024, execFileImpl = execFile6, cwd: rawCwd, ...execOpts } = opts;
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
import { constants as constants3, existsSync as existsSync2 } from "node:fs";
import {
  access as access2,
  copyFile,
  lstat as lstat6,
  mkdir as mkdir3,
  readdir as readdir2,
  readFile as readFile7,
  readlink as readlink2,
  rename as rename2,
  rm as rm2,
  stat as stat3,
  symlink,
  writeFile as writeFile3
} from "node:fs/promises";
import os4 from "node:os";
import path9 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
var HERE = path9.dirname(fileURLToPath2(import.meta.url));
var MISSING_PATH_CODES = (
  /** @type {const} */
  ["ENOENT", "ENOTDIR"]
);
var MISSING_LINK_CODES = (
  /** @type {const} */
  ["ENOENT", "EINVAL"]
);
function resolvePluginRoot(here = HERE) {
  const parent = path9.resolve(here, "..");
  if (existsSync2(path9.join(parent, "orca-plugin.json")) || existsSync2(path9.join(parent, "packages", "mcp", "dist"))) {
    return parent;
  }
  const workspaceRoot = path9.resolve(here, "..", "..", "..");
  if (existsSync2(path9.join(workspaceRoot, "orca-plugin.json")) || existsSync2(path9.join(workspaceRoot, "packages", "mcp", "dist"))) {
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
    await access2(targetPath, constants3.R_OK);
    const info = await stat3(targetPath);
    return info.isFile() && info.size > 0;
  } catch (error) {
    if (!isExpectedErrorCode(error, MISSING_PATH_CODES)) {
      logPluginError(`\u68C0\u67E5\u8FD0\u884C\u65F6\u6587\u4EF6\u53EF\u8BFB\u6027\u5931\u8D25 (${path9.basename(targetPath)})`, error);
    }
    return false;
  }
}
async function copyDirFiles(srcDir, dstDir) {
  await mkdir3(dstDir, { recursive: true });
  const entries = await readdir2(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const src = path9.join(srcDir, entry.name);
    const dst = path9.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirFiles(src, dst);
    } else if (entry.isFile()) {
      await copyFile(src, dst);
    }
  }
}
async function listRelativeFiles(dir, prefix = "", exclude = /* @__PURE__ */ new Set()) {
  const entries = await ignoreExpectedError(
    () => readdir2(dir, { withFileTypes: true }),
    MISSING_PATH_CODES,
    /** @type {import('node:fs').Dirent[]} */
    []
  );
  const files = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (exclude.has(rel)) continue;
    const full = path9.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listRelativeFiles(full, rel, exclude));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files;
}
async function atomicSymlink(target, linkPath, type = void 0) {
  const dir = path9.dirname(linkPath);
  const name = path9.basename(linkPath);
  const tmpLink = path9.join(dir, `.link.tmp-${name}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  const existing = await ignoreExpectedError(() => lstat6(linkPath), MISSING_PATH_CODES, null);
  if (existing?.isSymbolicLink()) {
    const currentTarget = await ignoreExpectedError(() => readlink2(linkPath), MISSING_LINK_CODES, null);
    if (currentTarget === target) return;
  }
  await symlink(target, tmpLink, type);
  if (existing && !existing.isSymbolicLink()) {
    await rm2(linkPath, { recursive: true, force: true });
  }
  try {
    await rename2(tmpLink, linkPath);
  } catch (error) {
    await disposeQuietly(
      () => rm2(tmpLink, { force: true }),
      (err) => logPluginError(`\u6E05\u7406\u4E34\u65F6\u7B26\u53F7\u94FE\u63A5\u5931\u8D25 (${name})`, err)
    );
    throw error;
  }
}
async function cleanupRuntimeLeftovers(runtime, activeReleaseName, {
  keepReleases = DEFAULT_KEEP_RELEASES,
  releaseMaxAgeMs = DEFAULT_RELEASE_MAX_AGE_MS
} = {}) {
  const now = Date.now();
  const topEntries = await ignoreExpectedError(
    () => readdir2(runtime, { withFileTypes: true }),
    MISSING_PATH_CODES,
    /** @type {import('node:fs').Dirent[]} */
    []
  );
  for (const entry of topEntries) {
    const ownerPid = parseTempRuntimeOwnerPid(entry.name);
    if (!ownerPid) continue;
    const full = path9.join(runtime, entry.name);
    const info = await ignoreExpectedError(() => lstat6(full), MISSING_PATH_CODES, null);
    if (!info) continue;
    if (!pidAlive(ownerPid) || now - info.mtimeMs > 5e3) {
      await disposeQuietly(
        () => rm2(full, { recursive: true, force: true }),
        (err) => logPluginError(`\u6E05\u7406\u8FC7\u671F\u4E34\u65F6\u8FD0\u884C\u65F6\u76EE\u5F55\u5931\u8D25 (${entry.name})`, err)
      );
    }
  }
  const releasesDir = path9.join(runtime, "releases");
  const activeTarget = await ignoreExpectedError(
    () => readlink2(path9.join(runtime, "current")),
    MISSING_LINK_CODES,
    null
  );
  const activeFromLink = activeTarget ? path9.basename(activeTarget) : activeReleaseName;
  const releases = await ignoreExpectedError(
    () => readdir2(releasesDir, { withFileTypes: true }),
    MISSING_PATH_CODES,
    /** @type {import('node:fs').Dirent[]} */
    []
  );
  const releaseEntries = [];
  for (const entry of releases) {
    if (!entry.isDirectory()) continue;
    const full = path9.join(releasesDir, entry.name);
    const info = await ignoreExpectedError(() => lstat6(full), MISSING_PATH_CODES, null);
    if (!info) continue;
    releaseEntries.push({ name: entry.name, full, mtimeMs: info.mtimeMs });
  }
  releaseEntries.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  const recentNames = new Set(releaseEntries.slice(0, Math.max(0, keepReleases)).map((item) => item.name));
  for (const item of releaseEntries) {
    if (item.name === activeReleaseName || item.name === activeFromLink) continue;
    if (recentNames.has(item.name)) continue;
    if (now - item.mtimeMs >= releaseMaxAgeMs) {
      await disposeQuietly(
        () => rm2(item.full, { recursive: true, force: true }),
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
  const gitEntryStat = await ignoreExpectedError(() => lstat6(path9.join(pluginRoot, ".git")), MISSING_PATH_CODES, null);
  const isDefaultGlobalRuntime = path9.resolve(runtime) === path9.resolve(os4.homedir(), ".miyoo", "runtime");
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
  const stagingDir = path9.join(runtime, `.staging-${token}`);
  const releaseDir = path9.join(releasesDir, releaseName);
  try {
    await mkdir3(stagingDir, { recursive: true });
    await Promise.all([
      copyFile(path9.join(mcpDist, "mcp-stdio.mjs"), path9.join(stagingDir, "mcp-stdio.mjs")),
      copyFile(path9.join(mcpDist, "guide.md"), path9.join(stagingDir, "guide.md")),
      ...manifest ? [copyFile(manifestPath, path9.join(stagingDir, "runtime-manifest.json"))] : [],
      copyDirFiles(path9.join(mcpDist, "schema"), path9.join(stagingDir, "schema")),
      ...await existsNonEmptyReadable(path9.join(mcpDist, "stage-kit", "miyoo-stage-kit.js")) ? [copyDirFiles(path9.join(mcpDist, "stage-kit"), path9.join(stagingDir, "stage-kit"))] : [],
      copyDirFiles(serverDist, path9.join(stagingDir, "server")),
      copyDirFiles(canvasDist, path9.join(stagingDir, "canvas-dist"))
    ]);
    const checks = await Promise.all(requiredRelatives.map(async (rel) => ({
      rel,
      ok: await existsNonEmptyReadable(path9.join(stagingDir, rel))
    })));
    const missing = checks.filter((item) => !item.ok).map((item) => item.rel);
    if (missing.length) {
      throw new Error(`\u8FD0\u884C\u65F6\u843D\u76D8\u6821\u9A8C\u5931\u8D25\uFF0C\u7F3A\u5C11\u6216\u4E3A\u7A7A\u7684\u6587\u4EF6: ${missing.join(", ")}`);
    }
    const versionPayload = {
      version: targetVersion,
      release: releaseName,
      pluginRoot: path9.resolve(pluginRoot),
      ...source ? { source } : {},
      ...commit ? { commit } : {}
    };
    await writeFile3(
      path9.join(stagingDir, "version.json"),
      JSON.stringify(versionPayload, null, 2) + "\n",
      "utf8"
    );
    await rename2(stagingDir, releaseDir);
  } catch (error) {
    await disposeQuietly(
      () => rm2(stagingDir, { recursive: true, force: true }),
      (err) => logPluginError("\u6E05\u7406 staging \u76EE\u5F55\u5931\u8D25", err)
    );
    throw error;
  }
}
async function ensureRuntimeDropped(pluginRoot = PLUGIN_ROOT, options = {}) {
  const runtime = runtimeDir(void 0);
  const mcpDist = path9.join(pluginRoot, "packages", "mcp", "dist");
  const serverDist = path9.join(pluginRoot, "packages", "server", "dist");
  const canvasDist = path9.join(pluginRoot, "packages", "canvas", "dist");
  const manifestPath = path9.join(mcpDist, "runtime-manifest.json");
  let manifest = null;
  try {
    manifest = JSON.parse(await readFile7(manifestPath, "utf8"));
  } catch (error) {
    if (!isExpectedErrorCode(error, MISSING_PATH_CODES)) {
      logPluginError("\u8BFB\u53D6 runtime-manifest.json \u5931\u8D25", error);
    }
  }
  const targetVersion = options.version ?? manifest?.version ?? RUNTIME_VERSION;
  const force = options.force === true;
  const source = typeof options.source === "string" && options.source.trim() ? options.source.trim() : null;
  const commit = typeof options.commit === "string" && options.commit.trim() ? options.commit.trim() : null;
  const keepReleases = options.keepReleases ?? DEFAULT_KEEP_RELEASES;
  const releaseMaxAgeMs = options.releaseMaxAgeMs ?? DEFAULT_RELEASE_MAX_AGE_MS;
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
  const versionFile = path9.join(runtime, "version.json");
  const currentLink = path9.join(runtime, "current");
  let installedVersion = null;
  let installedSource = null;
  try {
    const versionData = JSON.parse(await readFile7(versionFile, "utf8"));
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
  const corePresent = hasSchemaFiles && hasServerSchemaFiles && Boolean(currentStat?.isSymbolicLink()) && (await Promise.all(CORE_RUNTIME_FILES.map((rel) => existsNonEmptyReadable(path9.join(runtime, rel))))).every(Boolean);
  const allPresent = corePresent && (await Promise.all(extraRelatives.map((rel) => existsNonEmptyReadable(path9.join(runtime, rel))))).every(Boolean);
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
  await mkdir3(runtime, { recursive: true });
  const releasesDir = path9.join(runtime, "releases");
  await mkdir3(releasesDir, { recursive: true });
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
  const tmpCurrent = path9.join(runtime, `.current.tmp-${token}`);
  try {
    await symlink(path9.join("releases", releaseName), tmpCurrent, symlinkType);
    await rename2(tmpCurrent, currentLink);
  } catch (error) {
    await disposeQuietly(
      () => rm2(tmpCurrent, { force: true }),
      (err) => logPluginError("\u6E05\u7406\u4E34\u65F6 current \u94FE\u63A5\u5931\u8D25", err)
    );
    throw error;
  }
  for (const name of RUNTIME_ENTRYPOINTS) {
    const target = path9.join("current", name);
    const linkType = process.platform === "win32" && !name.includes(".") ? "junction" : void 0;
    await atomicSymlink(target, path9.join(runtime, name), linkType);
  }
  await cleanupRuntimeLeftovers(runtime, releaseName, { keepReleases, releaseMaxAgeMs });
  return { runtime, updated: true, version: targetVersion, release: releaseName };
}

// src/panel-state-helper.mjs
import path10 from "node:path";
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
    const fallbackTitle = projectDir ? path10.basename(projectDir) : slug || "\u672A\u547D\u540D\u9879\u76EE";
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
  const projectName = activeProject?.title || (projectDir ? path10.basename(projectDir) : null);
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
import path11 from "node:path";
var SERVER_PORT = DEFAULT_SERVER_PORT;
var MISSING_PATH_CODES2 = (
  /** @type {const} */
  ["ENOENT", "ENOTDIR"]
);
async function resolveProfileIfPresent(projectRoot, miyooHomeDir) {
  const projectId = projectIdFor(projectRoot);
  const profileDir = profileDirFor(projectId, miyooHomeDir);
  const entry = await ignoreExpectedError(
    () => lstat7(path11.join(profileDir, "profile.json")),
    MISSING_PATH_CODES2,
    null
  );
  return entry?.isFile() ? profileDir : null;
}
async function resolveEffectiveProfile(candidateProfileDir, projectRoot, miyooHomeDir) {
  if (candidateProfileDir) {
    const entry = await ignoreExpectedError(
      () => lstat7(path11.join(candidateProfileDir, "profile.json")),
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
    () => lstat7(path11.join(projectRoot, "canvas", "canvas.json")),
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
    path11.join(pluginRoot, "assets", "starter-project"),
    path11.join(pluginRoot, "packages", "server", "test", "fixtures", "schema-v0"),
    path11.join(pluginRoot, "examples", "schema-v0")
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
  expectedVersion = RUNTIME_VERSION,
  extraEnv = {},
  getUpdateState = null
} = {}) {
  const origin = canvasOriginFor(port);
  const scopedHome = extraEnv.MIYOO_HOME ? path11.resolve(extraEnv.MIYOO_HOME) : miyooHome(void 0);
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
    const label = count > 1 ? `${count} \u4E2A\u9879\u76EE` : status?.projectDir ? path11.basename(status.projectDir) : "idle";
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

// src/main.mjs
var CANVAS_ORIGIN = canvasOriginFor(SERVER_PORT);
var ORCA_FALLBACK = "/Applications/Orca.app/Contents/Resources/bin/orca";
var HERE2 = path12.dirname(fileURLToPath3(import.meta.url));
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
async function readUpdateReceipt(receiptPath, { currentVersion = RUNTIME_VERSION, hasUpdate = false } = {}) {
  try {
    const raw = await readFile8(receiptPath, "utf8");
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
  const serverScript = path12.join(runtimeInfo.runtime, "server", "server.mjs");
  const canvasDist = path12.join(runtimeInfo.runtime, "canvas-dist");
  const changelogData = await loadPluginChangelog(PLUGIN_ROOT, RUNTIME_VERSION);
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
  const receiptPath = path12.join(miyooHome(void 0), "plugin-update-receipt.json");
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
      currentVersion: RUNTIME_VERSION,
      hasUpdate: Boolean(remoteState.hasUpdate)
    });
    const activeUpdating = updateInFlight || receipt?.status === "running";
    const activeSlug = status?.ok ? normalizeProjectSlug(status?.slug) : null;
    const pendingChangesCount = activeSlug ? await fetchPendingChangesCount(effectiveOrigin, activeSlug, { timeoutMs: 1200 }) : null;
    return buildPanelStatePayload({
      status,
      port: effectivePort,
      origin: effectiveOrigin,
      currentVersion: RUNTIME_VERSION,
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
          currentVersion: RUNTIME_VERSION,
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
      runtimeVersion: RUNTIME_VERSION,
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
      const candidates = [workspace?.path, status?.projectDir].filter((item) => typeof item === "string" && item.length > 0);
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
      const report = await diagnoseSurfaceEnvironment({ projectDir: (
        /** @type {any} */
        projectDir
      ) });
      return {
        ok: true,
        checkedAt: Date.now(),
        projectName: projectDir ? path12.basename(projectDir) : null,
        surfaces: report.surfaces,
        autoActions: report.autoActions,
        consentActions: report.consentActions,
        manualGuides: report.manualGuides,
        redLines: report.redLines.rules
      };
    });
    orca.panels.handle("miyoo.runUpdate", async (input) => {
      if (updateInFlight) {
        return { ok: false, status: "in_progress", message: "\u6B63\u5728\u66F4\u65B0\u4E2D\uFF0C\u8BF7\u52FF\u91CD\u590D\u64CD\u4F5C\u3002" };
      }
      const existingReceipt = await readUpdateReceipt(receiptPath, {
        currentVersion: RUNTIME_VERSION,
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
        fromVersion: RUNTIME_VERSION,
        targetVersion
      });
      if (blocked) return blocked;
      updateInFlight = true;
      const initialReceipt = { status: "running", pluginKey: resolved.pluginKey, fromVersion: RUNTIME_VERSION, targetVersion, startedAt: Date.now() };
      await mkdir4(path12.dirname(receiptPath), { recursive: true });
      await writeFile4(receiptPath, JSON.stringify(initialReceipt, null, 2) + "\n", "utf8");
      await notifyPanelState();
      try {
        spawnUpdateRunner({ pluginKey: resolved.pluginKey, receiptPath, fromVersion: RUNTIME_VERSION, targetVersion });
        const deadline = Date.now() + 2e4;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          const current = await readUpdateReceipt(receiptPath, { currentVersion: RUNTIME_VERSION, hasUpdate: Boolean(remoteState.hasUpdate) });
          if (current && current.status !== "running") return current;
        }
        return await readUpdateReceipt(receiptPath, { currentVersion: RUNTIME_VERSION, hasUpdate: Boolean(remoteState.hasUpdate) }) ?? initialReceipt;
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
  runnerScript = path12.join(HERE2, "update-runner.mjs"),
  pluginKey = DEFAULT_PLUGIN_KEY,
  receiptPath = "",
  fromVersion = RUNTIME_VERSION,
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
  const logFile = explicitLogPath || (launchOpts.receiptPath ? path12.join(path12.dirname(launchOpts.receiptPath), "plugin-update-runner.log") : path12.join(miyooHome(void 0), "plugin-update-runner.log"));
  mkdirSync(path12.dirname(logFile), { recursive: true });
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
