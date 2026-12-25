import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  autoPrepareSurface,
  cleanupSurfaceResources,
  diagnoseSurfaceEnvironment,
  installHostToolWithConsent,
  RED_LINE_POLICY,
} from '../src/surface-doctor.mjs';

test('[Server] diagnoseSurfaceEnvironment 识别三档状态、补装 planHash 与人工协助指引', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-doctor-test-'));
  try {
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'demo-app' }));
    await mkdir(path.join(root, 'ios'), { recursive: true });
    await writeFile(path.join(root, 'ios', 'Podfile'), 'platform :ios, "15.0"\n');

    const fakeExec = async (cmd, args) => {
      if (cmd === 'xcode-select') return { stdout: '/Applications/Xcode.app/Contents/Developer\n' };
      if (cmd === 'xcrun' && args.includes('available')) {
        return {
          stdout: JSON.stringify({
            devices: {
              'iOS 18': [{ udid: 'IOS-UDID-1', name: 'iPhone 16 Pro', state: 'Shutdown', isAvailable: true }],
            },
          }),
        };
      }
      if (cmd === 'idb') throw new Error('ENOENT');
      if (cmd === 'pod') throw new Error('ENOENT');
      if (cmd === 'pipx') return { stdout: '1.7.0\n' };
      if (cmd === 'brew') return { stdout: 'Homebrew 4.4.0\n' };
      if (cmd === 'adb') return { stdout: 'List of devices attached\nR58M998877 unauthorized\n' };
      if (cmd === 'emulator') return { stdout: 'Pixel_8_API_35\n' };
      if (cmd === 'hdc') throw new Error('ENOENT');
      if (cmd === 'hvigorw') throw new Error('ENOENT');
      return { stdout: '' };
    };

    const report = await diagnoseSurfaceEnvironment({
      projectDir: root,
      detectedSurfaces: ['web', 'ios', 'android', 'harmony'],
      platform: 'darwin',
      execFileImpl: fakeExec,
    });

    assert.equal(report.ok, true);
    assert.equal(report.redLines, RED_LINE_POLICY);
    assert.equal(report.surfaces.web.status, 'needs_consent');
    assert.equal(report.surfaces.ios.status, 'auto_fixable');
    assert.equal(report.surfaces.android.status, 'manual_required');
    assert.equal(report.surfaces.harmony.status, 'manual_required');
    assert.equal(report.autoActions.some(a => a.action === 'auto_prepare' && a.surface === 'ios'), true);

    const idbPlan = report.consentActions.find(a => a.toolId === 'ios_idb');
    const podPlan = report.consentActions.find(a => a.toolId === 'cocoapods');
    assert.ok(idbPlan && /^[a-f0-9]{64}$/.test(idbPlan.planHash));
    assert.ok(podPlan && /^[a-f0-9]{64}$/.test(podPlan.planHash));

    assert.ok(report.manualGuides.some(g => g.id === 'android-usb-trust'));
    assert.ok(report.manualGuides.some(g => g.id === 'harmony-deveco-missing'));
    assert.ok(report.manualGuides.some(g => g.id === 'permissions-and-credentials'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('[Server] autoPrepareSurface 自动拉起未启动 iOS 模拟器，拒绝绕过 Android 未授权弹窗并拦截非法标识', async () => {
  const calls = [];
  const iosExec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'xcrun' && args.includes('available')) {
      return {
        stdout: JSON.stringify({
          devices: {
            'iOS 18': [{ udid: 'IOS-UDID-99', name: 'iPhone 15 Pro', state: 'Shutdown', isAvailable: true }],
          },
        }),
      };
    }
    return { stdout: '' };
  };

  const iosRes = await autoPrepareSurface({ surface: 'ios', platform: 'darwin', execFileImpl: iosExec });
  assert.equal(iosRes.ok, true);
  assert.equal(iosRes.action, 'booted_ios_simulator');
  assert.equal(iosRes.device.id, 'IOS-UDID-99');
  assert.ok(calls.some(c => c.join(' ') === 'xcrun simctl boot IOS-UDID-99'));

  let spawnCalled = false;
  const androidRes = await autoPrepareSurface({
    surface: 'android',
    execFileImpl: async (cmd) => {
      if (cmd === 'adb') return { stdout: 'List of devices attached\nPHONE-1 unauthorized\n' };
      return { stdout: 'Pixel_8_API_35\n' };
    },
    spawnImpl: () => { spawnCalled = true; return { unref() {} }; },
  });
  assert.equal(androidRes.ok, false);
  assert.equal(androidRes.status, 'manual_required');
  assert.equal(spawnCalled, false);
  assert.ok(androidRes.manualGuides.some(g => g.id === 'android-usb-trust'));

  await assert.rejects(() => autoPrepareSurface({ surface: 'ios', deviceId: 'bad;rm -rf /' }), /非法/);
});

