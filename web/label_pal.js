/**
 * LabelPal — Standalone ComfyUI Visual Workflow Labeler (2026 Edition).
 *
 * Intentionally decoupled from Prompt Palette's editor/library runtime so it
 * operates independently on any ComfyUI canvas (Classic LiteGraph & Nodes 2.0)
 * with zero backend overhead and zero inline style attributes.
 */
import { app } from "../../scripts/app.js";

const CSS_HREF = new URL("./css/label_pal.css", import.meta.url).href;
const PROPERTY_KEY = "label_pal_v1";
const WIDGET_NAMES = [
  "title",
  "note",
  "color_preset",
  "style_variant",
  "text_size",
  "custom_color",
  "orientation",
  "icon",
  "text_align",
];

export const DEFAULT_TITLE = "STAGE 01 · Workflow Section";
export const DEFAULT_NOTE =
  "Double-click anywhere (or press **Enter**) to pick any color, theme, icon & orientation.\n"
  + "- Use `TAG · Title` for an eyebrow badge\n"
  + "- Supports **bold**, *italic*, `code` (click to copy) & `- [ ]` checklists";

export const COLOR_PRESETS = Object.freeze([
  { id: "amber", label: "Cinder Amber", accent: "#dfa352", color: "#332617", bgcolor: "#191613" },
  { id: "cherry", label: "Cherry Cola", accent: "#ef6b67", color: "#381d20", bgcolor: "#1c1416" },
  { id: "tangerine", label: "Orange Fizz", accent: "#f28f46", color: "#382316", bgcolor: "#1c1613" },
  { id: "lime", label: "Lime Mint", accent: "#62c896", color: "#193328", bgcolor: "#131b17" },
  { id: "cyan", label: "Ocean Cyan", accent: "#55cae0", color: "#183038", bgcolor: "#131a1f" },
  { id: "plum", label: "Grape Pop", accent: "#b194f2", color: "#29213b", bgcolor: "#171520" },
  { id: "cream", label: "Cream Soda", accent: "#dec9a4", color: "#302a21", bgcolor: "#1b1916" },
  { id: "slate", label: "Graphite", accent: "#9ab0c7", color: "#232a32", bgcolor: "#15181d" },
]);

const COLOR_MAP = new Map(COLOR_PRESETS.map((item) => [item.id, item]));

export const STYLE_VARIANTS = Object.freeze([
  { id: "card", label: "Card", tip: "Structured studio card with glowing accent bar" },
  { id: "tape", label: "Tape", tip: "Washi / masking tape with torn paper edges" },
  { id: "sticky", label: "Sticky", tip: "Tactile folded-corner sticky note" },
  { id: "pill", label: "Pill", tip: "Compact floating capsule tag" },
  { id: "bookmark", label: "Bookmark", tip: "Swallowtail ribbon bookmark for quick canvas jumps" },
  { id: "banner", label: "Banner", tip: "Full-width architectural stage header" },
  { id: "minimal", label: "Minimal", tip: "Quiet editorial hairline callout" },
  { id: "text", label: "Text", tip: "Pure floating canvas typography — zero box" },
]);

const FRAMELESS_VARIANTS = new Set(["text", "tape", "sticky", "pill", "bookmark"]);

const TEXT_SIZES = Object.freeze([
  { id: "sm", label: "S", tip: "Compact text" },
  { id: "md", label: "M", tip: "Standard text" },
  { id: "lg", label: "L", tip: "Large text" },
  { id: "xl", label: "XL", tip: "Display header text" },
]);

const ORIENTATIONS = Object.freeze([
  { id: "horizontal", label: "H", tip: "Horizontal label" },
  { id: "vertical", label: "V", tip: "Vertical spine label" },
]);

const TEXT_ALIGNS = Object.freeze([
  { id: "left", label: "L", tip: "Align left" },
  { id: "center", label: "C", tip: "Align center" },
  { id: "right", label: "R", tip: "Align right" },
]);

export const ICONS = Object.freeze([
  { id: "none", label: "No icon" },
  { id: "spark", label: "Spark" },
  { id: "layers", label: "Layers" },
  { id: "sliders", label: "Sliders" },
  { id: "bolt", label: "Bolt" },
  { id: "camera", label: "Camera" },
  { id: "wand", label: "Wand" },
  { id: "pin", label: "Pin" },
  { id: "flag", label: "Flag" },
  { id: "warning", label: "Warning" },
  { id: "check", label: "Check" },
  { id: "link", label: "Link" },
  { id: "eye", label: "Eye" },
  { id: "rocket", label: "Rocket" },
]);

const VALID_VARIANTS = new Set(STYLE_VARIANTS.map((item) => item.id));
const VALID_SIZES = new Set(TEXT_SIZES.map((item) => item.id));
const VALID_ORIENTATIONS = new Set(ORIENTATIONS.map((item) => item.id));
const VALID_ALIGNS = new Set(TEXT_ALIGNS.map((item) => item.id));
const VALID_ICONS = new Set(ICONS.map((item) => item.id));

let stylesheetPromise = null;
let dynamicStyleEl = null;
const dynamicRules = new Map();
let nextScopeId = 1;
let copiedStyleClipboard = null;

// ============================================================================
// STANDALONE COLOR MATH & CSSOM DYNAMIC SCOPING (ZERO INLINE STYLES)
// ============================================================================

export function normalizeHexColor(value) {
  if (typeof value !== "string") return "";
  const cleaned = value.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
    return `#${cleaned[0]}${cleaned[0]}${cleaned[1]}${cleaned[1]}${cleaned[2]}${cleaned[2]}`.toLowerCase();
  }
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    return `#${cleaned.toLowerCase()}`;
  }
  return "";
}

function hexToRgb(hex) {
  const norm = normalizeHexColor(hex);
  if (!norm) return null;
  return {
    r: parseInt(norm.slice(1, 3), 16),
    g: parseInt(norm.slice(3, 5), 16),
    b: parseInt(norm.slice(5, 7), 16),
  };
}

