/**
 * 跨包共享的安全校验常量（零 Node 依赖）。
 */

export const IDENTITY_ID_PATTERN = /^[a-z][a-z0-9_-]{1,63}$/;
export const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export const UNSAFE_HEADER_CHARS = /[\r\n\0]/;
export const FORBIDDEN_IDENTITY_HEADERS = Object.freeze(new Set([
  'host', 'cookie', 'set-cookie', 'content-length', 'transfer-encoding',
  'connection', 'upgrade', 'keep-alive', 'proxy-connection', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer',
]));
