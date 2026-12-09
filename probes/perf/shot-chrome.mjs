// 缩略图来源探针：用本机 Chrome（无头）+ CDP 截图。纯 Node 内置（全局 WebSocket/fetch），无依赖。
// 用法：node shot-chrome.mjs [页面数=30] [并发=4]，或 node shot-chrome.mjs --cookie-check
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const cookieCheck = process.argv[2] === '--cookie-check';
const N = Number(process.argv[2] || 30), CONC = Number(process.argv[3] || 4);
const BASE = 'http://p.canvas.localhost:47720/page/';
const out = path.join(tmpdir(), 'miyoo-s1-shots');
if (!cookieCheck) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out);
}
const prof = mkdtempSync(path.join(tmpdir(), 'miyoo-s1-prof-'));
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(1); };

// 1) 一次性命令行截图（冷启动，每张一个进程）
const cold = [];
for (let i = 0; !cookieCheck && i < 3; i++) {
  const t = performance.now();
  execFileSync(CHROME, ['--headless=new', '--disable-gpu', `--user-data-dir=${prof}-cold${i}`, `--screenshot=${out}/cold${i}.png`, '--window-size=390,844', '--hide-scrollbars', BASE + i], { stdio: 'ignore', timeout: 60000 });
  cold.push(performance.now() - t);
}
if (!cookieCheck) console.log('一次性命令行截图（冷启动）ms:', cold.map(x => Math.round(x)).join(', '));

// 2) 常驻无头 Chrome + CDP
const t0 = performance.now();
const proc = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${prof}`, '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise((res, rej) => {
  let buf = ''; proc.stderr.on('data', d => { buf += d; const m = buf.match(/ws:\/\/[^\s]+/); if (m) res(m[0]); });
  setTimeout(() => rej(new Error('no ws url')), 20000);
});
const bootMs = performance.now() - t0;
const ws = new WebSocket(wsUrl); await new Promise(r => ws.addEventListener('open', r));
let id = 0; const pend = new Map(), evs = [];
ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } else evs.forEach(f => f(m)); });
const send = (method, params = {}, sessionId) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });

async function shot(i) {
  const t = performance.now();
  const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank' });
  const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false }, sessionId);
  const loaded = new Promise(r => { const f = m => { if (m.sessionId === sessionId && m.method === 'Page.loadEventFired') { evs.splice(evs.indexOf(f), 1); r(); } }; evs.push(f); });
  await send('Page.navigate', { url: BASE + i }, sessionId); await loaded;
  if (cookieCheck) {
    const { result } = await send('Runtime.evaluate', {
      expression: `({
        pageLoaded: location.href === ${JSON.stringify(BASE + i)} && document.querySelector('header')?.textContent === '板 ${i}',
        probeVisible: document.cookie.split(';').some(entry => entry.trim().startsWith('probe='))
      })`,
      returnByValue: true,
    }, sessionId);
    await send('Target.closeTarget', { targetId });
    if (!result?.result?.value?.pageLoaded) throw new Error('无头 Chrome 未加载预期的合成页');
    return result.result.value;
  }
  const r = await send('Page.captureScreenshot', { format: 'jpeg', quality: 70 }, sessionId);
  await send('Target.closeTarget', { targetId });
  const buf = Buffer.from(r.result.data, 'base64'); if (i < 3) writeFileSync(`${out}/cdp${i}.jpg`, buf);
  return { ms: performance.now() - t, bytes: buf.length };
}
try {
  if (cookieCheck) {
    console.log(JSON.stringify({ cookieName: 'probe', ...await shot(0) }));
  } else {
    const lat = [], sizes = []; let next = 0; const tAll = performance.now();
    await Promise.all(Array.from({ length: CONC }, async () => { while (next < N) { const i = next++; const r = await shot(i); lat.push(r.ms); sizes.push(r.bytes); } }));
    const total = performance.now() - tAll;
    const jpegAvgKiB = sizes.reduce((sum, size) => sum + size, 0) / sizes.length / 1024;
    console.log(JSON.stringify({ chromeBootMs: Math.round(bootMs), pages: N, concurrency: CONC, perShotP50: pct(lat, .5), perShotP95: pct(lat, .95), totalMs: Math.round(total), shotsPerSec: +(N / (total / 1000)).toFixed(1), jpegAvgKB: Math.round(jpegAvgKiB), jpegAvgKiB: +jpegAvgKiB.toFixed(2) }));
    console.log('样图目录:', out);
  }
} finally {
  proc.kill(); await new Promise(r => setTimeout(r, 500)); rmSync(prof, { recursive: true, force: true });
  for (let i = 0; i < cold.length; i++) rmSync(`${prof}-cold${i}`, { recursive: true, force: true });
}
process.exit(0);
