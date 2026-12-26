/**
 * BUBBLE Emoji Cloud - Cloudflare Worker entry point.
 *
 * GitHub + D1 hybrid mode (for Bubble Chats now; full API modules ready in src/lib/*):
 *   - Metadata: Cloudflare D1 (`DB` binding) with 100% parameterized SQL queries
 *   - Binary assets: GitHub repo via jsDelivr CDN (default) + raw.githubusercontent.com failover
 *   - Streaming proxy: `GET/HEAD /api/v1/emojis/:id/file` with Edge Cache, ETag, and proper MIME types
 *   - Monitoring: UptimeRobot-ready `GET/HEAD /health`, `/health/ready`, `/health/deep`
 *   - Static UI: Optional Cloudflare Workers Static Assets (`ASSETS` binding -> ./public)
 *   - Auth / billing / admin / import endpoints return 503 FEATURE_UNAVAILABLE until full API rollout
 */
import { Hono } from "hono";
import type { Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { secureHeaders } from "hono/secure-headers";
import type {
  CategoryRecord,
  EmojiRecord,
  EmojiWithUrls,
  Env,
  PackRecord,
  PaginationMeta,
  Plan,
  User,
  ApiKey,
} from "./types";
import { normalizePagination, paginationMeta } from "./lib/db";
import {
  createApiKey,
  destroySession,
  getUserFromSession,
  listApiKeys,
  loginUser,
  registerUser,
  revokeApiKey,
  rotateApiKey,
  updateApiKey,
  validateApiKey,
} from "./lib/auth";
import { getQuotaPeriod } from "./lib/quota";
import {
  buildAssetUrls,
  canonicalCacheUrl,
  computeWeakEtag,
  escapeLikePattern,
  fetchAssetWithFallback,
  formatToContentType,
  getCdnTemplates,
  getGitHubConfig,
  parseAllowedOrigins,
  parseBatchIds,
  SUPPORTED_ASSET_FORMATS,
  toCompactEmoji,
} from "./lib/github";

type AppContext = Context<{ Bindings: Env }>;

const HEX_50_RE = /^[0-9a-f]{50}$/i;
const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
  Pragma: "no-cache",
};

const app = new Hono<{ Bindings: Env }>();

// --- Middleware ---

app.use("*", logger());

app.use("*", async (c, next) => {
  const origin = parseAllowedOrigins(c.env?.ALLOWED_ORIGINS);
  const corsMiddleware = cors({
    origin,
    allowMethods: ["GET", "HEAD", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "If-None-Match"],
    exposeHeaders: ["ETag", "X-Asset-Source", "X-Cache", "X-Edge-Cache", "X-Total-Count"],
    maxAge: 86400,
  });
  return corsMiddleware(c, next);
});

app.use(
  "*",
  secureHeaders({
    // Bubble Chats fetches/embeds assets from other origins, so CORP must be cross-origin.
    crossOriginResourcePolicy: "cross-origin",
    xContentTypeOptions: "nosniff",
  })
);

app.onError((err, c) => {
  console.error("Worker error:", err instanceof Error ? err.message : String(err));
  return c.json(
    {
      success: false,
      error: "INTERNAL_ERROR",
      message: "Internal server error",
    },
    500
  );
});

// --- Helpers ---

function getRequestOrigin(c: AppContext): string {
  try {
    return new URL(c.req.url).origin;
  } catch {
    return "";
  }
}

function getCache(): Cache | null {
  if (typeof caches === "undefined") return null;
  const cfCaches = caches as unknown as { default?: Cache };
  return cfCaches.default ?? null;
}

// Bounded in-isolate TTL cache (cuts D1 reads dramatically across warm requests).
const MEM_CACHE_MAX_ENTRIES = 120;
const MEM_CACHE = new Map<string, { expiresAt: number; body: string; etag: string; extraHeaders: Record<string, string> }>();

function setMemCache(key: string, entry: { expiresAt: number; body: string; etag: string; extraHeaders: Record<string, string> }) {
  if (MEM_CACHE.size >= MEM_CACHE_MAX_ENTRIES) {
    const oldest = MEM_CACHE.keys().next().value;
    if (oldest !== undefined) MEM_CACHE.delete(oldest);
  }
  MEM_CACHE.set(key, entry);
}

function isCompactRequest(c: AppContext): boolean {
  const compact = c.req.query("compact");
  const fields = c.req.query("fields");
  return compact === "1" || compact === "true" || fields === "compact";
}

function serializeEmojis(c: AppContext, rows: EmojiRecord[]) {
  const config = getGitHubConfig(c.env);
  if (isCompactRequest(c)) {
    return {
      compact: true,
      items: rows.map((e) => toCompactEmoji(config, e)),
      cdn: getCdnTemplates(config, getRequestOrigin(c)),
    };
  }
  return {
    compact: false,
    items: rows.map((e) => enrichEmoji(e, c)),
    cdn: undefined,
  };
}

