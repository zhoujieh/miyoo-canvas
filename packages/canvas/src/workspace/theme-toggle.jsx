import React, { useSyncExternalStore } from 'react';
import { ToolButton } from '../ui';
import { MorphGlyph } from '../ui/icons';
import { IconButton, Tooltip } from '../ui/controls';
import { themeStore } from './theme.mjs';

const options = {
  system: '跟随系统',
  light: '浅色',
  dark: '深色',
};

const iconNames = {
  system: 'Monitor',
  light: 'Sun',
  dark: 'Moon',
};

const ssrSnapshot = { preference: 'system', mode: 'light' };
const getSsrSnapshot = () => ssrSnapshot;
const noopSubscribe = () => () => {};

export function ThemeToggle({ inCapsule = false }) {
  const { preference } = useSyncExternalStore(
    themeStore ? themeStore.subscribe : noopSubscribe,
    themeStore ? themeStore.getSnapshot : getSsrSnapshot,
    getSsrSnapshot,
  );
  const label = '主题：' + options[preference];
  const iconName = iconNames[preference] ?? 'Monitor';
  if (inCapsule) {
    return <Tooltip focusTrigger="always" hasHoverIndication={false} placement="below" alignment="center" content={label}>
      <ToolButton label={label} title={undefined}
        data-testid="workspace-theme-toggle"
        icon={<MorphGlyph kind="theme" name={iconName} size={20} />} onClick={() => themeStore?.cycle()} />
    </Tooltip>;
  }
  return <IconButton className="workspace-pill" size="sm" variant="ghost" label={label} tooltip={label}
    data-testid="workspace-theme-toggle"
    icon={<MorphGlyph kind="theme" name={iconName} />} onClick={() => themeStore?.cycle()} />;
}
