import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildToolExecEnv,
  captureAndroidAdbSurface,
  captureHarmonyHdcSurface,
  captureIosSimulatorSurface,
  extractWxmlLandmarks,
  matchDevicePreset,
  parseAndroidUiAutomatorXml,
  parseAutoUiTreeInput,
  parseHarmonyArkUiLayoutJson,
  parseIosAccessibilityTree,
  parseMiniappProjectConfigs,
  prepareMiniappSurface,
  probeSurfaceEnvironment,
  readImageDimensions,
  stageSnapshotAsset,
} from '../src/domains/surfaces/surface-capture.mjs';

function makePngBuffer(width = 1179, height = 2556) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

function makeJpegBuffer(width = 1080, height = 2400) {
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
    0xff, 0xd9,
  ]);
}

function makeWebpVp8xBuffer(width = 750, height = 1624) {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  buf.writeUIntLE(width - 1, 24, 3);
  buf.writeUIntLE(height - 1, 27, 3);
  return buf;
}

test('[Server] readImageDimensions 校验 PNG / JPEG / WebP 魔数并拒绝伪造图片', () => {
  assert.deepEqual(readImageDimensions(makePngBuffer(1179, 2556)), { format: 'png', ext: 'png', width: 1179, height: 2556 });
  assert.deepEqual(readImageDimensions(makeJpegBuffer(1080, 2400)), { format: 'jpeg', ext: 'jpg', width: 1080, height: 2400 });
  assert.deepEqual(readImageDimensions(makeWebpVp8xBuffer(750, 1624)), { format: 'webp', ext: 'webp', width: 750, height: 1624 });
  assert.throws(() => readImageDimensions(Buffer.from('not an image at all!!')), { code: 'INVALID_IMAGE_FORMAT' });
});

test('[Server] matchDevicePreset 与三端原生控件树解析器归一化', () => {
  assert.equal(matchDevicePreset({ platform: 'ios', modelName: 'iPhone 16 Pro', pixelWidth: 1206, pixelHeight: 2622 }).device, 'iphone-16-pro');
  assert.equal(matchDevicePreset({ platform: 'android', modelName: 'Pixel 8', pixelWidth: 1080, pixelHeight: 2400, densityDpi: 420 }).device, 'pixel-8');

  const androidXml = `<hierarchy><node text="" resource-id="root" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]" clickable="false"><node text="立即购买" resource-id="com.demo:id/buy_btn" content-desc="buy" class="android.widget.Button" bounds="[42,2100][1038,2232]" clickable="true"/></node></hierarchy>`;
  const andTree = parseAndroidUiAutomatorXml(androidXml, { viewport: { w: 412, h: 915 }, dpr: 2.625 });
  assert.equal(andTree.platform, 'android');
  assert.equal(andTree.unit, 'dp');
  assert.equal(andTree.nodes.length, 2);
  assert.equal(andTree.nodes[1].role, 'button');
  assert.equal(andTree.nodes[1].text, '立即购买');
  assert.equal(andTree.nodes[1].nativeLocator.resourceId, 'com.demo:id/buy_btn');

  const harmonyTree = parseHarmonyArkUiLayoutJson({
    attributes: { type: 'RootContainer', bounds: '[0,0][1170,2532]', id: 'root' },
    children: [{ attributes: { type: 'Button', text: '确认提交', id: 'submit-btn', bounds: '[60,1800][1110,1944]', clickable: 'true' }, children: [] }],
  }, { viewport: { w: 390, h: 844 }, dpr: 3 });
  assert.equal(harmonyTree.platform, 'harmony');
  assert.equal(harmonyTree.unit, 'vp');
  assert.equal(harmonyTree.nodes[1].testId, 'submit-btn');

  const iosTree = parseIosAccessibilityTree([
    { role: 'AXButton', AXLabel: '加入购物车', AXUniqueId: 'add_cart_btn', frame: { x: 20, y: 720, width: 353, height: 48 } },
    { role: 'AXTextField', AXLabel: '  ', AXValue: '搜索商品', frame: { x: 20, y: 120, width: 353, height: 40 } },
    { role: 'AXTextField', placeholder: '请输入标题', frame: { x: 20, y: 170, width: 353, height: 40 } },
  ], { viewport: { w: 393, h: 852 } });
  assert.equal(iosTree.platform, 'ios');
  assert.equal(iosTree.unit, 'pt');
  assert.equal(iosTree.nodes[0].text, '加入购物车');
  assert.equal(iosTree.nodes[0].interactive, true);
  assert.equal(iosTree.nodes[1].text, '搜索商品');
  assert.equal(iosTree.nodes[2].text, '请输入标题');

  assert.equal(parseAutoUiTreeInput(androidXml)?.platform, 'android');
});

