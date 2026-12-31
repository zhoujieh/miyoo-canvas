// @ts-check
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Text, TextInput } from '../ui/controls';
import { clearFigmaToken, getFigmaTokenStatus, saveFigmaToken } from './figma-api-client.mjs';
import './figma.css';

const AUTO_SUBMIT_DEBOUNCE_MS = 450;
const AUTO_SUBMIT_TOKEN_RE = /^figd_[A-Za-z0-9_-]{16,}$/;

/**
 * 构建已配置态下的极简单行状态文案（无绿点、无冗余层级）。
 * @param {any} status
 */
export function formatFigmaConnectedSummary(status) {
  if (!status?.configured) return '';
  const handle = status?.account?.handle || status?.handle || '';
  const base = handle ? `已连接 · ${handle}` : '已连接 Figma';
  return status?.source === 'env' ? `${base}（环境变量）` : base;
}

/**
 * 判断当前输入是否满足自动防抖提交条件（粘贴或输完完整 `figd_` 令牌）。
 * @param {string} value
 */
export function shouldAutoSubmitFigmaToken(value) {
  return AUTO_SUBMIT_TOKEN_RE.test(String(value ?? '').trim());
}

/**
 * 解析下方唯一状态提示行内容与语义色调。
 * @param {{ loading: boolean, busy: null | 'saving' | 'clearing', error: string, status: any }} params
 */
function resolveFigmaSubline({ loading, busy, error, status }) {
  if (error) return { tone: 'error', text: error, testId: 'figma-token-error' };
  if (loading) return { tone: 'hint', text: '正在检查连接状态…', testId: 'figma-token-status' };
  if (busy === 'saving') return { tone: 'hint', text: '正在验证令牌…', testId: 'figma-token-status' };
  if (busy === 'clearing') return { tone: 'hint', text: '正在清除令牌…', testId: 'figma-token-status' };
  if (status?.configured) {
    return { tone: 'connected', text: formatFigmaConnectedSummary(status), testId: 'figma-token-status' };
  }
  return {
    tone: 'hint',
    text: 'Figma → Settings → Security → Personal access tokens（仅需 file_content:read）',
    testId: 'figma-token-hint',
  };
}

/**
 * 管理 Figma 令牌加载、自动防抖提交、失焦/回车提交与一键清除状态。
 * @param {((status: any) => void) | null} onConfigured
 */
