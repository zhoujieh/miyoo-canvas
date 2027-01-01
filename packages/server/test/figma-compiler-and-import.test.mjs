// @ts-check
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { collectFrameExportPlan } from '../src/domains/surfaces/figma/figma-compiler-gates.mjs';
import { compileFigmaFrameToHtml } from '../src/domains/surfaces/figma/figma-html-compiler.mjs';
import { createFigmaImportManager, handleFigmaApiRequest } from '../src/domains/surfaces/figma/figma-import-service.mjs';
import { saveFigmaToken } from '../src/domains/surfaces/figma/figma-token-store.mjs';

/** @type {string[]} */
const tempDirs = [];

async function makeTempDir(prefix = 'miyoo-figma-import-') {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

/**
 * 构造覆盖 result.md 第 4 节全部高风险版式用例的综合 Figma Frame AST：
 * 用例 1(单行 nowrap)、2(FILL+min-width:0 & FIXED+flex-shrink:0)、3(ABSOLUTE 悬浮角标)、
 * 4(GROUP 坐标归零)、5(15+ 渐变图标独立 SVG <img> 隔离)、6(strokeAlign 三态)、
 * 7(旋转 -15° size+relativeTransform & absoluteRenderBounds 切图出血对齐)、
 * 8(characterStyleOverrides 价格富文本 & 多重逆序 fills & 非系统字体)。
 */
function buildComprehensiveTestFrame() {
  const iconChildren = Array.from({ length: 16 }, (_, idx) => ({
    id: `50:${idx + 1}`,
    name: `icon/colorful-${idx + 1}`,
    type: 'FRAME',
    absoluteBoundingBox: { x: 20 + (idx % 8) * 32, y: 520 + Math.floor(idx / 8) * 32, width: 24, height: 24 },
    children: [
      {
        id: `50:${idx + 100}`,
        name: 'Vector',
        type: 'VECTOR',
        absoluteBoundingBox: { x: 20 + (idx % 8) * 32, y: 520 + Math.floor(idx / 8) * 32, width: 24, height: 24 },
      },
    ],
  }));

  const angleRad = (-15 * Math.PI) / 180;
  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);

  return {
    id: '10:1',
    name: 'Checkout Detail <script>alert(1)</script>',
    type: 'FRAME',
    layoutMode: 'NONE',
    clipsContent: true,
    absoluteBoundingBox: { x: 100, y: 200, width: 375, height: 812 },
    fills: [
      { type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } },
    ],
    children: [
      // 用例 1 + 2 + 3: Auto Layout 列表行（FILL 长文 + FIXED 箭头 + ABSOLUTE 角标）
      {
        id: '10:2',
        name: 'Action Row',
        type: 'FRAME',
        layoutMode: 'HORIZONTAL',
        primaryAxisAlignItems: 'MIN',
        counterAxisAlignItems: 'CENTER',
        itemSpacing: 12,
        paddingTop: 12,
        paddingRight: 16,
        paddingBottom: 12,
        paddingLeft: 16,
        absoluteBoundingBox: { x: 116, y: 220, width: 343, height: 56 },
        fills: [
          { type: 'SOLID', color: { r: 0.95, g: 0.95, b: 0.98, a: 1 } },
          {
            type: 'GRADIENT_LINEAR',
            gradientHandlePositions: [{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }],
            gradientStops: [
              { position: 0, color: { r: 1, g: 0, b: 0, a: 0.2 } },
              { position: 1, color: { r: 0, g: 0, b: 1, a: 0.2 } },
            ],
          },
        ],
        // 用例 6A: INSIDE 等宽纯色描边 + DROP_SHADOW 合并进同一 box-shadow
        strokes: [{ type: 'SOLID', color: { r: 0.2, g: 0.4, b: 1, a: 1 } }],
        strokeWeight: 2,
        strokeAlign: 'INSIDE',
        effects: [
          { type: 'DROP_SHADOW', offset: { x: 0, y: 4 }, radius: 12, spread: 0, color: { r: 0, g: 0, b: 0, a: 0.15 } },
        ],
        children: [
          {
            id: '10:3',
            name: 'Long Title',
            type: 'TEXT',
            characters: '这是一段很长的商品标题文案用于验证不会把右侧固定箭头挤扁',
            layoutSizingHorizontal: 'FILL',
            layoutSizingVertical: 'HUG',
            absoluteBoundingBox: { x: 132, y: 236, width: 260, height: 24 },
            style: { fontFamily: 'CustomBrandSans', fontSize: 15, fontWeight: 500, textAutoResize: 'HEIGHT' },
            fills: [{ type: 'SOLID', color: { r: 0.1, g: 0.1, b: 0.1, a: 1 } }],
          },
          {
            id: '10:4',
            name: 'Buy Button Text',
            type: 'TEXT',
            characters: '立即购买',
            layoutSizingHorizontal: 'HUG',
            layoutSizingVertical: 'HUG',
            absoluteBoundingBox: { x: 390, y: 238, width: 56, height: 20 },
            style: { fontFamily: 'PingFang SC', fontSize: 14, fontWeight: 600, textAutoResize: 'WIDTH_AND_HEIGHT' },
            fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }],
            transitionNodeID: '20:1',
          },
          {
            id: '10:5',
            name: 'Fixed Arrow Box',
            type: 'FRAME',
            layoutSizingHorizontal: 'FIXED',
            layoutSizingVertical: 'FIXED',
            absoluteBoundingBox: { x: 420, y: 236, width: 24, height: 24 },
            fills: [{ type: 'SOLID', color: { r: 0, g: 0, b: 0, a: 1 } }],
            children: [],
          },
          {
            id: '10:6',
            name: 'Hot Badge',
            type: 'RECTANGLE',
            layoutPositioning: 'ABSOLUTE',
            absoluteBoundingBox: { x: 448, y: 214, width: 12, height: 12 },
            fills: [{ type: 'SOLID', color: { r: 1, g: 0.2, b: 0.2, a: 1 } }],
          },
        ],
      },
      // 用例 4: GROUP 坐标系归零换算
      {
        id: '10:10',
        name: 'Poster Group',
        type: 'GROUP',
        absoluteBoundingBox: { x: 140, y: 300, width: 200, height: 100 },
        children: [
          {
            id: '10:11',
            name: 'Inner Card',
            type: 'RECTANGLE',
            absoluteBoundingBox: { x: 155, y: 320, width: 80, height: 40 },
            fills: [{ type: 'SOLID', color: { r: 0.9, g: 0.9, b: 0.9, a: 1 } }],
            // 用例 6B: OUTSIDE 描边
            strokes: [{ type: 'SOLID', color: { r: 1, g: 0, b: 0, a: 1 } }],
            strokeWeight: 2,
            strokeAlign: 'OUTSIDE',
          },
        ],
      },
      // 用例 6C & 6D: CENTER 描边 与 INSIDE 不等边扣减 padding
      {
        id: '10:12',
        name: 'Center Stroke Box',
        type: 'RECTANGLE',
        absoluteBoundingBox: { x: 120, y: 420, width: 100, height: 40 },
        strokes: [{ type: 'SOLID', color: { r: 0, g: 0.5, b: 0, a: 1 } }],
        strokeWeight: 4,
        strokeAlign: 'CENTER',
      },
      {
        id: '10:13',
        name: 'Individual Inside Padding Box',
        type: 'FRAME',
        layoutMode: 'HORIZONTAL',
        paddingTop: 10,
        paddingRight: 10,
        paddingBottom: 10,
        paddingLeft: 10,
        absoluteBoundingBox: { x: 240, y: 420, width: 100, height: 40 },
        strokes: [{ type: 'SOLID', color: { r: 0, g: 0, b: 0, a: 1 } }],
        strokeAlign: 'INSIDE',
        individualStrokeWeights: { top: 2, right: 0, bottom: 1, left: 0 },
        children: [],
      },
      // 用例 7A: 旋转元素（-15°）使用 size + relativeTransform
      {
        id: '10:14',
        name: 'Tilted Stamp',
        type: 'RECTANGLE',
        size: { x: 100, y: 40 },
        relativeTransform: [[cos, -sin, 30], [sin, cos, 470]],
        absoluteBoundingBox: { x: 125, y: 650, width: 107, height: 64.5 },
        fills: [{ type: 'SOLID', color: { r: 1, g: 0.8, b: 0, a: 1 } }],
      },
      // 用例 7B: Gate A 切图带阴影出血（absoluteRenderBounds > absoluteBoundingBox）
      {
        id: '10:15',
        name: 'Glow Vector',
        type: 'VECTOR',
        absoluteBoundingBox: { x: 250, y: 470, width: 40, height: 40 },
        absoluteRenderBounds: { x: 242, y: 464, width: 56, height: 56 },
      },
      // 用例 8: 富文本价格混排 characterStyleOverrides
      {
        id: '10:16',
        name: 'Price Rich Text',
        type: 'TEXT',
        characters: '¥ 199.00 起',
        absoluteBoundingBox: { x: 120, y: 480, width: 120, height: 32 },
        style: { fontFamily: 'PingFang SC', fontSize: 12, fontWeight: 400, textAutoResize: 'WIDTH_AND_HEIGHT' },
        fills: [{ type: 'SOLID', color: { r: 0.8, g: 0.1, b: 0.1, a: 1 } }],
        characterStyleOverrides: [0, 0, 1, 1, 1, 0, 0, 0, 0, 2],
        styleOverrideTable: {
          '1': { fontSize: 24, fontWeight: 700 },
          '2': { fontSize: 11, fills: [{ type: 'SOLID', color: { r: 0.5, g: 0.5, b: 0.5, a: 1 } }] },
        },
      },
      // 用例 5: 16 个多彩业务图标
      ...iconChildren,
    ],
  };
}

