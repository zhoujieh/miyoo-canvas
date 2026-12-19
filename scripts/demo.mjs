import { projectIdFor } from '../packages/server/src/project-location.mjs';
import { access, cp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startDemoFixtures } from '../examples/demo-shop/serve.mjs';
import { prepareDemoFixtures, prepareDemoProject } from './demo-project.mjs';
import { start } from '../packages/server/src/server.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const defaultPort = 47631;

export async function startInspectUpstream(copyDir) {
  const upstream = http.createServer(async (request, response) => {
    const pathname = (request.url ?? '/').split('?')[0];
    if (pathname === '/inspect') {
      try {
        const inspectHtml = await readFile(path.join(copyDir, 'inspect.html'));
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end(inspectHtml);
      } catch {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Not Found');
      }
      return;
    }
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not Found');
  });

  await new Promise((resolve, reject) => {
    upstream.once('error', reject);
    upstream.listen(0, '127.0.0.1', resolve);
  });

  return {
    origin: 'http://127.0.0.1:' + upstream.address().port,
    async close() {
      upstream.closeAllConnections?.();
      if (!upstream.listening) return;
      await new Promise(resolve => upstream.close(resolve));
    },
  };
}

export async function prepareDenseDemo({ demoRoot, projectDir, profileDir, upstreamOrigin }) {
  const sourceExample = path.join(repo, 'packages/canvas/test/fixtures/dense-v0');

  await rm(demoRoot, { recursive: true, force: true });
  await mkdir(profileDir, { recursive: true });
  await cp(sourceExample, projectDir, { recursive: true });

  const canvasPath = path.join(projectDir, 'canvas/canvas.json');
  const canvasData = JSON.parse(await readFile(canvasPath, 'utf8'));
  for (const scene of (canvasData.scenes ?? []).slice(0, 3)) {
    if (scene.poster === undefined && scene.source?.kind === 'image' && scene.source.src) {
      scene.poster = scene.source.src;
    }
    scene.source = { kind: 'url', service: 'design', path: '/inspect' };
  }
  await writeFile(canvasPath, JSON.stringify(canvasData, null, 2) + '\n');

  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: projectIdFor(await realpath(projectDir)),
    services: [{ id: 'design', origin: upstreamOrigin }],
  }, null, 2) + '\n');
}

