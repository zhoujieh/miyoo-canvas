// src/main.mjs
import { spawn as spawn3 } from "node:child_process";
import { constants as constants3, existsSync } from "node:fs";
import {
  access,
  copyFile,
  lstat as lstat3,
  mkdir as mkdir2,
  readdir,
  readFile as readFile4,
  readlink as readlink2,
  rename as rename2,
  rm,
  stat as stat3,
  symlink,
  writeFile as writeFile2
} from "node:fs/promises";
import path5 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// ../server/src/control.mjs
import { execFile as execFile2, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync as accessSync2, constants as constants2, statSync as statSync2 } from "node:fs";
import { link, lstat as lstat2, mkdir, readFile as readFile2, readlink, realpath as realpath2, rename, stat as stat2, unlink, writeFile } from "node:fs/promises";
import http from "node:http";
import path3 from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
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
    const commonStat = await lstat(commonCandidate).catch(() => null);
    if (!commonStat?.isDirectory() || path.basename(commonCandidate) !== ".git") {
      return { ok: false, notice: "Git common-dir \u6307\u5411\u5F02\u5E38\uFF0C\u5DF2\u56DE\u9000\u5230\u5F53\u524D\u76EE\u5F55" };
    }
    const commonReal = await realpath(commonCandidate);
    const mainCandidate = path.dirname(commonCandidate);
    const mainReal = await realpath(mainCandidate).catch(() => null);
    const mainGitReal = mainReal ? await realpath(path.join(mainReal, ".git")).catch(() => null) : null;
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

// ../server/src/runtime-utils.mjs
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path2 from "node:path";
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
function isStandardNodeExecPath(execPath) {
  if (typeof execPath !== "string" || !execPath) return false;
  const base = path2.basename(execPath.replaceAll("\\", "/")).toLowerCase();
  return base === "node" || base === "node.exe";
}
function findSystemNode({
  execPath = process.execPath,
  versions = process.versions,
  env = process.env,
  platform = process.platform,
  checkExecutable = (candidate) => {
    accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile();
  }
} = {}) {
  const isElectron = Boolean(versions?.electron);
  const isBun = Boolean(versions?.bun);
  if (!isElectron && !isBun && isStandardNodeExecPath(execPath)) {
    return { cmd: execPath, env: {}, how: "execPath" };
  }
  const dirs = (env?.PATH || "").split(path2.delimiter).filter(Boolean);
  const candidates = platform === "win32" ? ["node.exe", "node"] : ["node"];
  const searchDirs = platform === "win32" ? dirs : [...dirs, "/usr/local/bin", "/opt/homebrew/bin"];
  for (const dir of searchDirs) {
    for (const binName of candidates) {
      const candidate = path2.join(dir, binName);
      try {
        if (checkExecutable(candidate)) {
          return { cmd: candidate, env: {}, how: `PATH:${dir}` };
        }
      } catch {
      }
    }
  }
  if (isElectron) {
    return { cmd: execPath, env: { ELECTRON_RUN_AS_NODE: "1" }, how: "execPath+ELECTRON_RUN_AS_NODE" };
  }
  throw new Error(
    `\u672A\u627E\u5230\u7CFB\u7EDF node \u53EF\u6267\u884C\u6587\u4EF6\uFF08\u5F53\u524D\u5BBF\u4E3B ${execPath || "unknown"} \u975E\u6807\u51C6 Node \u8FD0\u884C\u65F6\uFF09\uFF0C\u8BF7\u5B89\u88C5 Node.js >= 22.13.0 \u5E76\u786E\u4FDD node \u5728 PATH \u4E2D\u3002`
  );
}
function resolveSafeCwd(preferredDir, fallbackDir = homedir()) {
  if (isReadableDir(preferredDir)) return preferredDir;
  if (isReadableDir(fallbackDir)) return fallbackDir;
  const home = homedir();
  if (isReadableDir(home)) return home;
  return void 0;
}

// ../server/src/version.mjs
var RUNTIME_VERSION = "0.13.1";

