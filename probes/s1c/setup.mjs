import fs from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { constants as osConstants, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { example } from './scene.mjs';
import { summary } from './report.mjs';

const exec = promisify(execFile);
const source = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(tmpdir(), 'miyoo-s1c');
const port = 47730;
const engines = {
  A: { entry: 'flow.jsx', packages: { '@xyflow/react': '13.0.3', react: '19.3.1', 'react-dom': '19.3.1' } },
  B: { entry: 'konva.js', packages: { konva: '10.13.0' } },
  D: { entry: 'canvas.js', packages: { rbush: '4.0.1' } },
};
const repeat = process.argv.includes('--flow-opt');
const a2Files = ['flow-opt.jsx', 'engine-adapter.js', 'flow-opt.css', 'thumbs-opt.js', 'scene-opt.mjs'];
if (repeat) {
  engines.A2 = { entry: 'flow-entry-opt.jsx', packages: engines.A.packages, files: a2Files };
  engines.A2X = { entry: 'flow-astryx.jsx', files: [...a2Files, 'flow-astryx.css'], packages: {
    ...engines.A.packages, '@astryxdesign/core': '0.7.21',
    '@astryxdesign/theme-neutral': '0.7.21', '@stylexjs/stylex': '0.19.0',
  } };
}
const tools = { esbuild: '0.28.2' };
const json = value => JSON.stringify(value, null, 2);
const npm = async (cwd, ...args) => (await exec('npm', args, { cwd, maxBuffer: 12 * 1024 ** 2,
  env: { ...process.env, npm_config_cache: path.join(work, 'npm-cache') } })).stdout;

async function packageInfo([name, version]) {
  const [info, times] = await Promise.all([
    npm(work, 'view', name + '@' + version, 'license', 'version', 'dist.unpackedSize', 'time.modified', '--json'),
    npm(work, 'view', name, 'time', '--json'),
  ]).then(values => values.map(JSON.parse));
  const now = new Date();
  const cutoff = new Date(now);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1);
  const releases = Object.keys(times).filter(key => /^\d+\.\d+\.\d+(?:[-+].+)?$/.test(key)
    && new Date(times[key]) >= cutoff && new Date(times[key]) <= now);
  return [name, { ...info, checkedAt: now.toISOString(), publishedAt: times[version],
    releases: releases.length, stable: releases.filter(key => /^\d+\.\d+\.\d+$/.test(key)).length }];
}

async function install(dir, dependencies) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), json({ name: 'miyoo-s1c', private: true, dependencies }));
  await npm(dir, 'install', '--no-audit', '--no-fund');
}

function dependencyPaths(node, result = new Map()) {
  for (const [name, item] of Object.entries(node.dependencies ?? {})) {
    if (item.path) result.set(item.path, { name, version: item.version, location: item.path });
    dependencyPaths(item, result);
  }
  return result;
}

async function runtimeLicenses(dir) {
  const tree = JSON.parse(await npm(dir, 'ls', '--prod', '--all', '--long', '--json'));
  return Promise.all([...dependencyPaths(tree).values()].map(async ({ name, version, location }) => {
    const manifest = JSON.parse(await fs.readFile(path.join(location, 'package.json'), 'utf8'));
    const files = (await fs.readdir(location)).filter(file => /^(?:licen[cs]e|copying)(?:[.\-_].*)?$/i.test(file));
    const texts = await Promise.all(files.map(async file => ({
      file, text: await fs.readFile(path.join(location, file), 'utf8'),
    })));
    return { name, version, license: manifest.license, texts };
  }));
}

async function build(esbuild, key, { entry, packages, files: extra = [] }) {
  const dir = path.join(work, key);
  await install(dir, packages);
  const files = ['app.js', 'bench.js', 'scene.mjs', 'thumbs.js', 'live.js', entry, ...extra];
  await Promise.all(files.map(file => fs.copyFile(path.join(source, file), path.join(dir, file))));
  const result = await esbuild.build({
    absWorkingDir: dir, entryPoints: [entry], bundle: true, minify: true, format: 'esm',
    define: { 'process.env.NODE_ENV': '"production"' }, legalComments: 'external',
    outfile: path.join(work, 'public', key + '.js'), metafile: true,
  });
  const bundle = await fs.readFile(path.join(work, 'public', key + '.js'));
  const cssPath = path.join(work, 'public', key + '.css');
  const css = await fs.readFile(cssPath).catch(() => null);
  const licenses = await runtimeLicenses(dir);
  return { bytes: bundle.length, gzip: gzipSync(bundle).length, cssBytes: css?.length ?? 0,
    cssGzip: css ? gzipSync(css).length : 0, licenses,
    source: Object.fromEntries(await Promise.all(files.map(async file => {
      const content = await fs.readFile(path.join(source, file), 'utf8');
      return [file, content.trimEnd().split('\n').length];
    }))),
    adapter: entry, inputs: Object.keys(result.metafile.inputs).length };
}

