import { Presence } from '../ui/motion';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, HStack, Text } from '../ui/controls';
import cellular from '../../assets/status-cellular.svg';
import wifi from '../../assets/status-wifi.svg';
import battery from '../../assets/status-battery.svg';
import { LiveFrame, useBridgeShell } from './board-bridge';
import { boardLoadDeadline, boardLoadLabels, boardSlowAfter } from './board-status.mjs';
import { contrastTone, parseStatusBarColor } from './devices.mjs';

export function sourceLabel(source) {
  if (source.kind === 'url') return source.url ?? (source.service + ' · ' + source.path);
  if (source.kind === 'image') return source.src;
  return source.reason;
}

function imageUrl(value) {
  if (/^https?:\/\//i.test(value)) return value;
  const parts = value.replaceAll('\\', '/').split('/').filter(part => part !== '.');
  if (parts[0] !== 'assets' || parts.length < 2 || parts.some(part => !part || part === '..')) return null;
  return '/' + parts.map(encodeURIComponent).join('/');
}

function BoardContent({ board }) {
  const [broken, setBroken] = useState(false);
  const url = board.source.kind === 'image' ? imageUrl(board.source.src) : null;
  if (url && !broken) {
    return <img className="board-image" src={url} alt={board.title} draggable={false}
      referrerPolicy="no-referrer" onError={() => setBroken(true)} />;
  }

  return <section className="pending-board">
    {board.data?.mode === 'mock' && <Text size="sm">模拟</Text>}
    <Text weight="semibold">{board.title}</Text>
    {sourceLabel(board.source) && <Text className="board-source" size="sm">{sourceLabel(board.source)}</Text>}
    <Text size="sm">{board.source.kind === 'image' ? '无法读取图片' : '实时页面未接入'}</Text>
  </section>;
}

function PreviewOffline({ board, previewId }) {
  return <section className="pending-board" data-content-state="preview-offline" role="status">
    <Text weight="semibold">{board.title}</Text>
    <Text className="board-source" size="sm">{previewId}</Text>
    <Text size="sm">{boardLoadLabels.previewOffline}</Text>
  </section>;
}

function LoadStatus({ status, retry }) {
  const failed = status === 'failed';
  return <section className="pending-board" data-content-state={status}>
    {!failed && <div aria-hidden="true" style={{ width: '70%', display: 'grid', gap: 'var(--spacing-3)' }}>
      {['100%', '82%', '54%'].map(width => <div key={width} style={{
        width, height: 'var(--spacing-4)', background: 'currentColor', opacity: 0.18, borderRadius: 'var(--spacing-1)',
      }} />)}
    </div>}
    <Text size="sm" role="status">{boardLoadLabels[status]}</Text>
    {failed && <Button size="sm" className="nodrag" style={{ position: 'relative', zIndex: 1 }}
      onClick={retry}>{boardLoadLabels.retry}</Button>}
  </section>;
}

function LiveContent({ board, source, display, interactive, mode, bridges }) {
  const [status, setStatus] = useState('loading');
  const [attempt, setAttempt] = useState(0);
  const [liveAttempt, setLiveAttempt] = useState(0);
  const [snapshot, setSnapshot] = useState(null);
  const [snapshotStatus, setSnapshotStatus] = useState('loading');
  const [posterBroken, setPosterBroken] = useState(false);
  const timers = useRef(null);
  const refresh = useRef(false);
  const image = useRef(null);
  const live = display === 'live';
  const stopTimers = useCallback(() => {
    timers.current?.forEach(clearTimeout);
    timers.current = null;
  }, []);
  const liveStatus = useCallback(next => {
    if (next === 'loading' && timers.current) return;
    stopTimers();
    setStatus(next);
    if (next === 'loading') {
      timers.current = [
        setTimeout(() => setStatus('slow'), boardSlowAfter),
        setTimeout(() => setStatus('failed'), boardLoadDeadline),
      ];
    }
  }, [stopTimers]);
  useLayoutEffect(() => {
    if (live) liveStatus('loading');
    return stopTimers;
  }, [live, liveAttempt, liveStatus, stopTimers]);

  const { w, h, top, bottom, left, right } = board.device;
  const poster = board.poster && !posterBroken ? imageUrl(board.poster) : null;
  useEffect(() => setPosterBroken(false), [board.poster]);
  const version = JSON.stringify([source.url, board.theme, w, h, top, bottom, left, right]);
  useLayoutEffect(() => {
    setSnapshot(null);
    return () => {
      if (image.current) URL.revokeObjectURL(image.current);
      image.current = null;
    };
  }, [version]);
  useEffect(() => {
    if (display !== 'snapshot') return;
    const controller = new AbortController();
    setSnapshotStatus('loading');
    const slow = setTimeout(() => setSnapshotStatus('slow'), boardSlowAfter);
    const deadline = setTimeout(() => {
      setSnapshotStatus('failed');
      controller.abort();
    }, boardLoadDeadline);
    const params = new URLSearchParams({ id: board.id });
    if (refresh.current) params.set('refresh', '1');
    refresh.current = false;
    void fetch('/api/board-snapshot?' + params, { method: 'POST', signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('画板快照请求失败');
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const decoded = new Image();
      decoded.src = url;
      try {
        await decoded.decode();
        if (controller.signal.aborted) return;
        if (image.current) URL.revokeObjectURL(image.current);
        image.current = url;
        setSnapshot(url);
        setSnapshotStatus('ready');
      } finally {
        if (image.current !== url) URL.revokeObjectURL(url);
      }
    }).catch(() => {
      if (!controller.signal.aborted) setSnapshotStatus('failed');
    }).finally(() => {
      clearTimeout(slow);
      clearTimeout(deadline);
    });
    return () => {
      clearTimeout(slow);
      clearTimeout(deadline);
      controller.abort();
    };
  }, [display, board.id, version, attempt]);

  const ready = live && status === 'ready';
  const loadStatus = live ? status : snapshotStatus;
  const fallback = !live && snapshotStatus === 'failed' && poster;
  const failure = (live || display === 'snapshot') && loadStatus === 'failed' && !fallback;
  const retry = () => {
    if (live) setLiveAttempt(value => value + 1);
    else {
      refresh.current = true;
      setAttempt(value => value + 1);
    }
  };
  return <>
    {live && <LiveFrame key={liveAttempt} board={board} source={source} interactive={interactive} mode={mode} bridges={bridges}
      hidden={!ready} onStatus={liveStatus} />}
    <Presence show={!ready && Boolean(snapshot)} className="ui-board-content-cover" motion="content">
      {snapshot && <img className="board-image" data-content-state="snapshot" src={snapshot}
        alt={board.title + '的页面快照'} draggable={false} />}
    </Presence>
    {!ready && failure && <div style={snapshot ? { position: 'absolute', inset: 0 } : undefined}>
      <LoadStatus status="failed" retry={retry} />
    </div>}
    {fallback && !snapshot && <img className="board-image" data-content-state="poster" src={poster}
      alt={board.title} draggable={false} referrerPolicy="no-referrer" onError={() => setPosterBroken(true)} />}
    <Presence show={!ready && !snapshot && !failure && !fallback && (live || display === 'snapshot')}
      className="ui-board-content-cover" motion="content">
      <LoadStatus status={loadStatus === 'slow' ? 'slow' : 'loading'} />
    </Presence>
  </>;
}

export function DeviceFrame({ board, source, display, interactive, mode, bridges, children }) {
  const { w, h, kind, top, bottom, left, right, island } = board.device;
  const shell = useBridgeShell(bridges, board.id);
  const lastAppearance = useRef(null);
  if (display === 'live' && shell.statusAppearance) lastAppearance.current = shell.statusAppearance;
  const appearance = display === 'live' ? (shell.statusAppearance ?? lastAppearance.current) : lastAppearance.current;
  const consumed = display === 'live' ? shell.consumed : { top: false, right: false, bottom: false, left: false };
  const consumedTop = Boolean(consumed.top);
  const consumedRight = Boolean(consumed.right);
  const consumedBottom = Boolean(consumed.bottom);
  const consumedLeft = Boolean(consumed.left);
  const contentTop = consumedTop ? 0 : top;
  const contentRight = consumedRight ? 0 : right;
  const contentBottom = consumedBottom ? 0 : bottom;
  const contentLeft = consumedLeft ? 0 : left;

  const defaultTone = board.theme === 'dark' ? 'light' : 'dark';
  const overrideColor = parseStatusBarColor(board.context?.statusBarColor);
  let stripBg;
  let leftTone = defaultTone;
  let rightTone = defaultTone;
  if (consumedTop) {
    leftTone = appearance?.leftTone ?? defaultTone;
    rightTone = appearance?.rightTone ?? defaultTone;
  } else if (overrideColor) {
    stripBg = overrideColor.hex;
    const tone = contrastTone(overrideColor.rgb);
    leftTone = tone;
    rightTone = tone;
  } else if (appearance?.stripColor) {
    const sampled = parseStatusBarColor(appearance.stripColor);
    if (sampled) {
      stripBg = sampled.hex;
      const tone = contrastTone(sampled.rgb);
      leftTone = tone;
      rightTone = tone;
    }
  }
  const bottomTone = consumedBottom ? (appearance?.bottomTone ?? defaultTone) : defaultTone;

  return <div className="device-screen" data-device={kind} data-board-theme={board.theme}
    style={{ '--screen-width': w + 'px', width: w, height: h }}>
    {top > 0 && <div className="device-status" data-overlay={consumedTop || undefined}
      style={{ height: top, ...(stripBg && { background: stripBg }) }} aria-hidden="true">
      {kind !== 'none' && <>
        <span className="device-status-slot" data-slot="left" data-tone={leftTone}><Text>9:41</Text></span>
        {island && <div className="device-island" />}
        <HStack className="device-status-end device-status-slot" data-slot="right" data-tone={rightTone} align="center">
          <img src={cellular} alt="" /><img src={wifi} alt="" /><img src={battery} alt="" />
        </HStack>
      </>}
    </div>}
    <div className="device-content" style={{
      width: Math.max(0, w - contentLeft - contentRight),
      marginLeft: contentLeft,
      height: Math.max(0, h - contentTop - contentBottom),
    }}>
      {source?.offline ? <PreviewOffline key={'offline:' + source.previewId} board={board} previewId={source.previewId} />
        : source ? <LiveContent key={source.url}
          board={board} source={source} display={display} interactive={interactive} mode={mode} bridges={bridges} />
        : <BoardContent key={board.source.src ?? board.source.kind} board={board} />}
      {children}
    </div>
    {bottom > 0 && (kind === 'phone'
      ? <div className="device-home" data-overlay={consumedBottom || undefined} data-tone={bottomTone}
          style={{ height: bottom }} aria-hidden="true" />
      : (!consumedBottom && <div className="device-bottom-inset" style={{ height: bottom }} aria-hidden="true" />))}
  </div>;
}
