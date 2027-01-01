// @ts-check
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, readdir } from 'node:fs/promises';
import path from 'node:path';
import { disposeQuietly, formatErrorMessage, ignoreExpectedError, isExpectedErrorCode } from '@miyoo/schema/errors';
import { redactHeadersAndSecrets } from '../security-public/public-redaction.mjs';
import { buildToolExecEnv, probeSurfaceEnvironment } from './surface-capture.mjs';
import {
  ALLOWED_TOOL_IDS,
  ANDROID_EMULATOR_RE,
  appendStderrTail,
  assertSafeDeviceId,
  AVD_NAME_RE,
  buildToolInstallPlan,
  finalizeConsentPlan,
  formatStderrTail,
  isAndroidBootCompleted,
  makeGuide,
  openIosSimulatorWindow,
  parseAdbDeviceStates,
  parseAvdList,
  parseHdcTargets,
  parseSimctlAvailable,
  probeIosBundleInstalled,
  probeNativeSimulators,
  RED_LINE_POLICY,
  resolveSurfaceStatus,
  runProbe,
  selectIosSimulator,
  sortIosCandidates,
  toPublicDeviceInfo,
  waitForAndroidBoot,
} from './surface-doctor-plans.mjs';

export {
  openIosSimulatorWindow,
  probeIosBundleInstalled,
  probeNativeSimulators,
  RED_LINE_POLICY,
  selectIosSimulator,
};

const INSTALL_TIMEOUT_MS = 180_000;
const FS_OPTIONAL_CODES = ['ENOENT', 'ENOTDIR'];
const EXPECTED_PROBE_MSG_RE = /\b(?:ENOENT|not\s+(?:found|installed)|No such file|command not found|unable to find utility)\b/i;

/** @param {string} label @param {unknown} error */
function reportUnexpected(label, error) {
  if (isExpectedErrorCode(error, FS_OPTIONAL_CODES)) return;
  const msg = formatErrorMessage(error);
  if (typeof /** @type {any} */ (error)?.code === 'number' || EXPECTED_PROBE_MSG_RE.test(msg)) return;
  console.error(`[miyoo-surface-doctor] ${label}: ${redactHeadersAndSecrets(msg)}`);
}
/** @param {Promise<any>} promise @param {string} label */
function probeQuietly(promise, label) { return promise.catch(error => reportUnexpected(label, error)); }
/** @param {string} target */
async function pathReadable(target) {
  try {
    return await ignoreExpectedError(() => access(target).then(() => true), FS_OPTIONAL_CODES, false);
  } catch (error) {
    reportUnexpected('检查路径可读性失败', error);
    return false;
  }
}
/** @param {string | null | undefined} projectDir @param {string} fileName */
async function hasProjectFileShallow(projectDir, fileName) {
  if (!projectDir) return false;
  if (await pathReadable(path.join(projectDir, fileName))) return true;
  /** @type {import('node:fs').Dirent[]} */
  let entries = [];
  try {
    entries = await ignoreExpectedError(() => readdir(projectDir, { withFileTypes: true }), FS_OPTIONAL_CODES, []);
  } catch (error) {
    reportUnexpected('扫描项目目录失败', error);
    return false;
  }
  for (const item of entries) {
    if (!item.isDirectory() || item.isSymbolicLink() || item.name.startsWith('.') || item.name === 'node_modules') continue;
    if (await pathReadable(path.join(projectDir, item.name, fileName))) return true;
  }
  return false;
}
/** @param {any} execFileImpl */
async function detectInstallers(execFileImpl) {
  const result = { pipx: false, pip: false, brew: false, gem: false };
  await Promise.all([
    probeQuietly(runProbe(execFileImpl, 'pipx', ['--version']).then(() => { result.pipx = true; }), '探测 pipx 失败'),
    probeQuietly(runProbe(execFileImpl, 'python3', ['-m', 'pip', '--version']).then(() => { result.pip = true; }), '探测 pip 失败'),
    probeQuietly(runProbe(execFileImpl, 'brew', ['--version']).then(() => { result.brew = true; }), '探测 brew 失败'),
    probeQuietly(runProbe(execFileImpl, 'gem', ['--version']).then(() => { result.gem = true; }), '探测 gem 失败'),
  ]);
  return result;
}

