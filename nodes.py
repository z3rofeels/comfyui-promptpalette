from .relationships import runtime_config, prepare as prepare_relationships, ensure_participation, reject_unsafe_runtime, field_constraints
from .workspace_generation import WorkspaceGeneration, active_runtime, merge_variables, read_runtime_variables, runtime_changes
from .prompt_exploration import read_prepared_batch
import json
import math
import re
import random
import logging
from .json_literals import JsonLiterals
from . import lora_support
from . import spatial_lora_router

from .comfy_compat import io

from .wildcard_index import get_index
from .wildcard_resolver import WildcardResolver
from .positive_antonyms import apply_positive_antonyms, enabled_flag, protected_span_end
from .clip_tokenizer import clip_counting_applies, count_clip_tokens
from .prompt_metadata import (
    build_prompt_metadata, compact_json, compose_source_prompt, publish_prompt_metadata,
)

logger = logging.getLogger(__name__)

UINT64_MAX = 0xFFFFFFFFFFFFFFFF


def _coerce_int(value, default=0):
    if isinstance(value, bool):
        return default
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value) if math.isfinite(value) and value.is_integer() else default
    if isinstance(value, str) and re.fullmatch(r"[+-]?\d+", value.strip()):
        try:
            return int(value.strip())
        except (ValueError, OverflowError):
            return default
    return default


def _coerce_uint64(value, default=0):
    parsed = _coerce_int(value, default)
    return max(0, min(parsed, UINT64_MAX))


def _coerce_text(value):
    return value if isinstance(value, str) else "" if value is None else str(value)


def _coerce_choice(value, choices, default):
    return value if isinstance(value, str) and value in choices else default

_DYNAMIC_PROMPT_RE = re.compile(
    r"__(?:[+\-*%~@][A-Za-z0-9_\-/*]+|[A-Za-z0-9_\-/]+\([^()]*\))__"
    # Match the opening marker too: nested choices can hide the outer mode
    # from a complete-flat-group regex, although runtime still advances it.
    r"|\{[+\-*%~@]"
)


def _prompt_uses_runtime_sequence(*values):
    for value in values:
        protected = JsonLiterals().protect(_coerce_text(value))
        # Match the resolver's full-line comment semantics without inspecting JSON text.
        active = "\n".join(line for line in protected.split("\n") if not line.lstrip().startswith("#"))
        if _DYNAMIC_PROMPT_RE.search(active):
            return True
    return False


class ByPassTypeTuple(tuple):
    """Dynamic output types for field sockets beyond standard outputs."""

    def __iter__(self):
        for item in super().__iter__():
            yield item
        while True:
            yield "STRING"

    def __getitem__(self, index):
        if isinstance(index, int) and index >= len(self):
            return "STRING"
        return super().__getitem__(index)


class ByPassListTuple(tuple):
    """Dynamic output list flag for field sockets on combinatorial nodes."""

    def __iter__(self):
        for item in super().__iter__():
            yield item
        while True:
            yield True

    def __getitem__(self, index):
        if isinstance(index, int) and index >= len(self):
            return True
        return super().__getitem__(index)


class ByPassFalseTuple(tuple):
    """Dynamic output list flag for field sockets on single-prompt nodes."""

    def __iter__(self):
        for item in super().__iter__():
            yield item
        while True:
            yield False

    def __getitem__(self, index):
        if isinstance(index, int) and index >= len(self):
            return False
        return super().__getitem__(index)


class FlexibleOptionalInputType(dict):
    """Accepts any dynamic field_in_* input without rejecting defined optional inputs."""

    def __init__(self, default_type="STRING", data=None):
        super().__init__(data or {})
        self.default_type = default_type

    def __getitem__(self, key):
        if dict.__contains__(self, key):
            return super().__getitem__(key)
        return (self.default_type, {})

    def __contains__(self, key):
        return True


class PromptPaletteV3Node(io.ComfyNode):
    """Base for Prompt Palette V3 nodes with isolated ComfyUI schema caches.

    ComfyUI currently stores V3 compatibility metadata as plain class attributes
    and guards schema population with ``is None``. A subclass can therefore
    inherit a parent's already-populated cache. Give every concrete Prompt
    Palette node its own fresh cache sentinels at class creation time.
    """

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
                # ComfyUI (>= 0.37) re-creates node classes through a
                # metaclass whose __setattr__ is locked (e.g. the
                # "...Clone" class it builds at execution time). Those
                # classes already carry the cache values copied from the
                # unlocked clone, so there is nothing left to reset.
                return

    @classmethod
    def GET_SCHEMA(cls):
        schema = super().GET_SCHEMA()
        accept_all = bool(getattr(schema, "accept_all_inputs", False))
        if accept_all:
            if cls._RETURN_TYPES is not None and not isinstance(cls._RETURN_TYPES, ByPassTypeTuple):
                cls._RETURN_TYPES = ByPassTypeTuple(cls._RETURN_TYPES)
            if cls._RETURN_NAMES is not None and not isinstance(cls._RETURN_NAMES, ByPassTypeTuple):
                cls._RETURN_NAMES = ByPassTypeTuple(cls._RETURN_NAMES)
            if cls._OUTPUT_IS_LIST is not None:
                if cls.__name__ == "PromptPaletteCombinatorial":
                    if not isinstance(cls._OUTPUT_IS_LIST, ByPassListTuple):
                        cls._OUTPUT_IS_LIST = ByPassListTuple(cls._OUTPUT_IS_LIST)
                else:
                    if not isinstance(cls._OUTPUT_IS_LIST, ByPassFalseTuple):
                        cls._OUTPUT_IS_LIST = ByPassFalseTuple(cls._OUTPUT_IS_LIST)
            cls._ACCEPT_ALL_INPUTS = True
        else:
            cls._ACCEPT_ALL_INPUTS = False
        return schema

    @classmethod
    def INPUT_TYPES(cls):
        res = super().INPUT_TYPES()
        if cls._ACCEPT_ALL_INPUTS and isinstance(res, dict) and "optional" in res and not isinstance(res["optional"], FlexibleOptionalInputType):
            res["optional"] = FlexibleOptionalInputType("STRING", res["optional"])
        return res

