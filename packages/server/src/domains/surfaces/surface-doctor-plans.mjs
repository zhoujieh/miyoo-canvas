// @ts-check
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ignoreExpectedError } from '@miyoo/schema/errors';
import { buildToolExecEnv } from './surface-capture.mjs';

const execFileAsync = promisify(execFile);
export const PROBE_TIMEOUT_MS = 8000;
const MAX_STDERR_TAIL_CHARS = 2000;
const MAX_STDERR_TAIL_LINES = 20;

export const ALLOWED_TOOL_IDS = new Set(['ios_idb', 'android_platform_tools', 'cocoapods']);
export const AVD_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;
export const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const BUNDLE_ID_RE = /^[A-Za-z0-9._-]{2,128}$/;
export const ANDROID_EMULATOR_RE = /^emulator-\d+$/;

export const RED_LINE_POLICY = Object.freeze({
  neverModifyBusinessCodeForCanvas: true, neverModifyBusinessCodeSilently: true,
  neverFabricateCredentialsOrBypassAuth: true, neverWriteProjectOutsideCanvasDir: true,
  singleSurfaceSerialExecution: true, requireExplicitUserConsentForTools: true,
  rules: Object.freeze([
    '严禁为画布展示、多端采集或模拟器运行修改任何业务项目代码与工程配置（禁止提议改码适配）；若模拟器或页面无法直达，直接退回请用户手动打开目标页做无侵入抓图或如实返回阻塞原因。',
    '绝不伪造登录态、账号、令牌、签名或私有授权文件，也绝不删除鉴权逻辑绕过登录。',
    '画布数据与截图仅写入项目 canvas/ 目录；临时公共镜像配置仅允许放系统临时目录并在完成后立即清理。',
    '多端一次只激活一台共享模拟器，交互中点击哪块画板就接管哪块，空闲后自动休眠释放内存与 CPU。',
    '本机工具补装必须先返回计划摘要与 planHash 经用户确认，再以 confirm: true + 匹配 planHash 放行；严禁执行未登记的任意命令。',
  ]),
});

/** @type {Readonly<Record<string, string>>} */
export const STATUS_BADGES = Object.freeze({
  ready: '已就绪',
  auto_fixable: '可自动拉起',
  needs_consent: '需确认补装',
  manual_required: '需人工协助',
  unsupported_os: '系统不支持',
});

/** @param {unknown} stdout */
export function parseSimctlAvailable(stdout) {
  try {
    const parsed = JSON.parse(String(stdout ?? '{}'));
    /** @type {any[]} */
    const booted = [];
    /** @type {any[]} */
    const available = [];
    for (const [runtime, list] of Object.entries(parsed?.devices ?? {})) {
      if (!Array.isArray(list)) continue;
      for (const dev of list) {
        if (!dev?.udid || dev.isAvailable === false) continue;
        const item = {
          id: dev.udid,
          name: dev.name || dev.udid,
          runtime,
          state: dev.state || 'Shutdown',
          platform: 'ios',
          ...(typeof dev.dataPath === 'string' && dev.dataPath ? { dataPath: dev.dataPath } : {}),
          ...(typeof dev.lastUsedAt === 'string' && dev.lastUsedAt ? { lastUsedAt: dev.lastUsedAt } : {}),
        };
        if (dev.state === 'Booted') booted.push(item);
        else available.push(item);
      }
    }
    return { booted, available };
  } catch {
    return { booted: [], available: [] };
  }
}

/**
 * 去除设备对象中仅限服务端内部使用的本机绝对路径与时间戳元数据。
 * @param {any} dev
 */
export function toPublicDeviceInfo(dev) {
  if (!dev || typeof dev !== 'object') return dev;
  /** @type {Record<string, any>} */
  const out = {
    id: dev.id,
    name: dev.name || dev.id,
    platform: dev.platform,
    state: dev.state || 'Unknown',
  };
  if (dev.runtime) out.runtime = dev.runtime;
  if (dev.platform === 'android' && typeof dev.id === 'string') {
    out.isPhysical = dev.state !== 'Shutdown' && !ANDROID_EMULATOR_RE.test(dev.id);
  }
  return out;
}