function rgbToHex(r, g, b) {
  const clamp = (n) => Math.max(0, Math.min(255, Math.round(n)));
  return `#${[clamp(r), clamp(g), clamp(b)].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
}

function rgbToHsl(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case rn:
        h = (gn - bn) / d + (gn < bn ? 6 : 0);
        break;
      case gn:
        h = (bn - rn) / d + 2;
        break;
      default:
        h = (rn - gn) / d + 4;
        break;
    }
    h *= 60;
  }
  return { h, s: s * 100, l: l * 100 };
}

function hslToRgb(h, s, l) {
  const sn = Math.max(0, Math.min(100, s)) / 100;
  const ln = Math.max(0, Math.min(100, l)) / 100;
  const c = (1 - Math.abs(2 * ln - 1)) * sn;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = ln - c / 2;
  let rn = 0;
  let gn = 0;
  let bn = 0;
  const hue = ((h % 360) + 360) % 360;
  if (hue < 60) [rn, gn, bn] = [c, x, 0];
  else if (hue < 120) [rn, gn, bn] = [x, c, 0];
  else if (hue < 180) [rn, gn, bn] = [0, c, x];
  else if (hue < 240) [rn, gn, bn] = [0, x, c];
  else if (hue < 300) [rn, gn, bn] = [x, 0, c];
  else [rn, gn, bn] = [c, 0, x];
  return {
    r: Math.round((rn + m) * 255),
    g: Math.round((gn + m) * 255),
    b: Math.round((bn + m) * 255),
  };
}

function relativeLuminance(r, g, b) {
  const lin = (channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function deriveCustomPalette(rawHex) {
  const hex = normalizeHexColor(rawHex);
  const rgb = hexToRgb(hex);
  if (!rgb) return null;

  const { h, s, l } = rgbToHsl(rgb.r, rgb.g, rgb.b);
  const lum = relativeLuminance(rgb.r, rgb.g, rgb.b);
  const accentInk = lum > 0.36 ? "#15120f" : "#f8fafc";

  const bgRgb = hslToRgb(h, Math.min(s, 30), 10);
  const bgElevRgb = hslToRgb(h, Math.min(s, 34), 14.5);
  const chromeRgb = hslToRgb(h, Math.min(s, 36), 19);

  const paperSat = Math.max(20, Math.min(s, 66));
  const paperRgb = hslToRgb(h, paperSat, 88);
  const paperRgb2 = hslToRgb(h, paperSat, 81);
  const paperInkRgb = hslToRgb(h, Math.min(s, 45), 12);
  const paperMutedRgb = hslToRgb(h, Math.min(s, 38), 28);

  const tapeL = Math.max(46, Math.min(74, l < 32 ? 56 : l));
  const tapeRgb = hslToRgb(h, Math.min(s, 78), tapeL);
  const tapeLum = relativeLuminance(tapeRgb.r, tapeRgb.g, tapeRgb.b);
  const tapeInk = tapeLum > 0.36 ? "#17120c" : "#f8fafc";

  return {
    hex,
    bg: rgbToHex(bgRgb.r, bgRgb.g, bgRgb.b),
    bgElev: rgbToHex(bgElevRgb.r, bgElevRgb.g, bgElevRgb.b),
    nodeColor: rgbToHex(chromeRgb.r, chromeRgb.g, chromeRgb.b),
    nodeBgcolor: rgbToHex(bgRgb.r, bgRgb.g, bgRgb.b),
    accent: hex,
    border: `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.42)`,
    accentSoft: `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.17)`,
    accentGlow: `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.3)`,
    accentInk,
    paperBg: rgbToHex(paperRgb.r, paperRgb.g, paperRgb.b),
    paperBg2: rgbToHex(paperRgb2.r, paperRgb2.g, paperRgb2.b),
    paperInk: rgbToHex(paperInkRgb.r, paperInkRgb.g, paperInkRgb.b),
    paperMuted: rgbToHex(paperMutedRgb.r, paperMutedRgb.g, paperMutedRgb.b),
    paperBorder: `rgba(${paperInkRgb.r}, ${paperInkRgb.g}, ${paperInkRgb.b}, 0.22)`,
    tapeBg: `rgba(${tapeRgb.r}, ${tapeRgb.g}, ${tapeRgb.b}, 0.88)`,
    tapeInk,
  };
}

function flushDynamicStyles() {
  if (typeof document === "undefined" || !document.head) return;
  if (!dynamicStyleEl || !dynamicStyleEl.isConnected) {
    dynamicStyleEl = document.querySelector('style[data-label-pal-dynamic="true"]');
    if (!dynamicStyleEl) {
      dynamicStyleEl = document.createElement("style");
      dynamicStyleEl.dataset.labelPalDynamic = "true";
      document.head.appendChild(dynamicStyleEl);
    }
  }
  const chunks = [];
  for (const [selector, vars] of dynamicRules.entries()) {
    const decls = [];
    for (const [prop, val] of Object.entries(vars)) {
      if (val != null && val !== "") decls.push(`${prop}:${val}`);
    }
    if (decls.length) chunks.push(`${selector}{${decls.join(";")}}`);
  }
  dynamicStyleEl.textContent = chunks.join("\n");
}

function setScopedVars(selector, vars) {
  if (!vars || !Object.keys(vars).length) {
    if (dynamicRules.delete(selector)) flushDynamicStyles();
    return;
  }
  dynamicRules.set(selector, vars);
  flushDynamicStyles();
}

function clearScopedVars(selector) {
  if (dynamicRules.delete(selector)) flushDynamicStyles();
}

// ============================================================================
// STYLESHEET & UTILITIES
// ============================================================================

function ensureLabelPalStylesheet() {
  if (stylesheetPromise) return stylesheetPromise;
  if (typeof document === "undefined") return Promise.resolve(null);
  const existing = document.querySelector('link[data-label-pal-style="label-pal"]');
  if (existing) {
    stylesheetPromise = Promise.resolve(existing);
    return stylesheetPromise;
  }
  stylesheetPromise = new Promise((resolve, reject) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = CSS_HREF;
    link.dataset.labelPalStyle = "label-pal";
    link.addEventListener("load", () => resolve(link), { once: true });
    link.addEventListener("error", () => {
      link.remove();
      stylesheetPromise = null;
      reject(new Error(`LabelPal failed to load stylesheet: ${CSS_HREF}`));
    }, { once: true });
    document.head.appendChild(link);
  });
  return stylesheetPromise;
}

function isComfyQueueShortcut(event) {
  return !event.isComposing && event.keyCode !== 229 && !event.altKey
    && (event.ctrlKey || event.metaKey) && event.key === "Enter";
}

function installKeyboardBoundary(target) {
  if (!target?.addEventListener) return () => {};
  const stop = (event) => {
    if (!isComfyQueueShortcut(event)) event.stopPropagation();
  };
  const events = ["keydown", "keyup", "keypress", "copy", "cut", "paste"];
  for (const type of events) target.addEventListener(type, stop);
  return () => {
    for (const type of events) target.removeEventListener(type, stop);
  };
}

function nodeIsActive(node) {
  return Boolean(node && !node._lpDisposed && (node.graph || app?.graph?.getNodeById?.(node.id)));
}

function findVueNodeElement(node) {
  if (typeof document === "undefined" || node?.id == null) return null;
  try {
    const escaped = String(node.id).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return document.querySelector(`.lg-node[data-node-id="${escaped}"]`);
  } catch {
    return null;
  }
}

function nodeUsesVueDom(node) {
  return Boolean(findVueNodeElement(node));
}

function hideBackingWidget(node, widget) {
  if (!widget) return;
  widget.options ||= {};
  widget.hidden = true;
  widget.options.hidden = true;
  widget.options.canvasOnly = true;
  if (!nodeUsesVueDom(node)) {
    if (!widget._lpClassicHiddenState) {
      widget._lpClassicHiddenState = {
        type: widget.type,
        draw: widget.draw,
        computeSize: widget.computeSize,
      };
    }
    widget.type = "hidden";
    widget.draw = () => {};
    widget.computeSize = () => [0, -4];
  } else if (widget._lpClassicHiddenState) {
    widget.type = widget._lpClassicHiddenState.type;
    widget.draw = widget._lpClassicHiddenState.draw;
    widget.computeSize = widget._lpClassicHiddenState.computeSize;
  }
  if (widget.element) {
    widget.element.hidden = true;
    widget.element.classList?.add("lp-hidden-native-widget");
    widget.element.setAttribute?.("aria-hidden", "true");
  }
}

function hideAllBackingWidgets(node) {
  for (const name of WIDGET_NAMES) {
    const widget = node.widgets?.find((candidate) => candidate?.name === name);
    if (widget) hideBackingWidget(node, widget);
  }
}

function installResponsiveWidgetWidth(node, domWidget) {
  if (!domWidget || domWidget._lpWidthGuard) return () => {};
  const original = Object.getOwnPropertyDescriptor(domWidget, "width");
  if (original && original.configurable === false) return () => {};
  let vueWidth = original?.value ?? domWidget.width;
  Object.defineProperty(domWidget, "width", {
    configurable: true,
    enumerable: original?.enumerable ?? true,
    get() {
      if (!nodeUsesVueDom(node)) return undefined;
      if (original?.get) {
        try { return original.get.call(this); } catch { return vueWidth; }
      }
      return vueWidth;
    },
    set(value) {
      if (!nodeUsesVueDom(node)) return;
      if (original?.set) {
        try { original.set.call(this, value); return; } catch {}
      }
      vueWidth = value;
    },
  });
  Object.defineProperty(domWidget, "_lpWidthGuard", { value: true, configurable: true });
  return () => {
    try {
      delete domWidget._lpWidthGuard;
      if (original) Object.defineProperty(domWidget, "width", original);
      else delete domWidget.width;
    } catch {}
  };
}

function parseNumericSize(size) {
  if (!size || typeof size.length !== "number" || size.length < 2) return null;
  const w = Number(size[0]);
  const h = Number(size[1]);
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? [w, h] : null;
}

// ============================================================================
// STATE NORMALIZATION, MARKDOWN & AUTO-FIT HELPERS
// ============================================================================

export function normalizeState(raw = {}, { useStarterDefaults = false } = {}) {
  const hasExplicitTitle = typeof raw.title === "string";
  const hasExplicitNote = typeof raw.note === "string";
  const title = hasExplicitTitle ? raw.title : (useStarterDefaults ? DEFAULT_TITLE : "Section Label");
  const note = hasExplicitNote ? raw.note : (useStarterDefaults ? DEFAULT_NOTE : "");
  const customColor = normalizeHexColor(raw.custom_color);
  const rawPreset = typeof raw.color_preset === "string" ? raw.color_preset : "amber";
  const colorPreset = customColor
    ? (COLOR_MAP.has(rawPreset) ? rawPreset : "custom")
    : (COLOR_MAP.has(rawPreset) ? rawPreset : "amber");
  const styleVariant = VALID_VARIANTS.has(raw.style_variant) ? raw.style_variant : "card";
  const textSize = VALID_SIZES.has(raw.text_size) ? raw.text_size : "md";
  const orientation = VALID_ORIENTATIONS.has(raw.orientation) ? raw.orientation : "horizontal";
  const icon = VALID_ICONS.has(raw.icon) ? raw.icon : "none";
  const textAlign = VALID_ALIGNS.has(raw.text_align) ? raw.text_align : "left";

  return {
    version: 2,
    title,
    note,
    color_preset: colorPreset,
    style_variant: styleVariant,
    text_size: textSize,
    custom_color: customColor,
    orientation,
    icon,
    text_align: textAlign,
  };
}

function readStateFromNodeOrInfo(node, info = null) {
  const propCandidate = info?.properties?.[PROPERTY_KEY] ?? node?.properties?.[PROPERTY_KEY];
  if (propCandidate && typeof propCandidate === "object") {
    return normalizeState(propCandidate, { useStarterDefaults: false });
  }
  const named = info?.widgets_values_named;
  if (named && typeof named === "object") {
    return normalizeState(named, { useStarterDefaults: false });
  }
  const values = Array.isArray(info?.widgets_values) ? info.widgets_values : null;
  if (values) {
    return normalizeState({
      title: values[0],
      note: values[1],
      color_preset: values[2],
      style_variant: values[3],
      text_size: values[4],
      custom_color: values[5],
      orientation: values[6],
      icon: values[7],
      text_align: values[8],
    }, { useStarterDefaults: false });
  }
  const fromWidgets = {};
  let foundAnyWidget = false;
  for (const name of WIDGET_NAMES) {
    const widget = node?.widgets?.find((candidate) => candidate?.name === name);
    if (widget && widget.value !== undefined) {
      fromWidgets[name] = widget.value;
      foundAnyWidget = true;
    }
  }
  return normalizeState(fromWidgets, { useStarterDefaults: !foundAnyWidget });
}

export function splitTitleParts(rawTitle) {
  const trimmed = String(rawTitle ?? "").trim();
  if (!trimmed) return { kicker: "", heading: "Untitled Label", empty: true };
  for (const sep of [" · ", " // "]) {
    const idx = trimmed.indexOf(sep);
    if (idx > 0 && idx + sep.length < trimmed.length) {
      const kicker = trimmed.slice(0, idx).trim();
      const heading = trimmed.slice(idx + sep.length).trim();
      if (kicker && heading && kicker.length <= 36) {
        return { kicker, heading, empty: false };
      }
    }
  }
  return { kicker: "", heading: trimmed, empty: false };
}

export function toggleChecklistLine(rawNote, lineIndex) {
  const lines = String(rawNote ?? "").replace(/\r\n/g, "\n").split("\n");
  if (lineIndex < 0 || lineIndex >= lines.length) return String(rawNote ?? "");
  lines[lineIndex] = lines[lineIndex].replace(
    /^(\s*(?:[-*•])\s+)\[([ xX])\]/,
    (_, prefix, state) => `${prefix}[${state.toLowerCase() === "x" ? " " : "x"}]`
  );
  return lines.join("\n");
}

export function computeAutoFitSize(state) {
  const sizeScale = { sm: 0.88, md: 1, lg: 1.18, xl: 1.42 }[state.text_size] || 1;
  const { kicker, heading } = splitTitleParts(state.title);
  const noteLines = String(state.note ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const longestTitle = Math.max(heading.length, kicker.length * 0.72);
  const longestNote = noteLines.reduce((acc, line) => Math.max(acc, Math.min(line.length, 62)), 0);
  const hasNote = noteLines.length > 0;

  let w = 280;
  let h = 110;

  if (state.style_variant === "pill") {
    w = Math.max(180, Math.min(460, Math.round((longestTitle * 9.5 + (kicker ? 86 : 44) + (state.icon !== "none" ? 26 : 0)) * sizeScale)));
    h = hasNote ? Math.round((78 + noteLines.length * 22) * sizeScale) : Math.round(56 * sizeScale);
  } else if (state.style_variant === "tape") {
    w = Math.max(220, Math.min(540, Math.round((Math.max(longestTitle, longestNote * 0.78) * 10 + 76) * sizeScale)));
    h = hasNote ? Math.round((86 + noteLines.length * 22) * sizeScale) : Math.round(66 * sizeScale);
  } else if (state.style_variant === "bookmark") {
    w = Math.max(230, Math.min(480, Math.round((longestTitle * 10 + 104) * sizeScale)));
    h = hasNote ? Math.round((92 + noteLines.length * 22) * sizeScale) : Math.round(74 * sizeScale);
  } else if (state.style_variant === "sticky") {
    w = Math.max(250, Math.min(380, Math.round((Math.max(longestTitle, longestNote * 0.75) * 8 + 70) * sizeScale)));
    h = Math.max(180, Math.min(420, Math.round((110 + noteLines.length * 25) * sizeScale)));
  } else if (state.style_variant === "text") {
    w = Math.max(180, Math.min(620, Math.round((Math.max(longestTitle, longestNote * 0.72) * 10.2 + 64) * sizeScale)));
    h = hasNote ? Math.round((70 + noteLines.length * 22) * sizeScale) : Math.round(54 * sizeScale);
  } else if (state.style_variant === "banner") {
    w = Math.max(360, Math.min(680, Math.round((Math.max(longestTitle, longestNote * 0.8) * 10 + 96) * sizeScale)));
    h = hasNote ? Math.round((96 + noteLines.length * 22) * sizeScale) : Math.round(80 * sizeScale);
  } else {
    w = Math.max(260, Math.min(480, Math.round((Math.max(longestTitle, longestNote * 0.78) * 8.4 + 84) * sizeScale)));
    h = hasNote ? Math.round((100 + noteLines.length * 24) * sizeScale) : Math.round(88 * sizeScale);
  }

  if (state.orientation === "vertical") {
    return [Math.max(58, Math.min(220, h)), Math.max(180, Math.min(620, w))];
  }
  return [w, h];
}

// ============================================================================
// SVG ICONS (SELF-CONTAINED STUDIO GLYPHS)
// ============================================================================

function uiIconMarkup(kind, size = 13) {
  const attrs = `width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"`;
  switch (kind) {
    case "edit":
      return `<svg ${attrs}><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z"/></svg>`;
    case "nav":
      return `<svg ${attrs}><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>`;
    case "fit":
      return `<svg ${attrs}><path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/></svg>`;
    case "check":
      return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 12 5 5L20 6"/></svg>`;
    case "spark":
      return `<svg ${attrs}><path d="M12 3l1.9 5.3L19 10l-5.1 1.7L12 17l-1.9-5.3L5 10l5.1-1.7Z"/></svg>`;
    case "layers":
      return `<svg ${attrs}><path d="m12 2 9 5-9 5-9-5 9-5Z"/><path d="m3 12 9 5 9-5"/><path d="m3 17 9 5 9-5"/></svg>`;
    case "sliders":
      return `<svg ${attrs}><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>`;
    case "bolt":
      return `<svg ${attrs}><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>`;
    case "camera":
      return `<svg ${attrs}><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>`;
    case "wand":
      return `<svg ${attrs}><path d="m15 4-1 2 2 1-2 1 1 2-2-1-1 2-1-2-2 1 1-2-2-1 2-1-1-2 2 1 1-2 1 2Z"/><path d="m3 21 9-9"/></svg>`;
    case "pin":
      return `<svg ${attrs}><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1Z"/></svg>`;
    case "flag":
      return `<svg ${attrs}><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/></svg>`;
    case "warning":
      return `<svg ${attrs}><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`;
    case "link":
      return `<svg ${attrs}><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`;
    case "eye":
      return `<svg ${attrs}><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`;
    case "rocket":
      return `<svg ${attrs}><path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/><path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/></svg>`;
    default:
      return "";
  }
}