describe('figma deterministic HTML compiler (result.md Section 4 matrix)', () => {
  it('compiles all high-risk layout, paint, text, SVG isolation, rotation, and XSS rules accurately', () => {
    const frame = buildComprehensiveTestFrame();
    const plan = collectFrameExportPlan(frame);

    // 16 个图标 + 1 个 Glow Vector 全部命中 Gate A SVG
    assert.equal(plan.svgNodeIds.length, 17);
    assert.equal(plan.prototypeLinks.length, 1);
    assert.equal(plan.prototypeLinks[0].targetFigmaId, '20:1');

    const assetsByNodeId = Object.fromEntries(
      plan.svgNodeIds.map(id => [id, `../assets/figma/key-${id.replace(':', '-')}.svg`]),
    );
    const compiled = compileFigmaFrameToHtml(frame, { plan, assetsByNodeId });
    const html = compiled.html;

    // HTML 契约与 XSS 防御
    assert.ok(html.includes('data-miyoo-node="root"'));
    assert.ok(html.includes('<style id="miyoo-frame-overrides" data-miyoo-json="{}"></style>'));
    assert.equal(html.includes('<script>'), false);
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

    // 用例 1: 单行按钮 white-space: nowrap; width: auto
    const btnMatch = /data-miyoo-node="n-10-4" style="([^"]+)"/.exec(html);
    assert.ok(btnMatch);
    assert.ok(btnMatch[1].includes('white-space: nowrap'));
    assert.ok(btnMatch[1].includes('width: auto'));

    // 用例 2: FILL + min-width: 0 与 FIXED + flex-shrink: 0
    const fillMatch = /data-miyoo-node="n-10-3" style="([^"]+)"/.exec(html);
    assert.ok(fillMatch);
    assert.ok(fillMatch[1].includes('flex: 1 1 0%'));
    assert.ok(fillMatch[1].includes('min-width: 0'));
    const fixedMatch = /data-miyoo-node="n-10-5" style="([^"]+)"/.exec(html);
    assert.ok(fixedMatch);
    assert.ok(fixedMatch[1].includes('flex-shrink: 0'));

    // 用例 3: Auto Layout 内 ABSOLUTE 角标 + 父容器自动 position: relative
    const rowMatch = /data-miyoo-node="n-10-2" style="([^"]+)"/.exec(html);
    assert.ok(rowMatch);
    assert.ok(rowMatch[1].includes('position: relative'));
    const badgeMatch = /data-miyoo-node="n-10-6" style="([^"]+)"/.exec(html);
    assert.ok(badgeMatch);
    assert.ok(badgeMatch[1].includes('position: absolute'));

    // 用例 4: GROUP 子节点坐标减去 GROUP 左上角原点 (155-140=15px, 320-300=20px)
    const groupChildMatch = /data-miyoo-node="n-10-11" style="([^"]+)"/.exec(html);
    assert.ok(groupChildMatch);
    assert.ok(groupChildMatch[1].includes('left: 15px'));
    assert.ok(groupChildMatch[1].includes('top: 20px'));

    // 用例 5: 16 个图标全部用独立 <img src="../assets/figma/...">，零内联 <svg>
    const imgCount = (html.match(/<img data-miyoo-node="n-50-/g) || []).length;
    assert.equal(imgCount, 16);
    assert.equal(html.includes('<svg'), false);

    // 用例 6: strokeAlign 三态 + 合并 shadow + padding 预扣
    assert.ok(rowMatch[1].includes('inset 0 0 0 2px rgb(51, 102, 255), 0px 4px 12px 0px rgba(0, 0, 0, 0.15)'));
    assert.ok(groupChildMatch[1].includes('box-shadow: 0 0 0 2px rgb(255, 0, 0)'));
    const centerMatch = /data-miyoo-node="n-10-12" style="([^"]+)"/.exec(html);
    assert.ok(centerMatch);
    assert.ok(centerMatch[1].includes('outline: 4px solid'));
    assert.ok(centerMatch[1].includes('outline-offset: -2px'));
    const indMatch = /data-miyoo-node="n-10-13" style="([^"]+)"/.exec(html);
    assert.ok(indMatch);
    assert.ok(indMatch[1].includes('border-top: 2px solid'));
    assert.ok(indMatch[1].includes('padding: 8px 10px 9px 10px'));

    // 用例 7: 旋转节点还原未膨胀 size(100x40) 与 -15deg；切图按 absoluteRenderBounds 对齐 (242-100=142, 464-200=264, 56x56)
    const rotMatch = /data-miyoo-node="n-10-14" style="([^"]+)"/.exec(html);
    assert.ok(rotMatch);
    assert.ok(rotMatch[1].includes('width: 100px'));
    assert.ok(rotMatch[1].includes('height: 40px'));
    assert.ok(rotMatch[1].includes('rotate(-15deg)'));
    const glowMatch = /data-miyoo-node="n-10-15"[^>]+style="([^"]+)"/.exec(html);
    assert.ok(glowMatch);
    assert.ok(glowMatch[1].includes('left: 142px'));
    assert.ok(glowMatch[1].includes('top: 264px'));
    assert.ok(glowMatch[1].includes('width: 56px'));
    assert.ok(glowMatch[1].includes('height: 56px'));

    // 用例 8: characterStyleOverrides 富文本分段与非系统字体收集
    assert.ok(html.includes('<span data-miyoo-span="0">¥ </span>'));
    assert.ok(html.includes('<span data-miyoo-span="1" style="font-size: 24px; font-weight: 700">199</span>'));
    assert.ok(html.includes('<span data-miyoo-span="2">.00 </span>'));
    assert.ok(html.includes('<span data-miyoo-span="3" style="font-size: 11px; color: rgb(128, 128, 128)">起</span>'));
    assert.deepEqual(compiled.nonSystemFonts, ['CustomBrandSans']);

    // 多重 fills 逆序叠层（梯度在纯色上方）
    assert.ok(rowMatch[1].includes('background-image: linear-gradient(90deg,'), 'top gradient layer should appear first');
  });

  it('routes angular gradients and heavy >40-path illustrations to Gate B 2x PNG and compiles TRUNCATE + BACKGROUND_BLUR', () => {
    const heavyPaths = Array.from({ length: 45 }, (_, i) => ({
      id: `80:${i + 1}`,
      name: `Path ${i}`,
      type: 'VECTOR',
      absoluteBoundingBox: { x: 0, y: 0, width: 200, height: 200 },
    }));
    const frame = {
      id: '90:1',
      name: 'Poster',
      type: 'FRAME',
      layoutMode: 'NONE',
      absoluteBoundingBox: { x: 0, y: 0, width: 400, height: 600 },
      children: [
        {
          id: '90:2',
          name: 'Angular Ring',
          type: 'RECTANGLE',
          absoluteBoundingBox: { x: 20, y: 20, width: 120, height: 120 },
          fills: [{ type: 'GRADIENT_ANGULAR', gradientStops: [] }],
        },
        {
          id: '90:3',
          name: 'Hero Illustration',
          type: 'GROUP',
          absoluteBoundingBox: { x: 20, y: 160, width: 320, height: 200 },
          children: heavyPaths,
        },
        {
          id: '90:4',
          name: 'Frosted Card',
          type: 'FRAME',
          layoutMode: 'NONE',
          absoluteBoundingBox: { x: 20, y: 380, width: 240, height: 80 },
          effects: [{ type: 'BACKGROUND_BLUR', radius: 20 }],
          children: [
            {
              id: '90:5',
              name: 'Clamped Summary',
              type: 'TEXT',
              characters: '超长摘要文案应当按两行截断显示',
              absoluteBoundingBox: { x: 30, y: 390, width: 200, height: 40 },
              style: { fontSize: 14, textAutoResize: 'TRUNCATE', maxLines: 2 },
              fills: [{ type: 'SOLID', color: { r: 0, g: 0, b: 0, a: 1 } }],
            },
          ],
        },
      ],
    };

    const plan = collectFrameExportPlan(frame);
    assert.deepEqual(plan.pngNodeIds.sort(), ['90:2', '90:3']);
    assert.deepEqual(plan.svgNodeIds, []);

    const compiled = compileFigmaFrameToHtml(frame, {
      plan,
      assetsByNodeId: {
        '90:2': '../assets/figma/k-90-2.png',
        '90:3': '../assets/figma/k-90-3.png',
      },
    });
    assert.ok(compiled.html.includes('src="../assets/figma/k-90-2.png"'));
    assert.ok(compiled.html.includes('src="../assets/figma/k-90-3.png"'));
    assert.ok(compiled.html.includes('backdrop-filter: blur(10px)'));
    assert.ok(compiled.html.includes('-webkit-line-clamp: 2'));
  });
});

