// @ts-check
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button as RawButton, IconButton as RawIconButton, Tooltip as RawTooltip } from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import {
  appendStageThemeParam,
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
 * 合并组件的 `previewDemos` 与 `previewUrl`（去重、保留顺序）
 * @param {any} component
 * @returns {Array<{ key: string, label: string, url: string }>}
 */
export function resolveComponentPreviewDemos(component) {
  /** @type {Array<{ key: string, label: string, url: string }>} */
  const out = [];
  const seen = new Set();
  const push = (/** @type {unknown} */ rawUrl, /** @type {unknown} */ rawLabel) => {
    const url = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (!url || seen.has(url)) return;
    seen.add(url);
    const label = typeof rawLabel === 'string' ? rawLabel.trim() : '';
    out.push({ key: `${url}-${out.length}`, label, url });
  };
  if (Array.isArray(component?.previewDemos)) {
    for (const item of component.previewDemos) {
      if (item && typeof item === 'object') push(item.url, item.label);
    }
  }
  if (component?.previewUrl) {
    push(component.previewUrl, '默认');
  }
  return out.map((item, idx) => ({
    ...item,
    label: item.label || (out.length === 1 ? '默认' : `Demo ${idx + 1}`),
  }));
}

/**
 * 判断组件预览区块是否包含可展示内容（可嵌 iframe、样图或安全/CSP 提示）
 * @param {any} component
 * @param {{ allowedFrameOrigins?: string[], documentFrameSources?: string[] | null, windowOrigin?: string | null, activeDemoIndex?: number }} [options]
 */
export function resolveComponentPreviewState(
  component,
  { allowedFrameOrigins = [], documentFrameSources = undefined, windowOrigin = null, activeDemoIndex = 0 } = {},
) {
  const demos = resolveComponentPreviewDemos(component).map(demo => ({
    ...demo,
    check: resolveSafeComponentPreviewUrl(demo.url, { windowOrigin, allowedFrameOrigins, documentFrameSources }),
  }));
  const safeIndex = demos.length > 0
    ? Math.max(0, Math.min(Number.isInteger(activeDemoIndex) ? activeDemoIndex : 0, demos.length - 1))
    : 0;
  const activeDemo = demos[safeIndex] ?? null;
  const previewCheck = activeDemo?.check ?? null;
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
  return { demos, activeDemo, activeIndex: safeIndex, previewCheck, images, hasEmbed, hasNotice, hasContent, canOpenExternalDemo };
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

/** @param {{ demos: Array<{ key: string, label: string, url: string }>, activeIndex: number, onSelect: (idx: number) => void }} props */
function ComponentDemoTabs({ demos, activeIndex, onSelect }) {
  if (demos.length <= 1) return null;
  return (
    <div className="comp-lib-demo-tabs" role="tablist" aria-label="组件演示页" data-testid="comp-lib-demo-tabs">
      {demos.map((demo, idx) => (
        <button
          key={demo.key}
          type="button"
          role="tab"
          aria-selected={idx === activeIndex}
          data-active={idx === activeIndex ? 'true' : undefined}
          data-testid={`comp-lib-demo-tab-${idx}`}
          className="comp-lib-demo-tab"
          onClick={() => onSelect(idx)}
        >
          {demo.label}
        </button>
      ))}
    </div>
  );
}

const STAGE_MIN_HEIGHT = 160;
const STAGE_MAX_HEIGHT = 1600;
export const DEMO_IFRAME_HIBERNATE_MS = 3000;

/**
 * 校验并钳制来自嵌入舞台 iframe 的尺寸同步消息
 * @param {any} event
 * @param {any} iframeWindow
 * @returns {number | null}
 */
export function parseStageResizeMessage(event, iframeWindow) {
  if (!iframeWindow || event?.source !== iframeWindow) return null;
  const data = event?.data;
  if (!data || typeof data !== 'object' || data.type !== 'miyoo-stage:resize') return null;
  if (typeof data.height !== 'number' || !Number.isFinite(data.height) || data.height <= 0) return null;
  return Math.max(STAGE_MIN_HEIGHT, Math.min(STAGE_MAX_HEIGHT, Math.ceil(data.height)));
}

/** @param {any} params */
function useDemoIframeRuntime({ paneActive, hibernateDelayMs, hasEmbed, resolvedIframeSrc, flow, viewportMode, iframeRef }) {
  const [measuredHeight, setMeasuredHeight] = useState(/** @type {number | null} */ (null));
  const [hibernated, setHibernated] = useState(false);

  useEffect(() => {
    setMeasuredHeight(null);
  }, [resolvedIframeSrc, flow, viewportMode]);

  useEffect(() => {
    if (paneActive) {
      setHibernated(false);
      return undefined;
    }
    const timer = setTimeout(() => { setHibernated(true); }, hibernateDelayMs);
    return () => clearTimeout(timer);
  }, [paneActive, hibernateDelayMs]);

  const shouldMountIframe = Boolean(hasEmbed && resolvedIframeSrc && (paneActive || !hibernated));

  useEffect(() => {
    if (!flow || !shouldMountIframe || typeof window === 'undefined') return undefined;
    const handleMessage = (/** @type {MessageEvent} */ event) => {
      const nextHeight = parseStageResizeMessage(event, iframeRef.current?.contentWindow);
      if (nextHeight === null) return;
      setMeasuredHeight(prev => (prev === nextHeight ? prev : nextHeight));
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [flow, shouldMountIframe, iframeRef]);

  return { measuredHeight, shouldMountIframe };
}

/** @param {any} props */
function ComponentDemoSectionCard({ title, rawDocUrl, onOpenReference, canOpenExternalDemo, externalUrl, children }) {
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
                <IconButton size="sm" variant="ghost" data-testid="comp-lib-open-demo-btn" label="新标签页打开 Demo" icon={<Glyph name="ExternalLink" size={15} />} onClick={() => openExternalDemo(externalUrl)} />
              </Tooltip>
            )}
          </div>
        )}
      </div>
      <div className="side-pane-card comp-lib-preview">{children}</div>
    </section>
  );
}

