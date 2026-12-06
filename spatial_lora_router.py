"""Spatial LoRA Router for Prompt Palette (ComfyUI V3 / comfy_api.latest).

Routes per-bounding-box LoRAs from MOSS-Image spatial layout JSON onto:
1. Normalized, Gaussian-feathered, overlap-normalized 2D spatial latent masks.
2. Attention-level low-rank LoRA patching (`set_model_attn2_patch`, `set_model_attn1_patch`,
   and DiT `set_model_double_block_patch` when supported by the ModelPatcher) so multiple
   character/object LoRAs render in one KSampler pass without cross-attention bleeding.
3. Matching spatially masked CLIP conditionings (`mask` / `mask_strength` / `set_area_to_bounds`,
   identical to ComfyUI's ConditioningSetMask).

When no boxes declare a `lora` assignment, all cloning and patching are bypassed with zero overhead.
"""

from __future__ import annotations

import copy
import importlib
import inspect
import json
import logging
import math
import os
import re
import sys
from dataclasses import dataclass
from threading import Lock
from typing import Any, Callable

import comfy.sd
import comfy.utils
import folder_paths

from . import lora_support
from .json_literals import json_object_spans

try:
    import comfy.lora as comfy_lora
except ImportError:  # pragma: no cover - outside full ComfyUI runtime
    comfy_lora = None

try:
    import torch
    import torch.nn.functional as F
except ImportError:  # pragma: no cover - outside ComfyUI runtime
    torch = None
    F = None

logger = logging.getLogger(__name__)

_NUMBER_RE = r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)"
_AT_LORA_RE = re.compile(
    r"(?:^|(?<=[\s,;(]))@lora:([^\s:,;<>|]+)(?::(" + _NUMBER_RE + r")(?::(" + _NUMBER_RE + r"))?)?",
    re.IGNORECASE,
)

DEFAULT_MASK_SIZE = 64
DEFAULT_FEATHER = 0.15
DEFAULT_ISOLATION_MODE = "hooks"
ISOLATION_MODES = ("hooks", "multipass")
DEFAULT_MULTIPASS_DENOISE = 0.55
MAX_TENSOR_CACHE_ENTRIES = 16
MAX_FACTOR_CACHE_ENTRIES = 32

_CACHE_LOCK = Lock()
_TENSOR_CACHE: dict[tuple[str, int, int], tuple[dict[str, Any], Any]] = {}
_FACTOR_CACHE: dict[tuple[str, int, int, str], dict[str, tuple[Any, Any, float]]] = {}


@dataclass(frozen=True)
class SpatialLoraItem:
    index: int
    bbox_abs: tuple[int, int, int, int]
    bbox_norm: tuple[float, float, float, float]  # (x0, y0, x1, y1)
    role: str
    description: str
    text: str
    lora_name: str
    strength_model: float
    strength_clip: float
    feather: float
    start_percent: float = 0.0
    end_percent: float = 1.0
    denoise: float | None = None
    negative: str = ""


@dataclass(frozen=True)
class SpatialLoraPlan:
    canvas_width: int
    canvas_height: int
    summary_caption: str
    clean_prompt_json: str
    items: tuple[SpatialLoraItem, ...]
    isolation_mode: str = DEFAULT_ISOLATION_MODE
    mask_bounds: bool = False
    bg_isolation: bool = True
    strict_separation: bool = True
    all_box_descriptions: tuple[str, ...] = ()


def clear_spatial_lora_cache() -> None:
    """Clear persistent cached LoRA tensors and extracted attention factor maps."""
    with _CACHE_LOCK:
        _TENSOR_CACHE.clear()
        _FACTOR_CACHE.clear()


def _clamp(value: float, lo: float, hi: float) -> float:
    if not math.isfinite(value):
        return lo
    return max(lo, min(hi, value))


def strip_at_lora_tokens(text: str) -> tuple[str, dict[str, Any] | None]:
    """Strip `@lora:<name>[:<weight>[:<clip>]]` tokens cleanly while preserving trigger words."""
    extracted: dict[str, Any] | None = None

    def _capture(match: re.Match[str]) -> str:
        nonlocal extracted
        name = (match.group(1) or "").strip()
        if not name:
            return match.group(0)
        try:
            sm = float(match.group(2)) if match.group(2) is not None else 1.0
            sc = float(match.group(3)) if match.group(3) is not None else sm
        except ValueError:
            return match.group(0)
        if not (math.isfinite(sm) and math.isfinite(sc)):
            return match.group(0)
        extracted = {
            "name": name,
            "strength_model": round(_clamp(sm, 0.0, 1.5), 3),
            "strength_clip": round(_clamp(sc, 0.0, 1.5), 3),
            "feather": DEFAULT_FEATHER,
        }
        return ""

    stripped = _AT_LORA_RE.sub(_capture, text or "")
    cleaned = re.sub(r"\s*,\s*,+\s*", ", ", stripped)
    cleaned = re.sub(r"^\s*,\s*|\s*,\s*$", "", cleaned)
    cleaned = re.sub(r"\s{2,}", " ", cleaned).strip()
    return cleaned, extracted


