import { UndiciFivesimTransport } from './transport.js';
import {
  FIVESIM_BASE_URL,
  FIVESIM_COUNTRY,
  FIVESIM_DEFAULT_OPERATOR,
  FIVESIM_DEFAULT_PRODUCT,
  FivesimBalanceError,
  FivesimError,
  FivesimNoPhonesError,
  type FivesimBalance,
  type FivesimHongKongStatus,
  type FivesimOperatorPrice,
  type FivesimOrder,
  type FivesimSmsMessage,
  type FivesimTransportResponse,
  type IFivesimClient,
  type IFivesimTransport,
} from './types.js';

export interface FivesimClientOptions {
  apiKey?: string;
  baseUrl?: string;
  defaultOperator?: string;
  defaultProduct?: string;
  timeoutMs?: number;
  transport?: IFivesimTransport;
}

const VALID_SEGMENT_PATTERN = /^[a-zA-Z0-9_-]+$/;

function sanitizeSegment(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed || !VALID_SEGMENT_PATTERN.test(trimmed)) {
    throw new FivesimError(`Invalid 5sim ${fieldName}: "${value}"`, {
      code: 'INVALID_ARGUMENT',
      isTransient: false,
    });
  }
  return trimmed;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function parseSmsList(rawSms: unknown): FivesimSmsMessage[] {
  if (!Array.isArray(rawSms)) {
    return [];
  }
  return rawSms.map((item) => {
    const obj = asRecord(item);
    const idVal = obj.id;
    const id = typeof idVal === 'number' || typeof idVal === 'string' ? idVal : null;
    return {
      id,
      createdAt: asString(obj.created_at),
      date: asString(obj.date),
      sender: asString(obj.sender),
      text: asString(obj.text),
      code: asString(obj.code),
    };
  });
}

function normalizeOrder(raw: Record<string, unknown>): FivesimOrder {
  const id = asNumber(raw.id, -1);
  if (id <= 0) {
    throw new FivesimError('Malformed 5sim order response: missing order id', {
      code: 'MALFORMED_RESPONSE',
      raw,
    });
  }

  return {
    id,
    phone: asString(raw.phone),
    operator: asString(raw.operator),
    product: asString(raw.product),
    price: asNumber(raw.price, 0),
    status: asString(raw.status, 'UNKNOWN').toUpperCase(),
    expires: asString(raw.expires),
    sms: parseSmsList(raw.sms),
    createdAt: asString(raw.created_at),
    country: asString(raw.country, FIVESIM_COUNTRY),
    raw,
  };
}

function classifyTextError(text: string, status: number): FivesimError {
  const lower = text.trim().toLowerCase();
  if (lower.includes('no free phones')) {
    return new FivesimNoPhonesError(text.trim(), text);
  }
  if (lower.includes('not enough user balance') || lower.includes('not enough balance')) {
    return new FivesimBalanceError(text.trim(), text);
  }
  return new FivesimError(text.trim() || `5sim API failed with status ${status}`, {
    code: 'API_ERROR',
    status,
    isTransient: status >= 500 || status === 429,
    raw: text,
  });
}

export function extractSmsCode(order: FivesimOrder): string | null {
  for (const sms of order.sms) {
    const direct = sms.code.trim();
    if (direct.length > 0) {
      return direct;
    }
    const textMatch = sms.text.match(/\b(\d{4,8})\b/);
    if (textMatch && textMatch[1]) {
      return textMatch[1];
    }
  }
  return null;
}

