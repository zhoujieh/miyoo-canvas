// @ts-check
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { applyOverrides, isValidProjectUuid, mergeProfileServicesWithCanvas, read, StoreError, validate } from '@miyoo/schema';
import { ignoreExpectedError } from '@miyoo/schema/errors';
import { proxyRuntime, serviceDiagnostics } from '../proxy-snapshot/proxy.mjs';
import { loadProjectMocks, mocksDirFor } from '../surfaces/mock-engine.mjs';
import { projectIdFor, within } from './project-location.mjs';
import { migrateLegacyReviewMedia } from './review-media-migrate.mjs';
export { migrateLegacyReviewMedia, within };

const MAX_HOT_DOC_CACHE = 512;
const MAX_BASE_DIAG_CACHE = 64;
const MAX_MIGRATED_MEDIA_CACHE = 512;
const EXPECTED_FS_CODES = ['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'];
/** @type {Map<string, any>} */
const hotDocumentCache = new Map();
/** @type {Map<string, any>} */
const baseNonLayoutDiagCache = new Map();
/** @type {Map<string, any>} */
const layoutOnlyDiagCache = new Map();
/** @type {Set<string>} */
const migratedLegacyMediaKeys = new Set();

/**
 * @param {Map<string, any>} map
 * @param {string} key
 * @param {any} value
 * @param {number} limit
 */
function setBoundedMap(map, key, value, limit) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

/** @param {string} file */
async function readCachedDocument(file) {
  const st = await lstat(file);
  if (!st.isFile() || st.isSymbolicLink()) {
    return read(file);
  }
  const hit = hotDocumentCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.ino === st.ino) {
    if (hit.error) throw hit.error;
    return { data: hit.data, etag: hit.etag };
  }
  try {
    const res = await read(file);
    setBoundedMap(hotDocumentCache, file, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      ino: st.ino,
      data: res.data,
      etag: res.etag,
      error: null,
    }, MAX_HOT_DOC_CACHE);
    return { data: res.data, etag: res.etag };
  } catch (error) {
    if (error instanceof StoreError) {
      setBoundedMap(hotDocumentCache, file, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        ino: st.ino,
        data: null,
        etag: null,
        error,
      }, MAX_HOT_DOC_CACHE);
    }
    throw error;
  }
}

/** @param {string} descDir */
async function loadProjectMocksFast(descDir) {
  const dir = mocksDirFor(descDir);
  try {
    await lstat(dir);
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') {
      return { mocks: new Map(), summaries: [], etag: null, diagnostics: [] };
    }
  }
  return loadProjectMocks(descDir);
}

/** @param {any} canvas */
function buildMinimalCanvasIdsStub(canvas) {
  if (!canvas || typeof canvas !== 'object') return null;
  return {
    schema: canvas.schema,
    ...(Array.isArray(canvas.groups) ? { groups: canvas.groups.filter(/** @param {any} g */ g => g?.id).map(/** @param {any} g */ g => ({ id: g.id, title: g.title || g.id })) } : {}),
    ...(Array.isArray(canvas.pages) ? { pages: canvas.pages.filter(/** @param {any} p */ p => p?.id).map(/** @param {any} p */ p => ({ id: p.id, title: p.title || p.id })) } : {}),
    scenes: Array.isArray(canvas.scenes)
      ? canvas.scenes.filter(/** @param {any} s */ s => s?.id).map(/** @param {any} s */ s => ({ id: s.id, title: s.title || s.id, source: { kind: 'placeholder' } }))
      : [],
    ...(Array.isArray(canvas.elements) ? { elements: canvas.elements.filter(/** @param {any} e */ e => e?.id).map(/** @param {any} e */ e => ({ id: e.id, kind: 'text', text: '' })) } : {}),
  };
}

/**
 * @param {{
 *   projectDir: string,
 *   descDir: string,
 *   effectiveProfileDir: string,
 *   document: (dir: string, name: string, optional?: boolean) => Promise<any>,
 *   issue: (name: string, code: string, message: string) => void,
 * }} ctx
 */
