// @ts-check
import React, { Suspense, lazy, useEffect } from 'react';
import { sanitizeDiagnosticText } from './state-view-model.mjs';

const LazyStateView = /** @type {import('react').ComponentType<any>} */ (
  lazy(() => import('./state-view').then(m => ({ default: m.StateView })))
);

/**
 * 首屏极简主题变量注入壳：零 MiYooProvider / motion / 全量词表静态依赖，
 * 仅同步 html 与根容器的 data-theme / data-astryx-theme / color-scheme，确保首屏浅深色零闪烁
 * @param {{ mode?: string, children?: import('react').ReactNode }} props
 */
export function BootThemeShell({ mode, children }) {
  const resolvedMode = mode === 'dark' ? 'dark' : 'light';
  useEffect(() => {
    if (typeof document === 'undefined' || !document.documentElement) return;
    document.documentElement.dataset.theme = resolvedMode;
    document.documentElement.dataset.astryxTheme = 'canvas';
    document.documentElement.style.colorScheme = resolvedMode;
  }, [resolvedMode]);
  return (
    <div
      data-astryx-theme="canvas"
      data-theme={resolvedMode}
      style={{ colorScheme: resolvedMode }}
    >
      {children}
    </div>
  );
}

const LOCAL_PATH_RE = /(?:file:\/\/)?\/(?:Users|home|var|private|tmp|opt|etc)\/[^\s):,"']+/gi;

/** @param {any} error */
function sanitizeBootError(error) {
  const raw = error instanceof Error
    ? [error.name, error.message].filter(Boolean).join(': ')
    : String(error ?? '');
  return sanitizeDiagnosticText(raw).replace(LOCAL_PATH_RE, '[PATH]');
}

/** @type {Record<number, string>} */
const bootGapValue = { 0: 'none', 0.5: 'xs', 1: 'sm', 1.5: 'md', 2: 'lg', 3: 'xl', 4: 'xl' };

/** @param {any} props */
export function Text(/** @type {any} */ { as: Element = 'span', className, type, size, weight, color, maxLines, ...props }) {
  const tone = color === 'secondary' ? 'secondary' : color === 'tertiary' ? 'tertiary' : color === 'danger' ? 'danger' : undefined;
  return (
    <Element
      className={['ui-text', className].filter(Boolean).join(' ')}
      data-tone={tone}
      data-type={type ?? (size === 'sm' ? 'body-sm' : undefined)}
      data-weight={weight}
      data-lines={maxLines}
      {...props}
    />
  );
}

/** @param {any} props */
export function Center(/** @type {any} */ { axis: _axis, minHeight: _minHeight, padding, className, ...props }) {
  return (
    <div
      className={['ui-stack', 'ui-loading', className].filter(Boolean).join(' ')}
      data-direction="column"
      data-align="center"
      data-justify="center"
      data-padding={bootGapValue[padding]}
      {...props}
    />
  );
}

/**
 * 轻量首屏异常边界：不静态打包全量控件桶与 110+ 图标，仅在真发生顶层崩溃时懒加载完整 StateView
 */
export class BootErrorBoundary extends React.Component {
  constructor(/** @type {any} */ props) {
    super(props);
    this.state = { hasError: false, summary: '' };
  }

  static getDerivedStateFromError(/** @type {any} */ error) {
    return {
      hasError: true,
      summary: sanitizeBootError(error),
    };
  }

  /** @override */
  componentDidCatch(/** @type {any} */ error) {
    const summary = sanitizeBootError(error);
    console.error(`[miyoo-canvas] 界面渲染异常：${summary || '未知错误'}`);
  }

  /** @override */
  render() {
    if (!this.state.hasError) return this.props.children;
    const {
      kind = 'canvas-open-failed',
      project,
      mode,
      isPublicReview,
      onReload = () => window.location.reload(),
      onBackToProjects = () => { window.location.href = '/'; },
    } = this.props;
    const fallbackText = this.state.summary || '界面加载失败，请刷新重试';
    const resolvedMode = mode === 'dark' ? 'dark' : 'light';
    return (
      <Center axis="both" minHeight="100dvh" padding={4}>
        <Suspense fallback={<Text role="alert">{fallbackText}</Text>}>
          <LazyStateView
            kind={kind}
            theme={resolvedMode}
            isPublicReview={isPublicReview}
            diagnostic={this.state.summary ? { project, summary: this.state.summary } : (project ? { project } : undefined)}
            onReload={onReload}
            onBackToProjects={onBackToProjects}
          />
        </Suspense>
      </Center>
    );
  }
}
