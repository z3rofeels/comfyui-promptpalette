from __future__ import annotations

from .workspace_generation import WorkspaceGeneration, merge_variables, read_runtime, read_runtime_variables
from .upstream_input_eval import evaluate_upstream_text

import asyncio
import hashlib
import ipaddress
import json
import logging
import os
import re
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

from aiohttp import web
from server import PromptServer

from .clip_tokenizer import count_clip_tokens, inspect_token_budget
from .prompt_exploration import capture_selection
from .prompt_diagnostics import (
    detect_model_syntax_mismatches,
    find_duplicate_clauses,
    inspect_embeddings,
    inspect_resolved_prompt,
    iter_top_level_clauses,
)
from .positive_antonyms import apply_positive_antonyms
from .wildcard_index import get_index, peek_index
from .wildcard_resolver import WildcardResolver
from .booru_database import active_db_path, get_related_tags, get_tag_category_tree, normalize_lookup, normalize_tag
from . import style_indexes
from .image_prompt_import import import_image_prompts, MAX_IMPORT_BYTES
from .feature_store import require_same_origin, user_store
from . import lora_support
from . import spatial_lora_router
from .lora_previews import MEDIA_TYPES, media_dimensions

logger = logging.getLogger(__name__)
routes = PromptServer.instance.routes


@routes.get("/prompt_palette/loras")
async def prompt_palette_loras(_request):
    if _request.query.get("refresh") == "1":
        lora_support.clear_preview_cache()
        lora_support.clear_metadata_cache()
    names = await asyncio.to_thread(lora_support.catalog)
    folders = await asyncio.to_thread(lora_support.catalog_folders, names)
    return web.json_response({"names": names, "folders": folders})


@routes.get("/prompt_palette/lora_preview")
async def prompt_palette_lora_preview(request):
    name = request.query.get("name", "")
    names = await asyncio.to_thread(lora_support.catalog)
    filename, status = lora_support.resolve_name(name, names)
    if status != "found":
        raise web.HTTPNotFound()
    import folder_paths
    full = folder_paths.get_full_path("loras", filename)
    if not full:
        raise web.HTTPNotFound()
    source = request.query.get("source", "auto")
    if source not in ("auto", "folder", "custom"):
        raise web.HTTPBadRequest(text="Invalid preview source")
    custom = None
    if source != "folder":
        try:
            custom = _lora_custom_preview(request, full)
        except (web.HTTPServiceUnavailable, OSError):
            pass
    is_custom = custom is not None and custom.is_file()
    if source == "custom" and not is_custom:
        raise web.HTTPNotFound()
    previews = []
    if is_custom:
        candidate = custom
    else:
        try:
            index = int(request.query.get("index", "0"))
        except ValueError:
            raise web.HTTPBadRequest(text="Invalid preview index") from None
        previews = await asyncio.to_thread(lora_support.find_previews, full)
        candidate = previews[index] if 0 <= index < len(previews) else None
    if candidate and candidate.is_file():
        cache_control = "private, max-age=300" if request.query.get("v", "").strip() else "no-cache"
        if request.query.get("poster") == "1":
            if lora_support.preview_type(candidate) != "video":
                raise web.HTTPBadRequest(text="Poster requires a video preview")
            poster = await asyncio.to_thread(lora_support.preview_poster, candidate)
            if poster:
                return web.Response(body=poster, content_type="image/jpeg", headers={"Cache-Control": cache_control, "X-Content-Type-Options": "nosniff"})
            raise web.HTTPUnsupportedMediaType(text="No local video decoder available; add a JPEG preview for this codec")
        # FileResponse streams media and supports byte ranges for video seeking.
        return web.FileResponse(candidate, headers={"X-PP-Preview-Types": ",".join(lora_support.preview_type(path) for path in previews), "X-PP-Preview-Source": "custom" if is_custom else "folder", "Content-Type": MEDIA_TYPES[candidate.suffix.lower()], "X-Content-Type-Options": "nosniff", "Cache-Control": cache_control})
    raise web.HTTPNotFound()


@routes.get("/prompt_palette/lora_info")
async def prompt_palette_lora_info(request):
    name = request.query.get("name", "")
    names = await asyncio.to_thread(lora_support.catalog)
    filename, status = lora_support.resolve_name(name, names)
    if status != "found" or not filename:
        return web.json_response({"error": "not_found", "status": status}, status=404)
    meta = await asyncio.to_thread(lora_support.get_lora_metadata, filename)
    return web.json_response(_lora_user_metadata(request, filename, meta))


@routes.post("/prompt_palette/lora_batch_info")
async def prompt_palette_lora_batch_info(request):
    require_same_origin(request)
    try:
        body = await _read_json_object(request)
    except ValueError as exc:
        return _error(str(exc))
    req_names = body.get("names", [])
    if not isinstance(req_names, list):
        return web.json_response({"error": "invalid_names"}, status=400)
    names = await asyncio.to_thread(lora_support.catalog)
    results = {}
    def fetch_batch():
        for name in req_names[:120]:
            if not isinstance(name, str):
                continue
            filename, status = lora_support.resolve_name(name, names)
            if status == "found" and filename:
                try:
                    results[name] = _lora_user_metadata(request, filename, lora_support.get_lora_metadata(filename))
                except (OSError, ValueError, TypeError, RecursionError) as exc:
                    logger.warning("LoraPal could not read metadata for %r: %s", filename, exc)
                    results[name] = {"name": filename, "metadata_error": "Could not read local metadata"}
    await asyncio.to_thread(fetch_batch)
    return web.json_response({"info": results})


def _lora_custom_preview(request, full_path):
    # Keep user artwork out of shared/read-only model folders. Never accept a
    # client filesystem path; identity comes from ComfyUI's resolved catalog.
    store = user_store(request)
    directory = store.root / "lora_previews"
    key = hashlib.sha256(str(Path(full_path).resolve()).encode("utf-8")).hexdigest()
    path = directory / (key + ".png")
    if directory.is_symlink() or path.is_symlink() or not path.resolve().is_relative_to(store.trusted_root):
        raise web.HTTPForbidden(text="Unsafe LoRA preview path")
    return path


def _lora_user_metadata(request, filename, metadata):
    import folder_paths
    full = folder_paths.get_full_path("loras", filename)
    custom_path = None
    try:
        candidate = _lora_custom_preview(request, full) if full else None
        if candidate and candidate.is_file():
            custom_path = candidate
    except (web.HTTPServiceUnavailable, OSError):
        custom_path = None
    custom = custom_path is not None
    result = {
        **metadata,
        "custom_preview": custom,
        "has_preview": custom or metadata.get("has_preview", False),
        "preview_type": "image" if custom else metadata.get("preview_type"),
    }
    if custom:
        dims = media_dimensions(custom_path)
        result["preview_width"] = dims[0] if dims else None
        result["preview_height"] = dims[1] if dims else None
    return result


@routes.post("/prompt_palette/lora_thumbnail")
async def prompt_palette_lora_thumbnail(request):
    require_same_origin(request)
    try:
        name, image, _extension = await _read_thumbnail_multipart(request, allow_webp=True)
        names = await asyncio.to_thread(lora_support.catalog)
        filename, status = lora_support.resolve_name(name, names)
        if status != "found":
            raise ValueError("Choose an existing local LoRA")
        import folder_paths
        full = folder_paths.get_full_path("loras", filename)
        if not full:
            raise ValueError("LoRA file no longer exists")
        target = _lora_custom_preview(request, full)
        def save():
            import io
            from PIL import Image
            try:
                opened = Image.open(io.BytesIO(image))
            except Image.DecompressionBombError as exc:
                raise ValueError("Choose an image up to 40 megapixels") from exc
            except (OSError, EOFError, SyntaxError, ValueError) as exc:
                raise ValueError("Could not read that image file") from exc
            try:
                with opened as img:
                    if img.format not in ("PNG", "JPEG", "WEBP") or img.width * img.height > 40_000_000:
                        raise ValueError("Use a PNG, JPEG or WebP image up to 40 megapixels")
                    img.thumbnail((1600, 1600))
                    output = io.BytesIO()
                    img.convert("RGBA").save(output, format="PNG")
                    _atomic_write_bytes(str(target), output.getvalue())
            except ValueError:
                raise
            except (OSError, EOFError, SyntaxError) as exc:
                raise ValueError("Could not read that image file") from exc
        await asyncio.to_thread(save)
        return web.json_response({"ok": True})
    except (ValueError, OSError) as exc:
        return _error(str(exc), ok=False)


@routes.post("/prompt_palette/remove_lora_thumbnail")
async def prompt_palette_remove_lora_thumbnail(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request)
        name = _bounded_text(data.get("name"), "name", MAX_NAME_CHARS)
        filename, status = lora_support.resolve_name(name, await asyncio.to_thread(lora_support.catalog))
        if status != "found":
            raise ValueError("Choose an existing local LoRA")
        import folder_paths
        full = folder_paths.get_full_path("loras", filename)
        if not full:
            raise ValueError("LoRA file no longer exists")
        await asyncio.to_thread(_lora_custom_preview(request, full).unlink, missing_ok=True)
        return web.json_response({"ok": True})
    except (ValueError, OSError) as exc:
        return _error(str(exc), ok=False)


MAX_JSON_BYTES = 2 * 1024 * 1024
MAX_TEXT_CHARS = 1_000_000
# Structured workspace histories stay in existing recipe TXT files.
MAX_RECIPE_TEXT_CHARS = 20_000_000
MAX_RECIPE_JSON_BYTES = 64 * 1024 * 1024
MAX_NAME_CHARS = 1024
MAX_PATH_CHARS = 4096
MAX_THUMB_BYTES = 8 * 1024 * 1024
COUNT_ONLY_LIMIT = 20_000
THUMB_EXTS = (".jpg", ".jpeg", ".png")
UINT64_MAX = 0xFFFFFFFFFFFFFFFF

_CUSTOM_WORD_TEXT_CACHE: dict[str, Any] = {"signature": None, "text": ""}

_build_id: str | None = None


def _compute_build_id() -> str:
    """Content hash of the installed web/ folder, used by the frontend as a cache-busting key."""
    web_root = Path(__file__).resolve().parent / "web"
    digest = hashlib.sha256()
    if not web_root.is_dir():
        return digest.hexdigest()[:16]
    for path in sorted((p for p in web_root.rglob("*") if p.is_file()), key=lambda p: p.relative_to(web_root).as_posix()):
        digest.update(path.relative_to(web_root).as_posix().encode("utf-8"))
        try:
            digest.update(path.read_bytes())
        except OSError:
            logger.debug("Prompt Palette: unable to hash asset %s", path, exc_info=True)
    return digest.hexdigest()[:16]


def build_id() -> str:
    global _build_id
    if _build_id is None:
        _build_id = _compute_build_id()
    return _build_id


@routes.get("/prompt_palette/build_id")
async def prompt_palette_build_id(_request: web.Request) -> web.Response:
    return web.Response(
        text=json.dumps({"build": build_id()}, separators=(",", ":")),
        content_type="application/json",
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
            "Pragma": "no-cache",
        },
    )

_BOORU_CATEGORY_NAMES = ("general", "artist", "copyright", "character", "meta")
_BOORU_CATEGORY_ALIASES = {
    "0": "general", "1": "artist", "3": "copyright", "4": "character", "5": "meta",
    "series": "copyright", "franchise": "copyright", "char": "character",
}


