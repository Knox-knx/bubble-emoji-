#!/usr/bin/env python3
"""
Generate a verified, idempotent Cloudflare D1 seed SQL file and clean catalogue
JSON metadata from github-storage/catalogue/manifest.json, reports/ASSET_MANIFEST.json,
reports/PACK_CATALOGUE.json, and github-storage/assets/.

All 1,594 unique binaries are verified on disk at:
    github-storage/assets/{format}/{sha256}.{format}
with exact SHA-256 and byte-size checks.
"""

from __future__ import annotations

import gzip
import hashlib
import json
import os
import re
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MANIFEST_PATH = ROOT / "github-storage" / "catalogue" / "manifest.json"
ASSET_MANIFEST_PATH = ROOT / "reports" / "ASSET_MANIFEST.json"
PACK_CATALOGUE_PATH = ROOT / "reports" / "PACK_CATALOGUE.json"
ASSETS_DIR = ROOT / "github-storage" / "assets"
CATALOGUE_DIR = ROOT / "github-storage" / "catalogue"
SEED_SQL_PATH = ROOT / "seed" / "bubble_d1_seed.sql"
LITE_JSON_PATH = ROOT / "public" / "catalogue" / "lite.json"

CATEGORIES = [
    ("celebration", "Celebration", "Birthday and festive animated emojis"),
    ("expressions", "Expressions", "Expressive faces, reactions, and mashup emojis"),
    ("applications", "Applications", "App, brand, and platform icons"),
    ("gaming", "Gaming", "Gaming slang, reactions, and icon emojis"),
    ("finance", "Finance", "Money, currency, and finance emojis"),
    ("news", "News & Symbols", "Alerts, symbols, statuses, and news indicators"),
    ("movies", "Movies & Icons", "Pop culture, superhero, and movie icons"),
    ("education", "Education", "Periodic table and science emojis"),
    ("typography", "Typography", "Animated matrix letters and font glyphs"),
    ("monochrome", "Monochrome", "Minimalist black-and-white monochrome emojis"),
    ("community", "Community", "Community sticker and emoji collections"),
]

PACK_META: dict[str, tuple[str, str, str]] = {
    "AI ANIMATION COURSE BUNDLE BirthdayCollection tgs": (
        "Birthday Collection (Bundle)",
        "celebration",
        "Animated birthday celebration emojis from the animation bundle",
    ),
    "BirthdayCollection tgs": (
        "Birthday Collection",
        "celebration",
        "Animated birthday celebration emojis",
    ),
    "AnimatedAsianEmoji tgs": (
        "Animated Asian Emoji",
        "expressions",
        "Expressive animated emoji pack",
    ),
    "MashupEmoji tgs": (
        "Mashup Emoji",
        "expressions",
        "Creative animated emoji mashups",
    ),
    "ApplicationEmoji tgs": (
        "Application Emoji",
        "applications",
        "Animated app and social platform icons",
    ),
    "GameEmoji tgs": (
        "Game Emoji",
        "gaming",
        "Animated gaming badges and reaction callouts",
    ),
    "FinanceEmoji tgs": (
        "Finance Emoji",
        "finance",
        "Animated money and finance icons",
    ),
    "NewsEmoji tgs": (
        "News Emoji",
        "news",
        "Animated alert, news, and indicator emojis",
    ),
    "StatusPack tgs": (
        "Status Pack",
        "news",
        "Animated status indicator emojis",
    ),
    "MovieIcons tgs": (
        "Movie Icons",
        "movies",
        "Animated superhero and cinema icon emojis",
    ),
    "PeriodicTable tgs": (
        "Periodic Table",
        "education",
        "Animated periodic table element emojis",
    ),
    "MatrixFont tgs": (
        "Matrix Font",
        "typography",
        "Animated matrix-style alphabet glyphs",
    ),
    "Monochrome Black Style by EmojiRu Bot tgs": (
        "Monochrome Black Style",
        "monochrome",
        "Black-and-white minimalist animated emojis",
    ),
    "CARDERS by TgEmojis bot tgs": (
        "CARDERS Pack",
        "community",
        "Mixed TGS, WebP, and WebM community emoji pack",
    ),
    "PublicSuportZone by TgEmodziBot tgs": (
        "Public Support Zone",
        "community",
        "Mixed support and community emoji pack",
    ),
    "avoiduserx tgs": (
        "AvoidUserX Pack",
        "community",
        "Custom animated emoji pack",
    ),
    "t me SocialBoosterProBot1 by fStikBot tgs": (
        "Social Booster Pack",
        "community",
        "Mixed social and badge emoji pack",
    ),
    "t me msnirnisnosnrinr by fStikBot tgs": (
        "Mixed Sticker Pack",
        "community",
        "Mixed TGS, WebP, and WebM sticker emoji pack",
    ),
}

