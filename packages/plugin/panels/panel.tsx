import {
  atom, Badge, Box, Button, Callout, CodeView, Collapsible, Grid, Heading, IconButton,
  Image, KeyValue, List, ListItem, Markdown, plugin, read, Row, set, Spinner, Stack, Tab,
  Tabs, Text, type PanelContext,
} from 'orca';

type RemoteInfo = {
  checking: boolean; checkedAt: number | null; latestVersion: string | null; latestTag: string | null;
  notes: string; releaseUrl: string | null; source: string | null; hasUpdate: boolean; error: string | null;
};
type ApprovalInfo = { fingerprint: string | null; command: string; capabilities?: string[] };
type UpdateReceipt = {
  ok?: boolean; status: 'running' | 'succeeded' | 'approval_required' | 'failed' | 'dev_plugin' | 'in_progress';
  code?: string; message?: string; pluginKey?: string; fromVersion?: string | null;
  targetVersion?: string | null; approval?: ApprovalInfo;
};
type CategorizedNotes = { features: string[]; fixes: string[]; upgradeTips: string[] };
type ChangelogEntry = CategorizedNotes & { version: string; date: string | null };
type OpenActionResult = { ok?: boolean; error?: string; state?: PanelState };
type SurfaceReportItem = {
  relevant: boolean; status: 'ready' | 'auto_fixable' | 'needs_consent' | 'manual_required' | 'unsupported_os';
  badge: string; summary: string;
};
type ManualGuideItem = { id: string; surface: string; title: string; why: string; steps: string[]; resumeHint?: string };
type EnvironmentReport = {
  ok: boolean; checkedAt: number; projectName: string | null;
  surfaces: Record<'web' | 'miniapp' | 'ios' | 'android' | 'harmony', SurfaceReportItem>;
  manualGuides: ManualGuideItem[]; redLines?: string[];
};
type ServerServiceItem = {
  id: string; name?: string; label?: string; proxy?: boolean;
  status?: 'proxied' | 'direct' | string; origin?: string | null; proxyOrigin?: string | null;
};
type ServerDiagnosticItem = { level: string; code: string; path: string; message: string };
type ServerDiagnostics = { count: number; summary: string | null; items: ServerDiagnosticItem[] };
type ServerProjectItem = {
  slug?: string; title?: string; projectDir?: string; boardCount?: number | null;
  loaded?: boolean; url?: string;
};
type PanelState = {
  currentVersion: string; pluginKey: string; isDev: boolean;
  server: {
    ok: boolean; port: number; origin: string; version: string | null;
    pid?: number | null; slug?: string | null; projectDir: string | null; projectName: string | null;
    boardCount?: number | null; pendingChangesCount?: number | null;
    services?: ServerServiceItem[]; diagnostics?: ServerDiagnostics; projects: ServerProjectItem[];
  };
  remote: RemoteInfo; updating: boolean; receipt: UpdateReceipt | null;
  changelog?: { current: ChangelogEntry | null; history: ChangelogEntry[]; remote: CategorizedNotes | null };
};
type CopyTarget = 'connect' | 'install' | 'prepare' | 'url';
type TabKey = 'projects' | 'env' | 'version';

const stateAtom = atom<PanelState | null>(null);
const loadingAtom = atom<boolean>(true);
const busyAtom = atom<boolean>(false);
const errorAtom = atom<string | null>(null);
const localReceiptAtom = atom<UpdateReceipt | null>(null);
const copiedPromptAtom = atom<CopyTarget | null>(null);
const envReportAtom = atom<EnvironmentReport | null>(null);
const envCheckingAtom = atom<boolean>(false);
const activeTabAtom = atom<TabKey>('projects');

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
  if (next && typeof next === 'object') set(localReceiptAtom, null);
  set(errorAtom, null);
  return next;
}

