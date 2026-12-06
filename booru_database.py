from __future__ import annotations

import csv
import hashlib
import json
import logging
import math
import os
import re
import sqlite3
import tempfile
import time
from datetime import datetime, timezone
from typing import Any, Iterable

logger = logging.getLogger(__name__)

SCHEMA_VERSION = 5
SOURCE_NAME = "PYU224/tagdb-updater"
SOURCE_URL = "https://raw.githubusercontent.com/PYU224/tagdb-updater/main/dist/danbooru.csv"

CATEGORY_NAMES = {
    0: "general",
    1: "artist",
    3: "copyright",
    4: "character",
    5: "meta",
}

_PACKAGE_DIR = os.path.dirname(os.path.abspath(__file__))
_BUNDLE_DIR = os.path.join(_PACKAGE_DIR, "assets", "booru")
_BUNDLED_CSV = os.path.join(_BUNDLE_DIR, "danbooru.csv")
_BUNDLED_DB = os.path.join(_BUNDLE_DIR, "danbooru.sqlite3")
_BUNDLED_METADATA = os.path.join(_BUNDLE_DIR, "metadata.json")
_BUNDLED_GROUPS = os.path.join(_BUNDLE_DIR, "tag_groups.json")

_QUALIFIER_RE = re.compile(r"^(.+)_\(([^()]+)\)$")

# High-frequency generic tags that must never be surfaced as structural fallback
# suggestions for unrelated seed tags.
_GENERIC_FALLBACK_EXCLUDE = frozenset({
    "1girl", "2girls", "3girls", "multiple_girls", "1boy", "2boys", "multiple_boys",
    "solo", "solo_focus", "highres", "absurdres", "incredibly_absurdres",
    "commentary", "commentary_request", "english_commentary", "translated",
    "breasts", "large_breasts", "medium_breasts", "small_breasts", "huge_breasts",
    "cleavage", "nipples", "panties", "underwear", "nude", "pubic_hair",
    "ass", "thighs", "navel", "hetero", "yuri", "yaoi",
})

# Stopwords that are too generic to act as head-noun anchors in structural fallback.
_HEAD_NOUN_STOPWORDS = frozenset({
    "in", "on", "of", "to", "at", "by", "up", "no", "is", "as", "or", "and", "the",
    "with", "from", "over", "under", "into", "onto", "back", "side", "front", "top",
    "out", "off", "one", "two", "man", "boy", "girl", "girls", "boys", "only",
    "focus", "mode", "only", "print", "pattern", "color", "colored", "themed",
    "style", "request", "text", "name", "tag", "art", "image", "set", "view",
})

RELATION_LABELS = {
    "pair": "Pair with",
    "context": "Scene & context",
    "series": "Series & franchise",
    "variant": "Specific & variants",
    "alternative": "Alternatives",
}

RELATION_ORDER = {
    "pair": 0,
    "series": 1,
    "context": 2,
    "variant": 3,
    "alternative": 4,
}

# Organized top-level Prompt Domains for the Tag Expansion Studio folder tree.
# Maps semantic facets from tag_groups.json into intuitive color-coded domains.
PROMPT_TREE_DOMAINS: tuple[tuple[str, str, str, tuple[str, ...]], ...] = (
    ("hair", "Hair", "hair", ("hair",)),
    ("eyes_expr", "Eyes & Expressions", "eyes", ("eyes", "expression", "face")),
    ("pose", "Pose & Gestures", "pose", ("pose",)),
    ("camera", "Camera & Framing", "camera", ("camera",)),
    ("lighting_atmo", "Lighting & Weather", "lighting", ("lighting", "atmosphere")),
    ("environment", "Environments", "environment", ("environment",)),
    ("clothing", "Clothing & Fashion", "clothing", ("clothing",)),
    ("fantasy_species", "Fantasy, Sci-Fi & Species", "fantasy", ("fantasy", "scifi", "species")),
    ("props", "Props & Objects", "props", ("props",)),
    ("style_meta", "Art Style & Meta", "style", ("style", "meta", "subject")),
)

_TREE_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}


def bundled_csv_path() -> str:
    return _BUNDLED_CSV


def bundled_db_path() -> str:
    return _BUNDLED_DB


def bundled_metadata_path() -> str:
    return _BUNDLED_METADATA


def bundled_groups_path() -> str:
    return _BUNDLED_GROUPS


def normalize_tag(value: Any) -> str:
    # Danbooru uses underscores for whitespace in prompt tags.
    text = str(value or "").strip()
    if "\\" in text:
        text = text.replace("\\(", "(").replace("\\)", ")")
    return "_".join(text.split())


def normalize_lookup(value: Any) -> str:
    return normalize_tag(value).casefold()


def category_name(value: Any) -> str:
    try:
        numeric = int(str(value).strip())
    except (TypeError, ValueError):
        return "general"
    return CATEGORY_NAMES.get(numeric, "general")


def aliases(value: Any) -> list[str]:
    if value is None:
        return []
    result: list[str] = []
    for raw in str(value).split(","):
        item = normalize_tag(raw)
        if item:
            result.append(item)
    return result


