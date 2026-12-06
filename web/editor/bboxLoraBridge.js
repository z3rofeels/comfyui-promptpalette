/**
 * Lightweight Spatial LoRA Bridge (`bboxLoraBridge.js`)
 *
 * Connects Prompt Palette's unified autocomplete / LoraPal engine directly to the
 * MOSS BBox inline pill `<input>` / `contenteditable` surface without duplicating
 * any dropdown UI or breaking Prompt Palette's autocomplete lifecycle.
 *
 * - Typing `@lora:` delegates to `autocomplete.js::openOrUpdateAcMenu` with `kind: "lora"`.
 * - Selecting a LoRA strips the `@lora:...` token cleanly, preserves trigger words,
 *   and writes structured `{ name, strength_model, strength_clip, feather }` into box state.
 * - Renders a compact inline LoRA chip with weight (`0.0 - 1.5`) and edge feathering
 *   (`Strict = 0.05`, `Natural = 0.15`) using `PresentationScope` CSSOM tokens (zero inline styles).
 */

import {
  closeAcMenu,
  handleSurfaceAcKeyDown,
  isAcOpenFor,
  openOrUpdateAcMenu,
} from "./autocomplete.js";
import { colorForLora } from "./lora_colors.js";
import { API } from "../prompt_palette_api.js";
import {
  LORA_FEATHER_PRESETS,
  clamp,
  detectAtLoraFragment,
  extractInlineBoxLora,
  normalizeBoxLora,
} from "./moss_layout_engine.js";

function make(tag, cls = "", text = "") {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text) el.textContent = text;
  return el;
}

export function loraStemName(filename) {
  const raw = String(filename || "").replace(/\\/g, "/");
  const base = raw.split("/").pop() || raw;
  return base.replace(/\.(safetensors|ckpt|pt|bin)$/i, "");
}

function readSurfaceText(surface) {
  if (!surface) return "";
  if (typeof surface.value === "string") return surface.value;
  return surface.textContent || "";
}

function writeSurfaceText(surface, text, caret = null) {
  if (!surface) return;
  if (typeof surface.value === "string") {
    surface.value = text;
    if (caret !== null) {
      const pos = clamp(caret, 0, text.length);
      try { surface.setSelectionRange(pos, pos); } catch { /* noop */ }
    }
    return;
  }
  surface.textContent = text;
}

function readSurfaceCaret(surface) {
  if (!surface) return 0;
  if (typeof surface.selectionStart === "number") return surface.selectionStart;
  return readSurfaceText(surface).length;
}

/**
 * Strip the `@lora:...` fragment range cleanly from a box's text while preserving
 * surrounding prompt words and trigger words.
 */