/** 只读体检本机多端运行与采集环境。 @param {Record<string, any>} [opts] */
export async function diagnoseSurfaceEnvironment({
  projectDir = null,
  detectedSurfaces = [],
  miniappDir,
  execFileImpl,
  platform = process.platform,
} = {}) {
  const relevanceSet = new Set(Array.isArray(detectedSurfaces) ? detectedSurfaces : []);
  const isDarwin = platform === 'darwin';

  let hasPkgJson = false;
  let hasNodeModules = false;
  let hasPodfile = false;
  if (projectDir) {
    [hasPkgJson, hasNodeModules, hasPodfile] = await Promise.all([
      pathReadable(path.join(projectDir, 'package.json')),
      pathReadable(path.join(projectDir, 'node_modules')),
      hasProjectFileShallow(projectDir, 'Podfile'),
    ]);
  }

  let xcodePath = '';
  /** @type {{ booted: any[], available: any[] }} */
  let iosDevices = { booted: [], available: [] };
  let hasIdb = false;
  let hasPod = false;
  let adbAvailable = false;
  /** @type {{ online: any[], unauthorized: any[], offline: any[] }} */
  let androidStates = { online: [], unauthorized: [], offline: [] };
  /** @type {string[]} */
  let androidAvds = [];
  let hasJava = false;
  let hdcAvailable = false;
  /** @type {any[]} */
  let harmonyTargets = [];
  let hasHvigor = false;
  /** @type {any} */
  let miniappProbe = { detected: false };
  const wechatCliPath = '/Applications/wechatwebdevtools.app/Contents/MacOS/cli';
  const hasWechatCli = isDarwin && existsSync(wechatCliPath);

  const tasks = [
    probeQuietly(runProbe(execFileImpl, 'adb', ['devices', '-l'])
      .then(/** @param {any} r */ ({ stdout }) => { adbAvailable = true; androidStates = parseAdbDeviceStates(stdout); }), '探测 adb 设备失败'),
    probeQuietly(runProbe(execFileImpl, 'emulator', ['-list-avds'])
      .then(/** @param {any} r */ ({ stdout }) => { androidAvds = parseAvdList(stdout); }), '读取 AVD 列表失败'),
    probeQuietly(runProbe(execFileImpl, 'java', ['-version']).then(() => { hasJava = true; }), '探测 java 失败'),
    probeQuietly(runProbe(execFileImpl, 'hdc', ['list', 'targets'])
      .then(/** @param {any} r */ ({ stdout }) => { hdcAvailable = true; harmonyTargets = parseHdcTargets(stdout); }), '探测 hdc 目标失败'),
    probeQuietly(runProbe(execFileImpl, 'hvigorw', ['--version']).then(() => { hasHvigor = true; }), '探测 hvigorw 失败'),
    probeQuietly(probeSurfaceEnvironment({ projectDir: projectDir || undefined, miniappDir, execFileImpl })
      .then(res => { if (res?.miniapp) miniappProbe = res.miniapp; }), '探测小程序环境失败'),
  ];
  if (isDarwin) {
    tasks.push(
      probeQuietly(runProbe(execFileImpl, 'xcode-select', ['-p'])
        .then(/** @param {any} r */ ({ stdout }) => { xcodePath = String(stdout ?? '').trim(); }), '探测 Xcode 路径失败'),
      probeQuietly(runProbe(execFileImpl, 'xcrun', ['simctl', 'list', 'devices', 'available', '-j'])
        .then(/** @param {any} r */ ({ stdout }) => { iosDevices = parseSimctlAvailable(stdout); }), '探测 iOS 模拟器列表失败'),
      probeQuietly(runProbe(execFileImpl, 'idb', ['--help']).then(() => { hasIdb = true; }), '探测 idb 失败'),
      probeQuietly(runProbe(execFileImpl, 'pod', ['--version']).then(() => { hasPod = true; }), '探测 CocoaPods 失败'),
    );
  }
  const [installers] = await Promise.all([detectInstallers(execFileImpl), ...tasks]);
  /** @type {any[]} */
  const autoActions = [];
  /** @type {any[]} */
  const consentActions = [];
  /** @type {any[]} */
  const manualGuides = [];

  // 1) Web
  const webMissingDeps = hasPkgJson && !hasNodeModules;
  const webStatus = resolveSurfaceStatus('web', {
    manualRequired: false,
    needsConsent: webMissingDeps,
    consentSummary: '检测到 Web 工程尚未安装依赖（node_modules），需先征得同意后安装并启动开发服',
    readySummary: '本地浏览器与代理链路就绪',
  }, relevanceSet);
  if (webMissingDeps) {
    manualGuides.push(makeGuide(
      'web-deps-consent',
      'web',
      'Web 项目缺少依赖目录',
      '为避免静默改动业务依赖环境，请先确认是否允许安装依赖并启动本地开发服务。',
      ['告知 AI 使用哪个包管理器（npm / pnpm / yarn）安装依赖', '或手动在项目根目录完成安装并启动开发服后告知端口'],
    ));
  }

  // 2) MiniApp
  const miniappLiveReady = hasWechatCli || Boolean(miniappProbe.detected && hasNodeModules);
  const miniappStatus = resolveSurfaceStatus('miniapp', {
    manualRequired: Boolean(miniappProbe.detected && !hasWechatCli && !hasNodeModules),
    manualSummary: '已识别小程序工程，但本机未检测到微信开发者工具 CLI，也未就绪本地预览服务',
    readySummary: miniappProbe.detected
      ? (hasWechatCli ? '已识别小程序工程并检测到微信开发者工具 CLI' : '已识别小程序工程，可直接接入本地预览服或做 WXML 地标与胶囊体检')
      : (hasWechatCli ? '已检测到微信开发者工具 CLI' : '可通过本地预览服或 WXML 配置接入小程序画板'),
    bootedDevices: miniappLiveReady ? [{ id: 'miniapp-local', name: '小程序本地预览' }] : [],
  }, relevanceSet);
  if (relevanceSet.has('miniapp') || (miniappProbe.detected && !hasWechatCli)) {
    manualGuides.push(makeGuide(
      'miniapp-devtools-setup',
      'miniapp',
      '小程序开发者工具服务端口与登录授权',
      '微信开发者工具需要用户亲自扫码登录并开启本地服务端口，插件绝不会代为登录或绕过校验。',
      [
        '打开微信开发者工具并用你的账号扫码登录',
        '进入「设置 → 安全设置」，开启「服务端口」开关',
        '若仅需看界面与胶囊禁区，也可直接启动小程序本地网页预览服后告知地址',
      ],
    ));
  }

  // 3) iOS
  const hasFullXcode = isDarwin && Boolean(xcodePath) && !xcodePath.includes('CommandLineTools');
  const iosHasRuntime = iosDevices.booted.length > 0 || iosDevices.available.length > 0;
  let iosChecks;
  if (!isDarwin) {
    iosChecks = { unsupportedOs: true };
  } else if (!hasFullXcode) {
    iosChecks = {
      manualRequired: true,
      manualSummary: xcodePath.includes('CommandLineTools')
        ? '当前仅安装了命令行工具，缺少完整 Xcode 与 iOS 模拟器'
        : '未检测到 Xcode 开发环境',
    };
    manualGuides.push(makeGuide(
      'ios-xcode-required',
      'ios',
      '安装 Xcode 并完成首次授权',
      'iOS 模拟器由苹果官方 Xcode 提供，需要管理员密码与协议确认，插件无法静默代装。',
      [
        '在 App Store 安装 Xcode，或打开已安装的 Xcode 完成首次组件初始化',
        '在终端按提示输入管理员密码确认许可协议（xcodebuild -license accept）',
        '进入「Xcode → Settings → Components」下载至少一个 iOS 模拟器系统镜像',
      ],
    ));
  } else if (!iosHasRuntime) {
    iosChecks = {
      manualRequired: true,
      manualSummary: 'Xcode 已就绪，但本机还没有可用的 iOS 模拟器系统镜像',
    };
    manualGuides.push(makeGuide(
      'ios-runtime-missing',
      'ios',
      '下载 iOS 模拟器系统镜像',
      '需要从苹果官方通道下载较大体积的系统镜像，必须由你在 Xcode 中触发。',
      [
        '打开 Xcode → Settings → Components（或 Platforms）',
        '选择一个 iOS 版本点击下载并等待安装完成',
      ],
    ));
  } else {
    const idbPlan = !hasIdb ? buildToolInstallPlan('ios_idb', installers, platform) : null;
    const podPlan = hasPodfile && !hasPod ? buildToolInstallPlan('cocoapods', installers, platform) : null;
    if (idbPlan) consentActions.push(finalizeConsentPlan(idbPlan));
    if (podPlan) consentActions.push(finalizeConsentPlan(podPlan));
    if (iosDevices.booted.length === 0) {
      autoActions.push({
        action: 'auto_prepare',
        surface: 'ios',
        deviceId: iosDevices.available[0].id,
        title: `自动拉起已安装的 iOS 模拟器（${iosDevices.available[0].name}）`,
        risk: 'zero',
      });
    } else {
      autoActions.push({
        action: 'cleanup_resources',
        surface: 'ios',
        title: '采集完成后自动关闭 iOS 模拟器释放内存',
        risk: 'zero',
      });
    }
    iosChecks = {
      autoFixable: iosDevices.booted.length === 0,
      autoSummary: `已检测到可用模拟器 ${iosDevices.available[0].name}，采集时可自动拉起${hasIdb ? '' : '（未装 idb，可补装控件树工具或先抓截图）'}`,
      needsConsent: iosDevices.booted.length > 0 && Boolean(idbPlan || podPlan),
      consentSummary: idbPlan
        ? '模拟器已运行，建议经确认后补装 idb 以启用控件树精确拾取（也可直接抓截图）'
        : '工程含 Podfile 且未检测到 CocoaPods，建议经确认后补装',
      readySummary: `模拟器 ${iosDevices.booted[0]?.name || ''} 已运行且 idb 控件树工具就绪`.trim(),
      bootedDevices: iosDevices.booted.map(toPublicDeviceInfo),
      availableSimulators: sortIosCandidates(iosDevices.available).slice(0, 8).map(toPublicDeviceInfo),
    };
  }
  const iosStatus = resolveSurfaceStatus('ios', iosChecks, relevanceSet);

  // 4) Android
  let androidChecks;
  if (!adbAvailable) {
    const adbPlan = buildToolInstallPlan('android_platform_tools', installers, platform);
    if (adbPlan) consentActions.push(finalizeConsentPlan(adbPlan));
    androidChecks = {
      needsConsent: Boolean(adbPlan),
      consentSummary: '未检测到 adb 调试工具，可经你确认后一键补装',
      manualRequired: !adbPlan,
      manualSummary: '未检测到 adb 调试工具，且本机缺少可自动补装的包管理器（如 Homebrew）',
    };
    if (!adbPlan) {
      manualGuides.push(makeGuide(
        'android-sdk-missing',
        'android',
        '安装 Android Studio 或 Platform Tools（adb）',
        '需要安装官方 Android 调试工具链后才能连接真机或模拟器采集。',
        [
          '安装 Android Studio（推荐，自带 adb 与模拟器管理器），或下载官方 Platform Tools',
          '确保 adb 所在目录已加入环境变量，或在 SDK Manager 下载一个模拟器镜像',
        ],
      ));
    }
  } else if (androidStates.online.length > 0) {
    if (androidStates.online.some(d => ANDROID_EMULATOR_RE.test(d.id))) {
      autoActions.push({
        action: 'cleanup_resources',
        surface: 'android',
        title: '采集完成后自动关闭 Android 模拟器释放内存（不触碰真机）',
        risk: 'zero',
      });
    }
    androidChecks = {
      readySummary: `已连接 ${androidStates.online.length} 台 Android 设备/模拟器（${androidStates.online[0].name}）`,
      bootedDevices: androidStates.online,
      availableSimulators: androidAvds.slice(0, 8).map(name => ({ id: name, name, state: 'Shutdown', platform: 'android' })),
    };
  } else if (androidStates.unauthorized.length > 0) {
    androidChecks = {
      manualRequired: true,
      manualSummary: `检测到 ${androidStates.unauthorized.length} 台手机尚未授权 USB 调试`,
    };
    manualGuides.push(makeGuide(
      'android-usb-trust',
      'android',
      '在 Android 手机屏幕上确认 USB 调试授权',
      '手机端弹窗授权属于设备隐私安全控制，必须由你亲自点击允许。',
      [
        '解锁已连接的 Android 手机屏幕',
        '在「允许 USB 调试吗？」弹窗中勾选信任并点击「允许」',
      ],
    ));
  } else if (androidAvds.length > 0) {
    autoActions.push({
      action: 'auto_prepare',
      surface: 'android',
      deviceId: androidAvds[0],
      title: `自动拉起已安装的 Android 模拟器（${androidAvds[0]}）`,
      risk: 'zero',
    });
    androidChecks = {
      autoFixable: true,
      autoSummary: `已检测到本地模拟器镜像 ${androidAvds[0]}，采集时可自动拉起${hasJava ? '' : '（若需本地编译请另行确认 JDK 环境）'}`,
      availableSimulators: androidAvds.slice(0, 8).map(name => ({ id: name, name, state: 'Shutdown', platform: 'android' })),
    };
  } else {
    androidChecks = {
      manualRequired: true,
      manualSummary: 'adb 已就绪，但未连接 Android 真机且未创建本地模拟器镜像',
    };
    manualGuides.push(makeGuide(
      'android-no-device',
      'android',
      '连接 Android 真机或创建一台模拟器',
      '插件不会擅自下载数 GB 的 Android 系统镜像。',
      [
        '方案 A：插上 Android 真机，打开「开发者选项 → USB 调试」并在手机上点「允许」',
        '方案 B：在 Android Studio 的 Device Manager 中新建一台模拟器后，插件即可自动拉起',
      ],
    ));
  }
  const androidStatus = resolveSurfaceStatus('android', androidChecks, relevanceSet);

  // 5) HarmonyOS
  let harmonyChecks;
  if (!hdcAvailable) {
    harmonyChecks = {
      manualRequired: true,
      manualSummary: '未检测到鸿蒙 hdc 调试工具（通常随 DevEco Studio 提供）',
    };
    manualGuides.push(makeGuide(
      'harmony-deveco-missing',
      'harmony',
      '安装 DevEco Studio 或鸿蒙 hdc 工具',
      '鸿蒙调试工具与模拟器需要通过官方 DevEco Studio 安装并同意许可协议。',
      [
        '前往华为开发者联盟下载安装 DevEco Studio（含 hdc 与本地模拟器）',
        '或将已有 OpenHarmony SDK 的 toolchains 目录加入环境变量',
        '也可先在真机截图后直接导入画板作为无侵入替代方案',
      ],
    ));
  } else if (harmonyTargets.length > 0) {
    harmonyChecks = {
      readySummary: `已连接 ${harmonyTargets.length} 台鸿蒙设备/模拟器`,
      bootedDevices: harmonyTargets,
    };
  } else {
    harmonyChecks = {
      manualRequired: true,
      manualSummary: hasHvigor
        ? '鸿蒙工具链已就绪，但当前未连接鸿蒙真机或启动模拟器'
        : '已检测到 hdc，但未连接鸿蒙真机或模拟器',
    };
    manualGuides.push(makeGuide(
      'harmony-device-missing',
      'harmony',
      '连接鸿蒙真机或启动 DevEco 模拟器',
      '需要设备侧开启开发者模式并信任电脑，或先在 DevEco Studio 启动模拟器。',
      [
        '在鸿蒙真机「设置 → 系统 → 开发者选项」开启 USB 调试并允许信任此电脑',
        '或在 DevEco Studio → Device Manager 中启动本地模拟器',
      ],
    ));
  }
  const harmonyStatus = resolveSurfaceStatus('harmony', harmonyChecks, relevanceSet);

  if (relevanceSet.has('ios') || relevanceSet.has('android') || relevanceSet.has('harmony')) {
    manualGuides.push(makeGuide(
      'permissions-and-credentials',
      'all',
      '系统权限、内网 VPN 与私有凭证提醒',
      '涉及密码、私有仓库凭据、SDK 授权文件或系统隐私授权时，插件绝不会代为伪造或写入代码仓。',
      [
        '如遇私有依赖或内部库拉取失败，请确认本机已连接所需网络/VPN 且已在本地完成认证',
        '如有第三方 SDK 授权文件，仅放入被 .gitignore 忽略的本地路径，切勿提交到仓库',
        '若系统弹出「录屏 / 辅助功能 / 文件访问」权限提示，请亲自在系统设置中勾选允许',
      ],
    ));
  }

  return {
    ok: true,
    platform,
    detectedSurfaces: [...relevanceSet],
    surfaces: {
      web: webStatus,
      miniapp: miniappStatus,
      ios: iosStatus,
      android: androidStatus,
      harmony: harmonyStatus,
    },
    autoActions,
    consentActions,
    manualGuides,
    projectConsentProtocol: {
      rule: '若需为模拟器运行/未登录直达页面微调业务项目文件，必须先用 miyoo_ask_user 向用户列出「改哪些文件、改几行、是否影响正式逻辑、抓完是否还原」，仅在用户明确同意后才可改动；若用户拒绝，退回请用户在设备手动点到目标页，仅做无侵入抓图上墙。',
      requiresExplicitConsent: true,
    },
    resourcePolicy: {
      serialSingleSurface: true,
      note: '一次只拉起并采集一端，完成后立刻调用 cleanup_resources 关闭模拟器与编译后台以释放内存和 CPU。',
    },
    redLines: RED_LINE_POLICY,
  };
}