async function withCachedJson(
  c: AppContext,
  edgeTtlSeconds: number,
  build: () => Promise<{ payload: unknown; status?: 200 | 400 | 404; extraHeaders?: Record<string, string> }>
): Promise<Response> {
  const browserTtl = Math.min(300, edgeTtlSeconds);
  const swr = edgeTtlSeconds * 4;
  const cacheControl = `public, max-age=${browserTtl}, s-maxage=${edgeTtlSeconds}, stale-while-revalidate=${swr}`;
  const canonicalUrl = canonicalCacheUrl(c.req.url);
  const ifNoneMatch = c.req.header("if-none-match") ?? null;

  // Tier 1: isolate memory cache
  const mem = MEM_CACHE.get(canonicalUrl);
  if (mem && Date.now() < mem.expiresAt) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
      ETag: mem.etag,
      "X-Edge-Cache": "MEM",
      ...mem.extraHeaders,
    };
    if (etagMatches(ifNoneMatch, mem.etag)) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(c.req.method === "HEAD" ? null : mem.body, { status: 200, headers });
  }

  // Tier 2: Cloudflare Edge Cache
  const cache = getCache();
  const cacheKey = new Request(canonicalUrl, { method: "GET" });
  if (cache) {
    const edgeHit = await cache.match(cacheKey);
    if (edgeHit) {
      const etag = edgeHit.headers.get("etag") ?? "";
      const headers = new Headers(edgeHit.headers);
      headers.set("X-Edge-Cache", "HIT");
      if (etag && etagMatches(ifNoneMatch, etag)) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(c.req.method === "HEAD" ? null : edgeHit.body, {
        status: edgeHit.status,
        headers,
      });
    }
  }

  const result = await build();
  const status = result.status ?? 200;
  const body = JSON.stringify(result.payload);
  const extraHeaders = result.extraHeaders ?? {};

  // Never cache non-200 error responses.
  if (status !== 200) {
    return new Response(c.req.method === "HEAD" ? null : body, {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        ...extraHeaders,
      },
    });
  }

  const etag = computeWeakEtag(body);
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": cacheControl,
    ETag: etag,
    "X-Edge-Cache": "MISS",
    ...extraHeaders,
  };

  setMemCache(canonicalUrl, {
    expiresAt: Date.now() + Math.min(300, edgeTtlSeconds) * 1000,
    body,
    etag,
    extraHeaders,
  });

  if (cache && c.req.method === "GET") {
    const cacheRes = new Response(body, { status: 200, headers });
    const putPromise = cache.put(cacheKey, cacheRes).catch(() => {});
    if (c.executionCtx && typeof c.executionCtx.waitUntil === "function") {
      c.executionCtx.waitUntil(putPromise);
    }
  }

  if (etagMatches(ifNoneMatch, etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(c.req.method === "HEAD" ? null : body, { status: 200, headers });
}

function jsonWithMethod(
  c: AppContext,
  payload: unknown,
  status: 200 | 400 | 404 | 500 | 503 = 200,
  headers: Record<string, string> = {}
): Response {
  const resHeaders = {
    "Content-Type": "application/json; charset=utf-8",
    ...headers,
  };
  if (c.req.method === "HEAD") {
    return new Response(null, { status, headers: resHeaders });
  }
  return new Response(JSON.stringify(payload), { status, headers: resHeaders });
}

function featureUnavailable(c: AppContext): Response {
  return c.json(
    {
      success: false,
      error: "FEATURE_UNAVAILABLE",
      message:
        "This endpoint is disabled in GitHub + D1 hybrid mode and will be enabled in the full API release.",
    },
    503
  );
}

function parsePageParams(c: AppContext, defaultPageSize = 50, maxPageSize = 100) {
  const rawPage = c.req.query("page");
  const rawSize =
    c.req.query("page_size") ?? c.req.query("pageSize") ?? c.req.query("limit") ?? defaultPageSize;
  const pageNum = Math.floor(Number(rawPage));
  const sizeNum = Math.floor(Number(rawSize));
  return normalizePagination(
    Number.isFinite(pageNum) && pageNum > 0 ? pageNum : 1,
    Number.isFinite(sizeNum) && sizeNum > 0 ? sizeNum : defaultPageSize,
    maxPageSize
  );
}

function enrichEmoji(
  emoji: EmojiRecord,
  c: AppContext
): EmojiWithUrls {
  const config = getGitHubConfig(c.env);
  const origin = getRequestOrigin(c);
  const urls = buildAssetUrls(config, emoji, origin);
  return {
    ...emoji,
    file_size: Number(emoji.file_size ?? 0),
    ...urls,
  };
}

function etagMatches(headerValue: string | null, etag: string): boolean {
  if (!headerValue) return false;
  const bare = etag.replace(/^W\//, "").replace(/^"|"$/g, "");
  return headerValue
    .split(",")
    .map((part) => part.trim())
    .some((part) => {
      if (part === "*") return true;
      const cleaned = part.replace(/^W\//, "").replace(/^"|"$/g, "");
      return cleaned === bare;
    });
}

async function hasTable(db: D1Database, tableName: string): Promise<boolean> {
  try {
    const row = await db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .bind(tableName)
      .first<{ ok: number }>();
    return Boolean(row?.ok);
  } catch {
    return false;
  }
}

async function getScalarCount(db: D1Database, sql: string, params: unknown[] = []): Promise<number> {
  const row = await db
    .prepare(sql)
    .bind(...params)
    .first<{ count: number }>();
  return Number(row?.count ?? 0);
}

// --- D1 Query Helpers (100% Parameterized) ---

interface EmojiFilters {
  format?: string | null;
  status?: string | null;
  packId?: string | null;
  category?: string | null;
  q?: string | null;
}

async function buildPackCondition(
  db: D1Database,
  rawPack: string
): Promise<{ clause: string; params: unknown[] }> {
  const trimmed = rawPack.trim();
  let resolvedId = trimmed;

  // Allow filtering by pack slug in addition to pack ID.
  try {
    const packRow = await db
      .prepare("SELECT id FROM emoji_packs WHERE id = ? OR slug = ? LIMIT 1")
      .bind(trimmed, trimmed)
      .first<{ id: string }>();
    if (packRow?.id) {
      resolvedId = packRow.id;
    }
  } catch {
    // Fall back to direct pack_id matching if emoji_packs lookup fails.
  }

  // Prefer emoji_pack_relations when populated (preserves cross-pack duplicate memberships).
  if (await hasTable(db, "emoji_pack_relations")) {
    const hasRel = await db
      .prepare("SELECT 1 AS ok FROM emoji_pack_relations WHERE pack_id = ? LIMIT 1")
      .bind(resolvedId)
      .first<{ ok: number }>();
    if (hasRel?.ok) {
      return {
        clause: "id IN (SELECT emoji_id FROM emoji_pack_relations WHERE pack_id = ?)",
        params: [resolvedId],
      };
    }
  }

  // Handle legacy D1 rows where emoji_packs.id was truncated to 50 hex chars.
  if (HEX_50_RE.test(resolvedId)) {
    return {
      clause: "(pack_id = ? OR substr(pack_id, 1, 50) = ?)",
      params: [resolvedId, resolvedId],
    };
  }

  return {
    clause: "pack_id = ?",
    params: [resolvedId],
  };
}

async function buildEmojiWhere(
  db: D1Database,
  filters: EmojiFilters
): Promise<{ whereSql: string; params: unknown[] }> {
  const clauses: string[] = [];
  const params: unknown[] = [];

  const status = filters.status?.trim().toLowerCase();
  if (status && status !== "all") {
    clauses.push("status = ?");
    params.push(status);
  } else if (!status) {
    // Default public catalogue queries to published emojis only.
    clauses.push("status = ?");
    params.push("published");
  }

  const format = filters.format?.trim().toLowerCase();
  if (format) {
    clauses.push("LOWER(format) = ?");
    params.push(format);
  }

  const category = filters.category?.trim();
  if (category) {
    clauses.push("LOWER(category) = LOWER(?)");
    params.push(category);
  }

  const packId = filters.packId?.trim();
  if (packId) {
    const packCond = await buildPackCondition(db, packId);
    clauses.push(packCond.clause);
    params.push(...packCond.params);
  }

  const rawQuery = filters.q?.trim() ?? "";
  if (rawQuery) {
    // Split multi-word queries into AND terms (capped at 6 terms for predictable D1 query cost).
    const terms = rawQuery.split(/\s+/).filter(Boolean).slice(0, 6);
    for (const term of terms) {
      const pattern = `%${escapeLikePattern(term)}%`;
      clauses.push(
        "(name LIKE ? ESCAPE '\\' OR slug LIKE ? ESCAPE '\\' OR COALESCE(category, '') LIKE ? ESCAPE '\\' OR format LIKE ? ESCAPE '\\' OR sha256 LIKE ? ESCAPE '\\')"
      );
      params.push(pattern, pattern, pattern, pattern, pattern);
    }
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  return { whereSql, params };
}

async function queryEmojis(
  db: D1Database,
  page: number,
  pageSize: number,
  filters: EmojiFilters,
  orderSql = "ORDER BY name ASC, id ASC"
): Promise<{ emojis: EmojiRecord[]; total: number; meta: PaginationMeta }> {
  const offset = (page - 1) * pageSize;
  const { whereSql, params } = await buildEmojiWhere(db, filters);

  const listSql = `
    SELECT id, pack_id, name, slug, category, format, storage_key, file_size, sha256, status
    FROM emojis
    ${whereSql}
    ${orderSql}
    LIMIT ? OFFSET ?
  `;
  const countSql = `SELECT COUNT(*) AS count FROM emojis ${whereSql}`;

  const [listResult, total] = await Promise.all([
    db.prepare(listSql).bind(...params, pageSize, offset).all<EmojiRecord>(),
    getScalarCount(db, countSql, params),
  ]);

  const meta = paginationMeta(total, { page, pageSize });
  return {
    emojis: listResult.results ?? [],
    total,
    meta,
  };
}

async function getEmojiByIdOrSlug(db: D1Database, identifier: string): Promise<EmojiRecord | null> {
  const trimmed = identifier.trim();
  if (!trimmed) return null;

  const exact = await db
    .prepare(
      `SELECT id, pack_id, name, slug, category, format, storage_key, file_size, sha256, status
       FROM emojis
       WHERE id = ? OR slug = ? OR sha256 = ?
       LIMIT 1`
    )
    .bind(trimmed, trimmed, trimmed.toLowerCase())
    .first<EmojiRecord>();
  if (exact) return exact;

  // Support legacy 50-char truncated emoji IDs if present in older remote D1 seeds.
  if (HEX_50_RE.test(trimmed)) {
    return db
      .prepare(
        `SELECT id, pack_id, name, slug, category, format, storage_key, file_size, sha256, status
         FROM emojis
         WHERE substr(id, 1, 50) = ?
         LIMIT 1`
      )
      .bind(trimmed)
      .first<EmojiRecord>();
  }

  return null;
}

async function queryPacks(
  db: D1Database,
  options: { status?: string | null; includeEmpty?: boolean } = {}
): Promise<PackRecord[]> {
  const status = options.status?.trim().toLowerCase();
  const whereSql = status && status !== "all" ? "WHERE status = ?" : "";
  const params = status && status !== "all" ? [status] : [];

  const packRes = await db
    .prepare(
      `SELECT id, name, slug, description, status, file_count, total_size
       FROM emoji_packs
       ${whereSql}
       ORDER BY name ASC, id ASC`
    )
    .bind(...params)
    .all<PackRecord>();
  const packs = packRes.results ?? [];

  // Compute live counts from emoji_pack_relations (preferred) and emojis.pack_id (including 50-char legacy prefix).
  const counts = new Map<string, number>();
  const sizes = new Map<string, number>();

  if (await hasTable(db, "emoji_pack_relations")) {
    const relRes = await db
      .prepare(
        `SELECT r.pack_id AS pack_id, COUNT(DISTINCT r.emoji_id) AS cnt, COALESCE(SUM(e.file_size), 0) AS sz
         FROM emoji_pack_relations r
         LEFT JOIN emojis e ON e.id = r.emoji_id
         GROUP BY r.pack_id`
      )
      .all<{ pack_id: string; cnt: number; sz: number }>();
    for (const row of relRes.results ?? []) {
      counts.set(row.pack_id, Number(row.cnt ?? 0));
      sizes.set(row.pack_id, Number(row.sz ?? 0));
    }
  }

  const directRes = await db
    .prepare(
      `SELECT pack_id, COUNT(*) AS cnt, COALESCE(SUM(file_size), 0) AS sz
       FROM emojis
       WHERE pack_id IS NOT NULL AND pack_id != ''
       GROUP BY pack_id`
    )
    .all<{ pack_id: string; cnt: number; sz: number }>();
  const directByFull = new Map<string, { cnt: number; sz: number }>();
  const directByPrefix = new Map<string, { cnt: number; sz: number }>();
  for (const row of directRes.results ?? []) {
    const entry = { cnt: Number(row.cnt ?? 0), sz: Number(row.sz ?? 0) };
    directByFull.set(row.pack_id, entry);
    directByPrefix.set(row.pack_id.slice(0, 50), entry);
  }

  const enriched = packs.map((p) => {
    const relCount = counts.get(p.id);
    const direct = directByFull.get(p.id) ?? directByPrefix.get(p.id.slice(0, 50));
    const computedCount = relCount !== undefined ? relCount : direct?.cnt ?? Number(p.file_count ?? 0);
    const computedSize =
      relCount !== undefined ? sizes.get(p.id) ?? 0 : direct?.sz ?? Number(p.total_size ?? 0);

    return {
      ...p,
      file_count: Number(p.file_count ?? 0) > 0 ? Number(p.file_count) : computedCount,
      total_size: Number(p.total_size ?? 0) > 0 ? Number(p.total_size) : computedSize,
      emoji_count: computedCount,
    };
  });

  if (options.includeEmpty === false) {
    return enriched.filter((p) => (p.emoji_count ?? 0) > 0);
  }
  return enriched;
}

async function getPackByIdOrSlug(db: D1Database, identifier: string): Promise<PackRecord | null> {
  const trimmed = identifier.trim();
  if (!trimmed) return null;

  const pack = await db
    .prepare(
      `SELECT id, name, slug, description, status, file_count, total_size
       FROM emoji_packs
       WHERE id = ? OR slug = ?
       LIMIT 1`
    )
    .bind(trimmed, trimmed)
    .first<PackRecord>();
  if (pack) return pack;

  if (HEX_50_RE.test(trimmed)) {
    return db
      .prepare(
        `SELECT id, name, slug, description, status, file_count, total_size
         FROM emoji_packs
         WHERE substr(id, 1, 50) = ?
         LIMIT 1`
      )
      .bind(trimmed)
      .first<PackRecord>();
  }

  return null;
}

async function queryCategories(db: D1Database): Promise<CategoryRecord[]> {
  if (!(await hasTable(db, "emoji_categories"))) {
    return [];
  }
  const [catRes, countRes] = await Promise.all([
    db
      .prepare("SELECT id, name, slug, description FROM emoji_categories ORDER BY name ASC")
      .all<CategoryRecord>(),
    db
      .prepare(
        `SELECT LOWER(category) AS slug, COUNT(*) AS cnt
         FROM emojis
         WHERE status = 'published' AND category IS NOT NULL AND category != ''
         GROUP BY LOWER(category)`
      )
      .all<{ slug: string; cnt: number }>(),
  ]);

  const countMap = new Map<string, number>();
  for (const r of countRes.results ?? []) {
    countMap.set(r.slug, Number(r.cnt ?? 0));
  }

  return (catRes.results ?? []).map((cat) => ({
    ...cat,
    emoji_count: countMap.get(cat.slug.toLowerCase()) ?? 0,
  }));
}

async function streamEmojiFile(c: AppContext, emoji: EmojiRecord): Promise<Response> {
  const config = getGitHubConfig(c.env);
  const method: "GET" | "HEAD" = c.req.method === "HEAD" ? "HEAD" : "GET";
  const contentType = formatToContentType(emoji.format);
  const etag = `"${emoji.sha256}"`;
  const baseHeaders: Record<string, string> = {
    "Content-Type": contentType,
    "Cache-Control": "public, max-age=31536000, immutable",
    ETag: etag,
    "Access-Control-Allow-Origin": "*",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "X-Content-Type-Options": "nosniff",
  };

  if (etagMatches(c.req.header("if-none-match") ?? null, etag)) {
    return new Response(null, { status: 304, headers: baseHeaders });
  }

  const cache = getCache();
  const cacheUrl = new URL(c.req.url);
  cacheUrl.search = "";
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

  if (cache && method === "GET") {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const headers = new Headers(cached.headers);
      headers.set("X-Cache", "HIT");
      headers.set("Access-Control-Allow-Origin", "*");
      headers.set("Cross-Origin-Resource-Policy", "cross-origin");
      return new Response(cached.body, { status: cached.status, headers });
    }
  }

  let upstream;
  try {
    upstream = await fetchAssetWithFallback(config, emoji, {
      method,
      timeoutMs: 8000,
    });
  } catch {
    return c.json(
      { success: false, error: "INVALID_ASSET_PATH", message: "Emoji asset path is invalid" },
      400
    );
  }

  if (!upstream.ok || !upstream.response) {
    return c.json(
      {
        success: false,
        error: "ASSET_UNAVAILABLE",
        message: "Emoji asset could not be fetched from GitHub storage",
        attempts: upstream.attempts.map((a) => ({
          provider: a.provider,
          status: a.status ?? null,
          error: a.error ?? null,
        })),
      },
      502
    );
  }

  const resHeaders = new Headers(baseHeaders);
  resHeaders.set("X-Asset-Source", upstream.provider ?? config.cdn);
  resHeaders.set("X-Cache", "MISS");
  const upstreamLen = upstream.response.headers.get("content-length");
  if (upstreamLen) {
    resHeaders.set("Content-Length", upstreamLen);
  } else if (emoji.file_size > 0) {
    resHeaders.set("Content-Length", String(emoji.file_size));
  }

  // IMPORTANT: Never send Content-Encoding: gzip for .tgs files so client pako/DecompressionStream gets raw bytes.
  const response = new Response(method === "HEAD" ? null : upstream.response.body, {
    status: 200,
    headers: resHeaders,
  });

  if (cache && method === "GET") {
    const toCache = response.clone();
    const putPromise = cache.put(cacheKey, toCache).catch(() => {});
    if (c.executionCtx && typeof c.executionCtx.waitUntil === "function") {
      c.executionCtx.waitUntil(putPromise);
    }
  }

  return response;
}

// --- Health & UptimeRobot Endpoints (GET + HEAD, never cached) ---

app.on(["GET", "HEAD"], "/health", (c) => {
  const config = getGitHubConfig(c.env);
  return jsonWithMethod(
    c,
    {
      status: "ok",
      service: "bubble-emoji-cloud",
      mode: "github",
      version: c.env.API_VERSION || "v1",
      cdn: config.cdn,
      timestamp: new Date().toISOString(),
    },
    200,
    NO_STORE_HEADERS
  );
});

app.on(["GET", "HEAD"], "/health/ready", async (c) => {
  const start = Date.now();
  const config = getGitHubConfig(c.env);
  try {
    const emojiCount = await getScalarCount(c.env.DB, "SELECT COUNT(*) AS count FROM emojis");
    const ready = emojiCount > 0;
    return jsonWithMethod(
      c,
      {
        status: ready ? "ready" : "not_ready",
        mode: "github",
        checks: {
          d1: "ok",
          catalogue: ready ? "ok" : "empty",
          github_config: config.repo && config.branch ? "ok" : "missing",
        },
        counts: { emojis: emojiCount },
        latency_ms: Date.now() - start,
        timestamp: new Date().toISOString(),
      },
      ready ? 200 : 503,
      NO_STORE_HEADERS
    );
  } catch (err) {
    return jsonWithMethod(
      c,
      {
        status: "not_ready",
        mode: "github",
        checks: { d1: "fail", github_config: config.repo ? "ok" : "missing" },
        error: err instanceof Error ? err.message : "Database unavailable",
        latency_ms: Date.now() - start,
        timestamp: new Date().toISOString(),
      },
      503,
      NO_STORE_HEADERS
    );
  }
});

app.on(["GET", "HEAD"], "/health/deep", async (c) => {
  const start = Date.now();
  const config = getGitHubConfig(c.env);
  let d1Status: "ok" | "fail" = "fail";
  let assetStatus: "ok" | "fail" | "skipped" = "skipped";
  let assetProvider: string | null = null;
  let emojiCount = 0;
  let packCount = 0;
  let categoryCount = 0;
  let sampleEmoji: EmojiRecord | null = null;

  try {
    const [eCount, pCount, cCount] = await Promise.all([
      getScalarCount(c.env.DB, "SELECT COUNT(*) AS count FROM emojis"),
      getScalarCount(c.env.DB, "SELECT COUNT(*) AS count FROM emoji_packs"),
      hasTable(c.env.DB, "emoji_categories").then((exists) =>
        exists ? getScalarCount(c.env.DB, "SELECT COUNT(*) AS count FROM emoji_categories") : 0
      ),
    ]);
    emojiCount = eCount;
    packCount = pCount;
    categoryCount = cCount;
    d1Status = eCount > 0 ? "ok" : "fail";

    const demoId = c.env.DEMO_ASSET_ID?.trim();
    sampleEmoji = demoId
      ? await getEmojiByIdOrSlug(c.env.DB, demoId)
      : await c.env.DB.prepare(
          `SELECT id, pack_id, name, slug, category, format, storage_key, file_size, sha256, status
           FROM emojis WHERE status = 'published' LIMIT 1`
        ).first<EmojiRecord>();
  } catch {
    d1Status = "fail";
  }

  if (sampleEmoji) {
    try {
      const probe = await fetchAssetWithFallback(config, sampleEmoji, {
        method: "HEAD",
        timeoutMs: 4000,
      });
      assetStatus = probe.ok ? "ok" : "fail";
      assetProvider = probe.provider ?? null;
    } catch {
      assetStatus = "fail";
    }
  }

  const healthy = d1Status === "ok" && (assetStatus === "ok" || assetStatus === "skipped");
  return jsonWithMethod(
    c,
    {
      status: healthy ? "deep_ok" : "degraded",
      mode: "github",
      checks: {
        d1: d1Status,
        assets: assetStatus,
        asset_provider: assetProvider,
        github_repo: config.repo,
        github_branch: config.branch,
      },
      counts: {
        emojis: emojiCount,
        packs: packCount,
        categories: categoryCount,
      },
      latency_ms: Date.now() - start,
      timestamp: new Date().toISOString(),
    },
    healthy ? 200 : 503,
    NO_STORE_HEADERS
  );
});

// --- Discovery Manifest (/api/v1/meta) ---

app.on(["GET", "HEAD"], "/api/v1/meta", (c) =>
  withCachedJson(c, 3600, async () => {
    const config = getGitHubConfig(c.env);
    const origin = getRequestOrigin(c);
    return {
      payload: {
        success: true,
        service: "bubble-emoji-cloud",
        api_version: c.env.API_VERSION || "v1",
        mode: "github",
        cdn: getCdnTemplates(config, origin),
        static_catalogue: `${origin}/catalogue/lite.json`,
        sdk: {
          js: `${origin}/sdk/bubble-emoji.js`,
          types: `${origin}/sdk/bubble-emoji.d.ts`,
          embed_picker: `${origin}/embed/picker.html`,
          integrate_docs: `${origin}/integrate.html`,
        },
        limits: {
          max_page_size: 100,
          max_batch_ids: 50,
          max_search_length: 100,
          max_search_terms: 6,
        },
        endpoints: {
          meta: "/api/v1/meta",
          bootstrap: "/api/v1/bubble/bootstrap",
          categories: "/api/v1/categories",
          packs: "/api/v1/packs",
          pack_emojis: "/api/v1/packs/:id/emojis",
          emojis: "/api/v1/emojis",
          emojis_batch: "/api/v1/emojis/batch?ids=id1,id2",
          search: "/api/v1/search?q=heart",
          emoji_file: "/api/v1/emojis/:id/file",
          emoji_asset: "/api/v1/emojis/:id/asset",
          health: "/health",
          ready: "/health/ready",
          deep: "/health/deep",
        },
      },
    };
  })
);

// --- Bubble Chats Bootstrap / Catalogue Summary ---

const handleBootstrap = (c: AppContext) =>
  withCachedJson(c, 300, async () => {
    const config = getGitHubConfig(c.env);
    const origin = getRequestOrigin(c);

    const [categories, packs, totalEmojis, formatRes] = await Promise.all([
      queryCategories(c.env.DB),
      queryPacks(c.env.DB, { status: "all", includeEmpty: false }),
      getScalarCount(c.env.DB, "SELECT COUNT(*) AS count FROM emojis WHERE status = 'published'"),
      c.env.DB.prepare(
        "SELECT LOWER(format) AS format, COUNT(*) AS count FROM emojis WHERE status = 'published' GROUP BY LOWER(format) ORDER BY format ASC"
      ).all<{ format: string; count: number }>(),
    ]);

    const formats = Object.fromEntries(
      (formatRes.results ?? []).map((r) => [r.format, Number(r.count ?? 0)])
    );

    return {
      payload: {
        success: true,
        mode: "github",
        api_version: c.env.API_VERSION || "v1",
        stats: {
          total_emojis: totalEmojis,
          total_packs: packs.length,
          total_categories: categories.length,
          formats,
        },
        cdn: {
          provider: config.cdn,
          repo: config.repo,
          branch: config.branch,
          prefix: config.prefix,
          proxy_template: `${origin}/api/v1/emojis/{id}/file`,
        },
        static_catalogue: `${origin}/catalogue/lite.json`,
        categories,
        packs,
      },
    };
  });

app.on(["GET", "HEAD"], "/api/v1/bubble/bootstrap", handleBootstrap);
app.on(["GET", "HEAD"], "/api/v1/catalog", handleBootstrap);

// --- Categories API ---

app.on(["GET", "HEAD"], "/api/v1/categories", (c) =>
  withCachedJson(c, 300, async () => {
    const categories = await queryCategories(c.env.DB);
    return {
      payload: { success: true, categories, total: categories.length },
    };
  })
);

// --- Packs API ---

app.on(["GET", "HEAD"], "/api/v1/packs", (c) =>
  withCachedJson(c, 300, async () => {
    const status = c.req.query("status") || "all";
    const includeEmpty = c.req.query("include_empty") !== "false";
    const packs = await queryPacks(c.env.DB, { status, includeEmpty });
    return {
      payload: { success: true, packs, total: packs.length },
    };
  })
);

app.on(["GET", "HEAD"], "/api/v1/packs/:id", (c) =>
  withCachedJson(c, 300, async () => {
    const packId = c.req.param("id");
    const pack = await getPackByIdOrSlug(c.env.DB, packId);
    if (!pack) {
      return {
        status: 404,
        payload: { success: false, error: "PACK_NOT_FOUND", message: "Pack not found" },
      };
    }

    const packCond = await buildPackCondition(c.env.DB, pack.id);
    const emojiCount = await getScalarCount(
      c.env.DB,
      `SELECT COUNT(*) AS count FROM emojis WHERE ${packCond.clause}`,
      packCond.params
    );

    const includeEmojis = c.req.query("include_emojis") === "true";
    let emojis: unknown[] | undefined;
    let cdn: unknown;
    if (includeEmojis) {
      const { page, pageSize } = parsePageParams(c, 50, 100);
      const list = await queryEmojis(c.env.DB, page, pageSize, {
        packId: pack.id,
        status: "all",
      });
      const serialized = serializeEmojis(c, list.emojis);
      emojis = serialized.items;
      cdn = serialized.cdn;
    }

    return {
      payload: {
        success: true,
        pack: {
          ...pack,
          file_count: Number(pack.file_count ?? 0) > 0 ? Number(pack.file_count) : emojiCount,
          emoji_count: emojiCount,
        },
        emoji_count: emojiCount,
        ...(emojis ? { emojis } : {}),
        ...(cdn ? { cdn } : {}),
      },
    };
  })
);

app.on(["GET", "HEAD"], "/api/v1/packs/:id/emojis", (c) =>
  withCachedJson(c, 300, async () => {
    const packId = c.req.param("id");
    const pack = await getPackByIdOrSlug(c.env.DB, packId);
    if (!pack) {
      return {
        status: 404,
        payload: { success: false, error: "PACK_NOT_FOUND", message: "Pack not found" },
      };
    }

    const { page, pageSize } = parsePageParams(c, 50, 100);
    const format = c.req.query("format") || null;
    const status = c.req.query("status") || "published";
    const result = await queryEmojis(c.env.DB, page, pageSize, {
      packId: pack.id,
      format,
      status,
    });
    const serialized = serializeEmojis(c, result.emojis);

    return {
      payload: {
        success: true,
        pack,
        emojis: serialized.items,
        ...(serialized.cdn ? { cdn: serialized.cdn } : {}),
        meta: result.meta,
        total: result.total,
        page,
        pageSize,
      },
      extraHeaders: { "X-Total-Count": String(result.total) },
    };
  })
);

// --- Emojis API (static sub-routes MUST precede /:id) ---

app.on(["GET", "HEAD"], "/api/v1/emojis", (c) =>
  withCachedJson(c, 300, async () => {
    const { page, pageSize } = parsePageParams(c, 50, 100);
    const format = c.req.query("format") || null;
    if (format && !SUPPORTED_ASSET_FORMATS.has(format.toLowerCase())) {
      return {
        status: 400,
        payload: {
          success: false,
          error: "INVALID_FORMAT",
          message: `Unsupported format: ${format}`,
        },
      };
    }

    const status = c.req.query("status") || null;
    const packId = c.req.query("pack_id") ?? c.req.query("pack") ?? null;
    const category = c.req.query("category") || null;
    const q = (c.req.query("q") || "").slice(0, 100) || null;

    const result = await queryEmojis(c.env.DB, page, pageSize, {
      format,
      status,
      packId,
      category,
      q,
    });
    const serialized = serializeEmojis(c, result.emojis);

    return {
      payload: {
        success: true,
        emojis: serialized.items,
        ...(serialized.cdn ? { cdn: serialized.cdn } : {}),
        meta: result.meta,
        total: result.total,
        page,
        pageSize,
      },
      extraHeaders: { "X-Total-Count": String(result.total) },
    };
  })
);

app.on(["GET", "HEAD"], "/api/v1/emojis/batch", (c) =>
  withCachedJson(c, 600, async () => {
    const rawIds = c.req.query("ids");
    const ids = parseBatchIds(rawIds, 50);
    if (ids.length === 0) {
      return {
        status: 400,
        payload: {
          success: false,
          error: "IDS_REQUIRED",
          message: "Provide comma-separated emoji IDs via ?ids=id1,id2 (max 50)",
        },
      };
    }

    const placeholders = ids.map(() => "?").join(", ");
    const lowerIds = ids.map((id) => id.toLowerCase());
    const rowsRes = await c.env.DB.prepare(
      `SELECT id, pack_id, name, slug, category, format, storage_key, file_size, sha256, status
       FROM emojis
       WHERE id IN (${placeholders}) OR sha256 IN (${placeholders})`
    )
      .bind(...ids, ...lowerIds)
      .all<EmojiRecord>();

    const byKey = new Map<string, EmojiRecord>();
    for (const row of rowsRes.results ?? []) {
      byKey.set(row.id, row);
      byKey.set(row.sha256.toLowerCase(), row);
    }

    const ordered: EmojiRecord[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      const match = byKey.get(id) ?? byKey.get(id.toLowerCase());
      if (match && !seen.has(match.id)) {
        seen.add(match.id);
        ordered.push(match);
      }
    }

    const serialized = serializeEmojis(c, ordered);
    return {
      payload: {
        success: true,
        emojis: serialized.items,
        ...(serialized.cdn ? { cdn: serialized.cdn } : {}),
        count: ordered.length,
        requested: ids.length,
      },
      extraHeaders: { "X-Total-Count": String(ordered.length) },
    };
  })
);

app.on(["GET", "HEAD"], "/api/v1/emojis/featured", (c) =>
  withCachedJson(c, 300, async () => {
    const { page, pageSize } = parsePageParams(c, 24, 100);
    const result = await queryEmojis(c.env.DB, page, pageSize, { status: "published" });
    const serialized = serializeEmojis(c, result.emojis);
    return {
      payload: {
        success: true,
        emojis: serialized.items,
        ...(serialized.cdn ? { cdn: serialized.cdn } : {}),
        meta: result.meta,
        total: result.total,
      },
    };
  })
);

app.on(["GET", "HEAD"], "/api/v1/emojis/recent", (c) =>
  withCachedJson(c, 300, async () => {
    const { page, pageSize } = parsePageParams(c, 24, 100);
    const result = await queryEmojis(
      c.env.DB,
      page,
      pageSize,
      { status: "published" },
      "ORDER BY rowid DESC"
    );
    const serialized = serializeEmojis(c, result.emojis);
    return {
      payload: {
        success: true,
        emojis: serialized.items,
        ...(serialized.cdn ? { cdn: serialized.cdn } : {}),
        meta: result.meta,
        total: result.total,
      },
    };
  })
);

app.on(["GET", "HEAD"], "/api/v1/emojis/popular", (c) =>
  withCachedJson(c, 300, async () => {
    const { page, pageSize } = parsePageParams(c, 24, 100);
    const result = await queryEmojis(
      c.env.DB,
      page,
      pageSize,
      { status: "published" },
      "ORDER BY file_size ASC, id ASC"
    );
    const serialized = serializeEmojis(c, result.emojis);
    return {
      payload: {
        success: true,
        emojis: serialized.items,
        ...(serialized.cdn ? { cdn: serialized.cdn } : {}),
        meta: result.meta,
        total: result.total,
      },
    };
  })
);

app.get("/api/v1/emojis/random", async (c) => {
  const emoji = await c.env.DB.prepare(
    `SELECT id, pack_id, name, slug, category, format, storage_key, file_size, sha256, status
     FROM emojis
     WHERE status = 'published'
     ORDER BY RANDOM()
     LIMIT 1`
  ).first<EmojiRecord>();
  if (!emoji) {
    return c.json({ success: false, error: "EMOJI_NOT_FOUND", message: "No emojis available" }, 404);
  }
  return c.json(
    { success: true, emoji: enrichEmoji(emoji, c) },
    200,
    NO_STORE_HEADERS
  );
});

app.get("/api/v1/emojis/:id/download", (c) => featureUnavailable(c));

app.on(["GET", "HEAD"], "/api/v1/emojis/:id/file", async (c) => {
  const emoji = await getEmojiByIdOrSlug(c.env.DB, c.req.param("id"));
  if (!emoji) {
    return jsonWithMethod(
      c,
      { success: false, error: "EMOJI_NOT_FOUND", message: "Emoji not found" },
      404
    );
  }
  return streamEmojiFile(c, emoji);
});

app.on(["GET", "HEAD"], "/api/v1/emojis/:id/asset", async (c) => {
  // Optional raw streaming or redirect modes bypass JSON cache.
  if (c.req.query("raw") === "1" || c.req.query("redirect") === "1") {
    const emoji = await getEmojiByIdOrSlug(c.env.DB, c.req.param("id"));
    if (!emoji) {
      return jsonWithMethod(
        c,
        { success: false, error: "EMOJI_NOT_FOUND", message: "Emoji not found" },
        404
      );
    }
    if (c.req.query("raw") === "1") return streamEmojiFile(c, emoji);
    return c.redirect(enrichEmoji(emoji, c).asset_url, 302);
  }

  return withCachedJson(c, 3600, async () => {
    const emoji = await getEmojiByIdOrSlug(c.env.DB, c.req.param("id"));
    if (!emoji) {
      return {
        status: 404,
        payload: { success: false, error: "EMOJI_NOT_FOUND", message: "Emoji not found" },
      };
    }
    const enriched = enrichEmoji(emoji, c);
    return {
      payload: {
        success: true,
        id: emoji.id,
        asset_url: enriched.asset_url,
        fallback_url: enriched.fallback_url,
        jsdelivr_url: enriched.jsdelivr_url,
        raw_url: enriched.raw_url,
        proxy_url: enriched.proxy_url,
        asset_path: enriched.asset_path,
        cdn_provider: enriched.cdn_provider,
        format: emoji.format,
        content_type: enriched.content_type,
        name: emoji.name,
        sha256: emoji.sha256,
        file_size: Number(emoji.file_size ?? 0),
      },
    };
  });
});

app.on(["GET", "HEAD"], "/api/v1/emojis/:id", (c) =>
  withCachedJson(c, 600, async () => {
    const emoji = await getEmojiByIdOrSlug(c.env.DB, c.req.param("id"));
    if (!emoji) {
      return {
        status: 404,
        payload: { success: false, error: "EMOJI_NOT_FOUND", message: "Emoji not found" },
      };
    }
    return { payload: { success: true, emoji: enrichEmoji(emoji, c) } };
  })
);

// --- Search API ---

app.on(["GET", "HEAD"], "/api/v1/search", (c) =>
  withCachedJson(c, 120, async () => {
    const query = (c.req.query("q") ?? "").trim().slice(0, 100);
    const { page, pageSize } = parsePageParams(c, 50, 100);
    const format = c.req.query("format") || null;
    const category = c.req.query("category") || null;
    const packId = c.req.query("pack_id") ?? c.req.query("pack") ?? null;
    const status = c.req.query("status") || "published";

    if (!query && !format && !category && !packId) {
      const emptyMeta = paginationMeta(0, { page, pageSize });
      return {
        payload: {
          success: true,
          results: [],
          meta: emptyMeta,
          total: 0,
          query: "",
          count: 0,
          page,
          pageSize,
        },
      };
    }

    const orderSql = query
      ? "ORDER BY CASE WHEN LOWER(name) = LOWER(?) THEN 0 WHEN LOWER(name) LIKE LOWER(?) ESCAPE '\\' THEN 1 ELSE 2 END, name ASC, id ASC"
      : "ORDER BY name ASC, id ASC";

    const offset = (page - 1) * pageSize;
    const { whereSql, params } = await buildEmojiWhere(c.env.DB, {
      q: query || null,
      format,
      category,
      packId,
      status,
    });

    const orderParams = query ? [query, `${escapeLikePattern(query)}%`] : [];
    const listSql = `
      SELECT id, pack_id, name, slug, category, format, storage_key, file_size, sha256, status
      FROM emojis
      ${whereSql}
      ${orderSql}
      LIMIT ? OFFSET ?
    `;
    const countSql = `SELECT COUNT(*) AS count FROM emojis ${whereSql}`;

    const [listRes, total] = await Promise.all([
      c.env.DB.prepare(listSql)
        .bind(...params, ...orderParams, pageSize, offset)
        .all<EmojiRecord>(),
      getScalarCount(c.env.DB, countSql, params),
    ]);

    const serialized = serializeEmojis(c, listRes.results ?? []);
    const meta = paginationMeta(total, { page, pageSize });

    return {
      payload: {
        success: true,
        results: serialized.items,
        ...(serialized.cdn ? { cdn: serialized.cdn } : {}),
        meta,
        total,
        query,
        count: serialized.items.length,
        page,
        pageSize,
      },
      extraHeaders: { "X-Total-Count": String(total) },
    };
  })
);

// --- Auth, Account, API Keys & Usage (D1-backed) ---

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function sessionCookieName(env: Env): string {
  return env.SESSION_COOKIE_NAME || "bubble_session";
}

function setSessionCookie(c: AppContext, token: string): void {
  const isHttps = (() => {
    try {
      return new URL(c.req.url).protocol === "https:";
    } catch {
      return false;
    }
  })();
  const maxAge = Math.max(60, Number(c.env.SESSION_TTL_SECONDS) || 30 * 24 * 60 * 60);
  setCookie(c, sessionCookieName(c.env), token, {
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
    secure: isHttps && c.env.SESSION_COOKIE_SECURE !== "false",
    maxAge,
  });
}

function clearSessionCookie(c: AppContext): void {
  deleteCookie(c, sessionCookieName(c.env), { path: "/" });
}

interface AuthContext {
  user: User;
  apiKey: ApiKey | null;
  authType: "bearer" | "session";
}

async function resolveAuth(c: AppContext): Promise<AuthContext | null> {
  const authHeader = c.req.header("authorization") || "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (!token) return null;
    const res = await validateApiKey(c.env, token);
    if (res.error || !res.user) return null;
    return { user: res.user, apiKey: res.key, authType: "bearer" };
  }

  const cookieToken = getCookie(c, sessionCookieName(c.env));
  if (cookieToken) {
    const user = await getUserFromSession(c.env, cookieToken);
    if (user && user.status !== "suspended") {
      return { user, apiKey: null, authType: "session" };
    }
  }
  return null;
}

async function loadPlanRecord(db: D1Database, planId: string): Promise<Plan | null> {
  try {
    const row = await db
      .prepare("SELECT * FROM plans WHERE id = ? LIMIT 1")
      .bind(planId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      id: String(row.id) as Plan["id"],
      name: String(row.name),
      slug: String(row.slug),
      daily_emoji_limit: Number(row.daily_emoji_limit),
      daily_search_limit: Number(row.daily_search_limit),
      max_api_keys: Number(row.max_api_keys),
      download_allowed: Boolean(row.download_allowed),
      save_allowed: Boolean(row.save_allowed),
      catalog_access: row.catalog_access as Plan["catalog_access"],
      support_level: row.support_level as Plan["support_level"],
    };
  } catch {
    return null;
  }
}

async function buildQuotaSnapshot(env: Env, user: User) {
  const plan = (await loadPlanRecord(env.DB, user.plan)) ?? {
    id: user.plan,
    name: user.plan === "unlimited" ? "Unlimited" : "Free",
    slug: user.plan,
    daily_emoji_limit: user.plan === "unlimited" ? -1 : 10000,
    daily_search_limit: user.plan === "unlimited" ? -1 : 1000,
    max_api_keys: user.plan === "unlimited" ? 100 : 2,
    download_allowed: user.plan === "unlimited",
    save_allowed: user.plan === "unlimited",
    catalog_access: (user.plan === "unlimited" ? "all" : "limited") as Plan["catalog_access"],
    support_level: (user.plan === "unlimited" ? "enterprise" : "basic") as Plan["support_level"],
  };

  const isUnlimited = plan.id === "unlimited" || plan.daily_emoji_limit < 0;
  const period = getQuotaPeriod(new Date());
  let emojiUsed = 0;
  let searchUsed = 0;

  if (await hasTable(env.DB, "usage_periods")) {
    const usage = await env.DB.prepare(
      "SELECT emoji_used, search_used FROM usage_periods WHERE user_id = ? AND period_id = ? LIMIT 1"
    )
      .bind(user.id, period.periodId)
      .first<{ emoji_used: number; search_used: number }>();
    if (usage) {
      emojiUsed = Number(usage.emoji_used ?? 0);
      searchUsed = Number(usage.search_used ?? 0);
    }
  }

  return {
    plan,
    unlimited: isUnlimited,
    quota: {
      plan: plan.id,
      unlimited: isUnlimited,
      period_id: period.periodId,
      emoji_limit: isUnlimited ? "Unlimited" : plan.daily_emoji_limit,
      emoji_used: emojiUsed,
      emoji_remaining: isUnlimited ? "Unlimited" : Math.max(0, plan.daily_emoji_limit - emojiUsed),
      search_limit: isUnlimited ? "Unlimited" : plan.daily_search_limit,
      search_used: searchUsed,
      search_remaining: isUnlimited
        ? "Unlimited"
        : Math.max(0, plan.daily_search_limit - searchUsed),
      reset_at: period.resetAt.toISOString(),
      timezone: env.QUOTA_TIMEZONE || "Asia/Kolkata",
    },
  };
}

app.post("/api/v1/auth/register", async (c) => {
  let body: { email?: unknown; password?: unknown; name?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: "INVALID_JSON", message: "Invalid JSON body" }, 400);
  }

  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 80) : undefined;

  if (!EMAIL_RE.test(email)) {
    return c.json(
      { success: false, error: "INVALID_EMAIL", message: "Please enter a valid email address" },
      400
    );
  }
  if (password.length < 8 || password.length > 200) {
    return c.json(
      {
        success: false,
        error: "PASSWORD_TOO_SHORT",
        message: "Password must be between 8 and 200 characters",
      },
      400
    );
  }

  const reg = await registerUser(c.env, email, password, name || undefined);
  if (reg.error) {
    const status = reg.error === "EMAIL_ALREADY_REGISTERED" ? 409 : 400;
    return c.json(
      {
        success: false,
        error: reg.error,
        message:
          reg.error === "EMAIL_ALREADY_REGISTERED"
            ? "An account with this email already exists"
            : reg.error,
      },
      status
    );
  }

  const ip = c.req.header("cf-connecting-ip") || undefined;
  const ua = c.req.header("user-agent") || undefined;
  const login = await loginUser(c.env, email, password, ip, ua);
  if (!login.error && login.token) {
    setSessionCookie(c, login.token);
  }

  return c.json(
    {
      success: true,
      user: reg.user,
      data: { user: reg.user },
    },
    201
  );
});

