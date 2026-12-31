// @ts-check

/**
 * 修改单（`inspector/`）领域 API 路径单一真源。
 */
export const CHANGES_API = Object.freeze({
  root: '/api/changes',
  notify: '/api/changes/notify',
  recall: '/api/changes/recall',
  retry: '/api/changes/retry',
  supersede: '/api/changes/supersede',
  verify: '/api/changes/verify',
  markHandled: '/api/changes/mark-handled',
  forceDismiss: '/api/changes/force-dismiss',
});