class PromptPaletteEditor(PromptPaletteV3Node):

    @classmethod
    def define_schema(cls) -> io.Schema:
        return io.Schema(

            node_id="PromptPaletteEditor",
            display_name="Prompt Palette",
            category="PromptPalette",
            accept_all_inputs=True,
            description=(
                "Prompt Palette (by z3rofeels): a wildcard-aware prompt box that "
                "doubles as an active CLIP encoder. Resolves __wildcard__ syntax "
                "plus optional prefix/suffix/negative text, then - depending on "
                "which of the optional CLIP/MODEL sockets are connected - either "
                "outputs plain resolved text or fully encodes it into "
                "CONDITIONING, loading any <lora:name:weight> tags along the "
                "way if MODEL is also wired in. Also reports the resolved "
                "prompt's real CLIP-L token count."
            ),
            inputs=[
                io.String.Input(
                    "text",
                    display_name="Prompt",
                    tooltip="Wildcard-aware source prompt edited in Prompt Palette.",
                    multiline=True,
                    default="",
                    dynamic_prompts=False,
                ),
                io.Int.Input(
                    "seed",
                    display_name="Seed",
                    tooltip="Seed used for deterministic wildcard resolution.",
                    default=0,
                    min=0,
                    max=0xFFFFFFFFFFFFFFFF,
                ),
                io.Combo.Input(
                    "processing_mode",
                    display_name="Processing mode",
                    tooltip="Resolve the prompt as one block or resolve each line independently.",
                    options=["entire text as one", "line by line"],
                    default="entire text as one",
                ),

                io.Clip.Input(
                    "clip",
                    display_name="CLIP",
                    tooltip="Optional CLIP input used to encode the resolved positive and negative prompts.",
                    optional=True,
                ),
                io.Model.Input(
                    "model",
                    display_name="Model",
                    tooltip="Optional model input for prompt LoRAs, with or without CLIP.",
                    optional=True,
                ),
                io.String.Input(
                    "prompt_prefix",
                    display_name="Prompt prefix",
                    tooltip="External wildcard-aware text prepended to the prompt.",
                    optional=True,
                    force_input=True,
                    default="",
                ),
                io.String.Input(
                    "prompt_suffix",
                    display_name="Prompt suffix",
                    tooltip="External wildcard-aware text appended to the prompt.",
                    optional=True,
                    force_input=True,
                    default="",
                ),
                io.String.Input(
                    "enhancer_override",
                    display_name="LLM / enhancer override",
                    tooltip="A non-empty value replaces the resolved positive prompt.",
                    optional=True,
                    force_input=True,
                    default="",
                ),
                io.Int.Input(
                    "external_seed",
                    display_name="External seed",
                    tooltip="Optional external seed that takes precedence over the node's Seed control.",
                    optional=True,
                    force_input=True,
                ),
                io.String.Input(
                    "negative_text",
                    display_name="Negative prompt (text)",
                    tooltip="Optional wildcard-aware negative prompt text.",
                    optional=True,
                    force_input=True,
                    multiline=True,
                    default="",
                ),

                io.String.Input(
                    "negative_prefix",
                    display_name="Negative prefix",
                    tooltip="External wildcard-aware text prepended to the negative prompt.",
                    optional=True,
                    force_input=True,
                    default="",
                ),
                io.String.Input(
                    "negative_suffix",
                    display_name="Negative suffix",
                    tooltip="External wildcard-aware text appended to the negative prompt.",
                    optional=True,
                    force_input=True,
                    default="",
                ),
                io.Boolean.Input(
                    "positive_antonyms", display_name="Positive Antonyms",
                    optional=True, default=False,
                    tooltip="Replace supported standalone positive descriptors in generated output only. Authored text and negatives are kept.",
                ),
                io.String.Input(
                    "workspace_runtime", display_name="Workspace generation", optional=True,
                    default="", multiline=True, dynamic_prompts=False,
                    tooltip="Internal projection of Fields workspace generation policies.",
                ),
                io.String.Input(
                    "vars_in",
                    display_name="Variables in",
                    tooltip="Optional variables from an upstream Prompt Palette node (JSON object or key=value lines) to seed ${variable} resolution.",
                    optional=True,
                    force_input=True,
                    default="",
                ),
                io.Combo.Input(
                    "lora_mode", display_name="LoRA execution", optional=True,
                    options=list(lora_support.MODES), default="auto",
                    tooltip="Auto patches connected MODEL/CLIP. External preserves tags for another loader; Strip removes tags without loading. Bypass uses ComfyUI's native bypass loader.",
                ),
            ],
            hidden=[io.Hidden.unique_id, io.Hidden.prompt, io.Hidden.extra_pnginfo],
            outputs=[
                io.Model.Output(
                    "model",
                    display_name="Model (passthrough)",
                    tooltip="Connected model, patched with prompt LoRAs in Auto/Bypass mode.",
                ),
                io.Clip.Output(
                    "clip",
                    display_name="CLIP (passthrough)",
                    tooltip="Connected CLIP, patched alongside the model when prompt LoRAs are applied.",
                ),
                io.Conditioning.Output(
                    "conditioning",
                    display_name="Conditioning",
                    tooltip="Resolved positive prompt encoded with the connected CLIP.",
                ),
                io.Conditioning.Output(
                    "negative_conditioning",
                    display_name="Negative conditioning",
                    tooltip="Resolved negative prompt encoded with the connected CLIP.",
                ),
                io.String.Output(
                    "prompt",
                    display_name="Prompt",
                    tooltip="Final resolved prompt text, or the enhancer override when used.",
                ),
                io.String.Output(
                    "negative_prompt",
                    display_name="Negative prompt",
                    tooltip="Final resolved negative prompt text.",
                ),
                io.Int.Output(
                    "seed_out",
                    display_name="Seed used",
                    tooltip="Seed actually used for this resolution.",
                ),
                io.String.Output(
                    "wildcards_used",
                    display_name="Wildcards used (JSON)",
                    tooltip="JSON list of wildcard files used during this resolution.",
                ),
                io.String.Output(
                    "raw_text",
                    display_name="Raw text (unresolved)",
                    tooltip="Source prompt before wildcard resolution.",
                ),
                io.Int.Output(
                    "wildcards_used_count",
                    display_name="Wildcards used (count)",
                    tooltip="Number of distinct wildcard files used during this resolution.",
                ),
                io.Boolean.Output(
                    "used_enhancer",
                    display_name="Used enhancer override",
                    tooltip="True when the enhancer override replaced the resolved prompt.",
                ),
                io.Int.Output(
                    "clip_token_count",
                    display_name="CLIP token count",
                    tooltip="CLIP-L token count for the final prompt, or -1 when unavailable or when the connected text encoder is not CLIP-based.",
                ),
                io.String.Output(
                    "prompt_metadata_json",
                    display_name="Prompt metadata (JSON)",
                    tooltip="Final and source prompts plus seed, wildcard, LoRA, and execution metadata.",
                ),
                io.String.Output(
                    "variables",
                    display_name="Variables (JSON)",
                    tooltip="Resolved ${variable} assignments from this run as JSON, ready to wire into another node's Variables in input.",
                ),
            ],
        )

    @classmethod
    def fingerprint_inputs(
        cls, text="", prompt_prefix="", prompt_suffix="", enhancer_override="",
        negative_text="", negative_prefix="", negative_suffix="", workspace_runtime="", **_kwargs,
    ):
        try:
            if not _kwargs.get("prepared_batch") and _kwargs.get("mode") != "combinatorial" and runtime_changes(workspace_runtime, text):
                return float("nan")
        except (ValueError, TypeError):
            return float("nan")
        if _prompt_uses_runtime_sequence(
            text, prompt_prefix, prompt_suffix, enhancer_override,
            negative_text, negative_prefix, negative_suffix,
        ):
            return float("nan")
        return get_index().fingerprint()

    @staticmethod
    def _encode(clip, text):
        # Mirror the stock CLIP Text Encode node. The scheduled path handles hooks and
        # omits pooled_output for encoders that have none (Qwen/T5/LLM-style).
        tokens = clip.tokenize(text)
        scheduled = getattr(clip, "encode_from_tokens_scheduled", None)
        if callable(scheduled):
            return scheduled(tokens)
        cond, pooled = clip.encode_from_tokens(tokens, return_pooled=True)
        extras = {} if pooled is None else {"pooled_output": pooled}
        return [[cond, extras]]

    @classmethod
    def execute(cls, text, seed, processing_mode,
                clip=None, model=None,
                prompt_prefix="", prompt_suffix="", enhancer_override="",
                external_seed=None, negative_text="",
                negative_prefix="", negative_suffix="", positive_antonyms=False, workspace_runtime="", vars_in="", lora_mode="auto", **kwargs):
        lora_mode = _coerce_choice(lora_mode, set(lora_support.MODES), "auto")
        processing_mode = _coerce_choice(
            processing_mode, {"entire text as one", "line by line"}, "entire text as one"
        )
        text = _coerce_text(text)
        prompt_prefix = _coerce_text(prompt_prefix)
        prompt_suffix = _coerce_text(prompt_suffix)
        enhancer_override = _coerce_text(enhancer_override)
        negative_text = _coerce_text(negative_text)
        negative_prefix = _coerce_text(negative_prefix)
        negative_suffix = _coerce_text(negative_suffix)
        vars_in = _coerce_text(vars_in) if not isinstance(vars_in, (dict, list, tuple)) else vars_in
        effective_vars = merge_variables(read_runtime_variables(workspace_runtime), vars_in)
        resolver = WildcardResolver(get_index(), initial_variables=effective_vars)
        seed = _coerce_uint64(seed)
        effective_seed = seed if external_seed is None else _coerce_uint64(external_seed, seed)

        field_inputs = {}
        for k, v in kwargs.items():
            if k.startswith("field_in_"):
                field_inputs[k[len("field_in_"):]] = _coerce_text(v)
            elif k.startswith("field_input_"):
                field_inputs[k[len("field_input_"):]] = _coerce_text(v)

        output_fields = []
        if workspace_runtime:
            try:
                wr_data = json.loads(workspace_runtime) if isinstance(workspace_runtime, str) else workspace_runtime
                if isinstance(wr_data, dict):
                    output_fields = wr_data.get("output_fields") or [f["id"] for f in wr_data.get("fields", []) if f.get("hasOutput")]
            except Exception:
                output_fields = []

        relationship_config = runtime_config(workspace_runtime)
        relationship_meta = None
        if relationship_config:
            reject_unsafe_runtime(relationship_config, active_runtime(workspace_runtime, text, has_field_io=bool(field_inputs or output_fields)))
            relationship_fixed = field_constraints(relationship_config, resolver.index, active_runtime(workspace_runtime, text, has_field_io=bool(field_inputs or output_fields)), effective_seed, getattr(getattr(cls, "hidden", None), "unique_id", ""), effective_vars, field_inputs=field_inputs)
            selected_indexes, relationship_meta = prepare_relationships(relationship_config, resolver.index, effective_seed, limit=5001, fixed=relationship_fixed)
            resolver.index = selected_indexes[0]
            relationship_meta = {**relationship_meta, "selected": {k: v["id"] for k, v in resolver.index.selected.items()}}
        runtime = WorkspaceGeneration(
            resolver.index,
            active_runtime(workspace_runtime, text, has_field_io=bool(field_inputs or output_fields)),
            getattr(getattr(cls, "hidden", None), "unique_id", ""),
            initial_variables=effective_vars,
            field_inputs=field_inputs,
        )
        source_prompt = compose_source_prompt([prompt_prefix, text, prompt_suffix], processing_mode)
        source_negative_prompt = compose_source_prompt(
            [negative_prefix, negative_text, negative_suffix], processing_mode
        )
        body_branch_selections = []

        def resolve_block(t, seed_offset=0, track_branches=False):
            if not t and not (runtime.payload and seed_offset in (0, 1000)):
                return ""
            channel = "negative" if seed_offset == 1000 else "positive" if seed_offset == 0 else None
            if channel and runtime.payload:
                runtime.variables.update(resolver.export_variables())
                runtime.branch_selections = []
                value, used = runtime.resolve(t, effective_seed + seed_offset, processing_mode, channel)
                resolver.used_names.extend(used)
                for k, v in runtime.variables.items():
                    resolver.variables[k] = ("resolved", str(v))
                if track_branches:
                    body_branch_selections.extend(runtime.branch_selections)
                return value
            if processing_mode == "line by line":
                out = "\n".join(
                    resolver.resolve_lines(
                        t,
                        seed=effective_seed + seed_offset,
                        reset_variables=False,
                        reset_branches=True,
                    )
                )
            else:
                out = resolver.resolve(
                    t,
                    seed=effective_seed + seed_offset,
                    reset_variables=False,
                    reset_branches=True,
                )
            if track_branches:
                body_branch_selections.extend(resolver.branch_selections)
            return out

        prefix_resolved = resolve_block(prompt_prefix, -1)
        body = resolve_block(text, 0, track_branches=True)
        suffix_resolved = resolve_block(prompt_suffix, 1)
        parts = [p for p in (prefix_resolved, body, suffix_resolved) if p]
        resolved = "\n".join(parts) if processing_mode == "line by line" else " ".join(parts)

        used_enhancer = bool(enhancer_override and enhancer_override.strip())
        if used_enhancer:
            resolved = enhancer_override
        positive_antonyms = enabled_flag(positive_antonyms)
        resolved = apply_positive_antonyms(resolved, positive_antonyms)

        neg_parts = [p for p in (
            resolve_block(negative_prefix, 1001),
            resolve_block(negative_text, 1000),
            resolve_block(negative_suffix, 1002),
        ) if p]
        resolved_negative = "\n".join(neg_parts) if processing_mode == "line by line" else " ".join(neg_parts)

        used_names = sorted(set(resolver.used_names))
        wildcards_used = json.dumps(used_names)
        variables_dict = resolver.export_variables()
        variables_json = resolver.export_variables_json()

        resolved, resolved_negative, encode_text, encode_negative, out_model, out_clip, lora_records = lora_support.process(
            resolved, resolved_negative, model, clip, lora_mode,
        )
        hidden_obj = getattr(cls, "hidden", None)
        prompt_graph = getattr(hidden_obj, "prompt", None) if hidden_obj is not None else None
        already_loaded_loras = {
            r["filename"] for r in lora_records if r.get("status") == "loaded" and r.get("filename")
        }
        encode_text, out_model, out_clip, spatial_conditioning, spatial_negative_conditioning, spatial_records, spatial_plan_meta = spatial_lora_router.route_spatial_loras_pair(
            encode_text,
            out_model,
            out_clip,
            encode_fn=cls._encode,
            negative_text=encode_negative,
            lora_mode=lora_mode,
            prompt_graph=prompt_graph if isinstance(prompt_graph, dict) else None,
            already_loaded_loras=already_loaded_loras,
        )
        if spatial_records:
            lora_records.extend(spatial_records)
            if lora_mode != "external" and (out_model is not None or out_clip is not None):
                resolved = encode_text
        loras_applied = any(record["status"] == "loaded" for record in lora_records)
        if spatial_conditioning is not None:
            conditioning = spatial_conditioning
        else:
            conditioning = cls._encode(out_clip, encode_text) if out_clip is not None else None
        if spatial_negative_conditioning is not None:
            negative_conditioning = spatial_negative_conditioning
        else:
            negative_conditioning = cls._encode(out_clip, encode_negative) if out_clip is not None else None

        token_stats = count_clip_tokens(resolved) if clip_counting_applies(clip) else None
        clip_token_count = token_stats["tokens"] if token_stats is not None else -1

        extra_meta = {
            "positive_antonyms": positive_antonyms,
            "workspace_runtime": workspace_runtime,
            "workspace_fields": dict(runtime.values),
            "variables": variables_dict,
            "branch_selections": body_branch_selections,
            "loras_applied": loras_applied,
            "lora_mode": lora_mode,
            "encoded_prompt": encode_text,
            "encoded_negative_prompt": encode_negative,
            "prompt_prefix": prompt_prefix,
            "prompt_suffix": prompt_suffix,
            "negative_prefix": negative_prefix,
            "negative_suffix": negative_suffix,
        }
        if spatial_plan_meta is not None:
            extra_meta["spatial_lora_plan"] = spatial_plan_meta

        metadata = build_prompt_metadata(
            node_type="PromptPaletteEditor",
            prompt=resolved,
            negative_prompt=resolved_negative,
            source_prompt=source_prompt,
            source_negative_prompt=source_negative_prompt,
            source_text=text,
            source_negative_text=negative_text,
            seed=effective_seed,
            processing_mode=processing_mode,
            wildcards_used=used_names,
            used_enhancer=used_enhancer,
            enhancer_override=enhancer_override,
            loras=lora_records,
            clip_token_count=clip_token_count,
            extra=extra_meta,
        )
        if relationship_config:
            ensure_participation(relationship_config, set(used_names) | set(relationship_fixed))
            metadata["relationships"] = relationship_meta
        published = publish_prompt_metadata(cls, metadata)
        field_outputs = [str(runtime.values.get(fid, "")) for fid in output_fields]
        return io.NodeOutput(
            out_model, out_clip, conditioning, negative_conditioning,
            resolved, resolved_negative, effective_seed, wildcards_used,
            text, len(used_names), used_enhancer, clip_token_count, compact_json(published),
            variables_json,
            *field_outputs,
            ui={"prompt_palette": published},
        )

