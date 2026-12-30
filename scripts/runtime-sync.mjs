import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  canvasOriginFor,
  ensureProjectServer,
  fetchServerStatus,
  readServerLock,
  stopRunningServer,
} from '@miyoo/server/control';
import { DEFAULT_SERVER_PORT, runtimeDir } from '@miyoo/server/project-location';
import { RUNTIME_VERSION } from '@miyoo/server/version';
import { ensureRuntimeDropped } from '../packages/plugin/src/runtime-dropper.mjs';
import { parseSemver } from '../packages/plugin/src/update-helper.mjs';

const defaultRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const FORBIDDEN_DEV_PORT = 47632;
const DEFAULT_GLOBAL_RUNTIME_DIR = path.resolve(os.homedir(), '.miyoo', 'runtime');

export const USAGE = '用法：npm run runtime:sync -- [--dry-run] [--no-build] [--no-restart] [--allow-non-main] [--port <n>] [--json] [--help]';

function tailText(text, maxLines = 15) {
  if (typeof text !== 'string') return '';
  const lines = text.trimEnd().split(/\r?\n/).filter(Boolean);
  return lines.slice(-maxLines).join('\n');
}

export function defaultRunBuild(rootDir) {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const res = spawnSync(npmCmd, ['run', 'build'], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    throw new Error(`执行 npm run build 失败：${res.error.message}`);
  }
  if (res.status !== 0) {
    const stderrTail = tailText(res.stderr) || tailText(res.stdout) || `退出码 ${res.status}`;
    throw new Error(`执行 npm run build 失败（退出码 ${res.status}）：\n${stderrTail}`);
  }
}

export function defaultGetShortSha(rootDir) {
  const res = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    throw new Error(`读取 Git 短 SHA 失败：${res.error.message}`);
  }
  if (res.status !== 0) {
    const stderrTail = tailText(res.stderr) || `退出码 ${res.status}`;
    throw new Error(`读取 Git 短 SHA 失败（退出码 ${res.status}）：\n${stderrTail}`);
  }
  const sha = res.stdout.trim();
  if (!sha) {
    throw new Error('读取 Git 短 SHA 失败：输出为空');
  }
  return sha;
}

function runGitRevParse(rootDir, args) {
  const res = spawnSync('git', ['rev-parse', ...args], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    throw new Error(`执行 git rev-parse ${args.join(' ')} 失败：${res.error.message}`);
  }
  if (res.status !== 0) {
    const stderrTail = tailText(res.stderr) || `退出码 ${res.status}`;
    throw new Error(`执行 git rev-parse ${args.join(' ')} 失败（退出码 ${res.status}）：\n${stderrTail}`);
  }
  return res.stdout.trim();
}

export function defaultVerifyGitSource(rootDir, { allowNonMain = false } = {}) {
  const gitDir = path.resolve(rootDir, runGitRevParse(rootDir, ['--git-dir']));
  const commonDir = path.resolve(rootDir, runGitRevParse(rootDir, ['--git-common-dir']));
  if (gitDir !== commonDir) {
    throw new Error(
      `禁止在 linked git worktree 子工作区执行 runtime:sync（git-dir=${gitDir} != git-common-dir=${commonDir}）；请改用 npm run preview（47632 + ~/.miyoo-dev）`,
    );
  }
  const branch = runGitRevParse(rootDir, ['--abbrev-ref', 'HEAD']);
  if (branch !== 'main') {
    if (!allowNonMain) {
      throw new Error(
        `禁止在非 main 分支（当前：${branch || 'unknown'}）执行 runtime:sync 覆盖全局 runtime；如确需调试请显式传 --allow-non-main，或改用 npm run preview`,
      );
    }
    return { branch, isMain: false, isWorktree: false, source: `local-branch:${branch}` };
  }
  return { branch: 'main', isMain: true, isWorktree: false, source: 'local-main' };
}