async function startDenseDemo({ port, demoRoot, projectDir, profileDir }) {
  const upstream = await startInspectUpstream(projectDir);
  let app;
  try {
    await prepareDenseDemo({ demoRoot, projectDir, profileDir, upstreamOrigin: upstream.origin });
    app = await start({ project: projectDir, profile: profileDir, port });
  } catch (error) {
    await upstream.close().catch(() => {});
    await rm(demoRoot, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  console.log('画板服务 ' + app.origin + '/' + app.slug + '/');
  console.log('上游页面 ' + upstream.origin + '/inspect');

  return async () => {
    app.server?.closeAllConnections?.();
    await app.close().catch(() => {});
    await upstream.close().catch(() => {});
    await rm(demoRoot, { recursive: true, force: true }).catch(() => {});
  };
}

async function startShopDemo({ port, demoRoot, projectDir, profileDir, fixturePorts }) {
  let fixtures;
  let app;
  let prepared;
  try {
    await rm(demoRoot, { recursive: true, force: true });
    const fixturesDir = await prepareDemoFixtures({ demoRoot });
    fixtures = await startDemoFixtures({
      ...fixturePorts,
      autoFallback: true,
      fixturesDir,
    });

    prepared = await prepareDemoProject({
      demoRoot,
      projectDir,
      profileDir,
      webOrigin: fixtures.webOrigin,
      rawOrigin: fixtures.rawOrigin,
      cleanDemoRoot: false,
      copyFixtures: false,
    });

    app = await start({ project: projectDir, profile: profileDir, port });
    await fixtures.startPreviewHeartbeat(app.origin + '/' + app.slug);
  } catch (error) {
    await fixtures?.close().catch(() => {});
    app?.server?.closeAllConnections?.();
    await app?.close().catch(() => {});
    await rm(demoRoot, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  console.log('画板服务 ' + app.origin + '/' + app.slug + '/');
  console.log('提示：当前为内置最小测试夹具，完整交互演示请见独立仓库 https://github.com/zhoujieh/miyoo-demo');
  console.log('静态服务：');
  console.log(`  demo-web:  ${fixtures.webOrigin}`);
  console.log(`  demo-raw:  ${fixtures.rawOrigin}`);
  console.log(`  preview-a: ${fixtures.previewAOrigin}`);
  console.log(`  preview-b: ${fixtures.previewBOrigin}`);
  console.log('场景分组：');
  for (const group of prepared.groups) {
    console.log(`  - ${group.id}: ${group.title}`);
  }

  return async () => {
    await fixtures.close().catch(() => {});
    app.server?.closeAllConnections?.();
    await app.close().catch(() => {});
    await rm(demoRoot, { recursive: true, force: true }).catch(() => {});
  };
}

/**
 * 只生成演示项目与本机配置，不启动任何服务、不清理。
 * 已存在的目录可能含人工评论，默认拒绝覆盖，需要显式 --force。
 */
async function prepareOnly({ demoRoot, projectDir, profileDir, force, webPort, rawPort }) {
  const existing = await access(demoRoot).then(() => true, () => false);
  if (existing && !force) {
    throw new Error(`${demoRoot} 已存在，为保护其中的评论与改动拒绝覆盖；换一个 --demo-dir，或确认无需保留后加 --force`);
  }
  const origin = (port, fallback) => port === undefined ? fallback : `http://127.0.0.1:${port}`;
  const prepared = await prepareDemoProject({
    demoRoot, projectDir, profileDir,
    ...(webPort === undefined ? {} : { webOrigin: origin(webPort) }),
    ...(rawPort === undefined ? {} : { rawOrigin: origin(rawPort) }),
  });
  console.log(`已生成 ${prepared.boardCount} 块画板、${prepared.linkCount} 条连线（内置最小测试夹具；完整演示见 https://github.com/zhoujieh/miyoo-demo）`);
  console.log(`启动：npm run preview -- --project ${path.relative(process.cwd(), projectDir) || projectDir} --profile ${path.relative(process.cwd(), profileDir) || profileDir}`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      port: { type: 'string' },
      dense: { type: 'boolean', default: false },
      prepare: { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
      'demo-dir': { type: 'string' },
      'web-port': { type: 'string' },
      'raw-port': { type: 'string' },
      'preview-a-port': { type: 'string' },
      'preview-b-port': { type: 'string' },
    },
  });
  const port = values.port === undefined ? defaultPort : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口无效');

  const demoRoot = values['demo-dir']
    ? path.resolve(repo, values['demo-dir'])
    : path.join(repo, '.demo');
  const projectDir = path.join(demoRoot, 'project');
  const profileDir = path.join(demoRoot, 'profile');

  if (values.prepare) {
    if (values.dense) throw new Error('--prepare 不支持 --dense');
    await prepareOnly({ demoRoot, projectDir, profileDir, force: values.force, webPort: values['web-port'], rawPort: values['raw-port'] });
    return;
  }

  try {
    await readFile(path.join(repo, 'packages/canvas/dist/index.html'));
  } catch {
    throw new Error('缺少画板构建产物 packages/canvas/dist/index.html，请先运行 npm run build');
  }

  const closeDemo = values.dense
    ? await startDenseDemo({ port, demoRoot, projectDir, profileDir })
    : await startShopDemo({
        port,
        demoRoot,
        projectDir,
        profileDir,
        fixturePorts: {
          ...(values['web-port'] !== undefined ? { webPort: values['web-port'] } : {}),
          ...(values['raw-port'] !== undefined ? { rawPort: values['raw-port'] } : {}),
          ...(values['preview-a-port'] !== undefined ? { previewAPort: values['preview-a-port'] } : {}),
          ...(values['preview-b-port'] !== undefined ? { previewBPort: values['preview-b-port'] } : {}),
        },
      });

  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    await closeDemo();
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void shutdown());
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
