import http from 'node:http';
import { readFile, mkdir, appendFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cookie } from './cookie.mjs';

const output = join(tmpdir(), 'miyoo-s1d');
await mkdir(output, { recursive: true });
const exec = promisify(execFile);
const upstream = 47745;
const canvasPorts = [47740, 47743];
const projectPorts = [47741, 47742, 47744];
const assets = new Map([
  ['/','index.html'], ['/canvas.js','canvas.js'], ['/suite.js','suite.js'],
  ['/bridge.js','bridge.js'], ['/heavy.js','heavy.js'], ['/cookie.js','cookie.js'],
]);
const sendJson = (res, value) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(value));
};
async function sampleProcesses() {
  const { stdout } = await exec('ps', ['-axo', 'pid=,pcpu=,comm=']);
  const renderers = [], busy = [];
  for (const line of stdout.split('\n')) {
    const row = line.trim().match(/^(\d+)\s+([\d.]+)\s+(.+)$/);
    if (!row) continue;
    const [, pid, cpu, command] = row;
    if (/\/Orca( Helper)? \(Renderer\)(?:$|\.app\/)/.test(command)) {
      renderers.push({ pid: Number(pid), cpu: Number(cpu) });
    } else if (Number(cpu) >= 20) {
      const kind = /\/Orca(?:[ /]|$)/.test(command) ? 'Orca non-renderer' :
        command.endsWith('/WindowServer') ? 'WindowServer' : 'other';
      busy.push({ kind, cpu: Number(cpu) });
    }
  }
  return { renderers, busy };
}

async function asset(res, filename) {
  res.setHeader('content-type', filename.endsWith('.html')
    ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8');
  res.end(await readFile(new URL(filename, import.meta.url)));
}
function fixture(res, site) {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><meta charset="utf-8"><title>S1d project</title>
    <style>body{margin:0;font:32px system-ui;background:#edf3f5;color:#162f49}
    main{padding:24px}iframe{width:1px;height:1px;border:0}</style>
    <main>S1d project</main>
    <script>window.s1dSite=${JSON.stringify(site)};</script>
    <script src="/bridge.js"></script>
    <script type="module" src="/heavy.js"></script>`);
}
function project(req, res, port) {
  // H-style reverse proxy based on S0-b. Each public origin remains distinct from upstream.
  const headers = { ...req.headers, host: '127.0.0.1:' + upstream, 'x-s1d-port': port };
  const upstreamReq = http.request({ hostname: '127.0.0.1', port: upstream,
    path: req.url, method: req.method, headers }, response => {
    const outgoing = { ...response.headers };
    if (port === 47744 && outgoing['content-type']?.startsWith('text/html')) {
      outgoing['origin-agent-cluster'] = '?1';
    }
    const url = new URL(req.url, 'http://localhost');
    if (port === 47742 && url.searchParams.get('rewrite') !== '0' && outgoing['set-cookie']) {
      outgoing['set-cookie'] = outgoing['set-cookie'].map(value =>
        value.replace(/;\s*(?:SameSite=[^;]*|Secure)(?=;|$)/gi, '') + '; SameSite=None; Secure');
    }
    res.writeHead(response.statusCode, outgoing);
    response.pipe(res);
  });
  upstreamReq.on('error', () => res.writeHead(502).end('upstream unavailable'));
  req.pipe(upstreamReq);
}

const allowedHosts = new Map([
  [47740, 'canvas.localhost'], [47743, 'canvas.localhost'], [47741, 'app.canvas.localhost'],
  [47744, 'app.canvas.localhost'], [47742, '127.0.0.1'], [upstream, '127.0.0.1'],
]);
const bind = (port, handler) => new Promise((resolve, reject) => {
  const server = http.createServer(async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    try {
      if (req.headers.host !== allowedHosts.get(port) + ':' + port) return res.writeHead(400).end();
      await handler(req, res, new URL(req.url, 'http://localhost'));
    } catch (error) {
      console.error(error.message);
      res.writeHead(500).end();
    }
  });
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server));
});

const servers = [];
try {
  servers.push(await bind(upstream, async (req, res, url) => {
    const port = Number(req.headers['x-s1d-port']);
    if (!projectPorts.includes(port)) return res.writeHead(403).end();
    if (cookie(req, res, url)) return;
    if (url.pathname === '/heavy') return fixture(res, req.headers['sec-fetch-site'] ?? null);
    if (url.pathname === '/nested') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end('<!doctype html><meta charset="utf-8"><title>Same-origin child</title>');
    }
    const file = assets.get(url.pathname);
    if (file && url.pathname !== '/') return asset(res, file);
    res.writeHead(404).end();
  }));
  for (const port of projectPorts) {
    servers.push(await bind(port, (req, res) => project(req, res, port)));
  }
  for (const port of canvasPorts) {
    servers.push(await bind(port, async (req, res, url) => {
      if (port === 47743 && url.pathname === '/') res.setHeader('origin-agent-cluster', '?1');
      if (url.pathname === '/processes') return sendJson(res, await sampleProcesses());
      if (url.pathname === '/results' && req.method === 'POST') {
        if (req.headers.origin !== 'http://canvas.localhost:' + port) return res.writeHead(403).end();
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 256_000) return res.writeHead(413).end();
          chunks.push(chunk);
        }
        const data = JSON.parse(Buffer.concat(chunks));
        await appendFile(join(output, 'results.jsonl'), JSON.stringify(data) + '\n');
        return res.end('ok');
      }
      const file = assets.get(url.pathname);
      if (file) return asset(res, file);
      res.writeHead(404).end();
    }));
  }
} catch (error) {
  servers.forEach(server => server.close());
  throw error;
}
console.log('S1d: http://canvas.localhost:47740 / http://canvas.localhost:47743');
console.log('Results: ' + join(output, 'results.jsonl'));
