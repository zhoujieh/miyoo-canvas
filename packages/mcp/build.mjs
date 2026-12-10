import { build } from 'esbuild';
import { copyFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const distDir = path.join(root, 'dist');
const schemaSrc = path.resolve(root, '../schema/schema');
const schemaDst = path.join(distDir, 'schema');

await mkdir(schemaDst, { recursive: true });

await build({
  absWorkingDir: root,
  entryPoints: ['server.mjs'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  minify: true,
  banner: {
    js: "import { createRequire as __miyooCreateRequire } from 'node:module'; const require = __miyooCreateRequire(import.meta.url);",
  },
  outfile: 'dist/mcp-stdio.mjs',
});

await copyFile(path.join(root, 'guide.md'), path.join(distDir, 'guide.md'));
for (const file of await readdir(schemaSrc)) {
  if (file.endsWith('.json')) {
    await copyFile(path.join(schemaSrc, file), path.join(schemaDst, file));
  }
}
