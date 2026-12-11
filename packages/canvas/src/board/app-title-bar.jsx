import React from 'react';
import { Glyph } from '../ui/icons';

export const APP_TITLE_BAR_HEIGHT = 44;

// App「原生标题栏」形态的 WebView：原生状态栏下面有一条标题栏（返回键 + 标题），网页从标题栏下面开始。
// 属于画板内容（设备外壳），沿用设备外壳的样式与 token。
export function AppTitleBar({ top, theme, title, interactive, onBack }) {
  return (
    <header className="device-titlebar" data-board-theme={theme} style={{ height: top + APP_TITLE_BAR_HEIGHT, paddingTop: top }}>
      <button type="button" className="device-titlebar-back nodrag" aria-label="返回" tabIndex={interactive ? 0 : -1}
        data-interactive={interactive ? 'true' : 'false'} onClick={onBack}>
<span className="device-titlebar-chevron" aria-hidden="true"><Glyph name="ChevronRight" size={24} /></span>
      </button>
      <span className="device-titlebar-title">{title}</span>
      <span className="device-titlebar-end" aria-hidden="true" />
    </header>
  );
}