class PromptPaletteCombinatorial(PromptPaletteV3Node):

    @classmethod
    def define_schema(cls) -> io.Schema:
        return io.Schema(
            node_id="PromptPaletteCombinatorial",
            display_name="Prompt Palette (Combinatorial)",
            category="PromptPalette",
            accept_all_inputs=True,
            description=(
                "Prompt Palette (by z3rofeels) - Combinatorial: batch-generates "
                "many prompts from one wildcard-aware text block in a single "
                "run, either by rolling `count` independently-seeded random "
                "resolutions or by expanding every combination of unmarked "
                "wildcard groups (combinatorial mode, capped by max_prompts). "
                "Optional CLIP/MODEL sockets encode each generated prompt to "
                "CONDITIONING and apply any per-prompt <lora:name:weight> tags, "
                "same as the base Prompt Palette node."
            ),
            inputs=[
                io.String.Input(
                    "text",
                    display_name="Prompt",
                    tooltip="Wildcard-aware source prompt expanded by this batch node.",
                    multiline=True,
                    default="",
                    dynamic_prompts=False,
                ),
                io.Combo.Input(
                    "mode",
                    display_name="Mode",
                    tooltip="Generate independent random prompts or expand every combination.",
                    options=["random", "combinatorial"],
                    default="random",
                ),
                io.Int.Input(
                    "count",
                    display_name="Count",
                    tooltip="Random mode only; number of prompts to generate.",
                    default=10,
                    min=1,
                    max=WildcardResolver.MAX_COMBINATORIAL_PROMPTS,
                ),
                io.Int.Input(
                    "seed",
                    display_name="Seed",
                    tooltip="Base seed for deterministic wildcard resolution.",
                    default=0,
                    min=0,
                    max=0xFFFFFFFFFFFFFFFF,
                ),
                io.Combo.Input(
                    "seed_mode",
                    display_name="Seed mode",
                    tooltip="Choose sequential, fixed, or deterministically randomized per-prompt seeds.",
                    options=["sequential", "fixed", "random"],
                    default="sequential",
                ),
                io.Int.Input(
                    "max_prompts",
                    display_name="Max prompts",
                    tooltip="Combinatorial mode safety cap; 0 uses the resolver default "
                            f"({WildcardResolver.MAX_COMBINATORIAL_PROMPTS}).",
                    default=0,
                    min=0,
                    max=WildcardResolver.MAX_COMBINATORIAL_PROMPTS,
                ),
                io.Clip.Input(
                    "clip",
                    display_name="CLIP",
                    tooltip="Optional CLIP input used to encode every generated prompt.",
                    optional=True,
                ),
                io.Model.Input(
                    "model",
                    display_name="Model",
                    tooltip="Optional model input used when applying per-prompt LoRA tags.",
                    optional=True,
                ),
                # Prompt Palette's remaining optional sockets. They are appended after the
                # original inputs and are link-only (force_input), so they add no widgets and
                # saved workflows keep their widget values in the same order.
                io.String.Input(
                    "prompt_prefix",
                    display_name="Prompt prefix",
                    tooltip="External wildcard-aware text prepended to every generated prompt (resolved per prompt).",
                    optional=True,
                    force_input=True,
                    default="",
                ),
                io.String.Input(
                    "prompt_suffix",
                    display_name="Prompt suffix",
                    tooltip="External wildcard-aware text appended to every generated prompt (resolved per prompt).",
                    optional=True,
                    force_input=True,
                    default="",
                ),
                io.String.Input(
                    "enhancer_override",
                    display_name="LLM / enhancer override",
                    tooltip="A non-empty value replaces every generated prompt (the batch keeps its length and seeds).",
                    optional=True,
                    force_input=True,
                    default="",
                ),
                io.Int.Input(
                    "external_seed",
                    display_name="External seed",
                    tooltip="Optional external seed that takes precedence over the node's Seed control.",
                    optional=True,
                    force_input=True,
                ),
                io.String.Input(
                    "negative_text",
                    display_name="Negative prompt (text)",
                    tooltip="Optional wildcard-aware negative prompt, resolved once for the whole batch.",
                    optional=True,
                    force_input=True,
                    multiline=True,
                    default="",
                ),
                io.String.Input(
                    "negative_prefix",
                    display_name="Negative prefix",
                    tooltip="External wildcard-aware text prepended to the negative prompt.",
                    optional=True,
                    force_input=True,
                    default="",
                ),
                io.String.Input(
                    "negative_suffix",
                    display_name="Negative suffix",
                    tooltip="External wildcard-aware text appended to the negative prompt.",
                    optional=True,
                    force_input=True,
                    default="",
                ),
                io.String.Input(
                    "prepared_batch", display_name="Prepared variations", optional=True,
                    default="", multiline=True, dynamic_prompts=False,
                    tooltip="Exact captured variations managed by the Prompt Palette editor.",
                ),
                io.Boolean.Input(
                    "positive_antonyms", display_name="Positive Antonyms",
                    optional=True, default=False,
                    tooltip="Replace supported standalone positive descriptors in each generated output only. Authored text and negatives are kept.",
                ),
                io.String.Input(
                    "workspace_runtime", display_name="Workspace generation", optional=True,
                    default="", multiline=True, dynamic_prompts=False,
                    tooltip="Internal projection of Fields workspace generation policies.",
                ),
                io.String.Input(
                    "vars_in",
                    display_name="Variables in",
                    tooltip="Optional variables from an upstream Prompt Palette node (JSON object or key=value lines) to seed ${variable} resolution.",
                    optional=True,
                    force_input=True,
                    default="",
                ),
                io.Combo.Input(
                    "lora_mode", display_name="LoRA execution", optional=True,
                    options=list(lora_support.MODES), default="auto",
                    tooltip="Auto patches connected MODEL/CLIP. External preserves tags for another loader; Strip removes tags without loading. Bypass uses ComfyUI's native bypass loader.",
                ),
            ],
            hidden=[io.Hidden.unique_id, io.Hidden.prompt, io.Hidden.extra_pnginfo],
            outputs=[
                io.Model.Output(
                    "model",
                    display_name="Model list",
                    tooltip="One model per prompt, individually patched when LoRA tags are applied.",
                    is_output_list=True,
                ),
                io.Clip.Output(
                    "clip",
                    display_name="CLIP list",
                    tooltip="One CLIP value per prompt, patched alongside the model when needed.",
                    is_output_list=True,
                ),
                io.Conditioning.Output(
                    "conditioning",
                    display_name="Conditioning list",
                    tooltip="One encoded conditioning value per prompt when CLIP is connected.",
                    is_output_list=True,
                ),
                io.String.Output(
                    "prompt",
                    display_name="Prompt list",
                    tooltip="Resolved prompt texts, one per generated item.",
                    is_output_list=True,
                ),
                io.Int.Output(
                    "seed_out",
                    display_name="Seed list",
                    tooltip="Resolution seed used for each generated prompt.",
                    is_output_list=True,
                ),
                io.String.Output(
                    "wildcards_used",
                    display_name="Wildcards used",
                    tooltip="Wildcard files used during this batch, repeated for list-compatible fan-out.",
                    is_output_list=True,
                ),
                io.String.Output(
                    "prompt_metadata_json",
                    display_name="Prompt metadata (JSON) list",
                    tooltip="One resolved/source metadata record per generated prompt.",
                    is_output_list=True,
                ),
                # ---- Single-value outputs (not lists: wiring these runs downstream once). ----
                # Appended after the seven list outputs so existing links keep their slot index.
                io.Model.Output(
                    "model_passthrough",
                    display_name="Model (passthrough)",
                    tooltip="The connected Model, unchanged (per-prompt LoRA patched models are on Model list).",
                ),
                io.Clip.Output(
                    "clip_passthrough",
                    display_name="CLIP (passthrough)",
                    tooltip="The connected CLIP, unchanged (per-prompt LoRA patched CLIPs are on CLIP list).",
                ),
                io.Conditioning.Output(
                    "first_conditioning",
                    display_name="Conditioning (first)",
                    tooltip="Conditioning for the first generated prompt. Needs CLIP connected. Use Conditioning list for every prompt.",
                ),
                io.Conditioning.Output(
                    "negative_conditioning",
                    display_name="Negative conditioning",
                    tooltip="The first resolved negative prompt encoded with the paired LoRA-patched CLIP. For varying negatives use Negative conditioning list.",
                ),
                io.String.Output(
                    "first_prompt",
                    display_name="Prompt (first)",
                    tooltip="The first generated prompt. Use Prompt list for every prompt.",
                ),
                io.String.Output(
                    "negative_prompt",
                    display_name="Negative prompt",
                    tooltip="First resolved negative prompt. For varying negatives use Negative prompt list.",
                ),
                io.Int.Output(
                    "first_seed",
                    display_name="Seed used (first)",
                    tooltip="Seed used for the first generated prompt. Use Seed list for every prompt.",
                ),
                io.String.Output(
                    "wildcards_used_json",
                    display_name="Wildcards used (JSON)",
                    tooltip="JSON list of wildcard files used during this batch, as one value.",
                ),
                io.String.Output(
                    "raw_text",
                    display_name="Raw text (unresolved)",
                    tooltip="Source prompt before wildcard resolution.",
                ),
                io.Int.Output(
                    "wildcards_used_count",
                    display_name="Wildcards used (count)",
                    tooltip="Number of distinct wildcard files used during this batch.",
                ),
                io.Boolean.Output(
                    "used_enhancer",
                    display_name="Used enhancer override",
                    tooltip="True when the enhancer override replaced the generated prompts.",
                ),
                io.Int.Output(
                    "clip_token_count",
                    display_name="CLIP token count (max)",
                    tooltip="Highest CLIP-L token count across the batch, or -1 when unavailable or the connected text encoder is not CLIP-based.",
                ),
                io.String.Output(
                    "batch_metadata_json",
                    display_name="Batch metadata (JSON)",
                    tooltip="One JSON record for the whole batch, including every generated prompt's metadata.",
                ),
                io.Int.Output(
                    "prompt_count",
                    display_name="Prompt count",
                    tooltip="How many prompts this batch generated.",
                ),
                # Append new sockets; never change existing workflow link indices.
                io.String.Output(
                    "negative_prompt_list", display_name="Negative prompt list",
                    tooltip="One negative prompt per positive prompt, in the same order. Captured variations can have different negatives.",
                    is_output_list=True,
                ),
                io.Conditioning.Output(
                    "negative_conditioning_list", display_name="Negative conditioning list",
                    tooltip="One negative conditioning per positive prompt, using that row's LoRA-patched CLIP. Needs CLIP connected.",
                    is_output_list=True,
                ),
                io.String.Output(
                    "variables",
                    display_name="Variables (JSON)",
                    tooltip="Resolved ${variable} assignments from this batch as JSON, ready to wire into another node's Variables in input.",
                ),
            ],
        )

    @classmethod
    def fingerprint_inputs(
        cls, text="", prompt_prefix="", prompt_suffix="", enhancer_override="",
        negative_text="", negative_prefix="", negative_suffix="", workspace_runtime="", **_kwargs,
    ):
        try:
            if not _kwargs.get("prepared_batch") and _kwargs.get("mode") != "combinatorial" and runtime_changes(workspace_runtime, text):
                return float("nan")
        except (ValueError, TypeError):
            return float("nan")
        if _prompt_uses_runtime_sequence(
            text, prompt_prefix, prompt_suffix, enhancer_override,
            negative_text, negative_prefix, negative_suffix,
        ):
            return float("nan")
        return get_index().fingerprint()

    @staticmethod
    def _derive_seeds(seed, seed_mode, n):
        n = max(1, n)
        if seed_mode == "fixed":
            return [seed] * n
        if seed_mode == "sequential":
            return [(seed + i) & 0xFFFFFFFFFFFFFFFF for i in range(n)]
        rng = random.Random(seed)
        return [rng.randint(0, 0xFFFFFFFFFFFFFFFF) for _ in range(n)]

    @classmethod
    def execute(cls, text, mode, count, seed, seed_mode, max_prompts, clip=None, model=None,
                prompt_prefix="", prompt_suffix="", enhancer_override="",
                external_seed=None, negative_text="",
                negative_prefix="", negative_suffix="", prepared_batch="", positive_antonyms=False, workspace_runtime="", vars_in="", lora_mode="auto", **kwargs):
        lora_mode = _coerce_choice(lora_mode, set(lora_support.MODES), "auto")
        mode = _coerce_choice(mode, {"random", "combinatorial"}, "random")
        seed_mode = _coerce_choice(seed_mode, {"sequential", "fixed", "random"}, "sequential")
        text = _coerce_text(text)
        count = _coerce_int(count, 10)
        max_prompts = _coerce_int(max_prompts, 0)
        prompt_prefix = _coerce_text(prompt_prefix)
        prompt_suffix = _coerce_text(prompt_suffix)
        enhancer_override = _coerce_text(enhancer_override)
        negative_text = _coerce_text(negative_text)
        negative_prefix = _coerce_text(negative_prefix)
        negative_suffix = _coerce_text(negative_suffix)
        vars_in = _coerce_text(vars_in) if not isinstance(vars_in, (dict, list, tuple)) else vars_in
        effective_vars = merge_variables(read_runtime_variables(workspace_runtime), vars_in)
        seed = _coerce_uint64(seed)
        # An external seed wins over the Seed control, exactly like the base Prompt Palette node.
        effective_seed = seed if external_seed is None else _coerce_uint64(external_seed, seed)
        count = max(1, min(count, WildcardResolver.MAX_COMBINATORIAL_PROMPTS))
        max_prompts = max(0, min(max_prompts, WildcardResolver.MAX_COMBINATORIAL_PROMPTS))
        resolver = WildcardResolver(get_index(), initial_variables=effective_vars)

        field_inputs = {}
        for k, v in kwargs.items():
            if v is None:
                continue
            if k.startswith("field_in_"):
                field_inputs[k[len("field_in_"):]] = _coerce_text(v)
            elif k.startswith("field_input_"):
                field_inputs[k[len("field_input_"):]] = _coerce_text(v)

        output_fields = []
        if workspace_runtime:
            try:
                wr_data = json.loads(workspace_runtime) if isinstance(workspace_runtime, str) else workspace_runtime
                if isinstance(wr_data, dict):
                    output_fields = wr_data.get("output_fields") or [f["id"] for f in wr_data.get("fields", []) if f.get("hasOutput")]
            except Exception:
                output_fields = []

        prepared = read_prepared_batch(_coerce_text(prepared_batch), text, negative_text)
        has_field_io = bool(field_inputs or output_fields)
        relationship_config = runtime_config(workspace_runtime)
        relationship_meta = None
        relationship_indexes = []
        relationship_workspace_negatives = []
        relationship_fixed_all = set()
        if relationship_config:
            reject_unsafe_runtime(relationship_config, active_runtime(workspace_runtime, text, has_field_io=has_field_io), bool(prepared))
            if mode == "combinatorial":
                relationship_fixed = field_constraints(relationship_config, resolver.index, None, effective_seed, getattr(getattr(cls, "hidden", None), "unique_id", ""), effective_vars, field_inputs=field_inputs)
                relationship_fixed_all.update(relationship_fixed)
                relationship_indexes, relationship_meta = prepare_relationships(relationship_config, resolver.index, effective_seed, limit=5001, fixed=relationship_fixed)
                resolver.index = relationship_indexes[0]

        runtime = WorkspaceGeneration(
            resolver.index,
            active_runtime(workspace_runtime, text, has_field_io=has_field_io) if not prepared and (mode == "random" or has_field_io) else None,
            getattr(getattr(cls, "hidden", None), "unique_id", ""),
            initial_variables=effective_vars,
            field_inputs=field_inputs,
        )
        if mode == "combinatorial":
            # Exact expansion follows written syntax, rather than advancing
            # iterative Lock/Vary/Follow policies on either prompt channel.
            for field in runtime.fields:
                field['state'] = None
        body_branch_selections = []
        first_variables = None
        field_values_per_item = []
        row_variables = []
        relationship_truncated = False
        base_resolver_vars = dict(resolver.variables)
        if prepared:
            cap = max_prompts or WildcardResolver.MAX_COMBINATORIAL_PROMPTS
            if len(prepared["prompts"]) > cap:
                raise ValueError("Prepared variations exceed max_prompts; increase the cap or clear the prepared batch.")
            prompts = list(prepared["prompts"])
            seeds_out = cls._derive_seeds(effective_seed, seed_mode, len(prompts))
            field_values_per_item = [dict(runtime.values) for _ in prompts]
            row_variables = [dict(base_resolver_vars) for _ in prompts]
        elif mode == "combinatorial":
            expansion_text = runtime.combinatorial_source(text)
            if relationship_config:
                prompts, aligned_indexes = [], []
                cap = max_prompts or resolver.MAX_COMBINATORIAL_PROMPTS
                for idx_rel, selected_index in enumerate(relationship_indexes):
                    resolver.index = selected_index
                    generated = resolver.generate_combinatorial(expansion_text, seed=effective_seed, max_prompts=cap - len(prompts))
                    prompts.extend(generated); aligned_indexes.extend([selected_index] * len(generated))
                    if len(prompts) >= cap:
                        if idx_rel + 1 < len(relationship_indexes):
                            relationship_truncated = True
                        break
                relationship_indexes = aligned_indexes
            else:
                prompts = resolver.generate_combinatorial(expansion_text, seed=effective_seed, max_prompts=max_prompts or None)
            body_branch_selections = list(resolver.branch_selections)
            first_variables = resolver.export_variables()
            if resolver.last_generation_truncated or relationship_truncated:
                cap = max_prompts or resolver.MAX_COMBINATORIAL_PROMPTS
                logger.warning(
                    "Combinatorial generation reached the %s-prompt safety cap; output is truncated",
                    cap,
                )
            empty_fallback = not prompts
            if empty_fallback:
                prompts = [""]
            seeds_out = cls._derive_seeds(effective_seed, seed_mode, len(prompts))
            if not empty_fallback and runtime.payload and text == runtime.original_sources['positive']:
                rows = [runtime.read_combinatorial(prompt) for prompt in prompts]
                prompts = [row[0] for row in rows]
                field_values_per_item = [row[1] for row in rows]
            else:
                field_values_per_item = [{} for _ in prompts]
            row_variables = [dict(resolver.variables) for _ in prompts]
        else:
            seeds_out = cls._derive_seeds(effective_seed, seed_mode, count)
            prompts = []
            for idx_seed, s in enumerate(seeds_out):
                if relationship_config:
                    relationship_fixed = field_constraints(relationship_config, resolver.index.original, active_runtime(workspace_runtime, text, has_field_io=has_field_io), s, getattr(getattr(cls, "hidden", None), "unique_id", ""), effective_vars, field_inputs=field_inputs)
                    relationship_fixed_all.update(relationship_fixed)
                    selected, rel_meta = prepare_relationships(relationship_config, resolver.index.original, s, limit=5001, fixed=relationship_fixed)
                    runtime.index = selected[0]
                    resolver.index = selected[0]
                    if idx_seed == 0:
                        relationship_indexes = []
                        relationship_meta = rel_meta
                    relationship_indexes.append(selected[0])
                if runtime.payload:
                    runtime.variables = dict(runtime.initial_variables)
                    runtime.branch_selections = []
                    generated, used = runtime.resolve(text, s)
                    resolver.used_names.extend(used); prompts.append(generated)
                    field_values_per_item.append(dict(runtime.values))
                    if idx_seed == 0:
                        body_branch_selections = list(runtime.branch_selections)
                        first_variables = dict(runtime.variables)
                    row_variables.append(dict(runtime.variables))
                else:
                    resolver.variables = dict(base_resolver_vars)
                    prompts.append(resolver.resolve(text, seed=s, reset_variables=False))
                    field_values_per_item.append({})
                    row_variables.append(dict(resolver.variables))
                    if idx_seed == 0:
                        body_branch_selections = list(resolver.branch_selections)
                        first_variables = resolver.export_variables()
                if relationship_config and runtime.payload:
                    # Resolve the paired workspace channel before the next row:
                    # Follow sees this row's positive fields, and Vary advances
                    # once before the next relationship policy preview.
                    runtime.index = resolver.index
                    negative, used = runtime.resolve(negative_text, (s + 1000) & UINT64_MAX, channel="negative")
                    resolver.used_names.extend(used)
                    relationship_workspace_negatives.append(negative)
                    field_values_per_item[-1].update({f['id']: runtime.values.get(f['id'], '') for f in runtime.fields if f['channel'] == 'negative'})
                    row_variables[-1] = dict(runtime.variables)

        # Prefix / suffix / enhancer are applied per generated prompt. With none of them
        # connected this block changes nothing, so existing workflows behave as before.
        def resolve_extra(block, prompt_seed, offset):
            if not block and not (offset == 1000 and runtime.payload):
                return ""
            if offset == 1000 and runtime.payload:
                value, used = runtime.resolve(block, (prompt_seed + offset) & UINT64_MAX, channel="negative")
                resolver.used_names.extend(used); return value
            return resolver.resolve(block, seed=(prompt_seed + offset) & UINT64_MAX, reset_variables=False, reset_branches=False)

        used_enhancer = bool(enhancer_override and enhancer_override.strip())
        if used_enhancer:
            prompts = [enhancer_override for _ in prompts]
        elif prompt_prefix or prompt_suffix:
            composed = []
            for item_index, (prompt_seed, generated) in enumerate(zip(seeds_out, prompts)):
                if relationship_config and item_index < len(relationship_indexes):
                    resolver.index = relationship_indexes[item_index]
                resolver.variables = dict(row_variables[item_index] if item_index < len(row_variables) else base_resolver_vars)
                parts = [
                    part for part in (
                        resolve_extra(prompt_prefix, prompt_seed, -1),
                        generated,
                        resolve_extra(prompt_suffix, prompt_seed, 1),
                    ) if part
                ]
                composed.append(" ".join(parts))
                if item_index == 0:
                    first_variables = resolver.export_variables()
                if item_index < len(row_variables):
                    row_variables[item_index] = dict(resolver.variables)
            prompts = composed
        positive_antonyms = enabled_flag(positive_antonyms)
        prompts = [apply_positive_antonyms(prompt, positive_antonyms) for prompt in prompts]

        # Ordinary batches retain the existing shared-negative behavior. Exact
        # prepared batches carry literal pairs; do not resolve their text again.
        if relationship_config:
            negatives = []
            for row, prompt_seed in enumerate(seeds_out):
                if row < len(relationship_indexes):
                    resolver.index = relationship_indexes[row]
                    runtime.index = resolver.index
                row_vars = dict(row_variables[row] if row < len(row_variables) else base_resolver_vars)
                resolver.variables = dict(row_vars)
                if runtime.payload:
                    runtime.variables = dict(row_vars)
                negative = relationship_workspace_negatives[row] if relationship_workspace_negatives else resolve_extra(negative_text, prompt_seed, 1000)
                negatives.append(" ".join(value for value in (
                    resolve_extra(negative_prefix, prompt_seed, 1001),
                    negative,
                    resolve_extra(negative_suffix, prompt_seed, 1002),
                ) if value))
                field_values_per_item[row].update({f['id']: runtime.values.get(f['id'], '') for f in runtime.fields if f['channel'] == 'negative'} if not relationship_workspace_negatives else {})
                if row == 0:
                    first_variables = {**(first_variables or {}), **resolver.export_variables()}
                    if runtime.payload:
                        first_variables.update({k: str(v) for k, v in runtime.variables.items()})
            ensure_participation(relationship_config, set(resolver.used_names) | relationship_fixed_all)
        else:
            if row_variables:
                resolver.variables = dict(row_variables[0])
                if runtime.payload:
                    runtime.variables = dict(row_variables[0])
            negative_before = resolve_extra(negative_prefix, effective_seed, 1001)
            if prepared and "negative_prompts" in prepared:
                negatives = list(prepared["negative_prompts"])
            else:
                negatives = [resolve_extra(negative_text, effective_seed, 1000)] * len(prompts)
            negative_after = resolve_extra(negative_suffix, effective_seed, 1002)
            negatives = [" ".join(part for part in (negative_before, item, negative_after) if part) for item in negatives]
            for item_vals in field_values_per_item:
                item_vals.update({f['id']: runtime.values.get(f['id'], '') for f in runtime.fields if f['channel'] == 'negative'})
            if runtime.payload:
                first_variables = {**(first_variables or {}), **{k: str(v) for k, v in runtime.variables.items()}}

        used_names = sorted(set(resolver.used_names) | set(prepared.get("wildcards", []) if prepared else []))
        wildcards_used = json.dumps(used_names)
        variables_dict = dict(first_variables) if first_variables is not None else {}
        variables_dict.update(resolver.export_variables())
        variables_json = json.dumps(variables_dict, ensure_ascii=False, separators=(",", ":"), sort_keys=True)

        source_prompt = compose_source_prompt([prompt_prefix, text, prompt_suffix], "entire text as one")
        source_negative_prompt = compose_source_prompt(
            [negative_prefix, negative_text, negative_suffix], "entire text as one"
        )
        out_models, out_clips, conditioning, out_prompts = [], [], [], []
        prompt_metadata = []
        lora_cache = {}
        negative_conditionings = []
        output_negatives = []
        negative_cache = {}
        hidden_obj = getattr(cls, "hidden", None)
        prompt_graph = getattr(hidden_obj, "prompt", None) if hidden_obj is not None else None
        for index, p in enumerate(prompts):
            clean, clean_negative, encode_text, encode_negative, m, c, lora_records = lora_support.process(
                p, negatives[index], model, clip, lora_mode, lora_cache,
            )
            already_loaded_loras = {
                r["filename"] for r in lora_records if r.get("status") == "loaded" and r.get("filename")
            }
            encode_text, m, c, spatial_cond, spatial_neg_cond, spatial_records, spatial_plan_meta = spatial_lora_router.route_spatial_loras_pair(
                encode_text,
                m,
                c,
                encode_fn=PromptPaletteEditor._encode,
                negative_text=encode_negative,
                lora_mode=lora_mode,
                prompt_graph=prompt_graph if isinstance(prompt_graph, dict) else None,
                already_loaded_loras=already_loaded_loras,
            )
            if spatial_records:
                lora_records.extend(spatial_records)
                if lora_mode != "external" and (m is not None or c is not None):
                    clean = encode_text
            loras_applied = any(record["status"] == "loaded" for record in lora_records)
            out_models.append(m)
            out_clips.append(c)
            if spatial_cond is not None:
                conditioning.append(spatial_cond)
            else:
                conditioning.append(PromptPaletteEditor._encode(c, encode_text) if c is not None else None)
            out_prompts.append(clean)
            output_negatives.append(clean_negative)
            if spatial_neg_cond is not None:
                negative_conditionings.append(spatial_neg_cond)
            else:
                # The negative must use the same patched CLIP as its paired positive.
                key = (id(c), encode_negative)
                if c is not None and key not in negative_cache:
                    negative_cache[key] = PromptPaletteEditor._encode(c, encode_negative)
                negative_conditionings.append(negative_cache.get(key))
            row_extra = {
                "positive_antonyms": positive_antonyms,
                "batch_index": index,
                "batch_count": len(prompts),
                "generation_mode": mode,
                "seed_mode": seed_mode,
                "loras_applied": loras_applied,
                "lora_mode": lora_mode,
                "encoded_prompt": encode_text,
                "encoded_negative_prompt": encode_negative,
                "prepared_variation": bool(prepared),
                "variables": variables_dict,
                "prompt_prefix": prompt_prefix,
                "prompt_suffix": prompt_suffix,
                "negative_prefix": negative_prefix,
                "negative_suffix": negative_suffix,
                **({"branch_selections": body_branch_selections} if index == 0 and body_branch_selections else {}),
                **({"comparison": "one-field", "trial_label": prepared["labels"][index]} if prepared and prepared.get("comparison") == "one-field" else {}),
            }
            if spatial_plan_meta is not None:
                row_extra["spatial_lora_plan"] = spatial_plan_meta
            prompt_metadata.append(build_prompt_metadata(
                node_type="PromptPaletteCombinatorial",
                prompt=out_prompts[-1],
                negative_prompt=output_negatives[index],
                source_prompt=source_prompt,
                source_negative_prompt=source_negative_prompt,
                source_text=text,
                source_negative_text=negative_text,
                seed=seeds_out[index],
                processing_mode=mode,
                wildcards_used=used_names,
                used_enhancer=used_enhancer,
                enhancer_override=enhancer_override,
                loras=lora_records,
                extra=row_extra,
            ))

        n = len(out_prompts)

        negatives = output_negatives
        resolved_negative = negatives[0]
        negative_conditioning = negative_conditionings[0]

        clip_token_count = -1
        if clip_counting_applies(clip):
            counts = []
            for item in out_prompts:
                stats = count_clip_tokens(item)
                if stats is not None:
                    counts.append(stats["tokens"])
            if counts:
                clip_token_count = max(counts)

        batch_metadata = {
            "schema": "prompt-palette.prompt-metadata.v1",
            "schema_version": 1,
            "generator": "Prompt Palette",
            "node_type": "PromptPaletteCombinatorial",
            "batch": True,
            "prepared_variations": bool(prepared),
            "workspace_runtime": workspace_runtime,
            "workspace_fields": dict(runtime.values),
            "variables": variables_dict,
            "branch_selections": body_branch_selections,
            "positive_antonyms": positive_antonyms,
            "resolution_seed": prepared.get("resolution_seed") if prepared else None,
            "count": n,
            "source_prompt": source_prompt,
            "source_text": text,
            "negative_prompt": resolved_negative,
            "varying_negatives": len(set(negatives)) > 1,
            "comparison": prepared.get("comparison") if prepared else None,
            "source_negative_prompt": source_negative_prompt,
            "source_negative_text": negative_text,
            "prompt_prefix": prompt_prefix,
            "prompt_suffix": prompt_suffix,
            "negative_prefix": negative_prefix,
            "negative_suffix": negative_suffix,
            "used_enhancer": used_enhancer,
            "enhancer_override": enhancer_override if used_enhancer else "",
            "mode": mode,
            "seed_mode": seed_mode,
            "seed": effective_seed,
            "requested_count": count,
            "max_prompts": max_prompts,
            "lora_mode": lora_mode,
            "clip_token_count": clip_token_count,
            "wildcards_used": used_names,
            "truncated": bool(resolver.last_generation_truncated or relationship_truncated),
            "output_fields": output_fields,
            "prompts": prompt_metadata,
        }
        if relationship_config:
            batch_metadata["relationships"] = relationship_meta
            for row, item in enumerate(prompt_metadata):
                if row < len(relationship_indexes):
                    item["relationships"] = {**relationship_meta, "selected": {k: v["id"] for k, v in relationship_indexes[row].selected.items()}}
        published_batch = publish_prompt_metadata(cls, batch_metadata)
        ui_limit = 20
        ui_metadata = {key: value for key, value in published_batch.items() if key != "prompts"}
        ui_metadata["prompts"] = prompt_metadata[:ui_limit]
        ui_metadata["ui_prompts_count"] = len(ui_metadata["prompts"])
        ui_metadata["ui_prompts_truncated"] = n > ui_limit
        field_output_lists = [
            [str(item_vals.get(fid, "")) for item_vals in field_values_per_item]
            for fid in output_fields
        ]
        return io.NodeOutput(
            # 0-6: list outputs, unchanged.
            out_models, out_clips, conditioning, out_prompts, seeds_out, [wildcards_used] * n,
            [compact_json(item) for item in prompt_metadata],
            # 7-20: single-value outputs, in the order declared in the schema.
            model, clip, conditioning[0] if conditioning else None, negative_conditioning,
            out_prompts[0] if out_prompts else "", resolved_negative,
            seeds_out[0] if seeds_out else effective_seed,
            wildcards_used, text, len(used_names), used_enhancer, clip_token_count,
            compact_json(published_batch), n,
            # 21-22: paired list outputs appended after all legacy sockets.
            negatives, negative_conditionings,
            # 23: resolved variables JSON output.
            variables_json,
            *field_output_lists,
            ui={"prompt_palette": ui_metadata},
        )

