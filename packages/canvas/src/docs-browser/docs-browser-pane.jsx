// @ts-check
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { requestJsonResponse } from '../lib/request-json.mjs';
import { DropdownMenu, IconButton as RawIconButton, TextInput as RawTextInput, Tooltip } from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { BrowserViewport } from './browser-viewport';
import {
  createProjectLinksStore,
  deriveTabTitle,
  normalizeBrowserUrl,
} from './docs-browser-model.mjs';
import './docs-browser.css';

const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
const TextInput = /** @type {import('react').ComponentType<any>} */ (RawTextInput);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

async function warmupDocsBrowserSilently() {
  try {
    await requestJsonResponse('/api/docs-browser/warmup', {
      method: 'POST',
      withPageToken: true,
    });
  } catch {
    // 空面板后台预热失败不阻断用户手动打开网页
  }
}

/** @param {string | undefined} initialTabUrl @param {any} viewportAdapter */
function useDocsBrowserWarmup(initialTabUrl, viewportAdapter) {
  const warmedRef = useRef(false);
  useEffect(() => {
    if (warmedRef.current || initialTabUrl || viewportAdapter) return;
    warmedRef.current = true;
    void warmupDocsBrowserSilently();
  }, [initialTabUrl, viewportAdapter]);
}

/**
 * 通用「内置浏览器 / 网页文档」右侧分屏面板：
 * - 顶部紧凑单行地址栏：后退 / 前进 / 刷新 + URL 输入框 + 项目常用链接下拉；
 * - 「在系统浏览器打开」收进视口右键菜单，不在地址栏常驻外链按钮；
 * - 视口渲染委托给 BrowserViewport 适配层，与底层 CDP 实现解耦。
 * @param {{
 *   tab: any,
 *   active?: boolean,
 *   projectSlug?: string,
 *   storage?: Storage | null,
 *   viewportAdapter?: any,
 *   onTitleChange?: ((title: string) => void) | null,
 *   onNotify?: ((msg: any) => void) | null,
 * }} props
 */
