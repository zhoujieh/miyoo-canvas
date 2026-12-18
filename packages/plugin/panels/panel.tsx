import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  CodeView,
  Collapsible,
  Heading,
  Image,
  Input,
  Markdown,
  plugin,
  read,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext,
} from 'orca';

type RemoteInfo = {
  checking: boolean;
  checkedAt: number | null;
  latestVersion: string | null;
  latestTag: string | null;
  notes: string;
  releaseUrl: string | null;
  source: string | null;
  hasUpdate: boolean;
  error: string | null;
};

type ApprovalInfo = {
  fingerprint: string | null;
  command: string;
  capabilities?: string[];
};

type UpdateReceipt = {
  ok?: boolean;
  status: 'running' | 'succeeded' | 'approval_required' | 'failed' | 'dev_plugin' | 'in_progress';
  code?: string;
  message?: string;
  pluginKey?: string;
  fromVersion?: string | null;
  targetVersion?: string | null;
  approval?: ApprovalInfo;
};

type CategorizedNotes = {
  features: string[];
  fixes: string[];
  upgradeTips: string[];
};

type ChangelogEntry = CategorizedNotes & {
  version: string;
  date: string | null;
};

type OpenActionResult = {
  ok?: boolean;
  error?: string;
};

type PanelState = {
  currentVersion: string;
  pluginKey: string;
  isDev: boolean;
  server: {
    ok: boolean;
    port: number;
    origin: string;
    version: string | null;
    projectDir: string | null;
    projectName: string | null;
    projects: Array<{ slug?: string; projectDir?: string }>;
  };
  remote: RemoteInfo;
  updating: boolean;
  receipt: UpdateReceipt | null;
  changelog?: {
    current: ChangelogEntry | null;
    history: ChangelogEntry[];
    remote: CategorizedNotes | null;
  };
};

const stateAtom = atom<PanelState | null>(null);
const loadingAtom = atom<boolean>(true);
const busyAtom = atom<boolean>(false);
const errorAtom = atom<string | null>(null);
const localReceiptAtom = atom<UpdateReceipt | null>(null);
const copiedAtom = atom<boolean>(false);

export const CONNECT_AI_PROMPT =
  '请调用 miyoo-canvas 的 miyoo_guide，帮我把当前项目连接到 MiYoo 画板（未初始化则先初始化），并告知当前画板状态。';

let copiedResetTimer: ReturnType<typeof setTimeout> | null = null;

function clearCopiedTimer() {
  if (copiedResetTimer !== null) {
    clearTimeout(copiedResetTimer);
    copiedResetTimer = null;
  }
}

async function refreshState() {
  const next = (await plugin.request('miyoo.getState')) as PanelState;
  set(stateAtom, next);
  if (next && typeof next === 'object') {
    set(localReceiptAtom, null);
  }
  set(errorAtom, null);
  return next;
}

export function setup(ctx: PanelContext) {
  const sub = plugin.on('miyoo.stateChanged', (payload) => {
    if (payload && typeof payload === 'object') {
      const next = payload as PanelState;
      set(stateAtom, next);
      if (next.receipt || !next.updating) {
        set(localReceiptAtom, null);
      }
      set(loadingAtom, false);
    }
  });
  ctx.subscriptions.push(sub);
  ctx.subscriptions.push({ dispose: clearCopiedTimer });

  void refreshState()
    .catch((err) => {
      set(errorAtom, err instanceof Error ? err.message : String(err));
    })
    .finally(() => {
      set(loadingAtom, false);
    });
}

async function runAction(fn: () => Promise<void>) {
  if (read(busyAtom)) return;
  set(busyAtom, true);
  set(errorAtom, null);
  try {
    await fn();
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err));
  } finally {
    set(busyAtom, false);
  }
}

