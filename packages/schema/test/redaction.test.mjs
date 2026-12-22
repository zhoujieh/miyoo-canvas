import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CORE_CREDENTIAL_KEY_TOKENS,
  CORE_JWT_RE,
  CORE_KNOWN_TOKEN_RE,
  CORE_SENSITIVE_KEY_EXACT,
  CORE_SENSITIVE_KEY_SUFFIX_RE,
  CORE_URL_USERINFO_RE,
  FORBIDDEN_IDENTITY_HEADERS,
  HTTP_HEADER_NAME_PATTERN,
  IDENTITY_ID_PATTERN,
  RESERVED_SERVICE_IDS,
  SERVICE_ID_PATTERN,
  SLUG_PATTERN,
  UNSAFE_HEADER_CHARS,
  hasRepoCredentialValue,
  isRepoCredentialKey,
} from '../src/index.mjs';

test('[鉴权] redaction：核心凭据词表与正则被冻结且保持严格度', () => {
  assert.ok(Object.isFrozen(CORE_CREDENTIAL_KEY_TOKENS));
  assert.ok(Object.isFrozen(CORE_SENSITIVE_KEY_EXACT));
  assert.ok(CORE_SENSITIVE_KEY_EXACT.includes('jsessionid'));
  assert.ok(CORE_SENSITIVE_KEY_EXACT.includes('connectsid'));
  assert.ok(CORE_SENSITIVE_KEY_EXACT.includes('signature'));
  assert.ok(CORE_SENSITIVE_KEY_EXACT.includes('bearer'));
  assert.equal(CORE_SENSITIVE_KEY_SUFFIX_RE.test('useraccesstoken'), true);
  assert.equal(CORE_SENSITIVE_KEY_SUFFIX_RE.test('displayname'), false);
  assert.equal(CORE_JWT_RE.test('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmno'), true);
  assert.equal(CORE_KNOWN_TOKEN_RE.test('ghp_' + 'a'.repeat(24)), true);
  assert.equal(CORE_KNOWN_TOKEN_RE.test('sk-' + 'b'.repeat(24)), true);
  assert.equal(CORE_URL_USERINFO_RE.test('https://user:pass@example.com/api'), true);
  assert.equal(isRepoCredentialKey('headers'), true);
  assert.equal(isRepoCredentialKey('headers', { allowHeadersKey: true }), false);
  assert.equal(isRepoCredentialKey('auth'), true);
  assert.equal(isRepoCredentialKey('bearer'), true);
  assert.equal(hasRepoCredentialValue('https://user:pass@example.com/api'), true);
  assert.equal(hasRepoCredentialValue('https://example.com/api?bearer=secret123'), true);
  assert.equal(hasRepoCredentialValue('https://example.com/api?bearer=[REDACTED]'), false);
});

test('[鉴权] security-constants：禁止代理头与服务 ID/Slug 正则单一来源冻结', () => {
  assert.ok(Object.isFrozen(FORBIDDEN_IDENTITY_HEADERS));
  assert.equal(FORBIDDEN_IDENTITY_HEADERS.size, 13);
  assert.equal(FORBIDDEN_IDENTITY_HEADERS.has('proxy-authorization'), true);
  assert.equal(FORBIDDEN_IDENTITY_HEADERS.has('x-custom-header'), false);
  assert.equal(IDENTITY_ID_PATTERN.test('viewer-1'), true);
  assert.equal(HTTP_HEADER_NAME_PATTERN.test('X-Test-Header'), true);
  assert.equal(UNSAFE_HEADER_CHARS.test('a\r\nb'), true);
  assert.ok(Object.isFrozen(RESERVED_SERVICE_IDS));
  assert.equal(RESERVED_SERVICE_IDS.has('canvas'), true);
  assert.equal(RESERVED_SERVICE_IDS.has('api'), true);
  assert.equal(SERVICE_ID_PATTERN.test('xn-bad'), false);
  assert.equal(SLUG_PATTERN.test('bad--slug'), false);
});
