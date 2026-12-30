// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SCHEMA_VERSION,
  isRunnerVirtualBoardId,
  listProjectNativeApps,
  resolveProjectNativeApp,
  runnerVirtualBoardId,
  validate,
  validateDocument,
} from '../src/index.mjs';

test('[业务] canvas.schema.json：合法 nativeApps 校验通过且拒绝本机 deviceId 等未允许字段', async () => {
  const validCanvas = {
    schema: SCHEMA_VERSION,
    title: '多端样例',
    nativeApps: {
      ios: {
        bundleId: 'com.example.shop',
        schemePrefix: 'myshop://',
        entryRoute: '/home',
        entryScheme: 'myshop://home?tab=1',
      },
      android: {
        appId: 'com.example.shop.android',
        entryRoute: '/main',
      },
    },
    scenes: [],
  };
  const okIssues = await validate({ canvas: validCanvas }, { origin: 'repo' });
  assert.equal(okIssues.filter(i => i.level === 'error').length, 0);

  const invalidCanvas = {
    schema: SCHEMA_VERSION,
    nativeApps: {
      ios: {
        bundleId: 'com.example.shop',
        deviceId: 'LOCAL-UDID-1234',
      },
    },
    scenes: [],
  };
  const badIssues = await validate({ canvas: invalidCanvas }, { origin: 'repo' });
  assert.ok(badIssues.some(i => i.level === 'error'), 'canvas.nativeApps 应拦截本机 deviceId 字段');

  const leadingHyphenCanvas = {
    schema: SCHEMA_VERSION,
    nativeApps: { ios: { bundleId: '-com.bad.flag' } },
    scenes: [],
  };
  const hyphenIssues = await validate({ canvas: leadingHyphenCanvas }, { origin: 'repo' });
  assert.ok(hyphenIssues.some(i => i.level === 'error'), 'canvas.nativeApps 应拦截前导连字符 bundleId');
});

test('[业务] profile.schema.json：合法 nativeApps（含 deviceId 与 launchArgs）校验通过且拦截非法值', async () => {
  const validProfile = {
    schema: SCHEMA_VERSION,
    id: 'demo-app',
    nativeApps: {
      ios: {
        bundleId: 'com.example.shop.dev',
        deviceId: 'A1B2C3D4-E5F6-7890-ABCD-1234567890AB',
        launchArgs: ['-env', 'staging'],
      },
    },
  };
  const okIssues = validateDocument('profile', validProfile);
  assert.equal(okIssues.filter(i => i.level === 'error').length, 0);

  const invalidProfile = {
    schema: SCHEMA_VERSION,
    id: 'demo-app',
    nativeApps: {
      ios: {
        launchArgs: ['bad\narg'],
      },
    },
  };
  const badIssues = validateDocument('profile', invalidProfile);
  assert.ok(badIssues.some(i => i.level === 'error'), 'profile.nativeApps 应拒绝包含换行符的 launchArgs');

  const badHyphenProfile = {
    schema: SCHEMA_VERSION,
    id: 'demo-app',
    nativeApps: { android: { appId: '-com.bad.app' } },
  };
  const hyphenProfileIssues = validateDocument('profile', badHyphenProfile);
  assert.ok(hyphenProfileIssues.some(i => i.level === 'error'), 'profile.nativeApps 应拒绝前导连字符 appId');
});

