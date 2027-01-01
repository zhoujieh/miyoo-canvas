import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { projectIdFor, recentProjectsFilePath } from '../packages/server/src/domains/kernel/project-location.mjs';
import { STARTER_PROJECT_DIR, resolveDefaultProject } from './preview.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const schemaV0Fixture = path.join(repo, 'packages/server/test/fixtures/schema-v0');

function requestWithHost({ port, host, pathname }) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: pathname, headers: { Host: host } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString() }));
    }).on('error', reject);
  });
}

test('resolveDefaultProject 优先加载最近登记的可读项目，无登记时回退 assets/starter-project', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-preview-default-')));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const miyooHomeDir = path.join(root, 'home');
  const fallback = await resolveDefaultProject({ miyooHomeDir });
  assert.equal(fallback.project, STARTER_PROJECT_DIR);
  assert.equal(fallback.source, 'starter');

  const projectDir = path.join(root, 'biz-project');
  await cp(path.join(STARTER_PROJECT_DIR, 'canvas'), path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(miyooHomeDir, { recursive: true });
  await writeFile(recentProjectsFilePath(miyooHomeDir), JSON.stringify({
    version: 1,
    projects: [
      { projectId: 'missing-id', projectDir: path.join(root, 'deleted-project') },
      { projectId: projectIdFor(projectDir), projectDir, slug: 'biz-project' },
    ],
  }, null, 2) + '\n');

  const resolved = await resolveDefaultProject({ miyooHomeDir });
  assert.equal(resolved.project, projectDir);
  assert.equal(resolved.source, 'recent');
});

test('preview.mjs 真进程启动、/api/changes 200 连通性与反向代理内桥脚本注入', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-preview-e2e-')));
  t.after(async () => rm(root, { recursive: true, force: true }));

  // 极简内存 HTTP 上游服务
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>stub-page</title></head><body><h1>ok</h1></body></html>');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const upstreamPort = upstream.address().port;

  // 基于 schema-v0 夹具拷贝临时项目，并挂载内存上游 service
  const projectDir = path.join(root, 'project');
  const profileDir = path.join(root, 'profile');
  await cp(path.join(schemaV0Fixture, 'canvas'), path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  const projectId = projectIdFor(projectDir);
  const canvasPath = path.join(projectDir, 'canvas/canvas.json');
  await writeFile(canvasPath, JSON.stringify({
    schema: 'miyoo/0',
    title: 'preview-smoke',
    groups: [{ id: 'main', title: '主流程', kind: 'flow', nav: true }],
    pages: [],
    scenes: [{
      id: 'home',
      title: '首页',
      parent: 'main',
      source: { kind: 'url', service: 'web', path: '/home' },
      device: 'phone',
    }],
    links: [],
  }, null, 2) + '\n');
  await writeFile(path.join(projectDir, 'canvas/layout.json'), JSON.stringify({
    schema: 'miyoo/0',
    nodes: { main: { x: 0, y: 0 }, home: { x: 0, y: 0 } },
  }, null, 2) + '\n');
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: projectId,
    slug: 'preview-smoke',
    services: [{ id: 'web', origin: `http://127.0.0.1:${upstreamPort}` }],
  }, null, 2) + '\n');

  const dist = path.join(root, 'dist');
  await mkdir(dist);
  await writeFile(path.join(dist, 'index.html'), '<!doctype html><title>stub</title>');

  const child = spawn(process.execPath, [
    path.join(repo, 'scripts/preview.mjs'),
    '--project', projectDir,
    '--profile', profileDir,
    '--port', '0',
  ], {
    env: { ...process.env, MIYOO_HOME: path.join(root, 'home'), MIYOO_CANVAS_DIST: dist },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });

  try {
    const origin = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('预览启动超时：' + output)), 15000);
      const check = () => {
        const found = output.match(/画板服务 (http:\/\/miyoo\.localhost:\d+(?:\/[^\s/]+)?)/);
        if (found) { clearTimeout(timer); resolve(found[1]); }
      };
      child.stdout.on('data', check);
      child.once('exit', code => { clearTimeout(timer); reject(new Error('预览提前退出 ' + code + '：' + output)); });
    });

    const parsedOrigin = new URL(origin);
    const port = Number(parsedOrigin.port);
    const basePath = parsedOrigin.pathname.replace(/\/$/, '');

    const changes = await requestWithHost({
      port,
      host: parsedOrigin.host,
      pathname: `${basePath}/api/changes`,
    });
    assert.equal(changes.status, 200, '/api/changes 必须返回 200：' + changes.text);
    assert.equal(JSON.parse(changes.text).projectId, projectId);

    const slug = basePath.replace(/^\//, '');
    const page = await requestWithHost({
      port,
      host: `web.${slug}.${parsedOrigin.host}`,
      pathname: '/home',
    });
    assert.equal(page.status, 200, `代理页面必须返回 200（host=${`web.${slug}.${parsedOrigin.host}`} origin=${origin}）：${page.text}`);
    assert.match(page.text, /__miyoo\/bridge\.js/, '反向代理应注入页面内桥脚本');
  } finally {
    child.kill('SIGTERM');
    await once(child, 'exit').catch(() => {});
  }
});
