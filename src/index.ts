/**
 * BUBBLE Emoji Cloud - Cloudflare Worker entry point.
 * GitHub + D1 storage mode: metadata from D1, assets from GitHub.
 * Uses D1 database binding named "DB" for emoji metadata queries.
 * Authentication, billing, and admin features disabled (503 FEATURE_UNAVAILABLE).
 */
import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { prettyJSON } from "hono/pretty-json";
import { secureHeaders } from "hono/secure-headers";
import type { Env, ApiResponse, PaginationMeta, UserStatus } from "./types";

// GitHub asset configuration (read-only environment variables)
// Set via wrangler vars: GITHUB_REPO=owner/repo, GITHUB_BRANCH=main
const GITHUB_REPO = "";  
const GITHUB_BRANCH = "";
const GITHUB_BASE_URL = `https://raw.githubusercontent.com/${GITHUB_REPO}/${GITHUB_BRANCH}`;

// Helper: build GitHub raw content URL for an asset
function githubAssetUrl(storage_key: string): string {
  return `${GITHUB_BASE_URL}/github-storage/${storage_key}`;
}

// Create Hono app
const app = new Hono();

// Middleware
app.use(logger());
app.use(cors());
app.use(secureHeaders());

// --- D1 Database Access ---

// Get D1 database binding from the onFetch context
function getDB(env: Env): D1Database {
  return env.DB;
}

// --- Public API Endpoints ---

