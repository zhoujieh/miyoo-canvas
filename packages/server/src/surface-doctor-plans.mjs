import { createHash } from 'node:crypto';

export const ALLOWED_TOOL_IDS = new Set(['ios_idb', 'android_platform_tools', 'cocoapods']);
export const AVD_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;
export const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const ANDROID_EMULATOR_RE = /^emulator-\d+$/;

export const RED_LINE_POLICY = Object.freeze({
  neverModifyBusinessCodeSilently: true,
  neverFabricateCredentialsOrBypassAuth: true,
  neverWriteProjectOutsideCanvasDir: true,
  singleSurfaceSerialExecution: true,
  requireExplicitUserConsentForToolsAndProjectEdits: true,
  rules: Object.freeze([
    '绝不静默修改业务项目代码或工程配置；任何调试/模拟适配须先列清改动文件、行数、影响与还原方式并取得用户明确同意。',
    '绝不伪造登录态、账号、令牌、签名或私有授权文件，也绝不删除鉴权逻辑绕过登录。',
    '画布数据与截图仅写入项目 canvas/ 目录；临时公共镜像配置仅允许放系统临时目录并在完成后立即清理。',
    '多端一次只激活一台共享模拟器，交互中点击哪块画板就接管哪块，空闲后自动休眠释放内存与 CPU。',
    '本机工具补装必须先返回计划摘要与 planHash 经用户确认，再以 confirm: true + 匹配 planHash 放行；严禁执行未登记的任意命令。',
  ]),
});

export const STATUS_BADGES = Object.freeze({
  ready: '已就绪',
  auto_fixable: '可自动拉起',
  needs_consent: '需确认补装',
  manual_required: '需人工协助',
  unsupported_os: '系统不支持',
});

export function parseSimctlAvailable(stdout) {
  try {
    const parsed = JSON.parse(String(stdout ?? '{}'));
    const booted = [];
    const available = [];
    for (const [runtime, list] of Object.entries(parsed?.devices ?? {})) {
      if (!Array.isArray(list)) continue;
      for (const dev of list) {
        if (!dev?.udid || dev.isAvailable === false) continue;
        const item = { id: dev.udid, name: dev.name || dev.udid, runtime, state: dev.state || 'Shutdown', platform: 'ios' };
        if (dev.state === 'Booted') booted.push(item);
        else available.push(item);
      }
    }
    return { booted, available };
  } catch {
    return { booted: [], available: [] };
  }
}

export function parseAdbDeviceStates(stdout) {
  const online = [];
  const unauthorized = [];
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

export function parseAvdList(stdout) {
  return String(stdout ?? '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('INFO') && AVD_NAME_RE.test(l));
}

export function parseHdcTargets(stdout) {
  return String(stdout ?? '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && l !== '[Empty]' && DEVICE_ID_RE.test(l))
    .map(id => ({ id, name: id, platform: 'harmony' }));
}

function computePlanHash(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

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

export function finalizeConsentPlan(rawPlan) {
  const commands = rawPlan.steps.map(([cmd, args]) => [cmd, ...args].join(' '));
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

export function makeGuide(id, surface, title, why, steps, resumeHint = '完成后告诉我“继续”，我将重新体检并继续上墙。') {
  return { id, surface, title, why, steps, resumeHint };
}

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
