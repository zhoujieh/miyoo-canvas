// @ts-check
export const boardStatusLabels = {
  draft: '草稿',
  ready: '就绪',
  todo: '待完成',
  pending: '待完成',
  deprecated: '已弃用',
};

export const boardSlowAfter = 1500;
export const boardLoadDeadline = 15_000;
export const boardLoadLabels = {
  loading: '加载中',
  failed: '加载失败',
  previewOffline: '预览已下线',
  retry: '重试',
};

/**
 * 判断画板当前显示态是否允许触发客户端活页截图：
 * 本地与公网评审双模式均允许对已挂载的 live / warm / flushing 活页本地截屏；
 * 服务端无头截屏 /api/board-snapshot 仍由 resolveSnapshotFetchPlan 对公网模式严格禁行。
 */
export function canCaptureLiveSnapshot(/** @type {any} */ { display, flushing = false } = {}) {
  return display === 'live' || display === 'warm' || Boolean(flushing);
}

/**
 * 计算非实时画板的快照拉取与超时策略：
 * - queued 排队态严禁触发后端新截屏（仅读 cached=1 磁盘缓存），且挂起 15s 超时倒计时；
 * - prefetch 预读态同样仅读缓存且不计超时；
 * - snapshot 态在无缓存且非历史已加载时才发起完整快照请求并启用 15s 超时。
 */
export function resolveSnapshotFetchPlan(/** @type {any} */ {
  display,
  effectiveLive = false,
  basePage = true,
  isPublicReview = false,
  hasImage = false,
  hasLoadedLive = false,
  forceRefresh = false,
  snapshotRevision = 0,
}) {
  const queued = display === 'queued';
  const prefetch = display === 'prefetch';
  if (effectiveLive || !basePage) {
    return { shouldFetch: false, useCacheOnly: false, startDeadline: false, initialStatus: null };
  }
  if (isPublicReview) {
    return {
      shouldFetch: false,
      useCacheOnly: true,
      startDeadline: false,
      initialStatus: hasImage ? 'ready' : (queued ? 'loading' : 'empty'),
    };
  }
  if (display === 'deferred') {
    const initialStatus = hasImage ? 'ready' : (hasLoadedLive && !forceRefresh ? 'empty' : null);
    return { shouldFetch: false, useCacheOnly: true, startDeadline: false, initialStatus };
  }
  if (!prefetch && !queued && display !== 'snapshot') {
    return { shouldFetch: false, useCacheOnly: false, startDeadline: false, initialStatus: null };
  }
  const effectiveForceRefresh = !queued && Boolean(forceRefresh);
  if (hasImage && !effectiveForceRefresh) {
    return { shouldFetch: false, useCacheOnly: true, startDeadline: false, initialStatus: 'ready' };
  }
  const useCacheOnly = prefetch || queued || (Boolean(hasLoadedLive) && !effectiveForceRefresh && snapshotRevision === 0);
  return {
    shouldFetch: true,
    useCacheOnly,
    startDeadline: !useCacheOnly,
    initialStatus: useCacheOnly ? (queued ? 'loading' : 'empty') : 'loading',
    forceRefresh: effectiveForceRefresh,
  };
}

/**
 * 仅在实时态（display === 'live'）更新各层及最近一次的状态栏浅/深色调；
 * 进入 warm / deferred / snapshot 后严格锁定上次实时态采样结果，防止缩小时色调瞬闪。
 */
export function resolveLockedStatusAppearance(/** @type {any} */ display, /** @type {any} */ activeLayerId, /** @type {any} */ liveAppearance, /** @type {any} */ cache) {
  const byLayer = cache.byLayer;
  if (display === 'live' && liveAppearance) {
    byLayer.set(activeLayerId, liveAppearance);
    cache.lastLive = liveAppearance;
  }
  const cached = byLayer.get(activeLayerId) ?? cache.lastLive ?? null;
  return display === 'live' ? (liveAppearance ?? cached) : cached;
}

/**
 * 构建包含设备安全区与隐藏刘海偏好的快照缓存键版本串。
 */
export function buildBoardSnapshotKey(/** @type {any} */ boardId, /** @type {any} */ {
  source,
  context,
  theme,
  device,
  hideDeviceNotch = true,
}) {
  const { w, h, top, bottom, left, right } = device;
  const version = JSON.stringify([
    source.url,
    source.bridgeOrigin,
    source.container,
    source.configHash,
    context,
    theme,
    w,
    h,
    top,
    bottom,
    left,
    right,
    Boolean(hideDeviceNotch),
  ]);
  return boardId + '\0' + version;
}

export function previewBadge(/** @type {any} */ board, /** @type {any} */ previews = []) {
  const previewId = typeof board?.['x-preview'] === 'string' && board['x-preview'] ? board['x-preview'] : null;
  if (!previewId) return;
  const preview = previews?.find((/** @type {any} */ item) =>
    item.previewId === previewId && (!board.source?.service || item.serviceId === board.source.service));
  if (!preview) {
    return {
      previewId,
      offline: true,
      text: previewId + ' · 已下线',
      title: '预览 ' + previewId + ' 已下线',
    };
  }
  const text = preview.agentName && preview.label
    ? preview.agentName + ' · ' + preview.label
    : preview.agentName
      ? preview.agentName + ' · ' + preview.previewId
      : preview.label || preview.previewId;
  return {
    previewId,
    offline: false,
    text,
    title: text + '（' + preview.origin + '）',
  };
}

/**
 * 计算画板标题行上的场景身份与接口模拟角标：
 * - 非默认场景身份显示身份名；
 * - 挂载模拟方案（或兼容旧 data.mode === 'mock'）显示「模拟」。
 */
export function scenarioBadges(/** @type {any} */ board, /** @type {any} */ { identities = [], mocks = [] } = {}) {
  const badges = [];
  const identityId = typeof board?.data?.identity === 'string' && board.data.identity ? board.data.identity : null;
  if (identityId) {
    const identity = (identities ?? []).find((/** @type {any} */ item) => item.id === identityId) ?? null;
    if (!identity?.isDefault) {
      const label = identity?.name || identityId;
      const credSuffix = identity ? (identity.configured ? '' : '（未配置本机凭据）') : '（未登记身份）';
      badges.push({
        kind: 'identity',
        id: identityId,
        text: label,
        title: `场景身份：${label}${credSuffix}`,
        missing: !identity,
      });
    }
  }
  const mockId = typeof board?.data?.mock === 'string' && board.data.mock ? board.data.mock : null;
  const legacyMock = !mockId && board?.data?.mode === 'mock';
  if (mockId || legacyMock) {
    const mock = mockId ? ((mocks ?? []).find((/** @type {any} */ item) => item.id === mockId) ?? null) : null;
    const title = mockId
      ? (mock ? `模拟方案：${mock.name}` : `模拟方案缺失：${mockId}`)
      : '模拟模式';
    badges.push({
      kind: 'mock',
      id: mockId ?? 'legacy-mock',
      text: '模拟',
      title,
      missing: Boolean(mockId && !mock),
    });
  }
  return badges;
}
