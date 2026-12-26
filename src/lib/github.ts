/**
 * BUBBLE Emoji Cloud - GitHub asset storage & CDN URL helpers.
 *
 * Uses content-addressed paths (`{prefix}/{format}/{sha256}.{format}`) whenever
 * a valid SHA-256 and supported format are present, because all 1,594 unique
 * assets exist at those paths and are immutable for aggressive CDN caching.
 * Supports jsDelivr CDN (default, avoids raw.githubusercontent.com 429 limits)
 * with automatic fallback to raw.githubusercontent.com.
 */

import type { AssetCdnProvider, EmojiAssetUrls, EmojiRecord, Env } from "../types";

export const DEFAULT_GITHUB_REPO = "Knox-knx/bubble-emoji-";
export const DEFAULT_GITHUB_BRANCH = "main";
export const DEFAULT_GITHUB_STORAGE_PREFIX = "github-storage/assets";
export const DEFAULT_ASSET_CACHE_TTL = 86400; // 24 hours upstream cache TTL

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REF_RE = /^[A-Za-z0-9_./-]+$/;

export const ASSET_CONTENT_TYPES: Record<string, string> = {
  tgs: "application/x-tgsticker",
  webp: "image/webp",
  webm: "video/webm",
  png: "image/png",
  gif: "image/gif",
  json: "application/json; charset=utf-8",
  lottie: "application/json; charset=utf-8",
};

export const SUPPORTED_ASSET_FORMATS = new Set(Object.keys(ASSET_CONTENT_TYPES));

export interface GitHubStorageConfig {
  repo: string;
  branch: string;
  prefix: string;
  cdn: AssetCdnProvider;
  cacheTtl: number;
  token?: string;
}

function cleanPrefix(raw: string | undefined): string {
  const value = (raw ?? DEFAULT_GITHUB_STORAGE_PREFIX).trim().replace(/^\/+|\/+$/g, "");
  if (!value || value.includes("..") || value.includes("\\")) {
    return DEFAULT_GITHUB_STORAGE_PREFIX;
  }
  return value;
}

export function getGitHubConfig(env: Partial<Env>): GitHubStorageConfig {
  const candidateRepo = (env.GITHUB_REPO ?? DEFAULT_GITHUB_REPO).trim();
  const repo = REPO_RE.test(candidateRepo) ? candidateRepo : DEFAULT_GITHUB_REPO;

  const candidateBranch = (env.GITHUB_BRANCH ?? DEFAULT_GITHUB_BRANCH).trim();
  const branch =
    REF_RE.test(candidateBranch) && !candidateBranch.includes("..")
      ? candidateBranch
      : DEFAULT_GITHUB_BRANCH;

  const prefix = cleanPrefix(env.GITHUB_STORAGE_PREFIX);
  const cdn: AssetCdnProvider =
    (env.ASSET_CDN ?? "jsdelivr").trim().toLowerCase() === "raw" ? "raw" : "jsdelivr";

  const parsedTtl = Number(env.ASSET_CACHE_TTL);
  const cacheTtl =
    Number.isFinite(parsedTtl) && parsedTtl >= 60 ? Math.floor(parsedTtl) : DEFAULT_ASSET_CACHE_TTL;

  const token = env.GITHUB_TOKEN?.trim() || undefined;
  return { repo, branch, prefix, cdn, cacheTtl, token };
}

export function formatToContentType(format: string): string {
  return ASSET_CONTENT_TYPES[format.toLowerCase()] ?? "application/octet-stream";
}

/**
 * Safely encode each segment of a relative repository path without encoding `/`.
 */
function encodePathSegments(path: string): string {
  return path
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function sanitizeRelativeKey(key: string): string | null {
  const cleaned = key.trim().replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("..") || cleaned.includes("\\")) return null;
  return cleaned;
}

/**
 * Resolve the immutable relative path inside `config.prefix`.
 * Prefers `{format}/{sha256}.{format}` (guaranteed 100% present and content-addressed).
 */