/**
 * 对可用 iOS 模拟器进行排序：iPhone 机型优先、最近使用时间倒序优先。
 * @param {any[]} [devices]
 */
export function sortIosCandidates(devices = []) {
  return [...devices].sort((a, b) => {
    const aPhone = /iphone/i.test(String(a?.name ?? '')) ? 1 : 0;
    const bPhone = /iphone/i.test(String(b?.name ?? '')) ? 1 : 0;
    if (aPhone !== bPhone) return bPhone - aPhone;
    const aUsed = a?.lastUsedAt ? Date.parse(a.lastUsedAt) || 0 : 0;
    const bUsed = b?.lastUsedAt ? Date.parse(b.lastUsedAt) || 0 : 0;
    return bUsed - aUsed;
  });
}

/** @param {unknown} stdout */
export function parseAdbDeviceStates(stdout) {
  /** @type {any[]} */
  const online = [];
  /** @type {any[]} */
  const unauthorized = [];
  /** @type {any[]} */
  const offline = [];
  const lines = String(stdout ?? '').split(/\r?\n/).slice(1);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const id = parts[0];
    const state = parts[1];
    const model = parts.find(p => p.startsWith('model:'))?.slice(6)?.replaceAll('_', ' ') || id;
    const entry = { id, name: model, state, platform: 'android' };
    if (state === 'device') online.push(entry);
    else if (state === 'unauthorized') unauthorized.push(entry);
    else offline.push(entry);
  }
  return { online, unauthorized, offline };
}