/**
 * 组件安全预览框（严守 P0-2）：无内容直接返回 null，失活超过 3000ms 自动休眠卸载跨源 iframe，重新激活时无缝恢复
 * @param {{ component: any, paneActive?: boolean, hibernateDelayMs?: number, allowedFrameOrigins?: string[], documentFrameSources?: string[] | null, windowOrigin?: string | null, fullHeight?: boolean, flow?: boolean, viewportMode?: 'auto' | 'mobile', stageTheme?: 'light' | 'dark' | null, stageTone?: string | null, activeDemoIndex?: number, onSelectDemo?: ((idx: number) => void) | null, onOpenReference?: ((url: string, title?: string) => void) | null }} props
 */
export function ComponentDemoFrame({
  component, paneActive = true, hibernateDelayMs = DEMO_IFRAME_HIBERNATE_MS,
  allowedFrameOrigins = [], documentFrameSources = undefined, windowOrigin = null,
  fullHeight = false, flow = false, viewportMode = 'auto', stageTheme = null, stageTone = null,
  activeDemoIndex = undefined, onSelectDemo = null, onOpenReference = null,
}) {
  const [localDemoIndex, setLocalDemoIndex] = useState(0);
  const iframeRef = useRef(/** @type {HTMLIFrameElement | null} */ (null));
  const currentDemoIndex = typeof activeDemoIndex === 'number' ? activeDemoIndex : localDemoIndex;
  const handleSelectDemo = (/** @type {number} */ idx) => {
    if (typeof onSelectDemo === 'function') onSelectDemo(idx);
    else setLocalDemoIndex(idx);
  };
  const title = component?.zhName || component?.name || '组件';
  const rawDocUrl = component?.docUrl ?? '';
  const { demos, activeIndex, previewCheck, images, hasEmbed, hasContent, canOpenExternalDemo } = useMemo(
    () => resolveComponentPreviewState(component, {
      allowedFrameOrigins, documentFrameSources, windowOrigin, activeDemoIndex: currentDemoIndex,
    }),
    [component, allowedFrameOrigins, documentFrameSources, windowOrigin, currentDemoIndex],
  );

  const isMobileViewport = viewportMode === 'mobile';
  const resolvedIframeSrc = previewCheck?.url && (stageTheme || stageTone)
    ? appendStageThemeParam(previewCheck.url, stageTheme, stageTone)
    : (previewCheck?.url || '');
  const { measuredHeight, shouldMountIframe } = useDemoIframeRuntime({
    paneActive, hibernateDelayMs, hasEmbed, resolvedIframeSrc, flow, viewportMode, iframeRef,
  });

  const syncStageAppearance = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win || typeof win.postMessage !== 'function') return;
    const currentThemeMode = typeof document !== 'undefined' && document.documentElement?.dataset?.theme === 'dark' ? 'dark' : 'light';
    try {
      win.postMessage({
        type: 'miyoo-stage:theme',
        theme: stageTheme || currentThemeMode,
        tone: stageTone || 'default',
      }, '*');
    } catch { /* 忽略跨源 iframe 尚未就绪时的消息异常 */ }
  }, [stageTheme, stageTone]);

  useEffect(() => {
    if (!shouldMountIframe) return;
    syncStageAppearance();
  }, [shouldMountIframe, syncStageAppearance]);

  if (!hasContent) return null;

  const flowHeightStyle = flow && measuredHeight !== null ? { blockSize: `${measuredHeight}px` } : undefined;
  const iframeWrapClass = [
    'comp-lib-iframe-wrap', fullHeight && 'comp-lib-iframe-wrap--full', isMobileViewport && 'comp-lib-iframe-wrap--mobile',
  ].filter(Boolean).join(' ');
  const iframeNode = hasEmbed && resolvedIframeSrc ? (
    <div
      className={iframeWrapClass}
      data-viewport={isMobileViewport ? 'mobile' : 'auto'}
      data-hibernated={!shouldMountIframe ? 'true' : undefined}
      style={!isMobileViewport ? flowHeightStyle : undefined}
    >
      {shouldMountIframe ? (
        <iframe
          ref={iframeRef}
          className="comp-lib-iframe"
          data-testid="comp-lib-preview-iframe"
          title={`${title} 预览`}
          src={resolvedIframeSrc}
          referrerPolicy="no-referrer"
          sandbox="allow-scripts allow-same-origin"
          loading="lazy"
          onLoad={syncStageAppearance}
        />
      ) : null}
    </div>
  ) : null;

  const previewBody = (
    <>
      <ComponentDemoTabs demos={demos} activeIndex={activeIndex} onSelect={handleSelectDemo} />
      <ComponentPreviewStatusNotice previewCheck={previewCheck} />
      {iframeNode && (isMobileViewport
        ? (
          <div
            className={['comp-lib-iframe-stage', fullHeight && 'comp-lib-iframe-stage--full', flow && 'comp-lib-iframe-stage--flow'].filter(Boolean).join(' ')}
            style={flowHeightStyle}
          >
            {iframeNode}
          </div>
        )
        : iframeNode)}
      <ComponentPreviewGallery images={images} title={title} />
    </>
  );

  if (fullHeight) {
    return (
      <div
        className={['comp-lib-demo-full', flow && 'comp-lib-demo-full--flow'].filter(Boolean).join(' ')}
        data-testid="component-demo-frame"
        data-full-height="true"
      >
        {previewBody}
      </div>
    );
  }
  return (
    <ComponentDemoSectionCard
      title={title}
      rawDocUrl={rawDocUrl}
      onOpenReference={onOpenReference}
      canOpenExternalDemo={canOpenExternalDemo}
      externalUrl={previewCheck?.url || ''}
    >
      {previewBody}
    </ComponentDemoSectionCard>
  );
}
