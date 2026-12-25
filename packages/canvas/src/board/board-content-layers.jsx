import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Presence } from '../ui/motion';
import { Button, Text } from '../ui/controls';
import { StateView } from '../ui';
import { openBoardInNewTab, resolveBoardOpenUrl } from './board-open-url.mjs';
import { boardLoadDeadline, boardLoadLabels, boardSlowAfter } from './board-status.mjs';
import { projectUrl } from '../canvas/project-path.mjs';
import { SurfaceTreeOverlay } from '../review/surface-tree-overlay';
import { getSurfaceDriver } from './surface-drivers.mjs';
import './surface-chrome.css';

export function sourceLabel(source) {
  if (!source) return '';
  if (source.kind === 'url') return source.url ?? (source.service + ' · ' + source.path);
  if (source.kind === 'image') return source.src;
  if (source.kind === 'miniapp') return source.entryPath ?? source.appId ?? source.service ?? '';
  if (source.kind === 'native-app') return source.route ?? source.scheme ?? source.bundleId ?? '';
  return source.reason;
}

export function imageUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  if (/^https?:\/\//i.test(value)) return value;
  const parts = value.replaceAll('\\', '/').split('/').filter(part => part !== '.');
  if (parts[0] !== 'assets' || parts.length < 2 || parts.some(part => !part || part === '..')) return null;
  return projectUrl('/' + parts.map(encodeURIComponent).join('/'));
}

export function BoardContent({ board, isPublicReview = false, interactive = false, selectedNodeId = null, onSelectSurfaceNode = null }) {
  const [broken, setBroken] = useState(false);
  const [imgAttempt, setImgAttempt] = useState(0);
  const kind = board?.source?.kind ?? 'placeholder';
  const driver = getSurfaceDriver(kind);
  const rawSrc = kind === 'image' ? board.source.src : (board?.source?.snapshotSrc ?? board?.poster ?? null);
  const url = rawSrc ? imageUrl(rawSrc) : null;
  const hasUiTree = Boolean(driver.supportsUiTree && board?.source?.uiTree);

  if (kind === 'native-app') {
    return (
      <>
        {url && !broken ? (
          <img
            key={imgAttempt}
            className="board-image"
            data-content-state="native-snapshot"
            data-surface-kind="native-app"
            src={url}
            alt={board.title}
            draggable={false}
            referrerPolicy="no-referrer"
            onError={() => setBroken(true)}
          />
        ) : (
          <StateView
            isCompact
            kind={rawSrc ? 'image-failed' : 'unconnected'}
            theme={board.theme}
            isPublicReview={isPublicReview}
            diagnostic={{
              boardTitle: board.title,
              boardId: board.id,
              filePath: rawSrc || '',
              summary: rawSrc ? '原生快照资源加载失败' : (hasUiTree ? '未提供快照图，已挂载离线控件树' : '尚未配置原生真机快照'),
            }}
            onRetry={rawSrc ? () => { setBroken(false); setImgAttempt(value => value + 1); } : undefined}
          />
        )}
        {hasUiTree && (
          <SurfaceTreeOverlay
            board={board}
            viewport={board.device ? { w: board.device.w, h: board.device.h } : null}
            interactive={interactive}
            selectedNodeId={selectedNodeId}
            onSelectNode={onSelectSurfaceNode}
          />
        )}
      </>
    );
  }

  if (kind === 'miniapp') {
    return (
      <>
        {url && !broken ? (
          <img
            key={imgAttempt}
            className="board-image"
            data-content-state="miniapp-snapshot"
            data-surface-kind="miniapp"
            src={url}
            alt={board.title}
            draggable={false}
            referrerPolicy="no-referrer"
            onError={() => setBroken(true)}
          />
        ) : (
          <StateView
            isCompact
            kind={rawSrc ? 'image-failed' : 'unconnected'}
            theme={board.theme}
            isPublicReview={isPublicReview}
            diagnostic={{
              boardTitle: board.title,
              boardId: board.id,
              filePath: rawSrc || '',
              summary: rawSrc ? '小程序快照加载失败' : '尚未接入小程序运行容器或快照',
            }}
            onRetry={rawSrc ? () => { setBroken(false); setImgAttempt(value => value + 1); } : undefined}
          />
        )}
        {hasUiTree && (
          <SurfaceTreeOverlay
            board={board}
            viewport={board.device ? { w: board.device.w, h: board.device.h } : null}
            interactive={interactive}
            selectedNodeId={selectedNodeId}
            onSelectNode={onSelectSurfaceNode}
          />
        )}
      </>
    );
  }

  if (url && !broken) {
    return <img key={imgAttempt} className="board-image" src={url} alt={board.title} draggable={false}
      referrerPolicy="no-referrer" onError={() => setBroken(true)} />;
  }
  const isImage = kind === 'image';
  return <StateView isCompact kind={isImage ? 'image-failed' : 'unconnected'} theme={board.theme} isPublicReview={isPublicReview}
    diagnostic={{
      boardTitle: board.title, boardId: board.id, filePath: isImage ? board.source.src : '',
      summary: isImage ? (url ? '图片资源加载失败' : '图片路径无效或不在项目素材目录中') : (board.source?.reason || '尚未配置有效的页面地址'),
    }}
    onRetry={isImage ? () => { setBroken(false); setImgAttempt(value => value + 1); } : undefined} />;
}

