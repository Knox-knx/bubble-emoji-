# BUBBLE Emoji Cloud — Cloudflare Worker Hosting & UptimeRobot Setup

This guide deploys **BUBBLE Emoji Cloud** in **GitHub + D1 hybrid mode** (for Bubble Chats now, ready for full auth/quota API later).

- **Metadata**: Cloudflare D1 (`bubble-emoji-cloud`, 11 categories, 18 packs, 1,594 emojis, 1,782 pack relations)
- **Assets**: GitHub repo `Knox-knx/bubble-emoji-` (branch `main`, path `github-storage/assets/{format}/{sha256}.{format}`)
- **Primary CDN**: jsDelivr (`cdn.jsdelivr.net/gh/...`) — avoids GitHub raw `429` rate limits
- **Fallback CDN**: `raw.githubusercontent.com` — automatic failover in `/api/v1/emojis/:id/file`
- **Web UI**: Served from `./public` via Cloudflare Workers Static Assets (`[assets]`)

---

## 1. Prerequisites

1. Verify your GitHub repository (`Knox-knx/bubble-emoji-`, branch `main`) is **public** and contains `github-storage/assets/{tgs,webp,webm}/`.
2. Authenticate Wrangler with your Cloudflare account:
   ```bash
   npx wrangler login
   ```
3. (If deploying to a new Cloudflare account) Create a new D1 database and update `database_id` in `wrangler.toml`:
   ```bash
   npx wrangler d1 create bubble-emoji-cloud
   ```

---

## 2. Seed / Repair Remote D1 Database

Run the verified, idempotent seed script (creates tables/indexes if missing, repairs any truncated 50-char pack IDs, populates all 11 categories, 18 published packs, 1,594 published emojis with real names and content-addressed `storage_key`s, and 1,782 pack relations):

```bash
npm run db:seed:remote
```

Verify the remote database row counts:

```bash
npx wrangler d1 execute bubble-emoji-cloud --remote --command "SELECT 'categories' AS tbl, count(*) AS cnt FROM emoji_categories UNION ALL SELECT 'packs', count(*) FROM emoji_packs UNION ALL SELECT 'emojis', count(*) FROM emojis UNION ALL SELECT 'relations', count(*) FROM emoji_pack_relations;"
```

Expected counts: `categories=11`, `packs=18`, `emojis=1594`, `relations=1782`.

---

## 3. Deploy to Cloudflare Workers

```bash
npm run typecheck
npm test
npm run deploy
```

Wrangler prints your live URL, e.g.:
```text
https://bubble-emoji-cloud.<your-subdomain>.workers.dev
```

*(Optional)* Pin `GITHUB_BRANCH` in `wrangler.toml` to a specific git tag or commit SHA (e.g., `v1.0.0`) once your assets stabilize so jsDelivr caches files permanently.

*(Optional)* Restrict CORS for Bubble Chats in `wrangler.toml`:
```toml
ALLOWED_ORIGINS = "https://your-bubble-chat-domain.com"
```

---

## 4. Quick Live Smoke Checks

Replace `BASE_URL` with your deployed `workers.dev` URL (or custom domain):

```bash
curl -i https://BASE_URL/health
curl -i https://BASE_URL/health/ready
curl -i https://BASE_URL/health/deep
curl -s "https://BASE_URL/api/v1/bubble/bootstrap" | head -c 400
curl -s "https://BASE_URL/api/v1/search?q=heart&page_size=3"
curl -I "https://BASE_URL/api/v1/emojis/ed7f3d4b1701534c0cb4e807f4d017a78391ba4ed8ad22dc5eed032dc82f4a0c/file"
```

Also open in a browser:
- `https://BASE_URL/explore.html` — browse, search, filter all 1,594 emojis
- `https://BASE_URL/status.html` — live liveness / D1 / GitHub asset origin status

---

## 5. UptimeRobot Setup (5-Minute Intervals)

All health endpoints support both **`HEAD`** and **`GET`** and return `Cache-Control: no-store, no-cache, must-revalidate, max-age=0` so Cloudflare never serves a stale green status.

