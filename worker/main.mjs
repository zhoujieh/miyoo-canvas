// S0-a 探针 worker：状态栏常驻、拉起服务、落盘 MCP、提供命令。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, execFile } from 'node:child_process'
import { SERVER_PORT, INWORKER_PORT, runtimeDir, log, envSnapshot, acquireLock, releaseLock } from '../lib/common.mjs'
import { createProbeServer } from '../server/probe-server.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const URL_MAIN = `http://127.0.0.1:${SERVER_PORT}/`
const ORCA_FALLBACK = '/Applications/Orca.app/Contents/Resources/bin/orca'

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15000, ...opts }, (err, stdout, stderr) =>
      resolve({ cmd, args, ok: !err, code: err && err.code, stdout: String(stdout).slice(0, 2000), stderr: String(stderr).slice(0, 2000) })
    )
  })
}
async function fetchStatus(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(1500) })
    return await r.json()
  } catch {
    return null
  }
}
function findNode() {
  const dirs = (process.env.PATH || '').split(path.delimiter)
  for (const d of [...dirs, '/usr/local/bin', '/opt/homebrew/bin']) {
    const p = path.join(d, 'node')
    try { fs.accessSync(p, fs.constants.X_OK); return { cmd: p, env: {} , how: `PATH/fallback ${d}` } } catch {}
  }
  return { cmd: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' }, how: 'execPath+ELECTRON_RUN_AS_NODE' }
}
async function ensureDetachedServer() {
  const have = await fetchStatus(SERVER_PORT)
  if (have) return { started: false, existing: have.pid }
  const node = process.versions.electron ? findNode() : { cmd: process.execPath, env: {}, how: 'execPath' }
  const child = spawn(node.cmd, [path.join(root, 'server', 'probe-server.mjs')], {
    detached: true,
    stdio: 'ignore',
    env: (() => { const e = { ...process.env, ...node.env }; if (!node.env.ELECTRON_RUN_AS_NODE) delete e.ELECTRON_RUN_AS_NODE; return e })()
  })
  child.unref()
  log('worker', `spawned detached server via ${node.how} cmd=${node.cmd} child=${child.pid}`)
  await new Promise((r) => setTimeout(r, 800))
  const s = await fetchStatus(SERVER_PORT)
  return { started: true, how: node.how, childPid: child.pid, ok: !!s, serverPid: s && s.pid }
}
function dropMcpRuntime() {
  const dst = path.join(runtimeDir(), 'mcp-stdio.mjs')
  fs.copyFileSync(path.join(root, 'mcp', 'mcp-stdio.mjs'), dst)
  return dst
}

export default async function activate(orca) {
  log('worker', `activate ${JSON.stringify({ ...envSnapshot(), envKeys: undefined })}`)
  log('worker', `envKeys=${envSnapshot().envKeys.join(',')}`)
  log('worker', `granted=${orca.grantedCapabilities.join(',')} api=${JSON.stringify(orca.api)}`)
  orca.log(`activate pid=${process.pid} execPath=${process.execPath} electron=${process.versions.electron || '-'}`)

  let activeWorkspace = null
  async function pickWorktree() {
    try {
      const ctx = await orca.host.call('workspace.readContext', {})
      log('worker', `readContext=${JSON.stringify(ctx).slice(0, 1500)}`)
      return ctx
    } catch (e) {
      log('worker', `readContext failed ${e && e.message}`)
      return null
    }
  }

  const actions = {
    env: async () => ({ ...envSnapshot(), whichOrca: (await run('/bin/sh', ['-c', 'command -v orca || echo MISSING'])).stdout.trim() }),
    'orca-tab': async () => {
      activeWorkspace = await pickWorktree()
      const attempts = []
      const sel = (activeWorkspace && activeWorkspace.workspaceId) || 'active'
      for (const cmd of ['orca', ORCA_FALLBACK]) {
        const r = await run(cmd, ['tab', 'create', '--url', URL_MAIN, '--worktree', sel, '--json'])
        attempts.push(r)
        if (r.ok) break
      }
      return { attempts, readContext: activeWorkspace }
    },
    'system-browser': async () => run('open', [URL_MAIN]),
    'orca-help': async () => run('orca', ['--version'])
  }

  // 1) 进程内服务：用来观察 worker 被停时端口与服务的行为（不带空闲退出）
  let inWorker = null
  const lock = acquireLock('inworker', { port: INWORKER_PORT })
  if (lock.ok) {
    inWorker = createProbeServer({ label: 'in-worker', port: INWORKER_PORT, actions, onClose: () => releaseLock(lock.file) })
    try {
      await inWorker.listen()
    } catch (e) {
      log('worker', `in-worker listen failed ${e.code}`)
      releaseLock(lock.file)
      inWorker = null
    }
  } else {
    log('worker', `in-worker lock held by pid=${lock.held && lock.held.pid}`)
  }

  // 2) 独立进程服务
  const detached = await ensureDetachedServer()
  log('worker', `detached=${JSON.stringify(detached)}`)

  // 3) MCP 运行时落盘
  const mcpPath = dropMcpRuntime()
  log('worker', `mcp dropped ${mcpPath}`)

  const refreshBar = async () => {
    const [a, b] = await Promise.all([fetchStatus(SERVER_PORT), fetchStatus(INWORKER_PORT)])
    const text = `MiYoo ${a ? '●' : '○'}${b ? '●' : '○'}`
    try {
      await orca.host.call('statusBar.update', { id: 'miyoo-status', text, tone: a ? 'success' : 'warning', tooltip: `detached:${SERVER_PORT} ${a ? 'up pid ' + a.pid : 'down'} | in-worker:${INWORKER_PORT} ${b ? 'up' : 'down'}` })
    } catch (e) { log('worker', `statusBar.update failed ${e && e.message}`) }
    return { detached: a, inWorker: b }
  }
  await refreshBar()
  const tick = setInterval(async () => {
    try {
      const r = await ensureDetachedServer()
      log('worker', `heartbeat ensure=${JSON.stringify(r)}`)
      await refreshBar()
    } catch (e) { log('worker', `heartbeat error ${e && e.message}`) }
  }, 60000)
  tick.unref?.()

  const statusCmd = async () => JSON.stringify({ ...(await refreshBar()), mcpPath }, (k, v) => (k === 'envKeys' ? undefined : v), 2)
  const openTab = async () => JSON.stringify(await actions['orca-tab'](), null, 2)
  const openSys = async () => JSON.stringify(await actions['system-browser'](), null, 2)
  orca.commands.register('miyoo.probe.status', statusCmd)
  orca.commands.register('miyoo.probe.openOrcaTab', openTab)
  orca.commands.register('miyoo.probe.openSystem', openSys)

  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => log('worker', `signal ${sig}`))
  process.on('exit', (c) => log('worker', `process exit code=${c}`))
  process.on('disconnect', () => log('worker', 'ipc disconnect'))
}

export async function deactivate() {
  log('worker', 'deactivate called')
}
