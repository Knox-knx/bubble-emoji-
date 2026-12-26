/**
 * BUBBLE Emoji Cloud - Durable Object: QuotaEnforcer.
 *
 * One logical quota authority per (account, quota period). Because Durable
 * Objects are single-threaded, all increment/check operations are strongly
 * coordinated and free of concurrent overuse races.
 *
 * State is persisted in Durable Object Storage, so it survives eviction and
 * works across the 04:00 IST reset automatically: the first request in a new
 * period creates/resets counters lazily (no cron required).
 *
 * Per-key optional allocations (Business only). Per_key_limit is a cap, not a
 * reserved amount - all usage counts against the account-wide daily limit.
 * The keyId, userId and planId are passed via the request body on each call.
 */

import type { Env, QuotaResult, Plan } from "../types";
import { getQuotaPeriod, nextResetAt } from "../lib/quota";

export interface QuotaEnforcerState {
  emojiUsed: number;
  searchUsed: number;
  periodId: string;
  resetAt: string;
  updatedAt: string;
  // Per-key optional allocations (Business only).
  // keyId -> per_key_limit. Keys without this field draw from the shared pool.
  perKeyLimits: Record<string, number>;
  // Per-key usage tracking within the current period.
  // keyId -> emoji uses consumed from that key's allocated portion.
  perKeyUsage: Record<string, number>;
}

export class QuotaEnforcer implements DurableObject {
  constructor(private readonly state: DurableObjectState, private readonly env: Env) {}

  private async loadPlan(planId: string): Promise<Plan | null> {
    const row = await this.env.DB.prepare(
      `SELECT id, name, slug, daily_emoji_limit, daily_search_limit, max_api_keys,
               download_allowed, save_allowed, catalog_access, support_level,
               created_at, updated_at
       FROM plans WHERE id = ?`
    ).bind(planId).first<Record<string, unknown>>();
    if (!row) return null;
    return {
      id: String(row.id) as "free" | "pro" | "business",
      name: String(row.name),
      slug: String(row.slug),
      daily_emoji_limit: Number(row.daily_emoji_limit),
      daily_search_limit: Number(row.daily_search_limit),
      max_api_keys: Number(row.max_api_keys),
      download_allowed: Boolean(row.download_allowed),
      save_allowed: Boolean(row.save_allowed),
      catalog_access: row.catalog_access as "limited" | "premium" | "all",
      support_level: row.support_level as "basic" | "high" | "enterprise",
    };
  }

  private async ensurePeriod(plan: Plan): Promise<QuotaEnforcerState> {
    const stored = await this.state.storage.get<QuotaEnforcerState>("quota");
    const now = new Date();
    const period = getQuotaPeriod(now);

    // First request in a new period (or no state yet) -> initialise counters.
    // We need the userId to fetch per_key_limits from the DB. It will be provided
    // in the request body on the first call of a new period.
    if (!stored || stored.periodId !== period.periodId) {
      const fresh: QuotaEnforcerState = {
        emojiUsed: 0,
        searchUsed: 0,
        periodId: period.periodId,
        resetAt: period.resetAt.toISOString(),
        updatedAt: now.toISOString(),
        perKeyLimits: {},
        perKeyUsage: {},
      };
      await this.state.storage.put("quota", fresh);
      return fresh;
    }
    return stored;
  }

  private async save(state: QuotaEnforcerState): Promise<void> {
    await this.state.storage.put("quota", state);
  }

