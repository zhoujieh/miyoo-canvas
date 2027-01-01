// @ts-check
import { mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { disposeQuietly, ignoreExpectedError } from '@miyoo/schema/errors';
import {
  ANDROID_ACTIVITY_RE,
  ASCII_PRINTABLE_RE,
  BUNDLE_OR_APP_ID_RE,
  DEVICE_ID_RE,
  HARMONY_ABILITY_RE,
  INPUT_TIMEOUT_MS,
  IOS_FRESH_BOOT_LAUNCH_BACKOFF_MS,
  IOS_FRESH_BOOT_LAUNCH_RETRIES,
  IOS_LAUNCH_BACKOFF_MS,
  IOS_LAUNCH_RETRIES,
  IOS_POST_LAUNCH_SETTLE_MS,
  LAUNCH_TIMEOUT_MS,
  SCHEME_RE,
  TREE_TIMEOUT_MS,
  clamp01,
  delay,
  makeDeviceError,
  pipeStdin,
  quoteForRemoteShell,
  runCmd,
  sanitizeLaunchArgs,
} from './native-live-helpers.mjs';
import {
  parseAndroidUiAutomatorXml,
  parseHarmonyArkUiLayoutJson,
  parseIosAccessibilityTree,
} from './surface-capture.mjs';
import { selectIosSimulator } from './surface-doctor.mjs';
import {
  extractAdbAmStartError,
  extractCmdErrorText,
  isIosAppNotInstalledError,
  makeLaunchError,
  parseHdcTargets,
  parseSimctlAvailable,
} from './surface-doctor-plans.mjs';

const selectIosSimulatorDynamic = /** @type {(args: Record<string, any>) => Promise<any>} */ (selectIosSimulator);
const parseAndroidXmlDynamic = /** @type {(xml: string, opts?: Record<string, any>) => any} */ (parseAndroidUiAutomatorXml);
const parseHarmonyJsonDynamic = /** @type {(raw: string, opts?: Record<string, any>) => any} */ (parseHarmonyArkUiLayoutJson);
const parseIosTreeDynamic = /** @type {(raw: string, opts?: Record<string, any>) => any} */ (parseIosAccessibilityTree);
const makeLaunchErrorDynamic = /** @type {(msg: string, opts?: Record<string, any>) => Error} */ (makeLaunchError);

/**
 * 构建画板目标签名（用于判断热重连或是否需要重新启动目标页）。
 * @param {any} board
 * @param {string} boardId
 * @param {any} [dynamicTarget]
 */
export function buildTargetSignature(board, boardId, dynamicTarget = null) {
  const bundleOrApp = typeof board?.source?.bundleId === 'string' && board.source.bundleId.trim()
    ? board.source.bundleId.trim()
    : (typeof board?.source?.appId === 'string' ? board.source.appId.trim() : '');
  const launchArgs = sanitizeLaunchArgs(board?.source?.liveAttach?.launchArgs);
  const scheme = dynamicTarget?.scheme ?? (board?.source?.scheme || '');
  const route = dynamicTarget?.route ?? (board?.source?.route || '');
  const params = dynamicTarget?.params ? Object.entries(dynamicTarget.params).sort(([a], [b]) => a.localeCompare(b)) : [];
  return {
    bundleOrApp,
    targetSignature: JSON.stringify([boardId, bundleOrApp, scheme, route, launchArgs, params]),
  };
}

const KEY_CODE_MAP = /** @type {Record<string, Record<string, string>>} */ ({
  ios: { Enter: '40', Backspace: '42' },
  android: { Enter: '66', Backspace: '67', Back: '4' },
  harmony: { Enter: '2054', Backspace: '2055', Back: '2' },
});

/**
 * 构建跨平台（iOS / Android / Harmony）原生设备驱动：上线探测、启动导航、抓帧、输入注入与控件树读取。
 * @param {{
 *   execFileImpl: any,
 *   spawnImpl: any,
 *   iosCompanion: any,
 *   setPlatformState: (platform: string, patch: Record<string, any>) => any,
 *   getInflightBoot: (platform: string) => Promise<any> | undefined,
 *   runSharedBoot: (platform: string, opts?: Record<string, any>) => Promise<any>,
 *   lastLaunchedSignatureByDevice: Map<string, string>,
 *   logQuiet: (label: string, err: unknown) => void,
 *   reportCleanup: (label: string) => (err: unknown) => void,
 * }} deps
 */
export function createNativeDeviceDriver({
  execFileImpl,
  spawnImpl,
  iosCompanion,
  setPlatformState,
  getInflightBoot,
  runSharedBoot,
  lastLaunchedSignatureByDevice,
  logQuiet,
  reportCleanup,
}) {
  /**
   * @param {string} platform
   * @param {string | undefined} preferredDeviceId
   * @param {{ bundleId?: string }} [opts]
   */
  async function ensureDeviceOnline(platform, preferredDeviceId, { bundleId } = {}) {
    const safePreferred = preferredDeviceId && DEVICE_ID_RE.test(preferredDeviceId) ? preferredDeviceId : undefined;
    if (platform === 'ios') {
      const inflight = getInflightBoot('ios');
      if (inflight) return inflight;
      try {
        const { stdout } = await runCmd(execFileImpl, 'xcrun', ['simctl', 'list', 'devices', 'available', '-j']);
        let parsed = parseSimctlAvailable(stdout);
        if (parsed.booted.length === 0 && parsed.available.length === 0) {
          let bootedOut = '';
          try { bootedOut = (await runCmd(execFileImpl, 'xcrun', ['simctl', 'list', 'devices', 'booted', '-j'])).stdout; } catch (err) { logQuiet('读取已启动 iOS 模拟器失败', err); }
          const bootedOnly = parseSimctlAvailable(bootedOut).booted;
          if (bootedOnly.length > 0) parsed = { booted: bootedOnly, available: [] };
        }
        const { device: chosen, alreadyBooted } = await selectIosSimulatorDynamic({ booted: parsed.booted, available: parsed.available, deviceId: safePreferred, bundleId, execFileImpl });
        if (chosen && alreadyBooted) return { id: chosen.id, name: chosen.name || chosen.id };
      } catch (err) { logQuiet('探测在线 iOS 模拟器失败', err); }
      return runSharedBoot('ios', { preferredDeviceId: safePreferred, bundleId });
    }
    if (platform === 'android') {
      return getInflightBoot('android') ?? runSharedBoot('android', { preferredDeviceId: safePreferred, bundleId });
    }
    try {
      const { stdout } = await runCmd(execFileImpl, 'hdc', ['list', 'targets']);
      const online = parseHdcTargets(stdout);
      const match = safePreferred ? online.find((/** @type {any} */ d) => d.id === safePreferred) : online[0];
      if (match) return match;
    } catch (err) { logQuiet('探测鸿蒙设备失败', err); }
    const msg = '未检测到在线的鸿蒙设备/模拟器，请先连接真机或启动 DevEco 模拟器';
    setPlatformState('harmony', { phase: 'error', message: msg, error: msg });
    throw makeDeviceError(msg);
  }

  /** @param {any} session @param {string} targetLabel @param {string[]} extraArgs */
  async function runAdbAmStart(session, targetLabel, extraArgs) {
    try {
      const res = await runCmd(execFileImpl, 'adb', ['-s', session.deviceId, 'shell', 'am', 'start', ...extraArgs], { timeout: LAUNCH_TIMEOUT_MS });
      const amErr = extractAdbAmStartError(res?.stdout, res?.stderr);
      if (amErr) throw makeLaunchErrorDynamic(`在 Android 设备 ${session.deviceName} 上打开 ${targetLabel} 失败：${amErr}`, { detail: amErr });
    } catch (/** @type {any} */ err) {
      if (err?.code === 'APP_LAUNCH_FAILED') throw err;
      const detail = extractCmdErrorText(err);
      throw makeLaunchErrorDynamic(`在 Android 设备 ${session.deviceName} 上打开 ${targetLabel} 失败：${detail || 'am start 执行失败'}`, { detail });
    }
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @param {() => Promise<T>} fallback
   * @returns {Promise<T>}
   */
  async function withIosCompanion(fn, fallback) {
    if (iosCompanion?.isAvailable?.()) {
      try {
        return await fn();
      } catch (err) { logQuiet('idb_companion 调用失败，回退 CLI', err); }
    }
    return fallback();
  }

  /**
   * @param {any} session
   * @param {any} board
   * @param {boolean} isTargetChanged
   * @param {{ freshlyBooted?: boolean, forceReload?: boolean, launchParams?: Record<string, any> | null }} [opts]
   */
  async function navigateOrLaunch(session, board, isTargetChanged, { freshlyBooted = false, forceReload = false, launchParams = null } = {}) {
    if (!isTargetChanged && !freshlyBooted && !forceReload) return;
    const source = board?.source ?? {};
    const scheme = typeof source.scheme === 'string' ? source.scheme.trim() : '';
    const bundleOrApp = typeof source.bundleId === 'string' && source.bundleId.trim()
      ? source.bundleId.trim()
      : (typeof source.appId === 'string' ? source.appId.trim() : '');
    const route = typeof source.route === 'string' ? source.route.trim() : '';
    const launchArgs = sanitizeLaunchArgs(source.liveAttach?.launchArgs);
    setPlatformState(session.platform, {
      phase: 'launching_app', deviceId: session.deviceId, deviceName: session.deviceName, bundleId: bundleOrApp,
      message: scheme ? '正在打开目标页面…' : (bundleOrApp ? `正在打开 ${bundleOrApp}…` : '正在准备目标页面…'), error: '',
    });

    if (session.platform === 'ios') {
      if (scheme && SCHEME_RE.test(scheme)) {
        try {
          await runCmd(execFileImpl, 'xcrun', ['simctl', 'openurl', session.deviceId, scheme], { timeout: LAUNCH_TIMEOUT_MS });
          lastLaunchedSignatureByDevice.set(session.deviceId, session.targetSignature);
        } catch (err) {
          const detail = extractCmdErrorText(err);
          throw makeLaunchErrorDynamic(`在模拟器 ${session.deviceName} 上打开目标页（${scheme}）失败：${detail || 'openurl 执行失败'}`, { detail });
        }
        return;
      }
      if (bundleOrApp && BUNDLE_OR_APP_ID_RE.test(bundleOrApp)) {
        const previousSig = lastLaunchedSignatureByDevice.get(session.deviceId);
        // 仅在显式 forceReload 或切到不同启动参数画板时终止旧进程；冷启动无需 --terminate-running-process
        const shouldTerminate = !freshlyBooted && (forceReload || (launchArgs.length > 0 && previousSig !== undefined && previousSig !== session.targetSignature));
        const args = ['simctl', 'launch', ...(shouldTerminate ? ['--terminate-running-process'] : []), session.deviceId, bundleOrApp, ...launchArgs];
        const maxRetries = freshlyBooted ? IOS_FRESH_BOOT_LAUNCH_RETRIES : IOS_LAUNCH_RETRIES;
        const backoffMs = freshlyBooted ? IOS_FRESH_BOOT_LAUNCH_BACKOFF_MS : IOS_LAUNCH_BACKOFF_MS;
        let lastErr = null;
        let launched = false;
        for (let attempt = 0; attempt < maxRetries; attempt += 1) {
          try { await runCmd(execFileImpl, 'xcrun', args, { timeout: LAUNCH_TIMEOUT_MS }); launched = true; break; } catch (err) {
            lastErr = err;
            if (isIosAppNotInstalledError(extractCmdErrorText(err))) break;
            if (attempt < maxRetries - 1) await delay(backoffMs);
          }
        }
        if (!launched) {
          const detail = extractCmdErrorText(lastErr);
          const missing = isIosAppNotInstalledError(detail);
          throw makeLaunchErrorDynamic(
            missing ? `模拟器 ${session.deviceName} 未安装目标应用 ${bundleOrApp}，请先在该模拟器安装应用或切换已安装的模拟器`
              : `在模拟器 ${session.deviceName} 上启动应用 ${bundleOrApp} 失败：${detail || '未知错误'}`,
            { code: missing ? 'APP_NOT_INSTALLED' : 'APP_LAUNCH_FAILED', status: missing ? 422 : 500, detail },
          );
        }
        const needsReadyWait = Boolean(freshlyBooted || shouldTerminate || previousSig === undefined);
        lastLaunchedSignatureByDevice.set(session.deviceId, session.targetSignature);
        if (!execFileImpl && needsReadyWait) await delay(IOS_POST_LAUNCH_SETTLE_MS);
        return { needsReadyWait };
      }
      return;
    }

    if (session.platform === 'android') {
      if (scheme && SCHEME_RE.test(scheme)) {
        await runAdbAmStart(session, `目标页（${scheme}）`, ['-a', 'android.intent.action.VIEW', '-d', quoteForRemoteShell(scheme)]);
        lastLaunchedSignatureByDevice.set(session.deviceId, session.targetSignature);
        return;
      }
      if (bundleOrApp && BUNDLE_OR_APP_ID_RE.test(bundleOrApp) && route && ANDROID_ACTIVITY_RE.test(route) && (route.includes('.') || route.includes('/'))) {
        const extraArgs = ['-n', `${bundleOrApp}/${route}`];
        if (launchParams && typeof launchParams === 'object') {
          for (const [key, val] of Object.entries(launchParams)) extraArgs.push('--es', key, quoteForRemoteShell(String(val)));
        }
        await runAdbAmStart(session, `页面 ${bundleOrApp}/${route}`, extraArgs);
        lastLaunchedSignatureByDevice.set(session.deviceId, session.targetSignature);
      }
      return;
    }

    if (bundleOrApp && BUNDLE_OR_APP_ID_RE.test(bundleOrApp) && route && HARMONY_ABILITY_RE.test(route)) {
      await runCmd(execFileImpl, 'hdc', ['-t', session.deviceId, 'shell', 'aa', 'start', '-b', bundleOrApp, '-a', route], { timeout: LAUNCH_TIMEOUT_MS }).catch(err => {
        const detail = extractCmdErrorText(err);
        throw makeLaunchErrorDynamic(`在鸿蒙设备 ${session.deviceName} 上启动 ${bundleOrApp}/${route} 失败：${detail || 'aa start 执行失败'}`, { detail });
      });
      lastLaunchedSignatureByDevice.set(session.deviceId, session.targetSignature);
    }
  }

  /** @param {any} session */
  async function captureRawFrame(session) {
    if (session.platform === 'ios') {
      if (iosCompanion?.isAvailable?.()) {
        try {
          const shot = await iosCompanion.screenshot(session.deviceId, { quality: 0.65, scaleFactor: 0.5 });
          if (shot?.buffer?.length) return { buffer: shot.buffer, mime: shot.mime || 'image/jpeg' };
        } catch (err) { logQuiet('idb_companion 截图失败，回退 simctl', err); }
      }
      const tmp = path.join(os.tmpdir(), `miyoo-live-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`);
      try {
        await runCmd(execFileImpl, 'xcrun', ['simctl', 'io', session.deviceId, 'screenshot', '--type=jpeg', tmp], { encoding: 'buffer' });
        return { buffer: await readFile(tmp), mime: 'image/jpeg' };
      } catch (err) {
        logQuiet('simctl JPEG 截图失败，回退 PNG', err);
        const pngTmp = tmp.replace(/\.jpg$/, '.png');
        try {
          const { stdout } = await runCmd(execFileImpl, 'xcrun', ['simctl', 'io', session.deviceId, 'screenshot', '--type=png', pngTmp], { encoding: 'buffer' });
          const buf = await ignoreExpectedError(() => readFile(pngTmp), ['ENOENT'], stdout);
          return { buffer: Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? []), mime: 'image/png' };
        } finally {
          await disposeQuietly(() => rm(pngTmp, { force: true }), reportCleanup('清理 iOS 临时 PNG 失败'));
        }
      } finally {
        await disposeQuietly(() => rm(tmp, { force: true }), reportCleanup('清理 iOS 临时 JPEG 失败'));
      }
    }
    if (session.platform === 'android') {
      const { stdout } = await runCmd(execFileImpl, 'adb', ['-s', session.deviceId, 'exec-out', 'screencap', '-p'], { encoding: 'buffer' });
      return { buffer: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? []), mime: 'image/png' };
    }
    const remote = '/data/local/tmp/miyoo-live.jpeg';
    const local = path.join(os.tmpdir(), `miyoo-hdc-live-${process.pid}-${Date.now()}.jpeg`);
    await mkdir(path.dirname(local), { recursive: true });
    try {
      await runCmd(execFileImpl, 'hdc', ['-t', session.deviceId, 'shell', 'snapshot_display', '-f', remote]);
      await runCmd(execFileImpl, 'hdc', ['-t', session.deviceId, 'file', 'recv', remote, local]);
      return { buffer: await readFile(local), mime: 'image/jpeg' };
    } finally {
      await disposeQuietly(() => rm(local, { force: true }), reportCleanup('清理 Harmony 临时帧失败'));
      await disposeQuietly(() => runCmd(execFileImpl, 'hdc', ['-t', session.deviceId, 'shell', 'rm', '-f', remote]), reportCleanup('清理 Harmony 设备临时帧失败'));
    }
  }

  /** @param {any} session @param {Record<string, any>} event */
  async function sendDeviceInput(session, event) {
    /** @type {(nx: unknown, ny: unknown) => [number, number]} */
    const toPt = (nx, ny) => [Math.round(clamp01(nx) * session.logicalViewport.w), Math.round(clamp01(ny) * session.logicalViewport.h)];
    /** @type {(nx: unknown, ny: unknown) => [number, number]} */
    const toPx = (nx, ny) => [Math.round(clamp01(nx) * session.pixelSize.w), Math.round(clamp01(ny) * session.pixelSize.h)];
    const inputOpts = { timeout: INPUT_TIMEOUT_MS };

    if (event.kind === 'tap') {
      if (session.platform === 'ios') {
        const [x, y] = toPt(event.x, event.y);
        await withIosCompanion(
          () => iosCompanion.tap(session.deviceId, x, y),
          () => runCmd(execFileImpl, 'idb', ['ui', 'tap', '--udid', session.deviceId, String(x), String(y)], inputOpts),
        );
      } else {
        const [x, y] = toPx(event.x, event.y);
        session.lastTapPx = { x, y };
        const [bin, args] = session.platform === 'android'
          ? ['adb', ['-s', session.deviceId, 'shell', 'input', 'tap', String(x), String(y)]]
          : ['hdc', ['-t', session.deviceId, 'shell', 'uitest', 'uiInput', 'click', String(x), String(y)]];
        await runCmd(execFileImpl, /** @type {string} */ (bin), /** @type {string[]} */ (args), inputOpts);
      }
      session.dirty = true;
      return { ok: true, kind: 'tap' };
    }
    if (event.kind === 'swipe') {
      const durationMs = Math.max(60, Math.min(1500, Math.round(Number(event.durationMs) || 180)));
      if (session.platform === 'ios') {
        const [x1, y1] = toPt(event.x1, event.y1);
        const [x2, y2] = toPt(event.x2, event.y2);
        const durationStr = (durationMs / 1000).toFixed(2);
        await withIosCompanion(
          () => iosCompanion.swipe(session.deviceId, x1, y1, x2, y2, Number(durationStr)),
          () => runCmd(execFileImpl, 'idb', ['ui', 'swipe', '--duration', durationStr, '--udid', session.deviceId, String(x1), String(y1), String(x2), String(y2)], inputOpts),
        );
      } else {
        const [x1, y1] = toPx(event.x1, event.y1);
        const [x2, y2] = toPx(event.x2, event.y2);
        const [bin, args] = session.platform === 'android'
          ? ['adb', ['-s', session.deviceId, 'shell', 'input', 'swipe', String(x1), String(y1), String(x2), String(y2), String(durationMs)]]
          : ['hdc', ['-t', session.deviceId, 'shell', 'uitest', 'uiInput', 'swipe', String(x1), String(y1), String(x2), String(y2), '600']];
        await runCmd(execFileImpl, /** @type {string} */ (bin), /** @type {string[]} */ (args), inputOpts);
      }
      session.dirty = true;
      return { ok: true, kind: 'swipe' };
    }
    if (event.kind === 'text') {
      const text = typeof event.text === 'string' ? event.text : '';
      if (!text || text.length > 200) throw new Error('文本长度须在 1–200 字符之间');
      if (session.platform === 'ios') {
        if (ASCII_PRINTABLE_RE.test(text)) {
          await withIosCompanion(
            () => iosCompanion.text(session.deviceId, text),
            () => runCmd(execFileImpl, 'idb', ['ui', 'text', '--udid', session.deviceId, '--', text], inputOpts),
          );
        } else {
          await pipeStdin(spawnImpl, 'xcrun', ['simctl', 'pbcopy', session.deviceId], text);
          await withIosCompanion(
            () => iosCompanion.key(session.deviceId, 25, { command: true }),
            () => runCmd(execFileImpl, 'idb', ['ui', 'key', '--command', '--udid', session.deviceId, '25'], inputOpts),
          );
        }
      } else if (session.platform === 'android') {
        if (!ASCII_PRINTABLE_RE.test(text)) throw new Error('Android 模拟输入暂仅支持 ASCII 字符，中文请直接在模拟器或真机输入法键入');
        await runCmd(execFileImpl, 'adb', ['-s', session.deviceId, 'shell', 'input', 'text', text.replaceAll(' ', '%s')], inputOpts);
      } else {
        await runCmd(execFileImpl, 'hdc', ['-t', session.deviceId, 'shell', 'uitest', 'uiInput', 'inputText', String(session.lastTapPx.x), String(session.lastTapPx.y), text], inputOpts);
      }
      session.dirty = true;
      return { ok: true, kind: 'text' };
    }
    if (event.kind === 'key') {
      const key = String(event.key ?? '');
      const code = KEY_CODE_MAP[session.platform]?.[key];
      if (!code) throw new Error(`不支持的按键: ${key}`);
      if (session.platform === 'ios') {
        await withIosCompanion(
          () => iosCompanion.key(session.deviceId, Number(code)),
          () => runCmd(execFileImpl, 'idb', ['ui', 'key', '--udid', session.deviceId, code], inputOpts),
        );
      } else if (session.platform === 'android') {
        await runCmd(execFileImpl, 'adb', ['-s', session.deviceId, 'shell', 'input', 'keyevent', code], inputOpts);
      } else {
        await runCmd(execFileImpl, 'hdc', ['-t', session.deviceId, 'shell', 'uitest', 'uiInput', 'keyEvent', code], inputOpts);
      }
      session.dirty = true;
      return { ok: true, kind: 'key', key };
    }
    throw new Error(`不支持的输入事件类型: ${String(event.kind)}`);
  }

  /** @param {any} session */
  async function dumpUiTree(session) {
    if (session.platform === 'ios') {
      const stdout = await withIosCompanion(
        () => iosCompanion.accessibilityInfo(session.deviceId),
        async () => (await runCmd(execFileImpl, 'idb', ['ui', 'describe-all', '--nested', '--udid', session.deviceId, '--json'], { timeout: TREE_TIMEOUT_MS })).stdout,
      );
      return parseIosTreeDynamic(stdout, { viewport: session.logicalViewport });
    }
    if (session.platform === 'android') {
      const dpr = session.logicalViewport.w > 0 ? session.pixelSize.w / session.logicalViewport.w : 2.75;
      try {
        await runCmd(execFileImpl, 'adb', ['-s', session.deviceId, 'shell', 'uiautomator', 'dump', '/sdcard/miyoo-live-ui.xml']);
        const { stdout } = await runCmd(execFileImpl, 'adb', ['-s', session.deviceId, 'shell', 'cat', '/sdcard/miyoo-live-ui.xml']);
        return parseAndroidXmlDynamic(stdout, { viewport: session.logicalViewport, dpr });
      } finally {
        await disposeQuietly(() => runCmd(execFileImpl, 'adb', ['-s', session.deviceId, 'shell', 'rm', '-f', '/sdcard/miyoo-live-ui.xml']), reportCleanup('清理 Android 临时控件树失败'));
      }
    }
    const dpr = session.logicalViewport.w > 0 ? session.pixelSize.w / session.logicalViewport.w : 3;
    try {
      await runCmd(execFileImpl, 'hdc', ['-t', session.deviceId, 'shell', 'uitest', 'dumpLayout', '-p', '/data/local/tmp/miyoo-live-layout.json']);
      const { stdout } = await runCmd(execFileImpl, 'hdc', ['-t', session.deviceId, 'shell', 'cat', '/data/local/tmp/miyoo-live-layout.json']);
      return parseHarmonyJsonDynamic(stdout, { viewport: session.logicalViewport, dpr });
    } finally {
      await disposeQuietly(() => runCmd(execFileImpl, 'hdc', ['-t', session.deviceId, 'shell', 'rm', '-f', '/data/local/tmp/miyoo-live-layout.json']), reportCleanup('清理 Harmony 临时布局失败'));
    }
  }

  return { ensureDeviceOnline, navigateOrLaunch, captureRawFrame, sendDeviceInput, dumpUiTree };
}
