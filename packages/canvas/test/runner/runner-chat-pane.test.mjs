import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('buildRunnerChatContextEnvelope uses @pane:multi-device-runner and captures full runner context', async () => {
  const {
    RUNNER_CHAT_THREAD_KEY,
    buildRunnerChatContextEnvelope,
  } = await loadBundledModule('src/runner/runner-chat-pane.jsx', { shimReactDom: true, jsx: 'automatic' });

  assert.equal(RUNNER_CHAT_THREAD_KEY, '@pane:multi-device-runner');

  const h5Env = buildRunnerChatContextEnvelope({
    mode: 'h5',
    entryLabel: '主应用',
    serviceId: 'goods-dev',
    route: '/album/list',
    startPath: '/static/index.html#/home',
    deviceLabel: 'iPhone 14',
    shellW: 393,
    shellH: 852,
    orientation: 'portrait',
    authState: 'logged-in',
  });
  assert.deepEqual(h5Env, {
    source: 'multi-device-runner',
    mode: 'h5',
    entryLabel: '主应用',
    serviceId: 'goods-dev',
    route: '/album/list',
    startPath: '/static/index.html#/home',
    deviceLabel: 'iPhone 14',
    viewport: { width: 393, height: 852, orientation: 'portrait' },
    authState: 'logged-in',
  });

  const nativeEnv = buildRunnerChatContextEnvelope({
    mode: 'native',
    nativePlatform: 'ios',
    nativeApp: { bundleId: 'com.wego.album', entryRoute: '/home' },
  });
  assert.deepEqual(nativeEnv, {
    source: 'multi-device-runner',
    mode: 'native',
    nativePlatform: 'ios',
    nativeApp: { bundleId: 'com.wego.album', entryRoute: '/home' },
  });
});

test('formatRunnerContextSummary prioritizes active route over entry label', async () => {
  const { formatRunnerContextSummary } = await loadBundledModule(
    'src/runner/runner-chat-pane.jsx',
    { shimReactDom: true, jsx: 'automatic' },
  );
  assert.equal(
    formatRunnerContextSummary({ mode: 'h5', entryLabel: '主应用', route: '/profile' }),
    'H5 · /profile',
  );
  assert.equal(
    formatRunnerContextSummary({ mode: 'miniapp', entryLabel: '相册小程序' }),
    '小程序 · 相册小程序',
  );
  assert.equal(
    formatRunnerContextSummary({ mode: 'native', nativePlatform: 'ios' }),
    'iOS',
  );
});

test('clampRunnerChatWidth and readSavedRunnerChatWidth enforce bounds and default 440px', async () => {
  const {
    RUNNER_CHAT_DEFAULT_WIDTH,
    RUNNER_CHAT_MAX_WIDTH,
    RUNNER_CHAT_MIN_WIDTH,
    RUNNER_CHAT_WIDTH_STORAGE_KEY,
    clampRunnerChatWidth,
    readSavedRunnerChatWidth,
  } = await loadBundledModule('src/runner/runner-chat-pane.jsx', { shimReactDom: true, jsx: 'automatic' });

  assert.equal(RUNNER_CHAT_DEFAULT_WIDTH, 440);
  assert.equal(clampRunnerChatWidth(120), RUNNER_CHAT_MIN_WIDTH);
  assert.equal(clampRunnerChatWidth(1200), RUNNER_CHAT_MAX_WIDTH);
  assert.equal(clampRunnerChatWidth(680, 900), 580);
  assert.equal(clampRunnerChatWidth(520, 1400), 520);

  const mem = new Map();
  const storage = { getItem: (/** @type {string} */ k) => mem.get(k) ?? null };
  assert.equal(readSavedRunnerChatWidth(storage), 440);
  mem.set(RUNNER_CHAT_WIDTH_STORAGE_KEY, '540');
  assert.equal(readSavedRunnerChatWidth(storage), 540);
  mem.set(RUNNER_CHAT_WIDTH_STORAGE_KEY, '9999');
  assert.equal(readSavedRunnerChatWidth(storage), RUNNER_CHAT_MAX_WIDTH);
});

test('hasInFlightRunnerTurn detects running/streaming turns and stops when all settle', async () => {
  const { hasInFlightRunnerTurn } = await loadBundledModule(
    'src/runner/runner-chat-pane.jsx',
    { shimReactDom: true, jsx: 'automatic' },
  );
  assert.equal(hasInFlightRunnerTurn([]), false);
  assert.equal(hasInFlightRunnerTurn([{ status: 'replied' }, { status: 'failed' }]), false);
  assert.equal(hasInFlightRunnerTurn([{ status: 'replied' }, { status: 'running' }]), true);
  assert.equal(hasInFlightRunnerTurn([{ status: 'streaming' }]), true);
});