/** 零风险自动拉起 iOS 模拟器或 Android AVD。 @param {Record<string, any>} [opts] */
export async function autoPrepareSurface({
  surface,
  deviceId,
  bundleId,
  onPhase,
  execFileImpl,
  spawnImpl = spawn,
  pollIntervalMs = 1500,
  maxWaitMs = 90_000,
  platform = process.platform,
} = {}) {
  const safeId = assertSafeDeviceId(deviceId);
  if (surface === 'ios') {
    if (platform !== 'darwin') {
      return {
        ok: false,
        status: 'unsupported_os',
        surface,
        message: '当前操作系统不支持启动 iOS 模拟器，请改在 macOS 或直接导入截图。',
        manualGuides: [],
      };
    }
    const { stdout } = await runProbe(execFileImpl, 'xcrun', ['simctl', 'list', 'devices', 'available', '-j']);
    const { booted, available } = parseSimctlAvailable(stdout);
    const { device: chosen, alreadyBooted } = await selectIosSimulator({
      booted,
      available,
      deviceId: safeId,
      bundleId,
      execFileImpl,
    });
    if (chosen && alreadyBooted) {
      return { ok: true, action: 'already_booted', surface, device: toPublicDeviceInfo(chosen) };
    }
    if (!chosen) {
      return {
        ok: false,
        status: 'manual_required',
        surface,
        message: '未找到可用的 iOS 模拟器，请先在 Xcode 下载模拟器系统镜像。',
        manualGuides: [makeGuide(
          'ios-runtime-missing',
          'ios',
          '下载 iOS 模拟器系统镜像',
          '插件不会擅自下载大体积系统镜像。',
          ['打开 Xcode → Settings → Components', '下载至少一个 iOS 模拟器系统镜像后重试'],
        )],
      };
    }
    onPhase?.({
      phase: 'booting_simulator',
      deviceId: chosen.id,
      deviceName: chosen.name,
      message: `正在启动 ${chosen.name}…`,
    });
    try {
      await runProbe(execFileImpl, 'xcrun', ['simctl', 'boot', chosen.id], 20_000);
    } catch (err) {
      const detail = formatStderrTail(/** @type {any} */ (err)?.stderr || /** @type {any} */ (err)?.message);
      if (!/Unable to boot device in current state:\s*Booted/i.test(detail)) {
        return {
          ok: false,
          status: 'error',
          surface,
          message: `启动 iOS 模拟器 ${chosen.name} 失败：${detail || '未知错误'}`,
          manualGuides: [],
        };
      }
    }
    try {
      await runProbe(execFileImpl, 'xcrun', ['simctl', 'bootstatus', chosen.id, '-b'], maxWaitMs);
    } catch (err) {
      const detail = formatStderrTail(/** @type {any} */ (err)?.stderr || /** @type {any} */ (err)?.message);
      return {
        ok: false,
        status: 'boot_timeout',
        surface,
        message: `等待 iOS 模拟器 ${chosen.name} 开机就绪失败：${detail || 'bootstatus 超时'}`,
        manualGuides: [],
      };
    }
    return {
      ok: true,
      action: 'booted_ios_simulator',
      surface,
      device: toPublicDeviceInfo({ ...chosen, state: 'Booted' }),
    };
  }

  if (surface === 'android') {
    /** @type {{ online: any[], unauthorized: any[], offline: any[] }} */
    let adbStates = { online: [], unauthorized: [], offline: [] };
    try {
      const { stdout } = await runProbe(execFileImpl, 'adb', ['devices', '-l']);
      adbStates = parseAdbDeviceStates(stdout);
    } catch (error) {
      reportUnexpected('探测 adb 设备失败', error);
      return {
        ok: false,
        status: 'needs_consent',
        surface,
        message: '未检测到 adb 调试工具，请先调用 miyoo_doctor({ action: "diagnose" }) 获取补装计划并征得用户同意。',
        manualGuides: [],
      };
    }
    const online = safeId ? adbStates.online.find(d => d.id === safeId) : adbStates.online[0];
    if (online) {
      if (!ANDROID_EMULATOR_RE.test(online.id) || await isAndroidBootCompleted(execFileImpl, online.id)) {
        return { ok: true, action: 'already_online', surface, device: toPublicDeviceInfo(online) };
      }
      onPhase?.({
        phase: 'booting_simulator',
        deviceId: online.id,
        deviceName: online.name,
        message: `正在等待 ${online.name} 完成开机…`,
      });
      return waitForAndroidBoot({
        execFileImpl,
        preferredId: online.id,
        avdName: online.name,
        surface,
        maxWaitMs,
        pollIntervalMs,
      });
    }
    if (adbStates.unauthorized.length > 0) {
      return {
        ok: false,
        status: 'manual_required',
        surface,
        message: '检测到 Android 手机未授权 USB 调试，请用户在手机屏幕上点「允许」后再继续（严禁尝试绕过授权）。',
        manualGuides: [makeGuide(
          'android-usb-trust',
          'android',
          '确认 Android 手机 USB 调试授权',
          '必须在手机屏幕上由你亲自点击允许。',
          ['解锁手机屏幕', '在「允许 USB 调试吗？」弹窗中点击「允许」'],
        )],
      };
    }
    /** @type {string[]} */
    let avds = [];
    try {
      const { stdout } = await runProbe(execFileImpl, 'emulator', ['-list-avds']);
      avds = parseAvdList(stdout);
    } catch (error) {
      reportUnexpected('读取 AVD 列表失败', error);
    }
    const avdName = safeId && avds.includes(safeId) ? safeId : avds[0];
    if (!avdName || !AVD_NAME_RE.test(avdName)) {
      return {
        ok: false,
        status: 'manual_required',
        surface,
        message: '未检测到在线 Android 设备或可用的本地 AVD 镜像，请连接真机或在 Android Studio 创建模拟器。',
        manualGuides: [makeGuide(
          'android-no-device',
          'android',
          '连接 Android 真机或创建模拟器',
          '插件不会擅自下载数 GB 系统镜像。',
          ['插上已开启 USB 调试的 Android 真机', '或在 Android Studio Device Manager 中创建一台模拟器'],
        )],
      };
    }
    onPhase?.({
      phase: 'booting_simulator',
      deviceId: avdName,
      deviceName: avdName,
      message: `正在启动 ${avdName}…`,
    });

    let stderrBuf = '';
    let spawnFailure = '';
    /** @type {any} */
    let child = null;
    try {
      child = spawnImpl('emulator', ['-avd', avdName, '-no-snapshot-save'], {
        detached: true,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: buildToolExecEnv(process.env),
      });
    } catch (err) {
      return {
        ok: false,
        status: 'error',
        surface,
        avdName,
        message: `无法启动 Android 模拟器 ${avdName}：${formatStderrTail(/** @type {any} */ (err)?.message) || 'spawn 失败'}`,
      };
    }
    /** @param {unknown} chunk */
    const onStderrData = chunk => { stderrBuf = appendStderrTail(stderrBuf, chunk); };
    child?.stderr?.on?.('data', onStderrData);
    child?.once?.('error', /** @param {any} err */ err => {
      spawnFailure = err?.message || 'emulator 进程启动失败';
    });
    child?.once?.('exit', /** @param {any} code @param {any} signal */ (code, signal) => {
      if (!spawnFailure) {
        spawnFailure = `emulator 进程提前退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）`;
      }
    });
    child?.unref?.();

    try {
      return await waitForAndroidBoot({
        execFileImpl,
        avdName,
        surface,
        maxWaitMs,
        pollIntervalMs,
        getSpawnFailure: () => spawnFailure,
        getStderrTail: () => stderrBuf,
      });
    } finally {
      child?.stderr?.off?.('data', onStderrData);
      child?.stderr?.resume?.();
      child?.stderr?.unref?.();
    }
  }

  throw new Error(`auto_prepare 仅支持 ios 或 android，收到：${String(surface)}`);
}