// ../server/src/control.mjs
var RECENT_PROJECTS_VERSION = 1;
var MAX_RECENT_PROJECTS = 20;
var REGISTRY_LOCK_TIMEOUT_MS = 6e3;
var REGISTRY_LOCK_STALE_MS = 4e3;
var recentWriteQueue = Promise.resolve();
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
    fileURLToPath(new URL("../test/fixtures/schema-v0/", import.meta.url)),
    fileURLToPath(new URL("../../examples/schema-v0/", import.meta.url)),
    fileURLToPath(new URL("../../../examples/schema-v0/", import.meta.url))
  ];
  const existing = candidates.filter((dir) => {
    try {
      accessSync2(path3.join(dir, "canvas", "canvas.json"), constants2.R_OK);
      return true;
    } catch {
      return false;
    }
  });
  return existing.length ? existing : candidates;
}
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
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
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
      const rawEnv = await readFile2(`/proc/${pid}/environ`, "utf8").catch(() => "");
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
      const envOut = await execFileAsync2("ps", ["-ww", "-E", "-p", String(pid), "-o", "command="], { timeout: 2e3 }).then((res) => res.stdout.trim()).catch(() => "");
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
var LEGACY_CANVAS_HOSTNAME = "canvas.localhost";
function canvasOriginFor(port, hostname = CANVAS_HOSTNAME) {
  return `http://${hostname}:${port}`;
}
function isValidStatusPayload(status) {
  return Boolean(status?.ok && Number.isSafeInteger(status.pid));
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
    console.error(`[miyoo-control] \u901A\u8FC7\u65E7\u4E3B\u673A\u540D\u8DEF\u5F84(${LEGACY_CANVAS_HOSTNAME})\u63A2\u6D4B\u5230\u65E7\u7248\u753B\u5E03\u670D\u52A1: port=${port}, pid=${legacyStatus.pid}`);
    return { status: legacyStatus, origin: legacyOrigin, viaLegacyHost: true };
  }
  return { status: primaryStatus ?? legacyStatus, origin: primaryOrigin, viaLegacyHost: false };
}
async function samePath(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  try {
    return await realpath2(a) === await realpath2(b);
  } catch {
    return path3.resolve(a) === path3.resolve(b);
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
      const parsed = JSON.parse(await readFile2(fileURLToPath(new URL(rel, import.meta.url)), "utf8"));
      if (typeof parsed?.pluginRoot === "string" && parsed.pluginRoot.trim()) {
        cachedInstalledPluginRoot = parsed.pluginRoot.trim();
        return cachedInstalledPluginRoot;
      }
    } catch {
    }
  }
  cachedInstalledPluginRoot = null;
  return null;
}
async function hasBundledPluginExampleMarker(targetPath) {
  const resolvedTarget = path3.resolve(targetPath);
  const baseName = path3.basename(resolvedTarget);
  const parentDir = path3.dirname(resolvedTarget);
  const parentName = path3.basename(parentDir);
  if (baseName === BUNDLED_STARTER_SUBDIR && parentName === "assets") {
    const pluginDir2 = path3.dirname(parentDir);
    if (pluginDir2 === parentDir) return false;
    try {
      const parsed = JSON.parse(await readFile2(path3.join(pluginDir2, "orca-plugin.json"), "utf8"));
      return miyooPluginIds.has(parsed?.id);
    } catch {
      return false;
    }
  }
  if (baseName !== BUNDLED_EXAMPLE_SUBDIR) return false;
  if (parentName !== "examples") return false;
  const pluginDir = path3.dirname(parentDir);
  if (pluginDir === parentDir) return false;
  if (await lstat2(path3.join(pluginDir, ".git")).catch(() => null)) return false;
  try {
    const parsed = JSON.parse(await readFile2(path3.join(pluginDir, "orca-plugin.json"), "utf8"));
    return miyooPluginIds.has(parsed?.id);
  } catch {
    return false;
  }
}
async function isBuiltinExampleProject(projectDir, { pluginRoot } = {}) {
  if (!projectDir || typeof projectDir !== "string" || !projectDir.trim()) return false;
  const rawResolved = path3.resolve(projectDir);
  const realResolved = await realpath2(projectDir).catch(() => null);
  const linkResolved = realResolved ? null : await readlink(rawResolved).then((target) => path3.resolve(path3.dirname(rawResolved), target)).catch(() => null);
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
        path3.join(trimmedRoot, "assets", BUNDLED_STARTER_SUBDIR),
        path3.join(trimmedRoot, "examples", BUNDLED_EXAMPLE_SUBDIR)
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
    const parsed = JSON.parse(await readFile2(path3.join(profileDir, "profile.json"), "utf8"));
    return isValidSlug(parsed?.slug) ? parsed.slug : null;
  } catch {
    return null;
  }
}
async function readCanvasTitle(projectDir) {
  if (!projectDir) return null;
  try {
    const parsed = JSON.parse(await readFile2(path3.join(projectDir, "canvas", "canvas.json"), "utf8"));
    return typeof parsed?.title === "string" && parsed.title.trim() ? parsed.title.trim() : null;
  } catch {
    return null;
  }
}
async function tryAcquireLockFile(lockFile, owner) {
  const candidate = `${lockFile}.${owner.token}.tmp`;
  await writeFile(candidate, JSON.stringify(owner), { flag: "wx", mode: 384 });
  try {
    await link(candidate, lockFile);
    return true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return false;
  } finally {
    await unlink(candidate).catch(() => {
    });
  }
}
async function readLockSnapshot(lockFile) {
  const info = await lstat2(lockFile).catch(() => null);
  if (!info) return null;
  const raw = await readFile2(lockFile, "utf8").catch(() => "");
  let parsed = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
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
      await unlink(guard).catch(() => {
      });
    }
    return false;
  }
  try {
    const current = await readLockSnapshot(lockFile);
    if (!current || current.raw !== snap.raw || !current.stale) return false;
    await unlink(lockFile).catch(() => {
    });
    return true;
  } finally {
    await unlink(guard).catch(() => {
    });
  }
}
async function withRegistryLock(miyooHomeDir, fn) {
  const file = recentProjectsFilePath(miyooHomeDir);
  const dir = path3.dirname(file);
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
      if (await reclaimStaleLock(lockFile)) {
        continue;
      }
      if (performance.now() >= deadline) {
        throw new Error("\u7B49\u5F85\u9879\u76EE\u767B\u8BB0\u8868\u9501\u8D85\u65F6");
      }
      await delay(15 + Math.floor(Math.random() * 15));
    }
    const verifyLock = async () => {
      const held = await readFile2(lockFile, "utf8").then(JSON.parse).catch(() => null);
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
        await unlink(lockFile).catch(() => {
        });
      }
    }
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
  if (matchedSlug && isValidSlug(matchedSlug) && !taken.has(matchedSlug)) {
    return matchedSlug;
  }
  if (profileSlug && isValidSlug(profileSlug) && !taken.has(profileSlug)) {
    return profileSlug;
  }
  const base = deriveBaseSlug(projectDir);
  if (!taken.has(base)) return base;
  const parentRaw = path3.basename(path3.dirname(path3.resolve(projectDir)));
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
async function readRecentProjects({ miyooHomeDir } = {}) {
  const file = recentProjectsFilePath(miyooHomeDir);
  try {
    const info = await lstat2(file);
    if (!info.isFile() || info.isSymbolicLink()) {
      return { version: RECENT_PROJECTS_VERSION, projects: [] };
    }
    const parsed = JSON.parse(await readFile2(file, "utf8"));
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
      const resolvedId = typeof item.projectId === "string" && item.projectId.trim() ? item.projectId.trim() : projectIdFor(path3.resolve(projectDir));
      const profileDir = typeof item.profileDir === "string" && item.profileDir.trim() ? item.profileDir : null;
      const slug = isValidSlug(item.slug) ? item.slug : null;
      const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : null;
      projects.push({
        slug,
        projectId: resolvedId,
        projectDir,
        profileDir,
        title,
        lastUsedAt: typeof item.lastUsedAt === "string" && item.lastUsedAt.trim() ? item.lastUsedAt : null
      });
    }
    return { version: RECENT_PROJECTS_VERSION, projects };
  } catch {
    return { version: RECENT_PROJECTS_VERSION, projects: [] };
  }
}
async function writeRecentProjectsAtomically(file, payload, verifyLock) {
  const dir = path3.dirname(file);
  await mkdir(dir, { recursive: true });
  const tmpFile = path3.join(dir, `.recent-projects.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  try {
    await writeFile(tmpFile, JSON.stringify(payload, null, 2) + "\n", { mode: 384 });
    if (!await verifyLock()) throw new LockLostError();
    await rename(tmpFile, file);
  } catch (error) {
    await unlink(tmpFile).catch(() => {
    });
    throw error;
  }
}
async function cleanRecentProjects({ miyooHomeDir, pluginRoot } = {}) {
  const file = recentProjectsFilePath(miyooHomeDir);
  const preInfo = await lstat2(file).catch(() => null);
  if (!preInfo || !preInfo.isFile() || preInfo.isSymbolicLink()) {
    return { version: RECENT_PROJECTS_VERSION, projects: [], removed: [], cleaned: false };
  }
  const run = () => withRegistryLock(miyooHomeDir, async ({ verifyLock }) => {
    const info = await lstat2(file).catch(() => null);
    if (!info || !info.isFile() || info.isSymbolicLink()) {
      return { version: RECENT_PROJECTS_VERSION, projects: [], removed: [], cleaned: false };
    }
    let parsed;
    try {
      parsed = JSON.parse(await readFile2(file, "utf8"));
    } catch {
      return { version: RECENT_PROJECTS_VERSION, projects: [], removed: [], cleaned: false };
    }
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.projects)) {
      return { version: RECENT_PROJECTS_VERSION, projects: [], removed: [], cleaned: false };
    }
    const existing = await readRecentProjects({ miyooHomeDir });
    const kept = [];
    const removed = [];
    for (const item of existing.projects) {
      if (await isBuiltinExampleProject(item.projectDir, { pluginRoot })) {
        removed.push(item);
      } else {
        kept.push(item);
      }
    }
    if (removed.length === 0 && kept.length === parsed.projects.length) {
      return { version: RECENT_PROJECTS_VERSION, projects: kept, removed: [], cleaned: false };
    }
    await writeRecentProjectsAtomically(file, { version: RECENT_PROJECTS_VERSION, projects: kept }, verifyLock);
    return { version: RECENT_PROJECTS_VERSION, projects: kept, removed, cleaned: true };
  });
  const task = recentWriteQueue.then(run, run);
  recentWriteQueue = task.catch(() => {
  });
  return task;
}
function recordRecentProject({ projectDir, profileDir = null, projectId, slug, title, miyooHomeDir, pluginRoot } = {}) {
  const run = () => withRegistryLock(miyooHomeDir, async ({ verifyLock }) => {
    if (!projectDir || typeof projectDir !== "string" || !projectDir.trim()) return null;
    if (await isBuiltinExampleProject(projectDir, { pluginRoot })) return null;
    const resolvedProjectDir = await realpath2(projectDir).catch(() => path3.resolve(projectDir));
    if (await isBuiltinExampleProject(resolvedProjectDir, { pluginRoot })) return null;
    const resolvedProfileDir = profileDir ? await realpath2(profileDir).catch(() => path3.resolve(profileDir)) : null;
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
      } catch {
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
    const resolvedTitle = (typeof title === "string" && title.trim() ? title.trim() : null) ?? await readCanvasTitle(resolvedProjectDir) ?? matched?.title ?? path3.basename(resolvedProjectDir);
    const entry = {
      slug: resolvedSlug,
      projectId: resolvedProjectId,
      projectDir: resolvedProjectDir,
      profileDir: resolvedProfileDir,
      title: resolvedTitle,
      lastUsedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    const next = {
      version: RECENT_PROJECTS_VERSION,
      projects: [entry, ...rest].slice(0, MAX_RECENT_PROJECTS)
    };
    const file = recentProjectsFilePath(miyooHomeDir);
    await writeRecentProjectsAtomically(file, next, verifyLock);
    return entry;
  });
  const task = recentWriteQueue.then(run, run);
  recentWriteQueue = task.catch(() => {
  });
  return task;
}
async function waitForStop({ origin, port, pid, timeoutMs = 2500, miyooHomeDir }) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const [status, lockPresent] = await Promise.all([fetchServerStatus(origin), lockFileExists(port, miyooHomeDir)]);
    const alive = pid ? pidAlive(pid) : false;
    if (!status && !alive && !lockPresent) return true;
    await delay(50);
  }
  return false;
}
function statusMatchesTargetPort(status, targetPort) {
  if (!status || typeof status !== "object") return false;
  return status.port === targetPort;
}
async function stopLegacyProbeIfPresent(origin, miyooHomeDir) {
  const port = portFromOrigin(origin);
  const legacyLockPath = legacyProbeLockFilePath(miyooHomeDir);
  const legacyLockStat = await lstat2(legacyLockPath).catch(() => null);
  const legacyLock = legacyLockStat ? await readFile2(legacyLockPath, "utf8").then(JSON.parse).catch(() => null) : null;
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
      await unlink(legacyLockPath).catch(() => {
      });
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
      await unlink(legacyLockPath).catch(() => {
      });
    }
    return false;
  }
  if (!await isCanvasServerPid(portPid, { allowLegacyProbe: true })) {
    console.error(`[miyoo-control] \u62D2\u7EDD\u7EC8\u6B62\u975E\u753B\u5E03\u670D\u52A1\u8FDB\u7A0B: pid=${portPid}, port=${port}, \u4F9D\u636E=isCanvasServerPid \u4E3A\u5047`);
    if (legacyLockStat) await unlink(legacyLockPath).catch(() => {
    });
    return false;
  }
  console.error(`[miyoo-control] \u53D1\u9001 SIGTERM \u7EC8\u6B62\u65E7\u63A2\u9488\u670D\u52A1: pid=${portPid}, port=${port}, \u4F9D\u636E=isCanvasServerPid \u4E3A\u771F\u4E14\u7AEF\u53E3\u72B6\u6001\u8FD4\u56DE\u540C\u4E00 pid`);
  try {
    process.kill(portPid, "SIGTERM");
  } catch {
  }
  const deadline = performance.now() + 2500;
  while (performance.now() < deadline) {
    const stillAlive = pidAlive(portPid);
    const stillServing = Boolean(await localRequest(origin, "/status", { hostHeader: `127.0.0.1:${port}` })) || Boolean(await fetchServerStatus(origin));
    if (!stillAlive && !stillServing) {
      await unlink(legacyLockPath).catch(() => {
      });
      return true;
    }
    await delay(50);
  }
  if (!pidAlive(portPid)) {
    await unlink(legacyLockPath).catch(() => {
    });
    return true;
  }
  return false;
}
async function stopRunningServer({ origin, lock, port: explicitPort, miyooHomeDir } = {}) {
  const port = explicitPort ?? (origin ? portFromOrigin(origin) : Number.isInteger(lock?.port) ? lock.port : DEFAULT_SERVER_PORT);
  const primaryOrigin = origin ?? canvasOriginFor(port);
  let currentLock = lock && (lock.port === void 0 || lock.port === port) ? lock : await readServerLock(port, miyooHomeDir);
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
        try {
          process.kill(targetPid, "SIGTERM");
        } catch {
        }
        if (await waitForStop({ origin: targetOrigin, port, pid: targetPid, timeoutMs: 2500, miyooHomeDir })) {
          return true;
        }
        if (!pidAlive(targetPid) && !await fetchServerStatus(targetOrigin)) {
          await unlink(lockFilePath(port, miyooHomeDir)).catch(() => {
          });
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
      await unlink(lockFilePath(port, miyooHomeDir)).catch(() => {
      });
    }
  }
  return !await fetchServerStatus(targetOrigin) && !await lockFileExists(port, miyooHomeDir);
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
  pluginRoot
}) {
  const origin = canvasOriginFor(port);
  const miyooHomeDir = extraEnv.MIYOO_HOME ? path3.resolve(extraEnv.MIYOO_HOME) : void 0;
  let recordedEntry = null;
  let registryWarning = null;
  if (trackRecent && await hasValidCanvasProject(projectDir)) {
    try {
      recordedEntry = await recordRecentProject({
        projectDir,
        profileDir: profileDir ?? null,
        slug,
        title,
        miyooHomeDir,
        pluginRoot
      });
    } catch (error) {
      if (error?.code === "SLUG_CONFLICT") throw error;
      registryWarning = error?.message || String(error);
      console.error(`[miyoo-control] \u5199\u5165\u9879\u76EE\u767B\u8BB0\u8868\u5931\u8D25\uFF0C\u5DF2\u964D\u7EA7\u4E3A\u4EC5\u5185\u5B58\u767B\u8BB0: ${registryWarning}`);
    }
  }
  const [probe, lock, hasLockFile] = await Promise.all([
    probeServerStatusWithLegacyFallback(origin, port),
    readServerLock(port, miyooHomeDir),
    lockFileExists(port, miyooHomeDir)
  ]);
  const status = probe.status;
  const supportsMultiProject = Array.isArray(status?.projects);
  if (status?.ok && !probe.viaLegacyHost && statusMatchesTargetPort(status, port) && status.version === expectedVersion && supportsMultiProject) {
    const regHeaders = lock?.token ? { "X-Miyoo-Control-Token": lock.token } : {};
    const regRes = await localRequest(origin, "/api/projects/register", {
      method: "POST",
      headers: regHeaders,
      body: {
        projectDir,
        profileDir: profileDir ?? null,
        slug: recordedEntry?.slug ?? slug,
        title: recordedEntry?.title ?? title
      },
      timeoutMs: 2500
    });
    if (!regRes || regRes.status < 200 || regRes.status >= 300 || !regRes.json?.ok) {
      const reason = regRes?.json?.message || (regRes ? `HTTP ${regRes.status}` : "\u670D\u52A1\u65E0\u54CD\u5E94");
      throw new Error(`\u5411\u753B\u5E03\u670D\u52A1\u767B\u8BB0\u9879\u76EE\u5931\u8D25\uFF1A${reason}`);
    }
    const updatedStatus = await fetchServerStatus(origin) ?? status;
    return {
      action: "running",
      status: updatedStatus,
      origin,
      project: regRes.json.project,
      ...registryWarning && { registryWarning }
    };
  }
  let hadRunningServer = Boolean(status);
  if (status || hasLockFile) {
    const stopped = await stopRunningServer({ origin, lock, port, miyooHomeDir });
    if (!stopped) {
      throw new Error(`\u7AEF\u53E3 ${port} \u4E0A\u7684\u65E7\u753B\u5E03\u670D\u52A1\u672A\u54CD\u5E94\u5173\u95ED\u8BF7\u6C42`);
    }
  } else if (await stopLegacyProbeIfPresent(origin, miyooHomeDir)) {
    hadRunningServer = true;
  }
  const node = findSystemNode();
  const env = { ...process.env, ...extraEnv, ...node.env };
  if (!node.env.ELECTRON_RUN_AS_NODE) delete env.ELECTRON_RUN_AS_NODE;
  if (canvasDist) env.MIYOO_CANVAS_DIST = canvasDist;
  env.MIYOO_IDLE_MS ??= "300000";
  const args = [serverScript, "--project", projectDir, "--port", String(port), "--lock"];
  if (profileDir) args.push("--profile", profileDir);
  const safeCwd = resolveSafeCwd(projectDir);
  const child = spawn(node.cmd, args, { detached: true, stdio: "ignore", env, ...safeCwd ? { cwd: safeCwd } : {} });
  child.unref();
  const deadline = performance.now() + 6e3;
  while (performance.now() < deadline) {
    const next = await fetchServerStatus(origin);
    if (next?.ok) {
      return {
        action: hadRunningServer ? "repointed" : "started",
        status: next,
        origin,
        ...registryWarning && { registryWarning }
      };
    }
    await delay(50);
  }
  throw new Error("\u542F\u52A8\u753B\u5E03\u670D\u52A1\u8D85\u65F6\uFF1A" + origin);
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
function resolveUpdatePrecheck({ pluginKey, isDev = false, fromVersion = null, targetVersion = null } = {}) {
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
  execImpl,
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
      releaseError = error?.message ?? String(error);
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
        error: error?.message ?? releaseError ?? "check_failed",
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
import { readFile as readFile3 } from "node:fs/promises";
import path4 from "node:path";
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
    const content = await readFile3(path4.join(pluginRoot, "CHANGELOG.md"), "utf8");
    const entries = parseChangelogEntries(content);
    const current = entries.find((item) => item.version === currentVersion) ?? entries[0] ?? null;
    const history = entries.filter((item) => item !== current);
    return { current, history };
  } catch {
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
    return { ok: false, error: `\u542F\u52A8\u672C\u5730\u753B\u5E03\u670D\u52A1\u5931\u8D25\uFF1A${error?.message ?? error}` };
  }
}

// src/clipboard-helper.mjs
import { spawn as spawn2 } from "node:child_process";
function pipeToCommand(cmd, args, text, spawnImpl = spawn2, baseEnv = process.env) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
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
      finish({ ok: false, error: error?.message ?? String(error) });
      return;
    }
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 1e3) stderr += String(chunk);
    });
    child.on("error", (error) => {
      finish({ ok: false, error: error?.message ?? String(error) });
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
      finish({ ok: false, error: error?.message ?? String(error) });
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
  const commands = getClipboardCommands(platform);
  let lastError = "\u5F53\u524D\u7CFB\u7EDF\u4E0D\u652F\u6301\u526A\u8D34\u677F\u5199\u5165\u3002";
  for (const [cmd, args] of commands) {
    const res = await pipeToCommand(cmd, args, text, spawnImpl, baseEnv);
    if (res.ok) return { ok: true };
    if (res.error) lastError = res.error;
  }
  return { ok: false, error: `\u5199\u5165\u526A\u8D34\u677F\u5931\u8D25\uFF1A${lastError}` };
}

// src/main.mjs
var SERVER_PORT = DEFAULT_SERVER_PORT;
var CANVAS_ORIGIN = canvasOriginFor(SERVER_PORT);
var ORCA_FALLBACK = "/Applications/Orca.app/Contents/Resources/bin/orca";
var HERE = path5.dirname(fileURLToPath2(import.meta.url));
function resolvePluginRoot(here = HERE) {
  const parent = path5.resolve(here, "..");
  if (existsSync(path5.join(parent, "orca-plugin.json")) || existsSync(path5.join(parent, "packages", "mcp", "dist"))) {
    return parent;
  }
  const workspaceRoot = path5.resolve(here, "..", "..", "..");
  if (existsSync(path5.join(workspaceRoot, "orca-plugin.json")) || existsSync(path5.join(workspaceRoot, "packages", "mcp", "dist"))) {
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
var RUNTIME_ENTRYPOINTS = ["mcp-stdio.mjs", "guide.md", "schema", "server", "canvas-dist", "version.json"];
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
    await access(targetPath, constants3.R_OK);
    const info = await stat3(targetPath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}
async function copyDirFiles(srcDir, dstDir) {
  await mkdir2(dstDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const src = path5.join(srcDir, entry.name);
    const dst = path5.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirFiles(src, dst);
    } else if (entry.isFile()) {
      await copyFile(src, dst);
    }
  }
}
async function listRelativeFiles(dir, prefix = "", exclude = /* @__PURE__ */ new Set()) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (exclude.has(rel)) continue;
    const full = path5.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listRelativeFiles(full, rel, exclude));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files;
}
async function atomicSymlink(target, linkPath, type = void 0) {
  const dir = path5.dirname(linkPath);
  const name = path5.basename(linkPath);
  const tmpLink = path5.join(dir, `.link.tmp-${name}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  const existing = await lstat3(linkPath).catch(() => null);
  if (existing?.isSymbolicLink()) {
    const currentTarget = await readlink2(linkPath).catch(() => null);
    if (currentTarget === target) return;
  }
  await symlink(target, tmpLink, type);
  if (existing && !existing.isSymbolicLink()) {
    await rm(linkPath, { recursive: true, force: true });
  }
  try {
    await rename2(tmpLink, linkPath);
  } catch (error) {
    await rm(tmpLink, { force: true }).catch(() => {
    });
    throw error;
  }
}
async function cleanupRuntimeLeftovers(runtime, activeReleaseName, {
  keepReleases = DEFAULT_KEEP_RELEASES,
  releaseMaxAgeMs = DEFAULT_RELEASE_MAX_AGE_MS
} = {}) {
  const now = Date.now();
  const topEntries = await readdir(runtime, { withFileTypes: true }).catch(() => []);
  for (const entry of topEntries) {
    const ownerPid = parseTempRuntimeOwnerPid(entry.name);
    if (!ownerPid) continue;
    const full = path5.join(runtime, entry.name);
    const info = await lstat3(full).catch(() => null);
    if (!info) continue;
    if (!pidAlive(ownerPid) || now - info.mtimeMs > 5e3) {
      await rm(full, { recursive: true, force: true }).catch(() => {
      });
    }
  }
  const releasesDir = path5.join(runtime, "releases");
  const activeTarget = await readlink2(path5.join(runtime, "current")).catch(() => null);
  const activeFromLink = activeTarget ? path5.basename(activeTarget) : activeReleaseName;
  const releases = await readdir(releasesDir, { withFileTypes: true }).catch(() => []);
  const releaseEntries = [];
  for (const entry of releases) {
    if (!entry.isDirectory()) continue;
    const full = path5.join(releasesDir, entry.name);
    const info = await lstat3(full).catch(() => null);
    if (!info) continue;
    releaseEntries.push({ name: entry.name, full, mtimeMs: info.mtimeMs });
  }
  releaseEntries.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  const recentNames = new Set(releaseEntries.slice(0, Math.max(0, keepReleases)).map((item) => item.name));
  for (const item of releaseEntries) {
    if (item.name === activeReleaseName || item.name === activeFromLink) continue;
    if (recentNames.has(item.name)) continue;
    if (now - item.mtimeMs >= releaseMaxAgeMs) {
      await rm(item.full, { recursive: true, force: true }).catch(() => {
      });
    }
  }
}
async function ensureRuntimeDropped(pluginRoot = PLUGIN_ROOT, options = {}) {
  const runtime = runtimeDir();
  const mcpDist = path5.join(pluginRoot, "packages", "mcp", "dist");
  const serverDist = path5.join(pluginRoot, "packages", "server", "dist");
  const canvasDist = path5.join(pluginRoot, "packages", "canvas", "dist");
  const manifestPath = path5.join(mcpDist, "runtime-manifest.json");
  const manifest = await readFile4(manifestPath, "utf8").then(JSON.parse).catch(() => null);
  const targetVersion = options.version ?? manifest?.version ?? RUNTIME_VERSION;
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
  const versionFile = path5.join(runtime, "version.json");
  const currentLink = path5.join(runtime, "current");
  let installedVersion = null;
  try {
    installedVersion = JSON.parse(await readFile4(versionFile, "utf8")).version;
  } catch {
  }
  const currentStat = await lstat3(currentLink).catch(() => null);
  const allPresent = hasSchemaFiles && hasServerSchemaFiles && Boolean(currentStat?.isSymbolicLink()) && (await Promise.all(requiredRelatives.map((rel) => existsNonEmptyReadable(path5.join(runtime, rel))))).every(Boolean);
  if (installedVersion === targetVersion && allPresent) {
    return { runtime, updated: false, version: targetVersion };
  }
  await mkdir2(runtime, { recursive: true });
  const releasesDir = path5.join(runtime, "releases");
  await mkdir2(releasesDir, { recursive: true });
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const safeVer = String(targetVersion).replace(/[^a-zA-Z0-9._-]+/g, "_") || "v0";
  const releaseName = `${safeVer}-${token}`;
  const stagingDir = path5.join(runtime, `.staging-${token}`);
  const releaseDir = path5.join(releasesDir, releaseName);
  try {
    await mkdir2(stagingDir, { recursive: true });
    await Promise.all([
      copyFile(path5.join(mcpDist, "mcp-stdio.mjs"), path5.join(stagingDir, "mcp-stdio.mjs")),
      copyFile(path5.join(mcpDist, "guide.md"), path5.join(stagingDir, "guide.md")),
      ...manifest ? [copyFile(manifestPath, path5.join(stagingDir, "runtime-manifest.json"))] : [],
      copyDirFiles(path5.join(mcpDist, "schema"), path5.join(stagingDir, "schema")),
      copyDirFiles(serverDist, path5.join(stagingDir, "server")),
      copyDirFiles(canvasDist, path5.join(stagingDir, "canvas-dist"))
    ]);
    const checks = await Promise.all(requiredRelatives.map(async (rel) => ({
      rel,
      ok: await existsNonEmptyReadable(path5.join(stagingDir, rel))
    })));
    const missing = checks.filter((item) => !item.ok).map((item) => item.rel);
    if (missing.length) {
      throw new Error(`\u8FD0\u884C\u65F6\u843D\u76D8\u6821\u9A8C\u5931\u8D25\uFF0C\u7F3A\u5C11\u6216\u4E3A\u7A7A\u7684\u6587\u4EF6: ${missing.join(", ")}`);
    }
    await writeFile2(
      path5.join(stagingDir, "version.json"),
      JSON.stringify({ version: targetVersion, release: releaseName, pluginRoot: path5.resolve(pluginRoot) }, null, 2) + "\n",
      "utf8"
    );
    await rename2(stagingDir, releaseDir);
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {
    });
    throw error;
  }
  const symlinkType = process.platform === "win32" ? "junction" : void 0;
  const tmpCurrent = path5.join(runtime, `.current.tmp-${token}`);
  try {
    await symlink(path5.join("releases", releaseName), tmpCurrent, symlinkType);
    await rename2(tmpCurrent, currentLink);
  } catch (error) {
    await rm(tmpCurrent, { force: true }).catch(() => {
    });
    throw error;
  }
  for (const name of RUNTIME_ENTRYPOINTS) {
    const target = path5.join("current", name);
    const linkType = process.platform === "win32" && !name.includes(".") ? "junction" : void 0;
    await atomicSymlink(target, path5.join(runtime, name), linkType);
  }
  await cleanupRuntimeLeftovers(runtime, releaseName, { keepReleases, releaseMaxAgeMs });
  return { runtime, updated: true, version: targetVersion, release: releaseName };
}
async function resolveProfileIfPresent(projectRoot, miyooHomeDir) {
  const projectId = projectIdFor(projectRoot);
  const profileDir = profileDirFor(projectId, miyooHomeDir);
  const entry = await lstat3(path5.join(profileDir, "profile.json")).catch(() => null);
  return entry?.isFile() ? profileDir : null;
}
async function resolveEffectiveProfile(candidateProfileDir, projectRoot, miyooHomeDir) {
  if (candidateProfileDir) {
    const entry = await lstat3(path5.join(candidateProfileDir, "profile.json")).catch(() => null);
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
  const entry = await lstat3(path5.join(projectRoot, "canvas", "canvas.json")).catch(() => null);
  return Boolean(entry?.isFile());
}
async function readActiveWorkspace(orca) {
  try {
    const ctx = await orca.host.call("workspace.readContext", {});
    if (!ctx?.workspaceId) return null;
    const listed = await orca.host.call("workspace.list", {}).catch(() => null);
    const match = listed?.workspaces?.find((ws) => ws.id === ctx.workspaceId);
    return {
      workspaceId: ctx.workspaceId,
      branch: ctx.branch,
      displayName: ctx.displayName,
      path: match && (!match.hostId || match.hostId === "local") ? match.path : null
    };
  } catch {
    return null;
  }
}
async function resolveInitialTarget(orca, pluginRoot, port = SERVER_PORT, miyooHomeDir) {
  try {
    await cleanRecentProjects({ miyooHomeDir, pluginRoot });
  } catch (error) {
    const message = `\u6E05\u7406\u9879\u76EE\u767B\u8BB0\u8868\u5931\u8D25\uFF0C\u5DF2\u8DF3\u8FC7\u7EE7\u7EED\u542F\u52A8: ${error?.message ?? error}`;
    orca?.log?.(message);
    console.warn(`[miyoo-worker] ${message}`);
  }
  const origin = canvasOriginFor(port);
  const ws = await readActiveWorkspace(orca);
  if (ws?.path) {
    const location = await resolveProjectLocation(ws.path).catch(() => null);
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
    path5.join(pluginRoot, "assets", "starter-project"),
    path5.join(pluginRoot, "packages", "server", "test", "fixtures", "schema-v0"),
    path5.join(pluginRoot, "examples", "schema-v0")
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
  const scopedHome = extraEnv.MIYOO_HOME ? path5.resolve(extraEnv.MIYOO_HOME) : miyooHome();
  const scopedEnv = { MIYOO_HOME: scopedHome, ...extraEnv };
  async function ensureServerRunning() {
    const target = await resolveInitialTarget(orca, pluginRoot, port, scopedHome);
    if (!target) return { action: "skipped", origin, status: await fetchServerStatus(origin) };
    return ensureProjectServer({
      projectDir: target.projectDir,
      profileDir: target.profileDir,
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
    const label = count > 1 ? `${count} \u4E2A\u9879\u76EE` : status?.projectDir ? path5.basename(status.projectDir) : "idle";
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
        orca.log?.(`statusBar.update failed: ${error?.message ?? error}`);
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
  const last = attempts[attempts.length - 1] ?? { ok: false, code: "ENOENT", stdout: "", stderr: "orca not found" };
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
    return { pluginKey: info.pluginKey, fromEnv: false, info };
  }
  return { pluginKey: DEFAULT_PLUGIN_KEY, fromEnv: false, info: null };
}
async function readUpdateReceipt(receiptPath, { currentVersion = RUNTIME_VERSION, hasUpdate = false } = {}) {
  try {
    const raw = await readFile4(receiptPath, "utf8");
    const data = JSON.parse(raw);
    return normalizeUpdateReceipt(data, { currentVersion, hasUpdate });
  } catch {
    return null;
  }
}
async function activate(orca) {
  const runtimeInfo = await ensureRuntimeDropped(PLUGIN_ROOT);
  const serverScript = path5.join(runtimeInfo.runtime, "server", "server.mjs");
  const canvasDist = path5.join(runtimeInfo.runtime, "canvas-dist");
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
  const receiptPath = path5.join(miyooHome(), "plugin-update-receipt.json");
  const controller = createServerController({
    orca,
    pluginRoot: PLUGIN_ROOT,
    port: SERVER_PORT,
    serverScript,
    canvasDist,
    expectedVersion: runtimeInfo.version,
    getUpdateState: () => remoteState
  });
  async function buildPanelState(statusOverride = null) {
    const status = statusOverride ?? await fetchServerStatus(CANVAS_ORIGIN);
    if (!pluginInfoCache) {
      pluginInfoCache = await resolveInstalledPluginInfo().catch(() => null);
    }
    const receipt = await readUpdateReceipt(receiptPath, {
      currentVersion: RUNTIME_VERSION,
      hasUpdate: Boolean(remoteState.hasUpdate)
    });
    const activeUpdating = updateInFlight || receipt?.status === "running";
    return {
      currentVersion: RUNTIME_VERSION,
      pluginKey: process.env.ORCA_PLUGIN_KEY?.trim() || pluginInfoCache?.pluginKey || DEFAULT_PLUGIN_KEY,
      isDev: Boolean(pluginInfoCache?.isDev),
      server: {
        ok: Boolean(status?.ok),
        port: SERVER_PORT,
        origin: CANVAS_ORIGIN,
        version: status?.version ?? null,
        projectDir: status?.projectDir ?? null,
        projectName: status?.projectDir ? path5.basename(status.projectDir) : null,
        projects: Array.isArray(status?.projects) ? status.projects : []
      },
      remote: { ...remoteState },
      updating: activeUpdating,
      receipt,
      changelog: {
        current: changelogData.current,
        history: changelogData.history,
        remote: remoteState.notes ? categorizeReleaseNotes(remoteState.notes) : null
      }
    };
  }
  async function notifyPanelState(statusOverride = null) {
    if (!orca?.panels?.post) return;
    try {
      const payload = await buildPanelState(statusOverride);
      await orca.panels.post("miyoo.stateChanged", payload);
    } catch (error) {
      orca.log?.(`panels.post failed: ${error?.message ?? error}`);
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
          remoteState.latestVersion = res.version;
          remoteState.latestTag = res.tag;
          remoteState.notes = res.notes ?? "";
          remoteState.releaseUrl = res.url ?? null;
          remoteState.source = res.source ?? null;
          remoteState.hasUpdate = Boolean(res.hasUpdate);
          remoteState.error = null;
        } else {
          remoteState.error = res.error ?? "check_failed";
        }
      } catch (error) {
        remoteState.error = error?.message ?? String(error);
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
  try {
    await controller.ensureServerRunning();
  } catch (error) {
    orca.log(`initial server start failed: ${error?.message ?? error}`);
  }
  await controller.refreshStatusBar();
  const heartbeat = setInterval(async () => {
    try {
      await controller.checkAndRestartIfNeeded();
      await controller.refreshStatusBar();
    } catch (error) {
      orca.log(`heartbeat error: ${error?.message ?? error}`);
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
        res = await runOrcaCli(["plugin", "open", info.pluginKey, "--panel", "miyoo-status", "--json"]);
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
      const location = await resolveProjectLocation(workspace.path).catch(() => null);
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
    orca.panels.handle("miyoo.copyText", async (input) => {
      const text = typeof input?.text === "string" ? input.text : "";
      return writeClipboardText(text);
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
      const initialReceipt = {
        status: "running",
        pluginKey: resolved.pluginKey,
        fromVersion: RUNTIME_VERSION,
        targetVersion,
        startedAt: Date.now()
      };
      await mkdir2(path5.dirname(receiptPath), { recursive: true });
      await writeFile2(receiptPath, JSON.stringify(initialReceipt, null, 2) + "\n", "utf8");
      await notifyPanelState();
      try {
        const launch = buildUpdateRunnerLaunch({
          pluginKey: resolved.pluginKey,
          receiptPath,
          fromVersion: RUNTIME_VERSION,
          targetVersion
        });
        const child = spawn3(launch.cmd, launch.args, launch.spawnOpts);
        child.unref();
        const deadline = Date.now() + 2e4;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          const current = await readUpdateReceipt(receiptPath, {
            currentVersion: RUNTIME_VERSION,
            hasUpdate: Boolean(remoteState.hasUpdate)
          });
          if (current && current.status !== "running") {
            return current;
          }
        }
        return await readUpdateReceipt(receiptPath, {
          currentVersion: RUNTIME_VERSION,
          hasUpdate: Boolean(remoteState.hasUpdate)
        }) ?? initialReceipt;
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
  runnerScript = path5.join(HERE, "update-runner.mjs"),
  pluginKey,
  receiptPath,
  fromVersion = RUNTIME_VERSION,
  targetVersion = null,
  preferredCwd
} = {}) {
  const node = findNode();
  const env = { ...baseEnv, ...node.env };
  if (!node.env?.ELECTRON_RUN_AS_NODE) delete env.ELECTRON_RUN_AS_NODE;
  const args = [
    runnerScript,
    "--plugin-key",
    pluginKey,
    "--receipt",
    receiptPath,
    "--from",
    fromVersion
  ];
  if (targetVersion) {
    args.push("--target", targetVersion);
  }
  const safeCwd = resolveSafeCwd(preferredCwd);
  return {
    cmd: node.cmd,
    args,
    spawnOpts: {
      detached: true,
      stdio: "ignore",
      env,
      ...safeCwd ? { cwd: safeCwd } : {}
    }
  };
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
  buildUpdateRunnerLaunch,
  createServerController,
  deactivate,
  activate as default,
  ensureRuntimeDropped,
  parseTempRuntimeOwnerPid,
  resolveInitialTarget,
  resolvePluginRoot,
  runExec,
  runOrcaCli
};