app.post("/api/v1/auth/login", async (c) => {
  let body: { email?: unknown; password?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: "INVALID_JSON", message: "Invalid JSON body" }, 400);
  }

  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!email || !password) {
    return c.json(
      { success: false, error: "INVALID_CREDENTIALS", message: "Email and password are required" },
      401
    );
  }

  const ip = c.req.header("cf-connecting-ip") || undefined;
  const ua = c.req.header("user-agent") || undefined;
  const login = await loginUser(c.env, email, password, ip, ua);
  if (login.error) {
    const status = login.error === "ACCOUNT_SUSPENDED" ? 403 : 401;
    return c.json(
      {
        success: false,
        error: login.error,
        message:
          login.error === "ACCOUNT_SUSPENDED"
            ? "This account has been suspended"
            : "Invalid email or password",
      },
      status
    );
  }

  setSessionCookie(c, login.token);
  return c.json({
    success: true,
    user: login.user,
    data: { user: login.user },
  });
});

app.post("/api/v1/auth/logout", async (c) => {
  const token = getCookie(c, sessionCookieName(c.env));
  if (token) {
    await destroySession(c.env, token).catch(() => {});
  }
  clearSessionCookie(c);
  return c.json({ success: true });
});

app.get("/api/v1/account", async (c) => {
  const auth = await resolveAuth(c);
  if (!auth) {
    return c.json(
      { success: false, error: "AUTHENTICATION_REQUIRED", message: "Please sign in or provide a valid Bearer API key" },
      401
    );
  }
  const snap = await buildQuotaSnapshot(c.env, auth.user);
  return c.json(
    {
      success: true,
      user: auth.user,
      plan: snap.plan,
      unlimited: snap.unlimited,
      quota: snap.quota,
      auth_type: auth.authType,
      data: { user: auth.user, plan: snap.plan, unlimited: snap.unlimited, quota: snap.quota },
    },
    200,
    NO_STORE_HEADERS
  );
});