  /** Handle initialization with user context on first call of a new period.
   *  Called via the /quota/init endpoint.
   */
  async initWithContext({ userId: uid, keyId: kid, planId: pid }: { userId: string; keyId?: string; planId: string }): Promise<QuotaEnforcerState> {
    // Ensure period is initialized.
    const plan = await this.loadPlan(pid);
    if (!plan) throw new Error(`Unknown plan: ${pid}`);
    const cur = await this.ensurePeriod(plan);

    // Fetch this user's API keys and their per_key_limit configurations.
    // Only do this once per period (on first request in the period).
    // We check if perKeyLimits is already populated; if not, fetch from DB.
    if (Object.keys(cur.perKeyLimits).length === 0) {
      const keysRows = await this.env.DB.prepare(
        `SELECT id, per_key_limit FROM api_keys WHERE user_id = ? AND revoked = 0`
      ).bind(uid).all<Record<string, unknown>>();

      const perKeyLimits: Record<string, number> = {};
      const perKeyUsage: Record<string, number> = {};

      if (keysRows.results) {
        for (const r of keysRows.results) {
          const keyId = String(r.id);
          const perLimit =
            r.per_key_limit !== null && r.per_key_limit !== undefined
              ? Number(r.per_key_limit)
              : undefined;
          if (perLimit !== undefined && Number.isFinite(perLimit)) {
            perKeyLimits[keyId] = perLimit;
            perKeyUsage[keyId] = 0;
          }
        }
      }

      // Update state with the fetched per-key limits.
      const updated: QuotaEnforcerState = {
        ...cur,
        perKeyLimits,
        perKeyUsage,
      };
      await this.save(updated);
      return updated;
    }

    return cur;
  }

  /** Check + consume one emoji use. Request body: { planId: string, keyId?: string, userId: string }.
   *  Supports per-key optional allocations for Business accounts.
   *  Per_key_limit is a cap, not a reserved amount. All usage counts against
   *  the account-wide daily_emoji_limit.
   */
  async consumeEmoji(body: { planId: string; keyId?: string; userId: string }): Promise<QuotaResult> {
    const plan = await this.loadPlan(body.planId);
    if (!plan) {
      throw new Error(`Unknown plan: ${body.planId}`);
    }
    // Initialize period with user context (only on first call of new period).
    await this.initWithContext({ userId: body.userId, keyId: body.keyId, planId: body.planId });
    const cur = await this.ensurePeriod(plan);
    const accountLimit = plan.daily_emoji_limit;

    // Determine if this key has a per_key_limit and its current usage.
    let keyHasAllocation = false;
    let keyPerLimit = 0;
    let keyUsageSoFar = 0;

    if (body.keyId) {
      // Check if this key has a per_key_limit configured in the DO state.
      const storedLimits = Object.keys(cur.perKeyLimits);
      if (storedLimits.includes(body.keyId)) {
        keyHasAllocation = true;
        keyPerLimit = cur.perKeyLimits[body.keyId];
        keyUsageSoFar = cur.perKeyUsage[body.keyId] || 0;
      }
      // If keyId is not in perKeyLimits, it has no per-key allocation (draws from shared pool).
    }
    // If keyId is undefined or has no allocation, we draw from shared pool.

    // Consumption logic:
    // 1. If key has per_key_limit and hasn't reached it, consume from key allocation.
    //    Per_key_limit is a cap: once reached, further uses from this key draw from shared pool.
    // 2. Otherwise, consume from shared account pool (account-wide limit).
    // 3. Per_key_limit never increases the account allowance.

    if (keyHasAllocation && body.keyId) {
      const keyRemaining = keyPerLimit - keyUsageSoFar;
      if (keyRemaining > 0) {
        // Consume from key's allocation.
        const nextPerKeyUsage = { ...cur.perKeyUsage };
        nextPerKeyUsage[body.keyId as string] = keyUsageSoFar + 1;

        const next: QuotaEnforcerState = {
          ...cur,
          emojiUsed: cur.emojiUsed + 1,
          perKeyUsage: nextPerKeyUsage,
          updatedAt: new Date().toISOString(),
        };
        await this.save(next);

        return {
          allowed: true,
          plan: plan.id,
          limit: accountLimit,
          used: cur.emojiUsed + 1,
          remaining: Math.max(0, accountLimit - cur.emojiUsed - 1),
          reset_at: cur.resetAt,
          timezone: this.env.QUOTA_TIMEZONE ?? "Asia/Kolkata",
        };
      }
      // Key allocation exhausted (keyUsageSoFar >= keyPerLimit), fall through to shared pool.
    }

    // Shared pool: check account-wide limit.
    if (cur.emojiUsed < accountLimit) {
      const next: QuotaEnforcerState = {
        ...cur,
        emojiUsed: cur.emojiUsed + 1,
        updatedAt: new Date().toISOString(),
      };
      await this.save(next);

      return {
        allowed: true,
        plan: plan.id,
        limit: accountLimit,
        used: cur.emojiUsed + 1,
        remaining: Math.max(0, accountLimit - cur.emojiUsed - 1),
        reset_at: cur.resetAt,
        timezone: this.env.QUOTA_TIMEZONE ?? "Asia/Kolkata",
      };
    }

    // Limit exceeded.
    return {
      allowed: false,
      plan: plan.id,
      limit: accountLimit,
      used: cur.emojiUsed,
      remaining: 0,
      reset_at: cur.resetAt,
      timezone: this.env.QUOTA_TIMEZONE ?? "Asia/Kolkata",
    };
  }

