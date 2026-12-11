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
  slow: '仍在加载',
  failed: '加载失败',
  previewOffline: '预览已下线',
  retry: '重试',
};

export function previewBadge(board, previews = []) {
  const previewId = typeof board?.['x-preview'] === 'string' && board['x-preview'] ? board['x-preview'] : null;
  if (!previewId) return;
  const preview = previews?.find(item =>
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