app.get("/api/v1/keys", async (c) => {
  const auth = await resolveAuth(c);
  if (!auth) {
    return c.json(
      { success: false, error: "AUTHENTICATION_REQUIRED", message: "Authentication required" },
      401
    );
  }
  const keys = await listApiKeys(c.env, auth.user.id);
  const plan = await loadPlanRecord(c.env.DB, auth.user.plan);
  return c.json(
    {
      success: true,
      keys,
      max_api_keys: plan?.max_api_keys ?? (auth.user.plan === "unlimited" ? 100 : 2),
      data: { keys },
    },
    200,
    NO_STORE_HEADERS
  );
});

app.post("/api/v1/keys", async (c) => {
  const auth = await resolveAuth(c);
  if (!auth) {
    return c.json(
      { success: false, error: "AUTHENTICATION_REQUIRED", message: "Authentication required" },
      401
    );
  }
  let body: { name?: unknown; application_id?: unknown; per_key_limit?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: "INVALID_JSON", message: "Invalid JSON body" }, 400);
  }

  const name = typeof body.name === "string" ? body.name.trim().slice(0, 80) : "";
  if (!name) {
    return c.json({ success: false, error: "NAME_REQUIRED", message: "Key name is required" }, 400);
  }
  const appId = typeof body.application_id === "string" ? body.application_id.trim() || null : null;
  let perKeyLimit: number | null = null;
  if (body.per_key_limit !== undefined && body.per_key_limit !== null && body.per_key_limit !== "") {
    const num = Math.floor(Number(body.per_key_limit));
    if (!Number.isFinite(num) || num < 1) {
      return c.json(
        { success: false, error: "INVALID_LIMIT", message: "per_key_limit must be a positive integer" },
        400
      );
    }
    perKeyLimit = num;
  }

  const created = await createApiKey(c.env, auth.user.id, name, appId, perKeyLimit);
  if (created.error) {
    return c.json(
      {
        success: false,
        error: created.error,
        message:
          created.error === "MAX_API_KEYS_REACHED"
            ? "Maximum number of API keys reached for your plan"
            : created.error,
      },
      created.error === "MAX_API_KEYS_REACHED" ? 403 : 400
    );
  }

  return c.json(
    {
      success: true,
      key: created.key,
      secret: created.secret,
      data: { key: created.key, secret: created.secret },
    },
    201,
    NO_STORE_HEADERS
  );
});

