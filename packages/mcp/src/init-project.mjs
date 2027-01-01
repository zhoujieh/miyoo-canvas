// @ts-check
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isValidProjectUuid, patch, read, SCHEMA_VERSION, validate, write } from '@miyoo/schema';
import { ignoreExpectedError, isExpectedErrorCode } from '@miyoo/schema/errors';
import {
  allocateSlugInList,
  canvasOriginFor,
  ensureProjectServer,
  isBuiltinExampleProject,
  migrateLegacyReviewMedia,
  readRecentProjects,
  samePath,
  syncRecentProjectUuid,
} from '@miyoo/server/control';
import { recordLayoutWriteJournal } from '@miyoo/server/layout-guard';
import {
  assertSafeExistingTarget,
  assertSafeRelativeSubpath,
  DEFAULT_SERVER_PORT,
  isValidSlug,
  profileDirFor,
  projectIdFor,
  resolveProjectLocation,
  within,
} from '@miyoo/server/project-location';
import { logMcpStderr } from './stderr-log.mjs';
import {
  inferServiceFromPackageJson,
  inferWebServicesFromProject,
  MISSING_PATH_CODES,
  pathStatIfSafe,
  SURFACE_SKIP_DIRS,
} from './init-web-services.mjs';
import { validateServiceLoginFields } from './tools/service-login-fields.mjs';

export { inferServiceFromPackageJson, inferWebServicesFromProject };

const MINIAPP_SCRIPT_RE = /\b(?:taro|uni|mp-weixin|weapp)\b/i;
const CANVAS_GITIGNORE_ENTRIES = Object.freeze(['*.lock', '.miyoo-*', '*.bak.v*']);

/**
 * 确保 `<project>/canvas/.gitignore` 忽略临时锁文件、写盘临时文件与升级备份文件。
 * 保留已有内容，仅幂等追加缺失规则；若目标是符号链接则跳过。
 * @param {string} descDir
 */
export async function ensureCanvasGitignore(descDir) {
  const gitignorePath = path.join(descDir, '.gitignore');
  const existingStat = await ignoreExpectedError(() => lstat(gitignorePath), MISSING_PATH_CODES, null);
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) return false;
  const existingText = existingStat ? await readFile(gitignorePath, 'utf8') : '';
  const existingLines = new Set(existingText.split(/\r?\n/).map(line => line.trim()).filter(Boolean));
  const missing = CANVAS_GITIGNORE_ENTRIES.filter(entry => !existingLines.has(entry));
  if (existingStat && missing.length === 0) return false;
  const prefix = existingText.length > 0 && !existingText.endsWith('\n') ? `${existingText}\n` : existingText;
  const header = existingStat ? '' : '# MiYoo Canvas 运行态临时与锁文件（自动维护）\n';
  await writeFile(gitignorePath, `${prefix}${header}${missing.join('\n')}\n`, 'utf8');
  return true;
}

/** @param {string} filePath */
async function hasJsonWithPagesArray(filePath) {
  const entry = await pathStatIfSafe(filePath);
  if (!entry || !entry.isFile()) return false;
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8'));
    return Array.isArray(parsed?.pages);
  } catch (error) {
    if (!isExpectedErrorCode(error, MISSING_PATH_CODES) && !(error instanceof SyntaxError)) {
      logMcpStderr('读取 pages 配置 JSON 失败', error);
    }
    return false;
  }
}

/** @param {string} dir */
async function hasMiniappScript(dir) {
  const pkgPath = path.join(dir, 'package.json');
  const entry = await pathStatIfSafe(pkgPath);
  if (!entry || !entry.isFile()) return false;
  try {
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
    const scripts = pkg?.scripts;
    if (!scripts || typeof scripts !== 'object') return false;
    return Object.values(scripts).some(cmd => typeof cmd === 'string' && MINIAPP_SCRIPT_RE.test(cmd));
  } catch (error) {
    if (!isExpectedErrorCode(error, MISSING_PATH_CODES) && !(error instanceof SyntaxError)) {
      logMcpStderr('读取小程序脚本配置失败', error);
    }
    return false;
  }
}

