export type EmojiFormat = "tgs" | "webp" | "webm" | "png" | "gif" | "json" | "lottie";

export interface BubbleEmojiItem {
  id: string;
  name: string;
  slug: string;
  category: string;
  format: EmojiFormat | string;
  sha256: string;
  file_size: number;
  pack_id: string | null;
  pack_ids?: string[];
  status: string;
  asset_url: string;
  fallback_url: string;
  jsdelivr_url: string;
  raw_url: string;
  proxy_url: string;
  content_type: string;
  cdn_provider: "jsdelivr" | "raw";
}

export interface BubbleCategory {
  slug: string;
  name: string;
  emoji_count: number;
}

export interface BubblePack {
  id: string;
  name: string;
  slug: string;
  file_count: number;
  emoji_count: number;
}

export interface BubblePaginationMeta {
  page: number;
  page_size: number;
  total: number;
  total_pages: number;
  has_next: boolean;
  has_prev: boolean;
}

export interface BubbleClientOptions {
  baseUrl?: string;
  /** "auto" (default): load static lite.json once (0 Worker/D1 load), fallback to API. */
  mode?: "auto" | "cdn" | "api";
  cacheTtlMs?: number;
  storage?: boolean;
  fetch?: typeof fetch;
}

export interface BubbleQueryOptions {
  q?: string;
  category?: string;
  format?: string;
  pack_id?: string;
  pack?: string;
  page?: number;
  pageSize?: number;
  page_size?: number;
}

export interface BubbleClient {
  baseUrl: string;
  mode: "auto" | "cdn" | "api";
  bootstrap(): Promise<{
    success: boolean;
    source?: "cdn" | "api";
    version?: string;
    stats: {
      total_emojis: number;
      total_packs: number;
      total_categories: number;
      formats: Record<string, number>;
    };
    categories: BubbleCategory[];
    packs: BubblePack[];
  }>;
  categories(): Promise<BubbleCategory[]>;
  packs(): Promise<BubblePack[]>;
  emojis(options?: BubbleQueryOptions): Promise<{
    success: boolean;
    source: "cdn" | "api";
    emojis: BubbleEmojiItem[];
    meta: BubblePaginationMeta;
    total: number;
  }>;
  search(query: string, options?: BubbleQueryOptions): Promise<{
    success: boolean;
    source: "cdn" | "api";
    query: string;
    results: BubbleEmojiItem[];
    meta: BubblePaginationMeta;
    total: number;
  }>;
  packEmojis(idOrSlug: string, options?: BubbleQueryOptions): Promise<{
    success: boolean;
    source: "cdn" | "api";
    emojis: BubbleEmojiItem[];
    meta: BubblePaginationMeta;
    total: number;
  }>;
  getEmoji(idOrSlugOrSha: string): Promise<BubbleEmojiItem | null>;
  resolveBatch(ids: string[]): Promise<BubbleEmojiItem[]>;
  random(): Promise<BubbleEmojiItem | null>;
  loadTgsJson(emojiOrId: BubbleEmojiItem | string): Promise<Record<string, unknown>>;
  clearCache(): void;
}

export declare const DEFAULT_BASE_URL: string;
export declare function createClient(options?: BubbleClientOptions): BubbleClient;
export declare function getDefaultClient(): BubbleClient;
export declare function registerComponents(): void;