// GET /health
app.get("/health", async (c) => {
  return new Response(JSON.stringify({ status: "ok", mode: "github" }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});
// GET /health/ready
app.get("/health/ready", async (c) => {
  return new Response(JSON.stringify({ status: "ready", mode: "github" }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});
// GET /health/deep
app.get("/health/deep", async (c) => {
  return new Response(JSON.stringify({ status: "deep_ok", mode: "github" }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});

// GET /api/v1/packs
app.get("/api/v1/packs", async (c) => {
  const env = c.env as unknown as Env;
  const db = getDB(env);
  const packs = await queryPacks(db);
  return new Response(JSON.stringify({ packs }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});

// GET /api/v1/packs/:id
app.get("/api/v1/packs/:id", async (c) => {
  const packId = c.req.param("id");
  const env = c.env as unknown as Env;
  const db = getDB(env);
  const pack = await getPackById(db, packId);
  if (!pack) {
    return new Response(JSON.stringify({ error: "Pack not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }
  const emojiCountResult = await db.prepare(
    `SELECT count(*) as count FROM emojis WHERE pack_id = ${packId}`
  ).first();
  const emojiCount = emojiCountResult?.result?.count || 0;

  return new Response(JSON.stringify({ pack, emoji_count: emojiCount }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});

// GET /api/v1/emojis
app.get("/api/v1/emojis", async (c) => {
  const env = c.env as unknown as Env;
  const db = getDB(env);
  const page = Number(c.req.query("page")) || 1;
  const pageSize = Number(c.req.query("pageSize")) || 50;
  const format = c.req.query("format") || null;
  const status = c.req.query("status") || null;
  const pack_id = c.req.query("pack_id") || null;
  const category = c.req.query("category") || null;

  const result = await queryEmojis(
    db,
    page,
    pageSize,
    format || null,
    status || null,
    pack_id || null,
    category || null
  );

  return new Response(JSON.stringify(result), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});

// GET /api/v1/emojis/:id
app.get("/api/v1/emojis/:id", async (c) => {
  const emojiId = c.req.param("id");
  const env = c.env as unknown as Env;
  const db = getDB(env);
  const emoji = await getEmojiById(db, emojiId);
  if (!emoji) {
    return new Response(JSON.stringify({ error: "Emoji not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }
  const assetUrl = githubAssetUrl(emoji.storage_key);

  return new Response(JSON.stringify({ emoji: { ...emoji, asset_url: assetUrl } }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});

// GET /api/v1/search
app.get("/api/v1/search", async (c) => {
  const env = c.env as unknown as Env;
  const db = getDB(env);
  const query = c.req.query("q") || "";
  const page = Number(c.req.query("page")) || 1;
  const pageSize = Number(c.req.query("pageSize")) || 50;

  if (query.length === 0) {
    return new Response(JSON.stringify({ results: [], query: "", count: 0 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  const result = await searchEmojis(db, query, page, pageSize);

  return new Response(JSON.stringify(result), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});

// POST /api/v1/auth/register - disabled with 503
app.post("/api/v1/auth/register", async (c) => {
  return new Response(JSON.stringify({ error: "FEATURE_UNAVAILABLE" }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  });
});

// POST /api/v1/auth/login - disabled with 503
app.post("/api/v1/auth/login", async (c) => {
  return new Response(JSON.stringify({ error: "FEATURE_UNAVAILABLE" }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  });
});

// GET /api/v1/account - disabled with 503
app.get("/api/v1/account", async (c) => {
  return new Response(JSON.stringify({ error: "FEATURE_UNAVAILABLE" }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  });
});

// GET /api/v1/keys - disabled
app.get("/api/v1/keys", async (c) => {
  return new Response(JSON.stringify({ error: "FEATURE_UNAVAILABLE" }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  });
});

// POST /api/v1/keys - disabled
app.post("/api/v1/keys", async (c) => {
  return new Response(JSON.stringify({ error: "FEATURE_UNAVAILABLE" }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  });
});

// POST /api/v1/admin/users - disabled with 503
app.post("/api/v1/admin/users", async (c) => {
  return new Response(JSON.stringify({ error: "FEATURE_UNAVAILABLE" }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  });
});

// POST /api/v1/admin/emojis - disabled with 503
app.post("/api/v1/admin/emojis", async (c) => {
  return new Response(JSON.stringify({ error: "FEATURE_UNAVAILABLE" }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  });
});

// POST /api/v1/admin/categories - disabled with 503
app.post("/api/v1/admin/categories", async (c) => {
  return new Response(JSON.stringify({ error: "FEATURE_UNAVAILABLE" }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  });
});

// POST /api/v1/admin/stats - disabled with 503
app.post("/api/v1/admin/stats", async (c) => {
  return new Response(JSON.stringify({ error: "FEATURE_UNAVAILABLE" }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  });
});

// POST /api/v1/admin/audit-logs - disabled with 503
app.post("/api/v1/admin/audit-logs", async (c) => {
  return new Response(JSON.stringify({ error: "FEATURE_UNAVAILABLE" }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  });
});

// POST /api/v1/import/upload - disabled with 503
app.post("/api/v1/import/upload", async (c) => {
  return new Response(JSON.stringify({ error: "FEATURE_UNAVAILABLE" }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  });
});

// POST /api/v1/import/manifest - disabled with 503
app.post("/api/v1/import/manifest", async (c) => {
  return new Response(JSON.stringify({ error: "FEATURE_UNAVAILABLE" }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  });
});

// GET /api/v1/usage - simplified without quota tracking
app.get("/api/v1/usage", async (c) => {
  return new Response(JSON.stringify({ usage: { emoji_used: 0, search_used: 0 } }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});

// GET /api/v1/emojis/:id/asset - proxy to GitHub
app.get("/api/v1/emojis/:id/asset", async (c) => {
  const emojiId = c.req.param("id");
  const env = c.env as unknown as Env;
  const db = getDB(env);
  const emoji = await getEmojiById(db, emojiId);
  if (!emoji) {
    return new Response(JSON.stringify({ error: "Emoji not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }
  const assetUrl = githubAssetUrl(emoji.storage_key);

  return new Response(JSON.stringify({ 
    asset_url: assetUrl,
    format: emoji.format,
    name: emoji.name,
    sha256: emoji.sha256
  }), {
    status: 200,
    headers: { 
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=86400",
    },
  });
});

// Default export for test infrastructure compatibility
export const onFetch = async (request: Request, env: Env, ctx: ExecutionContext) => {
  try {
    return await app.fetch(request, env, ctx);
  } catch (e) {
    return new Response(JSON.stringify({ error: "Internal server error" }), {
      status: 500,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }
};

export default {
  fetch: onFetch,
};

// --- D1 Database Query Helpers ---

async function queryEmojis(
  db: D1Database,
  page: number = 1,
  pageSize: number = 50,
  format: string | null = null,
  status: string | null = null,
  pack_id: string | null = null,
  category: string | null = null
) {
  const offset = (page - 1) * pageSize;
  // Use only columns that exist in the emojis table (no created_at/updated_at)
  let sql = `SELECT id, pack_id, name, slug, category, format, storage_key, file_size, sha256, status FROM emojis WHERE 1=1`;
  if (format) {
    sql += ` AND format = ${format}`;
  }
  if (status) {
    sql += ` AND status = ${status}`;
  }
  if (pack_id) {
    sql += ` AND pack_id = ${pack_id}`;
  }
  if (category) {
    sql += ` AND category = ${category}`;
  }
  sql += ` LIMIT ${pageSize} OFFSET ${offset}`;
  const result = await db.prepare(sql).all();

  const countSql = `SELECT count(*) as count FROM emojis WHERE 1=1`;
  const countResult = await db.prepare(countSql).all();
  const total = countResult.results?.[0]?.count || 0;

  return {
    emojis: result.results || [],
    total,
    page,
    pageSize,
  };
}

async function getEmojiById(db: D1Database, emojiId: string) {
  const query = db.prepare(
    `SELECT id, pack_id, name, slug, category, format, storage_key, file_size, sha256, status FROM emojis WHERE id = ${emojiId}`
  );
  const result = await query.first();
  return result?.result || null;
}

async function queryPacks(db: D1Database, status: string | null = null) {
  let sql = `SELECT id, name, slug, description, status, file_count, total_size FROM emoji_packs WHERE 1=1`;
  if (status) {
    sql += ` AND status = ${status}`;
  }
  sql += ` ORDER BY name`;
  const result = await db.prepare(sql).all();
  return result.results || [];
}

async function getPackById(db: D1Database, packId: string) {
  const query = db.prepare(
    `SELECT id, name, slug, description, status, file_count, total_size FROM emoji_packs WHERE id = ${packId}`
  );
  const result = await query.first();
  return result?.result || null;
}

async function searchEmojis(db: D1Database, query: string, page: number = 1, pageSize: number = 50) {
  const offset = (page - 1) * pageSize;
  const searchQuery = `%${query}%`;
  const sql = `
    SELECT id, pack_id, name, slug, category, format, storage_key, file_size, sha256, status
    FROM emojis 
    WHERE name LIKE ${searchQuery} OR slug LIKE ${searchQuery} OR category LIKE ${searchQuery}
    LIMIT ${pageSize} OFFSET ${offset}
  `;
  const totalSql = `
    SELECT count(*) as count FROM emojis 
    WHERE name LIKE ${searchQuery} OR slug LIKE ${searchQuery} OR category LIKE ${searchQuery}
  `;
  const result = await db.prepare(sql).all();
  const totalResult = await db.prepare(totalSql).first();
  const total = totalResult?.result?.count || 0;

  return {
    results: result.results || [],
    total,
    query,
    page,
    pageSize,
  };
}