| # | Monitor Name | Type | URL | Method | Expected | Interval |
|---|---|---|---|---|---|---|
| 1 | Bubble Emoji — Liveness | HTTP(s) | `https://BASE_URL/health` | `HEAD` or `GET` | `200` | 5 min |
| 2 | Bubble Emoji — D1 Readiness | Keyword | `https://BASE_URL/health/ready` | `GET` | `200` + `"status":"ready"` | 5 min |
| 3 | Bubble Emoji — Deep (D1 + GitHub) | Keyword | `https://BASE_URL/health/deep` | `GET` | `200` + `"status":"deep_ok"` | 5 min |
| 4 | Bubble Emoji — Catalogue API | Keyword | `https://BASE_URL/api/v1/emojis?limit=1` | `GET` | `200` + `"success":true` | 5 min |
| 5 | Bubble Emoji — Sample Asset Proxy | HTTP(s) | `https://BASE_URL/api/v1/emojis/ed7f3d4b1701534c0cb4e807f4d017a78391ba4ed8ad22dc5eed032dc82f4a0c/file` | `HEAD` | `200` | 5 min |

### Prevent False `403` Alerts on Custom Domains

If you attach a custom domain with Cloudflare **Bot Fight Mode** / WAF enabled:
1. Go to **Cloudflare Dashboard → Security → WAF → Custom rules**.
2. Create a **Skip** rule matching UptimeRobot's official IPs (from `https://api.uptimerobot.com/meta/ips`) and skip **Super Bot Fight Mode**, **Managed Rules**, and **Rate Limiting**.

---

## 6. Bubble Chats Integration Snippet

```js
const EMOJI_API = "https://BASE_URL";

// 1. Load categories, packs, and format counts once on startup
const bootstrap = await fetch(`${EMOJI_API}/api/v1/bubble/bootstrap`).then((r) => r.json());

// 2. Search emojis (multi-word AND search, safe escaping, pagination)
const { results, meta } = await fetch(
  `${EMOJI_API}/api/v1/search?q=${encodeURIComponent("red heart")}&page=1&page_size=24`
).then((r) => r.json());

// 3. Render an emoji in Bubble Chats
//    - webp / png / gif -> <img src={emoji.asset_url} onError={fallback to emoji.fallback_url or emoji.proxy_url} />
//    - webm             -> <video src={emoji.asset_url} autoPlay loop muted playsInline />
//    - tgs              -> gzip-compressed Lottie JSON (use DecompressionStream or pako + lottie-web)
async function loadTgsLottieJson(emoji) {
  for (const url of [emoji.asset_url, emoji.fallback_url, emoji.proxy_url]) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const ds = new DecompressionStream("gzip");
      const decompressed = res.body.pipeThrough(ds);
      return await new Response(decompressed).json();
    } catch {
      // try next fallback URL
    }
  }
  throw new Error(`Failed to load TGS emoji ${emoji.id}`);
}
```

*(Note: The Worker never sends `Content-Encoding: gzip` on `.tgs` files, so browsers never double-decompress the payload before `DecompressionStream` / `pako.inflate()` runs.)*

---

## 7. Enabling Full API Mode Later

The future-API modules in `src/lib/` (`auth.ts`, `crypto.ts`, `quota.ts`, `import.ts`, `r2.ts`) and `src/durable-objects/QuotaEnforcer.ts` have all been audited, fixed, and verified with `tsc --noEmit` (0 errors). When you are ready to launch developer accounts, API keys, and daily quotas:
1. Uncomment `[[r2_buckets]]` and `[[durable_objects.bindings]]` in `wrangler.toml`.
2. Add secrets via `npx wrangler secret put SESSION_SECRET`, etc.
3. Replace the `503 FEATURE_UNAVAILABLE` handlers in `src/index.ts` with route handlers backed by `src/lib/auth.ts`, `src/durable-objects/QuotaEnforcer.ts`, and `src/lib/import.ts`.
