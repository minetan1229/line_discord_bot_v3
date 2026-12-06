export interface CooldownCheckResult {
  allowed: boolean;
  retryAfterMs: number;
}

export class CooldownGuard {
  private readonly cooldownEntries = new Map<string, number>();
  private readonly rollingWindows = new Map<string, number[]>();
  private readonly now: () => number;
  private readonly cleanupIntervalMs: number;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: { now?: () => number; cleanupIntervalMs?: number } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.cleanupIntervalMs = options.cleanupIntervalMs ?? 60_000;
  }

  startAutoCleanup(): void {
    if (this.cleanupTimer) {
      return;
    }
    this.cleanupTimer = setInterval(() => {
      this.cleanup();
    }, this.cleanupIntervalMs);
    this.cleanupTimer.unref();
  }

  stopAutoCleanup(): void {
    if (!this.cleanupTimer) {
      return;
    }
    clearInterval(this.cleanupTimer);
    this.cleanupTimer = null;
  }

  checkCooldown(key: string, cooldownMs: number): CooldownCheckResult {
    if (cooldownMs <= 0) {
      return { allowed: true, retryAfterMs: 0 };
    }
    const current = this.now();
    const expiresAt = this.cooldownEntries.get(key);
    if (expiresAt !== undefined && expiresAt > current) {
      return {
        allowed: false,
        retryAfterMs: expiresAt - current,
      };
    }
    this.cooldownEntries.set(key, current + cooldownMs);
    return { allowed: true, retryAfterMs: 0 };
  }

  checkRollingLimit(key: string, maxRequests: number, windowMs: number): CooldownCheckResult {
    const current = this.now();
    const cutoff = current - windowMs;
    const existing = this.rollingWindows.get(key) ?? [];
    const active = existing.filter((ts) => ts > cutoff);
    if (active.length >= maxRequests) {
      this.rollingWindows.set(key, active);
      const oldest = active[0] ?? current;
      return {
        allowed: false,
        retryAfterMs: Math.max(1, oldest + windowMs - current),
      };
    }
    active.push(current);
    this.rollingWindows.set(key, active);
    return { allowed: true, retryAfterMs: 0 };
  }

  cleanup(maxWindowMs: number = 60_000): number {
    const current = this.now();
    let removed = 0;

    for (const [key, expiresAt] of this.cooldownEntries.entries()) {
      if (expiresAt <= current) {
        this.cooldownEntries.delete(key);
        removed++;
      }
    }

    const cutoff = current - maxWindowMs;
    for (const [key, timestamps] of this.rollingWindows.entries()) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.rollingWindows.delete(key);
        removed++;
      } else {
        this.rollingWindows.set(key, active);
      }
    }

    return removed;
  }

  getEntryCount(): number {
    return this.cooldownEntries.size + this.rollingWindows.size;
  }
}

export class InFlightLock {
  private readonly activeKeys = new Set<string>();

  isLocked(key: string): boolean {
    return this.activeKeys.has(key);
  }

  tryAcquire(key: string): boolean {
    if (this.activeKeys.has(key)) {
      return false;
    }
    this.activeKeys.add(key);
    return true;
  }

  release(key: string): void {
    this.activeKeys.delete(key);
  }

  async run<T>(key: string, task: () => Promise<T>): Promise<{ acquired: true; value: T } | { acquired: false }> {
    if (!this.tryAcquire(key)) {
      return { acquired: false };
    }
    try {
      const value = await task();
      return { acquired: true, value };
    } finally {
      this.release(key);
    }
  }

  getActiveCount(): number {
    return this.activeKeys.size;
  }
}

export class AsyncSemaphore {
  private readonly maxConcurrent: number;
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(maxConcurrent: number) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
  }

  get activeCount(): number {
    return this.active;
  }

  get queuedCount(): number {
    return this.waiters.length;
  }

  async acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(() => {
        this.active++;
        resolve();
      });
    });
  }

  release(): void {
    if (this.active > 0) {
      this.active--;
    }
    const next = this.waiters.shift();
    if (next) {
      next();
    }
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.release();
    }
  }
}
