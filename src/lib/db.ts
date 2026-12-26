/**
 * BUBBLE Emoji Cloud - D1 database helpers.
 */

import type { PaginationMeta } from "../types";

export const sql = String.raw;

/** Execute a D1 statement and return the first row's first column. */
export async function firstValue(db: D1Database, stmt: string, ...params: unknown[]): Promise<unknown> {
  const res = await db.prepare(stmt).bind(...params).first();
  if (!res) return null;
  return res[Object.keys(res)[0]];
}

/** Execute and return the first row as a record, or null. */
export async function firstRow(
  db: D1Database,
  stmt: string,
  ...params: unknown[]
): Promise<Record<string, unknown> | null> {
  return db.prepare(stmt).bind(...params).first<Record<string, unknown>>();
}

/** Execute and return all rows. */
export async function allRows(
  db: D1Database,
  stmt: string,
  ...params: unknown[]
): Promise<Record<string, unknown>[]> {
  const res = await db.prepare(stmt).bind(...params).all<Record<string, unknown>>();
  return res.results;
}

/** Execute a write statement. */
export async function execWrite(
  db: D1Database,
  stmt: string,
  ...params: unknown[]
): Promise<D1Result> {
  return db.prepare(stmt).bind(...params).run();
}

/** Run multiple statements in a batch. */
export async function batch(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  if (statements.length === 0) return;
  await db.batch(statements);
}

/** Generate a ULID-like identifier (timestamp + random). */
export function makeId(): string {
  const ts = Date.now().toString(36);
  const rand = crypto
    .getRandomValues(new Uint8Array(10))
    .reduce((s, b) => s + b.toString(16).padStart(2, "0"), "");
  return `${ts}${rand}`;
}

export interface PaginationOptions {
  page: number;
  pageSize: number;
}

export function normalizePagination(
  page: string | number | undefined,
  pageSize: string | number | undefined,
  maxPageSize = 100
): PaginationOptions {
  const p = Math.max(1, Math.floor(Number(page) || 1));
  const ps = Math.min(maxPageSize, Math.max(1, Math.floor(Number(pageSize) || 20)));
  return { page: p, pageSize: ps };
}

export function paginationMeta(total: number, opts: PaginationOptions): PaginationMeta {
  const totalPages = Math.ceil(total / opts.pageSize) || 1;
  return {
    page: opts.page,
    page_size: opts.pageSize,
    total,
    total_pages: totalPages,
    has_next: opts.page < totalPages,
    has_prev: opts.page > 1,
  };
}
