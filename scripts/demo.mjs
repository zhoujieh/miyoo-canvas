import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startDemoFixtures } from '../examples/demo-acceptance/serve.mjs';
import { start } from '../packages/server/server.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const defaultPort = 47631;

async function startDenseDemo({ port, demoRoot, projectDir, profileDir }) {
  const sourceExample = path.join(repo, 'examples/dense-v0');
  const inspectHtml = await readFile(path.join(sourceExample, 'inspect.html'));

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
  const upstreamOrigin = 'http://127.0.0.1:' + upstream.address().port;

  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: 'design',
    services: [{ id: 'design', origin: upstreamOrigin }],
  }, null, 2) + '\n');

  let app;
  try {
    app = await start({ project: projectDir, profile: profileDir, port });
  } catch (error) {
    upstream.closeAllConnections?.();
    await new Promise(resolve => upstream.close(resolve));
    await rm(demoRoot, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  console.log('画板服务 ' + app.origin);
  console.log('上游页面 ' + upstreamOrigin + '/inspect');

  return async () => {
    await app.close().catch(() => {});
    upstream.closeAllConnections?.();
    await new Promise(resolve => upstream.close(resolve));
    await rm(demoRoot, { recursive: true, force: true }).catch(() => {});
  };
}

async function startAcceptanceDemo({ port, demoRoot, projectDir, profileDir, fixturePorts }) {
  const sourceExample = path.join(repo, 'examples/demo-acceptance');

  await rm(demoRoot, { recursive: true, force: true });
  await mkdir(profileDir, { recursive: true });
  await cp(sourceExample, projectDir, { recursive: true });

  const fixtures = await startDemoFixtures({
    ...fixturePorts,
    autoFallback: true,
  });

  let app;
  try {
    const templateProfile = JSON.parse(
      await readFile(path.join(sourceExample, 'local/profile.json'), 'utf8'),
    );
    const originMap = {
      'demo-web': fixtures.webOrigin,
      'demo-raw': fixtures.rawOrigin,
    };
    templateProfile.services = (templateProfile.services ?? []).map(service => (
      originMap[service.id] ? { ...service, origin: originMap[service.id] } : service
    ));
    await writeFile(
      path.join(profileDir, 'profile.json'),
      JSON.stringify(templateProfile, null, 2) + '\n',
    );

    app = await start({ project: projectDir, profile: profileDir, port });
    await fixtures.startPreviewHeartbeat(app.origin);
  } catch (error) {
    await fixtures.close().catch(() => {});
    await rm(demoRoot, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  const canvasData = JSON.parse(
    await readFile(path.join(projectDir, 'canvas/canvas.json'), 'utf8'),
  );
  console.log('画板服务 ' + app.origin);
  console.log('静态服务：');
  console.log(`  demo-web:  ${fixtures.webOrigin}`);
  console.log(`  demo-raw:  ${fixtures.rawOrigin}`);
  console.log(`  preview-a: ${fixtures.previewAOrigin}`);
  console.log(`  preview-b: ${fixtures.previewBOrigin}`);
  console.log('验收画板分组：');
  for (const group of canvasData.groups ?? []) {
    console.log(`  - ${group.id}: ${group.title}`);
  }

  return async () => {
    await fixtures.close().catch(() => {});
    await app.close().catch(() => {});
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
    : await startAcceptanceDemo({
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

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
