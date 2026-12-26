/**
 * BUBBLE Emoji Cloud — Universal Zero-Dependency SDK & Web Components
 *
 * Works in ANY website or app:
 *   - Vanilla HTML (<script src="https://bubble-emoji-cloud.knox-chat.workers.dev/sdk/bubble-emoji.js"></script>)
 *   - React / Next.js / Vue / Svelte / Angular
 *   - Android / iOS / Flutter WebViews
 *   - Node.js 18+ (via fetch)
 *
 * Designed for minimum load:
 *   - "auto" mode loads the edge-cached static `/catalogue/lite.json` snapshot ONCE
 *     (0 Worker invocations, 0 D1 reads) and persists it in localStorage for 24h.
 *   - Multi-word search, category, format & pack filtering run locally in <1ms.
 *   - Automatic multi-CDN failover: jsDelivr -> raw.githubusercontent.com -> Worker /file proxy.
 *   - In-flight request deduplication + native DecompressionStream gzip cache for .tgs stickers.
 *   - Lazy <bubble-emoji> and Shadow-DOM <bubble-emoji-picker> Web Components.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.BubbleEmoji = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DEFAULT_BASE_URL = (() => {
    try {
      if (typeof document !== "undefined" && document.currentScript && document.currentScript.src) {
        return new URL(document.currentScript.src).origin;
      }
      if (typeof location !== "undefined" && /^https?:/.test(location.origin)) {
        return location.origin;
      }
    } catch {
      // ignore
    }
    return "https://bubble-emoji-cloud.knox-chat.workers.dev";
  })();

  const CONTENT_TYPES = {
    tgs: "application/x-tgsticker",
    webp: "image/webp",
    webm: "video/webm",
    png: "image/png",
    gif: "image/gif",
    json: "application/json; charset=utf-8",
    lottie: "application/json; charset=utf-8",
  };

  const LOTTIE_CDN_URL = "https://cdn.jsdelivr.net/npm/lottie-web@5.12.2/build/player/lottie.min.js";
  const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
  const STORAGE_KEY_PREFIX = "bubble_emoji_lite_v1:";

  let lottiePromise = null;
  function ensureLottie() {
    if (typeof window === "undefined") return Promise.reject(new Error("Browser required"));
    if (window.lottie) return Promise.resolve(window.lottie);
    if (lottiePromise) return lottiePromise;
    lottiePromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = LOTTIE_CDN_URL;
      s.async = true;
      s.crossOrigin = "anonymous";
      s.onload = () => (window.lottie ? resolve(window.lottie) : reject(new Error("lottie failed")));
      s.onerror = () => {
        lottiePromise = null;
        reject(new Error("Failed to load lottie-web"));
      };
      document.head.appendChild(s);
    });
    return lottiePromise;
  }

  function safeReadStorage(key) {
    try {
      if (typeof localStorage === "undefined") return null;
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function safeWriteStorage(key, value) {
    try {
      if (typeof localStorage === "undefined") return;
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Storage quota full or blocked (private mode / WebView).
    }
  }

  function slugify(str) {
    return String(str || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
  }

  function createClient(options) {
    const opts = options || {};
    const baseUrl = String(opts.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    const mode = opts.mode || "auto"; // "auto" | "cdn" | "api"
    const cacheTtlMs = typeof opts.cacheTtlMs === "number" ? opts.cacheTtlMs : DEFAULT_CACHE_TTL_MS;
    const useStorage = opts.storage !== false;
    const fetcher = opts.fetch || (typeof fetch !== "undefined" ? fetch.bind(globalThis) : null);
    const storageKey = STORAGE_KEY_PREFIX + baseUrl;

    let liteData = null;
    let liteLoadedAt = 0;
    let litePromise = null;
    let indexState = null;

    const memCache = new Map();
    const inflight = new Map();
    const tgsCache = new Map();

    function buildUrlsFromParts(id, format, sha256, cdn) {
      const fmt = String(format || "").toLowerCase();
      const sha = String(sha256 || "").toLowerCase();
      const primaryBase =
        (cdn && cdn.primary) ||
        "https://cdn.jsdelivr.net/gh/Knox-knx/bubble-emoji-@main/github-storage/assets";
      const rawBase =
        (cdn && cdn.raw) ||
        "https://raw.githubusercontent.com/Knox-knx/bubble-emoji-/main/github-storage/assets";
      const rel = `${fmt}/${sha}.${fmt}`;
      const assetUrl = `${primaryBase}/${rel}`;
      const rawUrl = `${rawBase}/${rel}`;
      const proxyUrl = `${baseUrl}/api/v1/emojis/${encodeURIComponent(id)}/file`;
      return {
        asset_url: assetUrl,
        fallback_url: rawUrl,
        jsdelivr_url: assetUrl,
        raw_url: rawUrl,
        proxy_url: proxyUrl,
        content_type: CONTENT_TYPES[fmt] || "application/octet-stream",
        cdn_provider: "jsdelivr",
      };
    }

    function expandLite(data) {
      const cdn = data.cdn;
      const fmts = data.fmts || [];
      const cats = (data.cats || []).map((c) => ({
        slug: c[0],
        name: c[1],
        emoji_count: c[2],
      }));
      const packs = (data.packs || []).map((p) => ({
        id: p[0],
        name: p[1],
        slug: p[2],
        file_count: p[3],
        emoji_count: p[3],
      }));

      const byId = new Map();
      const bySha = new Map();
      const byPack = new Map();
      const items = (data.items || []).map((row) => {
        const id = row[0];
        const name = row[1];
        const cat = cats[row[2]] ? cats[row[2]].slug : "";
        const format = fmts[row[3]] || "tgs";
        const sha256 = row[4];
        const fileSize = row[5];
        const packIdxs = row[6] || [];
        const packIds = packIdxs.map((idx) => (packs[idx] ? packs[idx].id : null)).filter(Boolean);
        const emoji = Object.assign(
          {
            id,
            name,
            slug: `${slugify(name)}-${sha256.slice(0, 8)}`,
            category: cat,
            format,
            sha256,
            file_size: fileSize,
            pack_id: packIds[0] || null,
            pack_ids: packIds,
            status: "published",
            _q: `${name} ${cat} ${format} ${sha256}`.toLowerCase(),
          },
          buildUrlsFromParts(id, format, sha256, cdn)
        );
        byId.set(id, emoji);
        bySha.set(sha256, emoji);
        for (const pid of packIds) {
          let list = byPack.get(pid);
          if (!list) {
            list = [];
            byPack.set(pid, list);
          }
          list.push(emoji);
        }
        return emoji;
      });

      return { version: data.v, cdn, fmts, cats, packs, items, byId, bySha, byPack };
    }

    function expandCompactResponse(json) {
      const cdn = json.cdn || {};
      const list = json.emojis || json.results || [];
      return list.map((it) => {
        const id = it.id;
        const format = it.f || it.format;
        const sha = it.h || it.sha256;
        const urls = buildUrlsFromParts(id, format, sha, cdn);
        return Object.assign(
          {
            id,
            name: it.n != null ? it.n : it.name,
            slug: it.s != null ? it.s : it.slug,
            category: it.c != null ? it.c : it.category,
            format,
            sha256: sha,
            file_size: it.sz != null ? it.sz : it.file_size,
            status: "published",
          },
          urls
        );
      });
    }

    function dedupeFetchJson(url, ttlMs) {
      const now = Date.now();
      const cached = memCache.get(url);
      if (cached && now - cached.at < ttlMs) {
        return Promise.resolve(cached.data);
      }
      if (inflight.has(url)) {
        return inflight.get(url);
      }
      const p = fetcher(url)
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
          return res.json();
        })
        .then((data) => {
          memCache.set(url, { at: Date.now(), data });
          return data;
        })
        .finally(() => {
          inflight.delete(url);
        });
      inflight.set(url, p);
      return p;
    }

    async function loadLite() {
      const now = Date.now();
      if (indexState && now - liteLoadedAt < cacheTtlMs) {
        return indexState;
      }
      if (litePromise) return litePromise;

      if (useStorage) {
        const stored = safeReadStorage(storageKey);
        if (stored && stored.data && stored.data.items && now - stored.at < cacheTtlMs) {
          liteData = stored.data;
          liteLoadedAt = stored.at;
          indexState = expandLite(liteData);
          return indexState;
        }
      }

      const liteUrl = `${baseUrl}/catalogue/lite.json`;
      litePromise = fetcher(liteUrl)
        .then((res) => {
          if (!res.ok) throw new Error(`lite.json HTTP ${res.status}`);
          return res.json();
        })
        .then((data) => {
          liteData = data;
          liteLoadedAt = Date.now();
          indexState = expandLite(data);
          if (useStorage) {
            safeWriteStorage(storageKey, { at: liteLoadedAt, data });
          }
          return indexState;
        })
        .finally(() => {
          litePromise = null;
        });

      return litePromise;
    }

    async function tryLite() {
      if (mode === "api") return null;
      try {
        return await loadLite();
      } catch (err) {
        if (mode === "cdn") throw err;
        return null;
      }
    }

    function paginateArray(arr, page, pageSize) {
      const p = Math.max(1, Math.floor(Number(page) || 1));
      const ps = Math.min(200, Math.max(1, Math.floor(Number(pageSize) || 40)));
      const total = arr.length;
      const totalPages = Math.ceil(total / ps) || 1;
      const start = (p - 1) * ps;
      return {
        items: arr.slice(start, start + ps),
        meta: {
          page: p,
          page_size: ps,
          total,
          total_pages: totalPages,
          has_next: p < totalPages,
          has_prev: p > 1,
        },
      };
    }

    function stripInternal(e) {
      if (!e) return null;
      const copy = Object.assign({}, e);
      delete copy._q;
      return copy;
    }

    function filterLocal(idx, query, filterOpts) {
      const q = String(query || "").trim().toLowerCase();
      const terms = q ? q.split(/\s+/).filter(Boolean).slice(0, 6) : [];
      const cat = filterOpts.category ? String(filterOpts.category).toLowerCase() : "";
      const fmt = filterOpts.format ? String(filterOpts.format).toLowerCase() : "";
      const packRaw = filterOpts.pack_id || filterOpts.pack || "";
      let source = idx.items;

      if (packRaw) {
        const packObj = idx.packs.find((p) => p.id === packRaw || p.slug === packRaw);
        source = idx.byPack.get(packObj ? packObj.id : packRaw) || [];
      }

      const matched = source.filter((item) => {
        if (cat && item.category.toLowerCase() !== cat) return false;
        if (fmt && item.format.toLowerCase() !== fmt) return false;
        for (let i = 0; i < terms.length; i++) {
          if (!item._q.includes(terms[i])) return false;
        }
        return true;
      });

      if (q) {
        matched.sort((a, b) => {
          const an = a.name.toLowerCase();
          const bn = b.name.toLowerCase();
          const as = an === q ? 0 : an.startsWith(q) ? 1 : 2;
          const bs = bn === q ? 0 : bn.startsWith(q) ? 1 : 2;
          if (as !== bs) return as - bs;
          return an.localeCompare(bn);
        });
      }

      return matched;
    }

    async function bootstrap() {
      const idx = await tryLite();
      if (idx) {
        const formatCounts = {};
        for (const it of idx.items) {
          formatCounts[it.format] = (formatCounts[it.format] || 0) + 1;
        }
        return {
          success: true,
          source: "cdn",
          version: idx.version,
          stats: {
            total_emojis: idx.items.length,
            total_packs: idx.packs.length,
            total_categories: idx.cats.length,
            formats: formatCounts,
          },
          cdn: idx.cdn,
          categories: idx.cats,
          packs: idx.packs,
        };
      }
      return dedupeFetchJson(`${baseUrl}/api/v1/bubble/bootstrap`, 5 * 60 * 1000);
    }

    async function categories() {
      const idx = await tryLite();
      if (idx) return idx.cats;
      const json = await dedupeFetchJson(`${baseUrl}/api/v1/categories`, 5 * 60 * 1000);
      return json.categories || [];
    }

    async function packs() {
      const idx = await tryLite();
      if (idx) return idx.packs;
      const json = await dedupeFetchJson(`${baseUrl}/api/v1/packs`, 5 * 60 * 1000);
      return json.packs || [];
    }

    async function emojis(filterOpts) {
      const f = filterOpts || {};
      const page = f.page || 1;
      const pageSize = f.pageSize || f.page_size || 48;
      const idx = await tryLite();
      if (idx) {
        const matched = filterLocal(idx, f.q || "", f);
        const paged = paginateArray(matched, page, pageSize);
        return {
          success: true,
          source: "cdn",
          emojis: paged.items.map(stripInternal),
          meta: paged.meta,
          total: paged.meta.total,
        };
      }
      const params = new URLSearchParams({
        page: String(page),
        page_size: String(pageSize),
        compact: "1",
      });
      if (f.category) params.set("category", f.category);
      if (f.format) params.set("format", f.format);
      if (f.pack_id || f.pack) params.set("pack_id", f.pack_id || f.pack);
      if (f.q) params.set("q", f.q);
      const json = await dedupeFetchJson(`${baseUrl}/api/v1/emojis?${params}`, 60 * 1000);
      return {
        success: true,
        source: "api",
        emojis: expandCompactResponse(json),
        meta: json.meta,
        total: json.total,
      };
    }

    async function search(query, filterOpts) {
      const f = Object.assign({}, filterOpts || {}, { q: query });
      const res = await emojis(f);
      return {
        success: true,
        source: res.source,
        query: String(query || ""),
        results: res.emojis,
        meta: res.meta,
        total: res.total,
      };
    }

    async function packEmojis(idOrSlug, filterOpts) {
      return emojis(Object.assign({}, filterOpts || {}, { pack_id: idOrSlug }));
    }

    async function getEmoji(idOrSlugOrSha) {
      const key = String(idOrSlugOrSha || "").trim();
      if (!key) return null;
      const idx = await tryLite();
      if (idx) {
        const found =
          idx.byId.get(key) ||
          idx.bySha.get(key.toLowerCase()) ||
          idx.items.find((e) => e.slug === key || e.id.startsWith(key));
        if (found) return stripInternal(found);
      }
      const json = await dedupeFetchJson(
        `${baseUrl}/api/v1/emojis/${encodeURIComponent(key)}`,
        5 * 60 * 1000
      );
      return json && json.emoji ? json.emoji : null;
    }

    async function resolveBatch(ids) {
      const uniqueIds = Array.from(new Set((ids || []).map((x) => String(x).trim()).filter(Boolean))).slice(0, 50);
      if (uniqueIds.length === 0) return [];
      const idx = await tryLite();
      if (idx) {
        return uniqueIds
          .map((id) => idx.byId.get(id) || idx.bySha.get(id.toLowerCase()))
          .filter(Boolean)
          .map(stripInternal);
      }
      const params = new URLSearchParams({ ids: uniqueIds.join(","), compact: "1" });
      const json = await dedupeFetchJson(`${baseUrl}/api/v1/emojis/batch?${params}`, 60 * 1000);
      return expandCompactResponse(json);
    }

    async function random() {
      const idx = await tryLite();
      if (idx && idx.items.length > 0) {
        const pick = idx.items[Math.floor(Math.random() * idx.items.length)];
        return stripInternal(pick);
      }
      const json = await fetcher(`${baseUrl}/api/v1/emojis/random`).then((r) => r.json());
      return json.emoji || null;
    }

    async function loadTgsJson(emojiOrId) {
      const emoji = typeof emojiOrId === "string" ? await getEmoji(emojiOrId) : emojiOrId;
      if (!emoji) throw new Error("Emoji not found");
      if (tgsCache.has(emoji.sha256)) return tgsCache.get(emoji.sha256);

      const candidates = [emoji.asset_url, emoji.fallback_url, emoji.proxy_url].filter(Boolean);
      const promise = (async () => {
        if (typeof DecompressionStream === "undefined") {
          throw new Error("DecompressionStream not supported in this runtime");
        }
        let lastErr;
        for (const url of candidates) {
          try {
            const res = await fetcher(url);
            if (!res.ok || !res.body) {
              lastErr = new Error(`HTTP ${res.status}`);
              continue;
            }
            const ds = new DecompressionStream("gzip");
            const data = await new Response(res.body.pipeThrough(ds)).json();
            return data;
          } catch (err) {
            lastErr = err;
          }
        }
        tgsCache.delete(emoji.sha256);
        throw lastErr || new Error(`Failed to load TGS ${emoji.id}`);
      })();

      // Keep cache bounded (~250 animations) to prevent unbounded memory growth in long sessions.
      if (tgsCache.size > 250) {
        const firstKey = tgsCache.keys().next().value;
        tgsCache.delete(firstKey);
      }
      tgsCache.set(emoji.sha256, promise);
      return promise;
    }

    function clearCache() {
      memCache.clear();
      tgsCache.clear();
      indexState = null;
      liteData = null;
      liteLoadedAt = 0;
      try {
        if (typeof localStorage !== "undefined") localStorage.removeItem(storageKey);
      } catch {
        // ignore
      }
    }

    return {
      baseUrl,
      mode,
      bootstrap,
      categories,
      packs,
      emojis,
      search,
      packEmojis,
      getEmoji,
      resolveBatch,
      random,
      loadTgsJson,
      clearCache,
      urls: (emoji) => buildUrlsFromParts(emoji.id, emoji.format, emoji.sha256, indexState && indexState.cdn),
    };
  }

  let defaultClient = null;
  function getDefaultClient() {
    if (!defaultClient) defaultClient = createClient();
    return defaultClient;
  }

  // --- Lazy Web Components (<bubble-emoji> and <bubble-emoji-picker>) ---
  function registerComponents() {
    if (typeof window === "undefined" || !("customElements" in window)) return;

    if (!customElements.get("bubble-emoji")) {
      class BubbleEmojiElement extends HTMLElement {
        static get observedAttributes() {
          return ["emoji-id", "src", "format", "size", "autoplay", "base-url"];
        }
        constructor() {
          super();
          this.attachShadow({ mode: "open" });
          this._observer = null;
          this._anim = null;
          this._video = null;
          this._rendered = false;
        }
        connectedCallback() {
          this._setupSize();
          if ("IntersectionObserver" in window) {
            this._observer = new IntersectionObserver(
              (entries) => {
                for (const entry of entries) {
                  if (entry.isIntersecting) {
                    if (!this._rendered) this._render();
                    else {
                      if (this._anim && this.hasAttribute("autoplay")) this._anim.play();
                      if (this._video && this.hasAttribute("autoplay")) this._video.play().catch(() => {});
                    }
                  } else {
                    if (this._anim) this._anim.pause();
                    if (this._video) this._video.pause();
                  }
                }
              },
              { rootMargin: "120px" }
            );
            this._observer.observe(this);
          } else {
            this._render();
          }
        }
        disconnectedCallback() {
          if (this._observer) this._observer.disconnect();
          if (this._anim) this._anim.destroy();
          this._anim = null;
          this._video = null;
        }
        attributeChangedCallback(name, oldVal, newVal) {
          if (oldVal === newVal) return;
          if (name === "size") this._setupSize();
          else if (this.isConnected) {
            this._rendered = false;
            this._render();
          }
        }
        _setupSize() {
          const size = parseInt(this.getAttribute("size") || "48", 10) || 48;
          this.style.display = "inline-flex";
          this.style.alignItems = "center";
          this.style.justifyContent = "center";
          this.style.width = `${size}px`;
          this.style.height = `${size}px`;
          this.style.verticalAlign = "middle";
        }
        async _render() {
          this._rendered = true;
          const sr = this.shadowRoot;
          sr.innerHTML = "";
          if (this._anim) {
            this._anim.destroy();
            this._anim = null;
          }
          this._video = null;

          const baseUrl = this.getAttribute("base-url");
          const client = baseUrl ? createClient({ baseUrl }) : getDefaultClient();
          const id = this.getAttribute("emoji-id");
          let emoji = null;

          if (id) {
            emoji = await client.getEmoji(id).catch(() => null);
          } else if (this.getAttribute("src")) {
            emoji = {
              id: "",
              name: this.getAttribute("alt") || "Emoji",
              format: (this.getAttribute("format") || "webp").toLowerCase(),
              asset_url: this.getAttribute("src"),
              fallback_url: "",
              proxy_url: "",
              sha256: this.getAttribute("src"),
            };
          }
          if (!emoji || !this.isConnected) return;

          const autoplay = this.getAttribute("autoplay") !== "false";
          const fmt = String(emoji.format || "").toLowerCase();
          const urls = [emoji.asset_url, emoji.fallback_url, emoji.proxy_url].filter(Boolean);

          if (fmt === "webp" || fmt === "png" || fmt === "gif") {
            const img = document.createElement("img");
            let tryIdx = 0;
            img.src = urls[0];
            img.alt = emoji.name || "Emoji";
            img.loading = "lazy";
            img.decoding = "async";
            img.style.cssText = "width:100%;height:100%;object-fit:contain;display:block";
            img.onerror = () => {
              tryIdx++;
              if (tryIdx < urls.length) img.src = urls[tryIdx];
            };
            sr.appendChild(img);
            return;
          }

          if (fmt === "webm") {
            const vid = document.createElement("video");
            let tryIdx = 0;
            vid.src = urls[0];
            vid.loop = true;
            vid.muted = true;
            vid.playsInline = true;
            vid.preload = "metadata";
            vid.autoplay = autoplay;
            vid.style.cssText = "width:100%;height:100%;object-fit:contain;display:block";
            vid.onerror = () => {
              tryIdx++;
              if (tryIdx < urls.length) vid.src = urls[tryIdx];
            };
            this._video = vid;
            sr.appendChild(vid);
            return;
          }

          if (fmt === "tgs") {
            const box = document.createElement("div");
            box.style.cssText = "width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:10px;color:#94a3b8";
            sr.appendChild(box);
            try {
              const [lottie, animData] = await Promise.all([
                ensureLottie(),
                client.loadTgsJson(emoji),
              ]);
              if (!this.isConnected) return;
              box.textContent = "";
              this._anim = lottie.loadAnimation({
                container: box,
                renderer: "svg",
                loop: true,
                autoplay,
                animationData: animData,
              });
            } catch {
              box.textContent = (emoji.name || "TGS").slice(0, 4);
            }
          }
        }
      }
      customElements.define("bubble-emoji", BubbleEmojiElement);
    }

    if (!customElements.get("bubble-emoji-picker")) {
      class BubbleEmojiPickerElement extends HTMLElement {
        static get observedAttributes() {
          return ["theme", "format", "category", "base-url", "placeholder", "page-size"];
        }
        constructor() {
          super();
          this.attachShadow({ mode: "open" });
          this._q = "";
          this._cat = "";
          this._fmt = "";
          this._page = 1;
          this._timer = null;
          this._cats = [];
        }
        connectedCallback() {
          this._cat = this.getAttribute("category") || "";
          this._fmt = this.getAttribute("format") || "";
          this._mount();
          this._loadData();
        }
        _client() {
          const baseUrl = this.getAttribute("base-url");
          return baseUrl ? createClient({ baseUrl }) : getDefaultClient();
        }
        _mount() {
          const theme = this.getAttribute("theme") === "light" ? "light" : "dark";
          const isLight = theme === "light";
          const placeholder = this.getAttribute("placeholder") || "Search 1,594 emojis...";

          this.shadowRoot.innerHTML = `
            <style>
              :host { display: block; font-family: system-ui, -apple-system, sans-serif; }
              .wrap {
                background: ${isLight ? "#ffffff" : "#0b1220"};
                color: ${isLight ? "#0f172a" : "#e2e8f0"};
                border: 1px solid ${isLight ? "#e2e8f0" : "#1e293b"};
                border-radius: 14px;
                display: flex;
                flex-direction: column;
                height: 100%;
                min-height: 360px;
                max-height: 520px;
                overflow: hidden;
              }
              .top { padding: 10px; display: flex; gap: 6px; border-bottom: 1px solid ${isLight ? "#e2e8f0" : "#1e293b"}; }
              input, select {
                background: ${isLight ? "#f8fafc" : "#030712"};
                color: inherit;
                border: 1px solid ${isLight ? "#cbd5e1" : "#334155"};
                border-radius: 8px;
                padding: 6px 8px;
                font-size: 13px;
                outline: none;
              }
              input { flex: 1; min-width: 0; }
              .cats {
                display: flex;
                gap: 6px;
                padding: 8px 10px;
                overflow-x: auto;
                scrollbar-width: none;
                border-bottom: 1px solid ${isLight ? "#e2e8f0" : "#1e293b"};
              }
              .cats::-webkit-scrollbar { display: none; }
              .pill {
                border: 1px solid ${isLight ? "#cbd5e1" : "#334155"};
                background: transparent;
                color: inherit;
                font-size: 11px;
                padding: 4px 8px;
                border-radius: 999px;
                cursor: pointer;
                white-space: nowrap;
              }
              .pill.active {
                background: #06b6d4;
                border-color: #06b6d4;
                color: #030712;
                font-weight: 700;
              }
              .grid {
                flex: 1;
                overflow-y: auto;
                padding: 10px;
                display: grid;
                grid-template-columns: repeat(auto-fill, minmax(64px, 1fr));
                gap: 6px;
                align-content: start;
              }
              .item {
                border: 1px solid transparent;
                background: ${isLight ? "#f1f5f9" : "#111827"};
                border-radius: 10px;
                padding: 6px 4px;
                cursor: pointer;
                display: flex;
                flex-direction: column;
                align-items: center;
                gap: 4px;
                color: inherit;
              }
              .item:hover { border-color: #06b6d4; }
              .lbl {
                font-size: 10px;
                max-width: 100%;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
                opacity: 0.78;
              }
              .foot {
                padding: 6px 10px;
                display: flex;
                justify-content: space-between;
                align-items: center;
                font-size: 11px;
                opacity: 0.85;
                border-top: 1px solid ${isLight ? "#e2e8f0" : "#1e293b"};
              }
              .pg {
                background: transparent;
                color: inherit;
                border: 1px solid ${isLight ? "#cbd5e1" : "#334155"};
                border-radius: 6px;
                padding: 3px 8px;
                font-size: 11px;
                cursor: pointer;
              }
              .pg:disabled { opacity: 0.35; cursor: default; }
              .empty { grid-column: 1 / -1; text-align: center; padding: 32px 8px; font-size: 13px; opacity: 0.7; }
            </style>
            <div class="wrap">
              <div class="top">
                <input id="q" type="search" placeholder="${placeholder.replace(/"/g, "&quot;")}" />
                <select id="fmt" aria-label="Format">
                  <option value="">All</option>
                  <option value="tgs">TGS</option>
                  <option value="webp">WEBP</option>
                  <option value="webm">WEBM</option>
                </select>
              </div>
              <div class="cats" id="cats"></div>
              <div class="grid" id="grid"><div class="empty">Loading…</div></div>
              <div class="foot">
                <span id="info"></span>
                <div>
                  <button class="pg" id="prev" type="button">‹</button>
                  <button class="pg" id="next" type="button">›</button>
                </div>
              </div>
            </div>
          `;

          const qEl = this.shadowRoot.getElementById("q");
          const fmtEl = this.shadowRoot.getElementById("fmt");
          fmtEl.value = this._fmt;

          qEl.addEventListener("input", () => {
            clearTimeout(this._timer);
            this._timer = setTimeout(() => {
              this._q = qEl.value.trim();
              this._page = 1;
              this._renderGrid();
            }, 120);
          });
          fmtEl.addEventListener("change", () => {
            this._fmt = fmtEl.value;
            this._page = 1;
            this._renderGrid();
          });
          this.shadowRoot.getElementById("prev").addEventListener("click", () => {
            if (this._page > 1) {
              this._page--;
              this._renderGrid();
            }
          });
          this.shadowRoot.getElementById("next").addEventListener("click", () => {
            this._page++;
            this._renderGrid();
          });
        }
        async _loadData() {
          const client = this._client();
          try {
            this._cats = await client.categories();
            this._renderCats();
          } catch {
            // ignore
          }
          await this._renderGrid();
        }
        _renderCats() {
          const box = this.shadowRoot.getElementById("cats");
          if (!box) return;
          box.innerHTML = "";
          const addPill = (slug, label) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "pill" + (this._cat === slug ? " active" : "");
            btn.textContent = label;
            btn.addEventListener("click", () => {
              this._cat = slug;
              this._page = 1;
              this._renderCats();
              this._renderGrid();
            });
            box.appendChild(btn);
          };
          addPill("", "All");
          for (const c of this._cats) {
            addPill(c.slug, c.name);
          }
        }
        async _renderGrid() {
          const grid = this.shadowRoot.getElementById("grid");
          const info = this.shadowRoot.getElementById("info");
          const prev = this.shadowRoot.getElementById("prev");
          const next = this.shadowRoot.getElementById("next");
          const pageSize = parseInt(this.getAttribute("page-size") || "36", 10) || 36;
          const client = this._client();

          try {
            const res = await client.emojis({
              q: this._q,
              category: this._cat,
              format: this._fmt,
              page: this._page,
              pageSize,
            });
            const items = res.emojis || [];
            const meta = res.meta || { page: 1, total_pages: 1, total: items.length, has_prev: false, has_next: false };
            grid.innerHTML = "";
            if (!items.length) {
              const empty = document.createElement("div");
              empty.className = "empty";
              empty.textContent = "No emojis found";
              grid.appendChild(empty);
            } else {
              for (const emoji of items) {
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "item";
                btn.title = emoji.name;

                const el = document.createElement("bubble-emoji");
                el.setAttribute("emoji-id", emoji.id);
                el.setAttribute("size", "40");
                if (this.getAttribute("base-url")) {
                  el.setAttribute("base-url", this.getAttribute("base-url"));
                }
                const lbl = document.createElement("span");
                lbl.className = "lbl";
                lbl.textContent = emoji.name;

                btn.appendChild(el);
                btn.appendChild(lbl);
                btn.addEventListener("click", () => {
                  this.dispatchEvent(
                    new CustomEvent("bubble-select", {
                      detail: emoji,
                      bubbles: true,
                      composed: true,
                    })
                  );
                });
                grid.appendChild(btn);
              }
            }
            info.textContent = `${meta.total} emojis · ${meta.page}/${meta.total_pages} (${res.source || "cdn"})`;
            prev.disabled = !meta.has_prev;
            next.disabled = !meta.has_next;
          } catch {
            grid.innerHTML = '<div class="empty">Unable to load emojis</div>';
          }
        }
      }
      customElements.define("bubble-emoji-picker", BubbleEmojiPickerElement);
    }
  }

  registerComponents();

  return {
    DEFAULT_BASE_URL,
    createClient,
    registerComponents,
    getDefaultClient,
  };
});
