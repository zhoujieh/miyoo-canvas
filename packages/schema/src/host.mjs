// @ts-check
export {
  buildSanitizedOrcaEnv,
  redactHostText,
  STRIPPED_ORCA_PARENT_ENV_KEYS,
} from './host/redact.mjs';

export {
  allocateSlugInList,
  DEFAULT_SERVER_PORT,
  deriveBaseSlug,
  findNearestCanvasProjectRoot,
  hasValidCanvasProject,
  isBroadSystemOrHomeDir,
  isManagedProfileDir,
  isValidSlug,
  legacyLockFilePath,
  legacyProbeLockFilePath,
  lockFilePath,
  miyooHome,
  normalizeSlugSegment,
  profileDirFor,
  projectIdFor,
  recentProjectsFilePath,
  RESERVED_SLUGS,
  resolveProjectLocation,
  runtimeDir,
  SLUG_MAX_LENGTH,
  SLUG_MIN_LENGTH,
  SLUG_PATTERN,
  truncateSlug,
  within,
} from './host/location.mjs';

export {
  compareNodeVersions,
  ensureSafeProcessCwd,
  findSystemNode,
  isReadableDir,
  isSupportedNodeVersion,
  MIN_NODE_VERSION,
  parseNodeVersion,
  resolveNeutralCwd,
  resolveSafeCwd,
} from './host/node-runtime.mjs';

export {
  CANVAS_HOSTNAME,
  canvasOriginFor,
  fetchServerStatus,
  isCanvasServerPid,
  isValidStatusPayload,
  localRequest,
  lockFileExists,
  matchCanvasServerCommand,
  normalizeSlashes,
  pidAlive,
  portFromOrigin,
  readLegacyServerLock,
  readServerLock,
  statusMatchesTargetPort,
} from './host/process.mjs';

export {
  applyProjectStageUpdate,
  DEFAULT_PROJECT_STAGE,
  isValidProjectStage,
  normalizeProjectStage,
  normalizeStageOrder,
  PROJECT_STAGES,
} from './host/project-stage.mjs';

export {
  cleanRecentProjects,
  directoryExists,
  isBuiltinExampleProject,
  readRecentProjects,
  recordRecentProject,
  resolveRelocatedRecentProject,
  samePath,
  syncRecentProjectUuid,
  updateRecentProjectStage,
  withRegistryLock,
} from './host/registry.mjs';

export {
  ensureProjectServer,
  LEGACY_CANVAS_HOSTNAME,
  stopLegacyProbeIfPresent,
  stopRunningServer,
  verifyLockHolder,
} from './host/control.mjs';
