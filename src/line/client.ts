import { Buffer } from 'node:buffer';
import {
  Client,
  loginWithAuthToken as linejsLoginWithAuthToken,
  loginWithPassword as linejsLoginWithPassword,
  loginWithQR as linejsLoginWithQR,
} from '@evex-dev/linejs';
import type { FetchLike } from '@evex-dev/linejs/base';
import { LINEStruct } from '@evex-dev/linejs/thrift';
import type * as LINETypes from '@evex-dev/linejs-types';
import type {
  EasyTransferQrResult,
  ILineClient,
  ILineClientFactory,
  LineDebugLogEntry,
  LineDebugLogger,
  LineOperation,
  LoginWithEmailOptions,
  LoginWithQrOptions,
  LoginWithTokenOptions,
  SendMessageResult,
} from './types.js';

async function createProxyFetch(proxyUrl?: string): Promise<FetchLike | undefined> {
  if (!proxyUrl) {
    return undefined;
  }
  const undici = await import('undici');
  const dispatcher = new undici.ProxyAgent(proxyUrl);
  return (req: Request) => {
    return undici.fetch(req as unknown as Parameters<typeof undici.fetch>[0], {
      dispatcher,
    } as Parameters<typeof undici.fetch>[1]) as unknown as Promise<Response>;
  };
}

function toSafeNumber(value: number | bigint | undefined): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  return 0;
}

export class LineJsClient implements ILineClient {
  private readonly client: Client;
  private globalRev: number | bigint = 0;
  private individualRev: number | bigint = 0;
  private disconnected = false;

  constructor(client: Client) {
    this.client = client;
  }

  get mid(): string | null {
    return this.client.base.profile?.mid ?? null;
  }

  get displayName(): string | null {
    return this.client.base.profile?.displayName ?? null;
  }

  get authToken(): string | null {
    return this.client.base.authToken ?? null;
  }

  async fetchOps(revision: number, count: number = 100): Promise<LineOperation[]> {
    const response = await this.client.base.talk.sync({
      revision,
      globalRev: this.globalRev,
      individualRev: this.individualRev,
      limit: count,
    });

    const ops: LineOperation[] = [];
    if (response.fullSyncResponse?.nextRevision !== undefined) {
      const nextRev = toSafeNumber(response.fullSyncResponse.nextRevision);
      if (nextRev > revision) {
        ops.push({
          revision: nextRev,
          type: 0,
        });
      }
    }

    if (response.operationResponse?.globalEvents?.lastRevision !== undefined) {
      this.globalRev = response.operationResponse.globalEvents.lastRevision;
    }
    if (response.operationResponse?.individualEvents?.lastRevision !== undefined) {
      this.individualRev = response.operationResponse.individualEvents.lastRevision;
    }

    const rawOps = response.operationResponse?.operations ?? [];
    for (const rawOp of rawOps) {
      let message = rawOp.message;
      if (message && message.chunks) {
        try {
          message = await this.client.base.e2ee.decryptE2EEMessage(message);
        } catch (err) {
          this.client.base.log('E2EEDecryptError', { error: err });
        }
      }
      ops.push({
        revision: toSafeNumber(rawOp.revision),
        type: rawOp.type,
        createdTime: toSafeNumber(rawOp.createdTime),
        param1: rawOp.param1,
        param2: rawOp.param2,
        param3: rawOp.param3,
        message: message
          ? {
              id: message.id,
              from: message.from,
              to: message.to,
              toType: message.toType,
              text: message.text,
              contentType: message.contentType,
              chunks: message.chunks as unknown[] | undefined,
            }
          : undefined,
      });
    }

    return ops;
  }

  async sendMessage(to: string, text: string): Promise<SendMessageResult> {
    const sent = await this.client.base.talk.sendMessage({ to, text });
    return { id: sent.id ?? '' };
  }

  async sendTextFile(to: string, filename: string, content: string): Promise<SendMessageResult> {
    const blob = new Blob([Buffer.from(content, 'utf8')], { type: 'text/plain' });
    const uploaded = await this.client.base.obs.uploadObjTalk(
      to,
      'file',
      blob,
      undefined,
      filename
    );
    return { id: uploaded.objId ?? '' };
  }

  async acceptChatInvitation(chatMid: string): Promise<void> {
    const reqSeq = await this.client.base.getReqseq();
    await this.client.base.talk.acceptChatInvitation({
      request: {
        reqSeq,
        chatMid,
      },
    });
  }

  async requestEasyTransferQr(): Promise<EasyTransferQrResult> {
    const sessionResp = await this.client.base.request.request<
      LINETypes.createSession_result['success']
    >(
      LINEStruct.createSession_args({}),
      'createSession',
      4,
      true,
      '/EXT/auth/feature-user/api/primary/mig/qr/prepare'
    );
    const sessionId = sessionResp?.sessionId;
    const migrationSettings = await this.client.base.auth.issueTokenForAccountMigrationSettings({
      enforce: false,
    });
    const baseUri = migrationSettings?.uri || 'line://nv/migration/qr';
    const separator = baseUri.includes('?') ? '&' : '?';
    const url = sessionId ? `${baseUri}${separator}sessionId=${encodeURIComponent(sessionId)}` : baseUri;
    return {
      url,
      sessionId,
      expiresInMs: 15_000,
    };
  }

