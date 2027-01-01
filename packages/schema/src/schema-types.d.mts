// 自动生成文件，请勿手动编辑。源目录：packages/schema/schema/*.schema.json
// 更新命令：npm run generate:types

export type BridgeUrl = string;

export type NativeRoute = string;

export type NativeScheme = string;

export interface ProfileNativeApp {
  bundleId?: string;
  appId?: string;
  schemePrefix?: string;
  deviceId?: string;
  launchArgs?: string[];
}

export interface AgentBindingTarget {
  agentId: string;
  label?: string;
  host?: 'orca' | 'custom-adapter' | 'none';
  channel?: 'orca' | 'custom-adapter' | 'none';
  sessionId?: string;
  environment?: 'local';
  online?: boolean;
  canWake?: boolean;
  now?: boolean;
  kind?: string;
  sessionType?: string;
  isTerminal?: boolean;
  ambiguous?: boolean;
}

export type Id = string;

export type Device = string | {
  w: number;
  h: number;
  radius?: number;
};

export type Source = {
  kind: 'url';
  service?: string;
  path?: string;
  url?: string;
} | {
  kind: 'miniapp';
  appId?: string;
  entryPath?: string;
  packageDir?: string;
  designWidth?: number;
  unit?: 'rpx' | 'px';
  capsuleSafeArea?: CapsuleSafeArea;
  pageStack?: MiniappPageStack;
  service?: string;
  path?: string;
  url?: string;
  snapshotSrc?: string;
  uiTree?: UiNodeTree;
  uiTreeRef?: string;
} | {
  kind: 'native-app';
  platform: 'ios' | 'android' | 'harmony';
  appId?: string;
  bundleId?: string;
  route?: string;
  scheme?: string;
  presentation?: 'page' | 'sheet' | 'modal';
  snapshotSrc?: string;
  uiTree?: UiNodeTree;
  uiTreeRef?: string;
  unit?: 'pt' | 'dp' | 'vp';
  designWidth?: number;
  liveAttach?: LiveAttach;
} | {
  kind: 'image';
  src: string;
} | {
  kind: 'placeholder';
  reason?: string;
} | {
  kind: 'frame';
  frameId: string;
  path: string;
  origin?: 'manual' | 'figma';
  figma?: {
    fileKey?: string;
    nodeId?: string;
    fileName?: string;
    importedAt?: string;
  };
};

export interface CanvasNativeApp {
  bundleId?: string;
  appId?: string;
  schemePrefix?: string;
  entryRoute?: string;
  entryScheme?: string;
}

