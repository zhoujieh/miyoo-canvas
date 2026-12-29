import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { start } from '../../server/src/server.mjs';
import { normalizeContextPatch } from '../src/tools/board-context.mjs';
import { cleanAnonEnv, launch, schemaV0Fixture as fixture } from './helpers/mcp-server-harness.mjs';

test('[MCP] normalizeContextPatch 支持写入、校验拒绝与清除 context.safeAreaAdapt', () => {
  const valid = normalizeContextPatch(undefined, {
    safeAreaMode: 'cover',
    safeAreaAdapt: {
      rules: [{ selector: '.nav-bar', edge: 'top', mode: 'padding', base: 8 }],
      css: '.footer { padding-bottom: var(--miyoo-safe-bottom, 0px) !important; }',
    },
  });
  assert.deepEqual(valid, {
    safeAreaMode: 'cover',
    safeAreaAdapt: {
      rules: [{ selector: '.nav-bar', edge: 'top', mode: 'padding', base: 8 }],
      css: '.footer { padding-bottom: var(--miyoo-safe-bottom, 0px) !important; }',
    },
  });

  assert.throws(
    () => normalizeContextPatch(valid, { safeAreaAdapt: { css: 'body { background: url(https://x.test/a.png); }' } }),
    /url\(\)/i,
  );
  assert.throws(
    () => normalizeContextPatch(valid, { safeAreaAdapt: { rules: [{ selector: '.a;color:red', edge: 'top', mode: 'padding' }] } }),
    /selector/i,
  );

  const cleared = normalizeContextPatch(valid, { safeAreaAdapt: null });
  assert.deepEqual(cleared, { safeAreaMode: 'cover' });
});

test('[MCP] miyoo_upsert_board 支持写入、安全拦截与清除 context.safeAreaAdapt', { timeout: 12000 }, async t => {
  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-adapt-'));
  const miyooHome = await mkdtemp(path.join(tmpdir(), 'miyoo-home-mcp-adapt-'));
  await cp(fixture, project, { recursive: true });
  const app = await start({ project, port: 0, miyooHome });
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
    await Promise.all([
      rm(project, { recursive: true, force: true }),
      rm(miyooHome, { recursive: true, force: true }),
    ]);
  });
  const c = launch(t, ['--project', project, '--server', app.origin], { ...cleanAnonEnv(), MIYOO_HOME: miyooHome });
  await c.rpc('initialize', { protocolVersion: '2025-03-26' });
  c.notification('notifications/initialized');

  const okWrite = await c.rpc('tools/call', {
    name: 'miyoo_upsert_board',
    arguments: {
      boardId: 'adapt-demo',
      title: 'Adapt Demo',
      source: { kind: 'placeholder' },
      context: {
        safeAreaMode: 'cover',
        safeAreaAdapt: {
          rules: [{ selector: '.top-bar', edge: 'top', mode: 'height-add', base: 44 }],
        },
      },
    },
  });
  assert.notEqual(okWrite.result?.isError, true, JSON.stringify(okWrite));

  const badWrite = await c.rpc('tools/call', {
    name: 'miyoo_upsert_board',
    arguments: {
      boardId: 'adapt-demo',
      context: {
        safeAreaAdapt: { css: '@import "https://evil.example/a.css";' },
      },
    },
  });
  assert.equal(badWrite.result?.isError, true);

  const canvasAfterWrite = JSON.parse(await readFile(path.join(project, 'canvas/canvas.json'), 'utf8'));
  const board1 = canvasAfterWrite.scenes.find(s => s.id === 'adapt-demo');
  assert.deepEqual(board1.context.safeAreaAdapt, {
    rules: [{ selector: '.top-bar', edge: 'top', mode: 'height-add', base: 44 }],
  });

  const clearWrite = await c.rpc('tools/call', {
    name: 'miyoo_upsert_board',
    arguments: {
      boardId: 'adapt-demo',
      context: { safeAreaAdapt: null },
    },
  });
  assert.notEqual(clearWrite.result?.isError, true, JSON.stringify(clearWrite));

  const canvasAfterClear = JSON.parse(await readFile(path.join(project, 'canvas/canvas.json'), 'utf8'));
  const board2 = canvasAfterClear.scenes.find(s => s.id === 'adapt-demo');
  assert.equal(board2.context.safeAreaAdapt, undefined);
});
