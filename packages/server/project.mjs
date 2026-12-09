import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { applyOverrides, read, StoreError, validate } from '@miyoo/schema';

export function within(base, target) {
  const relative = path.relative(base, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

export async function loadProject(projectDir, profileDir, replacement) {
  const descDir = path.join(projectDir, 'canvas');
  const diagnostics = [];
  const etags = { canvas: null, layout: null, annotations: null };
  const issue = (name, code, message) => diagnostics.push({ level: 'error', path: '/' + name + '.json', code, message });
  async function document(dir, name, optional = false) {
    try {
      if (replacement?.name === name) return replacement.data;
      const result = await read(path.join(dir, name + '.json'));
      if (Object.hasOwn(etags, name)) etags[name] = result.etag;
      return result.data;
    } catch (error) {
      if (optional && error.code === 'ENOENT') return undefined;
      if (error instanceof StoreError) issue(name, error.code, error.message);
      else issue(name, 'FILE_READ_ERROR', '无法读取描述文件');
    }
  }

  for (const name of ['profile', 'overrides']) {
    try {
      await lstat(path.join(descDir, name + '.json'));
      issue(name, 'PROFILE_IN_REPO', '本机配置不得从描述目录加载');
    } catch (error) {
      if (error.code !== 'ENOENT') issue(name, 'FILE_READ_ERROR', '无法检查描述目录');
    }
  }

  let profile, overrides;
  if (profileDir && !diagnostics.length) {
    try {
      if (within(await realpath(descDir), await realpath(profileDir))) {
        issue('profile', 'PROFILE_IN_REPO', '本机配置目录必须与描述目录分离');
      } else {
        profile = await document(profileDir, 'profile');
        overrides = await document(profileDir, 'overrides', true);
      }
    } catch {
      issue('profile', 'FILE_READ_ERROR', '无法读取本机配置目录');
    }
  }

  const canvas = await document(descDir, 'canvas');
  const layout = await document(descDir, 'layout', true);
  const annotations = await document(descDir, 'annotations', true);
  const validated = await validate({ canvas, layout, annotations, profile, overrides }, {
    origin: profileDir ? 'local' : 'repo', profileDir, descDir, realpath,
  });
  diagnostics.push(...validated.filter(item => !diagnostics.some(prior => prior.path === item.path)));
  if (diagnostics.some(item => item.level === 'error')) return { diagnostics };

  const scope = createHash('sha256').update(JSON.stringify([await realpath(descDir), profileDir && await realpath(profileDir)])).digest('hex');
  return {
    canvas,
    layout: layout ?? null,
    annotations: annotations ?? null,
    view: applyOverrides(canvas, overrides),
    devices: profile?.devices ?? {},
    diagnostics, scope, etags,
  };
}