export class FivesimClient implements IFivesimClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly defaultOperator: string;
  private readonly defaultProduct: string;
  private readonly timeoutMs: number;
  private readonly transport: IFivesimTransport;

  constructor(options: FivesimClientOptions = {}) {
    this.apiKey = (options.apiKey ?? '').trim();
    this.baseUrl = (options.baseUrl ?? FIVESIM_BASE_URL).replace(/\/+$/, '');
    this.defaultOperator = sanitizeSegment(
      options.defaultOperator ?? FIVESIM_DEFAULT_OPERATOR,
      'operator',
    );
    this.defaultProduct = sanitizeSegment(
      options.defaultProduct ?? FIVESIM_DEFAULT_PRODUCT,
      'product',
    );
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.transport = options.transport ?? new UndiciFivesimTransport({ defaultTimeoutMs: this.timeoutMs });
  }

  private requireApiKey(): string {
    if (!this.apiKey) {
      throw new FivesimError('5sim API key is not configured', {
        code: 'MISSING_API_KEY',
        isTransient: false,
      });
    }
    return this.apiKey;
  }

  private parseResponse(response: FivesimTransportResponse): Record<string, unknown> {
    const trimmed = response.body.trim();
    if (!trimmed) {
      throw new FivesimError(`5sim returned empty response body (HTTP ${response.status})`, {
        code: 'EMPTY_RESPONSE',
        status: response.status,
        isTransient: response.status >= 500,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw classifyTextError(trimmed, response.status);
    }

    const record = asRecord(parsed);
    if (response.status >= 400) {
      const msg =
        asString(record.message) ||
        asString(record.error) ||
        asString(record.detail) ||
        trimmed;
      const err = classifyTextError(msg, response.status);
      if (err instanceof FivesimNoPhonesError || err instanceof FivesimBalanceError) {
        throw err;
      }
      throw new FivesimError(msg, {
        code: 'API_ERROR',
        status: response.status,
        isTransient: response.status >= 500 || response.status === 429,
        raw: record,
      });
    }

    if (typeof record.error === 'string' && record.error.length > 0) {
      throw classifyTextError(record.error, response.status);
    }

    return record;
  }

  private async requestJson(
    path: string,
    authenticated: boolean,
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      accept: 'application/json',
    };
    if (authenticated) {
      headers.authorization = `Bearer ${this.requireApiKey()}`;
    }

    const response = await this.transport.request({
      method: 'GET',
      url: `${this.baseUrl}${path}`,
      headers,
      timeoutMs: this.timeoutMs,
    });
    return this.parseResponse(response);
  }

  async getBalance(): Promise<FivesimBalance> {
    const raw = await this.requestJson('/user/profile', true);
    return {
      id: asNumber(raw.id, 0),
      email: asString(raw.email),
      balance: asNumber(raw.balance, 0),
      frozenBalance: asNumber(raw.frozen_balance ?? raw.frozen, 0),
      rating: asNumber(raw.rating, 0),
      raw,
    };
  }

  async getHongKongStatus(
    operator: string = this.defaultOperator,
    product: string = this.defaultProduct,
  ): Promise<FivesimHongKongStatus> {
    const op = sanitizeSegment(operator, 'operator');
    const prod = sanitizeSegment(product, 'product');
    const raw = await this.requestJson(
      `/guest/prices?country=${FIVESIM_COUNTRY}&product=${encodeURIComponent(prod)}`,
      false,
    );

    const countryMap = asRecord(raw[FIVESIM_COUNTRY]);
    const operators: FivesimOperatorPrice[] = [];

    for (const [opName, productMapRaw] of Object.entries(countryMap)) {
      if (op !== 'any' && opName !== op) {
        continue;
      }
      const productMap = asRecord(productMapRaw);
      const item = asRecord(productMap[prod]);
      if (Object.keys(item).length === 0) {
        continue;
      }
      const cost = asNumber(item.cost ?? item.Price, 0);
      const count = asNumber(item.count ?? item.Qty, 0);
      const rate = typeof item.rate === 'number' ? item.rate : null;
      operators.push({
        operator: opName,
        cost,
        count,
        rate,
      });
    }

    operators.sort((a, b) => a.cost - b.cost || a.operator.localeCompare(b.operator));

    let totalCount = 0;
    let minCost: number | null = null;
    let maxCost: number | null = null;

    for (const entry of operators) {
      totalCount += entry.count;
      if (entry.count > 0) {
        minCost = minCost === null ? entry.cost : Math.min(minCost, entry.cost);
        maxCost = maxCost === null ? entry.cost : Math.max(maxCost, entry.cost);
      }
    }

    if (minCost === null && operators.length > 0) {
      minCost = Math.min(...operators.map((o) => o.cost));
      maxCost = Math.max(...operators.map((o) => o.cost));
    }

    return {
      country: FIVESIM_COUNTRY,
      operator: op,
      product: prod,
      totalCount,
      minCost,
      maxCost,
      operators,
      raw,
    };
  }

  async buyActivationNumber(
    operator: string = this.defaultOperator,
    product: string = this.defaultProduct,
  ): Promise<FivesimOrder> {
    const op = sanitizeSegment(operator, 'operator');
    const prod = sanitizeSegment(product, 'product');
    const raw = await this.requestJson(
      `/user/buy/activation/${FIVESIM_COUNTRY}/${encodeURIComponent(op)}/${encodeURIComponent(prod)}`,
      true,
    );
    return normalizeOrder(raw);
  }

  async checkOrder(orderId: number): Promise<FivesimOrder> {
    const raw = await this.requestJson(`/user/check/${Math.trunc(orderId)}`, true);
    return normalizeOrder(raw);
  }

  async finishOrder(orderId: number): Promise<FivesimOrder> {
    const raw = await this.requestJson(`/user/finish/${Math.trunc(orderId)}`, true);
    return normalizeOrder(raw);
  }

  async cancelOrder(orderId: number): Promise<FivesimOrder> {
    const raw = await this.requestJson(`/user/cancel/${Math.trunc(orderId)}`, true);
    return normalizeOrder(raw);
  }

  async banOrder(orderId: number): Promise<FivesimOrder> {
    const raw = await this.requestJson(`/user/ban/${Math.trunc(orderId)}`, true);
    return normalizeOrder(raw);
  }
}
