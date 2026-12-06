export interface TokenBucketOptions {
  capacity?: number;
  refillPerSec?: number;
  entryTtlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

interface BucketEntry {
  tokens: number;
  lastRefillAt: number;
  lastSeenAt: number;
}

export class TokenBucketLimiter {
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private readonly entryTtlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, BucketEntry>();
  private cleanupCounter = 0;

  constructor(options: TokenBucketOptions = {}) {
    this.capacity = Math.max(1, options.capacity ?? 5);
    const refillPerSec = Math.max(0.01, options.refillPerSec ?? 1);
    this.refillPerMs = refillPerSec / 1000;
    this.entryTtlMs = Math.max(1000, options.entryTtlMs ?? 60_000);
    this.maxEntries = Math.max(100, options.maxEntries ?? 10_000);
    this.now = options.now ?? (() => Date.now());
  }

  consume(key: string, cost: number = 1): boolean {
    const current = this.now();
    this.cleanupCounter++;
    if (this.cleanupCounter >= 64 || this.buckets.size > this.maxEntries) {
      this.cleanup(current);
      this.cleanupCounter = 0;
    }

    let entry = this.buckets.get(key);
    if (!entry) {
      if (this.buckets.size >= this.maxEntries) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.buckets.delete(oldestKey);
        }
      }
      entry = {
        tokens: this.capacity,
        lastRefillAt: current,
        lastSeenAt: current,
      };
      this.buckets.set(key, entry);
    } else {
      const elapsed = Math.max(0, current - entry.lastRefillAt);
      if (elapsed > 0) {
        entry.tokens = Math.min(this.capacity, entry.tokens + elapsed * this.refillPerMs);
        entry.lastRefillAt = current;
      }
      entry.lastSeenAt = current;
    }

    if (entry.tokens < cost) {
      return false;
    }
    entry.tokens -= cost;
    return true;
  }

  cleanup(now: number = this.now()): number {
    let removed = 0;
    for (const [key, entry] of this.buckets) {
      if (now - entry.lastSeenAt >= this.entryTtlMs) {
        this.buckets.delete(key);
        removed++;
      }
    }
    return removed;
  }

  get size(): number {
    return this.buckets.size;
  }

  clear(): void {
    this.buckets.clear();
  }
}

export class SendThrottler {
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  private lastSentAt = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(minIntervalMs: number = 250, now: () => number = () => Date.now()) {
    this.minIntervalMs = Math.max(0, minIntervalMs);
    this.now = now;
  }

  schedule<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.queue.then(async () => {
      if (this.minIntervalMs > 0 && this.lastSentAt > 0) {
        const waitMs = this.minIntervalMs - (this.now() - this.lastSentAt);
        if (waitMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
        }
      }
      const result = await fn();
      this.lastSentAt = this.now();
      return result;
    });

    this.queue = task.then(
      () => {},
      () => {}
    );

    return task;
  }
}