/**
 * @param {string} projectRoot
 * @param {string} dir
 * @param {(surface: string, hit: string) => void} record
 */
async function scanDirForSurfaces(projectRoot, dir, record) {
  const rel = path.relative(projectRoot, dir).replaceAll('\\', '/');
  /** @param {string} name */
  const labelOf = name => (rel ? `${rel}/${name}` : name);
  const entries = await ignoreExpectedError(() => readdir(dir, { withFileTypes: true }), MISSING_PATH_CODES, /** @type {import('node:fs').Dirent[]} */ ([]));
  const entryNames = new Set();
  for (const item of entries) {
    if (item.isSymbolicLink()) continue;
    entryNames.add(item.name);
    if (/\.(?:xcodeproj|xcworkspace)$/i.test(item.name)) {
      record('ios', labelOf(item.name));
    }
  }

  // Web
  if (entryNames.has('package.json')) {
    const webSvc = await inferServiceFromPackageJson(dir);
    if (webSvc) record('web', labelOf(webSvc.detectedFrom));
    if (await hasMiniappScript(dir)) record('miniapp', labelOf('package.json'));
  }

  // MiniApp
  if (entryNames.has('project.config.json')) record('miniapp', labelOf('project.config.json'));
  if (entryNames.has('project.swan.json')) record('miniapp', labelOf('project.swan.json'));
  if (entryNames.has('app.json') && await hasJsonWithPagesArray(path.join(dir, 'app.json'))) {
    record('miniapp', labelOf('app.json'));
  }

  // iOS (Info.plist inside ios/ or direct child app dir)
  if (rel === 'ios' || rel.endsWith('/ios')) {
    if (entryNames.has('Info.plist')) record('ios', labelOf('Info.plist'));
    for (const item of entries) {
      if (!item.isDirectory() || item.isSymbolicLink() || item.name.startsWith('.') || SURFACE_SKIP_DIRS.has(item.name)) continue;
      const plistStat = await pathStatIfSafe(path.join(dir, item.name, 'Info.plist'));
      if (plistStat?.isFile()) record('ios', labelOf(`${item.name}/Info.plist`));
    }
  }

  // Android
  if (entryNames.has('settings.gradle')) record('android', labelOf('settings.gradle'));
  if (entryNames.has('settings.gradle.kts')) record('android', labelOf('settings.gradle.kts'));
  if (rel === 'android' && (entryNames.has('build.gradle') || entryNames.has('build.gradle.kts'))) {
    record('android', labelOf(entryNames.has('build.gradle') ? 'build.gradle' : 'build.gradle.kts'));
  }
  const manifestStat = await pathStatIfSafe(path.join(dir, 'app', 'src', 'main', 'AndroidManifest.xml'));
  if (manifestStat?.isFile()) record('android', labelOf('app/src/main/AndroidManifest.xml'));

  // HarmonyOS
  if (entryNames.has('build-profile.json5')) record('harmony', labelOf('build-profile.json5'));
  if (entryNames.has('oh-package.json5')) record('harmony', labelOf('oh-package.json5'));
  const appJson5Stat = await pathStatIfSafe(path.join(dir, 'AppScope', 'app.json5'));
  if (appJson5Stat?.isFile()) record('harmony', labelOf('AppScope/app.json5'));
}

/**
 * 扫描项目根目录及一层非隐藏子目录，自动识别包含的端类型（web / miniapp / ios / android / harmony）。
 */