app.get("/api/v1/keys/:id", async (c) => {
  const auth = await resolveAuth(c);
  if (!auth) {
    return c.json({ success: false, error: "AUTHENTICATION_REQUIRED" }, 401);
  }
  const keys = await listApiKeys(c.env, auth.user.id);
  const found = keys.find((k) => k.id === c.req.param("id"));
  if (!found) return c.json({ success: false, error: "API_KEY_NOT_FOUND" }, 404);
  return c.json({ success: true, key: found }, 200, NO_STORE_HEADERS);
});

app.patch("/api/v1/keys/:id", async (c) => {
  const auth = await resolveAuth(c);
  if (!auth) {
    return c.json({ success: false, error: "AUTHENTICATION_REQUIRED" }, 401);
  }
  let body: { name?: unknown; per_key_limit?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: "INVALID_JSON" }, 400);
  }
  const updates: { name?: string; per_key_limit?: number | null } = {};
  if (typeof body.name === "string" && body.name.trim()) updates.name = body.name.trim().slice(0, 80);
  if (body.per_key_limit !== undefined) {
    updates.per_key_limit =
      body.per_key_limit === null || body.per_key_limit === ""
        ? null
        : Math.max(1, Math.floor(Number(body.per_key_limit)));
  }
  const updated = await updateApiKey(c.env, auth.user.id, c.req.param("id"), updates);
  if (updated.error) return c.json({ success: false, error: updated.error }, 404);
  return c.json({ success: true, key: updated.key }, 200, NO_STORE_HEADERS);
});

