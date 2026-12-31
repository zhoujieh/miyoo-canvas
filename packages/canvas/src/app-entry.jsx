// @ts-check
import React, { Suspense, lazy, useEffect, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import {
  BootErrorBoundary as RawErrorBoundary,
  BootThemeShell,
  Center,
  Text as RawText,
} from './ui/app-shell-boot';
import { projectSlugFromLocation } from './canvas/project-path.mjs';
import { themeStore } from './workspace/theme.mjs';
import { installInputModalityListeners, preferencesStore } from './workspace/preferences.mjs';

const Text = /** @type {import('react').ComponentType<any>} */ (RawText);
const ErrorBoundary = /** @type {import('react').ComponentType<any>} */ (RawErrorBoundary);

const ProjectListPage = lazy(async () => {
  const [{ AppThemeProvider }, { ProjectListPage: Page }] = await Promise.all([
    import('./ui/app-theme-provider'),
    import('./workspace/project-list'),
  ]);
  return {
    default: /** @param {{ mode: string, fontSize: string }} props */ ({ mode, fontSize }) => (
      <AppThemeProvider mode={mode} fontSize={fontSize}>
        <Page />
      </AppThemeProvider>
    ),
  };
});

const CanvasApp = lazy(async () => {
  const [{ AppThemeProvider }, { CanvasApp: Page }] = await Promise.all([
    import('./ui/app-theme-provider'),
    import('./workspace'),
  ]);
  return {
    default: /** @param {{ mode: string, fontSize: string }} props */ ({ mode, fontSize }) => (
      <AppThemeProvider mode={mode} fontSize={fontSize}>
        <Page />
      </AppThemeProvider>
    ),
  };
});

const defaultThemeSnap = { mode: 'light', preference: 'system' };
const defaultPrefSnap = { fontSize: 'standard' };
const noopSub = () => () => {};

/**
 * 顶层路由壳：按 `/` 项目列表与 `/<slug>/` 画布工作台动态分块加载，首屏启动仅直连轻量壳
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
  const resolvedMode = mode === 'dark' ? 'dark' : 'light';
  const fallback = (
    <Center axis="both" minHeight="100dvh" padding={4}>
      <Text role="status">{slug ? '正在读取场景…' : '正在加载项目列表…'}</Text>
    </Center>
  );
  return (
    <BootThemeShell mode={resolvedMode}>
      <ErrorBoundary kind={slug ? 'canvas-open-failed' : 'project-list-failed'} project={slug} mode={resolvedMode}>
        <Suspense fallback={fallback}>
          {slug ? <CanvasApp mode={resolvedMode} fontSize={fontSize} /> : <ProjectListPage mode={resolvedMode} fontSize={fontSize} />}
        </Suspense>
      </ErrorBoundary>
    </BootThemeShell>
  );
}

installInputModalityListeners(document);
document.addEventListener('DOMContentLoaded', () => {
  const rootEl = document.getElementById('workspace');
  if (rootEl) createRoot(rootEl).render(<App />);
}, { once: true });
