import net from 'node:net';
import { readFile } from 'node:fs/promises';

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

export async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'));
}

const INHERITED_AGENT_ENV_PATTERN = /^(?:ORCA_|MIYOO_)/;

/**
 * 清洗从外层终端继承的 ORCA_* / MIYOO_* 环境变量，避免测试子进程误把宿主身份当成被测 Agent。
 */
export function cleanChildEnv(baseEnv = process.env, overrides = {}) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && !INHERITED_AGENT_ENV_PATTERN.test(key)) {
      env[key] = value;
    }
  }
  return { ...env, ...overrides };
}

/**
 * 为进程内调用 serve() 的单测清洗 ORCA_* / MIYOO_* 环境变量，并在 t.after() 中成对恢复。
 */
export function isolateProcessAgentEnv(t, overrides = {}) {
  const saved = new Map();
  for (const key of Object.keys(process.env)) {
    if (INHERITED_AGENT_ENV_PATTERN.test(key)) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}
