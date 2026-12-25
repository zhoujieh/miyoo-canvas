import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { analyzeMiniAppCapsuleCollisions } from './miniapp-sandbox.mjs';
import { within } from './project-location.mjs';
import {
  extractWxmlLandmarks,
  matchDevicePreset,
  parseAndroidUiAutomatorXml,
  parseAutoUiTreeInput,
  parseHarmonyArkUiLayoutJson,
  parseIosAccessibilityTree,
  parseMiniappProjectConfigs,
  readImageDimensions,
} from './surface-capture-parsers.mjs';

export {
  extractWxmlLandmarks,
  matchDevicePreset,
  parseAndroidUiAutomatorXml,
  parseAutoUiTreeInput,
  parseHarmonyArkUiLayoutJson,
  parseIosAccessibilityTree,
  parseMiniappProjectConfigs,
  readImageDimensions,
};

const execFileAsync = promisify(execFile);
const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_BASENAME_RE = /[^a-zA-Z0-9_-]+/g;
const MAX_SNAPSHOT_BYTES = 20 * 1024 * 1024;
const EXEC_TIMEOUT_MS = 15_000;

function assertSafeDeviceId(deviceId) {
  if (deviceId === undefined || deviceId === null || deviceId === '') return null;
  const text = String(deviceId).trim();
  if (!DEVICE_ID_RE.test(text)) {
    throw new Error(`设备标识格式非法：${text}`);
  }
  return text;
}

function defaultToolSearchDirs() {
  const home = os.homedir();
  const androidRoots = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(home, 'Library', 'Android', 'sdk'),
    path.join(home, 'Android', 'Sdk'),
  ].filter(Boolean);
  const dirs = [
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  for (const sdkRoot of androidRoots) {
    dirs.push(
      path.join(sdkRoot, 'platform-tools'),
      path.join(sdkRoot, 'emulator'),
      path.join(sdkRoot, 'cmdline-tools', 'latest', 'bin'),
    );
  }
  dirs.push(
    path.join(home, 'Library', 'OpenHarmony', 'Sdk', 'toolchains'),
    '/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains',
    '/Applications/DevEco-Studio.app/Contents/tools/hvigor/bin',
    '/Applications/wechatwebdevtools.app/Contents/MacOS',
  );
  return [...new Set(dirs)];
}

/**
 * 为采集子进程补齐本机常用工具目录（避免桌面 GUI / MCP 宿主精简 PATH 下找不到 idb/hdc/adb）。
 */
export function buildToolExecEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  const existing = typeof env.PATH === 'string' && env.PATH ? env.PATH.split(path.delimiter).filter(Boolean) : [];
  const merged = [...existing];
  for (const dir of defaultToolSearchDirs()) {
    if (!merged.includes(dir)) merged.push(dir);
  }
  env.PATH = merged.join(path.delimiter);
  return env;
}

function defaultExecFile(cmd, args, options = {}) {
  return execFileAsync(cmd, args, {
    timeout: EXEC_TIMEOUT_MS,
    maxBuffer: MAX_SNAPSHOT_BYTES + 1024 * 1024,
    windowsHide: true,
    ...options,
    env: buildToolExecEnv(options.env ?? process.env),
  });
}

async function runCmd(execFileImpl, cmd, args, options = {}) {
  const fn = execFileImpl ?? defaultExecFile;
  return fn(cmd, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: MAX_SNAPSHOT_BYTES + 1024 * 1024, ...options });
}

