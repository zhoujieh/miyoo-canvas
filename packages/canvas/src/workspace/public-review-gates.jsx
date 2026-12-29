// @ts-check
import React, { useState } from 'react';
import {
  Button as RawButton,
  Center,
  Dialog as RawDialog,
  FormLayout,
  HStack,
  Text as RawText,
  TextInput as RawTextInput,
  VStack,
} from '../ui/controls';
import { PanelHeader as RawPanelHeader, PanelShell as RawPanelShell } from '../ui';
import { ReviewAuthorEditor as RawReviewAuthorEditor, ReviewAvatar as RawReviewAvatar } from '../review/review-author-popover';
import { normalizeAuthorName } from '../review/review-author.mjs';

const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const Dialog = /** @type {import('react').ComponentType<any>} */ (RawDialog);
const Text = /** @type {import('react').ComponentType<any>} */ (RawText);
const TextInput = /** @type {import('react').ComponentType<any>} */ (RawTextInput);
const PanelHeader = /** @type {import('react').ComponentType<any>} */ (RawPanelHeader);
const PanelShell = /** @type {import('react').ComponentType<any>} */ (RawPanelShell);
const ReviewAuthorEditor = /** @type {import('react').ComponentType<any>} */ (RawReviewAuthorEditor);
const ReviewAvatar = /** @type {import('react').ComponentType<any>} */ (RawReviewAvatar);

/**
 * 判定是否应在首次进入画布时展示公网评论者昵称入场卡片。
 * @param {{ serverMode?: string, canWriteAnnotation?: boolean, confirmed?: boolean }} params
 */
export function shouldShowReviewerEntry({ serverMode, canWriteAnnotation, confirmed }) {
  return serverMode === 'public-review' && Boolean(canWriteAnnotation) && !confirmed;
}

/**
 * 默认整页刷新回调：口令登录种下 HttpOnly Cookie 后，重新拉取 HTML 壳以获取 miyoo-page-token 与完整 frame-src CSP。
 */
export function defaultReloadPage() {
  if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
    window.location.reload();
  }
}

/**
 * 提交公网口令，仅在返回 `{ ok: true }` 后触发整页刷新回调。
 * @param {{ token: string, onSubmit?: ((token: string) => Promise<any>) | null, onAuthenticated?: (() => void) | null }} params
 */
export async function submitPublicAuthGate({ token, onSubmit, onAuthenticated = defaultReloadPage }) {
  const result = await onSubmit?.(token);
  if (result?.ok) {
    onAuthenticated?.();
  }
  return result;
}

/**
 * 极简公网口令输入页（严格复用 ui/controls 与 miyoo-design PanelShell 原语，零手写野样式）。
 * @param {{
 *   onSubmit?: ((token: string) => Promise<any>) | null,
 *   onAuthenticated?: (() => void) | null,
 *   error?: string,
 *   pending?: boolean,
 *   title?: string,
 *   description?: string,
 * }} props
 */
export function PublicAuthGate({
  onSubmit,
  onAuthenticated = defaultReloadPage,
  error = '',
  pending = false,
  title = '输入访问口令',
  description = '此评审链接受口令保护，验证后即可进入画布。',
}) {
  const [token, setToken] = useState('');
  const [localError, setLocalError] = useState('');
  const displayError = localError || error;
  const trimmed = token.trim();

  /** @param {any} event */
  async function handleSubmit(event) {
    event?.preventDefault?.();
    if (!trimmed) {
      setLocalError('请输入访问口令');
      return;
    }
    if (pending) return;
    setLocalError('');
    await submitPublicAuthGate({ token: trimmed, onSubmit, onAuthenticated });
  }

  return (
    <Center axis="both" minHeight="100dvh" padding={4} data-testid="public-auth-gate">
      <Dialog isOpen isInline width={380} padding={0} role="region" aria-label={title}>
        <PanelShell header={<PanelHeader title={title} onClose={null} />}>
          <form onSubmit={handleSubmit}>
            <VStack gap={2}>
              <Text type="body" color="secondary">{description}</Text>
              <FormLayout>
                <TextInput
                  type="password"
                  size="sm"
                  width="100%"
                  label="访问口令"
                  placeholder="请输入口令"
                  value={token}
                  hasAutoFocus
                  isRequired
                  isDisabled={pending}
                  autoComplete="current-password"
                  status={displayError ? { type: 'error', message: displayError } : undefined}
                  onChange={(/** @type {string} */ value) => {
                    setToken(value);
                    if (localError) setLocalError('');
                  }}
                />
              </FormLayout>
              <HStack gap={1} justify="end">
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  label="进入评审"
                  data-testid="public-auth-submit"
                  isLoading={pending}
                  isDisabled={!trimmed || pending}
                />
              </HStack>
            </VStack>
          </form>
        </PanelShell>
      </Dialog>
    </Center>
  );
}

/**
 * 公网可评论链接首次入场卡片（严格复用 Dialog + PanelShell + ReviewAuthorEditor 原语）。
 * @param {any} props
 */
export function PublicReviewerEntryDialog({
  isOpen,
  profile,
  defaultName,
  onChangeName,
  onSelectPreset,
  onUploadFile,
  onResetAvatar,
  onEnter,
}) {
  const name = normalizeAuthorName(profile?.name, defaultName);
  const avatar = profile?.avatar;

  /** @param {any} event */
  function handleSubmit(event) {
    event?.preventDefault?.();
    onEnter?.();
  }

  return (
    <Dialog
      isOpen={isOpen}
      onOpenChange={() => {}}
      purpose="required"
      width={380}
      padding={0}
      aria-label="欢迎参与评审"
      data-testid="public-reviewer-entry-dialog"
    >
      <PanelShell header={<PanelHeader title="欢迎参与评审" onClose={null} />}>
        <form onSubmit={handleSubmit}>
          <VStack gap={2}>
            <HStack gap={1.5} align="center">
              <ReviewAvatar name={name} avatar={avatar} size={36} />
              <VStack gap={0}>
                <Text size="sm" weight="semibold">{name}</Text>
                <Text type="caption" color="secondary">进入后仍可在评论框左侧随时修改</Text>
              </VStack>
            </HStack>
            <ReviewAuthorEditor
              profile={profile}
              defaultName={defaultName}
              showHeader={false}
              onChangeName={onChangeName}
              onSelectPreset={onSelectPreset}
              onUploadFile={onUploadFile}
              onResetAvatar={onResetAvatar}
            />
            <HStack gap={1} justify="end">
              <Button
                type="submit"
                variant="primary"
                size="sm"
                label="进入画布"
                data-testid="public-reviewer-enter"
              />
            </HStack>
          </VStack>
        </form>
      </PanelShell>
    </Dialog>
  );
}
