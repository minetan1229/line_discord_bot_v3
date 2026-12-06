import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../database.js';
import type { OrderRecord, OrderStatus, ProductKind, SessionRecord } from '../types.js';
import { AUTOCOMPLETE_LIMIT, buildContainsLikePattern, FIVE_MINUTES_MS } from './shared.js';

export interface CreateOrderInput {
  orderId?: string;
  buyerDiscordId: string;
  productId?: string | null;
  subscriptionId?: string | null;
  amountJpy: number;
  paypayLinkId: string;
  kind?: ProductKind;
  reserveTtlMs?: number;
  now?: number;
}

export interface CreateOrderResult {
  order: OrderRecord;
  session: SessionRecord | null;
}

export interface SwapStockResult {
  order: OrderRecord;
  newSession: SessionRecord | null;
}

export interface RefundLockResult {
  locked: boolean;
  previousStatus: OrderStatus | null;
  order: OrderRecord | null;
}

const ORDER_COLUMNS = `
  order_id, buyer_discord_id, product_id, subscription_id,
  amount_jpy, paypay_link_id, session_uuid, private_channel_id,
  status, created_at, completed_at
`;

const SESSION_COLUMNS = `
  uuid, mid, display_name, auth_token_enc, password_enc,
  purpose, type, device, status, paused_reason, reserved_until,
  owner_discord_id, group_id, priority, last_op_revision,
  login_count, last_login_at, created_at
`;

export class OrdersRepository {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  private reserveNextStockInTx(reservedUntil: number): SessionRecord | null {
    const candidate = this.db
      .prepare(
        `SELECT uuid
         FROM sessions
         WHERE group_id IS NULL
           AND purpose = 'stock'
           AND status = 'stock'
           AND owner_discord_id IS NULL
         ORDER BY created_at ASC
         LIMIT 1`
      )
      .get() as { uuid: string } | undefined;

    if (!candidate) {
      return null;
    }

    const updateInfo = this.db
      .prepare(
        `UPDATE sessions
         SET status = 'reserved', reserved_until = ?
         WHERE uuid = ? AND status = 'stock'`
      )
      .run(reservedUntil, candidate.uuid);

    if (updateInfo.changes === 0) {
      return null;
    }