async function handleOpenCanvas(requestName: 'miyoo.openOrcaTab' | 'miyoo.openSystem') {
  const res = (await plugin.request(requestName)) as OpenActionResult | null;
  if (!res || res.ok === false) {
    throw new Error(res?.error || '打开画布失败，请检查本地画布服务状态后重试。');
  }
  await refreshState().catch(() => null);
}

async function copyPromptToClipboard(text: string) {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall back to worker clipboard helper when browser clipboard is unavailable
    }
  }
  const res = (await plugin.request('miyoo.copyText', { text })) as OpenActionResult | null;
  if (!res || res.ok === false) {
    throw new Error(res?.error || '复制失败，请手动复制上方提示词。');
  }
}

async function handleCopyPrompt() {
  set(errorAtom, null);
  try {
    await copyPromptToClipboard(CONNECT_AI_PROMPT);
    set(copiedAtom, true);
    clearCopiedTimer();
    copiedResetTimer = setTimeout(() => {
      copiedResetTimer = null;
      set(copiedAtom, false);
    }, 2000);
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err));
  }
}

function formatBulletMarkdown(items: string[]) {
  return items.map(item => `- ${item}`).join('\n');
}

function CategorizedNotesBlock({ notes, showTips = true }: { notes: CategorizedNotes; showTips?: boolean }) {
  const hasFeatures = notes.features.length > 0;
  const hasFixes = notes.fixes.length > 0;
  const hasTips = showTips && notes.upgradeTips.length > 0;

  if (!hasFeatures && !hasFixes && !hasTips) {
    return <Text size="xs" muted>暂无更新条目说明。</Text>;
  }

  return (
    <Stack gap="sm">
      {hasFeatures && (
        <Stack gap="xs">
          <Text size="xs" weight="semibold" tone="accent">新增功能</Text>
          <Markdown content={formatBulletMarkdown(notes.features)} />
        </Stack>
      )}
      {hasFixes && (
        <Stack gap="xs">
          <Text size="xs" weight="semibold">优化与修复</Text>
          <Markdown content={formatBulletMarkdown(notes.fixes)} />
        </Stack>
      )}
      {hasTips && (
        <Callout tone="neutral" icon="info" title="升级提示">
          <Text size="xs">{notes.upgradeTips.join(' ')}</Text>
        </Callout>
      )}
    </Stack>
  );
}

