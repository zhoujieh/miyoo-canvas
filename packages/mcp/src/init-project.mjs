import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { patch, read, SCHEMA_VERSION, validate, write } from '@miyoo/schema';
import {
  allocateSlugInList,
  canvasOriginFor,
  ensureProjectServer,
  isBuiltinExampleProject,
  readRecentProjects,
  samePath,
} from '@miyoo/server/control';
import { recordLayoutWriteJournal } from '@miyoo/server/layout-guard';
import {
  assertSafeExistingTarget,
  assertSafeRelativeSubpath,
  DEFAULT_SERVER_PORT,
  deriveBaseSlug,
  isValidSlug,
  profileDirFor,
  projectIdFor,
  resolveProjectLocation,
  within,
} from '@miyoo/server/project-location';

const frameworkPorts = [
  [/\bvite\b/i, 5173, 'vite'],
  [/\bnext\b/i, 3000, 'next'],
  [/\bnuxt\b/i, 3000, 'nuxt'],
  [/\bastro\b/i, 4321, 'astro'],
  [/\b(?:webpack\s+serve|webpack-dev-server)\b/i, 8080, 'webpack'],
  [/\breact-scripts\s+start\b/i, 3000, 'react-scripts'],
  [/\b(?:ng\s+serve|angular)\b/i, 4200, 'angular'],
  [/\bsvelte-?kit\b/i, 5173, 'sveltekit'],
];

export async function inferServiceFromPackageJson(projectRoot) {
  const pkgPath = path.join(projectRoot, 'package.json');
  const entry = await lstat(pkgPath).catch(() => null);
  if (!entry || !entry.isFile() || entry.isSymbolicLink()) return null;
  let pkg;
  try {
    pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  } catch {
    return null;
  }
  const scripts = pkg?.scripts;
  if (!scripts || typeof scripts !== 'object') return null;

  for (const scriptName of ['dev', 'start', 'serve', 'preview']) {
    const cmd = scripts[scriptName];
    if (typeof cmd !== 'string' || !cmd.trim()) continue;
    const explicit =
      /(?:--port|-p)[=\s]+(\d{2,5})\b/.exec(cmd) ??
      /\bPORT=(\d{2,5})\b/.exec(cmd) ??
      /https?:\/\/(?:localhost|127\.0\.0\.1):(\d{2,5})\b/i.exec(cmd);
    if (explicit) {
      const port = Number(explicit[1]);
      if (port > 0 && port <= 65535) {
        return {
          id: 'web',
          origin: `http://127.0.0.1:${port}`,
          command: `npm run ${scriptName}`,
          detectedFrom: `package.json scripts.${scriptName}`,
        };
      }
    }
    for (const [pattern, port, framework] of frameworkPorts) {
      if (pattern.test(cmd)) {
        return {
          id: 'web',
          origin: `http://127.0.0.1:${port}`,
          command: `npm run ${scriptName}`,
          detectedFrom: `package.json scripts.${scriptName} (${framework})`,
        };
      }
    }
  }
  return null;
}

function normalizeServices(args) {
  if (Array.isArray(args.services) && args.services.length) {
    return args.services.map((svc, index) => ({
      id: svc.id ?? (index === 0 ? 'web' : `svc-${index + 1}`),
      origin: svc.origin,
      ...(svc.label !== undefined && { label: svc.label }),
      ...(svc.command !== undefined && { command: svc.command }),
      ...(svc.proxy !== undefined && { proxy: svc.proxy }),
      ...(svc.shareCookies !== undefined && { shareCookies: svc.shareCookies }),
    }));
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
export async function isMiyooSourceRepoRoot(dir) {
  if (!dir) return false;
  const pkgPath = path.join(dir, 'package.json');
  const pkgStat = await lstat(pkgPath).catch(() => null);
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
    const wsPkgStat = await lstat(path.join(dir, ws, 'package.json')).catch(() => null);
    if (!wsPkgStat || !wsPkgStat.isFile() || wsPkgStat.isSymbolicLink()) return false;
  }
  return true;
}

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
      '拒绝将 MiYoo 自身源码仓库根目录初始化为画布项目；请切换到业务项目目录，或使用 npm run demo / --project .demo/project 运行演示项目。',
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

  let services = normalizeServices(args);
  let inferred = null;
  const needsConfirmation = [];
  if (!hasProfile && !services) {
    inferred = await inferServiceFromPackageJson(mainRoot);
    if (inferred) {
      services = [{ id: inferred.id, origin: inferred.origin, command: inferred.command }];
    } else {
      needsConfirmation.push('未能从 package.json 推断出项目本地开发服务端口，请向用户确认或通过服务地址参数补充登记（例如 http://127.0.0.1:5173）。');
    }
  }

  const title = (typeof args.title === 'string' && args.title.trim()) ? args.title.trim() : path.basename(mainRoot);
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
  const existingProfileSlug = isValidSlug(profileRead?.data?.slug) ? profileRead.data.slug : null;
  const initialSlug = args.slug !== undefined
    ? allocateSlugInList(mainRoot, otherRecent, { explicitSlug: args.slug })
    : allocateSlugInList(mainRoot, otherRecent, {
        profileSlug: existingProfileSlug,
        matchedSlug: matchedRecent?.slug,
      });

  let profileData = hasProfile
    ? { ...profileRead.data, slug: initialSlug }
    : {
        schema: SCHEMA_VERSION,
        id: projectId,
        slug: initialSlug,
        name: title,
        codeRoot: mainRoot,
        ...(services ? { services } : {}),
      };

  let canvasData = hasCanvas
    ? (await read(canvasFile)).data
    : {
        schema: SCHEMA_VERSION,
        title,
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

  await mkdir(descDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });

  if (!hasProfile) {
    await write(profileFile, profileData, { expectedEtag: null });
    created.profile = true;
  } else if (profileRead.data.slug !== initialSlug) {
    await patch(profileFile, draft => { draft.slug = initialSlug; }, { expectedEtag: profileRead.etag });
  }
  if (!hasCanvas) {
    await write(canvasFile, canvasData, { expectedEtag: null });
    created.canvas = true;
  }
  if (!hasLayout) {
    const written = await write(layoutFile, layoutData, { expectedEtag: null });
    await recordLayoutWriteJournal(profileDir, written.etag, 'mcp');
    created.layout = true;
  }

  const parsedOrigin = new URL(serverOrigin);
  const port = Number(parsedOrigin.port || process.env.MIYOO_PORT || DEFAULT_SERVER_PORT);
  const isBuiltinExample = await isBuiltinExampleProject(mainRoot);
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
    ...(inferred && { inferredService: inferred }),
    needsConfirmation,
    ...(serverResult && { server: serverResult }),
    nextStep: '画布骨架已就绪。接下来请只按用户当前提出的功能或页面需求，用 miyoo_upsert_board 增量添加对应画板（不要一次铺满整个项目）。',
  };
}
