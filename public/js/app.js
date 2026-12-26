/**
 * BUBBLE Emoji Cloud - frontend client library.
 * Talks to the Worker API (GitHub + D1 hybrid mode now; full API auth later).
 */

const API_BASE = (() => {
  const el = document.getElementById("bubble-config");
  return el ? el.dataset.apiBase || "" : "";
})();

const SESSION_COOKIE = "bubble_session";

async function api(path, { method = "GET", body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body) {
    init.body = JSON.stringify(body);
    init.headers["Content-Type"] = "application/json";
  }
  const res = await fetch(`${API_BASE}${path}`, init);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { ok: res.ok, status: res.status, data };
}

async function getUser() {
  const res = await api("/api/v1/account");
  if (!res.ok) return null;
  return res.data.user || (res.data.data && res.data.data.user) || null;
}

async function requireAuth() {
  const user = await getUser();
  if (!user) {
    window.dispatchEvent(new CustomEvent("bubble:auth-required"));
    return null;
  }
  return user;
}

async function logout() {
  await api("/api/v1/auth/logout", { method: "POST" });
  document.cookie = `${SESSION_COOKIE}=; Path=/; Max-Age=0`;
  window.location.href = "/login.html";
}

function getAssetProxyUrl(emoji) {
  return emoji.proxy_url || `${API_BASE}/api/v1/emojis/${encodeURIComponent(emoji.id)}/file`;
}

function renderEmojiCard(emoji) {
  const fmt = (emoji.format || "").toLowerCase();
  const safeName = escapeHtml(emoji.name || emoji.slug || "Emoji");
  const isAnimated = fmt === "tgs" || fmt === "webm" || fmt === "gif" || Boolean(emoji.animated);
  const proxyUrl = escapeHtml(getAssetProxyUrl(emoji));

  let inner = "";
  if (fmt === "png" || fmt === "webp" || fmt === "gif") {
    inner = `<img src="${proxyUrl}" alt="${safeName}" loading="lazy">`;
  } else if (fmt === "webm") {
    inner = `<video src="${proxyUrl}" autoplay loop muted playsinline preload="metadata" style="max-width:100%;max-height:100%;object-fit:contain"></video>`;
  } else {
    inner = `<div class="fallback" style="text-align:center;padding:0.5rem"><div style="font-size:0.75rem;color:var(--cyan);font-weight:700">${escapeHtml(fmt.toUpperCase())}</div><div style="font-size:0.7rem;color:var(--text-muted);margin-top:0.25rem;word-break:break-word">${safeName}</div></div>`;
  }

  const card = document.createElement("article");
  card.className = "emoji-card";
  card.innerHTML = `<div class="emoji-preview" aria-label="Preview of ${safeName}">${inner}</div><h3>${safeName}</h3><div class="meta">${escapeHtml(fmt.toUpperCase())} &bull; ${formatBytes(emoji.file_size)}${isAnimated ? " &bull; animated" : ""}</div>`;
  card.addEventListener("click", () => {
    location.href = `emoji.html?id=${encodeURIComponent(emoji.id)}`;
  });
  return card;
}

function escapeHtml(s) {
  const d = document.createElement("div");
  d.textContent = s == null ? "" : String(s);
  return d.innerHTML.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function formatBytes(b) {
  if (!b) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB"];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(b) / Math.log(k)));
  return parseFloat((b / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
}

function relativeTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  const now = new Date();
  const s = Math.floor((now - d) / 1000);
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function toast(msg, kind = "info") {
  const t = document.createElement("div");
  t.className = `alert alert-${kind}`;
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3500);
}

window.Bubble = {
  API_BASE,
  api,
  getUser,
  requireAuth,
  logout,
  getAssetProxyUrl,
  renderEmojiCard,
  toast,
  escapeHtml,
  formatBytes,
  relativeTime,
};