export function setup(ctx: PanelContext) {
  const sub = plugin.on('miyoo.stateChanged', (payload) => {
    if (payload && typeof payload === 'object') {
      const next = payload as PanelState;
      set(stateAtom, next);
      if (next.receipt || !next.updating) set(localReceiptAtom, null);
      set(loadingAtom, false);
    }
  });
  ctx.subscriptions.push(sub, { dispose: clearCopiedTimer });
  void refreshState()
    .catch((err) => set(errorAtom, err instanceof Error ? err.message : String(err)))
    .finally(() => set(loadingAtom, false));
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
  if (!res || res.ok === false) throw new Error(res?.error || '打开画布失败，请检查本地画布服务状态后重试');
  await refreshState().catch(() => null);
}

async function handleOpenProject(project: ServerProjectItem, target: 'orca' | 'system' = 'orca') {
  const res = (await plugin.request('miyoo.openProject', {
    slug: project.slug,
    projectDir: project.projectDir,
    target,
  })) as OpenActionResult | null;
  if (!res || res.ok === false) throw new Error(res?.error || '切换项目画布失败，请稍后重试');
  await refreshState().catch(() => null);
}

async function handleRestartServer() {
  const res = (await plugin.request('miyoo.restartServer')) as OpenActionResult | null;
  if (res?.state && typeof res.state === 'object') set(stateAtom, res.state);
  if (!res || res.ok === false) throw new Error(res?.error || '重启本地画布服务失败，请稍后重试');
  set(errorAtom, null);
}

async function copyPromptToClipboard(text: string) {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall back to worker clipboard helper
    }
  }
  const res = (await plugin.request('miyoo.copyText', { text })) as OpenActionResult | null;
  if (!res || res.ok === false) throw new Error(res?.error || '复制失败，请手动复制上方内容');
}

async function handleCopyPrompt(target: CopyTarget, text: string) {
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

const formatBulletMarkdown = (items: string[]) => items.map(item => `- ${item}`).join('\n');

function CategorizedNotesBlock({ notes, showTips = true }: { notes: CategorizedNotes; showTips?: boolean }) {
  const hasFeatures = notes.features.length > 0;
  const hasFixes = notes.fixes.length > 0;
  const hasTips = showTips && notes.upgradeTips.length > 0;
  if (!hasFeatures && !hasFixes && !hasTips) return <Text size="xs" muted>暂无更新条目说明</Text>;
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
      {hasTips && <Text size="xs" tone="warning">{`提示：${notes.upgradeTips.join(' ')}`}</Text>}
    </Stack>
  );
}

function CopyPromptRow({ label, target, prompt, copiedPrompt }: {
  label: string; target: CopyTarget; prompt: string; copiedPrompt: CopyTarget | null;
}) {
  const copied = copiedPrompt === target;
  return (
    <Row justify="between" align="center" gap="xs">
      <Text size="xs">{label}</Text>
      <Button
        variant="ghost" tone={copied ? 'success' : 'neutral'} size="xs"
        icon={copied ? 'check' : 'copy'} onPress={() => void handleCopyPrompt(target, prompt)}
      >
        {copied ? '已复制' : '复制'}
      </Button>
    </Row>
  );
}

function surfaceTone(status: SurfaceReportItem['status']): 'success' | 'accent' | 'warning' | 'neutral' {
  if (status === 'ready') return 'success';
  if (status === 'auto_fixable') return 'accent';
  if (status === 'needs_consent' || status === 'manual_required') return 'warning';
  return 'neutral';
}

const SURFACE_LABELS: ReadonlyArray<readonly ['web' | 'miniapp' | 'ios' | 'android' | 'harmony', string]> = [
  ['web', 'Web'], ['miniapp', '小程序'], ['ios', 'iOS'], ['android', 'Android'], ['harmony', '鸿蒙'],
];

function countReadySurfaces(report: EnvironmentReport | null): string {
  if (!report?.surfaces) return '待体检';
  let ready = 0;
  for (const [key] of SURFACE_LABELS) {
    if (report.surfaces[key]?.status === 'ready') ready += 1;
  }
  return `${ready}/${SURFACE_LABELS.length}`;
}