class PromptPaletteWeightController(PromptPaletteV3Node):

    _WEIGHT_SUFFIX_RE = re.compile(
        r"^(.*):([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$", re.DOTALL
    )

    _SOFT_CLAMP_STEEPNESS = 8.0

    @classmethod
    def define_schema(cls) -> io.Schema:
        return io.Schema(
            node_id="PromptPaletteWeightController",
            display_name="Prompt Palette (Weight Controller)",
            category="PromptPalette",
            description=(
                "Prompt Palette (by z3rofeels) - Weight Controller: a universal "
                "per-phrase weighting front-end for `(phrase:weight)` syntax. "
                "Parses weighted segments out of any input text and re-emits "
                "them in the format your backend actually wants - bracketed "
                "SDXL/CLIP syntax, Krea 2/ZIT/Qwen-style, or plain de-bracketed "
                "text for LLM/T5 encoders - with optional soft clamping and "
                "negative-weight routing. Can also encode straight to "
                "CONDITIONING if CLIP is connected."
            ),
            inputs=[
                io.String.Input(
                    "text",
                    display_name="Text",
                    tooltip="Text containing optional (phrase:weight) segments.",
                    multiline=True,
                    default="",
                    dynamic_prompts=False,
                ),
                io.Combo.Input(
                    "weighting_mode",
                    display_name="Weighting mode",
                    tooltip="Choose the output syntax expected by the target text encoder.",
                    options=[
                        "SDXL / CLIP (Standard)",
                        "Krea 2 / ZIT (Qwen)",
                        "LTX 2.3 / T5 (LLM)",
                        "Anima 1.0 (High-Scale Qwen)",
                    ],
                    default="SDXL / CLIP (Standard)",
                ),
                io.Boolean.Input(
                    "advanced_controls",
                    display_name="Advanced controls",
                    tooltip="Show or hide the optional clamping and negative-routing controls.",
                    default=False,
                ),
                io.Combo.Input(
                    "weight_clamping",
                    display_name="Weight clamping",
                    tooltip="Optionally compress extreme weights with a soft safety clamp.",
                    options=["None", "Soft Safety Clamp"],
                    default="None",
                ),
                io.Combo.Input(
                    "negative_routing",
                    display_name="Negative routing",
                    tooltip="Choose how negative weights are represented in clean-text modes.",
                    options=["Direct", "Zero Inversion Null"],
                    default="Direct",
                ),
                io.Clip.Input(
                    "clip",
                    display_name="CLIP",
                    tooltip="Optional CLIP input for direct conditioning output.",
                    optional=True,
                ),
                io.Model.Input(
                    "model",
                    display_name="Model",
                    tooltip="Optional model passthrough for compact workflow wiring.",
                    optional=True,
                ),
            ],
            outputs=[
                io.String.Output(
                    "text",
                    display_name="Weighted text",
                    tooltip="Text formatted for the selected weighting mode.",
                ),
                io.Custom("DICT").Output(
                    "weight_dict",
                    display_name="Weight dictionary",
                    tooltip="Parsed phrase-to-weight values.",
                ),
                io.String.Output(
                    "negpip_compatible",
                    display_name="NegPip text",
                    tooltip="Bracketed text compatible with negative-weight pipelines.",
                ),
                io.Conditioning.Output(
                    "conditioning",
                    display_name="Conditioning",
                    tooltip="Encoded conditioning when CLIP is connected.",
                ),
                io.Model.Output(
                    "model",
                    display_name="Model",
                    tooltip="Model passthrough.",
                ),
                io.Clip.Output(
                    "clip",
                    display_name="CLIP",
                    tooltip="CLIP passthrough.",
                ),
                io.Int.Output(
                    "clip_token_count",
                    display_name="CLIP tokens",
                    tooltip="CLIP-L token count for the weighted text, or -1 when unavailable or when the connected text encoder is not CLIP-based.",
                ),
            ],
        )

    @staticmethod
    def _find_group_end(text, start):
        """Index of the ')' matching the '(' at ``start`` (escaped parens ignored), or -1."""
        depth = 0
        i = start
        length = len(text)
        while i < length:
            ch = text[i]
            if ch == "\\":
                i += 2
                continue
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
                if depth == 0:
                    return i
            i += 1
        return -1

    @staticmethod
    def _safe_prose_wrapper(text, start, end, inner):
        # In Anima, a lone full prose sentence can have a non-semantic wrapper.
        # Short tags, nested emphasis, inline parentheticals and DSL stay intact.
        core = inner.strip()
        left = text[:start].rstrip(" \t")
        right = text[end + 1:].lstrip(" \t")
        return (not left or left[-1] in ",;\n") and (not right or right[0] in ",;\n") and bool(
            re.fullmatch(r"[^()\[\]{}<>\\$:@|]+[.!?]", core)
        ) and len(core.split()) >= 4

    @classmethod
    def _collect_segments(cls, text, weight, out, *, anima=False, explicit=False):
        pos = 0
        i = 0
        length = len(text)

        def append(phrase):
            if phrase:
                out.append((phrase, weight, explicit) if anima else (phrase, weight))

        while i < length:
            ch = text[i]
            if ch == "\\":
                i += 2
                continue
            if anima:
                # Do not interpret numeric-looking text in dialogue, native DSL,
                # LoRA tags or parameterized wildcard identifiers as emphasis.
                protected = ch in '[{<"`' or (ch == "'" and (i == 0 or not text[i - 1].isalnum()))
                if protected:
                    i = protected_span_end(text, i)
                    continue
                if text.startswith("__", i):
                    closing = text.find("__", i + 2)
                    if closing != -1:
                        i = closing + 2
                        continue
            if ch == "(":
                end = cls._find_group_end(text, i)
                if anima:
                    protected_end = protected_span_end(text, i, require_closed=True)
                    if protected_end < 0:
                        i = length
                        continue
                    end = protected_end - 1 if protected_end > i else -1
                if end != -1:
                    inner = text[i + 1:end]
                    match = cls._WEIGHT_SUFFIX_RE.match(inner)
                    if anima and match:
                        prefix = match.group(1)
                        if (len(prefix) - len(prefix.rstrip("\\"))) % 2:
                            match = None
                    if match and match.group(1).strip():
                        append(text[pos:i])
                        try:
                            own = float(match.group(2))
                        except (ValueError, OverflowError):
                            own = 1.0
                        combined = weight * own if math.isfinite(own) else weight
                        if not math.isfinite(combined):
                            combined = weight
                        cls._collect_segments(match.group(1), combined, out, anima=anima, explicit=True)
                        pos = i = end + 1
                        continue
                    if anima and not explicit and cls._safe_prose_wrapper(text, i, end, inner):
                        append(text[pos:i])
                        append(inner)
                    elif not anima:
                        append(text[pos:i + 1])
                        cls._collect_segments(inner, weight, out)
                        pos = end
                        i = end + 1
                        continue
                    else:
                        # Preserve the wrapper; nested numeric emphasis still uses
                        # the existing parser and multiplication contract.
                        append(text[pos:i + 1])
                        cls._collect_segments(inner, weight, out, anima=anima, explicit=explicit)
                        append(")")
                    pos = i = end + 1
                    continue
            i += 1
        append(text[pos:])

    @classmethod
    def _parse_weighted_segments(cls, text, *, anima=False):
        """Nested explicit groups multiply; legacy callers still receive pairs."""
        raw = []
        cls._collect_segments(text, 1.0, raw, anima=anima)
        segments = []
        for item in raw:
            phrase, weight = item[:2]
            explicit = item[2] if anima else False
            if not phrase:
                continue
            def append(value, multiplier, is_explicit=False):
                segments.append((value, multiplier, is_explicit) if anima else (value, multiplier))
            if weight == 1.0 and not explicit:
                append(phrase, 1.0)
                continue
            core = phrase.strip()
            if not core:
                append(phrase, 1.0)
                continue
            lead = phrase[:len(phrase) - len(phrase.lstrip())]
            trail = phrase[len(phrase.rstrip()):]
            if lead:
                append(lead, 1.0)
            append(core, weight, explicit)
            if trail:
                append(trail, 1.0)
        return segments

    @classmethod
    def _soft_clamp(cls, weight):

        delta = weight - 1.0
        if delta == 0.0:
            return 1.0
        compressed = math.tanh(delta * cls._SOFT_CLAMP_STEEPNESS) / cls._SOFT_CLAMP_STEEPNESS
        return 1.0 + compressed

    @classmethod
    def _apply_clamp(cls, weight, weight_clamping):
        if weight_clamping == "Soft Safety Clamp":
            return cls._soft_clamp(weight)
        return weight

    @staticmethod
    def _fmt_weight(w):

        s = f"{w:.4f}".rstrip("0").rstrip(".")
        return s if s not in ("", "-") else "0"

    @classmethod
    def _format_bracket_text(cls, segments, weight_clamping):

        parts = []
        for phrase, weight in segments:
            w = cls._apply_clamp(weight, weight_clamping)
            if w == 1.0:
                parts.append(phrase)
            else:
                parts.append(f"({phrase}:{cls._fmt_weight(w)})")
        return "".join(parts)

    @classmethod
    def _format_clean_text(cls, segments, weight_clamping, negative_routing):

        parts = []
        dropped = False
        for phrase, weight in segments:
            if weight < 0.0 and negative_routing == "Zero Inversion Null":
                dropped = True
                continue
            w = cls._apply_clamp(weight, weight_clamping)
            if dropped:
                # Don't leave a doubled space (or a leading space) where a phrase was removed.
                if not parts or (parts[-1][-1:].isspace() and phrase[:1].isspace()):
                    phrase = phrase.lstrip()
                dropped = False
            parts.append(phrase)
        result = "".join(parts)
        return result.rstrip() if dropped else result

    @classmethod
    def execute(cls, text, weighting_mode, advanced_controls=False,
                weight_clamping="None", negative_routing="Direct",
                clip=None, model=None):

        weighting_mode = _coerce_choice(
            weighting_mode,
            {"SDXL / CLIP (Standard)", "Krea 2 / ZIT (Qwen)", "LTX 2.3 / T5 (LLM)", "Anima 1.0 (High-Scale Qwen)"},
            "SDXL / CLIP (Standard)",
        )
        weight_clamping = _coerce_choice(
            weight_clamping, {"None", "Soft Safety Clamp"}, "None"
        )
        negative_routing = _coerce_choice(
            negative_routing, {"Direct", "Zero Inversion Null"}, "Direct"
        )
        if isinstance(advanced_controls, str):
            advanced_controls = advanced_controls.strip().lower() in {"1", "true", "yes", "on"}
        else:
            advanced_controls = bool(advanced_controls)
        effective_clamping = weight_clamping if advanced_controls else "None"
        effective_routing = negative_routing if advanced_controls else "Direct"

        text = _coerce_text(text)
        anima = weighting_mode == "Anima 1.0 (High-Scale Qwen)"
        anima_segments = cls._parse_weighted_segments(text, anima=True) if anima else None
        segments = ([(phrase, min(weight, 3.5)) for phrase, weight, _ in anima_segments]
                    if anima else cls._parse_weighted_segments(text))

        weight_dict = {}
        seen_pairs = set()
        for phrase, weight in segments:
            if weight == 1.0 or (phrase, weight) in seen_pairs:
                continue
            seen_pairs.add((phrase, weight))
            key, suffix = phrase, 2
            while key in weight_dict:
                # Same phrase, different weight: keep both instead of overwriting.
                key = f"{phrase} #{suffix}"
                suffix += 1
            weight_dict[key] = weight

        if anima:
            text_out = "".join(
                f"({phrase}:{cls._fmt_weight(cls._apply_clamp(min(weight, 3.5), effective_clamping))})" if explicit
                else phrase for phrase, weight, explicit in anima_segments
            )
        elif weighting_mode == "SDXL / CLIP (Standard)":
            text_out = cls._format_bracket_text(segments, effective_clamping)
        else:
            text_out = cls._format_clean_text(segments, effective_clamping, effective_routing)

        negpip_text = cls._format_bracket_text(segments, effective_clamping)

        conditioning = None
        if clip is not None:

            conditioning = PromptPaletteEditor._encode(clip, text_out)

        token_stats = count_clip_tokens(text_out) if clip_counting_applies(clip) else None
        clip_token_count = token_stats["tokens"] if token_stats is not None else -1

        return io.NodeOutput(text_out, weight_dict, negpip_text, conditioning,
                              model, clip, clip_token_count)
