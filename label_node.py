"""Standalone ComfyUI visual label and workflow-organization node (LabelPal).

This module is intentionally independent of Prompt Palette's prompt resolution,
wildcard library, and LoRA subsystems so it works as a general-purpose ComfyUI
canvas utility in any workflow.
"""

from __future__ import annotations

import inspect

from .comfy_compat import io

_SCHEMA_SUPPORTS_SEARCH_ALIASES = "search_aliases" in inspect.signature(io.Schema).parameters

DEFAULT_TITLE = "STAGE 01 · Workflow Section"
DEFAULT_NOTE = (
    "Double-click anywhere (or press **Enter**) to pick any color, theme, icon & orientation.\n"
    "- Use `TAG · Title` for an eyebrow badge\n"
    "- Supports **bold**, *italic*, `code` (click to copy) & `- [ ]` checklists"
)


class _StandaloneV3Node(io.ComfyNode):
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


class LabelPal(_StandaloneV3Node):
    """Zero-cost visual section label, tape, sticky note, pill, and bookmark node for ComfyUI."""

    COLOR_PRESETS = (
        "amber",
        "cherry",
        "tangerine",
        "lime",
        "cyan",
        "plum",
        "cream",
        "slate",
        "custom",
    )
    STYLE_VARIANTS = (
        "card",
        "tape",
        "sticky",
        "pill",
        "bookmark",
        "banner",
        "minimal",
        "text",
    )
    TEXT_SIZES = ("sm", "md", "lg", "xl")
    ORIENTATIONS = ("horizontal", "vertical")
    ICONS = (
        "none",
        "spark",
        "layers",
        "sliders",
        "bolt",
        "camera",
        "wand",
        "pin",
        "flag",
        "warning",
        "check",
        "link",
        "eye",
        "rocket",
    )
    TEXT_ALIGNS = ("left", "center", "right")

    @classmethod
    def define_schema(cls) -> io.Schema:
        schema_kwargs = {
            "node_id": "LabelPal",
            "display_name": "LabelPal",
            "category": "PromptPalette",
            "is_output_node": False,
            "description": (
                "LabelPal (by z3rofeels): standalone visual workflow labeler with "
                "custom colors, Washi Tape, Sticky Note, Pill, Bookmark Navigator, "
                "Banner, Card, Minimal & frameless Text themes, horizontal/vertical "
                "orientation, and interactive checklists. Zero backend execution cost."
            ),
            "inputs": [
                io.String.Input(
                    "title",
                    display_name="Title",
                    tooltip="Main heading text. Use 'TAG · Heading' to show an eyebrow badge above the title.",
                    multiline=False,
                    default=DEFAULT_TITLE,
                    dynamic_prompts=False,
                ),
                io.String.Input(
                    "note",
                    display_name="Note",
                    tooltip="Optional supporting instructions. Supports '- ' bullets, '1. ' steps, '- [ ] ' checklists, **bold**, *italic*, > callouts, and `code` chips.",
                    multiline=True,
                    default=DEFAULT_NOTE,
                    optional=True,
                    dynamic_prompts=False,
                ),
                io.Combo.Input(
                    "color_preset",
                    display_name="Color",
                    tooltip="Coordinated studio color preset, or 'custom' when using any hex color.",
                    options=list(cls.COLOR_PRESETS),
                    default="amber",
                    optional=True,
                ),
                io.Combo.Input(
                    "style_variant",
                    display_name="Theme",
                    tooltip="Card, Tape (masking/washi tape), Sticky (folded paper note), Pill (compact tag), Bookmark (canvas jump ribbon), Banner, Minimal, or Text (pure floating text).",
                    options=list(cls.STYLE_VARIANTS),
                    default="card",
                    optional=True,
                ),
                io.Combo.Input(
                    "text_size",
                    display_name="Size",
                    tooltip="Typography scale for the heading and supporting text (S, M, L, XL).",
                    options=list(cls.TEXT_SIZES),
                    default="md",
                    optional=True,
                ),
                io.String.Input(
                    "custom_color",
                    display_name="Custom Color",
                    tooltip="Optional custom hex color (e.g. #ff4f8b). Overrides the color preset when set.",
                    multiline=False,
                    default="",
                    optional=True,
                    dynamic_prompts=False,
                ),
                io.Combo.Input(
                    "orientation",
                    display_name="Orientation",
                    tooltip="Horizontal or vertical spine orientation.",
                    options=list(cls.ORIENTATIONS),
                    default="horizontal",
                    optional=True,
                ),
                io.Combo.Input(
                    "icon",
                    display_name="Icon",
                    tooltip="Optional studio icon badge displayed beside the title.",
                    options=list(cls.ICONS),
                    default="none",
                    optional=True,
                ),
                io.Combo.Input(
                    "text_align",
                    display_name="Align",
                    tooltip="Text alignment (left, center, or right).",
                    options=list(cls.TEXT_ALIGNS),
                    default="left",
                    optional=True,
                ),
            ],
            "outputs": [],
        }
        if _SCHEMA_SUPPORTS_SEARCH_ALIASES:
            schema_kwargs["search_aliases"] = [
                "label",
                "note",
                "sticky note",
                "washi tape",
                "tape",
                "pill",
                "bookmark",
                "section header",
                "banner",
                "callout",
                "checklist",
                "workflow guide",
            ]
        return io.Schema(**schema_kwargs)

    @classmethod
    def execute(cls, **_kwargs) -> io.NodeOutput:
        return io.NodeOutput()


__all__ = ["LabelPal", "DEFAULT_TITLE", "DEFAULT_NOTE"]
