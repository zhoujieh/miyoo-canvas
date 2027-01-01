// @ts-check
import React from 'react';
import { SizeProvider } from '@astryxdesign/core/SizeContext';
import { MiYooProvider, canvasTheme } from './core-controls';

/**
 * 完整画布主题与尺寸上下文（随懒加载主页面同步挂载，不进入首屏启动壳静态闭包）
 * @param {{ mode?: string, fontSize?: string, children?: import('react').ReactNode }} props
 */
export function AppThemeProvider({ mode, fontSize, children }) {
  return (
    <MiYooProvider theme={canvasTheme} mode={mode === 'dark' ? 'dark' : 'light'}>
      <SizeProvider value={fontSize === 'standard' ? 'md' : 'lg'}>
        {children}
      </SizeProvider>
    </MiYooProvider>
  );
}
