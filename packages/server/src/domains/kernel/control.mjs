// @ts-check
import { ensureProjectServer as ensureHostProjectServer } from '@miyoo/schema/host';
import { RUNTIME_VERSION } from './version.mjs';

export { migrateLegacyReviewMedia } from './review-media-migrate.mjs';

export {
  allocateSlugInList,
  CANVAS_HOSTNAME,
  canvasOriginFor,
  cleanRecentProjects,
  DEFAULT_PROJECT_STAGE,
  directoryExists,
  fetchServerStatus,
  findSystemNode,
  hasValidCanvasProject,
  isBuiltinExampleProject,
  isCanvasServerPid,
  isValidProjectStage,
  isValidStatusPayload,
  LEGACY_CANVAS_HOSTNAME,
  localRequest,
  lockFileExists,
  matchCanvasServerCommand,
  normalizeProjectStage,
  pidAlive,
  portFromOrigin,
  PROJECT_STAGES,
  readLegacyServerLock,
  readRecentProjects,
  readServerLock,
  recordRecentProject,
  resolveRelocatedRecentProject,
  samePath,
  statusMatchesTargetPort,
  stopLegacyProbeIfPresent,
  stopRunningServer,
  syncRecentProjectUuid,
  updateRecentProjectStage,
  verifyLockHolder,
  withRegistryLock,
} from '@miyoo/schema/host';

/**
 * @param {Parameters<typeof ensureHostProjectServer>[0]} options
 * @returns {Promise<{ action: string, status: Record<string, unknown>, origin: string, project?: Record<string, unknown> | null, registryWarning?: string | null }>}
 */
export function ensureProjectServer(options) {
  return ensureHostProjectServer({
    expectedVersion: RUNTIME_VERSION,
    ...options,
  });
}