test('[Server] buildToolExecEnv 追加本机工具目录且保留调用方 PATH 优先级', () => {
  const env = buildToolExecEnv({ PATH: '/usr/bin:/bin' });
  const parts = env.PATH.split(path.delimiter);
  assert.equal(parts[0], '/usr/bin');
  assert.equal(parts[1], '/bin');
  assert.ok(parts.some(p => p.endsWith(path.join('.local', 'bin'))));
  assert.ok(parts.some(p => p.endsWith(path.join('Android', 'sdk', 'platform-tools'))));
  assert.equal(new Set(parts).size, parts.length);
});

test('[Server] stageSnapshotAsset、三端真机采集 mock 与小程序工程识别/胶囊检测', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-cap-test-'));
  try {
    await mkdir(path.join(root, 'canvas'), { recursive: true });
    const staged = await stageSnapshotAsset({ projectDir: root, assetBasename: 'Demo Home!', imageBuffer: makePngBuffer(1179, 2556) });
    assert.equal(staged.snapshotSrc, 'assets/demo-home.png');

    const fakeExec = async (cmd, args) => {
      if (cmd === 'xcrun' && args.includes('list')) {
        return { stdout: JSON.stringify({ devices: { 'iOS 18': [{ udid: 'UDID-123', name: 'iPhone 15 Pro', state: 'Booted' }] } }) };
      }
      if (cmd === 'xcrun' && args.includes('screenshot')) return { stdout: makePngBuffer(1179, 2556) };
      if (cmd === 'idb' && args[0] === '--help') return { stdout: 'idb' };
      if (cmd === 'idb' && args[0] === 'ui') {
        assert.ok(args.includes('--nested'));
        return { stdout: JSON.stringify([{ role: 'AXButton', AXLabel: '结算', AXUniqueId: 'pay', frame: { x: 16, y: 700, width: 361, height: 48 } }]) };
      }
      if (cmd === 'adb' && args[0] === 'devices') return { stdout: 'List of devices attached\nemulator-5554 device model:Pixel_8\n' };
      if (cmd === 'adb' && args.includes('screencap')) return { stdout: makePngBuffer(1080, 2400) };
      if (cmd === 'adb' && args.includes('density')) return { stdout: 'Physical density: 420\n' };
      if (cmd === 'adb' && args.includes('dumpsys')) return { stdout: 'mResumedActivity: ActivityRecord{u0 com.example.shop/.MainActivity t1}\n' };
      if (cmd === 'adb' && args.includes('uiautomator')) return { stdout: '' };
      if (cmd === 'adb' && args.includes('cat')) {
        return { stdout: '<hierarchy><node text="首页" resource-id="com.example.shop:id/title" class="android.widget.TextView" bounds="[0,0][1080,180]" clickable="false"/></hierarchy>' };
      }
      if (cmd === 'adb' && args.includes('rm')) return { stdout: '' };
      if (cmd === 'hdc' && args[0] === 'list') return { stdout: '127.0.0.1:5555\n' };
      if (cmd === 'hdc' && args.includes('file') && args.includes('recv')) {
        await writeFile(args[args.length - 1], makeJpegBuffer(1170, 2532));
        return { stdout: '' };
      }
      if (cmd === 'hdc' && args.includes('cat')) {
        return { stdout: JSON.stringify({ attributes: { type: 'Button', text: '进入', id: 'enter', bounds: '[30,180][600,280]', clickable: 'true' }, children: [] }) };
      }
      return { stdout: '' };
    };

    const probe = await probeSurfaceEnvironment({ projectDir: root, execFileImpl: fakeExec });
    assert.equal(probe.ios.booted.length, 1);
    assert.equal(probe.ios.hasIdb, true);
    assert.equal(probe.android.devices.length, 1);
    assert.equal(probe.harmony.devices.length, 1);

    const iosCap = await captureIosSimulatorSurface({ projectDir: root, boardId: 'ios-home', execFileImpl: fakeExec });
    assert.equal(iosCap.source.platform, 'ios');
    assert.equal(iosCap.captureMeta.treeCaptured, true);
    assert.equal(iosCap.device, 'iphone-15-pro');

    const andCap = await captureAndroidAdbSurface({ projectDir: root, boardId: 'and-home', execFileImpl: fakeExec });
    assert.equal(andCap.source.platform, 'android');
    assert.equal(andCap.source.appId, 'com.example.shop');
    assert.equal(andCap.source.route, '.MainActivity');
    assert.equal(andCap.captureMeta.treeCaptured, true);

    const hmCap = await captureHarmonyHdcSurface({ projectDir: root, boardId: 'hm-home', execFileImpl: fakeExec });
    assert.equal(hmCap.source.platform, 'harmony');
    assert.equal(hmCap.captureMeta.treeCaptured, true);

    // 验证小程序工程读取 + tabBar 自动映射 + WXML 地标 + 胶囊碰撞检测 + 越界拒绝
    const mpDir = path.join(root, 'miniapp');
    await mkdir(path.join(mpDir, 'pages/home'), { recursive: true });
    await writeFile(path.join(mpDir, 'project.config.json'), JSON.stringify({ appid: 'wx998877', miniprogramRoot: '.' }));
    await writeFile(path.join(mpDir, 'app.json'), JSON.stringify({
      pages: ['pages/home/index', 'pages/cart/index'],
      window: { navigationBarTitleText: '微店', navigationBarBackgroundColor: '#ffffff', navigationStyle: 'custom' },
      tabBar: { list: [{ pagePath: 'pages/home/index', text: '首页' }, { pagePath: 'pages/cart/index', text: '购物车' }] },
    }));
    await writeFile(path.join(mpDir, 'pages/home/index.wxml'), '<view class="header"><button id="share-btn" bindtap="onShare">分享</button></view>\n');
    const mpCfg = parseMiniappProjectConfigs({
      projectConfig: JSON.parse(await readFile(path.join(mpDir, 'project.config.json'), 'utf8')),
      appConfig: JSON.parse(await readFile(path.join(mpDir, 'app.json'), 'utf8')),
    });
    assert.equal(mpCfg.tabBar.items[1].icon, 'ShoppingCart');
    assert.equal(extractWxmlLandmarks('<button id="ok">确定</button>', { filePath: 'a.wxml' }).nodes[0].sourceRef.line, 1);

    const mpPrepared = await prepareMiniappSurface({
      projectDir: root,
      miniappDir: 'miniapp',
      entryPath: 'pages/home/index',
      uiTree: {
        surfaceKind: 'miniapp',
        unit: 'px',
        viewport: { w: 393, h: 852, designWidth: 750 },
        nodes: [{ nodeId: 'collide-btn', role: 'button', text: '右上角按钮', bounds: { x: 310, y: 50, w: 60, h: 28 }, unit: 'px', interactive: true }],
      },
    });
    assert.equal(mpPrepared.source.kind, 'miniapp');
    assert.equal(mpPrepared.source.appId, 'wx998877');
    assert.equal(mpPrepared.context.tabBar.items.length, 2);
    assert.equal(mpPrepared.capsuleCollisions.hasCollisions, true);

    // 验证 autoStartRuntime 注入运行时并自动登记 miniapp-local + 构造 /?path=... 直达路径
    const mpLivePrepared = await prepareMiniappSurface({
      projectDir: root,
      miyooHomeDir: path.join(root, 'miyoo-home'),
      miniappDir: 'miniapp',
      entryPath: 'pages/cart/index',
      autoStartRuntime: true,
      runtimeManager: {
        start: async () => ({
          url: 'http://127.0.0.1:45678',
          port: 45678,
          baseLibVersion: '3.7.0',
          pages: ['pages/home/index', 'pages/cart/index'],
        }),
      },
    });
    assert.equal(mpLivePrepared.source.service, 'miniapp-local');
    assert.equal(mpLivePrepared.source.path, '/?path=pages/cart/index');
    assert.equal(mpLivePrepared.captureMeta.hasLiveSource, true);
    assert.equal(mpLivePrepared.captureMeta.runtime.port, 45678);

    await assert.rejects(() => prepareMiniappSurface({ projectDir: root, miniappDir: '../outside' }), /越出/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