/** @param {string} projectRoot */
export async function detectProjectSurfaces(projectRoot) {
  /** @type {Record<string, string[]>} */
  const evidence = {};
  /** @param {string} surface
   * @param {string} hit */
  const record = (surface, hit) => {
    evidence[surface] ??= [];
    if (!evidence[surface].includes(hit)) evidence[surface].push(hit);
  };

  await scanDirForSurfaces(projectRoot, projectRoot, record);

  const rootEntries = await ignoreExpectedError(() => readdir(projectRoot, { withFileTypes: true }), MISSING_PATH_CODES, /** @type {import('node:fs').Dirent[]} */ ([]));
  for (const item of rootEntries) {
    if (!item.isDirectory() || item.isSymbolicLink() || item.name.startsWith('.') || SURFACE_SKIP_DIRS.has(item.name)) {
      continue;
    }
    await scanDirForSurfaces(projectRoot, path.join(projectRoot, item.name), record);
  }

  const ordered = ['web', 'miniapp', 'ios', 'android', 'harmony'];
  const surfaces = ordered.filter(s => Array.isArray(evidence[s]) && evidence[s].length > 0);
  return { surfaces, evidence };
}

const MINIAPP_PREVIEW_SCRIPT_RE = /(?:dev:h5|dev:weapp|dev:mp|wxa-runner|wxa.*preview|taro|uni)/i;

/** @param {string} dir
 * @param {string} projectRoot */
async function inferMiniappServiceFromDir(dir, projectRoot) {
  const pkgPath = path.join(dir, 'package.json');
  const entry = await pathStatIfSafe(pkgPath);
  if (!entry || !entry.isFile()) return null;
  let pkg;
  try {
    pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  } catch {
    return null;
  }
  const scripts = pkg?.scripts;
  if (!scripts || typeof scripts !== 'object') return null;
  for (const [scriptName, cmd] of Object.entries(scripts)) {
    if (typeof cmd !== 'string' || !cmd.trim()) continue;
    if (!MINIAPP_PREVIEW_SCRIPT_RE.test(scriptName) && !MINIAPP_PREVIEW_SCRIPT_RE.test(cmd)) continue;
    const explicit =
      /(?:--port|-p)[=\s]+(\d{2,5})\b/.exec(cmd) ??
      /\bPORT=(\d{2,5})\b/.exec(cmd) ??
      /https?:\/\/(?:localhost|127\.0\.0\.1):(\d{2,5})\b/i.exec(cmd);
    const port = explicit ? Number(explicit[1]) : (/\btaro\b/i.test(cmd) ? 10086 : /\buni\b/i.test(cmd) ? 5173 : null);
    if (!port || port <= 0 || port > 65535) continue;
    const rel = path.relative(projectRoot, dir).replaceAll('\\', '/');
    return {
      id: 'miniapp',
      origin: `http://127.0.0.1:${port}`,
      label: rel ? `小程序本地预览 (${rel})` : '小程序本地预览',
      command: `npm run ${scriptName}`,
      detectedFrom: `${rel ? rel + '/' : ''}package.json scripts.${scriptName}`,
    };
  }
  return null;
}

/**
 * 扫描项目根目录及一层非隐藏子目录，探测可多画板并发预览的小程序本地开发服。
 */
/** @param {string} projectRoot */
export async function inferMiniappServiceFromProject(projectRoot) {
  const rootHit = await inferMiniappServiceFromDir(projectRoot, projectRoot);
  if (rootHit) return rootHit;
  const entries = await ignoreExpectedError(() => readdir(projectRoot, { withFileTypes: true }), MISSING_PATH_CODES, /** @type {import('node:fs').Dirent[]} */ ([]));
  for (const item of entries) {
    if (!item.isDirectory() || item.isSymbolicLink() || item.name.startsWith('.') || SURFACE_SKIP_DIRS.has(item.name)) continue;
    const hit = await inferMiniappServiceFromDir(path.join(projectRoot, item.name), projectRoot);
    if (hit) return hit;
  }
  return null;
}