test('[Server] installHostToolWithConsent 硬锁 confirm 与 planHash，仅放行白名单工具', async () => {
  const executed = [];
  const fakeExec = async (cmd, args) => {
    if (args.includes('--version')) {
      if (cmd === 'pipx') return { stdout: '1.7.0\n' };
      throw new Error('not installed');
    }
    executed.push([cmd, ...args]);
    return { stdout: 'installed\n' };
  };

  // 1) 未传 confirm 必须拦截
  const preview = await installHostToolWithConsent({ toolId: 'ios_idb', platform: 'darwin', execFileImpl: fakeExec });
  assert.equal(preview.executed, false);
  assert.equal(preview.status, 'consent_required');
  assert.equal(executed.length, 0);
  assert.match(preview.planHash, /^[a-f0-9]{64}$/);

  // 2) confirm: true 但 planHash 错误必须拦截
  const wrongHash = await installHostToolWithConsent({
    toolId: 'ios_idb',
    confirm: true,
    planHash: '0'.repeat(64),
    platform: 'darwin',
    execFileImpl: fakeExec,
  });
  assert.equal(wrongHash.executed, false);
  assert.equal(wrongHash.status, 'consent_required');
  assert.equal(executed.length, 0);

  // 3) confirm: true + 匹配 planHash 放行并执行白名单 argv
  const okRes = await installHostToolWithConsent({
    toolId: 'ios_idb',
    confirm: true,
    planHash: preview.planHash,
    platform: 'darwin',
    execFileImpl: fakeExec,
  });
  assert.equal(okRes.executed, true);
  assert.equal(okRes.status, 'installed');
  assert.deepEqual(executed, [['pipx', 'install', 'fb-idb']]);

  // 4) 非白名单工具直接拒绝
  await assert.rejects(() => installHostToolWithConsent({ toolId: 'arbitrary-cmd', confirm: true, execFileImpl: fakeExec }), /不支持/);
});

test('[Server] cleanupSurfaceResources 仅关闭模拟器，严禁关闭物理 Android 真机', async () => {
  const calls = [];
  const fakeExec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'xcrun' && args.includes('booted')) {
      return {
        stdout: JSON.stringify({
          devices: { 'iOS 18': [{ udid: 'IOS-BOOT-1', name: 'iPhone 16 Pro', state: 'Booted', isAvailable: true }] },
        }),
      };
    }
    if (cmd === 'adb' && args[0] === 'devices') {
      return { stdout: 'List of devices attached\nemulator-5554 device model:Pixel_8\nR58M998877 device model:Galaxy_S24\n' };
    }
    return { stdout: '' };
  };

  const res = await cleanupSurfaceResources({ surface: 'all', execFileImpl: fakeExec });
  assert.equal(res.ok, true);
  assert.deepEqual(res.stopped.map(d => d.id), ['IOS-BOOT-1', 'emulator-5554']);
  assert.deepEqual(res.skippedPhysical.map(d => d.id), ['R58M998877']);
  assert.ok(calls.some(c => c.join(' ') === 'xcrun simctl shutdown IOS-BOOT-1'));
  assert.ok(calls.some(c => c.join(' ') === 'adb -s emulator-5554 emu kill'));
  assert.equal(calls.some(c => c.includes('R58M998877') && c.includes('kill')), false);
});