// ============================================================================
// CANVAS CHROME & WORKFLOW BOOKMARK NAVIGATION
// ============================================================================

function ensureClassicFramelessCanvasPatch() {
  const canvasProto = globalThis.LGraphCanvas?.prototype || app?.canvas?.constructor?.prototype;
  if (!canvasProto || canvasProto._lpFramelessPatched) return;
  canvasProto._lpFramelessPatched = true;

  if (typeof canvasProto.drawNodeShape === "function") {
    const origDrawNodeShape = canvasProto.drawNodeShape;
    canvasProto.drawNodeShape = function (node, ctx, size, fgcolor, bgcolor, selected) {
      if (node?._lpFrameless) {
        if (selected && ctx && size) {
          ctx.save();
          ctx.strokeStyle = "rgba(255, 255, 255, 0.34)";
          ctx.lineWidth = 1;
          ctx.setLineDash([4, 4]);
          ctx.strokeRect(0, 0, size[0], size[1]);
          ctx.setLineDash([]);
          ctx.fillStyle = "rgba(255, 255, 255, 0.45)";
          ctx.beginPath();
          ctx.moveTo(size[0] - 10, size[1]);
          ctx.lineTo(size[0], size[1] - 10);
          ctx.lineTo(size[0], size[1]);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }
        return;
      }
      return origDrawNodeShape.apply(this, arguments);
    };
  }
}

function installBadgeGuard(node) {
  if (!node || node._lpBadgeGuarded) return;
  const desc = Object.getOwnPropertyDescriptor(node, "badges");
  if (desc && desc.configurable === false) return;
  let stored = Array.isArray(node.badges) ? node.badges : [];
  Object.defineProperty(node, "badges", {
    configurable: true,
    enumerable: true,
    get() {
      return node._lpFrameless ? [] : stored;
    },
    set(val) {
      stored = Array.isArray(val) ? val : [];
    },
  });
  Object.defineProperty(node, "_lpBadgeGuarded", { value: true, configurable: true });
}

function restoreNodeChromeState(node) {
  if (!node) return;
  node._lpFrameless = false;
  if (node._lpTitleWrapped) {
    if (node._lpHadOwnGetTitle) node.getTitle = node._lpOrigGetTitle;
    else delete node.getTitle;
    delete node._lpTitleWrapped;
    delete node._lpHadOwnGetTitle;
    delete node._lpOrigGetTitle;
  }
  if (node._lpTitleModeSaved) {
    if (node._lpHadOwnTitleMode && node._lpOrigTitleModeDesc) {
      try {
        Object.defineProperty(node, "title_mode", node._lpOrigTitleModeDesc);
      } catch {}
    } else {
      try {
        delete node.title_mode;
      } catch {}
    }
    delete node._lpTitleModeSaved;
    delete node._lpHadOwnTitleMode;
    delete node._lpOrigTitleModeDesc;
  }
}

