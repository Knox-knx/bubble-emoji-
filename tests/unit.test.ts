/**
 * BUBBLE Emoji Cloud - unit tests for pure functions.
 * These run in the Node vitest environment and do not require Cloudflare bindings.
 */

import { describe, it, expect } from "vitest";
import {
  getQuotaPeriod,
  nextResetAt,
} from "../src/lib/quota";
import {
  hashPassword,
  verifyPassword,
  generateApiKey,
  verifyApiKey,
} from "../src/lib/crypto";
import {
  normalizePagination,
  paginationMeta,
} from "../src/lib/db";

function istDateTime(year: number, month: number, day: number, hour: number, minute = 0): Date {
  // Construct a Date in Asia/Kolkata (UTC+05:30) wall-clock time.
  return new Date(Date.UTC(year, month - 1, day, hour - 5, minute - 30));
}

describe("quota period (04:00 IST reset)", () => {
  it("03:59 IST belongs to the previous period", () => {
    // 2026-12-23 03:59 IST -> period started 2026-12-22 04:00 IST
    const info = getQuotaPeriod(istDateTime(2026, 12, 23, 3, 59));
    expect(info.periodId).toBe("2026-12-22");
    expect(info.hoursUntilReset).toBeGreaterThan(0);
    expect(info.hoursUntilReset).toBeLessThan(1);
  });

  it("04:00 IST starts a new period", () => {
    const info = getQuotaPeriod(istDateTime(2026, 12, 23, 4, 0));
    expect(info.periodId).toBe("2026-12-23");
    const reset = new Date(info.resetAt);
    expect(reset.getUTCHours()).toBe(22); // 04:00 IST next day = 22:30 UTC prev day? let's just check date
  });

  it("04:01 IST belongs to the new period", () => {
    const info = getQuotaPeriod(istDateTime(2026, 12, 23, 4, 1));
    expect(info.periodId).toBe("2026-12-23");
  });

  it("midnight IST (00:00) belongs to the period started previous day 04:00", () => {
    const info = getQuotaPeriod(istDateTime(2026, 12, 23, 0, 0));
    expect(info.periodId).toBe("2026-12-22");
  });

  it("period id is stable within the same period", () => {
    const a = getQuotaPeriod(istDateTime(2026, 12, 23, 5, 0));
    const b = getQuotaPeriod(istDateTime(2026, 12, 23, 12, 30));
    expect(a.periodId).toBe(b.periodId);
    expect(a.periodId).toBe("2026-12-23");
  });

  it("nextResetAt returns the 04:00 IST boundary after now", () => {
    const now = istDateTime(2026, 12, 23, 10, 0);
    const reset = nextResetAt(now);
    // reset should be 2026-12-24 04:00 IST
    expect(reset.getUTCDate()).toBe(23); // 04:00 IST Dec 24 = 22:30 UTC Dec 23
    expect(reset.getUTCHours()).toBe(22);
  });
});

describe("crypto", () => {
  it("hashPassword and verifyPassword round-trip", async () => {
    const hash = await hashPassword("correct-horse-battery-staple");
    expect(hash).toMatch(/^pbkdf2\$\d+\$[0-9a-f]+\$[0-9a-f]+$/);
    expect(await verifyPassword("correct-horse-battery-staple", hash)).toBe(true);
    expect(await verifyPassword("wrong-password", hash)).toBe(false);
  });

  it("different passwords produce different hashes (random salt)", async () => {
    const a = await hashPassword("same-password");
    const b = await hashPassword("same-password");
    expect(a).not.toBe(b);
  });

  it("generateApiKey returns correct format and verifies", async () => {
    const { secret, prefix, hash } = await generateApiKey();
    expect(secret).toMatch(/^bbl_live_[A-Za-z0-9_-]+$/);
    expect(prefix).toMatch(/^bbl_live_[A-Za-z0-9_-]{8}$/);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await verifyApiKey(secret, hash)).toBe(true);
    expect(await verifyApiKey("bbl_live_wrong", hash)).toBe(false);
  });

  it("session token is generated", async () => {
    const { generateSessionToken } = await import("../src/lib/crypto");
    const t = generateSessionToken();
    expect(t).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(t.length).toBeGreaterThan(20);
  });
});

describe("pagination", () => {
  it("normalizePagination clamps and defaults", () => {
    expect(normalizePagination(undefined, undefined)).toEqual({ page: 1, pageSize: 20 });
    expect(normalizePagination(0, 0)).toEqual({ page: 1, pageSize: 20 });
    expect(normalizePagination(3, 50)).toEqual({ page: 3, pageSize: 50 });
    expect(normalizePagination(1, 999)).toEqual({ page: 1, pageSize: 100 });
  });

  it("paginationMeta computes pages", () => {
    const m = paginationMeta(100, { page: 1, pageSize: 20 });
    expect(m.total).toBe(100);
    expect(m.total_pages).toBe(5);
    expect(m.has_next).toBe(true);
    expect(m.has_prev).toBe(false);
    const last = paginationMeta(100, { page: 5, pageSize: 20 });
    expect(last.has_next).toBe(false);
    expect(last.has_prev).toBe(true);
  });
});
