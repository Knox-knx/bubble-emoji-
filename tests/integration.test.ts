/**
 * BUBBLE Emoji Cloud - integration tests against the real Worker fetch handler
 * backed by a REAL in-memory SQLite database (via Node 24's built-in `node:sqlite`)
 * implementing Cloudflare D1's prepared statement contract.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import appModule, { clearMemoryCache } from "../src/index";
import { validateApiKey } from "../src/lib/auth";
import { generateApiKey, hashPassword } from "../src/lib/crypto";
import type { Env } from "../src/types";

/* ------------------------------------------------------------------ */
/* Real SQLite -> D1 adapter                                          */
/* ------------------------------------------------------------------ */

class SqliteD1Database {
  public readonly sqlite: DatabaseSync;
  public failAllQueries = false;

  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
  }

  exec(sql: string) {
    this.sqlite.exec(sql);
  }

  prepare(sql: string) {
    const self = this;
    const makeStmt = (bound: unknown[]) => ({
      bind: (...params: unknown[]) => makeStmt(params),
      first: async <T = Record<string, unknown>>() => {
        if (self.failAllQueries) throw new Error("D1_SIMULATED_OUTAGE");
        const stmt = self.sqlite.prepare(sql);
        const row = stmt.get(...(bound as never[]));
        return (row ?? null) as T | null;
      },
      all: async <T = Record<string, unknown>>() => {
        if (self.failAllQueries) throw new Error("D1_SIMULATED_OUTAGE");
        const stmt = self.sqlite.prepare(sql);
        const results = stmt.all(...(bound as never[])) as T[];
        return { results, success: true, meta: {} };
      },
      run: async () => {
        if (self.failAllQueries) throw new Error("D1_SIMULATED_OUTAGE");
        const stmt = self.sqlite.prepare(sql);
        const info = stmt.run(...(bound as never[]));
        return { success: true, meta: { changes: Number(info.changes ?? 0) } };
      },
    });
    return makeStmt([]);
  }

  close() {
    this.sqlite.close();
  }
}

const SHA_HEART = "724627232b3bdeda16a51f1577057d705749bccaaf2eef59968c98856fefb65c";
const SHA_DISCORD = "fb612f26b1014a09d99faabb13c8d553f708aaaea93907858291c5c2dda2ec45";
const SHA_WEBP = "0673f24bc12fcb49c06cd8c00f88ee3d5af7e686c1f8192713f6b32c9f022636";
const SHA_WEBM = "0022c569570c0133303273f20a45d947cf3e77111210e6239159cc094f9679ab";
const SHA_DRAFT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const PACK_EXPR_ID = "f95c3f0cd45343475687b5a3fa9c9d28ec98dd35b8b450f4202d46b82e017b9e";
const PACK_DUP_ID = "4c13b4de289f14fffecd49d1a54f5740afc7238bb1898317a7898c5f4db70418";

