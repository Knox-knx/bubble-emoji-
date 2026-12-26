/**
 * BUBBLE Emoji Cloud - shared TypeScript types
 */

export type PlanId = "free" | "pro" | "business" | "unlimited";

export type UserStatus = "active" | "suspended";

export type PackStatus = "pending" | "published" | "archived";
export type EmojiStatus = "pending" | "published" | "archived";
export type JobStatus = "pending" | "processing" | "completed" | "failed";
export type AssetCdnProvider = "jsdelivr" | "raw";

export interface Env {
  /** D1 metadata database (always required). */
  DB: D1Database;
  /** Optional Cloudflare Workers Static Assets binding (serves ./public). */
  ASSETS?: Fetcher;
  /** Optional future-API bindings (not enabled in GitHub + D1 hybrid mode). */
  BUCKET?: R2Bucket;
  QUOTA?: DurableObjectNamespace;

  APP_NAME: string;
  APP_ENV: string;
  API_VERSION: string;
  STORAGE_MODE?: string;
  QUOTA_TIMEZONE: string;
  QUOTA_RESET_HOUR: string;
  QUOTA_RESET_MINUTE: string;
  SESSION_COOKIE_NAME: string;
  SESSION_COOKIE_SAMESITE: string;
  SESSION_COOKIE_SECURE: string;
  SESSION_TTL_SECONDS: string;
  MAX_UPLOAD_BYTES: string;
  MAX_ARCHIVE_BYTES: string;

  // GitHub storage configuration (read-only vars)
  GITHUB_REPO?: string;
  GITHUB_BRANCH?: string;
  GITHUB_STORAGE_PREFIX?: string;
  ASSET_CDN?: string;
  ASSET_CACHE_TTL?: string;
  ALLOWED_ORIGINS?: string;
  DEMO_ASSET_ID?: string;

  // Optional configured domains (set in production via wrangler vars/secrets)
  PUBLIC_DOMAIN?: string;
  API_DOMAIN?: string;
  CDN_DOMAIN?: string;
  DOCS_DOMAIN?: string;

  // Secrets (set via `wrangler secret put`)
  GITHUB_TOKEN?: string;
  SESSION_SECRET?: string;
  ADMIN_SECRET_KEY?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  RAZORPAY_WEBHOOK_SECRET?: string;
}

export interface EmojiRecord {
  id: string;
  pack_id: string | null;
  name: string;
  slug: string;
  category: string | null;
  format: string;
  storage_key: string;
  file_size: number;
  sha256: string;
  status: string;
  created_at?: string;
  updated_at?: string;
}

export interface EmojiAssetUrls {
  asset_url: string;
  fallback_url: string;
  jsdelivr_url: string;
  raw_url: string;
  proxy_url: string;
  asset_path: string;
  content_type: string;
  cdn_provider: AssetCdnProvider;
}

export type EmojiWithUrls = EmojiRecord & EmojiAssetUrls;

export interface PackRecord {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  status: string;
  file_count: number;
  total_size: number;
  emoji_count?: number;
  created_at?: string;
  updated_at?: string;
}

export interface CategoryRecord {
  id: number | string;
  name: string;
  slug: string;
  description: string | null;
  emoji_count?: number;
  created_at?: string;
  updated_at?: string;
}

export interface Plan {
  id: PlanId;
  name: string;
  slug: string;
  daily_emoji_limit: number;
  daily_search_limit: number;
  max_api_keys: number;
  download_allowed: boolean;
  save_allowed: boolean;
  catalog_access: "limited" | "premium" | "all";
  support_level: "basic" | "high" | "enterprise";
}

export interface User {
  id: string;
  email: string;
  name?: string | null;
  plan: PlanId;
  status: UserStatus;
  email_verified: boolean;
  created_at: string;
  updated_at: string;
}

export interface ApiKey {
  id: string;
  user_id: string;
  application_id?: string | null;
  name: string;
  key_prefix: string;
  per_key_limit?: number | null;
  last_used_at?: string | null;
  revoked: boolean;
  created_at: string;
}

export interface Emoji {
  id: string;
  pack_id?: string | null;
  name: string;
  slug: string;
  category?: string | null;
  format: string;
  storage_key: string;
  file_size: number;
  width?: number | null;
  height?: number | null;
  animated: boolean;
  duration_ms?: number | null;
  sha256: string;
  status: EmojiStatus;
  tags?: string[];
  metadata?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface Pack {
  id: string;
  name: string;
  slug: string;
  description?: string | null;
  category_id?: string | null;
  source?: string | null;
  attribution?: string | null;
  status: PackStatus;
  file_count: number;
  total_size: number;
  created_by?: string | null;
  created_at: string;
  updated_at: string;
}

export interface UsagePeriod {
  id: string;
  user_id: string;
  period_id: string;
  emoji_used: number;
  search_used: number;
  reset_at: string;
  updated_at: string;
}

export interface QuotaResult {
  allowed: boolean;
  plan: PlanId;
  limit: number;
  used: number;
  remaining: number;
  reset_at: string;
  timezone: string;
}

export interface PaginationMeta {
  page: number;
  page_size: number;
  total: number;
  total_pages: number;
  has_next: boolean;
  has_prev: boolean;
}

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  message?: string;
  plan?: PlanId;
  limit?: number;
  used?: number;
  remaining?: number;
  reset_at?: string;
  timezone?: string;
}

export interface SearchResult {
  emojis: Emoji[];
  meta: PaginationMeta;
}

export interface UploadedFileInfo {
  filename: string;
  size: number;
  type: string;
  sha256: string;
  storage_key: string;
}

export interface ImportSummary {
  total_files: number;
  imported: number;
  failed: number;
  duplicates: number;
  files: Array<{
    filename: string;
    status: string;
    storage_key?: string;
    error?: string;
  }>;
}
