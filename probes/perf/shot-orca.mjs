// 对比 Orca 新建标签和复用标签的截图耗时。运行前请让 Orca 窗口保持在前台。
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';

const base = 'http://p.canvas.localhost:47720/page/';
const cli = process.env.ORCA_CLI_COMMAND || 'orca';
const elapsed = start => Math.round(performance.now() - start);
const url = i => base + i;

function orca(...args) {
  const response = JSON.parse(execFileSync(cli, [...args, '--json'], { encoding: 'utf8', timeout: 30000 }));
  if (!response.ok) throw new Error(JSON.stringify(response.error));
  return response.result;
}

function requireForeground() {
  const front = execFileSync('lsappinfo', ['front'], { encoding: 'utf8' }).trim();
  const info = execFileSync('lsappinfo', ['info', '-only', 'bundleid', front], { encoding: 'utf8' });
  if (!info.includes('bundleID="com.stablyai.orca"')) throw new Error('请把 Orca 窗口切到前台');
}

function create(i) {
  return orca('tab', 'create', '--url', url(i), '--worktree', 'active', '--focus').browserPageId;
}

function close(page) {
  orca('tab', 'close', '--page', page);
}

function capture(page, i, start) {
  orca('wait', '--page', page, '--fn',
    `location.href === ${JSON.stringify(url(i))}
      && document.readyState === 'complete' && document.visibilityState === 'visible'
      && document.title.endsWith(' ok${i}')`, '--timeout', '10000');
  const screenshot = orca('screenshot', '--page', page, '--format', 'jpeg');
  const ms = elapsed(start);
  requireForeground();
  return { ms, screenshot };
}

function describe(mode, i, shot, closeMs) {
  const { screenshot, ms } = shot;
  const { path } = screenshot;
  if (!path) throw new Error(`截图结果缺少路径：${JSON.stringify(screenshot)}`);
  const metadata = execFileSync('sips', ['-g', 'format', '-g', 'pixelWidth', '-g', 'pixelHeight', path], { encoding: 'utf8' });
  const width = Number(metadata.match(/pixelWidth: (\d+)/)?.[1]);
  const height = Number(metadata.match(/pixelHeight: (\d+)/)?.[1]);
  if (!width || !height || !metadata.includes('format: jpeg')) throw new Error('截图格式或尺寸不符合预期');
  console.log(JSON.stringify({ mode, page: i, ms, closeMs, width, height, bytes: statSync(path).size }));
}

for (let i = 0; i < 10; i++) {
  requireForeground();
  const start = performance.now();
  const page = create(i);
  let shot;
  let closeMs;
  try {
    orca('tab', 'show', '--page', page);
    shot = capture(page, i, start);
  } finally {
    const closeStart = performance.now();
    close(page);
    closeMs = elapsed(closeStart);
  }
  describe('新建', i, shot, closeMs);
}

const page = create(9);
try {
  orca('tab', 'show', '--page', page);
  orca('wait', '--page', page, '--load', 'load');
  for (let i = 0; i < 10; i++) {
    requireForeground();
    const start = performance.now();
    orca('eval', '--page', page, '--expression', `location.href = ${JSON.stringify(url(i))}`);
    describe('复用', i, capture(page, i, start));
  }
} finally {
  close(page);
}
