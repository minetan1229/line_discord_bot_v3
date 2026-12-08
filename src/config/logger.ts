import fs from 'node:fs';
import path from 'node:path';

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

export interface AppLoggerOptions {
  logDir: string;
  fileEnabled?: boolean;
  consoleEnabled?: boolean;
  debugEnabled?: boolean;
  now?: () => number;
}

const REDACTED_KEYS = new Set([
  'authtoken',
  'auth_token',
  'authtokenenc',
  'auth_token_enc',
  'password',
  'passwordenc',
  'password_enc',
  'apikey',
  'api_key',
  'fivesimapikey',
  'fivesim_api_key_enc',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'masterkey',
  'master_encryption_key',
  'authkey',
  'cert',
  'qrcert',
  'paypaysessionenc',
  'paypay_session_enc',
]);

function sanitizeValue(value: unknown, depth: number): unknown {
  if (depth > 5) {
    return '[max-depth]';
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
    };
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `[bytes:${value.byteLength}]`;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (REDACTED_KEYS.has(k.toLowerCase())) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeValue(v, depth + 1);
      }
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 2000) {
    return `${value.slice(0, 2000)}...(truncated ${value.length} chars)`;
  }
  return value;
}

export function sanitizeLogMeta(meta?: Record<string, unknown>): string {
  if (!meta) {
    return '';
  }
  try {
    return JSON.stringify(sanitizeValue(meta, 0));
  } catch {
    return '{"error":"unserializable_meta"}';
  }
}

export class AppLogger {
  private readonly logDir: string;
  private readonly fileEnabled: boolean;
  private readonly consoleEnabled: boolean;
  private readonly debugEnabled: boolean;
  private readonly now: () => number;
  private dirEnsured = false;

  constructor(options: AppLoggerOptions) {
    this.logDir = path.resolve(options.logDir);
    this.fileEnabled = options.fileEnabled ?? true;
    this.consoleEnabled = options.consoleEnabled ?? true;
    this.debugEnabled = options.debugEnabled ?? false;
    this.now = options.now ?? (() => Date.now());
  }

  isDebugEnabled(): boolean {
    return this.debugEnabled;
  }

  log(level: LogLevel, scope: string, message: string, meta?: Record<string, unknown>): void {
    if (level === 'DEBUG' && !this.debugEnabled) {
      return;
    }

    const ts = new Date(this.now()).toISOString();
    const metaJson = sanitizeLogMeta(meta);
    const line = metaJson
      ? `[${ts}] [${level}] [${scope}] ${message} | ${metaJson}`
      : `[${ts}] [${level}] [${scope}] ${message}`;

    if (this.consoleEnabled) {
      if (level === 'ERROR') {
        console.error(line);
      } else if (level === 'WARN') {
        console.warn(line);
      } else {
        console.log(line);
      }
    }

    if (this.fileEnabled) {
      try {
        if (!this.dirEnsured) {
          fs.mkdirSync(this.logDir, { recursive: true });
          this.dirEnsured = true;
        }
        const dateStamp = ts.slice(0, 10);
        const filePath = path.join(this.logDir, `bot-${dateStamp}.log`);
        fs.appendFileSync(filePath, `${line}\n`, 'utf8');
      } catch (err) {
        if (this.consoleEnabled) {
          console.error(
            `[${ts}] [ERROR] [logger] Failed writing log file: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }

  debug(scope: string, message: string, meta?: Record<string, unknown>): void {
    this.log('DEBUG', scope, message, meta);
  }

  info(scope: string, message: string, meta?: Record<string, unknown>): void {
    this.log('INFO', scope, message, meta);
  }

  warn(scope: string, message: string, meta?: Record<string, unknown>): void {
    this.log('WARN', scope, message, meta);
  }

  error(scope: string, message: string, meta?: Record<string, unknown>): void {
    this.log('ERROR', scope, message, meta);
  }
}

export function createAppLogger(options: AppLoggerOptions): AppLogger {
  return new AppLogger(options);
}
