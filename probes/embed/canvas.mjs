// S0-b 画布 + 反向代理（注入桥脚本）。画布源 127.0.0.1:47710。
// 两种代理形态：H = 主机名分域（app.localhost:47710 → 上游整站，根路径不变）；P = 路径前缀（127.0.0.1:47710/p/app/ → 上游，与画布同源）。
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_PORT, API_PORT } from './app.mjs'

export const CANVAS_PORT = 47710
const here = path.dirname(fileURLToPath(import.meta.url))
const TARGETS = { app: { host: '127.0.0.1', port: APP_PORT }, vite: { host: '127.0.0.1', port: 5173 } } // 子域名 → 上游
const UP_ORIGIN_OF = (t) => `http://${t.host}:${t.port}`
const UP_ORIGIN = `http://127.0.0.1:${APP_PORT}`
let PROXY_RULES = [{ scope: 'proxy', method: 'POST', path: '/api/order', status: 409, body: { error: 'mock-conflict(proxy)' } }]
let BRIDGE_RULES = [
  { method: 'POST', url: '/api/order', status: 409, body: { error: 'mock-conflict(bridge)' } },
  { method: 'GET', url: `http://127.0.0.1:${API_PORT}/api/data`, status: 409, body: { error: 'mock-cross(bridge)' } }
]
export const setRules = (p, b) => { if (p) PROXY_RULES = p; if (b) BRIDGE_RULES = b }
let results = {}
const FLAGS = { copyNonce: true }

const bridgeSrc = (cfg) => `window.__MIYOO_CFG=${JSON.stringify(cfg)};\n` + fs.readFileSync(path.join(here, 'bridge.js'), 'utf8')

