// @ts-check
import React, { useCallback, useEffect, useState } from 'react';
import { Button, StatusDot, Text, TextInput } from '../ui/controls';
import { clearFigmaToken, getFigmaTokenStatus, saveFigmaToken } from './figma-api-client.mjs';
import './figma.css';

/**
 * 已配置态：单行左右结构（左状态点 + 账号/脱敏掩码，右明确操作按钮）
 * @param {{
 *   status: any,
 *   editing: boolean,
 *   clearing: boolean,
 *   onStartEdit: () => void,
 *   onClear: () => void,
 * }} props
 */
function FigmaTokenConnectedRow({ status, editing, clearing, onStartEdit, onClear }) {
  const handle = status?.account?.handle || status?.handle || '';
  const isEnv = status?.source === 'env';
  const title = handle ? `已连接 · ${handle}` : '已连接 Figma';
  const subParts = [status?.maskedHint, isEnv ? '环境变量' : ''].filter(Boolean);
  return (
    <div className="figma-token-connected-row">
      <div className="figma-token-identity">
        <StatusDot variant="success" label="已连接" />
        <div className="figma-token-meta">
          <Text size="sm" weight="medium">{title}</Text>
          {subParts.length > 0 && (
            <span className="figma-token-masked" data-testid="figma-token-masked">
              {subParts.join(' · ')}
            </span>
          )}
        </div>
      </div>
      <div className="figma-token-actions">
        {!editing && (
          <Button
            size="sm"
            variant="secondary"
            label="更换"
            data-testid="figma-token-replace"
            onClick={onStartEdit}
          />
        )}
        {!isEnv && (
          <Button
            size="sm"
            variant="ghost"
            label="清除"
            isLoading={clearing}
            data-testid="figma-token-clear"
            onClick={onClear}
          />
        )}
      </div>
    </div>
  );
}

/**
 * 未配置或更换态：原生设置行（左 Token 标签 + 右输入框与主按钮）+ 单行极简指引
 * @param {{
 *   embedded: boolean,
 *   configured: boolean,
 *   tokenInput: string,
 *   saving: boolean,
 *   onInputChange: (value: string) => void,
 *   onSave: () => void,
 *   onCancel: () => void,
 * }} props
 */
function FigmaTokenForm({ embedded, configured, tokenInput, saving, onInputChange, onSave, onCancel }) {
  return (
    <div className="figma-token-form-wrap">
      {!embedded && !configured && (
        <div className="figma-token-dialog-head">
          <StatusDot variant="neutral" label="未连接" />
          <Text size="sm" weight="medium">先配置 Figma Personal Access Token</Text>
        </div>
      )}
      <div className="figma-token-form">
        {embedded && <span className="figma-token-field-label">Token</span>}
        <div className="figma-token-input-wrap">
          <TextInput
            size={embedded ? 'lg' : 'sm'}
            width="100%"
            type="password"
            label="Figma Personal Access Token"
            isLabelHidden
            autoComplete="off"
            placeholder="粘贴 figd_ 开头的令牌"
            value={tokenInput}
            onChange={onInputChange}
            onKeyDown={(/** @type {KeyboardEvent} */ event) => {
              if (event.key === 'Enter' && !saving) {
                event.preventDefault();
                onSave();
              }
            }}
            data-testid="figma-token-input"
          />
        </div>
        <Button
          size="sm"
          variant="primary"
          label="保存"
          isLoading={saving}
          data-testid="figma-token-save"
          onClick={onSave}
        />
        {configured && (
          <Button size="sm" variant="ghost" label="取消" onClick={onCancel} />
        )}
      </div>
      <p className="figma-token-hint">
        Figma → Settings → Security → Personal access tokens（仅需 file_content:read）
      </p>
    </div>
  );
}

/**
 * Figma Personal Access Token 配置区（`embedded` 模式无外框直接融入设置组卡片，非 `embedded` 用于导入弹窗）
 * @param {{
 *   compact?: boolean,
 *   embedded?: boolean,
 *   onConfigured?: ((status: any) => void) | null,
 * }} props
 */