describe('figma-import-service & handleFigmaApiRequest', () => {
  it('runs full async import pipeline, writes frames/assets/canvas.json/layout.json with prototype links, and enforces security gates', async () => {
    const home = await makeTempDir('miyoo-figma-home-');
    const descDir = await makeTempDir('miyoo-figma-desc-');
    await saveFigmaToken({ token: 'figd_pipeline_token_1234', miyooHome: home });

    const frameA = buildComprehensiveTestFrame();
    const frameB = {
      id: '20:1',
      name: 'Order Success',
      type: 'FRAME',
      layoutMode: 'NONE',
      absoluteBoundingBox: { x: 600, y: 200, width: 375, height: 812 },
      fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }],
      children: [],
    };

    const mockFetch = async (/** @type {any} */ rawUrl) => {
      const u = new URL(String(rawUrl));
      if (u.pathname === '/v1/me') {
        return new Response(JSON.stringify({ id: '9', handle: 'Tester', email: 't@example.com' }), { status: 200 });
      }
      if (u.pathname === '/v1/files/TestFileKey999' && u.searchParams.get('depth') === '2') {
        return new Response(JSON.stringify({
          name: 'Checkout File',
          document: {
            children: [
              { id: '0:1', name: 'Main Page', type: 'CANVAS', children: [frameA, frameB] },
            ],
          },
        }), { status: 200 });
      }
      if (u.pathname === '/v1/files/TestFileKey999/nodes') {
        return new Response(JSON.stringify({
          name: 'Checkout File',
          nodes: {
            '0:1': {
              document: {
                id: '0:1',
                name: 'Main Page',
                type: 'CANVAS',
                children: [
                  {
                    id: '1:500',
                    name: 'Checkout Section',
                    type: 'SECTION',
                    absoluteBoundingBox: { x: 80, y: 180, width: 920, height: 860 },
                    children: [frameA, frameB],
                  },
                ],
              },
            },
          },
        }), { status: 200 });
      }
      if (u.pathname === '/v1/images/TestFileKey999') {
        const ids = (u.searchParams.get('ids') || '').split(',');
        const images = Object.fromEntries(ids.map(id => [id, `https://s3.figma.com/svg/${encodeURIComponent(id)}.svg`]));
        return new Response(JSON.stringify({ images }), { status: 200 });
      }
      if (u.hostname === 's3.figma.com') {
        return new Response('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>', {
          status: 200,
          headers: { 'Content-Type': 'image/svg+xml' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const manager = createFigmaImportManager({
      fetchImpl: /** @type {any} */ (mockFetch),
      miyooHome: home,
    });

    /** @type {any[]} */
    const progressEvents = [];
    const invokeApi = async (/** @type {string} */ method, /** @type {string} */ subpath, /** @type {any} */ body = null, extra = {}) => {
      let status = 0;
      let payload = null;
      await handleFigmaApiRequest({
        request: { method, headers: { 'sec-fetch-site': 'same-origin', ...(extra.headers ?? {}) } },
        subpath,
        origin: 'http://127.0.0.1:18991',
        descDir,
        miyooHome: home,
        fetchImpl: mockFetch,
        figmaManager: manager,
        readJsonBody: async () => body,
        notifyProgress: (/** @type {any} */ ev) => progressEvents.push(ev),
        json: (/** @type {any} */ _res, /** @type {number} */ s, /** @type {any} */ b) => { status = s; payload = b; },
        ...extra,
      });
      return { status, payload: /** @type {any} */ (payload) };
    };

    // 1. 公网模式严格 403；跨站严格 403
    const pubRes = await invokeApi('GET', '/api/figma/token', null, { isPublicReview: true });
    assert.equal(pubRes.status, 403);
    const crossSiteRes = await invokeApi('GET', '/api/figma/token', null, { headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal(crossSiteRes.status, 403);

    // 2. GET /api/figma/token 脱敏状态
    const tokenRes = await invokeApi('GET', '/api/figma/token');
    assert.equal(tokenRes.status, 200);
    assert.equal(tokenRes.payload.configured, true);
    assert.equal(tokenRes.payload.maskedHint, 'figd_••••1234');

    // 3. POST /api/figma/inspect
    const inspectRes = await invokeApi('POST', '/api/figma/inspect', {
      url: 'https://www.figma.com/design/TestFileKey999/Checkout-File',
    });
    assert.equal(inspectRes.status, 200);
    assert.equal(inspectRes.payload.mode, 'file');
    assert.equal(inspectRes.payload.pages[0].frameCount, 2);

    // 4. POST /api/figma/import -> 等待完成 -> GET /api/figma/import/:jobId
    const importRes = await invokeApi('POST', '/api/figma/import', {
      fileKey: 'TestFileKey999',
      scope: 'pages',
      pageIds: ['0:1'],
      importPrototypeLinks: true,
    });
    assert.equal(importRes.status, 202);
    const jobId = importRes.payload.jobId;
    const finished = await manager.waitForJob(jobId);
    assert.equal(finished?.status, 'completed');
    assert.equal(finished?.createdSceneIds.length, 1);
    assert.equal(finished?.createdBoardIds.length, 2);
    assert.ok(finished?.warnings.some((/** @type {string} */ w) => w.includes('CustomBrandSans')));

    const pollRes = await invokeApi('GET', `/api/figma/import/${jobId}`);
    assert.equal(pollRes.status, 200);
    assert.equal(pollRes.payload.job.status, 'completed');

    // 5. 校验落盘 canvas.json / layout.json / frames/*.html / assets/figma/*.svg
    const canvasDoc = JSON.parse(await readFile(path.join(descDir, 'canvas.json'), 'utf8'));
    const layoutDoc = JSON.parse(await readFile(path.join(descDir, 'layout.json'), 'utf8'));
    assert.equal(canvasDoc.groups.length, 2); // 1 Page (nav:true) + 1 Section (nav:false)
    assert.equal(canvasDoc.groups[0].nav, true);
    assert.equal(canvasDoc.groups[1].kind, 'section');
    assert.equal(canvasDoc.groups[1].nav, false);
    assert.equal(canvasDoc.scenes.length, 2);
    assert.equal(canvasDoc.scenes[0].source.kind, 'frame');
    assert.equal(canvasDoc.scenes[0].source.origin, 'figma');
    assert.equal(canvasDoc.scenes[0].source.figma.fileKey, 'TestFileKey999');
    assert.equal(canvasDoc.links.length, 1);
    assert.equal(canvasDoc.links[0].anchor.selector, '[data-miyoo-node="n-10-4"]');

    const frameHtmlPath = path.join(descDir, canvasDoc.scenes[0].source.path);
    assert.equal(existsSync(frameHtmlPath), true);
    const secNode = layoutDoc.nodes[canvasDoc.groups[1].id];
    const boardNode = layoutDoc.nodes[canvasDoc.scenes[0].id];
    assert.ok(secNode && boardNode);
    // Section 内子画板坐标必须是相对 Section 原点的局部坐标（frameA 100,200 - sec 80,180 = 20,20）
    assert.equal(boardNode.x, 20);
    assert.equal(boardNode.y, 20);
    assert.ok(progressEvents.some(ev => ev.phase === 'compiling_html'));
    assert.ok(progressEvents.some(ev => ev.phase === 'done'));
  });

  it('honors Figma itemReverseZIndex=true stacking order with isolation:isolate', () => {
    const revFrame = {
      id: '900:1',
      name: 'ReverseStack',
      type: 'FRAME',
      layoutMode: 'VERTICAL',
      itemReverseZIndex: true,
      absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 812 },
      children: [
        { id: '900:2', name: 'TabBar', type: 'FRAME', layoutPositioning: 'ABSOLUTE', absoluteBoundingBox: { x: 0, y: 722, width: 375, height: 90 }, children: [] },
        { id: '900:3', name: 'Body', type: 'FRAME', absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 722 }, children: [] },
        { id: '900:4', name: 'Bg', type: 'FRAME', layoutPositioning: 'ABSOLUTE', absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 812 }, children: [] },
      ],
    };
    const { html } = compileFigmaFrameToHtml(revFrame, { title: 'ReverseStack' });
    assert.match(html, /data-miyoo-node="root"[^>]*isolation: isolate/);
    assert.match(html, /data-miyoo-node="n-900-2"[^>]*z-index: 3/);
    assert.match(html, /data-miyoo-node="n-900-3"[^>]*z-index: 2/);
    assert.match(html, /data-miyoo-node="n-900-4"[^>]*z-index: 1/);
  });

  it('never writes dirty canvas.json when upstream Figma API fails', async () => {
    const home = await makeTempDir('miyoo-figma-fail-home-');
    const descDir = await makeTempDir('miyoo-figma-fail-desc-');
    await saveFigmaToken({ token: 'figd_fail_test_1234', miyooHome: home });

    const failFetch = async () => new Response('not found', { status: 404 });
    const manager = createFigmaImportManager({ fetchImpl: /** @type {any} */ (failFetch), miyooHome: home });

    const { jobId } = manager.startImport({
      descDir,
      fileKey: 'MissingFileKey99',
      scope: 'nodes',
      nodeIds: ['1:2'],
    });
    const failed = await manager.waitForJob(jobId);
    assert.equal(failed?.status, 'failed');
    assert.ok(failed?.error);
    assert.equal(existsSync(path.join(descDir, 'canvas.json')), false);
  });
});