  /** Check + consume one search request. Request body: { planId: string, userId: string } */
  async consumeSearch(body: { planId: string; userId: string }): Promise<QuotaResult> {
    const plan = await this.loadPlan(body.planId);
    if (!plan) {
      throw new Error(`Unknown plan: ${body.planId}`);
    }
    const cur = await this.ensurePeriod(plan);
    const limit = plan.daily_search_limit;
    const allowed = cur.searchUsed < limit;

    if (!allowed) {
      return {
        allowed: false,
        plan: plan.id,
        limit,
        used: cur.searchUsed,
        remaining: 0,
        reset_at: cur.resetAt,
        timezone: this.env.QUOTA_TIMEZONE ?? "Asia/Kolkata",
      };
    }

    const next: QuotaEnforcerState = {
      ...cur,
      searchUsed: cur.searchUsed + 1,
      updatedAt: new Date().toISOString(),
    };
    await this.save(next);

    return {
      allowed: true,
      plan: plan.id,
      limit,
      used: cur.searchUsed + 1,
      remaining: Math.max(0, limit - cur.searchUsed - 1),
      reset_at: cur.resetAt,
      timezone: this.env.QUOTA_TIMEZONE ?? "Asia/Kolkata",
    };
  }

  /** Read current quota without consuming. Request body: { planId: string, userId: string } */
  async readQuota(body: { planId: string; userId: string }): Promise<QuotaResult> {
    const plan = await this.loadPlan(body.planId);
    if (!plan) throw new Error(`Unknown plan: ${body.planId}`);
    const cur = await this.ensurePeriod(plan);
    const limit = plan.daily_emoji_limit;
    const searchLimit = plan.daily_search_limit;
    return {
      allowed: cur.emojiUsed < limit,
      plan: plan.id,
      limit,
      used: cur.emojiUsed,
      remaining: Math.max(0, limit - cur.emojiUsed),
      reset_at: cur.resetAt,
      timezone: this.env.QUOTA_TIMEZONE ?? "Asia/Kolkata",
      search_used: cur.searchUsed,
      search_limit: searchLimit,
      search_remaining: Math.max(0, searchLimit - cur.searchUsed),
    } as QuotaResult & { search_used: number; search_limit: number; search_remaining: number };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/quota/emoji" && request.method === "POST") {
      const body = (await request.json()) as { planId: string; keyId?: string; userId: string };
      const result = await this.consumeEmoji(body);
      return Response.json(result, { status: result.allowed ? 200 : 403 });
    }
    if (path === "/quota/search" && request.method === "POST") {
      const body = (await request.json()) as { planId: string; userId: string };
      const result = await this.consumeSearch(body);
      return Response.json(result, { status: result.allowed ? 200 : 403 });
    }
    if (path === "/quota/read" && request.method === "POST") {
      const body = (await request.json()) as { planId: string; userId: string };
      const result = await this.readQuota(body);
      return Response.json(result, { status: 200 });
    }
    if (path === "/quota/init" && request.method === "POST") {
      const body = (await request.json()) as { userId: string; keyId?: string; planId: string };
      const result = await this.initWithContext(body);
      return Response.json({ status: "initialized", quota: result }, { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  }
}