const s1 = 'http://127.0.0.1:47720';
const available = () => fetch(s1 + '/page/0').then(r => r.ok).catch(() => false);
async function startFixtureServer() {
  if (await available()) return;
  const child = spawn(process.execPath, [path.resolve(source, '../perf/server.mjs')], { stdio: 'inherit' });
  process.on('exit', () => child.kill());
  for (let i = 0; i < 30; i++) {
    if (await available()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('S1 合成页服务未监听 47720');
}

const publicDir = path.join(work, 'public');
const resultsFile = path.join(work, repeat ? '.results-2.json' : '.results.json');
const reportFile = path.join(source, '.summary.md');
const types = { '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.txt': 'text/plain' };
const send = (res, body, type, code = 200) => res.writeHead(code, {
  'content-type': type + '; charset=utf-8', 'cache-control': 'no-store',
}).end(body);
const serveFile = async (res, file) => send(res, await fs.readFile(file), types[path.extname(file)]);

await fs.mkdir(publicDir, { recursive: true });
await fs.mkdir(path.join(work, 'scenes'), { recursive: true });
const shellFile = path.join(publicDir, 'index.html');
await fs.copyFile(path.join(source, 'index.html'), shellFile);
const shell = await fs.readFile(shellFile, 'utf8');
const direct = [...Object.values(engines).flatMap(value => Object.entries(value.packages)), ...Object.entries(tools)];
const packages = Object.fromEntries(await Promise.all(direct.map(packageInfo)));
for (const [name, info] of Object.entries(packages)) {
  console.log(name, info.license, info.version, info['dist.unpackedSize'], info['time.modified']);
  if (!/^(MIT|Apache-2\.0)$/.test(info.license)) throw new Error('需核对直接依赖许可：' + name);
}
const tooling = path.join(work, 'build');
await install(tooling, tools);
const esbuild = await import(path.join(tooling, 'node_modules/esbuild/lib/main.js'));
const bundles = Object.fromEntries(await Promise.all(Object.entries(engines).map(
  async ([key, config]) => [key, await build(esbuild, key, config)])));
let measurements = {};
try { ({ measurements = {} } = JSON.parse(await fs.readFile(resultsFile, 'utf8'))); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const results = { packages, bundles, measurements };
let saving = Promise.resolve();
function persist() {
  saving = saving.catch(() => {}).then(async () => {
    const temporary = resultsFile + '.part';
    await fs.writeFile(temporary, json(results));
    await fs.rename(temporary, resultsFile);
    if (!repeat) await fs.writeFile(reportFile, summary(results));
  });
  return saving;
}
await persist();
await startFixtureServer();

const server = createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && pathname === '/results') {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 512 * 1024) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const { engine, tag, data } = JSON.parse(Buffer.concat(chunks));
      if (!Object.hasOwn(engines, engine) || typeof tag !== 'string') return res.writeHead(400).end();
      results.measurements[engine] ??= Object.create(null);
      Object.defineProperty(results.measurements[engine], tag, { value: data, enumerable: true, configurable: true });
      await persist();
      return res.writeHead(204).end();
    }
    if (req.method !== 'GET') return res.writeHead(405).end();
    if (pathname === '/ps') {
      const response = await fetch(s1 + '/ps');
      return send(res, await response.text(), 'application/json', response.status);
    }
    if (pathname === '/results') return send(res, json(results), 'application/json');
    if (pathname === '/') {
      return send(res, '<meta charset="utf-8"><title>S1c 画布对标</title>'
        + (repeat ? '<a href="/A2">A2 React Flow</a> · <a href="/A2X">A2 Astryx</a> · ' : '')
        + '<a href="/A">A React Flow</a> · <a href="/B">B Konva</a> · <a href="/D">D Canvas2D</a>', 'text/html');
    }
    if (Object.hasOwn(engines, pathname.slice(1))) {
      const candidate = pathname.slice(1);
      return send(res, shell.replace('__ENTRY__', '/' + candidate + '.js').replace(
        '<link rel="stylesheet" href="/flow.css">', bundles[candidate].cssBytes ? '<link rel="stylesheet" href="/' + candidate + '.css">' : ''),
      'text/html');
    }
    if (/^\/\w+\.(js|css)(\.LEGAL\.txt)?$/.test(pathname) && Object.hasOwn(engines, pathname.slice(1).split('.')[0])) {
      return await serveFile(res, path.join(publicDir, pathname.slice(1)));
    }
    if (pathname === '/scenes/example.json') return send(res, json(example()), 'application/json');
    if (/^\/scenes\/[\w-]+\.json$/.test(pathname)) return await serveFile(res, path.join(work, pathname.slice(1)));
    res.writeHead(404).end();
  } catch (error) {
    res.writeHead(error.code === 'ENOENT' ? 404 : 500).end(String(error));
  }
});
server.listen(port, '127.0.0.1', () => {
  console.log('候选页面（与合成页同站）：' + Object.keys(engines).map(key => 'http://canvas.localhost:' + port + '/' + key).join('、'));
  console.log('可加 ?n=1000、?n=3000、?heavy 或 ?scene=/scenes/example.json；本地外部场景放 ' + path.join(work, 'scenes'));
  console.log('结果：' + resultsFile + '\n汇总：' + (repeat ? path.join(source, '.summary-2.md') : reportFile));
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(128 + osConstants.signals[signal]));