async function readIsolatedProfileDocs({ projectDir, descDir, effectiveProfileDir, document, issue }) {
  /** @type {any} */ let profile;
  /** @type {any} */ let overrides;
  try {
    const projectReal = await realpath(projectDir);
    const descReal = await realpath(descDir);
    const profileReal = await realpath(effectiveProfileDir);
    let traversesProject = within(projectReal, profileReal) || within(descReal, profileReal) || within(projectReal, path.resolve(effectiveProfileDir));
    if (!traversesProject) {
      let cur = path.resolve(effectiveProfileDir);
      for (;;) {
        const curReal = await ignoreExpectedError(realpath(cur), EXPECTED_FS_CODES, null);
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
      for (const [name, optional] of /** @type {Array<[string, boolean]>} */ ([['profile', false], ['overrides', true]])) {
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
  return { profile, overrides };
}

/**
 * 读取 `<descDir>/canvas.json` 顶层的稳定项目标识 `projectUuid`（缺失或无效返回 null）。
 * @param {string} descDir
 * @returns {Promise<string | null>}
 */
export async function readCanvasProjectUuid(descDir) {
  const canvasFile = path.join(descDir, 'canvas.json');
  try {
    const { data } = await readCachedDocument(canvasFile);
    if (isValidProjectUuid(data?.projectUuid)) {
      return data.projectUuid.trim().toLowerCase();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 旧双路径哈希作用域（保留用于历史媒体目录兜底与跨机脚本对账）。
 * @param {string} descDir
 * @param {string | undefined | null} [profileDir]
 */
export async function projectScope(descDir, profileDir) {
  return createHash('sha256').update(JSON.stringify([await realpath(descDir), profileDir && await realpath(profileDir)])).digest('hex');
}

/**
 * 评审媒体主作用域：优先使用与路径无关的 `canvas.json#projectUuid`，回退仅按 `realpath(descDir)` 计算（剥离 profileDir 因子）。
 * @param {string} descDir
 * @returns {Promise<string>}
 */
export async function reviewMediaPrimaryScope(descDir) {
  const uuid = await readCanvasProjectUuid(descDir);
  if (uuid) {
    return createHash('sha256').update(JSON.stringify(['projectUuid', uuid])).digest('hex');
  }
  return createHash('sha256').update(JSON.stringify([await realpath(descDir)])).digest('hex');
}

/**
 * 评审媒体读/清理回退作用域列表（去重且排除主作用域）：
 * 1. 单路径 `realpath(descDir)` 哈希（应对补齐 projectUuid 前上传的媒体）；
 * 2. 旧双路径哈希（带 profileDir）；
 * 3. 旧双路径哈希（无 profileDir，应对 initProject 前上传或公网拉回的媒体）。
 * @param {string} descDir
 * @param {string | undefined | null} [profileDir]
 * @returns {Promise<string[]>}
 */
export async function reviewMediaFallbackScopes(descDir, profileDir) {
  const primary = await reviewMediaPrimaryScope(descDir);
  const descReal = await realpath(descDir);
  /** @type {Set<string>} */
  const scopes = new Set();
  const singlePathScope = createHash('sha256').update(JSON.stringify([descReal])).digest('hex');
  if (singlePathScope !== primary) scopes.add(singlePathScope);
  if (profileDir) {
    const profileReal = await ignoreExpectedError(realpath(profileDir), EXPECTED_FS_CODES, null);
    if (profileReal) {
      const legacyPair = createHash('sha256').update(JSON.stringify([descReal, profileReal])).digest('hex');
      if (legacyPair !== primary) scopes.add(legacyPair);
    }
  }
  const legacyNoProfile = createHash('sha256').update(JSON.stringify([descReal, undefined])).digest('hex');
  if (legacyNoProfile !== primary) scopes.add(legacyNoProfile);
  return [...scopes];
}

/** @param {string} descDir @param {{ projectUuid?: unknown } | null | undefined} canvas @param {string | undefined} effectiveProfileDir @param {{ isPublicReview?: boolean, miyooHomeDir?: string }} runtimeOptions */
async function maybeMigrateLegacyMediaOnce(descDir, canvas, effectiveProfileDir, runtimeOptions) {
  if (runtimeOptions.isPublicReview || !isValidProjectUuid(canvas?.projectUuid) || !runtimeOptions.miyooHomeDir) return;
  const uuid = canvas.projectUuid.trim().toLowerCase();
  const migrateKey = `${descDir}|${uuid}|${effectiveProfileDir ?? ''}|${runtimeOptions.miyooHomeDir}`;
  if (migratedLegacyMediaKeys.has(migrateKey)) return;
  if (migratedLegacyMediaKeys.size >= MAX_MIGRATED_MEDIA_CACHE) migratedLegacyMediaKeys.clear();
  migratedLegacyMediaKeys.add(migrateKey);
  try {
    await migrateLegacyReviewMedia(descDir, { projectUuid: uuid, profileDir: effectiveProfileDir ?? null, homeDir: runtimeOptions.miyooHomeDir });
  } catch {
    // 迁移失败不阻断正常加载，后续仍由回退作用域兜底读取
  }
}

/**
 * @param {string} projectDir
 * @param {string | undefined | null} [profileDir]
 * @param {any} [replacement]
 * @param {string | null | undefined} [host]
 * @param {any[]} [previews]
 * @param {string} [slug]
 * @param {Record<string, any>} [runtimeOptions]
 * @returns {Promise<any>}
 */
export async function loadProject(projectDir, profileDir, replacement, host, previews = [], slug, runtimeOptions = {}) {
  const descDir = path.join(projectDir, 'canvas');
  /** @type {Array<{ level: string, path: string, code: string, message: string }>} */
  const readDiagnostics = [];
  /** @type {Record<string, string | null>} */
  const etags = { canvas: null, layout: null, annotations: null, profile: null, overrides: null, mocks: null };
  /** @param {string} name @param {string} code @param {string} message */
  const issue = (name, code, message) => readDiagnostics.push({ level: 'error', path: '/' + name + '.json', code, message });
  /** @param {string} dir @param {string} name @param {boolean} [optional] */
  async function document(dir, name, optional = false) {
    try {
      if (replacement?.name === name) return replacement.data;
      const result = await readCachedDocument(path.join(dir, name + '.json'));
      if (Object.hasOwn(etags, name)) etags[name] = result.etag;
      return result.data;
    } catch (error) {
      if (optional && /** @type {any} */ (error).code === 'ENOENT') return undefined;
      if (error instanceof StoreError) issue(name, error.code, error.message);
      else issue(name, 'FILE_READ_ERROR', '无法读取描述文件');
    }
  }

  for (const name of ['profile', 'overrides']) {
    try {
      await lstat(path.join(descDir, name + '.json'));
      issue(name, 'PROFILE_IN_REPO', '本机配置不得从描述目录加载');
    } catch (error) {
      if (/** @type {any} */ (error).code !== 'ENOENT') issue(name, 'FILE_READ_ERROR', '无法检查描述目录');
    }
  }

  /** @type {any} */
  let profile;
  /** @type {any} */
  let overrides;
  const effectiveProfileDir = runtimeOptions.isPublicReview ? undefined : (profileDir ?? undefined);
  if (effectiveProfileDir && !readDiagnostics.length) {
    ({ profile, overrides } = await readIsolatedProfileDocs({
      projectDir, descDir, effectiveProfileDir, document, issue,
    }));
  }

  const canvas = await document(descDir, 'canvas');
  const layout = await document(descDir, 'layout', true);
  const annotations = await document(descDir, 'annotations', true);
  const loadedMocks = await loadProjectMocksFast(descDir);
  etags.mocks = loadedMocks.etag;
  const documents = { canvas, layout, annotations, profile, overrides };
  const options = { origin: /** @type {'local' | 'repo'} */ (effectiveProfileDir ? 'local' : 'repo'), profileDir: effectiveProfileDir, descDir, realpath };
  /** @param {Record<string, any>} input */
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
    if (replacement.name === 'layout' && !readDiagnostics.length && canvas && typeof canvas === 'object') {
      const baseKey = `${projectDir}|${effectiveProfileDir ?? ''}|${etags.canvas}|${etags.annotations}|${etags.profile}|${etags.overrides}|${etags.mocks}`;
      let baseEntry = baseNonLayoutDiagCache.get(baseKey);
      if (!baseEntry) {
        const baseDiagnostics = await collect({ ...documents, layout: undefined });
        const hasBaseErrors = baseDiagnostics.some(item => item.level === 'error');
        const canvasIdsStub = hasBaseErrors ? null : buildMinimalCanvasIdsStub(canvas);
        baseEntry = { baseDiagnostics, hasBaseErrors, canvasIdsStub };
        setBoundedMap(baseNonLayoutDiagCache, baseKey, baseEntry, MAX_BASE_DIAG_CACHE);
      }
      if (!baseEntry.hasBaseErrors && baseEntry.canvasIdsStub) {
        /** @param {any} targetLayout @param {string | null} [knownEtag] */
        const validateLayoutOnly = async (targetLayout, knownEtag = null) => {
          if (targetLayout === undefined) return [];
          const lKey = knownEtag ? `${etags.canvas}:${knownEtag}` : null;
          if (lKey && layoutOnlyDiagCache.has(lKey)) return layoutOnlyDiagCache.get(lKey);
          const issues = (await validate({ canvas: baseEntry.canvasIdsStub, layout: targetLayout }, { origin: 'repo' }))
            .filter(item => item.path.startsWith('/layout.json'));
          if (lKey) setBoundedMap(layoutOnlyDiagCache, lKey, issues, MAX_BASE_DIAG_CACHE * 2);
          return issues;
        };
        const [nextLayoutDiags, prevLayoutDiags] = await Promise.all([
          validateLayoutOnly(documents.layout, null),
          validateLayoutOnly(replacement.original, replacement.originalEtag ?? null),
        ]);
        return {
          diagnostics: [...baseEntry.baseDiagnostics, ...nextLayoutDiags],
          previousDiagnostics: [...baseEntry.baseDiagnostics, ...prevLayoutDiags],
        };
      }
    }
    const before = { ...documents, [replacement.name]: replacement.original };
    return { diagnostics: await collect(documents), previousDiagnostics: await collect(before) };
  }

  const diagnostics = await collect(documents);
  if (diagnostics.some(item => item.level === 'error')) return { diagnostics };
  await maybeMigrateLegacyMediaOnce(descDir, canvas, effectiveProfileDir, runtimeOptions);
  const publicEtags = {
    canvas: etags.canvas,
    layout: etags.layout,
    annotations: etags.annotations,
    profile: etags.profile,
    mocks: etags.mocks,
  };
  const scope = await reviewMediaPrimaryScope(descDir);
  const view = applyOverrides(canvas, overrides);
  const rawRoutingProfile = runtimeOptions.isPublicReview ? (runtimeOptions.cloudProfile ?? null) : profile;
  const effectiveRoutingProfile = mergeProfileServicesWithCanvas(rawRoutingProfile, canvas);
  return {
    canvas,
    layout: layout ?? null,
    annotations: annotations ?? null,
    view,
    devices: profile?.devices ?? {},
    profileNativeApps: runtimeOptions.isPublicReview ? null : (profile?.nativeApps ?? null),
    diagnostics,
    scope,
    etags: publicEtags,
    ...(host && {
      routing: proxyRuntime(effectiveRoutingProfile, host, previews, slug, {
        scenes: view?.scenes ?? [],
        identities: canvas?.identities ?? [],
        mocks: loadedMocks.mocks,
        mockSummaries: loadedMocks.summaries,
        publicProtocol: runtimeOptions.publicProtocol,
        flatSubdomains: runtimeOptions.flatSubdomains,
        isPublicReview: Boolean(runtimeOptions.isPublicReview),
        identityHmacKey: runtimeOptions.sessionSecret ?? null, descDir,
      }),
    }),
  };
}
