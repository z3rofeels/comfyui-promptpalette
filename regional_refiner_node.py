"""Regional LoRA Refiner (Multi-Pass) for Prompt Palette (ComfyUI V3).

Implements Multi-Pass Regional Inpainting to completely eliminate character/style LoRA
bleeding across bounding boxes (especially on DiT architectures like MOSS-Image,
Flux.2, Qwen-Image, SD3, and Anima):

- Pass 1 (upstream): Generate the base composition with zero spatial character LoRAs
  loaded (`spatial_lora.mode = "multipass"`), relying on MOSS BBox layout + descriptions.
- Pass 2+ (this node): Sequentially refine each character/object region using a
  feathered, core-exclusive `noise_mask` (or external YOLO/SAM `region_masks`) at
  `0.45-0.65` denoise with ONLY that single region's LoRA loaded onto a fresh model
  clone per pass.
"""

from __future__ import annotations

import importlib
import inspect
import json
import logging
import math
import sys
from typing import Any, Callable

import comfy.sd
import folder_paths

from . import lora_support
from . import spatial_lora_router
from .comfy_compat import io

try:
    import comfy.samplers as comfy_samplers
except ImportError:  # pragma: no cover - outside ComfyUI runtime
    comfy_samplers = None

try:
    import torch
    import torch.nn.functional as F
except ImportError:  # pragma: no cover - outside ComfyUI runtime
    torch = None
    F = None

logger = logging.getLogger(__name__)

_DEFAULT_SAMPLERS = (
    "euler",
    "euler_cfg_pp",
    "euler_ancestral",
    "heun",
    "dpm_2",
    "dpm_2_ancestral",
    "lms",
    "dpmpp_2s_ancestral",
    "dpmpp_2m",
    "dpmpp_2m_sde",
    "ddim",
    "uni_pc",
)
_DEFAULT_SCHEDULERS = (
    "normal",
    "karras",
    "exponential",
    "sgm_uniform",
    "simple",
    "ddim_uniform",
    "beta",
)


def _available_samplers() -> list[str]:
    ks = getattr(comfy_samplers, "KSampler", None) if comfy_samplers is not None else None
    samplers = getattr(ks, "SAMPLERS", None)
    if samplers:
        return list(samplers)
    return list(_DEFAULT_SAMPLERS)


def _available_schedulers() -> list[str]:
    ks = getattr(comfy_samplers, "KSampler", None) if comfy_samplers is not None else None
    schedulers = getattr(ks, "SCHEDULERS", None)
    if schedulers:
        return list(schedulers)
    return list(_DEFAULT_SCHEDULERS)


def _resolve_common_ksampler() -> Callable[..., Any]:
    mod = sys.modules.get("nodes")
    if mod is not None and callable(getattr(mod, "common_ksampler", None)):
        return mod.common_ksampler
    try:
        mod = importlib.import_module("nodes")
        if callable(getattr(mod, "common_ksampler", None)):
            return mod.common_ksampler
    except Exception:
        pass
    raise RuntimeError(
        "ComfyUI's root `nodes.common_ksampler` is unavailable in this runtime."
    )


def _default_encode(clip: Any, text: str) -> list[Any]:
    tokens = clip.tokenize(text)
    scheduled = getattr(clip, "encode_from_tokens_scheduled", None)
    if callable(scheduled):
        return scheduled(tokens)
    cond, pooled = clip.encode_from_tokens(tokens, return_pooled=True)
    extras = {} if pooled is None else {"pooled_output": pooled}
    return [[cond, extras]]


def _extract_base_negative_text(payload: Any) -> str | None:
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
    if isinstance(payload.get("encoded_negative_prompt"), str):
        return payload["encoded_negative_prompt"]
    extra = payload.get("extra")
    if isinstance(extra, dict) and isinstance(extra.get("encoded_negative_prompt"), str):
        return extra["encoded_negative_prompt"]
    if isinstance(payload.get("negative_prompt"), str):
        return payload["negative_prompt"]
    return None


