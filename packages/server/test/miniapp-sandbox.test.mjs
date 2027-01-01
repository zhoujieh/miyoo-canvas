import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_MINIAPP_CAPSULE,
  DEFAULT_MINIAPP_DESIGN_WIDTH,
  analyzeMiniAppCapsuleCollisions,
  buildMiniAppCapsuleMeta,
  buildMiniAppSandboxEnv,
  buildMiniAppUnitConfig,
} from '../src/domains/surfaces/miniapp-sandbox.mjs';

test('[沙箱] miniapp-sandbox：默认 750rpx 双向换算与容器环境变量生成', () => {
  const board = {
    id: 'mini-home',
    device: { kind: 'phone', w: 375, h: 812, top: 44, right: 0, bottom: 34, left: 0 },
    source: {
      kind: 'miniapp',
      appId: 'wx1234567890abcdef',
      entryPath: '/pages/home/index',
      pageStack: { navigationStyle: 'custom', maxDepth: 10 },
    },
  };

  const unit = buildMiniAppUnitConfig(board);
  assert.equal(unit.unit, 'rpx');
  assert.equal(unit.designWidth, DEFAULT_MINIAPP_DESIGN_WIDTH);
  assert.equal(unit.rpxToPx(750), 375);
  assert.equal(unit.rpxToPx(200), 100);
  assert.equal(unit.pxToRpx(100), 200);

  const sandbox = buildMiniAppSandboxEnv(board);
  assert.equal(sandbox.env.MINIAPP_SANDBOX_SURFACE, 'miniapp');
  assert.equal(sandbox.env.MINIAPP_SANDBOX_BOARD_ID, 'mini-home');
  assert.equal(sandbox.env.MINIAPP_SANDBOX_APP_ID, 'wx1234567890abcdef');
  assert.equal(sandbox.env.MINIAPP_SANDBOX_ENTRY_PATH, '/pages/home/index');
  assert.equal(sandbox.env.MINIAPP_SANDBOX_DESIGN_WIDTH, '750');
  assert.equal(sandbox.env.MINIAPP_SANDBOX_UNIT, 'rpx');
  assert.equal(sandbox.env.MINIAPP_SANDBOX_CAPSULE_WIDTH, String(DEFAULT_MINIAPP_CAPSULE.width));
  assert.equal(sandbox.env.MINIAPP_SANDBOX_CAPSULE_HEIGHT, String(DEFAULT_MINIAPP_CAPSULE.height));
  assert.equal(sandbox.env.MINIAPP_SANDBOX_SAFE_AREA_TOP, '44');
  assert.equal(sandbox.env.MINIAPP_SANDBOX_NAVIGATION_STYLE, 'custom');
  assert.equal(sandbox.capsule.rect.x, 375 - DEFAULT_MINIAPP_CAPSULE.right - DEFAULT_MINIAPP_CAPSULE.width);
  assert.equal(sandbox.capsule.rect.y, 48);
});

test('[沙箱] miniapp-sandbox：禁用胶囊安全区时不报碰撞且 CSS 变量归零', () => {
  const board = {
    id: 'mini-no-cap',
    device: { kind: 'phone', w: 375, h: 812, top: 44, right: 0, bottom: 34, left: 0 },
    source: {
      kind: 'miniapp',
      entryPath: '/pages/plain/index',
      capsuleSafeArea: { enabled: false },
    },
  };
  const meta = buildMiniAppCapsuleMeta(board);
  assert.equal(meta.enabled, false);
  assert.equal(meta.rect, null);
  assert.equal(meta.cssVars['--miyoo-capsule-width'], '0px');

  const report = analyzeMiniAppCapsuleCollisions(board, {
    surfaceKind: 'miniapp',
    unit: 'rpx',
    nodes: [
      { nodeId: 'share', role: 'button', text: '分享', interactive: true, bounds: { x: 600, y: 96, w: 120, h: 64 } },
    ],
  });
  assert.equal(report.ok, true);
  assert.equal(report.count, 0);
});

test('[沙箱] miniapp-sandbox：胶囊禁区 87x32 精确检出与 rpx 控件碰撞', () => {
  const board = {
    id: 'mini-header',
    device: { kind: 'phone', w: 375, h: 812, top: 44, right: 0, bottom: 34, left: 0 },
    source: {
      kind: 'miniapp',
      entryPath: '/pages/header/index',
    },
  };
  const tree = {
    surfaceKind: 'miniapp',
    unit: 'rpx',
    viewport: { w: 375, h: 812, designWidth: 750 },
    nodes: [
      { nodeId: 'page', role: 'page', bounds: { x: 0, y: 0, w: 750, h: 1624 } },
      { nodeId: 'title', role: 'text', text: '首页', bounds: { x: 32, y: 104, w: 160, h: 48 } },
      { nodeId: 'share-btn', role: 'button', text: '分享', interactive: true, bounds: { x: 600, y: 100, w: 120, h: 56 } },
    ],
  };

  const report = analyzeMiniAppCapsuleCollisions(board, tree);
  assert.equal(report.ok, false);
  assert.equal(report.hasCollisions, true);
  assert.equal(report.count, 1);
  assert.equal(report.collisions[0].nodeId, 'share-btn');
  assert.equal(report.capsuleRectPx.w, 87);
  assert.equal(report.capsuleRectPx.h, 32);
});