export function stripAtLoraRange(text, start, end) {
  const before = String(text || "").slice(0, start);
  const after = String(text || "").slice(end);
  const joined = `${before.replace(/\s+$/, "")} ${after.replace(/^\s+/, "")}`
    .replace(/\s*,\s*,+\s*/g, ", ")
    .replace(/^\s*,\s*|\s*,\s*$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return joined;
}

/**
 * Attach the LoraPal autocomplete & inline LoRA chip bridge to a BBox inline editing surface.
 */
export function attachBboxLoraBridge(surface, {
  presentation = null,
  chipHost = null,
  getLora = () => null,
  onAssignLora = () => {},
  onUpdateLora = () => {},
  onRemoveLora = () => {},
  onSurfaceTextUpdated = () => {},
  onAppendTrigger = null,
} = {}) {
  if (!surface) {
    return {
      syncChip: () => {},
      openPicker: () => {},
      close: () => {},
      cleanup: () => {},
    };
  }

  let disposed = false;
  let triggerCache = new Map();
  let lastQueriedName = "";

  function setCssVar(el, key, value) {
    const decl = presentation?.getDeclaration?.(el);
    if (!decl) return;
    if (value === null || value === undefined || value === "") decl.removeProperty(key);
    else decl.setProperty(key, String(value));
  }

  // Register custom fragment finder & commit interceptor directly on the surface
  surface.__ppCustomFragmentFinder = (text, caret) => detectAtLoraFragment(text, caret);
  surface.__ppCustomAcCommit = (item, state) => {
    const loraName = String(item?.value || "").trim();
    if (!loraName) return false;
    const currentText = readSurfaceText(surface);
    const cleaned = stripAtLoraRange(currentText, state.start, state.end);
    writeSurfaceText(surface, cleaned, cleaned.length);
    const prev = getLora();
    const nextLora = normalizeBoxLora({
      name: loraName,
      strength_model: prev?.strength_model ?? 0.85,
      strength_clip: prev?.strength_clip ?? (prev?.strength_model ?? 0.85),
      feather: prev?.feather ?? LORA_FEATHER_PRESETS.natural,
    });
    onSurfaceTextUpdated(cleaned);
    onAssignLora(nextLora, { cleanText: cleaned, source: "autocomplete" });
    hydrateLoraMetadata(loraName);
    return true;
  };

  async function hydrateLoraMetadata(name) {
    if (!name || triggerCache.has(name) || typeof API?.loraBatchInfo !== "function") return;
    lastQueriedName = name;
    try {
      const res = await API.loraBatchInfo([name]);
      if (disposed) return;
      const entry = res?.items?.[name] || res?.[name] || null;
      if (entry && typeof entry === "object") {
        triggerCache.set(name, {
          triggers: Array.isArray(entry.triggers) ? entry.triggers.filter(Boolean).slice(0, 6) : [],
          recommendedStrength: Number.isFinite(Number(entry.recommended_strength)) ? Number(entry.recommended_strength) : null,
        });
        if (lastQueriedName === name) syncChip(getLora());
      }
    } catch {
      /* Offline or server unavailable — chip still works cleanly without metadata */
    }
  }

  function maybeOpenLoraAutocomplete({ onDemand = false } = {}) {
    if (disposed) return false;
    const text = readSurfaceText(surface);
    const caret = readSurfaceCaret(surface);
    const fragment = detectAtLoraFragment(text, caret);
    if (!fragment) {
      if (isAcOpenFor(surface)) closeAcMenu();
      return false;
    }
    openOrUpdateAcMenu(surface, fragment, () => [], null, { onDemand });
    return true;
  }

  function tryCommitTypedInlineLora() {
    const text = readSurfaceText(surface);
    if (!/@lora:[^\s:,;<>|]+/i.test(text)) return false;
    const prev = getLora();
    const { cleanText, lora } = extractInlineBoxLora(text, {
      fallbackFeather: prev?.feather ?? LORA_FEATHER_PRESETS.natural,
    });
    if (!lora) return false;
    if (isAcOpenFor(surface)) closeAcMenu();
    writeSurfaceText(surface, cleanText, cleanText.length);
    onSurfaceTextUpdated(cleanText);
    onAssignLora(lora, { cleanText, source: "inline-syntax" });
    hydrateLoraMetadata(lora.name);
    return true;
  }

  // ---- Surface Event Listeners ----------------------------------------------
  const onInput = () => {
    if (disposed) return;
    const text = readSurfaceText(surface);
    const caret = readSurfaceCaret(surface);
    // If user typed `@lora:name:0.85 ` (trailing space/comma), commit immediately to chip
    if (caret > 0 && /[\s,]$/.test(text.slice(0, caret))) {
      if (tryCommitTypedInlineLora()) return;
    }
    maybeOpenLoraAutocomplete({ onDemand: false });
  };

  const onKeyDown = (e) => {
    if (disposed) return;
    if (handleSurfaceAcKeyDown(surface, e)) return;
    if ((e.ctrlKey || e.metaKey) && e.key === " ") {
      if (maybeOpenLoraAutocomplete({ onDemand: true })) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    if (e.key === "Enter") {
      tryCommitTypedInlineLora();
    }
  };

  const onBlur = (e) => {
    if (disposed) return;
    const next = e.relatedTarget;
    if (next && next.closest?.(".wg-ac-menu")) return;
    if (isAcOpenFor(surface)) closeAcMenu();
    tryCommitTypedInlineLora();
  };

  surface.addEventListener("input", onInput);
  surface.addEventListener("keydown", onKeyDown, true);
  surface.addEventListener("blur", onBlur);

  // ---- Compact Inline LoRA Chip (Weight 0.0–1.5 & Strict/Natural Feather) ---
  let chipEl = null;
  let chipDot = null;
  let chipName = null;
  let chipWeightRange = null;
  let chipWeightVal = null;
  let chipFeatherBtn = null;
  let chipTriggerBtn = null;
  let chipRemoveBtn = null;

  if (chipHost) {
    chipEl = make("div", "pp-ml-inline-lora-chip");
    chipEl.hidden = true;
    chipEl.setAttribute("role", "group");
    chipEl.setAttribute("aria-label", "Assigned spatial LoRA controls");

    chipDot = make("span", "pp-ml-lora-dot");
    chipName = make("span", "pp-ml-lora-chip-name");

    chipWeightRange = make("input", "pp-ml-lora-weight-slider");
    chipWeightRange.type = "range";
    chipWeightRange.min = "0";
    chipWeightRange.max = "1.5";
    chipWeightRange.step = "0.05";
    chipWeightRange.setAttribute("aria-label", "Spatial LoRA weight");
    chipWeightRange.title = "Spatial LoRA weight (0.0 – 1.5)";

    chipWeightVal = make("span", "pp-ml-lora-weight-val", "0.85");

    chipFeatherBtn = make("button", "pp-ml-lora-feather-btn", "Natural");
    chipFeatherBtn.type = "button";
    chipFeatherBtn.title = "Cycle mask edge feathering: Strict (0.05) → Natural (0.15) → Soft (0.25)";

    chipTriggerBtn = make("button", "pp-ml-lora-trigger-btn", "+ Trigger");
    chipTriggerBtn.type = "button";
    chipTriggerBtn.hidden = true;
    chipTriggerBtn.title = "Insert LoRA trigger words into box description";

    chipRemoveBtn = make("button", "pp-ml-lora-remove-btn", "×");
    chipRemoveBtn.type = "button";
    chipRemoveBtn.title = "Remove spatial LoRA from this box";
    chipRemoveBtn.setAttribute("aria-label", "Remove spatial LoRA");

    chipEl.append(chipDot, chipName, chipWeightRange, chipWeightVal, chipFeatherBtn, chipTriggerBtn, chipRemoveBtn);
    chipEl.addEventListener("pointerdown", (e) => e.stopPropagation());
    chipEl.addEventListener("mousedown", (e) => e.stopPropagation());
    chipHost.appendChild(chipEl);

    chipWeightRange.addEventListener("input", () => {
      const cur = getLora();
      if (!cur) return;
      const w = Number(clamp(Number(chipWeightRange.value), 0, 1.5).toFixed(2));
      chipWeightVal.textContent = w.toFixed(2);
      onUpdateLora({ ...cur, strength_model: w, strength_clip: w }, { commit: false });
    });

    chipWeightRange.addEventListener("change", () => {
      const cur = getLora();
      if (!cur) return;
      const w = Number(clamp(Number(chipWeightRange.value), 0, 1.5).toFixed(2));
      onUpdateLora({ ...cur, strength_model: w, strength_clip: w }, { commit: true });
    });

    chipFeatherBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const cur = getLora();
      if (!cur) return;
      const nextFeather = cur.feather <= 0.08
        ? LORA_FEATHER_PRESETS.natural
        : (cur.feather < 0.21 ? LORA_FEATHER_PRESETS.soft : LORA_FEATHER_PRESETS.strict);
      onUpdateLora({ ...cur, feather: nextFeather }, { commit: true });
    });

    chipTriggerBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const cur = getLora();
      const meta = cur ? triggerCache.get(cur.name) : null;
      if (meta?.triggers?.length && typeof onAppendTrigger === "function") {
        onAppendTrigger(meta.triggers.slice(0, 3).join(", "));
      }
    });

    chipRemoveBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      onRemoveLora();
    });
  }

  function syncChip(lora) {
    if (!chipEl || disposed) return;
    const norm = normalizeBoxLora(lora);
    if (!norm) {
      chipEl.hidden = true;
      return;
    }
    chipEl.hidden = false;
    const accent = colorForLora(norm.name);
    setCssVar(chipEl, "--pp-ml-lora-color", accent);
    chipName.textContent = loraStemName(norm.name);
    chipName.title = `${norm.name} · Model ${norm.strength_model.toFixed(2)} / CLIP ${norm.strength_clip.toFixed(2)} · Feather ${norm.feather.toFixed(2)}`;
    if (document.activeElement !== chipWeightRange) {
      chipWeightRange.value = String(norm.strength_model);
    }
    chipWeightVal.textContent = norm.strength_model.toFixed(2);
    const isStrict = norm.feather <= 0.08;
    const isSoft = norm.feather >= 0.21;
    chipFeatherBtn.textContent = isStrict ? "Strict" : (isSoft ? "Soft" : "Natural");
    chipFeatherBtn.dataset.mode = isStrict ? "strict" : (isSoft ? "soft" : "natural");
    chipFeatherBtn.title = isStrict
      ? "Strict edge feather (0.05) — click for Natural (0.15)"
      : (isSoft
        ? "Soft DiT seam feather (0.25) — click for Strict (0.05)"
        : "Natural edge feather (0.15) — click for Soft (0.25)");

    const meta = triggerCache.get(norm.name);
    if (meta?.triggers?.length && typeof onAppendTrigger === "function") {
      chipTriggerBtn.hidden = false;
      chipTriggerBtn.title = `Insert trigger words: ${meta.triggers.slice(0, 3).join(", ")}`;
    } else {
      chipTriggerBtn.hidden = true;
    }
  }

  function openPicker() {
    if (disposed) return;
    const cur = readSurfaceText(surface);
    const sep = cur && !/\s$/.test(cur) ? " " : "";
    const next = /@lora:[^\s]*$/i.test(cur) ? cur : `${cur}${sep}@lora:`;
    writeSurfaceText(surface, next, next.length);
    surface.focus?.({ preventScroll: true });
    maybeOpenLoraAutocomplete({ onDemand: true });
  }

  function cleanup() {
    if (disposed) return;
    disposed = true;
    if (isAcOpenFor(surface)) closeAcMenu();
    delete surface.__ppCustomFragmentFinder;
    delete surface.__ppCustomAcCommit;
    surface.removeEventListener("input", onInput);
    surface.removeEventListener("keydown", onKeyDown, true);
    surface.removeEventListener("blur", onBlur);
    if (chipEl) {
      presentation?.release?.(chipEl);
      chipEl.remove();
    }
  }

  return {
    syncChip,
    openPicker,
    close: () => { if (isAcOpenFor(surface)) closeAcMenu(); },
    cleanup,
  };
}
