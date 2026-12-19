import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_SERVER_PORT } from '../packages/server/src/project-location.mjs';
import { start } from '../packages/server/src/server.mjs';
import { DEFAULT_FIXTURE_PORTS, readDemoFixturePlan, resolveDemoFixturesDir } from './demo-project.mjs';

export const INSTALLED_PORT = DEFAULT_SERVER_PORT;
export const DEFAULT_DEV_PORT = 47632;
export const STANDALONE_DEMO_REPO = 'https://github.com/zhoujieh/miyoo-demo';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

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

  // 若 profile 显式含旧演示夹具标记，则按需加载最小本地测试夹具服务；普通项目与独立演示仓（miyoo-demo）直接走自身上游。
  const plan = config.profile ? await readDemoFixturePlan(path.resolve(config.profile)) : null;
  let fixtures = null;
  if (plan) {
    const { startDemoFixtures } = await import('../examples/demo-shop/serve.mjs');
    fixtures = await startDemoFixtures({
      webPort: plan.webPort ?? DEFAULT_FIXTURE_PORTS.web,
      rawPort: plan.rawPort ?? DEFAULT_FIXTURE_PORTS.raw,
      keepBusy: true,
      autoFallback: true,
      fixturesDir: await resolveDemoFixturesDir({
        profileDir: path.resolve(config.profile),
        projectDir: config.project,
      }),
    });
  }

  let app;
  try {
    app = await start({
      project: config.project,
      profile: config.profile,
      port: config.port,
      lock: true,
      idleMs: config.idleMs,
    });
    if (fixtures) {
      app.server.once('close', () => void fixtures.close());
      await fixtures.startPreviewHeartbeat(app.origin + '/' + app.slug);
    }
  } catch (error) {
    await fixtures?.close();
    throw error;
  }
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => void app.close());
  }
  console.log('画板服务 ' + app.origin + '/' + app.slug + '/');
  console.log('开发态 MCP 入口：npm run mcp -- --project ' + (config.project ?? '.') + '（自动发现端口 ' + config.port + '）');
  if (!config.project) {
    console.log('当前加载内置最小夹具 schema-v0；完整交互演示请使用独立仓 ' + STANDALONE_DEMO_REPO
      + '（启动其本地服务后运行 npm run preview -- --project <miyoo-demo目录> [--profile <配置目录>]）');
  }
  if (fixtures) {
    console.log('最小测试夹具上游 demo-web ' + fixtures.webOrigin + ' · demo-raw ' + fixtures.rawOrigin
      + ' · preview-a ' + fixtures.previewAOrigin + ' · preview-b ' + fixtures.previewBOrigin);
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