app.delete("/api/v1/keys/:id", async (c) => {
  const auth = await resolveAuth(c);
  if (!auth) {
    return c.json({ success: false, error: "AUTHENTICATION_REQUIRED" }, 401);
  }
  const res = await revokeApiKey(c.env, auth.user.id, c.req.param("id"));
  if (!res.ok) return c.json({ success: false, error: res.error }, 404);
  return c.json({ success: true }, 200, NO_STORE_HEADERS);
});

app.post("/api/v1/keys/:id/rotate", async (c) => {
  const auth = await resolveAuth(c);
  if (!auth) {
    return c.json({ success: false, error: "AUTHENTICATION_REQUIRED" }, 401);
  }
  const rotated = await rotateApiKey(c.env, auth.user.id, c.req.param("id"));
  if (rotated.error) return c.json({ success: false, error: rotated.error }, 404);
  return c.json(
    {
      success: true,
      key: rotated.key,
      secret: rotated.secret,
      data: { key: rotated.key, secret: rotated.secret },
    },
    200,
    NO_STORE_HEADERS
  );
});

// --- Usage API ---

app.get("/api/v1/usage", async (c) => {
  const auth = await resolveAuth(c);
  if (!auth) {
    return c.json({
      success: true,
      mode: "github",
      quota_enabled: false,
      usage: { emoji_used: 0, search_used: 0 },
    });
  }
  const snap = await buildQuotaSnapshot(c.env, auth.user);
  return c.json(
    {
      success: true,
      mode: "github",
      plan: snap.plan.id,
      unlimited: snap.unlimited,
      usage: {
        emoji_used: snap.quota.emoji_used,
        search_used: snap.quota.search_used,
      },
      quota: snap.quota,
    },
    200,
    NO_STORE_HEADERS
  );
});