def _latent_spatial_shape(latent: Any) -> tuple[int | None, int | None]:
    if not isinstance(latent, dict):
        return None, None
    samples = latent.get("samples")
    shape = getattr(samples, "shape", None)
    if shape is not None and len(shape) >= 2:
        h = int(shape[-2])
        w = int(shape[-1])
        if h >= 4 and w >= 4:
            return h, w
    return None, None


def _feather_torch_mask(mask_tensor: Any, feather_ratio: float) -> Any:
    if torch is None or F is None or not hasattr(mask_tensor, "shape"):
        return mask_tensor
    m = mask_tensor.float()
    if m.ndim == 2:
        m = m.unsqueeze(0)
    f = max(0.0, min(0.5, float(feather_ratio or 0.0)))
    if f <= 0.005:
        return m.clamp(0.0, 1.0)
    h, w = int(m.shape[-2]), int(m.shape[-1])
    k = max(3, int(round(min(h, w) * f * 0.5)) | 1)
    k = min(k, 31)
    pad = k // 2
    blurred = F.avg_pool2d(m.unsqueeze(0), kernel_size=k, stride=1, padding=pad).squeeze(0)
    return blurred.clamp(0.0, 1.0)


def _slice_external_mask(region_masks: Any, idx: int, feather_override: float) -> Any | None:
    if region_masks is None:
        return None
    if torch is not None and hasattr(region_masks, "ndim"):
        if region_masks.ndim == 2:
            if idx != 0:
                return None
            sliced = region_masks.unsqueeze(0)
        elif region_masks.ndim >= 3:
            if idx >= int(region_masks.shape[0]):
                return None
            sliced = region_masks[idx : idx + 1]
            if sliced.ndim > 3:
                sliced = sliced.reshape(1, sliced.shape[-2], sliced.shape[-1])
        else:
            return None
        return _feather_torch_mask(sliced, feather_override)
    if isinstance(region_masks, (list, tuple)) and idx < len(region_masks):
        return region_masks[idx]
    return None


def _empty_mask_output() -> Any:
    if torch is not None:
        return torch.zeros((1, 64, 64), dtype=torch.float32)
    return [[[0.0] * 64 for _ in range(64)]]


def _stack_mask_outputs(masks: list[Any]) -> Any:
    if not masks:
        return _empty_mask_output()
    if torch is not None and all(hasattr(m, "shape") for m in masks):
        normed = []
        for m in masks:
            t = m.float()
            if t.ndim == 2:
                t = t.unsqueeze(0)
            normed.append(t)
        target_hw = normed[0].shape[-2:]
        aligned = []
        for t in normed:
            if t.shape[-2:] != target_hw and F is not None:
                t = F.interpolate(t.unsqueeze(0), size=target_hw, mode="bilinear", align_corners=False).squeeze(0)
            aligned.append(t)
        return torch.cat(aligned, dim=0)
    return masks


def _safe_int(value: Any, default: int, lo: int, hi: int) -> int:
    if isinstance(value, bool):
        return default
    try:
        num = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(num):
        return default
    return max(lo, min(hi, int(round(num))))


def _safe_float(value: Any, default: float, lo: float, hi: float) -> float:
    if isinstance(value, bool):
        return default
    try:
        num = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(num):
        return default
    return max(lo, min(hi, num))


def _safe_choice(value: Any, allowed: list[str], default: str) -> str:
    if isinstance(value, str) and value in allowed:
        return value
    if default in allowed:
        return default
    return allowed[0] if allowed else default


