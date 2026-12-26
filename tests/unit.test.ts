/**
 * BUBBLE Emoji Cloud - unit tests for pure functions.
 * These run in the Node vitest environment and do not require Cloudflare bindings.
 */

import { describe, it, expect, vi } from "vitest";
import { getQuotaPeriod, nextResetAt } from "../src/lib/quota";
import {
  hashPassword,
  verifyPassword,
  generateApiKey,
  verifyApiKey,
  generateSessionToken,
} from "../src/lib/crypto";
import { normalizePagination, paginationMeta } from "../src/lib/db";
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
  resolveAssetPath,
  toCompactEmoji,
} from "../src/lib/github";
import { isSafeName, validateFile, validateManifestStructure } from "../src/lib/import";

function istDateTime(year: number, month: number, day: number, hour: number, minute = 0): Date {
  // Construct a Date in Asia/Kolkata (UTC+05:30) wall-clock time.
  return new Date(Date.UTC(year, month - 1, day, hour - 5, minute - 30));
}

describe("quota period (04:00 IST reset)", () => {
  it("03:59 IST belongs to the previous period", () => {
    const info = getQuotaPeriod(istDateTime(2026, 12, 23, 3, 59));
    expect(info.periodId).toBe("2026-12-22");
    expect(info.hoursUntilReset).toBeGreaterThan(0);
    expect(info.hoursUntilReset).toBeLessThan(1);
  });

  it("04:00 IST starts a new period", () => {
    const info = getQuotaPeriod(istDateTime(2026, 12, 23, 4, 0));
    expect(info.periodId).toBe("2026-12-23");
    const reset = new Date(info.resetAt);
    expect(reset.getUTCHours()).toBe(22);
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
    expect(reset.getUTCDate()).toBe(23);
    expect(reset.getUTCHours()).toBe(22);
  });
});

describe("crypto", () => {
  it("hashPassword and verifyPassword round-trip (Workers-safe 100k iterations)", async () => {
    const hash = await hashPassword("correct-horse-battery-staple");
    expect(hash).toMatch(/^pbkdf2\$100000\$[0-9a-f]+\$[0-9a-f]+$/);
    expect(await verifyPassword("correct-horse-battery-staple", hash)).toBe(true);
    expect(await verifyPassword("wrong-password", hash)).toBe(false);
    expect(await verifyPassword("x", "pbkdf2$99999999$aa$bb")).toBe(false);
    expect(await verifyPassword("x", "pbkdf2$10$zz$bb")).toBe(false);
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
    expect(secret.slice(0, "bbl_live_".length + 8)).toBe(prefix);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await verifyApiKey(secret, hash)).toBe(true);
    expect(await verifyApiKey("bbl_live_wrong", hash)).toBe(false);
  });

  it("session token is generated", () => {
    const t = generateSessionToken();
    expect(t).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(t.length).toBeGreaterThan(20);
  });
});