function seedCatalogue(db: SqliteD1Database) {
  db.exec(`
    CREATE TABLE emoji_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      slug TEXT NOT NULL UNIQUE,
      description TEXT
    );
    CREATE TABLE emoji_packs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      description TEXT,
      status TEXT DEFAULT 'published',
      file_count INTEGER DEFAULT 0,
      total_size INTEGER DEFAULT 0
    );
    CREATE TABLE emojis (
      id TEXT PRIMARY KEY,
      pack_id TEXT,
      name TEXT NOT NULL,
      slug TEXT NOT NULL,
      category TEXT,
      format TEXT NOT NULL,
      storage_key TEXT NOT NULL,
      file_size INTEGER,
      sha256 TEXT NOT NULL UNIQUE,
      status TEXT DEFAULT 'published'
    );
    CREATE TABLE emoji_pack_relations (
      emoji_id TEXT,
      pack_id TEXT
    );
  `);

  db.exec(`
    INSERT INTO emoji_categories (name, slug, description) VALUES
      ('Expressions', 'expressions', 'Faces and reactions'),
      ('Applications', 'applications', 'App icons'),
      ('Community', 'community', 'Community packs');

    INSERT INTO emoji_packs (id, name, slug, description, status, file_count, total_size) VALUES
      ('${PACK_EXPR_ID}', 'Animated Asian Emoji', 'animated-asian-emoji', 'Expressive pack', 'published', 1, 9276),
      ('${PACK_DUP_ID}', 'Birthday Collection', 'birthday-collection', 'Shared pack', 'published', 1, 9276);

    INSERT INTO emojis (id, pack_id, name, slug, category, format, storage_key, file_size, sha256, status) VALUES
      ('e-heart', '${PACK_EXPR_ID}', 'Red Heart', 'red-heart', 'expressions', 'tgs', 'BirthdayCollection/001.tgs', 9276, '${SHA_HEART}', 'published'),
      ('e-discord', '${PACK_EXPR_ID}', 'Discord Logo', 'discord-logo', 'applications', 'tgs', 'tgs/${SHA_DISCORD}.tgs', 4000, '${SHA_DISCORD}', 'published'),
      ('e-webp', '${PACK_EXPR_ID}', 'Cool Card 100%', 'cool-card-webp', 'community', 'webp', 'webp/${SHA_WEBP}.webp', 4184, '${SHA_WEBP}', 'published'),
      ('e-webm', '${PACK_EXPR_ID}', 'Dance Clip_1', 'dance-clip-webm', 'community', 'webm', 'webm/${SHA_WEBM}.webm', 17244, '${SHA_WEBM}', 'published'),
      ('e-draft', '${PACK_EXPR_ID}', 'Secret Draft', 'secret-draft', 'community', 'tgs', 'tgs/${SHA_DRAFT}.tgs', 1200, '${SHA_DRAFT}', 'pending');

    INSERT INTO emoji_pack_relations (emoji_id, pack_id) VALUES
      ('e-heart', '${PACK_EXPR_ID}'),
      ('e-heart', '${PACK_DUP_ID}'),
      ('e-discord', '${PACK_EXPR_ID}'),
      ('e-webp', '${PACK_EXPR_ID}'),
      ('e-webm', '${PACK_EXPR_ID}');
  `);
}

