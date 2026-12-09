import React, { useState } from 'react';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import cellular from '../assets/status-cellular.svg';
import wifi from '../assets/status-wifi.svg';
import battery from '../assets/status-battery.svg';
import { LiveFrame } from './board-bridge';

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

function BoardContent({ board, source }) {
  const [broken, setBroken] = useState(false);
  const url = board.source.kind === 'image' ? imageUrl(board.source.src)
    : source && board.poster ? imageUrl(board.poster) : null;
  if (url && !broken) {
    return <img className="board-image" src={url} alt={board.title} draggable={false}
      referrerPolicy="no-referrer" onError={() => setBroken(true)} />;
  }

  return <section className="pending-board">
    {board.data?.mode === 'mock' && <Text size="sm">模拟</Text>}
    <Text weight="semibold">{board.title}</Text>
    {sourceLabel(board.source) && <Text className="board-source" size="sm">{sourceLabel(board.source)}</Text>}
    <Text size="sm">{board.source.kind === 'image' ? '无法读取图片' : source ? '选择或聚焦以打开实时页面' : '实时页面未接入'}</Text>
  </section>;
}

export function DeviceFrame({ board, source, live, interactive, mode, bridges, children }) {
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
      {live ? <LiveFrame key={source.url} board={board} source={source} interactive={interactive} mode={mode} bridges={bridges} />
        : <BoardContent key={board.source.src ?? board.poster ?? board.source.kind} board={board} source={source} />}
      {children}
    </div>
    {bottom > 0 && <div className={kind === 'phone' ? 'device-home' : undefined}
      style={{ height: bottom }} aria-hidden="true" />}
  </div>;
}
