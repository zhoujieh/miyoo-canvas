import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { normalizeNativePlatform } from '@miyoo/schema/surface-model';
import { createIdbCompanionPool } from './idb-companion-client.mjs';
import {
  buildToolExecEnv,
  parseAndroidUiAutomatorXml,
  parseHarmonyArkUiLayoutJson,
  parseIosAccessibilityTree,
  readImageDimensions,
} from './surface-capture.mjs';
import { autoPrepareSurface, cleanupSurfaceResources } from './surface-doctor.mjs';

const execFileAsync = promisify(execFile);
const FRAME_TIMEOUT_MS = 12_000;
const INPUT_TIMEOUT_MS = 20_000;
const TREE_TIMEOUT_MS = 25_000;
const IOS_LAUNCH_RETRIES = 3;
const IOS_LAUNCH_BACKOFF_MS = 1200;
const IOS_POST_LAUNCH_SETTLE_MS = 350;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const DEFAULT_IDLE_HIBERNATE_MS = 300_000;
const FRAME_COALESCE_TTL_MS = 70;
const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const BUNDLE_OR_APP_ID_RE = /^[A-Za-z0-9._-]{2,128}$/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s]+$/;
const ANDROID_ACTIVITY_RE = /^[A-Za-z0-9._$/]+$/;
const HARMONY_ABILITY_RE = /^[A-Za-z0-9._]+$/;
const ASCII_PRINTABLE_RE = /^[\x20-\x7E]+$/;

function defaultExecFile(cmd, args, options = {}) {
  return execFileAsync(cmd, args, {
    timeout: FRAME_TIMEOUT_MS,
    maxBuffer: MAX_FRAME_BYTES + 1024 * 1024,
    windowsHide: true,
    ...options,
    env: buildToolExecEnv(options.env ?? process.env),
  });
}

function runCmd(execFileImpl, cmd, args, options = {}) {
  const fn = execFileImpl ?? defaultExecFile;
  return fn(cmd, args, { timeout: FRAME_TIMEOUT_MS, maxBuffer: MAX_FRAME_BYTES + 1024 * 1024, ...options });
}

function pipeStdin(spawnImpl, cmd, args, text) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(cmd, args, {
      stdio: ['pipe', 'ignore', 'pipe'],
      env: buildToolExecEnv(process.env),
      windowsHide: true,
    });
    let stderr = '';
    child.stderr?.on?.('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited with ${code}: ${stderr.trim()}`));
    });
    child.stdin.end(Buffer.from(text, 'utf8'));
  });
}

function clamp01(value, fallback = 0.5) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(1, num));
}

function sanitizeLaunchArgs(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(item => typeof item === 'string' && item.trim() && !/[\r\n\0]/.test(item))
    .slice(0, 16);
}

function parseBootedIos(stdout) {
  try {
    const parsed = JSON.parse(String(stdout ?? '{}'));
    const list = [];
    for (const devs of Object.values(parsed?.devices ?? {})) {
      for (const dev of Array.isArray(devs) ? devs : []) {
        if (dev?.state === 'Booted' && dev.udid && DEVICE_ID_RE.test(dev.udid)) {
          list.push({ id: dev.udid, name: dev.name || dev.udid });
        }
      }
    }
    return list;
  } catch {
    return [];
  }
}

function parseOnlineAdb(stdout) {
  return String(stdout ?? '')
    .split(/\r?\n/)
    .slice(1)
    .map(l => l.trim())
    .filter(Boolean)
    .map(line => line.split(/\s+/))
    .filter(parts => parts.length >= 2 && parts[1] === 'device' && DEVICE_ID_RE.test(parts[0]))
    .map(parts => ({
      id: parts[0],
      name: parts.find(p => p.startsWith('model:'))?.slice(6)?.replaceAll('_', ' ') || parts[0],
    }));
}