/** @param {unknown} stdout */
export function parseAvdList(stdout) {
  return String(stdout ?? '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('INFO') && AVD_NAME_RE.test(l));
}

/** @param {unknown} stdout */
export function parseHdcTargets(stdout) {
  return String(stdout ?? '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && l !== '[Empty]' && DEVICE_ID_RE.test(l))
    .map(id => ({ id, name: id, platform: 'harmony' }));
}

/** @param {any} payload */
function computePlanHash(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/** @param {string} toolId @param {Record<string, any>} installers @param {string} [platform] */
export function buildToolInstallPlan(toolId, installers, platform = process.platform) {
  if (!ALLOWED_TOOL_IDS.has(toolId)) return null;
  if (toolId === 'ios_idb') {
    if (platform !== 'darwin') return null;
    if (installers.pipx) {
      return {
        toolId,
        title: '补装 iOS 控件树采集工具（idb）',
        what: '通过 pipx 安装 fb-idb',
        why: '用于抓取 iOS 模拟器画面上各按钮、输入框与文本的精确 pt 坐标树；未安装时仍可抓截图，但无法悬停拾取控件。',
        diskEstimate: '约 30 MB',
        steps: [['pipx', ['install', 'fb-idb']]],
      };
    }
    if (installers.pip) {
      return {
        toolId,
        title: '补装 iOS 控件树采集工具（idb）',
        what: '通过用户级 pip 安装 fb-idb',
        why: '用于抓取 iOS 模拟器画面上各按钮、输入框与文本的精确 pt 坐标树；未安装时仍可抓截图，但无法悬停拾取控件。',
        diskEstimate: '约 30 MB',
        steps: [['python3', ['-m', 'pip', 'install', '--user', 'fb-idb']]],
      };
    }
    return null;
  }
  if (toolId === 'android_platform_tools') {
    if (!installers.brew) return null;
    return {
      toolId,
      title: '补装 Android 调试工具（adb）',
      what: '通过 Homebrew 安装 android-platform-tools',
      why: '用于连接 Android 真机或模拟器、抓取高清截图与 dp 控件树。',
      diskEstimate: '约 60 MB',
      steps: [['brew', ['install', '--cask', 'android-platform-tools']]],
    };
  }
  if (toolId === 'cocoapods') {
    if (platform !== 'darwin') return null;
    if (installers.brew) {
      return {
        toolId,
        title: '补装 iOS 依赖管理工具（CocoaPods）',
        what: '通过 Homebrew 安装 cocoapods',
        why: '目标 iOS 工程包含 Podfile，需要 CocoaPods 还原原生依赖后才能在模拟器编译运行。',
        diskEstimate: '约 80 MB',
        steps: [['brew', ['install', 'cocoapods']]],
      };
    }
    if (installers.gem) {
      return {
        toolId,
        title: '补装 iOS 依赖管理工具（CocoaPods）',
        what: '通过用户级 gem 安装 cocoapods',
        why: '目标 iOS 工程包含 Podfile，需要 CocoaPods 还原原生依赖后才能在模拟器编译运行。',
        diskEstimate: '约 60 MB',
        steps: [['gem', ['install', '--user-install', 'cocoapods']]],
      };
    }
    return null;
  }
  return null;
}

/** @param {any} rawPlan */
export function finalizeConsentPlan(rawPlan) {
  const commands = rawPlan.steps.map(/** @param {[string, string[]]} pair */ ([cmd, args]) => [cmd, ...args].join(' '));
  const planHash = computePlanHash({ toolId: rawPlan.toolId, steps: rawPlan.steps });
  return {
    toolId: rawPlan.toolId,
    title: rawPlan.title,
    what: rawPlan.what,
    why: rawPlan.why,
    diskEstimate: rawPlan.diskEstimate,
    commands,
    planHash,
  };
}

/**
 * @param {string} id
 * @param {string} surface
 * @param {string} title
 * @param {string} why
 * @param {string[]} steps
 * @param {string} [resumeHint]
 */
export function makeGuide(id, surface, title, why, steps, resumeHint = '完成后告诉我“继续”，我将重新体检并继续上墙。') {
  return { id, surface, title, why, steps, resumeHint };
}

/** @param {string} key @param {Record<string, any>} checks @param {Set<string>} relevanceSet */
export function resolveSurfaceStatus(key, checks, relevanceSet) {
  const relevant = relevanceSet.size === 0 || relevanceSet.has(key);
  let status = 'ready';
  let summary = '已就绪，可直接采集上墙';
  if (checks.unsupportedOs) {
    status = 'unsupported_os';
    summary = '当前操作系统不支持本地编译/启动该端模拟器';
  } else if (checks.manualRequired) {
    status = 'manual_required';
    summary = checks.manualSummary;
  } else if (checks.needsConsent) {
    status = 'needs_consent';
    summary = checks.consentSummary;
  } else if (checks.autoFixable) {
    status = 'auto_fixable';
    summary = checks.autoSummary;
  } else if (checks.readySummary) {
    summary = checks.readySummary;
  }
  return {
    relevant,
    status,
    badge: STATUS_BADGES[status],
    summary,
    ...(checks.bootedDevices ? { bootedDevices: checks.bootedDevices } : {}),
    ...(checks.availableSimulators ? { availableSimulators: checks.availableSimulators } : {}),
  };
}

/** @param {string} cmd @param {string[]} args @param {Record<string, any>} [options] */
export function defaultExecFile(cmd, args, options = {}) {
  return execFileAsync(cmd, args, {
    timeout: PROBE_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    ...options,
    env: buildToolExecEnv(options.env ?? process.env),
  });
}

/** @param {any} execFileImpl @param {string} cmd @param {string[]} args @param {number} [timeout] */
export function runProbe(execFileImpl, cmd, args, timeout = PROBE_TIMEOUT_MS) {
  const fn = execFileImpl ?? defaultExecFile;
  return fn(cmd, args, { timeout, maxBuffer: 4 * 1024 * 1024 });
}

/** @param {unknown} deviceId */
export function assertSafeDeviceId(deviceId) {
  if (deviceId === undefined || deviceId === null || deviceId === '') return null;
  const text = String(deviceId).trim();
  if (!DEVICE_ID_RE.test(text)) {
    throw new Error(`设备标识格式非法：${text}`);
  }
  return text;
}

/** @param {unknown} bundleId */
export function assertSafeBundleId(bundleId) {
  if (bundleId === undefined || bundleId === null || bundleId === '') return null;
  const text = String(bundleId).trim();
  return BUNDLE_ID_RE.test(text) ? text : null;
}

/** @param {unknown} raw */
export function formatStderrTail(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  const lines = text.split(/\r?\n/).filter(Boolean);
  const sliced = lines.slice(-MAX_STDERR_TAIL_LINES).join('\n');
  return sliced.length > MAX_STDERR_TAIL_CHARS ? sliced.slice(-MAX_STDERR_TAIL_CHARS) : sliced;
}

/** @param {string} current @param {unknown} chunk */
export function appendStderrTail(current, chunk) {
  const combined = `${current}${String(chunk ?? '')}`;
  return combined.length > MAX_STDERR_TAIL_CHARS * 2
    ? combined.slice(-MAX_STDERR_TAIL_CHARS * 2)
    : combined;
}

/** @param {string} message @param {{ code?: string, status?: number, detail?: string }} [opts] */
export function makeLaunchError(message, { code = 'APP_LAUNCH_FAILED', status = 500, detail = '' } = {}) {
  return Object.assign(new Error(message), { code, status, ...(detail ? { detail } : {}) });
}

/** @param {any} err */
export function extractCmdErrorText(err) {
  return String(err?.stderr || err?.stdout || err?.message || '').trim();
}

/** @param {string} text */
export function isIosAppNotInstalledError(text) {
  return /no such (?:file|bundle|application)|unable to find application|not installed|FBSOpenApplicationServiceErrorDomain.*code\s*=?\s*4|The application could not be found|No matching application/i.test(text);
}

/** @param {unknown} stdout @param {unknown} stderr */
export function extractAdbAmStartError(stdout, stderr) {
  const combined = `${String(stdout ?? '')}\n${String(stderr ?? '')}`.trim();
  if (/(?:^|\n)\s*(?:Error(?:\s+type\s+\d+)?:|java\.lang\.[A-Za-z]*Exception|Activity class \{[^}]+\} does not exist|unable to resolve Intent)/i.test(combined)) {
    return combined;
  }
  return '';
}

/**
 * 检查目标 bundleId 是否已安装在指定 iOS 模拟器（关机态通过容器 metadata.plist 快查，开机态优先 get_app_container）。
 * @param {any} execFileImpl
 * @param {any} device
 * @param {unknown} bundleId
 */
export async function probeIosBundleInstalled(execFileImpl, device, bundleId) {
  const safeBundle = assertSafeBundleId(bundleId);
  if (!safeBundle || !device?.id) return false;

  if (device.state === 'Booted') {
    try {
      await runProbe(execFileImpl, 'xcrun', ['simctl', 'get_app_container', device.id, safeBundle, 'app']);
      return true;
    } catch { /* 继续检查容器目录 */ }
  }

  if (device.dataPath && !execFileImpl) {
    const appsDir = path.join(device.dataPath, 'Containers', 'Bundle', 'Application');
    const uuids = await ignoreExpectedError(readdir(appsDir), ['ENOENT', 'ENOTDIR', 'EACCES'], []);
    for (const uuid of uuids) {
      const containerDir = path.join(appsDir, uuid);
      const metaPlist = path.join(containerDir, '.com.apple.mobile_container_manager.metadata.plist');
      try {
        const { stdout } = await defaultExecFile('plutil', ['-extract', 'MCMMetadataIdentifier', 'raw', metaPlist], { timeout: 2000 });
        if (String(stdout ?? '').trim() === safeBundle) return true;
      } catch {
        const entries = await ignoreExpectedError(readdir(containerDir), ['ENOENT', 'ENOTDIR', 'EACCES'], []);
        const appBundle = entries.find(name => name.endsWith('.app'));
        if (!appBundle) continue;
        try {
          const { stdout } = await defaultExecFile('plutil', ['-extract', 'CFBundleIdentifier', 'raw', path.join(containerDir, appBundle, 'Info.plist')], { timeout: 2000 });
          if (String(stdout ?? '').trim() === safeBundle) return true;
        } catch { /* 跳过损坏容器 */ }
      }
    }
    return false;
  }

  try {
    await runProbe(execFileImpl, 'xcrun', ['simctl', 'get_app_container', device.id, safeBundle, 'app']);
    return true;
  } catch {
    return false;
  }
}

/**
 * 为目标 bundleId 挑选最优 iOS 模拟器（显式指定 > 已开机已安装 > 关机已安装 > 任意已开机 > 最近使用 iPhone）。
 * @param {Record<string, any>} [params]
 */
export async function selectIosSimulator({ booted = [], available = [], deviceId, bundleId, execFileImpl } = {}) {
  const safeId = assertSafeDeviceId(deviceId);
  if (safeId) {
    const bootedMatch = booted.find(/** @param {any} d */ d => d.id === safeId);
    if (bootedMatch) return { device: bootedMatch, alreadyBooted: true, matchedBundle: false };
    return { device: available.find(/** @param {any} d */ d => d.id === safeId) ?? null, alreadyBooted: false, matchedBundle: false };
  }
  const safeBundle = assertSafeBundleId(bundleId);
  const sortedBooted = sortIosCandidates(booted);
  const sortedAvailable = sortIosCandidates(available);
  if (safeBundle) {
    for (const dev of sortedBooted) {
      if (await probeIosBundleInstalled(execFileImpl, dev, safeBundle)) {
        return { device: dev, alreadyBooted: true, matchedBundle: true };
      }
    }
    for (const dev of sortedAvailable) {
      if (await probeIosBundleInstalled(execFileImpl, dev, safeBundle)) {
        return { device: dev, alreadyBooted: false, matchedBundle: true };
      }
    }
  }
  if (sortedBooted.length > 0) return { device: sortedBooted[0], alreadyBooted: true, matchedBundle: false };
  return { device: sortedAvailable[0] ?? null, alreadyBooted: false, matchedBundle: false };
}

/** @param {any} execFileImpl @param {string} deviceId */
export async function isAndroidBootCompleted(execFileImpl, deviceId) {
  try {
    const { stdout } = await runProbe(execFileImpl, 'adb', ['-s', deviceId, 'shell', 'getprop', 'sys.boot_completed']);
    return String(stdout ?? '').trim() === '1';
  } catch {
    return false;
  }
}

/** @param {Record<string, any>} params */
export async function waitForAndroidBoot({
  execFileImpl,
  preferredId,
  avdName,
  surface,
  maxWaitMs,
  pollIntervalMs,
  getSpawnFailure,
  getStderrTail,
}) {
  const deadline = Date.now() + maxWaitMs;
  let lastSeenState = 'not_detected';
  /** @param {string} status @param {string} text */
  const makeErr = (status, text) => {
    const stderrTail = formatStderrTail(getStderrTail?.());
    return {
      ok: false,
      status,
      surface,
      avdName,
      ...(stderrTail ? { stderrTail } : {}),
      message: `${text}${stderrTail ? `\n${stderrTail}` : ''}`.trim(),
    };
  };
  while (Date.now() <= deadline) {
    const f1 = getSpawnFailure?.();
    if (f1) return makeErr('error', `启动 Android 模拟器 ${avdName || preferredId || ''} 失败：${f1}`);
    if (pollIntervalMs > 0) await delay(pollIntervalMs);
    const f2 = getSpawnFailure?.();
    if (f2) return makeErr('error', `启动 Android 模拟器 ${avdName || preferredId || ''} 失败：${f2}`);
    try {
      const { stdout } = await runProbe(execFileImpl, 'adb', ['devices', '-l']);
      const latest = parseAdbDeviceStates(stdout);
      const candidates = preferredId
        ? latest.online.filter(d => d.id === preferredId)
        : [
          ...latest.online.filter(d => ANDROID_EMULATOR_RE.test(d.id)),
          ...latest.online.filter(d => !ANDROID_EMULATOR_RE.test(d.id)),
        ];
      if (candidates.length > 0) {
        lastSeenState = 'booting_os';
        for (const dev of candidates) {
          if (await isAndroidBootCompleted(execFileImpl, dev.id)) {
            return { ok: true, action: 'booted_android_emulator', surface, avdName, device: toPublicDeviceInfo(dev) };
          }
        }
      } else if (latest.offline.length > 0) lastSeenState = 'offline';
      else if (latest.unauthorized.length > 0) lastSeenState = 'unauthorized';
    } catch { /* 继续轮询 */ }
    if (pollIntervalMs <= 0) break;
  }
  const stateNote = lastSeenState === 'booting_os'
    ? '设备已连接 adb，但系统尚未完成开机（sys.boot_completed != 1）'
    : (lastSeenState === 'offline' ? '设备处于 offline 状态' : 'adb 未检测到启动后的模拟器');
  return makeErr('boot_timeout', `等待 Android 模拟器 ${avdName || preferredId || ''} 开机超时：${stateNote}`);
}

/**
 * 主动唤起 macOS Simulator.app 窗口（仅在用户明确点击「打开窗口」时调用）。
 * @param {{ execFileImpl?: any, platform?: string }} [opts]
 */
export async function openIosSimulatorWindow({ execFileImpl, platform = process.platform } = {}) {
  if (platform !== 'darwin') {
    return { ok: false, status: 'unsupported_os', message: '仅 macOS 支持唤起 Simulator 窗口' };
  }
  try {
    await runProbe(execFileImpl, 'open', ['-a', 'Simulator'], 10_000);
    return { ok: true, platform: 'ios', action: 'open-window' };
  } catch (err) {
    const e = /** @type {any} */ (err);
    return { ok: false, status: 'error', message: `无法打开 Simulator 窗口：${formatStderrTail(e?.stderr || e?.message) || '未知错误'}` };
  }
}

/**
 * 轻量只读探测本机原生模拟器与设备状态（零宿主绝对路径透出）。
 * @param {{ execFileImpl?: any, platform?: string }} [opts]
 */
export async function probeNativeSimulators({ execFileImpl, platform = process.platform } = {}) {
  const isDarwin = platform === 'darwin';
  let xcodePath = '';
  let iosSimctlOk = false;
  /** @type {{ booted: any[], available: any[] }} */
  let iosDevices = { booted: [], available: [] };
  let iosError = '';
  let adbAvailable = false;
  /** @type {{ online: any[], unauthorized: any[], offline: any[] }} */
  let androidStates = { online: [], unauthorized: [], offline: [] };
  /** @type {string[]} */
  let androidAvds = [];
  let hdcAvailable = false;
  /** @type {any[]} */
  let harmonyTargets = [];
  const tasks = [
    (async () => {
      try {
        const { stdout } = await runProbe(execFileImpl, 'adb', ['devices', '-l']);
        adbAvailable = true;
        androidStates = parseAdbDeviceStates(stdout);
      } catch { /* adb 不可用视为未安装 */ }
    })(),
    (async () => {
      try {
        const { stdout } = await runProbe(execFileImpl, 'emulator', ['-list-avds']);
        androidAvds = parseAvdList(stdout);
      } catch { /* emulator 不可用视为无 AVD */ }
    })(),
    (async () => {
      try {
        const { stdout } = await runProbe(execFileImpl, 'hdc', ['list', 'targets']);
        hdcAvailable = true;
        harmonyTargets = parseHdcTargets(stdout);
      } catch { /* hdc 不可用视为未安装 */ }
    })(),
  ];
  if (isDarwin) {
    tasks.push(
      (async () => {
        try {
          const { stdout } = await runProbe(execFileImpl, 'xcode-select', ['-p']);
          xcodePath = String(stdout ?? '').trim();
        } catch { /* xcode-select 不可用 */ }
      })(),
      runProbe(execFileImpl, 'xcrun', ['simctl', 'list', 'devices', 'available', '-j'])
        .then(/** @param {any} res */ ({ stdout }) => { iosSimctlOk = true; iosDevices = parseSimctlAvailable(stdout); })
        .catch(/** @param {any} err */ err => { iosError = formatStderrTail(err?.stderr || err?.message); }),
    );
  }
  await Promise.all(tasks);
  const hasFullXcode = isDarwin && Boolean(xcodePath) && !xcodePath.includes('CommandLineTools');
  const iosInstalled = isDarwin && (hasFullXcode || iosSimctlOk);
  const iosAvailableCount = iosDevices.booted.length + iosDevices.available.length;
  const iosState = !iosInstalled ? 'unavailable' : (iosDevices.booted.length > 0 ? 'booted' : (iosAvailableCount > 0 ? 'shutdown' : 'unavailable'));
  const androidInstalled = adbAvailable || androidAvds.length > 0;
  const androidAvailableCount = androidStates.online.length + androidAvds.length;
  const androidError = androidStates.unauthorized.length > 0 && androidStates.online.length === 0
    ? '检测到 Android 设备未授权 USB 调试，请在手机上点击允许'
    : '';
  const androidState = !androidInstalled ? 'unavailable' : (androidStates.online.length > 0 ? 'booted' : (androidAvds.length > 0 ? 'shutdown' : 'unavailable'));
  /** @param {any[]} list */
  const collectUniqueDevices = list => [...new Map(list.filter(d => d?.id).map(d => [d.id, toPublicDeviceInfo(d)])).values()].slice(0, 24);
  const iosAllDevices = collectUniqueDevices([...iosDevices.booted, ...sortIosCandidates(iosDevices.available)]);
  const androidAllDevices = collectUniqueDevices([...androidStates.online, ...androidAvds.map(name => ({ id: name, name, state: 'Shutdown', platform: 'android' }))]);
  /** @type {Record<string, any>} */
  const platforms = {
    ios: {
      installed: iosInstalled, state: iosState, phase: 'idle',
      devices: (iosDevices.booted.length > 0 ? iosDevices.booted : sortIosCandidates(iosDevices.available).slice(0, 3)).map(toPublicDeviceInfo),
      availableDevices: iosAllDevices, availableCount: iosAvailableCount,
      error: iosState === 'unavailable' && iosInstalled ? (iosError || '未找到可用 iOS 模拟器镜像') : '',
    },
    android: {
      installed: androidInstalled, state: androidState, phase: 'idle',
      devices: (androidStates.online.length > 0 ? androidStates.online : androidAvds.slice(0, 3).map(name => ({ id: name, name, state: 'Shutdown', platform: 'android' }))).map(toPublicDeviceInfo),
      availableDevices: androidAllDevices, availableCount: androidAvailableCount, error: androidError,
    },
  };
  if (hdcAvailable && harmonyTargets.length > 0) {
    const harmonyList = harmonyTargets.map(toPublicDeviceInfo);
    platforms.harmony = { installed: true, state: 'booted', phase: 'idle', devices: harmonyList, availableDevices: harmonyList, availableCount: harmonyTargets.length, error: '' };
  }
  return platforms;
}
