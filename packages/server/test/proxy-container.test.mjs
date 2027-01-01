import test from 'node:test';
import assert from 'node:assert/strict';
import { containerPayload, resolveProxyBoardContext } from '../src/domains/proxy-snapshot/proxy.mjs';

test('[代理] containerPayload + resolveProxyBoardContext：首帧按优先级自动推断 clientType 且不误注入浏览器/PC（#227）', () => {
  const service = {
    id: 'shop-web',
    proxyOrigin: 'http://shop.miyoo.localhost:47631',
    container: {
      kind: 'app',
      query: { client_type: '${clientType}' },
      bridge: {
        global: 'Bridge',
        handlers: {},
        legacy: { webkitHandler: 'webViewApp', nativeObject: 'AndroidApp', nativeMethod: 'postMessage', calls: {} },
      },
    },
  };
  const data = {
    canvas: {
      groups: [{ id: 'pad-group', defaults: { device: 'ipad-air-11' } }],
      scenes: [
        { id: 'infer-iphone', device: 'iphone-14', source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
        { id: 'infer-ipad', parent: 'pad-group', source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
        { id: 'infer-pixel', device: 'pixel-8', source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
        { id: 'infer-galaxy', device: 'galaxy-s24', source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
        { id: 'infer-phone', device: 'phone', source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
        { id: 'infer-tablet', device: 'tablet', source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
        { id: 'infer-host-override', device: 'iphone-14', context: { host: 'app-android' }, source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
        { id: 'infer-explicit-override', device: 'pixel-8', context: { host: 'app-android', clientType: 'ios' }, source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
        { id: 'infer-browser', device: 'iphone-14', context: { host: 'browser' }, source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
        { id: 'infer-pc', device: 'desktop', source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
      ],
    },
  };

  const payloadOf = (id, svc = service) => {
    const frame = resolveProxyBoardContext(data, svc, null, '/gz.html', null, id);
    return containerPayload(svc, frame.context, frame.isPc, frame.device);
  };

  assert.equal(payloadOf('infer-iphone')?.vars.clientType, 'ios');
  assert.equal(payloadOf('infer-ipad')?.vars.clientType, 'ios');
  assert.equal(payloadOf('infer-pixel')?.vars.clientType, 'android');
  assert.equal(payloadOf('infer-galaxy')?.vars.clientType, 'android');
  assert.equal(payloadOf('infer-phone')?.vars.clientType, 'ios');
  assert.equal(payloadOf('infer-tablet')?.vars.clientType, 'ios');
  assert.equal(payloadOf('infer-host-override')?.vars.clientType, 'android');
  assert.equal(payloadOf('infer-explicit-override')?.vars.clientType, 'ios');
  assert.equal(payloadOf('infer-browser'), null);
  assert.equal(payloadOf('infer-pc'), null);

  // 服务显式配置 defaults.clientType 时优先于设备机型推断，但仍低于 context.host 与 context.clientType
  const serviceWithDefault = {
    ...service,
    container: { ...service.container, defaults: { clientType: 'android' } },
  };
  assert.equal(payloadOf('infer-iphone', serviceWithDefault)?.vars.clientType, 'android');
  assert.equal(payloadOf('infer-explicit-override', serviceWithDefault)?.vars.clientType, 'ios');
});
