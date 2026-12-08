// 探针公共函数：只用 Node 内置模块。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const SERVER_PORT = 47631 // 独立进程服务（带锁、带空闲退出）
export const INWORKER_PORT = 47632 // worker 进程内服务（用于观察 worker 停止时的行为）

export function miyooHome() {
  return process.env.MIYOO_HOME || path.join(os.homedir(), '.miyoo')
}
export function runtimeDir() {
  const d = path.join(miyooHome(), 'runtime')
  fs.mkdirSync(d, { recursive: true })
  return d
}
export function log(src, msg) {
  try {
    fs.appendFileSync(path.join(runtimeDir(), 'probe.log'), `${new Date().toISOString()} [${src}] pid=${process.pid} ${msg}\n`)
  } catch {}
}
export function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}
// 单实例锁：O_EXCL 建锁文件，已存在则看 pid 是否还活着；死锁则接管。
export function acquireLock(name, info) {
  const file = path.join(runtimeDir(), `${name}.lock`)
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(file, 'wx')
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now(), ...info }))
      fs.closeSync(fd)
      return { ok: true, file }
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      let held = null
      try { held = JSON.parse(fs.readFileSync(file, 'utf8')) } catch {}
      if (held && pidAlive(held.pid)) return { ok: false, file, held }
      try { fs.unlinkSync(file) } catch {}
    }
  }
  return { ok: false, file, held: null }
}
export function releaseLock(file) {
  try {
    const held = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (held.pid === process.pid) fs.unlinkSync(file)
  } catch {}
}
export function envSnapshot() {
  return {
    pid: process.pid,
    ppid: process.ppid,
    execPath: process.execPath,
    node: process.versions.node,
    electron: process.versions.electron || null,
    platform: process.platform,
    cwd: process.cwd(),
    PATH: process.env.PATH || null,
    ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE || null,
    envKeys: Object.keys(process.env).sort()
  }
}
