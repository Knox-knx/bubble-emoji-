/**
 * BUBBLE Emoji Cloud - Telegram pack import pipeline.
 *
 * Validates, extracts, de-duplicates and stages emoji assets for admin review
 * before they are published to the catalogue.
 */

import JSZip from "jszip";
import type { Env } from "../types";
import { makeId } from "./db";
import { sha256Buffer } from "./crypto";
import { SUPPORTED_FORMATS, extFromFilename, formatToContentType } from "./r2";

export const MAX_FILES_PER_ARCHIVE = 500;

export interface ImportFileResult {
  filename: string;
  status: "imported" | "duplicate" | "failed";
  storage_key?: string;
  sha256?: string;
  size?: number;
  format?: string;
  error?: string;
}

export interface ImportResult {
  jobId: string;
  totalFiles: number;
  imported: number;
  failed: number;
  duplicates: number;
  files: ImportFileResult[];
}

export interface ManifestEntry {
  id: string;
  filename: string;
  format: string;
  sha256: string;
  size_bytes: number;
  pack_id: string;
  pack_name: string;
}

/** Magic-byte signatures we can validate confidently. */
const MAGIC: Record<string, number[]> = {
  png: [0x89, 0x50, 0x4e, 0x47],
  gif: [0x47, 0x49, 0x46, 0x38],
  webm: [0x1a, 0x45, 0xdf, 0xa3],
  gzip: [0x1f, 0x8b],
  zip: [0x50, 0x4b, 0x03, 0x04],
};

/** Read the first n bytes of an ArrayBuffer. */
function headBytes(buf: ArrayBuffer, n: number): number[] {
  const u = new Uint8Array(buf, 0, Math.min(n, buf.byteLength));
  return Array.from(u);
}

function matchesMagic(buf: ArrayBuffer, magic: number[]): boolean {
  const h = headBytes(buf, magic.length);
  return h.length >= magic.length && magic.every((b, i) => h[i] === b);
}

/** Validate a single file's contents against its declared format. */
export function validateFile(
  filename: string,
  buf: ArrayBuffer
): { ok: boolean; format: string; error?: string } {
  const ext = extFromFilename(filename);
  if (!SUPPORTED_FORMATS.has(ext)) {
    return { ok: false, format: ext, error: "UNSUPPORTED_FORMAT" };
  }
  if (buf.byteLength === 0) {
    return { ok: false, format: ext, error: "EMPTY_FILE" };
  }

  const head = headBytes(buf, 16);

  if (ext === "png" && !matchesMagic(buf, MAGIC.png)) {
    return { ok: false, format: ext, error: "INVALID_SIGNATURE" };
  }
  if (ext === "gif" && !matchesMagic(buf, MAGIC.gif)) {
    return { ok: false, format: ext, error: "INVALID_SIGNATURE" };
  }
  if (ext === "webm" && !matchesMagic(buf, MAGIC.webm)) {
    return { ok: false, format: ext, error: "INVALID_SIGNATURE" };
  }
  if (ext === "webp") {
    const isRiff = matchesMagic(buf, [0x52, 0x49, 0x46, 0x46]);
    const isWebp =
      head.length >= 12 &&
      head[8] === 0x57 &&
      head[9] === 0x45 &&
      head[10] === 0x42 &&
      head[11] === 0x50;
    if (!isRiff || !isWebp) return { ok: false, format: ext, error: "INVALID_SIGNATURE" };
  }
  if (ext === "tgs") {
    // Real Telegram .tgs animated stickers are gzip-compressed Lottie JSON (0x1f 0x8b).
    if (!matchesMagic(buf, MAGIC.gzip)) {
      return { ok: false, format: ext, error: "INVALID_SIGNATURE" };
    }
  }
  if (ext === "json" || ext === "lottie") {
    try {
      const text = new TextDecoder("utf-8").decode(buf);
      JSON.parse(text.trim());
    } catch {
      return { ok: false, format: ext, error: "INVALID_JSON" };
    }
  }

  return { ok: true, format: ext };
}

