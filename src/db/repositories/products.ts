import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../database.js';
import type { ProductKind, ProductRecord } from '../types.js';
import { AUTOCOMPLETE_LIMIT, buildContainsLikePattern } from './shared.js';

export interface CreateProductInput {
  productId?: string;
  name: string;
  kind: ProductKind;
  priceJpy: number;
  grantRole?: string | null;
  grantMaxGroups?: number;
  grantDurationDays?: number | null;
  discordRoleId?: string | null;
  isActive?: boolean;
  createdAt?: number;
}

const PRODUCT_COLUMNS = `
  product_id, name, kind, price_jpy, grant_role,
  grant_max_groups, grant_duration_days, discord_role_id,
  is_active, created_at
`;

export class ProductsRepository {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  createProduct(input: CreateProductInput): ProductRecord {
    const productId = input.productId ?? randomUUID();
    const createdAt = input.createdAt ?? Date.now();
    const isActive = input.isActive === false ? 0 : 1;

    this.db
      .prepare(
        `INSERT INTO products (
           product_id, name, kind, price_jpy, grant_role,
           grant_max_groups, grant_duration_days, discord_role_id,
           is_active, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        productId,
        input.name,
        input.kind,
        input.priceJpy,
        input.grantRole ?? null,
        input.grantMaxGroups ?? 1,
        input.grantDurationDays ?? null,
        input.discordRoleId ?? null,
        isActive,
        createdAt
      );

    const created = this.getProduct(productId);
    if (!created) {
      throw new Error(`Failed to load created product ${productId}`);
    }
    return created;
  }

  updateProductPrice(productId: string, priceJpy: number): boolean {
    const info = this.db
      .prepare('UPDATE products SET price_jpy = ? WHERE product_id = ?')
      .run(priceJpy, productId);
    return info.changes > 0;
  }

  toggleProduct(productId: string, isActive?: boolean): ProductRecord | null {
    if (isActive === undefined) {
      const info = this.db
        .prepare('UPDATE products SET is_active = CASE WHEN is_active = 1 THEN 0 ELSE 1 END WHERE product_id = ?')
        .run(productId);
      if (info.changes === 0) {
        return null;
      }
      return this.getProduct(productId);
    }

    const info = this.db
      .prepare('UPDATE products SET is_active = ? WHERE product_id = ?')
      .run(isActive ? 1 : 0, productId);
    if (info.changes === 0) {
      return null;
    }
    return this.getProduct(productId);
  }

  getProduct(productId: string): ProductRecord | null {
    const row = this.db
      .prepare(`SELECT ${PRODUCT_COLUMNS} FROM products WHERE product_id = ?`)
      .get(productId) as ProductRecord | undefined;
    return row ?? null;
  }

  listActiveProducts(): ProductRecord[] {
    return this.db
      .prepare(`SELECT ${PRODUCT_COLUMNS} FROM products WHERE is_active = 1 ORDER BY created_at ASC`)
      .all() as ProductRecord[];
  }

  listAllProducts(): ProductRecord[] {
    return this.db
      .prepare(`SELECT ${PRODUCT_COLUMNS} FROM products ORDER BY created_at ASC`)
      .all() as ProductRecord[];
  }

  autocompleteProducts(query: string, activeOnly: boolean = true): ProductRecord[] {
    const pattern = buildContainsLikePattern(query);
    const activeClause = activeOnly ? 'is_active = 1 AND ' : '';
    return this.db
      .prepare(
        `SELECT ${PRODUCT_COLUMNS}
         FROM products
         WHERE ${activeClause}(name LIKE ? ESCAPE '\\' OR product_id LIKE ? ESCAPE '\\')
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(pattern, pattern, AUTOCOMPLETE_LIMIT) as ProductRecord[];
  }
}
