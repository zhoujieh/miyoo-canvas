/**
 * 跨包共享的敏感键名与凭据值模式基表（零 Node 依赖）。
 * 各使用方基于本模块叠加各自场景特有规则，绝不放松任何一处脱敏边界。
 */

export const CORE_CREDENTIAL_KEY_TOKENS = Object.freeze([
  'password', 'passwd', 'pwd', 'passphrase',
  'secret',
  'token',
  'authorization',
  'cookie',
  'apikey', 'privatekey',
  'credential', 'credentials',
  'jwt', 'bearer',
]);

export const CORE_SENSITIVE_KEY_EXACT = Object.freeze([
  'password', 'passwd', 'pwd', 'passphrase',
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken',
  'csrftoken', 'xsrftoken', 'sessiontoken', 'bearer', 'bearertoken', 'oauthtoken', 'jwt',
  'secret', 'clientsecret', 'appsecret', 'apisecret',
  'privatekey', 'signingkey', 'encryptionkey',
  'apikey', 'accesskey', 'secretkey',
  'authorization', 'cookie', 'cookies', 'setcookie',
  'credential', 'credentials',
  'session', 'sessionid', 'sessionkey', 'sessid', 'sesskey',
  'jsessionid', 'phpsessid', 'connectsid', 'sid',
  'signature',
]);

export const CORE_SENSITIVE_KEY_SUFFIX_RE =
  /(?:password|passwd|passphrase|pwd|token|secret|apikey|accesskey|secretkey|privatekey|signingkey|encryptionkey|authorization|cookie|credential|sessionid|sessionkey|sessid|sesskey|jsessionid|phpsessid|connectsid)$/;

export const CORE_JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/;

export const CORE_KNOWN_TOKEN_RE =
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bsk-[A-Za-z0-9_-]{20,}\b|\bAKIA[0-9A-Z]{16}\b/;

export const CORE_URL_USERINFO_RE = /https?:\/\/[^/\s@]+:[^/\s@]+@/i;