/** Reject path traversal and dangerous names. */
export function isSafeName(name: string): boolean {
  if (!name || name.includes("..") || name.startsWith("/") || name.includes("\\")) return false;
  const base = name.split("/").pop() || "";
  return base !== "" && base !== "." && base !== "..";
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/\.[^/.]+$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "pack";
}

/** Process an uploaded archive (ZIP) or single file. */
export async function processImportUpload(
  env: Env,
  userId: string,
  fileName: string,
  fileBuffer: ArrayBuffer
): Promise<{ jobId: string; summary: ImportResult; packId: string }> {
  if (!env.BUCKET) {
    throw new Error("R2_BUCKET_NOT_CONFIGURED");
  }

  const jobId = makeId();
  const results: ImportFileResult[] = [];
  let imported = 0;
  let failed = 0;
  let duplicates = 0;

  const isZip = fileName.toLowerCase().endsWith(".zip");
  const entries: Array<{ name: string; data: ArrayBuffer }> = [];

  if (isZip) {
    const zip = await JSZip.loadAsync(fileBuffer);
    const fileNames = Object.keys(zip.files);
    if (fileNames.length > MAX_FILES_PER_ARCHIVE) {
      throw new Error(`ARCHIVE_TOO_LARGE: max ${MAX_FILES_PER_ARCHIVE} files`);
    }
    for (const fn of fileNames) {
      const entry = zip.files[fn];
      if (entry.dir) continue;
      if (!isSafeName(fn)) {
        results.push({ filename: fn, status: "failed", error: "PATH_TRAVERSAL" });
        failed++;
        continue;
      }
      const data = await entry.async("arraybuffer");
      entries.push({ name: fn, data });
    }
  } else {
    if (!isSafeName(fileName)) {
      results.push({ filename: fileName, status: "failed", error: "PATH_TRAVERSAL" });
      failed++;
    } else {
      entries.push({ name: fileName, data: fileBuffer });
    }
  }

  // Check existing SHA-256 duplicates across the whole catalogue once.
  const existingHashes = new Set<string>();
  const rows = await env.DB.prepare("SELECT sha256 FROM emojis").all<{ sha256: string }>();
  for (const r of rows.results ?? []) {
    if (r.sha256) existingHashes.add(r.sha256.toLowerCase());
  }

  const packId = makeId();
  const now = new Date().toISOString();
  const packName = fileName.replace(/\.[^/.]+$/, "");
  const packSlug = `${slugify(packName)}-${packId.slice(0, 8)}`;

  await env.DB.prepare(
    `INSERT INTO emoji_packs (id, name, slug, description, source, attribution, status, file_count, total_size, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, 0, ?, ?, ?)`
  )
    .bind(packId, packName, packSlug, "", "", "", userId, now, now)
    .run();

  await env.DB.prepare(
    `INSERT INTO import_jobs (id, status, pack_name, pack_id, total_files, processed_files, failed_files, created_by, created_at, updated_at)
     VALUES (?, 'processing', ?, ?, ?, 0, 0, ?, ?, ?)`
  )
    .bind(jobId, fileName, packId, entries.length, userId, now, now)
    .run();

  for (const entry of entries) {
    const { name, data } = entry;
    const validation = validateFile(name, data);
    if (!validation.ok) {
      results.push({
        filename: name,
        status: "failed",
        error: validation.error,
        size: data.byteLength,
      });
      failed++;
      continue;
    }

    const sha256 = (await sha256Buffer(data)).toLowerCase();
    if (existingHashes.has(sha256)) {
      results.push({
        filename: name,
        status: "duplicate",
        sha256,
        size: data.byteLength,
        format: validation.format,
      });
      duplicates++;
      continue;
    }
    existingHashes.add(sha256);

    const ext = validation.format;
    const key = `imports/${jobId}/${sha256}.${ext}`;
    await env.BUCKET.put(key, data, {
      httpMetadata: { contentType: formatToContentType(ext) },
    });

    results.push({
      filename: name,
      status: "imported",
      storage_key: key,
      sha256,
      size: data.byteLength,
      format: ext,
    });
    imported++;

    await env.DB.prepare(
      `INSERT INTO import_files (id, job_id, filename, status, storage_key, sha256, created_at)
       VALUES (?, ?, ?, 'imported', ?, ?, ?)`
    )
      .bind(makeId(), jobId, name, key, sha256, now)
      .run();
  }

  const totalSize = results
    .filter((r) => r.status === "imported")
    .reduce((acc, r) => acc + (r.size || 0), 0);

  await env.DB.prepare(
    `UPDATE import_jobs SET status = 'completed', processed_files = ?, failed_files = ?, total_files = ?, updated_at = ? WHERE id = ?`
  )
    .bind(imported, failed, entries.length, now, jobId)
    .run();

  await env.DB.prepare(
    `UPDATE emoji_packs SET file_count = ?, total_size = ?, updated_at = ? WHERE id = ?`
  )
    .bind(imported, totalSize, now, packId)
    .run();

  const summary: ImportResult = {
    jobId,
    totalFiles: entries.length + (results.length - entries.length),
    imported,
    failed,
    duplicates,
    files: results,
  };

  return { jobId, summary, packId };
}