function stripCsp(csp) { // 去掉 frame-ancestors；其余原样保留
  return csp.split(',').map(policy => policy.split(';').map(s => s.trim())
    .filter(s => s && !/^frame-ancestors\b/i.test(s)).join('; ')).filter(Boolean).join(', ')
}
function injectHtml(html, scriptSrc, mode, base) {
  const nonce = FLAGS.copyNonce ? (html.match(/<script[^>]*\snonce="([^"]+)"/i) || [])[1] : undefined
  const tag = `<script src="${scriptSrc}"${nonce ? ` nonce="${nonce}"` : ''}></script>`
  if (mode === 'P') html = html.replace(/(\s(?:src|href|action)=")\/(?!\/)/gi, `$1${base}/`) // 根路径 → 前缀
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + tag) : tag + html
}

function proxy(req, res, { target, mode, base, rules = PROXY_RULES, bridgeRules = BRIDGE_RULES,
  preserveFramePolicy = false, originAgentCluster, bridgeExtra = '', onStatus }) {
  const UP_ORIGIN = UP_ORIGIN_OF(target)
  const u = new URL(req.url, 'http://x')
  const upPath = mode === 'P' ? u.pathname.slice(base.length) + u.search || '/' : req.url
  const logical = mode === 'P' ? (u.pathname.slice(base.length) || '/') : u.pathname
  const rule = rules.find((r) => r.method === req.method && r.path === logical)
  if (rule) { res.writeHead(rule.status, { 'content-type': 'application/json', 'x-miyoo-mock': 'proxy' }); return res.end(JSON.stringify(rule.body)) }
  if (u.pathname === (mode === 'P' ? base : '') + '/__miyoo/bridge.js' || u.pathname === '/__miyoo/bridge.js') {
    res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' })
    return res.end(bridgeSrc({ rules: bridgeRules, base: mode === 'P' ? base : '', mode }) + '\n' + bridgeExtra)
  }
  const headers = { ...req.headers, host: `${target.host}:${target.port}`, 'accept-encoding': 'identity' }
  if (headers.origin) headers.origin = UP_ORIGIN // 上游常校验 Origin/Referer
  if (headers.referer) headers.referer = UP_ORIGIN + new URL(headers.referer).pathname.replace(mode === 'P' ? base : '', '')
  const up = http.request({ host: target.host, port: target.port, method: req.method, path: upPath, headers }, (ur) => {
    onStatus?.(ur.statusCode)
    const h = { ...ur.headers }
    if (originAgentCluster === true) h['origin-agent-cluster'] = '?1'
    if (originAgentCluster === false) delete h['origin-agent-cluster']
    if (!preserveFramePolicy) {
      delete h['x-frame-options']
      if (h['content-security-policy']) { const c = stripCsp(h['content-security-policy']); if (c) h['content-security-policy'] = c; else delete h['content-security-policy'] }
    }
    if (h.location) { const rel = h.location.startsWith(UP_ORIGIN) ? h.location.slice(UP_ORIGIN.length) : h.location; h.location = rel.startsWith('/') ? (mode === 'P' ? base : '') + rel : rel }
    if (h['set-cookie']) h['set-cookie'] = h['set-cookie'].map((c) => c.replace(/;\s*Domain=[^;]*/i, '').replace(/;\s*Path=\//i, mode === 'P' ? `; Path=${base}/` : '; Path=/'))
    const ct = String(h['content-type'] || '')
    if (req.method !== 'HEAD' && ct.startsWith('text/html') && (!h['content-encoding'] || h['content-encoding'] === 'identity')) {
      const chunks = []
      ur.on('data', (c) => chunks.push(c))
      ur.on('end', () => {
        const body = injectHtml(Buffer.concat(chunks).toString('utf8'), (mode === 'P' ? base : '') + '/__miyoo/bridge.js', mode, base)
        delete h['transfer-encoding']; h['content-length'] = Buffer.byteLength(body)
        res.writeHead(ur.statusCode, h); res.end(body)
      })
    } else { res.writeHead(ur.statusCode, h); ur.pipe(res) } // 流式透传（含 SSE）
  })
  up.on('error', (e) => { res.writeHead(502).end('proxy error ' + e.message) })
  req.pipe(up)
}

// 默认保留上游嵌入限制，只转发 GET/HEAD。写入例外须匹配同源 POST 和精确路径。
export function proxyReadOnlyHost(req, res, target, {
  postPaths = [], onBlocked, preserveFramePolicy = true, originAgentCluster, bridgeExtra, onRead, onPostStatus,
} = {}) {
  const { pathname, search } = new URL(req.url, 'http://localhost')
  const allowedPost = req.method === 'POST' && !search && postPaths.includes(pathname)
    && req.url === pathname && req.headers.origin === 'http://' + req.headers.host
  if (req.method !== 'GET' && req.method !== 'HEAD' && !allowedPost) {
    onBlocked?.(req.method, pathname)
    return res.writeHead(405, { allow: 'GET, HEAD' }).end()
  }
  if (!allowedPost) onRead?.(req)
  return proxy(req, res, { target, mode: 'H', base: '', rules: [], bridgeRules: [],
    preserveFramePolicy, originAgentCluster, bridgeExtra, onStatus: allowedPost ? onPostStatus : undefined })
}

function tunnel(req, sock, head, { target, mode, base }) { // WebSocket 透传
  const UP_ORIGIN = UP_ORIGIN_OF(target)
  const up = net.connect(target.port, target.host, () => {
    const p = mode === 'P' ? req.url.slice(base.length) : req.url
    const hs = { ...req.headers, host: `${target.host}:${target.port}` }
    if (hs.origin) hs.origin = UP_ORIGIN
    up.write(`${req.method} ${p} HTTP/1.1\r\n` + Object.entries(hs).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n')
    if (head && head.length) up.write(head)
    sock.pipe(up); up.pipe(sock)
  })
  up.on('error', () => sock.destroy()); sock.on('error', () => up.destroy())
}

function route(req) {
  const host = String(req.headers.host || '').split(':')[0]
  let sub = null
  if (host.endsWith('.canvas.localhost')) sub = host.slice(0, -'.canvas.localhost'.length) // 与画布同站
  else if (host !== 'canvas.localhost' && host.endsWith('.localhost')) sub = host.slice(0, -'.localhost'.length) // 与画布跨站
  if (sub && TARGETS[sub]) return { target: TARGETS[sub], mode: 'H', base: '' }
  const m = /^\/p\/([a-z0-9-]+)(\/|$)/.exec(req.url)
  if (m && TARGETS[m[1]]) return { target: TARGETS[m[1]], mode: 'P', base: `/p/${m[1]}` }
  return null
}

export function startCanvas() {
  const srv = http.createServer((req, res) => {
    const r = route(req)
    if (r) return proxy(req, res, r)
    const u = new URL(req.url, 'http://x')
    if (u.pathname === '/' || u.pathname === '/harness') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(path.join(here, 'harness.html'))) }
    if (u.pathname === '/rules' && req.method === 'POST') { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { const o = JSON.parse(b); PROXY_RULES = o.proxy || []; BRIDGE_RULES = o.bridge || []; if ('copyNonce' in o) FLAGS.copyNonce = o.copyNonce; res.end('ok') }); return }
    if (u.pathname === '/results' && req.method === 'POST') { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { const tag = u.searchParams.get('tag') || 'default'; results[tag] = JSON.parse(b); fs.writeFileSync(path.join(here, '.results.json'), JSON.stringify(results, null, 2)); res.end('ok') }); return }
    if (u.pathname === '/results') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(results, null, 2)) }
    res.writeHead(404).end('nf')
  })
  srv.on('upgrade', (req, sock, head) => { const r = route(req); r ? tunnel(req, sock, head, r) : sock.destroy() })
  srv.listen(CANVAS_PORT, '127.0.0.1')
  return srv
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { startApp } = await import('./app.mjs')
  startApp(); startCanvas(); console.log('canvas', CANVAS_PORT)
}
