import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUILTIN_FRAMES_SERVICE_ID,
  SYSTEM_RESERVED_SERVICE_IDS,
  flatServiceSubdomainLabel,
  isSystemReservedServiceId,
  parseFlatServiceSubdomainLabel,
  validServiceId,
} from '../src/board-subdomain.mjs';
import { liveSource } from '../src/live-budget.mjs';
import {
  SOURCE_KINDS,
  SURFACE_KINDS,
  isLiveWebLikeSource,
  normalizeBoardSurface,
  normalizeSurfaceKind,
} from '../src/surface-model.mjs';
import { effectiveEnum, validate, validateDocument } from '../src/validate.mjs';

test('canvas.schema accepts valid manual and figma frame sources without profile.json', async () => {
  const canvas = {
    schema: 'miyoo/0',
    title: 'Design Migration',
    scenes: [
      {
        id: 'home-hero',
        title: 'Home Hero',
        source: {
          kind: 'frame',
          frameId: 'frame-home-hero',
          path: 'frames/frame-home-hero.html',
          origin: 'manual',
        },
      },
      {
        id: 'checkout-figma',
        title: 'Checkout',
        source: {
          kind: 'frame',
          frameId: 'frame-checkout_v2',
          path: 'frames/frame-checkout_v2.html',
          origin: 'figma',
          figma: {
            fileKey: 'AbCdEf123456',
            nodeId: '12:34',
            fileName: 'Shop Mobile UI',
            importedAt: '2026-12-30T10:00:00Z',
          },
        },
      },
    ],
  };

  assert.deepEqual(validateDocument('canvas', canvas), []);
  const issues = await validate({ canvas });
  const errors = issues.filter(item => item.level === 'error');
  assert.deepEqual(errors, []);
  const unregistered = issues.filter(item => item.code === 'SERVICE_UNREGISTERED');
  assert.deepEqual(unregistered, []);
});

test('canvas.schema rejects invalid frameId, path traversal, and mismatched frameId/path', async () => {
  const invalidFrameIdCanvas = {
    schema: 'miyoo/0',
    scenes: [
      {
        id: 'bad-id',
        source: {
          kind: 'frame',
          frameId: '../canvas',
          path: 'frames/frame-ok12.html',
        },
      },
    ],
  };
  assert.ok(validateDocument('canvas', invalidFrameIdCanvas).length > 0);

  const traversalPathCanvas = {
    schema: 'miyoo/0',
    scenes: [
      {
        id: 'bad-path',
        source: {
          kind: 'frame',
          frameId: 'frame-safe1',
          path: 'frames/../canvas.json',
        },
      },
    ],
  };
  assert.ok(validateDocument('canvas', traversalPathCanvas).length > 0);

  const mismatchCanvas = {
    schema: 'miyoo/0',
    scenes: [
      {
        id: 'mismatch',
        source: {
          kind: 'frame',
          frameId: 'frame-alpha',
          path: 'frames/frame-beta.html',
        },
      },
    ],
  };
  assert.deepEqual(validateDocument('canvas', mismatchCanvas), []);
  const issues = await validate({ canvas: mismatchCanvas });
  assert.ok(issues.some(item => item.level === 'error' && item.code === 'FRAME_PATH_MISMATCH'));
});

test('BUILTIN_FRAMES_SERVICE_ID is blocked in user profile.json/canvas.services but allowed for system mounting', async () => {
  assert.equal(BUILTIN_FRAMES_SERVICE_ID, 'miyoo-frames');
  assert.equal(SYSTEM_RESERVED_SERVICE_IDS.has('miyoo-frames'), true);
  assert.equal(isSystemReservedServiceId('miyoo-frames'), true);
  assert.equal(validServiceId('miyoo-frames'), false);
  assert.equal(validServiceId('miyoo-frames', { allowSystem: true }), true);

  const flatLabel = flatServiceSubdomainLabel(BUILTIN_FRAMES_SERVICE_ID, 'demo-app');
  assert.equal(flatLabel, 'p--miyoo-frames--demo-app');
  assert.deepEqual(parseFlatServiceSubdomainLabel(flatLabel), {
    serviceId: 'miyoo-frames',
    slug: 'demo-app',
  });

  const issues = await validate({
    profile: {
      schema: 'miyoo/0',
      id: 'demo-app',
      services: [
        { id: 'miyoo-frames', origin: 'http://127.0.0.1:4000' },
      ],
    },
    canvas: {
      schema: 'miyoo/0',
      services: [
        { id: 'miyoo-frames', safeAreaMode: 'auto' },
      ],
      scenes: [],
    },
  }, { origin: 'local' });
  const reservedErrors = issues.filter(item => item.level === 'error' && item.code === 'SERVICE_ID_RESERVED');
  assert.equal(reservedErrors.length, 2);
});

test('surface-model and effectiveEnum handle frame while preserving SURFACE_KINDS compatibility', () => {
  assert.equal(SURFACE_KINDS.includes('frame'), false);
  assert.equal(SOURCE_KINDS.includes('frame'), true);
  assert.equal(normalizeSurfaceKind('frame'), 'web');
  assert.equal(effectiveEnum('source.kind', 'frame'), 'frame');
  assert.equal(effectiveEnum('source.kind', 'future-unknown-kind'), 'placeholder');

  const source = {
    kind: 'frame',
    frameId: 'frame-card-1',
    path: 'frames/frame-card-1.html',
    origin: 'manual',
  };
  assert.equal(isLiveWebLikeSource(source), true);
  const surface = normalizeBoardSurface({ id: 'b1', source });
  assert.equal(surface.kind, 'web');
  assert.equal(surface.sourceKind, 'frame');
  assert.equal(surface.unit, 'px');
  assert.equal(surface.route, 'frames/frame-card-1.html');
});

test('liveSource routes kind frame to builtin miyoo-frames service', () => {
  const services = new Map([
    [BUILTIN_FRAMES_SERVICE_ID, {
      id: BUILTIN_FRAMES_SERVICE_ID,
      proxy: true,
      proxyOrigin: 'http://miyoo-frames.demo.miyoo.localhost:47631',
      configHash: 'frames-v1',
    }],
  ]);

  const resolved = liveSource({
    id: 'board-frame-1',
    source: {
      kind: 'frame',
      frameId: 'frame-home-hero',
      path: 'frames/frame-home-hero.html',
    },
  }, services);

  assert.deepEqual(resolved, {
    url: 'http://miyoo-frames.demo.miyoo.localhost:47631/frames/frame-home-hero.html',
    bridgeOrigin: 'http://miyoo-frames.demo.miyoo.localhost:47631',
    configHash: 'frames-v1',
  });

  assert.equal(liveSource({
    id: 'board-frame-missing-svc',
    source: { kind: 'frame', frameId: 'frame-home-hero', path: 'frames/frame-home-hero.html' },
  }, new Map()), null);
});