export function FigmaTokenCard({ compact = false, embedded = false, onConfigured = null }) {
  const [state, setState] = useState(/** @type {{
    status: any,
    loading: boolean,
    editing: boolean,
    tokenInput: string,
    busy: null | 'saving' | 'clearing',
    error: string,
  }} */ ({
    status: null,
    loading: true,
    editing: false,
    tokenInput: '',
    busy: null,
    error: '',
  }));

  const loadStatus = useCallback(async () => {
    setState(prev => ({ ...prev, loading: true, error: '' }));
    try {
      const result = await getFigmaTokenStatus();
      setState(prev => ({ ...prev, status: result, editing: !result?.configured, loading: false }));
      return result;
    } catch (/** @type {any} */ err) {
      setState(prev => ({ ...prev, error: err?.message || '无法读取 Figma 连接状态', loading: false }));
      return null;
    }
  }, []);

  useEffect(() => {
    let active = true;
    void loadStatus().then(result => {
      if (active && result?.configured) onConfigured?.(result);
    });
    return () => { active = false; };
  }, [loadStatus, onConfigured]);

  const handleSave = useCallback(async () => {
    const trimmed = state.tokenInput.trim();
    if (!trimmed) {
      setState(prev => ({ ...prev, error: '请先输入 Figma Personal Access Token' }));
      return;
    }
    setState(prev => ({ ...prev, busy: 'saving', error: '' }));
    try {
      const result = await saveFigmaToken(trimmed);
      setState(prev => ({ ...prev, status: result, tokenInput: '', editing: false, busy: null }));
      onConfigured?.(result);
    } catch (/** @type {any} */ err) {
      setState(prev => ({ ...prev, error: err?.message || 'Token 验证失败，请检查权限与有效期', busy: null }));
    }
  }, [state.tokenInput, onConfigured]);

  const handleClear = useCallback(async () => {
    setState(prev => ({ ...prev, busy: 'clearing', error: '' }));
    try {
      const result = await clearFigmaToken();
      setState(prev => ({ ...prev, status: result, tokenInput: '', editing: !result?.configured, busy: null }));
      onConfigured?.(result);
    } catch (/** @type {any} */ err) {
      setState(prev => ({ ...prev, error: err?.message || '清除 Figma Token 失败', busy: null }));
    }
  }, [onConfigured]);

  const configured = Boolean(state.status?.configured);
  const showForm = !configured || state.editing;
  const rootClass = embedded
    ? 'figma-token-card figma-token-card--embedded'
    : ['ui-card figma-token-card', compact && 'figma-token-card--compact'].filter(Boolean).join(' ');

  return (
    <div
      className={rootClass}
      data-testid="figma-token-card"
      data-configured={configured ? 'true' : 'false'}
    >
      {state.loading ? (
        <span className="figma-token-hint">正在检查 Figma 连接状态</span>
      ) : (
        <>
          {configured && (
            <FigmaTokenConnectedRow
              status={state.status}
              editing={state.editing}
              clearing={state.busy === 'clearing'}
              onStartEdit={() => setState(prev => ({ ...prev, editing: true, error: '' }))}
              onClear={() => { void handleClear(); }}
            />
          )}
          {showForm && (
            <FigmaTokenForm
              embedded={embedded}
              configured={configured}
              tokenInput={state.tokenInput}
              saving={state.busy === 'saving'}
              onInputChange={(/** @type {string} */ value) => setState(prev => ({ ...prev, tokenInput: value, error: '' }))}
              onSave={() => { void handleSave(); }}
              onCancel={() => setState(prev => ({ ...prev, editing: false, tokenInput: '', error: '' }))}
            />
          )}
        </>
      )}
      {state.error && (
        <p className="figma-dialog-error" role="alert" data-testid="figma-token-error">{state.error}</p>
      )}
    </div>
  );
}
