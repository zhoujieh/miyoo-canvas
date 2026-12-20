import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const sourceRoot = fileURLToPath(new URL('../src/', import.meta.url));
const iconLibrary = /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)['"](?:lucide(?:-react)?|morphicons|@astryxdesign\/core\/Icon)(?:\/[^'"]*)?['"]/;
const inlineSvg = /<\s*svg\b|\b(?:createElement|jsx|jsxs)\(\s*['"]svg['"]/i;

export async function iconSourceViolations(root = sourceRoot) {
  const errors = [];
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    const relative = path.relative(root, file).replaceAll('\\', '/');
    if (/^ui\/icons(?:\.test)?\.jsx$/.test(relative)) continue;
    const source = await readFile(file, 'utf8');
    if (iconLibrary.test(source)) errors.push(relative + ' 直接引入图标库');
    if (inlineSvg.test(source) && relative !== 'ui/branched-tree.jsx') errors.push(relative + ' 手写内联 SVG');
  }
  return errors.sort();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const errors = await iconSourceViolations(process.argv[2]);
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('实测 图标来源静态检查通过');
  }
}
