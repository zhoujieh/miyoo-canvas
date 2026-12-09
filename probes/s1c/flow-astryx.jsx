import React, { useSyncExternalStore } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/Stack';
import { Text } from '@astryxdesign/core/Text';
import { Theme } from '@astryxdesign/core/theme';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import '@astryxdesign/theme-neutral/theme.css';
import './flow-astryx.css';
import { startFlow } from './flow-opt.jsx';

const devices = { mobile: '手机', tablet: '平板', desktop: '桌面' };

function Header({ board, onFocus }) {
  return <HStack as="header" className="flow-astryx-head" gap={2} padding={2} vAlign="center">
    <Text as="strong" type="label" maxLines={1}>{board.title}</Text>
    <Badge variant="neutral" label={devices[board.device] ?? '未指定设备'} />
    <Badge variant={board.hasPage ? 'success' : 'neutral'} label={board.hasPage ? '有实时页' : '静态'} />
    <Button className="nodrag nopan" size="sm" variant="secondary" label="聚焦"
      clickAction={event => { event.stopPropagation(); onFocus(); }} />
  </HStack>;
}

let mode = 'light';
const listeners = new Set();
function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
const snapshot = () => mode;

function Provider({ children }) {
  const current = useSyncExternalStore(subscribe, snapshot);
  return <Theme theme={neutralTheme} mode={current}>{children}</Theme>;
}

const toggle = document.createElement('button');
toggle.textContent = '切换暗色';
toggle.onclick = () => {
  mode = mode === 'light' ? 'dark' : 'light';
  toggle.textContent = mode === 'light' ? '切换暗色' : '切换亮色';
  for (const listener of listeners) listener();
};
document.querySelector('#status').before(toggle);
startFlow('A2X', { Header, Provider });
