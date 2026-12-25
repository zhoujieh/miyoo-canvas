import { pointerPart } from './json.mjs';
import {
  CORE_JWT_RE,
  CORE_KNOWN_TOKEN_RE,
  CORE_SENSITIVE_KEY_EXACT,
  CORE_SENSITIVE_KEY_SUFFIX_RE,
  CORE_URL_USERINFO_RE,
} from './redaction.mjs';
import {
  FORBIDDEN_IDENTITY_HEADERS,
  HTTP_HEADER_NAME_PATTERN,
  IDENTITY_ID_PATTERN,
  UNSAFE_HEADER_CHARS,
} from './security-constants.mjs';

export const ALLOWED_CANVAS_IDENTITY_KEYS = Object.freeze(new Set(['id', 'name', 'description', 'isDefault']));

const forbiddenBindingKeys = new Set([
  'command', 'cmd', 'shell', 'exec', 'url', 'webhook', 'webhookUrl',
  'endpoint', 'origin', 'token', 'secret', 'password', 'credentials',
]);
const repoCredentialKeyExact = new Set([
  ...CORE_SENSITIVE_KEY_EXACT,
  'auth', 'headers', 'authheader', 'authheaders',
]);
const repoCredentialKeySuffix = CORE_SENSITIVE_KEY_SUFFIX_RE;
const repoCredentialValuePatterns = [
  /(?:^|[\s;,"'])bearer\s+[A-Za-z0-9._~+/=-]{6,}/i,
  CORE_JWT_RE,
  /(?:^|[\s;,"'])(?:cookie|set-cookie|authorization|x-api-key|x-auth-token|x-access-token|x-session-id|x-session-key|api-key)\s*[:=]\s*(?!\[REDACTED\](?:$|[\s;,"']))\S+/i,
  /(?:^|[\s;,"'?&])(?:jsessionid|phpsessid|connect\.sid|session[_-]?id|session[_-]?key|login[_-]?pwd)\s*=\s*(?!\[REDACTED\](?:$|[\s;&,"']))[^\s;&,"']+/i,
  CORE_KNOWN_TOKEN_RE,
  CORE_URL_USERINFO_RE,
];
const basicAuthTokenPattern = /(?:^|[\s;,"'])basic\s+([A-Za-z0-9+/]{4,}={0,2})(?=$|[\s;,"'])/gi;
const sensitiveQueryParamPattern = /[?&#]([A-Za-z0-9_.-]{1,64})=(?!\[REDACTED\](?:$|[&#\s,"']))/g;

export function isBasicAuthBase64(token) {
  if (typeof token !== 'string' || token.length < 4 || token.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(token)) return false;
  const decoded = Buffer.from(token, 'base64').toString('utf8');
  if (Buffer.from(decoded, 'utf8').toString('base64') !== token) return false;
  return /^[^\x00-\x1f\x7f:]+:[^\x00-\x1f\x7f]*$/.test(decoded);
}

export function isRepoCredentialKey(key, { allowHeadersKey = false } = {}) {
  if (typeof key !== 'string' || !key) return false;
  const lower = key.toLowerCase();
  if (allowHeadersKey && lower === 'headers') return false;
  const normalized = lower.replace(/[-_.\s]+/g, '');
  const withoutX = /^x[-_.]/.test(lower)
    ? lower.slice(2).replace(/[-_.\s]+/g, '')
    : (/^x[A-Z]/.test(key) ? key.slice(1).toLowerCase().replace(/[-_.\s]+/g, '') : normalized);
  for (const candidate of [normalized, withoutX]) {
    if (!candidate) continue;
    if (allowHeadersKey && candidate === 'headers') continue;
    if (repoCredentialKeyExact.has(candidate) || repoCredentialKeySuffix.test(candidate)) {
      return true;
    }
  }
  return false;
}

export function hasRepoCredentialValue(value) {
  if (typeof value !== 'string' || !value) return false;
  if (repoCredentialValuePatterns.some(pattern => pattern.test(value))) return true;
  basicAuthTokenPattern.lastIndex = 0;
  let match;
  while ((match = basicAuthTokenPattern.exec(value)) !== null) {
    if (isBasicAuthBase64(match[1])) return true;
  }
  sensitiveQueryParamPattern.lastIndex = 0;
  while ((match = sensitiveQueryParamPattern.exec(value)) !== null) {
    if (isRepoCredentialKey(match[1])) return true;
  }
  return false;
}

function isRedactedOrEmptyValue(value) {
  if (value === null || value === undefined || value === '') return true;
  if (typeof value === 'string') return value.trim() === '[REDACTED]';
  return false;
}

export function findRepoCredentials(value, at = '', { allowRedactedValue = false, allowHeadersKey = false } = {}) {
  const hits = [];
  const walk = (node, pointer) => {
    if (typeof node === 'string') {
      if (hasRepoCredentialValue(node)) {
        hits.push({
          path: pointer,
          code: 'CREDENTIAL_IN_REPO',
          message: '项目仓库文件严禁包含 Cookie、Token、Authorization 等登录凭据',
        });
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, pointer + '/' + index));
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [key, child] of Object.entries(node)) {
      const childAt = pointer + '/' + pointerPart(key);
      if (isRepoCredentialKey(key, { allowHeadersKey })) {
        if (!allowRedactedValue || !isRedactedOrEmptyValue(child)) {
          hits.push({
            path: childAt,
            code: 'CREDENTIAL_IN_REPO',
            message: '项目仓库文件严禁写入登录凭据字段，请改为保存在本机 profile.json',
          });
          continue;
        }
      }
      walk(child, childAt);
    }
  };
  walk(value, at);
  return hits;
}

export function checkRepoCredentials(value, at, error) {
  for (const hit of findRepoCredentials(value, at)) {
    error(hit.path, hit.code, hit.message);
  }
}

export function checkBindingSecurity(value, at, error) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => checkBindingSecurity(item, at + '/' + index, error));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    const childAt = at + '/' + pointerPart(key);
    if (forbiddenBindingKeys.has(key)) {
      error(childAt, 'FORBIDDEN_BINDING_FIELD', 'Agent 绑定禁止包含命令、外部地址或凭证字段');
    }
    checkBindingSecurity(child, childAt, error);
  }
}

export function checkProfileIdentities(identities, error) {
  if (!identities || typeof identities !== 'object') return;
  for (const [identityId, cred] of Object.entries(identities)) {
    const at = '/profile.json/identities/' + pointerPart(identityId);
    if (!IDENTITY_ID_PATTERN.test(identityId)) {
      error(at, 'STRUCTURE_INVALID', '身份 ID 格式无效');
      continue;
    }
    if (typeof cred?.cookies === 'string' && UNSAFE_HEADER_CHARS.test(cred.cookies)) {
      error(at + '/cookies', 'HEADER_INVALID', 'Cookie 凭据禁止包含换行或空字节');
    } else if (cred?.cookies && typeof cred.cookies === 'object') {
      for (const [cName, cVal] of Object.entries(cred.cookies)) {
        if (!cName || UNSAFE_HEADER_CHARS.test(cName) || /[=;\s]/.test(cName) || UNSAFE_HEADER_CHARS.test(String(cVal))) {
          error(at + '/cookies/' + pointerPart(cName), 'HEADER_INVALID', 'Cookie 键值格式无效');
        }
      }
    }
    if (cred?.headers && typeof cred.headers === 'object') {
      for (const [hName, hVal] of Object.entries(cred.headers)) {
        const lower = hName.toLowerCase();
        if (!HTTP_HEADER_NAME_PATTERN.test(hName) || FORBIDDEN_IDENTITY_HEADERS.has(lower) || lower.startsWith('proxy-') || UNSAFE_HEADER_CHARS.test(String(hVal))) {
          error(at + '/headers/' + pointerPart(hName), 'HEADER_INVALID', '身份请求头名称或取值不允许');
        }
      }
    }
  }
}