function applyNodeChrome(node, state, { frameless = false, surface = null } = {}) {
  if (!node) return;
  ensureClassicFramelessCanvasPatch();
  installBadgeGuard(node);

  const customPalette = state.custom_color ? deriveCustomPalette(state.custom_color) : null;
  const preset = COLOR_MAP.get(state.color_preset) || COLOR_PRESETS[0];
  const graph = node.graph;

  node._lpFrameless = Boolean(frameless);

  if (frameless) {
    if (!node._lpTitleWrapped) {
      node._lpTitleWrapped = true;
      node._lpHadOwnGetTitle = Object.prototype.hasOwnProperty.call(node, "getTitle");
      node._lpOrigGetTitle = node.getTitle;
      node.getTitle = () => "";
    }
    if (!node._lpTitleModeSaved) {
      const ownDesc = Object.getOwnPropertyDescriptor(node, "title_mode");
      node._lpTitleModeSaved = true;
      node._lpHadOwnTitleMode = Boolean(ownDesc);
      node._lpOrigTitleModeDesc = ownDesc || null;
    }
    try {
      const ownDesc = Object.getOwnPropertyDescriptor(node, "title_mode");
      if (!ownDesc || ownDesc.configurable) {
        Object.defineProperty(node, "title_mode", {
          value: globalThis.LiteGraph?.NO_TITLE ?? 1,
          writable: true,
          configurable: true,
          enumerable: true,
        });
      }
    } catch {}
  } else {
    restoreNodeChromeState(node);
  }

  const vueNode = findVueNodeElement(node);
  vueNode?.classList?.toggle("lp-vue-frameless", Boolean(frameless));

  let domHost = surface?.parentElement;
  for (let depth = 0; depth < 2 && domHost; depth++) {
    if (domHost === document.body || domHost.classList?.contains("lg-node")) break;
    domHost.classList?.toggle("lp-frameless-host", Boolean(frameless));
    domHost = domHost.parentElement;
  }

  const nodeColor = customPalette ? customPalette.nodeColor : preset.color;
  const nodeBgcolor = customPalette ? customPalette.nodeBgcolor : preset.bgcolor;

  const updates = frameless
    ? [
        ["color", "transparent"],
        ["bgcolor", "transparent"],
        ["boxcolor", "transparent"],
      ]
    : [
        ["color", nodeColor],
        ["bgcolor", nodeBgcolor],
        ["boxcolor", nodeColor],
      ];
  for (const [property, newValue] of updates) {
    const oldValue = node[property];
    node[property] = newValue;
    if ((property === "color" || property === "bgcolor") && typeof graph?.trigger === "function") {
      try {
        graph.trigger("node:property:changed", {
          nodeId: node.id,
          property,
          oldValue,
          newValue,
        });
      } catch {}
    }
  }
  node.setDirtyCanvas?.(true, true);
  graph?.setDirtyCanvas?.(true, true);
}

function collectGraphLabels(node) {
  const nodes = node?.graph?._nodes || app?.graph?._nodes || [];
  const entries = [];
  for (const candidate of nodes) {
    if (!candidate || (candidate.comfyClass !== "LabelPal" && candidate.type !== "LabelPal")) continue;
    const st = typeof candidate._lpGetState === "function"
      ? candidate._lpGetState()
      : readStateFromNodeOrInfo(candidate);
    const { kicker, heading } = splitTitleParts(st.title);
    const preset = COLOR_MAP.get(st.color_preset) || COLOR_PRESETS[0];
    entries.push({
      node: candidate,
      isBookmark: st.style_variant === "bookmark",
      variant: st.style_variant,
      accent: st.custom_color || preset.accent,
      title: kicker ? `${kicker} · ${heading}` : heading,
      x: Number(candidate.pos?.[0]) || 0,
      y: Number(candidate.pos?.[1]) || 0,
    });
  }
  entries.sort((a, b) => {
    if (a.isBookmark !== b.isBookmark) return a.isBookmark ? -1 : 1;
    if (Math.abs(a.x - b.x) > 120) return a.x - b.x;
    return a.y - b.y;
  });
  return entries;
}

function centerCanvasOnNode(targetNode) {
  const canvas = app?.canvas;
  if (!canvas || !targetNode) return;
  if (typeof canvas.centerOnNode === "function") {
    canvas.centerOnNode(targetNode);
    canvas.setDirty?.(true, true);
    return;
  }
  const ds = canvas.ds;
  const el = canvas.canvas;
  if (ds && Array.isArray(ds.offset) && el && Array.isArray(targetNode.pos)) {
    const scale = Number(ds.scale) || 1;
    const w = Number(targetNode.size?.[0]) || 240;
    const h = Number(targetNode.size?.[1]) || 100;
    const cx = targetNode.pos[0] + w / 2;
    const cy = targetNode.pos[1] + h / 2;
    ds.offset[0] = (el.width / (window.devicePixelRatio || 1)) / (2 * scale) - cx;
    ds.offset[1] = (el.height / (window.devicePixelRatio || 1)) / (2 * scale) - cy;
    canvas.setDirty?.(true, true);
  }
}

// ============================================================================
// SAFE RICH NOTE RENDERER (BOLD, ITALIC, CLICK-TO-COPY CODE, CHECKLISTS)
// ============================================================================

function appendFormattedInline(container, text) {
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;
  let lastIndex = 0;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      container.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      const code = document.createElement("code");
      code.className = "lp-code";
      code.textContent = token.slice(1, -1);
      code.title = "Click to copy";
      code.dataset.copyValue = token.slice(1, -1);
      container.appendChild(code);
    } else if (token.startsWith("**") && token.endsWith("**")) {
      const strong = document.createElement("strong");
      strong.textContent = token.slice(2, -2);
      container.appendChild(strong);
    } else if (token.startsWith("*") && token.endsWith("*")) {
      const em = document.createElement("em");
      em.textContent = token.slice(1, -1);
      container.appendChild(em);
    }
    lastIndex = pattern.lastIndex;
  }
  if (lastIndex < text.length) {
    container.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

function renderFormattedNote(container, rawNote, { onToggleCheck } = {}) {
  container.replaceChildren();
  const normalized = String(rawNote ?? "").replace(/\r\n/g, "\n");
  if (!normalized.trim()) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  const lines = normalized.split("\n");
  let currentList = null;

  const flushList = () => {
    if (currentList) {
      container.appendChild(currentList);
      currentList = null;
    }
  };

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex].trim();
    if (!line) {
      flushList();
      continue;
    }
    if (/^-{3,}$/.test(line)) {
      flushList();
      const hr = document.createElement("hr");
      hr.className = "lp-divider";
      container.appendChild(hr);
      continue;
    }
    const calloutMatch = /^>\s+(.+)$/.exec(line);
    if (calloutMatch) {
      flushList();
      const quote = document.createElement("div");
      quote.className = "lp-callout";
      appendFormattedInline(quote, calloutMatch[1]);
      container.appendChild(quote);
      continue;
    }

    const checkMatch = /^(?:[-*•])\s+\[([ xX])\]\s+(.+)$/.exec(line);
    const bulletMatch = !checkMatch ? /^(?:[-*•])\s+(.+)$/.exec(line) : null;
    const stepMatch = !checkMatch && !bulletMatch ? /^(\d{1,2})[.)]\s+(.+)$/.exec(line) : null;

    if (checkMatch || bulletMatch || stepMatch) {
      if (!currentList) {
        currentList = document.createElement("ul");
        currentList.className = "lp-note-list";
      }
      const li = document.createElement("li");
      li.className = "lp-note-item";

      if (checkMatch) {
        const checked = checkMatch[1].toLowerCase() === "x";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "lp-check-btn";
        btn.setAttribute("role", "checkbox");
        btn.setAttribute("aria-checked", checked ? "true" : "false");
        btn.title = checked ? "Mark incomplete" : "Mark complete";

        const box = document.createElement("span");
        box.className = "lp-check-box";
        box.innerHTML = uiIconMarkup("check", 10);
        btn.appendChild(box);

        const body = document.createElement("span");
        body.className = "lp-note-item-text";
        appendFormattedInline(body, checkMatch[2]);
        btn.appendChild(body);

        const idx = lineIndex;
        btn.addEventListener("click", (event) => {
          if (event.target?.closest?.(".lp-code")) return;
          event.stopPropagation();
          onToggleCheck?.(idx);
        });
        btn.addEventListener("dblclick", (event) => event.stopPropagation());
        li.appendChild(btn);
      } else {
        if (stepMatch) {
          const step = document.createElement("span");
          step.className = "lp-note-step";
          step.textContent = stepMatch[1];
          li.appendChild(step);
        } else {
          const dot = document.createElement("span");
          dot.className = "lp-note-bullet";
          dot.setAttribute("aria-hidden", "true");
          li.appendChild(dot);
        }
        const body = document.createElement("span");
        body.className = "lp-note-item-text";
        appendFormattedInline(body, stepMatch ? stepMatch[2] : bulletMatch[1]);
        li.appendChild(body);
      }
      currentList.appendChild(li);
      continue;
    }

    flushList();
    const para = document.createElement("p");
    para.className = "lp-note-para";
    appendFormattedInline(para, line);
    container.appendChild(para);
  }
  flushList();
}