/** 白名单本机工具补装。 @param {Record<string, any>} [opts] */
export async function installHostToolWithConsent({
  toolId,
  confirm = false,
  planHash = '',
  execFileImpl,
  platform = process.platform,
} = {}) {
  if (!ALLOWED_TOOL_IDS.has(toolId)) {
    throw new Error(`不支持自动补装的工具标识：${String(toolId)}`);
  }
  const installers = await detectInstallers(execFileImpl);
  const rawPlan = buildToolInstallPlan(toolId, installers, platform);
  if (!rawPlan) {
    return {
      ok: false,
      executed: false,
      status: 'manual_required',
      toolId,
      message: `当前系统或本机缺少可自动补装 ${toolId} 的包管理器，请改为手动安装。`,
    };
  }
  const finalized = finalizeConsentPlan(rawPlan);
  if (confirm !== true || typeof planHash !== 'string' || planHash !== finalized.planHash) {
    return {
      ok: true,
      executed: false,
      status: 'consent_required',
      toolId,
      planHash: finalized.planHash,
      consentRequest: finalized,
      message: '未收到用户确认或 planHash 不匹配，已拦截执行。请先向用户说明以下安装内容，获同意后传入 confirm: true 与匹配的 planHash 重调。',
    };
  }

  const stepsRun = [];
  for (const [cmd, args] of rawPlan.steps) {
    await runProbe(execFileImpl, /** @type {string} */ (cmd), /** @type {string[]} */ (args), INSTALL_TIMEOUT_MS);
    stepsRun.push([cmd, ...args].join(' '));
  }
  return {
    ok: true,
    executed: true,
    status: 'installed',
    toolId,
    stepsRun,
  };
}