async function handleCheckEnvironment() {
  if (read(envCheckingAtom)) return;
  set(envCheckingAtom, true);
  set(errorAtom, null);
  try {
    const res = (await plugin.request('miyoo.checkEnvironment')) as EnvironmentReport | null;
    if (!res || !res.surfaces) throw new Error('环境体检未返回有效结果，请稍后重试');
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
  const activeTab = read(activeTabAtom);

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
      <Stack gap="sm">
        <Callout tone="warning" title="无法读取插件状态" icon="warning">
          <Stack gap="xs">
            <Text size="xs">{actionError || '请稍后重试或重新加载侧边栏'}</Text>
            <Button variant="ghost" size="xs" icon="refresh" onPress={() => void runAction(async () => { await refreshState(); })}>
              重试
            </Button>
          </Stack>
        </Callout>
      </Stack>
    );
  }

  const server = state.server;
  const remote = state.remote;
  const receipt = localReceipt ?? state.receipt;
  const hasUpdate = Boolean(remote?.hasUpdate && remote?.latestVersion);
  const isUpdating = Boolean(state.updating || receipt?.status === 'running');
  const projects = Array.isArray(server.projects) ? server.projects : [];
  const activeSlug = server.slug || projects[0]?.slug || null;
  const activeProjectUrl = activeSlug
    ? `${server.origin.replace(/\/+$/, '')}/${activeSlug}/`
    : `${server.origin.replace(/\/+$/, '')}/`;
  const activeProjectTitle = server.projectName || projects[0]?.title || null;
  const statusSubtitle = server.ok
    ? `运行中 · ${activeProjectTitle || '本地服务正常'}`
    : '按需启动 · 点击打开自动拉起';

  const services = Array.isArray(server.services) ? server.services : [];
  const diagnostics = server.diagnostics ?? { count: 0, summary: null, items: [] };
  const boardMetric = typeof server.boardCount === 'number' ? String(server.boardCount) : '-';
  const changesMetric = typeof server.pendingChangesCount === 'number' ? String(server.pendingChangesCount) : '-';
  const surfacesMetric = countReadySurfaces(envReport);
  const currentChangelog = state.changelog?.current ?? null;
  const historyChangelog = state.changelog?.history ?? [];
  const remoteNotes = state.changelog?.remote ?? null;

  const handleRunUpdate = () => void runAction(async () => {
    try {
      const res = (await plugin.request('miyoo.runUpdate', { targetVersion: remote.latestVersion })) as UpdateReceipt;
      set(localReceiptAtom, res);
      await refreshState();
    } catch (err) {
      let recovered = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 1500));
        try {
          const next = await refreshState();
          if (next?.receipt?.status === 'succeeded' || next?.receipt?.status === 'running' || next?.updating || next?.receipt) {
            recovered = true;
            break;
          }
        } catch {
          // Worker may still be restarting
        }
      }
      if (!recovered) throw err;
    }
  });

  const handleCheckUpdate = () => void runAction(async () => {
    set(stateAtom, (await plugin.request('miyoo.checkUpdate')) as PanelState);
  });

  const runtimeKvItems = [
    { label: '监听地址', value: server.origin || `http://miyoo.localhost:${server.port}`, code: true },
    { label: '运行版本', value: server.version ? `v${server.version}${server.pid ? ` · PID ${server.pid}` : ''}` : '未启动' },
    { label: '挂载项目', value: `${projects.length} 个` },
    {
      label: '诊断告警',
      value: diagnostics.count > 0 ? `${diagnostics.count} 条${diagnostics.summary ? ` · ${diagnostics.summary}` : ''}` : '正常',
      tone: diagnostics.count > 0 ? ('warning' as const) : ('success' as const),
    },
  ];

  return (
    <Stack gap="sm">
      <Box padding="sm" radius="md" background="card">
        <Stack gap="sm">
          <Row justify="between" align="start" gap="xs">
            <Row gap="xs" align="center">
              <Image src="assets/icon-512.png" alt="MiYoo" size="xs" fit="contain" rounded />
              <Stack gap="none">
                <Row gap="xs" align="center">
                  <Heading level={2}>MiYoo Canvas</Heading>
                  <Badge tone="neutral">{`v${state.currentVersion}`}</Badge>
                </Row>
                <Text size="xs" muted truncate>{statusSubtitle}</Text>
              </Stack>
            </Row>
            <Row gap="xs" align="center">
              <IconButton
                icon="refresh" label="刷新状态" tooltip="刷新本地画布状态" variant="ghost" size="xs"
                disabled={busy} onPress={() => void runAction(async () => { await refreshState(); })}
              />
              <IconButton
                icon="zap" label="平滑重启服务" tooltip="平滑重启 47631 本地画布服务" variant="ghost" size="xs"
                disabled={busy} onPress={() => void runAction(handleRestartServer)}
              />
            </Row>
          </Row>

          {hasUpdate && !isUpdating && (
            <Callout tone="warning" title={`发现新版本 v${remote.latestVersion}`} icon="download">
              <Row justify="between" align="center" gap="xs" wrap>
                <Text size="xs" muted>{state.isDev ? '开发态插件请在源码工作区更新' : '升级后自动重载侧边栏'}</Text>
                {!state.isDev && (
                  <Button tone="accent" size="xs" icon="download" disabled={busy || state.updating} onPress={handleRunUpdate}>
                    立即升级
                  </Button>
                )}
              </Row>
            </Callout>
          )}

          {isUpdating && (
            <Callout tone="accent" title="正在升级插件" icon="download">
              <Row gap="xs" align="center">
                <Spinner label="升级中" />
                <Text size="xs">完成后自动同步状态</Text>
              </Row>
            </Callout>
          )}

          {receipt?.status === 'approval_required' && (
            <Callout tone="warning" title="需要授权确认" icon="warning">
              <Stack gap="xs">
                <Text size="xs">{receipt.message || '新版本需要批准权限后才能完成升级'}</Text>
                <CodeView
                  code={receipt.approval?.command || `orca plugin update ${state.pluginKey} --approve <fingerprint>`}
                  language="bash" label="批准命令" wrap
                />
              </Stack>
            </Callout>
          )}

          {receipt?.status === 'succeeded' && (
            <Callout tone="success" title="升级完成" icon="check">
              <Text size="xs">{receipt.message || '插件已更新到最新版本'}</Text>
            </Callout>
          )}

          {(receipt?.status === 'failed' || receipt?.status === 'dev_plugin') && (
            <Callout tone="warning" title={receipt.status === 'dev_plugin' ? '开发态插件' : '升级未完成'} icon="warning">
              <Stack gap="xs">
                <Text size="xs">
                  {receipt.message || (receipt.status === 'dev_plugin' ? '开发态插件请在源码工作区构建更新' : '请稍后重试')}
                </Text>
                {receipt.status === 'failed' && !state.isDev && hasUpdate && (
                  <Button variant="ghost" size="xs" icon="refresh" disabled={busy} onPress={handleRunUpdate}>重试升级</Button>
                )}
              </Stack>
            </Callout>
          )}

          {actionError && (
            <Callout tone="danger" title="操作未完成" icon="error">
              <Row justify="between" align="center" gap="xs" wrap>
                <Text size="xs">{actionError}</Text>
                <Button variant="ghost" size="xs" icon="refresh" disabled={busy} onPress={() => void runAction(async () => { await refreshState(); })}>
                  重试
                </Button>
              </Row>
            </Callout>
          )}

          <Row gap="xs" align="center" wrap>
            <Button
              tone="accent" size="sm" icon="layers" disabled={busy}
              onPress={() => void runAction(async () => { await handleOpenCanvas('miyoo.openOrcaTab'); })}
            >
              在 Orca 中打开画布
            </Button>
            <Button
              variant="outline" size="sm" icon="open-external" disabled={busy} tooltip="在系统浏览器中打开画布"
              onPress={() => void runAction(async () => { await handleOpenCanvas('miyoo.openSystem'); })}
            >
              浏览器
            </Button>
          </Row>

          {server.ok && (
            <Grid columns={3} gap="xs">
              <Box padding="xs" radius="md" background="muted" align="center" gap="none">
                <Text size="md" weight="semibold">{boardMetric}</Text>
                <Text size="xs" muted>当前画板</Text>
              </Box>
              <Box padding="xs" radius="md" background="muted" align="center" gap="none">
                <Text size="md" weight="semibold" tone={(server.pendingChangesCount ?? 0) > 0 ? 'accent' : 'neutral'}>
                  {changesMetric}
                </Text>
                <Text size="xs" muted>待处理修改</Text>
              </Box>
              <Box padding="xs" radius="md" background="muted" align="center" gap="none">
                {envReport ? (
                  <Text size="md" weight="semibold">{surfacesMetric}</Text>
                ) : (
                  <Button variant="ghost" size="xs" tone="accent" onPress={() => set(activeTabAtom, 'env')}>待体检</Button>
                )}
                <Text size="xs" muted>多端就绪</Text>
              </Box>
            </Grid>
          )}
        </Stack>
      </Box>

      <Tabs
        label="插件视图切换"
        value={activeTab}
        onChange={(next) => { if (next === 'projects' || next === 'env' || next === 'version') set(activeTabAtom, next); }}
      >
        <Tab value="projects" label="项目" icon="folder">
          <Stack gap="sm">
            {server.ok ? (
              <Box padding="sm" radius="md" background="card">
                <Stack gap="xs">
                  <Row justify="between" align="center" gap="xs">
                    <Stack gap="none">
                      <Text size="sm" weight="semibold" truncate>{activeProjectTitle || '当前画布项目'}</Text>
                      <Text size="xs" muted truncate>{activeSlug ? `/${activeSlug}/` : server.origin}</Text>
                    </Stack>
                    <Badge tone="success">已连接</Badge>
                  </Row>
                  {services.length > 0 && (
                    <Stack gap="xs">
                      <Text size="xs" weight="semibold" muted>挂载服务</Text>
                      {services.map((svc) => (
                        <Row key={svc.id} justify="between" align="center" gap="xs">
                          <Text size="xs" truncate>{svc.label || svc.name || svc.id}</Text>
                          <Badge tone={svc.proxy !== false ? 'success' : 'neutral'}>
                            {svc.proxy !== false ? '代理中' : '直连'}
                          </Badge>
                        </Row>
                      ))}
                    </Stack>
                  )}
                  <Row gap="xs" align="center" wrap>
                    <Button
                      variant="ghost" tone={copiedPrompt === 'url' ? 'success' : 'neutral'} size="xs"
                      icon={copiedPrompt === 'url' ? 'check' : 'link'} onPress={() => void handleCopyPrompt('url', activeProjectUrl)}
                    >
                      {copiedPrompt === 'url' ? '已复制地址' : '复制地址'}
                    </Button>
                    <Button
                      variant="ghost" tone={copiedPrompt === 'connect' ? 'success' : 'neutral'} size="xs"
                      icon={copiedPrompt === 'connect' ? 'check' : 'copy'} onPress={() => void handleCopyPrompt('connect', CONNECT_AI_PROMPT)}
                    >
                      {copiedPrompt === 'connect' ? '已复制指令' : '复制连接词'}
                    </Button>
                  </Row>
                </Stack>
              </Box>
            ) : (
              <Box padding="sm" radius="md" background="card">
                <Stack gap="xs">
                  <Text size="sm" weight="semibold">本地画布按需待机</Text>
                  <Text size="xs" muted>点击上方「在 Orca 中打开画布」会自动拉起服务，也可复制下方指令交给 Agent 接入</Text>
                  <Row gap="xs" align="center" wrap>
                    <Button
                      variant="outline" tone={copiedPrompt === 'connect' ? 'success' : 'neutral'} size="xs"
                      icon={copiedPrompt === 'connect' ? 'check' : 'copy'} onPress={() => void handleCopyPrompt('connect', CONNECT_AI_PROMPT)}
                    >
                      {copiedPrompt === 'connect' ? '已复制' : '复制连接画布指令'}
                    </Button>
                    <Button
                      variant="ghost" tone={copiedPrompt === 'install' ? 'success' : 'neutral'} size="xs"
                      icon={copiedPrompt === 'install' ? 'check' : 'copy'} onPress={() => void handleCopyPrompt('install', INSTALL_PLUGIN_PROMPT)}
                    >
                      {copiedPrompt === 'install' ? '已复制' : '复制安装引导'}
                    </Button>
                  </Row>
                </Stack>
              </Box>
            )}

            {projects.length > 0 && (
              <Box padding="sm" radius="md" background="card">
                <Stack gap="xs">
                  <Row justify="between" align="center" gap="xs">
                    <Text size="xs" weight="semibold" muted>最近画布项目</Text>
                    <Badge tone="neutral">{`${projects.length} 个`}</Badge>
                  </Row>
                  <List label="最近画布项目列表">
                    {projects.map((proj, idx) => {
                      const slugText = proj.slug ? `/${proj.slug}/` : (proj.url || '/');
                      const boardText = typeof proj.boardCount === 'number' ? ` · ${proj.boardCount} 张画板` : '';
                      return (
                        <ListItem
                          key={proj.slug || proj.projectDir || String(idx)}
                          title={proj.title || proj.slug || '未命名项目'}
                          description={`${slugText}${boardText}`}
                          icon="layers"
                          current={Boolean(activeSlug && proj.slug === activeSlug)}
                          disabled={busy}
                          onPress={() => void runAction(async () => { await handleOpenProject(proj, 'orca'); })}
                        />
                      );
                    })}
                  </List>
                </Stack>
              </Box>
            )}

            <Collapsible title="AI 协作快捷指令" defaultOpen={false}>
              <Stack gap="xs">
                <CopyPromptRow label="连接当前项目到画布" target="connect" prompt={CONNECT_AI_PROMPT} copiedPrompt={copiedPrompt} />
                <CopyPromptRow label="整备本机多端环境" target="prepare" prompt={PREPARE_SURFACES_PROMPT} copiedPrompt={copiedPrompt} />
                <CopyPromptRow label="新机安装插件引导" target="install" prompt={INSTALL_PLUGIN_PROMPT} copiedPrompt={copiedPrompt} />
              </Stack>
            </Collapsible>
          </Stack>
        </Tab>

        <Tab value="env" label="环境" icon="wrench">
          <Stack gap="sm">
            <Box padding="sm" radius="md" background="card">
              <Stack gap="xs">
                <Row justify="between" align="center" gap="xs">
                  <Text size="xs" weight="semibold" muted>五端采集环境体检</Text>
                  <Row gap="xs" align="center">
                    <Button variant="ghost" size="xs" icon="refresh" disabled={busy || envChecking} onPress={() => void handleCheckEnvironment()}>
                      {envChecking ? '体检中…' : '重新体检'}
                    </Button>
                    <Button
                      variant="ghost" tone={copiedPrompt === 'prepare' ? 'success' : 'neutral'} size="xs"
                      icon={copiedPrompt === 'prepare' ? 'check' : 'copy'} onPress={() => void handleCopyPrompt('prepare', PREPARE_SURFACES_PROMPT)}
                    >
                      {copiedPrompt === 'prepare' ? '已复制' : '复制整备'}
                    </Button>
                  </Row>
                </Row>

                {envReport ? (
                  <Stack gap="xs">
                    {SURFACE_LABELS.map(([key, name]) => {
                      const item = envReport.surfaces[key];
                      if (!item) return null;
                      return (
                        <Row key={key} justify="between" align="center" gap="xs">
                          <Stack gap="none">
                            <Text size="xs" weight="medium">{name}</Text>
                            <Text size="xs" muted truncate>{item.summary}</Text>
                          </Stack>
                          <Badge tone={surfaceTone(item.status)}>{item.badge}</Badge>
                        </Row>
                      );
                    })}
                    {envReport.manualGuides.length > 0 && (
                      <Collapsible title={`需人工协助（${envReport.manualGuides.length}）`} defaultOpen={false}>
                        <Stack gap="xs">
                          {envReport.manualGuides.map((guide) => (
                            <Stack key={guide.id} gap="xs">
                              <Text size="xs" weight="semibold">{guide.title}</Text>
                              <Text size="xs" muted>{guide.why}</Text>
                              <Markdown content={formatBulletMarkdown(guide.steps)} />
                            </Stack>
                          ))}
                        </Stack>
                      </Collapsible>
                    )}
                  </Stack>
                ) : (
                  <Text size="xs" muted>尚未执行体检，点击「重新体检」检测 Web / 小程序 / iOS / Android / 鸿蒙工具链</Text>
                )}
              </Stack>
            </Box>

            <Box padding="sm" radius="md" background="card">
              <Stack gap="xs">
                <Text size="xs" weight="semibold" muted>本地服务运行态</Text>
                <KeyValue label="本地服务运行态" items={runtimeKvItems} />
              </Stack>
            </Box>
          </Stack>
        </Tab>

        <Tab value="version" label="版本" icon="package">
          <Stack gap="sm">
            <Box padding="sm" radius="md" background="card">
              <Stack gap="xs">
                <Row justify="between" align="center" gap="xs">
                  <Stack gap="none">
                    <Text size="sm" weight="semibold">{`当前版本 v${state.currentVersion}`}</Text>
                    <Text size="xs" muted>
                      {hasUpdate ? `可升级至 v${remote.latestVersion}` : (remote?.checking ? '正在检查远端版本…' : '已是最新版本')}
                    </Text>
                  </Stack>
                  <Row gap="xs" align="center">
                    <Button variant="ghost" size="xs" icon="refresh" disabled={busy || remote?.checking} onPress={handleCheckUpdate}>
                      {remote?.checking ? '检查中…' : '检查更新'}
                    </Button>
                    {hasUpdate && !state.isDev && !isUpdating && (
                      <Button tone="accent" size="xs" icon="download" disabled={busy || state.updating} onPress={handleRunUpdate}>
                        立即升级
                      </Button>
                    )}
                  </Row>
                </Row>
                {hasUpdate && remoteNotes && (
                  <Stack gap="xs">
                    <Text size="xs" weight="semibold" tone="accent">{`v${remote.latestVersion} 预览说明`}</Text>
                    <CategorizedNotesBlock notes={remoteNotes} />
                  </Stack>
                )}
              </Stack>
            </Box>

            <Box padding="sm" radius="md" background="card">
              <Stack gap="xs">
                <Text size="xs" weight="semibold" muted>
                  {currentChangelog ? `更新日志 · v${currentChangelog.version}` : `更新日志 · v${state.currentVersion}`}
                </Text>
                {currentChangelog ? <CategorizedNotesBlock notes={currentChangelog} /> : <Text size="xs" muted>暂无当前版本的更新日志</Text>}
              </Stack>
            </Box>

            {historyChangelog.length > 0 && (
              <Collapsible title={`历史版本（${historyChangelog.length}）`} defaultOpen={false}>
                <Stack gap="sm">
                  {historyChangelog.map((entry) => (
                    <Stack key={entry.version} gap="xs">
                      <Row justify="between" align="center" gap="xs">
                        <Text size="xs" weight="semibold">{`v${entry.version}`}</Text>
                        {entry.date && <Text size="xs" muted>{entry.date}</Text>}
                      </Row>
                      <CategorizedNotesBlock notes={entry} showTips={false} />
                    </Stack>
                  ))}
                </Stack>
              </Collapsible>
            )}
          </Stack>
        </Tab>
      </Tabs>
    </Stack>
  );
}