    const row = this.db
      .prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE uuid = ?`)
      .get(candidate.uuid) as SessionRecord | undefined;
    return row ?? null;
  }

  createOrderWithStockReservation(input: CreateOrderInput): CreateOrderResult {
    const createTx = this.db.transaction((params: CreateOrderInput): CreateOrderResult => {
      const now = params.now ?? Date.now();
      const orderId = params.orderId ?? randomUUID();
      const reserveTtlMs = params.reserveTtlMs ?? FIVE_MINUTES_MS;

      let resolvedKind = params.kind;
      if (!resolvedKind && params.productId) {
        const productRow = this.db
          .prepare('SELECT kind FROM products WHERE product_id = ?')
          .get(params.productId) as { kind: ProductKind } | undefined;
        if (!productRow) {
          throw new Error(`Product not found: ${params.productId}`);
        }
        resolvedKind = productRow.kind;
      }

      let reservedSession: SessionRecord | null = null;
      if (resolvedKind === 'line_account') {
        reservedSession = this.reserveNextStockInTx(now + reserveTtlMs);
        if (!reservedSession) {
          throw new Error('No available stock sessions');
        }
      }

      this.db
        .prepare(
          `INSERT INTO orders (
             order_id, buyer_discord_id, product_id, subscription_id,
             amount_jpy, paypay_link_id, session_uuid, private_channel_id,
             status, created_at, completed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'verifying', ?, NULL)`
        )
        .run(
          orderId,
          params.buyerDiscordId,
          params.productId ?? null,
          params.subscriptionId ?? null,
          params.amountJpy,
          params.paypayLinkId,
          reservedSession ? reservedSession.uuid : null,
          now
        );

      const order = this.getOrder(orderId);
      if (!order) {
        throw new Error(`Failed to load created order ${orderId}`);
      }
      return { order, session: reservedSession };
    }).immediate;

    return createTx(input);
  }

  markOrderPaid(orderId: string): OrderRecord | null {
    const info = this.db
      .prepare("UPDATE orders SET status = 'paid' WHERE order_id = ?")
      .run(orderId);
    if (info.changes === 0) {
      return null;
    }
    return this.getOrder(orderId);
  }

  markOrderDelivering(orderId: string, privateChannelId?: string | null): OrderRecord | null {
    const info = this.db
      .prepare(
        `UPDATE orders
         SET status = 'delivering',
             private_channel_id = COALESCE(?, private_channel_id)
         WHERE order_id = ?`
      )
      .run(privateChannelId ?? null, orderId);
    if (info.changes === 0) {
      return null;
    }
    return this.getOrder(orderId);
  }

  swapBrokenStockForOrder(
    orderId: string,
    failedState: 'ban' | 'expired',
    reserveTtlMs: number = FIVE_MINUTES_MS,
    now: number = Date.now()
  ): SwapStockResult {
    const swapTx = this.db.transaction((): SwapStockResult => {
      const order = this.getOrder(orderId);
      if (!order) {
        throw new Error(`Order not found: ${orderId}`);
      }

      if (order.session_uuid) {
        this.db
          .prepare(
            `UPDATE sessions
             SET status = ?, reserved_until = NULL, paused_reason = NULL
             WHERE uuid = ?`
          )
          .run(failedState, order.session_uuid);
      }

      const nextSession = this.reserveNextStockInTx(now + reserveTtlMs);
      if (nextSession) {
        this.db
          .prepare('UPDATE orders SET session_uuid = ? WHERE order_id = ?')
          .run(nextSession.uuid, orderId);
      } else {
        this.db
          .prepare("UPDATE orders SET session_uuid = NULL, status = 'refund_pending' WHERE order_id = ?")
          .run(orderId);
      }

      const updatedOrder = this.getOrder(orderId);
      if (!updatedOrder) {
        throw new Error(`Failed to reload order ${orderId}`);
      }
      return { order: updatedOrder, newSession: nextSession };
    }).immediate;

    return swapTx();
  }

  completeOrder(orderId: string, now: number = Date.now()): OrderRecord | null {
    const completeTx = this.db.transaction((): OrderRecord | null => {
      const order = this.getOrder(orderId);
      if (!order) {
        return null;
      }

      if (order.session_uuid) {
        this.db
          .prepare(
            `UPDATE sessions
             SET status = 'sold', reserved_until = NULL, paused_reason = NULL
             WHERE uuid = ?`
          )
          .run(order.session_uuid);
      }

      this.db
        .prepare("UPDATE orders SET status = 'completed', completed_at = ? WHERE order_id = ?")
        .run(now, orderId);

      return this.getOrder(orderId);
    }).immediate;

    return completeTx();
  }

  rollbackFailedOrder(orderId: string): OrderRecord | null {
    const rollbackTx = this.db.transaction((): OrderRecord | null => {
      const order = this.getOrder(orderId);
      if (!order) {
        return null;
      }

      if (order.session_uuid) {
        this.db
          .prepare(
            `UPDATE sessions
             SET status = 'stock', reserved_until = NULL
             WHERE uuid = ? AND status = 'reserved'`
          )
          .run(order.session_uuid);
      }

      this.db
        .prepare("UPDATE orders SET status = 'failed' WHERE order_id = ?")
        .run(orderId);

      return this.getOrder(orderId);
    }).immediate;

    return rollbackTx();
  }

  lockOrderForRefund(orderId: string): RefundLockResult {
    const lockTx = this.db.transaction((): RefundLockResult => {
      const order = this.getOrder(orderId);
      if (!order) {
        return { locked: false, previousStatus: null, order: null };
      }
      if (order.status === 'refunded') {
        return { locked: false, previousStatus: 'refunded', order };
      }

      const info = this.db
        .prepare("UPDATE orders SET status = 'refunded' WHERE order_id = ? AND status != 'refunded'")
        .run(orderId);
      if (info.changes === 0) {
        return { locked: false, previousStatus: order.status, order: this.getOrder(orderId) };
      }

      return {
        locked: true,
        previousStatus: order.status,
        order: this.getOrder(orderId),
      };
    }).immediate;

    return lockTx();
  }

  markOrderRefunded(orderId: string, now: number = Date.now()): OrderRecord | null {
    const info = this.db
      .prepare(
        `UPDATE orders
         SET status = 'refunded', completed_at = COALESCE(completed_at, ?)
         WHERE order_id = ?`
      )
      .run(now, orderId);
    if (info.changes === 0) {
      return null;
    }
    return this.getOrder(orderId);
  }

  rollbackRefundLock(orderId: string, previousStatus: OrderStatus): OrderRecord | null {
    const info = this.db
      .prepare("UPDATE orders SET status = ? WHERE order_id = ? AND status = 'refunded'")
      .run(previousStatus, orderId);
    if (info.changes === 0) {
      return null;
    }
    return this.getOrder(orderId);
  }

  getOrder(orderId: string): OrderRecord | null {
    const row = this.db
      .prepare(`SELECT ${ORDER_COLUMNS} FROM orders WHERE order_id = ?`)
      .get(orderId) as OrderRecord | undefined;
    return row ?? null;
  }

  getOrderByPayPayLinkId(paypayLinkId: string): OrderRecord | null {
    const row = this.db
      .prepare(`SELECT ${ORDER_COLUMNS} FROM orders WHERE paypay_link_id = ?`)
      .get(paypayLinkId) as OrderRecord | undefined;
    return row ?? null;
  }

  listOrdersByBuyer(buyerDiscordId: string): OrderRecord[] {
    return this.db
      .prepare(`SELECT ${ORDER_COLUMNS} FROM orders WHERE buyer_discord_id = ? ORDER BY created_at DESC`)
      .all(buyerDiscordId) as OrderRecord[];
  }

  listDeliveringOrders(): OrderRecord[] {
    return this.db
      .prepare(`SELECT ${ORDER_COLUMNS} FROM orders WHERE status = 'delivering' ORDER BY created_at ASC`)
      .all() as OrderRecord[];
  }

  autocompleteOrders(query: string, buyerDiscordId?: string): OrderRecord[] {
    const pattern = buildContainsLikePattern(query);
    if (buyerDiscordId !== undefined) {
      return this.db
        .prepare(
          `SELECT ${ORDER_COLUMNS}
           FROM orders
           WHERE buyer_discord_id = ?
             AND (order_id LIKE ? ESCAPE '\\' OR COALESCE(paypay_link_id, '') LIKE ? ESCAPE '\\')
           ORDER BY created_at DESC
           LIMIT ?`
        )
        .all(buyerDiscordId, pattern, pattern, AUTOCOMPLETE_LIMIT) as OrderRecord[];
    }

    return this.db
      .prepare(
        `SELECT ${ORDER_COLUMNS}
         FROM orders
         WHERE (order_id LIKE ? ESCAPE '\\' OR COALESCE(paypay_link_id, '') LIKE ? ESCAPE '\\' OR buyer_discord_id LIKE ? ESCAPE '\\')
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(pattern, pattern, pattern, AUTOCOMPLETE_LIMIT) as OrderRecord[];
  }
}
