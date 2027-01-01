// @ts-check
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { withFileLock, withFileLocks, writeLockedJson } from '@miyoo/schema';
import {
  COMPONENT_LIBRARY_FILENAME,
  COMPONENT_LIBRARY_LOCAL_FILENAME,
  COMPONENT_LIBRARY_SCHEMA_UNSUPPORTED_CODE,
  COMPONENT_LIBRARY_SCHEMA_VERSION,
  collectAllowedFrameOrigins,
  createEmptyComponentLibrary,
  isUnsupportedComponentLibrarySchemaVersion,
  mergeComponentLibrary,
  normalizeComponentLibrary,
  projectPublicComponentLibrary,
  sanitizeRelativePath,
  sanitizeSafeUrl,
  validateComponentLibrary,
} from '@miyoo/schema/component-library';
import {
  COMPONENT_LIBRARY_MAX_ASSET_BYTES,
  COMPONENT_LIBRARY_MAX_DOC_BYTES,
  readComponentAssetFile,
  readComponentDocFile,
  readUpstreamManifest,
  validateRepoPath,
} from './component-library-files.mjs';
import { miyooHome } from '../kernel/project-location.mjs';

export {
  COMPONENT_LIBRARY_MAX_ASSET_BYTES,
  COMPONENT_LIBRARY_MAX_DOC_BYTES,
  readComponentAssetFile,
  readComponentDocFile,
  readUpstreamManifest,
  validateRepoPath,
};

/** @type {AsyncLocalStorage<{ withInternalWrite?: any }>} */
const componentLibraryWriteAls = new AsyncLocalStorage();

/** @template T @param {{ withInternalWrite?: any }} ctx @param {() => Promise<T>} fn */
export function runWithComponentLibraryWriteContext(ctx, fn) {
  return componentLibraryWriteAls.run({ withInternalWrite: ctx?.withInternalWrite ?? null }, fn);
}

/** @param {string} repoRealPath */
export function computeLibraryKey(repoRealPath) {
  return createHash('sha256').update(repoRealPath).digest('hex').slice(0, 16);
}

/** @param {string} libraryKey @param {string | undefined} [overrideHome] */
export function sharedLibraryFilePath(libraryKey, overrideHome) {
  return path.join(miyooHome(overrideHome), 'component-libraries', `${libraryKey}.json`);
}

/** @param {string} profileDir */
export const localMountFilePath = profileDir => path.join(profileDir, COMPONENT_LIBRARY_LOCAL_FILENAME);

/** @param {string} descDir */
export const snapshotFilePath = descDir => path.join(descDir, COMPONENT_LIBRARY_FILENAME);