def _booru_category(raw: str) -> str:
    key = str(raw or "").strip().casefold()
    key = _BOORU_CATEGORY_ALIASES.get(key, key)
    return key if key in _BOORU_CATEGORY_NAMES else "general"


def _bundled_booru_db_path() -> str:
    return active_db_path()


def _booru_query_tokens(query: str) -> list[str]:
    """Split a typed fragment into order-independent search terms.

    "dark_saber" and "saber_dark" both become ["dark", "saber"]; every term
    must appear somewhere in a tag, in any order.
    """
    seen: list[str] = []
    for part in normalize_lookup(query).split("_"):
        if part and part not in seen:
            seen.append(part)
    return seen[:6]


def _booru_bundle_search(query: str, limit: int = 48, category: str = "") -> list[dict[str, Any]]:
    """Substring search of the bundled SQLite index, ranked by popularity.

    Every term of the query must appear anywhere in the tag (or in one of its
    aliases), so "sab" also finds "disposable_cup" and "dark_saber". Rows are
    ordered by post count before the limit is applied, so the most popular
    matches are never crowded out by an alphabetical prefix scan.
    """
    db_path = _bundled_booru_db_path()
    if not os.path.isfile(db_path):
        return []

    q = normalize_lookup(query)
    if len(q) < 1:
        return []
    tokens = _booru_query_tokens(q)
    if not tokens:
        return []

    fetch = max(limit * 4, 96)
    tag_where = " AND ".join("instr(tag_lc, ?) > 0" for _ in tokens)
    alias_where = " AND ".join("instr(a.alias_lc, ?) > 0" for _ in tokens)
    category_args = (category,) if category else ()
    if category:
        # Filter before LIMIT: rare categories must not be crowded out by general tags.
        tag_where += " AND category = ?"
        alias_where += " AND t.category = ?"

    candidates: dict[str, tuple[tuple[Any, ...], dict[str, Any]]] = {}
    try:
        import sqlite3
        with sqlite3.connect(db_path) as conn:
            conn.row_factory = sqlite3.Row
            selects = [
                (
                    "SELECT tag, post_count, category, aliases, NULL AS matched_alias "
                    f"FROM tags WHERE {tag_where} ORDER BY post_count DESC LIMIT ?",
                    (*tokens, *category_args, fetch),
                    False,
                ),
                (
                    "SELECT t.tag, t.post_count, t.category, t.aliases, a.alias AS matched_alias "
                    "FROM tag_aliases a JOIN tags t ON t.tag = a.tag "
                    f"WHERE {alias_where} ORDER BY t.post_count DESC LIMIT ?",
                    (*tokens, *category_args, fetch),
                    True,
                ),
            ]

            for sql, params, alias_match in selects:
                for row in conn.execute(sql, params):
                    canonical = normalize_tag(row["tag"])
                    canonical_lc = canonical.casefold()
                    matched_alias = normalize_tag(row["matched_alias"]) if row["matched_alias"] else ""
                    # Aliases are search-only. A canonical tag gets one row regardless
                    # of whether it was found directly or through an alias. That keeps
                    # large alias sets from filling the autocomplete table with duplicates.
                    search_label = matched_alias if alias_match and matched_alias else canonical
                    search_label_lc = search_label.casefold()
                    if canonical_lc == q:
                        continue
                    if not all(t in search_label_lc for t in tokens):
                        continue
                    match_kind = 1 if alias_match else 0
                    score = (
                        -int(row["post_count"] or 0),
                        0 if search_label_lc.startswith(tokens[0]) else 1,
                        match_kind,
                        len(canonical),
                        canonical_lc,
                    )
                    item = {
                        "value": canonical,
                        "label": canonical,
                        "group": "Booru Tags",
                        "kind": "booru",
                        "category": _booru_category(str(row["category"] or "general")),
                        "count": int(row["post_count"] or 0),
                        # Aliases are intentionally not rendered as separate pills/rows.
                        "alias": "",
                    }
                    old = candidates.get(canonical_lc)
                    if old is None or score < old[0]:
                        candidates[canonical_lc] = (score, item)
    except Exception:
        logger.exception("Could not search canonical SQLite booru database")
        return []

    result = sorted(candidates.values(), key=lambda pair: pair[0])
    return [item for _, item in result[:limit]]


def _custom_word_sources() -> list[str]:
    sources: list[str] = []
    try:
        import folder_paths
        get_user_directory = getattr(folder_paths, "get_user_directory", None)
        if callable(get_user_directory):
            user_dir = get_user_directory()
            sources.append(os.path.join(user_dir, "prompt_palette", "autocomplete.txt"))
    except Exception:
        pass
    custom_nodes_root = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
    sources.append(os.path.join(custom_nodes_root, "ComfyUI-Custom-Scripts", "user", "autocomplete.txt"))
    if not sources[0].endswith(os.path.join("prompt_palette", "autocomplete.txt")):
        # ComfyUI without a user directory: keep Prompt Palette's own list next to the node.
        sources.insert(0, _fallback_custom_word_path())
    return list(dict.fromkeys(sources))


def _legacy_fallback_custom_word_path() -> str:
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "user", "autocomplete.txt")


def _fallback_custom_word_path() -> str:
    """Used only when ComfyUI has no user directory.

    Kept outside the node folder so updating or reinstalling the node cannot wipe
    the list. A list saved by an older release next to the node is copied over once.
    """
    path = os.path.join(os.path.expanduser("~"), ".prompt_palette", "autocomplete.txt")
    legacy = _legacy_fallback_custom_word_path()
    try:
        if not os.path.isfile(path) and os.path.isfile(legacy):
            os.makedirs(os.path.dirname(path), exist_ok=True)
            import shutil
            shutil.copy2(legacy, path)
    except OSError:
        logger.debug("Could not migrate the legacy custom-word list", exc_info=True)
    return path


def _custom_word_write_path() -> str:
    """Prompt Palette's own writable list (never ComfyUI-Custom-Scripts' file)."""
    return _custom_word_sources()[0]


def _load_custom_word_text() -> str:
    with _CUSTOM_WORD_LOCK:
        paths: list[str] = []
        sig_entries: list[tuple[str, float, int]] = []
        for path in _custom_word_sources():
            try:
                st = os.stat(path)
                if os.path.isfile(path):
                    paths.append(path)
                    sig_entries.append((path, st.st_mtime, st.st_size))
            except OSError:
                continue
        signature = tuple(sig_entries)
        if _CUSTOM_WORD_TEXT_CACHE["signature"] == signature:
            return str(_CUSTOM_WORD_TEXT_CACHE["text"])
        chunks: list[str] = []
        for path in paths:
            try:
                with open(path, "r", encoding="utf-8", errors="replace", newline="") as handle:
                    content = handle.read()
                chunks.append(content)
            except OSError:
                logger.debug("Could not read custom word source %s", path, exc_info=True)
        text = "\n".join(chunks)
        _CUSTOM_WORD_TEXT_CACHE["signature"] = signature
        _CUSTOM_WORD_TEXT_CACHE["text"] = text
        return text


def _error(message: str, status: int = 400, *, ok: bool | None = None) -> web.Response:
    payload: dict[str, Any] = {"error": message}
    if ok is not None:
        payload["ok"] = ok
    return web.json_response(payload, status=status)


async def _read_json_object(request: web.Request, limit: int | None = MAX_JSON_BYTES) -> dict[str, Any]:
    content_length = request.content_length
    if limit is not None and content_length is not None and content_length > limit:
        raise ValueError("request body is too large")
    raw = bytearray()
    async for chunk in request.content.iter_chunked(64 * 1024):
        raw.extend(chunk)
        if limit is not None and len(raw) > limit:
            raise ValueError("request body is too large")
    try:
        data = json.loads(bytes(raw).decode("utf-8")) if raw else {}
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError("invalid JSON body") from exc
    if not isinstance(data, dict):
        raise ValueError("JSON body must be an object")
    return data


def _bounded_text(value: Any, field: str, limit: int | None = MAX_TEXT_CHARS) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValueError(f"{field} must be a string")
    if limit is not None and len(value) > limit:
        raise ValueError(f"{field} is too long")
    return value


def _bounded_int(value: Any, field: str, *, minimum: int = 0, maximum: int = UINT64_MAX) -> int:
    if value is None or value == "":
        parsed = 0
    elif isinstance(value, bool):
        raise ValueError(f"{field} must be an integer")
    elif isinstance(value, int):
        parsed = value
    elif isinstance(value, float):
        if not value.is_integer():
            raise ValueError(f"{field} must be an integer")
        parsed = int(value)
    elif isinstance(value, str) and re.fullmatch(r"[+-]?\d+", value.strip()):
        parsed = int(value.strip())
    else:
        raise ValueError(f"{field} must be an integer")
    if parsed < minimum or parsed > maximum:
        raise ValueError(f"{field} must be between {minimum} and {maximum}")
    return parsed


def _recipe_content_limit(name: str) -> int:
    return MAX_RECIPE_TEXT_CHARS if name.split("/", 1)[0].casefold() in {"recipe", "recipes"} else MAX_TEXT_CHARS


def _read_text_file(path: str, limit: int = MAX_TEXT_CHARS) -> str:
    with open(path, "r", encoding="utf-8", errors="replace", newline="") as handle:
        content = handle.read(limit + 1)
    if len(content) > limit:
        raise ValueError("wildcard file is too large to edit in the browser")
    return content


async def _get_fresh_index(force_check=False):
    # First access creates/scans the index; do not block ComfyUI's event loop.
    index = peek_index()
    if index is None:
        index = await asyncio.to_thread(get_index)
    if force_check or index.needs_fresh_check():
        await index.ensure_fresh_async(force_check=force_check)
    return index


@routes.get("/prompt_palette/booru_tags")
async def search_booru_tags(request):
    query = str(request.rel_url.query.get("q", ""))[:128].strip()
    category = str(request.rel_url.query.get("category", "")).strip().lower()
    if category and category not in _BOORU_CATEGORY_NAMES:
        return _error("unknown tag category")
    if len(query) < 1:
        return web.json_response({"items": []})
    try:
        items = await asyncio.to_thread(_booru_bundle_search, query, 60, category)
        if category in ("", "artist") and len(items) < 60:
            extra = await asyncio.to_thread(style_indexes.search_artists, query, 60)
            seen = {normalize_lookup(i["value"]).replace("\\", "") for i in items}
            items.extend(i for i in extra if normalize_lookup(i["value"]).replace("\\", "") not in seen)
            items = items[:60]
        for item in items:
            item["meta"] = (
                f'{int(item.get("count", 0)):,} posts'
                if int(item.get("count", 0))
                else "local tag"
            )
        return web.json_response({"items": items})
    except Exception:
        logger.exception("Could not search booru tags")
        return _error("couldn't search booru tags", 500)


@routes.get("/prompt_palette/anima_artists")
async def search_anima_artists(request):
    """The explicit @ scope uses only the supplied local Anima snapshot."""
    query = str(request.rel_url.query.get("q", ""))[:128].strip()
    try:
        items = await asyncio.to_thread(style_indexes.search_artists, query, 60, "builtin:anima")
        for item in items:
            item["meta"] = "Anima snapshot · support unverified"
        return web.json_response({"items": items})
    except (ValueError, OSError) as error:
        return _error(str(error))


@routes.get("/prompt_palette/styles")
async def style_index_route(request):
    try:
        index_id = request.rel_url.query.get("index", "")
        if not index_id:
            return web.json_response({"items": await asyncio.to_thread(style_indexes.list_indexes)})
        data = await asyncio.to_thread(style_indexes.get_index, index_id)
        return web.json_response(data)
    except (ValueError, OSError) as error:
        return _error(str(error))


