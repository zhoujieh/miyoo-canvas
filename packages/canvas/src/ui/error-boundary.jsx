// @ts-check
import React from 'react';
import { Center } from './controls';
import { StateView } from './state-view';
import { sanitizeDiagnosticText } from './state-view-model.mjs';

const LOCAL_PATH_RE = /(?:file:\/\/)?\/(?:Users|home|var|private|tmp|opt|etc)\/[^\s):,"']+/gi;

function sanitizeRenderError(/** @type {any} */ error) {
  const raw = error instanceof Error
    ? [error.name, error.message].filter(Boolean).join(': ')
    : String(error ?? '');
  return sanitizeDiagnosticText(raw).replace(LOCAL_PATH_RE, '[PATH]');
}

export class ErrorBoundary extends React.Component {
  constructor(/** @type {any} */ props) {
    super(props);
    this.state = { hasError: false, summary: '' };
  }

  static getDerivedStateFromError(/** @type {any} */ error) {
    return {
      hasError: true,
      summary: sanitizeRenderError(error),
    };
  }

  /** @override */
  componentDidCatch(/** @type {any} */ error) {
    const summary = sanitizeRenderError(error);
    console.error(`[miyoo-canvas] 界面渲染异常：${summary || '未知错误'}`);
  }

  /** @override */
  render() {
    if (!this.state.hasError) return this.props.children;
    const {
      kind = 'canvas-open-failed',
      project,
      isPublicReview,
      onReload = () => window.location.reload(),
      onBackToProjects = () => { window.location.href = '/'; },
    } = this.props;
    return (
      <Center axis="both" minHeight="100dvh" padding={4}>
        <StateView
          kind={kind}
          isPublicReview={isPublicReview}
          diagnostic={this.state.summary ? { project, summary: this.state.summary } : (project ? { project } : undefined)}
          onReload={onReload}
          onBackToProjects={onBackToProjects}
        />
      </Center>
    );
  }
}
