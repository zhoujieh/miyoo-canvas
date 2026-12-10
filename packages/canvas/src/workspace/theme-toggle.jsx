import React, { useSyncExternalStore } from 'react';
import { MorphGlyph } from '../ui/icons';
import { IconButton } from '../ui/controls';
import { themeStore } from './theme.mjs';

const options = {
  system: '跟随系统',
  light: '浅色',
  dark: '深色',
};

export function ThemeToggle() {
  const { preference, mode } = useSyncExternalStore(themeStore.subscribe, themeStore.getSnapshot);
  const label = '主题：' + options[preference];
  return <IconButton className="workspace-pill" size="sm" variant="ghost" label={label} tooltip={label}
    icon={<MorphGlyph kind="theme" name={mode === 'dark' ? 'Moon' : 'Sun'} />} onClick={themeStore.cycle} />;
}
