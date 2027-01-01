// @ts-check
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { isValidNativePresentation } from '@miyoo/schema/container';
import { disposeQuietly, formatErrorMessage, ignoreExpectedError, isExpectedErrorCode } from '@miyoo/schema/errors';
import {
  MINIAPP_LOCAL_SERVICE_ID,
  MINIAPP_RUNTIME_PACKAGE,
  MINIAPP_RUNTIME_VERSION,
  analyzeMiniAppCapsuleCollisions,
  buildMiniappBoardPath,
  inspectMiniappProject,
  isMiniappRuntimeInstalled,
} from './miniapp-sandbox.mjs';
import { within } from '../kernel/project-location.mjs';
import { redactHeadersAndSecrets } from '../security-public/public-redaction.mjs';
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
  MINIAPP_LOCAL_SERVICE_ID,
  MINIAPP_RUNTIME_PACKAGE,
  MINIAPP_RUNTIME_VERSION,
  buildMiniappBoardPath,
  extractWxmlLandmarks,
  inspectMiniappProject,
  isMiniappRuntimeInstalled,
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

/** @param {unknown} deviceId */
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
  ].filter(/** @param {string | undefined} v @returns {v is string} */ v => Boolean(v));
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

/** @param {string} cmd @param {string[]} args @param {Record<string, any>} [options] */
function defaultExecFile(cmd, args, options = {}) {
  return execFileAsync(cmd, args, {
    timeout: EXEC_TIMEOUT_MS,
    maxBuffer: MAX_SNAPSHOT_BYTES + 1024 * 1024,
    windowsHide: true,
    ...options,
    env: buildToolExecEnv(options.env ?? process.env),
  });
}

/** @param {any} execFileImpl @param {string} cmd @param {string[]} args @param {Record<string, any>} [options] */
async function runCmd(execFileImpl, cmd, args, options = {}) {
  const fn = execFileImpl ?? defaultExecFile;
  return fn(cmd, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: MAX_SNAPSHOT_BYTES + 1024 * 1024, ...options });
}

const FS_MISSING_CODES = ['ENOENT', 'ENOTDIR'];
const EXPECTED_PROBE_MSG_RE = /\b(?:ENOENT|not\s+(?:found|installed)|No such file|command not found|unable to find utility)\b/i;

