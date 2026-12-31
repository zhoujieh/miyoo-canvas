import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectFigmaClipboardOrUrl,
  normalizeFigmaNodeId,
  parseFigmaUrlPreview,
} from '../../src/figma/figma-clipboard-detect.mjs';

function makeClipboard({ html = '', text = '' } = {}) {
  return {
    getData(mime) {
      if (mime === 'text/html') return html;
      if (mime === 'text/plain') return text;
      return '';
    },
  };
}

test('[业务] Figma URL 解析：覆盖 design / file / proto 与 node-id 归一化', () => {
  const design = parseFigmaUrlPreview('https://www.figma.com/design/AbC123xyz/Home-Page?node-id=12-345&t=xyz');
  assert.equal(design?.valid, true);
  assert.equal(design?.kind, 'design');
  assert.equal(design?.fileKey, 'AbC123xyz');
  assert.equal(design?.fileName, 'Home Page');
  assert.equal(design?.nodeId, '12:345');

  const file = parseFigmaUrlPreview('https://figma.com/file/Key987/My%20Design?node-id=42%3A99');
  assert.equal(file?.kind, 'file');
  assert.equal(file?.fileKey, 'Key987');
  assert.equal(file?.fileName, 'My Design');
  assert.equal(file?.nodeId, '42:99');

  const proto = parseFigmaUrlPreview('https://www.figma.com/proto/ProtoKey1/Flow-Demo?node-id=1-2');
  assert.equal(proto?.kind, 'proto');
  assert.equal(proto?.fileKey, 'ProtoKey1');
  assert.equal(proto?.nodeId, '1:2');

  const noNode = parseFigmaUrlPreview('  https://www.figma.com/design/OnlyFileKey/Title  ');
  assert.equal(noNode?.fileKey, 'OnlyFileKey');
  assert.equal(noNode?.nodeId, null);

  assert.equal(normalizeFigmaNodeId('12-34'), '12:34');
  assert.equal(normalizeFigmaNodeId('12%3A34'), '12:34');
  assert.equal(normalizeFigmaNodeId('12:34'), '12:34');
  assert.equal(normalizeFigmaNodeId('invalid'), null);
  assert.equal(normalizeFigmaNodeId('%E0%A4%A'), null);
});

test('[业务] Figma 剪贴板识别：优先识别 figmeta HTML 信封', () => {
  const figmetaHtml = '<meta charset="utf-8"><span data-metadata="<!--(figmeta)eyJmaWxlS2V5IjoiYWJjIn0=(/figmeta)-->"></span>';
  const detected = detectFigmaClipboardOrUrl(makeClipboard({
    html: figmetaHtml,
    text: 'https://www.figma.com/design/AbC123xyz/Other?node-id=1-2',
  }));
  assert.deepEqual(detected, {
    kind: 'figma-clipboard',
    clipboardHtml: figmetaHtml,
  });
});

test('[业务] Figma 剪贴板识别：纯文本有效链接走 figma-url，非 Figma 内容返回 null', () => {
  const url = 'https://www.figma.com/design/AbC123xyz/App?node-id=10%3A20';
  assert.deepEqual(detectFigmaClipboardOrUrl(makeClipboard({ text: `  ${url}\n` })), {
    kind: 'figma-url',
    url,
    fileKey: 'AbC123xyz',
    nodeId: '10:20',
    fileKind: 'design',
  });

  // 防误判：非 figmeta HTML、普通文本、夹杂文字的链接、FigJam board、非 https、仿冒域名、异常对象
  assert.equal(detectFigmaClipboardOrUrl(makeClipboard({ html: '<div>hello</div>', text: '普通文本' })), null);
  assert.equal(detectFigmaClipboardOrUrl(makeClipboard({ text: `参考设计稿 ${url}` })), null);
  assert.equal(detectFigmaClipboardOrUrl(makeClipboard({ text: 'https://www.figma.com/board/AbC123xyz/FigJam' })), null);
  assert.equal(detectFigmaClipboardOrUrl(makeClipboard({ text: 'http://www.figma.com/design/AbC123xyz/Http' })), null);
  assert.equal(detectFigmaClipboardOrUrl(makeClipboard({ text: 'https://evil-figma.com/design/AbC123xyz/Fake' })), null);
  assert.equal(detectFigmaClipboardOrUrl(makeClipboard({ text: 'https://www.figma.com/design/' })), null);
  assert.equal(detectFigmaClipboardOrUrl(null), null);
  assert.equal(detectFigmaClipboardOrUrl({ getData() { throw new Error('boom'); } }), null);
});