app.get("/api/v1/usage/history", async (c) => {
  const auth = await resolveAuth(c);
  if (!auth) {
    return c.json({ success: false, error: "AUTHENTICATION_REQUIRED" }, 401);
  }
  let history: Record<string, unknown>[] = [];
  if (await hasTable(c.env.DB, "usage_periods")) {
    const res = await c.env.DB.prepare(
      `SELECT period_id, emoji_used, search_used, reset_at, updated_at
       FROM usage_periods WHERE user_id = ? ORDER BY period_id DESC LIMIT 30`
    )
      .bind(auth.user.id)
      .all<Record<string, unknown>>();
    history = res.results ?? [];
  }
  return c.json({ success: true, history }, 200, NO_STORE_HEADERS);
});

app.get("/api/v1/usage/keys", async (c) => {
  const auth = await resolveAuth(c);
  if (!auth) {
    return c.json({ success: false, error: "AUTHENTICATION_REQUIRED" }, 401);
  }
  const keys = await listApiKeys(c.env, auth.user.id);
  return c.json({ success: true, keys }, 200, NO_STORE_HEADERS);
});

// --- Still-Disabled Future Endpoints (require R2 / Admin secrets) ---

app.all("/api/v1/admin/*", (c) => featureUnavailable(c));
app.all("/api/v1/import/*", (c) => featureUnavailable(c));