function parseOnlineHdc(stdout) {
  return String(stdout ?? '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && l !== '[Empty]' && DEVICE_ID_RE.test(l))
    .map(id => ({ id, name: id }));
}

function computeFrameEtag(buffer) {
  return createHash('sha1').update(buffer).digest('hex').slice(0, 16);
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function makeDeviceError(message, manualGuides = []) {
  const err = new Error(message);
  err.code = 'DEVICE_UNAVAILABLE';
  err.status = 503;
  err.manualGuides = manualGuides;
  return err;
}

/**
 * 每平台单共享模拟器/真机实时交互会话管理器。
 * - 同一平台最多只维持 1 个活跃会话，切换画板时复用同一台设备并自动卸载前一画板；
 * - 帧抓取合并并发请求、按 SHA-1 ETag 支持 304 零字节响应；
 * - 空闲超过 `idleHibernateMs` 自动断开并关闭模拟器（绝不关闭物理 USB 真机）。
 */
export function createNativeLiveSessionManager({
  execFileImpl,
  spawnImpl = spawn,
  companionPool,
  idleHibernateMs = DEFAULT_IDLE_HIBERNATE_MS,
  checkIntervalMs = 60_000,
} = {}) {
  const sessionsByPlatform = new Map();
  const lastLaunchedSignatureByDevice = new Map();
  const iosCompanion = companionPool !== undefined
    ? companionPool
    : (execFileImpl ? null : createIdbCompanionPool({ spawnImpl }));
  let disposed = false;

  let hibernateTimer = null;
  if (Number.isFinite(idleHibernateMs) && idleHibernateMs > 0 && Number.isFinite(checkIntervalMs) && checkIntervalMs > 0) {
    hibernateTimer = setInterval(() => {
      if (disposed) return;
      const now = Date.now();
      for (const [platform, session] of sessionsByPlatform) {
        if (session.viewerCount > 0) continue;
        if (now - session.lastActivityAt < idleHibernateMs) continue;
        sessionsByPlatform.delete(platform);
        lastLaunchedSignatureByDevice.delete(session.deviceId);
        if (platform === 'ios') {
          void iosCompanion?.resetTarget?.(session.deviceId)?.catch?.(() => {});
        }
        void cleanupSurfaceResources({
          surface: platform,
          deviceId: session.deviceId,
          execFileImpl,
        }).catch(() => {});
      }
    }, checkIntervalMs);
    hibernateTimer.unref?.();
  }

  function findSessionByBoardId(boardId) {
    for (const session of sessionsByPlatform.values()) {
      if (session.boardId === boardId) return session;
    }
    return null;
  }

  async function ensureDeviceOnline(platform, preferredDeviceId) {
    const safePreferred = preferredDeviceId && DEVICE_ID_RE.test(preferredDeviceId) ? preferredDeviceId : undefined;
    if (platform === 'ios') {
      try {
        const { stdout } = await runCmd(execFileImpl, 'xcrun', ['simctl', 'list', 'devices', 'booted', '-j']);
        const booted = parseBootedIos(stdout);
        const match = safePreferred ? booted.find(d => d.id === safePreferred) : booted[0];
        if (match) return match;
      } catch { /* 尝试 autoPrepare */ }
      const prep = await autoPrepareSurface({ surface: 'ios', deviceId: safePreferred, execFileImpl, spawnImpl });
      if (!prep.ok || !prep.device?.id) {
        throw makeDeviceError(prep.message || '未找到可用 iOS 模拟器', prep.manualGuides ?? []);
      }
      await iosCompanion?.resetTarget?.(prep.device.id)?.catch?.(() => {});
      lastLaunchedSignatureByDevice.delete(prep.device.id);
      return { id: prep.device.id, name: prep.device.name || prep.device.id, freshlyBooted: true };
    }
    if (platform === 'android') {
      try {
        const { stdout } = await runCmd(execFileImpl, 'adb', ['devices', '-l']);
        const online = parseOnlineAdb(stdout);
        const match = safePreferred ? online.find(d => d.id === safePreferred) : online[0];
        if (match) return match;
      } catch { /* 尝试 autoPrepare */ }
      const prep = await autoPrepareSurface({ surface: 'android', deviceId: safePreferred, execFileImpl, spawnImpl });
      if (!prep.ok || !prep.device?.id) {
        throw makeDeviceError(prep.message || '未找到在线 Android 设备或可用模拟器', prep.manualGuides ?? []);
      }
      return { id: prep.device.id, name: prep.device.name || prep.device.id };
    }
    try {
      const { stdout } = await runCmd(execFileImpl, 'hdc', ['list', 'targets']);
      const online = parseOnlineHdc(stdout);
      const match = safePreferred ? online.find(d => d.id === safePreferred) : online[0];
      if (match) return match;
    } catch { /* 无 hdc */ }
    throw makeDeviceError('未检测到在线的鸿蒙设备/模拟器，请先连接真机或启动 DevEco 模拟器');
  }

  async function navigateOrLaunch(session, board, isTargetChanged, { freshlyBooted = false } = {}) {
    if (!isTargetChanged && !freshlyBooted) return;
    const source = board?.source ?? {};
    const scheme = typeof source.scheme === 'string' ? source.scheme.trim() : '';
    const bundleOrApp = typeof source.bundleId === 'string' && source.bundleId.trim()
      ? source.bundleId.trim()
      : (typeof source.appId === 'string' ? source.appId.trim() : '');
    const route = typeof source.route === 'string' ? source.route.trim() : '';
    const launchArgs = sanitizeLaunchArgs(source.liveAttach?.launchArgs);

    if (session.platform === 'ios') {
      if (scheme && SCHEME_RE.test(scheme)) {
        await runCmd(execFileImpl, 'xcrun', ['simctl', 'openurl', session.deviceId, scheme]).catch(() => {});
        lastLaunchedSignatureByDevice.set(session.deviceId, session.targetSignature);
        return;
      }
      if (bundleOrApp && BUNDLE_OR_APP_ID_RE.test(bundleOrApp)) {
        const previousSig = lastLaunchedSignatureByDevice.get(session.deviceId);
        // 仅在切到不同目标画板/启动参数或刚冷启动时终止旧进程，重选同一画板直接拉回前台避免黑屏闪断
        const shouldTerminate = launchArgs.length > 0 && !freshlyBooted && previousSig !== undefined && previousSig !== session.targetSignature;
        const args = ['simctl', 'launch'];
        if (shouldTerminate) args.push('--terminate-running-process');
        args.push(session.deviceId, bundleOrApp, ...launchArgs);
        let launched = false;
        for (let attempt = 0; attempt < IOS_LAUNCH_RETRIES; attempt += 1) {
          try {
            await runCmd(execFileImpl, 'xcrun', args);
            launched = true;
            break;
          } catch {
            if (attempt < IOS_LAUNCH_RETRIES - 1) await delay(IOS_LAUNCH_BACKOFF_MS);
          }
        }
        if (launched) {
          lastLaunchedSignatureByDevice.set(session.deviceId, session.targetSignature);
          if (!execFileImpl && (freshlyBooted || shouldTerminate || previousSig === undefined)) {
            await delay(IOS_POST_LAUNCH_SETTLE_MS);
          }
        }
      }
      return;
    }
    if (session.platform === 'android') {
      if (scheme && SCHEME_RE.test(scheme)) {
        await runCmd(execFileImpl, 'adb', ['-s', session.deviceId, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', scheme]).catch(() => {});
        return;
      }
      if (bundleOrApp && BUNDLE_OR_APP_ID_RE.test(bundleOrApp) && route && ANDROID_ACTIVITY_RE.test(route) && (route.includes('.') || route.includes('/'))) {
        await runCmd(execFileImpl, 'adb', ['-s', session.deviceId, 'shell', 'am', 'start', '-n', `${bundleOrApp}/${route}`]).catch(() => {});
      }
      return;
    }
    if (bundleOrApp && BUNDLE_OR_APP_ID_RE.test(bundleOrApp) && route && HARMONY_ABILITY_RE.test(route)) {
      await runCmd(execFileImpl, 'hdc', ['-t', session.deviceId, 'shell', 'aa', 'start', '-b', bundleOrApp, '-a', route]).catch(() => {});
    }
  }

  async function doCaptureRaw(session) {
    if (session.platform === 'ios') {
      if (iosCompanion?.isAvailable?.()) {
        try {
          const shot = await iosCompanion.screenshot(session.deviceId, { quality: 0.65, scaleFactor: 0.5 });
          if (shot?.buffer?.length) return { buffer: shot.buffer, mime: shot.mime || 'image/jpeg' };
        } catch { /* 回退到 simctl io screenshot */ }
      }
      const tmp = path.join(os.tmpdir(), `miyoo-live-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`);
      try {
        await runCmd(execFileImpl, 'xcrun', ['simctl', 'io', session.deviceId, 'screenshot', '--type=jpeg', tmp], { encoding: 'buffer' });
        const buf = await readFile(tmp);
        return { buffer: buf, mime: 'image/jpeg' };
      } catch {
        const pngTmp = tmp.replace(/\.jpg$/, '.png');
        try {
          const { stdout } = await runCmd(execFileImpl, 'xcrun', ['simctl', 'io', session.deviceId, 'screenshot', '--type=png', pngTmp], { encoding: 'buffer' });
          const buf = await readFile(pngTmp).catch(() => stdout);
          return { buffer: Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? []), mime: 'image/png' };
        } finally {
          await rm(pngTmp, { force: true }).catch(() => {});
        }
      } finally {
        await rm(tmp, { force: true }).catch(() => {});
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
      const buf = await readFile(local);
      return { buffer: buf, mime: 'image/jpeg' };
    } finally {
      await rm(local, { force: true }).catch(() => {});
      await runCmd(execFileImpl, 'hdc', ['-t', session.deviceId, 'shell', 'rm', '-f', remote]).catch(() => {});
    }
  }

  async function captureFrame({ boardId, force = false } = {}) {
    const session = findSessionByBoardId(boardId);
    if (!session) {
      const err = new Error(`画板 ${boardId} 尚未附着到共享模拟器`);
      err.code = 'SESSION_NOT_ATTACHED';
      err.status = 404;
      throw err;
    }
    const now = Date.now();
    session.lastActivityAt = now;
    if (!force && !session.dirty && session.lastFrameBuf && now - session.lastCapturedAt < FRAME_COALESCE_TTL_MS) {
      return { buffer: session.lastFrameBuf, mime: session.lastFrameMime, etag: session.lastFrameEtag, pixelSize: session.pixelSize };
    }
    if (session.inflightCapture) return session.inflightCapture;

    session.inflightCapture = (async () => {
      const { buffer, mime } = await doCaptureRaw(session);
      if (!buffer?.length) throw new Error('模拟器返回了空画面帧');
      try {
        const dims = readImageDimensions(buffer);
        session.pixelSize = { w: dims.width, h: dims.height };
      } catch { /* 保留上次已知尺寸 */ }
      const etag = computeFrameEtag(buffer);
      session.lastFrameBuf = buffer;
      session.lastFrameMime = mime;
      session.lastFrameEtag = etag;
      session.lastCapturedAt = Date.now();
      session.dirty = false;
      return { buffer, mime, etag, pixelSize: session.pixelSize };
    })();

    try {
      return await session.inflightCapture;
    } finally {
      session.inflightCapture = null;
    }
  }

  async function attach({ board, viewport } = {}) {
    const boardId = typeof board?.id === 'string' ? board.id.trim() : '';
    if (!boardId) throw new TypeError('attach 缺少 board.id');
    const platform = normalizeNativePlatform(board?.source?.platform, 'ios');
    const preferredDeviceId = board?.source?.liveAttach?.deviceId ?? undefined;
    const device = await ensureDeviceOnline(platform, preferredDeviceId);

    const launchArgs = sanitizeLaunchArgs(board?.source?.liveAttach?.launchArgs);
    const targetSignature = JSON.stringify([
      boardId,
      board?.source?.bundleId || board?.source?.appId || '',
      board?.source?.scheme || '',
      board?.source?.route || '',
      launchArgs,
    ]);
    const logicalViewport = {
      w: Number(viewport?.w ?? board?.w) > 0 ? Number(viewport?.w ?? board?.w) : 393,
      h: Number(viewport?.h ?? board?.h) > 0 ? Number(viewport?.h ?? board?.h) : 852,
    };

    const existing = sessionsByPlatform.get(platform);
    const isSameDevice = existing && existing.deviceId === device.id;
    const isTargetChanged = !isSameDevice || existing.targetSignature !== targetSignature;

    const session = isSameDevice ? existing : {
      boardId,
      platform,
      deviceId: device.id,
      deviceName: device.name,
      targetSignature,
      logicalViewport,
      pixelSize: { w: logicalViewport.w * 3, h: logicalViewport.h * 3 },
      lastTapPx: { x: Math.round(logicalViewport.w * 1.5), y: Math.round(logicalViewport.h * 1.5) },
      lastFrameBuf: null,
      lastFrameMime: 'image/jpeg',
      lastFrameEtag: null,
      lastCapturedAt: 0,
      dirty: true,
      inflightCapture: null,
      viewerCount: 0,
      lastActivityAt: Date.now(),
    };
    session.boardId = boardId;
    session.targetSignature = targetSignature;
    session.logicalViewport = logicalViewport;
    session.lastActivityAt = Date.now();
    session.dirty = true;
    sessionsByPlatform.set(platform, session);

    await navigateOrLaunch(session, board, isTargetChanged, { freshlyBooted: Boolean(device.freshlyBooted) });
    const frame = await captureFrame({ boardId, force: true }).catch(() => null);
    return {
      ok: true,
      boardId,
      platform,
      deviceId: session.deviceId,
      deviceName: session.deviceName,
      logicalViewport: session.logicalViewport,
      pixelSize: session.pixelSize,
      ...(frame ? { frameEtag: frame.etag } : {}),
    };
  }

  async function sendInput({ boardId, event } = {}) {
    const session = findSessionByBoardId(boardId);
    if (!session) {
      const err = new Error(`画板 ${boardId} 尚未附着到共享模拟器`);
      err.code = 'SESSION_NOT_ATTACHED';
      err.status = 404;
      throw err;
    }
    if (!event || typeof event !== 'object') throw new Error('无效的输入事件');
    session.lastActivityAt = Date.now();
    session.lastInputAt = session.lastActivityAt;

    const toPt = (nx, ny) => [
      Math.round(clamp01(nx) * session.logicalViewport.w),
      Math.round(clamp01(ny) * session.logicalViewport.h),
    ];
    const toPx = (nx, ny) => [
      Math.round(clamp01(nx) * session.pixelSize.w),
      Math.round(clamp01(ny) * session.pixelSize.h),
    ];

    if (event.kind === 'tap') {
      if (session.platform === 'ios') {
        const [x, y] = toPt(event.x, event.y);
        let sent = false;
        if (iosCompanion?.isAvailable?.()) {
          try {
            await iosCompanion.tap(session.deviceId, x, y);
            sent = true;
          } catch { /* 回退到 idb CLI */ }
        }
        if (!sent) {
          await runCmd(execFileImpl, 'idb', ['ui', 'tap', '--udid', session.deviceId, String(x), String(y)], { timeout: INPUT_TIMEOUT_MS });
        }
      } else if (session.platform === 'android') {
        const [x, y] = toPx(event.x, event.y);
        session.lastTapPx = { x, y };
        await runCmd(execFileImpl, 'adb', ['-s', session.deviceId, 'shell', 'input', 'tap', String(x), String(y)], { timeout: INPUT_TIMEOUT_MS });
      } else {
        const [x, y] = toPx(event.x, event.y);
        session.lastTapPx = { x, y };
        await runCmd(execFileImpl, 'hdc', ['-t', session.deviceId, 'shell', 'uitest', 'uiInput', 'click', String(x), String(y)], { timeout: INPUT_TIMEOUT_MS });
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
        let sent = false;
        if (iosCompanion?.isAvailable?.()) {
          try {
            await iosCompanion.swipe(session.deviceId, x1, y1, x2, y2, Number(durationStr));
            sent = true;
          } catch { /* 回退到 idb CLI */ }
        }
        if (!sent) {
          await runCmd(execFileImpl, 'idb', ['ui', 'swipe', '--duration', durationStr, '--udid', session.deviceId, String(x1), String(y1), String(x2), String(y2)], { timeout: INPUT_TIMEOUT_MS });
        }
      } else if (session.platform === 'android') {
        const [x1, y1] = toPx(event.x1, event.y1);
        const [x2, y2] = toPx(event.x2, event.y2);
        await runCmd(execFileImpl, 'adb', ['-s', session.deviceId, 'shell', 'input', 'swipe', String(x1), String(y1), String(x2), String(y2), String(durationMs)], { timeout: INPUT_TIMEOUT_MS });
      } else {
        const [x1, y1] = toPx(event.x1, event.y1);
        const [x2, y2] = toPx(event.x2, event.y2);
        await runCmd(execFileImpl, 'hdc', ['-t', session.deviceId, 'shell', 'uitest', 'uiInput', 'swipe', String(x1), String(y1), String(x2), String(y2), '600'], { timeout: INPUT_TIMEOUT_MS });
      }
      session.dirty = true;
      return { ok: true, kind: 'swipe' };
    }

    if (event.kind === 'text') {
      const text = typeof event.text === 'string' ? event.text : '';
      if (!text || text.length > 200) throw new Error('文本长度须在 1–200 字符之间');
      if (session.platform === 'ios') {
        if (ASCII_PRINTABLE_RE.test(text)) {
          let sent = false;
          if (iosCompanion?.isAvailable?.()) {
            try {
              await iosCompanion.text(session.deviceId, text);
              sent = true;
            } catch { /* 回退到 idb CLI */ }
          }
          if (!sent) {
            await runCmd(execFileImpl, 'idb', ['ui', 'text', '--udid', session.deviceId, '--', text], { timeout: INPUT_TIMEOUT_MS });
          }
        } else {
          await pipeStdin(spawnImpl, 'xcrun', ['simctl', 'pbcopy', session.deviceId], text);
          let sent = false;
          if (iosCompanion?.isAvailable?.()) {
            try {
              await iosCompanion.key(session.deviceId, 25, { command: true });
              sent = true;
            } catch { /* 回退到 idb CLI */ }
          }
          if (!sent) {
            await runCmd(execFileImpl, 'idb', ['ui', 'key', '--command', '--udid', session.deviceId, '25'], { timeout: INPUT_TIMEOUT_MS });
          }
        }
      } else if (session.platform === 'android') {
        if (!ASCII_PRINTABLE_RE.test(text)) {
          throw new Error('Android 模拟输入暂仅支持 ASCII 字符，中文请直接在模拟器或真机输入法键入');
        }
        await runCmd(execFileImpl, 'adb', ['-s', session.deviceId, 'shell', 'input', 'text', text.replaceAll(' ', '%s')], { timeout: INPUT_TIMEOUT_MS });
      } else {
        await runCmd(execFileImpl, 'hdc', ['-t', session.deviceId, 'shell', 'uitest', 'uiInput', 'inputText', String(session.lastTapPx.x), String(session.lastTapPx.y), text], { timeout: INPUT_TIMEOUT_MS });
      }
      session.dirty = true;
      return { ok: true, kind: 'text' };
    }

    if (event.kind === 'key') {
      const key = String(event.key ?? '');
      if (session.platform === 'ios') {
        const code = key === 'Enter' ? '40' : key === 'Backspace' ? '42' : null;
        if (!code) throw new Error(`不支持的按键: ${key}`);
        let sent = false;
        if (iosCompanion?.isAvailable?.()) {
          try {
            await iosCompanion.key(session.deviceId, Number(code));
            sent = true;
          } catch { /* 回退到 idb CLI */ }
        }
        if (!sent) {
          await runCmd(execFileImpl, 'idb', ['ui', 'key', '--udid', session.deviceId, code], { timeout: INPUT_TIMEOUT_MS });
        }
      } else if (session.platform === 'android') {
        const code = key === 'Enter' ? '66' : key === 'Backspace' ? '67' : key === 'Back' ? '4' : null;
        if (!code) throw new Error(`不支持的按键: ${key}`);
        await runCmd(execFileImpl, 'adb', ['-s', session.deviceId, 'shell', 'input', 'keyevent', code], { timeout: INPUT_TIMEOUT_MS });
      } else {
        const code = key === 'Enter' ? '2054' : key === 'Backspace' ? '2055' : key === 'Back' ? '2' : null;
        if (!code) throw new Error(`不支持的按键: ${key}`);
        await runCmd(execFileImpl, 'hdc', ['-t', session.deviceId, 'shell', 'uitest', 'uiInput', 'keyEvent', code], { timeout: INPUT_TIMEOUT_MS });
      }
      session.dirty = true;
      return { ok: true, kind: 'key', key };
    }

    throw new Error(`不支持的输入事件类型: ${String(event.kind)}`);
  }

  async function syncTree({ boardId, nativeSurfaces } = {}) {
    const session = findSessionByBoardId(boardId);
    if (!session) {
      const err = new Error(`画板 ${boardId} 尚未附着到共享模拟器`);
      err.code = 'SESSION_NOT_ATTACHED';
      err.status = 404;
      throw err;
    }
    session.lastActivityAt = Date.now();
    let tree = null;
    if (session.platform === 'ios') {
      let stdout = '';
      if (iosCompanion?.isAvailable?.()) {
        try {
          stdout = await iosCompanion.accessibilityInfo(session.deviceId);
        } catch { /* 回退到 idb CLI */ }
      }
      if (!stdout) {
        const res = await runCmd(execFileImpl, 'idb', ['ui', 'describe-all', '--nested', '--udid', session.deviceId, '--json'], { timeout: TREE_TIMEOUT_MS });
        stdout = res.stdout;
      }
      tree = parseIosAccessibilityTree(stdout, { viewport: session.logicalViewport });
    } else if (session.platform === 'android') {
      const dpr = session.logicalViewport.w > 0 ? session.pixelSize.w / session.logicalViewport.w : 2.75;
      try {
        await runCmd(execFileImpl, 'adb', ['-s', session.deviceId, 'shell', 'uiautomator', 'dump', '/sdcard/miyoo-live-ui.xml']);
        const { stdout } = await runCmd(execFileImpl, 'adb', ['-s', session.deviceId, 'shell', 'cat', '/sdcard/miyoo-live-ui.xml']);
        tree = parseAndroidUiAutomatorXml(stdout, { viewport: session.logicalViewport, dpr });
      } finally {
        await runCmd(execFileImpl, 'adb', ['-s', session.deviceId, 'shell', 'rm', '-f', '/sdcard/miyoo-live-ui.xml']).catch(() => {});
      }
    } else {
      const dpr = session.logicalViewport.w > 0 ? session.pixelSize.w / session.logicalViewport.w : 3;
      try {
        await runCmd(execFileImpl, 'hdc', ['-t', session.deviceId, 'shell', 'uitest', 'dumpLayout', '-p', '/data/local/tmp/miyoo-live-layout.json']);
        const { stdout } = await runCmd(execFileImpl, 'hdc', ['-t', session.deviceId, 'shell', 'cat', '/data/local/tmp/miyoo-live-layout.json']);
        tree = parseHarmonyArkUiLayoutJson(stdout, { viewport: session.logicalViewport, dpr });
      } finally {
        await runCmd(execFileImpl, 'hdc', ['-t', session.deviceId, 'shell', 'rm', '-f', '/data/local/tmp/miyoo-live-layout.json']).catch(() => {});
      }
    }
    if (tree && nativeSurfaces?.setUiTree) {
      nativeSurfaces.setUiTree(boardId, tree, { version: Date.now() });
    }
    return { ok: true, boardId, uiTree: tree, nodeCount: tree?.nodes?.length ?? 0 };
  }

  function subscribeFrames({ boardId, onFrame, onError } = {}) {
    const session = findSessionByBoardId(boardId);
    if (!session) {
      const err = new Error(`画板 ${boardId} 尚未附着到共享模拟器`);
      err.code = 'SESSION_NOT_ATTACHED';
      err.status = 404;
      throw err;
    }

    let closed = false;
    let streamHandle = null;
    let pollTimer = null;
    let lastPushedEtag = '';
    session.viewerCount = (session.viewerCount || 0) + 1;
    session.lastActivityAt = Date.now();

    const emitFrame = (buffer, mime = 'image/jpeg') => {
      if (closed || !buffer?.length) return;
      session.lastActivityAt = Date.now();
      session.lastFrameBuf = buffer;
      session.lastFrameMime = mime;
      const etag = computeFrameEtag(buffer);
      session.lastFrameEtag = etag;
      session.lastCapturedAt = Date.now();
      session.dirty = false;
      if (etag === lastPushedEtag) return;
      lastPushedEtag = etag;
      onFrame?.(buffer, mime, etag);
    };

    const startFallbackLoop = () => {
      if (closed) return;
      const tick = async () => {
        if (closed) return;
        try {
          const frame = await captureFrame({ boardId, force: true });
          emitFrame(frame.buffer, frame.mime);
        } catch (err) {
          if (!closed) onError?.(err);
        }
        if (!closed) {
          const recentInput = Date.now() - (session.lastInputAt || 0) < 2500;
          pollTimer = setTimeout(tick, recentInput ? 120 : 300);
          pollTimer.unref?.();
        }
      };
      void tick();
    };

    // 先立即推送首帧，确保静止屏幕也能 <100ms 出画面
    void captureFrame({ boardId, force: true })
      .then(frame => emitFrame(frame.buffer, frame.mime))
      .catch(() => {})
      .finally(async () => {
        if (closed) return;
        if (session.platform === 'ios' && typeof iosCompanion?.openMjpegStream === 'function' && iosCompanion.isAvailable?.()) {
          try {
            streamHandle = await iosCompanion.openMjpegStream(session.deviceId, {
              fps: 24,
              quality: 0.62,
              scaleFactor: 0.5,
              onFrame: buf => emitFrame(buf, 'image/jpeg'),
              onError: () => {
                if (!closed) {
                  streamHandle = null;
                  startFallbackLoop();
                }
              },
            });
            return;
          } catch { /* 回退到轻量轮询推流 */ }
        }
        startFallbackLoop();
      });

    return () => {
      if (closed) return;
      closed = true;
      session.viewerCount = Math.max(0, (session.viewerCount || 1) - 1);
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      streamHandle?.close?.();
      streamHandle = null;
    };
  }

  function detach({ boardId } = {}) {
    for (const [platform, session] of sessionsByPlatform) {
      if (session.boardId === boardId) {
        sessionsByPlatform.delete(platform);
        return { ok: true, detached: true, platform, deviceId: session.deviceId };
      }
    }
    return { ok: true, detached: false };
  }

  return {
    attach,
    captureFrame,
    subscribeFrames,
    sendInput,
    syncTree,
    detach,
    getActiveSessions: () => [...sessionsByPlatform.values()].map(s => ({
      boardId: s.boardId,
      platform: s.platform,
      deviceId: s.deviceId,
      deviceName: s.deviceName,
      lastActivityAt: s.lastActivityAt,
    })),
    dispose() {
      disposed = true;
      if (hibernateTimer) {
        clearInterval(hibernateTimer);
        hibernateTimer = null;
      }
      sessionsByPlatform.clear();
      lastLaunchedSignatureByDevice.clear();
      iosCompanion?.dispose?.();
    },
  };
}
