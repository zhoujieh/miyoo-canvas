// @ts-check
import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { disposeQuietly, formatErrorMessage, ignoreExpectedError } from '@miyoo/schema/errors';
import { launchChromePipeSession, sanitizeHeadlessUserAgent } from './docs-browser-process.mjs';
import { miyooHome } from './project-location.mjs';
import { redactHeadersAndSecrets } from './public-redaction.mjs';

const DEFAULT_IDLE_TIMEOUT_MS = 1_200_000;
const DEFAULT_NAVIGATE_TIMEOUT_MS = 45_000;
const DEFAULT_CRISP_FRAME_DELAY_MS = 280;
const DEFAULT_SCREENCAP_ACK_FALLBACK_MS = 1_500;
const DEFAULT_WIDTH = 960;
const DEFAULT_HEIGHT = 720;
const MAX_DPR = 2;
const FS_CANDIDATE_CODES = ['ENOENT', 'EACCES', 'ENOTDIR'];

function logUnexpected(/** @type {string} */ label, /** @type {unknown} */ error) {
  console.error(`[miyoo-docs-browser] ${label}: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
}

function isExpectedTargetClosedError(/** @type {unknown} */ error) {
  const msg = formatErrorMessage(error);
  return /Chrome 进程未运行|Chrome 进程已退出|Target closed|Session with given id not found|No target with given id|was destroyed/i.test(msg);
}

function logCdpUnexpected(/** @type {string} */ label, /** @type {unknown} */ error) {
  if (!isExpectedTargetClosedError(error)) logUnexpected(label, error);
}

export const CHROME_NOT_FOUND_MESSAGE =
  '未找到本机 Chrome / Chromium，请安装 Google Chrome 或通过 MIYOO_CHROME_PATH 指定可执行路径';

export function resolveDocsBrowserProfileDir(/** @type {string | undefined} */ miyooHomeDir) {
  return path.join(miyooHome(miyooHomeDir), 'docs-browser-profile');
}

/** @param {{ env?: Record<string, string | undefined>, platform?: string }} [options] */
export function getChromeCandidatePaths({ env = process.env, platform = process.platform } = {}) {
  const fromEnv = [env?.MIYOO_CHROME_PATH, env?.MIYOO_CHROME]
    .map(item => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean);
  if (platform === 'darwin') {
    return [
      ...fromEnv,
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ];
  }
  if (platform === 'win32') {
    const programFiles = env?.PROGRAMFILES || 'C:\\Program Files';
    const programFilesX86 = env?.['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const localAppData = env?.LOCALAPPDATA || '';
    return [
      ...fromEnv,
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(localAppData ? [path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
    ];
  }
  return [
    ...fromEnv,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
}

/** @param {{ env?: Record<string, string | undefined>, platform?: string, accessFn?: (candidate: string) => Promise<any> }} [options] */
export async function detectChromeExecutable({
  env = process.env,
  platform = process.platform,
  accessFn = (/** @type {string} */ candidate) => access(candidate),
} = {}) {
  const candidates = getChromeCandidatePaths({ env, platform });
  for (const candidate of candidates) {
    try {
      const ok = await ignoreExpectedError(() => accessFn(candidate).then(() => true), FS_CANDIDATE_CODES, false);
      if (ok) return { ok: true, executable: candidate };
    } catch (error) {
      if (!/\bENOENT\b/i.test(formatErrorMessage(error))) {
        logUnexpected(`探测 Chrome 候选路径失败 (${candidate})`, error);
      }
    }
  }
  return {
    ok: false,
    code: 'CHROME_NOT_FOUND',
    message: CHROME_NOT_FOUND_MESSAGE,
  };
}

/** @param {{ profileDir?: string, headless?: boolean }} [options] */
export function buildChromeLaunchArgs({ profileDir, headless = true } = {}) {
  return [
    ...(headless ? ['--headless=new'] : []),
    '--force-device-scale-factor=2',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-dev-shm-usage',
    '--remote-debugging-pipe',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ];
}

export function normalizeAllowedHttpUrl(/** @type {unknown} */ rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/** @param {{ width?: unknown, height?: unknown, dpr?: unknown }} params */
function clampViewport({ width, height, dpr }) {
  const safeWidth = Math.max(200, Math.min(2560, Math.round(Number(width) || DEFAULT_WIDTH)));
  const safeHeight = Math.max(200, Math.min(2560, Math.round(Number(height) || DEFAULT_HEIGHT)));
  const safeDpr = Math.max(1, Math.min(MAX_DPR, Number(dpr) || 1));
  return { width: safeWidth, height: safeHeight, dpr: safeDpr };
}

/**
 * 投屏帧背压 Ack：若任意订阅端可写缓冲超限，等待 drain 或兜底超时再回发 Ack。
 * @param {any} session
 * @param {any} tab
 * @param {number} frameSessionId
 * @param {number} fallbackMs
 */
function ackScreencastFrameWithBackpressure(session, tab, frameSessionId, fallbackMs) {
  const sendAck = () => disposeQuietly(
    () => session.call('Page.screencastFrameAck', { sessionId: frameSessionId }, tab.sessionId),
    err => logCdpUnexpected('发送 screencastFrameAck 失败', err),
  );
  /** @type {Promise<any>[]} */
  const drainWaiters = [];
  for (const listener of tab.listeners) {
    const waiter = typeof listener?.whenDrained === 'function' ? listener.whenDrained() : null;
    if (waiter) drainWaiters.push(waiter);
  }
  if (drainWaiters.length === 0) {
    void sendAck();
    return;
  }
  /** @type {ReturnType<typeof setTimeout> | null} */
  let fallbackTimer = null;
  const timeoutPromise = new Promise(resolve => {
    fallbackTimer = setTimeout(resolve, fallbackMs);
    fallbackTimer.unref?.();
  });
  void Promise.race([Promise.allSettled(drainWaiters), timeoutPromise]).finally(() => {
    if (fallbackTimer) clearTimeout(fallbackTimer);
    void sendAck();
  });
}

function createTabLockRunner() {
  /** @type {Map<string, Promise<void>>} */
  const locks = new Map();
  /** @param {string} tabId @param {() => Promise<any>} task */
  return function run(tabId, task) {
    const prev = locks.get(tabId) ?? Promise.resolve();
    const next = prev.then(task, task);
    const tail = next.then(() => undefined, () => undefined);
    locks.set(tabId, tail);
    void tail.finally(() => {
      if (locks.get(tabId) === tail) locks.delete(tabId);
    });
    return next;
  };
}

/** @param {any} session @param {string} targetId */
async function closeTargetQuietly(session, targetId) {
  if (!targetId || !session || session.closed) return;
  await disposeQuietly(
    () => session.call('Target.closeTarget', { targetId }),
    err => logCdpUnexpected('关闭目标页失败', err),
  );
}

/** @param {Record<string, any>} payload */
function buildMouseEventParams(payload) {
  const type = payload.type;
  if (!['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseWheel'].includes(type)) return null;
  /** @type {Record<string, any>} */ const params = {
    type,
    x: Math.max(0, Math.round(Number(payload.x) || 0)),
    y: Math.max(0, Math.round(Number(payload.y) || 0)),
    modifiers: Number(payload.modifiers) || 0,
  };
  if (type === 'mouseWheel') {
    params.deltaX = Number(payload.deltaX) || 0;
    params.deltaY = Number(payload.deltaY) || 0;
  } else if (type === 'mousePressed' || type === 'mouseReleased') {
    params.button = ['left', 'middle', 'right', 'back', 'forward'].includes(payload.button) ? payload.button : 'left';
    params.clickCount = Math.max(1, Math.min(3, Math.round(Number(payload.clickCount) || 1)));
  }
  return params;
}

/** @param {Record<string, any>} payload */
function buildKeyEventParams(payload) {
  const type = ['rawKeyDown', 'keyDown', 'keyUp', 'char'].includes(payload.type) ? payload.type : 'rawKeyDown';
  return {
    type,
    modifiers: Number(payload.modifiers) || 0,
    ...(typeof payload.key === 'string' ? { key: payload.key } : {}),
    ...(typeof payload.code === 'string' ? { code: payload.code } : {}),
    ...(Number.isFinite(Number(payload.windowsVirtualKeyCode))
      ? { windowsVirtualKeyCode: Number(payload.windowsVirtualKeyCode), nativeVirtualKeyCode: Number(payload.windowsVirtualKeyCode) }
      : {}),
    ...(typeof payload.text === 'string' ? { text: payload.text } : {}),
    ...(typeof payload.unmodifiedText === 'string' ? { unmodifiedText: payload.unmodifiedText } : {}),
    ...(Array.isArray(payload.commands) && payload.commands.length > 0 ? { commands: payload.commands } : {}),
  };
}

/**
 * 本机 Chrome + CDP 实时投屏引擎：
 * - 按需冷启动、独立持久化 profile（MIYOO_HOME/docs-browser-profile）；
 * - 每个 Tab 对应独立 CDP Page Target，随逻辑宽高 × min(dpr, 2) 维持高清；
 * - 所有 Tab 关闭后按 idleTimeoutMs 自动回收 Chrome 进程（默认 20 分钟）；
 * - 进程退出或 dispose() 时清理全部子进程不留孤儿。
 */
/** @param {{ miyooHomeDir?: string, idleTimeoutMs?: number, crispFrameDelayMs?: number, ackFallbackMs?: number, env?: Record<string, string | undefined>, platform?: string, spawnImpl?: any, detectChrome?: () => Promise<any>, launchSession?: ((params: any) => Promise<any>) | null }} [options] */
export function createDocsBrowserEngine({
  miyooHomeDir,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  crispFrameDelayMs = DEFAULT_CRISP_FRAME_DELAY_MS,
  ackFallbackMs = DEFAULT_SCREENCAP_ACK_FALLBACK_MS,
  env = process.env,
  platform = process.platform,
  spawnImpl = spawn,
  detectChrome = () => detectChromeExecutable({ env, platform }),
  launchSession = null,
} = {}) {
  const profileDir = resolveDocsBrowserProfileDir(miyooHomeDir);
  /** @type {Map<string, any>} */
  const tabs = new Map();
  const runWithTabLock = createTabLockRunner();
  /** @type {any} */ let browserSession = null;
  /** @type {Promise<any> | null} */ let browserLaunchPromise = null;
  /** @type {ReturnType<typeof setTimeout> | null} */ let idleTimer = null;
  let browserUserAgent = '';
  let disposed = false;

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleShutdown() {
    clearIdleTimer();
    if (disposed || tabs.size > 0 || !browserSession) return;
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (tabs.size === 0 && browserSession) void stopBrowser();
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  function clearTabCrispTimer(/** @type {any} */ tab) {
    if (tab?.crispTimer) {
      clearTimeout(tab.crispTimer);
      tab.crispTimer = null;
    }
  }

  /** @param {any} tab @param {number} [delayMs] */
  function scheduleCrispFrame(tab, delayMs = crispFrameDelayMs) {
    if (!tab || disposed) return;
    clearTabCrispTimer(tab);
    const timer = setTimeout(() => {
      if (tab.crispTimer === timer) tab.crispTimer = null;
      const session = browserSession;
      if (disposed || !session || session.closed || !tabs.has(tab.tabId)) return;
      if (!tab.url || tab.url === 'about:blank') return;
      if (tab.crispInFlight) {
        tab.crispPending = true;
        return;
      }
      tab.crispInFlight = true;
      void disposeQuietly(
        () => session.call('Page.captureScreenshot', { format: 'png', fromSurface: true }, tab.sessionId)
          .then((/** @type {any} */ result) => {
            if (disposed || !tabs.has(tab.tabId)) return;
            const data = result?.data;
            if (typeof data === 'string' && data.length > 0) {
              notifyTab(tab, {
                type: 'frame',
                format: 'png',
                data,
                metadata: {
                  deviceWidth: tab.viewport.width,
                  deviceHeight: tab.viewport.height,
                  deviceScaleFactor: tab.viewport.dpr,
                  source: 'captureScreenshot',
                },
              });
            }
          })
          .finally(() => {
            tab.crispInFlight = false;
            if (tab.crispPending && !disposed && tabs.has(tab.tabId)) {
              tab.crispPending = false;
              scheduleCrispFrame(tab, delayMs);
            }
          }),
        err => logCdpUnexpected('补帧截图失败', err),
      );
    }, delayMs);
    timer.unref?.();
    tab.crispTimer = timer;
  }

  async function stopBrowser() {
    clearIdleTimer();
    const session = browserSession;
    browserSession = null;
    browserLaunchPromise = null;
    browserUserAgent = '';
    for (const tab of tabs.values()) clearTabCrispTimer(tab);
    tabs.clear();
    if (session) {
      await disposeQuietly(() => session.close(), err => logUnexpected('关闭 Chrome 会话失败', err));
    }
  }

  function notifyTab(/** @type {any} */ tab, /** @type {any} */ event) {
    for (const listener of tab.listeners) {
      disposeQuietly(() => listener(event), err => logUnexpected('Tab 事件监听器异常', err));
    }
  }

  async function pushNavigationState(/** @type {any} */ tab) {
    if (!browserSession || browserSession.closed || !tabs.has(tab.tabId)) return;
    try {
      const history = await browserSession.call('Page.getNavigationHistory', {}, tab.sessionId);
      const entries = Array.isArray(history?.entries) ? history.entries : [];
      const idx = Number.isInteger(history?.currentIndex) ? history.currentIndex : entries.length - 1;
      const current = entries[idx] ?? null;
      const url = current?.url || tab.url || '';
      const title = current?.title || tab.title || '';
      const canGoBack = idx > 0;
      const canGoForward = idx >= 0 && idx < entries.length - 1;
      tab.url = url;
      tab.title = title;
      tab.canGoBack = canGoBack;
      tab.canGoForward = canGoForward;
      notifyTab(tab, { type: 'nav', url, title, canGoBack, canGoForward });
    } catch (error) {
      logCdpUnexpected('同步导航状态失败', error);
    }
  }

  /** @param {any} session */
  function attachBrowserEventRouting(session) {
    session.onEvent((/** @type {any} */ msg) => {
      if (msg.method === 'Target.targetInfoChanged') {
        const info = msg.params?.targetInfo;
        if (!info?.targetId) return;
        for (const tab of tabs.values()) {
          if (tab.targetId !== info.targetId) continue;
          const nextTitle = typeof info.title === 'string' ? info.title : tab.title;
          const nextUrl = typeof info.url === 'string' ? info.url : tab.url;
          if (nextTitle !== tab.title || nextUrl !== tab.url) {
            tab.title = nextTitle;
            tab.url = nextUrl;
            notifyTab(tab, { type: 'nav', url: tab.url, title: tab.title, canGoBack: tab.canGoBack, canGoForward: tab.canGoForward });
          }
        }
        return;
      }

      if (!msg.sessionId) return;
      let matchedTab = null;
      for (const tab of tabs.values()) {
        if (tab.sessionId === msg.sessionId) { matchedTab = tab; break; }
      }
      if (!matchedTab) return;

      if (msg.method === 'Page.screencastFrame') {
        const { data, metadata, sessionId: frameSessionId } = msg.params ?? {};
        if (typeof data === 'string' && data.length > 0) {
          notifyTab(matchedTab, { type: 'frame', format: 'jpeg', data, metadata: metadata ?? null });
        }
        scheduleCrispFrame(matchedTab);
        if (frameSessionId !== undefined) {
          ackScreencastFrameWithBackpressure(session, matchedTab, frameSessionId, ackFallbackMs);
        }
        return;
      }

      if (msg.method === 'Page.frameNavigated' && !msg.params?.frame?.parentId) {
        void pushNavigationState(matchedTab);
        scheduleCrispFrame(matchedTab);
        return;
      }
      if (msg.method === 'Page.navigatedWithinDocument' || msg.method === 'Page.loadEventFired') {
        void pushNavigationState(matchedTab);
        scheduleCrispFrame(matchedTab);
      }
    });
  }

  async function ensureBrowser() {
    if (disposed) throw new Error('内置浏览器引擎已关闭');
    clearIdleTimer();
    if (browserSession && !browserSession.closed) return browserSession;
    if (browserLaunchPromise) return browserLaunchPromise;

    browserLaunchPromise = (async () => {
      const detected = await detectChrome();
      if (!detected?.ok || !detected.executable) {
        const error = /** @type {Error & { code?: string }} */ (new Error(detected?.message || CHROME_NOT_FOUND_MESSAGE));
        error.code = detected?.code || 'CHROME_NOT_FOUND';
        throw error;
      }
      const onUnexpectedExit = (/** @type {string} */ reason) => {
        if (browserSession) browserSession = null;
        for (const tab of tabs.values()) {
          clearTabCrispTimer(tab);
          notifyTab(tab, { type: 'error', code: 'CHROME_EXITED', message: reason });
        }
        tabs.clear();
      };
      const session = launchSession
        ? await launchSession({ executable: detected.executable, profileDir, onUnexpectedExit })
        : await launchChromePipeSession({ executable: detected.executable, profileDir, args: buildChromeLaunchArgs({ profileDir, headless: true }), spawnImpl, onUnexpectedExit });
      attachBrowserEventRouting(session);
      browserSession = session;
      try {
        const version = await session.call('Browser.getVersion');
        browserUserAgent = sanitizeHeadlessUserAgent(version?.userAgent);
      } catch (err) {
        browserUserAgent = '';
        logCdpUnexpected('读取浏览器版本失败', err);
      }
      return session;
    })().finally(() => {
      browserLaunchPromise = null;
    });

    return browserLaunchPromise;
  }

  /** @param {any} session @param {any} tab */
  async function applyViewportAndScreencast(session, tab) {
    const { width, height, dpr } = tab.viewport;
    await session.call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile: false }, tab.sessionId);
    await session.call('Page.startScreencast', {
      format: 'jpeg',
      quality: 78,
      maxWidth: Math.round(width * dpr),
      maxHeight: Math.round(height * dpr),
      everyNthFrame: 1,
    }, tab.sessionId);
    scheduleCrispFrame(tab);
  }

  /** @param {{ tabId: string, url?: string, width?: number, height?: number, dpr?: number, onEvent?: ((event: any) => void) | null }} params */
  async function openTab({ tabId, url = '', width = DEFAULT_WIDTH, height = DEFAULT_HEIGHT, dpr = 1, onEvent = null }) {
    if (!tabId || typeof tabId !== 'string') throw new Error('缺少 tabId');
    return runWithTabLock(tabId, async () => {
      clearIdleTimer();
      const session = await ensureBrowser();
      const existing = tabs.get(tabId);
      if (existing) {
        if (typeof onEvent === 'function') existing.listeners.add(onEvent);
        if (width && height) await resizeTab(tabId, { width, height, dpr });
        if (url) await navigateTab(tabId, url);
        else void pushNavigationState(existing);
        return { tabId, url: existing.url, title: existing.title };
      }
      const viewport = clampViewport({ width, height, dpr });
      const safeUrl = normalizeAllowedHttpUrl(url);
      let createdTargetId = '';
      /** @type {any} */ let tab = null;
      try {
        const created = await session.call('Target.createTarget', { url: 'about:blank' });
        createdTargetId = created?.targetId || '';
        const { sessionId } = await session.call('Target.attachToTarget', { targetId: createdTargetId, flatten: true });
        tab = {
          tabId, targetId: createdTargetId, sessionId, viewport, url: safeUrl || '', title: '',
          canGoBack: false, canGoForward: false, crispTimer: null, crispInFlight: false, crispPending: false,
          listeners: new Set(typeof onEvent === 'function' ? [onEvent] : []),
        };
        tabs.set(tabId, tab);
        if (browserUserAgent) {
          await disposeQuietly(() => session.call('Emulation.setUserAgentOverride', { userAgent: browserUserAgent }, sessionId), err => logCdpUnexpected('覆盖 User-Agent 失败', err));
        }
        await session.call('Page.enable', {}, sessionId);
        await disposeQuietly(() => session.call('Target.setDiscoverTargets', { discover: true }), err => logCdpUnexpected('开启目标发现失败', err));
        await applyViewportAndScreencast(session, tab);
        if (disposed || browserSession !== session) throw new Error('内置浏览器会话已关闭');
        if (safeUrl) {
          void session.call('Page.navigate', { url: safeUrl }, sessionId, { timeoutMs: DEFAULT_NAVIGATE_TIMEOUT_MS })
            .then(() => { if (!disposed && tabs.has(tabId)) { void pushNavigationState(tab); scheduleCrispFrame(tab); } })
            .catch((/** @type {unknown} */ err) => logCdpUnexpected('首跳导航失败（保持投屏流）', err));
        }
        void pushNavigationState(tab);
        return { tabId, targetId: createdTargetId, sessionId, url: tab.url, title: tab.title };
      } catch (error) {
        if (tab) clearTabCrispTimer(tab);
        tabs.delete(tabId);
        await closeTargetQuietly(session, createdTargetId);
        if (tabs.size === 0) scheduleIdleShutdown();
        throw error;
      }
    });
  }

  function getTabOrThrow(/** @type {string} */ tabId) {
    const tab = tabs.get(tabId);
    if (!tab || !browserSession || browserSession.closed) throw new Error('浏览器标签会话不存在或已关闭');
    return { tab, session: browserSession };
  }

  async function navigateTab(/** @type {string} */ tabId, /** @type {string} */ rawUrl) {
    const safeUrl = normalizeAllowedHttpUrl(rawUrl);
    if (!safeUrl) throw new Error('仅支持访问 http:// 或 https:// 网页地址');
    const { tab, session } = getTabOrThrow(tabId);
    tab.url = safeUrl;
    try {
      await session.call('Page.navigate', { url: safeUrl }, tab.sessionId, { timeoutMs: DEFAULT_NAVIGATE_TIMEOUT_MS });
    } catch (error) {
      if (/CDP 指令超时/.test(formatErrorMessage(error))) {
        logCdpUnexpected('导航超时（已降级保持投屏流）', error);
        return { ok: false, timedOut: true, url: safeUrl };
      }
      throw error;
    }
    void pushNavigationState(tab);
    scheduleCrispFrame(tab);
    return { ok: true, url: safeUrl };
  }

  async function goBack(/** @type {string} */ tabId) {
    const { tab, session } = getTabOrThrow(tabId);
    const history = await session.call('Page.getNavigationHistory', {}, tab.sessionId);
    const entries = Array.isArray(history?.entries) ? history.entries : [];
    const idx = Number.isInteger(history?.currentIndex) ? history.currentIndex : 0;
    if (idx > 0 && entries[idx - 1]) await session.call('Page.navigateToHistoryEntry', { entryId: entries[idx - 1].id }, tab.sessionId);
    void pushNavigationState(tab);
    scheduleCrispFrame(tab);
  }

  async function goForward(/** @type {string} */ tabId) {
    const { tab, session } = getTabOrThrow(tabId);
    const history = await session.call('Page.getNavigationHistory', {}, tab.sessionId);
    const entries = Array.isArray(history?.entries) ? history.entries : [];
    const idx = Number.isInteger(history?.currentIndex) ? history.currentIndex : 0;
    if (idx < entries.length - 1 && entries[idx + 1]) await session.call('Page.navigateToHistoryEntry', { entryId: entries[idx + 1].id }, tab.sessionId);
    void pushNavigationState(tab);
    scheduleCrispFrame(tab);
  }

  async function reloadTab(/** @type {string} */ tabId) {
    const { tab, session } = getTabOrThrow(tabId);
    await session.call('Page.reload', {}, tab.sessionId);
    scheduleCrispFrame(tab);
  }

  /** @param {string} tabId @param {{ width?: number, height?: number, dpr?: number }} size */
  async function resizeTab(tabId, { width, height, dpr }) {
    const { tab, session } = getTabOrThrow(tabId);
    const next = clampViewport({ width, height, dpr });
    if (tab.viewport.width === next.width && tab.viewport.height === next.height && tab.viewport.dpr === next.dpr) return;
    tab.viewport = next;
    await applyViewportAndScreencast(session, tab);
  }

  /** @param {string} tabId @param {Record<string, any>} [payload] */
  async function dispatchMouse(tabId, payload = {}) {
    const { tab, session } = getTabOrThrow(tabId);
    const params = buildMouseEventParams(payload);
    if (!params) return;
    await session.call('Input.dispatchMouseEvent', params, tab.sessionId);
    if (params.type !== 'mouseMoved') scheduleCrispFrame(tab);
  }

  /** @param {string} tabId @param {Record<string, any>} [payload] */
  async function dispatchKey(tabId, payload = {}) {
    const { tab, session } = getTabOrThrow(tabId);
    await session.call('Input.dispatchKeyEvent', buildKeyEventParams(payload), tab.sessionId);
    scheduleCrispFrame(tab);
  }

  async function insertText(/** @type {string} */ tabId, /** @type {string} */ text) {
    if (typeof text !== 'string' || !text) return;
    const { tab, session } = getTabOrThrow(tabId);
    await session.call('Input.insertText', { text }, tab.sessionId);
    scheduleCrispFrame(tab);
  }

  /** @param {string} tabId @param {((event: any) => void) | null} [listenerToRemove] */
  async function closeTab(tabId, listenerToRemove = null) {
    if (!tabId || typeof tabId !== 'string') return;
    return runWithTabLock(tabId, async () => {
      const tab = tabs.get(tabId);
      if (!tab) return;
      if (listenerToRemove) {
        tab.listeners.delete(listenerToRemove);
        if (tab.listeners.size > 0) return;
      }
      clearTabCrispTimer(tab);
      tabs.delete(tabId);
      const session = browserSession;
      if (session && !session.closed) {
        await disposeQuietly(() => session.call('Page.stopScreencast', {}, tab.sessionId), err => logCdpUnexpected('停止投屏失败', err));
        await closeTargetQuietly(session, tab.targetId);
      }
      if (tabs.size === 0) scheduleIdleShutdown();
    });
  }

  async function warmup() {
    if (disposed) return { ok: false };
    try {
      await ensureBrowser();
      scheduleIdleShutdown();
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  async function status() {
    const detected = await detectChrome();
    return {
      ok: true,
      available: Boolean(detected?.ok),
      executable: detected?.ok ? detected.executable : null,
      running: Boolean(browserSession && !browserSession.closed),
      pid: browserSession && !browserSession.closed ? browserSession.pid : null,
      tabCount: tabs.size,
      profileDir,
      ...(detected?.ok ? {} : { code: detected?.code || 'CHROME_NOT_FOUND', message: detected?.message || CHROME_NOT_FOUND_MESSAGE }),
    };
  }

  /** @type {Promise<void> | null} */ let disposePromise = null;
  async function dispose() {
    disposed = true;
    disposePromise ??= stopBrowser();
    await disposePromise;
  }

  return {
    profileDir,
    status,
    warmup,
    openTab,
    navigateTab,
    goBack,
    goForward,
    reloadTab,
    resizeTab,
    dispatchMouse,
    dispatchKey,
    insertText,
    closeTab,
    dispose,
    getTabCount: () => tabs.size,
    isRunning: () => Boolean(browserSession && !browserSession.closed),
  };
}
