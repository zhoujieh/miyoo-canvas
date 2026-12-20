import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const checker = fileURLToPath(new URL('../../audit/icon-source.mjs', import.meta.url));

test('图标检查只允许图标入口直接引用图标库', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-icon-source-'));
  try {
    await mkdir(path.join(root, 'ui'));
    await writeFile(path.join(root, 'ui/icons.jsx'), 'import { X } from "lucide-react";');
    await writeFile(path.join(root, 'valid.jsx'), 'import { Glyph } from "./ui/icons";');
    assert.equal(spawnSync(process.execPath, [checker, root]).status, 0);

    const invalid = {
      'bad-import.jsx': 'import { X } from "lucide-react";',
      'bad-data.mjs': 'const data = await import("lucide");',
      'bad-morph.jsx': 'export { MorphIcon } from "morphicons/react";',
      'bad-svg.jsx': 'export const Icon = () => <svg aria-hidden="true" />;',
    };
    await Promise.all(Object.entries(invalid).map(([file, source]) => writeFile(path.join(root, file), source)));
    const result = spawnSync(process.execPath, [checker, root], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    for (const filename of Object.keys(invalid)) assert.ok(result.stderr.includes(filename), filename);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
