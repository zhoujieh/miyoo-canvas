import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDomainServiceContainer,
  defineDomain,
} from '../src/domains/service-container.mjs';

test('[业务] DomainServiceContainer：默认 lazy 按需首次实例化，显式 lazy:false 启动即激活', async () => {
  const events = [];
  const d1 = defineDomain({
    id: 'alpha',
    serverServices: {
      eagerSvc: {
        lazy: false,
        create: ctx => {
          events.push(`create:eager:${ctx.envTag}`);
          return { kind: 'eager' };
        },
      },
      lazySvc: {
        create: () => {
          events.push('create:lazy');
          return { kind: 'lazy' };
        },
      },
      neverUsedSvc: {
        create: () => {
          events.push('create:never');
          return { kind: 'never' };
        },
      },
    },
    projectServices: {
      projState: ctx => {
        events.push(`create:proj:${ctx.meta.slug}`);
        return { slug: ctx.meta.slug, parentKind: ctx.get('lazySvc').kind };
      },
    },
  });

  const container = createDomainServiceContainer([d1], { envTag: 'dev' });
  assert.deepEqual(events, ['create:eager:dev']);
  assert.equal(container.isActivated('eagerSvc'), true);
  assert.equal(container.isActivated('lazySvc'), false);
  assert.equal(container.isActivated('neverUsedSvc'), false);

  const metaA = { slug: 'proj-a', projectDir: '/tmp/miyoo-proj-a' };
  assert.equal(container.isProjectServiceActivated(metaA, 'projState'), false);

  const stateA = container.getProjectService(metaA, 'projState');
  assert.equal(stateA.slug, 'proj-a');
  assert.equal(stateA.parentKind, 'lazy');
  assert.equal(container.isActivated('lazySvc'), true);
  assert.equal(container.isActivated('neverUsedSvc'), false);
  assert.equal(container.getProjectService(metaA, 'projState'), stateA);
  assert.deepEqual(events, ['create:eager:dev', 'create:proj:proj-a', 'create:lazy']);

  await container.dispose();
  assert.equal(events.includes('create:never'), false, '未激活的 lazy 服务在 dispose 时绝不实例化');
});

test('[隔离] DomainServiceContainer：onProjectUnload 逆序清理当前项目服务并逆序广播已激活全局服务，不误伤其他项目', async () => {
  const trace = [];
  const domain = defineDomain({
    id: 'lifecycle',
    serverServices: {
      srvBase: {
        create: () => ({ id: 'srvBase' }),
        onProjectUnload: (_svc, meta) => { trace.push(`srvBase:unload:${meta.slug}`); },
        dispose: () => { trace.push('srvBase:dispose'); },
      },
      srvUpper: {
        create: ctx => {
          ctx.get('srvBase');
          return { id: 'srvUpper' };
        },
        onProjectUnload: (_svc, meta) => { trace.push(`srvUpper:unload:${meta.slug}`); },
        dispose: () => { trace.push('srvUpper:dispose'); },
      },
      srvDormant: {
        create: () => {
          trace.push('srvDormant:create');
          return {};
        },
        onProjectUnload: () => { trace.push('srvDormant:unload'); },
      },
    },
    projectServices: {
      pFirst: {
        create: ctx => ({ slug: ctx.meta.slug }),
        onProjectUnload: (svc, meta) => { trace.push(`pFirst:unload:${svc.slug}:${meta.slug}`); },
        dispose: svc => { trace.push(`pFirst:dispose:${svc.slug}`); },
      },
      pSecond: {
        create: ctx => {
          ctx.getProjectService('pFirst');
          return { slug: ctx.meta.slug };
        },
        onProjectUnload: (svc, meta) => { trace.push(`pSecond:unload:${svc.slug}:${meta.slug}`); },
        dispose: svc => { trace.push(`pSecond:dispose:${svc.slug}`); },
      },
    },
  });

  const container = createDomainServiceContainer([domain]);
  container.get('srvUpper');
  const metaA = { slug: 'a', projectDir: '/tmp/miyoo-a' };
  const metaB = { slug: 'b', projectDir: '/tmp/miyoo-b' };
  const secondA1 = container.getProjectService(metaA, 'pSecond');
  const secondB1 = container.getProjectService(metaB, 'pSecond');

  await container.unloadProject(metaA);
  assert.equal(container.isProjectServiceActivated(metaA, 'pSecond'), false);
  assert.equal(container.isProjectServiceActivated(metaB, 'pSecond'), true);
  assert.equal(container.getProjectService(metaB, 'pSecond'), secondB1);
  assert.deepEqual(trace, [
    'pSecond:unload:a:a',
    'pSecond:dispose:a',
    'pFirst:unload:a:a',
    'pFirst:dispose:a',
    'srvUpper:unload:a',
    'srvBase:unload:a',
  ]);

  const secondA2 = container.getProjectService(metaA, 'pSecond');
  assert.notEqual(secondA2, secondA1, '卸载后再次访问应创建全新项目服务实例');
  await container.dispose();
});

test('[业务] DomainServiceContainer：拓扑逆序 dispose + Promise.allSettled 异常隔离 + onIdleTick 巡检与循环依赖拦截', async () => {
  const order = [];
  const capturedErrors = [];
  const dA = defineDomain({
    id: 'core',
    serverServices: {
      db: {
        create: () => ({ open: true }),
        onIdleTick: (_svc, now) => { order.push(`idle:db:${now}`); },
        dispose: async () => {
          order.push('dispose:db');
        },
      },
      brokenPeer: {
        create: () => ({}),
        onIdleTick: () => { throw new Error('idle-boom'); },
        dispose: async () => {
          order.push('dispose:brokenPeer');
          throw new Error('dispose-boom');
        },
      },
      app: {
        create: ctx => {
          ctx.get('db');
          ctx.get('brokenPeer');
          return {};
        },
        dispose: async () => {
          order.push('dispose:app');
        },
      },
      cycleA: {
        create: ctx => ctx.get('cycleB'),
      },
      cycleB: {
        create: ctx => ctx.get('cycleA'),
      },
    },
  });

  const container = createDomainServiceContainer([dA], {
    onError: (scope, err) => capturedErrors.push(`${scope}:${err.message}`),
  });
  assert.throws(() => container.get('cycleA'), /循环依赖/);

  container.get('app');
  await container.idleTick(12345);
  assert.deepEqual(order, ['idle:db:12345']);
  assert.equal(capturedErrors.some(item => item.includes('idleTick:idle-boom')), true);

  await container.dispose();
  // app 依赖 db 与 brokenPeer（拓扑层级更高），必须先于二者完成回收；brokenPeer 抛错不阻断 db 回收
  assert.equal(order[1], 'dispose:app');
  assert.equal(order.includes('dispose:brokenPeer'), true);
  assert.equal(order.includes('dispose:db'), true);
  assert.equal(capturedErrors.some(item => item.includes('dispose:dispose-boom')), true);
  assert.throws(() => container.get('db'), /已销毁/);
});