function makeEnv(db: SqliteD1Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: db as unknown as D1Database,
    ASSETS: {
      fetch: async (req: Request) =>
        new Response(`STATIC:${new URL(req.url).pathname}`, {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
    } as unknown as Fetcher,
    APP_NAME: "BUBBLE Emoji Cloud",
    APP_ENV: "test",
    API_VERSION: "v1",
    STORAGE_MODE: "github",
    QUOTA_TIMEZONE: "Asia/Kolkata",
    QUOTA_RESET_HOUR: "4",
    QUOTA_RESET_MINUTE: "0",
    SESSION_COOKIE_NAME: "bubble_session",
    SESSION_COOKIE_SAMESITE: "Lax",
    SESSION_COOKIE_SECURE: "true",
    SESSION_TTL_SECONDS: "2592000",
    MAX_UPLOAD_BYTES: "52428800",
    MAX_ARCHIVE_BYTES: "104857600",
    GITHUB_REPO: "Knox-knx/bubble-emoji-",
    GITHUB_BRANCH: "main",
    GITHUB_STORAGE_PREFIX: "github-storage/assets",
    ASSET_CDN: "jsdelivr",
    ASSET_CACHE_TTL: "86400",
    ALLOWED_ORIGINS: "*",
    ...overrides,
  };
}

async function req(
  env: Env,
  method: string,
  path: string,
  headers: Record<string, string> = {}
): Promise<Response> {
  return appModule.fetch(
    new Request(`https://bubble.workers.dev${path}`, { method, headers }),
    env,
    { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as ExecutionContext
  );
}

/* ------------------------------------------------------------------ */
/* Tests                                                              */
/* ------------------------------------------------------------------ */

describe("Worker integration (real SQLite D1 + GitHub storage)", () => {
  let db: SqliteD1Database;
  let env: Env;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearMemoryCache();
    db = new SqliteD1Database();
    seedCatalogue(db);
    env = makeEnv(db);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });

  it("serves GET and HEAD health checks with no-store headers", async () => {
    const hGet = await req(env, "GET", "/health");
    expect(hGet.status).toBe(200);
    expect(hGet.headers.get("Cache-Control")).toContain("no-store");
    expect(hGet.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
    const hJson = (await hGet.json()) as any;
    expect(hJson.status).toBe("ok");
    expect(hJson.mode).toBe("github");
    expect(hJson.cdn).toBe("jsdelivr");

    const hHead = await req(env, "HEAD", "/health");
    expect(hHead.status).toBe(200);
    expect(await hHead.text()).toBe("");

    const ready = await req(env, "GET", "/health/ready");
    expect(ready.status).toBe(200);
    const rJson = (await ready.json()) as any;
    expect(rJson.status).toBe("ready");
    expect(rJson.counts.emojis).toBe(5);
  });

  it("returns 503 on /health/ready when D1 is failing or empty", async () => {
    db.failAllQueries = true;
    const failed = await req(env, "GET", "/health/ready");
    expect(failed.status).toBe(503);
    expect(((await failed.json()) as any).checks.d1).toBe("fail");

    db.failAllQueries = false;
    db.exec("DELETE FROM emojis;");
    const empty = await req(env, "GET", "/health/ready");
    expect(empty.status).toBe(503);
    expect(((await empty.json()) as any).checks.catalogue).toBe("empty");
  });

  it("performs real D1 + asset probe in /health/deep", async () => {
    globalThis.fetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response(null, { status: 200 }));

    const deep = await req(env, "GET", "/health/deep");
    expect(deep.status).toBe(200);
    const json = (await deep.json()) as any;
    expect(json.status).toBe("deep_ok");
    expect(json.checks.d1).toBe("ok");
    expect(json.checks.assets).toBe("ok");
    expect(json.counts).toEqual({ emojis: 5, packs: 2, categories: 3 });

    const deepHead = await req(env, "HEAD", "/health/deep");
    expect(deepHead.status).toBe(200);
    expect(await deepHead.text()).toBe("");
  });

  it("returns Bubble Chats bootstrap payload with counts, categories, and packs", async () => {
    const res = await req(env, "GET", "/api/v1/bubble/bootstrap");
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.success).toBe(true);
    expect(json.stats.total_emojis).toBe(4);
    expect(json.stats.formats).toEqual({ tgs: 2, webm: 1, webp: 1 });
    expect(json.categories.length).toBe(3);
    expect(json.packs.length).toBe(2);
    expect(json.cdn.proxy_template).toBe("https://bubble.workers.dev/api/v1/emojis/{id}/file");
  });

  it("lists packs, supports slug lookup, legacy 50-char pack IDs, and pack relations", async () => {
    const listRes = await req(env, "GET", "/api/v1/packs");
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as any;
    expect(listJson.packs.length).toBe(2);

    // Duplicate-only pack still returns its shared emoji via emoji_pack_relations.
    const dupRes = await req(env, "GET", `/api/v1/packs/${PACK_DUP_ID}/emojis`);
    expect(dupRes.status).toBe(200);
    const dupJson = (await dupRes.json()) as any;
    expect(dupJson.total).toBe(1);
    expect(dupJson.emojis[0].id).toBe("e-heart");

    // Legacy 50-char truncated pack ID works cleanly.
    const legacyId = PACK_EXPR_ID.slice(0, 50);
    const detail = await req(env, "GET", `/api/v1/packs/${legacyId}`);
    expect(detail.status).toBe(200);
    expect(((await detail.json()) as any).emoji_count).toBe(4);

    // Slug lookup works too.
    const bySlug = await req(env, "GET", "/api/v1/packs/birthday-collection");
    expect(bySlug.status).toBe(200);
  });

  it("paginates, filters, and enriches emojis with verified content-addressed URLs", async () => {
    const res = await req(env, "GET", "/api/v1/emojis?page=1&page_size=2&format=tgs");
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Total-Count")).toBe("2");
    const json = (await res.json()) as any;
    expect(json.success).toBe(true);
    expect(json.total).toBe(2); // excludes pending e-draft
    expect(json.meta.total_pages).toBe(1);
    expect(json.emojis[0].asset_url).toBe(
      `https://cdn.jsdelivr.net/gh/Knox-knx/bubble-emoji-@main/github-storage/assets/tgs/${SHA_DISCORD}.tgs`
    );
    expect(json.emojis[1].asset_url).toBe(
      `https://cdn.jsdelivr.net/gh/Knox-knx/bubble-emoji-@main/github-storage/assets/tgs/${SHA_HEART}.tgs`
    );

    const badFmt = await req(env, "GET", "/api/v1/emojis?format=exe");
    expect(badFmt.status).toBe(400);

    // Category filter updates total count accurately.
    const catRes = await req(env, "GET", "/api/v1/emojis?category=applications");
    expect(catRes.status).toBe(200);
    expect(((await catRes.json()) as any).total).toBe(1);

    // Static sub-routes do not collide with /:id.
    for (const path of ["/api/v1/emojis/featured", "/api/v1/emojis/recent", "/api/v1/emojis/popular", "/api/v1/emojis/random"]) {
      const sub = await req(env, "GET", path);
      expect(sub.status).toBe(200);
    }
  });

  it("fetches single emoji by id, slug, and sha256 and supports /asset JSON & redirect", async () => {
    const byId = await req(env, "GET", "/api/v1/emojis/e-heart");
    expect(byId.status).toBe(200);
    expect(((await byId.json()) as any).emoji.name).toBe("Red Heart");

    const bySlug = await req(env, "GET", "/api/v1/emojis/discord-logo");
    expect(bySlug.status).toBe(200);

    const bySha = await req(env, "GET", `/api/v1/emojis/${SHA_WEBP}`);
    expect(bySha.status).toBe(200);

    const asset = await req(env, "GET", "/api/v1/emojis/e-heart/asset");
    expect(asset.status).toBe(200);
    const aJson = (await asset.json()) as any;
    expect(aJson.content_type).toBe("application/x-tgsticker");
    expect(aJson.raw_url).toContain(`/tgs/${SHA_HEART}.tgs`);

    const redirect = await req(env, "GET", "/api/v1/emojis/e-heart/asset?redirect=1");
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("Location")).toContain("cdn.jsdelivr.net");

    const missing = await req(env, "GET", "/api/v1/emojis/does-not-exist");
    expect(missing.status).toBe(404);
  });

  it("streams /file with failover, ETag 304, HEAD support, and 502 when both upstreams fail", async () => {
    const payload = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02]);
    globalThis.fetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("cdn miss", { status: 404 }))
      .mockResolvedValueOnce(new Response(payload, { status: 200 }));

    const fileRes = await req(env, "GET", "/api/v1/emojis/e-heart/file");
    expect(fileRes.status).toBe(200);
    expect(fileRes.headers.get("Content-Type")).toBe("application/x-tgsticker");
    expect(fileRes.headers.get("Content-Encoding")).toBeNull();
    expect(fileRes.headers.get("X-Asset-Source")).toBe("raw");
    expect(fileRes.headers.get("ETag")).toBe(`"${SHA_HEART}"`);
    expect(fileRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(new Uint8Array(await fileRes.arrayBuffer())).toEqual(payload);

    // Conditional 304 avoids upstream fetch.
    const notMod = await req(env, "GET", "/api/v1/emojis/e-heart/file", {
      "If-None-Match": `"${SHA_HEART}"`,
    });
    expect(notMod.status).toBe(304);

    // HEAD request returns empty body with headers.
    globalThis.fetch = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 200 }));
    const headRes = await req(env, "HEAD", "/api/v1/emojis/e-heart/file");
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");

    // Both upstreams failing returns 502.
    globalThis.fetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("err", { status: 503 }))
      .mockResolvedValueOnce(new Response("err", { status: 404 }));
    const downRes = await req(env, "GET", "/api/v1/emojis/e-heart/file");
    expect(downRes.status).toBe(502);
  });

  it("handles multi-word search, LIKE wildcard escaping, and resists SQL injection", async () => {
    const multi = await req(env, "GET", "/api/v1/search?q=heart%20red");
    expect(multi.status).toBe(200);
    const mJson = (await multi.json()) as any;
    expect(mJson.total).toBe(1);
    expect(mJson.results[0].id).toBe("e-heart");

    // Literal '%' and '_' must not match arbitrary rows.
    const pct = await req(env, "GET", "/api/v1/search?q=100%25");
    expect(((await pct.json()) as any).total).toBe(1);
    expect(((await (await req(env, "GET", "/api/v1/search?q=Clip_1")).json()) as any).total).toBe(1);

    // SQL injection payload is treated strictly as literal search text.
    const sqli = await req(
      env,
      "GET",
      `/api/v1/search?q=${encodeURIComponent("' OR '1'='1' --")}`
    );
    expect(sqli.status).toBe(200);
    expect(((await sqli.json()) as any).total).toBe(0);

    // Empty search returns 0 cleanly.
    const empty = await req(env, "GET", "/api/v1/search");
    expect(empty.status).toBe(200);
    expect(((await empty.json()) as any).results).toEqual([]);
  });

  it("gates R2/admin-only future endpoints with 503 FEATURE_UNAVAILABLE", async () => {
    const disabled: Array<[string, string]> = [
      ["POST", "/api/v1/admin/users"],
      ["POST", "/api/v1/admin/health"],
      ["POST", "/api/v1/import/upload"],
      ["POST", "/api/v1/import/manifest"],
      ["GET", "/api/v1/emojis/e-heart/download"],
    ];

    for (const [method, path] of disabled) {
      const res = await req(env, method, path);
      expect(res.status, `${method} ${path}`).toBe(503);
      expect(((await res.json()) as any).error).toBe("FEATURE_UNAVAILABLE");
    }

    const usage = await req(env, "GET", "/api/v1/usage");
    expect(usage.status).toBe(200);
  });

  it("supports register, login, account (unlimited), API key CRUD, Bearer auth, and logout", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const authSql = fs.readFileSync(
      path.resolve(process.cwd(), "seed/0002_auth_and_plans.sql"),
      "utf8"
    );
    db.exec(authSql);

    const postJson = (p: string, body: unknown, headers: Record<string, string> = {}) =>
      appModule.fetch(
        new Request(`https://bubble.workers.dev${p}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify(body),
        }),
        env,
        { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as ExecutionContext
      );

    // Register
    const reg = await postJson("/api/v1/auth/register", {
      email: "owner@bubble.test",
      name: "Louis",
      password: "StrongPassword123!",
    });
    expect(reg.status).toBe(201);
    const regJson = (await reg.json()) as any;
    expect(regJson.user.password_hash).toBeUndefined();
    const setCookie = reg.headers.get("set-cookie") || "";
    expect(setCookie).toContain("bubble_session=");
    const cookie = setCookie.split(";")[0];

    // Upgrade to permanent unlimited plan (as done in DB)
    db.prepare("UPDATE users SET plan = 'unlimited', email_verified = 1 WHERE email = ?")
      .bind("owner@bubble.test")
      .run();

    // Wrong password rejected
    const badLogin = await postJson("/api/v1/auth/login", {
      email: "owner@bubble.test",
      password: "wrong-password",
    });
    expect(badLogin.status).toBe(401);

    // Account returns permanent unlimited quota
    const acc = await req(env, "GET", "/api/v1/account", { Cookie: cookie });
    expect(acc.status).toBe(200);
    const accJson = (await acc.json()) as any;
    expect(accJson.unlimited).toBe(true);
    expect(accJson.quota.emoji_remaining).toBe("Unlimited");
    expect(accJson.quota.search_remaining).toBe("Unlimited");

    // Create API key
    const createKey = await postJson("/api/v1/keys", { name: "Bubble Chats" }, { Cookie: cookie });
    expect(createKey.status).toBe(201);
    const ckJson = (await createKey.json()) as any;
    expect(ckJson.secret).toMatch(/^bbl_live_/);
    const keyId = ckJson.key.id;

    // Validate Bearer token on /api/v1/account
    const bearerAcc = await req(env, "GET", "/api/v1/account", {
      Authorization: `Bearer ${ckJson.secret}`,
    });
    expect(bearerAcc.status).toBe(200);
    expect(((await bearerAcc.json()) as any).auth_type).toBe("bearer");

    // List keys never exposes secret/hash
    const listKeys = await req(env, "GET", "/api/v1/keys", { Cookie: cookie });
    expect(listKeys.status).toBe(200);
    const lkJson = (await listKeys.json()) as any;
    expect(lkJson.keys.length).toBe(1);
    expect(lkJson.keys[0].key_hash).toBeUndefined();
    expect(lkJson.max_api_keys).toBe(100);

    // Usage history works
    const hist = await req(env, "GET", "/api/v1/usage/history", { Cookie: cookie });
    expect(hist.status).toBe(200);

    // Rotate & revoke
    const rot = await postJson(`/api/v1/keys/${keyId}/rotate`, {}, { Cookie: cookie });
    expect(rot.status).toBe(200);
    const rotJson = (await rot.json()) as any;
    expect(rotJson.secret).not.toBe(ckJson.secret);
    const del = await req(env, "DELETE", `/api/v1/keys/${rotJson.key.id}`, { Cookie: cookie });
    expect(del.status).toBe(200);

    // Logout invalidates session
    const logout = await postJson("/api/v1/auth/logout", {}, { Cookie: cookie });
    expect(logout.status).toBe(200);
    const after = await req(env, "GET", "/api/v1/account", { Cookie: cookie });
    expect(after.status).toBe(401);
  });

  it("returns JSON 404 for unknown /api/* routes and serves static ASSETS for web UI routes", async () => {
    const api404 = await req(env, "GET", "/api/v1/nonexistent");
    expect(api404.status).toBe(404);
    expect(((await api404.json()) as any).error).toBe("NOT_FOUND");

    const page = await req(env, "GET", "/explore.html");
    expect(page.status).toBe(200);
    expect(await page.text()).toBe("STATIC:/explore.html");
  });

  it("validates API keys correctly in future-API auth module (prefix regression test)", async () => {
    const authDb = new SqliteD1Database();
    authDb.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, password_hash TEXT, name TEXT, plan TEXT, status TEXT, email_verified INTEGER, created_at TEXT, updated_at TEXT);
      CREATE TABLE api_keys (id TEXT PRIMARY KEY, user_id TEXT, application_id TEXT, name TEXT, key_prefix TEXT, key_hash TEXT, per_key_limit INTEGER, last_used_at TEXT, revoked INTEGER, created_at TEXT, updated_at TEXT);
    `);
    const generated = await generateApiKey();
    const pwHash = await hashPassword("secret-pass");
    authDb.prepare(
      `INSERT INTO users VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind("u1", "a@b.com", pwHash, "Dev", "business", "active", 1, "t", "t").run();
    authDb.prepare(
      `INSERT INTO api_keys VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind("k1", "u1", null, "Key", generated.prefix, generated.hash, 0, null, 0, "t", "t").run();

    const authEnv = makeEnv(authDb);
    const ok = await validateApiKey(authEnv, generated.secret);
    expect(ok.error).toBeUndefined();
    expect(ok.key.per_key_limit).toBe(0); // 0 must NOT be coerced to null

    const bad = await validateApiKey(authEnv, "bbl_live_wrongsecret");
    expect(bad.error).toBe("INVALID_API_KEY");
    authDb.close();
  });

  it("serves /api/v1/meta discovery manifest with SDK, static catalogue, and limits", async () => {
    const res = await req(env, "GET", "/api/v1/meta");
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.success).toBe(true);
    expect(json.static_catalogue).toBe("https://bubble.workers.dev/catalogue/lite.json");
    expect(json.sdk.js).toBe("https://bubble.workers.dev/sdk/bubble-emoji.js");
    expect(json.sdk.embed_picker).toBe("https://bubble.workers.dev/embed/picker.html");
    expect(json.limits.max_batch_ids).toBe(50);
  });

  it("supports ?compact=1 payloads, /api/v1/emojis/batch, canonical cache hits, and 304 ETag", async () => {
    // First call: MISS with ETag.
    const first = await req(env, "GET", "/api/v1/emojis?page=1&format=tgs&compact=1");
    expect(first.status).toBe(200);
    expect(first.headers.get("X-Edge-Cache")).toBe("MISS");
    const etag = first.headers.get("ETag") || "";
    expect(etag).toMatch(/^W\/"/);
    const firstJson = (await first.json()) as any;
    expect(firstJson.cdn.proxy_template).toBe("https://bubble.workers.dev/api/v1/emojis/{id}/file");
    expect(firstJson.emojis[0]).toHaveProperty("n");
    expect(firstJson.emojis[0]).toHaveProperty("url");
    expect(firstJson.emojis[0]).not.toHaveProperty("fallback_url");

    // Reordered query params hit the SAME canonical cache entry (0 extra D1 reads!).
    const second = await req(env, "GET", "/api/v1/emojis?compact=1&format=tgs&page=1");
    expect(second.status).toBe(200);
    expect(second.headers.get("X-Edge-Cache")).toBe("MEM");

    // Conditional request with matching ETag returns 304 empty body.
    const notMod = await req(env, "GET", "/api/v1/emojis?compact=1&format=tgs&page=1", {
      "If-None-Match": etag,
    });
    expect(notMod.status).toBe(304);
    expect(await notMod.text()).toBe("");

    // Batch lookup preserves order, deduplicates, and supports sha256.
    const batch = await req(
      env,
      "GET",
      `/api/v1/emojis/batch?ids=e-webm,e-heart,e-webm,${SHA_DISCORD}&compact=1`
    );
    expect(batch.status).toBe(200);
    const bJson = (await batch.json()) as any;
    expect(bJson.count).toBe(3);
    expect(bJson.emojis.map((e: any) => e.id)).toEqual(["e-webm", "e-heart", "e-discord"]);

    // Missing ids returns 400.
    const badBatch = await req(env, "GET", "/api/v1/emojis/batch");
    expect(badBatch.status).toBe(400);
  });
});
