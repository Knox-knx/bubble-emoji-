/**
 * BUBBLE Emoji Cloud - authentication helpers (sessions + API keys).
 *
 * Sessions: cookie-based, token stored as hash in D1, TTL from env.
 * API keys: bearer-token based, secret shown once at creation, hash stored in D1.
 */

import type { Env } from "../types";
import { makeId } from "./db";
import {
  generateSessionToken,
  hashPassword,
  verifyPassword,
  generateApiKey,
  verifyApiKey,
  sha256String,
} from "./crypto";
import type { User, ApiKey, UserStatus } from "../types";

export const SESSION_COOKIE_MAX_AGE_DEFAULT = 30 * 24 * 60 * 60; // 30 days

/** Create a new developer account. */
export async function registerUser(
  env: Env,
  email: string,
  password: string,
  name?: string
): Promise<{ user: User; error?: string }> {
  const existing = await env.DB.prepare(
    "SELECT id FROM users WHERE email = ?"
  ).bind(email).first();
  if (existing) return { user: null as unknown as User, error: "EMAIL_ALREADY_REGISTERED" };

  const passwordHash = await hashPassword(password);
  const id = makeId();
  const now = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO users (id, email, password_hash, name, plan, status, email_verified, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, email, passwordHash, name ?? null, "free", "active", 0, now, now).run();

  const user: User = {
    id,
    email,
    name: name ?? null,
    plan: "free",
    status: "active",
    email_verified: false,
    created_at: now,
    updated_at: now,
  };
  return { user };
}