@routes.post("/prompt_palette/styles")
async def import_style_index_route(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request, style_indexes.MAX_INDEX_BYTES)
        index_id = await asyncio.to_thread(style_indexes.import_index, data.get("index"))
        return web.json_response({"ok": True, "id": index_id})
    except (ValueError, OSError) as error:
        return _error(str(error))


@routes.get("/prompt_palette/style_annotations")
async def style_annotations_route(request):
    try:
        return web.json_response(await asyncio.to_thread(style_indexes.annotations, request.rel_url.query.get("index", "")))
    except (ValueError, OSError) as error:
        return _error(str(error))


@routes.post("/prompt_palette/style_annotations")
async def save_style_annotation_route(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request)
        return web.json_response(await asyncio.to_thread(style_indexes.save_annotation, data))
    except (ValueError, OSError) as error:
        return _error(str(error))


@routes.post("/prompt_palette/completion_previews")
async def completion_previews_route(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request, 128 * 1024)
        return web.json_response({"items": await asyncio.to_thread(style_indexes.completion_previews, data.get("items"))})
    except (ValueError, OSError) as error:
        return _error(str(error))


@routes.post("/prompt_palette/import_image_prompts")
async def import_image_prompt_route(request):
    require_same_origin(request)
    try:
        if request.content_length is not None and request.content_length > MAX_IMPORT_BYTES + 64 * 1024:
            raise ValueError("Image exceeds the 32MB import limit.")
        reader = await request.multipart()
        image = bytearray()
        found = False
        async for part in reader:
            if part.name != "file":
                await part.release()
                continue
            if found:
                raise ValueError("Choose one image to import.")
            found = True
            while True:
                chunk = await part.read_chunk(size=64 * 1024)
                if not chunk:
                    break
                image.extend(chunk)
                if len(image) > MAX_IMPORT_BYTES:
                    raise ValueError("Image exceeds the 32MB import limit.")
        if not image:
            raise ValueError("Choose an image to import.")
        return web.json_response(await asyncio.to_thread(import_image_prompts, bytes(image)))
    except (ValueError, AssertionError) as error:
        return _error(str(error))
    except Exception:
        logger.exception("Could not import image prompt metadata")
        return _error("Could not read image prompt metadata.", 500)


MAX_BOORU_LOOKUP_TAGS = 400
MAX_BOORU_LOOKUP_TAG_CHARS = 160


def _booru_lookup_categories(tags: list[str]) -> dict[str, str]:
    """Exact-match category lookup for already-typed prompt tags.

    Unlike _booru_bundle_search this never does substring matching: a prompt tag is
    only colored when it *is* a database tag (or one of its aliases), so half-typed
    words and ordinary prose stay uncolored. Tags come back keyed by their lookup
    form (underscores, casefolded); unknown tags are simply omitted.
    """
    db_path = _bundled_booru_db_path()
    if not tags or not os.path.isfile(db_path):
        return {}
    import sqlite3
    found: dict[str, str] = {}
    try:
        with sqlite3.connect(db_path) as conn:
            for start in range(0, len(tags), 200):
                chunk = tags[start:start + 200]
                marks = ",".join("?" for _ in chunk)
                # Canonical tags first ...
                for tag_lc, category in conn.execute(
                    f"SELECT tag_lc, category FROM tags WHERE tag_lc IN ({marks})", chunk
                ):
                    found[str(tag_lc)] = _booru_category(str(category or "general"))
                # ... then aliases, resolved to the category of the tag they point at.
                rest = [tag for tag in chunk if tag not in found]
                if not rest:
                    continue
                alias_marks = ",".join("?" for _ in rest)
                for alias_lc, category, _count in conn.execute(
                    "SELECT a.alias_lc, t.category, t.post_count FROM tag_aliases a "
                    f"JOIN tags t ON t.tag = a.tag WHERE a.alias_lc IN ({alias_marks}) "
                    "ORDER BY t.post_count DESC",
                    rest,
                ):
                    found.setdefault(str(alias_lc), _booru_category(str(category or "general")))
    except Exception:
        logger.exception("Could not look up booru tag categories")
        return {}
    return found


@routes.post("/prompt_palette/booru_lookup")
async def lookup_booru_tags(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request)
        raw = data.get("tags")
        if not isinstance(raw, list):
            raise ValueError("tags must be a list")
        seen: dict[str, None] = {}
        for item in raw[:MAX_BOORU_LOOKUP_TAGS]:
            if not isinstance(item, str) or len(item) > MAX_BOORU_LOOKUP_TAG_CHARS:
                continue
            key = normalize_lookup(item)
            if key:
                seen[key] = None
        categories = await asyncio.to_thread(_booru_lookup_categories, list(seen))
    except ValueError as exc:
        return _error(str(exc))
    except Exception:
        logger.exception("Could not look up booru tags")
        return _error("couldn't look up booru tags", 500)
    return web.json_response({"categories": categories})


MAX_BOORU_RELATED_EXISTING = 400
MAX_BOORU_RELATED_LIMIT = 120


def _parse_related_limit(raw: Any, default: int = 64) -> int:
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return default
    return max(1, min(MAX_BOORU_RELATED_LIMIT, value))


@routes.post("/prompt_palette/booru_related")
async def related_booru_tags_post(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request, 128 * 1024)
        tag = str(data.get("tag") or "").strip()[:MAX_BOORU_LOOKUP_TAG_CHARS]
        if not tag:
            return web.json_response({"found": False, "seed": None, "items": [], "groups": [], "folders": []})
        raw_existing = data.get("existing_tags")
        existing: list[str] = []
        if isinstance(raw_existing, list):
            for item in raw_existing[:MAX_BOORU_RELATED_EXISTING]:
                if isinstance(item, str) and len(item) <= MAX_BOORU_LOOKUP_TAG_CHARS:
                    existing.append(item)
        limit = _parse_related_limit(data.get("limit"), 64)
        result = await asyncio.to_thread(get_related_tags, tag, existing, limit)
    except ValueError as exc:
        return _error(str(exc))
    except Exception:
        logger.exception("Could not fetch related booru tags")
        return _error("couldn't fetch related booru tags", 500)
    return web.json_response(result)


@routes.get("/prompt_palette/booru_related")
async def related_booru_tags_get(request):
    try:
        tag = str(request.rel_url.query.get("tag", "")).strip()[:MAX_BOORU_LOOKUP_TAG_CHARS]
        if not tag:
            return web.json_response({"found": False, "seed": None, "items": [], "groups": [], "folders": []})
        raw_existing = str(request.rel_url.query.get("existing", ""))
        existing = [
            part.strip()[:MAX_BOORU_LOOKUP_TAG_CHARS]
            for part in raw_existing.split(",")
            if part.strip()
        ][:MAX_BOORU_RELATED_EXISTING]
        limit = _parse_related_limit(request.rel_url.query.get("limit"), 64)
        result = await asyncio.to_thread(get_related_tags, tag, existing, limit)
    except ValueError as exc:
        return _error(str(exc))
    except Exception:
        logger.exception("Could not fetch related booru tags")
        return _error("couldn't fetch related booru tags", 500)
    return web.json_response(result)


@routes.get("/prompt_palette/booru_tree")
async def booru_category_tree_get(_request):
    try:
        result = await asyncio.to_thread(get_tag_category_tree)
    except Exception:
        logger.exception("Could not fetch booru category tree")
        return _error("couldn't fetch booru category tree", 500)
    return web.json_response(result)


_CUSTOM_WORD_LOCK = threading.Lock()
MAX_CUSTOM_WORD_CHARS = 500
MAX_CUSTOM_WORD_ALIAS_CHARS = 2000
MAX_CUSTOM_WORD_FIELDS = 64
MAX_CUSTOM_WORD_ROWS = 50_000


def _clean_custom_word_field(value: Any, field: str) -> str:
    text = _bounded_text(value, field, MAX_CUSTOM_WORD_CHARS * 4)
    text = re.sub(r"[\x00-\x1f]+", " ", text).strip()
    if len(text) > MAX_CUSTOM_WORD_CHARS:
        raise ValueError(f"{field} is too long")
    return text


_CUSTOM_WORD_CATEGORY_IDS = {"general": "0", "artist": "1", "copyright": "3", "character": "4", "meta": "5"}
_CUSTOM_WORD_CATEGORY_SYNONYMS = {"series": "copyright", "franchise": "copyright", "char": "character", "artists": "artist"}
_CUSTOM_WORD_NUMBER = re.compile(r"[+-]?\d+(?:\.\d+)?")
_CUSTOM_WORD_HEADER_FIRST = {"tag", "word", "value", "name"}
_CUSTOM_WORD_HEADER_SECOND = {"category", "type", "alias", "aliases", "shortcut", "trigger", "count", "priority", "posts"}


def _custom_word_category(raw: str) -> str:
    """Category name for a Danbooru id ("4") or a name/synonym ("character", "series"), else ""."""
    key = str(raw or "").strip().casefold()
    if not key or key == "null":
        return ""
    for name, category_id in _CUSTOM_WORD_CATEGORY_IDS.items():
        if key == category_id:
            return name
    key = _CUSTOM_WORD_CATEGORY_SYNONYMS.get(key, key)
    return key if key in _CUSTOM_WORD_CATEGORY_IDS else ""


def _is_custom_number(value: str) -> bool:
    return bool(value) and _CUSTOM_WORD_NUMBER.fullmatch(value) is not None


def _split_custom_aliases(values: list[str], word: str) -> list[str]:
    seen: set[str] = set()
    aliases: list[str] = []
    for value in values:
        for part in re.split(r"[,\n]", str(value)):
            alias = part.strip()
            key = alias.casefold()
            if not alias or key == word.casefold() or key == "null" or key in seen:
                continue
            seen.add(key)
            aliases.append(alias)
    return aliases


def _describe_custom_row(fields: list[str]) -> dict[str, Any] | None:
    """Work out what an autocomplete.txt row means. Mirror of parseCustomRow() in
    web/editor/custom_words.js, so the file is read the same way on both sides.

    layout "tag":    tag[,category[,count[,aliases...]]]  (a1111 tagcomplete form; aliases may
                     be one quoted comma list or several plain columns; category is an id or name)
    layout "simple": word[,shortcut[,priority]]           (pythongosssss custom-words form)
    """
    f = [str(part).strip() for part in fields]
    n = len(f)
    if not n or not f[0]:
        return None
    word = f[0]

    def tag(category: str, count_text: str, alias_fields: list[str]) -> dict[str, Any]:
        count = int(float(count_text)) if _is_custom_number(count_text) else 0
        return {"layout": "tag", "word": word, "category": category, "count": max(count, 0),
                "aliases": _split_custom_aliases(alias_fields, word)}

    def simple(shortcut: str) -> dict[str, Any]:
        return {"layout": "simple", "word": word, "category": "", "count": 0, "aliases": [shortcut] if shortcut else []}

    if n == 1:
        return simple("")
    if n == 2:
        if not f[1] or _is_custom_number(f[1]):
            return simple("")  # a bare priority
        category = _custom_word_category(f[1])
        return tag(category, "", []) if category else simple(f[1])
    category = _custom_word_category(f[1])
    if n == 3:
        if (category or not f[1]) and (not f[2] or _is_custom_number(f[2])):
            return tag(category, f[2], [])
        return simple(f[1])
    if n == 4 or category or not f[1] or _is_custom_number(f[1]):
        return tag(category, f[2], f[3:])
    return simple(f[1])


