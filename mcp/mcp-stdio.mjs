// 探针 stdio MCP：运行时由 worker 落盘到 ~/.miyoo/runtime/，由 sh -c 启动。纯 Node 内置模块，自包含。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'

const home = process.env.MIYOO_HOME || path.join(os.homedir(), '.miyoo')
const logf = path.join(home, 'runtime', 'probe.log')
const log = (m) => { try { fs.appendFileSync(logf, `${new Date().toISOString()} [mcp-stdio] pid=${process.pid} ${m}\n`) } catch {} }
log(`start ppid=${process.ppid} execPath=${process.execPath} node=${process.versions.node} cwd=${process.cwd()} PATH=${process.env.PATH}`)

const info = () => ({ transport: 'stdio', pid: process.pid, ppid: process.ppid, execPath: process.execPath, node: process.versions.node, cwd: process.cwd(), PATH: process.env.PATH, argv: process.argv })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n')
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  let m
  try { m = JSON.parse(line) } catch { return }
  if (m.id === undefined) return
  if (m.method === 'initialize') {
    log(`initialize clientInfo=${JSON.stringify(m.params && m.params.clientInfo)} proto=${m.params && m.params.protocolVersion}`)
    return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: (m.params && m.params.protocolVersion) || '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'miyoo-probe-stdio', version: '0.0.1' } } })
  }
  if (m.method === 'ping') return send({ jsonrpc: '2.0', id: m.id, result: {} })
  if (m.method === 'tools/list') return send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'probe_info', description: 'MiYoo S0 probe (stdio): returns the process info.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] } })
  if (m.method === 'tools/call') {
    log('tools/call')
    return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(info()) }] } })
  }
  send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } })
})
rl.on('close', () => { log('stdin closed → exit'); process.exit(0) })
