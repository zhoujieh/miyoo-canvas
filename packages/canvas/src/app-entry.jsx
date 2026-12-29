// @ts-check
import React, { Suspense, lazy, useEffect, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { Center, MiYooProvider, SizeProvider, Text as RawText, canvasTheme } from './ui/controls';
import { ErrorBoundary as RawErrorBoundary } from './ui/error-boundary';
import { projectSlugFromLocation } from './canvas/project-path.mjs';
import { themeStore } from './workspace/theme.mjs';
import { installInputModalityListeners, preferencesStore } from './workspace/preferences.mjs';

const Text = /** @type {import('react').ComponentType<any>} */ (RawText);
const ErrorBoundary = /** @type {import('react').ComponentType<any>} */ (RawErrorBoundary);

const ProjectListPage = lazy(() => import('./workspace/project-list').then(m => ({ default: m.ProjectListPage })));
const CanvasApp = lazy(() => import('./workspace').then(m => ({ default: m.CanvasApp })));

const defaultThemeSnap = { mode: 'light', preference: 'system' };
const defaultPrefSnap = { fontSize: 'standard' };
const noopSub = () => () => {};

/**
 * 顶层路由壳：按 `/` 项目列表与 `/<slug>/` 画布工作台动态分块加载，避免首屏同步打包画布重型引擎。
 */
function App() {
  const { mode } = useSyncExternalStore(
    themeStore ? themeStore.subscribe : noopSub,
    themeStore ? themeStore.getSnapshot : () => defaultThemeSnap,
  );
  const { fontSize } = useSyncExternalStore(
    preferencesStore ? preferencesStore.subscribe : noopSub,
    preferencesStore ? preferencesStore.getSnapshot : () => defaultPrefSnap,
  );
  const slug = projectSlugFromLocation();
  useEffect(() => { preferencesStore?.reconcileThemeMode?.(mode); }, [mode]);
  const fallback = (
    <Center axis="both" minHeight="100dvh" padding={4}>
      <Text role="status">{slug ? '正在读取场景…' : '正在加载项目列表…'}</Text>
    </Center>
  );
  return (
    <MiYooProvider theme={canvasTheme} mode={mode === 'dark' ? 'dark' : 'light'}>
      <SizeProvider value={fontSize === 'standard' ? 'md' : 'lg'}>
        <ErrorBoundary kind={slug ? 'canvas-open-failed' : 'project-list-failed'} project={slug}>
          <Suspense fallback={fallback}>
            {slug ? <CanvasApp /> : <ProjectListPage />}
          </Suspense>
        </ErrorBoundary>
      </SizeProvider>
    </MiYooProvider>
  );
}

installInputModalityListeners(document);
document.addEventListener('DOMContentLoaded', () => {
  const rootEl = document.getElementById('workspace');
  if (rootEl) createRoot(rootEl).render(<App />);
}, { once: true });
