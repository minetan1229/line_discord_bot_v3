import type { Dispatcher } from 'undici';
import {
  FivesimError,
  LineRegistrationError,
  type FivesimTransportRequest,
  type FivesimTransportResponse,
  type IFivesimTransport,
  type ILinePaisTransport,
  type LinePaisTransportRequest,
  type LinePaisTransportResponse,
} from './types.js';

export interface UndiciFivesimTransportOptions {
  defaultTimeoutMs?: number;
}

function normalizeHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) {
      result[key.toLowerCase()] = value;
    }
  }
  return result;
}

export class UndiciFivesimTransport implements IFivesimTransport {
  private readonly defaultTimeoutMs: number;
  private agentPromise: Promise<Dispatcher | null> | null = null;

  constructor(options?: UndiciFivesimTransportOptions) {
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 15_000;
  }

  private async getAgent(): Promise<Dispatcher | null> {
    if (!this.agentPromise) {
      this.agentPromise = import('undici')
        .then((undici) => new undici.Agent({ connect: { timeout: this.defaultTimeoutMs } }))
        .catch(() => null);
    }
    return this.agentPromise;
  }

  async request(req: FivesimTransportRequest): Promise<FivesimTransportResponse> {
    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);

    try {
      const dispatcher = await this.getAgent();
      if (dispatcher) {
        const undici = await import('undici');
        const response = await undici.request(req.url, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          dispatcher,
          signal: controller.signal,
        });
        const body = await response.body.text();
        return {
          status: response.statusCode,
          headers: normalizeHeaders(response.headers),
          body,
        };
      }

      const response = await fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal: controller.signal,
      });
      const body = await response.text();
      const headers: Record<string, string | string[]> = {};
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      return {
        status: response.status,
        headers,
        body,
      };
    } catch (error) {
      if (error instanceof FivesimError) {
        throw error;
      }
      throw new FivesimError(
        error instanceof Error ? error.message : '5sim HTTP transport error',
        {
          code: 'TRANSPORT_ERROR',
          isTransient: true,
          cause: error,
        },
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface UndiciLinePaisTransportOptions {
  defaultTimeoutMs?: number;
}

export class UndiciLinePaisTransport implements ILinePaisTransport {
  private readonly defaultTimeoutMs: number;
  private readonly dispatchers = new Map<string, Promise<Dispatcher>>();

  constructor(options?: UndiciLinePaisTransportOptions) {
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 30_000;
  }

  private async getDispatcher(proxyUrl?: string | null): Promise<Dispatcher> {
    const key = proxyUrl ? `proxy:${proxyUrl}` : 'direct';
    const existing = this.dispatchers.get(key);
    if (existing) {
      return existing;
    }

    const pending = import('undici').then((undici) => {
      if (proxyUrl) {
        return new undici.ProxyAgent({
          uri: proxyUrl,
          connect: { timeout: this.defaultTimeoutMs },
        });
      }
      return new undici.Agent({
        allowH2: false,
        connect: { timeout: this.defaultTimeoutMs },
      });
    });

    this.dispatchers.set(key, pending);
    try {
      return await pending;
    } catch (error) {
      this.dispatchers.delete(key);
      throw error;
    }
  }

  async request(req: LinePaisTransportRequest): Promise<LinePaisTransportResponse> {
    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);

    try {
      const undici = await import('undici');
      const dispatcher = await this.getDispatcher(req.proxyUrl);
      const response = await undici.request(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        dispatcher,
        signal: controller.signal,
      });
      const arrayBuf = await response.body.arrayBuffer();
      return {
        status: response.statusCode,
        headers: normalizeHeaders(response.headers),
        body: new Uint8Array(arrayBuf),
      };
    } catch (error) {
      if (error instanceof LineRegistrationError) {
        throw error;
      }
      throw new LineRegistrationError(
        'PAIS_TRANSPORT',
        'TRANSPORT_ERROR',
        error instanceof Error ? error.message : 'LINE PAIS transport error',
        {
          isRetryableNumber: false,
          cause: error,
        },
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