// ============================================================================
// GEOMETRY GUARD
// ============================================================================

function installLabelGeometryGuard(node) {
  const originals = { computeSize: node.computeSize };
  let targetSize = null;
  let restoring = false;
  let disposed = false;
  const frames = new Set();
  const raf = globalThis.requestAnimationFrame || ((cb) => setTimeout(cb, 0));
  const caf = globalThis.cancelAnimationFrame || clearTimeout;

  const stopRestore = () => {
    restoring = false;
    for (const id of frames) caf(id);
    frames.clear();
    if (typeof document !== "undefined") {
      document.removeEventListener("pointerdown", stopRestore, true);
      document.removeEventListener("keydown", stopRestore, true);
    }
  };

  const restoreSize = (size) => {
    const parsed = parseNumericSize(size);
    if (!parsed || disposed) return;
    stopRestore();
    targetSize = parsed;
    restoring = true;
    if (typeof document !== "undefined") {
      document.addEventListener("pointerdown", stopRestore, true);
      document.addEventListener("keydown", stopRestore, true);
    }
    const f1 = raf(() => {
      frames.delete(f1);
      const f2 = raf(() => {
        frames.delete(f2);
        if (disposed || !restoring || !nodeIsActive(node)) return;
        try {
          const live = parseNumericSize(node.size);
          if (targetSize && (!live || Math.abs(live[0] - targetSize[0]) > 0.75 || Math.abs(live[1] - targetSize[1]) > 0.75)) {
            if (typeof node.setSize === "function") node.setSize([...targetSize]);
            else node.size = [...targetSize];
            node.graph?.setDirtyCanvas?.(true, true);
          }
        } finally {
          stopRestore();
        }
      });
      frames.add(f2);
    });
    frames.add(f1);
  };

  const computeSize = function () {
    const minWidth = this._lpEditing ? 310 : 54;
    const minHeight = this._lpEditing ? 286 : 36;
    const saved = restoring ? targetSize : null;
    if (saved) {
      return [
        Math.max(48, Math.min(minWidth, Math.ceil(saved[0]))),
        Math.max(32, Math.min(minHeight, Math.ceil(saved[1]))),
      ];
    }
    return [minWidth, minHeight];
  };

  node.computeSize = computeSize;

  return {
    restoreSize,
    restoringSize: () => (restoring ? targetSize : null),
    cleanup() {
      disposed = true;
      stopRestore();
      if (node.computeSize === computeSize) {
        if (originals.computeSize) node.computeSize = originals.computeSize;
        else delete node.computeSize;
      }
    },
  };
}

// ============================================================================
// SURFACE UI BUILDER
// ============================================================================