def run_regional_refinement(
    model: Any,
    clip: Any,
    latent: dict[str, Any],
    negative: list[Any],
    prompt_metadata_json: Any,
    *,
    seed: int = 0,
    steps: int = 20,
    cfg: float = 3.0,
    sampler_name: str = "euler",
    scheduler: str = "simple",
    denoise: float = 0.55,
    mask_padding: float = 0.06,
    feather_override: float = 0.0,
    include_scene_context: bool = True,
    lora_mode: str = "auto",
    region_masks: Any = None,
    sampler_fn: Callable[..., Any] | None = None,
    encode_fn: Callable[[Any, str], list[Any]] | None = None,
) -> tuple[dict[str, Any], Any, list[dict[str, Any]]]:
    """Execute sequential single-LoRA masked refinement passes over a Pass-1 latent."""
    current_latent = dict(latent) if isinstance(latent, dict) else {"samples": latent}
    current_latent.pop("noise_mask", None)

    plan = spatial_lora_router.deserialize_spatial_plan(prompt_metadata_json)
    if plan is None or not plan.items:
        return current_latent, _empty_mask_output(), []

    safe_seed = _safe_int(seed, 0, 0, 0xFFFFFFFFFFFFFFFF)
    safe_steps = _safe_int(steps, 20, 1, 200)
    safe_cfg = _safe_float(cfg, 3.0, 0.0, 30.0)
    safe_sampler = _safe_choice(sampler_name, _available_samplers(), "euler")
    safe_scheduler = _safe_choice(scheduler, _available_schedulers(), "simple")
    global_denoise = _safe_float(denoise, 0.55, 0.0, 1.0)
    safe_mask_padding = _safe_float(mask_padding, 0.06, 0.0, 0.35)
    safe_feather_override = _safe_float(feather_override, 0.0, 0.0, 0.5)
    safe_include_scene = bool(include_scene_context)
    safe_lora_mode = _safe_choice(lora_mode, ["auto", "bypass"], "auto")

    if global_denoise <= 0.0 and all((it.denoise or 0.0) <= 0.0 for it in plan.items):
        return current_latent, _empty_mask_output(), []

    ksampler = sampler_fn or _resolve_common_ksampler()
    encoder = encode_fn or _default_encode
    already_loaded = spatial_lora_router.extract_already_loaded_loras(prompt_metadata_json)
    base_neg_text = _extract_base_negative_text(prompt_metadata_json)

    lat_h, lat_w = _latent_spatial_shape(current_latent)
    mask_grids = spatial_lora_router.build_exclusive_spatial_mask_grids(
        plan,
        mask_h=lat_h,
        mask_w=lat_w,
        padding=safe_mask_padding,
        strict_separation=plan.strict_separation,
        feather_override=safe_feather_override,
    )
    mask_tensors = spatial_lora_router._grids_to_torch_masks(mask_grids)

    loader = (
        getattr(comfy.sd, "load_bypass_lora_for_models", None)
        if safe_lora_mode == "bypass"
        else getattr(comfy.sd, "load_lora_for_models", None)
    )
    if safe_lora_mode == "bypass" and loader is None:
        raise RuntimeError(
            "This ComfyUI version has no native bypass LoRA loader. Choose Auto."
        )
    accepts_meta = callable(loader) and ("lora_metadata" in inspect.signature(loader).parameters)

    catalog_names = lora_support.catalog()
    used_masks: list[Any] = []
    pass_logs: list[dict[str, Any]] = []
    ephemeral_models: list[Any] = []
    ephemeral_clips: list[Any] = []

    try:
        for idx, item in enumerate(plan.items):
            pass_denoise = float(item.denoise) if item.denoise is not None else global_denoise
            pass_denoise = max(0.0, min(1.0, pass_denoise))
            if pass_denoise <= 0.0:
                pass_logs.append({
                    "pass": idx + 1,
                    "box_index": item.index + 1,
                    "lora": item.lora_name,
                    "status": "skipped_zero_denoise",
                })
                continue
            if item.strength_model == 0.0 and item.strength_clip == 0.0:
                pass_logs.append({
                    "pass": idx + 1,
                    "box_index": item.index + 1,
                    "lora": item.lora_name,
                    "status": "skipped_zero_strength",
                })
                continue

            filename, status, lora_data = spatial_lora_router.load_cached_lora(item.lora_name, catalog_names)
            if filename is None or lora_data is None:
                logger.warning("Regional LoRA Refiner pass %d (%r): %s; skipped", idx + 1, item.lora_name, status)
                pass_logs.append({
                    "pass": idx + 1,
                    "box_index": item.index + 1,
                    "lora": item.lora_name,
                    "status": status,
                })
                continue

            ext_mask = _slice_external_mask(region_masks, idx, safe_feather_override)
            item_mask = ext_mask if ext_mask is not None else mask_tensors[idx]
            used_masks.append(item_mask)

            # Reuse caller's base `model` and `clip` directly unless this pass actually patches them.
            # Cloning `clip` when `strength_clip == 0` (the common case for MOSS/DiT LoRAs) registers
            # a short-lived `LoadedModel` clone pointing at the shared `MOSSImageTEModel_`, triggering
            # `LoadedModel.is_dead()` GC stalls and false memory-leak warnings once the pass exits.
            box_model = model
            box_clip = clip

            loaded_isolated = False
            if filename not in already_loaded and callable(loader):
                payload = lora_support.filter_lora_for_targets(lora_data, model, clip)
                if payload:
                    needs_clip_patch = (
                        clip is not None
                        and item.strength_clip != 0.0
                        and lora_support.lora_has_clip_keys(clip, lora_data)
                    )
                    sc = item.strength_clip if needs_clip_patch else 0.0
                    full_path = folder_paths.get_full_path("loras", filename) or filename
                    sig = spatial_lora_router._file_signature(full_path)
                    kwargs = {"lora_metadata": spatial_lora_router._cached_lora_metadata(sig)} if accepts_meta else {}
                    loaded_model, loaded_clip = loader(model, clip, payload, item.strength_model, sc, **kwargs)
                    if item.strength_model != 0.0 and loaded_model is not None:
                        box_model = loaded_model
                        if box_model is not model:
                            ephemeral_models.append(box_model)
                    if needs_clip_patch and loaded_clip is not None:
                        box_clip = loaded_clip
                        if box_clip is not clip:
                            ephemeral_clips.append(box_clip)
                    loaded_isolated = True

            box_desc = item.description
            if item.role == "text" and item.text:
                box_desc = f'{box_desc}, text "{item.text}"' if box_desc else f'text "{item.text}"'
            if safe_include_scene:
                scene_ctx = spatial_lora_router.extract_clean_scene_context(plan, idx)
                box_prompt = f"{scene_ctx}, {box_desc}" if (scene_ctx and box_desc) else (box_desc or scene_ctx)
            else:
                box_prompt = box_desc

            box_pos = encoder(box_clip, box_prompt)
            if item.negative:
                neg_combined = f"{base_neg_text}, {item.negative}" if (base_neg_text or "").strip() else item.negative
                box_neg = encoder(box_clip, neg_combined)
            elif box_clip is not clip and base_neg_text is not None and box_clip is not None:
                box_neg = encoder(box_clip, base_neg_text)
            else:
                box_neg = negative

            pass_latent = {**current_latent, "noise_mask": item_mask}
            pass_seed = (safe_seed + idx + 1) & 0xFFFFFFFFFFFFFFFF
            sampled = ksampler(
                box_model,
                pass_seed,
                safe_steps,
                safe_cfg,
                safe_sampler,
                safe_scheduler,
                box_pos,
                box_neg,
                pass_latent,
                denoise=pass_denoise,
            )
            next_latent = sampled[0] if isinstance(sampled, (tuple, list)) else sampled
            if isinstance(next_latent, dict):
                current_latent = dict(next_latent)
            current_latent.pop("noise_mask", None)

            pass_logs.append({
                "pass": idx + 1,
                "box_index": item.index + 1,
                "lora": filename,
                "strength_model": item.strength_model,
                "strength_clip": item.strength_clip,
                "denoise": pass_denoise,
                "seed": pass_seed,
                "mask_source": "external" if ext_mask is not None else "bbox",
                "isolated_lora_loaded": loaded_isolated,
                "status": "refined",
            })
    finally:
        patchers_to_release = [
            *(getattr(c, "patcher", None) for c in ephemeral_clips),
            *ephemeral_models,
        ]
        spatial_lora_router.release_ephemeral_patchers(patchers_to_release)
        ephemeral_clips.clear()
        ephemeral_models.clear()

    return current_latent, _stack_mask_outputs(used_masks), pass_logs


