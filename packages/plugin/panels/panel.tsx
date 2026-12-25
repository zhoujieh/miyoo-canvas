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

type SurfaceReportItem = {
  relevant: boolean;
  status: 'ready' | 'auto_fixable' | 'needs_consent' | 'manual_required' | 'unsupported_os';
  badge: string;
  summary: string;
};

type ManualGuideItem = {
  id: string;
  surface: string;
  title: string;
  why: string;
  steps: string[];
  resumeHint?: string;
};

type EnvironmentReport = {
  ok: boolean;
  checkedAt: number;
  projectName: string | null;
  surfaces: Record<'web' | 'miniapp' | 'ios' | 'android' | 'harmony', SurfaceReportItem>;
  manualGuides: ManualGuideItem[];
  redLines?: string[];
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
const copiedPromptAtom = atom<'connect' | 'install' | 'prepare' | null>(null);
const envReportAtom = atom<EnvironmentReport | null>(null);
const envCheckingAtom = atom<boolean>(false);

export const CONNECT_AI_PROMPT =
  '请调用 miyoo-canvas 的 miyoo_guide，帮我把当前项目连接到 MiYoo 画板（未初始化则先初始化），并告知当前画板状态。';

export const INSTALL_PLUGIN_PROMPT =
  '请帮我安装 MiYoo Canvas 插件：1) 先检查 Orca 版本（需 ≥ 1.4.276）与 Node 版本（需 ≥ 22.13）；2) 执行 `orca plugin install zhoujieh/miyoo-canvas`；3) 若返回 `approval_required` 授权确认提示，必须先用大白话向我解释所需权限并征得我同意，得到同意后再带 `--approve` 重跑，绝不要静默通过授权；4) 执行 `orca plugin list` 核对安装状态；5) 安装成功后提醒我新开 Agent 会话以加载 MiYoo 工具，并告诉我下一句可直接发：「用 MiYoo 画布看看我的项目」。若失败请按以下常见原因自查并告知我：Node 版本低于 22.13、端口 47631 被占用、或尚未完成授权确认。';

export const PREPARE_SURFACES_PROMPT =
  '请帮我整备本机多端画布环境（严格遵守三档安全红线，绝不静默修改我的业务代码）：1) 先调用 miyoo_doctor({ action: "diagnose" }) 体检 Web/小程序/iOS/Android/鸿蒙工具链；2) 零风险事项（自动寻路、拉起已安装模拟器、采集完立刻单端关闭释放内存）直接替我完成；3) 若需要补装本机工具，先用大白话说明内容与体积并征得我同意，再带 confirm: true 和匹配 planHash 执行；若为运行模拟器需要微调业务项目文件，必须先用 miyoo_ask_user 列清改哪几个文件、改几行、是否影响正式逻辑与还原方式，我不同意就退回我手动打开页面、你只无侵入抓图；4) 若缺少系统权限、手机 USB 信任弹窗、VPN 或私有凭证，请按 manualGuides 用大白话告诉我点哪几步，绝不伪造登录态或绕过鉴权。';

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

async function handleCopyPrompt(target: 'connect' | 'install' | 'prepare', text: string) {
  set(errorAtom, null);
  try {
    await copyPromptToClipboard(text);
    set(copiedPromptAtom, target);
    clearCopiedTimer();
    copiedResetTimer = setTimeout(() => {
      copiedResetTimer = null;
      set(copiedPromptAtom, null);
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

function surfaceTone(status: SurfaceReportItem['status']): 'success' | 'accent' | 'warning' | 'neutral' {
  if (status === 'ready') return 'success';
  if (status === 'auto_fixable') return 'accent';
  if (status === 'needs_consent' || status === 'manual_required') return 'warning';
  return 'neutral';
}

const SURFACE_LABELS: ReadonlyArray<readonly ['web' | 'miniapp' | 'ios' | 'android' | 'harmony', string]> = [
  ['web', 'Web'],
  ['miniapp', '小程序'],
  ['ios', 'iOS'],
  ['android', 'Android'],
  ['harmony', '鸿蒙'],
];

async function handleCheckEnvironment() {
  if (read(envCheckingAtom)) return;
  set(envCheckingAtom, true);
  set(errorAtom, null);
  try {
    const res = (await plugin.request('miyoo.checkEnvironment')) as EnvironmentReport | null;
    if (!res || !res.surfaces) {
      throw new Error('环境体检未返回有效结果，请稍后重试。');
    }
    set(envReportAtom, res);
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err));
  } finally {
    set(envCheckingAtom, false);
  }
}

export default function MiyooStatusPanel() {
  const loading = read(loadingAtom);
  const state = read(stateAtom);
  const busy = read(busyAtom);
  const actionError = read(errorAtom);
  const localReceipt = read(localReceiptAtom);
  const copiedPrompt = read(copiedPromptAtom);
  const envReport = read(envReportAtom);
  const envChecking = read(envCheckingAtom);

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
              <Heading level={2}>MiYoo Canvas</Heading>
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
        <Stack gap="sm">
          <Stack gap="xs">
            <Text size="xs" weight="semibold">安装插件</Text>
            <Text size="xs" muted>分享给同事或新环境，发给任意 Orca Agent 安装：</Text>
            <Box direction="row" gap="xs" align="center">
              <Box grow minWidth={0}>
                <Input
                  label="安装插件提示词"
                  labelHidden
                  value={INSTALL_PLUGIN_PROMPT}
                />
              </Box>
              <Box shrink={false}>
                <Button
                  variant={copiedPrompt === 'install' ? 'solid' : 'outline'}
                  tone={copiedPrompt === 'install' ? 'success' : 'neutral'}
                  size="sm"
                  icon={copiedPrompt === 'install' ? 'check' : 'copy'}
                  onPress={() => void handleCopyPrompt('install', INSTALL_PLUGIN_PROMPT)}
                >
                  {copiedPrompt === 'install' ? '已复制' : '复制'}
                </Button>
              </Box>
            </Box>
          </Stack>
          <Separator />
          <Stack gap="xs">
            <Text size="xs" weight="semibold">连接画布</Text>
            <Text size="xs" muted>已安装后，新开会话发给 AI 连接当前项目：</Text>
            <Box direction="row" gap="xs" align="center">
              <Box grow minWidth={0}>
                <Input
                  label="连接画布提示词"
                  labelHidden
                  value={CONNECT_AI_PROMPT}
                />
              </Box>
              <Box shrink={false}>
                <Button
                  variant={copiedPrompt === 'connect' ? 'solid' : 'outline'}
                  tone={copiedPrompt === 'connect' ? 'success' : 'neutral'}
                  size="sm"
                  icon={copiedPrompt === 'connect' ? 'check' : 'copy'}
                  onPress={() => void handleCopyPrompt('connect', CONNECT_AI_PROMPT)}
                >
                  {copiedPrompt === 'connect' ? '已复制' : '复制'}
                </Button>
              </Box>
            </Box>
          </Stack>
        </Stack>
      </Card>

      <Card title="多端环境与安全整备">
        <Stack gap="sm">
          <Callout tone="neutral" icon="info" title="业务零侵入红线">
            <Text size="xs">
              自动寻路与启停模拟器不碰业务代码；装工具或微调工程前必先征得同意。
            </Text>
          </Callout>
          <Row justify="between" align="center" gap="sm" wrap>
            <Button
              variant="outline"
              size="sm"
              icon="refresh"
              disabled={busy || envChecking}
              onPress={() => void handleCheckEnvironment()}
            >
              {envChecking ? '正在体检…' : '体检本机多端环境'}
            </Button>
            {envReport?.projectName && (
              <Text size="xs" muted truncate>{`范围：${envReport.projectName}`}</Text>
            )}
          </Row>
          {envReport && (
            <Stack gap="xs">
              {SURFACE_LABELS.map(([key, name]) => {
                const item = envReport.surfaces[key];
                if (!item) return null;
                return (
                  <Box key={key} padding="xs" radius="sm" background="muted">
                    <Stack gap="none">
                      <Row justify="between" align="center" gap="xs">
                        <Text size="xs" weight="semibold">{name}</Text>
                        <Badge tone={surfaceTone(item.status)}>{item.badge}</Badge>
                      </Row>
                      <Text size="xs" muted>{item.summary}</Text>
                    </Stack>
                  </Box>
                );
              })}
              {envReport.manualGuides.length > 0 && (
                <Collapsible title={`需人工协助项（${envReport.manualGuides.length}）`} defaultOpen={false}>
                  <Stack gap="xs">
                    {envReport.manualGuides.map((guide) => (
                      <Box key={guide.id} padding="xs" radius="sm" background="card" border>
                        <Stack gap="xs">
                          <Text size="xs" weight="semibold">{guide.title}</Text>
                          <Text size="xs" muted>{guide.why}</Text>
                          <Markdown content={formatBulletMarkdown(guide.steps)} />
                        </Stack>
                      </Box>
                    ))}
                  </Stack>
                </Collapsible>
              )}
            </Stack>
          )}
          <Separator />
          <Stack gap="xs">
            <Text size="xs" weight="semibold">多端整备提示词</Text>
            <Text size="xs" muted>发给 AI 自动体检整备多端，遇权限或改工程会先问你：</Text>
            <Box direction="row" gap="xs" align="center">
              <Box grow minWidth={0}>
                <Input
                  label="多端整备提示词"
                  labelHidden
                  value={PREPARE_SURFACES_PROMPT}
                />
              </Box>
              <Box shrink={false}>
                <Button
                  variant={copiedPrompt === 'prepare' ? 'solid' : 'outline'}
                  tone={copiedPrompt === 'prepare' ? 'success' : 'neutral'}
                  size="sm"
                  icon={copiedPrompt === 'prepare' ? 'check' : 'copy'}
                  onPress={() => void handleCopyPrompt('prepare', PREPARE_SURFACES_PROMPT)}
                >
                  {copiedPrompt === 'prepare' ? '已复制' : '复制'}
                </Button>
              </Box>
            </Box>
          </Stack>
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