async function readJsonOptional(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * 规范化截图文件基础名（供写入与过期哈希快照清理共用）。
 */
export function normalizeSnapshotBasename(assetBasename = 'surface', maxLength = 64) {
  return String(assetBasename || 'surface')
    .toLowerCase()
    .replace(SAFE_BASENAME_RE, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength) || 'surface';
}

/**
 * 校验并写入真机/模拟器截图到 `<projectDir>/canvas/assets/`，防符号链接逃逸与伪造非图片载荷。
 */
export async function stageSnapshotAsset({ projectDir, assetBasename = 'surface', imageBuffer, contentHash = false }) {
  if (!projectDir || typeof projectDir !== 'string') throw new Error('缺少目标项目目录 projectDir');
  const buf = Buffer.isBuffer(imageBuffer) ? imageBuffer : Buffer.from(imageBuffer ?? []);
  if (!buf.length) throw new Error('截图数据为空');
  if (buf.length > MAX_SNAPSHOT_BYTES) throw new Error('截图文件超过 20MB 上限');
  const dims = readImageDimensions(buf);
  const safeBase = normalizeSnapshotBasename(assetBasename, contentHash ? 55 : 64);
  const hashSuffix = contentHash ? `-${createHash('sha256').update(buf).digest('hex').slice(0, 8)}` : '';
  const fileName = `${safeBase}${hashSuffix}.${dims.ext}`;

  const canvasDir = path.join(projectDir, 'canvas');
  const canvasStat = await lstat(canvasDir).catch(() => null);
  if (!canvasStat || !canvasStat.isDirectory() || canvasStat.isSymbolicLink()) {
    throw new Error('目标项目缺少合法的 canvas/ 目录（不得为符号链接）');
  }
  const canvasReal = await realpath(canvasDir);
  const assetsDir = path.join(canvasReal, 'assets');
  const assetsStat = await lstat(assetsDir).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (assetsStat?.isSymbolicLink()) throw new Error('canvas/assets 不得为符号链接');
  await mkdir(assetsDir, { recursive: true });
  const assetsReal = await realpath(assetsDir);
  if (!within(canvasReal, assetsReal)) throw new Error('canvas/assets 目录越界');
  const outPath = path.join(assetsReal, fileName);
  if (!within(assetsReal, outPath)) throw new Error('截图写入路径越界');
  await writeFile(outPath, buf);

  return {
    snapshotSrc: `assets/${fileName}`,
    pixelWidth: dims.width,
    pixelHeight: dims.height,
    format: dims.format,
  };
}

function parseIosSimctlDevices(stdout) {
  try {
    const parsed = JSON.parse(String(stdout ?? '{}'));
    const result = [];
    for (const [runtime, list] of Object.entries(parsed?.devices ?? {})) {
      for (const dev of Array.isArray(list) ? list : []) {
        if (dev?.state === 'Booted' && dev.udid) {
          result.push({ id: dev.udid, name: dev.name || dev.udid, runtime, platform: 'ios' });
        }
      }
    }
    return result;
  } catch {
    return [];
  }
}

function parseAdbDevices(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/).slice(1);
  const out = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2 || parts[1] !== 'device') continue;
    const model = parts.find(p => p.startsWith('model:'))?.slice(6)?.replaceAll('_', ' ') || parts[0];
    out.push({ id: parts[0], name: model, platform: 'android' });
  }
  return out;
}

