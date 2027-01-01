import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import test from 'node:test';
import { handleOpenExternal } from '../src/domains/kernel/open-external.mjs';

const origin = 'http://miyoo.localhost:43123';

function request(body, headers = {}, method = 'POST') {
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    headers: { host: new URL(origin).host, origin, 'content-type': 'application/json', ...headers }, method,
  });
}

function launcher(event = 'close', result = 0) {
  const calls = [];
  return {
    calls,
    launch(...args) {
      calls.push(args);
      const child = new EventEmitter();
      queueMicrotask(() => child.emit(event, result));
      return child;
    },
  };
}

test('[业务] 按平台打开服务自身的画布和合法场景', async () => {
  const url = origin + '/?scene=Flow-1_a.b';
  for (const [platform, command, args] of [
    ['darwin', 'open', [url]],
    ['linux', 'xdg-open', [url]],
    ['win32', 'cmd.exe', ['/d', '/c', 'start', '""', url]],
  ]) {
    const fake = launcher();
    assert.deepEqual(await handleOpenExternal(request({ scene: 'Flow-1_a.b' }), origin, { platform, ...fake }),
      { status: 200, body: { ok: true } });
    assert.deepEqual(fake.calls, [[command, args, {
      shell: false, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: platform === 'win32',
    }]]);
  }
});

test('[鉴权] 拒绝跨源、缺少 Origin、错误 Host、非 POST 和任意 URL', async () => {
  const fake = launcher();
  for (const [input, status] of [
    [request({}, { origin: 'http://elsewhere.localhost' }), 403],
    [request({}, { origin: undefined }), 403],
    [request({}, { host: 'proxy.miyoo.localhost:43123' }), 421],
    [request({}, {}, 'GET'), 405],
    [request({ url: 'http://elsewhere.localhost' }), 400],
  ]) {
    assert.equal((await handleOpenExternal(input, origin, { ...fake, platform: 'linux' })).status, status);
  }
  assert.deepEqual(fake.calls, []);
});

test('[业务] 忽略非法或空场景，只打开画布根地址', async () => {
  for (const scene of ['bad&extra=1', 'valid\n', '//elsewhere.localhost', '', undefined, 1]) {
    const fake = launcher();
    assert.equal((await handleOpenExternal(request({ scene }), origin, { ...fake, platform: 'linux' })).status, 200);
    assert.deepEqual(fake.calls[0][1], [origin + '/']);
  }
});

test('[业务] 命令启动失败或退出失败时返回明确错误', async () => {
  for (const [event, result, message] of [['error', Object.assign(new Error(), { code: 'ENOENT' }), /ENOENT/],
    ['close', 1, /退出码 1/]]) {
    const fake = launcher(event, result);
    const reply = await handleOpenExternal(request({}), origin, { ...fake, platform: 'linux' });
    assert.equal(reply.status, 502);
    assert.match(reply.body.message, message);
  }
});