/** @param {Record<string, any>} args */
function normalizeServices(args) {
  if (Array.isArray(args.services) && args.services.length) {
    return args.services.map((/** @type {any} */ svc, /** @type {number} */ index) => {
      validateServiceLoginFields(svc, `services[${index}]`);
      return {
        id: svc.id ?? (index === 0 ? 'web' : `svc-${index + 1}`),
        origin: svc.origin,
        ...(svc.label !== undefined && { label: svc.label }),
        ...(svc.command !== undefined && { command: svc.command }),
        ...(svc.proxy !== undefined && { proxy: svc.proxy }),
        ...(svc.shareCookies !== undefined && { shareCookies: svc.shareCookies }),
        ...(svc.loginPath !== undefined && svc.loginPath !== null && { loginPath: svc.loginPath }),
        ...(svc.loggedInCookie !== undefined && svc.loggedInCookie !== null && { loggedInCookie: svc.loggedInCookie }),
      };
    });
  }
  const singleOrigin = args.serviceOrigin ?? args.serviceUrl;
  if (singleOrigin) {
    return [{
      id: args.serviceId ?? 'web',
      origin: singleOrigin,
    }];
  }
  return null;
}

/** @param {string} file */
async function fileExists(file) {
  const entry = await lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!entry) return false;
  if (!entry.isFile() || entry.isSymbolicLink()) {
    throw new Error('目标文件不是普通文件或存在符号链接：' + file);
  }
  return true;
}

const workspacePackages = [
  'packages/schema',
  'packages/canvas',
  'packages/server',
  'packages/mcp',
];

const repoPackageNames = new Set(['miyoo-canvas', 'miyoo-ux-canvas']);

/**
 * 判断目标目录是否为 MiYoo 自身源码仓库根目录（通过包名与工作区结构判定，不写死任何本机路径）。
 */
/** @param {string} dir */
export async function isMiyooSourceRepoRoot(dir) {
  if (!dir) return false;
  const pkgPath = path.join(dir, 'package.json');
  const pkgStat = await ignoreExpectedError(() => lstat(pkgPath), MISSING_PATH_CODES, null);
  if (!pkgStat || !pkgStat.isFile() || pkgStat.isSymbolicLink()) return false;
  let pkg;
  try {
    pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  } catch {
    return false;
  }
  if (!repoPackageNames.has(pkg?.name)) return false;
  if (!Array.isArray(pkg.workspaces)) return false;
  for (const ws of workspacePackages) {
    if (!pkg.workspaces.includes(ws)) return false;
    const wsPkgStat = await ignoreExpectedError(() => lstat(path.join(dir, ws, 'package.json')), MISSING_PATH_CODES, null);
    if (!wsPkgStat || !wsPkgStat.isFile() || wsPkgStat.isSymbolicLink()) return false;
  }
  return true;
}

/** @param {string} mainRoot @param {{ surfaces: string[] }} detected @param {boolean} hasNonWebSurface */
async function inferInitialServices(mainRoot, detected, hasNonWebSurface) {
  const webResult = await inferWebServicesFromProject(mainRoot);
  const inferred = webResult.selected;
  const inferredCandidates = webResult.candidates.length > 1 ? webResult.candidates : null;
  const inferredMiniapp = detected.surfaces.includes('miniapp') ? await inferMiniappServiceFromProject(mainRoot) : null;
  const inferredList = [];
  if (inferred) inferredList.push({ id: inferred.id, origin: inferred.origin, command: inferred.command });
  if (inferredMiniapp && (!inferred || inferredMiniapp.origin !== inferred.origin || inferredMiniapp.id !== inferred.id)) {
    inferredList.push({ id: inferredMiniapp.id, origin: inferredMiniapp.origin, label: inferredMiniapp.label, command: inferredMiniapp.command });
  }
  let warning = null;
  if (inferredCandidates) {
    const summary = inferredCandidates.map(c => `${c.dir}（${c.origin}，${c.command}）`).join('、');
    warning = `检测到多个子目录包含 Web 开发服务：${summary}。未自动盲选，请向用户确认或调用 miyoo_configure_service({ serviceId, origin, confirm: true }) 单步落盘目标本机服务。`;
  } else if (!inferredList.length && !hasNonWebSurface) {
    warning = '未能从 package.json 推断出项目本地开发服务端口，请向用户确认或通过服务地址参数补充登记（例如 http://127.0.0.1:5173）。';
  }
  return { inferred, inferredCandidates, services: inferredList.length ? inferredList : null, warning };
}

