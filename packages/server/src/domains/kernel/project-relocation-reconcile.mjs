// @ts-check
import { accessSync, constants } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { isValidProjectUuid, patch, read } from '@miyoo/schema';
import { disposeQuietly, formatErrorMessage, ignoreExpectedError, isExpectedErrorCode } from '@miyoo/schema/errors';
import { ensureCanvasProjectUuidOnDisk } from '../changes/changes-ownership.mjs';
import { redactHeadersAndSecrets } from '../security-public/public-proxy-policy.mjs';
import { acquireProjectDocsLock } from '../storage/mutation-coordinator.mjs';
import { rebindLedgerReceiptsProjectId } from '../storage/sqlite-ledger.mjs';
import { resolveRelocatedRecentProject, samePath } from './control.mjs';
import { profileDirFor } from './project-location.mjs';
import { readOptionalJsonFile as readOptionalJson } from './v14-routes.mjs';

export { readOptionalJson };

/** @param {{ profileDir?: string | null, projectId: string }} meta @param {string} capturedMiyooHome @returns {string | undefined} */
export function resolveEffectiveProfileDirForMeta(meta, capturedMiyooHome) {
  if (meta.profileDir !== undefined && meta.profileDir !== null) return meta.profileDir;
  const candidate = profileDirFor(meta.projectId, capturedMiyooHome);
  return ignoreExpectedError(() => {
    accessSync(path.join(candidate, 'profile.json'), constants.R_OK);
    return candidate;
  }, ['ENOENT', 'ENOTDIR'], undefined);
}

/** @param {string} label */
const logRelocationError = label => /** @param {unknown} error */ error => {
  console.error(`[miyoo-server] ${label}: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
};

/** @param {string} file */
async function readOptionalSchemaDoc(file) {
  try {
    return await read(file);
  } catch (error) {
    if (isExpectedErrorCode(error, ['ENOENT'])) return null;
    throw error;
  }
}

/**
 * 仅在通过 `projectUuid` 核验合法搬迁并继承托管 `profileDir` 时调用：
 * 1) 经统一写盘锁 + `@miyoo/schema` 将受管 `profile.json#id` 平滑对齐至新 `projectId`；
 * 2) 经 `sqlite-ledger.mjs` 事务内受控函数将已有账本 `ledger_meta.receipts_project_id` 对齐至新 `projectId`（不存在账本时不新建）。
 * @param {{ projectDir: string, profileDir: string, projectId: string }} params
 */
async function reconcileRelocatedProfileAndLedger({ projectDir, profileDir, projectId }) {
  const profileFile = path.join(profileDir, 'profile.json');
  const profileStat = await ignoreExpectedError(() => lstat(profileFile), ['ENOENT', 'ENOTDIR'], null);
  if (profileStat && profileStat.isFile() && !profileStat.isSymbolicLink()) {
    await acquireProjectDocsLock(projectDir, ['profile'], async () => {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const current = await readOptionalSchemaDoc(profileFile);
        if (!current?.data || !current.data.id || current.data.id === projectId) return;
        try {
          await patch(profileFile, (/** @type {Record<string, unknown>} */ draft) => {
            draft.id = projectId;
          }, { expectedEtag: current.etag ?? null });
          return;
        } catch (error) {
          if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ETAG_CONFLICT' && attempt < 5) continue;
          throw error;
        }
      }
    });
  }
  rebindLedgerReceiptsProjectId({ projectDir, profileDir, projectId });
}

/**
 * @param {{ rawProfileDir: unknown, projectId: string, resolvedDir: string, canvasJson: Record<string, unknown> | null, capturedMiyooHome: string, isPublicReview: boolean }} opts
 * @returns {Promise<{ effectiveProfileDir: string | null | undefined, relocated: { entry: { projectDir?: string | null, projectUuid?: string | null, profileDir?: string | null, slug?: string | null }, profileDir: string | null, slug: string | null, matchedBy: 'path' | 'projectUuid' } | null }>}
 */
export async function resolveRegisterProfileAndRelocation({ rawProfileDir, projectId, resolvedDir, canvasJson, capturedMiyooHome, isPublicReview }) {
  let effectiveProfileDir = rawProfileDir === undefined ? undefined : (rawProfileDir === null ? null : path.resolve(/** @type {string} */ (rawProfileDir)));
  if (effectiveProfileDir === undefined) {
    const candidate = profileDirFor(projectId, capturedMiyooHome);
    effectiveProfileDir = ignoreExpectedError(() => {
      accessSync(path.join(candidate, 'profile.json'), constants.R_OK);
      return candidate;
    }, ['ENOENT', 'ENOTDIR'], undefined);
  }
  const canvasUuid = isValidProjectUuid(canvasJson?.projectUuid) ? canvasJson.projectUuid.trim().toLowerCase() : null;
  const relocated = !isPublicReview
    ? await resolveRelocatedRecentProject({
        projectDir: resolvedDir,
        projectUuid: canvasUuid,
        miyooHomeDir: capturedMiyooHome,
      })
    : null;
  let shouldRebindRelocated = false;
  if (effectiveProfileDir === undefined && relocated?.profileDir) {
    effectiveProfileDir = relocated.profileDir;
    if (relocated.matchedBy === 'projectUuid') shouldRebindRelocated = true;
  }
  if (!isPublicReview && !shouldRebindRelocated && relocated?.matchedBy === 'path' && relocated.profileDir && effectiveProfileDir) {
    const sameProfile = await samePath(effectiveProfileDir, relocated.profileDir);
    const inheritedDirId = path.basename(relocated.profileDir);
    if (sameProfile && canvasUuid && relocated.entry?.projectUuid === canvasUuid && inheritedDirId !== projectId) {
      const existingProfile = await readOptionalJson(path.join(relocated.profileDir, 'profile.json'));
      if (existingProfile?.id === inheritedDirId) shouldRebindRelocated = true;
    }
  }
  if (!isPublicReview && shouldRebindRelocated && effectiveProfileDir) {
    await disposeQuietly(
      () => reconcileRelocatedProfileAndLedger({ projectDir: resolvedDir, profileDir: effectiveProfileDir, projectId }),
      logRelocationError('搬迁继承对齐 profile.json 与账本失败'),
    );
  }
  return { effectiveProfileDir, relocated };
}

/**
 * 非只读公网且非内置示例项目加载时，若 `canvas.json` 缺少合法 `projectUuid`，持锁补齐并同步登记表与旧评审媒体。
 * @param {{ projectDir: string, canvasFile?: string, canvasJson?: Record<string, unknown> | null, profileDir?: string | null, miyooHomeDir?: string | null, isPublicReview?: boolean, isBuiltin?: boolean, label?: string }} opts
 */
export async function ensureProjectUuidOnLoad({
  projectDir, canvasFile = path.join(projectDir, 'canvas', 'canvas.json'),
  canvasJson = undefined, profileDir = null, miyooHomeDir = null,
  isPublicReview = false, isBuiltin = false, label = '加载项目补齐 projectUuid 失败',
}) {
  if (isPublicReview || isBuiltin) return;
  const doc = canvasJson !== undefined ? canvasJson : await readOptionalJson(canvasFile);
  if (!doc || isValidProjectUuid(doc.projectUuid)) return;
  await disposeQuietly(
    () => ensureCanvasProjectUuidOnDisk({
      projectReal: projectDir,
      canvasFile,
      profileDir: profileDir ?? null,
      miyooHomeDir: miyooHomeDir ?? null,
      readOptionalDoc: readOptionalSchemaDoc,
    }),
    logRelocationError(label),
  );
}
