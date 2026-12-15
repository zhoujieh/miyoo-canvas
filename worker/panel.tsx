import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  CodeView,
  Heading,
  Image,
  KeyValue,
  Markdown,
  plugin,
  read,
  Row,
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
};

const stateAtom = atom<PanelState | null>(null);
const loadingAtom = atom<boolean>(true);
const busyAtom = atom<boolean>(false);
const notesExpandedAtom = atom<boolean>(false);
const errorAtom = atom<string | null>(null);
const localReceiptAtom = atom<UpdateReceipt | null>(null);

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

export default function MiyooStatusPanel() {
  const loading = read(loadingAtom);
  const state = read(stateAtom);
  const busy = read(busyAtom);
  const notesExpanded = read(notesExpandedAtom);
  const actionError = read(errorAtom);
  const localReceipt = read(localReceiptAtom);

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
    : (state.server.projectName || '未加载');

  const releaseNotes = (remote?.notes || '').trim();
  const hasLongNotes = releaseNotes.length > 260 || releaseNotes.split('\n').length > 6;
  const displayedNotes = !releaseNotes
    ? '暂无更新日志说明。'
    : (hasLongNotes && !notesExpanded ? `${releaseNotes.slice(0, 260).trim()}…` : releaseNotes);

  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Row justify="between" align="center" wrap>
          <Row gap="xs" align="center">
            <Image src="assets/icon-512.png" alt="MiYoo" size="xs" fit="contain" rounded />
            <Heading level={2}>MiYoo ux Canvas</Heading>
          </Row>
          {hasUpdate ? (
            <Badge tone="accent">{`有新版 v${remote.latestVersion}`}</Badge>
          ) : remote?.checking ? (
            <Badge tone="neutral">检查更新中</Badge>
          ) : (
            <Badge tone="success">{`v${state.currentVersion}`}</Badge>
          )}
        </Row>
        <Text size="xs" muted>
          {`当前版本 v${state.currentVersion}${state.isDev ? ' · 开发模式 (isDev)' : ''}`}
        </Text>
      </Stack>

      {hasUpdate && (
        <Callout tone="accent" icon="download" title={`发现新版本 v${remote.latestVersion}`}>
          <Stack gap="sm">
            <Markdown content={displayedNotes} />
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
              {hasLongNotes && (
                <Button
                  variant="ghost"
                  size="sm"
                  icon={notesExpanded ? 'collapse' : 'expand'}
                  onPress={() => set(notesExpandedAtom, !notesExpanded)}
                >
                  {notesExpanded ? '收起日志' : '展开日志'}
                </Button>
              )}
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
        <Callout tone={receipt.status === 'dev_plugin' ? 'warning' : 'danger'} icon="warning" title={receipt.status === 'dev_plugin' ? '开发态插件提示' : '更新未完成'}>
          <Text size="sm">{receipt.message || '请稍后重试。'}</Text>
        </Callout>
      )}

      {actionError && (
        <Callout tone="danger" icon="error" title="操作失败">
          <Text size="sm">{actionError}</Text>
        </Callout>
      )}

      <Card title="本地画布服务">
        <Stack gap="sm">
          <KeyValue
            items={[
              {
                label: '服务状态',
                value: state.server.ok ? '运行中' : '未运行',
                tone: state.server.ok ? 'success' : 'warning',
              },
              {
                label: '服务端口',
                value: String(state.server.port),
                code: true,
              },
              {
                label: '当前项目',
                value: projectLabel,
              },
              {
                label: '远端版本',
                value: remote?.latestVersion ? `v${remote.latestVersion}` : (remote?.error ? '检测失败（已降级）' : '未检测'),
                tone: hasUpdate ? 'accent' : 'neutral',
              },
            ]}
          />
          <Row gap="sm" wrap>
            <Button
              tone="accent"
              size="sm"
              icon="layers"
              disabled={busy}
              onPress={() => void runAction(async () => {
                await plugin.request('miyoo.openOrcaTab');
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
                await plugin.request('miyoo.openSystem');
              })}
            >
              在浏览器打开画布
            </Button>
            <Button
              variant="outline"
              size="sm"
              icon={state.server.ok ? 'refresh' : 'play'}
              disabled={busy}
              onPress={() => void runAction(async () => {
                const next = (await plugin.request(state.server.ok ? 'miyoo.restartServer' : 'miyoo.ensureServer')) as PanelState;
                set(stateAtom, next);
              })}
            >
              {state.server.ok ? '重启服务' : '启动服务'}
            </Button>
            <Button
              variant="ghost"
              size="sm"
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
    </Stack>
  );
}
