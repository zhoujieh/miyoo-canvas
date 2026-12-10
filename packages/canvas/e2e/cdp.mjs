import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function removeTempDir(directory) {
  try {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    console.warn(`警告：清理临时目录失败 ${directory}: ${error.message}`);
  }
}

export async function waitFor(probe, label, timeout = 3000) {
  const start = performance.now();
  do {
    const result = await probe();
    if (result) return result;
    await delay(25);
  } while (performance.now() - start < timeout);
  throw new Error('等待超时：' + label);
}

async function chromePath() {
  const candidates = [process.env.MIYOO_CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean);
  for (const executable of candidates) {
    try { await access(executable); return executable; } catch { /* 尝试下一安装位置。 */ }
  }
  throw new Error('请用 MIYOO_CHROME 指定 Chrome 或 Chromium 可执行文件');
}

const special = {
  Escape: ['Escape', 27], Tab: ['Tab', 9], Enter: ['Enter', 13], F10: ['F10', 121],
  ContextMenu: ['ContextMenu', 93], ArrowUp: ['ArrowUp', 38], ArrowDown: ['ArrowDown', 40],
  Home: ['Home', 36], End: ['End', 35], Delete: ['Delete', 46], Backspace: ['Backspace', 8],
  ' ': ['Space', 32], '?': ['Slash', 191], '=': ['Equal', 187], '+': ['Equal', 187],
  '-': ['Minus', 189], '−': ['Minus', 189], '.': ['Period', 190], '0': ['Digit0', 48],
};

export async function withBrowser(profile, run) {
  const chrome = spawn(await chromePath(), [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: 'ignore' });
  const exited = once(chrome, 'exit');
  let socket;
  let closeBrowser;
  try {
    const port = await waitFor(async () => {
      if (chrome.exitCode !== null) throw new Error('Chrome 提前退出：' + chrome.exitCode);
      return (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0];
    }, 'Chrome CDP 端口', 8000);
    const [page] = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    const pending = new Map();
    const events = new Map();
    const pageErrors = [];
    const consoleIssues = [];
    const networkRequests = [];
    let serial = 0;
    socket.addEventListener('message', ({ data }) => {
      const result = JSON.parse(data);
      if (result.method === 'Network.requestWillBeSent') networkRequests.push(result.params.request.url);
      if (result.method === 'Runtime.exceptionThrown') pageErrors.push(result.params.exceptionDetails.exception?.description);
      if (result.method === 'Runtime.consoleAPICalled' && ['warning', 'error'].includes(result.params.type)) {
        consoleIssues.push({ source: 'console', text: result.params.args.map(arg => arg.value ?? arg.description).join(' ') });
      }
      if (result.method === 'Log.entryAdded' && ['warning', 'error'].includes(result.params.entry.level)) {
        consoleIssues.push(result.params.entry);
      }
      events.get(result.method)?.(result.params);
      const entry = pending.get(result.id);
      if (!entry) return;
      pending.delete(result.id);
      clearTimeout(entry.timer);
      if (result.error) entry.reject(new Error(result.error.message));
      else entry.resolve(result.result);
    });
    function call(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        const id = ++serial;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('CDP 超时：' + method));
        }, 8000);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ id, method, params, sessionId }));
      });
    }
    closeBrowser = () => call('Browser.close').catch(() => {});
    async function evaluate(fn, ...args) {
      const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
      const reply = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
      return reply.result.value;
    }
    const query = selector => evaluate(sel => Boolean(document.querySelector(sel)), selector);
    const wait = selector => waitFor(() => query(selector), selector);
    const focus = selector => evaluate(sel => document.querySelector(sel).focus({ preventScroll: true }), selector);
    const text = selector => evaluate(sel => document.querySelector(sel)?.textContent, selector);
    const mouse = (type, x, y, button = 'left', buttons = 0) =>
      call('Input.dispatchMouseEvent', { type, x, y, button, buttons, clickCount: 1 });
    const point = selector => evaluate(sel => {
      const node = document.querySelector(sel);
      if (!node) return;
      node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const bounds = node.getBoundingClientRect();
      return [bounds.x + bounds.width / 2, bounds.y + bounds.height / 2];
    }, selector);
    async function clickAt(x, y, button = 'left') {
      await mouse('mouseMoved', x, y, 'none');
      await mouse('mousePressed', x, y, button, button === 'right' ? 2 : 1);
      await mouse('mouseReleased', x, y, button);
    }
    async function click(selector, button) {
      await wait(selector);
      await waitFor(() => evaluate(sel => {
        const node = document.querySelector(sel);
        if (!node) return false;
        const plane = node.closest('.workspace')?.querySelector('.canvas-plane');
        if (plane?.hasAttribute('data-camera-moving') && node.closest('.canvas-board, .desktop-panel')) return false;
        for (let parent = node; parent; parent = parent.parentElement) {
          if (parent.getAnimations().some(animation => animation.playState === 'running' &&
            (animation.transitionProperty === 'transform' ||
              animation.effect?.getKeyframes().some(frame => Object.hasOwn(frame, 'transform'))))) return false;
        }
        return true;
      }, selector), selector + ' 坐标稳定');
      await clickAt(...await point(selector), button);
    }
    async function keyEvent(key, modifiers = 0, type = 'rawKeyDown') {
      const [code, windowsVirtualKeyCode] = special[key] ?? ['Key' + key.toUpperCase(), key.toUpperCase().charCodeAt(0)];
      const text = !(modifiers & 7) ? (key === 'Enter' ? '\r' : key.length === 1 ? key : undefined) : undefined;
      await call('Input.dispatchKeyEvent', { type: text && type === 'rawKeyDown' ? 'keyDown' : type, key, code,
        modifiers, windowsVirtualKeyCode, ...(type !== 'keyUp' && text ? { text, unmodifiedText: text } : {}) });
    }
    async function key(key, modifiers) {
      await keyEvent(key, modifiers);
      await keyEvent(key, modifiers, 'keyUp');
    }
    const insert = text => call('Input.insertText', { text });
    async function fill(selector, value) {
      await focus(selector);
      await evaluate(sel => document.querySelector(sel).select(), selector);
      await insert(value);
    }
    async function shot(file, clip) {
      await delay(150);
      const { data } = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, clip });
      await writeFile(file, Buffer.from(data, 'base64'));
    }
    await call('Runtime.enable');
    await call('Page.enable');
    await call('Emulation.setDeviceMetricsOverride', { width: 1520, height: 980, deviceScaleFactor: 1, mobile: false });
    try {
      const on = (method, listener) => { events.set(method, listener); return () => events.delete(method); };
      await run({ call, on, evaluate, query, wait, focus, text, mouse, point, click, clickAt, keyEvent, key, insert, fill, shot, consoleIssues, networkRequests });
      assert.deepEqual(pageErrors, [], '浏览器运行时错误');
    } catch (error) {
      if (pageErrors.length) console.error(pageErrors.join('\n'));
      throw error;
    }
  } finally {
    if (socket?.readyState === WebSocket.OPEN && closeBrowser) {
      await Promise.race([closeBrowser(), delay(1000)]);
    }
    socket?.close();
    if (chrome.exitCode === null) chrome.kill('SIGTERM');
    await Promise.race([exited, delay(3000)]);
    if (chrome.exitCode === null) {
      chrome.kill('SIGKILL');
      await exited;
    }
  }
}
