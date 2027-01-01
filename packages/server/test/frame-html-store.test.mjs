import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createBlankFrameHtml,
  deleteFrameHtml,
  isValidFrameId,
  readFrameHtml,
} from '../src/domains/surfaces/frames/frame-html-store.mjs';

async function createTempDescDir() {
  return mkdtemp(path.join(os.tmpdir(), 'miyoo-frame-store-'));
}

test('createBlankFrameHtml writes escaped HTML5 document and supports read/delete', async () => {
  const descDir = await createTempDescDir();
  try {
    const created = await createBlankFrameHtml(descDir, {
      frameId: 'frame-home-hero',
      title: 'Hero <script>alert(1)</script> & "Quote"',
      width: 414,
      height: 896,
      background: '#f5f5f5',
    });

    assert.equal(created.frameId, 'frame-home-hero');
    assert.equal(created.path, 'frames/frame-home-hero.html');
    assert.ok(typeof created.etag === 'string' && created.etag.startsWith('W/"'));

    const loaded = await readFrameHtml(descDir, 'frame-home-hero');
    assert.equal(loaded.etag, created.etag);
    assert.equal(loaded.frameId, 'frame-home-hero');
    assert.equal(loaded.path, 'frames/frame-home-hero.html');
    assert.ok(loaded.etag.startsWith('W/"'));
    assert.match(loaded.html, /<!DOCTYPE html>/i);
    assert.match(loaded.html, /data-miyoo-node="root"/);
    assert.match(loaded.html, /<style id="miyoo-frame-overrides" data-miyoo-json="\{\}"><\/style>/);
    assert.match(loaded.html, /width:414px;min-height:896px;background-color:#f5f5f5/);
    assert.doesNotMatch(loaded.html, /<script>alert\(1\)<\/script>/);
    assert.match(loaded.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

    const deletedFirst = await deleteFrameHtml(descDir, 'frame-home-hero');
    assert.deepEqual(deletedFirst, { frameId: 'frame-home-hero', deleted: true });

    const deletedSecond = await deleteFrameHtml(descDir, 'frame-home-hero');
    assert.deepEqual(deletedSecond, { frameId: 'frame-home-hero', deleted: false });

    await assert.rejects(
      () => readFrameHtml(descDir, 'frame-home-hero'),
      err => err.status === 404 && err.code === 'FRAME_NOT_FOUND',
    );
  } finally {
    await rm(descDir, { recursive: true, force: true });
  }
});

test('createBlankFrameHtml generates valid frameId when omitted and sanitizes unsafe background', async () => {
  const descDir = await createTempDescDir();
  try {
    const created = await createBlankFrameHtml(descDir, {
      background: 'red; } body { display:none',
    });
    assert.equal(isValidFrameId(created.frameId), true);
    const loaded = await readFrameHtml(descDir, created.frameId);
    assert.match(loaded.html, /background-color:#ffffff/);
    assert.doesNotMatch(loaded.html, /display:none/);
  } finally {
    await rm(descDir, { recursive: true, force: true });
  }
});

test('rejects invalid frameId, path traversal, and symlinks', async () => {
  const descDir = await createTempDescDir();
  const outsideDir = await createTempDescDir();
  try {
    for (const badId of ['../canvas', 'frame-../x', 'frame-UPPER', 'abc-123', 'frame-a', 'frame-a/b']) {
      assert.equal(isValidFrameId(badId), false);
      await assert.rejects(
        () => createBlankFrameHtml(descDir, { frameId: badId }),
        err => err.status === 400 && err.code === 'FRAME_ID_INVALID',
      );
    }

    const framesDir = path.join(descDir, 'frames');
    await mkdir(framesDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'secret.html');
    await writeFile(outsideFile, '<html>secret</html>', 'utf8');
    await symlink(outsideFile, path.join(framesDir, 'frame-link1.html'));

    await assert.rejects(
      () => readFrameHtml(descDir, 'frame-link1'),
      err => err.status === 403 && err.code === 'SYMLINK_FORBIDDEN',
    );
    await assert.rejects(
      () => deleteFrameHtml(descDir, 'frame-link1'),
      err => err.status === 403 && err.code === 'SYMLINK_FORBIDDEN',
    );
  } finally {
    await rm(descDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});