export function DocsBrowserPane({
  tab,
  active = true,
  projectSlug = 'default',
  storage = null,
  viewportAdapter = null,
  onTitleChange = null,
  onNotify = null,
}) {
  /** @type {import('react').MutableRefObject<any>} */
  const controllerRef = useRef(null);
  const linksStore = useMemo(() => createProjectLinksStore(storage, projectSlug), [storage, projectSlug]);
  const [savedLinks, setSavedLinks] = useState(() => linksStore.list());
  const [urlInput, setUrlInput] = useState(tab?.initialUrl || '');
  const [navState, setNavState] = useState({
    url: tab?.initialUrl || '',
    title: '',
    canGoBack: false,
    canGoForward: false,
  });

  useDocsBrowserWarmup(tab?.initialUrl, viewportAdapter);

  const navigateTo = useCallback((/** @type {string} */ raw) => {
    const normalized = normalizeBrowserUrl(raw);
    if (!normalized) {
      onNotify?.('请输入有效的 http:// 或 https:// 网页链接');
      return;
    }
    setUrlInput(normalized);
    controllerRef.current?.navigate?.(normalized);
    const nextLinks = linksStore.record({ url: normalized, title: '' });
    setSavedLinks(nextLinks);
    onTitleChange?.(deriveTabTitle('', normalized));
  }, [linksStore, onNotify, onTitleChange]);

  const handleNavChange = useCallback((/** @type {any} */ next) => {
    setNavState(next);
    if (next.url && next.url !== 'about:blank') {
      setUrlInput(next.url);
      const nextTitle = deriveTabTitle(next.title, next.url);
      onTitleChange?.(nextTitle);
      setSavedLinks(linksStore.record({ url: next.url, title: next.title || nextTitle }));
    }
  }, [linksStore, onTitleChange]);

  const handleCopyUrl = useCallback(async (/** @type {string} */ targetUrl) => {
    if (!targetUrl) return;
    try {
      await navigator.clipboard?.writeText?.(targetUrl);
      onNotify?.('已复制当前链接');
    } catch {
      onNotify?.('复制链接失败');
    }
  }, [onNotify]);

  const handleOpenExternal = useCallback(async (/** @type {string} */ targetUrl) => {
    if (!targetUrl) return;
    try {
      const { ok, payload } = await requestJsonResponse('/api/docs-browser/open-external', {
        method: 'POST',
        body: { url: targetUrl },
        withPageToken: true,
      });
      if (!ok) onNotify?.(payload?.message || '无法在系统浏览器打开该链接');
    } catch {
      onNotify?.('无法连接服务以在系统浏览器打开');
    }
  }, [onNotify]);

  const bookmarkMenuItems = useMemo(() => {
    if (savedLinks.length === 0) {
      return [{ id: 'empty', label: '暂无常用链接', isDisabled: true }];
    }
    return savedLinks.map(item => ({
      id: item.url,
      label: item.title || item.url,
      description: item.url,
      icon: <Glyph name="Globe" size={14} />,
      onClick: () => navigateTo(item.url),
    }));
  }, [navigateTo, savedLinks]);

  return (
    <div className="docs-browser-pane" data-testid={`docs-browser-pane-${tab?.id ?? 'default'}`}>
      <div className="docs-browser-toolbar" data-testid="docs-browser-toolbar">
        <div className="docs-browser-nav-actions">
          <Tooltip content="后退" placement="below" hasHoverIndication={false}>
            <IconButton
              size="xs"
              variant="ghost"
              label="后退"
              isDisabled={!navState.canGoBack}
              icon={<Glyph name="ArrowLeft" size={14} />}
              onClick={() => controllerRef.current?.back?.()}
            />
          </Tooltip>
          <Tooltip content="前进" placement="below" hasHoverIndication={false}>
            <IconButton
              size="xs"
              variant="ghost"
              label="前进"
              isDisabled={!navState.canGoForward}
              icon={<Glyph name="ArrowRight" size={14} />}
              onClick={() => controllerRef.current?.forward?.()}
            />
          </Tooltip>
          <Tooltip content="刷新" placement="below" hasHoverIndication={false}>
            <IconButton
              size="xs"
              variant="ghost"
              label="刷新"
              icon={<Glyph name="RefreshCw" size={14} />}
              onClick={() => controllerRef.current?.reload?.()}
            />
          </Tooltip>
        </div>

        <div className="docs-browser-url-form">
          <div className="docs-browser-url-field">
            <TextInput
              type="url"
              size="sm"
              width="100%"
              label="网页地址"
              isLabelHidden
              placeholder="输入飞书或网页链接，回车直达"
              value={urlInput}
              onChange={(/** @type {string} */ value) => setUrlInput(value)}
              onEnter={() => navigateTo(urlInput)}
              onKeyDown={(/** @type {any} */ event) => {
                if (event.key === 'Escape') {
                  setUrlInput(navState.url || '');
                }
              }}
              hasClear
            />
          </div>
        </div>

        <DropdownMenu
          placement="below"
          alignment="end"
          presentation="popover"
          hasChevron={false}
          menuWidth={260}
          menuMaxHeight={320}
          items={bookmarkMenuItems}
          renderTrigger={props => (
            <IconButton
              {...props}
              size="xs"
              variant="ghost"
              label="常用链接"
              data-testid="docs-browser-links-btn"
              icon={<Glyph name="Bookmark" size={14} />}
            />
          )}
        />
      </div>

      <BrowserViewport
        adapter={viewportAdapter}
        tabId={tab?.id || 'docs-browser'}
        initialUrl={tab?.initialUrl || ''}
        active={active}
        controllerRef={controllerRef}
        onNavChange={handleNavChange}
        onCopyUrl={handleCopyUrl}
        onOpenExternal={handleOpenExternal}
      />
    </div>
  );
}