/** @param {{ mainRoot: string, descDir: string, profileDir: string, profileFile: string, canvasFile: string, layoutFile: string, hasProfile: boolean, profileRead: { data: Record<string, unknown>, etag: string } | null, profileData: Record<string, unknown>, initialSlug: string, hasCanvas: boolean, canvasRead: { data: Record<string, unknown>, etag: string } | null, canvasData: Record<string, unknown>, hasLayout: boolean, layoutData: Record<string, unknown>, created: { profile: boolean, canvas: boolean, layout: boolean }, isBuiltinExample?: boolean, miyooHomeDir?: string }} opts */
async function writeInitialProjectFiles({
  mainRoot, descDir, profileDir, profileFile, canvasFile, layoutFile,
  hasProfile, profileRead, profileData, initialSlug,
  hasCanvas, canvasRead, canvasData, hasLayout, layoutData, created,
  isBuiltinExample = false, miyooHomeDir,
}) {
  await mkdir(descDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });
  if (!isBuiltinExample) await ensureCanvasGitignore(descDir);
  if (!hasProfile) {
    await write(profileFile, profileData, { expectedEtag: null });
    created.profile = true;
  } else if (profileRead && profileRead.data.slug !== initialSlug) {
    await patch(profileFile, (/** @type {Record<string, unknown>} */ draft) => { draft.slug = initialSlug; }, { expectedEtag: profileRead.etag });
  }
  if (!hasCanvas) {
    await write(canvasFile, canvasData, { expectedEtag: null, ensureProjectUuid: true });
    created.canvas = true;
  } else if (!isBuiltinExample && canvasRead && !isValidProjectUuid(canvasRead.data?.projectUuid)) {
    let backfilledUuid = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const current = attempt === 0 ? canvasRead : await read(canvasFile);
      if (isValidProjectUuid(current?.data?.projectUuid)) {
        backfilledUuid = current.data.projectUuid.trim().toLowerCase();
        break;
      }
      try {
        const saved = await patch(canvasFile, () => {}, { expectedEtag: current?.etag ?? null, ensureProjectUuid: true });
        const nextUuid = /** @type {Record<string, unknown>} */ (saved?.data)?.projectUuid;
        if (isValidProjectUuid(nextUuid)) backfilledUuid = nextUuid.trim().toLowerCase();
        break;
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ETAG_CONFLICT' && attempt < 5) continue;
        throw error;
      }
    }
    if (backfilledUuid) {
      try {
        await migrateLegacyReviewMedia(descDir, { projectUuid: backfilledUuid, profileDir, homeDir: miyooHomeDir ?? null });
      } catch (error) {
        logMcpStderr('迁移旧评审媒体失败', error);
      }
      try {
        await syncRecentProjectUuid({ projectDir: mainRoot, projectUuid: backfilledUuid, miyooHomeDir });
      } catch (error) {
        logMcpStderr('同步登记表 projectUuid 失败', error);
      }
    }
  }
  if (!hasLayout) {
    const written = await write(layoutFile, layoutData, { expectedEtag: null });
    await recordLayoutWriteJournal(profileDir, written.etag, 'mcp');
    created.layout = true;
  }
}

/**
 * @param {{
 *   workspaceRoot: string,
 *   serverOrigin: string,
 *   serverScript?: string,
 *   canvasDist?: string,
 *   args?: Record<string, any>,
 *   miyooHomeDir?: string,
 *   ensureServer?: any,
 * }} params
 */