export async function listImportJobs(env: Env, userId: string) {
  const rows = await env.DB.prepare(
    `SELECT ij.*, COUNT(if2.id) AS file_rows
     FROM import_jobs ij
     LEFT JOIN import_files if2 ON if2.job_id = ij.id
     WHERE ij.created_by = ?
     GROUP BY ij.id
     ORDER BY ij.created_at DESC`
  )
    .bind(userId)
    .all<Record<string, unknown>>();
  return (rows.results ?? []).map((r) => ({
    id: String(r.id),
    status: String(r.status),
    pack_name: String(r.pack_name),
    pack_id: r.pack_id ? String(r.pack_id) : null,
    total_files: Number(r.total_files),
    processed_files: Number(r.processed_files),
    failed_files: Number(r.failed_files),
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
  }));
}

export async function getImportJob(env: Env, userId: string, jobId: string) {
  const job = await env.DB.prepare(
    "SELECT * FROM import_jobs WHERE id = ? AND created_by = ?"
  )
    .bind(jobId, userId)
    .first<Record<string, unknown>>();
  if (!job) return null;

  const files = await env.DB.prepare(
    "SELECT * FROM import_files WHERE job_id = ? ORDER BY created_at ASC"
  )
    .bind(jobId)
    .all<Record<string, unknown>>();

  return {
    id: String(job.id),
    status: String(job.status),
    pack_name: String(job.pack_name),
    pack_id: job.pack_id ? String(job.pack_id) : null,
    total_files: Number(job.total_files),
    processed_files: Number(job.processed_files),
    failed_files: Number(job.failed_files),
    summary: job.summary ? JSON.parse(String(job.summary)) : null,
    created_by: job.created_by ? String(job.created_by) : null,
    created_at: String(job.created_at),
    updated_at: String(job.updated_at),
    files: (files.results ?? []).map((f) => ({
      id: String(f.id),
      filename: String(f.filename),
      status: String(f.status),
      error: f.error ? String(f.error) : null,
      storage_key: f.storage_key ? String(f.storage_key) : null,
      sha256: f.sha256 ? String(f.sha256) : null,
      created_at: String(f.created_at),
    })),
  };
}