def _canonical_custom_row(fields: list[str]) -> list[str] | None:
    """Row as it is written to disk. Tag rows always use the four-column form with a numeric
    category id (readable by other tagcomplete tools); simple rows keep their own layout."""
    described = _describe_custom_row(fields)
    if described is None:
        return None
    if described["layout"] == "tag":
        return [described["word"], _CUSTOM_WORD_CATEGORY_IDS.get(described["category"], ""),
                str(described["count"]), ",".join(described["aliases"])]
    row = [str(part).strip() for part in fields][:3]
    while len(row) > 1 and not row[-1]:
        row.pop()
    return row


def _custom_word_key(fields: list[str]) -> tuple[str, str]:
    """(word, shortcuts) identity of a row, for duplicate detection."""
    described = _describe_custom_row(fields)
    if described is None:
        return "", ""
    return described["word"].casefold(), ",".join(sorted(alias.casefold() for alias in described["aliases"]))


def _is_custom_header(fields: list[str]) -> bool:
    return (len(fields) >= 2 and fields[0].strip().casefold() in _CUSTOM_WORD_HEADER_FIRST
            and fields[1].strip().casefold() in _CUSTOM_WORD_HEADER_SECOND)


def _custom_row_line(fields: list[str]) -> str:
    import csv
    import io

    buffer = io.StringIO()
    csv.writer(buffer, lineterminator="").writerow(fields)
    return buffer.getvalue()


def _normalize_custom_text(text: str) -> str:
    return text.replace("\x00", "").replace("\r\n", "\n").replace("\r", "\n")


def _parse_custom_records(text: str) -> list[tuple[int, int, list[str]]]:
    """Rows of a (newline-normalized) file as (first_line, end_line, fields), so single rows can
    be dropped without touching anything else in the file."""
    import csv
    import io

    reader = csv.reader(io.StringIO(text))
    records: list[tuple[int, int, list[str]]] = []
    previous = 0
    try:
        for fields in reader:
            records.append((previous, reader.line_num, fields))
            previous = reader.line_num
    except csv.Error as exc:
        raise ValueError(f"couldn't read the custom words: {exc}") from exc
    return records


def _read_own_custom_text(path: str) -> str:
    """The whole file, normalized. Never truncates: it is rewritten from this text."""
    if not os.path.isfile(path):
        return ""
    with open(path, "r", encoding="utf-8", errors="replace", newline="") as handle:
        text = handle.read()
    return _normalize_custom_text(text)


