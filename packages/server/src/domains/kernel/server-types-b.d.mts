import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';

/**
 * 任意键值映射对象（用于服务端 JSON / 上下文载荷）。
 */
export type AnyRecord = Record<string, any>;

/**
 * 未知键值映射对象（用于严格入参收窄）。
 */
export type UnknownRecord = Record<string, unknown>;

/**
 * 携带可选 errno/status 的错误对象。
 */
export interface ServerErrorLike {
  code?: string;
  errno?: number;
  status?: number;
  message?: string;
  name?: string;
  stack?: string;
}

/**
 * Node HTTP 请求对象（兼容服务端扩展或测试替身）。
 */
export type HttpRequest = IncomingMessage & {
  headers: Record<string, any>;
  url?: string;
  method?: string;
  socket: IncomingMessage['socket'] & { remoteAddress?: string; encrypted?: boolean };
};

/**
 * Node HTTP 响应对象（兼容服务端扩展或测试替身）。
 */
export type HttpResponse = ServerResponse<IncomingMessage>;

/**
 * WebSocket Upgrade 底层 Socket。
 */
export type UpgradeSocket = Duplex & {
  destroy: (error?: Error) => any;
  write: (...args: any[]) => any;
  on: (...args: any[]) => any;
  off?: (...args: any[]) => any;
  once?: (...args: any[]) => any;
  end?: (...args: any[]) => any;
  setNoDelay?: (noDelay?: boolean) => any;
  setTimeout?: (timeout: number, callback?: () => void) => any;
  remoteAddress?: string;
  destroyed?: boolean;
};

/**
 * 通用响应发送函数。
 */
export type SendFn = (
  response: HttpResponse | any,
  status: number,
  body?: any,
  headers?: Record<string, any>,
) => any;

/**
 * 通用 JSON 响应发送函数。
 */
export type JsonFn = (
  response: HttpResponse | any,
  status: number,
  payload?: any,
  headers?: Record<string, any>,
) => any;