function parseHdcTargets(stdout) {
  return String(stdout ?? '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && l !== '[Empty]' && DEVICE_ID_RE.test(l))
    .map(id => ({ id, name: id, platform: 'harmony' }));
}

async function resolveMiniappRoot(baseDir, miniappDir) {
  const baseReal = await realpath(baseDir);
  if (!miniappDir) return { rootDir: baseReal, relDir: '' };
  if (path.isAbsolute(miniappDir)) throw new Error('miniappDir 必须是项目内相对路径');
  const candidate = path.resolve(baseReal, miniappDir);
  if (candidate !== baseReal && !within(baseReal, candidate)) {
    throw new Error('miniappDir 不得越出项目目录');
  }
  const candReal = await realpath(candidate);
  if (candReal !== baseReal && !within(baseReal, candReal)) {
    throw new Error('miniappDir 不得越出项目目录');
  }
  return { rootDir: candReal, relDir: path.relative(baseReal, candReal).replaceAll('\\', '/') };
}

/**
 * 只读探测本机已连接的 iOS 模拟器、Android 设备、HarmonyOS 设备、`idb` 能力与小程序工程页面。
 */
export async function probeSurfaceEnvironment({ projectDir, codeRoot, miniappDir, execFileImpl } = {}) {
  const ios = [];
  const android = [];
  const harmony = [];
  let hasIdb = false;

  await Promise.all([
    runCmd(execFileImpl, 'xcrun', ['simctl', 'list', 'devices', 'booted', '-j'])
      .then(({ stdout }) => ios.push(...parseIosSimctlDevices(stdout)))
      .catch(() => {}),
    runCmd(execFileImpl, 'adb', ['devices', '-l'])
      .then(({ stdout }) => android.push(...parseAdbDevices(stdout)))
      .catch(() => {}),
    runCmd(execFileImpl, 'hdc', ['list', 'targets'])
      .then(({ stdout }) => harmony.push(...parseHdcTargets(stdout)))
      .catch(() => {}),
    runCmd(execFileImpl, 'idb', ['--help'])
      .then(() => { hasIdb = true; })
      .catch(() => {}),
  ]);

  let miniapp = null;
  const searchBase = codeRoot || projectDir;
  if (searchBase) {
    try {
      const { rootDir, relDir } = await resolveMiniappRoot(searchBase, miniappDir);
      const projectConfig = await readJsonOptional(path.join(rootDir, 'project.config.json'));
      const appRoot = projectConfig?.miniprogramRoot
        ? path.resolve(rootDir, String(projectConfig.miniprogramRoot).replace(/^\/+/, ''))
        : rootDir;
      const safeAppRoot = (appRoot === rootDir || within(rootDir, appRoot)) ? appRoot : rootDir;
      const appConfig = await readJsonOptional(path.join(safeAppRoot, 'app.json'));
      if (projectConfig || appConfig) {
        const parsed = parseMiniappProjectConfigs({ projectConfig, appConfig });
        miniapp = {
          detected: true,
          dir: relDir || '.',
          appId: parsed.appId,
          pages: parsed.pages.slice(0, 50),
          pageCount: parsed.pages.length,
        };
      }
    } catch {
      miniapp = { detected: false };
    }
  }

  return {
    ios: { booted: ios, hasIdb },
    android: { devices: android },
    harmony: { devices: harmony },
    miniapp: miniapp ?? { detected: false },
  };
}

/**
 * 从本机已启动 iOS 模拟器采集高清截图与可选 `pt` 控件树。
 */
export async function captureIosSimulatorSurface({
  projectDir,
  boardId = 'ios-page',
  deviceId,
  route = '/',
  bundleId,
  scheme,
  launchArgs,
  uiTree,
  contentHash = false,
  execFileImpl,
} = {}) {
  const safeId = assertSafeDeviceId(deviceId);
  const { stdout: listOut } = await runCmd(execFileImpl, 'xcrun', ['simctl', 'list', 'devices', 'booted', '-j']);
  const booted = parseIosSimctlDevices(listOut);
  const target = safeId ? (booted.find(d => d.id === safeId) ?? { id: safeId, name: safeId }) : booted[0];
  if (!target) throw new Error('未检测到已启动的 iOS 模拟器，请先调用 miyoo_doctor({ action: "diagnose" }) 或 auto_prepare 自动拉起，或查看 manualGuides（严禁静默修改业务代码）');

  const localImg = path.join(os.tmpdir(), `miyoo-ios-cap-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`);
  let shotBuf;
  try {
    const { stdout } = await runCmd(execFileImpl, 'xcrun', ['simctl', 'io', target.id, 'screenshot', '--type=png', localImg], { encoding: 'buffer' });
    shotBuf = await readFile(localImg).catch(() => stdout);
  } finally {
    await rm(localImg, { force: true }).catch(() => {});
  }
  const asset = await stageSnapshotAsset({ projectDir, assetBasename: boardId, imageBuffer: shotBuf, contentHash });
  const matched = matchDevicePreset({ platform: 'ios', modelName: target.name, pixelWidth: asset.pixelWidth, pixelHeight: asset.pixelHeight });

  let resolvedTree = parseAutoUiTreeInput(uiTree, { surfaceKind: 'native-app', platform: 'ios', unit: 'pt', viewport: matched.viewport });
  let treeCaptured = Boolean(resolvedTree);
  let treeNote = resolvedTree ? '使用传入控件树' : null;
  if (!resolvedTree) {
    try {
      const { stdout: axOut } = await runCmd(execFileImpl, 'idb', ['ui', 'describe-all', '--nested', '--udid', target.id, '--json']);
      resolvedTree = parseIosAccessibilityTree(axOut, { viewport: matched.viewport });
      treeCaptured = true;
      treeNote = '已通过 idb 采集 iOS 控件树';
    } catch {
      treeCaptured = false;
      treeNote = '本机未安装或未连上 idb，本次已抓真机截图（未伪造控件节点）';
    }
  }

  const safeLaunchArgs = Array.isArray(launchArgs)
    ? launchArgs.filter(v => typeof v === 'string' && v.trim() && !/[\r\n\0]/.test(v)).slice(0, 16)
    : [];
  return {
    device: matched.device,
    source: {
      kind: 'native-app',
      platform: 'ios',
      route: route || '/',
      ...(bundleId ? { bundleId } : {}),
      ...(scheme ? { scheme } : {}),
      snapshotSrc: asset.snapshotSrc,
      liveAttach: {
        mode: 'simulator',
        deviceId: target.id,
        deviceName: target.name,
        interactive: true,
        ...(safeLaunchArgs.length ? { launchArgs: safeLaunchArgs } : {}),
      },
      ...(resolvedTree ? { uiTree: resolvedTree } : {}),
    },
    captureMeta: {
      platform: 'ios',
      deviceId: target.id,
      deviceName: target.name,
      snapshotSrc: asset.snapshotSrc,
      pixelWidth: asset.pixelWidth,
      pixelHeight: asset.pixelHeight,
      treeCaptured,
      treeNodeCount: resolvedTree?.nodes?.length ?? 0,
      note: treeNote,
    },
  };
}

/**
 * 从已连接的 Android 设备/模拟器采集截图、`dp` 控件树与前台 Activity。
 */
export async function captureAndroidAdbSurface({
  projectDir,
  boardId = 'android-page',
  deviceId,
  route,
  appId,
  scheme,
  launchArgs,
  uiTree,
  contentHash = false,
  execFileImpl,
} = {}) {
  const safeId = assertSafeDeviceId(deviceId);
  const { stdout: devOut } = await runCmd(execFileImpl, 'adb', ['devices', '-l']);
  const devices = parseAdbDevices(devOut);
  const target = safeId ? (devices.find(d => d.id === safeId) ?? { id: safeId, name: safeId }) : devices[0];
  if (!target) throw new Error('未检测到已连接的 Android 设备/模拟器，请先调用 miyoo_doctor({ action: "diagnose" }) 检查设备授权与可用 AVD，或按 manualGuides 在手机上确认 USB 调试授权（严禁静默修改业务代码）');

  const base = ['-s', target.id];
  const { stdout: shotBuf } = await runCmd(execFileImpl, 'adb', [...base, 'exec-out', 'screencap', '-p'], { encoding: 'buffer' });
  const asset = await stageSnapshotAsset({ projectDir, assetBasename: boardId, imageBuffer: shotBuf, contentHash });

  let densityDpi = 0;
  try {
    const { stdout: densOut } = await runCmd(execFileImpl, 'adb', [...base, 'shell', 'wm', 'density']);
    const m = /(?:Override|Physical)\s+density:\s*(\d+)/i.exec(String(densOut ?? ''));
    if (m) densityDpi = Number(m[1]);
  } catch { /* 回退像素比例估算 */ }

  let detectedAppId = appId || null;
  let detectedRoute = route || null;
  if (!detectedAppId || !detectedRoute) {
    try {
      const { stdout: actOut } = await runCmd(execFileImpl, 'adb', [...base, 'shell', 'dumpsys', 'activity', 'activities']);
      const m = /(?:mResumedActivity|topResumedActivity|ResumedActivity).*?\s([a-zA-Z0-9._]+)\/([a-zA-Z0-9._$]+)/.exec(String(actOut ?? ''));
      if (m) {
        if (!detectedAppId) detectedAppId = m[1];
        if (!detectedRoute) detectedRoute = m[2];
      }
    } catch { /* 保持默认值 */ }
  }

  const matched = matchDevicePreset({ platform: 'android', modelName: target.name, pixelWidth: asset.pixelWidth, pixelHeight: asset.pixelHeight, densityDpi });
  let resolvedTree = parseAutoUiTreeInput(uiTree, { surfaceKind: 'native-app', platform: 'android', unit: 'dp', viewport: matched.viewport, dpr: matched.dpr });
  let treeCaptured = Boolean(resolvedTree);
  let treeNote = resolvedTree ? '使用传入控件树' : null;
  if (!resolvedTree) {
    try {
      await runCmd(execFileImpl, 'adb', [...base, 'shell', 'uiautomator', 'dump', '/sdcard/miyoo-ui.xml']);
      const { stdout: xmlOut } = await runCmd(execFileImpl, 'adb', [...base, 'shell', 'cat', '/sdcard/miyoo-ui.xml']);
      resolvedTree = parseAndroidUiAutomatorXml(xmlOut, { viewport: matched.viewport, dpr: matched.dpr });
      treeCaptured = true;
      treeNote = '已通过 uiautomator 采集 Android 控件树';
    } catch {
      treeCaptured = false;
      treeNote = '未能导出 uiautomator XML，本次已抓真机截图（未伪造控件节点）';
    } finally {
      await runCmd(execFileImpl, 'adb', [...base, 'shell', 'rm', '-f', '/sdcard/miyoo-ui.xml']).catch(() => {});
    }
  }

  const safeLaunchArgs = Array.isArray(launchArgs)
    ? launchArgs.filter(v => typeof v === 'string' && v.trim() && !/[\r\n\0]/.test(v)).slice(0, 16)
    : [];
  return {
    device: matched.device,
    source: {
      kind: 'native-app',
      platform: 'android',
      route: detectedRoute || '/',
      ...(detectedAppId ? { appId: detectedAppId } : {}),
      ...(scheme ? { scheme } : {}),
      snapshotSrc: asset.snapshotSrc,
      liveAttach: {
        mode: 'emulator',
        deviceId: target.id,
        deviceName: target.name,
        interactive: true,
        ...(safeLaunchArgs.length ? { launchArgs: safeLaunchArgs } : {}),
      },
      ...(resolvedTree ? { uiTree: resolvedTree } : {}),
    },
    captureMeta: {
      platform: 'android',
      deviceId: target.id,
      deviceName: target.name,
      snapshotSrc: asset.snapshotSrc,
      pixelWidth: asset.pixelWidth,
      pixelHeight: asset.pixelHeight,
      dpr: matched.dpr,
      treeCaptured,
      treeNodeCount: resolvedTree?.nodes?.length ?? 0,
      note: treeNote,
    },
  };
}

/**
 * 从已连接的 HarmonyOS 设备/模拟器采集截图与可选 `vp` 控件树。
 */
export async function captureHarmonyHdcSurface({
  projectDir,
  boardId = 'harmony-page',
  deviceId,
  route = '/',
  appId,
  scheme,
  launchArgs,
  uiTree,
  contentHash = false,
  execFileImpl,
} = {}) {
  const safeId = assertSafeDeviceId(deviceId);
  const { stdout: listOut } = await runCmd(execFileImpl, 'hdc', ['list', 'targets']);
  const targets = parseHdcTargets(listOut);
  const target = safeId ? (targets.find(d => d.id === safeId) ?? { id: safeId, name: safeId }) : targets[0];
  if (!target) throw new Error('未检测到已连接的 HarmonyOS 设备/模拟器，请先调用 miyoo_doctor({ action: "diagnose" }) 查看 manualGuides 指引完成连接与授权（严禁静默修改业务代码）');

  const base = ['-t', target.id];
  const remoteImg = '/data/local/tmp/miyoo-cap.jpeg';
  const localImg = path.join(projectDir, 'canvas', 'assets', `.tmp-${Date.now()}.jpeg`);
  await mkdir(path.dirname(localImg), { recursive: true });
  let shotBuf;
  try {
    await runCmd(execFileImpl, 'hdc', [...base, 'shell', 'snapshot_display', '-f', remoteImg]);
    await runCmd(execFileImpl, 'hdc', [...base, 'file', 'recv', remoteImg, localImg]);
    shotBuf = await readFile(localImg);
  } finally {
    await rm(localImg, { force: true }).catch(() => {});
    await runCmd(execFileImpl, 'hdc', [...base, 'shell', 'rm', '-f', remoteImg]).catch(() => {});
  }
  const asset = await stageSnapshotAsset({ projectDir, assetBasename: boardId, imageBuffer: shotBuf, contentHash });
  const matched = matchDevicePreset({ platform: 'harmony', modelName: target.name, pixelWidth: asset.pixelWidth, pixelHeight: asset.pixelHeight });

  let resolvedTree = parseAutoUiTreeInput(uiTree, { surfaceKind: 'native-app', platform: 'harmony', unit: 'vp', viewport: matched.viewport, dpr: matched.dpr });
  let treeCaptured = Boolean(resolvedTree);
  let treeNote = resolvedTree ? '使用传入控件树' : null;
  if (!resolvedTree) {
    try {
      await runCmd(execFileImpl, 'hdc', [...base, 'shell', 'uitest', 'dumpLayout', '-p', '/data/local/tmp/miyoo-layout.json']);
      const { stdout: layoutOut } = await runCmd(execFileImpl, 'hdc', [...base, 'shell', 'cat', '/data/local/tmp/miyoo-layout.json']);
      resolvedTree = parseHarmonyArkUiLayoutJson(layoutOut, { viewport: matched.viewport, dpr: matched.dpr });
      treeCaptured = true;
      treeNote = '已通过 uitest 采集 HarmonyOS 控件树';
    } catch {
      treeCaptured = false;
      treeNote = '未能导出 uitest 布局，本次已抓真机截图（未伪造控件节点）';
    } finally {
      await runCmd(execFileImpl, 'hdc', [...base, 'shell', 'rm', '-f', '/data/local/tmp/miyoo-layout.json']).catch(() => {});
    }
  }

  const safeLaunchArgs = Array.isArray(launchArgs)
    ? launchArgs.filter(v => typeof v === 'string' && v.trim() && !/[\r\n\0]/.test(v)).slice(0, 16)
    : [];
  return {
    device: matched.device,
    source: {
      kind: 'native-app',
      platform: 'harmony',
      route: route || '/',
      ...(appId ? { appId } : {}),
      ...(scheme ? { scheme } : {}),
      snapshotSrc: asset.snapshotSrc,
      liveAttach: {
        mode: 'previewer',
        deviceId: target.id,
        deviceName: target.name,
        interactive: true,
        ...(safeLaunchArgs.length ? { launchArgs: safeLaunchArgs } : {}),
      },
      ...(resolvedTree ? { uiTree: resolvedTree } : {}),
    },
    captureMeta: {
      platform: 'harmony',
      deviceId: target.id,
      deviceName: target.name,
      snapshotSrc: asset.snapshotSrc,
      pixelWidth: asset.pixelWidth,
      pixelHeight: asset.pixelHeight,
      treeCaptured,
      treeNodeCount: resolvedTree?.nodes?.length ?? 0,
      note: treeNote,
    },
  };
}

/**
 * 解析项目内小程序工程配置并组装 `miniapp` 画板参数，自动输出右上角胶囊禁区碰撞检测报告。
 */
export async function prepareMiniappSurface({
  projectDir,
  codeRoot,
  miniappDir,
  entryPath,
  appId,
  service,
  path: servicePath,
  url,
  snapshotSrc,
  uiTree,
  device = 'iphone-15-pro',
  emitPackageDir = false,
} = {}) {
  const searchBase = codeRoot || projectDir;
  let configInfo = parseMiniappProjectConfigs({ entryPath });
  let packageDirRel = null;
  let wxmlNodes = null;

  if (searchBase) {
    const { rootDir, relDir } = await resolveMiniappRoot(searchBase, miniappDir);
    const projectConfig = await readJsonOptional(path.join(rootDir, 'project.config.json'));
    const appRoot = projectConfig?.miniprogramRoot
      ? path.resolve(rootDir, String(projectConfig.miniprogramRoot).replace(/^\/+/, ''))
      : rootDir;
    const safeAppRoot = (appRoot === rootDir || within(rootDir, appRoot)) ? appRoot : rootDir;
    const appConfig = await readJsonOptional(path.join(safeAppRoot, 'app.json'));
    const preliminary = parseMiniappProjectConfigs({ projectConfig, appConfig, entryPath });
    const pageRel = preliminary.entryPath;
    const pageJsonPath = path.resolve(safeAppRoot, `${pageRel}.json`);
    const pageConfig = within(safeAppRoot, pageJsonPath) ? await readJsonOptional(pageJsonPath) : null;
    configInfo = parseMiniappProjectConfigs({ projectConfig, appConfig, pageConfig, entryPath: pageRel });
    if (projectConfig || appConfig) packageDirRel = relDir || configInfo.miniprogramRoot || '.';

    const wxmlPath = path.resolve(safeAppRoot, `${pageRel}.wxml`);
    if (!uiTree && within(safeAppRoot, wxmlPath)) {
      const wxmlText = await readFile(wxmlPath, 'utf8').catch(() => '');
      if (wxmlText) {
        const wxmlRel = path.relative(await realpath(searchBase), wxmlPath).replaceAll('\\', '/');
        wxmlNodes = extractWxmlLandmarks(wxmlText, {
          filePath: wxmlRel,
          designWidth: 750,
          viewport: { w: 393, h: 852 },
          navigationStyle: configInfo.pageStack.navigationStyle,
        });
      }
    }
  }

  const resolvedTree = uiTree
    ? parseAutoUiTreeInput(uiTree, { surfaceKind: 'miniapp', unit: 'rpx', viewport: { w: 393, h: 852, designWidth: 750 } })
    : wxmlNodes;

  const source = {
    kind: 'miniapp',
    entryPath: configInfo.entryPath,
    designWidth: 750,
    unit: 'rpx',
    ...(appId || configInfo.appId ? { appId: appId || configInfo.appId } : {}),
    ...(emitPackageDir && packageDirRel && packageDirRel !== '.' ? { packageDir: packageDirRel } : {}),
    pageStack: configInfo.pageStack,
    capsuleSafeArea: { enabled: true, width: 87, height: 32, top: 48, right: 7 },
    ...(url ? { url } : (service && servicePath ? { service, path: servicePath } : {})),
    ...(snapshotSrc ? { snapshotSrc } : {}),
    ...(resolvedTree?.nodes?.length ? { uiTree: resolvedTree } : {}),
  };

  const context = {
    host: 'miniapp',
    ...(configInfo.statusBarColor ? { statusBarColor: configInfo.statusBarColor } : {}),
    ...(configInfo.tabBar ? { tabBar: configInfo.tabBar } : {}),
  };

  const capsuleCollisions = analyzeMiniAppCapsuleCollisions(
    { id: 'miniapp-preview', source, device },
    resolvedTree?.nodes?.length ? resolvedTree : null,
  );

  return {
    title: configInfo.title || configInfo.entryPath,
    device,
    source,
    context,
    capsuleCollisions,
    captureMeta: {
      platform: 'miniapp',
      appId: source.appId ?? null,
      entryPath: configInfo.entryPath,
      pageCount: configInfo.pages.length,
      treeSource: uiTree ? 'provided' : (wxmlNodes?.nodes?.length ? 'wxml-landmarks' : 'none'),
      treeNodeCount: resolvedTree?.nodes?.length ?? 0,
      hasLiveSource: Boolean(url || (service && servicePath)),
    },
  };
}
