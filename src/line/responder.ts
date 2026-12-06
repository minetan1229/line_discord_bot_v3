import { randomInt } from 'node:crypto';
import type { SessionsRepository } from '../db/index.js';
import type { SendThrottler } from './rateLimit.js';
import type { ILineClient } from './types.js';

export const MAX_LINE_MESSAGE_LENGTH = 9994;

const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export interface CachedResponderEntry {
  responderUuid: string | null;
  activeCount: number;
  expiresAt: number;
}

export interface ResponderCacheOptions {
  ttlMs?: number;
  now?: () => number;
}

export class ResponderCache {
  private readonly sessionsRepo: SessionsRepository;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, CachedResponderEntry>();

  constructor(sessionsRepo: SessionsRepository, options: ResponderCacheOptions = {}) {
    this.sessionsRepo = sessionsRepo;
    this.ttlMs = Math.max(100, options.ttlMs ?? 10_000);
    this.now = options.now ?? (() => Date.now());
  }

  getActiveResponder(groupId: string): { responderUuid: string | null; activeCount: number } {
    const current = this.now();
    const existing = this.cache.get(groupId);
    if (existing && current < existing.expiresAt) {
      return {
        responderUuid: existing.responderUuid,
        activeCount: existing.activeCount,
      };
    }

    const responder = this.sessionsRepo.findActiveResponder(groupId);
    const activeCount = this.sessionsRepo.countActiveInGroup(groupId);
    const entry: CachedResponderEntry = {
      responderUuid: responder ? responder.uuid : null,
      activeCount,
      expiresAt: current + this.ttlMs,
    };
    this.cache.set(groupId, entry);

    return {
      responderUuid: entry.responderUuid,
      activeCount: entry.activeCount,
    };
  }

  isActiveResponder(groupId: string, sessionUuid: string): boolean {
    const { responderUuid } = this.getActiveResponder(groupId);
    return responderUuid === sessionUuid;
  }

  invalidateGroup(groupId: string | null | undefined): void {
    if (!groupId) {
      return;
    }
    this.cache.delete(groupId);
  }

  invalidateAll(): void {
    this.cache.clear();
  }
}

export function generateResponseId(length: number = 6): string {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += ID_ALPHABET[randomInt(0, ID_ALPHABET.length)];
  }
  return out;
}

export function formatLineResponse(body: string, responseId: string = generateResponseId()): string {
  const cleanBody = body.replace(/\s+$/, '');
  return cleanBody.length > 0 ? `${cleanBody}\nid:[${responseId}]` : `id:[${responseId}]`;
}

function findSplitIndex(text: string, maxChunkLen: number): number {
  if (text.length <= maxChunkLen) {
    return text.length;
  }
  const minPreferred = Math.floor(maxChunkLen * 0.5);
  const newlinePos = text.lastIndexOf('\n', maxChunkLen);
  if (newlinePos >= minPreferred) {
    return newlinePos + 1;
  }
  const spacePos = text.lastIndexOf(' ', maxChunkLen);
  if (spacePos >= minPreferred) {
    return spacePos + 1;
  }
  return maxChunkLen;
}

export function splitLineMessage(
  body: string,
  maxLength: number = MAX_LINE_MESSAGE_LENGTH,
  responseId: string = generateResponseId()
): string[] {
  const suffix = `\nid:[${responseId}]`;
  const maxBodyLength = maxLength - suffix.length;
  if (maxBodyLength <= 0) {
    throw new RangeError(`maxLength must exceed suffix length (${suffix.length})`);
  }

  const trimmed = body.replace(/\s+$/, '');
  if (trimmed.length === 0) {
    return [`id:[${responseId}]`];
  }

  if (trimmed.length <= maxBodyLength) {
    return [`${trimmed}${suffix}`];
  }

  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < trimmed.length) {
    const remaining = trimmed.slice(cursor);
    if (remaining.length <= maxBodyLength) {
      chunks.push(`${remaining}${suffix}`);
      break;
    }
    const splitAt = findSplitIndex(remaining, maxBodyLength);
    const slice = remaining.slice(0, splitAt).replace(/\s+$/, '');
    const chunkBody = slice.length > 0 ? slice : remaining.slice(0, maxBodyLength);
    chunks.push(`${chunkBody}${suffix}`);
    cursor += slice.length > 0 ? splitAt : maxBodyLength;
  }

  return chunks;
}

export type OverflowStrategy = 'split' | 'file' | 'split_then_file';

export interface SendFormattedResponseOptions {
  client: ILineClient;
  to: string;
  body: string;
  throttler?: SendThrottler;
  recordSentMessageId?: (messageId: string) => void;
  maxLength?: number;
  overflowStrategy?: OverflowStrategy;
  maxSplitChunks?: number;
  filename?: string;
  responseId?: string;
}

export interface SendFormattedResponseResult {
  mode: 'single' | 'split' | 'file';
  messageIds: string[];
  responseId: string;
}

async function runWithOptionalThrottle<T>(
  throttler: SendThrottler | undefined,
  fn: () => Promise<T>
): Promise<T> {
  if (throttler) {
    return throttler.schedule(fn);
  }
  return fn();
}

export async function sendFormattedLineResponse(
  options: SendFormattedResponseOptions
): Promise<SendFormattedResponseResult> {
  const maxLength = options.maxLength ?? MAX_LINE_MESSAGE_LENGTH;
  const responseId = options.responseId ?? generateResponseId();
  const overflowStrategy = options.overflowStrategy ?? 'split_then_file';
  const maxSplitChunks = Math.max(1, options.maxSplitChunks ?? 3);

  const singleText = formatLineResponse(options.body, responseId);
  if (singleText.length <= maxLength) {
    const res = await runWithOptionalThrottle(options.throttler, () =>
      options.client.sendMessage(options.to, singleText)
    );
    if (res.id) {
      options.recordSentMessageId?.(res.id);
    }
    return {
      mode: 'single',
      messageIds: res.id ? [res.id] : [],
      responseId,
    };
  }

  const chunks = splitLineMessage(options.body, maxLength, responseId);
  const shouldUseFile =
    overflowStrategy === 'file' ||
    (overflowStrategy === 'split_then_file' && chunks.length > maxSplitChunks);

  if (shouldUseFile) {
    try {
      const filename = options.filename ?? `response-${responseId}.txt`;
      const res = await runWithOptionalThrottle(options.throttler, () =>
        options.client.sendTextFile(options.to, filename, singleText)
      );
      if (res.id) {
        options.recordSentMessageId?.(res.id);
      }
      return {
        mode: 'file',
        messageIds: res.id ? [res.id] : [],
        responseId,
      };
    } catch {
      return sendChunksSequentially(options, chunks, responseId);
    }
  }

  return sendChunksSequentially(options, chunks, responseId);
}

async function sendChunksSequentially(
  options: SendFormattedResponseOptions,
  chunks: string[],
  responseId: string
): Promise<SendFormattedResponseResult> {
  const messageIds: string[] = [];
  for (const chunk of chunks) {
    const res = await runWithOptionalThrottle(options.throttler, () =>
      options.client.sendMessage(options.to, chunk)
    );
    if (res.id) {
      options.recordSentMessageId?.(res.id);
      messageIds.push(res.id);
    }
  }
  return {
    mode: 'split',
    messageIds,
    responseId,
  };
}
