import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MIN_NODE_VERSION,
  checkNodeVersion,
  formatNodeVersionError,
  isSupportedNodeVersion,
  parseNodeVersion,
} from './check-node-version.mjs';

const scriptPath = fileURLToPath(new URL('./check-node-version.mjs', import.meta.url));

test('parseNodeVersion 与 isSupportedNodeVersion 正确判定最低版本 >=22.13.0', () => {
  assert.deepEqual(parseNodeVersion('v24.19.0'), { major: 24, minor: 19, patch: 0 });
  assert.deepEqual(parseNodeVersion('22.13.0'), { major: 22, minor: 13, patch: 0 });
  assert.equal(parseNodeVersion('invalid'), null);

  assert.equal(isSupportedNodeVersion('v24.19.0'), true);
  assert.equal(isSupportedNodeVersion('v22.13.0'), true);
  assert.equal(isSupportedNodeVersion('v22.12.9'), false);
  assert.equal(isSupportedNodeVersion('v20.20.2'), false);
  assert.equal(isSupportedNodeVersion('v18.19.0'), false);
  assert.equal(isSupportedNodeVersion(''), false);
});

test('版本过低时返回退出码 1 并输出包含当前版本、要求版本与切换方式的中文报错', () => {
  const messages = [];
  const code = checkNodeVersion('v20.20.2', msg => messages.push(msg));
  assert.equal(code, 1);
  assert.equal(messages.length, 1);
  assert.equal(messages[0], formatNodeVersionError('v20.20.2'));
  assert.match(messages[0], /v20\.20\.2/);
  assert.match(messages[0], new RegExp(MIN_NODE_VERSION.replace(/\./g, '\\.')));
  assert.match(messages[0], /nvm use/);
  assert.match(messages[0], /\.nvmrc/);

  const okMessages = [];
  assert.equal(checkNodeVersion('v24.19.0', msg => okMessages.push(msg)), 0);
  assert.equal(okMessages.length, 0);
});

test('CLI 直接运行在当前 Node 24 下退出码为 0', () => {
  const out = execFileSync(process.execPath, [scriptPath], { encoding: 'utf8' });
  assert.equal(out, '');
});