export function parseCliArgs(argv) {
  const parsed = {
    help: false,
    dryRun: false,
    build: true,
    restart: true,
    allowNonMain: false,
    port: DEFAULT_SERVER_PORT,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      return { ...parsed, help: true };
    }
    if (arg === '--dry-run') {
      parsed.dryRun = true;
    } else if (arg === '--no-build') {
      parsed.build = false;
    } else if (arg === '--no-restart') {
      parsed.restart = false;
    } else if (arg === '--allow-non-main') {
      parsed.allowNonMain = true;
    } else if (arg === '--json') {
      parsed.json = true;
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const raw = arg === '--port' ? argv[++i] : arg.slice('--port='.length);
      if (!raw || !/^\d+$/.test(raw)) {
        throw new Error(`--port 参数无效：${raw ?? '(缺失)'}`);
      }
      const port = Number(raw);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`--port 端口超出范围（1-65535）：${raw}`);
      }
      parsed.port = port;
    } else {
      throw new Error(`不支持的参数：${arg}`);
    }
  }

  if (parsed.port === FORBIDDEN_DEV_PORT) {
    throw new Error(`禁止对隔离开发预览端口 ${FORBIDDEN_DEV_PORT} 执行 runtime:sync`);
  }
  return parsed;
}

export function collectRunningProjects(status) {
  if (!status || typeof status !== 'object') return [];
  const byDir = new Map();
  const ordered = [];

  const upsert = item => {
    if (!item || typeof item.projectDir !== 'string' || !item.projectDir.trim()) return;
    const normalized = path.resolve(item.projectDir);
    const existing = byDir.get(normalized);
    if (existing) {
      if (!existing.profileDir && item.profileDir) existing.profileDir = item.profileDir;
      if (!existing.slug && item.slug) existing.slug = item.slug;
      if (!existing.title && item.title) existing.title = item.title;
      return;
    }
    const entry = {
      projectDir: item.projectDir,
      profileDir: item.profileDir ?? null,
      ...(typeof item.slug === 'string' && item.slug.trim() ? { slug: item.slug.trim() } : {}),
      ...(typeof item.title === 'string' && item.title.trim() ? { title: item.title.trim() } : {}),
    };
    byDir.set(normalized, entry);
    ordered.push(entry);
  };

  if (status.projectDir) {
    upsert({
      projectDir: status.projectDir,
      profileDir: status.profileDir ?? null,
      slug: status.slug ?? undefined,
    });
  }
  if (Array.isArray(status.projects)) {
    for (const project of status.projects) {
      upsert(project);
    }
  }
  return ordered;
}

