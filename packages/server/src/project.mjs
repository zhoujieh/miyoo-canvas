import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { applyOverrides, mergeProfileServicesWithCanvas, read, StoreError, validate } from '@miyoo/schema';
import { proxyRuntime, serviceDiagnostics } from './proxy.mjs';
import { loadProjectMocks } from './mock-engine.mjs';
import { projectIdFor, within } from './project-location.mjs';
export { within };

export async function projectScope(descDir, profileDir) {
  return createHash('sha256').update(JSON.stringify([await realpath(descDir), profileDir && await realpath(profileDir)])).digest('hex');
}

export async function loadProject(projectDir, profileDir, replacement, host, previews = [], slug, runtimeOptions = {}) {
  const descDir = path.join(projectDir, 'canvas');
  const readDiagnostics = [];
  const etags = { canvas: null, layout: null, annotations: null, profile: null, mocks: null };
  const issue = (name, code, message) => readDiagnostics.push({ level: 'error', path: '/' + name + '.json', code, message });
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
  const effectiveProfileDir = runtimeOptions.isPublicReview ? undefined : (profileDir ?? undefined);
  if (effectiveProfileDir && !readDiagnostics.length) {
    try {
      const projectReal = await realpath(projectDir);
      const descReal = await realpath(descDir);
      const profileReal = await realpath(effectiveProfileDir);
      let traversesProject = within(projectReal, profileReal) || within(descReal, profileReal) || within(projectReal, path.resolve(effectiveProfileDir));
      if (!traversesProject) {
        let cur = path.resolve(effectiveProfileDir);
        for (;;) {
          const curReal = await realpath(cur).catch(() => null);
          if (curReal && (within(projectReal, curReal) || within(descReal, curReal))) {
            traversesProject = true;
            break;
          }
          const parent = path.dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
      }
      if (traversesProject) {
        issue('profile', 'PROFILE_IN_REPO', '本机配置目录不得位于项目仓库内');
      } else {
        for (const [name, optional] of [['profile', false], ['overrides', true]]) {
          const targetFile = path.join(profileReal, name + '.json');
          const fileStat = await lstat(targetFile).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
          if (fileStat) {
            if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
              issue(name, 'PROFILE_IN_REPO', '本机配置文件必须是普通文件且不得为符号链接');
              continue;
            }
            const fileReal = await realpath(targetFile);
            if (within(projectReal, fileReal) || within(descReal, fileReal)) {
              issue(name, 'PROFILE_IN_REPO', '本机配置文件不得位于项目仓库内');
              continue;
            }
          }
          if (name === 'profile') profile = await document(profileReal, 'profile', optional);
          else overrides = await document(profileReal, 'overrides', optional);
        }
      }
    } catch {
      issue('profile', 'FILE_READ_ERROR', '无法读取本机配置目录');
    }
  }

  const canvas = await document(descDir, 'canvas');
  const layout = await document(descDir, 'layout', true);
  const annotations = await document(descDir, 'annotations', true);
  const loadedMocks = await loadProjectMocks(descDir);
  etags.mocks = loadedMocks.etag;
  const documents = { canvas, layout, annotations, profile, overrides };
  const options = { origin: effectiveProfileDir ? 'local' : 'repo', profileDir: effectiveProfileDir, descDir, realpath };
  const collect = async input => {
    const diagnostics = [
      ...readDiagnostics,
      ...loadedMocks.diagnostics,
      ...(await validate(input, options)).filter(item => !readDiagnostics.some(prior => prior.path === item.path)),
    ];
    if (profile?.services && !diagnostics.some(item => item.level === 'error' && item.path.startsWith('/profile.json'))) {
      diagnostics.push(...serviceDiagnostics(profile.services));
    }
    const projectId = projectIdFor(projectDir);
    if (profile?.id && profile.id !== projectId && !diagnostics.some(item => item.level === 'error' && item.path.startsWith('/profile.json'))) {
      diagnostics.push({
        level: 'warning',
        path: '/profile.json/id',
        code: 'PROJECT_MISMATCH',
        message: `profile.json 的 id (${profile.id}) 与当前项目 ID (${projectId}) 不一致，修改单接口将被拒绝`,
      });
    }
    return diagnostics;
  };
  if (replacement && Object.hasOwn(replacement, 'original')) {
    const before = { ...documents, [replacement.name]: replacement.original };
    return { diagnostics: await collect(documents), previousDiagnostics: await collect(before) };
  }
  const diagnostics = await collect(documents);
  if (diagnostics.some(item => item.level === 'error')) return { diagnostics };

  const scope = await projectScope(descDir, effectiveProfileDir);
  const view = applyOverrides(canvas, overrides);
  const rawRoutingProfile = runtimeOptions.isPublicReview ? (runtimeOptions.cloudProfile ?? null) : profile;
  const effectiveRoutingProfile = mergeProfileServicesWithCanvas(rawRoutingProfile, canvas);
  return {
    canvas,
    layout: layout ?? null,
    annotations: annotations ?? null,
    view,
    devices: profile?.devices ?? {},
    diagnostics, scope, etags,
    ...(host && {
      routing: proxyRuntime(effectiveRoutingProfile, host, previews, slug, {
        scenes: view?.scenes ?? [],
        identities: canvas?.identities ?? [],
        mocks: loadedMocks.mocks,
        mockSummaries: loadedMocks.summaries,
        publicProtocol: runtimeOptions.publicProtocol,
        flatSubdomains: runtimeOptions.flatSubdomains,
        isPublicReview: Boolean(runtimeOptions.isPublicReview),
        identityHmacKey: runtimeOptions.sessionSecret ?? null,
      }),
    }),
  };
}
