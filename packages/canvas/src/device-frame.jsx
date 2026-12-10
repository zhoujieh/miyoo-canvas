import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, HStack, Text } from './ui/controls';
import cellular from '../assets/status-cellular.svg';
import wifi from '../assets/status-wifi.svg';
import battery from '../assets/status-battery.svg';
import { LiveFrame } from './board-bridge';
import { boardLoadDeadline, boardLoadLabels } from './board-status.mjs';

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
  const [snapshotFailed, setSnapshotFailed] = useState(false);
  const timer = useRef();
  const refresh = useRef(false);
  const image = useRef(null);
  const live = display === 'live';
  const liveStatus = useCallback(next => {
    if (next === 'loading' && timer.current !== undefined) return;
    clearTimeout(timer.current);
    timer.current = undefined;
    setStatus(next);
    if (next === 'loading') timer.current = setTimeout(() => {
      timer.current = undefined;
      setStatus('failed');
    }, boardLoadDeadline);
  }, []);
  useLayoutEffect(() => {
    if (live) liveStatus('loading');
    return () => {
      clearTimeout(timer.current);
      timer.current = undefined;
    };
  }, [live, liveAttempt, liveStatus]);

  const { w, h, top, bottom, left, right } = board.device;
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
    setSnapshotFailed(false);
    const deadline = setTimeout(() => setSnapshotFailed(true), boardLoadDeadline);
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
        setSnapshotFailed(false);
      } finally {
        if (image.current !== url) URL.revokeObjectURL(url);
      }
    }).catch(() => {
      if (!controller.signal.aborted) setSnapshotFailed(true);
    }).finally(() => {
      clearTimeout(deadline);
    });
    return () => {
      clearTimeout(deadline);
      controller.abort();
    };
  }, [display, board.id, version, attempt]);

  const ready = live && status === 'ready';
  const failure = live ? status === 'failed' : display === 'snapshot' && snapshotFailed;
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
    {!ready && snapshot && <img className="board-image" data-content-state="snapshot"
      src={snapshot} alt={board.title + '的页面快照'} draggable={false} />}
    {!ready && failure && <div style={snapshot ? { position: 'absolute', inset: 0 } : undefined}>
      <LoadStatus status="failed" retry={retry} />
    </div>}
    {!ready && !snapshot && !failure && (live || display === 'snapshot') && <LoadStatus status="loading" />}
  </>;
}

export function DeviceFrame({ board, source, display, interactive, mode, bridges, children }) {
  const { w, h, kind, top, bottom, left, right, island } = board.device;
  return <div className="device-screen" data-device={kind} data-board-theme={board.theme}
    style={{ '--screen-width': w + 'px', width: w, height: h }}>
    {top > 0 && <div className="device-status" style={{ height: top }} aria-hidden="true">
      {kind !== 'none' && <>
        <Text>9:41</Text>
        {island && <div className="device-island" />}
        <HStack className="device-status-end" align="center">
          <img src={cellular} alt="" /><img src={wifi} alt="" /><img src={battery} alt="" />
        </HStack>
      </>}
    </div>}
    <div className="device-content" style={{ width: w - left - right, marginLeft: left, height: h - top - bottom }}>
      {source ? <LiveContent key={source.url}
        board={board} source={source} display={display} interactive={interactive} mode={mode} bridges={bridges} />
        : <BoardContent key={board.source.src ?? board.source.kind} board={board} />}
      {children}
    </div>
    {bottom > 0 && <div className={kind === 'phone' ? 'device-home' : undefined}
      style={{ height: bottom }} aria-hidden="true" />}
  </div>;
}