export function resolveAssetPath(
  emoji: Pick<EmojiRecord, "format" | "sha256" | "storage_key">
): string {
  const fmt = (emoji.format || "").trim().toLowerCase();
  const sha = (emoji.sha256 || "").trim().toLowerCase();

  if (SUPPORTED_ASSET_FORMATS.has(fmt) && SHA256_HEX_RE.test(sha)) {
    return `${fmt}/${sha}.${fmt}`;
  }

  const safeKey = sanitizeRelativeKey(emoji.storage_key || "");
  if (safeKey) {
    // Handle legacy D1 rows where storage_key is just a bare 64-hex sha256 string.
    if (SUPPORTED_ASSET_FORMATS.has(fmt) && SHA256_HEX_RE.test(safeKey.toLowerCase())) {
      return `${fmt}/${safeKey.toLowerCase()}.${fmt}`;
    }
    return safeKey;
  }

  throw new Error("INVALID_ASSET_PATH");
}

export function buildRawGitHubUrl(config: GitHubStorageConfig, assetPath: string): string {
  const fullPath = encodePathSegments(`${config.prefix}/${assetPath}`);
  return `https://raw.githubusercontent.com/${config.repo}/${encodePathSegments(config.branch)}/${fullPath}`;
}

export function buildJsDelivrUrl(config: GitHubStorageConfig, assetPath: string): string {
  const fullPath = encodePathSegments(`${config.prefix}/${assetPath}`);
  return `https://cdn.jsdelivr.net/gh/${config.repo}@${encodeURIComponent(config.branch)}/${fullPath}`;
}

export function buildAssetUrls(
  config: GitHubStorageConfig,
  emoji: Pick<EmojiRecord, "id" | "format" | "sha256" | "storage_key">,
  requestOrigin?: string
): EmojiAssetUrls {
  const assetPath = resolveAssetPath(emoji);
  const jsdelivrUrl = buildJsDelivrUrl(config, assetPath);
  const rawUrl = buildRawGitHubUrl(config, assetPath);
  const primary = config.cdn === "raw" ? rawUrl : jsdelivrUrl;
  const fallback = config.cdn === "raw" ? jsdelivrUrl : rawUrl;
  const baseOrigin = requestOrigin ? requestOrigin.replace(/\/+$/, "") : "";
  const proxyUrl = `${baseOrigin}/api/v1/emojis/${encodeURIComponent(emoji.id)}/file`;

  return {
    asset_url: primary,
    fallback_url: fallback,
    jsdelivr_url: jsdelivrUrl,
    raw_url: rawUrl,
    proxy_url: proxyUrl,
    asset_path: `${config.prefix}/${assetPath}`,
    content_type: formatToContentType(emoji.format),
    cdn_provider: config.cdn,
  };
}

export function getCandidateUrls(
  config: GitHubStorageConfig,
  emoji: Pick<EmojiRecord, "format" | "sha256" | "storage_key">
): Array<{ provider: AssetCdnProvider; url: string }> {
  const assetPath = resolveAssetPath(emoji);
  const jsdelivr = { provider: "jsdelivr" as const, url: buildJsDelivrUrl(config, assetPath) };
  const raw = { provider: "raw" as const, url: buildRawGitHubUrl(config, assetPath) };
  return config.cdn === "raw" ? [raw, jsdelivr] : [jsdelivr, raw];
}

export interface UpstreamFetchResult {
  ok: boolean;
  response?: Response;
  provider?: AssetCdnProvider;
  url?: string;
  attempts: Array<{ provider: AssetCdnProvider; url: string; status?: number; error?: string }>;
}

/**
 * Fetch an asset from the primary GitHub CDN with automatic failover to the secondary.
 * Only attaches `GITHUB_TOKEN` when talking directly to `raw.githubusercontent.com`.
 */
