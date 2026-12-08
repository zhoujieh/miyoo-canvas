// S0-b 假项目：模拟「项目自己的开发服务」。端口 47701；另起 47702 作为页面直连的跨域 API。
// 刻意包含：Cookie、CSP（'self' 与 nonce 两种）、X-Frame-Options、绝对 URL 重定向、校验 Origin 的 POST、WebSocket 推送（HMR 式）、SSE、写死上游绝对地址的资源。
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import crypto from 'node:crypto'

export const APP_PORT = 47701
export const API_PORT = 47702
const ORIGIN = `http://127.0.0.1:${APP_PORT}`

const APP_JS = `
const $ = (s) => document.querySelector(s)
const out = {}
async function step(name, fn) { try { out[name] = await fn() } catch (e) { out[name] = 'ERR ' + (e && e.name) } $('#r-' + name).textContent = String(out[name]); document.body.dataset.done = Object.keys(out).length }
document.cookie = 'pref=dark; Path=/'
localStorage.setItem('seen', '1')
async function run() {
  await step('order', async () => (await fetch('/api/order', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status)
  await step('xhr', () => new Promise((res) => { const x = new XMLHttpRequest(); x.open('POST', '/api/order'); x.onload = () => res(x.status); x.onerror = () => res('xhr-error'); x.send('{}') }))
  await step('cross', async () => (await fetch('http://127.0.0.1:${API_PORT}/api/data')).status)
  await step('abs', async () => (await fetch('${ORIGIN}/api/whoami')).status)
  await step('who', async () => JSON.stringify(await (await fetch('/api/whoami')).json()))
  await step('ls', async () => localStorage.getItem('seen'))
  await step('ws', () => new Promise((res) => { let n = 0; const w = new WebSocket((location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host + '/hmr'); w.onmessage = () => { n++; if (n === 2) { res('ticks:' + n); w.close() } }; w.onerror = () => res('ws-error'); setTimeout(() => res('ws-timeout:' + n), 6000) }))
  await step('sse', () => new Promise((res) => { const e = new EventSource('/sse'); e.onmessage = (m) => { e.close(); res(m.data) }; e.onerror = () => { e.close(); res('sse-error') }; setTimeout(() => res('sse-timeout'), 5000) }))
}
$('#buy').onclick = () => fetch('/api/order', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => { $('#click').textContent = 'click:' + r.status })
run()
`

function page(nonce) {
  const n = nonce ? ` nonce="${nonce}"` : ''
  const names = ['order', 'xhr', 'cross', 'abs', 'who', 'ls', 'ws', 'sse']
  return `<!doctype html><html><head><meta charset="utf-8"><title>fake app</title>
<link rel="stylesheet" href="/assets/app.css"></head>
<body><h1 id="title">订单确认</h1><button id="buy" style="padding:12px 24px">提交订单</button> <span id="click"></span>
<table>${names.map((k) => `<tr><td>${k}</td><td id="r-${k}">…</td></tr>`).join('')}</table>
<script${n} src="/assets/app.js"></script>
<script${n} src="${ORIGIN}/assets/abs.js"></script>
</body></html>`
}

export function startApp() {
  const app = http.createServer((req, res) => {
    const u = new URL(req.url, ORIGIN)
    const json = (c, o, h = {}) => { res.writeHead(c, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(o)) }
    if (u.pathname === '/assets/app.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(APP_JS) }
    if (u.pathname === '/assets/abs.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end('window.__abs_loaded = true; document.title += " [abs]"') }
    if (u.pathname === '/assets/app.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end('body{font:15px system-ui;padding:16px} td{padding:2px 8px;border-bottom:1px solid #ddd} h1{color:#264}') }
    if (u.pathname === '/api/order' && req.method === 'POST') {
      const o = req.headers.origin
      if (o && o !== ORIGIN) return json(403, { error: 'bad origin', origin: o })
      return json(200, { ok: true })
    }
    if (u.pathname === '/api/whoami') return json(200, { cookieNames: (req.headers.cookie || '').split(';').map((c) => c.trim().split('=')[0]).filter(Boolean).sort(), host: req.headers.host })
    if (u.pathname === '/redirect') { res.writeHead(302, { location: `${ORIGIN}/` }); return res.end() }
    if (u.pathname === '/sse') { res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }); res.write('data: hello\n\n'); const t = setInterval(() => res.write('data: tick\n\n'), 1000); req.on('close', () => clearInterval(t)); return }
    const cookies = ['sid=abc123; HttpOnly; Path=/; SameSite=Lax', 'xsite=1; Path=/; SameSite=None; Secure']
    if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': cookies }); return res.end(page()) }
    if (u.pathname === '/csp') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': cookies, 'content-security-policy': `default-src 'self'; script-src 'self' ${ORIGIN}; connect-src 'self' ws: wss:; frame-ancestors 'none'` }); return res.end(page()) }
    if (u.pathname === '/csp-nonce') { const nonce = crypto.randomBytes(8).toString('hex'); res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': `default-src 'self'; script-src 'nonce-${nonce}'; connect-src 'self' ws: wss: http://127.0.0.1:${API_PORT}; frame-ancestors 'none'` }); return res.end(page(nonce)) }
    if (u.pathname === '/xfo') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'" }); return res.end(page()) }
    res.writeHead(404).end('nf')
  })
  // 最小 WebSocket 服务（RFC 6455，仅文本帧下行）：每 800ms 推一条，模拟 HMR
  app.on('upgrade', (req, sock) => {
    if (!req.url.startsWith('/hmr')) return sock.destroy()
    const key = req.headers['sec-websocket-key']
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    const frame = (s) => { const b = Buffer.from(s); return Buffer.concat([Buffer.from([0x81, b.length]), b]) }
    const t = setInterval(() => sock.write(frame(JSON.stringify({ type: 'update', origin: req.headers.origin || null, host: req.headers.host }))), 800)
    sock.on('close', () => clearInterval(t)); sock.on('error', () => clearInterval(t)); sock.on('data', () => {})
  })
  const api = http.createServer((req, res) => {
    const h = { 'access-control-allow-origin': '*', 'content-type': 'application/json' }
    res.writeHead(200, h); res.end(JSON.stringify({ from: 'api47702' }))
  })
  app.listen(APP_PORT, '127.0.0.1'); api.listen(API_PORT, '127.0.0.1')
  return { app, api }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) { startApp(); console.log('app', APP_PORT, 'api', API_PORT) }
