import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { validateDocument, validateProject } from './validate.mjs';

if (process.argv.length !== 3) {
  console.error('用法：node packages/schema/src/cli.mjs <项目目录>');
  process.exitCode = 1;
} else {
  const projectDir = path.resolve(process.argv[2]);
  const issues = [];
  async function readJson(dir, name, optional = false) {
    try {
      return JSON.parse(await readFile(path.join(dir, `${name}.json`), 'utf8'));
    } catch (error) {
      if (optional && error.code === 'ENOENT') return undefined;
      issues.push({
        level: 'error',
        path: `/${name}.json`,
        code: error instanceof SyntaxError ? 'STRUCTURE_INVALID' : 'FILE_READ_ERROR',
        message: error instanceof SyntaxError ? '文件不是有效的 JSON' : '无法读取描述文件',
      });
    }
  }
  const profile = await readJson(projectDir, 'profile');
  const canvasDir = validateDocument('profile', profile).length === 0
    ? path.resolve(projectDir, profile.canvasDir ?? '.')
    : projectDir;
  const [canvas, layout, annotations] = await Promise.all([
    readJson(canvasDir, 'canvas'),
    readJson(canvasDir, 'layout', true),
    readJson(canvasDir, 'annotations', true),
  ]);
  const diagnosed = new Set(issues.map(issue => issue.path));
  const result = [...issues, ...validateProject({ profile, canvas, layout, annotations }, { projectDir })
    .filter(issue => !diagnosed.has(issue.path))];
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = Number(result.some(issue => issue.level === 'error'));
}
