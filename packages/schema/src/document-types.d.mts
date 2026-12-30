import type {
  AnnotationsDocument,
  CanvasDocument,
  ChangesDocument,
  DocumentName,
  DocumentSchemaMap,
  LayoutDocument,
  OverridesDocument,
  ProfileDocument,
} from './schema-types.d.mts';

export type {
  AnnotationsDocument,
  CanvasDocument,
  ChangesDocument,
  DocumentName,
  DocumentSchemaMap,
  LayoutDocument,
  OverridesDocument,
  ProfileDocument,
};

export type KnownSchemaDocument = DocumentSchemaMap[DocumentName];

export type StoreDocument = KnownSchemaDocument | (Record<string, any> & { schema: string });

export type CanvasEtagMap = Partial<Record<DocumentName, string | null>> & Record<string, any>;

export interface CanvasDataSnapshot {
  canvas?: CanvasDocument;
  layout?: LayoutDocument;
  annotations?: AnnotationsDocument;
  overrides?: OverridesDocument;
  profile?: ProfileDocument;
  etags?: CanvasEtagMap;
  scope?: string;
  runtime?: Record<string, any>;
  view?: Record<string, any>;
  [key: string]: any;
}

export interface PatchDocumentOptions {
  optimistic?: boolean;
  baseline?: Record<string, any>;
  deferRefresh?: boolean;
}

export interface PatchDocumentResult {
  ok: boolean;
  status: number;
  etag?: string;
  data?: any;
  diagnostics?: Array<{ level?: string; message?: string; [key: string]: any }>;
  [key: string]: any;
}

export interface PatchDocumentFn {
  <K extends DocumentName>(
    name: K,
    body: Partial<DocumentSchemaMap[K]> | Record<string, any>,
    etag?: string | null,
    options?: PatchDocumentOptions,
  ): Promise<PatchDocumentResult>;
  withDeferredRefresh: <T>(fn: () => Promise<T> | T) => Promise<T>;
  getLatestEtag: (name: DocumentName | string) => string | null;
  fetchLatestEtag: (name: DocumentName | string) => Promise<string | null>;
  getLatestSnapshot: () => { data: CanvasDataSnapshot | null; etags: CanvasEtagMap };
}
