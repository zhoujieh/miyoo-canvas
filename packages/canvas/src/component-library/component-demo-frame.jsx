// @ts-check
import React, { useMemo, useState } from 'react';
import { Button as RawButton, IconButton as RawIconButton, Tooltip as RawTooltip } from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import {
  resolveComponentPreviewImageSrc,
  resolveSafeComponentPreviewUrl,
} from './component-library-model.mjs';

const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
const Tooltip = /** @type {import('react').ComponentType<any>} */ (RawTooltip);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

/** @param {string} url */
export function openExternalDemo(url) {
  if (typeof window !== 'undefined' && url) window.open(url, '_blank', 'noopener,noreferrer');
}

/**
 * 判断组件预览区块是否包含可展示内容（可嵌 iframe、样图或安全/CSP 提示）。
 * @param {any} component
 * @param {{ allowedFrameOrigins?: string[], documentFrameSources?: string[] | null, windowOrigin?: string | null }} [options]
 */
export function resolveComponentPreviewState(component, { allowedFrameOrigins = [], documentFrameSources = undefined, windowOrigin = null } = {}) {
  const rawPreviewUrl = component?.previewUrl ?? '';
  const previewCheck = rawPreviewUrl
    ? resolveSafeComponentPreviewUrl(rawPreviewUrl, { windowOrigin, allowedFrameOrigins, documentFrameSources })
    : null;
  const images = (Array.isArray(component?.previewImages) ? component.previewImages : [])
    .map((/** @type {any} */ item, /** @type {number} */ idx) => {
      const src = resolveComponentPreviewImageSrc(item?.url);
      return src ? { key: `${item.label || 'img'}-${idx}`, label: item?.label || `样图 ${idx + 1}`, src } : null;
    })
    .filter(Boolean);
  const hasNotice = previewCheck?.status === 'same_origin_rejected' || previewCheck?.status === 'csp_pending';
  const hasEmbed = previewCheck?.status === 'embeddable' && Boolean(previewCheck.url);
  const hasContent = hasEmbed || images.length > 0 || hasNotice;
  const canOpenExternalDemo = Boolean(previewCheck?.url && previewCheck.status !== 'same_origin_rejected');
  return { previewCheck, images, hasEmbed, hasNotice, hasContent, canOpenExternalDemo };
}

/** @param {{ previewCheck: any }} props */
function ComponentPreviewStatusNotice({ previewCheck }) {
  if (previewCheck?.status === 'same_origin_rejected') {
    return (
      <div className="comp-lib-preview-notice" role="status" data-testid="comp-lib-preview-same-origin-warning">
        <span>已拦截同源预览地址，请改用独立的跨源 Demo 服务地址</span>
      </div>
    );
  }
  if (previewCheck?.status === 'csp_pending') {
    return (
      <div className="comp-lib-preview-notice" role="status" data-testid="comp-lib-preview-csp-notice">
        <span>新预览源已绑定，刷新页面或新窗口打开以启用内嵌预览</span>
        <div className="comp-lib-actions">
          <Button
            size="sm"
            variant="secondary"
            data-testid="comp-lib-reload-preview-btn"
            label="一键刷新启用预览"
            onClick={() => { if (typeof window !== 'undefined') window.location.reload(); }}
          />
          {previewCheck.url && (
            <Button size="sm" variant="ghost" label="新窗口打开" onClick={() => openExternalDemo(previewCheck.url)} />
          )}
        </div>
      </div>
    );
  }
  return null;
}

