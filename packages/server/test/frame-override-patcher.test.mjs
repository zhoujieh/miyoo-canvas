import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createBlankFrameHtml, readFrameHtml } from '../src/domains/surfaces/frames/frame-html-store.mjs';
import { patchFrameHtml } from '../src/domains/surfaces/frames/frame-override-patcher.mjs';

async function setupFrameWithNodes(htmlBody) {
  const descDir = await mkdtemp(path.join(os.tmpdir(), 'miyoo-frame-patch-'));
  const { frameId } = await createBlankFrameHtml(descDir, { frameId: 'frame-demo1' });
  const filePath = path.join(descDir, 'frames', `${frameId}.html`);
  const html = [
    '<!DOCTYPE html>',
    '<html>',
    '<head>',
    '  <style id="miyoo-frame-overrides" data-miyoo-json="{}"></style>',
    '</head>',
    '<body>',
    htmlBody,
    '</body>',
    '</html>',
  ].join('\n');
  await writeFile(filePath, html, 'utf8');
  return { descDir, frameId };
}

test('patchFrameHtml merges styles deterministically and supports null deletion (undo)', async () => {
  const { descDir, frameId } = await setupFrameWithNodes(
    '<div data-miyoo-node="root"><span data-miyoo-node="n-title">Hello</span></div>',
  );
  try {
    const res1 = await patchFrameHtml(descDir, frameId, {
      ops: [
        { nodeId: 'n-title', styles: { fontSize: '20px', color: '#111111' } },
        { nodeId: 'root', styles: { 'background-color': '#fafafa' } },
      ],
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.frameId, frameId);
    assert.ok(res1.etag.startsWith('W/"'));

    let loaded = await readFrameHtml(descDir, frameId);
    assert.match(loaded.html, /\[data-miyoo-node="n-title"\] \{ color: #111111 !important; font-size: 20px !important; \}/);
    assert.match(loaded.html, /\[data-miyoo-node="root"\] \{ background-color: #fafafa !important; \}/);

    // 撤销 color（传 null），保留 font-size
    const res2 = await patchFrameHtml(descDir, frameId, {
      ops: [{ nodeId: 'n-title', styles: { color: null } }],
    });
    assert.notEqual(res2.etag, res1.etag);

    loaded = await readFrameHtml(descDir, frameId);
    assert.match(loaded.html, /\[data-miyoo-node="n-title"\] \{ font-size: 20px !important; \}/);
    assert.doesNotMatch(loaded.html, /#111111/);

    // 撤销最后一个属性，节点规则完整移除
    await patchFrameHtml(descDir, frameId, {
      ops: [{ nodeId: 'n-title', styles: { 'font-size': null } }],
    });
    loaded = await readFrameHtml(descDir, frameId);
    assert.doesNotMatch(loaded.html, /\[data-miyoo-node="n-title"\]/);
    assert.match(loaded.html, /\[data-miyoo-node="root"\]/);
  } finally {
    await rm(descDir, { recursive: true, force: true });
  }
});

test('patchFrameHtml replaces leaf text safely with HTML escaping and rejects non-leaf nodes', async () => {
  const { descDir, frameId } = await setupFrameWithNodes(
    '<div data-miyoo-node="root"><div data-miyoo-node="n-box"><span data-miyoo-node="n-label">Old</span></div></div>',
  );
  try {
    await patchFrameHtml(descDir, frameId, {
      ops: [{ nodeId: 'n-label', text: '<img src=x onerror=alert(1)> & "ok"' }],
    });
    const loaded = await readFrameHtml(descDir, frameId);
    assert.doesNotMatch(loaded.html, /<img src=x/);
    assert.match(
      loaded.html,
      /<span data-miyoo-node="n-label">&lt;img src=x onerror=alert\(1\)&gt; &amp; &quot;ok&quot;<\/span>/,
    );

    await assert.rejects(
      () => patchFrameHtml(descDir, frameId, {
        ops: [{ nodeId: 'n-box', text: 'Should fail on container' }],
      }),
      err => err.status === 422 && err.code === 'NON_LEAF_TEXT_NODE',
    );
  } finally {
    await rm(descDir, { recursive: true, force: true });
  }
});

test('patchFrameHtml blocks CSS injection, unknown properties, and invalid nodeIds with 422', async () => {
  const { descDir, frameId } = await setupFrameWithNodes(
    '<div data-miyoo-node="root"><p data-miyoo-node="n-p1">Text</p></div>',
  );
  try {
    const maliciousValues = [
      'red; } body { display: none',
      'url(javascript:alert(1))',
      'expression(alert(1))',
      '@import "evil.css"',
      '12px </style><script>alert(1)</script>',
      '10px /* comment */',
    ];
    for (const badVal of maliciousValues) {
      await assert.rejects(
        () => patchFrameHtml(descDir, frameId, {
          ops: [{ nodeId: 'n-p1', styles: { color: badVal } }],
        }),
        err => err.status === 422 && err.code === 'CSS_INJECTION_BLOCKED',
      );
    }

    await assert.rejects(
      () => patchFrameHtml(descDir, frameId, {
        ops: [{ nodeId: 'n-p1', styles: { behavior: 'url(x.htc)' } }],
      }),
      err => err.status === 422 && err.code === 'CSS_PROPERTY_FORBIDDEN',
    );

    await assert.rejects(
      () => patchFrameHtml(descDir, frameId, {
        ops: [{ nodeId: 'bad"selector]', styles: { color: '#000' } }],
      }),
      err => err.status === 422 && err.code === 'NODE_ID_INVALID',
    );
  } finally {
    await rm(descDir, { recursive: true, force: true });
  }
});

test('concurrent patchFrameHtml calls serialize per frame without losing properties', async () => {
  const { descDir, frameId } = await setupFrameWithNodes(
    '<div data-miyoo-node="root"><p data-miyoo-node="n-card">Card</p></div>',
  );
  try {
    const props = [
      ['color', '#111111'],
      ['background-color', '#eeeeee'],
      ['font-size', '18px'],
      ['line-height', '24px'],
      ['padding', '12px'],
      ['margin', '8px'],
      ['border-radius', '6px'],
      ['opacity', '0.9'],
    ];
    await Promise.all(
      props.map(([prop, value]) =>
        patchFrameHtml(descDir, frameId, {
          ops: [{ nodeId: 'n-card', styles: { [prop]: value } }],
        })),
    );
    const loaded = await readFrameHtml(descDir, frameId);
    for (const [prop, value] of props) {
      assert.ok(loaded.html.includes(`${prop}: ${value} !important;`), `missing ${prop}`);
    }
  } finally {
    await rm(descDir, { recursive: true, force: true });
  }
});