export async function publishPack(
  env: Env,
  userId: string,
  packId: string,
  categoryId?: string | null
) {
  const pack = await env.DB.prepare("SELECT * FROM emoji_packs WHERE id = ?")
    .bind(packId)
    .first<Record<string, unknown>>();
  if (!pack) return { ok: false, error: "PACK_NOT_FOUND" };
  if (pack.created_by && String(pack.created_by) !== userId) {
    return { ok: false, error: "NOT_PACK_OWNER" };
  }
  if (pack.status !== "pending") return { ok: false, error: "PACK_NOT_PENDING" };

  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE emoji_packs SET status = 'published', category_id = COALESCE(?, category_id), updated_at = ? WHERE id = ?`
  )
    .bind(categoryId ?? null, now, packId)
    .run();
  return { ok: true, pack: { id: packId, status: "published" } };
}

export async function unpublishPack(env: Env, userId: string, packId: string) {
  const pack = await env.DB.prepare("SELECT * FROM emoji_packs WHERE id = ?")
    .bind(packId)
    .first<Record<string, unknown>>();
  if (!pack) return { ok: false, error: "PACK_NOT_FOUND" };
  if (pack.created_by && String(pack.created_by) !== userId) {
    return { ok: false, error: "NOT_PACK_OWNER" };
  }
  const now = new Date().toISOString();
  await env.DB.prepare(`UPDATE emoji_packs SET status = 'archived', updated_at = ? WHERE id = ?`)
    .bind(now, packId)
    .run();
  return { ok: true };
}

/** Validate manifest structure and contents (accepts array or `{ entries: [...] }`). */
export function validateManifestStructure(manifest: unknown): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  if (!manifest || (typeof manifest !== "object" && !Array.isArray(manifest))) {
    return {
      valid: false,
      errors: [
        "MANIFEST_INVALID_ROOT: Manifest must be a JSON array or an object with an entries array",
      ],
    };
  }

  const entries = Array.isArray(manifest)
    ? manifest
    : (manifest as Record<string, unknown>).entries;

  if (!Array.isArray(entries)) {
    return {
      valid: false,
      errors: ["MANIFEST_ENTRIES_ARRAY: Manifest entries must be an array"],
    };
  }

  if (entries.length === 0) {
    return {
      valid: false,
      errors: ["MANIFEST_EMPTY_ARRAY: Manifest contains no entries"],
    };
  }

  const requiredFields: Array<keyof ManifestEntry> = [
    "id",
    "filename",
    "format",
    "sha256",
    "size_bytes",
    "pack_id",
    "pack_name",
  ];

  for (let i = 0; i < entries.length; i++) {
    const raw = entries[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push(`ENTRY_${i}_INVALID: Entry must be an object`);
      continue;
    }
    const entry = raw as Record<string, unknown>;
    const entryId = typeof entry.id === "string" && entry.id ? entry.id : `entry_${i}`;

    for (const field of requiredFields) {
      if (!(field in entry) || entry[field] === undefined || entry[field] === null) {
        errors.push(`ENTRY_${i}_MISSING_${field}: Entry ${entryId} is missing required field "${field}"`);
      }
    }

    const fmt = typeof entry.format === "string" ? entry.format.toLowerCase() : "";
    if (fmt && !SUPPORTED_FORMATS.has(fmt)) {
      errors.push(`ENTRY_${i}_INVALID_FORMAT: Entry ${entryId} has unsupported format "${fmt}"`);
    }

    const sha = typeof entry.sha256 === "string" ? entry.sha256.toLowerCase() : "";
    if (sha && !/^[0-9a-f]{64}$/.test(sha)) {
      errors.push(`ENTRY_${i}_INVALID_SHA: Entry ${entryId} has invalid SHA-256 hash format`);
    }

    const size = entry.size_bytes;
    if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) {
      errors.push(`ENTRY_${i}_INVALID_SIZE: Entry ${entryId} has invalid size_bytes`);
    }

    if (typeof entry.filename === "string" && !isSafeName(entry.filename)) {
      errors.push(`ENTRY_${i}_UNSAFE_FILENAME: Entry ${entryId} contains an unsafe filename`);
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Process a manifest upload (multipart formdata with manifest JSON file).
 * Workers-safe: accepts an optional `fileLoader` callback instead of using Node/Deno fs APIs.
 */
export async function processManifestUpload(
  env: Env,
  userId: string,
  manifestFile: File,
  options?: {
    sourceDirectory?: string;
    dryRun?: boolean;
    fileLoader?: (path: string) => Promise<ArrayBuffer | null>;
  }
): Promise<{
  jobId: string;
  summary: ImportResult;
  packId: string;
  manifestValid: boolean;
  errors: string[];
  stats: {
    total: number;
    unique: number;
    duplicate: number;
    formatCounts: Record<string, number>;
  };
}> {
  const errors: string[] = [];
  const dryRun = Boolean(options?.dryRun);
  const sourceDir = (options?.sourceDirectory ?? "").replace(/\/+$/, "");

  const emptyResult = (errs: string[]) => ({
    jobId: "",
    summary: { jobId: "", totalFiles: 0, imported: 0, failed: 0, duplicates: 0, files: [] },
    packId: "",
    manifestValid: false,
    errors: errs,
    stats: { total: 0, unique: 0, duplicate: 0, formatCounts: {} },
  });

  let manifestText: string;
  try {
    manifestText = await manifestFile.text();
  } catch {
    return emptyResult(["CANNOT_READ_MANIFEST: Unable to read manifest file"]);
  }

  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    return emptyResult(["INVALID_JSON: Manifest file is not valid JSON"]);
  }

  const structureValid = validateManifestStructure(manifest);
  if (!structureValid.valid) {
    return emptyResult(structureValid.errors.map((e) => `STRUCTURE: ${e}`));
  }

  const entries: ManifestEntry[] = Array.isArray(manifest)
    ? (manifest as ManifestEntry[])
    : ((manifest as { entries: ManifestEntry[] }).entries);
  const totalEntries = entries.length;

  const formatCounts: Record<string, number> = {};
  const shaCounts: Record<string, number> = {};
  for (const entry of entries) {
    const fmt = entry.format.toLowerCase();
    const sha = entry.sha256.toLowerCase();
    formatCounts[fmt] = (formatCounts[fmt] || 0) + 1;
    shaCounts[sha] = (shaCounts[sha] || 0) + 1;
  }

  const uniqueHashCount = Object.keys(shaCounts).length;
  const duplicateHashCount = totalEntries - uniqueHashCount;

  if (dryRun) {
    const jobId = `dry-run-${makeId()}`;
    return {
      jobId,
      summary: {
        jobId,
        totalFiles: totalEntries,
        imported: 0,
        failed: 0,
        duplicates: duplicateHashCount,
        files: [],
      },
      packId: "",
      manifestValid: true,
      errors: [],
      stats: {
        total: totalEntries,
        unique: uniqueHashCount,
        duplicate: duplicateHashCount,
        formatCounts,
      },
    };
  }

  if (!env.BUCKET) {
    return emptyResult(["R2_BUCKET_NOT_CONFIGURED: R2 bucket binding is required for manifest import"]);
  }

  const existingHashes = new Set<string>();
  const rows = await env.DB.prepare("SELECT sha256 FROM emojis").all<{ sha256: string }>();
  for (const r of rows.results ?? []) {
    if (r.sha256) existingHashes.add(r.sha256.toLowerCase());
  }

  const jobId = makeId();
  const now = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO import_jobs (id, status, pack_name, pack_id, total_files, processed_files, failed_files, created_by, created_at, updated_at)
     VALUES (?, 'processing', 'Manifest Import', '', ?, 0, 0, ?, ?, ?)`
  )
    .bind(jobId, totalEntries, userId, now, now)
    .run();

  let imported = 0;
  let failedEntries = 0;
  let duplicateEntries = 0;
  const files: ImportFileResult[] = [];

  for (const entry of entries) {
    const sha = entry.sha256.toLowerCase();
    const fmt = entry.format.toLowerCase();
    const filename = entry.filename;
    const packId = entry.pack_id;
    const packName = entry.pack_name;
    const size = entry.size_bytes;

    if (existingHashes.has(sha)) {
      const alreadyRecorded = await env.DB.prepare(
        "SELECT id FROM import_files WHERE job_id = ? AND sha256 = ? AND filename = ?"
      )
        .bind(jobId, sha, filename)
        .first<{ id: string }>();

      if (!alreadyRecorded) {
        const key = `${fmt}/${sha}.${fmt}`;
        files.push({
          filename,
          status: "duplicate",
          storage_key: key,
          sha256: sha,
          size,
          format: fmt,
        });
        duplicateEntries++;

        await env.DB.prepare(
          `INSERT INTO import_files (id, job_id, filename, status, storage_key, sha256, created_at)
           VALUES (?, ?, ?, 'duplicate', ?, ?, ?)`
        )
          .bind(makeId(), jobId, filename, key, sha, now)
          .run();
      }
      continue;
    }

    let fileData: ArrayBuffer | null = null;
    if (options?.fileLoader) {
      const candidates = sourceDir
        ? [
            `${sourceDir}/${fmt}/${sha}.${fmt}`,
            `${sourceDir}/${packId}/${packName}/${sha}.${fmt}`,
            `${sourceDir}/${packId}/${sha}.${fmt}`,
            `${sourceDir}/${packName}/${sha}.${fmt}`,
          ]
        : [`${fmt}/${sha}.${fmt}`, filename];

      for (const possiblePath of candidates) {
        try {
          const loaded = await options.fileLoader(possiblePath);
          if (loaded) {
            fileData = loaded;
            break;
          }
        } catch {
          // Try next candidate path.
        }
      }
    }

    if (!fileData) {
      errors.push(
        `MISSING_FILE: No file data found for SHA-256 ${sha.slice(0, 16)}... and filename ${filename}`
      );
      files.push({ filename, status: "failed", error: "MISSING_FILE", sha256: sha, size, format: fmt });
      failedEntries++;
      continue;
    }

    const key = `manifest-imports/${jobId}/${sha}.${fmt}`;
    try {
      await env.BUCKET.put(key, fileData, {
        httpMetadata: { contentType: formatToContentType(fmt) },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`R2_UPLOAD_FAILED: Failed to stage ${filename} to R2: ${msg}`);
      files.push({ filename, status: "failed", error: "R2_UPLOAD_FAILED", sha256: sha, size, format: fmt });
      failedEntries++;
      continue;
    }

    existingHashes.add(sha);
    const emojiExists = await env.DB.prepare("SELECT id FROM emojis WHERE sha256 = ?")
      .bind(sha)
      .first<{ id: string }>();

    if (!emojiExists) {
      await env.DB.prepare(
        `INSERT INTO emojis (id, pack_id, name, slug, category, format, storage_key, file_size, width, height, animated, duration_ms, sha256, status, tags, metadata, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          makeId(),
          packId,
          filename,
          slugify(filename),
          "",
          fmt,
          key,
          size,
          null,
          null,
          fmt === "tgs" || fmt === "webm" || fmt === "gif" ? 1 : 0,
          null,
          sha,
          "pending",
          "[]",
          "{}",
          now,
          now
        )
        .run();
    }

    imported++;
    files.push({
      filename,
      status: "imported",
      storage_key: key,
      sha256: sha,
      size,
      format: fmt,
    });

    await env.DB.prepare(
      `INSERT INTO import_files (id, job_id, filename, status, storage_key, sha256, created_at)
       VALUES (?, ?, ?, 'imported', ?, ?, ?)`
    )
      .bind(makeId(), jobId, filename, key, sha, now)
      .run();
  }

  await env.DB.prepare(
    `UPDATE import_jobs SET status = 'completed', processed_files = ?, failed_files = ?, total_files = ?, updated_at = ? WHERE id = ?`
  )
    .bind(imported, failedEntries, totalEntries, now, jobId)
    .run();

  const summary: ImportResult = {
    jobId,
    totalFiles: totalEntries,
    imported,
    failed: failedEntries,
    duplicates: duplicateEntries,
    files,
  };

  return {
    jobId,
    summary,
    packId: jobId,
    manifestValid: errors.length === 0,
    errors,
    stats: {
      total: totalEntries,
      unique: uniqueHashCount,
      duplicate: duplicateHashCount,
      formatCounts,
    },
  };
}