def _atomic_write_text(path: str, text: str) -> None:
    directory = os.path.dirname(path)
    os.makedirs(directory, exist_ok=True)
    fd, temp_path = tempfile.mkstemp(prefix=".autocomplete-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        os.replace(temp_path, path)
    except BaseException:
        try:
            os.unlink(temp_path)
        except OSError:
            pass
        raise
    _CUSTOM_WORD_TEXT_CACHE["signature"] = None


def _usable_custom_rows(records: list[tuple[int, int, list[str]]]) -> list[tuple[int, int, list[str]]]:
    rows = []
    for index, (start, end, fields) in enumerate(records):
        stripped = [part.strip() for part in fields]
        if not stripped or not stripped[0]:
            continue
        if not rows and _is_custom_header(stripped) and all(not r[2] for r in records[:index]):
            continue
        rows.append((start, end, stripped))
    return rows


def _build_custom_word_row(word: str, trigger: str, category: str) -> list[str]:
    """Row for the "+ Custom word" form. `trigger` may hold several comma-separated shortcuts.

    Plain words stay in the simple `word[,shortcut]` form; a tag type or several shortcuts use the
    tagcomplete form `word,category_id,0,"shortcut,shortcut"`, so it is colored like a booru tag.
    """
    aliases = _split_custom_aliases([trigger], word)
    category_id = _CUSTOM_WORD_CATEGORY_IDS.get(category.casefold(), "") if category else ""
    if not category_id and not aliases:
        return [word]
    only = aliases[0] if len(aliases) == 1 else ""
    if only and not category_id and not _is_custom_number(only) and not _custom_word_category(only):
        return [word, only]
    return [word, category_id, "0", ",".join(aliases)]


def _append_custom_rows(rows: list[list[str]]) -> int:
    """Append rows that are not already in the file. Returns how many were added."""
    path = _custom_word_write_path()
    with _CUSTOM_WORD_LOCK:
        existing = _read_own_custom_text(path)
        keys = {_custom_word_key(fields) for _, _, fields in _usable_custom_rows(_parse_custom_records(existing))}
        lines: list[str] = []
        for row in rows:
            key = _custom_word_key(row)
            if key in keys:
                continue
            keys.add(key)
            lines.append(_custom_row_line(row) + "\n")
        if not lines:
            return 0
        prefix = existing if not existing or existing.endswith("\n") else existing + "\n"
        _atomic_write_text(path, prefix + "".join(lines))
    return len(lines)


def _add_custom_word(word: str, trigger: str, category: str = "") -> bool:
    """Append a row to autocomplete.txt. Returns False if the word already exists."""
    return _append_custom_rows([_build_custom_word_row(word, trigger, category)]) > 0


def _list_custom_rows() -> list[dict[str, Any]]:
    path = _custom_word_write_path()
    with _CUSTOM_WORD_LOCK:
        text = _read_own_custom_text(path)
    return [{"id": _custom_row_line(fields), "fields": fields}
            for _, _, fields in _usable_custom_rows(_parse_custom_records(text))]


def _remove_custom_rows(ids: set[str]) -> int:
    path = _custom_word_write_path()
    with _CUSTOM_WORD_LOCK:
        text = _read_own_custom_text(path)
        if not text:
            return 0
        parts = text.split("\n")
        if parts and parts[-1] == "":
            parts.pop()
        lines = [part + "\n" for part in parts]
        dropped: set[int] = set()
        removed = 0
        for start, end, fields in _usable_custom_rows(_parse_custom_records(text)):
            if _custom_row_line(fields) in ids:
                dropped.update(range(start, end))
                removed += 1
        if not removed:
            return 0
        _atomic_write_text(path, "".join(line for index, line in enumerate(lines) if index not in dropped))
    return removed


def _import_custom_rows(text: str, mode: str) -> dict[str, int]:
    incoming: list[list[str]] = []
    records = _parse_custom_records(_normalize_custom_text(text))
    # Rows that have content but no word in the first column can't be used.
    skipped = sum(1 for _, _, fields in records if fields and not fields[0].strip() and any(part.strip() for part in fields))
    for _, _, fields in _usable_custom_rows(records):
        cleaned = [re.sub(r"[\x00-\x1f]+", " ", part).strip() for part in fields]
        too_long = any(len(part) > (MAX_CUSTOM_WORD_CHARS if i == 0 else MAX_CUSTOM_WORD_ALIAS_CHARS)
                       for i, part in enumerate(cleaned))
        row = None if too_long or len(cleaned) > MAX_CUSTOM_WORD_FIELDS else _canonical_custom_row(cleaned)
        if row is None:
            skipped += 1
            continue
        incoming.append(row)
    path = _custom_word_write_path()
    with _CUSTOM_WORD_LOCK:
        existing = _read_own_custom_text(path)
        replace = mode == "replace"
        keys = set() if replace else {_custom_word_key(fields)
                                      for _, _, fields in _usable_custom_rows(_parse_custom_records(existing))}
        lines: list[str] = []
        duplicates = 0
        for row in incoming:
            key = _custom_word_key(row)
            if key in keys:
                duplicates += 1
                continue
            keys.add(key)
            lines.append(_custom_row_line(row) + "\n")
        if replace:
            if os.path.isfile(path):
                import shutil
                shutil.copy2(path, path + ".bak")  # one-step undo for a replace
            _atomic_write_text(path, "".join(lines))
        elif lines:
            prefix = existing if not existing or existing.endswith("\n") else existing + "\n"
            _atomic_write_text(path, prefix + "".join(lines))
    return {"added": len(lines), "skipped": skipped, "duplicates": duplicates}


@routes.post("/prompt_palette/custom_words/add")
async def add_custom_word(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request)
        word = _clean_custom_word_field(data.get("word"), "word")
        trigger = _bounded_text(data.get("trigger"), "trigger", MAX_CUSTOM_WORD_ALIAS_CHARS)
        trigger = re.sub(r"[\x00-\x09\x0b-\x1f]+", " ", trigger).strip()
        category = _clean_custom_word_field(data.get("category"), "category").casefold()
        if category and category not in _CUSTOM_WORD_CATEGORY_IDS:
            raise ValueError("unknown tag type")
        if not word:
            raise ValueError("enter the word or phrase to insert")
        created = await asyncio.to_thread(_add_custom_word, word, trigger, category)
    except ValueError as exc:
        return _error(str(exc), ok=False)
    except OSError:
        logger.exception("Could not write custom autocomplete word")
        return _error("couldn't write to the custom words file", 500, ok=False)
    except Exception:
        logger.exception("Could not add custom autocomplete word")
        return _error("couldn't add custom word", 500, ok=False)
    return web.json_response({"ok": True, "created": created})


@routes.get("/prompt_palette/custom_words")
async def get_custom_words(request):
    # The frontend parses pythongosssss' autocomplete.txt grammar so the same
    # priority/alias semantics are available without installing or patching it.
    try:
        return web.json_response({"text": await asyncio.to_thread(_load_custom_word_text)})
    except ValueError as exc:
        return _error(str(exc), 413)
    except Exception:
        logger.exception("Could not load custom autocomplete words")
        return _error("couldn't load custom autocomplete words", 500)


@routes.get("/prompt_palette/custom_words/manage")
async def manage_custom_words(request):
    """Rows of Prompt Palette's own list (the only file it ever writes), for the manager dialog
    and for export. Words that come from another extension's file load but are not listed."""
    try:
        rows = await asyncio.to_thread(_list_custom_rows)
        external = any(os.path.isfile(path) for path in _custom_word_sources()[1:])
    except ValueError as exc:
        return _error(str(exc), 413, ok=False)
    except Exception:
        logger.exception("Could not list custom autocomplete words")
        return _error("couldn't load custom words", 500, ok=False)
    return web.json_response({"ok": True, "rows": rows, "external": external})


@routes.post("/prompt_palette/custom_words/remove")
async def remove_custom_words(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request)
        raw_ids = data.get("ids")
        if not isinstance(raw_ids, list) or len(raw_ids) > MAX_CUSTOM_WORD_ROWS:
            raise ValueError("ids must be a list of rows to remove")
        ids = {_bounded_text(item, "id", MAX_CUSTOM_WORD_ALIAS_CHARS * 2) for item in raw_ids}
        removed = await asyncio.to_thread(_remove_custom_rows, ids)
    except ValueError as exc:
        return _error(str(exc), ok=False)
    except OSError:
        logger.exception("Could not write custom words")
        return _error("couldn't write to the custom words file", 500, ok=False)
    except Exception:
        logger.exception("Could not remove custom words")
        return _error("couldn't remove custom words", 500, ok=False)
    return web.json_response({"ok": True, "removed": removed})


@routes.post("/prompt_palette/custom_words/import")
async def import_custom_words(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request, limit=MAX_RECIPE_JSON_BYTES)
        text = _bounded_text(data.get("text"), "text", limit=None)
        mode = data.get("mode", "merge")
        if mode not in ("merge", "replace"):
            raise ValueError("mode must be merge or replace")
        result = await asyncio.to_thread(_import_custom_rows, text, mode)
    except ValueError as exc:
        return _error(str(exc), ok=False)
    except OSError:
        logger.exception("Could not write custom words")
        return _error("couldn't write to the custom words file", 500, ok=False)
    except Exception:
        logger.exception("Could not import custom words")
        return _error("couldn't import custom words", 500, ok=False)
    return web.json_response({"ok": True, **result})


@routes.get("/prompt_palette/list")
async def list_wildcards(request):
    try:
        index = await _get_fresh_index()
        return web.json_response({"items": index.flat_list()})
    except Exception:
        logger.exception("Could not list wildcards")
        return _error("couldn't load wildcard library", 500)


@routes.get("/prompt_palette/search")
async def search_wildcards(request):
    query = request.rel_url.query.get("q", "")[:512]
    try:
        index = await _get_fresh_index()
        names = index.search(query) if query else index.all_names()
        items = []
        for name in names:
            entry = index.get_entry(name)
            if entry:
                items.append({"path": name, "type": entry["type"], "count": len(entry["lines"])})
        return web.json_response({"items": items})
    except Exception:
        logger.exception("Could not search wildcards")
        return _error("couldn't search wildcard library", 500)


@routes.get("/prompt_palette/preview")
async def preview_wildcard(request):
    name = request.rel_url.query.get("name", "")[:MAX_NAME_CHARS]
    try:
        index = await _get_fresh_index()
        lines = index.preview(name, max_lines=5)
        if lines is None:
            return web.json_response({"found": False, "lines": []})
        return web.json_response({"found": True, "lines": lines})
    except Exception:
        logger.exception("Could not preview wildcard")
        return _error("couldn't preview wildcard", 500)


@routes.get("/prompt_palette/alternatives")
async def get_prompt_alternatives(request):
    name = request.rel_url.query.get("name", "")[:MAX_NAME_CHARS]
    try:
        index = await _get_fresh_index()
        lines = index.get_lines(name)
        if lines is None:
            return web.json_response({"found": False, "lines": [], "total": 0, "truncated": False})
        return web.json_response({"found": True, "lines": lines[:256], "total": len(lines), "truncated": len(lines) > 256})
    except Exception:
        logger.exception("Could not load prompt alternatives")
        return _error("couldn't load alternatives", 500)


@routes.get("/prompt_palette/content")
async def get_content(request):
    name = request.rel_url.query.get("name", "")[:MAX_NAME_CHARS]
    try:
        index = await _get_fresh_index(force_check=request.rel_url.query.get("fresh") == "1")
        entry = index.get_entry(name)
        if not entry:
            return web.json_response({"found": False}, status=404)
        editable = entry["type"] == "txt"
        content = (
            await asyncio.to_thread(_read_text_file, entry["abs_path"], _recipe_content_limit(name))
            if editable
            else "\n".join(entry["lines"])
        )
        return web.json_response(
            {"found": True, "type": entry["type"], "content": content, "editable": editable}
        )
    except ValueError as exc:
        return _error(str(exc), 413)
    except OSError:
        logger.exception("Could not read wildcard content")
        return _error("couldn't read wildcard", 500)
    except Exception:
        logger.exception("Could not load wildcard content")
        return _error("couldn't load wildcard", 500)


@routes.post("/prompt_palette/save")
async def save_wildcard(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request, limit=MAX_RECIPE_JSON_BYTES)
        name = _bounded_text(data.get("name"), "name", MAX_NAME_CHARS)
        content = _bounded_text(data.get("content"), "content", _recipe_content_limit(name))
        index = await asyncio.to_thread(get_index)
        await asyncio.to_thread(index.save_txt, name, content)
        _invalidate_thumbnail_cache()
    except ValueError as exc:
        return _error(str(exc), ok=False)
    except Exception:
        logger.exception("Could not save wildcard")
        return _error("couldn't save wildcard", 500, ok=False)
    return web.json_response({"ok": True})


@routes.post("/prompt_palette/delete")
async def delete_wildcard(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request)
        name = _bounded_text(data.get("name"), "name", MAX_NAME_CHARS)
        index = await _get_fresh_index()
        await asyncio.to_thread(index.delete, name)
        _invalidate_thumbnail_cache()
    except (FileNotFoundError, ValueError) as exc:
        return _error(str(exc), ok=False)
    except Exception:
        logger.exception("Could not delete wildcard")
        return _error("couldn't delete wildcard", 500, ok=False)
    return web.json_response({"ok": True})


@routes.post("/prompt_palette/refresh")
async def refresh_index(request):
    require_same_origin(request)
    try:
        index = await asyncio.to_thread(get_index)
        await asyncio.to_thread(index.rescan, True)
        _invalidate_thumbnail_cache()
        items = index.flat_list()
    except Exception:
        logger.exception("Could not refresh wildcard index")
        return _error("couldn't refresh wildcard index", 500, ok=False)
    return web.json_response({"ok": True, "count": len(items), "items": items})


_ALLOW_REMOTE_SET_PATH_ENV = "PROMPT_PALETTE_ALLOW_REMOTE_SET_PATH"
_FORWARD_HEADERS = ("X-Forwarded-For", "Forwarded", "X-Real-IP")


def _request_is_local(request: web.Request) -> bool:
    """True for direct loopback connections; proxied requests can't be verified."""
    if any(request.headers.get(name) for name in _FORWARD_HEADERS):
        return False
    remote = (request.remote or "").split("%", 1)[0]
    try:
        address = ipaddress.ip_address(remote)
    except ValueError:
        return False
    mapped = getattr(address, "ipv4_mapped", None)
    return bool((mapped or address).is_loopback)


def _remote_set_path_allowed() -> bool:
    return os.environ.get(_ALLOW_REMOTE_SET_PATH_ENV, "").strip().lower() in {"1", "true", "yes", "on"}


@routes.post("/prompt_palette/set_path")
async def set_path(request):
    require_same_origin(request)
    try:
        index = await asyncio.to_thread(get_index)
        data = await _read_json_object(request)
        path = _bounded_text(data.get("path"), "path", MAX_PATH_CHARS)
        # Reset changes the active root and deletes its saved override too.
        # Apply the same host permission to both folder-changing actions.
        if not _request_is_local(request) and not _remote_set_path_allowed():
            return _error(
                "changing or resetting the wildcard folder is only allowed from the machine running ComfyUI. "
                f"Set {_ALLOW_REMOTE_SET_PATH_ENV}=1 to allow it for remote or proxied sessions, "
                "or configure wildcards_config.json / extra_model_paths.yaml instead",
                403,
                ok=False,
            )
        if path.strip():
            await asyncio.to_thread(index.set_root, path)
        else:
            await asyncio.to_thread(index.reset_root)
        _invalidate_thumbnail_cache()
    except ValueError as exc:
        return _error(str(exc), ok=False)
    except Exception:
        logger.exception("Could not update wildcard path")
        return _error("couldn't update wildcard path", 500, ok=False)
    return web.json_response({"ok": True, "root_dir": index.get_root_dir()})


@routes.post("/prompt_palette/resolve")
async def resolve_prompt(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request, limit=MAX_RECIPE_JSON_BYTES)
        text = _bounded_text(data.get("text"), "text", limit=None)
        seed = _bounded_int(data.get("seed", 0), "seed")
        mode = data.get("mode", "entire text as one")
        vars_in = data.get("vars_in", "")
        model_profile = _bounded_text(data.get("model_profile", "auto"), "model_profile", MAX_NAME_CHARS) if data.get("model_profile") else "auto"
        if not isinstance(vars_in, (str, dict, list)) and vars_in is not None:
            raise ValueError("invalid vars_in payload")
        positive_antonyms = data.get("positive_antonyms", False)
        if not isinstance(positive_antonyms, bool):
            raise ValueError("invalid Positive Antonyms flag")
        should_resolve = data.get("resolve", True)
        if not isinstance(should_resolve, bool):
            raise ValueError("invalid resolve flag")
        if not isinstance(mode, str) or mode not in {"entire text as one", "line by line"}:
            raise ValueError("invalid processing mode")
        workspace_runtime_raw = data.get("workspace_runtime")
        workspace_payload = read_runtime(workspace_runtime_raw) if workspace_runtime_raw else None
        if workspace_runtime_raw and workspace_payload is None:
            raise ValueError("Open a Fields workspace first.")
    except ValueError as exc:
        return _error(str(exc))

    index = None
    if should_resolve:
        index = peek_index()
        if index is None:
            try:
                index = await asyncio.to_thread(get_index)
            except Exception:
                logger.exception("Could not load wildcard index for prompt resolution")
                return _error("couldn't load wildcard library", 500)

    def resolve_and_count():
        resolver = None
        workspace_rt = None
        if index is not None:
            index._ensure_fresh()
            view = index.preview_view()
            effective_vars = merge_variables(read_runtime_variables(workspace_runtime_raw), vars_in)
            if workspace_payload is not None and workspace_payload["positive"] == text and workspace_payload.get("fields"):
                workspace_rt = WorkspaceGeneration(view, workspace_payload, preview=True, initial_variables=effective_vars)
                resolved, _ = workspace_rt.resolve(workspace_payload["positive"], seed, mode)
            else:
                resolver = WildcardResolver(view, initial_variables=effective_vars)
                resolved = (
                    "\n".join(resolver.resolve_lines(text, seed=seed))
                    if mode == "line by line"
                    else resolver.resolve(text, seed=seed)
                )
        else:
            resolved = text
        resolved = apply_positive_antonyms(resolved, positive_antonyms)
        response: dict[str, Any] = {"resolved": resolved}
        if workspace_rt is not None:
            response["variables"] = dict(workspace_rt.variables)
            response["branch_selections"] = list(workspace_rt.branch_selections)
        elif resolver is not None:
            response["variables"] = resolver.export_variables()
            response["branch_selections"] = resolver.branch_selections
        clean_for_tokens, lora_records = _extract_prompt_and_spatial_loras(resolved, source="positive")
        token_stats = inspect_token_budget(clean_for_tokens if lora_records else resolved, profile=model_profile)
        if token_stats is not None:
            response["token_stats"] = token_stats
        available_embeddings = _available_embeddings() if "embedding:" in resolved else None
        embeddings = inspect_embeddings(resolved, available_embeddings) if "embedding:" in resolved else []
        missing_loras: list[dict[str, Any]] = []
        if lora_records:
            lora_names = lora_support.catalog()
            for record in lora_records[:64]:
                filename, status = lora_support.resolve_name(record["name"], lora_names)
                record.update(status=status, filename=filename)
                if status != "found":
                    missing_loras.append(record)
        response["embeddings"] = embeddings
        response["missing_loras"] = missing_loras
        response["duplicates"] = find_duplicate_clauses(resolved)
        return response

    try:
        response = await asyncio.to_thread(resolve_and_count)
    except ValueError as exc:
        return _error(str(exc))
    except Exception:
        logger.exception("Prompt resolution failed")
        return _error("prompt resolution failed", 500)
    return web.json_response(response)


def _available_embeddings() -> list[str] | None:
    try:
        import folder_paths
        return list(folder_paths.get_filename_list("embeddings"))
    except Exception:
        return None


def _extract_prompt_and_spatial_loras(text: str, source: str = "positive") -> tuple[str, list[dict[str, Any]]]:
    clean_text, records = lora_support.extract(text, source=source)
    if source == "positive":
        plan = spatial_lora_router.extract_spatial_lora_plan(clean_text)
        if plan is not None:
            clean_text = plan.clean_prompt_json
            for item in plan.items:
                records.append({
                    "name": item.lora_name,
                    "weight": item.strength_model,
                    "model_strength": item.strength_model,
                    "clip_strength": item.strength_clip,
                    "source": f"spatial_box_{item.index + 1}",
                    "spatial": True,
                    "status": "pending",
                })
    return clean_text, records


def _preflight_summary(text: str, negative_text: str = "", target_profile: str = "") -> dict[str, Any]:
    combined = f"{text}\n{negative_text}" if negative_text else text
    available_emb = _available_embeddings() if "embedding:" in combined else None
    embeddings = inspect_embeddings(combined, available_emb) if "embedding:" in combined else []
    clean_pos, pos_loras = _extract_prompt_and_spatial_loras(text, source="positive")
    _, neg_loras = lora_support.extract(negative_text, source="negative") if negative_text else ("", [])
    lora_records = (pos_loras + neg_loras)[:64]
    missing_loras: list[dict[str, Any]] = []
    if lora_records:
        lora_names = lora_support.catalog()
        for record in lora_records:
            filename, status = lora_support.resolve_name(record["name"], lora_names)
            record.update(status=status, filename=filename)
            if status != "found":
                missing_loras.append(record)
    duplicates = find_duplicate_clauses(text)
    mismatches = detect_model_syntax_mismatches(text, target_profile) if target_profile else []
    return {
        "embeddings": embeddings,
        "loras": lora_records,
        "missing_loras": missing_loras,
        "duplicates": duplicates,
        "mismatches": mismatches,
    }


@routes.post("/prompt_palette/diagnostics")
async def prompt_diagnostics_route(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request)
        text = _bounded_text(data.get("text", ""), "text")
        negative_text = _bounded_text(data.get("negative_text", ""), "negative_text") if data.get("negative_text") else ""
        target_profile = _bounded_text(data.get("target_profile", ""), "target_profile", MAX_NAME_CHARS) if data.get("target_profile") else ""
    except (ValueError, TypeError) as exc:
        return _error(str(exc))
    try:
        return web.json_response(await asyncio.to_thread(_preflight_summary, text, negative_text, target_profile))
    except Exception:
        logger.exception("Prompt diagnostics failed")
        return _error("prompt diagnostics failed", 500)


@routes.post("/prompt_palette/inspect")
async def inspect_prompt(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request)
        text = _bounded_text(data.get("text"), "text")
        seed = _bounded_int(data.get("seed", 0), "seed")
        mode = data.get("mode", "entire text as one")
        resolve = data.get("resolve", True)
        target_profile = _bounded_text(data.get("target_profile", ""), "target_profile", MAX_NAME_CHARS) if data.get("target_profile") else ""
        vars_in = data.get("vars_in", "")
        if not isinstance(vars_in, (str, dict, list)) and vars_in is not None:
            raise ValueError("invalid vars_in payload")
        workspace_runtime_raw = data.get("workspace_runtime")
        effective_vars = merge_variables(read_runtime_variables(workspace_runtime_raw), vars_in)
        raw_fields = data.get("fields")
        fields_input: list[dict[str, str]] = []
        if isinstance(raw_fields, list):
            for entry in raw_fields[:32]:
                if isinstance(entry, dict) and isinstance(entry.get("id"), str):
                    fields_input.append({
                        "id": entry["id"][:128],
                        "label": str(entry.get("label") or "Field")[:128],
                        "text": str(entry.get("text") or "")[:100_000],
                    })
        if not isinstance(resolve, bool):
            raise ValueError("invalid resolve flag")
        if mode not in {"entire text as one", "line by line"}:
            raise ValueError("invalid processing mode")
    except (ValueError, TypeError) as exc:
        return _error(str(exc))
    try:
        index = await _get_fresh_index() if resolve else None

        def inspect():
            # Share the resolver, isolated preview cursors and Weight Controller parser.
            # Inspecting never advances a user's sequential wildcard or patches a model.
            from .nodes import PromptPaletteWeightController
            resolver = WildcardResolver(index.preview_view(), initial_variables=effective_vars) if index is not None else None
            resolved = text if not resolve else "\n".join(resolver.resolve_lines(text, seed=seed)) if mode == "line by line" else resolver.resolve(text, seed=seed)
            available = _available_embeddings()
            clean_resolved, lora_records = _extract_prompt_and_spatial_loras(resolved, source="positive")
            token_profile = target_profile or "auto"
            token_stats = inspect_token_budget(clean_resolved if lora_records else resolved, profile=token_profile, include_layout=True)
            result = inspect_resolved_prompt(
                resolved,
                PromptPaletteWeightController._parse_weighted_segments(resolved),
                available,
                target_profile=target_profile,
                token_budget=token_stats,
            )
            missing_loras: list[dict[str, Any]] = []
            if lora_records:
                lora_names = lora_support.catalog()
                for record in lora_records[:64]:
                    filename, status = lora_support.resolve_name(record["name"], lora_names)
                    record.update(status=status, filename=filename)
                    if status != "found":
                        missing_loras.append(record)
            result["loras"] = lora_records[:64]
            result["missing_loras"] = missing_loras
            result["duplicates"] = find_duplicate_clauses(resolved)

            clause_tokens = []
            for c_start, c_end, c_raw in list(iter_top_level_clauses(text))[:48]:
                c_resolved = c_raw
                if resolver is not None and resolve:
                    try:
                        c_resolved = WildcardResolver(index.preview_view(), initial_variables=effective_vars).resolve(c_raw, seed=seed)
                    except Exception:
                        c_resolved = c_raw
                c_clean, _ = lora_support.extract(c_resolved)
                c_stats = inspect_token_budget(c_clean, profile=token_profile) if c_clean.strip() else {"tokens": 0, "estimated": False}
                clause_tokens.append({
                    "start": c_start,
                    "end": c_end,
                    "text": c_raw[:240],
                    "tokens": c_stats["tokens"] if c_stats else None,
                    "estimated": bool(c_stats.get("estimated")) if c_stats else True,
                })
            result["clause_tokens"] = clause_tokens

            if fields_input:
                field_tokens = []
                for f_item in fields_input:
                    f_raw = f_item["text"]
                    f_res = f_raw
                    if resolver is not None and resolve and f_raw.strip():
                        try:
                            f_res = WildcardResolver(index.preview_view(), initial_variables=effective_vars).resolve(f_raw, seed=seed)
                        except Exception:
                            f_res = f_raw
                    f_clean, _ = lora_support.extract(f_res)
                    f_stats = inspect_token_budget(f_clean, profile=token_profile) if f_clean.strip() else {"tokens": 0, "estimated": False}
                    field_tokens.append({
                        "id": f_item["id"],
                        "label": f_item["label"],
                        "tokens": f_stats["tokens"] if f_stats else None,
                        "estimated": bool(f_stats.get("estimated")) if f_stats else True,
                    })
                result["field_tokens"] = field_tokens

            result.update({"resolved": resolved,
                           "token_stats": token_stats,
                           "variables": [{"name": name, "value": str(value)} for name, (kind, value) in (resolver.variables.items() if resolver else []) if kind == "resolved"][:64]})
            return result

        return web.json_response(await asyncio.to_thread(inspect))
    except ValueError as exc:
        return _error(str(exc))
    except Exception:
        logger.exception("Prompt inspection failed")
        return _error("prompt inspection failed", 500)


@routes.post("/prompt_palette/capture_selection")
async def capture_prompt_selection(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request)
        text = _bounded_text(data.get("text"), "text")
        start = _bounded_int(data.get("start"), "start", maximum=MAX_TEXT_CHARS * 2)
        end = _bounded_int(data.get("end"), "end", maximum=MAX_TEXT_CHARS * 2)
        seed = _bounded_int(data.get("seed", 0), "seed")
        mode = data.get("mode", "entire text as one")
        if not isinstance(mode, str) or mode not in {"entire text as one", "line by line"}:
            raise ValueError("invalid processing mode")
        index = await _get_fresh_index()
        result = await asyncio.to_thread(capture_selection, index, text, start, end, seed, mode)
        return web.json_response(result)
    except ValueError as exc:
        return _error(str(exc))
    except Exception:
        logger.exception("Could not capture prompt selection")
        return _error("couldn't capture this selection", 500)


@routes.post("/prompt_palette/resolve_variations")
async def resolve_variations(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request, limit=MAX_RECIPE_JSON_BYTES)
        text = _bounded_text(data.get("text"), "text", limit=None)
        seed = _bounded_int(data.get("seed", 0), "seed")
        count = _bounded_int(data.get("count", 4), "count", minimum=1, maximum=16)
        mode = data.get("mode", "entire text as one")
        if not isinstance(mode, str) or mode not in {"entire text as one", "line by line"}:
            raise ValueError("invalid processing mode")
    except ValueError as exc:
        return _error(str(exc))

    try:
        index = await _get_fresh_index()
    except Exception:
        logger.exception("Could not load wildcard index for variations")
        return _error("couldn't load wildcard library", 500)

    def generate():
        results = []
        preview_index = index.preview_view()
        for offset in range(count):
            current_seed = (seed + offset) & UINT64_MAX
            resolver = WildcardResolver(preview_index)
            resolved = (
                "\n".join(resolver.resolve_lines(text, seed=current_seed))
                if mode == "line by line"
                else resolver.resolve(text, seed=current_seed)
            )
            stats = count_clip_tokens(resolved)
            results.append({
                "seed": current_seed,
                "resolved": resolved,
                "wildcards": sorted(set(resolver.used_names)),
                "token_stats": stats,
            })
        return results

    try:
        results = await asyncio.to_thread(generate)
    except ValueError as exc:
        return _error(str(exc))
    except Exception:
        logger.exception("Variation generation failed")
        return _error("variation generation failed", 500)
    return web.json_response({"variations": results, "count": len(results)})


@routes.post("/prompt_palette/resolve_combinatorial")
async def resolve_combinatorial(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request, limit=MAX_RECIPE_JSON_BYTES)
        text = _bounded_text(data.get("text"), "text", limit=None)
        seed = _bounded_int(data.get("seed", 0), "seed")
        requested_max = _bounded_int(
            data.get("max_prompts", 0),
            "max_prompts",
            maximum=WildcardResolver.MAX_COMBINATORIAL_PROMPTS,
        )
    except ValueError as exc:
        return _error(str(exc))

    max_prompts = requested_max or None
    try:
        index = await _get_fresh_index()
    except Exception:
        logger.exception("Could not load wildcard index for combinatorial resolution")
        return _error("couldn't load wildcard library", 500)

    def generate():
        resolver = WildcardResolver(index.preview_view())
        prompts = resolver.generate_combinatorial(text, seed=seed, max_prompts=max_prompts)
        return prompts, resolver.last_generation_truncated

    try:
        prompts, truncated = await asyncio.to_thread(generate)
    except ValueError as exc:
        return _error(str(exc))
    except Exception:
        logger.exception("Combinatorial resolution failed")
        return _error("combinatorial resolution failed", 500)
    return web.json_response({"resolved": prompts, "count": len(prompts), "truncated": truncated})


@routes.post("/prompt_palette/resolve_workspace")
async def resolve_workspace(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request, limit=MAX_RECIPE_JSON_BYTES)
        payload = read_runtime(data.get("runtime"))
        if payload is None: raise ValueError("Open a Fields workspace first.")
        seed = _bounded_int(data.get("seed", 0), "seed")
        count = _bounded_int(data.get("count", 1), "count", minimum=1, maximum=16)
        mode = data.get("mode", "entire text as one")
        if mode not in {"entire text as one", "line by line"}: raise ValueError("Invalid processing mode.")
        index = await _get_fresh_index()
    except ValueError as exc: return _error(str(exc))
    def preview():
        runtime = WorkspaceGeneration(index.preview_view(), payload, preview=True)
        items = []
        for offset in range(count):
            current = (seed + offset) & UINT64_MAX
            positive, used = runtime.resolve(payload["positive"], current, mode)
            negative, negative_used = runtime.resolve(payload["negative"], (current + 1000) & UINT64_MAX, mode, "negative")
            items.append({"seed": current, "positive": positive, "negative": negative, "fields": dict(runtime.values), "spans": dict(runtime.spans), "wildcards": sorted(set(used + negative_used))})
        return items
    try: return web.json_response(await asyncio.to_thread(preview))
    except ValueError as exc: return _error(str(exc))
    except Exception:
        logger.exception("Workspace preview failed")
        return _error("workspace preview failed", 500)


@routes.post("/prompt_palette/eval_input")
async def eval_upstream_input(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request, limit=MAX_RECIPE_JSON_BYTES)
        prompt_graph = data.get("prompt")
        target_node = data.get("target_node")
        if target_node is None or str(target_node) == "":
            raise ValueError("Missing upstream target node.")
        output_index = _bounded_int(data.get("output_index", 0), "output_index", minimum=0, maximum=128)
        text = await evaluate_upstream_text(prompt_graph, str(target_node), output_index)
        return web.json_response({"text": text})
    except ValueError as exc:
        return _error(str(exc))
    except Exception as exc:
        logger.exception("Upstream input evaluation failed")
        return _error(f"Could not evaluate connected input: {exc}", 500)


@routes.post("/prompt_palette/count_combinatorial")
async def count_combinatorial(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request, limit=MAX_RECIPE_JSON_BYTES)
        text = _bounded_text(data.get("text"), "text", limit=None)
        seed = _bounded_int(data.get("seed", 0), "seed")
        requested_max = _bounded_int(
            data.get("max_prompts", 0),
            "max_prompts",
            maximum=WildcardResolver.MAX_COMBINATORIAL_PROMPTS,
        )
        workspace_runtime_raw = data.get("workspace_runtime")
        workspace_payload = read_runtime(workspace_runtime_raw) if workspace_runtime_raw else None
    except ValueError as exc:
        return _error(str(exc))

    cap = requested_max or WildcardResolver.MAX_COMBINATORIAL_PROMPTS
    try:
        index = await _get_fresh_index()
    except Exception:
        logger.exception("Could not load wildcard index for combinatorial count")
        return _error("couldn't load wildcard library", 500)

    def count():
        view = index.preview_view()
        source = text
        if workspace_payload is not None and workspace_payload["positive"] == text:
            workspace_rt = WorkspaceGeneration(view, workspace_payload, preview=True)
            for field in workspace_rt.fields:
                field["state"] = None
            source = workspace_rt.combinatorial_source(text)
        resolver = WildcardResolver(view)
        return resolver.count_combinatorial(source, seed=seed, limit=min(COUNT_ONLY_LIMIT, cap))

    try:
        result_count, truncated = await asyncio.to_thread(count)
    except ValueError as exc:
        return _error(str(exc))
    except Exception:
        logger.exception("Combinatorial count failed")
        return _error("combinatorial count failed", 500)
    return web.json_response({"count": result_count, "truncated": truncated, "cap": cap})


def _resolve_within_root(root_dir: str, rel_path: str) -> str | None:
    if not isinstance(rel_path, str) or "\x00" in rel_path:
        return None
    raw_path = rel_path.strip()
    if not raw_path or raw_path.startswith(("/", "\\")) or os.path.isabs(raw_path):
        return None
    rel_path = raw_path.replace("\\", "/")
    if not rel_path or any(part in {"", ".", ".."} for part in rel_path.split("/")):
        return None
    root = os.path.realpath(root_dir)
    abs_path = os.path.realpath(os.path.join(root, *rel_path.split("/")))
    try:
        return abs_path if os.path.commonpath([root, abs_path]) == root else None
    except ValueError:
        return None


_THUMBNAIL_MAP_CACHE: dict[str, tuple[tuple[Any, ...], float, dict[str, str | None]]] = {}
_THUMBNAIL_MAP_LOCK = threading.Lock()
_THUMBNAIL_MAP_TTL_SECONDS = 2.0


def _invalidate_thumbnail_cache(root: str | None = None) -> None:
    with _THUMBNAIL_MAP_LOCK:
        if root is None:
            _THUMBNAIL_MAP_CACHE.clear()
        else:
            _THUMBNAIL_MAP_CACHE.pop(os.path.realpath(root), None)


def _thumbnail_root_signature(real_root: str) -> tuple[Any, ...] | None:
    try:
        root_mtime = os.stat(real_root).st_mtime_ns
        subdirs: list[tuple[str, int]] = []
        with os.scandir(real_root) as entries:
            for entry in entries:
                if entry.name in {".git", "__pycache__"}:
                    continue
                if entry.is_dir(follow_symlinks=False):
                    subdirs.append((entry.name, entry.stat(follow_symlinks=False).st_mtime_ns))
        subdirs.sort(key=lambda item: item[0])
        return (root_mtime, tuple(subdirs))
    except OSError:
        return None


def _scan_thumbnail_map(root: str) -> dict[str, str | None]:
    mapping: dict[str, str | None] = {}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(
            (name for name in dirnames if name not in {".git", "__pycache__"}),
            key=str.casefold,
        )
        rel_dir = os.path.relpath(dirpath, root)
        rel_dir = "" if rel_dir == "." else rel_dir.replace(os.sep, "/")
        lower_lookup = {filename.lower(): filename for filename in filenames}
        for filename in filenames:
            if not filename.lower().endswith(".txt"):
                continue
            base = filename[:-4]
            name_key = f"{rel_dir}/{base}" if rel_dir else base
            thumbnail = None
            for extension in THUMB_EXTS:
                match = lower_lookup.get((base + extension).lower())
                if match:
                    thumbnail = f"{rel_dir}/{match}" if rel_dir else match
                    break
            mapping[name_key] = thumbnail
    return mapping


def _thumbnail_map(root: str) -> dict[str, str | None]:
    real_root = os.path.realpath(root)
    signature = _thumbnail_root_signature(real_root)
    now = time.monotonic()
    if signature is not None:
        with _THUMBNAIL_MAP_LOCK:
            cached = _THUMBNAIL_MAP_CACHE.get(real_root)
            if cached and cached[0] == signature and (now - cached[1]) < _THUMBNAIL_MAP_TTL_SECONDS:
                _THUMBNAIL_MAP_CACHE[real_root] = _THUMBNAIL_MAP_CACHE.pop(real_root)
                return dict(cached[2])
    mapping = _scan_thumbnail_map(real_root)
    if signature is not None:
        with _THUMBNAIL_MAP_LOCK:
            if real_root in _THUMBNAIL_MAP_CACHE:
                _THUMBNAIL_MAP_CACHE.pop(real_root)
            elif len(_THUMBNAIL_MAP_CACHE) >= 16:
                _THUMBNAIL_MAP_CACHE.pop(next(iter(_THUMBNAIL_MAP_CACHE)))
            _THUMBNAIL_MAP_CACHE[real_root] = (signature, time.monotonic(), mapping)
    return dict(mapping)


_LIBRARY_TOKEN_RE = re.compile(r"__([+\-*%~@]?)([A-Za-z0-9_\-/*]+)(?:\([^()]*\))?__")


def _library_health_payload(index) -> dict[str, Any]:
    names = index.all_names()
    known = set(names)
    empty_entries: list[dict[str, Any]] = []
    digest_groups: dict[str, list[str]] = {}
    broken_recipes: list[dict[str, Any]] = []

    for name in names:
        entry = index.get_entry(name)
        if not entry:
            continue
        lines = list(entry.get("lines", []))
        if not lines:
            empty_entries.append({"path": name, "type": entry.get("type", "txt")})
        normalized = "\n".join(line.strip() for line in lines if str(line).strip())
        if normalized:
            digest = hashlib.sha256(normalized.encode("utf-8")).hexdigest()
            digest_groups.setdefault(digest, []).append(name)

        root_name = name.split("/", 1)[0].lower()
        if root_name in {"recipe", "recipes"}:
            refs = []
            for match in _LIBRARY_TOKEN_RE.finditer("\n".join(lines)):
                ref = match.group(2)
                if "*" in ref:
                    continue
                if ref not in known:
                    refs.append(ref)
            if refs:
                broken_recipes.append({"path": name, "missing": sorted(set(refs))})

    duplicate_groups = [
        {"paths": sorted(paths), "count": len(paths)}
        for paths in digest_groups.values()
        if len(paths) > 1
    ]
    duplicate_groups.sort(key=lambda item: (-item["count"], item["paths"][0].casefold()))

    root = os.path.realpath(index.get_root_dir())
    orphan_thumbnails: list[dict[str, str]] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [name for name in dirnames if name not in {".git", "__pycache__"}]
        lower_names = {filename.lower() for filename in filenames}
        for filename in filenames:
            if not filename.lower().endswith(THUMB_EXTS):
                continue
            stem = os.path.splitext(filename)[0]
            if f"{stem}.txt".lower() in lower_names:
                continue
            abs_path = os.path.realpath(os.path.join(dirpath, filename))
            if not _resolve_within_root(root, os.path.relpath(abs_path, root).replace(os.sep, "/")):
                continue
            rel = os.path.relpath(abs_path, root).replace(os.sep, "/")
            orphan_thumbnails.append({"file": rel})

    return {
        "root_dir": root,
        "entry_count": len(names),
        "emptyEntries": sorted(empty_entries, key=lambda item: item["path"].casefold()),
        "duplicateGroups": duplicate_groups,
        "brokenRecipes": sorted(broken_recipes, key=lambda item: item["path"].casefold()),
        "orphanThumbnails": sorted(orphan_thumbnails, key=lambda item: item["file"].casefold()),
    }


@routes.get("/prompt_palette/library_health")
async def library_health(request):
    try:
        index = await _get_fresh_index()
        payload = await asyncio.to_thread(_library_health_payload, index)
        return web.json_response(payload)
    except Exception:
        logger.exception("Could not audit Prompt Palette library")
        return _error("couldn't audit Prompt Library", 500)


@routes.post("/prompt_palette/library_action")
async def library_action(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request)
        action = _bounded_text(data.get("action"), "action", 64).strip().lower()
        source = _bounded_text(data.get("source"), "source", MAX_NAME_CHARS).strip()
        target = _bounded_text(data.get("target"), "target", MAX_NAME_CHARS).strip()
        index = await _get_fresh_index()

        if action == "rename":
            if not source or not target:
                raise ValueError("source and target are required")
            await asyncio.to_thread(index.rename_txt, source, target)
            try:
                from .feature_store import user_store
                store = user_store(request)
                library_id = hashlib.sha256(index.get_root_dir().encode()).hexdigest()
                await asyncio.to_thread(store.relink_entry_metadata, source, target, library_id)
            except Exception:
                logger.warning('Prompt Palette renamed the entry but retained metadata that could not be relinked', exc_info=True)
        elif action == "copy":
            if not source or not target:
                raise ValueError("source and target are required")
            await asyncio.to_thread(index.copy_txt, source, target)
        elif action == "delete":
            if not source:
                raise ValueError("source is required")
            entry = index.get_entry(source)
            base_path = os.path.splitext(entry.get("abs_path", ""))[0] if entry else ""
            await asyncio.to_thread(index.delete, source)
            if base_path:
                for extension in THUMB_EXTS:
                    thumb = base_path + extension
                    if os.path.isfile(thumb):
                        try:
                            await asyncio.to_thread(os.remove, thumb)
                        except FileNotFoundError:
                            pass
        elif action == "remove_orphan_thumbnail":
            if not source:
                raise ValueError("source is required")
            abs_path = _resolve_within_root(index.get_root_dir(), source)
            if not abs_path or not abs_path.lower().endswith(THUMB_EXTS) or not os.path.isfile(abs_path):
                raise ValueError("thumbnail was not found")
            base = os.path.splitext(abs_path)[0]
            if os.path.isfile(base + ".txt"):
                raise ValueError("thumbnail belongs to an existing wildcard")
            await asyncio.to_thread(os.remove, abs_path)
        else:
            raise ValueError("unsupported library action")

        await asyncio.to_thread(index.rescan, True)
        _invalidate_thumbnail_cache()
        return web.json_response({"ok": True, "action": action})
    except (FileNotFoundError, ValueError) as exc:
        return _error(str(exc), ok=False)
    except OSError:
        logger.exception("Prompt Library action failed")
        return _error("library action failed", 500, ok=False)
    except Exception:
        logger.exception("Prompt Library action failed")
        return _error("library action failed", 500, ok=False)


@routes.post("/prompt_palette/library_batch")
async def library_batch(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request)
        action = _bounded_text(data.get("action"), "action", 64).strip().lower()
        raw_sources = data.get("sources", [])
        if not isinstance(raw_sources, list) or not raw_sources or len(raw_sources) > 250:
            raise ValueError("sources must contain between 1 and 250 library entries")
        sources = []
        for value in raw_sources:
            source = _bounded_text(value, "source", MAX_NAME_CHARS).strip()
            if not source or source in sources:
                continue
            sources.append(source)
        if not sources:
            raise ValueError("no library entries were selected")
        destination = _bounded_text(data.get("destination"), "destination", MAX_NAME_CHARS).strip().strip("/\\")
        index = await _get_fresh_index()
        known = set(index.all_names())
        targets: list[tuple[str, str]] = []
        if action == "add_prefix" and any(char in destination for char in "\\/:*?\"<>|"):
            raise ValueError("prefix contains characters that are not valid in Windows filenames")

        for raw_source in sources:
            source = index.normalize_name(raw_source)
            entry = index.get_entry(source)
            if not entry:
                raise ValueError(f"{source} was not found")
            if entry.get("type") != "txt":
                raise ValueError(f"{source} is not a TXT-backed entry")
            parent, _, basename = source.rpartition("/")
            if action in {"move_to_folder", "copy_to_folder"}:
                if not destination:
                    raise ValueError("destination folder is required")
                target = index.normalize_name(f"{destination}/{basename}")
            elif action == "add_prefix":
                if not destination:
                    raise ValueError("prefix is required")
                target = index.normalize_name(f"{parent + '/' if parent else ''}{destination}{basename}")
            else:
                raise ValueError("unsupported batch library action")
            targets.append((source, target))

        target_names = [target for _, target in targets]
        if len(set(target_names)) != len(target_names):
            raise ValueError("the batch would create duplicate target names")
        for source, target in targets:
            if target in known:
                raise ValueError(f"{target} already exists")
            if source == target:
                raise ValueError(f"{source} is already at the requested destination")
            index.assert_txt_target_available(target)

        completed = []
        try:
            for source, target in targets:
                if action == "copy_to_folder":
                    await asyncio.to_thread(index.copy_txt, source, target)
                else:
                    await asyncio.to_thread(index.rename_txt, source, target)
                completed.append({"source": source, "target": target})
            if action != "copy_to_folder":
                try:
                    from .feature_store import user_store
                    store = user_store(request)
                    library_id = hashlib.sha256(index.get_root_dir().encode()).hexdigest()
                    for item in completed:
                        await asyncio.to_thread(store.relink_entry_metadata, item["source"], item["target"], library_id)
                except Exception:
                    logger.warning('Prompt Palette moved entries but retained metadata that could not be relinked', exc_info=True)
        except Exception:
            # Batch operations are all-or-nothing where the filesystem permits it.
            # Roll back earlier successful items before surfacing the original error.
            for item in reversed(completed):
                source = item["source"]
                target = item["target"]
                try:
                    if action == "copy_to_folder":
                        target_entry = index.get_entry(target)
                        base_path = os.path.splitext(target_entry.get("abs_path", ""))[0] if target_entry else ""
                        await asyncio.to_thread(index.delete, target)
                        if base_path:
                            for extension in THUMB_EXTS:
                                thumb = base_path + extension
                                if os.path.isfile(thumb):
                                    await asyncio.to_thread(os.remove, thumb)
                    else:
                        await asyncio.to_thread(index.rename_txt, target, source)
                except Exception:
                    logger.exception("Prompt Palette could not fully roll back a batch library action")
            _invalidate_thumbnail_cache()
            raise
        _invalidate_thumbnail_cache()
        return web.json_response({"ok": True, "action": action, "items": completed})
    except (FileNotFoundError, ValueError) as exc:
        return _error(str(exc), ok=False)
    except OSError:
        logger.exception("Prompt Library batch action failed")
        return _error("library batch action failed", 500, ok=False)
    except Exception:
        logger.exception("Prompt Library batch action failed")
        return _error("library batch action failed", 500, ok=False)


@routes.get("/prompt_palette/categories")
async def get_thumbnail_map(request):
    try:
        index = await asyncio.to_thread(get_index)
        root = os.path.realpath(index.get_root_dir())
        return web.json_response(await asyncio.to_thread(_thumbnail_map, root))
    except Exception:
        logger.exception("Could not load thumbnail map")
        return _error("couldn't load thumbnail map", 500)


@routes.get("/prompt_palette/thumb")
async def get_thumbnail(request):
    rel_file = request.rel_url.query.get("file", "")[:MAX_NAME_CHARS]
    if not rel_file.lower().endswith(THUMB_EXTS):
        raise web.HTTPNotFound()
    index = await asyncio.to_thread(get_index)
    abs_path = _resolve_within_root(index.get_root_dir(), rel_file)
    if not abs_path or not os.path.isfile(abs_path):
        raise web.HTTPNotFound()
    return web.FileResponse(abs_path)


def _image_extension(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if data.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    return None


def _atomic_write_bytes(path: str, data: bytes) -> None:
    directory = os.path.dirname(path) or "."
    os.makedirs(directory, exist_ok=True)
    fd, temp_path = tempfile.mkstemp(prefix=f".{os.path.basename(path)}.", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_path, path)
    except Exception:
        try:
            os.unlink(temp_path)
        except OSError:
            pass
        raise


async def _read_thumbnail_multipart(request: web.Request, *, allow_webp=False) -> tuple[str, bytes, str]:
    if request.content_length is not None and request.content_length > MAX_THUMB_BYTES + 64 * 1024:
        raise ValueError("file too large (max 8MB)")
    reader = await request.multipart()
    name = ""
    filename = ""
    image = bytearray()
    async for part in reader:
        if part.name == "name":
            raw_name = await part.read(decode=False)
            if len(raw_name) > MAX_NAME_CHARS * 4:
                raise ValueError("name is too long")
            try:
                name = raw_name.decode("utf-8").strip()
            except UnicodeDecodeError as exc:
                raise ValueError("name must be valid UTF-8") from exc
            if len(name) > MAX_NAME_CHARS:
                raise ValueError("name is too long")
        elif part.name == "file":
            filename = part.filename or ""
            while True:
                chunk = await part.read_chunk(size=64 * 1024)
                if not chunk:
                    break
                image.extend(chunk)
                if len(image) > MAX_THUMB_BYTES:
                    raise ValueError("file too large (max 8MB)")
    if not name or not image:
        raise ValueError("missing name or file")
    extension = _image_extension(bytes(image))
    if allow_webp and image[:4] == b"RIFF" and image[8:12] == b"WEBP":
        extension = ".webp"
    if extension is None:
        raise ValueError("Use a valid PNG, JPEG or WebP image" if allow_webp else "only valid PNG or JPEG images are supported")
    supplied_extension = os.path.splitext(filename.lower())[1]
    if supplied_extension and supplied_extension not in (THUMB_EXTS + ((".webp",) if allow_webp else ())):
        raise ValueError("Use .jpg, .jpeg, .png or .webp" if allow_webp else "only .jpg/.jpeg/.png supported")
    return name, bytes(image), extension


@routes.post("/prompt_palette/set_thumbnail")
async def set_thumbnail(request):
    require_same_origin(request)
    try:
        name, image, extension = await _read_thumbnail_multipart(request)
        index = await _get_fresh_index()
        entry = await asyncio.to_thread(index.get_entry, name)
        if not entry or entry["type"] != "txt":
            raise ValueError("thumbnail target must be an existing .txt wildcard")
        target_base = os.path.splitext(entry["abs_path"])[0]

        def write_thumbnail():
            target = target_base + extension
            _atomic_write_bytes(target, image)
            for other_extension in THUMB_EXTS:
                stale = target_base + other_extension
                if stale != target and os.path.isfile(stale):
                    os.remove(stale)

        await asyncio.to_thread(write_thumbnail)
        _invalidate_thumbnail_cache()
    except ValueError as exc:
        return _error(str(exc), ok=False)
    except web.HTTPException as exc:
        return _error(exc.reason or "invalid thumbnail request", 400, ok=False)
    except OSError:
        logger.exception("Could not save thumbnail")
        return _error("couldn't save thumbnail", 500, ok=False)
    except Exception:
        logger.exception("Could not process thumbnail")
        return _error("couldn't process thumbnail", 500, ok=False)
    return web.json_response({"ok": True})


@routes.post("/prompt_palette/remove_thumbnail")
async def remove_thumbnail(request):
    require_same_origin(request)
    try:
        data = await _read_json_object(request)
        name = _bounded_text(data.get("name"), "name", MAX_NAME_CHARS).strip()
        if not name:
            raise ValueError("missing name")
        index = await _get_fresh_index()
        entry = await asyncio.to_thread(index.get_entry, name)
        if not entry or entry["type"] != "txt":
            raise ValueError("thumbnail target must be an existing .txt wildcard")
        target_base = os.path.splitext(entry["abs_path"])[0]

        def remove_files():
            removed = False
            for extension in THUMB_EXTS:
                path = target_base + extension
                if os.path.isfile(path):
                    os.remove(path)
                    removed = True
            return removed

        removed = await asyncio.to_thread(remove_files)
        _invalidate_thumbnail_cache()
    except ValueError as exc:
        return _error(str(exc), ok=False)
    except OSError:
        logger.exception("Could not remove thumbnail")
        return _error("couldn't remove thumbnail", 500, ok=False)
    except Exception:
        logger.exception("Could not process thumbnail removal")
        return _error("couldn't process thumbnail removal", 500, ok=False)
    return web.json_response({"ok": True, "removed": removed})

# Optional metadata features register handlers only. Stores remain lazy and no
# new feature data is written until explicitly used by an authenticated user.
from .feature_routes import register_feature_routes
from .generation_history_routes import register_generation_history_routes
register_feature_routes(routes)
register_generation_history_routes(routes)
from . import relationship_routes  # registers against the same host route table
