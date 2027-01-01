// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  clearFigmaToken,
  FIGMA_ME_URL,
  getFigmaTokenStatus,
  maskFigmaToken,
  resolveFigmaToken,
  resolveFigmaTokenPath,
  saveFigmaToken,
  verifyFigmaToken,
} from '../src/domains/surfaces/figma/figma-token-store.mjs';

/** @type {string[]} */
const tempDirs = [];

async function makeTempHome() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'miyoo-figma-token-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('figma-token-store', () => {
  it('writes ~/.miyoo/figma.json with 0600 file and 0700 dir permissions and never exposes plaintext', async () => {
    const home = await makeTempHome();
    const rawToken = 'figd_test_secret_token_9876543210abcd';
    const saved = await saveFigmaToken({
      token: rawToken,
      account: { id: 'u1', handle: 'DesignerA', email: 'a@example.com' },
      miyooHome: home,
    });

    assert.equal(saved.configured, true);
    assert.equal(saved.source, 'file');
    assert.equal(saved.maskedHint, 'figd_••••abcd');
    assert.deepEqual(saved.account, { id: 'u1', handle: 'DesignerA', email: 'a@example.com' });
    assert.equal(JSON.stringify(saved).includes(rawToken), false);

    const filePath = resolveFigmaTokenPath(home);
    const dirStat = await stat(home);
    const fileStat = await stat(filePath);
    assert.equal(dirStat.mode & 0o777, 0o700);
    assert.equal(fileStat.mode & 0o777, 0o600);

    const status = await getFigmaTokenStatus({ serverMode: 'local', miyooHome: home, env: {} });
    assert.equal(status.configured, true);
    assert.equal(status.source, 'file');
    assert.equal(status.maskedHint, maskFigmaToken(rawToken));
    assert.equal(JSON.stringify(status).includes(rawToken), false);

    const resolved = await resolveFigmaToken({ serverMode: 'local', miyooHome: home, env: {} });
    assert.equal(resolved.token, rawToken);
    assert.equal(resolved.source, 'file');
  });

  it('prefers MIYOO_FIGMA_TOKEN env over stored file and short-circuits public-review mode', async () => {
    const home = await makeTempHome();
    await saveFigmaToken({ token: 'figd_file_token_11112222', miyooHome: home });

    const env = { MIYOO_FIGMA_TOKEN: 'figd_env_override_9999wxyz' };
    const envStatus = await getFigmaTokenStatus({ serverMode: 'local', miyooHome: home, env });
    assert.equal(envStatus.configured, true);
    assert.equal(envStatus.source, 'env');
    assert.equal(envStatus.maskedHint, 'figd_••••wxyz');

    const pubStatus = await getFigmaTokenStatus({ serverMode: 'public-review', miyooHome: home, env });
    assert.deepEqual(pubStatus, { configured: false, source: 'none', maskedHint: null, account: null });

    const pubResolved = await resolveFigmaToken({ serverMode: 'public-review', miyooHome: home, env });
    assert.deepEqual(pubResolved, { token: null, source: 'none', account: null });
  });

  it('rejects symlinks on read, save, and clear', async () => {
    const home = await makeTempHome();
    const targetFile = path.join(home, 'decoy.json');
    await writeFile(targetFile, JSON.stringify({ token: 'figd_decoy_12345678' }), 'utf8');
    const linkPath = resolveFigmaTokenPath(home);
    await symlink(targetFile, linkPath);

    await assert.rejects(
      () => resolveFigmaToken({ serverMode: 'local', miyooHome: home, env: {} }),
      (/** @type {any} */ err) => err.code === 'FIGMA_TOKEN_SYMLINK_FORBIDDEN',
    );
    await assert.rejects(
      () => saveFigmaToken({ token: 'figd_new_token_12345678', miyooHome: home }),
      (/** @type {any} */ err) => err.code === 'FIGMA_TOKEN_SYMLINK_FORBIDDEN',
    );
    await assert.rejects(
      () => clearFigmaToken({ miyooHome: home }),
      (/** @type {any} */ err) => err.code === 'FIGMA_TOKEN_SYMLINK_FORBIDDEN',
    );
  });

  it('verifies token against official https://api.figma.com/v1/me endpoint and handles 401', async () => {
    /** @type {Array<{ url: string, init: any }>} */
    const calls = [];
    const okFetch = async (/** @type {any} */ url, /** @type {any} */ init) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ id: '42', handle: 'Jie', email: 'jie@example.com' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const account = await verifyFigmaToken('figd_valid_token_00001111', { fetchImpl: /** @type {any} */ (okFetch) });
    assert.deepEqual(account, { id: '42', handle: 'Jie', email: 'jie@example.com' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, FIGMA_ME_URL);
    assert.equal(calls[0].init.headers['X-Figma-Token'], 'figd_valid_token_00001111');
    assert.equal(calls[0].init.redirect, 'error');

    const failFetch = async () => new Response(JSON.stringify({ err: 'Invalid token' }), { status: 401 });
    await assert.rejects(
      () => verifyFigmaToken('figd_expired_token_00001111', { fetchImpl: /** @type {any} */ (failFetch) }),
      (/** @type {any} */ err) => err.status === 401 && err.code === 'FIGMA_TOKEN_UNAUTHORIZED',
    );
  });

  it('clears stored token idempotently', async () => {
    const home = await makeTempHome();
    await saveFigmaToken({ token: 'figd_to_be_cleared_8888', miyooHome: home });
    const first = await clearFigmaToken({ miyooHome: home });
    assert.deepEqual(first, { cleared: true });
    const second = await clearFigmaToken({ miyooHome: home });
    assert.deepEqual(second, { cleared: false });
    const status = await getFigmaTokenStatus({ serverMode: 'local', miyooHome: home, env: {} });
    assert.equal(status.configured, false);
  });
});
