import { StrictMode, useEffect, useState, type MouseEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { MotionConfig } from 'motion/react';
import { MiYooProvider } from '@zhoujieh/miyoo-design';
import { canvasTheme } from '@zhoujieh/miyoo-design/themes/canvas';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import '@zhoujieh/miyoo-design/themes/canvas.css';
import '@zhoujieh/miyoo-design/site.css';
import './styles/tokens.css';
import './styles/site.css';
import './styles/subpages.css';
import App from './App';
import { SmoothScrollProvider } from './components/SmoothScrollProvider';
import { LocaleProvider } from './i18n/LocaleContext';
import { RouterProvider } from './router/RouterContext';

const THEME_STORAGE_KEY = 'miyoo-canvas-site-theme';

function readInitialDark(): boolean {
  if (typeof window === 'undefined') {
    return true;
  }
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light') {
      return false;
    }
  } catch {
    // Ignore storage read errors
  }
  return true;
}

function Root() {
  const [isDark, setIsDark] = useState<boolean>(readInitialDark);

  useEffect(() => {
    document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
  }, [isDark]);

  const handleToggleTheme = (event: MouseEvent<HTMLButtonElement>) => {
    const nextDark = !isDark;
    const nextTheme = nextDark ? 'dark' : 'light';

    const applyTheme = () => {
      document.documentElement.dataset.theme = nextTheme;
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, nextTheme);
      } catch {
        // Ignore storage write errors
      }
      setIsDark(nextDark);
    };

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (typeof document.startViewTransition !== 'function' || reducedMotion) {
      applyTheme();
      return;
    }

    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX === 0 && event.clientY === 0 ? rect.left + rect.width / 2 : event.clientX;
    const y = event.clientX === 0 && event.clientY === 0 ? rect.top + rect.height / 2 : event.clientY;
    const maxRadius = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y),
    );

    const rootStyle = document.documentElement.style;
    rootStyle.setProperty('--vt-x', `${x}px`);
    rootStyle.setProperty('--vt-y', `${y}px`);
    rootStyle.setProperty('--vt-r', `${maxRadius}px`);

    document.startViewTransition(() => {
      flushSync(applyTheme);
    });
  };

  return (
    <MotionConfig reducedMotion="user">
      <MiYooProvider theme={canvasTheme} mode={isDark ? 'dark' : 'light'}>
        <LocaleProvider>
          <SmoothScrollProvider>
            <RouterProvider>
              <App isDark={isDark} onToggleTheme={handleToggleTheme} />
            </RouterProvider>
          </SmoothScrollProvider>
        </LocaleProvider>
      </MiYooProvider>
    </MotionConfig>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