function buildLabelPalSurface(node, geometry) {
  const scopeId = `lp-${nextScopeId++}`;
  const scopeSelector = `.lp-surface[data-lp-id="${scopeId}"]`;

  const surface = document.createElement("div");
  surface.className = "lp-surface wg-root";
  surface.dataset.lpId = scopeId;
  surface.tabIndex = 0;
  surface.setAttribute("role", "region");
  surface.setAttribute("aria-label", "Workflow label");

  const cleanupKeyboard = installKeyboardBoundary(surface);

  const swatchButtonsHtml = COLOR_PRESETS.map((preset) => (
    `<button type="button" class="lp-swatch" role="radio" data-swatch="${preset.id}" `
    + `aria-label="${preset.label}" aria-checked="false" title="${preset.label}">${uiIconMarkup("check", 11)}</button>`
  )).join("");

  const variantButtonsHtml = STYLE_VARIANTS.map((variant) => (
    `<button type="button" class="lp-seg-btn" data-variant-btn="${variant.id}" `
    + `aria-pressed="false" title="${variant.tip}">${variant.label}</button>`
  )).join("");

  const sizeButtonsHtml = TEXT_SIZES.map((size) => (
    `<button type="button" class="lp-seg-btn" data-size-btn="${size.id}" `
    + `aria-pressed="false" title="${size.tip}" aria-label="${size.tip}">${size.label}</button>`
  )).join("");

  const orientButtonsHtml = ORIENTATIONS.map((orient) => (
    `<button type="button" class="lp-seg-btn" data-orient-btn="${orient.id}" `
    + `aria-pressed="false" title="${orient.tip}" aria-label="${orient.tip}">${orient.label}</button>`
  )).join("");

  const alignButtonsHtml = TEXT_ALIGNS.map((align) => (
    `<button type="button" class="lp-seg-btn" data-align-btn="${align.id}" `
    + `aria-pressed="false" title="${align.tip}" aria-label="${align.tip}">${align.label}</button>`
  )).join("");

  const iconOptionsHtml = ICONS.map((item) => (
    `<option value="${item.id}">${item.label}</option>`
  )).join("");

  surface.innerHTML = `
    <div class="lp-action-bar">
      <button type="button" class="lp-icon-btn" data-act="nav" title="Jump to workflow labels & bookmarks (Alt+Click for next)" aria-label="Jump to workflow labels" aria-expanded="false">
        ${uiIconMarkup("nav", 12)}
      </button>
      <button type="button" class="lp-icon-btn" data-act="edit" title="Edit label (Double-click or Enter)" aria-label="Edit label">
        ${uiIconMarkup("edit", 12)}
      </button>
    </div>
    <div class="lp-nav-popover" data-el="navPopover" role="menu" aria-label="Workflow labels and bookmarks" hidden></div>
    <div class="lp-view" data-el="view">
      <div class="lp-header-block">
        <div class="lp-kicker-row" data-el="kickerRow" hidden>
          <span class="lp-kicker-dot" aria-hidden="true"></span>
          <span class="lp-kicker" data-el="kickerText"></span>
        </div>
        <div class="lp-title-row">
          <span class="lp-title-icon" data-el="titleIcon" hidden></span>
          <h3 class="lp-title" data-el="titleText"></h3>
        </div>
      </div>
      <div class="lp-note" data-el="noteBody" hidden></div>
    </div>
    <div class="lp-editor" data-el="editor" aria-hidden="true">
      <div class="lp-toolbar">
        <div class="lp-swatches" role="radiogroup" aria-label="Label color">
          ${swatchButtonsHtml}
          <label class="lp-color-picker-wrap" data-el="colorPickerWrap" title="Pick any custom color">
            <span class="lp-color-wheel">
              <input type="color" class="lp-color-native" data-el="colorNative" value="#dfa352" aria-label="Pick custom color" />
            </span>
            <input type="text" class="lp-hex-input" data-el="hexInput" maxlength="7" placeholder="#HEX" aria-label="Custom hex color" spellcheck="false" />
          </label>
        </div>
        <button type="button" class="lp-done-btn" data-act="done" title="Finish editing (Esc)" aria-label="Finish editing">${uiIconMarkup("check", 12)}<span>Done</span></button>
      </div>
      <div class="lp-controls-row">
        <div class="lp-seg-group" role="group" aria-label="Label theme">${variantButtonsHtml}</div>
      </div>
      <div class="lp-controls-row">
        <div class="lp-seg-group" role="group" aria-label="Text size">${sizeButtonsHtml}</div>
        <div class="lp-seg-group" role="group" aria-label="Orientation">${orientButtonsHtml}</div>
        <div class="lp-seg-group" role="group" aria-label="Text alignment">${alignButtonsHtml}</div>
        <select class="lp-select" data-el="iconSelect" aria-label="Label icon" title="Icon badge">${iconOptionsHtml}</select>
        <button type="button" class="lp-seg-btn" data-act="fit" title="Auto-fit node size to content" aria-label="Auto-fit size">${uiIconMarkup("fit", 12)}<span>Fit</span></button>
      </div>
      <input type="text" class="lp-input" data-el="titleInput" placeholder="Heading (or STAGE 01 · Heading)" aria-label="Label title" spellcheck="true" />
      <textarea class="lp-textarea" data-el="noteInput" placeholder="Note — supports - bullets, 1. steps, - [ ] checklists, > callouts, **bold**, *italic* & \`code\`" aria-label="Supporting note" spellcheck="true"></textarea>
      <div class="lp-hint">Tip: Click checkboxes or \`code\` chips right in view mode · Esc when done</div>
    </div>
  `;

  const editBtn = surface.querySelector('[data-act="edit"]');
  const navBtn = surface.querySelector('[data-act="nav"]');
  const doneBtn = surface.querySelector('[data-act="done"]');
  const fitBtn = surface.querySelector('[data-act="fit"]');
  const navPopover = surface.querySelector('[data-el="navPopover"]');
  const viewEl = surface.querySelector('[data-el="view"]');
  const editorEl = surface.querySelector('[data-el="editor"]');
  const kickerRow = surface.querySelector('[data-el="kickerRow"]');
  const kickerText = surface.querySelector('[data-el="kickerText"]');
  const titleIcon = surface.querySelector('[data-el="titleIcon"]');
  const titleText = surface.querySelector('[data-el="titleText"]');
  const noteBody = surface.querySelector('[data-el="noteBody"]');
  const titleInput = surface.querySelector('[data-el="titleInput"]');
  const noteInput = surface.querySelector('[data-el="noteInput"]');
  const colorPickerWrap = surface.querySelector('[data-el="colorPickerWrap"]');
  const colorNative = surface.querySelector('[data-el="colorNative"]');
  const hexInput = surface.querySelector('[data-el="hexInput"]');
  const iconSelect = surface.querySelector('[data-el="iconSelect"]');
  const swatchButtons = Array.from(surface.querySelectorAll("[data-swatch]"));
  const variantButtons = Array.from(surface.querySelectorAll("[data-variant-btn]"));
  const sizeButtons = Array.from(surface.querySelectorAll("[data-size-btn]"));
  const orientButtons = Array.from(surface.querySelectorAll("[data-orient-btn]"));
  const alignButtons = Array.from(surface.querySelectorAll("[data-align-btn]"));

  let state = readStateFromNodeOrInfo(node);
  let editing = false;
  let navOpen = false;
  let preEditSize = null;
  let expandedSize = null;
  let hadEmptyNoteOnEnter = false;
  let removeOutsidePointer = null;
  const navDotSelectors = new Set();

  const isFrameless = () => FRAMELESS_VARIANTS.has(state.style_variant) && !editing;

  function applyScopedCustomColor() {
    const palette = state.custom_color ? deriveCustomPalette(state.custom_color) : null;
    if (!palette) {
      clearScopedVars(scopeSelector);
      return;
    }
    setScopedVars(scopeSelector, {
      "--lp-bg": palette.bg,
      "--lp-bg-elev": palette.bgElev,
      "--lp-accent": palette.accent,
      "--lp-border": palette.border,
      "--lp-accent-soft": palette.accentSoft,
      "--lp-accent-glow": palette.accentGlow,
      "--lp-accent-ink": palette.accentInk,
      "--lp-paper-bg": palette.paperBg,
      "--lp-paper-bg-2": palette.paperBg2,
      "--lp-paper-ink": palette.paperInk,
      "--lp-paper-muted": palette.paperMuted,
      "--lp-paper-border": palette.paperBorder,
      "--lp-tape-bg": palette.tapeBg,
      "--lp-tape-ink": palette.tapeInk,
    });
  }

  function clearNavDotRules() {
    for (const sel of navDotSelectors) clearScopedVars(sel);
    navDotSelectors.clear();
  }

  function writeWidgetsAndProperties(nextState, { markDirty = true } = {}) {
    state = normalizeState(nextState);
    node.properties ||= {};
    node.properties[PROPERTY_KEY] = { ...state };
    for (const name of WIDGET_NAMES) {
      const widget = node.widgets?.find((candidate) => candidate?.name === name);
      if (widget) widget.value = state[name];
    }
    applyScopedCustomColor();
    applyNodeChrome(node, state, { frameless: isFrameless(), surface });
    if (markDirty) {
      node.setDirtyCanvas?.(true, true);
      node.graph?.setDirtyCanvas?.(true, true);
    }
  }

  function render({ syncInputs = false } = {}) {
    const frameless = isFrameless();
    surface.dataset.tone = state.custom_color ? "custom" : state.color_preset;
    surface.dataset.variant = state.style_variant;
    surface.dataset.size = state.text_size;
    surface.dataset.orientation = state.orientation;
    surface.dataset.align = state.text_align;
    surface.dataset.editing = editing ? "true" : "false";
    surface.dataset.frameless = frameless ? "true" : "false";
    surface.dataset.navOpen = navOpen ? "true" : "false";
    editorEl.setAttribute("aria-hidden", editing ? "false" : "true");

    const { kicker, heading, empty } = splitTitleParts(state.title);
    surface.dataset.emptyTitle = empty ? "true" : "false";
    kickerRow.hidden = !kicker;
    kickerText.textContent = kicker;
    titleText.textContent = heading;

    const effectiveIcon = state.icon !== "none"
      ? state.icon
      : (state.style_variant === "bookmark" ? "nav" : "none");
    if (effectiveIcon !== "none") {
      const iconSize = { sm: 14, md: 16, lg: 20, xl: 24 }[state.text_size] || 16;
      titleIcon.innerHTML = uiIconMarkup(effectiveIcon, iconSize);
      titleIcon.hidden = false;
    } else {
      titleIcon.replaceChildren();
      titleIcon.hidden = true;
    }

    surface.setAttribute("aria-label", kicker ? `${kicker}: ${heading}` : heading);

    renderFormattedNote(noteBody, state.note, {
      onToggleCheck(lineIndex) {
        const updatedNote = toggleChecklistLine(state.note, lineIndex);
        writeWidgetsAndProperties({ ...state, note: updatedNote });
        render({ syncInputs: true });
      },
    });

    for (const btn of swatchButtons) {
      const active = !state.custom_color && btn.dataset.swatch === state.color_preset;
      btn.setAttribute("aria-checked", active ? "true" : "false");
      btn.tabIndex = active ? 0 : -1;
    }
    const presetAccent = (COLOR_MAP.get(state.color_preset) || COLOR_PRESETS[0]).accent;
    colorPickerWrap.dataset.active = state.custom_color ? "true" : "false";
    if (document.activeElement !== colorNative) {
      colorNative.value = state.custom_color || presetAccent;
    }
    if (document.activeElement !== hexInput) {
      hexInput.value = state.custom_color ? state.custom_color.toUpperCase() : "";
    }

    for (const btn of variantButtons) {
      btn.setAttribute("aria-pressed", btn.dataset.variantBtn === state.style_variant ? "true" : "false");
    }
    for (const btn of sizeButtons) {
      btn.setAttribute("aria-pressed", btn.dataset.sizeBtn === state.text_size ? "true" : "false");
    }
    for (const btn of orientButtons) {
      btn.setAttribute("aria-pressed", btn.dataset.orientBtn === state.orientation ? "true" : "false");
    }
    for (const btn of alignButtons) {
      btn.setAttribute("aria-pressed", btn.dataset.alignBtn === state.text_align ? "true" : "false");
    }
    if (document.activeElement !== iconSelect) {
      iconSelect.value = state.icon;
    }

    if (syncInputs) {
      if (document.activeElement !== titleInput) titleInput.value = state.title;
      if (document.activeElement !== noteInput) noteInput.value = state.note;
    }
  }

  function detachOutsideClose() {
    if (removeOutsidePointer) {
      removeOutsidePointer();
      removeOutsidePointer = null;
    }
  }

  function closeNavPopover({ restoreFocus = false } = {}) {
    if (!navOpen) return;
    navOpen = false;
    navPopover.hidden = true;
    navBtn.setAttribute("aria-expanded", "false");
    surface.dataset.navOpen = "false";
    clearNavDotRules();
    if (!editing) detachOutsideClose();
    if (restoreFocus) navBtn.focus({ preventScroll: true });
  }

  function openNavPopover() {
    if (navOpen) {
      closeNavPopover({ restoreFocus: false });
      return;
    }
    const items = collectGraphLabels(node);
    navPopover.replaceChildren();
    clearNavDotRules();

    const header = document.createElement("div");
    header.className = "lp-nav-header";
    header.textContent = `Workflow Labels (${items.length})`;
    navPopover.appendChild(header);

    if (!items.length) {
      const empty = document.createElement("div");
      empty.className = "lp-nav-empty";
      empty.textContent = "No labels in this workflow yet.";
      navPopover.appendChild(empty);
    } else {
      items.forEach((entry, idx) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "lp-nav-item";
        btn.setAttribute("role", "menuitem");
        if (entry.node === node) btn.dataset.current = "true";

        const dotId = `${scopeId}-dot-${idx}`;
        const dotSel = `.lp-nav-dot[data-lp-dot="${dotId}"]`;
        setScopedVars(dotSel, { "--lp-nav-dot-color": entry.accent });
        navDotSelectors.add(dotSel);

        const dot = document.createElement("span");
        dot.className = "lp-nav-dot";
        dot.dataset.lpDot = dotId;
        btn.appendChild(dot);

        const lbl = document.createElement("span");
        lbl.className = "lp-nav-label";
        lbl.textContent = entry.title;
        btn.appendChild(lbl);

        const tag = document.createElement("span");
        tag.className = "lp-nav-tag";
        tag.textContent = entry.isBookmark ? "★" : entry.variant;
        btn.appendChild(tag);

        btn.addEventListener("click", (event) => {
          event.stopPropagation();
          centerCanvasOnNode(entry.node);
          closeNavPopover({ restoreFocus: false });
        });
        navPopover.appendChild(btn);
      });
    }

    navOpen = true;
    navPopover.hidden = false;
    navBtn.setAttribute("aria-expanded", "true");
    surface.dataset.navOpen = "true";

    detachOutsideClose();
    if (typeof document !== "undefined") {
      const onPointerDown = (event) => {
        if (!surface.contains(event.target)) closeNavPopover({ restoreFocus: false });
      };
      document.addEventListener("pointerdown", onPointerDown, true);
      removeOutsidePointer = () => document.removeEventListener("pointerdown", onPointerDown, true);
    }
  }

  function applyAutoFit() {
    const fitted = computeAutoFitSize(state);
    if (typeof node.setSize === "function") node.setSize(fitted);
    else node.size = fitted;
    preEditSize = null;
    expandedSize = null;
    node.setDirtyCanvas?.(true, true);
    node.graph?.setDirtyCanvas?.(true, true);
  }

  function flipOrientation(nextOrientation) {
    if (state.orientation === nextOrientation) return;
    const live = parseNumericSize(node.size);
    writeWidgetsAndProperties({ ...state, orientation: nextOrientation });
    if (live && !editing) {
      const swapped = [Math.max(58, live[1]), Math.max(58, live[0])];
      if (typeof node.setSize === "function") node.setSize(swapped);
      else node.size = swapped;
    } else if (preEditSize) {
      preEditSize = [Math.max(58, preEditSize[1]), Math.max(58, preEditSize[0])];
    }
    render({ syncInputs: false });
  }

  function enterEditMode({ focusTarget = "title" } = {}) {
    if (editing) return;
    closeNavPopover({ restoreFocus: false });
    editing = true;
    node._lpEditing = true;
    hadEmptyNoteOnEnter = !state.note.trim();
    titleInput.value = state.title;
    noteInput.value = state.note;

    const currentSize = parseNumericSize(node.size);
    if (currentSize && (currentSize[0] < 360 || currentSize[1] < 300)) {
      preEditSize = [currentSize[0], currentSize[1]];
      expandedSize = [Math.max(currentSize[0], 360), Math.max(currentSize[1], 300)];
      if (typeof node.setSize === "function") node.setSize([...expandedSize]);
      else node.size = [...expandedSize];
    } else {
      preEditSize = null;
      expandedSize = null;
    }

    applyNodeChrome(node, state, { frameless: false, surface });
    render({ syncInputs: false });
    node.setDirtyCanvas?.(true, true);
    node.graph?.setDirtyCanvas?.(true, true);

    detachOutsideClose();
    if (typeof document !== "undefined") {
      const onPointerDown = (event) => {
        if (!surface.contains(event.target)) {
          exitEditMode({ restoreFocus: false });
        }
      };
      document.addEventListener("pointerdown", onPointerDown, true);
      removeOutsidePointer = () => document.removeEventListener("pointerdown", onPointerDown, true);
    }

    const target = focusTarget === "note" ? noteInput : titleInput;
    target.focus({ preventScroll: true });
    if (target === titleInput) target.select?.();
  }

  function exitEditMode({ restoreFocus = true } = {}) {
    if (!editing) return;
    editing = false;
    node._lpEditing = false;
    detachOutsideClose();

    if (preEditSize != null && expandedSize != null) {
      const liveSize = parseNumericSize(node.size);
      if (liveSize) {
        const nextWidth = Math.abs(liveSize[0] - expandedSize[0]) < 2 ? preEditSize[0] : liveSize[0];
        let nextHeight = liveSize[1];
        if (Math.abs(liveSize[1] - expandedSize[1]) < 2) {
          nextHeight = (hadEmptyNoteOnEnter && state.note.trim())
            ? Math.max(preEditSize[1], 148)
            : preEditSize[1];
        }
        if (nextWidth !== liveSize[0] || nextHeight !== liveSize[1]) {
          if (typeof node.setSize === "function") node.setSize([nextWidth, nextHeight]);
          else node.size = [nextWidth, nextHeight];
        }
      }
    }
    preEditSize = null;
    expandedSize = null;
    hadEmptyNoteOnEnter = false;

    applyNodeChrome(node, state, { frameless: isFrameless(), surface });
    render({ syncInputs: true });
    node.setDirtyCanvas?.(true, true);
    node.graph?.setDirtyCanvas?.(true, true);
    if (restoreFocus) editBtn.focus({ preventScroll: true });
  }

  // Event Wiring
  editBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    enterEditMode({ focusTarget: "title" });
  });

  navBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    if (event.altKey) {
      const labels = collectGraphLabels(node);
      if (labels.length > 1) {
        const currentIdx = labels.findIndex((item) => item.node === node);
        const next = labels[(currentIdx + 1) % labels.length];
        centerCanvasOnNode(next.node);
      }
      return;
    }
    openNavPopover();
  });

  doneBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    exitEditMode({ restoreFocus: true });
  });

  fitBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    applyAutoFit();
    exitEditMode({ restoreFocus: true });
  });

  // Click-to-copy `code` chips in View mode
  viewEl.addEventListener("click", (event) => {
    const codeEl = event.target?.closest?.(".lp-code");
    if (!codeEl) return;
    event.stopPropagation();
    const text = codeEl.dataset.copyValue ?? codeEl.textContent ?? "";
    if (!text) return;
    try {
      navigator.clipboard?.writeText?.(text);
      codeEl.dataset.copied = "true";
      setTimeout(() => {
        if (codeEl.isConnected) delete codeEl.dataset.copied;
      }, 900);
    } catch {}
  });

  // Classic LiteGraph frameless direct drag-to-move, click-to-select & right-click menu
  viewEl.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || editing || !isFrameless() || nodeUsesVueDom(node)) return;
    if (event.target?.closest?.(".lp-check-btn, .lp-code, button, a, input, textarea, select")) return;
    const canvas = app?.canvas;
    if (!canvas || !Array.isArray(node.pos)) return;
    canvas.selectNode?.(node, Boolean(event.shiftKey || event.ctrlKey || event.metaKey));
    const startX = event.clientX;
    const startY = event.clientY;
    const origPosX = node.pos[0];
    const origPosY = node.pos[1];
    let moved = false;

    const onMove = (moveEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      moved = true;
      const scale = Number(canvas.ds?.scale) || 1;
      node.pos[0] = origPosX + dx / scale;
      node.pos[1] = origPosY + dy / scale;
      node.setDirtyCanvas?.(true, true);
      canvas.setDirty?.(true, true);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onUp, true);
    };
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onUp, true);
  });

  viewEl.addEventListener("contextmenu", (event) => {
    if (editing || !isFrameless() || nodeUsesVueDom(node)) return;
    const canvas = app?.canvas;
    if (typeof canvas?.processContextMenu === "function") {
      event.preventDefault();
      event.stopPropagation();
      canvas.processContextMenu(node, event);
    }
  });

  viewEl.addEventListener("dblclick", (event) => {
    if (event.target?.closest?.(".lp-check-btn, .lp-code")) return;
    event.stopPropagation();
    const clickedNote = Boolean(event.target?.closest?.(".lp-note"));
    enterEditMode({ focusTarget: clickedNote ? "note" : "title" });
  });

  viewEl.addEventListener("wheel", (event) => {
    if (viewEl.scrollHeight > viewEl.clientHeight + 2 || viewEl.scrollWidth > viewEl.clientWidth + 2) {
      event.stopPropagation();
    }
  }, { passive: true });

  editorEl.addEventListener("wheel", (event) => {
    event.stopPropagation();
  }, { passive: true });

  surface.addEventListener("keydown", (event) => {
    if (isComfyQueueShortcut(event) || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      if (navOpen) {
        event.preventDefault();
        closeNavPopover({ restoreFocus: true });
        return;
      }
      if (editing) {
        event.preventDefault();
        exitEditMode({ restoreFocus: true });
        return;
      }
    }
    if (!editing && (event.key === "Enter" || event.key === "F2") && event.target === surface) {
      event.preventDefault();
      enterEditMode({ focusTarget: "title" });
    }
  });

  titleInput.addEventListener("input", () => {
    writeWidgetsAndProperties({ ...state, title: titleInput.value });
    render({ syncInputs: false });
  });

  titleInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.isComposing) {
      event.preventDefault();
      noteInput.focus({ preventScroll: true });
    }
  });

  noteInput.addEventListener("input", () => {
    writeWidgetsAndProperties({ ...state, note: noteInput.value });
    render({ syncInputs: false });
  });

  for (const [index, btn] of swatchButtons.entries()) {
    btn.addEventListener("click", () => {
      writeWidgetsAndProperties({ ...state, color_preset: btn.dataset.swatch, custom_color: "" });
      render({ syncInputs: false });
    });
    btn.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const nextIndex = event.key === "Home"
        ? 0
        : event.key === "End"
          ? swatchButtons.length - 1
          : (index + (event.key === "ArrowRight" ? 1 : -1) + swatchButtons.length) % swatchButtons.length;
      const target = swatchButtons[nextIndex];
      target.focus({ preventScroll: true });
      writeWidgetsAndProperties({ ...state, color_preset: target.dataset.swatch, custom_color: "" });
      render({ syncInputs: false });
    });
  }

  colorNative.addEventListener("input", () => {
    const hex = normalizeHexColor(colorNative.value);
    if (!hex) return;
    writeWidgetsAndProperties({ ...state, color_preset: "custom", custom_color: hex });
    render({ syncInputs: false });
  });

  hexInput.addEventListener("input", () => {
    const hex = normalizeHexColor(hexInput.value);
    if (!hex) return;
    writeWidgetsAndProperties({ ...state, color_preset: "custom", custom_color: hex });
    render({ syncInputs: false });
  });

  for (const btn of variantButtons) {
    btn.addEventListener("click", () => {
      writeWidgetsAndProperties({ ...state, style_variant: btn.dataset.variantBtn });
      render({ syncInputs: false });
    });
  }

  for (const btn of sizeButtons) {
    btn.addEventListener("click", () => {
      writeWidgetsAndProperties({ ...state, text_size: btn.dataset.sizeBtn });
      render({ syncInputs: false });
    });
  }

  for (const btn of orientButtons) {
    btn.addEventListener("click", () => {
      flipOrientation(btn.dataset.orientBtn);
    });
  }

  for (const btn of alignButtons) {
    btn.addEventListener("click", () => {
      writeWidgetsAndProperties({ ...state, text_align: btn.dataset.alignBtn });
      render({ syncInputs: false });
    });
  }

  iconSelect.addEventListener("change", () => {
    writeWidgetsAndProperties({ ...state, icon: iconSelect.value });
    render({ syncInputs: false });
  });

  writeWidgetsAndProperties(state, { markDirty: false });
  render({ syncInputs: true });

  return {
    surface,
    getState: () => ({ ...state }),
    enterEditMode,
    applyAutoFit,
    flipOrientation,
    applyStylePatch(patch) {
      writeWidgetsAndProperties({ ...state, ...patch });
      render({ syncInputs: true });
    },
    syncFromConfigure(info) {
      const restored = readStateFromNodeOrInfo(node, info);
      writeWidgetsAndProperties(restored, { markDirty: false });
      render({ syncInputs: true });
      if (info?.size) geometry.restoreSize(info.size);
    },
    syncForSerialize(serialized) {
      if (!serialized || typeof serialized !== "object") return;
      serialized.properties ||= {};
      serialized.properties[PROPERTY_KEY] = { ...state };
      serialized.widgets_values = WIDGET_NAMES.map((name) => state[name]);
      serialized.widgets_values_named = {
        ...(serialized.widgets_values_named && typeof serialized.widgets_values_named === "object"
          ? serialized.widgets_values_named
          : {}),
        ...Object.fromEntries(WIDGET_NAMES.map((name) => [name, state[name]])),
      };
    },
    reassert() {
      hideAllBackingWidgets(node);
      applyScopedCustomColor();
      applyNodeChrome(node, state, { frameless: isFrameless(), surface });
      render({ syncInputs: true });
    },
    cleanup() {
      detachOutsideClose();
      cleanupKeyboard();
      clearNavDotRules();
      clearScopedVars(scopeSelector);
      restoreNodeChromeState(node);
      findVueNodeElement(node)?.classList?.remove("lp-vue-frameless");
      let domHost = surface.parentElement;
      for (let depth = 0; depth < 2 && domHost; depth++) {
        if (domHost === document.body || domHost.classList?.contains("lg-node")) break;
        domHost.classList?.remove("lp-frameless-host");
        domHost = domHost.parentElement;
      }
    },
  };
}

