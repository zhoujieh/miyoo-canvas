// @ts-check
import { readFileSync } from 'node:fs';

export const RUNTIME_VERSION = '0.20.0';
export const MIN_NODE_VERSION = '22.13.0';
export const MIN_NODE_ENGINE = `>=${MIN_NODE_VERSION}`;

/**
 * 读取 runtime-dropper 同级上级 `../version.json` 中的释放版本号（如 `0.19.1-local.<sha>`），
 * 非释放目录或读取失败时回退内置 `RUNTIME_VERSION`。
 * @param {string} [metaUrl]
 * @returns {string}
 */
export function resolveEffectiveRuntimeVersion(metaUrl = import.meta.url) {
  try {
    const raw = readFileSync(new URL('../version.json', metaUrl), 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed?.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // 非释放目录或无 version.json 时回退内置 RUNTIME_VERSION
  }
  return RUNTIME_VERSION;
}

export const EFFECTIVE_RUNTIME_VERSION = resolveEffectiveRuntimeVersion();
