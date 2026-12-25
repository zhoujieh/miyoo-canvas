import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runCaptureCli } from './capture-surface.mjs';

function makePng(width = 1179, height = 2556) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test('[Scripts] capture-surface CLI 支持导入原生截图与控件树并调用 MCP 上墙', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-cli-cap-'));
  try {
    await mkdir(path.join(root, 'canvas'), { recursive: true });
    const shotPath = path.join(root, 'shot.png');
    const treePath = path.join(root, 'ui.xml');
    await writeFile(shotPath, makePng(1080, 2400));
    await writeFile(treePath, '<hierarchy><node text="确定" resource-id="com.demo:id/ok" class="android.widget.Button" bounds="[100,200][500,320]" clickable="true"/></hierarchy>');

    const calls = [];
    const out = await runCaptureCli([
      '--platform', 'android',
      '--project', root,
      '--board-id', 'demo-and',
      '--title', '安卓首页',
      '--screenshot', shotPath,
      '--tree', treePath,
      '--json',
    ], {
      resolveTarget: async () => ({ project: root, server: 'http://127.0.0.1:49999', miyooHomeDir: path.join(root, 'home') }),
      createTools: () => async (name, args) => {
        calls.push({ name, args });
        return { board: { id: args.boardId, title: args.title } };
      },
    });

    assert.equal(out.exitCode, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'miyoo_upsert_board');
    assert.equal(calls[0].args.source.kind, 'native-app');
    assert.equal(calls[0].args.source.platform, 'android');
    assert.equal(calls[0].args.source.snapshotSrc, 'assets/demo-and.png');
    assert.equal(calls[0].args.source.uiTree.nodes[0].text, '确定');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