// --- Catch-all 404 / Static Assets Fallback ---

app.notFound(async (c) => {
  const url = new URL(c.req.url);
  if (url.pathname.startsWith("/api/")) {
    return c.json(
      {
        success: false,
        error: "NOT_FOUND",
        message: `Endpoint not found: ${c.req.method} ${url.pathname}`,
      },
      404
    );
  }

  if (c.env.ASSETS && typeof c.env.ASSETS.fetch === "function") {
    return c.env.ASSETS.fetch(c.req.raw);
  }

  if (url.pathname === "/" && (c.req.method === "GET" || c.req.method === "HEAD")) {
    return jsonWithMethod(c, {
      service: "bubble-emoji-cloud",
      mode: "github",
      status: "ok",
      endpoints: {
        health: "/health",
        ready: "/health/ready",
        deep: "/health/deep",
        bootstrap: "/api/v1/bubble/bootstrap",
        categories: "/api/v1/categories",
        packs: "/api/v1/packs",
        emojis: "/api/v1/emojis",
        search: "/api/v1/search?q=heart",
      },
    });
  }

  return c.json({ success: false, error: "NOT_FOUND", message: "Not found" }, 404);
});

// Export for Worker runtime and test compatibility
export const onFetch = async (
  request: Request,
  env: Env,
  ctx?: ExecutionContext
): Promise<Response> => {
  try {
    return await app.fetch(request, env, ctx);
  } catch (err) {
    console.error("Unhandled fetch error:", err instanceof Error ? err.message : String(err));
    return new Response(
      JSON.stringify({
        success: false,
        error: "INTERNAL_ERROR",
        message: "Internal server error",
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      }
    );
  }
};

export function clearMemoryCache(): void {
  MEM_CACHE.clear();
}

export { app };

export default {
  fetch: onFetch,
};