/** @param {string} label @param {unknown} error */
function logUnexpected(label, error) {
  console.error(`[miyoo-surface-capture] ${label}: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
}

/** @param {string} label @param {unknown} error */
function reportUnexpected(label, error) {
  if (isExpectedErrorCode(error, FS_MISSING_CODES)) return;
  const msg = formatErrorMessage(error);
  if (typeof /** @type {any} */ (error)?.code === 'number' || EXPECTED_PROBE_MSG_RE.test(msg)) return;
  console.error(`[miyoo-surface-capture] ${label}: ${redactHeadersAndSecrets(msg)}`);
}

/** @param {Promise<any>} promise @param {string} label */
function probeQuietly(promise, label) {
  return promise.catch(error => reportUnexpected(label, error));
}

/** @param {string} filePath */
async function readJsonOptional(filePath) {
  return ignoreExpectedError(async () => {
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(raw);
  }, ['ENOENT'], null);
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

/** 校验并写入截图到 canvas/assets/。 @param {{ projectDir: string, assetBasename?: string, imageBuffer: any, contentHash?: boolean }} opts */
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
  const canvasStat = await ignoreExpectedError(() => lstat(canvasDir), FS_MISSING_CODES, null);
  if (!canvasStat || !canvasStat.isDirectory() || canvasStat.isSymbolicLink()) {
    throw new Error('目标项目缺少合法的 canvas/ 目录（不得为符号链接）');
  }
  const canvasReal = await realpath(canvasDir);
  const assetsDir = path.join(canvasReal, 'assets');
  const assetsStat = await ignoreExpectedError(() => lstat(assetsDir), ['ENOENT'], null);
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

/** @param {unknown} stdout */
function parseIosSimctlDevices(stdout) {
  try {
    const parsed = JSON.parse(String(stdout ?? '{}'));
    /** @type {any[]} */
    const result = [];
    for (const [runtime, list] of Object.entries(parsed?.devices ?? {})) {
      for (const dev of Array.isArray(list) ? list : []) {
        if (dev?.state === 'Booted' && dev.udid) {
          result.push({ id: dev.udid, name: dev.name || dev.udid, runtime, platform: 'ios' });
        }
      }
    }
    return result;
  } catch (error) {
    logUnexpected('解析 simctl 设备列表失败', error);
    return [];
  }
}

/** @param {unknown} stdout */
function parseAdbDevices(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/).slice(1);
  /** @type {any[]} */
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

/** @param {unknown} stdout */
function parseHdcTargets(stdout) {
  return String(stdout ?? '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && l !== '[Empty]' && DEVICE_ID_RE.test(l))
    .map(id => ({ id, name: id, platform: 'harmony' }));
}

/** @param {string} baseDir @param {string | undefined} miniappDir */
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

/** 只读探测本机已连接的原生设备与小程序工程。 @param {Record<string, any>} [opts] */
export async function probeSurfaceEnvironment({ projectDir, codeRoot, miniappDir, execFileImpl } = {}) {
  /** @type {any[]} */
  const ios = [];
  /** @type {any[]} */
  const android = [];
  /** @type {any[]} */
  const harmony = [];
  let hasIdb = false;

  await Promise.all([
    probeQuietly(runCmd(execFileImpl, 'xcrun', ['simctl', 'list', 'devices', 'booted', '-j'])
      .then(/** @param {any} r */ ({ stdout }) => ios.push(...parseIosSimctlDevices(stdout))), '探测已启动 iOS 模拟器失败'),
    probeQuietly(runCmd(execFileImpl, 'adb', ['devices', '-l'])
      .then(/** @param {any} r */ ({ stdout }) => android.push(...parseAdbDevices(stdout))), '探测 Android 设备失败'),
    probeQuietly(runCmd(execFileImpl, 'hdc', ['list', 'targets'])
      .then(/** @param {any} r */ ({ stdout }) => harmony.push(...parseHdcTargets(stdout))), '探测 HarmonyOS 设备失败'),
    probeQuietly(runCmd(execFileImpl, 'idb', ['--help'])
      .then(() => { hasIdb = true; }), '探测 idb 失败'),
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
    } catch (error) {
      reportUnexpected('探测小程序配置失败', error);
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

/** 从本机已启动 iOS 模拟器采集截图与控件树。 @param {Record<string, any>} [opts] */
export async function captureIosSimulatorSurface({
  projectDir,
  boardId = 'ios-page',
  deviceId,
  route = '/',
  bundleId,
  scheme,
  presentation,
  launchArgs,
  uiTree,
  contentHash = false,
  execFileImpl,
} = {}) {
  const safeId = assertSafeDeviceId(deviceId);
  const { stdout: listOut } = await runCmd(execFileImpl, 'xcrun', ['simctl', 'list', 'devices', 'booted', '-j']);
  const booted = parseIosSimctlDevices(listOut);
  const target = safeId ? (booted.find(d => d.id === safeId) ?? { id: safeId, name: safeId }) : booted[0];
  if (!target) throw new Error('未检测到已启动的 iOS 模拟器，请先调用 miyoo_doctor({ action: "diagnose" }) 或 auto_prepare 自动拉起，或查看 manualGuides（严禁为画布采集修改业务代码）');

  const localImg = path.join(os.tmpdir(), `miyoo-ios-cap-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`);
  let shotBuf;
  try {
    const { stdout } = await runCmd(execFileImpl, 'xcrun', ['simctl', 'io', target.id, 'screenshot', '--type=png', localImg], { encoding: 'buffer' });
    shotBuf = await ignoreExpectedError(() => readFile(localImg), ['ENOENT'], stdout);
  } finally {
    await disposeQuietly(() => rm(localImg, { force: true }), err => logUnexpected('清理 iOS 临时截图失败', err));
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
    } catch (error) {
      reportUnexpected('采集 iOS 控件树失败', error);
      treeCaptured = false;
      treeNote = '本机未安装或未连上 idb，本次已抓真机截图（未伪造控件节点）';
    }
  }

  const safeLaunchArgs = Array.isArray(launchArgs)
    ? launchArgs.filter(v => typeof v === 'string' && v.trim() && !/[\r\n\0]/.test(v)).slice(0, 16)
    : [];
  const validPresentation = isValidNativePresentation(presentation) ? presentation : null;
  return {
    device: matched.device,
    source: {
      kind: 'native-app',
      platform: 'ios',
      route: route || '/',
      ...(bundleId ? { bundleId } : {}),
      ...(scheme ? { scheme } : {}),
      ...(validPresentation ? { presentation: validPresentation } : {}),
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
      ...(validPresentation ? { presentation: validPresentation } : {}),
      snapshotSrc: asset.snapshotSrc,
      pixelWidth: asset.pixelWidth,
      pixelHeight: asset.pixelHeight,
      treeCaptured,
      treeNodeCount: resolvedTree?.nodes?.length ?? 0,
      note: treeNote,
    },
  };
}

/** 从已连接 Android 设备采集截图与控件树。 @param {Record<string, any>} [opts] */
export async function captureAndroidAdbSurface({
  projectDir,
  boardId = 'android-page',
  deviceId,
  route,
  appId,
  scheme,
  presentation,
  launchArgs,
  uiTree,
  contentHash = false,
  execFileImpl,
} = {}) {
  const safeId = assertSafeDeviceId(deviceId);
  const { stdout: devOut } = await runCmd(execFileImpl, 'adb', ['devices', '-l']);
  const devices = parseAdbDevices(devOut);
  const target = safeId ? (devices.find(d => d.id === safeId) ?? { id: safeId, name: safeId }) : devices[0];
  if (!target) throw new Error('未检测到已连接的 Android 设备/模拟器，请先调用 miyoo_doctor({ action: "diagnose" }) 检查设备授权与可用 AVD，或按 manualGuides 在手机上确认 USB 调试授权（严禁为画布采集修改业务代码）');

  const base = ['-s', target.id];
  const { stdout: shotBuf } = await runCmd(execFileImpl, 'adb', [...base, 'exec-out', 'screencap', '-p'], { encoding: 'buffer' });
  const asset = await stageSnapshotAsset({ projectDir, assetBasename: boardId, imageBuffer: shotBuf, contentHash });

  let densityDpi = 0;
  try {
    const { stdout: densOut } = await runCmd(execFileImpl, 'adb', [...base, 'shell', 'wm', 'density']);
    const m = /(?:Override|Physical)\s+density:\s*(\d+)/i.exec(String(densOut ?? ''));
    if (m) densityDpi = Number(m[1]);
  } catch (error) {
    reportUnexpected('读取 Android 屏幕密度失败', error);
  }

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
    } catch (error) {
      reportUnexpected('读取 Android 前台 Activity 失败', error);
    }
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
    } catch (error) {
      reportUnexpected('采集 Android 控件树失败', error);
      treeCaptured = false;
      treeNote = '未能导出 uiautomator XML，本次已抓真机截图（未伪造控件节点）';
    } finally {
      await disposeQuietly(() => runCmd(execFileImpl, 'adb', [...base, 'shell', 'rm', '-f', '/sdcard/miyoo-ui.xml']), err => reportUnexpected('清理 Android 临时控件树失败', err));
    }
  }

  const safeLaunchArgs = Array.isArray(launchArgs)
    ? launchArgs.filter(v => typeof v === 'string' && v.trim() && !/[\r\n\0]/.test(v)).slice(0, 16)
    : [];
  const validPresentation = isValidNativePresentation(presentation) ? presentation : null;
  return {
    device: matched.device,
    source: {
      kind: 'native-app',
      platform: 'android',
      route: detectedRoute || '/',
      ...(detectedAppId ? { appId: detectedAppId } : {}),
      ...(scheme ? { scheme } : {}),
      ...(validPresentation ? { presentation: validPresentation } : {}),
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
      ...(validPresentation ? { presentation: validPresentation } : {}),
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

/** 从已连接 HarmonyOS 设备采集截图与控件树。 @param {Record<string, any>} [opts] */
export async function captureHarmonyHdcSurface({
  projectDir,
  boardId = 'harmony-page',
  deviceId,
  route = '/',
  appId,
  scheme,
  presentation,
  launchArgs,
  uiTree,
  contentHash = false,
  execFileImpl,
} = {}) {
  const safeId = assertSafeDeviceId(deviceId);
  const { stdout: listOut } = await runCmd(execFileImpl, 'hdc', ['list', 'targets']);
  const targets = parseHdcTargets(listOut);
  const target = safeId ? (targets.find(d => d.id === safeId) ?? { id: safeId, name: safeId }) : targets[0];
  if (!target) throw new Error('未检测到已连接的 HarmonyOS 设备/模拟器，请先调用 miyoo_doctor({ action: "diagnose" }) 查看 manualGuides 指引完成连接与授权（严禁为画布采集修改业务代码）');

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
    await disposeQuietly(() => rm(localImg, { force: true }), err => logUnexpected('清理 Harmony 临时截图失败', err));
    await disposeQuietly(() => runCmd(execFileImpl, 'hdc', [...base, 'shell', 'rm', '-f', remoteImg]), err => reportUnexpected('清理 Harmony 设备临时截图失败', err));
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
    } catch (error) {
      reportUnexpected('采集 HarmonyOS 控件树失败', error);
      treeCaptured = false;
      treeNote = '未能导出 uitest 布局，本次已抓真机截图（未伪造控件节点）';
    } finally {
      await disposeQuietly(() => runCmd(execFileImpl, 'hdc', [...base, 'shell', 'rm', '-f', '/data/local/tmp/miyoo-layout.json']), err => reportUnexpected('清理 Harmony 临时布局失败', err));
    }
  }

  const safeLaunchArgs = Array.isArray(launchArgs)
    ? launchArgs.filter(v => typeof v === 'string' && v.trim() && !/[\r\n\0]/.test(v)).slice(0, 16)
    : [];
  const validPresentation = isValidNativePresentation(presentation) ? presentation : null;
  return {
    device: matched.device,
    source: {
      kind: 'native-app',
      platform: 'harmony',
      route: route || '/',
      ...(appId ? { appId } : {}),
      ...(scheme ? { scheme } : {}),
      ...(validPresentation ? { presentation: validPresentation } : {}),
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
      ...(validPresentation ? { presentation: validPresentation } : {}),
      snapshotSrc: asset.snapshotSrc,
      pixelWidth: asset.pixelWidth,
      pixelHeight: asset.pixelHeight,
      treeCaptured,
      treeNodeCount: resolvedTree?.nodes?.length ?? 0,
      note: treeNote,
    },
  };
}

/** 解析小程序工程配置并组装 miniapp 画板参数。 @param {Record<string, any>} [opts] */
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
  autoStartRuntime = false,
  autoInstallRuntime = false,
  runtimeManager = null,
  profileDir = null,
  miyooHomeDir = null,
  slug = null,
  serviceId = MINIAPP_LOCAL_SERVICE_ID,
} = {}) {
  const searchBase = codeRoot || projectDir;
  let configInfo = parseMiniappProjectConfigs({ entryPath });
  let packageDirRel = null;
  let wxmlNodes = null;
  let detected = false;
  let subPackageCount = 0;

  if (searchBase) {
    const { rootDir, relDir } = await resolveMiniappRoot(searchBase, miniappDir);
    const projectConfig = await readJsonOptional(path.join(rootDir, 'project.config.json'));
    const appRoot = projectConfig?.miniprogramRoot
      ? path.resolve(rootDir, String(projectConfig.miniprogramRoot).replace(/^\/+/, ''))
      : rootDir;
    const safeAppRoot = (appRoot === rootDir || within(rootDir, appRoot)) ? appRoot : rootDir;
    const appConfig = await readJsonOptional(path.join(safeAppRoot, 'app.json'));
    detected = Boolean(projectConfig || appConfig);
    subPackageCount = [
      ...(Array.isArray(appConfig?.subPackages) ? appConfig.subPackages : []),
      ...(Array.isArray(appConfig?.subpackages) ? appConfig.subpackages : []),
    ].length;
    const preliminary = parseMiniappProjectConfigs({ projectConfig, appConfig, entryPath });
    const pageRel = preliminary.entryPath;
    const pageJsonPath = path.resolve(safeAppRoot, `${pageRel}.json`);
    const pageConfig = within(safeAppRoot, pageJsonPath) ? await readJsonOptional(pageJsonPath) : null;
    configInfo = parseMiniappProjectConfigs({ projectConfig, appConfig, pageConfig, entryPath: pageRel });
    if (detected) packageDirRel = relDir || configInfo.miniprogramRoot || '.';

    const wxmlPath = path.resolve(safeAppRoot, `${pageRel}.wxml`);
    if (!uiTree && within(safeAppRoot, wxmlPath)) {
      const wxmlText = await ignoreExpectedError(() => readFile(wxmlPath, 'utf8'), FS_MISSING_CODES, '');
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

  let resolvedService = service;
  let resolvedPath = servicePath;
  let runtimeSession = null;
  let runtimeError = null;
  let registeredService = null;
  const boardPath = buildMiniappBoardPath(configInfo.entryPath);
  if (!url && !(resolvedService && resolvedPath) && detected && autoStartRuntime && searchBase) {
    try {
      const runtimeUrl = new URL('./miniapp-runtime.mjs', import.meta.url).href;
      const runtimeMod = await import(runtimeUrl);
      const manager = runtimeManager ?? runtimeMod.getSharedMiniappRuntime({ miyooHomeDir });
      runtimeSession = await manager.start({
        projectDir: searchBase,
        miniappDir,
        autoInstall: autoInstallRuntime,
      });
      if (projectDir) {
        registeredService = await runtimeMod.upsertMiniappLocalService({
          projectDir,
          profileDir,
          miyooHomeDir,
          slug,
          serviceId,
          origin: runtimeSession.url,
        });
        resolvedService = registeredService.serviceId;
        resolvedPath = boardPath;
      } else {
        resolvedService = serviceId;
        resolvedPath = boardPath;
      }
    } catch (error) {
      runtimeError = redactHeadersAndSecrets(formatErrorMessage(error));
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
    ...(url ? { url } : (resolvedService && resolvedPath ? { service: resolvedService, path: resolvedPath } : {})),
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
      boardPath,
      pages: configInfo.pages.slice(0, 64),
      pageCount: configInfo.pages.length,
      subPackageCount,
      treeSource: uiTree ? 'provided' : (wxmlNodes?.nodes?.length ? 'wxml-landmarks' : 'none'),
      treeNodeCount: resolvedTree?.nodes?.length ?? 0,
      hasLiveSource: Boolean(url || (resolvedService && resolvedPath)),
      ...(runtimeSession ? { runtime: { url: runtimeSession.url, port: runtimeSession.port, baseLibVersion: runtimeSession.baseLibVersion, serviceId: registeredService?.serviceId ?? resolvedService } } : {}),
      ...(runtimeError ? { runtimeError } : {}),
    },
  };
}