class _StandaloneRefinerV3Node(io.ComfyNode):
    """Isolated V3 schema cache base for standalone utility nodes."""

    _SCHEMA_CACHE_FIELDS = (
        "_DESCRIPTION",
        "_CATEGORY",
        "_EXPERIMENTAL",
        "_DEPRECATED",
        "_DEV_ONLY",
        "_API_NODE",
        "_OUTPUT_NODE",
        "_HAS_INTERMEDIATE_OUTPUT",
        "_INPUT_IS_LIST",
        "_OUTPUT_IS_LIST",
        "_RETURN_TYPES",
        "_RETURN_NAMES",
        "_OUTPUT_TOOLTIPS",
        "_NOT_IDEMPOTENT",
        "_ACCEPT_ALL_INPUTS",
    )

    def __init_subclass__(cls, **kwargs):
        super().__init_subclass__(**kwargs)
        for field in cls._SCHEMA_CACHE_FIELDS:
            try:
                setattr(cls, field, None)
            except AttributeError:
                return


class PromptPaletteRegionalRefiner(_StandaloneRefinerV3Node):
    """Multi-Pass Regional LoRA Refiner for zero-bleed multi-character generation."""

    @classmethod
    def define_schema(cls) -> io.Schema:
        samplers = _available_samplers()
        schedulers = _available_schedulers()
        return io.Schema(
            node_id="PromptPaletteRegionalRefiner",
            display_name="Regional LoRA Refiner (Multi-Pass)",
            category="PromptPalette",
            is_output_node=False,
            description=(
                "Multi-Pass Regional Inpainting Refiner (by z3rofeels): takes a Pass-1 "
                "base latent generated without character LoRAs and runs an isolated "
                "KSampler pass per bounding box (0.45–0.65 denoise) with ONLY that "
                "character's LoRA loaded and a feathered latent noise_mask (or optional "
                "YOLO/SAM region_masks), completely eliminating face/identity bleeding."
            ),
            inputs=[
                io.Model.Input(
                    "model",
                    display_name="Model (base)",
                    tooltip="Clean Pass-1 model from Prompt Palette (without spatial character LoRAs baked in).",
                ),
                io.Clip.Input(
                    "clip",
                    display_name="CLIP (base)",
                    tooltip="Clean Pass-1 CLIP from Prompt Palette.",
                ),
                io.Latent.Input(
                    "latent",
                    display_name="Base latent (Pass 1)",
                    tooltip="Latent image produced by the Pass-1 KSampler.",
                ),
                io.Conditioning.Input(
                    "negative",
                    display_name="Negative conditioning",
                    tooltip="Base negative conditioning from Prompt Palette.",
                ),
                io.String.Input(
                    "prompt_metadata_json",
                    display_name="Prompt metadata / MOSS JSON",
                    tooltip="Wire `Prompt metadata (JSON)` (or MOSS JSON Prompt) from Prompt Palette.",
                    force_input=True,
                    default="",
                ),
                io.Int.Input(
                    "seed",
                    display_name="Seed",
                    tooltip="Base seed; each character pass increments by +1 for crisp local variation.",
                    default=0,
                    min=0,
                    max=0xFFFFFFFFFFFFFFFF,
                    control_after_generate=True,
                ),
                io.Int.Input(
                    "steps",
                    display_name="Steps",
                    tooltip="Total scheduler steps for each regional refinement pass (effective steps = steps * denoise).",
                    default=20,
                    min=1,
                    max=200,
                ),
                io.Float.Input(
                    "cfg",
                    display_name="CFG",
                    tooltip="Classifier-free guidance scale during refinement passes.",
                    default=3.0,
                    min=0.0,
                    max=30.0,
                    step=0.1,
                ),
                io.Combo.Input(
                    "sampler_name",
                    display_name="Sampler",
                    options=samplers,
                    default="euler" if "euler" in samplers else samplers[0],
                ),
                io.Combo.Input(
                    "scheduler",
                    display_name="Scheduler",
                    options=schedulers,
                    default="simple" if "simple" in schedulers else schedulers[0],
                ),
                io.Float.Input(
                    "denoise",
                    display_name="Denoise",
                    tooltip="Default per-character inpaint denoise (0.45–0.65 recommended). Per-box `denoise` overrides this.",
                    default=0.55,
                    min=0.0,
                    max=1.0,
                    step=0.05,
                ),
                io.Float.Input(
                    "mask_padding",
                    display_name="Mask padding",
                    tooltip="Expand each BBox mask outward in normalized canvas units for softer edge blending.",
                    optional=True,
                    default=0.06,
                    min=0.0,
                    max=0.35,
                    step=0.01,
                ),
                io.Float.Input(
                    "feather_override",
                    display_name="Feather override",
                    tooltip="Optional mask feather override (0 uses each box's configured Strict/Natural/Soft feather).",
                    optional=True,
                    default=0.0,
                    min=0.0,
                    max=0.5,
                    step=0.01,
                ),
                io.Boolean.Input(
                    "include_scene_context",
                    display_name="Include scene lighting",
                    tooltip="Prefix each region prompt with sanitized lighting/atmosphere from summary.caption (excluding other characters).",
                    optional=True,
                    default=True,
                ),
                io.Combo.Input(
                    "lora_mode",
                    display_name="LoRA execution",
                    options=["auto", "bypass"],
                    optional=True,
                    default="auto",
                ),
                io.Mask.Input(
                    "region_masks",
                    display_name="Region masks (YOLO/SAM)",
                    tooltip="Optional external segmentation MASK batch [N, H, W] mapped 1:1 to spatial LoRA boxes.",
                    optional=True,
                ),
            ],
            outputs=[
                io.Latent.Output(
                    "latent",
                    display_name="Refined latent",
                    tooltip="Final latent after sequential per-character LoRA refinement passes.",
                ),
                io.Mask.Output(
                    "region_masks_out",
                    display_name="Region masks (preview)",
                    tooltip="Feathered masks used for each refinement pass.",
                ),
                io.String.Output(
                    "refinement_log",
                    display_name="Refinement log (JSON)",
                    tooltip="Per-pass isolation log (LoRA loaded, denoise, seed, mask source).",
                ),
            ],
        )

    @classmethod
    def execute(
        cls,
        model,
        clip,
        latent,
        negative,
        prompt_metadata_json="",
        seed=0,
        steps=20,
        cfg=3.0,
        sampler_name="euler",
        scheduler="simple",
        denoise=0.55,
        mask_padding=0.06,
        feather_override=0.0,
        include_scene_context=True,
        lora_mode="auto",
        region_masks=None,
    ):
        refined_latent, masks_out, log_entries = run_regional_refinement(
            model,
            clip,
            latent,
            negative,
            prompt_metadata_json,
            seed=seed,
            steps=steps,
            cfg=cfg,
            sampler_name=sampler_name,
            scheduler=scheduler,
            denoise=denoise,
            mask_padding=mask_padding,
            feather_override=feather_override,
            include_scene_context=include_scene_context,
            lora_mode=lora_mode,
            region_masks=region_masks,
        )
        return io.NodeOutput(
            refined_latent,
            masks_out,
            json.dumps(log_entries, ensure_ascii=False),
        )