describe("pagination", () => {
  it("normalizePagination clamps, floors, and defaults", () => {
    expect(normalizePagination(undefined, undefined)).toEqual({ page: 1, pageSize: 20 });
    expect(normalizePagination(0, 0)).toEqual({ page: 1, pageSize: 20 });
    expect(normalizePagination(-3, -10)).toEqual({ page: 1, pageSize: 1 });
    expect(normalizePagination(2.9, 15.7)).toEqual({ page: 2, pageSize: 15 });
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

describe("github storage & CDN helpers", () => {
  const sha = "1e2a439921f5cb6e9b0ebd10a24234f65d4d52f6ac7656a2e218ffddae9eae18";

  it("uses content-addressed path {format}/{sha256}.{format}", () => {
    expect(
      resolveAssetPath({ format: "tgs", sha256: sha, storage_key: "BirthdayCollection/001.tgs" })
    ).toBe(`tgs/${sha}.tgs`);
    expect(resolveAssetPath({ format: "webp", sha256: "", storage_key: sha })).toBe(
      `webp/${sha}.webp`
    );
    expect(() =>
      resolveAssetPath({ format: "bin", sha256: "", storage_key: "../etc/passwd" })
    ).toThrow("INVALID_ASSET_PATH");
  });

  it("builds jsDelivr primary URL and raw GitHub fallback URL", () => {
    const cfg = getGitHubConfig({
      GITHUB_REPO: "Knox-knx/bubble-emoji-",
      GITHUB_BRANCH: "main",
      GITHUB_STORAGE_PREFIX: "/github-storage/assets/",
      ASSET_CDN: "jsdelivr",
    });
    const urls = buildAssetUrls(
      cfg,
      { id: "e1", format: "tgs", sha256: sha, storage_key: "BirthdayCollection/001.tgs" },
      "https://bubble.workers.dev"
    );
    expect(urls.asset_url).toBe(
      `https://cdn.jsdelivr.net/gh/Knox-knx/bubble-emoji-@main/github-storage/assets/tgs/${sha}.tgs`
    );
    expect(urls.fallback_url).toBe(
      `https://raw.githubusercontent.com/Knox-knx/bubble-emoji-/main/github-storage/assets/tgs/${sha}.tgs`
    );
    expect(urls.proxy_url).toBe("https://bubble.workers.dev/api/v1/emojis/e1/file");
    expect(urls.content_type).toBe("application/x-tgsticker");
  });

  it("rejects invalid repo/branch/prefix env values safely", () => {
    const cfg = getGitHubConfig({
      GITHUB_REPO: "bad repo!!",
      GITHUB_BRANCH: "../main",
      GITHUB_STORAGE_PREFIX: "../../secret",
      ASSET_CDN: "raw",
    });
    expect(cfg.repo).toBe("Knox-knx/bubble-emoji-");
    expect(cfg.branch).toBe("main");
    expect(cfg.prefix).toBe("github-storage/assets");
    expect(cfg.cdn).toBe("raw");
  });

  it("falls back from jsDelivr to raw.githubusercontent.com and keeps GITHUB_TOKEN raw-only", async () => {
    const cfg = getGitHubConfig({
      GITHUB_REPO: "Knox-knx/bubble-emoji-",
      GITHUB_BRANCH: "main",
      ASSET_CDN: "jsdelivr",
      GITHUB_TOKEN: "ghp_secret_token",
    });
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(new Response("ok-bytes", { status: 200 }));

    const result = await fetchAssetWithFallback(
      cfg,
      { format: "tgs", sha256: sha, storage_key: `tgs/${sha}.tgs` },
      { fetcher: mockFetch }
    );
    expect(result.ok).toBe(true);
    expect(result.provider).toBe("raw");
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const firstHeaders = new Headers(mockFetch.mock.calls[0][1]?.headers);
    const secondHeaders = new Headers(mockFetch.mock.calls[1][1]?.headers);
    expect(firstHeaders.get("Authorization")).toBeNull();
    expect(secondHeaders.get("Authorization")).toBe("token ghp_secret_token");
  });

  it("maps formats to accurate MIME types and escapes SQL LIKE wildcards", () => {
    expect(formatToContentType("tgs")).toBe("application/x-tgsticker");
    expect(formatToContentType("webp")).toBe("image/webp");
    expect(formatToContentType("webm")).toBe("video/webm");
    expect(escapeLikePattern("100%_done\\now")).toBe("100\\%\\_done\\\\now");
    expect(parseAllowedOrigins("*")).toBe("*");
    expect(parseAllowedOrigins("https://a.com, https://b.com")).toEqual([
      "https://a.com",
      "https://b.com",
    ]);
  });
});

describe("import validators (future API readiness)", () => {
  it("validates real gzip .tgs magic bytes and rejects zip/garbage .tgs", () => {
    const gzipTgs = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00]).buffer;
    const fakeZipTgs = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00]).buffer;
    expect(validateFile("smile.tgs", gzipTgs).ok).toBe(true);
    expect(validateFile("smile.tgs", fakeZipTgs)).toEqual({
      ok: false,
      format: "tgs",
      error: "INVALID_SIGNATURE",
    });
    expect(validateFile("empty.png", new ArrayBuffer(0))).toEqual({
      ok: false,
      format: "png",
      error: "EMPTY_FILE",
    });
  });

  it("rejects unsafe paths and validates manifest arrays & wrapper objects", () => {
    expect(isSafeName("../evil.tgs")).toBe(false);
    expect(isSafeName("/abs/evil.tgs")).toBe(false);
    expect(isSafeName("pack/001.tgs")).toBe(true);

    const validEntry = {
      id: "id1",
      filename: "pack/001.tgs",
      format: "tgs",
      sha256: "a".repeat(64),
      size_bytes: 1234,
      pack_id: "p1",
      pack_name: "Pack 1",
    };
    expect(validateManifestStructure([validEntry]).valid).toBe(true);
    expect(validateManifestStructure({ entries: [validEntry] }).valid).toBe(true);
    expect(validateManifestStructure([]).valid).toBe(false);
    expect(validateManifestStructure([{ ...validEntry, sha256: "bad" }]).valid).toBe(false);
    expect(validateManifestStructure([{ ...validEntry, filename: "../bad.tgs" }]).valid).toBe(
      false
    );
  });
});