def _load_bundle_metadata() -> dict[str, Any]:
    try:
        with open(_BUNDLED_METADATA, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _create_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        PRAGMA journal_mode = OFF;
        PRAGMA synchronous = OFF;
        PRAGMA temp_store = MEMORY;
        PRAGMA foreign_keys = ON;

        CREATE TABLE tags (
            tag TEXT PRIMARY KEY,
            tag_lc TEXT NOT NULL,
            post_count INTEGER NOT NULL DEFAULT 0,
            category TEXT NOT NULL DEFAULT 'general',
            aliases TEXT NOT NULL DEFAULT ''
        );

        CREATE TABLE tag_aliases (
            alias TEXT NOT NULL,
            alias_lc TEXT NOT NULL,
            tag TEXT NOT NULL,
            PRIMARY KEY(alias_lc, tag),
            FOREIGN KEY(tag) REFERENCES tags(tag) ON DELETE CASCADE
        );

        CREATE TABLE tag_groups (
            group_id TEXT PRIMARY KEY,
            label TEXT NOT NULL,
            facet TEXT NOT NULL,
            exclusive INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE tag_group_members (
            group_id TEXT NOT NULL,
            tag TEXT NOT NULL,
            rank_pos INTEGER NOT NULL DEFAULT 0,
            weight REAL NOT NULL DEFAULT 1.0,
            PRIMARY KEY(group_id, tag),
            FOREIGN KEY(group_id) REFERENCES tag_groups(group_id) ON DELETE CASCADE,
            FOREIGN KEY(tag) REFERENCES tags(tag) ON DELETE CASCADE
        );

        CREATE TABLE tag_group_links (
            from_group TEXT NOT NULL,
            to_group TEXT NOT NULL,
            relation TEXT NOT NULL DEFAULT 'pair',
            weight REAL NOT NULL DEFAULT 1.0,
            PRIMARY KEY(from_group, to_group),
            FOREIGN KEY(from_group) REFERENCES tag_groups(group_id) ON DELETE CASCADE,
            FOREIGN KEY(to_group) REFERENCES tag_groups(group_id) ON DELETE CASCADE
        );

        CREATE TABLE tag_edges (
            source_tag TEXT NOT NULL,
            target_tag TEXT NOT NULL,
            relation TEXT NOT NULL DEFAULT 'pair',
            score REAL NOT NULL DEFAULT 1.0,
            PRIMARY KEY(source_tag, target_tag),
            FOREIGN KEY(source_tag) REFERENCES tags(tag) ON DELETE CASCADE,
            FOREIGN KEY(target_tag) REFERENCES tags(tag) ON DELETE CASCADE
        );

        CREATE TABLE tag_head_groups (
            head_lc TEXT PRIMARY KEY,
            group_id TEXT NOT NULL,
            FOREIGN KEY(group_id) REFERENCES tag_groups(group_id) ON DELETE CASCADE
        );

        CREATE TABLE tag_qualifiers (
            tag TEXT PRIMARY KEY,
            base_lc TEXT NOT NULL,
            qualifier_lc TEXT NOT NULL,
            category TEXT NOT NULL,
            post_count INTEGER NOT NULL DEFAULT 0,
            FOREIGN KEY(tag) REFERENCES tags(tag) ON DELETE CASCADE
        );

        CREATE TABLE tag_head_nouns (
            head_lc TEXT NOT NULL,
            tag TEXT NOT NULL,
            token_count INTEGER NOT NULL DEFAULT 1,
            category TEXT NOT NULL DEFAULT 'general',
            post_count INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(head_lc, tag),
            FOREIGN KEY(tag) REFERENCES tags(tag) ON DELETE CASCADE
        );

        CREATE TABLE metadata (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        """
    )


def _create_indexes(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE INDEX idx_tags_tag_lc ON tags(tag_lc);
        CREATE INDEX idx_tags_count ON tags(post_count DESC);
        CREATE INDEX idx_tag_aliases_alias_lc ON tag_aliases(alias_lc);
        CREATE INDEX idx_tag_aliases_tag ON tag_aliases(tag);
        CREATE INDEX idx_tag_group_members_tag ON tag_group_members(tag);
        CREATE INDEX idx_tag_group_members_group_rank ON tag_group_members(group_id, rank_pos);
        CREATE INDEX idx_tag_group_links_from ON tag_group_links(from_group);
        CREATE INDEX idx_tag_edges_source ON tag_edges(source_tag, score DESC);
        CREATE INDEX idx_tag_qualifiers_qual ON tag_qualifiers(qualifier_lc, category, post_count DESC);
        CREATE INDEX idx_tag_qualifiers_base ON tag_qualifiers(base_lc, post_count DESC);
        CREATE INDEX idx_tag_head_nouns_head ON tag_head_nouns(head_lc, category, post_count DESC);
        """
    )


def _extract_head_noun(tag_lc: str) -> tuple[str, int] | None:
    """Extract the trailing head noun token and token count for structural grouping."""
    clean = tag_lc
    m = _QUALIFIER_RE.match(clean)
    if m:
        clean = m.group(1)
    parts = [p for p in clean.split("_") if p]
    if not parts:
        return None
    head = parts[-1]
    if len(head) < 3 or head in _HEAD_NOUN_STOPWORDS:
        return None
    if not head.replace("-", "").isalpha():
        return None
    return head, len(parts)


def _populate_relations(conn: sqlite3.Connection, groups_path: str | None) -> dict[str, int]:
    """Populate derived structural tables and curated semantic tag groups."""
    known_tags: dict[str, str] = {}
    qual_rows: list[tuple[str, str, str, str, int]] = []
    head_rows: list[tuple[str, str, int, str, int]] = []

    for tag, tag_lc, post_count, category in conn.execute(
        "SELECT tag, tag_lc, post_count, category FROM tags"
    ):
        known_tags[tag_lc] = tag
        if category in ("character", "copyright", "general"):
            m = _QUALIFIER_RE.match(tag_lc)
            if m:
                base_lc = m.group(1).strip("_")
                qual_lc = m.group(2).strip("_")
                if base_lc and qual_lc:
                    qual_rows.append((tag, base_lc, qual_lc, category, int(post_count or 0)))
        if category in ("general", "meta"):
            extracted = _extract_head_noun(tag_lc)
            if extracted is not None:
                head_lc, tok_count = extracted
                head_rows.append((head_lc, tag, tok_count, category, int(post_count or 0)))

    if qual_rows:
        conn.executemany(
            "INSERT OR IGNORE INTO tag_qualifiers(tag, base_lc, qualifier_lc, category, post_count) VALUES (?, ?, ?, ?, ?)",
            qual_rows,
        )
    if head_rows:
        conn.executemany(
            "INSERT OR IGNORE INTO tag_head_nouns(head_lc, tag, token_count, category, post_count) VALUES (?, ?, ?, ?, ?)",
            head_rows,
        )

    group_count = 0
    member_count = 0
    edge_count = 0

    if groups_path and os.path.isfile(groups_path):
        try:
            with open(groups_path, "r", encoding="utf-8") as handle:
                payload = json.load(handle)
        except (OSError, json.JSONDecodeError):
            logger.warning("Could not read Booru tag groups from %s", groups_path, exc_info=True)
            payload = {}

        if isinstance(payload, dict):
            raw_groups = payload.get("groups") if isinstance(payload.get("groups"), dict) else {}
            valid_groups: set[str] = set()
            group_rows: list[tuple[str, str, str, int]] = []
            member_rows: list[tuple[str, str, int, float]] = []

            for gid, info in raw_groups.items():
                if not isinstance(gid, str) or not gid.strip() or not isinstance(info, dict):
                    continue
                gid_clean = gid.strip()
                label = str(info.get("label") or gid_clean).strip()
                facet = str(info.get("facet") or "general").strip()
                exclusive = 1 if info.get("exclusive") else 0
                raw_tags = info.get("tags") if isinstance(info.get("tags"), list) else []
                resolved: list[tuple[str, int, float]] = []
                seen_in_group: set[str] = set()
                for idx, raw_tag in enumerate(raw_tags):
                    canon = known_tags.get(normalize_lookup(raw_tag))
                    if not canon or canon in seen_in_group:
                        continue
                    seen_in_group.add(canon)
                    # Gentle positional decay preserves curated priority inside a group.
                    weight = max(0.70, 1.0 - idx * 0.012)
                    resolved.append((canon, idx, weight))
                if resolved:
                    valid_groups.add(gid_clean)
                    group_rows.append((gid_clean, label, facet, exclusive))
                    for canon, idx, weight in resolved:
                        member_rows.append((gid_clean, canon, idx, weight))

            if group_rows:
                conn.executemany(
                    "INSERT OR REPLACE INTO tag_groups(group_id, label, facet, exclusive) VALUES (?, ?, ?, ?)",
                    group_rows,
                )
            if member_rows:
                conn.executemany(
                    "INSERT OR IGNORE INTO tag_group_members(group_id, tag, rank_pos, weight) VALUES (?, ?, ?, ?)",
                    member_rows,
                )
            group_count = len(group_rows)
            member_count = len(member_rows)

            raw_links = payload.get("links") if isinstance(payload.get("links"), list) else []
            link_rows: list[tuple[str, str, str, float]] = []
            for item in raw_links:
                if not isinstance(item, dict):
                    continue
                src = str(item.get("from") or "").strip()
                dst = str(item.get("to") or "").strip()
                if src not in valid_groups or dst not in valid_groups or src == dst:
                    continue
                rel = str(item.get("relation") or "pair").strip()
                if rel not in RELATION_LABELS:
                    rel = "pair"
                weight = max(0.1, min(1.0, float(item.get("weight", 0.85))))
                link_rows.append((src, dst, rel, weight))
                if item.get("bidirectional"):
                    link_rows.append((dst, src, rel, weight))
            if link_rows:
                conn.executemany(
                    "INSERT OR REPLACE INTO tag_group_links(from_group, to_group, relation, weight) VALUES (?, ?, ?, ?)",
                    link_rows,
                )

            raw_edges = payload.get("edges") if isinstance(payload.get("edges"), dict) else {}
            edge_rows: list[tuple[str, str, str, float]] = []
            for raw_src, raw_targets in raw_edges.items():
                src_canon = known_tags.get(normalize_lookup(raw_src))
                if not src_canon or not isinstance(raw_targets, list):
                    continue
                for idx, raw_dst in enumerate(raw_targets):
                    dst_canon = known_tags.get(normalize_lookup(raw_dst))
                    if not dst_canon or dst_canon == src_canon:
                        continue
                    score = max(0.82, 1.0 - idx * 0.015)
                    edge_rows.append((src_canon, dst_canon, "pair", score))
            if edge_rows:
                conn.executemany(
                    "INSERT OR IGNORE INTO tag_edges(source_tag, target_tag, relation, score) VALUES (?, ?, ?, ?)",
                    edge_rows,
                )
            edge_count = len(edge_rows)

            raw_head_map = payload.get("head_group_map") if isinstance(payload.get("head_group_map"), dict) else {}
            head_group_rows: list[tuple[str, str]] = []
            for raw_head, gid in raw_head_map.items():
                head_lc = normalize_lookup(raw_head)
                gid_clean = str(gid or "").strip()
                if head_lc and gid_clean in valid_groups:
                    head_group_rows.append((head_lc, gid_clean))
            if head_group_rows:
                conn.executemany(
                    "INSERT OR REPLACE INTO tag_head_groups(head_lc, group_id) VALUES (?, ?)",
                    head_group_rows,
                )

    return {
        "groups": group_count,
        "group_members": member_count,
        "curated_edges": edge_count,
        "qualifiers": len(qual_rows),
        "head_nouns": len(head_rows),
    }


def _parse_pyu_csv(handle: Iterable[str], conn: sqlite3.Connection) -> tuple[int, int, int, dict[str, int]]:
    reader = csv.reader(handle)
    batch_tags: list[tuple[str, str, int, str, str]] = []
    batch_aliases: list[tuple[str, str, str]] = []
    tag_count = 0
    alias_count = 0
    alias_values = 0
    category_counts = {name: 0 for name in CATEGORY_NAMES.values()}

    for row in reader:
        if not row or not row[0].strip() or row[0].lstrip().startswith("#"):
            continue

        tag = normalize_tag(row[0])
        if not tag:
            continue

        category = category_name(row[1] if len(row) > 1 else 0)
        try:
            count = max(0, int(str(row[2]).strip() or 0)) if len(row) > 2 else 0
        except ValueError:
            count = 0

        tag_aliases = [
            alias for alias in aliases(row[3] if len(row) > 3 else "")
            if alias.casefold() != tag.casefold()
        ]

        batch_tags.append(
            (tag, tag.casefold(), count, category, ",".join(tag_aliases))
        )
        batch_aliases.extend(
            (alias, alias.casefold(), tag) for alias in tag_aliases
        )

        tag_count += 1
        alias_values += len(tag_aliases)
        category_counts[category] += 1

        if len(batch_tags) >= 5000:
            conn.executemany(
                """
                INSERT OR REPLACE INTO tags(tag, tag_lc, post_count, category, aliases)
                VALUES (?, ?, ?, ?, ?)
                """,
                batch_tags,
            )
            if batch_aliases:
                conn.executemany(
                    """
                    INSERT OR IGNORE INTO tag_aliases(alias, alias_lc, tag)
                    VALUES (?, ?, ?)
                    """,
                    batch_aliases,
                )
            batch_tags.clear()
            batch_aliases.clear()

    if batch_tags:
        conn.executemany(
            """
            INSERT OR REPLACE INTO tags(tag, tag_lc, post_count, category, aliases)
            VALUES (?, ?, ?, ?, ?)
            """,
            batch_tags,
        )
    if batch_aliases:
        conn.executemany(
            """
            INSERT OR IGNORE INTO tag_aliases(alias, alias_lc, tag)
            VALUES (?, ?, ?)
            """,
            batch_aliases,
        )

    alias_count = int(conn.execute("SELECT COUNT(*) FROM tag_aliases").fetchone()[0])
    return tag_count, alias_count, alias_values, category_counts


def build_bundled_database(
    *,
    csv_path: str = _BUNDLED_CSV,
    db_path: str = _BUNDLED_DB,
    metadata_path: str = _BUNDLED_METADATA,
    groups_path: str = _BUNDLED_GROUPS,
    generated_at: str | None = None,
) -> dict[str, Any]:
    os.makedirs(os.path.dirname(db_path), exist_ok=True)
    csv_hash = _sha256(csv_path)
    groups_hash = _sha256(groups_path) if groups_path and os.path.isfile(groups_path) else ""

    metadata = {
        "schema_version": SCHEMA_VERSION,
        "source": SOURCE_NAME,
        "source_url": SOURCE_URL,
        "generated_at": generated_at or "",
        "csv_sha256": csv_hash,
        "groups_sha256": groups_hash,
        "counts": {},
    }

    existing = _load_bundle_metadata() if metadata_path == _BUNDLED_METADATA else {}
    if not metadata["generated_at"]:
        metadata["generated_at"] = str(
            existing.get("generated_at")
            or datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        )

    fd, tmp_path = tempfile.mkstemp(
        prefix=".danbooru.", suffix=".sqlite3.tmp", dir=os.path.dirname(db_path)
    )
    os.close(fd)

    try:
        # sqlite3.Connection.__exit__ commits/rolls back but does NOT close the
        # connection. On Windows that leaves the temporary DB handle open long
        # enough for os.replace() to raise WinError 32. Close it explicitly
        # before replacing the live index.
        conn = sqlite3.connect(tmp_path)
        try:
            _create_schema(conn)
            with open(csv_path, "r", encoding="utf-8-sig", errors="replace", newline="") as handle:
                tag_count, alias_count, alias_values, category_counts = _parse_pyu_csv(handle, conn)

            rel_counts = _populate_relations(conn, groups_path)
            _create_indexes(conn)
            metadata["counts"] = {
                "tags": tag_count,
                "aliases": alias_count,
                "alias_values": alias_values,
                "categories": category_counts,
                "relations": rel_counts,
            }
            rows = {
                "schema_version": str(SCHEMA_VERSION),
                "source": SOURCE_NAME,
                "source_url": SOURCE_URL,
                "generated_at": metadata["generated_at"],
                "csv_sha256": csv_hash,
                "groups_sha256": groups_hash,
                "tag_count": str(tag_count),
                "alias_count": str(alias_count),
            }
            conn.executemany(
                "INSERT INTO metadata(key, value) VALUES (?, ?)",
                rows.items(),
            )
            conn.commit()
        finally:
            conn.close()

        # A first-launch antivirus/indexer can still briefly hold the destination
        # file. Retry only the Windows-style lock case; other errors surface normally.
        replace_error = None
        for attempt in range(6):
            try:
                os.replace(tmp_path, db_path)
                replace_error = None
                break
            except PermissionError as error:
                replace_error = error
                if attempt == 5:
                    raise
                time.sleep(0.15 * (attempt + 1))
        if replace_error is not None:
            raise replace_error

        with open(metadata_path, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(metadata, handle, ensure_ascii=False, indent=2)
            handle.write("\n")

        return metadata
    finally:
        for suffix_path in (tmp_path, tmp_path + "-wal", tmp_path + "-shm"):
            try:
                os.remove(suffix_path)
            except FileNotFoundError:
                pass
            except OSError:
                logger.debug("Could not remove temporary Booru database file %s", suffix_path, exc_info=True)


def _db_matches_bundle(db_path: str, csv_hash: str, groups_hash: str = "") -> bool:
    if not os.path.isfile(db_path):
        return False
    try:
        conn = sqlite3.connect(db_path)
        try:
            rows = dict(conn.execute("SELECT key, value FROM metadata"))
        finally:
            conn.close()
        return (
            int(rows.get("schema_version", "0")) == SCHEMA_VERSION
            and rows.get("csv_sha256") == csv_hash
            and rows.get("groups_sha256", "") == groups_hash
            and int(rows.get("tag_count", "0")) > 0
        )
    except Exception:
        return False


def ensure_bundled_database() -> str:
    """
    Ensure the derived SQLite index matches the canonical bundled CSV and tag groups.

    Runtime never downloads or refreshes from a network source. The CSV and
    tag_groups.json are the canonical bundled datasets; SQLite is only their
    derived local index.
    """
    if not os.path.isfile(_BUNDLED_CSV):
        raise FileNotFoundError(f"Prompt Palette Booru CSV is missing: {_BUNDLED_CSV}")

    csv_hash = _sha256(_BUNDLED_CSV)
    groups_hash = _sha256(_BUNDLED_GROUPS) if os.path.isfile(_BUNDLED_GROUPS) else ""
    if _db_matches_bundle(_BUNDLED_DB, csv_hash, groups_hash):
        return _BUNDLED_DB

    logger.info("Building Prompt Palette Booru SQLite index from bundled CSV and tag groups")
    metadata = _load_bundle_metadata()
    generated_at = str(metadata.get("generated_at") or "")
    build_bundled_database(generated_at=generated_at)
    return _BUNDLED_DB


def active_db_path(_bundle_path: str | None = None) -> str:
    # Compatibility shim: there is intentionally no per-user or remote Booru DB.
    # The bundled index is validated once when this module loads, not per search.
    return _BUNDLED_DB


def status(_bundle_path: str | None = None) -> dict[str, Any]:
    ensure_bundled_database()
    metadata = _load_bundle_metadata()
    counts = metadata.get("counts") if isinstance(metadata.get("counts"), dict) else {}
    return {
        "active": "bundled",
        "available": True,
        "fresh": True,
        "syncing": False,
        "source": metadata.get("source"),
        "source_url": metadata.get("source_url"),
        "generated_at": metadata.get("generated_at"),
        "csv_sha256": metadata.get("csv_sha256"),
        "groups_sha256": metadata.get("groups_sha256", ""),
        "tag_count": int(counts.get("tags", 0) or 0),
        "alias_count": int(counts.get("aliases", 0) or 0),
        "category_counts": counts.get("categories", {}),
    }


def _resolve_canonical_seed(conn: sqlite3.Connection, raw_tag: str) -> dict[str, Any] | None:
    key = normalize_lookup(raw_tag)
    if not key:
        return None
    row = conn.execute(
        "SELECT tag, tag_lc, post_count, category FROM tags WHERE tag_lc = ? LIMIT 1",
        (key,),
    ).fetchone()
    if row is not None:
        return {
            "tag": str(row[0]),
            "tag_lc": str(row[1]),
            "count": int(row[2] or 0),
            "category": str(row[3] or "general"),
            "matched_alias": "",
        }
    row = conn.execute(
        """
        SELECT t.tag, t.tag_lc, t.post_count, t.category, a.alias
        FROM tag_aliases a
        JOIN tags t ON t.tag = a.tag
        WHERE a.alias_lc = ?
        ORDER BY t.post_count DESC
        LIMIT 1
        """,
        (key,),
    ).fetchone()
    if row is not None:
        return {
            "tag": str(row[0]),
            "tag_lc": str(row[1]),
            "count": int(row[2] or 0),
            "category": str(row[3] or "general"),
            "matched_alias": str(row[4] or ""),
        }
    return None


def _resolve_existing_canonical(conn: sqlite3.Connection, existing_tags: Iterable[Any] | None) -> set[str]:
    if not existing_tags:
        return set()
    normalized: list[str] = []
    seen: set[str] = set()
    for raw in existing_tags:
        key = normalize_lookup(raw)
        if key and key not in seen:
            seen.add(key)
            normalized.append(key)
            if len(normalized) >= 500:
                break
    if not normalized:
        return set()
    resolved = set(normalized)
    for start in range(0, len(normalized), 200):
        chunk = normalized[start : start + 200]
        marks = ",".join("?" for _ in chunk)
        for alias_lc, canon_lc in conn.execute(
            f"SELECT a.alias_lc, t.tag_lc FROM tag_aliases a JOIN tags t ON t.tag = a.tag WHERE a.alias_lc IN ({marks})",
            chunk,
        ):
            resolved.add(str(canon_lc))
    return resolved


def get_related_tags(
    tag: str,
    existing_tags: Iterable[str] | None = None,
    limit: int = 24,
    *,
    db_path: str | None = None,
) -> dict[str, Any]:
    """Return locally-ranked related Booru tags for `tag`, excluding seed and `existing_tags`.

    Ranking priority:
      1. Direct curated affinities (`tag_edges`) & cross-facet group links (`tag_group_links`).
      2. Same non-exclusive semantic group (`tag_group_members`) & qualifier franchise links (`tag_qualifiers`).
      3. Structural compound specializations & head-noun family inheritance.
      4. Same-facet exclusive alternatives (capped so complementary suggestions dominate).
      5. `log10(post_count)` is used strictly as a small secondary tie-breaker, never overriding affinity.
    """
    path = db_path or active_db_path()
    clamped_limit = max(1, min(120, int(limit or 24)))
    if not path or not os.path.isfile(path):
        return {"found": False, "seed": None, "items": [], "groups": [], "folders": []}

    conn = sqlite3.connect(path)
    try:
        seed = _resolve_canonical_seed(conn, tag)
        if seed is None:
            return {"found": False, "seed": None, "items": [], "groups": [], "folders": []}

        seed_tag = seed["tag"]
        seed_lc = seed["tag_lc"]
        seed_category = seed["category"]

        excluded = _resolve_existing_canonical(conn, existing_tags)
        excluded.add(seed_lc)

        # candidate_lc -> mutable record
        candidates: dict[str, dict[str, Any]] = {}

        def add_candidate(
            cand_tag: str,
            cand_lc: str,
            cand_category: str,
            cand_count: int,
            relation: str,
            base_score: float,
            *,
            explicit: bool = False,
            allow_generic: bool = False,
            folder_id: str = "",
            folder_label: str = "",
            facet: str = "",
        ) -> None:
            if not cand_lc or cand_lc in excluded:
                return
            if not allow_generic and not explicit and cand_lc in _GENERIC_FALLBACK_EXCLUDE:
                return

            score = float(base_score)
            # Category compatibility: avoid cross-polluting general prompts with unrelated
            # artist/character/copyright tags unless explicitly curated or qualifier-linked.
            if not explicit:
                if seed_category == "general" and cand_category != "general":
                    if cand_category == "meta":
                        score -= 0.18
                    else:
                        return
                elif seed_category == "meta" and cand_category not in ("meta", "general"):
                    return

            # Popularity is strictly a small secondary tie-breaker (~0.00 to ~0.085).
            pop_tie = math.log10(max(1, int(cand_count or 0)) + 1.0) / 80.0
            total_score = score + pop_tie

            prev = candidates.get(cand_lc)
            if prev is None:
                candidates[cand_lc] = {
                    "tag": cand_tag,
                    "tag_lc": cand_lc,
                    "category": cand_category,
                    "count": int(cand_count or 0),
                    "relation": relation,
                    "relation_label": RELATION_LABELS.get(relation, "Related"),
                    "folder_id": folder_id,
                    "folder_label": folder_label,
                    "facet": facet,
                    "score": total_score,
                    "signals": 1,
                }
            else:
                # Multi-signal corroboration gets a gentle bump; prefer stronger relation.
                prev["signals"] += 1
                corroboration = min(0.06, 0.025 * (prev["signals"] - 1))
                if folder_id and not prev["folder_id"]:
                    prev["folder_id"] = folder_id
                    prev["folder_label"] = folder_label
                    prev["facet"] = facet
                if total_score > prev["score"] or (
                    prev["relation"] == "alternative" and relation != "alternative"
                ):
                    prev["relation"] = relation
                    prev["relation_label"] = RELATION_LABELS.get(relation, "Related")
                    prev["score"] = max(prev["score"], total_score) + corroboration
                    if folder_id:
                        prev["folder_id"] = folder_id
                        prev["folder_label"] = folder_label
                        prev["facet"] = facet
                else:
                    prev["score"] = max(prev["score"], prev["score"] + 0.015)

        # 1. Direct curated edges (strongest affinity), tagged with their primary semantic folder.
        for cand_tag, cand_lc, cand_cat, cand_count, rel, edge_score, fg_id, fg_label, fg_facet in conn.execute(
            """
            SELECT t.tag, t.tag_lc, t.category, t.post_count, e.relation, e.score,
                   COALESCE((SELECT g.group_id FROM tag_group_members m JOIN tag_groups g ON g.group_id = m.group_id WHERE m.tag = t.tag ORDER BY g.exclusive ASC, m.rank_pos ASC LIMIT 1), ''),
                   COALESCE((SELECT g.label FROM tag_group_members m JOIN tag_groups g ON g.group_id = m.group_id WHERE m.tag = t.tag ORDER BY g.exclusive ASC, m.rank_pos ASC LIMIT 1), ''),
                   COALESCE((SELECT g.facet FROM tag_group_members m JOIN tag_groups g ON g.group_id = m.group_id WHERE m.tag = t.tag ORDER BY g.exclusive ASC, m.rank_pos ASC LIMIT 1), '')
            FROM tag_edges e
            JOIN tags t ON t.tag = e.target_tag
            WHERE e.source_tag = ?
            ORDER BY e.score DESC
            LIMIT 32
            """,
            (seed_tag,),
        ):
            add_candidate(
                cand_tag,
                cand_lc,
                cand_cat,
                cand_count,
                rel if rel in RELATION_LABELS else "pair",
                1.00 * float(edge_score or 0.9),
                explicit=True,
                allow_generic=True,
                folder_id=str(fg_id or ""),
                folder_label=str(fg_label or ""),
                facet=str(fg_facet or ""),
            )

        # 2. Curated semantic groups & cross-facet links
        direct_groups = list(
            conn.execute(
                """
                SELECT g.group_id, g.label, g.facet, g.exclusive
                FROM tag_group_members m
                JOIN tag_groups g ON g.group_id = m.group_id
                WHERE m.tag = ?
                """,
                (seed_tag,),
            )
        )

        inferred_groups: list[tuple[str, str, str, int, float]] = []
        if direct_groups:
            for gid, glabel, gfacet, exclusive in direct_groups:
                inferred_groups.append((str(gid), str(glabel), str(gfacet), int(exclusive or 0), 1.0))
        elif seed_category in ("general", "meta"):
            extracted = _extract_head_noun(seed_lc)
            if extracted is not None:
                head_lc, _ = extracted
                row = conn.execute(
                    """
                    SELECT g.group_id, g.label, g.facet, g.exclusive
                    FROM tag_head_groups hg
                    JOIN tag_groups g ON g.group_id = hg.group_id
                    WHERE hg.head_lc = ?
                    LIMIT 1
                    """,
                    (head_lc,),
                ).fetchone()
                if row is not None:
                    inferred_groups.append((str(row[0]), str(row[1]), str(row[2]), int(row[3] or 0), 0.88))

        allow_subject_meta = any(gid in ("subjects_count", "meta_quality") for gid, _, _, _, _ in inferred_groups)

        for gid, glabel, gfacet, exclusive, mult in inferred_groups:
            # 2a. Cross-facet linked groups (complementary pairs & scene context)
            for to_group, to_label, to_facet, rel, link_weight in conn.execute(
                """
                SELECT l.to_group, g.label, g.facet, l.relation, l.weight
                FROM tag_group_links l
                JOIN tag_groups g ON g.group_id = l.to_group
                WHERE l.from_group = ?
                ORDER BY l.weight DESC
                """,
                (gid,),
            ):
                rel_key = rel if rel in RELATION_LABELS else "pair"
                base_mult = (0.86 if rel_key == "pair" else 0.78) * float(link_weight or 0.85) * mult
                for cand_tag, cand_lc, cand_cat, cand_count, m_weight in conn.execute(
                    """
                    SELECT t.tag, t.tag_lc, t.category, t.post_count, m.weight
                    FROM tag_group_members m
                    JOIN tags t ON t.tag = m.tag
                    WHERE m.group_id = ?
                    ORDER BY m.rank_pos ASC
                    LIMIT 30
                    """,
                    (to_group,),
                ):
                    add_candidate(
                        cand_tag,
                        cand_lc,
                        cand_cat,
                        cand_count,
                        rel_key,
                        base_mult * float(m_weight or 0.85),
                        explicit=True,
                        allow_generic=allow_subject_meta,
                        folder_id=str(to_group),
                        folder_label=str(to_label),
                        facet=str(to_facet),
                    )

            # 2b. Same group members: non-exclusive groups are strong co-tags;
            # exclusive groups (e.g. hair colors) are alternatives ranked below pairs.
            same_rel = "alternative" if exclusive else "pair"
            same_base = (0.42 if exclusive else 0.85) * mult
            for cand_tag, cand_lc, cand_cat, cand_count, m_weight in conn.execute(
                """
                SELECT t.tag, t.tag_lc, t.category, t.post_count, m.weight
                FROM tag_group_members m
                JOIN tags t ON t.tag = m.tag
                WHERE m.group_id = ? AND m.tag != ?
                ORDER BY m.rank_pos ASC
                LIMIT 24
                """,
                (gid, seed_tag),
            ):
                add_candidate(
                    cand_tag,
                    cand_lc,
                    cand_cat,
                    cand_count,
                    same_rel,
                    same_base * float(m_weight or 0.85),
                    explicit=True,
                    allow_generic=allow_subject_meta,
                    folder_id=gid,
                    folder_label=f"{glabel} (swap)" if exclusive else glabel,
                    facet=gfacet,
                )

        # 3. Character <-> Copyright qualifier links (exact structural metadata in DB)
        qual_row = conn.execute(
            "SELECT base_lc, qualifier_lc FROM tag_qualifiers WHERE tag = ? LIMIT 1",
            (seed_tag,),
        ).fetchone()
        if qual_row is not None:
            base_lc, qualifier_lc = str(qual_row[0]), str(qual_row[1])
            # 3a. Resolve qualifier to canonical copyright tag (e.g. genshin_impact, kancolle -> kantai_collection)
            series_seed = _resolve_canonical_seed(conn, qualifier_lc)
            if series_seed is not None and series_seed["category"] == "copyright":
                add_candidate(
                    series_seed["tag"],
                    series_seed["tag_lc"],
                    series_seed["category"],
                    series_seed["count"],
                    "series",
                    0.96,
                    explicit=True,
                    folder_id="series_franchise",
                    folder_label="Series & franchise",
                    facet="series",
                )
            # 3b. Variants of the same base character/concept (e.g. saber_(*))
            for cand_tag, cand_lc, cand_cat, cand_count in conn.execute(
                """
                SELECT t.tag, t.tag_lc, t.category, t.post_count
                FROM tag_qualifiers q
                JOIN tags t ON t.tag = q.tag
                WHERE q.base_lc = ? AND q.tag != ? AND q.category = ?
                ORDER BY q.post_count DESC
                LIMIT 12
                """,
                (base_lc, seed_tag, seed_category),
            ):
                add_candidate(
                    cand_tag, cand_lc, cand_cat, cand_count, "variant", 0.86,
                    explicit=True, folder_id="variants", folder_label="Character variants", facet="variant",
                )
            # 3c. Co-franchise characters sharing the qualifier
            if seed_category == "character":
                for cand_tag, cand_lc, cand_cat, cand_count in conn.execute(
                    """
                    SELECT t.tag, t.tag_lc, t.category, t.post_count
                    FROM tag_qualifiers q
                    JOIN tags t ON t.tag = q.tag
                    WHERE q.qualifier_lc = ? AND q.tag != ? AND q.category = 'character'
                    ORDER BY q.post_count DESC
                    LIMIT 24
                    """,
                    (qualifier_lc, seed_tag),
                ):
                    add_candidate(
                        cand_tag, cand_lc, cand_cat, cand_count, "series", 0.76,
                        explicit=True, folder_id="series_franchise", folder_label="Series & franchise", facet="series",
                    )

        if seed_category == "copyright":
            # Find characters belonging to this copyright (direct qualifier, stripped _(series), or aliases)
            qualifiers: list[str] = [seed_lc]
            if seed_lc.endswith("_(series)"):
                qualifiers.append(seed_lc[: -len("_(series)")])
            for (alias_lc,) in conn.execute("SELECT alias_lc FROM tag_aliases WHERE tag = ? LIMIT 12", (seed_tag,)):
                al = str(alias_lc)
                if al and al not in qualifiers:
                    qualifiers.append(al)
            marks = ",".join("?" for _ in qualifiers)
            for cand_tag, cand_lc, cand_cat, cand_count in conn.execute(
                f"""
                SELECT t.tag, t.tag_lc, t.category, t.post_count
                FROM tag_qualifiers q
                JOIN tags t ON t.tag = q.tag
                WHERE q.qualifier_lc IN ({marks}) AND q.category = 'character'
                ORDER BY q.post_count DESC
                LIMIT 36
                """,
                qualifiers,
            ):
                add_candidate(
                    cand_tag, cand_lc, cand_cat, cand_count, "series", 0.88,
                    explicit=True, folder_id="series_franchise", folder_label="Series characters", facet="series",
                )

        # 4. Structural compound specializations & head-noun family for general/meta long tail
        # Artists intentionally do not receive fabricated general-tag suggestions.
        if seed_category in ("general", "meta"):
            prefix = f"{seed_lc}_"
            prefix_end = f"{seed_lc}\x60"  # ASCII 96 is directly after '_' (95)
            for cand_tag, cand_lc, cand_cat, cand_count in conn.execute(
                """
                SELECT tag, tag_lc, category, post_count
                FROM tags
                WHERE tag_lc >= ? AND tag_lc < ? AND category = ? AND post_count >= 25
                ORDER BY post_count DESC
                LIMIT 16
                """,
                (prefix, prefix_end, seed_category),
            ):
                add_candidate(
                    cand_tag, cand_lc, cand_cat, cand_count, "variant", 0.66,
                    folder_id="specific_compounds", folder_label="Specific variations", facet="variant",
                )

            if "_" not in seed_lc and len(seed_lc) >= 3 and seed_lc not in _HEAD_NOUN_STOPWORDS:
                for cand_tag, cand_lc, cand_cat, cand_count in conn.execute(
                    """
                    SELECT t.tag, t.tag_lc, t.category, t.post_count
                    FROM tag_head_nouns h
                    JOIN tags t ON t.tag = h.tag
                    WHERE h.head_lc = ? AND h.category = ? AND h.token_count >= 2 AND h.post_count >= 25
                    ORDER BY h.post_count DESC
                    LIMIT 16
                    """,
                    (seed_lc, seed_category),
                ):
                    add_candidate(
                        cand_tag, cand_lc, cand_cat, cand_count, "variant", 0.64,
                        folder_id="specific_compounds", folder_label="Specific variations", facet="variant",
                    )

            non_alt_count = sum(1 for c in candidates.values() if c["relation"] != "alternative")
            if non_alt_count < clamped_limit:
                extracted = _extract_head_noun(seed_lc)
                if extracted is not None:
                    head_lc, _ = extracted
                    for cand_tag, cand_lc, cand_cat, cand_count in conn.execute(
                        """
                        SELECT t.tag, t.tag_lc, t.category, t.post_count
                        FROM tag_head_nouns h
                        JOIN tags t ON t.tag = h.tag
                        WHERE h.head_lc = ? AND h.category = ? AND h.post_count >= 50
                        ORDER BY h.post_count DESC
                        LIMIT 20
                        """,
                        (head_lc, seed_category),
                    ):
                        # If the seed is in an exclusive head group (e.g. dark_blue_hair),
                        # sibling *_hair colors are alternatives rather than additive pairs.
                        is_excl_head = any(excl == 1 for _, _, _, excl, _ in inferred_groups)
                        rel = "alternative" if is_excl_head else "variant"
                        score = 0.36 if is_excl_head else 0.50
                        add_candidate(
                            cand_tag, cand_lc, cand_cat, cand_count, rel, score,
                            folder_id="alternatives" if is_excl_head else "specific_compounds",
                            folder_label="Alternatives" if is_excl_head else "Related forms",
                            facet=inferred_groups[0][2] if (is_excl_head and inferred_groups) else "variant",
                        )

        primary = [c for c in candidates.values() if c["relation"] != "alternative"]
        alternatives = [c for c in candidates.values() if c["relation"] == "alternative"]

        primary.sort(key=lambda c: (-c["score"], -c["count"], c["tag_lc"]))
        alternatives.sort(key=lambda c: (-c["score"], -c["count"], c["tag_lc"]))

        # Cap exclusive alternatives so additive/complementary suggestions dominate.
        if clamped_limit < 6:
            alt_cap = 0
        elif clamped_limit < 28:
            alt_cap = min(4, clamped_limit // 4)
        else:
            alt_cap = min(12, max(4, clamped_limit // 6))
        chosen_alts = alternatives[:alt_cap]
        primary_budget = clamped_limit - len(chosen_alts)
        chosen_primary = primary[: max(0, primary_budget)]
        if len(chosen_primary) < primary_budget:
            extra_alts = alternatives[len(chosen_alts) : len(chosen_alts) + (primary_budget - len(chosen_primary))]
            chosen_alts.extend(extra_alts)

        # Group cleanly by relation type in deterministic order while preserving
        # score rank inside each relation bucket.
        combined = chosen_primary + chosen_alts
        combined.sort(
            key=lambda c: (
                RELATION_ORDER.get(c["relation"], 99),
                -c["score"],
                -c["count"],
                c["tag_lc"],
            )
        )

        items: list[dict[str, Any]] = []
        group_order: list[str] = []
        group_counts: dict[str, int] = {}
        folder_map: dict[str, dict[str, Any]] = {}
        folder_order: list[str] = []

        for c in combined[:clamped_limit]:
            rel = c["relation"]
            if rel not in group_counts:
                group_order.append(rel)
                group_counts[rel] = 0
            group_counts[rel] += 1

            fid = c["folder_id"] or rel
            flabel = c["folder_label"] or c["relation_label"]
            ffacet = c["facet"] or (c["category"] if c["category"] != "general" else rel)
            if fid not in folder_map:
                folder_order.append(fid)
                folder_map[fid] = {
                    "id": fid,
                    "label": flabel,
                    "facet": ffacet,
                    "relation": rel,
                    "count": 0,
                    "top_score": c["score"],
                }
            folder_map[fid]["count"] += 1
            if c["score"] > folder_map[fid]["top_score"]:
                folder_map[fid]["top_score"] = c["score"]

            items.append(
                {
                    "tag": c["tag"],
                    "category": c["category"],
                    "count": c["count"],
                    "relation": rel,
                    "relation_label": c["relation_label"],
                    "folder_id": fid,
                    "folder_label": flabel,
                    "facet": ffacet,
                    "score": round(c["score"], 4),
                }
            )

        groups = [
            {
                "id": rel,
                "label": RELATION_LABELS.get(rel, "Related"),
                "count": group_counts[rel],
            }
            for rel in group_order
        ]

        folders = sorted(
            (
                {
                    "id": folder_map[fid]["id"],
                    "label": folder_map[fid]["label"],
                    "facet": folder_map[fid]["facet"],
                    "relation": folder_map[fid]["relation"],
                    "count": folder_map[fid]["count"],
                }
                for fid in folder_order
            ),
            key=lambda f: (RELATION_ORDER.get(f["relation"], 99), -folder_map[f["id"]]["top_score"], f["label"]),
        )

        seed_facet = inferred_groups[0][2] if inferred_groups else (
            seed_category if seed_category != "general" else "general"
        )
        return {
            "found": True,
            "seed": {
                "tag": seed["tag"],
                "category": seed["category"],
                "facet": seed_facet,
                "count": seed["count"],
                "matched_alias": seed["matched_alias"],
            },
            "items": items,
            "groups": groups,
            "folders": folders,
        }
    finally:
        conn.close()


def get_tag_category_tree(*, db_path: str | None = None) -> dict[str, Any]:
    """Return the local color-coded folder tree of curated SFW Booru tag categories."""
    path = db_path or active_db_path()
    if not path or not os.path.isfile(path):
        return {"domains": []}

    try:
        mtime = os.path.getmtime(path)
    except OSError:
        mtime = 0.0
    cached = _TREE_CACHE.get(path)
    if cached and cached[0] == mtime:
        return cached[1]

    conn = sqlite3.connect(path)
    try:
        groups_by_facet: dict[str, list[dict[str, Any]]] = {}
        group_rows = list(
            conn.execute("SELECT group_id, label, facet, exclusive FROM tag_groups ORDER BY rowid ASC")
        )
        members_by_group: dict[str, list[dict[str, Any]]] = {}
        for gid, tag, category, post_count in conn.execute(
            """
            SELECT m.group_id, t.tag, t.category, t.post_count
            FROM tag_group_members m
            JOIN tags t ON t.tag = m.tag
            ORDER BY m.group_id, m.rank_pos ASC
            """
        ):
            members_by_group.setdefault(str(gid), []).append(
                {
                    "tag": str(tag),
                    "category": str(category or "general"),
                    "count": int(post_count or 0),
                }
            )

        for gid, label, facet, exclusive in group_rows:
            gid_str = str(gid)
            tags = members_by_group.get(gid_str, [])
            if not tags:
                continue
            groups_by_facet.setdefault(str(facet), []).append(
                {
                    "id": gid_str,
                    "label": str(label),
                    "facet": str(facet),
                    "exclusive": bool(exclusive),
                    "count": len(tags),
                    "tags": tags,
                }
            )

        domains: list[dict[str, Any]] = []
        for dom_id, dom_label, dom_facet, member_facets in PROMPT_TREE_DOMAINS:
            dom_folders: list[dict[str, Any]] = []
            for mf in member_facets:
                dom_folders.extend(groups_by_facet.get(mf, []))
            if dom_folders:
                domains.append(
                    {
                        "id": dom_id,
                        "label": dom_label,
                        "facet": dom_facet,
                        "count": sum(f["count"] for f in dom_folders),
                        "folders": dom_folders,
                    }
                )

        result = {"domains": domains}
        _TREE_CACHE[path] = (mtime, result)
        return result
    finally:
        conn.close()


# Validate the shipped derived index once when Prompt Palette loads. No network
# access occurs here; the only canonical data source is the bundled CSV.
# The SQLite file is derived and git-ignored, so a first load builds it. A failure
# here (e.g. read-only install folder) must not stop the rest of Prompt Palette.
try:
    ensure_bundled_database()
except Exception:
    logger.exception("Prompt Palette could not prepare the Booru index; Booru autocomplete is unavailable")