export function PreviewOffline({ board, previewId, isPublicReview = false, onRetry }) {
  return <StateView isCompact kind="preview-offline" theme={board.theme} isPublicReview={isPublicReview}
    diagnostic={{ boardTitle: board.title, boardId: board.id, service: board.source?.service || '', route: board.source?.path || '', previewId, summary: '对应的分支预览已结束或未注册' }}
    onRetry={onRetry} />;
}

export function LoadStatus({ status, retry, board, source, loadError, bridges, isPublicReview = false, isOverlay = false }) {
  const failed = status === 'failed';
  if (failed) {
    const isUpstreamDown = loadError?.kind === 'upstream-down';
    const openUrl = !isPublicReview && !isUpstreamDown ? resolveBoardOpenUrl(source, bridges?.get?.(board?.id)) : null;
    return <StateView
      isCompact
      isOverlay={isOverlay}
      kind={isUpstreamDown ? 'upstream-down' : 'page-load-failed'}
      theme={board?.theme}
      isPublicReview={isPublicReview}
      diagnostic={{
        boardTitle: board?.title,
        boardId: board?.id,
        service: loadError?.serviceId || board?.source?.service || '',
        target: loadError?.target || '',
        port: loadError?.port || '',
        route: loadError?.route || board?.source?.path || '',
        previewId: source?.previewId || '',
        summary: loadError?.summary || (isUpstreamDown ? '上游服务连接失败' : '页面加载超时或发生异常'),
      }}
      onRetry={retry}
      onOpenExternal={openUrl ? () => { openBoardInNewTab(openUrl); } : undefined}
    />;
  }
  return <section className="pending-board" data-content-state={status}
    role="status"
    aria-label={boardLoadLabels.loading}>
    <div aria-hidden="true" className="device-skeleton-stack">
      {['100%', '82%', '54%'].map(width => <div key={width} className="device-skeleton-bar" style={{ width }} />)}
    </div>
  </section>;
}

export function useLiveLoadStatus(active, attempt, onDeadline = null) {
  const [status, setStatus] = useState('loading');
  const [loadError, setLoadError] = useState(null);
  const timers = useRef(null);
  const deadlineRef = useRef(onDeadline);
  deadlineRef.current = onDeadline;
  const stopTimers = useCallback(() => {
    timers.current?.forEach(clearTimeout);
    timers.current = null;
  }, []);
  const liveStatus = useCallback((next, errorMeta = null) => {
    if (next === 'loading' && timers.current) return;
    stopTimers();
    setStatus(next);
    setLoadError(next === 'failed' ? (errorMeta ?? null) : null);
    if (next === 'loading') {
      timers.current = [
        setTimeout(() => setStatus('slow'), boardSlowAfter),
        setTimeout(() => { setStatus('failed'); deadlineRef.current?.(); }, boardLoadDeadline),
      ];
    }
  }, [stopTimers]);
  useLayoutEffect(() => {
    if (active) liveStatus('loading');
    return stopTimers;
  }, [active, attempt, liveStatus, stopTimers]);
  return [status, liveStatus, loadError];
}

export function PausedBoard({ board, onRefresh, isPublicReview = false }) {
  return <section className="pending-board" data-content-state="paused">
    <Text weight="semibold">{board.title}</Text>
    {sourceLabel(board.source) && <Text className="board-source" size="sm">{sourceLabel(board.source)}</Text>}
    {!isPublicReview && <Button size="sm" className="nodrag" style={{ position: 'relative', zIndex: 1 }}
      onClick={onRefresh}>加载快照</Button>}
  </section>;
}

export function LayerCover({ ready, snapshot, failure, fallback, paused, board, source, loadError, bridges, isPublicReview, poster, title, loadStatus, showCover, retry, onPosterError }) {
  return <>
    <Presence initial={false} show={!ready && !failure && Boolean(snapshot)} className="ui-board-content-cover" motion="content">
      {snapshot && <img className="board-image" data-content-state="snapshot" src={snapshot}
        alt={title + '的页面快照'} draggable={false} />}
    </Presence>
    {!ready && failure && <div style={{ position: 'absolute', inset: 0 }}>
      <LoadStatus status="failed" isOverlay retry={retry} board={board} source={source} loadError={loadError} bridges={bridges} isPublicReview={isPublicReview} />
    </div>}
    {fallback && !snapshot && <img className="board-image" data-content-state="poster" src={poster}
      alt={title} draggable={false} referrerPolicy="no-referrer" onError={onPosterError} />}
    {!ready && !snapshot && !failure && !fallback && paused && <PausedBoard board={board} onRefresh={retry} isPublicReview={isPublicReview} />}
    {/* 挂载即显示占位，页面就绪后再淡出，避免加载时出现两次过渡。 */}
    <Presence initial={false} show={!ready && !snapshot && !failure && !fallback && !paused && showCover}
      className="ui-board-content-cover" motion="content">
      <LoadStatus status={loadStatus === 'slow' ? 'slow' : 'loading'} />
    </Presence>
  </>;
}