GENERIC_NAME_RE = re.compile(
    r"^(comp(\s*\d+)?|main|composition|композиция|знак|\d+(\.\d+)?|scene\s*\d*)$",
    re.IGNORECASE,
)


def sql_str(value: str | None) -> str:
    if value is None:
        return "NULL"
    return "'" + value.replace("'", "''") + "'"


def slugify(text: str) -> str:
    s = text.lower()
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")
    return s or "item"


def clean_tgs_name(raw_nm: str) -> str | None:
    if not raw_nm:
        return None
    name = raw_nm.replace("\ufeff", "").replace("\u200b", "").replace("\u200d", "").strip()
    # Drop creator watermarks after "--@"
    name = re.sub(r"--@.*$", "", name).strip()
    name = re.sub(r"-re-edit$", "", name, flags=re.IGNORECASE).strip()
    # Strip leading numbering / punctuation like "!01_", "82_ ", "125_", "_003_"
    name = re.sub(r"^[!_\-\s]*\d+[_\-\s]+", "", name).strip()
    # Strip trailing _OUT / _color / _white / _invert only when preceded by separator
    name = re.sub(r"[_\s]+OUT$", "", name, flags=re.IGNORECASE).strip()
    # Replace underscores with spaces and collapse whitespace
    name = name.replace("_", " ")
    name = re.sub(r"\s+", " ", name).strip()
    # Strip non-ASCII decorative emoji prefix/suffix if alphanumeric label remains
    ascii_only = re.sub(r"[^\x20-\x7e]+", " ", name)
    ascii_only = re.sub(r"\s+", " ", ascii_only).strip()
    candidate = ascii_only if len(ascii_only) >= 1 and re.search(r"[A-Za-z0-9]", ascii_only) else name
    if not candidate or GENERIC_NAME_RE.match(candidate):
        return None
    # Reject single punctuation or tiny garbage
    if not re.search(r"[A-Za-z0-9]", candidate):
        return None
    # Avoid turning acronyms like GG/LOL/AFK into lowercase, just capitalize leading letter gently
    if len(candidate) > 80:
        candidate = candidate[:80].strip()
    return candidate


def extract_tgs_name(path: Path) -> str | None:
    try:
        with gzip.open(path, "rb") as gz:
            payload = json.loads(gz.read().decode("utf-8", errors="ignore"))
        if isinstance(payload, dict) and isinstance(payload.get("nm"), str):
            return clean_tgs_name(payload["nm"])
    except Exception:
        return None
    return None