test('[业务] resolveProjectNativeApp：严格遵循 L1 profile > L2 canvas > L3 scenes 三层优先级与原子组回退', () => {
  const canvasWithScenes = {
    nativeApps: {
      ios: { bundleId: 'com.team.ios', entryRoute: '/canvas-home' },
    },
    scenes: [
      {
        id: 'ios-1',
        source: { kind: 'native-app', platform: 'ios', bundleId: 'com.scene.ios', scheme: 'myapp://detail/1' },
      },
      {
        id: 'android-1',
        source: { kind: 'native-app', platform: 'android', appId: 'com.scene.android', route: '/feed' },
      },
    ],
  };
  const profile = {
    nativeApps: {
      ios: { appId: 'com.local.ios.appid', deviceId: 'SIM-001', launchArgs: ['-debug'] },
    },
  };

  // P1-4 原子组回退：L1 声明 appId 时整组采用 L1（不被 L2/L3 bundleId 反超）；L2 声明 entryRoute 时不被 L3 entryScheme 劫持
  const ios = resolveProjectNativeApp({ profile, canvas: canvasWithScenes, platform: 'ios' });
  assert.equal(ios?.appId, 'com.local.ios.appid');
  assert.equal(ios?.bundleId, undefined);
  assert.equal(ios?.entryRoute, '/canvas-home');
  assert.equal(ios?.entryScheme, undefined);
  assert.equal(ios?.deviceId, 'SIM-001');
  assert.deepEqual(ios?.launchArgs, ['-debug']);
  assert.equal(ios?.sourceLayer, 'profile');

  const android = resolveProjectNativeApp({ profile, canvas: canvasWithScenes, platform: 'android' });
  assert.equal(android?.appId, 'com.scene.android');
  assert.equal(android?.entryRoute, '/feed');
  assert.equal(android?.sourceLayer, 'scenes');

  const harmony = resolveProjectNativeApp({ profile, canvas: canvasWithScenes, platform: 'harmony' });
  assert.equal(harmony, null);

  const listed = listProjectNativeApps({ profile, canvas: canvasWithScenes });
  assert.deepEqual(listed.map(item => item.platform), ['ios', 'android']);
});

test('[业务] runnerVirtualBoardId：生成并校验保留虚拟运行态 ID', () => {
  assert.equal(runnerVirtualBoardId(), '__runner__');
  assert.equal(runnerVirtualBoardId('ios'), '__runner_ios__');
  assert.equal(runnerVirtualBoardId('harmonyos'), '__runner_harmony__');
  assert.equal(isRunnerVirtualBoardId('__runner__'), true);
  assert.equal(isRunnerVirtualBoardId('__runner_android__'), true);
  assert.equal(isRunnerVirtualBoardId('home-page'), false);
  assert.equal(isRunnerVirtualBoardId('__runner_evil__'), false);
});

test('[鉴权] profile.schema.json：services[].entryPath 与 env 合法放行且拦截越界/凭据/未知环境', () => {
  const validProfile = {
    schema: SCHEMA_VERSION,
    id: 'demo-env',
    services: [
      { id: 'shop-dev', origin: 'http://127.0.0.1:3000', env: 'dev', entryPath: '/?share_v2=1' },
      { id: 'shop-prod', origin: 'http://127.0.0.1:3001', env: 'prod', entryPath: '/home#tab=main' },
    ],
  };
  assert.equal(validateDocument('profile', validProfile).filter(i => i.level === 'error').length, 0);

  const badEnv = {
    schema: SCHEMA_VERSION,
    id: 'demo-env',
    services: [{ id: 'shop-qa', origin: 'http://127.0.0.1:3000', env: 'qa' }],
  };
  assert.ok(validateDocument('profile', badEnv).some(i => i.level === 'error'), '应拦截未知 env 枚举');

  const badProtocolRelative = {
    schema: SCHEMA_VERSION,
    id: 'demo-env',
    services: [{ id: 'shop-dev', origin: 'http://127.0.0.1:3000', entryPath: '//evil.com/phish' }],
  };
  assert.ok(validateDocument('profile', badProtocolRelative).some(i => i.level === 'error'), '应拦截 // 协议相对 entryPath');

  const badCredPath = {
    schema: SCHEMA_VERSION,
    id: 'demo-env',
    services: [{ id: 'shop-dev', origin: 'http://127.0.0.1:3000', entryPath: '/home?token=abc123' }],
  };
  assert.ok(validateDocument('profile', badCredPath).some(i => i.level === 'error'), '应拦截带敏感凭据参数的 entryPath');
});