export interface CapsuleSafeArea {
  enabled?: boolean;
  width?: number;
  height?: number;
  top?: number;
  right?: number;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

export interface MiniappPageStack {
  mode?: 'stack' | 'single';
  maxDepth?: number;
  pages?: string[];
  navigationStyle?: 'default' | 'custom';
  navigationBarTitleText?: string;
}

export interface LiveAttach {
  mode?: 'simulator' | 'emulator' | 'previewer' | 'mirror';
  deviceId?: string;
  deviceName?: string;
  service?: string;
  fps?: number;
  interactive?: boolean;
  launchArgs?: string[];
}

export interface UiNodeBounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface UiSourceRef {
  file?: string;
  line?: number;
  column?: number;
  component?: string;
}

export interface UiNativeLocator {
  platform?: string;
  className?: string;
  type?: string;
  accessibilityId?: string;
  resourceId?: string;
  testId?: string;
  selector?: string;
  xpath?: string;
  path?: string;
  predicate?: string;
  hierarchy?: string;
  text?: string;
  index?: number;
  attributes?: Record<string, string | number | boolean>;
}

export interface UiNode {
  nodeId?: string;
  id?: string;
  parentId?: string | null;
  role?: string;
  tag?: string;
  text?: string;
  testId?: string | null;
  accessibilityId?: string | null;
  bounds?: UiNodeBounds;
  unit?: 'px' | 'rpx' | 'pt' | 'dp' | 'vp';
  visible?: boolean;
  interactive?: boolean;
  styleTokens?: Record<string, string | number | boolean> | string[];
  sourceRef?: UiSourceRef;
  nativeLocator?: UiNativeLocator;
  children?: UiNode[];
}

export interface UiTreeViewport {
  w?: number;
  h?: number;
  dpr?: number;
  designWidth?: number;
}

export interface UiNodeTree {
  version?: number;
  surfaceKind?: 'web' | 'miniapp' | 'native-app' | 'image' | 'placeholder';
  platform?: string;
  unit?: 'px' | 'rpx' | 'pt' | 'dp' | 'vp';
  designWidth?: number;
  viewport?: UiTreeViewport;
  root?: UiNode;
  nodes?: UiNode[];
  nodeId?: string;
  role?: string;
  bounds?: UiNodeBounds;
  children?: UiNode[];
}

export interface Context {
  host?: string;
  safeArea?: {
    top?: number;
    bottom?: number;
    left?: number;
    right?: number;
  };
  safeAreaMode?: string;
  safeAreaAdapt?: {
    rules?: Array<{
      selector: string;
      edge: 'top' | 'right' | 'bottom' | 'left';
      mode: 'padding' | 'margin' | 'offset' | 'translate' | 'height-add';
      base?: number;
    }>;
    css?: string;
  };
  clientType?: string;
  version?: string;
  orientation?: string;
  statusBarColor?: string;
  navigation?: string;
  tabBar?: {
    active?: string;
    items: Array<{
      id: string;
      label: string;
      icon: string;
      path?: string;
    }>;
  };
}

export interface Defaults {
  device?: Device;
  orientation?: string;
  radius?: number;
  theme?: string;
}

export interface Container {
  kind?: 'browser' | 'app';
  label?: string;
  match?: 'all' | 'explicit-app';
  defaults?: {
    clientType?: string;
    version?: string;
  };
  query?: Record<string, string>;
  storage?: Record<string, string>;
  bridge?: {
    global?: string;
    readyEvent?: string;
    handlers?: Record<string, {
        methodPath?: string;
        methods?: Record<string, {
            response?: Record<string, unknown>;
            as?: 'string' | 'object';
            action?: 'back' | 'close' | 'openPage' | 'openNative' | 'none';
            urlPath?: string;
            url?: BridgeUrl;
            presentation?: 'push' | 'present' | 'page' | 'sheet' | 'modal';
            route?: NativeRoute;
            routePath?: string;
            scheme?: NativeScheme;
            schemePath?: string;
            params?: Record<string, string | number | boolean>;
            paramPaths?: Record<string, string>;
            platform?: 'ios' | 'android' | 'harmony';
            targetBoardId?: string;
            targetTitle?: string;
          }>;
      }>;
    legacy?: {
      webkitHandler?: string;
      nativeObject?: string;
      nativeMethod?: string;
      calls?: Record<string, {
          action?: 'back' | 'close' | 'openPage' | 'openNative' | 'none';
          urlPath?: string;
          url?: BridgeUrl;
          label?: string;
          presentation?: 'push' | 'present' | 'page' | 'sheet' | 'modal';
          route?: NativeRoute;
          routePath?: string;
          scheme?: NativeScheme;
          schemePath?: string;
          params?: Record<string, string | number | boolean>;
          paramPaths?: Record<string, string>;
          platform?: 'ios' | 'android' | 'harmony';
          targetBoardId?: string;
          targetTitle?: string;
        }>;
    };
  };
  userAgentAppend?: string;
  fullscreen?: {
    param?: string;
    value?: string | number | boolean;
  };
  presentation?: {
    param?: string;
  };
}

export interface ProfileDocument {
  schema: 'miyoo/0';
  $schema?: string;
  id: string;
  slug?: string;
  name?: string;
  codeRoot?: string;
  canvasDir?: string;
  services?: Array<{
    id: string;
    origin: string;
    aliases?: string[];
    label?: string;
    command?: string;
    proxy?: boolean;
    writes?: {
      mode?: string;
      allow?: Array<{
        method?: string;
        path?: string;
        match?: string;
      }>;
    };
    originAgentCluster?: boolean;
    safeAreaRewrite?: boolean;
    safeAreaMode?: string;
    shareCookies?: boolean;
    entryPath?: string;
    env?: 'dev' | 'test' | 'staging' | 'prod';
    loginPath?: string;
    loggedInCookie?: string;
    themeVia?: string;
    themeParam?: string;
    container?: {
      kind?: 'browser' | 'app';
      label?: string;
      match?: 'all' | 'explicit-app';
      defaults?: {
        clientType?: string;
        version?: string;
      };
      query?: Record<string, string>;
      storage?: Record<string, string>;
      bridge?: {
        global?: string;
        readyEvent?: string;
        handlers?: Record<string, {
            methodPath?: string;
            methods?: Record<string, {
                response?: Record<string, unknown>;
                as?: 'string' | 'object';
                action?: 'back' | 'close' | 'openPage' | 'openNative' | 'none';
                urlPath?: string;
                url?: BridgeUrl;
                presentation?: 'push' | 'present' | 'page' | 'sheet' | 'modal';
                route?: NativeRoute;
                routePath?: string;
                scheme?: NativeScheme;
                schemePath?: string;
                params?: Record<string, string | number | boolean>;
                paramPaths?: Record<string, string>;
                platform?: 'ios' | 'android' | 'harmony';
                targetBoardId?: string;
                targetTitle?: string;
              }>;
          }>;
        legacy?: {
          webkitHandler?: string;
          nativeObject?: string;
          nativeMethod?: string;
          calls?: Record<string, {
              action?: 'back' | 'close' | 'openPage' | 'openNative' | 'none';
              urlPath?: string;
              url?: BridgeUrl;
              label?: string;
              presentation?: 'push' | 'present' | 'page' | 'sheet' | 'modal';
              route?: NativeRoute;
              routePath?: string;
              scheme?: NativeScheme;
              schemePath?: string;
              params?: Record<string, string | number | boolean>;
              paramPaths?: Record<string, string>;
              platform?: 'ios' | 'android' | 'harmony';
              targetBoardId?: string;
              targetTitle?: string;
            }>;
        };
      };
      userAgentAppend?: string;
      fullscreen?: {
        param?: string;
        value?: string | number | boolean;
      };
      presentation?: {
        param?: string;
      };
    };
  }>;
  policy?: {
    stripFrameHeaders?: boolean;
    stripCspSandbox?: boolean;
    liveBudget?: {
      areaRatio?: number;
      maxFrames?: number;
    };
  };
  devices?: Record<string, {
      w: number;
      h: number;
    }>;
  agentBindings?: {
    projectId?: string;
    defaultAgent?: AgentBindingTarget;
    services?: Record<string, AgentBindingTarget>;
    scenes?: Record<string, AgentBindingTarget>;
  };
  identities?: Record<string, {
      cookies?: string | Record<string, string>;
      headers?: Record<string, string>;
      note?: string;
      updatedAt?: string;
    }>;
  nativeApps?: {
    ios?: ProfileNativeApp;
    android?: ProfileNativeApp;
    harmony?: ProfileNativeApp;
  };
}

export interface CanvasDocument {
  schema: 'miyoo/0';
  $schema?: string;
  projectUuid?: string;
  title?: string;
  iteration?: string;
  defaults?: Defaults;
  services?: Array<{
    id: string;
    container?: Container;
    safeAreaMode?: string;
  }>;
  nativeApps?: {
    ios?: CanvasNativeApp;
    android?: CanvasNativeApp;
    harmony?: CanvasNativeApp;
  };
  identities?: Array<{
    id: Id;
    name: string;
    description?: string;
    isDefault?: boolean;
  }>;
  groups?: Array<{
    id: Id;
    title?: string;
    kind?: string;
    nav?: boolean;
    navIcon?: string;
    category?: string;
    radius?: number;
    fill?: string;
    stroke?: string;
    defaults?: Defaults;
    parent?: Id | null | '';
  }>;
  pages?: Array<{
    id: Id;
    parent?: Id;
    title?: string;
  }>;
  scenes?: Array<{
    id: Id;
    parent?: Id;
    title?: string;
    source: Source;
    device?: Device;
    radius?: number;
    theme?: string;
    locale?: string;
    data?: {
      identity?: Id;
      mock?: Id;
      mode?: string;
      note?: string;
    };
    status?: string;
    context?: Context;
    embed?: {
      bridge?: boolean;
      inspect?: boolean;
    };
    readyWhen?: {
      selector?: string;
      event?: string;
      delayMs?: number;
    };
    poster?: string;
    variantOf?: Id;
    code?: Array<{
      path?: string;
      line?: number;
      hash?: string;
    }>;
    notes?: string;
  }>;
  links?: Array<{
    id: Id;
    kind?: string;
    from: Id;
    to: Id;
    label?: string;
    labelPosition?: number;
    anchor?: {
      selector?: string;
      text?: string;
      route?: string;
      side?: string;
      point?: {
        x: number;
        y: number;
      };
    };
  }>;
  elements?: Array<{
    id: Id;
    kind: 'text' | 'image';
    scene?: string;
    text?: string;
    fontSize?: number;
    color?: string;
    src?: string;
    alt?: string;
    naturalWidth?: number;
    naturalHeight?: number;
  }>;
}

export interface LayoutDocument {
  schema: 'miyoo/0';
  $schema?: string;
  nodes?: Record<string, {
      x: number;
      y: number;
      w?: number;
      h?: number;
      collapsed?: boolean;
    }>;
  view?: {
    x?: number;
    y?: number;
    zoom?: number;
    focus?: string;
  };
}

export interface AnnotationsDocument {
  schema: 'miyoo/0';
  $schema?: string;
  items?: Array<{
    id: string;
    scene: string;
    point: {
      x: number;
      y: number;
    };
    text: string;
    author?: string;
    createdAt?: string;
    status?: string;
    route?: string;
    device?: {
      w: number;
      h: number;
    };
    scrollY?: number;
    sceneTitle?: string;
    anchorId?: string | null;
    anchor?: Record<string, unknown> | null;
  }>;
}

export interface OverridesDocument {
  schema: 'miyoo/0';
  $schema?: string;
  scenes?: Record<string, {
      source?: Source;
      status?: string;
      theme?: string;
      device?: Device;
      context?: Context;
    }>;
}

export interface ChangesDocument {
  schema: 'miyoo/0';
  $schema?: string;
  projectUuid?: string;
  projectId: string;
  selectedItemId?: string | null;
  items?: Array<{
    id: string;
    kind: string;
    projectId: string;
    sceneId: string;
    sceneTitle?: string | null;
    route?: string | null;
    serviceId?: string | null;
    device?: null | string | {
      w: number;
      h: number;
    };
    selector?: string | null;
    elementText?: string | null;
    elementKey?: string | null;
    tag?: string | null;
    prop?: string;
    label?: string;
    before?: string | number | null;
    after?: string | number | null;
    token?: string | null;
    note?: string;
    scopeMode?: 'rule' | 'fallback' | 'single' | null;
    ruleSelector?: string | null;
    fallbackSignature?: string | null;
    affectedCount?: number | null;
    affectedScenes?: string[] | null;
    annotationId?: string;
    point?: null | {
      x: number;
      y: number;
    } | {
      x: number;
      y: number;
      space: 'world';
    };
    worldPoint?: null | {
      x: number;
      y: number;
    };
    'x-trust-domain'?: 'local' | 'public' | null;
    anchor?: Record<string, unknown> | null;
    anchorId?: string | null;
    turnId?: string | null;
    itemId?: string | null;
    sessionId?: string | null;
    targetType?: 'element' | 'board' | 'section' | 'scene' | 'project' | null;
    beforeSnapshotKey?: string | null;
    agentReplyExcerpt?: string | null;
    text?: string | null;
    skills?: string[] | null;
    preferredMcps?: string[] | null;
    legacyStatus?: string;
    legacyResolved?: boolean;
    anchorState?: 'located' | 'orphaned' | 'missing' | 'removed' | 'scene_missing';
    removedFromSource?: boolean;
    textSnapshot?: string;
    sourceHash?: string;
    syncedReplyCount?: number;
    status: 'pending' | 'notified' | 'acked' | 'replied' | 'done' | 'verified';
    revision: number;
    deliveredRevision?: number;
    pendingDeliveredRevision?: number | null;
    deliveredReplyCount?: number;
    hasUnverifiedFollowUp?: boolean;
    activeBatchId?: string | null;
    handledBy?: string | null;
    agentSummary?: string;
    createdAt?: string;
    updatedAt?: string;
    verifiedAt?: string | null;
    verifiedBy?: string | null;
  }>;
  batches?: Array<{
    batchId: string;
    projectId: string;
    agentId?: string | null;
    executorSessionId?: string | null;
    agentLabel?: string | null;
    serviceId?: string | null;
    sceneIds?: string[];
    status: 'preparing' | 'sending' | 'notified' | 'acked' | 'replied' | 'done' | 'delivery_failed' | 'unconfirmed' | 'superseded';
    payloadHash: string;
    textHash?: string;
    dispatchOptions?: {
      host?: string;
      environment?: string | null;
      now?: boolean;
      dispatchMode?: 'mcp' | 'orca-direct';
    };
    deliveryState?: 'preparing' | 'sending' | 'notified' | 'acked' | 'replied' | 'done' | 'failed_not_sent' | 'notified_unconfirmed' | 'superseded';
    ownerInstanceId?: string | null;
    ownerPid?: number | null;
    leaseExpiresAt?: string | null;
    errorReason?: string | null;
    errorMessage?: string | null;
    hasHostReceipt?: boolean;
    frozenAt: string;
    sendingAt?: string | null;
    supersededAt?: string | null;
    updatedAt?: string;
    ackedAt?: string | null;
    reportedAt?: string | null;
    queueReleasedAt?: string | null;
    lastReminderAt?: string | null;
    frozenItems: Array<{
      id: string;
      kind: string;
      revision: number;
      sceneId: string;
      sceneTitle?: string | null;
      route?: string | null;
      serviceId?: string | null;
      selector?: string | null;
      elementText?: string | null;
      worldPoint?: null | {
        x: number;
        y: number;
      };
      point?: Record<string, unknown> | null;
      anchor?: Record<string, unknown> | null;
      anchorId?: string | null;
      turnId?: string | null;
      sessionId?: string | null;
      targetType?: string | null;
      skills?: string[] | null;
      preferredMcps?: string[] | null;
      prop?: string;
      label?: string;
      before?: string | number | null;
      after?: string | number | null;
      token?: string | null;
      note?: string;
      scopeMode?: 'rule' | 'fallback' | 'single' | null;
      ruleSelector?: string | null;
      fallbackSignature?: string | null;
      affectedCount?: number | null;
      affectedScenes?: string[] | null;
      annotationId?: string;
      text?: string;
      author?: string | null;
      attachments?: unknown[];
      replyCount?: number;
      replies?: unknown[];
      customPayload?: Record<string, unknown> | null;
    }>;
  }>;
}

export interface DocumentSchemaMap {
  profile: ProfileDocument;
  canvas: CanvasDocument;
  layout: LayoutDocument;
  annotations: AnnotationsDocument;
  overrides: OverridesDocument;
  changes: ChangesDocument;
}

export type DocumentName = keyof DocumentSchemaMap;
