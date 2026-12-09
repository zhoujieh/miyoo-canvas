import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { validate } from './validate.mjs';

const [projectArg, flag, profileArg, ...extra] = process.argv.slice(2);
if (!projectArg || projectArg.startsWith('--') || extra.length || (flag !== undefined && (flag !== '--profile' || !profileArg))) {
  console.error('用法：node packages/schema/src/cli.mjs <描述目录> [--profile <可信本机配置目录>]');
  process.exitCode = 1;
} else {
  const issues = [];
  const projectDir = path.resolve(projectArg);
  let descDir = projectDir;
  const profileDir = profileArg && path.resolve(profileArg);

  async function exists(file) {
    try {
      await lstat(file);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      throw error;
    }
  }

  async function readJson(dir, name, optional = false) {
    const at = '/' + name + '.json';
    try {
      const bytes = await readFile(path.join(dir, name + '.json'));
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch (error) {
      if (optional && error.code === 'ENOENT') return undefined;
      const invalid = error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA';
      issues.push({
        level: 'error',
        path: at,
        code: invalid ? 'STRUCTURE_INVALID' : 'FILE_READ_ERROR',
        message: invalid ? '文件不是有效的 UTF-8' : '无法读取描述文件',
      });
      return undefined;
    }
  }

  try {
    if (!await exists(path.join(descDir, 'canvas.json')) &&
        await exists(path.join(descDir, 'canvas', 'canvas.json'))) {
      descDir = path.join(descDir, 'canvas');
    }

    for (const name of ['profile', 'overrides']) {
      if (await exists(path.join(descDir, name + '.json'))) {
        issues.push({
          level: 'error', path: '/' + name + '.json', code: 'PROFILE_IN_REPO',
          message: '本机配置不得从描述目录加载',
        });
      }
    }

    let profile;
    let overrides;
    if (profileDir && !issues.some(item => item.code === 'PROFILE_IN_REPO')) {
      // 仅由显式命令行参数提供信任，不从描述目录或内容文件推导。
      if (await exists(profileDir) && await exists(descDir)) {
        const relative = path.relative(await realpath(descDir), await realpath(profileDir));
        if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
          issues.push({
            level: 'error', path: '/profile.json', code: 'PROFILE_IN_REPO',
            message: '本机配置目录必须与描述目录分离',
          });
        }
      }
      if (!issues.some(item => item.code === 'PROFILE_IN_REPO')) {
        profile = await readJson(profileDir, 'profile');
        overrides = await readJson(profileDir, 'overrides', true);
      }
    }
    const canvas = await readJson(descDir, 'canvas');
    const layout = await readJson(descDir, 'layout', true);
    const annotations = await readJson(descDir, 'annotations', true);
    const result = await validate({ profile, canvas, layout, annotations, overrides }, {
      origin: profileDir ? 'local' : 'repo', profileDir, descDir, realpath,
    });
    issues.push(...result.filter(item => !issues.some(prior =>
      prior.path === item.path && ['FILE_READ_ERROR', 'STRUCTURE_INVALID', 'PROFILE_IN_REPO'].includes(prior.code))));
  } catch {
    issues.push({ level: 'error', path: '/', code: 'FILE_READ_ERROR', message: '无法读取项目目录' });
  }
  console.log(JSON.stringify(issues, null, 2));
  process.exitCode = Number(issues.some(item => item.level === 'error'));
}