/** 采集完成后关闭已拉起的模拟器。 @param {Record<string, any>} [opts] */
export async function cleanupSurfaceResources({
  surface = 'all',
  deviceId,
  execFileImpl,
} = {}) {
  const safeId = assertSafeDeviceId(deviceId);
  const stopped = [];
  const skippedPhysical = [];

  if (surface === 'all' || surface === 'ios') {
    try {
      const { stdout } = await runProbe(execFileImpl, 'xcrun', ['simctl', 'list', 'devices', 'booted', '-j']);
      const { booted } = parseSimctlAvailable(stdout);
      const targets = safeId ? booted.filter(d => d.id === safeId) : booted;
      for (const dev of targets) {
        await disposeQuietly(() => runProbe(execFileImpl, 'xcrun', ['simctl', 'shutdown', dev.id], 15_000), err => reportUnexpected('关闭 iOS 模拟器失败', err));
        stopped.push({ platform: 'ios', id: dev.id, name: dev.name });
      }
    } catch (error) {
      reportUnexpected('查询已启动 iOS 模拟器失败', error);
    }
  }

  if (surface === 'all' || surface === 'android') {
    try {
      const { stdout } = await runProbe(execFileImpl, 'adb', ['devices', '-l']);
      const { online } = parseAdbDeviceStates(stdout);
      const candidates = safeId ? online.filter(d => d.id === safeId) : online;
      for (const dev of candidates) {
        if (!ANDROID_EMULATOR_RE.test(dev.id)) {
          skippedPhysical.push({ platform: 'android', id: dev.id, reason: '物理真机不会被自动关闭' });
          continue;
        }
        await disposeQuietly(() => runProbe(execFileImpl, 'adb', ['-s', dev.id, 'emu', 'kill'], 10_000), err => reportUnexpected('关闭 Android 模拟器失败', err));
        stopped.push({ platform: 'android', id: dev.id, name: dev.name });
      }
    } catch (error) {
      reportUnexpected('查询在线 Android 设备失败', error);
    }
  }

  return {
    ok: true,
    surface,
    stopped,
    ...(skippedPhysical.length ? { skippedPhysical } : {}),
  };
}