export async function fetchAssetWithFallback(
  config: GitHubStorageConfig,
  emoji: Pick<EmojiRecord, "format" | "sha256" | "storage_key">,
  options: { method?: "GET" | "HEAD"; timeoutMs?: number; fetcher?: typeof fetch } = {}
): Promise<UpstreamFetchResult> {
  const method = options.method ?? "GET";
  const timeoutMs = options.timeoutMs ?? 8000;
  const doFetch = options.fetcher ?? fetch;
  const candidates = getCandidateUrls(config, emoji);
  const attempts: UpstreamFetchResult["attempts"] = [];

  for (const candidate of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = new Headers();
      if (candidate.provider === "raw" && config.token) {
        headers.set("Authorization", `token ${config.token}`);
      }
      headers.set("User-Agent", "bubble-emoji-cloud-worker/1.0");

      const init: RequestInit & { cf?: Record<string, unknown> } = {
        method,
        headers,
        signal: controller.signal,
        cf: {
          cacheEverything: true,
          cacheTtl: config.cacheTtl,
        },
      };

      const res = await doFetch(candidate.url, init);
      if (res.ok) {
        return {
          ok: true,
          response: res,
          provider: candidate.provider,
          url: candidate.url,
          attempts: [...attempts, { provider: candidate.provider, url: candidate.url, status: res.status }],
        };
      }
      attempts.push({ provider: candidate.provider, url: candidate.url, status: res.status });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      attempts.push({ provider: candidate.provider, url: candidate.url, error: message });
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: false, attempts };
}

/** Escape SQLite LIKE wildcards (`\`, `%`, `_`) so user input is matched literally. */
export function escapeLikePattern(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** Parse CORS allowed origins from `ALLOWED_ORIGINS` env var. */
export function parseAllowedOrigins(raw: string | undefined): string | string[] {
  const value = (raw ?? "*").trim();
  if (!value || value === "*") return "*";
  const list = value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length === 0 ? "*" : list;
}

/** Build a canonical URL string with sorted query parameters for high cache hit rates. */
export function canonicalCacheUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  const pairs = Array.from(url.searchParams.entries()).sort(([ak, av], [bk, bv]) =>
    ak === bk ? av.localeCompare(bv) : ak.localeCompare(bk)
  );
  url.search = "";
  for (const [k, v] of pairs) {
    url.searchParams.append(k, v);
  }
  return url.toString();
}

/** Fast deterministic weak ETag (FNV-1a 64-bit) so responses avoid heavy hashing overhead. */
export function computeWeakEtag(payload: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let i = 0; i < payload.length; i++) {
    hash ^= BigInt(payload.charCodeAt(i));
    hash = BigInt.asUintN(64, hash * prime);
  }
  return `W/"${hash.toString(16).padStart(16, "0")}-${payload.length}"`;
}

export interface CompactEmojiItem {
  id: string;
  n: string;
  s: string;
  c: string;
  f: string;
  h: string;
  sz: number;
  url: string;
}

/** Return top-level CDN base URLs so compact payloads omit repeated URL prefixes. */
export function getCdnTemplates(config: GitHubStorageConfig, requestOrigin?: string) {
  const primaryBase =
    config.cdn === "raw"
      ? `https://raw.githubusercontent.com/${config.repo}/${encodePathSegments(config.branch)}/${encodePathSegments(config.prefix)}`
      : `https://cdn.jsdelivr.net/gh/${config.repo}@${encodeURIComponent(config.branch)}/${encodePathSegments(config.prefix)}`;
  const rawBase = `https://raw.githubusercontent.com/${config.repo}/${encodePathSegments(config.branch)}/${encodePathSegments(config.prefix)}`;
  const origin = requestOrigin ? requestOrigin.replace(/\/+$/, "") : "";
  return {
    provider: config.cdn,
    primary: primaryBase,
    raw: rawBase,
    proxy_template: `${origin}/api/v1/emojis/{id}/file`,
  };
}

/** Compact emoji representation (~5x smaller JSON than full URL object). */
export function toCompactEmoji(
  config: GitHubStorageConfig,
  emoji: Pick<EmojiRecord, "id" | "name" | "slug" | "category" | "format" | "sha256" | "file_size" | "storage_key">
): CompactEmojiItem {
  const assetPath = resolveAssetPath(emoji);
  const url =
    config.cdn === "raw"
      ? buildRawGitHubUrl(config, assetPath)
      : buildJsDelivrUrl(config, assetPath);
  return {
    id: emoji.id,
    n: emoji.name,
    s: emoji.slug,
    c: emoji.category ?? "",
    f: emoji.format,
    h: emoji.sha256,
    sz: Number(emoji.file_size ?? 0),
    url,
  };
}

/** Parse, trim, deduplicate, and cap comma-separated emoji IDs for batch lookups. */
export function parseBatchIds(raw: string | undefined, maxIds = 50): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const id = part.trim();
    if (!id || id.length > 128 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= maxIds) break;
  }
  return out;
}