def main() -> None:
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    asset_manifest = json.loads(ASSET_MANIFEST_PATH.read_text(encoding="utf-8"))
    pack_catalogue = json.loads(PACK_CATALOGUE_PATH.read_text(encoding="utf-8"))

    # Verify all 1,594 unique binaries exist with matching SHA-256 and file size.
    sha_to_item: dict[str, dict] = {}
    for entry in manifest:
        fmt = entry["format"].lower()
        sha = entry["sha256"].lower()
        asset_path = ASSETS_DIR / fmt / f"{sha}.{fmt}"
        if not asset_path.is_file():
            raise SystemExit(f"ERROR: Missing asset file {asset_path}")
        raw_bytes = asset_path.read_bytes()
        actual_sha = hashlib.sha256(raw_bytes).hexdigest()
        if actual_sha != sha:
            raise SystemExit(f"ERROR: SHA-256 mismatch for {asset_path}: {actual_sha} != {sha}")
        if len(raw_bytes) != int(entry["size_bytes"]):
            raise SystemExit(
                f"ERROR: Size mismatch for {asset_path}: {len(raw_bytes)} != {entry['size_bytes']}"
            )
        sha_to_item[sha] = entry

    print(f"Verified {len(sha_to_item)} unique asset files on disk (0 missing, 0 mismatches).")

    # Build pack-to-emoji memberships (deduped) from the full 1,795-entry ASSET_MANIFEST.
    pack_members: dict[str, set[str]] = defaultdict(set)
    for row in asset_manifest:
        sha = row["sha256"].lower()
        if sha in sha_to_item:
            pack_members[row["pack_id"]].add(sha)

    # Build clean pack records.
    packs_out = []
    pack_slug_seen: set[str] = set()
    for p in pack_catalogue:
        pid = p["pack_id"]
        orig_name = p["pack_name"]
        display_name, cat_slug, desc = PACK_META.get(
            orig_name, (orig_name, "community", "Animated emoji pack")
        )
        base_slug = slugify(display_name)
        slug = base_slug
        if slug in pack_slug_seen:
            slug = f"{base_slug}-{pid[:6]}"
        pack_slug_seen.add(slug)

        members = pack_members.get(pid, set())
        total_size = sum(int(sha_to_item[s]["size_bytes"]) for s in members)

        packs_out.append(
            {
                "id": pid,
                "name": display_name,
                "slug": slug,
                "description": desc,
                "category": cat_slug,
                "status": "published",
                "file_count": len(members),
                "total_size": total_size,
            }
        )

    # Build clean emoji records with real extracted names + content-addressed storage keys.
    emojis_out = []
    extracted_count = 0
    for entry in manifest:
        fmt = entry["format"].lower()
        sha = entry["sha256"].lower()
        orig_pack_name = entry["pack_name"]
        display_pack, cat_slug, _ = PACK_META.get(
            orig_pack_name, (orig_pack_name, "community", "")
        )
        stem = Path(entry["filename"]).stem

        real_name: str | None = None
        if fmt == "tgs":
            real_name = extract_tgs_name(ASSETS_DIR / fmt / f"{sha}.{fmt}")
        if real_name:
            name = real_name
            extracted_count += 1
        else:
            name = f"{display_pack} {stem}"

        emoji_slug = f"{slugify(name)}-{sha[:8]}"
        storage_key = f"{fmt}/{sha}.{fmt}"

        emojis_out.append(
            {
                "id": entry["id"],
                "pack_id": entry["pack_id"],
                "name": name,
                "slug": emoji_slug,
                "category": cat_slug,
                "format": fmt,
                "storage_key": storage_key,
                "file_size": int(entry["size_bytes"]),
                "sha256": sha,
                "status": "published",
            }
        )

    print(f"Extracted {extracted_count}/{len(emojis_out)} real names from TGS metadata.")

    # Write SQL seed (idempotent, compatible with both fresh and existing D1).
    SEED_SQL_PATH.parent.mkdir(parents=True, exist_ok=True)
    lines: list[str] = [
        "-- BUBBLE Emoji Cloud - Verified Idempotent D1 Seed (GitHub + D1 Hybrid Mode)",
        "-- Generated by scripts/generate-d1-seed.py",
        f"-- Categories: {len(CATEGORIES)} | Packs: {len(packs_out)} | Unique Emojis: {len(emojis_out)}",
        "",
        "CREATE TABLE IF NOT EXISTS emoji_categories (",
        "  id INTEGER PRIMARY KEY AUTOINCREMENT,",
        "  name TEXT NOT NULL UNIQUE,",
        "  slug TEXT NOT NULL UNIQUE,",
        "  description TEXT,",
        "  created_at TEXT DEFAULT (datetime('now')),",
        "  updated_at TEXT DEFAULT (datetime('now'))",
        ");",
        "CREATE TABLE IF NOT EXISTS emoji_packs (",
        "  id TEXT PRIMARY KEY,",
        "  name TEXT NOT NULL,",
        "  slug TEXT NOT NULL UNIQUE,",
        "  description TEXT,",
        "  status TEXT DEFAULT 'pending',",
        "  file_count INTEGER DEFAULT 0,",
        "  total_size INTEGER DEFAULT 0,",
        "  created_at TEXT DEFAULT (datetime('now')),",
        "  updated_at TEXT DEFAULT (datetime('now'))",
        ");",
        "CREATE TABLE IF NOT EXISTS emojis (",
        "  id TEXT PRIMARY KEY,",
        "  pack_id TEXT,",
        "  name TEXT NOT NULL,",
        "  slug TEXT NOT NULL,",
        "  category TEXT,",
        "  format TEXT NOT NULL,",
        "  storage_key TEXT NOT NULL,",
        "  file_size INTEGER,",
        "  sha256 TEXT NOT NULL UNIQUE,",
        "  status TEXT DEFAULT 'pending',",
        "  created_at TEXT DEFAULT (datetime('now')),",
        "  updated_at TEXT DEFAULT (datetime('now'))",
        ");",
        "CREATE TABLE IF NOT EXISTS emoji_pack_relations (",
        "  emoji_id TEXT,",
        "  pack_id TEXT",
        ");",
        "CREATE TABLE IF NOT EXISTS import_jobs (",
        "  id TEXT PRIMARY KEY,",
        "  status TEXT DEFAULT 'pending',",
        "  period_id TEXT,",
        "  emoji_used INTEGER DEFAULT 0,",
        "  search_used INTEGER DEFAULT 0,",
        "  reset_at TEXT,",
        "  updated_at TEXT DEFAULT (datetime('now'))",
        ");",
        "",
        "-- Indexes for fast Bubble Chats queries",
        "CREATE INDEX IF NOT EXISTS idx_emojis_pack_id ON emojis(pack_id);",
        "CREATE INDEX IF NOT EXISTS idx_emojis_status ON emojis(status);",
        "CREATE INDEX IF NOT EXISTS idx_emojis_category ON emojis(category);",
        "CREATE INDEX IF NOT EXISTS idx_emojis_format ON emojis(format);",
        "CREATE INDEX IF NOT EXISTS idx_emojis_name ON emojis(name);",
        "CREATE INDEX IF NOT EXISTS idx_emojis_slug ON emojis(slug);",
        "CREATE INDEX IF NOT EXISTS idx_emoji_packs_status ON emoji_packs(status);",
        "CREATE INDEX IF NOT EXISTS idx_epr_pack_id ON emoji_pack_relations(pack_id);",
        "CREATE INDEX IF NOT EXISTS idx_epr_emoji_id ON emoji_pack_relations(emoji_id);",
        "",
        "-- Remove stale truncated/empty legacy pack rows so clean 64-char pack IDs insert cleanly",
        "DELETE FROM emoji_packs WHERE length(id) < 64 OR slug = '';",
        "DELETE FROM emoji_pack_relations;",
        "DELETE FROM emoji_categories WHERE slug IN ('application', 'asian', 'birthday', 'other');",
        "",
        "-- Categories",
    ]

    for slug, name, desc in CATEGORIES:
        lines.append(
            f"INSERT INTO emoji_categories (name, slug, description, created_at, updated_at) "
            f"VALUES ({sql_str(name)}, {sql_str(slug)}, {sql_str(desc)}, datetime('now'), datetime('now')) "
            f"ON CONFLICT(slug) DO UPDATE SET name = excluded.name, description = excluded.description, updated_at = datetime('now');"
        )

    lines.append("")
    lines.append("-- Packs (full 64-char IDs, published status, accurate counts & byte sizes)")
    for p in packs_out:
        lines.append(
            f"INSERT INTO emoji_packs (id, name, slug, description, status, file_count, total_size, created_at, updated_at) "
            f"VALUES ({sql_str(p['id'])}, {sql_str(p['name'])}, {sql_str(p['slug'])}, {sql_str(p['description'])}, "
            f"'published', {p['file_count']}, {p['total_size']}, datetime('now'), datetime('now')) "
            f"ON CONFLICT(id) DO UPDATE SET name = excluded.name, slug = excluded.slug, "
            f"description = excluded.description, status = excluded.status, file_count = excluded.file_count, "
            f"total_size = excluded.total_size, updated_at = datetime('now');"
        )

    lines.append("")
    lines.append("-- Unique Emojis (content-addressed storage_key = {format}/{sha256}.{format})")
    for e in emojis_out:
        lines.append(
            f"INSERT INTO emojis (id, pack_id, name, slug, category, format, storage_key, file_size, sha256, status, created_at, updated_at) "
            f"VALUES ({sql_str(e['id'])}, {sql_str(e['pack_id'])}, {sql_str(e['name'])}, {sql_str(e['slug'])}, "
            f"{sql_str(e['category'])}, {sql_str(e['format'])}, {sql_str(e['storage_key'])}, {e['file_size']}, "
            f"{sql_str(e['sha256'])}, 'published', datetime('now'), datetime('now')) "
            f"ON CONFLICT(sha256) DO UPDATE SET pack_id = excluded.pack_id, name = excluded.name, "
            f"slug = excluded.slug, category = excluded.category, format = excluded.format, "
            f"storage_key = excluded.storage_key, file_size = excluded.file_size, status = excluded.status, "
            f"updated_at = datetime('now');"
        )

    lines.append("")
    lines.append("-- Pack-to-Emoji relations (includes cross-pack duplicates, matched safely by sha256)")
    rel_count = 0
    for pid, shas in sorted(pack_members.items()):
        for sha in sorted(shas):
            lines.append(
                f"INSERT INTO emoji_pack_relations (emoji_id, pack_id) "
                f"SELECT id, {sql_str(pid)} FROM emojis WHERE sha256 = {sql_str(sha)};"
            )
            rel_count += 1

    SEED_SQL_PATH.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"Wrote {SEED_SQL_PATH} ({len(lines)} lines, {rel_count} pack relations).")

    # Update github-storage catalogue JSONs so they contain real metadata instead of empty strings.
    categories_out = [
        {"name": name, "slug": slug, "description": desc}
        for slug, name, desc in CATEGORIES
    ]
    formats_list = sorted({e["format"] for e in emojis_out})
    catalogue_index = {
        "total_entries": len(emojis_out),
        "total_packs": len(packs_out),
        "total_relations": rel_count,
        "categories": [c["slug"] for c in categories_out],
        "formats": formats_list,
    }
    (CATALOGUE_DIR / "packs.json").write_text(json.dumps(packs_out, indent=2) + "\n", encoding="utf-8")
    (CATALOGUE_DIR / "categories.json").write_text(
        json.dumps(categories_out, indent=2) + "\n", encoding="utf-8"
    )
    (CATALOGUE_DIR / "catalogue-index.json").write_text(
        json.dumps(catalogue_index, indent=2) + "\n", encoding="utf-8"
    )
    print("Updated github-storage/catalogue/{packs,categories,catalogue-index}.json.")

    # Generate ultra-compact static catalogue snapshot for zero-Worker-load external apps & SDK.
    cat_index = {slug: i for i, (slug, _, _) in enumerate(CATEGORIES)}
    cat_counts: dict[str, int] = defaultdict(int)
    for e in emojis_out:
        cat_counts[e["category"]] += 1

    pack_index = {p["id"]: i for i, p in enumerate(packs_out)}
    sha_to_packs: dict[str, list[int]] = defaultdict(list)
    for pid, shas in sorted(pack_members.items()):
        pidx = pack_index.get(pid)
        if pidx is None:
            continue
        for sha in shas:
            sha_to_packs[sha].append(pidx)

    fmt_index = {fmt: i for i, fmt in enumerate(formats_list)}
    lite_items = [
        [
            e["id"],
            e["name"],
            cat_index.get(e["category"], 0),
            fmt_index[e["format"]],
            e["sha256"],
            e["file_size"],
            sorted(sha_to_packs.get(e["sha256"], [])),
        ]
        for e in sorted(emojis_out, key=lambda x: (x["name"].lower(), x["id"]))
    ]
    lite_payload = {
        "cdn": {
            "repo": "Knox-knx/bubble-emoji-",
            "branch": "main",
            "prefix": "github-storage/assets",
            "primary": "https://cdn.jsdelivr.net/gh/Knox-knx/bubble-emoji-@main/github-storage/assets",
            "raw": "https://raw.githubusercontent.com/Knox-knx/bubble-emoji-/main/github-storage/assets",
        },
        "fmts": formats_list,
        "cats": [[slug, name, cat_counts.get(slug, 0)] for slug, name, _ in CATEGORIES],
        "packs": [[p["id"], p["name"], p["slug"], p["file_count"]] for p in packs_out],
        "items": lite_items,
    }
    raw_body = json.dumps(lite_payload, separators=(",", ":"), ensure_ascii=False)
    version = hashlib.sha256(raw_body.encode("utf-8")).hexdigest()[:12]
    lite_out = {"v": version, **lite_payload}
    LITE_JSON_PATH.parent.mkdir(parents=True, exist_ok=True)
    LITE_JSON_PATH.write_text(
        json.dumps(lite_out, separators=(",", ":"), ensure_ascii=False),
        encoding="utf-8",
    )
    raw_size = LITE_JSON_PATH.stat().st_size
    gz_size = len(gzip.compress(LITE_JSON_PATH.read_bytes(), compresslevel=9))
    print(
        f"Wrote {LITE_JSON_PATH} (v={version}, raw={raw_size / 1024:.1f} KB, gzip={gz_size / 1024:.1f} KB)."
    )


if __name__ == "__main__":
    main()