describe("low-load caching, compact payloads & universal SDK", () => {
  it("canonicalizes query parameter ordering and computes deterministic weak ETags", () => {
    expect(canonicalCacheUrl("https://a.test/api/v1/emojis?page=1&format=tgs&compact=1")).toBe(
      canonicalCacheUrl("https://a.test/api/v1/emojis?compact=1&page=1&format=tgs")
    );
    const e1 = computeWeakEtag('{"ok":true}');
    const e2 = computeWeakEtag('{"ok":true}');
    const e3 = computeWeakEtag('{"ok":false}');
    expect(e1).toMatch(/^W\/"[0-9a-f]{16}-\d+"$/);
    expect(e1).toBe(e2);
    expect(e1).not.toBe(e3);
  });

  it("builds compact emoji objects, CDN templates, and deduplicated capped batch IDs", () => {
    const cfg = getGitHubConfig({
      GITHUB_REPO: "Knox-knx/bubble-emoji-",
      GITHUB_BRANCH: "main",
      ASSET_CDN: "jsdelivr",
    });
    const sha = "a".repeat(64);
    const compact = toCompactEmoji(cfg, {
      id: "id1",
      name: "Heart",
      slug: "heart",
      category: "expressions",
      format: "tgs",
      sha256: sha,
      file_size: 1234,
      storage_key: `tgs/${sha}.tgs`,
    });
    expect(compact).toEqual({
      id: "id1",
      n: "Heart",
      s: "heart",
      c: "expressions",
      f: "tgs",
      h: sha,
      sz: 1234,
      url: `https://cdn.jsdelivr.net/gh/Knox-knx/bubble-emoji-@main/github-storage/assets/tgs/${sha}.tgs`,
    });
    expect(getCdnTemplates(cfg, "https://bubble.test").proxy_template).toBe(
      "https://bubble.test/api/v1/emojis/{id}/file"
    );
    expect(parseBatchIds(" a, b, a, , c ")).toEqual(["a", "b", "c"]);
    expect(parseBatchIds(Array.from({ length: 80 }, (_, i) => `id${i}`).join(","), 50)).toHaveLength(
      50
    );
  });

  it("runs public/sdk/bubble-emoji.js in zero-load CDN mode against real public/catalogue/lite.json", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const litePath = path.resolve(process.cwd(), "public/catalogue/lite.json");
    const liteJson = JSON.parse(fs.readFileSync(litePath, "utf8"));
    expect(liteJson.items.length).toBe(1594);
    expect(liteJson.packs.length).toBe(18);
    expect(liteJson.cats.length).toBe(11);

    const sdk = await import("../public/sdk/bubble-emoji.js");
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(liteJson), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    const client = sdk.createClient({
      baseUrl: "https://bubble.test",
      mode: "cdn",
      storage: false,
      fetch: mockFetch,
    });

    const bs = await client.bootstrap();
    expect(bs.source).toBe("cdn");
    expect(bs.stats.total_emojis).toBe(1594);
    const searched = await client.search("red heart", { pageSize: 5 });
    expect(searched.source).toBe("cdn");
    expect(searched.total).toBeGreaterThan(0);
    expect(searched.results[0].name).toBe("Red Heart");
    const batch = await client.resolveBatch([searched.results[0].id, searched.results[0].id]);
    expect(batch.length).toBe(1);
    const bday = await client.packEmojis("birthday-collection", { pageSize: 10 });
    expect(bday.total).toBe(60);
    // Only 1 network fetch happened (lite.json) across ALL operations!
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