def _normalize_lora_dict(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    name = str(raw.get("name") or "").strip()
    if not name:
        return None
    try:
        sm = float(raw.get("strength_model", raw.get("strength", raw.get("weight", 1.0))))
    except (TypeError, ValueError):
        sm = 1.0
    try:
        sc = float(raw.get("strength_clip", sm))
    except (TypeError, ValueError):
        sc = sm
    try:
        feather = float(raw.get("feather", DEFAULT_FEATHER))
    except (TypeError, ValueError):
        feather = DEFAULT_FEATHER
    try:
        start_percent = float(raw.get("start_percent", 0.0))
    except (TypeError, ValueError):
        start_percent = 0.0
    start_percent = round(_clamp(start_percent, 0.0, 0.95), 4)
    try:
        end_percent = float(raw.get("end_percent", 1.0))
    except (TypeError, ValueError):
        end_percent = 1.0
    end_percent = round(_clamp(end_percent, 0.05, 1.0), 4)
    if end_percent <= start_percent:
        end_percent = min(1.0, round(start_percent + 0.05, 4))

    raw_denoise = raw.get("denoise")
    denoise: float | None = None
    if raw_denoise is not None and raw_denoise != "":
        try:
            d_val = float(raw_denoise)
            if math.isfinite(d_val):
                denoise = round(_clamp(d_val, 0.05, 1.0), 4)
        except (TypeError, ValueError):
            denoise = None

    negative = str(raw.get("negative") or "").strip()[:500]
    return {
        "name": name,
        "strength_model": round(_clamp(sm, 0.0, 1.5), 4),
        "strength_clip": round(_clamp(sc, 0.0, 1.5), 4),
        "feather": round(_clamp(feather, 0.01, 0.5), 4),
        "start_percent": start_percent,
        "end_percent": end_percent,
        "denoise": denoise,
        "negative": negative,
    }


def _normalize_spatial_lora_config(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {
            "mode": DEFAULT_ISOLATION_MODE,
            "mask_bounds": False,
            "bg_isolation": True,
            "strict_separation": True,
        }
    mode = str(raw.get("mode") or DEFAULT_ISOLATION_MODE).strip().lower()
    if mode not in ISOLATION_MODES:
        mode = DEFAULT_ISOLATION_MODE
    return {
        "mode": mode,
        "mask_bounds": bool(raw.get("mask_bounds", False)),
        "bg_isolation": bool(raw.get("bg_isolation", True)),
        "strict_separation": bool(raw.get("strict_separation", True)),
    }


def bbox_abs_centralized_to_norm(
    bbox: list[Any] | tuple[Any, ...],
    canvas_width: int,
    canvas_height: int,
) -> tuple[float, float, float, float]:
    """Convert MOSS `abs_centralized` `[y_min, x_min, y_max, x_max]` to normalized `(x0, y0, x1, y1)`."""
    w = max(64, int(canvas_width))
    h = max(64, int(canvas_height))
    y1, x1, y2, x2 = (float(bbox[0]), float(bbox[1]), float(bbox[2]), float(bbox[3]))
    if y1 > y2:
        y1, y2 = y2, y1
    if x1 > x2:
        x1, x2 = x2, x1
    x0 = _clamp((x1 + w / 2.0) / w, 0.0, 1.0)
    x_hi = _clamp((x2 + w / 2.0) / w, x0, 1.0)
    y0 = _clamp((y1 + h / 2.0) / h, 0.0, 1.0)
    y_hi = _clamp((y2 + h / 2.0) / h, y0, 1.0)
    return (x0, y0, x_hi, y_hi)


def _infer_canvas_dimensions(
    items: list[dict[str, Any]],
    canvas_width: int | None = None,
    canvas_height: int | None = None,
    prompt_graph: dict[str, Any] | None = None,
) -> tuple[int, int]:
    """Resolve target canvas `(W, H)` from explicit hints, ComfyUI graph latent nodes, or bbox bounds."""
    w = int(canvas_width) if canvas_width and canvas_width >= 64 else 0
    h = int(canvas_height) if canvas_height and canvas_height >= 64 else 0

    if (w == 0 or h == 0) and isinstance(prompt_graph, dict):
        # Prefer PromptPaletteResolutionSelector (ResPal) or Empty*LatentImage in execution graph.
        for preferred in ("PromptPaletteResolutionSelector", "LatentImage"):
            for node_data in prompt_graph.values():
                if not isinstance(node_data, dict):
                    continue
                ctype = str(node_data.get("class_type") or "")
                if preferred == "PromptPaletteResolutionSelector" and ctype != preferred:
                    continue
                if preferred == "LatentImage" and "LatentImage" not in ctype:
                    continue
                inputs = node_data.get("inputs") or {}
                nw = inputs.get("width")
                nh = inputs.get("height")
                if isinstance(nw, (int, float)) and isinstance(nh, (int, float)) and nw >= 64 and nh >= 64:
                    w = int(nw)
                    h = int(nh)
                    break
            if w and h:
                break

    if w == 0:
        w = 1024
    if h == 0:
        h = 1024

    max_abs_x = 0.0
    max_abs_y = 0.0
    for item in items:
        bbox = item.get("bbox")
        if isinstance(bbox, (list, tuple)) and len(bbox) >= 4:
            try:
                y1, x1, y2, x2 = (float(bbox[0]), float(bbox[1]), float(bbox[2]), float(bbox[3]))
                max_abs_x = max(max_abs_x, abs(x1), abs(x2))
                max_abs_y = max(max_abs_y, abs(y1), abs(y2))
            except (TypeError, ValueError):
                continue

    if max_abs_x > w / 2.0:
        w = int(math.ceil((max_abs_x * 2.0) / 64.0) * 64)
    if max_abs_y > h / 2.0:
        h = int(math.ceil((max_abs_y * 2.0) / 64.0) * 64)
    return w, h


def extract_spatial_lora_plan(
    prompt_text: str,
    *,
    canvas_width: int | None = None,
    canvas_height: int | None = None,
    prompt_graph: dict[str, Any] | None = None,
) -> SpatialLoraPlan | None:
    """Parse MOSS spatial JSON and extract per-box LoRA assignments.

    Supports pure MOSS JSON as well as prompts that also carry surrounding text or a
    `# --- LoRAs ---` dock. Returns `None` with near-zero cost whenever no boxes declare a LoRA.
    """
    raw_text = str(prompt_text or "")
    text = raw_text.strip()
    if not text or "{" not in text:
        return None
    if '"lora"' not in text and "@lora:" not in text.lower():
        return None

    payload = None
    span_start = 0
    span_end = len(raw_text)
    for start, end in json_object_spans(raw_text):
        try:
            candidate = json.loads(raw_text[start:end])
        except Exception:
            continue
        if isinstance(candidate, dict) and isinstance(candidate.get("items"), list):
            payload = candidate
            span_start = start
            span_end = end
            break

    if payload is None:
        return None

    raw_items = [it for it in payload["items"] if isinstance(it, dict)]
    if not raw_items:
        return None

    w, h = _infer_canvas_dimensions(
        raw_items,
        canvas_width=canvas_width,
        canvas_height=canvas_height,
        prompt_graph=prompt_graph,
    )

    clean_payload = copy.deepcopy(payload)
    spatial_cfg = _normalize_spatial_lora_config(clean_payload.pop("spatial_lora", None))
    clean_items = clean_payload.get("items") or []
    routed: list[SpatialLoraItem] = []
    all_descs: list[str] = []

    for idx, item in enumerate(clean_items):
        if not isinstance(item, dict):
            continue
        desc_key = "description" if "description" in item else ("caption" if "caption" in item else "description")
        raw_desc = str(item.get(desc_key) or "")
        cleaned_desc, inline_lora = strip_at_lora_tokens(raw_desc)
        if desc_key in item or cleaned_desc:
            item[desc_key] = cleaned_desc
        if cleaned_desc:
            all_descs.append(cleaned_desc)

        structured_lora = _normalize_lora_dict(item.pop("lora", None))
        active_lora = structured_lora or inline_lora
        if not active_lora:
            continue
        if active_lora["strength_model"] == 0.0 and active_lora["strength_clip"] == 0.0:
            continue

        bbox = item.get("bbox")
        if not isinstance(bbox, (list, tuple)) or len(bbox) < 4:
            continue
        try:
            bbox_abs = (int(round(float(bbox[0]))), int(round(float(bbox[1]))),
                        int(round(float(bbox[2]))), int(round(float(bbox[3]))))
        except (TypeError, ValueError):
            continue

        bbox_norm = bbox_abs_centralized_to_norm(bbox_abs, w, h)
        role = str(item.get("role") or item.get("label") or "object").strip().lower()
        rendered_text = str(item.get("text") or "").strip() if role == "text" else ""

        routed.append(
            SpatialLoraItem(
                index=idx,
                bbox_abs=bbox_abs,
                bbox_norm=bbox_norm,
                role=role,
                description=cleaned_desc,
                text=rendered_text,
                lora_name=active_lora["name"],
                strength_model=active_lora["strength_model"],
                strength_clip=active_lora["strength_clip"],
                feather=active_lora["feather"],
                start_percent=active_lora["start_percent"],
                end_percent=active_lora["end_percent"],
                denoise=active_lora["denoise"],
                negative=active_lora["negative"],
            )
        )

    if not routed:
        return None

    summary = clean_payload.get("summary")
    summary_caption = str(summary.get("caption") or "").strip() if isinstance(summary, dict) else ""
    clean_json_obj = json.dumps(clean_payload, ensure_ascii=False, indent=2)
    prefix = raw_text[:span_start]
    suffix = raw_text[span_end:]
    clean_prompt = (prefix + clean_json_obj + suffix).strip() if (prefix.strip() or suffix.strip()) else clean_json_obj

    return SpatialLoraPlan(
        canvas_width=w,
        canvas_height=h,
        summary_caption=summary_caption,
        clean_prompt_json=clean_prompt,
        items=tuple(routed),
        isolation_mode=spatial_cfg["mode"],
        mask_bounds=spatial_cfg["mask_bounds"],
        bg_isolation=spatial_cfg["bg_isolation"],
        strict_separation=spatial_cfg["strict_separation"],
        all_box_descriptions=tuple(all_descs),
    )


def serialize_spatial_plan(
    plan: SpatialLoraPlan,
    *,
    already_loaded_loras: set[str] | list[str] | tuple[str, ...] | None = None,
) -> dict[str, Any]:
    """Serialize a `SpatialLoraPlan` into JSON-safe metadata for downstream Multi-Pass refinement."""
    return {
        "version": 1,
        "canvas_width": int(plan.canvas_width),
        "canvas_height": int(plan.canvas_height),
        "summary_caption": plan.summary_caption,
        "isolation_mode": plan.isolation_mode,
        "mask_bounds": bool(plan.mask_bounds),
        "bg_isolation": bool(plan.bg_isolation),
        "strict_separation": bool(plan.strict_separation),
        "all_box_descriptions": list(plan.all_box_descriptions),
        "already_loaded_loras": sorted({str(x) for x in (already_loaded_loras or ()) if x}),
        "items": [
            {
                "index": int(item.index),
                "bbox_abs": list(item.bbox_abs),
                "bbox_norm": [round(float(v), 6) for v in item.bbox_norm],
                "role": item.role,
                "description": item.description,
                "text": item.text,
                "lora_name": item.lora_name,
                "strength_model": item.strength_model,
                "strength_clip": item.strength_clip,
                "feather": item.feather,
                "start_percent": item.start_percent,
                "end_percent": item.end_percent,
                "denoise": item.denoise,
                "negative": item.negative,
            }
            for item in plan.items
        ],
    }


def _extract_plan_dict(payload: Any) -> dict[str, Any] | None:
    if isinstance(payload, str):
        stripped = payload.strip()
        if not stripped:
            return None
        try:
            payload = json.loads(stripped)
        except Exception:
            return None
    if not isinstance(payload, dict):
        return None
    if payload.get("version") == 1 and isinstance(payload.get("items"), list) and "canvas_width" in payload:
        return payload
    if isinstance(payload.get("spatial_lora_plan"), dict):
        return payload["spatial_lora_plan"]
    extra = payload.get("extra")
    if isinstance(extra, dict) and isinstance(extra.get("spatial_lora_plan"), dict):
        return extra["spatial_lora_plan"]
    return None


def extract_already_loaded_loras(payload: Any) -> set[str]:
    """Read globally loaded LoRA filenames recorded alongside a serialized `SpatialLoraPlan`."""
    plan_dict = _extract_plan_dict(payload)
    if plan_dict and isinstance(plan_dict.get("already_loaded_loras"), list):
        return {str(x) for x in plan_dict["already_loaded_loras"] if x}
    return set()


def deserialize_spatial_plan(payload: Any) -> SpatialLoraPlan | None:
    """Reconstruct a `SpatialLoraPlan` from `prompt_metadata_json`, plan dict, or raw MOSS JSON."""
    if isinstance(payload, SpatialLoraPlan):
        return payload
    plan_dict = _extract_plan_dict(payload)
    if plan_dict is not None:
        w = max(64, int(plan_dict.get("canvas_width") or 1024))
        h = max(64, int(plan_dict.get("canvas_height") or 1024))
        items: list[SpatialLoraItem] = []
        for raw_item in plan_dict.get("items") or []:
            if not isinstance(raw_item, dict):
                continue
            lora_name = str(raw_item.get("lora_name") or "").strip()
            if not lora_name:
                continue
            raw_bbox = raw_item.get("bbox_abs") or [-128, -128, 128, 128]
            try:
                bbox_abs = (
                    int(round(float(raw_bbox[0]))),
                    int(round(float(raw_bbox[1]))),
                    int(round(float(raw_bbox[2]))),
                    int(round(float(raw_bbox[3]))),
                )
            except (TypeError, ValueError, IndexError):
                bbox_abs = (-128, -128, 128, 128)
            raw_norm = raw_item.get("bbox_norm")
            if isinstance(raw_norm, (list, tuple)) and len(raw_norm) >= 4:
                try:
                    x0 = _clamp(float(raw_norm[0]), 0.0, 1.0)
                    y0 = _clamp(float(raw_norm[1]), 0.0, 1.0)
                    x1 = _clamp(float(raw_norm[2]), x0, 1.0)
                    y1 = _clamp(float(raw_norm[3]), y0, 1.0)
                    bbox_norm = (x0, y0, x1, y1)
                except (TypeError, ValueError):
                    bbox_norm = bbox_abs_centralized_to_norm(bbox_abs, w, h)
            else:
                bbox_norm = bbox_abs_centralized_to_norm(bbox_abs, w, h)

            norm_lora = _normalize_lora_dict({
                "name": lora_name,
                "strength_model": raw_item.get("strength_model", 1.0),
                "strength_clip": raw_item.get("strength_clip", raw_item.get("strength_model", 1.0)),
                "feather": raw_item.get("feather", DEFAULT_FEATHER),
                "start_percent": raw_item.get("start_percent", 0.0),
                "end_percent": raw_item.get("end_percent", 1.0),
                "denoise": raw_item.get("denoise"),
                "negative": raw_item.get("negative", ""),
            })
            if not norm_lora:
                continue
            items.append(
                SpatialLoraItem(
                    index=int(raw_item.get("index", len(items))),
                    bbox_abs=bbox_abs,
                    bbox_norm=bbox_norm,
                    role=str(raw_item.get("role") or "object").strip().lower(),
                    description=str(raw_item.get("description") or ""),
                    text=str(raw_item.get("text") or ""),
                    lora_name=norm_lora["name"],
                    strength_model=norm_lora["strength_model"],
                    strength_clip=norm_lora["strength_clip"],
                    feather=norm_lora["feather"],
                    start_percent=norm_lora["start_percent"],
                    end_percent=norm_lora["end_percent"],
                    denoise=norm_lora["denoise"],
                    negative=norm_lora["negative"],
                )
            )
        if not items:
            return None
        mode = str(plan_dict.get("isolation_mode") or DEFAULT_ISOLATION_MODE).strip().lower()
        if mode not in ISOLATION_MODES:
            mode = DEFAULT_ISOLATION_MODE
        all_descs = tuple(str(d) for d in (plan_dict.get("all_box_descriptions") or ()) if d)
        return SpatialLoraPlan(
            canvas_width=w,
            canvas_height=h,
            summary_caption=str(plan_dict.get("summary_caption") or "").strip(),
            clean_prompt_json="",
            items=tuple(items),
            isolation_mode=mode,
            mask_bounds=bool(plan_dict.get("mask_bounds", False)),
            bg_isolation=bool(plan_dict.get("bg_isolation", True)),
            strict_separation=bool(plan_dict.get("strict_separation", True)),
            all_box_descriptions=all_descs,
        )

    if isinstance(payload, dict):
        if isinstance(payload.get("items"), list):
            return extract_spatial_lora_plan(json.dumps(payload))
        if isinstance(payload.get("prompt"), str):
            return extract_spatial_lora_plan(payload["prompt"])
        return None
    if isinstance(payload, str):
        return extract_spatial_lora_plan(payload)
    return None


# ---------------------------------------------------------------------------
# 1. Coordinate-to-Latent Spatial Masks (Gaussian Feathered + Overlap Normalized)
# ---------------------------------------------------------------------------

def _gaussian_kernel_1d(sigma: float) -> list[float]:
    if sigma <= 0.15:
        return [1.0]
    radius = max(1, min(16, int(math.ceil(sigma * 3.0))))
    inv_2sig2 = 1.0 / (2.0 * sigma * sigma)
    vals = [math.exp(-(i * i) * inv_2sig2) for i in range(-radius, radius + 1)]
    total = sum(vals)
    return [v / total for v in vals]


def build_feathered_mask_grid(
    bbox_norm: tuple[float, float, float, float],
    mask_h: int = DEFAULT_MASK_SIZE,
    mask_w: int = DEFAULT_MASK_SIZE,
    feather: float = DEFAULT_FEATHER,
) -> list[list[float]]:
    """Build a 2D `[0, 1]` mask grid with separable Gaussian perimeter feathering."""
    h = max(4, int(mask_h))
    w = max(4, int(mask_w))
    x0, y0, x1, y1 = bbox_norm

    ix0 = max(0, min(w - 1, int(math.floor(x0 * w))))
    ix1 = max(ix0 + 1, min(w, int(math.ceil(x1 * w))))
    iy0 = max(0, min(h - 1, int(math.floor(y0 * h))))
    iy1 = max(iy0 + 1, min(h, int(math.ceil(y1 * h))))

    grid = [[0.0] * w for _ in range(h)]
    for r in range(iy0, iy1):
        row = grid[r]
        for c in range(ix0, ix1):
            row[c] = 1.0

    f = _clamp(float(feather), 0.0, 0.5)
    if f <= 0.005:
        return grid

    box_span = min(max(1, ix1 - ix0), max(1, iy1 - iy0))
    sigma = max(0.5, f * box_span * 0.5)
    kernel = _gaussian_kernel_1d(sigma)
    radius = len(kernel) // 2

    # Horizontal pass
    temp = [[0.0] * w for _ in range(h)]
    for r in range(h):
        src = grid[r]
        dst = temp[r]
        for c in range(w):
            acc = 0.0
            for k_idx, kv in enumerate(kernel):
                sc = c + k_idx - radius
                if 0 <= sc < w:
                    acc += src[sc] * kv
            dst[c] = acc

    # Vertical pass
    out = [[0.0] * w for _ in range(h)]
    for r in range(h):
        dst = out[r]
        for c in range(w):
            acc = 0.0
            for k_idx, kv in enumerate(kernel):
                sr = r + k_idx - radius
                if 0 <= sr < h:
                    acc += temp[sr][c] * kv
            dst[c] = _clamp(acc, 0.0, 1.0)
    return out


def normalize_overlapping_masks(mask_grids: list[list[list[float]]]) -> list[list[list[float]]]:
    """Normalize overlapping 2D spatial masks so combined weights never exceed `1.0`."""
    if not mask_grids:
        return []
    if len(mask_grids) == 1:
        return [copy.deepcopy(mask_grids[0])]

    h = len(mask_grids[0])
    w = len(mask_grids[0][0]) if h else 0
    normalized = [[[0.0] * w for _ in range(h)] for _ in mask_grids]

    for r in range(h):
        for c in range(w):
            total = 0.0
            for m in mask_grids:
                total += m[r][c]
            scale = (1.0 / total) if total > 1.0 else 1.0
            for idx, m in enumerate(mask_grids):
                normalized[idx][r][c] = m[r][c] * scale
    return normalized


def _resolve_mask_dims(
    plan: SpatialLoraPlan,
    mask_h: int | None = None,
    mask_w: int | None = None,
) -> tuple[int, int]:
    if mask_h is not None and mask_w is not None:
        return max(4, int(mask_h)), max(4, int(mask_w))
    aspect = plan.canvas_width / max(1.0, float(plan.canvas_height))
    if aspect >= 1.0:
        mw = DEFAULT_MASK_SIZE
        mh = max(16, int(round(DEFAULT_MASK_SIZE / aspect)))
    else:
        mh = DEFAULT_MASK_SIZE
        mw = max(16, int(round(DEFAULT_MASK_SIZE * aspect)))
    return mh, mw


def expand_bbox_norm(bbox_norm: tuple[float, float, float, float], padding: float) -> tuple[float, float, float, float]:
    """Expand normalized `(x0, y0, x1, y1)` bounds evenly by `padding`, clamped to `[0, 1]`."""
    p = _clamp(float(padding), 0.0, 0.5)
    x0, y0, x1, y1 = bbox_norm
    nx0 = _clamp(x0 - p, 0.0, 1.0)
    ny0 = _clamp(y0 - p, 0.0, 1.0)
    nx1 = _clamp(x1 + p, nx0, 1.0)
    ny1 = _clamp(y1 + p, ny0, 1.0)
    return (nx0, ny0, nx1, ny1)


def build_spatial_mask_grids(
    plan: SpatialLoraPlan,
    mask_h: int | None = None,
    mask_w: int | None = None,
) -> list[list[list[float]]]:
    """Convert all spatial LoRA items in a plan into feathered, overlap-normalized 2D grids."""
    mh, mw = _resolve_mask_dims(plan, mask_h, mask_w)
    raw_grids = [
        build_feathered_mask_grid(item.bbox_norm, mask_h=mh, mask_w=mw, feather=item.feather)
        for item in plan.items
    ]
    return normalize_overlapping_masks(raw_grids)


def build_exclusive_spatial_mask_grids(
    plan: SpatialLoraPlan,
    mask_h: int | None = None,
    mask_w: int | None = None,
    *,
    padding: float = 0.0,
    strict_separation: bool | None = None,
    feather_override: float = 0.0,
) -> list[list[list[float]]]:
    """Build core-exclusive, feathered, overlap-normalized 2D grids to stop inter-LoRA bleed."""
    if not plan.items:
        return []
    mh, mw = _resolve_mask_dims(plan, mask_h, mask_w)
    use_strict = plan.strict_separation if strict_separation is None else bool(strict_separation)
    pad = _clamp(float(padding), 0.0, 0.5)
    f_ovr = _clamp(float(feather_override), 0.0, 0.5) if feather_override and feather_override > 0.0 else 0.0

    raw_grids: list[list[list[float]]] = []
    core_grids: list[list[list[float]]] = []
    for item in plan.items:
        bbox = expand_bbox_norm(item.bbox_norm, pad) if pad > 0.0 else item.bbox_norm
        eff_feather = f_ovr if f_ovr > 0.0 else item.feather
        raw_grids.append(build_feathered_mask_grid(bbox, mask_h=mh, mask_w=mw, feather=eff_feather))
        if use_strict and len(plan.items) > 1:
            core_grids.append(build_feathered_mask_grid(item.bbox_norm, mask_h=mh, mask_w=mw, feather=0.0))

    if use_strict and len(plan.items) > 1:
        for i, item_i in enumerate(plan.items):
            core_i = core_grids[i]
            raw_i = raw_grids[i]
            other_cores = [
                core_grids[j]
                for j, item_j in enumerate(plan.items)
                if j != i and item_j.lora_name != item_i.lora_name
            ]
            if not other_cores:
                continue
            for r in range(mh):
                row_i = raw_i[r]
                c_row_i = core_i[r]
                for c in range(mw):
                    if c_row_i[c] >= 0.5:
                        continue
                    if any(oc[r][c] >= 0.5 for oc in other_cores):
                        row_i[c] = 0.0

    return normalize_overlapping_masks(raw_grids)


def build_background_mask_grid(mask_grids: list[list[list[float]]]) -> list[list[float]]:
    """Build complementary background mask `1.0 - sum(box_masks)` clamped to `[0, 1]`."""
    if not mask_grids:
        return []
    h = len(mask_grids[0])
    w = len(mask_grids[0][0]) if h else 0
    bg = [[0.0] * w for _ in range(h)]
    for r in range(h):
        bg_row = bg[r]
        for c in range(w):
            total = 0.0
            for m in mask_grids:
                total += m[r][c]
            bg_row[c] = _clamp(1.0 - total, 0.0, 1.0)
    return bg


def mask_grid_has_energy(grid: list[list[float]], threshold: float = 0.005) -> bool:
    """Return True if any mask cell exceeds `threshold`."""
    return any(val > threshold for row in grid for val in row)


def extract_clean_scene_context(plan: SpatialLoraPlan, exclude_index: int) -> str:
    """Extract safe global atmosphere/lighting cues from `summary_caption` without leaking other characters."""
    caption = str(plan.summary_caption or "").strip()
    if not caption:
        return ""

    excluded_item = plan.items[exclude_index] if 0 <= exclude_index < len(plan.items) else None
    excluded_desc = excluded_item.description.strip().lower() if excluded_item else ""

    # Handle harmonized captions generated by MOSS Studio ("<opener> featuring ...[, unified with <tail>]")
    feat_match = re.search(r"\bfeaturing\b", caption, re.IGNORECASE)
    if feat_match:
        opener = caption[:feat_match.start()].strip().rstrip(",;:")
        tail = ""
        unified_match = re.search(r",\s*(unified with\b.+)$", caption[feat_match.end():], re.IGNORECASE)
        if unified_match:
            tail = unified_match.group(1).strip()
        else:
            backdrop_match = re.search(r"\b(against a [^,.]+ backdrop[^.]*)", caption[feat_match.end():], re.IGNORECASE)
            if backdrop_match:
                tail = backdrop_match.group(1).strip()
        parts = [p for p in (opener, tail) if p]
        return ", ".join(parts).strip()

    # Strip any other box descriptions from free-form captions
    cleaned = caption
    other_descs: list[str] = []
    for desc in plan.all_box_descriptions:
        d = desc.strip()
        if d and d.lower() != excluded_desc:
            other_descs.append(d)
    for idx, item in enumerate(plan.items):
        if idx != exclude_index and item.description.strip():
            other_descs.append(item.description.strip())

    for desc in sorted(set(other_descs), key=len, reverse=True):
        if len(desc) >= 4:
            cleaned = re.sub(re.escape(desc), "", cleaned, flags=re.IGNORECASE)

    cleaned = re.sub(r"\s*,\s*,+\s*", ", ", cleaned)
    cleaned = re.sub(r"\b(?:and|with)\s*(?=,|$)", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"^[\s,;:]+|[\s,;:]+$", "", cleaned)
    cleaned = re.sub(r"\s{2,}", " ", cleaned).strip()
    return cleaned


def _grids_to_torch_masks(mask_grids: list[list[list[float]]]) -> list[Any]:
    if torch is None:
        return mask_grids
    return [torch.tensor(grid, dtype=torch.float32).unsqueeze(0) for grid in mask_grids]


def _grid_to_torch_mask(grid: list[list[float]]) -> Any:
    if torch is None:
        return grid
    return torch.tensor(grid, dtype=torch.float32).unsqueeze(0)


# ---------------------------------------------------------------------------
# 2. Cached LoRA Loading & Attention Low-Rank Factor Extraction
# ---------------------------------------------------------------------------

def _file_signature(path: str) -> tuple[str, int, int]:
    try:
        st = os.stat(path)
        return (path, int(st.st_mtime_ns), int(st.st_size))
    except OSError:
        return (path, 0, 0)


def load_cached_lora(lora_name: str, catalog_names: list[str] | None = None) -> tuple[str | None, str, dict[str, Any] | None]:
    """Resolve and load a LoRA `.safetensors` file using the persistent LRU tensor cache."""
    names = catalog_names if catalog_names is not None else lora_support.catalog()
    filename, status = lora_support.resolve_name(lora_name, names)
    if filename is None:
        return None, status, None
    full_path = folder_paths.get_full_path("loras", filename)
    if not full_path:
        return None, "missing", None

    sig = _file_signature(full_path)
    with _CACHE_LOCK:
        cached = _TENSOR_CACHE.get(sig)
        if cached is not None:
            # Refresh LRU order
            _TENSOR_CACHE.pop(sig)
            _TENSOR_CACHE[sig] = cached
            return filename, "loaded", cached[0]

    if "return_metadata" in inspect.signature(comfy.utils.load_torch_file).parameters:
        data, metadata = comfy.utils.load_torch_file(full_path, safe_load=True, return_metadata=True)
    else:
        data, metadata = comfy.utils.load_torch_file(full_path, safe_load=True), None

    with _CACHE_LOCK:
        while len(_TENSOR_CACHE) >= MAX_TENSOR_CACHE_ENTRIES:
            _TENSOR_CACHE.pop(next(iter(_TENSOR_CACHE)))
        _TENSOR_CACHE[sig] = (data, metadata)

    return filename, "loaded", data


def _extract_lora_factors_for_model(
    model: Any,
    lora_data: dict[str, Any],
    cache_sig: tuple[str, int, int],
) -> dict[str, tuple[Any, Any, float]]:
    """Map LoRA weight keys onto the target model's attention layers as `(up, down, alpha)` tuples."""
    inner_model = getattr(model, "model", model)
    model_tag = f"{type(inner_model).__name__}:{id(inner_model)}"
    factor_key = (*cache_sig, model_tag)

    with _CACHE_LOCK:
        cached = _FACTOR_CACHE.get(factor_key)
        if cached is not None:
            return cached

    key_map: dict[str, str] = {}
    if comfy_lora is not None and hasattr(comfy_lora, "model_lora_keys_unet"):
        try:
            key_map = comfy_lora.model_lora_keys_unet(inner_model, {})
        except Exception as exc:  # pragma: no cover - architecture fallback
            logger.debug("Spatial LoRA Router: model_lora_keys_unet fallback (%s)", exc)

    # Group lora_up / lora_down / alpha pairs by base prefix
    grouped: dict[str, dict[str, Any]] = {}
    for k, tensor in (lora_data or {}).items():
        if not isinstance(k, str):
            continue
        if k.endswith(".lora_up.weight") or k.endswith(".lora_B.weight"):
            prefix = k.rsplit(".", 2)[0]
            grouped.setdefault(prefix, {})["up"] = tensor
        elif k.endswith(".lora_down.weight") or k.endswith(".lora_A.weight"):
            prefix = k.rsplit(".", 2)[0]
            grouped.setdefault(prefix, {})["down"] = tensor
        elif k.endswith(".alpha"):
            prefix = k.rsplit(".", 1)[0]
            grouped.setdefault(prefix, {})["alpha"] = tensor

    factors: dict[str, tuple[Any, Any, float]] = {}
    for prefix, entry in grouped.items():
        up = entry.get("up")
        down = entry.get("down")
        if up is None or down is None:
            continue
        rank = int(down.shape[0]) if hasattr(down, "shape") and len(down.shape) >= 1 else 1
        raw_alpha = entry.get("alpha")
        if raw_alpha is not None:
            try:
                alpha = float(raw_alpha.item()) if hasattr(raw_alpha, "item") else float(raw_alpha)
            except Exception:
                alpha = float(rank)
        else:
            alpha = float(rank)

        mapped_key = key_map.get(prefix) or key_map.get(f"{prefix}.weight") or prefix
        factors[mapped_key] = (up, down, alpha)

    with _CACHE_LOCK:
        while len(_FACTOR_CACHE) >= MAX_FACTOR_CACHE_ENTRIES:
            _FACTOR_CACHE.pop(next(iter(_FACTOR_CACHE)))
        _FACTOR_CACHE[factor_key] = factors

    return factors


def infer_token_grid_shape(seq_len: int, aspect_ratio: float) -> tuple[int, int]:
    """Factor latent token sequence length `N_tokens` into `(h_tok, w_tok)` matching canvas aspect."""
    n = max(1, int(seq_len))
    ratio = max(0.05, float(aspect_ratio))
    best_h, best_w = 1, n
    best_err = float("inf")
    limit = int(math.isqrt(n))
    for d in range(1, limit + 1):
        if n % d != 0:
            continue
        for h_cand, w_cand in ((d, n // d), (n // d, d)):
            err = abs((w_cand / float(h_cand)) - ratio)
            if err < best_err:
                best_err = err
                best_h, best_w = h_cand, w_cand
    return best_h, best_w


def _resample_mask_for_tokens(
    mask_2d: Any,
    seq_len: int,
    aspect_ratio: float,
    device: Any,
    dtype: Any,
    cache: dict[tuple[int, int, str, str], Any],
    mask_id: int,
) -> Any:
    """Reshape a 2D spatial mask tensor `(1, H, W)` to `(1, N_tokens, 1)` cached per layer geometry."""
    cache_key = (mask_id, int(seq_len), str(device), str(dtype))
    cached = cache.get(cache_key)
    if cached is not None:
        return cached
    h_tok, w_tok = infer_token_grid_shape(seq_len, aspect_ratio)
    m4 = mask_2d.unsqueeze(0)  # (1, 1, H, W)
    resized = F.interpolate(m4, size=(h_tok, w_tok), mode="bilinear", align_corners=False)
    flat = resized.reshape(1, h_tok * w_tok, 1).to(device=device, dtype=dtype)
    if len(cache) < 256:
        cache[cache_key] = flat
    return flat


def _compute_low_rank_delta(x: Any, up: Any, down: Any, alpha: float, strength: float) -> Any:
    """Compute `(up @ down) * (alpha / rank) * strength` applied to token activations `x`."""
    if strength == 0.0:
        return None
    if down.ndim == 4:
        down_2d = down.reshape(down.shape[0], -1)
    else:
        down_2d = down
    if up.ndim == 4:
        up_2d = up.reshape(up.shape[0], -1)
    else:
        up_2d = up
    in_dim = x.shape[-1]
    if down_2d.shape[1] != in_dim:
        return None
    rank = max(1, int(down_2d.shape[0]))
    scale = (float(alpha) / float(rank)) * float(strength)
    d = down_2d.to(device=x.device, dtype=x.dtype)
    u = up_2d.to(device=x.device, dtype=x.dtype)
    return torch.matmul(torch.matmul(x, d.transpose(0, 1)), u.transpose(0, 1)) * scale


def _match_layer_factor(
    factors: dict[str, tuple[Any, Any, float]],
    block_name: str,
    block_index: int | None,
    proj_hints: tuple[str, ...],
) -> tuple[Any, Any, float] | None:
    """Match an attention projection LoRA factor for a given block & projection name."""
    idx_token = f".{block_index}." if block_index is not None else ""
    for key, triple in factors.items():
        lk = key.lower()
        if block_name and block_name not in lk:
            continue
        if idx_token and idx_token not in lk:
            continue
        if any(hint in lk for hint in proj_hints):
            return triple
    return None


def _cached_lora_metadata(sig: tuple[str, int, int]) -> Any:
    with _CACHE_LOCK:
        cached = _TENSOR_CACHE.get(sig)
        return cached[1] if cached is not None else None


def _can_patch_via_attention_hooks(model: Any, factors: dict[str, tuple[Any, Any, float]]) -> bool:
    """Return True only when the model architecture and LoRA factors support spatial attention hooks.

    Non-UNet / modern DiT architectures (such as MOSS-Image, Flux.2, Qwen-Image, SD3, Anima)
    and non-standard LoRA adapters (LoKr/LoHa/DoRA) cannot be patched by legacy UNet `attn1`/`attn2`
    or Flux `double_blocks` hooks; those must use ComfyUI's native LoRA loader so weights actually apply.
    """
    if not factors:
        return False
    inner_model = getattr(model, "model", model)
    diff_model = getattr(inner_model, "diffusion_model", None)
    if diff_model is not None:
        has_unet_blocks = hasattr(diff_model, "input_blocks") or hasattr(diff_model, "output_blocks")
        has_flux_double_blocks = hasattr(diff_model, "double_blocks")
        if not has_unet_blocks and not has_flux_double_blocks:
            return False

    patchable_hints = ("attn2.to_q", "attn1.to_q", "to_q", "img_attn.proj", "attn.to_out")
    for key, (up, down, _alpha) in factors.items():
        lk = key.lower()
        if not any(hint in lk for hint in patchable_hints):
            continue
        if hasattr(up, "shape") and hasattr(down, "shape") and len(up.shape) >= 2 and len(down.shape) >= 2:
            out_dim = int(up.shape[0])
            in_dim = int(down.shape[1])
            if out_dim != in_dim:
                continue
        return True
    return False


def _native_lora_loader(lora_mode: str):
    if lora_mode == "bypass":
        loader = getattr(comfy.sd, "load_bypass_lora_for_models", None)
        if loader is None:
            raise RuntimeError("This ComfyUI version has no native bypass LoRA loader. Choose Auto or use an external loader.")
        return loader
    return getattr(comfy.sd, "load_lora_for_models", None)


def apply_spatial_model_loras(
    model: Any,
    plan: SpatialLoraPlan,
    mask_tensors: list[Any],
    loaded_loras: dict[str, tuple[str, dict[str, Any], tuple[str, int, int]]],
    *,
    clip: Any = None,
    lora_mode: str = "auto",
    already_loaded_filenames: set[str] | None = None,
    routing_out: dict[int, str] | None = None,
) -> Any:
    """Clone `model` and apply spatially masked attention hooks or native LoRA patching.

    - Skips model weights for any LoRA already loaded globally in `# --- LoRAs ---` (no double-loading).
    - Uses zero-bleed spatially masked attention hooks on supported UNet/Flux architectures.
    - Automatically activates via ComfyUI's native `load_lora_for_models` on MOSS-Image / DiT
      architectures or non-standard adapters so BBox LoRAs always take effect.
    - Always passes a fresh shallow copy of `lora_data` alongside `clip` (at `strength_clip=0.0`)
      when available so ComfyUI builds the complete UNet+CLIP `key_map` and never emits
      `lora key not loaded` warnings or mutates cached LoRA dicts.
    """
    if model is None:
        return None

    already_loaded = set(already_loaded_filenames or ())
    attention_entries: list[dict[str, Any]] = []
    native_by_filename: dict[str, tuple[dict[str, Any], tuple[str, int, int], float]] = {}

    for idx, item in enumerate(plan.items):
        if item.strength_model == 0.0:
            continue
        loaded = loaded_loras.get(item.lora_name)
        if not loaded:
            continue
        filename, lora_data, sig = loaded
        if filename in already_loaded:
            if routing_out is not None:
                routing_out[idx] = "global_dedup"
            continue
        factors = _extract_lora_factors_for_model(model, lora_data, sig)
        if _can_patch_via_attention_hooks(model, factors):
            attention_entries.append(
                {
                    "mask_id": idx,
                    "item": item,
                    "filename": filename,
                    "mask": mask_tensors[idx],
                    "factors": factors,
                }
            )
            if routing_out is not None:
                routing_out[idx] = "spatial_attention"
        else:
            prev = native_by_filename.get(filename)
            best_strength = max(prev[2], item.strength_model) if prev else item.strength_model
            native_by_filename[filename] = (lora_data, sig, best_strength)
            if routing_out is not None:
                routing_out[idx] = "native"

    if not attention_entries and not native_by_filename:
        return model

    patched = model.clone() if hasattr(model, "clone") else model

    if native_by_filename:
        if len(native_by_filename) >= 2:
            logger.warning(
                "Spatial LoRA Router: ComfyUI native hooks unavailable; %d distinct non-hook LoRAs (%s) "
                "loaded globally via native fallback. Update ComfyUI for comfy.hooks or use Multi-Pass mode to eliminate bleeding.",
                len(native_by_filename),
                ", ".join(sorted(native_by_filename.keys())),
            )
        loader = _native_lora_loader(lora_mode)
        if callable(loader):
            accepts_meta = "lora_metadata" in inspect.signature(loader).parameters
            for filename, (lora_data, sig, strength) in native_by_filename.items():
                payload = lora_support.filter_lora_for_targets(lora_data, patched, clip)
                if not payload:
                    continue
                kwargs = {"lora_metadata": _cached_lora_metadata(sig)} if accepts_meta else {}
                patched, _ = loader(patched, clip, payload, strength, 0.0, **kwargs)
                logger.info(
                    "Spatial LoRA Router: activated %r via native model loader (strength_model=%.2f) with spatially masked conditioning",
                    filename,
                    strength,
                )

    if not attention_entries:
        model_options = getattr(patched, "model_options", None)
        if isinstance(model_options, dict):
            t_opts = model_options.setdefault("transformer_options", {})
            t_opts["prompt_palette_spatial_loras"] = [
                {
                    "index": item.index,
                    "lora": loaded_loras[item.lora_name][0],
                    "bbox": list(item.bbox_abs),
                    "strength_model": item.strength_model,
                    "feather": item.feather,
                    "routing": (routing_out or {}).get(idx, "native"),
                }
                for idx, item in enumerate(plan.items)
                if item.lora_name in loaded_loras and item.strength_model != 0.0
            ]
        return patched

    aspect_ratio = plan.canvas_width / max(1.0, float(plan.canvas_height))
    token_mask_cache: dict[tuple[int, int, str, str], Any] = {}

    def _apply_masked_q_delta(q_tensor: Any, extra_options: dict[str, Any], attn_kind: str) -> Any:
        if torch is None or not hasattr(q_tensor, "shape") or q_tensor.ndim < 3:
            return q_tensor
        block_info = extra_options.get("block") or ("", None)
        block_name = str(block_info[0] or "").lower() if isinstance(block_info, (list, tuple)) else ""
        block_idx = block_info[1] if isinstance(block_info, (list, tuple)) and len(block_info) > 1 else None
        seq_len = int(q_tensor.shape[1])
        out = q_tensor
        for entry in attention_entries:
            factor = _match_layer_factor(
                entry["factors"],
                block_name,
                block_idx,
                (f"{attn_kind}.to_q", "to_q", "img_attn.qkv", "attn.qkv"),
            )
            if factor is None:
                continue
            up, down, alpha = factor
            delta = _compute_low_rank_delta(out, up, down, alpha, entry["item"].strength_model)
            if delta is None or delta.shape != out.shape:
                continue
            spatial_mask = _resample_mask_for_tokens(
                entry["mask"], seq_len, aspect_ratio, out.device, out.dtype, token_mask_cache, entry["mask_id"]
            )
            out = out + delta * spatial_mask
        return out

    def attn2_patch(q: Any, k: Any, v: Any, extra_options: dict[str, Any]):
        return _apply_masked_q_delta(q, extra_options, "attn2"), k, v

    def attn1_patch(q: Any, k: Any, v: Any, extra_options: dict[str, Any]):
        return _apply_masked_q_delta(q, extra_options, "attn1"), k, v

    def double_block_patch(args: dict[str, Any], extra_options: dict[str, Any]):
        img = args.get("img")
        if torch is None or img is None or not hasattr(img, "shape") or img.ndim < 3:
            return args
        block_idx = extra_options.get("block_index")
        seq_len = int(img.shape[1])
        out_img = img
        for entry in attention_entries:
            factor = _match_layer_factor(
                entry["factors"],
                "double_blocks",
                block_idx,
                ("img_attn.proj", "img_attn.qkv", "attn.to_out", "to_q"),
            )
            if factor is None:
                continue
            up, down, alpha = factor
            delta = _compute_low_rank_delta(out_img, up, down, alpha, entry["item"].strength_model)
            if delta is None or delta.shape != out_img.shape:
                continue
            spatial_mask = _resample_mask_for_tokens(
                entry["mask"], seq_len, aspect_ratio, out_img.device, out_img.dtype, token_mask_cache, entry["mask_id"]
            )
            out_img = out_img + delta * spatial_mask
        if out_img is not img:
            return {**args, "img": out_img}
        return args

    if hasattr(patched, "set_model_attn2_patch"):
        patched.set_model_attn2_patch(attn2_patch)
    if hasattr(patched, "set_model_attn1_patch"):
        patched.set_model_attn1_patch(attn1_patch)
    if hasattr(patched, "set_model_double_block_patch"):
        patched.set_model_double_block_patch(double_block_patch)

    # Record routing plan on transformer_options for diagnostics & downstream visibility
    model_options = getattr(patched, "model_options", None)
    if isinstance(model_options, dict):
        t_opts = model_options.setdefault("transformer_options", {})
        t_opts["prompt_palette_spatial_loras"] = [
            {
                "index": e["item"].index,
                "lora": e["filename"],
                "bbox": list(e["item"].bbox_abs),
                "strength_model": e["item"].strength_model,
                "feather": e["item"].feather,
                "routing": "spatial_attention",
            }
            for e in attention_entries
        ]

    return patched


# ---------------------------------------------------------------------------
# 3. Native ComfyUI Hooks, Quantized/Bypass Spatial Hooks & Conditioning Masks
# ---------------------------------------------------------------------------

_QUANTIZED_TOKENS = (
    "mixedprecision",
    "mixed_precision",
    "quant",
    "fp8",
    "int8",
    "nvfp4",
    "gguf",
)

_GATED_ADAPTER_CLASS_CACHE: dict[type, type] = {}


def release_ephemeral_patchers(patchers: Any) -> int:
    """Cleanly unload & remove temporary `ModelPatcher` clones from ComfyUI's `current_loaded_models`.

    When a node creates a temporary `clip.clone()` or `model.clone()`, runs encoding/sampling on it,
    and discards it without returning it, ComfyUI's `LoadedModel` keeps a weakref to the dead clone
    while the underlying PyTorch model (e.g. `MOSSImageTEModel_`) remains alive via the cached parent
    input. That makes `LoadedModel.is_dead()` return True, causing full GC stalls and repeated
    `WARNING, memory leak with model ...` messages. Unloading & popping those exact ephemeral entries
    prevents the orphaned weakref cleanly without touching the parent model or any other loaded models.
    """
    targets = [p for p in (patchers or ()) if p is not None]
    if not targets:
        return 0
    mm = sys.modules.get("comfy.model_management")
    if mm is None:
        try:
            mm = importlib.import_module("comfy.model_management")
        except Exception:
            return 0
    loaded_list = getattr(mm, "current_loaded_models", None)
    if not isinstance(loaded_list, list) or not loaded_list:
        return 0

    released = 0
    for idx in range(len(loaded_list) - 1, -1, -1):
        cur = loaded_list[idx]
        cur_model = getattr(cur, "model", None)
        if cur_model is None or not any(cur_model is target for target in targets):
            continue
        unload_fn = getattr(cur, "model_unload", None)
        if callable(unload_fn):
            try:
                unload_fn()
            except Exception as exc:
                logger.debug("Spatial LoRA Router: ephemeral model_unload skipped (%s)", exc)
        try:
            loaded_list.pop(idx)
            released += 1
        except IndexError:
            pass
    return released


def _get_comfy_hooks() -> Any | None:
    """Return ComfyUI's native `comfy.hooks` module if available and complete."""
    mod = sys.modules.get("comfy.hooks")
    if mod is None:
        try:
            mod = importlib.import_module("comfy.hooks")
        except Exception:
            return None
    if callable(getattr(mod, "create_hook_lora", None)) and callable(getattr(mod, "set_hooks_for_conditioning", None)):
        return mod
    return None


def _import_optional_module(name: str) -> Any | None:
    mod = sys.modules.get(name)
    if mod is not None:
        return mod
    try:
        return importlib.import_module(name)
    except Exception:
        return None


def _model_requires_bypass_hooks(model: Any, lora_mode: str = "auto") -> bool:
    """Return True when `comfy.hooks.WeightHook` (`patch_hook_weight_to_device`) is unsafe or unsupported.

    Catches:
    - Explicit `lora_mode == "bypass"`.
    - Dynamic VRAM / GGUF patchers (`ModelPatcherDynamic`, `GGUFModelPatcher`).
    - Quantized / `MixedPrecisionOps` / `comfy_quant` / `QuantizedTensor` models (such as MOSS-Image
      INT8 `convrot`, FP8 `comfy_quant`, NVFP4) whose `Linear.set_weight` asserts
      `inplace_update is False` while `ModelPatcher.patch_hook_weight_to_device` hardcodes
      `inplace_update=True`.
    """
    if model is None:
        return False
    if str(lora_mode or "auto").strip().lower() == "bypass":
        return True

    patcher_name = type(model).__name__.lower()
    if "dynamic" in patcher_name or "gguf" in patcher_name or getattr(model, "is_dynamic", False):
        return True

    inner_model = getattr(model, "model", model)
    model_config = getattr(inner_model, "model_config", None)
    custom_ops = getattr(model_config, "custom_operations", None) if model_config is not None else None
    if custom_ops is not None:
        ops_name = f"{getattr(custom_ops, '__module__', '')}.{getattr(custom_ops, '__qualname__', getattr(custom_ops, '__name__', type(custom_ops).__name__))}".lower()
        if any(tok in ops_name for tok in _QUANTIZED_TOKENS):
            return True

    target_root = getattr(inner_model, "diffusion_model", None) or inner_model
    modules_fn = getattr(target_root, "modules", None)
    if callable(modules_fn):
        try:
            for mod in modules_fn():
                if getattr(mod, "layout_type", None) is not None:
                    return True
                if hasattr(mod, "comfy_quant") or hasattr(mod, "weight_scale"):
                    return True
                if callable(getattr(mod, "set_weight", None)):
                    return True
                weight = getattr(mod, "weight", None)
                if weight is not None:
                    if (
                        hasattr(weight, "requantize_from_float")
                        or getattr(weight, "_layout_type", None) is not None
                        or getattr(weight, "layout_type", None) is not None
                        or "quant" in type(weight).__name__.lower()
                    ):
                        return True
        except Exception:
            pass

    return False


def _make_hook_keyframe(kf_cls: Any, strength: float, start_percent: float) -> Any:
    try:
        params = inspect.signature(kf_cls).parameters
    except (TypeError, ValueError):
        params = {}
    if "strength_mult" in params:
        return kf_cls(strength_mult=float(strength), start_percent=float(start_percent))
    if "strength" in params:
        return kf_cls(strength=float(strength), start_percent=float(start_percent))
    return kf_cls(float(strength), float(start_percent))


def _apply_hook_keyframes(
    comfy_hooks: Any,
    hook_group: Any,
    start_percent: float = 0.0,
    end_percent: float = 1.0,
) -> None:
    sp = _clamp(float(start_percent), 0.0, 0.95)
    ep = _clamp(float(end_percent), 0.05, 1.0)
    if (sp > 0.0 or ep < 1.0) and hook_group is not None:
        kf_group_cls = getattr(comfy_hooks, "HookKeyframeGroup", None)
        kf_cls = getattr(comfy_hooks, "HookKeyframe", None)
        if callable(kf_group_cls) and callable(kf_cls) and hasattr(hook_group, "set_keyframes_on_hooks"):
            kfs = kf_group_cls()
            if sp > 0.0:
                kfs.add(_make_hook_keyframe(kf_cls, 0.0, 0.0))
            kfs.add(_make_hook_keyframe(kf_cls, 1.0, sp))
            if ep < 1.0:
                kfs.add(_make_hook_keyframe(kf_cls, 0.0, ep))
            hook_group.set_keyframes_on_hooks(kfs)


def _get_gated_adapter_cls(adapter_base_cls: type) -> type:
    """Return a cached `WeightAdapterBase` subclass that gates bypass execution by active spatial box."""
    cached = _GATED_ADAPTER_CLASS_CACHE.get(adapter_base_cls)
    if cached is not None:
        return cached

    _OWN_ATTRS = frozenset({"_inner", "_box_idx", "_gate_state", "_base_strength"})

    class _GatedBypassAdapter(adapter_base_cls):  # type: ignore[valid-type,misc]
        def __init__(self, inner: Any, box_idx: int, gate_state: dict[str, Any], base_strength: float):
            object.__setattr__(self, "_inner", inner)
            object.__setattr__(self, "_box_idx", int(box_idx))
            object.__setattr__(self, "_gate_state", gate_state)
            object.__setattr__(self, "_base_strength", float(base_strength))

        def _current_keyframe_mult(self) -> float:
            active_hook = object.__getattribute__(self, "_gate_state").get("active_hook")
            if active_hook is None:
                return 1.0
            try:
                val = float(getattr(active_hook, "strength_mult", 1.0))
                return val if math.isfinite(val) else 1.0
            except (TypeError, ValueError):
                return 1.0

        def _is_active(self) -> bool:
            gate = object.__getattribute__(self, "_gate_state")
            if gate.get("active_box") != object.__getattribute__(self, "_box_idx"):
                return False
            return self._current_keyframe_mult() != 0.0

        @property
        def multiplier(self) -> float:
            if not self._is_active():
                return 0.0
            inner = object.__getattribute__(self, "_inner")
            return float(getattr(inner, "multiplier", object.__getattribute__(self, "_base_strength")))

        @multiplier.setter
        def multiplier(self, value: Any) -> None:
            setattr(object.__getattribute__(self, "_inner"), "multiplier", value)

        def h(self, x: Any, base_out: Any) -> Any:
            if not self._is_active():
                if torch is not None and isinstance(base_out, torch.Tensor):
                    return base_out.new_zeros(())
                return 0
            delta = object.__getattribute__(self, "_inner").h(x, base_out)
            kf_mult = self._current_keyframe_mult()
            return delta if kf_mult == 1.0 else delta * kf_mult

        def g(self, y: Any) -> Any:
            if not self._is_active():
                return y
            return object.__getattribute__(self, "_inner").g(y)

        def bypass_forward(self, org_forward: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
            if not self._is_active():
                return org_forward(*args, **kwargs)
            inner = object.__getattribute__(self, "_inner")
            inner_bf = getattr(inner, "bypass_forward", None)
            if callable(inner_bf):
                out = inner_bf(org_forward, *args, **kwargs)
                kf_mult = self._current_keyframe_mult()
                if kf_mult != 1.0:
                    base_out = org_forward(*args, **kwargs)
                    return base_out + (out - base_out) * kf_mult
                return out
            x = args[0] if args else kwargs.get("x")
            base_out = org_forward(*args, **kwargs)
            return self.g(base_out + self.h(x, base_out))

        def __getattr__(self, name: str) -> Any:
            return getattr(object.__getattribute__(self, "_inner"), name)

        def __setattr__(self, name: str, value: Any) -> None:
            if name in _OWN_ATTRS:
                object.__setattr__(self, name, value)
            else:
                setattr(object.__getattribute__(self, "_inner"), name, value)

        def __copy__(self) -> Any:
            return _GatedBypassAdapter(
                copy.copy(object.__getattribute__(self, "_inner")),
                object.__getattribute__(self, "_box_idx"),
                object.__getattribute__(self, "_gate_state"),
                object.__getattribute__(self, "_base_strength"),
            )

        def __deepcopy__(self, memo: dict[int, Any]) -> Any:
            return _GatedBypassAdapter(
                copy.deepcopy(object.__getattribute__(self, "_inner"), memo),
                object.__getattribute__(self, "_box_idx"),
                object.__getattribute__(self, "_gate_state"),
                object.__getattribute__(self, "_base_strength"),
            )

        def to(self, *args: Any, **kwargs: Any) -> Any:
            inner = object.__getattribute__(self, "_inner")
            to_fn = getattr(inner, "to", None)
            if callable(to_fn):
                moved = to_fn(*args, **kwargs)
                if moved is not None and moved is not inner:
                    object.__setattr__(self, "_inner", moved)
            return self

    _GATED_ADAPTER_CLASS_CACHE[adapter_base_cls] = _GatedBypassAdapter
    return _GatedBypassAdapter


def _instantiate_marker_hook(comfy_hooks: Any) -> Any | None:
    """Create a lightweight non-weight ComfyUI `Hook` carrying a unique `hook_ref` for cond grouping."""
    hook_cls = getattr(comfy_hooks, "TransformerOptionsHook", None) or getattr(comfy_hooks, "Hook", None)
    if not callable(hook_cls):
        return None
    try:
        params = inspect.signature(hook_cls).parameters
    except (TypeError, ValueError):
        params = {}
    try:
        if "transformers_dict" in params:
            hook = hook_cls(transformers_dict={})
        elif any(
            p.default is inspect.Parameter.empty and p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
            for p in params.values()
        ):
            hook = hook_cls({})
        else:
            hook = hook_cls()
    except Exception:
        base_cls = getattr(comfy_hooks, "Hook", None)
        if not callable(base_cls):
            return None
        hook = base_cls()
    if getattr(hook, "hook_ref", None) is None:
        try:
            setattr(hook, "hook_ref", object())
        except Exception:
            pass
    return hook


def _build_bypass_spatial_hooks(
    model: Any,
    clip: Any,
    plan: SpatialLoraPlan,
    loaded_loras: dict[str, tuple[str, dict[str, Any], tuple[str, int, int]]],
    comfy_hooks: Any,
    already_loaded_set: set[str],
    records: list[dict[str, Any]],
) -> tuple[Any, dict[int, Any]] | None:
    """Route 1-Pass spatial LoRAs via ComfyUI's `BypassInjectionManager` + `CallbacksMP.ON_APPLY_HOOKS`.

    Avoids `ModelPatcher.patch_hook_weight_to_device(..., inplace_update=True)` completely so
    quantized (`MixedPrecisionOps` / `comfy_quant` / MOSS INT8 / FP8 / NVFP4) and Dynamic VRAM
    models execute true per-region 1-Pass LoRA isolation without touching quantized base weights.
    """
    wa_mod = _import_optional_module("comfy.weight_adapter")
    wa_bypass_mod = _import_optional_module("comfy.weight_adapter.bypass")
    wa_base_mod = _import_optional_module("comfy.weight_adapter.base")
    lora_mod = comfy_lora or _import_optional_module("comfy.lora")
    lora_convert_mod = _import_optional_module("comfy.lora_convert")
    pe_mod = _import_optional_module("comfy.patcher_extension")

    manager_cls = (
        (getattr(wa_mod, "BypassInjectionManager", None) if wa_mod is not None else None)
        or (getattr(wa_bypass_mod, "BypassInjectionManager", None) if wa_bypass_mod is not None else None)
    )
    adapter_base_cls = (
        (getattr(wa_mod, "WeightAdapterBase", None) if wa_mod is not None else None)
        or (getattr(wa_base_mod, "WeightAdapterBase", None) if wa_base_mod is not None else None)
    )
    hook_group_cls = getattr(comfy_hooks, "HookGroup", None) if comfy_hooks is not None else None
    callbacks_mp = getattr(pe_mod, "CallbacksMP", None) if pe_mod is not None else None

    missing_prereqs: list[str] = []
    if not callable(manager_cls):
        missing_prereqs.append("BypassInjectionManager")
    if adapter_base_cls is None:
        missing_prereqs.append("WeightAdapterBase")
    if lora_mod is None or not callable(getattr(lora_mod, "load_lora", None)):
        missing_prereqs.append("comfy.lora.load_lora")
    if not callable(hook_group_cls):
        missing_prereqs.append("comfy.hooks.HookGroup")
    if not hasattr(model, "set_injections"):
        missing_prereqs.append("model.set_injections")
    if not (hasattr(model, "add_callback") or hasattr(model, "add_callback_with_key")):
        missing_prereqs.append("model.add_callback")
    if missing_prereqs:
        logger.debug(
            "Spatial LoRA Router: bypass hooks unavailable (missing: %s)",
            ", ".join(missing_prereqs),
        )
        return None

    has_pending = False
    for idx, item in enumerate(plan.items):
        if item.strength_model == 0.0:
            continue
        loaded = loaded_loras.get(item.lora_name)
        if not loaded:
            continue
        if loaded[0] in already_loaded_set:
            if idx < len(records):
                records[idx]["routing"] = "global_dedup"
            continue
        has_pending = True

    if not has_pending:
        return model, {}

    patched_model = model.clone() if hasattr(model, "clone") else model
    inner_model = getattr(patched_model, "model", patched_model)

    try:
        model_sd_keys = set(inner_model.state_dict().keys())
    except Exception:
        return None

    key_map: dict[str, Any] = {}
    if callable(getattr(lora_mod, "model_lora_keys_unet", None)):
        key_map = lora_mod.model_lora_keys_unet(inner_model, key_map)
    cond_stage = getattr(clip, "cond_stage_model", None) if clip is not None else None
    if cond_stage is not None and callable(getattr(lora_mod, "model_lora_keys_clip", None)):
        try:
            key_map = lora_mod.model_lora_keys_clip(cond_stage, key_map)
        except Exception:
            pass

    gated_cls = _get_gated_adapter_cls(adapter_base_cls)
    manager = manager_cls()
    try:
        add_adapter_params = inspect.signature(manager.add_adapter).parameters
    except (TypeError, ValueError):
        add_adapter_params = {}
    supports_offset_kw = "offset" in add_adapter_params
    gate_state: dict[str, Any] = {"active_box": None, "active_hook": None}
    hook_ref_to_box: dict[Any, int] = {}
    hook_groups: dict[int, Any] = {}

    for idx, item in enumerate(plan.items):
        if item.strength_model == 0.0:
            continue
        loaded = loaded_loras.get(item.lora_name)
        if not loaded:
            continue
        filename, lora_data, _sig = loaded
        if filename in already_loaded_set:
            continue

        payload = lora_support.filter_lora_for_targets(lora_data, patched_model, clip)
        if not payload:
            continue
        if lora_convert_mod is not None and callable(getattr(lora_convert_mod, "convert_lora", None)):
            payload = lora_convert_mod.convert_lora(payload)
        loaded_patches = lora_mod.load_lora(payload, key_map)
        if not isinstance(loaded_patches, dict):
            continue

        matched_for_box = 0
        for key, patch_val in loaded_patches.items():
            if isinstance(key, tuple) and len(key) >= 2 and isinstance(key[0], str):
                base_key, key_offset = key[0], key[1]
            else:
                base_key, key_offset = key, None
            if base_key not in model_sd_keys:
                continue
            adapter_obj = patch_val
            if not isinstance(adapter_obj, adapter_base_cls) and isinstance(patch_val, (tuple, list)) and patch_val:
                if isinstance(patch_val[0], adapter_base_cls):
                    adapter_obj = patch_val[0]
            if isinstance(adapter_obj, adapter_base_cls):
                gated = gated_cls(adapter_obj, idx, gate_state, item.strength_model)
                if key_offset is not None and supports_offset_kw:
                    manager.add_adapter(base_key, gated, strength=float(item.strength_model), offset=key_offset)
                else:
                    manager.add_adapter(key if key_offset is None else base_key, gated, strength=float(item.strength_model))
                matched_for_box += 1

        if matched_for_box <= 0:
            continue

        marker_hook = _instantiate_marker_hook(comfy_hooks)
        if marker_hook is None:
            logger.debug("Spatial LoRA Router: bypass hooks unavailable (could not instantiate marker hook)")
            return None
        hg = hook_group_cls()
        if callable(getattr(hg, "add", None)):
            hg.add(marker_hook)
        else:
            return None
        _apply_hook_keyframes(comfy_hooks, hg, item.start_percent, item.end_percent)
        hook_ref_to_box[getattr(marker_hook, "hook_ref", marker_hook)] = idx
        hook_groups[idx] = hg
        if idx < len(records):
            records[idx]["routing"] = "comfy_hooks_bypass"

    if not hook_groups:
        logger.debug("Spatial LoRA Router: bypass hooks skipped (no adapter keys matched model state_dict)")
        return None

    # ComfyUI's BypassInjectionManager populates self.hooks inside create_injections(),
    # so get_hook_count() MUST be checked AFTER create_injections(inner_model).
    try:
        injections = manager.create_injections(inner_model)
    except Exception as exc:
        logger.warning("Spatial LoRA Router: BypassInjectionManager.create_injections failed: %s", exc)
        return None

    get_count = getattr(manager, "get_hook_count", None)
    hook_count = get_count() if callable(get_count) else len(injections or ())
    if hook_count <= 0 or not injections:
        logger.debug("Spatial LoRA Router: bypass hooks skipped (BypassInjectionManager created 0 hooks)")
        return None

    inj_key = f"prompt_palette_spatial_bypass_{id(gate_state)}"
    patched_model.set_injections(inj_key, injections)

    def _on_apply_hooks(mp: Any, hooks: Any) -> None:
        active_box = None
        active_hook = None
        if hooks is not None:
            hook_list = getattr(hooks, "hooks", None)
            if hook_list is None and isinstance(hooks, (list, tuple, set)):
                hook_list = hooks
            for h in (hook_list or ()):
                ref = getattr(h, "hook_ref", h)
                if ref in hook_ref_to_box:
                    active_box = hook_ref_to_box[ref]
                    active_hook = h
                    break
        gate_state["active_box"] = active_box
        gate_state["active_hook"] = active_hook

    def _on_reset_gate(mp: Any, *args: Any, **kwargs: Any) -> None:
        gate_state["active_box"] = None
        gate_state["active_hook"] = None

    on_apply = getattr(callbacks_mp, "ON_APPLY_HOOKS", "on_apply_hooks") if callbacks_mp is not None else "on_apply_hooks"
    on_detach = getattr(callbacks_mp, "ON_DETACH", "on_detach_after") if callbacks_mp is not None else "on_detach_after"
    on_cleanup = getattr(callbacks_mp, "ON_CLEANUP", "on_cleanup") if callbacks_mp is not None else "on_cleanup"
    on_eject = getattr(callbacks_mp, "ON_EJECT_MODEL", "on_eject_model") if callbacks_mp is not None else "on_eject_model"

    def _reg_cb(call_type: str, fn: Callable[..., Any]) -> None:
        if callable(getattr(patched_model, "add_callback_with_key", None)):
            patched_model.add_callback_with_key(call_type, inj_key, fn)
        else:
            patched_model.add_callback(call_type, fn)

    _reg_cb(on_apply, _on_apply_hooks)
    _reg_cb(on_detach, _on_reset_gate)
    _reg_cb(on_cleanup, _on_reset_gate)
    _reg_cb(on_eject, _on_reset_gate)

    logger.info(
        "Spatial LoRA Router: activated %d quantized/bypass-safe 1-Pass spatial LoRA hook(s) via BypassInjectionManager",
        len(hook_groups),
    )
    return patched_model, hook_groups


def _build_lora_hook_group(
    comfy_hooks: Any,
    lora_data: dict[str, Any],
    model: Any,
    clip: Any,
    strength_model: float,
    *,
    start_percent: float = 0.0,
    end_percent: float = 1.0,
) -> Any | None:
    """Build a non-destructive ComfyUI `HookGroup` for one spatial box LoRA (zero global model mutation)."""
    if comfy_hooks is None or strength_model == 0.0:
        return None
    payload = lora_support.filter_lora_for_targets(lora_data, model, clip)
    if not payload:
        return None

    create_fn = comfy_hooks.create_hook_lora
    try:
        params = inspect.signature(create_fn).parameters
    except (TypeError, ValueError):
        params = {}
    if "lora" in params:
        hook_group = create_fn(lora=payload, strength_model=float(strength_model), strength_clip=0.0)
    else:
        hook_group = create_fn(payload, float(strength_model), 0.0)

    _apply_hook_keyframes(comfy_hooks, hook_group, start_percent, end_percent)
    return hook_group


def _attach_hooks(comfy_hooks: Any, conditioning: list[Any], hook_group: Any) -> list[Any]:
    if comfy_hooks is None or hook_group is None or not conditioning:
        return conditioning
    fn = comfy_hooks.set_hooks_for_conditioning
    try:
        params = inspect.signature(fn).parameters
    except (TypeError, ValueError):
        params = {}
    if "append_hooks" in params:
        return list(fn(conditioning, hook_group, append_hooks=True))
    return list(fn(conditioning, hook_group))


def _apply_conditioning_mask(
    conditioning: list[Any],
    mask_tensor: Any,
    strength: float = 1.0,
    set_area_to_bounds: bool = False,
) -> list[Any]:
    """Attach spatial mask metadata onto ComfyUI CONDITIONING entries (matches ConditioningSetMask)."""
    masked: list[Any] = []
    for entry in conditioning or []:
        if not isinstance(entry, (list, tuple)) or len(entry) < 2:
            continue
        cond_tensor, meta = entry[0], entry[1]
        next_meta = dict(meta) if isinstance(meta, dict) else {}
        next_meta["mask"] = mask_tensor
        next_meta["mask_strength"] = float(strength)
        next_meta["set_area_to_bounds"] = bool(set_area_to_bounds)
        masked.append([cond_tensor, next_meta])
    return masked


def _build_box_prompt(item: SpatialLoraItem) -> str:
    box_prompt = item.description
    if item.role == "text" and item.text:
        box_prompt = f'{box_prompt}, text "{item.text}"' if box_prompt else f'text "{item.text}"'
    return box_prompt


def _patch_box_clip(
    clip: Any,
    item: SpatialLoraItem,
    loaded: tuple[str, dict[str, Any], tuple[str, int, int]] | None,
    *,
    model: Any = None,
    clip_loader: Any = None,
    accepts_meta: bool = False,
    already_loaded: set[str] | None = None,
) -> Any:
    if clip is None or not loaded or item.strength_clip == 0.0 or not callable(clip_loader):
        return clip
    if already_loaded and loaded[0] in already_loaded:
        return clip
    _, lora_data, sig = loaded
    if not lora_support.lora_has_clip_keys(clip, lora_data):
        return clip
    payload = lora_support.filter_lora_for_targets(lora_data, model, clip)
    if not payload:
        return clip
    try:
        kwargs = {"lora_metadata": _cached_lora_metadata(sig)} if accepts_meta else {}
        _, box_clip = clip_loader(model, clip, payload, 0.0, item.strength_clip, **kwargs)
        return box_clip
    except Exception as exc:
        logger.warning("Spatial LoRA Router CLIP patch failed for %r: %s", item.lora_name, exc)
        return clip


def build_spatial_conditioning(
    clip: Any,
    plan: SpatialLoraPlan,
    mask_tensors: list[Any],
    loaded_loras: dict[str, tuple[str, dict[str, Any], tuple[str, int, int]]],
    encode_fn: Callable[[Any, str], list[Any]],
    *,
    model: Any = None,
    lora_mode: str = "auto",
    already_loaded_filenames: set[str] | None = None,
) -> list[Any] | None:
    """Encode clean global scene prompt plus spatially masked per-box CLIP LoRA conditionings."""
    if clip is None:
        return None

    combined = list(encode_fn(clip, plan.clean_prompt_json) or [])
    clip_loader = _native_lora_loader(lora_mode)
    accepts_meta = callable(clip_loader) and ("lora_metadata" in inspect.signature(clip_loader).parameters)
    already_loaded = set(already_loaded_filenames or ())

    ephemeral_clips: list[Any] = []
    try:
        for idx, item in enumerate(plan.items):
            box_prompt = _build_box_prompt(item)
            if not box_prompt:
                continue

            box_clip = _patch_box_clip(
                clip,
                item,
                loaded_loras.get(item.lora_name),
                model=model,
                clip_loader=clip_loader,
                accepts_meta=accepts_meta,
                already_loaded=already_loaded,
            )
            if box_clip is not None and box_clip is not clip:
                ephemeral_clips.append(box_clip)
            box_cond = encode_fn(box_clip, box_prompt)
            combined.extend(_apply_conditioning_mask(box_cond, mask_tensors[idx], strength=1.0))
    finally:
        release_ephemeral_patchers([getattr(c, "patcher", None) for c in ephemeral_clips])

    return combined


def build_spatial_conditioning_pair(
    clip: Any,
    plan: SpatialLoraPlan,
    mask_tensors: list[Any],
    loaded_loras: dict[str, tuple[str, dict[str, Any], tuple[str, int, int]]],
    encode_fn: Callable[[Any, str], list[Any]],
    *,
    negative_text: str = "",
    bg_mask_tensor: Any = None,
    bg_has_energy: bool = True,
    hook_groups_by_idx: dict[int, Any] | None = None,
    comfy_hooks: Any = None,
    model: Any = None,
    lora_mode: str = "auto",
    already_loaded_filenames: set[str] | None = None,
) -> tuple[list[Any] | None, list[Any] | None]:
    """Encode isolated background + per-box paired positive/negative conditionings with ComfyUI hooks."""
    if clip is None:
        return None, None

    base_pos = list(encode_fn(clip, plan.clean_prompt_json) or [])
    base_neg = list(encode_fn(clip, negative_text or "") or [])

    if bg_mask_tensor is not None and plan.bg_isolation:
        if bg_has_energy:
            combined_pos = _apply_conditioning_mask(base_pos, bg_mask_tensor, strength=1.0, set_area_to_bounds=False)
            combined_neg = _apply_conditioning_mask(base_neg, bg_mask_tensor, strength=1.0, set_area_to_bounds=False)
        else:
            combined_pos = []
            combined_neg = []
    else:
        combined_pos = list(base_pos)
        combined_neg = list(base_neg)

    clip_loader = _native_lora_loader(lora_mode)
    accepts_meta = callable(clip_loader) and ("lora_metadata" in inspect.signature(clip_loader).parameters)
    already_loaded = set(already_loaded_filenames or ())
    hooks_mod = comfy_hooks or _get_comfy_hooks()
    ephemeral_clips: list[Any] = []

    try:
        for idx, item in enumerate(plan.items):
            box_prompt = _build_box_prompt(item)
            if not box_prompt:
                continue

            box_clip = _patch_box_clip(
                clip,
                item,
                loaded_loras.get(item.lora_name),
                model=model,
                clip_loader=clip_loader,
                accepts_meta=accepts_meta,
                already_loaded=already_loaded,
            )
            if box_clip is not None and box_clip is not clip:
                ephemeral_clips.append(box_clip)

            box_pos = _apply_conditioning_mask(
                encode_fn(box_clip, box_prompt),
                mask_tensors[idx],
                strength=1.0,
                set_area_to_bounds=plan.mask_bounds,
            )

            if item.negative:
                box_neg_text = f"{negative_text}, {item.negative}" if (negative_text or "").strip() else item.negative
                box_neg_raw = encode_fn(box_clip, box_neg_text)
            elif box_clip is not clip:
                box_neg_raw = encode_fn(box_clip, negative_text or "")
            else:
                box_neg_raw = base_neg

            box_neg = _apply_conditioning_mask(
                box_neg_raw,
                mask_tensors[idx],
                strength=1.0,
                set_area_to_bounds=plan.mask_bounds,
            )

            hook_group = hook_groups_by_idx.get(idx) if hook_groups_by_idx else None
            if hook_group is not None and hooks_mod is not None:
                box_pos = _attach_hooks(hooks_mod, box_pos, hook_group)
                box_neg = _attach_hooks(hooks_mod, box_neg, hook_group)

            combined_pos.extend(box_pos)
            combined_neg.extend(box_neg)
    finally:
        release_ephemeral_patchers([getattr(c, "patcher", None) for c in ephemeral_clips])

    if not combined_pos:
        combined_pos = list(base_pos)
    if not combined_neg:
        combined_neg = list(base_neg)

    return combined_pos, combined_neg


# ---------------------------------------------------------------------------
# 4. Main Entry Points Invoked by Prompt Palette V3 Nodes
# ---------------------------------------------------------------------------

def route_spatial_loras_pair(
    prompt_text: str,
    model: Any,
    clip: Any,
    *,
    encode_fn: Callable[[Any, str], list[Any]],
    negative_text: str = "",
    lora_mode: str = "auto",
    canvas_width: int | None = None,
    canvas_height: int | None = None,
    prompt_graph: dict[str, Any] | None = None,
    already_loaded_loras: set[str] | list[str] | tuple[str, ...] | None = None,
) -> tuple[str, Any, Any, list[Any] | None, list[Any] | None, list[dict[str, Any]], dict[str, Any] | None]:
    """Route Spatial LoRA boxes using native ComfyUI hooks, Multi-Pass planning, or legacy fallback.

    Returns `(clean_encode_text, out_model, out_clip, spatial_pos_cond, spatial_neg_cond, records, plan_meta)`.
    """
    plan = extract_spatial_lora_plan(
        prompt_text,
        canvas_width=canvas_width,
        canvas_height=canvas_height,
        prompt_graph=prompt_graph,
    )
    if plan is None:
        return prompt_text, model, clip, None, None, [], None

    already_loaded_set = {str(x) for x in (already_loaded_loras or ()) if x}
    plan_meta = serialize_spatial_plan(plan, already_loaded_loras=already_loaded_set)

    if lora_mode in ("external", "strip"):
        records = [
            {
                "name": item.lora_name,
                "weight": item.strength_model,
                "model_strength": item.strength_model,
                "clip_strength": item.strength_clip,
                "source": f"spatial_box_{item.index + 1}",
                "status": "external" if lora_mode == "external" else "stripped",
                "bbox": list(item.bbox_abs),
                "feather": item.feather,
            }
            for item in plan.items
        ]
        return plan.clean_prompt_json, model, clip, None, None, records, plan_meta

    # Multi-Pass Pass 1: Keep base model & CLIP 100% free of spatial character LoRAs;
    # Regional LoRA Refiner consumes `plan_meta` via `prompt_metadata_json` in Pass 2+.
    if plan.isolation_mode == "multipass":
        catalog_names = lora_support.catalog() if (model is not None or clip is not None) else []
        records = []
        for item in plan.items:
            rec: dict[str, Any] = {
                "name": item.lora_name,
                "weight": item.strength_model,
                "model_strength": item.strength_model,
                "clip_strength": item.strength_clip,
                "effective_model_strength": 0.0,
                "effective_clip_strength": 0.0,
                "source": f"spatial_box_{item.index + 1}",
                "bbox": list(item.bbox_abs),
                "feather": item.feather,
                "denoise": item.denoise if item.denoise is not None else DEFAULT_MULTIPASS_DENOISE,
                "spatial": True,
                "routing": "multipass_pass1",
                "status": "deferred_multipass",
            }
            if catalog_names:
                filename, status = lora_support.resolve_name(item.lora_name, catalog_names)
                if filename is not None:
                    rec["filename"] = filename
                else:
                    rec["status"] = status
            records.append(rec)
        return plan.clean_prompt_json, model, clip, None, None, records, plan_meta

    catalog_names = lora_support.catalog()
    loaded_loras: dict[str, tuple[str, dict[str, Any], tuple[str, int, int]]] = {}
    records: list[dict[str, Any]] = []

    for item in plan.items:
        rec = {
            "name": item.lora_name,
            "weight": item.strength_model,
            "model_strength": item.strength_model,
            "clip_strength": item.strength_clip,
            "effective_model_strength": item.strength_model if model is not None else 0.0,
            "effective_clip_strength": item.strength_clip if clip is not None else 0.0,
            "source": f"spatial_box_{item.index + 1}",
            "bbox": list(item.bbox_abs),
            "feather": item.feather,
            "status": "pending",
        }
        if model is None and clip is None:
            rec["status"] = "text_only"
            records.append(rec)
            continue

        if item.lora_name not in loaded_loras:
            filename, status, data = load_cached_lora(item.lora_name, catalog_names)
            if filename is None or data is None:
                rec["status"] = status
                logger.warning("Spatial LoRA %r (box #%d): %s; skipped", item.lora_name, item.index + 1, status)
                records.append(rec)
                continue
            full_path = folder_paths.get_full_path("loras", filename) or filename
            loaded_loras[item.lora_name] = (filename, data, _file_signature(full_path))

        filename = loaded_loras[item.lora_name][0]
        rec.update(status="loaded", filename=filename, spatial=True)
        records.append(rec)

    mask_grids = build_exclusive_spatial_mask_grids(plan)
    mask_tensors = _grids_to_torch_masks(mask_grids)
    bg_grid = build_background_mask_grid(mask_grids)
    bg_has_energy = mask_grid_has_energy(bg_grid)
    bg_mask_tensor = _grid_to_torch_mask(bg_grid) if bg_grid else None

    comfy_hooks = _get_comfy_hooks()
    if comfy_hooks is not None and model is not None:
        if _model_requires_bypass_hooks(model, lora_mode):
            bypass_result = _build_bypass_spatial_hooks(
                model,
                clip,
                plan,
                loaded_loras,
                comfy_hooks,
                already_loaded_set,
                records,
            )
            if bypass_result is not None:
                bypass_model, hook_groups = bypass_result
                spatial_pos, spatial_neg = build_spatial_conditioning_pair(
                    clip,
                    plan,
                    mask_tensors,
                    loaded_loras,
                    encode_fn,
                    negative_text=negative_text,
                    bg_mask_tensor=bg_mask_tensor,
                    bg_has_energy=bg_has_energy,
                    hook_groups_by_idx=hook_groups,
                    comfy_hooks=comfy_hooks,
                    model=bypass_model,
                    lora_mode=lora_mode,
                    already_loaded_filenames=already_loaded_set,
                )
                return plan.clean_prompt_json, bypass_model, clip, spatial_pos, spatial_neg, records, plan_meta

            # Do NOT fall through to comfy.hooks.create_hook_lora (WeightHook), which calls
            # set_weight(..., inplace_update=True) and triggers AssertionError on MixedPrecisionOps /
            # comfy_quant models. Fall back cleanly to native model loading + paired spatial masks.
            logger.warning(
                "Spatial LoRA Router: quantized/dynamic model detected but BypassInjectionManager hooks "
                "could not be attached; falling back to native LoRA loading + spatially masked conditioning "
                "(use Multi-Pass mode for strict per-character isolation)."
            )
            routing_by_idx: dict[int, str] = {}
            patched_model = apply_spatial_model_loras(
                model,
                plan,
                mask_tensors,
                loaded_loras,
                clip=clip,
                lora_mode=lora_mode,
                already_loaded_filenames=already_loaded_set,
                routing_out=routing_by_idx,
            )
            for idx, rec in enumerate(records):
                if idx in routing_by_idx:
                    rec["routing"] = routing_by_idx[idx]
            spatial_pos, spatial_neg = build_spatial_conditioning_pair(
                clip,
                plan,
                mask_tensors,
                loaded_loras,
                encode_fn,
                negative_text=negative_text,
                bg_mask_tensor=bg_mask_tensor,
                bg_has_energy=bg_has_energy,
                hook_groups_by_idx=None,
                comfy_hooks=None,
                model=patched_model,
                lora_mode=lora_mode,
                already_loaded_filenames=already_loaded_set,
            )
            return plan.clean_prompt_json, patched_model, clip, spatial_pos, spatial_neg, records, plan_meta

        hook_groups: dict[int, Any] = {}
        for idx, item in enumerate(plan.items):
            if item.strength_model == 0.0:
                continue
            loaded = loaded_loras.get(item.lora_name)
            if not loaded:
                continue
            filename, lora_data, _sig = loaded
            if filename in already_loaded_set:
                if idx < len(records):
                    records[idx]["routing"] = "global_dedup"
                continue
            hg = _build_lora_hook_group(
                comfy_hooks,
                lora_data,
                model,
                clip,
                item.strength_model,
                start_percent=item.start_percent,
                end_percent=item.end_percent,
            )
            if hg is not None:
                hook_groups[idx] = hg
                if idx < len(records):
                    records[idx]["routing"] = "comfy_hooks"

        spatial_pos, spatial_neg = build_spatial_conditioning_pair(
            clip,
            plan,
            mask_tensors,
            loaded_loras,
            encode_fn,
            negative_text=negative_text,
            bg_mask_tensor=bg_mask_tensor,
            bg_has_energy=bg_has_energy,
            hook_groups_by_idx=hook_groups,
            comfy_hooks=comfy_hooks,
            model=model,
            lora_mode=lora_mode,
            already_loaded_filenames=already_loaded_set,
        )
        return plan.clean_prompt_json, model, clip, spatial_pos, spatial_neg, records, plan_meta

    routing_by_idx: dict[int, str] = {}
    patched_model = apply_spatial_model_loras(
        model,
        plan,
        mask_tensors,
        loaded_loras,
        clip=clip,
        lora_mode=lora_mode,
        already_loaded_filenames=already_loaded_set,
        routing_out=routing_by_idx,
    )
    for idx, rec in enumerate(records):
        if idx in routing_by_idx:
            rec["routing"] = routing_by_idx[idx]

    spatial_cond = build_spatial_conditioning(
        clip,
        plan,
        mask_tensors,
        loaded_loras,
        encode_fn,
        model=patched_model,
        lora_mode=lora_mode,
        already_loaded_filenames=already_loaded_set,
    )

    return plan.clean_prompt_json, patched_model, clip, spatial_cond, None, records, plan_meta


def route_spatial_loras(
    prompt_text: str,
    model: Any,
    clip: Any,
    *,
    encode_fn: Callable[[Any, str], list[Any]],
    lora_mode: str = "auto",
    canvas_width: int | None = None,
    canvas_height: int | None = None,
    prompt_graph: dict[str, Any] | None = None,
    already_loaded_loras: set[str] | list[str] | tuple[str, ...] | None = None,
) -> tuple[str, Any, Any, list[Any] | None, list[dict[str, Any]]]:
    """Backward-compatible 5-tuple wrapper around `route_spatial_loras_pair`."""
    clean_text, out_model, out_clip, spatial_pos, _spatial_neg, records, _plan_meta = route_spatial_loras_pair(
        prompt_text,
        model,
        clip,
        encode_fn=encode_fn,
        lora_mode=lora_mode,
        canvas_width=canvas_width,
        canvas_height=canvas_height,
        prompt_graph=prompt_graph,
        already_loaded_loras=already_loaded_loras,
    )
    return clean_text, out_model, out_clip, spatial_pos, records
