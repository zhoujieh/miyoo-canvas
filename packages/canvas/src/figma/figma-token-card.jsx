// @ts-check
import React, { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Text, TextInput } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { clearFigmaToken, getFigmaTokenStatus, saveFigmaToken } from './figma-api-client.mjs';
import './figma.css';

/**
 * Figma Personal Access Token 连接与引导卡片（同时适配全局设置与导入弹窗内嵌态）
 * @param {{
 *   compact?: boolean,
 *   onConfigured?: ((status: any) => void) | null,
 * }} props
 */
export function FigmaTokenCard({ compact = false, onConfigured = null }) {
  const [status, setStatus] = useState(/** @type {any} */ (null));
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState('');

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await getFigmaTokenStatus();
      setStatus(result);
      setEditing(!result?.configured);
      return result;
    } catch (/** @type {any} */ err) {
      setError(err?.message || '无法读取 Figma 连接状态');
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void loadStatus().then(result => {
      if (!active) return;
      if (result?.configured) onConfigured?.(result);
    });
    return () => { active = false; };
  }, [loadStatus, onConfigured]);

  const handleSave = useCallback(async () => {
    const trimmed = tokenInput.trim();
    if (!trimmed) {
      setError('请先输入 Figma Personal Access Token');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const result = await saveFigmaToken(trimmed);
      setStatus(result);
      setTokenInput('');
      setEditing(false);
      onConfigured?.(result);
    } catch (/** @type {any} */ err) {
      setError(err?.message || 'Token 验证失败，请检查权限与有效期');
    } finally {
      setSaving(false);
    }
  }, [tokenInput, onConfigured]);

  const handleClear = useCallback(async () => {
    setClearing(true);
    setError('');
    try {
      const result = await clearFigmaToken();
      setStatus(result);
      setTokenInput('');
      setEditing(!result?.configured);
      onConfigured?.(result);
    } catch (/** @type {any} */ err) {
      setError(err?.message || '清除 Figma Token 失败');
    } finally {
      setClearing(false);
    }
  }, [onConfigured]);

  const configured = Boolean(status?.configured);
  const sourceLabel = status?.source === 'env' ? '环境变量' : '本地配置';
  const showForm = !configured || editing;

  return (
    <div
      className={['ui-card figma-token-card', compact && 'figma-token-card--compact'].filter(Boolean).join(' ')}
      data-testid="figma-token-card"
      data-configured={configured ? 'true' : 'false'}
    >
      <div className="figma-token-header">
        <div className="figma-token-identity">
          <span className={configured ? 'figma-token-icon-ok' : 'figma-token-icon-idle'} aria-hidden="true">
            <Glyph name={configured ? 'CircleCheck' : 'KeyRound'} size={16} />
          </span>
          <div className="figma-token-meta">
            <Text size="sm" weight="medium">
              {loading
                ? '正在检查 Figma 连接状态'
                : (configured ? (status?.handle || '已连接 Figma') : '连接 Figma 账号')}
            </Text>
            {configured && status?.maskedHint && (
              <span className="figma-token-masked" data-testid="figma-token-masked">
                {status.maskedHint}
              </span>
            )}
          </div>
        </div>
        {configured && (
          <div className="figma-token-actions">
            <Badge variant="neutral" label={sourceLabel} />
            {!editing && (
              <Button
                size="sm"
                variant="ghost"
                label="更换"
                data-testid="figma-token-replace"
                onClick={() => { setEditing(true); setError(''); }}
              />
            )}
            {status?.source !== 'env' && (
              <Button
                size="sm"
                variant="ghost"
                label="清除"
                isLoading={clearing}
                data-testid="figma-token-clear"
                onClick={() => { void handleClear(); }}
              />
            )}
          </div>
        )}
      </div>

      {!loading && showForm && (
        <>
          <div className="figma-token-form">
            <div className="figma-token-input-wrap">
              <TextInput
                size="sm"
                width="100%"
                type="password"
                label="Figma Personal Access Token"
                isLabelHidden
                autoComplete="off"
                placeholder="粘贴 figd_ 开头的 Personal Access Token"
                value={tokenInput}
                onChange={(/** @type {string} */ value) => { setTokenInput(value); if (error) setError(''); }}
                onKeyDown={(/** @type {KeyboardEvent} */ event) => {
                  if (event.key === 'Enter' && !saving) {
                    event.preventDefault();
                    void handleSave();
                  }
                }}
                data-testid="figma-token-input"
              />
            </div>
            <Button
              size="sm"
              variant="primary"
              label="验证并保存"
              isLoading={saving}
              data-testid="figma-token-save"
              onClick={() => { void handleSave(); }}
            />
            {configured && (
              <Button
                size="sm"
                variant="ghost"
                label="取消"
                onClick={() => { setEditing(false); setTokenInput(''); setError(''); }}
              />
            )}
          </div>
          <p className="figma-token-hint">
            打开 Figma → Settings → Security → Personal access tokens 生成令牌（仅需只读权限 file_content:read）
          </p>
        </>
      )}

      {error && (
        <p className="figma-dialog-error" role="alert" data-testid="figma-token-error">
          {error}
        </p>
      )}
    </div>
  );
}
