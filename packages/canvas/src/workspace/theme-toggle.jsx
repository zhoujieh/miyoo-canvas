import React, { useSyncExternalStore } from 'react';
import { MorphGlyph } from '../ui/icons';
import { IconButton } from '../ui/controls';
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

export function ThemeToggle() {
  const { preference } = useSyncExternalStore(
    themeStore ? themeStore.subscribe : noopSubscribe,
    themeStore ? themeStore.getSnapshot : getSsrSnapshot,
    getSsrSnapshot,
  );
  const label = '主题：' + options[preference];
  const iconName = iconNames[preference] ?? 'Monitor';
  return <IconButton className="workspace-pill" size="sm" variant="ghost" label={label} tooltip={label}
    data-testid="workspace-theme-toggle"
    icon={<MorphGlyph kind="theme" name={iconName} />} onClick={() => themeStore?.cycle()} />;
}