export function resolveLocalSyncVersion(baseVersion = RUNTIME_VERSION, shortSha = 'dev') {
  const parsed = parseSemver(baseVersion) ?? parseSemver(RUNTIME_VERSION);
  if (!parsed) {
    throw new Error(`无法解析基准版本号：${baseVersion}`);
  }
  const cleanSha = String(shortSha ?? '').trim().replace(/[^0-9A-Za-z-]+/g, '') || 'dev';
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}-local.${cleanSha}`;
}

export async function runRuntimeSync({
  rootDir = defaultRoot,
  port = DEFAULT_SERVER_PORT,
  build = true,
  restart = true,
  dryRun = false,
  allowNonMain = false,
  deps = {},
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`端口无效：${port}`);
  }
  if (port === FORBIDDEN_DEV_PORT) {
    throw new Error(`禁止对隔离开发预览端口 ${FORBIDDEN_DEV_PORT} 执行 runtime:sync`);
  }

  const probeStatus = deps.fetchServerStatus ?? fetchServerStatus;
  const readLock = deps.readServerLock ?? readServerLock;
  const stopServer = deps.stopRunningServer ?? stopRunningServer;
  const startServer = deps.ensureProjectServer ?? ensureProjectServer;
  const originFor = deps.canvasOriginFor ?? canvasOriginFor;
  const dropRuntime = deps.ensureRuntimeDropped ?? ensureRuntimeDropped;
  const getRuntimeDir = deps.runtimeDir ?? runtimeDir;
  const runBuild = deps.runBuild ?? defaultRunBuild;
  const getShortSha = deps.getShortSha ?? defaultGetShortSha;
  const verifyGitSource = deps.verifyGitSource ?? defaultVerifyGitSource;

  const resolvedRoot = path.resolve(rootDir);
  const origin = originFor(port);
  const targetRuntimeDir = getRuntimeDir();
  const isDefaultGlobalTarget = path.resolve(targetRuntimeDir) === DEFAULT_GLOBAL_RUNTIME_DIR;
  const gitInfo = (isDefaultGlobalTarget || deps.verifyGitSource)
    ? verifyGitSource(resolvedRoot, { allowNonMain })
    : null;
  const source = gitInfo?.source ?? 'local-main';
  const serverScript = path.join(targetRuntimeDir, 'server', 'server.mjs');
  const canvasDist = path.join(targetRuntimeDir, 'canvas-dist');

  const [status, lock] = await Promise.all([
    probeStatus(origin),
    readLock(port),
  ]);
  const wasRunning = Boolean(status?.ok);
  const projects = wasRunning ? collectRunningProjects(status) : [];
  const shouldRestart = wasRunning && restart && projects.length > 0;
  const shortSha = getShortSha(resolvedRoot);
  const syncVersion = source === 'local-main'
    ? resolveLocalSyncVersion(deps.baseVersion ?? RUNTIME_VERSION, shortSha)
    : null;

  const plan = [
    ...(build ? ['npm run build'] : []),
    `ensureRuntimeDropped(${resolvedRoot}, { ${syncVersion ? `version: "${syncVersion}", ` : ''}force: true, source: "${source}", commit: "${shortSha}" }) -> ${targetRuntimeDir}`,
    ...(shouldRestart
      ? [
          `stopRunningServer(port=${port})`,
          ...projects.map((p, idx) =>
            `ensureProjectServer(${idx === 0 ? 'primary' : 'project'}: ${p.slug ?? path.basename(p.projectDir)}, port=${port})`),
          `verify GET ${origin}/api/status (ok: true)`,
        ]
      : []),
  ];

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      port,
      origin,
      runtimeDir: targetRuntimeDir,
      version: syncVersion,
      commit: shortSha,
      source,
      build,
      restart,
      wasRunning,
      shouldRestart,
      projects,
      plan,
    };
  }

  if (build) {
    runBuild(resolvedRoot);
  }

  const dropResult = await dropRuntime(resolvedRoot, {
    ...(syncVersion ? { version: syncVersion } : {}),
    force: true,
    source,
    commit: shortSha,
  });

  const restartedProjects = [];
  let verifiedStatus = null;

  if (shouldRestart) {
    const stopped = await stopServer({ origin, lock, port });
    if (!stopped) {
      throw new Error(`停止端口 ${port} 上的旧画布服务失败`);
    }
    const activeRuntime = dropResult.runtime ?? targetRuntimeDir;
    const activeServerScript = path.join(activeRuntime, 'server', 'server.mjs');
    const activeCanvasDist = path.join(activeRuntime, 'canvas-dist');
    for (const project of projects) {
      await startServer({
        projectDir: project.projectDir,
        profileDir: project.profileDir ?? null,
        slug: project.slug,
        title: project.title,
        port,
        serverScript: activeServerScript,
        canvasDist: activeCanvasDist,
        expectedVersion: dropResult.version,
      });
      restartedProjects.push(project);
    }
    verifiedStatus = await probeStatus(origin);
    if (!verifiedStatus?.ok) {
      throw new Error(`重启后复核 ${origin}/api/status 失败：未返回 HTTP 200 且 ok: true`);
    }
  }

  return {
    ok: true,
    dryRun: false,
    port,
    origin,
    runtimeDir: dropResult.runtime ?? targetRuntimeDir,
    version: dropResult.version,
    release: dropResult.release ?? null,
    commit: shortSha,
    source,
    build,
    restart,
    wasRunning,
    restarted: shouldRestart,
    serverScript,
    canvasDist,
    projects,
    restartedProjects,
    verifiedStatus: verifiedStatus ? { ok: true, pid: verifiedStatus.pid ?? null, version: verifiedStatus.version ?? null } : null,
  };
}

export function formatSummary(result) {
  const mode = result.dryRun ? ' [DRY-RUN]' : '';
  const lines = [`runtime:sync${mode} (${result.source}@${result.commit}) — OK`];
  lines.push(`- runtime: ${result.runtimeDir}`);
  lines.push(`- port: ${result.port}, wasRunning: ${result.wasRunning}, projects: ${result.projects.length}`);
  if (result.dryRun) {
    lines.push(`- steps: ${result.plan.length}`);
    for (const step of result.plan) {
      lines.push(`  * ${step}`);
    }
  } else {
    if (result.release) lines.push(`- release: ${result.release} (version: ${result.version})`);
    lines.push(`- restarted: ${result.restarted}${result.verifiedStatus ? ` (pid: ${result.verifiedStatus.pid})` : ''}`);
  }
  return lines.join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  Promise.resolve()
    .then(async () => {
      const opts = parseCliArgs(process.argv.slice(2));
      if (opts.help) {
        console.log(USAGE);
        return;
      }
      const result = await runRuntimeSync(opts);
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatSummary(result));
      }
    })
    .catch(error => {
      console.error(error?.message || String(error));
      process.exitCode = 1;
    });
}