/** @param {{ images: any[], title: string }} props */
function ComponentPreviewGallery({ images, title }) {
  const [activeImageIdx, setActiveImageIdx] = useState(0);
  const [failedSrcs, setFailedSrcs] = useState(/** @type {Record<string, boolean>} */ ({}));
  if (images.length === 0) return null;
  const safeIdx = Math.min(activeImageIdx, images.length - 1);
  const currentImg = images[safeIdx];
  const currentFailed = Boolean(currentImg && failedSrcs[currentImg.src]);
  return (
    <div className="comp-lib-gallery" data-testid="comp-lib-preview-gallery">
      <div className="comp-lib-gallery-stage">
        {currentImg && !currentFailed
          ? (
            <img
              className="comp-lib-gallery-img"
              src={currentImg.src}
              alt={`${title} - ${currentImg.label}`}
              onError={() => setFailedSrcs(prev => ({ ...prev, [currentImg.src]: true }))}
            />
          )
          : (
            <div className="comp-lib-gallery-fallback" data-testid="comp-lib-preview-fallback">
              <Glyph name="Component" size={22} />
              <span className="comp-lib-meta">样图暂不可读（未挂载源码仓或路径失效）</span>
            </div>
          )}
      </div>
      {images.length > 1 && (
        <div className="comp-lib-gallery-strip" role="tablist" aria-label="组件状态样图">
          {images.map((img, idx) => (
            <button
              key={img.key}
              type="button"
              role="tab"
              aria-selected={idx === safeIdx}
              data-active={idx === safeIdx ? 'true' : undefined}
              className="comp-lib-gallery-chip"
              onClick={() => setActiveImageIdx(idx)}
            >
              {img.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 组件安全预览框（严守 P0-2）：无内容直接返回 null，不渲染废占位卡。
 * @param {{ component: any, allowedFrameOrigins?: string[], documentFrameSources?: string[] | null, windowOrigin?: string | null, onOpenReference?: ((url: string, title?: string) => void) | null }} props
 */
export function ComponentDemoFrame({ component, allowedFrameOrigins = [], documentFrameSources = undefined, windowOrigin = null, onOpenReference = null }) {
  const title = component?.zhName || component?.name || '组件';
  const rawDocUrl = component?.docUrl ?? '';
  const { previewCheck, images, hasEmbed, hasContent, canOpenExternalDemo } = useMemo(
    () => resolveComponentPreviewState(component, { allowedFrameOrigins, documentFrameSources, windowOrigin }),
    [component, allowedFrameOrigins, documentFrameSources, windowOrigin],
  );
  if (!hasContent) return null;

  return (
    <section className="side-pane-section" data-testid="component-demo-frame">
      <div className="side-pane-section-head">
        <h4 className="side-pane-section-title">预览</h4>
        {((rawDocUrl && typeof onOpenReference === 'function') || canOpenExternalDemo) && (
          <div className="comp-lib-actions">
            {rawDocUrl && typeof onOpenReference === 'function' && (
              <Tooltip content="打开原文档" placement="below" alignment="end" hasHoverIndication={false}>
                <IconButton size="sm" variant="ghost" data-testid="comp-lib-open-doc-btn" label="打开原文档" icon={<Glyph name="BookOpen" size={15} />} onClick={() => onOpenReference(rawDocUrl, title)} />
              </Tooltip>
            )}
            {canOpenExternalDemo && (
              <Tooltip content="新标签页打开 Demo" placement="below" alignment="end" hasHoverIndication={false}>
                <IconButton size="sm" variant="ghost" data-testid="comp-lib-open-demo-btn" label="新标签页打开 Demo" icon={<Glyph name="ExternalLink" size={15} />} onClick={() => openExternalDemo(previewCheck?.url || '')} />
              </Tooltip>
            )}
          </div>
        )}
      </div>
      <div className="side-pane-card comp-lib-preview">
        <ComponentPreviewStatusNotice previewCheck={previewCheck} />
        {hasEmbed && previewCheck?.url && (
          <div className="comp-lib-iframe-wrap">
            <iframe className="comp-lib-iframe" data-testid="comp-lib-preview-iframe" title={`${title} 预览`} src={previewCheck.url} referrerPolicy="no-referrer" sandbox="allow-scripts allow-same-origin" loading="lazy" />
          </div>
        )}
        <ComponentPreviewGallery images={images} title={title} />
      </div>
    </section>
  );
}
