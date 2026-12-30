export {};

declare global {
  const miyooDeferredEntry: HTMLScriptElement | null | undefined;

  interface Window {
    __MIYOO_SAFE_AREA__?: Readonly<{ top: number; right: number; bottom: number; left: number }>;
    navigation?: {
      canGoBack?: boolean;
      canGoForward?: boolean;
      currentEntry?: { index?: number };
      addEventListener?: (type: string, listener: (event: any) => void, options?: any) => void;
    };
    cookieStore?: {
      addEventListener?: (type: string, listener: (event: any) => void) => void;
    };
    [key: string]: any;
  }

  interface GlobalThis {
    __miyooClassifyStackNavigation?: any;
    __miyooValidateExpandTarget?: any;
    __miyooIsExpandableElement?: any;
  }
}

export interface BridgeSafeArea {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface BridgeBinding {
  frameId: string;
  token: string;
}

export interface BridgeCanvasMetrics {
  x: number;
  y: number;
  sx: number;
  sy: number;
  dpr: number;
  clip?: { left: number; top: number; right: number; bottom: number } | null;
}

export interface BridgeEnv {
  readonly script: HTMLScriptElement | null;
  readonly bridgeURL: string | null | undefined;
  readonly parentBridgeOrigin: () => string | null;
  readonly channel: string;
  readonly miyooOverlaySelector: string;
  readonly sandboxed: boolean;
  readonly loadFailed: boolean;
  readonly loadError: Record<string, any> | null;
  readonly boardId: string;
  readonly serviceId: string;
  readonly identityId: string;
  readonly mockId: string;
  readonly entryRoute: string;
  readonly stackDepth: number;
  readonly rewriteEnabled: boolean;
  readonly accentBlue: string;
  readonly appendRawParam: (search: string, name: string, value: string) => string;
  readonly paramName: (part: string) => string;
  readonly later: (fn: () => void, ms: number) => any;
  readonly unlater: (id: any) => void;
  readonly cleanURL: () => string;
  readonly wait: (ms: number) => Promise<void>;
  readonly block: (event: Event) => void;
}

export interface BridgeState {
  canvasOrigin: string;
  currentSafeArea: BridgeSafeArea;
  safeAreaMode: 'inset' | 'cover' | undefined;
  safeAreaAdaptCss: string;
  clientType?: string;
  version?: string;
  isPc: boolean;
  boardTheme: 'light' | 'dark';
  containerBound: boolean;
  hasReceivedSafeAreaUpdate: boolean;
  binding: BridgeBinding | undefined;
  publishedState: string | undefined;
  lastRoute: string | undefined;
  canvas: boolean;
  canvasInteractive: boolean;
  canvasTool: 'preview' | 'edit' | 'comment';
  canvasZoomShortcuts: boolean;
  editTarget: any;
  editHit: any;
  canvasHover: any;
  restoring: number;
  locatingElement: boolean;
  mode: boolean;
  disclosureAction: number;
  hostSpace: boolean;
  space: boolean;
  modifierPick: boolean;
  modifierPickPress: boolean;
  lastPointerClient: { x: number; y: number } | null;
  pendingEditTarget: any;
  pendingEnterEdit: boolean;
  canvasMetrics: BridgeCanvasMetrics;
  suppressTouchClick: boolean;
  host: any;
  measurement: any;
  activeNested: any;
  pointerOwner: any;
  notes: any[];
  trail: any[];
  pendingClick: any;
  stackEnabled: boolean;
  stackDeclared: boolean;
  hasStackParent: boolean;
  probingNavigation: boolean;
  navProbe: { capture: (rawUrl: string, source: string, opts?: Record<string, any>) => void } | null;
  lastRestoredStackPushUrl: string | null;
  themeParam: string;
}
