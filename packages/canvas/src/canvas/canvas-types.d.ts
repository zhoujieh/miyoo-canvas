import 'react';

declare module 'react' {
  interface CSSProperties {
    [key: `--${string}`]: string | number | undefined;
  }
}

export interface CanvasPoint {
  x: number;
  y: number;
}

export interface CanvasSize {
  w: number;
  h: number;
}

export interface CanvasRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface CanvasFrame {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ViewportCamera {
  x: number;
  y: number;
  zoom: number;
}

export interface AdapterCamera {
  x: number;
  y: number;
  s: number;
}

export interface CanvasBoard {
  id: string;
  title?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  url?: string;
  poster?: string;
  device?: string;
  orientation?: string;
  radius?: number | null;
  safeArea?: any;
  group?: string;
  parent?: string;
  source?: Record<string, any> | null;
  data?: Record<string, any> | null;
  [key: string]: any;
}

export interface CanvasEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
  anchor?: Record<string, any> | null;
  fromAnchor?: Record<string, any> | null;
  toAnchor?: Record<string, any> | null;
  [key: string]: any;
}

export interface CanvasCaption {
  id: string;
  type?: string;
  kind?: string;
  title?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  frame?: CanvasFrame | null;
  radius?: number | null;
  color?: string;
  [key: string]: any;
}

export interface CanvasElement {
  id: string;
  type: string;
  x: number;
  y: number;
  w: number;
  h: number;
  text?: string;
  src?: string;
  fontSize?: number;
  fixedWidth?: boolean;
  group?: string;
  parent?: string;
  [key: string]: any;
}

export interface CanvasScene {
  id: string;
  title?: string;
  boards: CanvasBoard[];
  edges: CanvasEdge[];
  captions: CanvasCaption[];
  elements?: CanvasElement[];
  [key: string]: any;
}

export interface CanvasModel {
  boards?: Map<string, CanvasBoard>;
  scenes?: Map<string, CanvasScene>;
  groups?: Map<string, any>;
  [key: string]: any;
}

export interface CanvasData {
  canvas?: Record<string, any>;
  layout?: Record<string, any>;
  overrides?: Record<string, any>;
  [key: string]: any;
}

export interface CanvasBridgeFrame {
  ready?: boolean;
  settled?: boolean;
  documentKey?: string;
  request: (cmd: string, payload?: any) => Promise<any>;
  subscribeInspection?: (fn: (message: any) => void) => () => void;
  [key: string]: any;
}

export interface CanvasBridges {
  get: (id: string) => CanvasBridgeFrame | null | undefined;
  entries: () => IterableIterator<[string, CanvasBridgeFrame]>;
  hasSnapshot?: (id: string) => boolean;
  hasGoodSnapshot?: (id: string) => boolean;
  hasFreshSnapshot?: (id: string) => boolean;
  snapshotRevision?: (id: string) => number;
  configureSnapshotStore?: (opts: Record<string, any>) => void;
  onOpenNative?: (fn: (sourceBoardId: string, payload: any) => void) => () => void;
  [key: string]: any;
}

export interface FlowAdapterLike {
  getCamera: () => AdapterCamera;
  setCamera: (next: AdapterCamera) => void;
  [key: string]: any;
}

export type MutableRefLike<T> = { current: T };

declare global {
  interface Navigator {
    deviceMemory?: number;
  }
}
