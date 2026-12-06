import type { Dispatcher } from 'undici';
import {
  PayPayNetworkError,
  type IPayPayTransport,
  type PayPayTransportRequest,
  type PayPayTransportResponse,
} from './types.js';

export interface UndiciPayPayTransportOptions {
  proxyUrl?: string;
  defaultTimeoutMs?: number;
}

interface UndiciDispatchers {
  manualDispatcher: Dispatcher;
  followDispatcher: Dispatcher;
  undiciRequest: typeof import('undici').request;
}

export class UndiciPayPayTransport implements IPayPayTransport {
  private readonly proxyUrl?: string;
  private readonly defaultTimeoutMs: number;
  private dispatchersPromise: Promise<UndiciDispatchers | null> | null = null;

  constructor(options?: UndiciPayPayTransportOptions) {
    this.proxyUrl = options?.proxyUrl;
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 15000;
  }

  private async getUndiciDispatchers(): Promise<UndiciDispatchers | null> {
    if (!this.dispatchersPromise) {
      this.dispatchersPromise = this.loadUndiciDispatchers();
    }
    return this.dispatchersPromise;
  }

  private async loadUndiciDispatchers(): Promise<UndiciDispatchers | null> {
    try {
      const undici = await import('undici');
      const timeout = this.defaultTimeoutMs;
      const baseDispatcher = this.proxyUrl
        ? new undici.ProxyAgent({
            uri: this.proxyUrl,
            connect: { timeout },
          })
        : new undici.Agent({
            connect: { timeout },
          });
      return {
        manualDispatcher: baseDispatcher,
        followDispatcher: baseDispatcher.compose(
          undici.interceptors.redirect({ maxRedirections: 5 }),
        ),
        undiciRequest: undici.request,
      };
    } catch (error) {
      if (this.proxyUrl) {
        throw new PayPayNetworkError(
          'ProxyAgent in undici failed to initialize on this Node.js runtime',
          { isTransient: false, cause: error },
        );
      }
      return null;
    }
  }

  async request(req: PayPayTransportRequest): Promise<PayPayTransportResponse> {
    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);

    try {
      const undiciCtx = await this.getUndiciDispatchers();
      if (undiciCtx) {
        const dispatcher =
          req.redirect === 'manual'
            ? undiciCtx.manualDispatcher
            : undiciCtx.followDispatcher;
        const response = await undiciCtx.undiciRequest(req.url, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          dispatcher,
          signal: controller.signal,
        });

        const text = await response.body.text();
        const normalizedHeaders: Record<string, string | string[]> = {};
        for (const [key, value] of Object.entries(response.headers)) {
          if (value !== undefined) {
            normalizedHeaders[key.toLowerCase()] = value;
          }
        }
        return {
          status: response.statusCode,
          headers: normalizedHeaders,
          body: text,
        };
      }

      const fetchHeaders = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (key.toLowerCase() === 'host' || key.toLowerCase() === 'connection') {
          continue;
        }
        fetchHeaders.set(key, value);
      }

      const fetchBody =
        req.body === undefined || typeof req.body === 'string'
          ? req.body
          : new Uint8Array(req.body);

      const fetchRes = await fetch(req.url, {
        method: req.method,
        headers: fetchHeaders,
        body: fetchBody,
        redirect: req.redirect ?? 'follow',
        signal: controller.signal,
      });

      const body = await fetchRes.text();
      const normalizedHeaders: Record<string, string | string[]> = {};
      fetchRes.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (lower === 'set-cookie') {
          return;
        }
        normalizedHeaders[lower] = value;
      });
      const setCookies = fetchRes.headers.getSetCookie();
      if (setCookies.length > 0) {
        normalizedHeaders['set-cookie'] = setCookies;
      }

      return {
        status: fetchRes.status,
        headers: normalizedHeaders,
        body,
      };
    } catch (error) {
      if (error instanceof PayPayNetworkError) {
        throw error;
      }
      throw new PayPayNetworkError(
        error instanceof Error ? error.message : 'PayPay HTTP transport error',
        { isTransient: true, cause: error },
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
