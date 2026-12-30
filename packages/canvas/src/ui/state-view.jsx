// @ts-check
import React, { useEffect, useRef, useState } from 'react';
import { Button, LibraryEmptyState, MiYooProvider, canvasTheme } from './core-controls';
import { Glyph } from './icons';
import {
  buildAiErrorPrompt,
  copyTextWithFallback,
  detectPublicReviewFromDocument,
  resolveStateViewSpec,
} from './state-view-model.mjs';
import './state-view.css';

export function StateView(/** @type {any} */ {
  kind,
  title: titleProp,
  description: descriptionProp,
  icon: iconProp,
  actions: actionsProp,
  isCompact = false,
  isOverlay = false,
  theme,
  isPublicReview,
  diagnostic,
  onRetry,
  onOpenExternal,
  onReload,
  onBackToProjects,
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(/** @type {any} */ (null));
  useEffect(() => () => clearTimeout(timerRef.current), []);

  const publicMode = isPublicReview ?? detectPublicReviewFromDocument();
  const spec = kind ? resolveStateViewSpec(kind, { isPublicReview: publicMode }) : null;
  const title = titleProp ?? spec?.title ?? '';
  const description = descriptionProp ?? spec?.description;
  const iconName = typeof iconProp === 'string' ? iconProp : (iconProp ? null : spec?.icon);
  const iconNode = iconProp && typeof iconProp !== 'string'
    ? iconProp
    : (iconName ? <span className="ui-state-view-icon"><Glyph name={iconName} size={isCompact ? 20 : 24} /></span> : undefined);

  const handleCopyAi = async () => {
    const prompt = buildAiErrorPrompt({ kind, ...diagnostic });
    const ok = await copyTextWithFallback(prompt);
    if (!ok) return;
    setCopied(true);
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1800);
  };

  let actionNodes = actionsProp;
  if (!actionNodes && spec) {
    const hasReload = spec.allowedActions.includes('reload');
    const items = [];
    for (const action of spec.allowedActions) {
      if (action === 'retry' && onRetry) {
        items.push(<Button key="retry" size="sm" variant="primary" className="nodrag" label="重试" onClick={onRetry} />);
      } else if (action === 'open-external' && onOpenExternal) {
        items.push(<Button key="open-external" size="sm" variant="secondary" className="nodrag" label="新窗口打开" onClick={onOpenExternal} />);
      } else if (action === 'reload' && onReload) {
        items.push(<Button key="reload" size="sm" variant="primary" className="nodrag" label="重新加载" onClick={onReload} />);
      } else if (action === 'back-projects' && onBackToProjects) {
        items.push(<Button key="back-projects" size="sm" variant="secondary" className="nodrag" label="返回项目列表" onClick={onBackToProjects} />);
      } else if (action === 'copy-ai' && spec.showCopyAi) {
        items.push(
          <Button
            key="copy-ai"
            size="sm"
            variant={hasReload ? 'secondary' : 'primary'}
            className="nodrag"
            label={copied ? '已复制' : '复制给AI'}
            onClick={() => { void handleCopyAi(); }}
          />,
        );
      }
    }
    if (items.length > 0) {
      actionNodes = items;
    }
  }

  const content = (
    <LibraryEmptyState
      isCompact={isCompact}
      icon={iconNode}
      title={title}
      description={description}
      actions={actionNodes}
    />
  );

  return (
    <div
      className="ui-state-view"
      data-state-view={kind || 'empty'}
      data-state-compact={isCompact ? 'true' : undefined}
      data-state-overlay={isOverlay ? 'true' : undefined}
      data-board-theme={theme}
      role={kind ? 'status' : undefined}
    >
      {theme === 'dark' || theme === 'light'
        ? <MiYooProvider theme={canvasTheme} mode={theme}>{content}</MiYooProvider>
        : content}
    </div>
  );
}
