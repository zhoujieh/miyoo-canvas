// 探针 HTTP 服务：127.0.0.1 固定端口；/status、/、/mcp（Streamable HTTP，无状态 JSON）。
// 既可被 worker 直接 import 在进程内跑（label=in-worker），也可作为独立进程运行（label=detached，带锁与空闲退出）。
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { SERVER_PORT, acquireLock, releaseLock, envSnapshot, log, pidAlive } from '../lib/common.mjs'

const TOOL = {
  name: 'probe_info',
  description: 'MiYoo S0 probe: returns the serving process info (pid, node, PATH).',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false }
}

export function createProbeServer({ label, port, idleMs = 0, actions = {}, onClose } = {}) {
  const state = { label, port, startedAt: Date.now(), lastRequestAt: Date.now(), requests: 0, clients: [] }
  const srv = http.createServer(async (req, res) => {
    // 防 DNS 重绑定：只接受 127.0.0.1:<port> / localhost:<port>
    const host = String(req.headers.host || '')
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      res.writeHead(403).end('bad host')
      return
    }
    const url = new URL(req.url, `http://${host}`)
    // /status 只读观测，不算活动（否则监控本身会让空闲退出永远不触发）
    if (url.pathname !== '/status') state.lastRequestAt = Date.now()
    state.requests++
    try {
      if (url.pathname === '/status') return json(res, 200, status())
      if (url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        return res.end(`<!doctype html><meta charset=utf-8><title>MiYoo probe ${label}</title><body style="font:14px system-ui;padding:24px"><h2>MiYoo probe (${label})</h2><pre id=s>loading…</pre><script>fetch('/status').then(r=>r.json()).then(j=>{document.getElementById('s').textContent=JSON.stringify({...j,origin:location.origin,ua:navigator.userAgent},null,2)})</script>`)
      }
      if (url.pathname.startsWith('/act/') && req.method === 'POST') {
        const fn = actions[url.pathname.slice(5)]
        if (!fn) return json(res, 404, { error: 'no such action' })
        return json(res, 200, await fn())
      }
      if (url.pathname === '/mcp') return await mcp(req, res)
      json(res, 404, { error: 'not found' })
    } catch (e) {
      log(label, `request error ${e && e.stack}`)
      json(res, 500, { error: String(e && e.message) })
    }
  })

  function status() {
    return { label, port, uptimeMs: Date.now() - state.startedAt, idleForMs: Date.now() - state.lastRequestAt, idleMs, requests: state.requests, clients: state.clients, ...envSnapshot(), envKeys: undefined }
  }
  function json(res, code, obj) {
    res.writeHead(code, { 'content-type': 'application/json' })
    res.end(JSON.stringify(obj))
  }
  async function mcp(req, res) {
    if (req.method === 'DELETE') return res.writeHead(200).end()
    if (req.method !== 'POST') return res.writeHead(405, { allow: 'POST' }).end()
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')
    const msgs = Array.isArray(body) ? body : [body]
    const out = []
    for (const m of msgs) {
      const r = handleRpc(m)
      if (r) out.push(r)
    }
    log(label, `mcp ${msgs.map((m) => m.method).join(',')} ua=${req.headers['user-agent'] || ''}`)
    if (out.length === 0) return res.writeHead(202).end()
    json(res, 200, Array.isArray(body) ? out : out[0])
  }
  function handleRpc(m) {
    if (!m || m.id === undefined) return null // 通知
    const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result })
    if (m.method === 'initialize') {
      const ci = m.params && m.params.clientInfo
      if (ci) {
        state.clients.push({ ...ci, at: new Date().toISOString() })
        log(label, `mcp initialize clientInfo=${JSON.stringify(ci)} proto=${m.params.protocolVersion}`)
      }
      return ok({ protocolVersion: (m.params && m.params.protocolVersion) || '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: `miyoo-probe-url`, version: '0.0.1' } })
    }
    if (m.method === 'ping') return ok({})
    if (m.method === 'tools/list') return ok({ tools: [TOOL] })
    if (m.method === 'tools/call') {
      log(label, `mcp tools/call ${m.params && m.params.name}`)
      return ok({ content: [{ type: 'text', text: JSON.stringify({ transport: 'url', via: label, ...envSnapshot(), envKeys: undefined }) }] })
    }
    return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } }
  }

  let timer
  const api = {
    state,
    listen() {
      return new Promise((resolve, reject) => {
        srv.once('error', reject)
        srv.listen(port, '127.0.0.1', () => {
          srv.off('error', reject)
          log(label, `listening 127.0.0.1:${port} idleMs=${idleMs}`)
          if (idleMs > 0) {
            timer = setInterval(() => {
              if (Date.now() - state.lastRequestAt > idleMs) {
                log(label, `idle ${idleMs}ms → exit`)
                api.close().then(() => process.exit(0))
              }
            }, 5000)
          }
          resolve()
        })
      })
    },
    async close() {
      clearInterval(timer)
      srv.closeAllConnections?.()
      await new Promise((r) => srv.close(r))
      onClose?.()
    }
  }
  return api
}

// 作为独立进程运行
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.MIYOO_PORT) || SERVER_PORT
  const idleMs = Number(process.env.MIYOO_IDLE_MS) || 5 * 60 * 1000
  const lock = acquireLock('server', { port })
  if (!lock.ok) {
    log('detached', `lock held by pid=${lock.held && lock.held.pid} → exit 4`)
    process.exit(4)
  }
  log('detached', `start ppid=${process.ppid} execPath=${process.execPath} node=${process.versions.node} electron=${process.versions.electron || '-'}`)
  const srv = createProbeServer({ label: 'detached', port, idleMs, onClose: () => releaseLock(lock.file) })
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { log('detached', `signal ${sig}`); srv.close().then(() => process.exit(0)) })
  process.on('exit', () => releaseLock(lock.file))
  srv.listen().catch((e) => {
    log('detached', `listen failed ${e.code} → exit 3`)
    releaseLock(lock.file)
    process.exit(3)
  })
  // 父进程（worker）死亡不影响本进程：独立会话，靠空闲退出收尾
  void pidAlive
}
