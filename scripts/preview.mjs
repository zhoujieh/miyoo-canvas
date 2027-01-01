import { accessSync, constants, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readRecentProjects } from '../packages/server/src/domains/kernel/control.mjs';
import { DEFAULT_SERVER_PORT } from '../packages/server/src/domains/kernel/project-location.mjs';
import { start } from '../packages/server/src/server.mjs';

export const INSTALLED_PORT = DEFAULT_SERVER_PORT;
export const DEFAULT_DEV_PORT = 47632;

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
export const STARTER_PROJECT_DIR = path.join(repoRoot, 'assets/starter-project');

/**
 * 解析开发预览端口与隔离目录，禁止占用或接管安装版端口 47631。
 */
export function resolvePreviewConfig({
  argv = process.argv.slice(2),
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      project: { type: 'string' },
      profile: { type: 'string' },
      port: { type: 'string' },
      'idle-ms': { type: 'string' },
    },
  });

  const rawPort = values.port !== undefined
    ? values.port.trim()
    : (env.MIYOO_PORT?.trim() ? env.MIYOO_PORT.trim() : undefined);
  if (rawPort !== undefined && rawPort === '') {
    throw new Error('端口无效');
  }
  const port = rawPort === undefined ? DEFAULT_DEV_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('端口无效');
  }
  if (port === INSTALLED_PORT) {
    throw new Error(`开发预览禁止使用安装版端口 ${INSTALLED_PORT}，请改用 ${DEFAULT_DEV_PORT} 或其他临时端口`);
  }

  const miyooHomeDir = env.MIYOO_HOME?.trim()
    ? path.resolve(env.MIYOO_HOME.trim())
    : path.join(homeDir, '.miyoo-dev');
  const idleMs = values['idle-ms'] === undefined ? (Number(env.MIYOO_IDLE_MS) || 0) : Number(values['idle-ms']);

  return {
    port,
    miyooHomeDir,
    project: values.project,
    profile: values.profile,
    idleMs,
  };
}

function hasReadableCanvas(dir) {
  try {
    accessSync(path.join(dir, 'canvas', 'canvas.json'), constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 无显式 --project 参数时，优先加载 MIYOO_HOME 最近登记的可读项目，
 * 无可用登记时回退仓库内置空骨架 assets/starter-project。
 */
export async function resolveDefaultProject({ miyooHomeDir }) {
  const recent = await readRecentProjects({ miyooHomeDir });
  for (const item of recent.projects) {
    if (item?.projectDir && hasReadableCanvas(item.projectDir)) {
      return {
        project: item.projectDir,
        profile: item.profileDir ?? undefined,
        source: 'recent',
      };
    }
  }
  return {
    project: STARTER_PROJECT_DIR,
    profile: undefined,
    source: 'starter',
  };
}

async function main() {
  const config = resolvePreviewConfig();
  process.env.MIYOO_HOME = config.miyooHomeDir;

  const distEntry = process.env.MIYOO_CANVAS_DIST
    ? path.join(process.env.MIYOO_CANVAS_DIST, 'index.html')
    : path.join(repoRoot, 'packages/canvas/dist/index.html');
  try {
    await readFile(distEntry);
  } catch {
    throw new Error('缺少画板构建产物 packages/canvas/dist/index.html，请先运行 npm run build');
  }

  let targetProject = config.project;
  let targetProfile = config.profile;
  let defaultSource = null;
  if (!targetProject) {
    const resolved = await resolveDefaultProject({ miyooHomeDir: config.miyooHomeDir });
    targetProject = resolved.project;
    targetProfile = config.profile ?? resolved.profile;
    defaultSource = resolved.source;
  }

  const app = await start({
    project: targetProject,
    profile: targetProfile,
    port: config.port,
    lock: true,
    idleMs: config.idleMs,
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => void app.close());
  }
  console.log('画板服务 ' + app.origin + '/' + app.slug + '/');
  console.log('开发态 MCP 入口：npm run mcp -- --project ' + targetProject + '（自动发现端口 ' + config.port + '）');
  if (defaultSource === 'starter') {
    console.log('未在 ' + config.miyooHomeDir + ' 找到已登记项目，当前加载空骨架 assets/starter-project；'
      + '请运行 npm run preview -- --project <本地项目目录> 挂载业务项目');
  }
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainEntry()) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