  async disconnect(): Promise<void> {
    if (this.disconnected) {
      return;
    }
    this.disconnected = true;
    this.client.base.disabled = true;
    this.client.base.poll.stopLegyPusher();
    this.client.base.push.closeAll();
  }

  onAuthTokenUpdate(listener: (newToken: string) => void | Promise<void>): () => void {
    const handler = (newToken: string) => {
      Promise.resolve(listener(newToken)).catch((err) => {
        this.client.base.log('AuthTokenUpdateListenerError', { error: err });
      });
    };
    this.client.base.on('update:authtoken', handler);
    return () => {
      this.client.base.off('update:authtoken', handler);
    };
  }

  onDisconnect(listener: (reason: string) => void): () => void {
    const handler = () => {
      listener('session_ended');
    };
    this.client.base.on('end', handler);
    return () => {
      this.client.base.off('end', handler);
    };
  }

  onLog(listener: (entry: LineDebugLogEntry) => void): () => void {
    const handler = (entry: { type: string; data: unknown }) => {
      listener({ type: entry.type, data: entry.data });
    };
    this.client.base.on('log', handler);
    return () => {
      this.client.base.off('log', handler);
    };
  }

  async sendChatChecked(chatMid: string, lastMessageId: string): Promise<void> {
    const seq = await this.client.base.getReqseq();
    await this.client.base.talk.sendChatChecked({
      chatMid,
      lastMessageId,
      seq,
    });
  }
}

export interface LineJsClientFactoryOptions {
  debug?: boolean;
  onDebugLog?: LineDebugLogger;
}

export class LineJsClientFactory implements ILineClientFactory {
  private readonly debug: boolean;
  private readonly onDebugLog?: LineDebugLogger;

  constructor(options: LineJsClientFactoryOptions = {}) {
    this.debug = options.debug ?? false;
    this.onDebugLog = options.onDebugLog;
  }

  private wrapClient(
    client: Client,
    device: string,
    debugOverride?: boolean,
    onLogOverride?: (entry: LineDebugLogEntry) => void,
  ): LineJsClient {
    const wrapped = new LineJsClient(client);
    const debugActive = debugOverride ?? this.debug;
    if (debugActive) {
      wrapped.onLog((entry) => {
        onLogOverride?.(entry);
        this.onDebugLog?.('linejs', entry.type, {
          device,
          mid: wrapped.mid,
          data: entry.data,
        });
      });
    }
    return wrapped;
  }

  async loginWithAuthToken(options: LoginWithTokenOptions): Promise<ILineClient> {
    if (options.debug ?? this.debug) {
      this.onDebugLog?.('linejs', 'loginWithAuthToken:start', {
        device: options.device,
        hasProxy: Boolean(options.proxyUrl),
      });
    }
    const fetchFn = await createProxyFetch(options.proxyUrl);
    const client = await linejsLoginWithAuthToken(options.authToken, {
      device: options.device,
      fetch: fetchFn,
    });
    const wrapped = this.wrapClient(client, options.device, options.debug, options.onLog);
    if (options.debug ?? this.debug) {
      this.onDebugLog?.('linejs', 'loginWithAuthToken:ready', {
        device: options.device,
        mid: wrapped.mid,
      });
    }
    return wrapped;
  }

  async loginWithQr(options: LoginWithQrOptions): Promise<ILineClient> {
    if (options.debug ?? this.debug) {
      this.onDebugLog?.('linejs', 'loginWithQr:start', {
        device: options.device,
        hasProxy: Boolean(options.proxyUrl),
      });
    }
    const fetchFn = await createProxyFetch(options.proxyUrl);
    const client = await linejsLoginWithQR(
      {
        onReceiveQRUrl: options.onQrUrl,
        onPincodeRequest: options.onPincode ?? (() => {}),
      },
      {
        device: options.device,
        fetch: fetchFn,
      }
    );
    return this.wrapClient(client, options.device, options.debug, options.onLog);
  }

  async loginWithEmail(options: LoginWithEmailOptions): Promise<ILineClient> {
    if (options.debug ?? this.debug) {
      this.onDebugLog?.('linejs', 'loginWithEmail:start', {
        device: options.device,
        hasProxy: Boolean(options.proxyUrl),
      });
    }
    const fetchFn = await createProxyFetch(options.proxyUrl);
    const client = await linejsLoginWithPassword(
      {
        email: options.email,
        password: options.password,
        pincode: options.pincode,
        onPincodeRequest: options.onPincode ?? (() => {}),
      },
      {
        device: options.device,
        fetch: fetchFn,
      }
    );
    return this.wrapClient(client, options.device, options.debug, options.onLog);
  }
}