export async function initProject({
  workspaceRoot,
  serverOrigin,
  serverScript,
  canvasDist,
  args = {},
  miyooHomeDir,
  ensureServer = ensureProjectServer,
}) {
  let targetBase = workspaceRoot;
  if (args.project !== undefined) {
    targetBase = await assertSafeRelativeSubpath(workspaceRoot, args.project);
  }
  if (args.canvasDir !== undefined) {
    await assertSafeRelativeSubpath(targetBase, args.canvasDir, { exactName: 'canvas' });
  }

  const location = await resolveProjectLocation(targetBase, { preferNearestCanvas: false });
  const mainRoot = location.root;
  if (await isMiyooSourceRepoRoot(mainRoot) || await isMiyooSourceRepoRoot(targetBase)) {
    throw new Error(
      '拒绝将 MiYoo 自身源码仓库根目录初始化为画布项目；请切换到业务项目目录，或使用 npm run preview -- --project <本地项目目录> 挂载项目。',
    );
  }
  const projectId = projectIdFor(mainRoot);
  const profileDir = profileDirFor(projectId, miyooHomeDir);
  if (within(mainRoot, profileDir)) {
    throw new Error('本机配置目录不得位于项目仓内');
  }

  const descDir = path.join(mainRoot, 'canvas');
  await assertSafeExistingTarget(mainRoot, descDir, { expectDir: true });
  const canvasFile = path.join(descDir, 'canvas.json');
  const layoutFile = path.join(descDir, 'layout.json');
  const profileFile = path.join(profileDir, 'profile.json');
  await assertSafeExistingTarget(mainRoot, canvasFile, { expectFile: true });
  await assertSafeExistingTarget(mainRoot, layoutFile, { expectFile: true });
  for (const candidate of [path.dirname(profileDir), profileDir, profileFile]) {
    const entry = await lstat(candidate).catch(error => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (entry?.isSymbolicLink()) {
      throw new Error('本机配置路径禁止符号链接：' + candidate);
    }
  }

  const [hasCanvas, hasLayout, hasProfile] = await Promise.all([
    fileExists(canvasFile),
    fileExists(layoutFile),
    fileExists(profileFile),
  ]);

  const detected = await detectProjectSurfaces(mainRoot);
  const hasNonWebSurface = detected.surfaces.some(s => s !== 'web');
  let services = normalizeServices(args);
  let inferred = null;
  let inferredCandidates = null;
  const needsConfirmation = [];
  if (hasProfile && args.services?.length) {
    needsConfirmation.push('检测到已有本机 profile.json，miyoo_init_project 不会覆盖既有服务配置，请改用 miyoo_configure_service 更新。');
  }
  if (!hasProfile && !services) {
    const inferredResult = await inferInitialServices(mainRoot, detected, hasNonWebSurface);
    inferred = inferredResult.inferred;
    inferredCandidates = inferredResult.inferredCandidates;
    services = inferredResult.services;
    if (inferredResult.warning) needsConfirmation.push(inferredResult.warning);
  }

  const title = (typeof args.title === 'string' && args.title.trim()) ? args.title.trim() : path.basename(mainRoot);
  const iteration = (typeof args.iteration === 'string' && args.iteration.trim()) ? args.iteration.trim() : null;
  const created = { profile: false, canvas: false, layout: false };

  let profileRead = hasProfile ? await read(profileFile) : null;
  const recent = await readRecentProjects({ miyooHomeDir });
  let matchedRecent = null;
  const otherRecent = [];
  for (const item of recent.projects) {
    if (!matchedRecent && await samePath(item.projectDir, mainRoot)) {
      matchedRecent = item;
    } else if (!(await isBuiltinExampleProject(item.projectDir))) {
      otherRecent.push(item);
    }
  }
  const existingProfileSlug = profileRead && isValidSlug(profileRead.data?.slug) ? profileRead.data.slug : null;
  const initialSlug = args.slug !== undefined
    ? allocateSlugInList(mainRoot, otherRecent, { explicitSlug: args.slug })
    : allocateSlugInList(mainRoot, otherRecent, {
        profileSlug: existingProfileSlug,
        matchedSlug: matchedRecent?.slug,
      });

  let profileData = hasProfile && profileRead
    ? { ...profileRead.data, slug: initialSlug }
    : {
        schema: SCHEMA_VERSION,
        id: projectId,
        slug: initialSlug,
        name: title,
        codeRoot: mainRoot,
        ...(services ? { services } : {}),
      };

  const canvasRead = hasCanvas ? await read(canvasFile) : null;
  let canvasData = canvasRead
    ? canvasRead.data
    : {
        schema: SCHEMA_VERSION,
        title,
        ...(iteration ? { iteration } : {}),
        groups: [],
        pages: [],
        scenes: [],
        links: [],
      };

  let layoutData = hasLayout
    ? (await read(layoutFile)).data
    : {
        schema: SCHEMA_VERSION,
        nodes: {},
      };

  const precheck = await validate(
    { canvas: canvasData, layout: layoutData, profile: profileData },
    { origin: 'local', profileDir, descDir, realpath },
  );
  const fatal = precheck.filter(issue => issue.level === 'error');
  if (fatal.length) {
    throw new Error(fatal.map(item => `${item.path} ${item.message}`).join('\n'));
  }

  const isBuiltinExample = await isBuiltinExampleProject(mainRoot);
  await writeInitialProjectFiles({
    mainRoot, descDir, profileDir, profileFile, canvasFile, layoutFile,
    hasProfile, profileRead, profileData, initialSlug,
    hasCanvas, canvasRead, canvasData, hasLayout, layoutData, created, isBuiltinExample, miyooHomeDir,
  });

  const parsedOrigin = new URL(serverOrigin);
  const port = Number(parsedOrigin.port || process.env.MIYOO_PORT || DEFAULT_SERVER_PORT);
  let serverResult = null;
  if (args.startServer !== false) {
    serverResult = await ensureServer({
      projectDir: mainRoot,
      profileDir,
      slug: args.slug,
      title,
      port,
      serverScript,
      canvasDist,
      ...(miyooHomeDir && { extraEnv: { MIYOO_HOME: miyooHomeDir } }),
      trackRecent: port === DEFAULT_SERVER_PORT && !isBuiltinExample,
    });
  }
  const finalSlug = serverResult?.project?.slug ?? serverResult?.status?.slug ?? initialSlug;
  if (finalSlug !== profileData.slug) {
    const latestProfile = await read(profileFile);
    await patch(profileFile, draft => { draft.slug = finalSlug; }, { expectedEtag: latestProfile.etag });
  }

  return {
    ok: true,
    slug: finalSlug,
    url: `${canvasOriginFor(port)}/${finalSlug}/`,
    projectId,
    projectDir: mainRoot,
    resolvedFrom: location.inputDir,
    isWorktree: location.isWorktree,
    ...(location.notice && { notice: location.notice }),
    profileDir,
    created,
    services: profileData.services ?? [],
    detectedSurfaces: detected.surfaces,
    ...(detected.surfaces.length && { surfaceEvidence: detected.evidence }),
    ...(inferred && { inferredService: inferred }),
    ...(inferredCandidates && { inferredCandidates }),
    needsConfirmation,
    ...(serverResult && { server: serverResult }),
    nextStep: hasNonWebSurface
      ? '画布骨架已就绪（已检测到多端工程）。采集原生或小程序前请先调 miyoo_doctor({ action: "diagnose" }) 检查环境并严格遵守零侵入红线（全程严禁为上画布展示或运行模拟器修改任何业务代码与工程配置；本机白名单工具补装必先征得用户同意，权限与凭证按指引请人协助）；完成后再按端自动上墙。'
      : '画布骨架已就绪。仅连接画布或把已有页面摆上墙走查时严禁修改任何业务代码与工程配置；后续用户明确提业务功能或改页面需求时（无需用户提醒上墙），自动按工程端型同步对应画板：Web 用 miyoo_upsert_board 填真实 url，小程序调 miyoo_capture_surface(mode="miniapp")，原生 App 跑起模拟器/真机后调 miyoo_capture_surface 抓图上墙（禁止一次铺满老项目）。',
  };
}