function getAvailableDomHeight(node, domWidget, geometry) {
  const bodyHeight = Number(geometry?.restoringSize()?.[1] ?? node?.size?.[1]) || 0;
  const widgetY = Number.isFinite(domWidget?.y)
    ? Number(domWidget.y)
    : (Number(node?.widgets_start_y) || 0);
  return Math.max(0, bodyHeight - widgetY);
}

// ============================================================================
// EXTENSION REGISTRATION
// ============================================================================

app.registerExtension({
  name: "z3rofeels.LabelPal",

  async nodeCreated(node) {
    if (node.comfyClass !== "LabelPal" && node.type !== "LabelPal") return;
    if (node.__labelPalInitialized || node.__labelPalInitializing) return;
    Object.defineProperty(node, "__labelPalInitializing", { value: true, configurable: true });

    node.isVirtualNode = true;
    node.resizable = true;

    const initialSize = parseNumericSize(node.size);
    if (!initialSize || (initialSize[0] <= 240 && initialSize[1] <= 160)) {
      if (typeof node.setSize === "function") node.setSize([380, 210]);
      else node.size = [380, 210];
    }

    hideAllBackingWidgets(node);
    const geometry = installLabelGeometryGuard(node);
    let ui = null;
    let cleanupWidthGuard = null;

    try {
      await ensureLabelPalStylesheet();
      if (node._lpDisposed) {
        geometry.cleanup();
        return;
      }

      hideAllBackingWidgets(node);
      ui = buildLabelPalSurface(node, geometry);
      node._lpGetState = ui.getState;

      let domWidget = null;
      domWidget = node.addDOMWidget("label_pal_surface", "div", ui.surface, {
        getValue: () => ui.getState().title,
        setValue: () => {},
        serialize: false,
        hideOnZoom: false,
        getMinHeight: () => 0,
        getMaxHeight: () => getAvailableDomHeight(node, domWidget, geometry),
        getHeight: () => getAvailableDomHeight(node, domWidget, geometry),
        afterResize: () => {
          node.setDirtyCanvas?.(true, true);
        },
      });

      cleanupWidthGuard = installResponsiveWidgetWidth(node, domWidget);

      const prevGetExtraMenuOptions = node.getExtraMenuOptions;
      const wrappedGetExtraMenuOptions = function (canvas, options) {
        prevGetExtraMenuOptions?.apply(this, arguments);
        if (!Array.isArray(options) || this._lpDisposed) return;
        const st = ui.getState();
        const labels = collectGraphLabels(this);
        options.unshift(
          {
            content: "LabelPal: Edit",
            callback: () => ui.enterEditMode({ focusTarget: "title" }),
          },
          {
            content: "LabelPal: Auto-Fit Size",
            callback: () => ui.applyAutoFit(),
          },
          {
            content: st.orientation === "vertical"
              ? "LabelPal: Flip to Horizontal"
              : "LabelPal: Flip to Vertical",
            callback: () => ui.flipOrientation(st.orientation === "vertical" ? "horizontal" : "vertical"),
          },
          {
            content: "LabelPal: Copy Style",
            callback: () => {
              copiedStyleClipboard = {
                color_preset: st.color_preset,
                custom_color: st.custom_color,
                style_variant: st.style_variant,
                text_size: st.text_size,
                orientation: st.orientation,
                icon: st.icon,
                text_align: st.text_align,
              };
            },
          },
          {
            content: "LabelPal: Paste Style",
            disabled: !copiedStyleClipboard,
            callback: () => {
              if (copiedStyleClipboard) ui.applyStylePatch(copiedStyleClipboard);
            },
          },
          {
            content: `LabelPal: Jump to Label (${labels.length})`,
            has_submenu: true,
            disabled: labels.length === 0,
            submenu: {
              options: labels.map((entry) => ({
                content: `${entry.isBookmark ? "★ " : ""}${entry.title}`,
                callback: () => centerCanvasOnNode(entry.node),
              })),
            },
          },
          null
        );
      };
      node.getExtraMenuOptions = wrappedGetExtraMenuOptions;

      const prevOnConfigure = node.onConfigure;
      const wrappedOnConfigure = function (info) {
        const result = prevOnConfigure?.apply(this, arguments);
        if (!this._lpDisposed) {
          hideAllBackingWidgets(this);
          ui.syncFromConfigure(info);
        }
        return result;
      };
      node.onConfigure = wrappedOnConfigure;

      const prevOnSerialize = node.onSerialize;
      const wrappedOnSerialize = function (serialized) {
        const result = prevOnSerialize?.apply(this, arguments);
        ui.syncForSerialize(serialized);
        return result;
      };
      node.onSerialize = wrappedOnSerialize;

      const prevOnRemoved = node.onRemoved;
      const wrappedOnRemoved = function () {
        this._lpDisposed = true;
        cleanupWidthGuard?.();
        ui?.cleanup();
        geometry.cleanup();
        if (this.getExtraMenuOptions === wrappedGetExtraMenuOptions) {
          if (prevGetExtraMenuOptions) this.getExtraMenuOptions = prevGetExtraMenuOptions;
          else delete this.getExtraMenuOptions;
        }
        if (this.onConfigure === wrappedOnConfigure) {
          if (prevOnConfigure) this.onConfigure = prevOnConfigure;
          else delete this.onConfigure;
        }
        if (this.onSerialize === wrappedOnSerialize) {
          if (prevOnSerialize) this.onSerialize = prevOnSerialize;
          else delete this.onSerialize;
        }
        if (this.onRemoved === wrappedOnRemoved) {
          if (prevOnRemoved) this.onRemoved = prevOnRemoved;
          else delete this.onRemoved;
        }
        delete this._lpReassert;
        delete this._lpGetState;
        return prevOnRemoved?.apply(this, arguments);
      };
      node.onRemoved = wrappedOnRemoved;

      node._lpReassert = () => {
        if (!nodeIsActive(node)) return;
        ui.reassert();
      };

      Object.defineProperty(node, "__labelPalInitialized", { value: true, configurable: true });
      queueMicrotask(() => node._lpReassert?.());
    } catch (error) {
      cleanupWidthGuard?.();
      ui?.cleanup();
      geometry.cleanup();
      console.error("LabelPal initialization failed:", error);
    } finally {
      delete node.__labelPalInitializing;
    }
  },

  loadedGraphNode(node) {
    if (node.comfyClass !== "LabelPal" && node.type !== "LabelPal") return;
    hideAllBackingWidgets(node);
    queueMicrotask(() => node._lpReassert?.());
    const raf = globalThis.requestAnimationFrame || ((cb) => setTimeout(cb, 0));
    raf(() => node._lpReassert?.());
  },
});
