import { projectIdFor } from '../packages/server/project-location.mjs';
import { cp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startDemoFixtures } from '../examples/demo-acceptance/serve.mjs';
import { prepareMergedDemo } from './demo-merge.mjs';
import { start } from '../packages/server/server.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const defaultPort = 47631;

async function startInspectUpstream(denseDir) {
  const inspectHtml = await readFile(path.join(denseDir, 'inspect.html'));
  const upstream = http.createServer((request, response) => {
    const pathname = (request.url ?? '/').split('?')[0];
    if (pathname === '/inspect') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(inspectHtml);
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
  const sourceExample = path.join(repo, 'examples/dense-v0');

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
  const upstream = await startInspectUpstream(path.join(repo, 'examples/dense-v0'));
  let app;
  try {
    await prepareDenseDemo({ demoRoot, projectDir, profileDir, upstreamOrigin: upstream.origin });
    app = await start({ project: projectDir, profile: profileDir, port });
  } catch (error) {
    await upstream.close().catch(() => {});
    await rm(demoRoot, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  console.log('画板服务 ' + app.origin);
  console.log('上游页面 ' + upstream.origin + '/inspect');

  return async () => {
    app.server?.closeAllConnections?.();
    await app.close().catch(() => {});
    await upstream.close().catch(() => {});
    await rm(demoRoot, { recursive: true, force: true }).catch(() => {});
  };
}

async function startMergedDemo({ port, demoRoot, projectDir, profileDir, fixturePorts }) {
  const denseDir = path.join(repo, 'examples/dense-v0');
  const acceptanceDir = path.join(repo, 'examples/demo-acceptance');

  const upstream = await startInspectUpstream(denseDir);
  let fixtures;
  let app;
  let merged;
  try {
    fixtures = await startDemoFixtures({
      ...fixturePorts,
      autoFallback: true,
    });

    merged = await prepareMergedDemo({
      denseDir,
      acceptanceDir,
      demoRoot,
      projectDir,
      profileDir,
      upstreamOrigin: upstream.origin,
      webOrigin: fixtures.webOrigin,
      rawOrigin: fixtures.rawOrigin,
    });

    app = await start({ project: projectDir, profile: profileDir, port });
    await fixtures.startPreviewHeartbeat(app.origin);
  } catch (error) {
    await fixtures?.close().catch(() => {});
    app?.server?.closeAllConnections?.();
    await app?.close().catch(() => {});
    await upstream.close().catch(() => {});
    await rm(demoRoot, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  console.log('画板服务 ' + app.origin);
  console.log('上游页面 ' + upstream.origin + '/inspect');
  console.log('静态服务：');
  console.log(`  demo-web:  ${fixtures.webOrigin}`);
  console.log(`  demo-raw:  ${fixtures.rawOrigin}`);
  console.log(`  preview-a: ${fixtures.previewAOrigin}`);
  console.log(`  preview-b: ${fixtures.previewBOrigin}`);
  console.log('验收画板分组：');
  for (const group of merged.acceptanceGroups) {
    console.log(`  - ${group.id}: ${group.title}`);
  }

  return async () => {
    await fixtures.close().catch(() => {});
    app.server?.closeAllConnections?.();
    await app.close().catch(() => {});
    await upstream.close().catch(() => {});
    await rm(demoRoot, { recursive: true, force: true }).catch(() => {});
  };
}

async function main() {
  try {
    await readFile(path.join(repo, 'packages/canvas/dist/index.html'));
  } catch {
    throw new Error('缺少画板构建产物 packages/canvas/dist/index.html，请先运行 npm run build');
  }

  const { values } = parseArgs({
    options: {
      port: { type: 'string' },
      dense: { type: 'boolean', default: false },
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

  const closeDemo = values.dense
    ? await startDenseDemo({ port, demoRoot, projectDir, profileDir })
    : await startMergedDemo({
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
