import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TOOL_ORDER, toolRegistry } from '../src/tool-registry.mjs';
import { handleFigmaTool } from '../src/tools/figma.mjs';

function createStubFigmaFetch() {
  return async (/** @type {string | URL} */ rawUrl) => {
    const url = String(rawUrl);
    if (url.includes('/v1/files/AbCdEf123456?depth=2')) {
      return new Response(JSON.stringify({
        name: 'Demo Design',
        document: {
          id: '0:0',
          type: 'DOCUMENT',
          children: [
            {
              id: '1:2',
              name: 'Home Page',
              type: 'CANVAS',
              children: [
                { id: '10:1', name: 'Hero Frame', type: 'FRAME' },
              ],
            },
          ],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/v1/files/AbCdEf123456/nodes')) {
      return new Response(JSON.stringify({
        name: 'Demo Design',
        nodes: {
          '1:2': {
            document: {
              id: '1:2',
              name: 'Home Page',
              type: 'CANVAS',
              children: [
                {
                  id: '10:1',
                  name: 'Hero Frame',
                  type: 'FRAME',
                  absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 812 },
                  fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }],
                  children: [
                    {
                      id: '10:2',
                      name: 'Title',
                      type: 'TEXT',
                      characters: 'Hello MiYoo',
                      absoluteBoundingBox: { x: 24, y: 40, width: 200, height: 32 },
                      style: { fontSize: 20, fontWeight: 600 },
                      fills: [{ type: 'SOLID', color: { r: 0.1, g: 0.1, b: 0.1, a: 1 } }],
                    },
                  ],
                },
              ],
            },
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ err: 'not found' }), { status: 404 });
  };
}

test('miyoo_import_figma is registered in TOOL_ORDER and toolRegistry', () => {
  assert.ok(TOOL_ORDER.includes('miyoo_import_figma'));
  assert.ok(toolRegistry.has('miyoo_import_figma'));
});

test('miyoo_import_figma supports inspect and offline deterministic HTML import', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'miyoo-mcp-figma-'));
  const projectDir = path.join(tmpDir, 'proj');
  const miyooHome = path.join(tmpDir, 'miyoo-home');
  try {
    await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
    await mkdir(miyooHome, { recursive: true, mode: 0o700 });
    await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
      schema: 'miyoo/0',
      title: 'Demo',
      scenes: [],
      groups: [],
      links: [],
    }), 'utf8');
    await writeFile(path.join(projectDir, 'canvas', 'layout.json'), JSON.stringify({
      schema: 'miyoo/0',
      nodes: {},
    }), 'utf8');
    await writeFile(path.join(miyooHome, 'figma.json'), JSON.stringify({
      token: 'figd_test_token_1234567890',
      account: { handle: 'jee.zhou' },
    }), { mode: 0o600 });

    const ctx = {
      project: projectDir,
      origin: null,
      miyooHomeDir: miyooHome,
      runSerializedWrite: (/** @type {() => Promise<any>} */ fn) => fn(),
      figmaFetchImpl: createStubFigmaFetch(),
      figmaSleepImpl: async () => {},
    };

    const inspected = await handleFigmaTool('miyoo_import_figma', {
      url: 'https://www.figma.com/design/AbCdEf123456/Demo-Design',
      action: 'inspect',
    }, /** @type {any} */ (ctx));
    assert.equal(inspected.ok, true);
    assert.equal(inspected.action, 'inspect');
    assert.equal(inspected.fileKey, 'AbCdEf123456');
    assert.equal(inspected.pages.length, 1);

    const imported = await handleFigmaTool('miyoo_import_figma', {
      url: 'https://www.figma.com/design/AbCdEf123456/Demo-Design',
    }, /** @type {any} */ (ctx));
    assert.equal(imported.ok, true);
    assert.equal(imported.action, 'import');
    assert.equal(imported.via, 'local');
    assert.equal(imported.createdSceneIds.length, 1);
    assert.equal(imported.createdBoardIds.length, 1);

    const canvasDoc = JSON.parse(await readFile(path.join(projectDir, 'canvas', 'canvas.json'), 'utf8'));
    assert.equal(canvasDoc.scenes.length, 1);
    const framePath = canvasDoc.scenes[0].source?.path;
    assert.ok(framePath && existsSync(path.join(projectDir, 'canvas', framePath)));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('miyoo_import_figma provides clear setup guidance when Figma token is missing', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'miyoo-mcp-figma-notok-'));
  const prevEnv = process.env.MIYOO_FIGMA_TOKEN;
  delete process.env.MIYOO_FIGMA_TOKEN;
  try {
    const ctx = {
      project: tmpDir,
      origin: null,
      miyooHomeDir: path.join(tmpDir, 'empty-home'),
      runSerializedWrite: (/** @type {() => Promise<any>} */ fn) => fn(),
      figmaFetchImpl: createStubFigmaFetch(),
    };
    await assert.rejects(
      () => handleFigmaTool('miyoo_import_figma', {
        url: 'https://www.figma.com/design/AbCdEf123456/Demo-Design',
      }, /** @type {any} */ (ctx)),
      (/** @type {any} */ err) => err?.code === 'FIGMA_TOKEN_MISSING' && String(err.message).includes('设计导入（Figma）'),
    );
  } finally {
    if (prevEnv !== undefined) process.env.MIYOO_FIGMA_TOKEN = prevEnv;
    await rm(tmpDir, { recursive: true, force: true });
  }
});