/** @param {string} filePath @returns {Promise<any>} */
async function readJsonIfExists(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch (error) {
    const err = /** @type {any} */ (error);
    if (err?.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

/** @param {number} version */
function unsupportedLibrarySchemaResult(version) {
  return {
    ok: false,
    code: COMPONENT_LIBRARY_SCHEMA_UNSUPPORTED_CODE,
    errors: [`组件库 schemaVersion (${version}) 高于当前支持版本 (${COMPONENT_LIBRARY_SCHEMA_VERSION})，仅允许只读访问`],
  };
}

/** @param {any} a */
function timestampOf(a) {
  const t = typeof a?.source?.updatedAt === 'string' ? Date.parse(a.source.updatedAt) : NaN;
  return Number.isFinite(t) ? t : 0;
}

/** @param {any} doc */
const hasLibraryContent = doc => Boolean(doc && (doc.source?.name || doc.components?.length || doc.categories?.length));

/** @param {string | null | undefined} profileDir */
export async function readLocalMount(profileDir) {
  if (!profileDir) return null;
  const raw = await readJsonIfExists(localMountFilePath(profileDir));
  if (!raw || typeof raw !== 'object') return null;
  /** @type {{ repoPath: string | null, localPreviewBaseUrl?: string, updatedAt: string | null }} */
  const out = {
    repoPath: typeof raw.repoPath === 'string' && raw.repoPath.trim() ? raw.repoPath.trim() : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
  const preview = sanitizeSafeUrl(raw.localPreviewBaseUrl);
  if (preview) out.localPreviewBaseUrl = preview;
  return out;
}

/**
 * 写入 L0 本机挂载指针（仅归 `profileDir`，绝不进业务仓 Git）。
 * @param {string | null | undefined} profileDir
 * @param {any} patch
 */
export async function writeLocalMount(profileDir, patch) {
  if (!profileDir) return { ok: false, message: '缺少本机 profileDir，无法保存组件库挂载指针' };
  const mountFile = localMountFilePath(profileDir);
  await mkdir(path.dirname(mountFile), { recursive: true });
  return withFileLock(mountFile, async () => {
    const existingRaw = await readJsonIfExists(mountFile);
    if (isUnsupportedComponentLibrarySchemaVersion(existingRaw)) {
      return {
        ok: false,
        code: COMPONENT_LIBRARY_SCHEMA_UNSUPPORTED_CODE,
        message: `组件库挂载配置 schemaVersion (${existingRaw.schemaVersion}) 高于当前支持版本 (${COMPONENT_LIBRARY_SCHEMA_VERSION})，仅允许只读访问`,
      };
    }
    const existing = (await readLocalMount(profileDir)) ?? { repoPath: null, updatedAt: null };
    /** @type {{ repoPath: string | null, localPreviewBaseUrl?: string, updatedAt: string }} */
    const next = {
      repoPath: existing.repoPath,
      ...(existing.localPreviewBaseUrl ? { localPreviewBaseUrl: existing.localPreviewBaseUrl } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (Object.hasOwn(patch, 'repoPath')) {
      if (patch.repoPath === null || patch.repoPath === '') {
        next.repoPath = null;
      } else {
        const check = await validateRepoPath(patch.repoPath);
        if (!check.ok) return check;
        next.repoPath = check.repoPath;
      }
    }
    if (Object.hasOwn(patch, 'localPreviewBaseUrl')) {
      if (patch.localPreviewBaseUrl === null || patch.localPreviewBaseUrl === '') {
        delete next.localPreviewBaseUrl;
      } else {
        const safe = sanitizeSafeUrl(patch.localPreviewBaseUrl);
        if (!safe) return { ok: false, message: 'localPreviewBaseUrl 仅支持有效的 http/https 链接' };
        next.localPreviewBaseUrl = safe;
      }
    }
    await writeLockedJson(mountFile, next, { holdLock: false });
    return { ok: true, localMount: next };
  });
}

/**
 * 读取四层组件库合并状态：公网只读 L3 白名单投影；本地合并 L1 + L2 + L3（含 L3->L2 自动预热）。
 * @param {{ descDir: string, profileDir?: string | null, miyooHomeDir?: string, isPublicReview?: boolean }} options
 */
export async function readComponentLibraryState({ descDir, profileDir = null, miyooHomeDir, isPublicReview = false }) {
  const snapshotFile = snapshotFilePath(descDir);
  const rawL3 = await readJsonIfExists(snapshotFile);
  const l3 = rawL3 ? normalizeComponentLibrary(rawL3, { strict: false }) : null;

  if (isPublicReview) {
    const projected = l3 ? projectPublicComponentLibrary(l3) : null;
    return {
      library: projected,
      repoMounted: false,
      mountStatus: 'public-readonly',
      localMount: null,
      libraryKey: null,
      sharedFile: null,
      manifestFile: null,
      allowedFrameOrigins: projected ? collectAllowedFrameOrigins(projected, { isPublicReview: true }) : [],
    };
  }

  const localMount = await readLocalMount(profileDir);
  let repoReal = null;
  let mountStatus = 'unmounted';
  if (localMount?.repoPath) {
    const check = await validateRepoPath(localMount.repoPath);
    if (check.ok) {
      repoReal = check.repoPath;
      mountStatus = 'mounted';
    } else {
      mountStatus = 'invalid-path';
    }
  }

  const libraryKey = repoReal ? computeLibraryKey(repoReal) : null;
  const sharedFile = libraryKey ? sharedLibraryFilePath(libraryKey, miyooHomeDir) : null;
  const rawL2 = sharedFile ? await readJsonIfExists(sharedFile) : null;
  let l2 = rawL2 ? normalizeComponentLibrary(rawL2, { strict: false }) : null;

  if (
    sharedFile
    && l3
    && hasLibraryContent(l3)
    && !isUnsupportedComponentLibrarySchemaVersion(rawL3)
    && !isUnsupportedComponentLibrarySchemaVersion(rawL2)
    && (!l2 || timestampOf(l3) > timestampOf(l2))
  ) {
    try {
      await mkdir(path.dirname(sharedFile), { recursive: true });
      l2 = await withFileLock(sharedFile, async () => {
        const latestRaw = await readJsonIfExists(sharedFile);
        if (isUnsupportedComponentLibrarySchemaVersion(latestRaw)) {
          return normalizeComponentLibrary(latestRaw, { strict: false });
        }
        const latest = latestRaw ? normalizeComponentLibrary(latestRaw, { strict: false }) : null;
        if (latest && timestampOf(latest) >= timestampOf(l3)) return latest;
        const warmed = mergeComponentLibrary(latest ?? createEmptyComponentLibrary(), l3, { now: () => l3.source.updatedAt || new Date().toISOString() });
        warmed.revision = Math.max(latest?.revision ?? 0, l3.revision ?? 0);
        await writeLockedJson(sharedFile, warmed, { holdLock: false });
        return warmed;
      });
    } catch { /* 预热失败不阻断只读展示 */ }
  }

  const baseDoc = l2 && l3
    ? (timestampOf(l3) > timestampOf(l2) ? mergeComponentLibrary(l2, l3, { now: () => l3.source.updatedAt || new Date().toISOString() }) : l2)
    : (l2 ?? l3);
  const manifestPath = baseDoc?.source?.manifestPath;
  const l1 = repoReal && manifestPath ? await readUpstreamManifest(repoReal, manifestPath) : null;
  const manifestFile = repoReal && manifestPath ? path.join(repoReal, manifestPath) : null;

  let library = baseDoc ?? l1;
  if (l1 && baseDoc) {
    library = mergeComponentLibrary(l1, baseDoc, { now: () => baseDoc.source.updatedAt || new Date().toISOString() });
    library.revision = baseDoc.revision ?? 0;
  }
  const allowedFrameOrigins = collectAllowedFrameOrigins(library, {
    isPublicReview: false,
    localPreviewBaseUrl: localMount?.localPreviewBaseUrl ?? null,
  });

  return {
    library: hasLibraryContent(library) ? library : null,
    repoMounted: Boolean(repoReal),
    mountStatus,
    localMount: localMount ? {
      repoPath: repoReal ?? localMount.repoPath,
      ...(localMount.localPreviewBaseUrl ? { localPreviewBaseUrl: localMount.localPreviewBaseUrl } : {}),
      updatedAt: localMount.updatedAt,
    } : null,
    libraryKey,
    sharedFile,
    manifestFile,
    allowedFrameOrigins,
  };
}

/**
 * 写入 L0（可选）+ 并发锁写 L2 + 强制脱敏双写 L3 快照（绝不落盘 `repoPath`）
 * @param {{ descDir: string, profileDir?: string | null, miyooHomeDir?: string, localMount?: any, library?: any, merge?: boolean, removeComponentIds?: string[], withInternalWrite?: ((docs: string[], fn: () => Promise<any>) => Promise<any>) | null, now?: () => string }} options
 */
export async function writeComponentLibraryState({
  descDir,
  profileDir = null,
  miyooHomeDir,
  localMount,
  library,
  merge = true,
  removeComponentIds = [],
  withInternalWrite = null,
  now = () => new Date().toISOString(),
}) {
  const effectiveInternalWrite = typeof withInternalWrite === 'function'
    ? withInternalWrite
    : (componentLibraryWriteAls.getStore()?.withInternalWrite ?? null);
  const executeWrite = async () => {
    if (localMount !== undefined) {
      const mountRes = await writeLocalMount(profileDir, localMount);
      if (!mountRes.ok) return { ok: false, errors: [mountRes.message] };
    }
    const hasLibraryPatch = library !== undefined || (Array.isArray(removeComponentIds) && removeComponentIds.length > 0);
    if (!hasLibraryPatch) {
      const state = await readComponentLibraryState({ descDir, profileDir, miyooHomeDir, isPublicReview: false });
      return { ok: true, state, updatedAt: state.library?.source?.updatedAt ?? now(), revision: state.library?.revision ?? 0 };
    }
    const src = library?.source;
    if (src && typeof src === 'object' && typeof src.repoPath === 'string' && src.repoPath.trim()) {
      return { ok: false, errors: ['source.repoPath 禁止写入项目级 component-library.json，请改用 localMount.repoPath'] };
    }
    const currentMount = await readLocalMount(profileDir);
    const validMount = currentMount?.repoPath ? await validateRepoPath(currentMount.repoPath) : null;
    const repoReal = validMount?.ok ? validMount.repoPath : null;
    const snapshotFile = snapshotFilePath(descDir);
    const sharedFile = repoReal ? sharedLibraryFilePath(computeLibraryKey(repoReal), miyooHomeDir) : null;
    if (isUnsupportedComponentLibrarySchemaVersion(library)) {
      return unsupportedLibrarySchemaResult(library.schemaVersion);
    }

    const writeResult = await withFileLocks([snapshotFile, sharedFile], async () => {
      const rawL3 = await readJsonIfExists(snapshotFile);
      if (isUnsupportedComponentLibrarySchemaVersion(rawL3)) {
        return unsupportedLibrarySchemaResult(rawL3.schemaVersion);
      }
      const rawL2 = sharedFile ? await readJsonIfExists(sharedFile) : null;
      if (isUnsupportedComponentLibrarySchemaVersion(rawL2)) {
        return unsupportedLibrarySchemaResult(rawL2.schemaVersion);
      }
      const l3 = rawL3 ? normalizeComponentLibrary(rawL3, { strict: false }) : null;
      const l2 = rawL2 ? normalizeComponentLibrary(rawL2, { strict: false }) : null;
      const base = l2 && l3 ? (timestampOf(l3) > timestampOf(l2) ? l3 : l2) : (l2 ?? l3 ?? createEmptyComponentLibrary());
      const incoming = library && typeof library === 'object' ? library : {};
      const candidate = merge
        ? mergeComponentLibrary(base, incoming, { now, removeComponentIds })
        : { ...incoming, revision: base.revision };
      const checked = validateComponentLibrary(candidate, { now });
      if (!checked.ok) return checked;

      const nextRevision = Math.max(l2?.revision ?? 0, l3?.revision ?? 0) + 1;
      const cleanDoc = { ...checked.data, revision: nextRevision, source: { ...checked.data.source, updatedAt: now() } };
      if (sharedFile) await writeLockedJson(sharedFile, cleanDoc, { holdLock: false });
      await writeLockedJson(snapshotFile, cleanDoc, { holdLock: false });
      return { ok: true, data: cleanDoc };
    });
    if (!writeResult.ok) return writeResult;
    const state = await readComponentLibraryState({ descDir, profileDir, miyooHomeDir, isPublicReview: false });
    return { ok: true, state, updatedAt: writeResult.data.source.updatedAt, revision: writeResult.data.revision };
  };
  return typeof effectiveInternalWrite === 'function'
    ? effectiveInternalWrite(['component-library'], executeWrite)
    : executeWrite();
}

/** @param {{ descDir: string, profileDir?: string | null, miyooHomeDir?: string, isPublicReview?: boolean }} options */
export async function readComponentLibraryFrameOrigins({ descDir, profileDir = null, miyooHomeDir, isPublicReview = false }) {
  try {
    const state = await readComponentLibraryState({ descDir, profileDir, miyooHomeDir, isPublicReview });
    return state.allowedFrameOrigins;
  } catch {
    return [];
  }
}

/** @param {{ descDir: string, profileDir?: string | null, miyooHomeDir?: string, isPublicReview?: boolean }} options */
export async function getComponentLibraryWatchTargets({ descDir, profileDir = null, miyooHomeDir, isPublicReview = false }) {
  const snapshotFile = snapshotFilePath(descDir);
  if (isPublicReview) return { files: [snapshotFile] };
  const localMount = await readLocalMount(profileDir);
  const validMount = localMount?.repoPath ? await validateRepoPath(localMount.repoPath) : null;
  if (!validMount?.ok) return { files: [snapshotFile] };
  const sharedFile = sharedLibraryFilePath(computeLibraryKey(validMount.repoPath), miyooHomeDir);
  const l3 = await readJsonIfExists(snapshotFile);
  const l2 = await readJsonIfExists(sharedFile);
  const manifestPath = sanitizeRelativePath(l2?.source?.manifestPath ?? l3?.source?.manifestPath, 512);
  const files = [snapshotFile, sharedFile];
  if (manifestPath) files.push(path.join(validMount.repoPath, manifestPath));
  return { files };
}
