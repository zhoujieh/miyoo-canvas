import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkBridgeContract } from './check-bridge-contract.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function createRepoFixture() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'miyoo-bridge-contract-'));
  cpSync(path.join(repoRoot, 'packages/server/src/bridge'), path.join(tmp, 'packages/server/src/bridge'), { recursive: true });
  cpSync(path.join(repoRoot, 'packages/server/src/frame-loader.mjs'), path.join(tmp, 'packages/server/src/frame-loader.mjs'));
  cpSync(path.join(repoRoot, 'packages/server/src/board-snapshots.mjs'), path.join(tmp, 'packages/server/src/board-snapshots.mjs'));
  cpSync(path.join(repoRoot, 'packages/canvas/src'), path.join(tmp, 'packages/canvas/src'), { recursive: true });
  return tmp;
}

test('[守卫] 当前仓库通过 bridge-contract 静态契约门禁', () => {
  const result = checkBridgeContract(repoRoot);
  assert.equal(result.ok, true, result.errors.join('\n'));
  assert.ok(result.stats.usedRequestCount >= 15);
});

test('[守卫] 反向拦截：画板侧硬编码请求指令会被拦截', () => {
  const tmp = createRepoFixture();
  try {
    const target = path.join(tmp, 'packages/canvas/src/board/board-bridge.jsx');
    writeFileSync(target, `${readFileSync(target, 'utf8')}\nrequest('rogue-command');\n`);
    const result = checkBridgeContract(tmp);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(err => err.includes("硬编码了请求指令 'rogue-command'")));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[守卫] 反向拦截：桥源码发送未登记消息类型与 board-bridge 硬编码通道会被拦截', () => {
  const tmp = createRepoFixture();
  try {
    const bridgeDir = path.join(tmp, 'packages/server/src/bridge');
    const firstBridge = readdirSync(bridgeDir).filter(f => f.endsWith('.js')).sort()[0];
    const bridgeFile = path.join(bridgeDir, firstBridge);
    writeFileSync(bridgeFile, `${readFileSync(bridgeFile, 'utf8')}\nsignal('rogue-unregistered-event');\n`);
    const boardBridge = path.join(tmp, 'packages/canvas/src/board/board-bridge.jsx');
    writeFileSync(boardBridge, `${readFileSync(boardBridge, 'utf8')}\nconst ch = 'miyoo-bridge/1';\n`);
    const result = checkBridgeContract(tmp);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(err => err.includes('rogue-unregistered-event')));
    assert.ok(result.errors.some(err => err.includes('board-bridge.jsx 禁止硬编码通道字符串')));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
