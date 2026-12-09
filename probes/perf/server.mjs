// S1 性能探针服务：只听 127.0.0.1。
// 画布页 canvas.localhost:47720；合成项目页 p.canvas.localhost:47720/page/<n>（与画布同站、不同源）。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = 47720;
const RESULTS = path.join(DIR, '.results.json');
const HEAVY_KINDS = new Set(['dom20k', 'anim', 'gl', 'cv2d', 'video', 'cpu30', 'cpu100', 'images', 'poll']);

function pageHtml(n, delay) {
  const hue = (n * 47) % 360;
  let cards = '';
  for (let i = 0; i < 120; i++) {
    cards += `<li><b>项目 ${n}-${i}</b><span>说明文字 ${i * 7 % 13}</span><i style="width:${(i * 37) % 100}%"></i></li>`;
  }
  return `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>合成页 ${n}</title>
<style>body{margin:0;font:14px system-ui;background:hsl(${hue} 40% 96%)}
header{padding:16px;background:hsl(${hue} 60% 45%);color:#fff;font-size:20px}
ul{list-style:none;margin:0;padding:8px}li{background:#fff;margin:8px;padding:10px;border-radius:8px;box-shadow:0 1px 3px #0002}
li span{display:block;color:#666;margin:4px 0}li i{display:block;height:6px;background:hsl(${hue} 60% 55%);border-radius:3px}
.fab{position:fixed;right:16px;bottom:16px;width:48px;height:48px;border-radius:50%;background:hsl(${hue} 70% 50%)}</style>
<header>板 ${n}</header><ul>${cards}</ul><div class=fab></div>
<script>fetch('/api/n/${n}').then(r=>r.json()).then(d=>{document.title+=' '+d.ok});</script>`;
}

const server = http.createServer((req, res) => {
  const host = (req.headers.host || '').split(':')[0];
  if (!/^(canvas|p\.canvas|127\.0\.0\.1|localhost)(\.localhost)?$/.test(host) && !host.endsWith('.localhost')) { res.writeHead(403).end(); return; }
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/' || u.pathname === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(path.join(DIR, 'index.html')));
  }
  if (u.pathname === '/render.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(path.join(DIR, 'render.js')));
  }
  if (['/s1b.js', '/s1b-thumbs.js', '/s1b-edges.js', '/s1b-mixed.js', '/s1b-heavy.js', '/heavy-page.js'].includes(u.pathname)) {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(path.join(DIR, u.pathname)));
  }
  if (u.pathname.startsWith('/heavy/') && HEAVY_KINDS.has(u.pathname.slice(7))) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(path.join(DIR, 'heavy.html')));
  }
  if (u.pathname === '/heavy-poll') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ time: Date.now() }));
  }
  let m;
  if ((m = u.pathname.match(/^\/page\/(\d+)$/))) {
    const delay = Number(u.searchParams.get('delay') || 0);
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(pageHtml(Number(m[1])));
    }, delay);
    return;
  }
  if ((m = u.pathname.match(/^\/api\/n\/(\d+)$/))) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: 'ok' + m[1] }));
  }
  if (u.pathname === '/ps') { // 统计 Orca 渲染相关进程的 RSS（MiB），供内存实测
    execFile('ps', ['-axo', 'rss=,command='], (e, out) => {
      let total = 0, count = 0;
      for (const line of String(out).split('\n')) {
        if (/Orca Helper/.test(line) && /(Renderer|GPU)/.test(line)) {
          const rss = Number(line.trim().split(/\s+/)[0]); if (rss) { total += rss; count++; }
        }
      }
      res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify({ mib: Math.round(total / 1024), procs: count }));
    });
    return;
  }
  if (u.pathname === '/results' && req.method === 'POST') {
    let b = ''; req.on('data', d => b += d); req.on('end', () => {
      let all = {}; try { all = JSON.parse(fs.readFileSync(RESULTS, 'utf8')); } catch {}
      const body = JSON.parse(b); all[body.tag] = body.data; fs.writeFileSync(RESULTS, JSON.stringify(all, null, 1));
      res.writeHead(200, { 'access-control-allow-origin': '*' }).end('ok');
    });
    return;
  }
  if (u.pathname === '/results') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(fs.existsSync(RESULTS) ? fs.readFileSync(RESULTS) : '{}');
  }
  res.writeHead(404).end('nf');
});

// 每个本地探针连接每秒接收 50 条短文本，合成页不发送业务消息。
const pollSockets = new Set();
let pollTimer;
let messageId = 0;
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (req.url !== '/heavy-ws' || !key || req.headers.upgrade?.toLowerCase() !== 'websocket') {
    socket.destroy();
    return;
  }
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  pollSockets.add(socket);
  socket.on('error', () => socket.destroy());
  socket.once('data', () => socket.end(Buffer.from([0x88, 0])));
  socket.once('close', () => {
    pollSockets.delete(socket);
    if (!pollSockets.size) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  });
  pollTimer ??= setInterval(() => {
    const payload = Buffer.from(String(++messageId));
    const frame = Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
    for (const client of pollSockets) if (!client.writableNeedDrain) client.write(frame);
  }, 20);
});
server.listen(PORT, '127.0.0.1', () => console.log('perf server on', PORT));
