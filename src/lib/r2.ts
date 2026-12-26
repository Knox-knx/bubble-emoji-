/**
 * BUBBLE Emoji Cloud - R2 storage helpers.
 *
 * Assets are stored with immutable, versioned filenames (sha256-based) so they
 * can be cached aggressively by the CDN. Private/restricted assets are never
 * served from an unrestricted public R2 URL; access is mediated through the
 * Worker with authorisation checks and short-lived signed URLs.
 */

import type { Env } from "../types";

export const SUPPORTED_FORMATS = new Set([
  "tgs",
  "json",
  "lottie",
  "webm",
  "png",
  "webp",
  "gif",
]);

export function formatToContentType(format: string): string {
  const map: Record<string, string> = {
    tgs: "application/x-tgsticker",
    json: "application/json",
    lottie: "application/json",
    webm: "video/webm",
    png: "image/png",
    webp: "image/webp",
    gif: "image/gif",
  };
  return map[format] || "application/octet-stream";
}

/** Build an immutable R2 key: packs/<packId>/<sha256>.<ext> */
export function objectKey(packId: string, sha256: string, ext: string): string {
  return `packs/${packId}/${sha256}.${ext.toLowerCase()}`;
}

export function extFromFilename(filename: string): string {
  return filename.split(".").pop()?.toLowerCase() || "bin";
}

export async function uploadObject(
  env: Env,
  key: string,
  body: ArrayBuffer | Blob | ReadableStream | string,
  options: { contentType?: string; cacheControl?: string } = {}
): Promise<void> {
  if (!env.BUCKET) throw new Error("R2_BUCKET_NOT_CONFIGURED");
  await env.BUCKET.put(key, body, {
    httpMetadata: {
      contentType: options.contentType,
      cacheControl: options.cacheControl ?? "public, max-age=31536000, immutable",
    },
  });
}

export async function getObject(env: Env, key: string): Promise<R2Object | null> {
  if (!env.BUCKET) throw new Error("R2_BUCKET_NOT_CONFIGURED");
  return env.BUCKET.get(key);
}

export async function deleteObject(env: Env, key: string): Promise<void> {
  if (!env.BUCKET) throw new Error("R2_BUCKET_NOT_CONFIGURED");
  await env.BUCKET.delete(key);
}

/**
 * Generate a short-lived signed URL for an authorised download.
 * Uses R2's createSignedUrl if available (Workers), otherwise falls back to
 * proxying through the Worker.
 */
export async function createDownloadUrl(
  env: Env,
  key: string,
  expiresInSeconds = 300
): Promise<string | null> {
  const bucket = env.BUCKET as unknown as R2Bucket & {
    createSignedUrl?: (key: string, opts: { expiration: number }) => Promise<string | Response>;
  };
  if (typeof bucket.createSignedUrl === "function") {
    return (await bucket.createSignedUrl(key, { expiration: expiresInSeconds })) as string;
  }
  return null;
}
