// @ts-check
import { isIP } from 'node:net';

/**
 * 严格判定是否为标准 RFC 1918 私网 IPv4 字面量：
 * `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`（拒绝链路本地、回环、IPv6 映射与前导零）。
 * @param {unknown} rawIp
 */
export function isRfc1918PrivateIpv4(rawIp) {
  const ip = typeof rawIp === 'string' ? rawIp.trim() : '';
  if (!ip || ip.includes('%') || isIP(ip) !== 4) return false;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * 构造 OpenAI 兼容 `/chat/completions` 目标地址：
 * 裸 origin 自动补全 `/v1/chat/completions`，已带路径则追加 `/chat/completions`，已结尾则原样保留。
 * @param {string} apiBaseUrl
 */
export function buildOpenAiChatTargetUrl(apiBaseUrl) {
  const base = String(apiBaseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  if (base.endsWith('/chat/completions')) return base;
  let cleanPath = '';
  try {
    cleanPath = new URL(base).pathname.replace(/\/+$/, '');
  } catch {
    cleanPath = '';
  }
  return cleanPath ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
}