/** Verify credentials and create a session. Returns session token + user. */
export async function loginUser(
  env: Env,
  email: string,
  password: string,
  ip?: string,
  userAgent?: string
): Promise<{ token: string; user: User; error?: string }> {
  const row = await env.DB.prepare(
    `SELECT id, email, password_hash, name, plan, status, email_verified, created_at, updated_at
     FROM users WHERE email = ?`
  ).bind(email).first<Record<string, unknown>>();
  if (!row) return { token: null as unknown as string, user: null as unknown as User, error: "INVALID_CREDENTIALS" };

  const storedHash = String(row.password_hash);
  if (!(await verifyPassword(password, storedHash))) {
    return { token: null as unknown as string, user: null as unknown as User, error: "INVALID_CREDENTIALS" };
  }
  if (row.status === "suspended") {
    return { token: null as unknown as string, user: null as unknown as User, error: "ACCOUNT_SUSPENDED" };
  }

  const user: User = {
    id: String(row.id),
    email: String(row.email),
    name: row.name ? String(row.name) : null,
    plan: row.plan as User["plan"],
    status: row.status as UserStatus,
    email_verified: Boolean(row.email_verified),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };

  const token = generateSessionToken();
  const tokenHash = await sha256String(token);
  const id = makeId();
  const now = new Date();
  const ttlSeconds = Number(env.SESSION_TTL_SECONDS) || SESSION_COOKIE_MAX_AGE_DEFAULT;
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();

  await env.DB.prepare(
    `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, user.id, tokenHash, expiresAt, now.toISOString(), ip ?? null, userAgent ?? null).run();

  return { token, user };
}

export async function getUserFromSession(env: Env, token: string): Promise<User | null> {
  const tokenHash = await sha256String(token);
  const row = await env.DB.prepare(
    `SELECT s.id, s.user_id, s.expires_at, u.email, u.password_hash, u.name, u.plan, u.status,
            u.email_verified, u.created_at, u.updated_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`
  ).bind(tokenHash, new Date().toISOString()).first<Record<string, unknown>>();
  if (!row) return null;
  return {
    id: String(row.user_id),
    email: String(row.email),
    name: row.name ? String(row.name) : null,
    plan: row.plan as User["plan"],
    status: row.status as UserStatus,
    email_verified: Boolean(row.email_verified),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export async function destroySession(env: Env, token: string): Promise<void> {
  const tokenHash = await sha256String(token);
  await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
}

export async function getUserById(env: Env, id: string): Promise<User | null> {
  const row = await env.DB.prepare(
    `SELECT id, email, name, plan, status, email_verified, created_at, updated_at FROM users WHERE id = ?`
  ).bind(id).first<Record<string, unknown>>();
  if (!row) return null;
  return {
    id: String(row.id),
    email: String(row.email),
    name: row.name ? String(row.name) : null,
    plan: row.plan as User["plan"],
    status: row.status as UserStatus,
    email_verified: Boolean(row.email_verified),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

/** List API keys for a user (secrets never returned). */
export async function listApiKeys(env: Env, userId: string): Promise<ApiKey[]> {
  const rows = await env.DB.prepare(
    `SELECT id, user_id, application_id, name, key_prefix, per_key_limit, last_used_at,
            revoked, created_at
     FROM api_keys WHERE user_id = ? AND revoked = 0
     ORDER BY created_at DESC`
  ).bind(userId).all<Record<string, unknown>>();
  return rows.results.map(r => ({
    id: String(r.id),
    user_id: String(r.user_id),
    application_id: r.application_id ? String(r.application_id) : null,
    name: String(r.name),
    key_prefix: String(r.key_prefix),
    per_key_limit: r.per_key_limit != null ? Number(r.per_key_limit) : null,
    last_used_at: r.last_used_at ? String(r.last_used_at) : null,
    revoked: Boolean(r.revoked),
    created_at: String(r.created_at),
  }));
}

/** Create an API key. Returns the full secret exactly once. */
export async function createApiKey(
  env: Env,
  userId: string,
  name: string,
  applicationId?: string | null,
  perKeyLimit?: number | null
): Promise<{ key: ApiKey; secret: string; error?: string }> {
  // Enforce max keys per plan.
  const user = await getUserById(env, userId);
  if (!user) return { key: null as unknown as ApiKey, secret: "", error: "USER_NOT_FOUND" };
  const plan = await getPlan(env, user.plan);
  const existing = await listApiKeys(env, userId);
  if (plan && existing.length >= plan.max_api_keys) {
    return { key: null as unknown as ApiKey, secret: "", error: "MAX_API_KEYS_REACHED" };
  }

  const generated = await generateApiKey();
  const id = makeId();
  const now = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO api_keys (id, user_id, application_id, name, key_prefix, key_hash, per_key_limit,
                            revoked, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
  ).bind(
    id, userId, applicationId ?? null, name, generated.prefix, generated.hash,
    perKeyLimit ?? null, now, now
  ).run();

  const key: ApiKey = {
    id,
    user_id: userId,
    application_id: applicationId ?? null,
    name,
    key_prefix: generated.prefix,
    per_key_limit: perKeyLimit ?? null,
    last_used_at: null,
    revoked: false,
    created_at: now,
  };
  return { key, secret: generated.secret };
}

export async function revokeApiKey(env: Env, userId: string, keyId: string): Promise<{ ok: boolean; error?: string }> {
  const row = await env.DB.prepare(
    "SELECT id FROM api_keys WHERE id = ? AND user_id = ? AND revoked = 0"
  ).bind(keyId, userId).first();
  if (!row) return { ok: false, error: "API_KEY_NOT_FOUND" };
  await env.DB.prepare("UPDATE api_keys SET revoked = 1, updated_at = ? WHERE id = ?")
    .bind(new Date().toISOString(), keyId).run();
  return { ok: true };
}

export async function rotateApiKey(env: Env, userId: string, keyId: string): Promise<{ key: ApiKey; secret: string; error?: string }> {
  const row = await env.DB.prepare(
    `SELECT name, application_id, per_key_limit FROM api_keys WHERE id = ? AND user_id = ? AND revoked = 0`
  ).bind(keyId, userId).first<Record<string, unknown>>();
  if (!row) return { key: null as unknown as ApiKey, secret: "", error: "API_KEY_NOT_FOUND" };

  // Revoke old, create new with same attributes.
  await env.DB.prepare("UPDATE api_keys SET revoked = 1, updated_at = ? WHERE id = ?")
    .bind(new Date().toISOString(), keyId).run();

  return createApiKey(env, userId, String(row.name), row.application_id ? String(row.application_id) : null,
    row.per_key_limit ? Number(row.per_key_limit) : null);
}

export async function updateApiKey(
  env: Env,
  userId: string,
  keyId: string,
  updates: { name?: string; per_key_limit?: number | null }
): Promise<{ key: ApiKey; error?: string }> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (updates.name !== undefined) { sets.push("name = ?"); params.push(updates.name); }
  if (updates.per_key_limit !== undefined) { sets.push("per_key_limit = ?"); params.push(updates.per_key_limit ?? null); }
  sets.push("updated_at = ?");
  params.push(new Date().toISOString(), keyId, userId);

  await env.DB.prepare(`UPDATE api_keys SET ${sets.join(", ")} WHERE id = ? AND user_id = ? AND revoked = 0`)
    .bind(...params).run();

  const key = await env.DB.prepare(
    `SELECT id, user_id, application_id, name, key_prefix, per_key_limit, last_used_at, revoked, created_at
     FROM api_keys WHERE id = ? AND user_id = ?`
  ).bind(keyId, userId).first<Record<string, unknown>>();
  if (!key) return { key: null as unknown as ApiKey, error: "API_KEY_NOT_FOUND" };
  return { key: {
    id: String(key.id),
    user_id: String(key.user_id),
    application_id: key.application_id ? String(key.application_id) : null,
    name: String(key.name),
    key_prefix: String(key.key_prefix),
    per_key_limit: key.per_key_limit != null ? Number(key.per_key_limit) : null,
    last_used_at: key.last_used_at ? String(key.last_used_at) : null,
    revoked: Boolean(key.revoked),
    created_at: String(key.created_at),
  } };
}

export async function validateApiKey(env: Env, secret: string): Promise<{ key: ApiKey; user: User; error?: string }> {
  const expectedHeader = "bbl_live_";
  if (!secret.startsWith(expectedHeader) || secret.length < expectedHeader.length + 8) {
    return { key: null as unknown as ApiKey, user: null as unknown as User, error: "INVALID_API_KEY" };
  }
  // Prefix is stored as bbl_live_<first 8 chars of random base64url suffix>.
  const prefix = secret.slice(0, expectedHeader.length + 8);
  const rows = await env.DB.prepare(
    `SELECT ak.id, ak.user_id, ak.application_id, ak.name, ak.key_prefix, ak.key_hash, ak.per_key_limit,
            ak.last_used_at, ak.revoked, ak.created_at,
            u.id AS uid, u.email, u.name AS uname, u.plan, u.status, u.email_verified, u.created_at AS uc, u.updated_at AS uu
     FROM api_keys ak
     JOIN users u ON u.id = ak.user_id
     WHERE ak.key_prefix = ? AND ak.revoked = 0`
  ).bind(prefix).all<Record<string, unknown>>();

  let matched: Record<string, unknown> | null = null;
  for (const r of rows.results) {
    if (await verifyApiKey(secret, String(r.key_hash))) {
      matched = r;
      break;
    }
  }
  if (!matched) return { key: null as unknown as ApiKey, user: null as unknown as User, error: "INVALID_API_KEY" };

  const user: User = {
    id: String(matched.uid),
    email: String(matched.email),
    name: matched.uname ? String(matched.uname) : null,
    plan: matched.plan as User["plan"],
    status: matched.status as UserStatus,
    email_verified: Boolean(matched.email_verified),
    created_at: String(matched.uc),
    updated_at: String(matched.uu),
  };
  if (user.status === "suspended") {
    return { key: null as unknown as ApiKey, user, error: "ACCOUNT_SUSPENDED" };
  }

  const key: ApiKey = {
    id: String(matched.id),
    user_id: String(matched.user_id),
    application_id: matched.application_id ? String(matched.application_id) : null,
    name: String(matched.name),
    key_prefix: String(matched.key_prefix),
    per_key_limit: matched.per_key_limit != null ? Number(matched.per_key_limit) : null,
    last_used_at: matched.last_used_at ? String(matched.last_used_at) : null,
    revoked: Boolean(matched.revoked),
    created_at: String(matched.created_at),
  };

  // Touch last_used_at (best effort, non-blocking).
  env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?")
    .bind(new Date().toISOString(), key.id).run();

  return { key, user };
}

async function getPlan(env: Env, planId: string) {
  const row = await env.DB.prepare("SELECT * FROM plans WHERE id = ?").bind(planId).first<Record<string, unknown>>();
  if (!row) return null;
  return {
    id: String(row.id),
    name: String(row.name),
    slug: String(row.slug),
    daily_emoji_limit: Number(row.daily_emoji_limit),
    daily_search_limit: Number(row.daily_search_limit),
    max_api_keys: Number(row.max_api_keys),
    download_allowed: Boolean(row.download_allowed),
    save_allowed: Boolean(row.save_allowed),
    catalog_access: row.catalog_access as "limited" | "premium" | "all",
    support_level: row.support_level as "basic" | "high" | "enterprise",
  };
}
