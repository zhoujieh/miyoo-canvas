import { appendFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { proxyReadOnlyHost } from '../embed/canvas.mjs';

const real2 = process.env.MIYOO_REAL2 === '1';
const root = path.join(tmpdir(), real2 ? 'miyoo-s1c2c' : 'miyoo-s1c2b');
const source = path.dirname(fileURLToPath(import.meta.url));
const port = 47750;
const host = 'miyoo-canvas.localhost';
const ports = (process.env.MIYOO_UPSTREAM_PORTS ?? '').split(',').filter(Boolean).map(Number);
const localhostPorts = (process.env.MIYOO_LOCALHOST_UPSTREAMS ?? '').split(',').filter(Boolean).map(Number);
if (ports.length > 9 || ports.some(port => !Number.isInteger(port) || port < 1024 || port > 65535
  || (port >= 47700 && port <= 47759)) || localhostPorts.some(port => !ports.includes(port))) {
  throw new Error('上游端口无效');
}
const targetFor = port => ({ host: localhostPorts.includes(port) ? 'localhost' : '127.0.0.1', port });
const upstreams = new Map(ports.map((port, i) => [`miyoo-page-${i + 1}.${host}`, targetFor(port)]));
// 同一项目的服务可用独立端口保持同一 Cookie 主机，同时保留不同的来源。
const shared = JSON.parse(process.env.MIYOO_SHARED_HOST ?? 'null');
if (shared && (!upstreams.has(shared.host) || !ports.includes(shared.upstreamPort))) throw new Error('共享主机配置无效');
const postPaths = JSON.parse(process.env.MIYOO_POST_PATHS ?? '{}');
for (const [port, paths] of Object.entries(postPaths)) {
  if (!ports.includes(Number(port)) || !Array.isArray(paths)
    || paths.some(value => typeof value !== 'string' || !/^\/(?:[\w.-]+\/)*[\w.-]+$/.test(value)
      || value.split('/').some(segment => segment === '..' || segment === '.'))) {
    throw new Error('POST 例外须使用已配置的上游端口和精确路径');
  }
}
if (real2 && Object.values(postPaths).flat().length > 1) throw new Error('只允许一个登录路径');
const loginHost = process.env.MIYOO_LOGIN_HOST;
if (real2 && Object.values(postPaths).flat().length && loginHost !== `${shared?.host}:47751`) {
  throw new Error('登录例外须绑定共享主机的独立端口');
}
const oac = process.env.MIYOO_OAC === '1';
const bridgeExtra = real2 ? await readFile(path.join(source, 'real2-bridge.js'), 'utf8') : '';
const traffic = new Map();
function proxyOptions(target, requestHost) {
  const options = { postPaths: postPaths[target.port], onBlocked };
  if (!real2) return options;
  return { ...options, postPaths: requestHost === loginHost ? options.postPaths : [],
    preserveFramePolicy: process.env.MIYOO_PRESERVE_EMBED === '1',
    originAgentCluster: oac, bridgeExtra,
    onPostStatus(status) { console.log('登录 POST 上游 HTTP', status); },
    onRead(req) {
      const site = req.headers['sec-fetch-site'] ?? '无';
      const dest = req.headers['sec-fetch-dest'] ?? '无';
      const key = JSON.stringify([target.port, site, dest]);
      const row = traffic.get(key) ?? { port: target.port, site, dest, requests: 0, withCookie: 0 };
      row.requests++;
      row.withCookie += Number(Boolean(req.headers.cookie));
      traffic.set(key, row);
    },
  };
}
const exec = promisify(execFile);
const entries = real2 ? { A2: 'real2-flow.jsx' } : { A2: 'real-flow.jsx', D: 'canvas.js' };
const shell = await readFile(path.join(source, 'index.html'), 'utf8');
const esbuild = await import(path.join(root, 'build/node_modules/esbuild/lib/main.js'));
const bundles = new Map();
for (const [engine, entry] of Object.entries(entries)) {
  const result = await esbuild.build({
    absWorkingDir: source, entryPoints: [entry], outdir: root, entryNames: engine,
    bundle: true, write: false, minify: true, format: 'esm',
    nodePaths: [path.join(root, 'build/node_modules')],
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  for (const file of result.outputFiles) bundles.set('/' + path.basename(file.path), file.contents);
}

const mime = {
  '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml',
};
const send = (res, type, body) => res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(body);
function onBlocked(method, pathname) {
  const sanitizedPath = pathname.split('/').map(segment =>
    /^[A-Za-z][A-Za-z0-9_.-]{0,31}$/.test(segment) || segment === '' ? segment : '[省略]').join('/');
  void appendFile(path.join(root, 'blocked.jsonl'), JSON.stringify({ method, path: sanitizedPath }) + '\n')
    .catch(() => console.error('无法保存拦截记录'));
}
async function rendererMemory() {
  const { stdout } = await exec('ps', ['-axo', 'pid=,rss=,command='], { maxBuffer: 4 * 1024 ** 2 });
  const rows = stdout.split('\n').filter(line => /Orca Helper.*(Renderer|GPU)/.test(line));
  const sizes = rows.map(line => Number(line.trim().split(/\s+/, 3)[1]));
  if (real2) {
    const renderers = rows.filter(line => /Orca Helper.*Renderer/.test(line))
      .map(line => Number.parseInt(line.trim(), 10));
    return { mib: Math.round(sizes.reduce((total, size) => total + size, 0) / 1024),
      procs: renderers.length, renderers };
  }
  return { mib: Math.round(sizes.reduce((total, size) => total + size, 0) / 1024), procs: sizes.length };
}

const server = createServer(async (req, res) => {
  try {
    const reqHost = String(req.headers.host ?? '').split(':')[0];
    const target = upstreams.get(reqHost);
    if (target) return proxyReadOnlyHost(req, res, target, proxyOptions(target, req.headers.host));
    if (reqHost !== host) return res.writeHead(404).end();
    const { pathname } = new URL(req.url, 'http://' + host);
    if (pathname === '/results' && req.method === 'POST') {
      if (req.headers.origin && req.headers.origin !== `http://${host}:${port}`) return res.writeHead(403).end();
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 512 * 1024) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const item = JSON.parse(Buffer.concat(chunks));
      if (!Object.hasOwn(entries, item.engine) || typeof item.tag !== 'string') return res.writeHead(400).end();
      await appendFile(path.join(root, 'samples.jsonl'), JSON.stringify(item) + '\n');
      return res.writeHead(204).end();
    }
    if (req.method !== 'GET') return res.writeHead(405).end();
    if (pathname === '/ps') return send(res, mime['.json'], JSON.stringify(await rendererMemory()));
    if (real2 && pathname === '/traffic') return send(res, mime['.json'], JSON.stringify([...traffic.values()]));
    if (real2 && pathname === '/real2-inspect') {
      return send(res, 'text/html; charset=utf-8', await readFile(path.join(source, 'real2-inspect.html')));
    }
    if (Object.hasOwn(entries, pathname.slice(1))) {
      const html = shell.replace('__ENTRY__', pathname + '.js').replace(
        '<link rel="stylesheet" href="/flow.css">',
        bundles.has(pathname + '.css') ? `<link rel="stylesheet" href="${pathname}.css">` : '');
      return send(res, 'text/html; charset=utf-8', html);
    }
    if (bundles.has(pathname)) return send(res, mime[path.extname(pathname)], bundles.get(pathname));
    if (/^\/scenes\/[\w-]+\.json$|^\/thumbs\/[\w-]+\.(png|jpg|webp|svg)$/.test(pathname)) {
      return send(res, mime[path.extname(pathname)], await readFile(path.join(root, pathname.slice(1))));
    }
    res.writeHead(404).end();
  } catch (error) {
    if (res.headersSent) return res.destroy();
    res.writeHead(error.code === 'ENOENT' ? 404 : 500).end();
  }
});
server.listen(port, '127.0.0.1', () => console.log(`http://${host}:${port}/A2?scene=/scenes/scene.json`));
if (shared) {
  createServer((req, res) => {
    if (req.headers.host !== shared.host + ':47751') return res.writeHead(404).end();
    const target = targetFor(shared.upstreamPort);
    proxyReadOnlyHost(req, res, target, real2 ? proxyOptions(target, req.headers.host) : { onBlocked });
  }).listen(47751, '127.0.0.1');
}