function useFigmaTokenController(onConfigured) {
  const [state, setState] = useState(/** @type {{
    status: any,
    loading: boolean,
    draft: string,
    dirty: boolean,
    busy: null | 'saving' | 'clearing',
    error: string,
  }} */ ({
    status: null, loading: true, draft: '', dirty: false, busy: null, error: '',
  }));

  const autoSubmitTimerRef = useRef(/** @type {ReturnType<typeof setTimeout> | null} */ (null));
  const submittingTokenRef = useRef(/** @type {string | null} */ (null));

  const clearAutoTimer = useCallback(() => {
    if (autoSubmitTimerRef.current) {
      clearTimeout(autoSubmitTimerRef.current);
      autoSubmitTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearAutoTimer(), [clearAutoTimer]);

  useEffect(() => {
    let active = true;
    setState(prev => ({ ...prev, loading: true, error: '' }));
    void getFigmaTokenStatus()
      .then(result => {
        if (!active) return;
        setState(prev => ({ ...prev, status: result, draft: '', dirty: false, loading: false }));
        if (result?.configured) onConfigured?.(result);
      })
      .catch((/** @type {any} */ err) => {
        if (!active) return;
        setState(prev => ({ ...prev, error: err?.message || '无法读取 Figma 连接状态', loading: false }));
      });
    return () => { active = false; };
  }, [onConfigured]);

  const submitToken = useCallback(async (/** @type {string} */ rawValue) => {
    clearAutoTimer();
    const trimmed = String(rawValue ?? '').trim();
    if (!trimmed || submittingTokenRef.current === trimmed) return;
    submittingTokenRef.current = trimmed;
    setState(prev => ({ ...prev, busy: 'saving', error: '' }));
    try {
      const result = await saveFigmaToken(trimmed);
      setState(prev => ({ ...prev, status: result, draft: '', dirty: false, busy: null, error: '' }));
      onConfigured?.(result);
    } catch (/** @type {any} */ err) {
      setState(prev => ({ ...prev, busy: null, error: err?.message || '令牌验证失败，请检查权限与有效期' }));
    } finally {
      submittingTokenRef.current = null;
    }
  }, [clearAutoTimer, onConfigured]);

  const clearSavedToken = useCallback(async () => {
    clearAutoTimer();
    setState(prev => ({ ...prev, busy: 'clearing', error: '' }));
    try {
      const result = await clearFigmaToken();
      setState(prev => ({ ...prev, status: result, draft: '', dirty: false, busy: null, error: '' }));
      onConfigured?.(result);
    } catch (/** @type {any} */ err) {
      setState(prev => ({ ...prev, busy: null, error: err?.message || '清除令牌失败' }));
    }
  }, [clearAutoTimer, onConfigured]);

  const configured = Boolean(state.status?.configured);
  const isEnv = state.status?.source === 'env';
  const isBusy = state.busy !== null;

  const handleInputChange = useCallback((/** @type {string} */ nextValue) => {
    clearAutoTimer();
    if (!state.dirty && configured && !isEnv && nextValue === '') {
      void clearSavedToken();
      return;
    }
    const trimmed = nextValue.trim();
    setState(prev => ({ ...prev, draft: nextValue, dirty: nextValue.length > 0 || !configured, error: '' }));
    if (shouldAutoSubmitFigmaToken(trimmed)) {
      autoSubmitTimerRef.current = setTimeout(() => { void submitToken(trimmed); }, AUTO_SUBMIT_DEBOUNCE_MS);
    }
  }, [clearAutoTimer, state.dirty, configured, isEnv, clearSavedToken, submitToken]);

  const handleInputFocus = useCallback((/** @type {any} */ event) => {
    if (!state.dirty && configured && !isEnv && typeof event?.target?.select === 'function') {
      event.target.select();
    }
  }, [state.dirty, configured, isEnv]);

  const handleInputBlur = useCallback(() => {
    if (!state.dirty || isBusy) return;
    const trimmed = state.draft.trim();
    if (!trimmed) {
      setState(prev => ({ ...prev, draft: '', dirty: false, error: '' }));
      return;
    }
    void submitToken(trimmed);
  }, [state.dirty, state.draft, isBusy, submitToken]);

  const handleInputKeyDown = useCallback((/** @type {KeyboardEvent} */ event) => {
    if (event.key === 'Enter' && !isBusy) {
      event.preventDefault();
      if (state.dirty && state.draft.trim()) void submitToken(state.draft);
    } else if (event.key === 'Escape' && state.dirty && configured) {
      clearAutoTimer();
      setState(prev => ({ ...prev, draft: '', dirty: false, error: '' }));
    }
  }, [isBusy, state.dirty, state.draft, configured, clearAutoTimer, submitToken]);

  return {
    state, configured, isEnv, isBusy,
    handleInputChange, handleInputFocus, handleInputBlur, handleInputKeyDown,
  };
}

/**
 * Figma Personal Access Token 配置区：
 * - `embedded` 模式严格复用全局设置两列网格（`.global-settings-row`），无绿点、无套壳、无确认按钮；
 * - 粘贴完整 `figd_` 令牌自动防抖校验，失焦或按回车立即提交，点输入框右侧清空按钮一键移除已保存令牌。
 * @param {{
 *   compact?: boolean,
 *   embedded?: boolean,
 *   onConfigured?: ((status: any) => void) | null,
 * }} props
 */
export function FigmaTokenCard({ compact = false, embedded = false, onConfigured = null }) {
  const {
    state, configured, isEnv, isBusy,
    handleInputChange, handleInputFocus, handleInputBlur, handleInputKeyDown,
  } = useFigmaTokenController(onConfigured);

  const maskedDisplay = configured && !state.dirty ? (state.status?.maskedHint || 'figd_••••••••') : '';
  const inputValue = state.dirty ? state.draft : maskedDisplay;
  const subline = resolveFigmaSubline({
    loading: state.loading, busy: state.busy, error: state.error, status: state.status,
  });

  const inputEl = (
    <TextInput
      size={embedded ? 'lg' : 'sm'}
      width="100%"
      type={state.dirty ? 'password' : 'text'}
      label="Figma Personal Access Token"
      isLabelHidden
      autoComplete="off"
      hasClear={!isEnv && Boolean(inputValue)}
      isDisabled={isEnv}
      isLoading={isBusy}
      placeholder="粘贴 figd_ 开头的令牌，自动验证保存"
      value={inputValue}
      onChange={handleInputChange}
      onFocus={handleInputFocus}
      onBlur={handleInputBlur}
      onKeyDown={handleInputKeyDown}
      data-testid="figma-token-input"
    />
  );

  const sublineClass = subline.tone === 'error'
    ? 'figma-dialog-error'
    : (subline.tone === 'connected' ? 'figma-token-connected-text' : 'figma-token-hint');

  const sublineEl = (
    <p
      className={sublineClass}
      role={subline.tone === 'error' ? 'alert' : undefined}
      data-testid={subline.testId}
    >
      {subline.text}
    </p>
  );

  if (embedded) {
    return (
      <div
        className="global-settings-fields-stack figma-token-embedded"
        data-testid="figma-token-card"
        data-configured={configured ? 'true' : 'false'}
      >
        <div className="global-settings-row">
          <span className="global-settings-field-label">Token</span>
          {inputEl}
        </div>
        <div className="global-settings-row figma-token-subrow">
          <span aria-hidden="true" />
          {sublineEl}
        </div>
      </div>
    );
  }

  return (
    <div
      className={['ui-card figma-token-card', compact && 'figma-token-card--compact'].filter(Boolean).join(' ')}
      data-testid="figma-token-card"
      data-configured={configured ? 'true' : 'false'}
    >
      {!configured && <Text size="sm" weight="medium">先配置 Figma Personal Access Token</Text>}
      {inputEl}
      {sublineEl}
    </div>
  );
}
