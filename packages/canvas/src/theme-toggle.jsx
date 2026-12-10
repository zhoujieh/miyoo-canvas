import React, { useSyncExternalStore } from 'react';
import { Monitor, Moon, Sun } from 'lucide-react';
import { Icon, IconButton } from './ui/controls';
import { themeStore } from './theme.mjs';

const options = {
  system: { name: '跟随系统', icon: Monitor },
  light: { name: '浅色', icon: Sun },
  dark: { name: '深色', icon: Moon },
};

export function ThemeToggle() {
  const { preference } = useSyncExternalStore(themeStore.subscribe, themeStore.getSnapshot);
  const { name, icon } = options[preference];
  const label = '主题：' + name;
  return <IconButton className="workspace-pill" size="sm" variant="ghost" label={label} tooltip={label}
    icon={<Icon icon={icon} />} onClick={themeStore.cycle} />;
}