export default function MiyooStatusPanel() {
  const loading = read(loadingAtom);
  const state = read(stateAtom);
  const busy = read(busyAtom);
  const actionError = read(errorAtom);
  const localReceipt = read(localReceiptAtom);
  const copied = read(copiedAtom);

  if (loading && !state) {
    return (
      <Stack gap="md">
        <Row gap="sm" align="center">
          <Spinner label="加载状态" />
          <Text size="sm" muted>正在读取 MiYoo Canvas 状态…</Text>
        </Row>
      </Stack>
    );
  }

  if (!state) {
    return (
      <Stack gap="md">
        <Callout tone="danger" icon="error" title="无法读取插件状态">
          {actionError || 'Worker 尚未就绪，请稍后重试。'}
        </Callout>
        <Button variant="outline" icon="refresh" onPress={() => void runAction(async () => { await refreshState(); })}>
          重试
        </Button>
      </Stack>
    );
  }

  const remote = state.remote;
  const receipt = localReceipt ?? state.receipt;
  const hasUpdate = Boolean(remote?.hasUpdate && remote?.latestVersion);
  const projectCount = state.server.projects?.length ?? 0;
  const projectLabel = projectCount > 1
    ? `${projectCount} 个项目`
    : (state.server.projectName || '待打开');

  const currentChangelog = state.changelog?.current ?? null;
  const historyChangelog = state.changelog?.history ?? [];
  const remoteCategorized = state.changelog?.remote ?? null;
  const hasRemoteCategorized = Boolean(
    remoteCategorized &&
      (remoteCategorized.features.length > 0 ||
        remoteCategorized.fixes.length > 0 ||
        remoteCategorized.upgradeTips.length > 0),
  );

  return (
    <Stack gap="md">
      <Box padding="sm" radius="md" background="card" border>
        <Row justify="between" align="center" gap="sm" wrap>
          <Row gap="sm" align="center">
            <Image src="assets/icon-512.png" alt="MiYoo" size="xs" fit="contain" rounded />
            <Stack gap="none">
              <Heading level={2}>MiYoo ux Canvas</Heading>
              {state.isDev && (
                <Text size="xs" muted>开发模式 (isDev)</Text>
              )}
            </Stack>
          </Row>
          {hasUpdate ? (
            <Badge tone="accent">{`有新版 v${remote.latestVersion}`}</Badge>
          ) : remote?.checking ? (
            <Badge tone="neutral">检查中</Badge>
          ) : (
            <Badge tone="success">{`v${state.currentVersion} · 已是最新`}</Badge>
          )}
        </Row>
      </Box>

      {hasUpdate && (
        <Callout tone="accent" icon="download" title={`发现新版本 v${remote.latestVersion}`}>
          <Stack gap="sm">
            {hasRemoteCategorized && remoteCategorized ? (
              <CategorizedNotesBlock notes={remoteCategorized} />
            ) : (
              <Markdown content={(remote?.notes || '').trim() || '暂无新版本更新说明。'} />
            )}
            <Row gap="sm" wrap>
              <Button
                tone="accent"
                size="sm"
                icon="download"
                disabled={busy || state.updating || state.isDev}
                onPress={() => void runAction(async () => {
                  try {
                    const res = (await plugin.request('miyoo.runUpdate', {
                      targetVersion: remote.latestVersion,
                    })) as UpdateReceipt;
                    set(localReceiptAtom, res);
                    await refreshState();
                  } catch (err) {
                    let recovered = false;
                    for (let attempt = 0; attempt < 3; attempt++) {
                      await new Promise(resolve => setTimeout(resolve, 1500));
                      try {
                        const next = await refreshState();
                        if (
                          next?.receipt?.status === 'succeeded' ||
                          next?.receipt?.status === 'running' ||
                          next?.updating ||
                          next?.receipt
                        ) {
                          recovered = true;
                          break;
                        }
                      } catch {
                        // Worker may still be restarting
                      }
                    }
                    if (!recovered) {
                      throw err;
                    }
                  }
                })}
              >
                {`更新到 v${remote.latestVersion}`}
              </Button>
            </Row>
            {state.isDev && (
              <Text size="xs" tone="warning">
                当前为开发态插件（isDev），请在源码工作区拉取并构建，不执行一键自更新。
              </Text>
            )}
          </Stack>
        </Callout>
      )}

      {(state.updating || receipt?.status === 'running') && (
        <Callout tone="neutral" icon="refresh" title="正在更新插件">
          <Row gap="sm" align="center">
            <Spinner label="更新中" />
            <Text size="sm">正在执行更新，如触发 Worker 重启将自动同步结果…</Text>
          </Row>
        </Callout>
      )}

      {receipt?.status === 'approval_required' && (
        <Callout tone="warning" icon="warning" title="需要批准新权限">
          <Stack gap="sm">
            <Text size="sm">{receipt.message || '此次更新需要批准新的权限或清单变更。'}</Text>
            <Text size="xs" muted>
              请在「设置 → 插件」中批准更新，或在终端运行以下命令：
            </Text>
            <CodeView
              code={receipt.approval?.command || `orca plugin update ${state.pluginKey} --approve <fingerprint>`}
              language="bash"
              label="批准命令"
              wrap
            />
          </Stack>
        </Callout>
      )}

      {receipt?.status === 'succeeded' && (
        <Callout tone="success" icon="check" title="更新已完成">
          <Text size="sm">{receipt.message || '插件已更新到最新版本。'}</Text>
        </Callout>
      )}

      {(receipt?.status === 'failed' || receipt?.status === 'dev_plugin') && (
        <Callout
          tone={receipt.status === 'dev_plugin' ? 'warning' : 'danger'}
          icon="warning"
          title={receipt.status === 'dev_plugin' ? '开发态插件提示' : '更新未完成'}
        >
          <Text size="sm">{receipt.message || '请稍后重试。'}</Text>
        </Callout>
      )}

      {actionError && (
        <Callout tone="danger" icon="error" title="操作失败">
          <Text size="sm">{actionError}</Text>
        </Callout>
      )}

      <Card title="画布快捷入口">
        <Stack gap="sm">
          <Row gap="sm" wrap>
            <Button
              tone="accent"
              size="sm"
              icon="layers"
              disabled={busy}
              onPress={() => void runAction(async () => {
                await handleOpenCanvas('miyoo.openOrcaTab');
              })}
            >
              在 Orca 打开画布
            </Button>
            <Button
              variant="outline"
              size="sm"
              icon="open-external"
              disabled={busy}
              onPress={() => void runAction(async () => {
                await handleOpenCanvas('miyoo.openSystem');
              })}
            >
              在浏览器打开画布
            </Button>
          </Row>
          <Separator />
          <Row justify="between" align="center" gap="sm" wrap>
            <Row gap="xs" align="center">
              <Badge tone={state.server.ok ? 'success' : 'neutral'}>
                {state.server.ok ? '运行中' : '按需启动'}
              </Badge>
              <Text size="xs" muted truncate>{`当前项目：${projectLabel}`}</Text>
            </Row>
            <Button
              variant="ghost"
              size="xs"
              icon="refresh"
              disabled={busy || remote?.checking}
              onPress={() => void runAction(async () => {
                const next = (await plugin.request('miyoo.checkUpdate')) as PanelState;
                set(stateAtom, next);
              })}
            >
              {remote?.checking ? '检查中…' : '检查更新'}
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card title="连接 AI 到画板">
        <Stack gap="xs">
          <Text size="xs" muted>复制下方提示词，新开会话发给 AI：</Text>
          <Box direction="row" gap="xs" align="center">
            <Box grow minWidth={0}>
              <Input
                label="连接 AI 提示词"
                labelHidden
                value={CONNECT_AI_PROMPT}
              />
            </Box>
            <Box shrink={false}>
              <Button
                variant={copied ? 'solid' : 'outline'}
                tone={copied ? 'success' : 'neutral'}
                size="sm"
                icon={copied ? 'check' : 'copy'}
                onPress={() => void handleCopyPrompt()}
              >
                {copied ? '已复制' : '复制'}
              </Button>
            </Box>
          </Box>
        </Stack>
      </Card>

      <Card
        title="版本更新日志"
        description={
          currentChangelog
            ? `v${currentChangelog.version}${currentChangelog.date ? ` · ${currentChangelog.date}` : ''}`
            : `v${state.currentVersion}`
        }
      >
        <Stack gap="sm">
          {currentChangelog ? (
            <CategorizedNotesBlock notes={currentChangelog} />
          ) : (
            <Text size="xs" muted>暂无当前版本的更新日志。</Text>
          )}
          {historyChangelog.length > 0 && (
            <>
              <Separator />
              <Collapsible title="历史版本更新日志" defaultOpen={false}>
                <Stack gap="md">
                  {historyChangelog.map((entry) => (
                    <Box key={entry.version} padding="sm" radius="sm" background="muted">
                      <Stack gap="xs">
                        <Row justify="between" align="center" gap="sm">
                          <Text size="xs" weight="semibold">{`v${entry.version}`}</Text>
                          {entry.date && <Text size="xs" muted>{entry.date}</Text>}
                        </Row>
                        <CategorizedNotesBlock notes={entry} showTips={false} />
                      </Stack>
                    </Box>
                  ))}
                </Stack>
              </Collapsible>
            </>
          )}
        </Stack>
      </Card>
    </Stack>
  );
}
