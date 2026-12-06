/**
 * Interactive Prompt Palette Painting & MOSS Spatial Canvas + Floating Inline Pill Editor.
 * Supports freehand Brush strokes, organic Lasso silhouettes, arbitrary Polygons, pigment colors,
 * classic MOSS Bounding Boxes, Canvas Image Underlay, and "What the Model Sees" X-Ray projection.
 * Pure ES module using PresentationScope CSSOM declarations (zero inline `style` attributes).
 */

import { svgIcon } from "../prompt_palette_shared.js";
import { colorForLora } from "./lora_colors.js";
import { attachBboxLoraBridge, loraStemName } from "./bboxLoraBridge.js";
import {
  MIN_BOX_NORM,
  clamp,
  computeModelSeesBoxes,
  computeSnapGuides,
  createBox,
  cycleBoxRole,
  normalizeBoxRect,
  normalizedToAbsCentralized,
  updateBoxFromInlineInput,
} from "./moss_layout_engine.js";
import {
  PAINT_PALETTE,
  computeRegionBounds,
  describePaintColor,
  hitTestPaintedRegion,
  pointsToSmoothSvgPath,
  simplifyPoints,
  transformRegionGeometry,
} from "./moss_paint_engine.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const RESIZE_HANDLES = Object.freeze(["nw", "n", "ne", "e", "se", "s", "sw", "w"]);

const ROLE_META = Object.freeze({
  object: { short: "OBJ", label: "Object", hint: "Standard noun or prop (click to cycle role)" },
  character: { short: "CHAR", label: "Character", hint: "Prefix with @ or human/creature subject (click to cycle role)" },
  text: { short: "TEXT", label: "Text", hint: "Wrap in \"quotes\" for rendered typography (click to cycle role)" },
});

const SHAPE_SHORT = Object.freeze({
  rect: "",
  brush: "BRUSH",
  lasso: "LASSO",
  polygon: "POLY",
});

function make(tag, cls = "", text = "") {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text) el.textContent = text;
  return el;
}

function makeSvg(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) el.setAttribute(k, String(v));
  }
  return el;
}

function detectTypographyPreviewHints(description = "", text = "") {
  const d = String(description || "").toLowerCase();
  const hints = [];
  if (/\b(serif|editorial|classic|roman)\b/.test(d)) hints.push("serif");
  else if (/\b(mono|code|terminal|pixel|tech)\b/.test(d)) hints.push("mono");
  else hints.push("sans");
  if (/\b(italic|script|cursive|handwritten)\b/.test(d)) hints.push("italic");
  if (/\b(neon|glow|glowing|luminous|electric)\b/.test(d)) hints.push("neon");
  if (/\b(bold|heavy|condensed|block|masthead|headline|display)\b/.test(d) || (text && text === text.toUpperCase() && /[A-Z]/.test(text))) {
    hints.push("bold");
  }
  return hints;
}

function isPaintTool(tool) {
  return tool === "brush" || tool === "lasso" || tool === "polygon";
}

/**
 * Mount the interactive painting & spatial canvas + floating BoxInlineEditor pill.
 */
export function createSpatialCanvas({
  presentation,
  getState,
  onBoxesPreview,
  onBoxesCommit,
  onSelect,
  onOpenProInspector,
  onReorder,
  onDuplicate,
  onDeleteSelected,
  onBoxLoraChange = null,
  onLiveGuidesChange = null,
  onImageFileDrop = null,
} = {}) {
  const viewport = make("div", "pp-ml-canvas-viewport");
  viewport.tabIndex = 0;
  viewport.setAttribute("role", "application");
  viewport.setAttribute("aria-label", "Prompt Palette Painting & MOSS Spatial Canvas. B for Brush, L for Lasso, P for Polygon, R for Box, T for Text, M for Model-Sees X-Ray.");

  const stage = make("div", "pp-ml-stage");
  stage.dataset.guides = "true";
  viewport.appendChild(stage);

  // 1. Optional canvas backdrop pigment wash
  const backdropWash = make("div", "pp-ml-backdrop-wash");
  backdropWash.setAttribute("aria-hidden", "true");
  stage.appendChild(backdropWash);

  // 2. Optional generated image / trace reference underlay
  const underlayWrap = make("div", "pp-ml-underlay-wrap");
  underlayWrap.hidden = true;
  underlayWrap.setAttribute("aria-hidden", "true");
  const underlayImg = make("img", "pp-ml-underlay-img");
  underlayImg.alt = "Canvas trace reference image";
  underlayImg.draggable = false;
  underlayWrap.appendChild(underlayImg);
  stage.appendChild(underlayWrap);

  // 3. Guides layer (rule-of-thirds + center (0,0) crosshair + origin pill)
  const guidesLayer = make("div", "pp-ml-guides");
  guidesLayer.setAttribute("aria-hidden", "true");
  guidesLayer.innerHTML = `
    <div class="pp-ml-thirds-v1"></div>
    <div class="pp-ml-thirds-v2"></div>
    <div class="pp-ml-thirds-h1"></div>
    <div class="pp-ml-thirds-h2"></div>
    <div class="pp-ml-axis-x"></div>
    <div class="pp-ml-axis-y"></div>
    <span class="pp-ml-origin-badge">(0, 0)</span>
  `;
  stage.appendChild(guidesLayer);

  // 4. Vector SVG Painting Layer (brush strokes, lasso silhouettes, polygons, active sketch)
  const paintSvg = makeSvg("svg", {
    class: "pp-ml-paint-svg",
    viewBox: "0 0 1000 1000",
    preserveAspectRatio: "none",
    "aria-hidden": "true",
  });
  const paintRegionsGroup = makeSvg("g", { class: "pp-ml-paint-regions" });
  const paintDraftGroup = makeSvg("g", { class: "pp-ml-paint-draft" });
  paintSvg.append(paintRegionsGroup, paintDraftGroup);
  stage.appendChild(paintSvg);

  // 5. Magnetic snap guide overlay
  const snapLayer = make("div", "pp-ml-snap-layer");
  snapLayer.setAttribute("aria-hidden", "true");
  stage.appendChild(snapLayer);

  // 6. Boxes & transform handles layer
  const boxesLayer = make("div", "pp-ml-boxes-layer");
  stage.appendChild(boxesLayer);

  // 7. "What the Model Sees" quantized MOSS X-Ray overlay
  const modelSeesLayer = make("div", "pp-ml-model-sees-layer");
  modelSeesLayer.hidden = true;
  modelSeesLayer.setAttribute("aria-hidden", "true");
  stage.appendChild(modelSeesLayer);

  // 8. Draft box draw marquee
  const draftMarquee = make("div", "pp-ml-draft-marquee");
  draftMarquee.hidden = true;
  const draftHud = make("span", "pp-ml-draft-hud");
  draftMarquee.appendChild(draftHud);
  stage.appendChild(draftMarquee);

  // 9. Empty canvas hint
  const emptyHint = make("div", "pp-ml-empty-hint");
  emptyHint.innerHTML = `
    <div class="pp-ml-empty-badge">${svgIcon("sparkles", 14)}<span>Paint or sketch your composition</span></div>
    <p>Pick a pigment and paint with <kbd>B</kbd> Brush, <kbd>L</kbd> Lasso, or <kbd>P</kbd> Polygon — or use <kbd>R</kbd> Box &amp; <kbd>T</kbd> Text. Drop any image onto the canvas to trace.</p>
    <p class="pp-ml-empty-tip">Press <kbd>M</kbd> anytime to preview <strong>What the Model Sees</strong> in MOSS coordinates</p>
  `;
  stage.appendChild(emptyHint);

  // ---- Floating Inline Pill Editor (BoxInlineEditor) -------------------------
  const inlinePill = make("div", "pp-ml-inline-pill");
  inlinePill.hidden = true;
  inlinePill.setAttribute("role", "region");
  inlinePill.setAttribute("aria-label", "Active region quick editor");

  const pillMainRow = make("div", "pp-ml-inline-pill-row");

  const roleBtn = make("button", "pp-ml-role-pill");
  roleBtn.type = "button";
  roleBtn.setAttribute("aria-label", "Cycle region role (Object, Character, Text)");
  const roleDot = make("span", "pp-ml-role-dot");
  const roleText = make("span", "pp-ml-role-text", "OBJ");
  roleBtn.append(roleDot, roleText);

  const colorToggleBtn = make("button", "pp-ml-pill-color-btn");
  colorToggleBtn.type = "button";
  colorToggleBtn.hidden = true;
  const colorToggleDot = make("span", "pp-ml-pill-color-dot");
  const colorToggleLabel = make("span", "pp-ml-pill-color-lbl", "Color");
  colorToggleBtn.append(colorToggleDot, colorToggleLabel);

  const inlineInput = make("input", "pp-ml-inline-input");
  inlineInput.type = "text";
  inlineInput.placeholder = 'Prompt this region, @character, "TEXT", or @lora:…';
  inlineInput.setAttribute("aria-label", "Region description, @character, quoted text, or @lora: trigger");
  inlineInput.autocomplete = "off";
  inlineInput.spellcheck = false;

  const pillActions = make("div", "pp-ml-pill-actions");
  const btnLora = make("button", "pp-ml-pill-btn");
  btnLora.type = "button";
  btnLora.title = "Assign Spatial LoRA (@lora:)";
  btnLora.setAttribute("aria-label", "Assign spatial LoRA to active region");
  btnLora.innerHTML = svgIcon("layers", 11);

  const btnBack = make("button", "pp-ml-pill-btn");
  btnBack.type = "button";
  btnBack.title = "Send backward ([)";
  btnBack.setAttribute("aria-label", "Send region backward");
  btnBack.innerHTML = "↓";

  const btnFwd = make("button", "pp-ml-pill-btn");
  btnFwd.type = "button";
  btnFwd.title = "Bring forward (])";
  btnFwd.setAttribute("aria-label", "Bring region forward");
  btnFwd.innerHTML = "↑";

  const btnDup = make("button", "pp-ml-pill-btn");
  btnDup.type = "button";
  btnDup.title = "Duplicate region (Ctrl/Cmd+D)";
  btnDup.setAttribute("aria-label", "Duplicate region");
  btnDup.innerHTML = svgIcon("copy", 11);

  const btnPro = make("button", "pp-ml-pill-btn");
  btnPro.type = "button";
  btnPro.title = "Inspect layers & coordinates (Pro Drawer)";
  btnPro.setAttribute("aria-label", "Open Pro Inspector for active region");
  btnPro.innerHTML = svgIcon("settings", 11);

  const btnDel = make("button", "pp-ml-pill-btn pp-ml-pill-btn-danger");
  btnDel.type = "button";
  btnDel.title = "Delete region (Del)";
  btnDel.setAttribute("aria-label", "Delete region");
  btnDel.innerHTML = svgIcon("trash", 11);

  pillActions.append(btnLora, btnBack, btnFwd, btnDup, btnPro, btnDel);
  pillMainRow.append(roleBtn, colorToggleBtn, inlineInput, pillActions);

  const pillLoraHost = make("div", "pp-ml-pill-lora-host");
  inlinePill.append(pillMainRow, pillLoraHost);
  stage.appendChild(inlinePill);

  inlinePill.addEventListener("pointerdown", (e) => e.stopPropagation());
  inlinePill.addEventListener("mousedown", (e) => e.stopPropagation());

  // ---- Drag-and-Drop Reference Image onto Canvas ----------------------------
  stage.addEventListener("dragover", (e) => {
    if (e.dataTransfer?.types?.includes?.("Files")) {
      e.preventDefault();
      stage.dataset.dropHover = "true";
    }
  });
  stage.addEventListener("dragleave", () => { delete stage.dataset.dropHover; });
  stage.addEventListener("drop", (e) => {
    delete stage.dataset.dropHover;
    const file = e.dataTransfer?.files?.[0];
    if (file && file.type?.startsWith?.("image/")) {
      e.preventDefault();
      e.stopPropagation();
      onImageFileDrop?.(file);
    }
  });

  // ---- Internal DOM pool & interaction state --------------------------------
  const boxNodes = new Map();
  let snapGuideEls = [];
  let modelSeesEls = [];
  let gesture = null;
  let activePolyPoints = null; // Array<{x, y}> when placing polygon vertices
  let polyHoverPt = null;
  let rafId = 0;
  let pendingPointerEvent = null;
  let activeInlineBoxId = "";
  let disposed = false;

  function setCssVars(el, vars) {
    const decl = presentation?.getDeclaration?.(el);
    if (!decl) return;
    for (const [k, v] of Object.entries(vars)) {
      if (v === null || v === undefined || v === "") decl.removeProperty(k);
      else decl.setProperty(k, String(v));
    }
  }

  function releaseElementCss(el) {
    presentation?.release?.(el);
  }

  function clearSnapLines() {
    for (const el of snapGuideEls) {
      releaseElementCss(el);
      el.remove();
    }
    snapGuideEls = [];
    onLiveGuidesChange?.({ vertical: [], horizontal: [] });
  }

  function clearModelSeesEls() {
    for (const el of modelSeesEls) {
      releaseElementCss(el);
      el.remove();
    }
    modelSeesEls = [];
  }

  function renderSnapLines(guides) {
    clearSnapLines();
    if (!guides) return;
    for (const vx of guides.vertical || []) {
      const line = make("div", "pp-ml-snap-line pp-ml-snap-v");
      if (Math.abs(vx - 0.5) < 0.002) line.dataset.origin = "true";
      snapLayer.appendChild(line);
      setCssVars(line, { "--pp-ml-snap-pos": `${(vx * 100).toFixed(4)}%` });
      snapGuideEls.push(line);
    }
    for (const hy of guides.horizontal || []) {
      const line = make("div", "pp-ml-snap-line pp-ml-snap-h");
      if (Math.abs(hy - 0.5) < 0.002) line.dataset.origin = "true";
      snapLayer.appendChild(line);
      setCssVars(line, { "--pp-ml-snap-pos": `${(hy * 100).toFixed(4)}%` });
      snapGuideEls.push(line);
    }
    onLiveGuidesChange?.(guides);
  }

  function createBoxNode(boxId) {
    const el = make("div", "pp-ml-box");
    el.dataset.boxId = boxId;
    el.dataset.role = "object";
    el.dataset.shape = "rect";
    el.setAttribute("role", "button");
    el.tabIndex = 0;

    const innerGuide = make("div", "pp-ml-box-glow");
    const header = make("div", "pp-ml-box-head");
    const orderBadge = make("span", "pp-ml-box-order", "#1");
    const roleTag = make("span", "pp-ml-box-role-tag", "OBJ");
    const shapeTag = make("span", "pp-ml-box-shape-tag");
    shapeTag.hidden = true;
    const lockTag = make("span", "pp-ml-box-lock-tag", "🔒");
    lockTag.hidden = true;
    const overlapBadge = make("span", "pp-ml-box-overlap-tag", "Overlap");
    overlapBadge.hidden = true;
    header.append(orderBadge, roleTag, shapeTag, lockTag, overlapBadge);

    const body = make("div", "pp-ml-box-body");
    const labelEl = make("div", "pp-ml-box-label");
    const typoEl = make("div", "pp-ml-box-typo");
    typoEl.hidden = true;
    const typoMeta = make("div", "pp-ml-box-typo-meta");
    typoMeta.hidden = true;
    body.append(labelEl, typoEl, typoMeta);

    const boxFooter = make("div", "pp-ml-box-foot");
    const loraChip = make("span", "pp-ml-box-lora-chip");
    loraChip.hidden = true;
    const loraChipDot = make("span", "pp-ml-lora-dot");
    const loraChipLabel = make("span", "pp-ml-box-lora-name");
    const loraChipMeta = make("span", "pp-ml-box-lora-meta");
    loraChip.append(loraChipDot, loraChipLabel, loraChipMeta);
    const coordsChip = make("div", "pp-ml-box-coords");
    boxFooter.append(loraChip, coordsChip);

    const handlesWrap = make("div", "pp-ml-handles");
    for (const dir of RESIZE_HANDLES) {
      const h = make("div", `pp-ml-handle pp-ml-handle-${dir}`);
      h.dataset.handle = dir;
      handlesWrap.appendChild(h);
    }

    el.append(innerGuide, header, body, boxFooter, handlesWrap);

    el.addEventListener("pointerdown", (e) => onBoxPointerDown(e, boxId));
    el.addEventListener("dblclick", (e) => {
      const state = getState();
      if (isPaintTool(state.drawTool)) return;
      e.stopPropagation();
      focusInlineInput(boxId, { selectAll: true });
    });

    return {
      el,
      orderBadge,
      roleTag,
      shapeTag,
      lockTag,
      overlapBadge,
      labelEl,
      typoEl,
      typoMeta,
      loraChip,
      loraChipLabel,
      loraChipMeta,
      coordsChip,
    };
  }

  // ---- Attach Lightweight Spatial LoRA Bridge (bboxLoraBridge.js) -----------
  const getActiveBoxId = () => {
    const state = getState();
    return activeInlineBoxId || state.selectedIds[state.selectedIds.length - 1] || "";
  };

  const loraBridge = attachBboxLoraBridge(inlineInput, {
    presentation,
    chipHost: pillLoraHost,
    getLora: () => {
      const id = getActiveBoxId();
      return id ? (getState().boxes.find((b) => b.id === id)?.lora || null) : null;
    },
    onSurfaceTextUpdated: (cleanText) => {
      const state = getState();
      const targetId = getActiveBoxId();
      if (!targetId) return;
      const nextBoxes = state.boxes.map((b) => (b.id === targetId ? updateBoxFromInlineInput(b, cleanText) : b));
      onBoxesPreview?.(nextBoxes);
    },
    onAssignLora: (lora, { cleanText } = {}) => {
      const state = getState();
      const targetId = getActiveBoxId();
      if (!targetId) return;
      const nextBoxes = state.boxes.map((b) => {
        if (b.id !== targetId) return b;
        const base = typeof cleanText === "string" ? updateBoxFromInlineInput(b, cleanText) : b;
        return { ...base, lora };
      });
      onBoxesCommit?.(nextBoxes, { reason: "assign-lora" });
      onBoxLoraChange?.(targetId, lora);
    },
    onUpdateLora: (lora, { commit = true } = {}) => {
      const state = getState();
      const targetId = getActiveBoxId();
      if (!targetId) return;
      const nextBoxes = state.boxes.map((b) => (b.id === targetId ? { ...b, lora } : b));
      if (commit) onBoxesCommit?.(nextBoxes, { reason: "update-lora" });
      else onBoxesPreview?.(nextBoxes);
      onBoxLoraChange?.(targetId, lora);
    },
    onRemoveLora: () => {
      const state = getState();
      const targetId = getActiveBoxId();
      if (!targetId) return;
      const nextBoxes = state.boxes.map((b) => (b.id === targetId ? { ...b, lora: null } : b));
      onBoxesCommit?.(nextBoxes, { reason: "remove-lora" });
      onBoxLoraChange?.(targetId, null);
    },
    onAppendTrigger: (triggerText) => {
      const state = getState();
      const targetId = getActiveBoxId();
      if (!targetId || !triggerText) return;
      const cur = state.boxes.find((b) => b.id === targetId);
      if (!cur) return;
      const existing = String(cur.description || "").trim();
      const combined = existing ? `${triggerText}, ${existing}` : triggerText;
      const nextBoxes = state.boxes.map((b) => (b.id === targetId ? updateBoxFromInlineInput(b, combined) : b));
      inlineInput.value = combined;
      onBoxesCommit?.(nextBoxes, { reason: "insert-lora-trigger" });
    },
  });

  function positionInlinePill(box) {
    if (!box || box.hidden) {
      inlinePill.hidden = true;
      inlinePill.dataset.hasLora = "false";
      activeInlineBoxId = "";
      loraBridge.close();
      loraBridge.syncChip(null);
      return;
    }
    inlinePill.hidden = false;
    activeInlineBoxId = box.id;
    inlinePill.dataset.role = box.role;
    inlinePill.dataset.hasLora = String(Boolean(box.lora?.name));

    const centerX = clamp(box.x + box.w / 2, 0.16, 0.84);
    let place = "top";
    let anchorY = box.y;
    if (box.y < 0.16) {
      if (box.y + box.h < 0.82) {
        place = "bottom";
        anchorY = box.y + box.h;
      } else {
        place = "inside-top";
        anchorY = box.y + 0.03;
      }
    }
    inlinePill.dataset.place = place;
    setCssVars(inlinePill, {
      "--pp-ml-pill-x": `${(centerX * 100).toFixed(3)}%`,
      "--pp-ml-pill-y": `${(anchorY * 100).toFixed(3)}%`,
    });

    const meta = ROLE_META[box.role] || ROLE_META.object;
    roleText.textContent = meta.short;
    roleBtn.title = `${meta.label} · ${meta.hint}`;

    if (box.color) {
      colorToggleBtn.hidden = false;
      setCssVars(colorToggleBtn, { "--pp-ml-paint-color": box.color });
      const pigmentName = describePaintColor(box.color) || box.color;
      colorToggleBtn.setAttribute("aria-pressed", String(Boolean(box.includeColor)));
      colorToggleLabel.textContent = box.includeColor ? "Color ✓" : "Color";
      colorToggleBtn.title = box.includeColor
        ? `Weaving "${pigmentName}" into MOSS prompt · Click to use color visually only`
        : `Pigment "${pigmentName}" is visual only · Click to weave color into MOSS prompt`;
    } else {
      colorToggleBtn.hidden = true;
    }

    if (document.activeElement !== inlineInput) {
      const displayVal = box.rawInput || (box.role === "text" && box.text ? `"${box.text}"` : box.description || "");
      if (inlineInput.value !== displayVal) inlineInput.value = displayVal;
    }
    loraBridge.syncChip(box.lora);
  }

  function focusInlineInput(boxId, { selectAll = false } = {}) {
    const state = getState();
    const box = state.boxes.find((b) => b.id === boxId);
    if (!box || box.hidden) return;
    positionInlinePill(box);
    requestAnimationFrame(() => {
      if (disposed || inlinePill.hidden) return;
      inlineInput.focus({ preventScroll: true });
      if (selectAll) inlineInput.select();
    });
  }

  // ---- Inline Pill Handlers -------------------------------------------------
  let inlineBeforeEditBoxes = null;

  inlineInput.addEventListener("focus", () => {
    const state = getState();
    inlineBeforeEditBoxes = state.boxes.map((b) => ({ ...b }));
  });

  inlineInput.addEventListener("input", () => {
    const state = getState();
    const targetId = activeInlineBoxId || state.selectedIds[state.selectedIds.length - 1];
    if (!targetId) return;
    const nextBoxes = state.boxes.map((b) => (b.id === targetId ? updateBoxFromInlineInput(b, inlineInput.value) : b));
    onBoxesPreview?.(nextBoxes);
  });

  function commitInlineEdit() {
    const state = getState();
    const targetId = activeInlineBoxId || state.selectedIds[state.selectedIds.length - 1];
    if (!targetId) return;
    if (inlineBeforeEditBoxes) {
      const before = inlineBeforeEditBoxes.find((b) => b.id === targetId);
      const after = state.boxes.find((b) => b.id === targetId);
      const changed = before && after && (
        before.rawInput !== after.rawInput
        || before.role !== after.role
        || before.description !== after.description
        || before.text !== after.text
      );
      inlineBeforeEditBoxes = null;
      if (changed) onBoxesCommit?.(state.boxes, { reason: "inline-edit" });
    }
  }

  inlineInput.addEventListener("blur", commitInlineEdit);
  inlineInput.addEventListener("keydown", (e) => {
    if (e.defaultPrevented) return;
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      commitInlineEdit();
      viewport.focus({ preventScroll: true });
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      commitInlineEdit();
      viewport.focus({ preventScroll: true });
    }
  });

  roleBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const state = getState();
    const targetId = activeInlineBoxId || state.selectedIds[state.selectedIds.length - 1];
    if (!targetId) return;
    const nextBoxes = state.boxes.map((b) => (b.id === targetId ? cycleBoxRole(b) : b));
    onBoxesCommit?.(nextBoxes, { reason: "cycle-role" });
    inlineInput.focus({ preventScroll: true });
  });

  colorToggleBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const state = getState();
    const targetId = activeInlineBoxId || state.selectedIds[state.selectedIds.length - 1];
    if (!targetId) return;
    const nextBoxes = state.boxes.map((b) => (b.id === targetId ? { ...b, includeColor: !b.includeColor } : b));
    onBoxesCommit?.(nextBoxes, { reason: "toggle-color-prompt" });
  });

  btnLora.addEventListener("click", (e) => {
    e.stopPropagation();
    loraBridge.openPicker();
  });

  btnBack.addEventListener("click", (e) => {
    e.stopPropagation();
    const id = activeInlineBoxId;
    if (id) onReorder?.(id, "backward");
  });
  btnFwd.addEventListener("click", (e) => {
    e.stopPropagation();
    const id = activeInlineBoxId;
    if (id) onReorder?.(id, "forward");
  });
  btnDup.addEventListener("click", (e) => {
    e.stopPropagation();
    const id = activeInlineBoxId;
    if (id) onDuplicate?.(id);
  });
  btnPro.addEventListener("click", (e) => {
    e.stopPropagation();
    onOpenProInspector?.();
  });
  btnDel.addEventListener("click", (e) => {
    e.stopPropagation();
    onDeleteSelected?.();
  });

  // ---- Active Draft SVG Painting Preview ------------------------------------
  function renderDraftPaint() {
    paintDraftGroup.replaceChildren();
    const state = getState();
    const color = state.activeColor || PAINT_PALETTE[0].hex;

    if (gesture?.type === "paint-brush" && gesture.points?.length) {
      const d = pointsToSmoothSvgPath(gesture.points, { closed: false });
      const sw = Math.max(12, (gesture.brushWidth || 0.048) * 1000);
      paintDraftGroup.appendChild(makeSvg("path", {
        d,
        fill: "none",
        stroke: color,
        "stroke-width": sw.toFixed(1),
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        "stroke-opacity": "0.42",
      }));
      paintDraftGroup.appendChild(makeSvg("path", {
        d,
        fill: "none",
        stroke: color,
        "stroke-width": Math.max(3, sw * 0.14).toFixed(1),
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        "stroke-opacity": "0.9",
      }));
      return;
    }

    if (gesture?.type === "paint-lasso" && gesture.points?.length >= 2) {
      const d = pointsToSmoothSvgPath(gesture.points, { closed: true });
      paintDraftGroup.appendChild(makeSvg("path", {
        d,
        fill: color,
        "fill-opacity": "0.28",
        stroke: color,
        "stroke-width": "4",
        "stroke-dasharray": "10 6",
        "stroke-linejoin": "round",
      }));
      return;
    }

    if (activePolyPoints && activePolyPoints.length) {
      const previewPts = polyHoverPt ? [...activePolyPoints, polyHoverPt] : activePolyPoints;
      const d = pointsToSmoothSvgPath(previewPts, { closed: false, sharp: true });
      paintDraftGroup.appendChild(makeSvg("path", {
        d,
        fill: activePolyPoints.length >= 3 ? color : "none",
        "fill-opacity": "0.18",
        stroke: color,
        "stroke-width": "4",
        "stroke-dasharray": "10 6",
        "stroke-linejoin": "round",
      }));
      activePolyPoints.forEach((pt, idx) => {
        paintDraftGroup.appendChild(makeSvg("circle", {
          cx: (pt.x * 1000).toFixed(1),
          cy: (pt.y * 1000).toFixed(1),
          r: idx === 0 && activePolyPoints.length >= 3 ? "13" : "8",
          fill: idx === 0 ? color : "#ffffff",
          stroke: color,
          "stroke-width": "3",
        }));
      });
    }
  }

  function finishActivePolygon() {
    if (!activePolyPoints || activePolyPoints.length < 3) {
      activePolyPoints = null;
      polyHoverPt = null;
      renderDraftPaint();
      return false;
    }
    const state = getState();
    const pts = activePolyPoints.slice();
    activePolyPoints = null;
    polyHoverPt = null;
    renderDraftPaint();

    const color = state.activeColor || PAINT_PALETTE[0].hex;
    const created = createBox({
      shape: "polygon",
      points: pts,
      color,
      includeColor: state.includeColorByDefault === true,
      includeShapeCue: false,
      role: "object",
      splitSweeps: Boolean(state.splitSweeps),
    });
    onBoxesCommit?.([...state.boxes, created], {
      reason: "paint-polygon",
      selectIds: [created.id],
      keepTool: true,
      focusInline: true,
    });
    focusInlineInput(created.id);
    return true;
  }

  function cancelActivePolygon() {
    if (!activePolyPoints) return false;
    activePolyPoints = null;
    polyHoverPt = null;
    renderDraftPaint();
    return true;
  }

  // ---- Stage & Box Pointer Gestures (60fps rAF coalesced) -------------------
  function pointerToNorm(e) {
    const rect = stage.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { nx: 0.5, ny: 0.5, rect };
    return {
      nx: clamp((e.clientX - rect.left) / rect.width, 0, 1),
      ny: clamp((e.clientY - rect.top) / rect.height, 0, 1),
      rect,
    };
  }

  function startPaintOrDrawAt(e) {
    const state = getState();
    const { nx, ny } = pointerToNorm(e);

    if (state.drawTool === "polygon") {
      if (!activePolyPoints) {
        activePolyPoints = [{ x: nx, y: ny }];
        polyHoverPt = { x: nx, y: ny };
        renderDraftPaint();
        return;
      }
      // Close polygon if clicking near starting vertex
      const first = activePolyPoints[0];
      if (activePolyPoints.length >= 3 && Math.hypot(nx - first.x, ny - first.y) <= 0.032) {
        finishActivePolygon();
        return;
      }
      activePolyPoints.push({ x: nx, y: ny });
      polyHoverPt = { x: nx, y: ny };
      renderDraftPaint();
      return;
    }

    if (state.drawTool === "brush") {
      const brushWidth = clamp(Number(state.brushSize) || 0.048, 0.014, 0.22);
      const selectedPrimary = state.selectedIds?.length === 1
        ? state.boxes.find((b) => b.id === state.selectedIds[0])
        : null;
      const appendTargetId = (e.shiftKey || state.paintIntoSelected)
        && selectedPrimary
        && !selectedPrimary.locked
        && !selectedPrimary.hidden
        && selectedPrimary.shape === "brush"
        ? selectedPrimary.id
        : "";
      gesture = {
        type: "paint-brush",
        startNx: nx,
        startNy: ny,
        points: [{ x: nx, y: ny }],
        brushWidth,
        appendTargetId,
        moved: false,
      };
      stage.dataset.interacting = "true";
      renderDraftPaint();
      return;
    }

    if (state.drawTool === "lasso") {
      gesture = {
        type: "paint-lasso",
        startNx: nx,
        startNy: ny,
        points: [{ x: nx, y: ny }],
        moved: false,
      };
      stage.dataset.interacting = "true";
      renderDraftPaint();
      return;
    }

    // Classic select / rect / text gesture
    gesture = {
      type: "draw",
      startNx: nx,
      startNy: ny,
      curNx: nx,
      curNy: ny,
      moved: false,
    };
    stage.dataset.interacting = "true";
  }

  function findTopmostRegionAt(state, nx, ny) {
    for (let i = state.boxes.length - 1; i >= 0; i -= 1) {
      const b = state.boxes[i];
      if (!b || b.hidden) continue;
      if (hitTestPaintedRegion(b, nx, ny)) return b;
    }
    return null;
  }

  function onBoxPointerDown(e, boxId) {
    if (e.button !== 0) return;
    const state = getState();
    // When a painting tool is active, painting takes priority over dragging boxes underneath!
    if (isPaintTool(state.drawTool)) {
      e.stopPropagation();
      viewport.focus({ preventScroll: true });
      startPaintOrDrawAt(e);
      return;
    }

    e.stopPropagation();
    viewport.focus({ preventScroll: true });

    const handle = e.target.closest?.("[data-handle]")?.dataset.handle || "";
    const { nx, ny } = pointerToNorm(e);

    // If clicking inside a painted box's empty bbox corner (not on a resize handle), hit-test exact shapes first!
    let targetId = boxId;
    if (!handle) {
      const clickedBox = state.boxes.find((b) => b.id === boxId);
      if (clickedBox && clickedBox.shape && clickedBox.shape !== "rect" && !hitTestPaintedRegion(clickedBox, nx, ny)) {
        const hit = findTopmostRegionAt(state, nx, ny);
        if (hit) {
          targetId = hit.id;
        } else {
          if (state.selectedIds.length) onSelect?.([]);
          return;
        }
      }
    }

    const isSelected = state.selectedIds.includes(targetId);
    let nextSelected = state.selectedIds;

    if (e.shiftKey && !handle) {
      nextSelected = isSelected
        ? state.selectedIds.filter((id) => id !== targetId)
        : [...state.selectedIds, targetId];
      onSelect?.(nextSelected);
    } else if (!isSelected) {
      nextSelected = [targetId];
      onSelect?.(nextSelected);
    }

    const targetBox = state.boxes.find((item) => item.id === targetId);
    if (targetBox?.locked) return;

    const activeIds = handle ? [targetId] : (nextSelected.length ? nextSelected : [targetId]);
    const originMap = new Map();
    for (const id of activeIds) {
      const b = state.boxes.find((item) => item.id === id);
      if (b && !b.locked) {
        originMap.set(id, {
          x: b.x,
          y: b.y,
          w: b.w,
          h: b.h,
          box: b,
        });
      }
    }
    if (!originMap.size) return;

    gesture = {
      type: handle ? "resize" : "move",
      handle,
      primaryId: targetId,
      activeIds: Array.from(originMap.keys()),
      startNx: nx,
      startNy: ny,
      originMap,
      moved: false,
      lastBoxes: null,
    };
    stage.dataset.interacting = "true";
  }

  stage.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    if (e.target.closest?.(".pp-ml-inline-pill")) return;
    const state = getState();
    if (!isPaintTool(state.drawTool) && e.target.closest?.(".pp-ml-box")) return;
    viewport.focus({ preventScroll: true });
    startPaintOrDrawAt(e);
  });

  stage.addEventListener("dblclick", (e) => {
    if (activePolyPoints && activePolyPoints.length >= 3) {
      e.preventDefault();
      e.stopPropagation();
      finishActivePolygon();
    }
  });

  stage.addEventListener("pointermove", (e) => {
    if (activePolyPoints && activePolyPoints.length && !gesture) {
      const { nx, ny } = pointerToNorm(e);
      polyHoverPt = { x: nx, y: ny };
      renderDraftPaint();
    }
  });

  function processPointerFrame(e) {
    if (!gesture || disposed) return;
    const state = getState();
    const { nx, ny } = pointerToNorm(e);
    const dx = nx - gesture.startNx;
    const dy = ny - gesture.startNy;
    const effectiveSnap = e.altKey ? !state.snapEnabled : state.snapEnabled;

    if (gesture.type === "paint-brush" || gesture.type === "paint-lasso") {
      const pts = gesture.points;
      const last = pts[pts.length - 1];
      if (!last || Math.hypot(nx - last.x, ny - last.y) >= 0.005) {
        pts.push({ x: nx, y: ny });
        if (Math.hypot(dx, dy) > 0.004 || pts.length > 2) gesture.moved = true;
        renderDraftPaint();
      }
      return;
    }

    if (gesture.type === "draw") {
      if (Math.hypot(dx, dy) > 0.006) gesture.moved = true;
      gesture.curNx = nx;
      gesture.curNy = ny;
      const x = Math.min(gesture.startNx, nx);
      const y = Math.min(gesture.startNy, ny);
      const w = Math.max(0.005, Math.abs(nx - gesture.startNx));
      const h = Math.max(0.005, Math.abs(ny - gesture.startNy));
      draftMarquee.hidden = !gesture.moved;
      if (gesture.moved) {
        setCssVars(draftMarquee, {
          "--pp-ml-x": `${(x * 100).toFixed(3)}%`,
          "--pp-ml-y": `${(y * 100).toFixed(3)}%`,
          "--pp-ml-w": `${(w * 100).toFixed(3)}%`,
          "--pp-ml-h": `${(h * 100).toFixed(3)}%`,
        });
        const pxW = Math.round(w * state.width);
        const pxH = Math.round(h * state.height);
        draftHud.textContent = `${pxW} × ${pxH} px`;
      }
      return;
    }

    if (Math.hypot(dx, dy) > 0.002) gesture.moved = true;
    if (!gesture.moved) return;

    const others = state.boxes.filter((b) => !b.hidden && !gesture.activeIds.includes(b.id));

    if (gesture.type === "move") {
      const primaryOrigin = gesture.originMap.get(gesture.primaryId);
      if (!primaryOrigin) return;

      let minDx = -Infinity;
      let maxDx = Infinity;
      let minDy = -Infinity;
      let maxDy = Infinity;
      for (const orig of gesture.originMap.values()) {
        minDx = Math.max(minDx, -orig.x);
        maxDx = Math.min(maxDx, 1 - (orig.x + orig.w));
        minDy = Math.max(minDy, -orig.y);
        maxDy = Math.min(maxDy, 1 - (orig.y + orig.h));
      }
      let clampedDx = clamp(dx, minDx, maxDx);
      let clampedDy = clamp(dy, minDy, maxDy);

      if (gesture.activeIds.length === 1) {
        const snapped = computeSnapGuides(
          {
            x: primaryOrigin.x + clampedDx,
            y: primaryOrigin.y + clampedDy,
            w: primaryOrigin.w,
            h: primaryOrigin.h,
          },
          others,
          { snapEnabled: effectiveSnap, mode: "move" },
        );
        clampedDx = snapped.rect.x - primaryOrigin.x;
        clampedDy = snapped.rect.y - primaryOrigin.y;
        renderSnapLines(snapped.guides);
      } else {
        clearSnapLines();
      }

      const nextBoxes = state.boxes.map((b) => {
        const orig = gesture.originMap.get(b.id);
        if (!orig) return b;
        const targetRect = normalizeBoxRect({
          x: orig.x + clampedDx,
          y: orig.y + clampedDy,
          w: orig.w,
          h: orig.h,
        });
        return transformRegionGeometry(orig.box, orig, targetRect);
      });
      gesture.lastBoxes = nextBoxes;
      onBoxesPreview?.(nextBoxes);
      return;
    }

    if (gesture.type === "resize") {
      const orig = gesture.originMap.get(gesture.primaryId);
      if (!orig) return;
      let { x, y, w, h } = orig;
      const edge = gesture.handle;

      if (edge.includes("e")) w = clamp(orig.w + dx, MIN_BOX_NORM, 1 - orig.x);
      if (edge.includes("w")) {
        const right = orig.x + orig.w;
        const nextX = clamp(orig.x + dx, 0, right - MIN_BOX_NORM);
        w = right - nextX;
        x = nextX;
      }
      if (edge.includes("s")) h = clamp(orig.h + dy, MIN_BOX_NORM, 1 - orig.y);
      if (edge.includes("n")) {
        const bottom = orig.y + orig.h;
        const nextY = clamp(orig.y + dy, 0, bottom - MIN_BOX_NORM);
        h = bottom - nextY;
        y = nextY;
      }

      const snapped = computeSnapGuides(
        { x, y, w, h },
        others,
        { snapEnabled: effectiveSnap, mode: "resize", edge },
      );
      renderSnapLines(snapped.guides);

      const nextBoxes = state.boxes.map((b) => (
        b.id === gesture.primaryId ? transformRegionGeometry(orig.box, orig, snapped.rect) : b
      ));
      gesture.lastBoxes = nextBoxes;
      onBoxesPreview?.(nextBoxes);
    }
  }

  function onWindowPointerMove(e) {
    if (!gesture || disposed) return;
    pendingPointerEvent = e;
    if (!rafId) {
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (pendingPointerEvent) {
          const ev = pendingPointerEvent;
          pendingPointerEvent = null;
          processPointerFrame(ev);
        }
      });
    }
  }

  function finishGesture() {
    if (!gesture) return;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (pendingPointerEvent) {
      const ev = pendingPointerEvent;
      pendingPointerEvent = null;
      processPointerFrame(ev);
    }

    const finished = gesture;
    gesture = null;
    delete stage.dataset.interacting;
    draftMarquee.hidden = true;
    clearSnapLines();
    paintDraftGroup.replaceChildren();

    const state = getState();

    if (finished.type === "paint-brush") {
      const simplified = simplifyPoints(finished.points, 0.006);
      if (!simplified.length) return;
      const newStroke = { points: simplified, width: finished.brushWidth };
      if (finished.appendTargetId) {
        const nextBoxes = state.boxes.map((b) => {
          if (b.id !== finished.appendTargetId) return b;
          const strokes = [...(b.strokes || []), newStroke];
          const bounds = computeRegionBounds({ ...b, shape: "brush", strokes });
          return { ...b, ...bounds, strokes };
        });
        onBoxesCommit?.(nextBoxes, {
          reason: "paint-brush-append",
          selectIds: [finished.appendTargetId],
          keepTool: true,
        });
        return;
      }
      const color = state.activeColor || PAINT_PALETTE[0].hex;
      const created = createBox({
        shape: "brush",
        strokes: [newStroke],
        color,
        includeColor: state.includeColorByDefault === true,
        includeShapeCue: false,
        role: "object",
        splitSweeps: Boolean(state.splitSweeps),
      });
      onBoxesCommit?.([...state.boxes, created], {
        reason: "paint-brush",
        selectIds: [created.id],
        keepTool: true,
        focusInline: true,
      });
      focusInlineInput(created.id);
      return;
    }

    if (finished.type === "paint-lasso") {
      const simplified = simplifyPoints(finished.points, 0.01);
      if (simplified.length < 3) return;
      const color = state.activeColor || PAINT_PALETTE[0].hex;
      const created = createBox({
        shape: "lasso",
        points: simplified,
        color,
        includeColor: state.includeColorByDefault === true,
        includeShapeCue: false,
        role: "object",
        splitSweeps: Boolean(state.splitSweeps),
      });
      onBoxesCommit?.([...state.boxes, created], {
        reason: "paint-lasso",
        selectIds: [created.id],
        keepTool: true,
        focusInline: true,
      });
      focusInlineInput(created.id);
      return;
    }

    if (finished.type === "draw") {
      if (finished.moved) {
        const x = Math.min(finished.startNx, finished.curNx);
        const y = Math.min(finished.startNy, finished.curNy);
        const w = Math.abs(finished.curNx - finished.startNx);
        const h = Math.abs(finished.curNy - finished.startNy);
        if (w >= MIN_BOX_NORM && h >= MIN_BOX_NORM) {
          const role = state.drawTool === "text" ? "text" : "object";
          const created = createBox({
            x,
            y,
            w,
            h,
            role,
            roleLocked: role === "text",
          });
          onBoxesCommit?.([...state.boxes, created], {
            reason: "draw-box",
            selectIds: [created.id],
            focusInline: true,
          });
          focusInlineInput(created.id);
          return;
        }
      } else if (state.drawTool === "rect" || state.drawTool === "text") {
        const isText = state.drawTool === "text";
        const w = isText ? 0.56 : 0.34;
        const h = isText ? 0.14 : 0.36;
        const created = createBox({
          x: clamp(finished.startNx - w / 2, 0.03, 1 - w - 0.03),
          y: clamp(finished.startNy - h / 2, 0.03, 1 - h - 0.03),
          w,
          h,
          role: isText ? "text" : "object",
          roleLocked: isText,
        });
        onBoxesCommit?.([...state.boxes, created], {
          reason: "drop-box",
          selectIds: [created.id],
          focusInline: true,
        });
        focusInlineInput(created.id);
        return;
      } else {
        if (state.selectedIds.length) onSelect?.([]);
      }
      return;
    }

    if (finished.moved && finished.lastBoxes) {
      onBoxesCommit?.(finished.lastBoxes, { reason: finished.type, keepTool: true });
    }
  }

  window.addEventListener("pointermove", onWindowPointerMove);
  window.addEventListener("pointerup", finishGesture);
  window.addEventListener("pointercancel", finishGesture);

  // ---- Vector Paint SVG Renderer --------------------------------------------
  function renderPaintSvg(state, selectedSet) {
    paintRegionsGroup.replaceChildren();
    const boxes = Array.isArray(state.boxes) ? state.boxes : [];
    const dimForXray = Boolean(state.showModelSees);

    for (const box of boxes) {
      if (!box || box.hidden) continue;
      const shape = box.shape || "rect";
      if (shape === "rect") continue;

      const isSelected = selectedSet.has(box.id);
      const color = box.color || PAINT_PALETTE[0].hex;
      const g = makeSvg("g", {
        class: `pp-ml-svg-region${isSelected ? " is-selected" : ""}`,
        "data-box-id": box.id,
        opacity: dimForXray ? "0.48" : "1",
      });

      if (shape === "brush" && Array.isArray(box.strokes)) {
        for (const stroke of box.strokes) {
          const d = pointsToSmoothSvgPath(stroke.points, { closed: false });
          if (!d) continue;
          const sw = Math.max(12, (stroke.width || 0.048) * 1000);
          // Outer soft watercolor halo
          g.appendChild(makeSvg("path", {
            d,
            fill: "none",
            stroke: color,
            "stroke-width": (sw * 1.24).toFixed(1),
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
            "stroke-opacity": isSelected ? "0.22" : "0.14",
          }));
          // Core painterly ribbon
          g.appendChild(makeSvg("path", {
            d,
            fill: "none",
            stroke: color,
            "stroke-width": sw.toFixed(1),
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
            "stroke-opacity": isSelected ? "0.56" : "0.42",
          }));
          // Crisp spine highlight when selected
          if (isSelected) {
            g.appendChild(makeSvg("path", {
              d,
              fill: "none",
              stroke: color,
              "stroke-width": Math.max(3, sw * 0.12).toFixed(1),
              "stroke-linecap": "round",
              "stroke-linejoin": "round",
              "stroke-opacity": "0.95",
            }));
          }
        }
      } else if ((shape === "lasso" || shape === "polygon") && Array.isArray(box.points) && box.points.length >= 3) {
        const d = pointsToSmoothSvgPath(box.points, { closed: true, sharp: shape === "polygon" });
        g.appendChild(makeSvg("path", {
          d,
          fill: color,
          "fill-opacity": isSelected ? "0.38" : "0.26",
          stroke: color,
          "stroke-width": isSelected ? "5" : "3",
          "stroke-linejoin": "round",
          "stroke-opacity": isSelected ? "0.96" : "0.78",
        }));
        if (isSelected && shape === "polygon") {
          for (const pt of box.points) {
            g.appendChild(makeSvg("circle", {
              cx: (pt.x * 1000).toFixed(1),
              cy: (pt.y * 1000).toFixed(1),
              r: "7",
              fill: "#ffffff",
              stroke: color,
              "stroke-width": "3",
            }));
          }
        }
      }

      paintRegionsGroup.appendChild(g);
    }
  }

  // ---- "What the Model Sees" Quantized MOSS X-Ray Overlay -------------------
  function renderModelSeesOverlay(state) {
    clearModelSeesEls();
    const visible = Boolean(state.showModelSees);
    modelSeesLayer.hidden = !visible;
    stage.dataset.modelSees = String(visible);
    if (!visible) return;

    const projected = computeModelSeesBoxes(state);
    const frag = document.createDocumentFragment();
    for (const item of projected) {
      const box = make("div", "pp-ml-xray-box");
      const fitPct = Math.round((item.fillRatio ?? 1) * 100);
      box.dataset.fit = fitPct < 50 ? "loose" : "tight";
      setCssVars(box, {
        "--pp-ml-x": `${(item.x * 100).toFixed(4)}%`,
        "--pp-ml-y": `${(item.y * 100).toFixed(4)}%`,
        "--pp-ml-w": `${(item.w * 100).toFixed(4)}%`,
        "--pp-ml-h": `${(item.h * 100).toFixed(4)}%`,
        ...(item.color ? { "--pp-ml-xray-color": item.color } : {}),
      });

      const head = make("div", "pp-ml-xray-head");
      head.append(make("span", "pp-ml-xray-tag", item.tag));
      if (item.shape !== "rect") {
        const fitBadge = make(
          "span",
          "pp-ml-xray-fit",
          item.subCount > 1 ? `Split ${item.subIndex + 1}/${item.subCount}` : `${fitPct}% fit`,
        );
        head.append(fitBadge);
      }

      const coords = make("span", "pp-ml-xray-coords", `[${item.bbox.join(", ")}]`);
      box.append(head, coords);
      frag.appendChild(box);
      modelSeesEls.push(box);
    }
    modelSeesLayer.appendChild(frag);
  }

  // ---- Master Render Sync (in-place patching, zero inline styles) -----------
  function render(state, validation = null) {
    if (disposed || !state) return;

    const aspect = `${state.width} / ${state.height}`;
    setCssVars(stage, {
      "--pp-ml-aspect": aspect,
      "--pp-ml-ratio": String(state.width / Math.max(1, state.height)),
      "--pp-ml-backdrop": state.backdropColor || "",
      "--pp-ml-underlay-opacity": String(clamp(Number(state.underlayOpacity ?? 0.45), 0.05, 0.95)),
    });
    stage.dataset.guides = String(state.showGuides !== false);
    stage.dataset.drawTool = state.drawTool || "select";
    stage.dataset.hasBackdrop = String(Boolean(state.backdropColor));

    // Underlay image
    if (state.underlayUrl) {
      underlayWrap.hidden = false;
      if (underlayImg.src !== state.underlayUrl) underlayImg.src = state.underlayUrl;
    } else {
      underlayWrap.hidden = true;
    }

    const boxes = Array.isArray(state.boxes) ? state.boxes : [];
    const selectedSet = new Set(state.selectedIds || []);
    const overlapIds = validation?.overlappingIds || new Set();

    emptyHint.hidden = boxes.length > 0 || Boolean(state.underlayUrl);

    // Paint vector artwork SVG
    renderPaintSvg(state, selectedSet);

    // Remove deleted box nodes
    const liveIds = new Set(boxes.map((b) => b.id));
    for (const [id, entry] of boxNodes.entries()) {
      if (!liveIds.has(id)) {
        releaseElementCss(entry.loraChip);
        releaseElementCss(entry.el);
        entry.el.remove();
        boxNodes.delete(id);
      }
    }

    // Create / patch box nodes in Z-order
    boxes.forEach((box, idx) => {
      let entry = boxNodes.get(box.id);
      if (!entry) {
        entry = createBoxNode(box.id);
        boxNodes.set(box.id, entry);
      }
      if (boxesLayer.children[idx] !== entry.el) {
        boxesLayer.appendChild(entry.el);
      }

      const isSelected = selectedSet.has(box.id);
      const isOverlapping = overlapIds.has(box.id);
      const meta = ROLE_META[box.role] || ROLE_META.object;
      const shape = box.shape || "rect";
      const bbox = normalizedToAbsCentralized(box, state.width, state.height);

      entry.el.hidden = Boolean(box.hidden);
      entry.el.dataset.role = box.role;
      entry.el.dataset.shape = shape;
      entry.el.dataset.selected = String(isSelected);
      entry.el.dataset.locked = String(Boolean(box.locked));
      entry.el.dataset.overlapping = String(isOverlapping && shape === "rect");
      entry.el.setAttribute("aria-pressed", String(isSelected));
      entry.el.setAttribute(
        "aria-label",
        `Region ${idx + 1} (${shape} · ${meta.label}): ${box.role === "text" ? (box.text || box.description || "Empty text") : (box.description || "Untitled")}`,
      );

      setCssVars(entry.el, {
        "--pp-ml-x": `${(box.x * 100).toFixed(4)}%`,
        "--pp-ml-y": `${(box.y * 100).toFixed(4)}%`,
        "--pp-ml-w": `${(box.w * 100).toFixed(4)}%`,
        "--pp-ml-h": `${(box.h * 100).toFixed(4)}%`,
        "--pp-ml-z": String(idx + 10),
        "--pp-ml-paint-color": box.color || "",
      });

      entry.orderBadge.textContent = `#${idx + 1}`;
      entry.roleTag.textContent = meta.short;
      const shapeLabel = SHAPE_SHORT[shape] || "";
      entry.shapeTag.hidden = !shapeLabel;
      entry.shapeTag.textContent = shapeLabel;
      entry.lockTag.hidden = !box.locked;
      entry.overlapBadge.hidden = !isOverlapping || shape !== "rect";

      if (box.role === "text") {
        entry.labelEl.hidden = true;
        entry.typoEl.hidden = false;
        entry.typoMeta.hidden = false;
        const textVal = String(box.text || "").trim();
        entry.typoEl.textContent = textVal || "“Type text…”";
        entry.typoEl.dataset.placeholder = String(!textVal);
        const hints = detectTypographyPreviewHints(box.description, textVal);
        entry.typoEl.dataset.typoFont = hints.includes("serif") ? "serif" : (hints.includes("mono") ? "mono" : "sans");
        entry.typoEl.dataset.typoItalic = String(hints.includes("italic"));
        entry.typoEl.dataset.typoNeon = String(hints.includes("neon"));
        entry.typoEl.dataset.typoBold = String(hints.includes("bold"));
        entry.typoMeta.textContent = box.description || "Typography guide";
      } else {
        entry.typoEl.hidden = true;
        entry.typoMeta.hidden = true;
        entry.labelEl.hidden = false;
        const label = String(box.description || "").trim();
        const colorFallback = box.color ? describePaintColor(box.color) : "";
        entry.labelEl.textContent = label || (colorFallback ? `${colorFallback} region…` : (box.role === "character" ? "@character…" : "Describe region…"));
        entry.labelEl.dataset.placeholder = String(!label);
      }

      if (box.lora?.name) {
        entry.loraChip.hidden = false;
        entry.el.dataset.hasLora = "true";
        setCssVars(entry.loraChip, { "--pp-ml-lora-color": colorForLora(box.lora.name) });
        entry.loraChipLabel.textContent = loraStemName(box.lora.name);
        const fTag = box.lora.feather <= 0.08 ? "Strict" : "Nat";
        entry.loraChipMeta.textContent = `${Number(box.lora.strength_model).toFixed(2)} · ${fTag}`;
        entry.loraChip.title = `Spatial LoRA: ${box.lora.name} (Model ${box.lora.strength_model}, CLIP ${box.lora.strength_clip}, Feather ${box.lora.feather})`;
      } else {
        entry.loraChip.hidden = true;
        entry.el.dataset.hasLora = "false";
      }

      entry.coordsChip.textContent = `[${bbox[0]}, ${bbox[1]}, ${bbox[2]}, ${bbox[3]}]`;
      entry.coordsChip.hidden = !isSelected;
    });

    // "What the Model Sees" X-Ray Overlay
    renderModelSeesOverlay(state);

    // Position floating inline pill for the primary selected box
    const primaryId = state.selectedIds?.length === 1 ? state.selectedIds[0] : "";
    const primaryBox = primaryId ? boxes.find((b) => b.id === primaryId) : null;
    if (primaryBox && !primaryBox.hidden && !gesture && !activePolyPoints) {
      positionInlinePill(primaryBox);
    } else if (primaryBox && (gesture || activePolyPoints)) {
      inlinePill.hidden = true;
    } else {
      positionInlinePill(null);
    }
  }

  function cleanup() {
    disposed = true;
    if (rafId) cancelAnimationFrame(rafId);
    loraBridge.cleanup();
    window.removeEventListener("pointermove", onWindowPointerMove);
    window.removeEventListener("pointerup", finishGesture);
    window.removeEventListener("pointercancel", finishGesture);
    clearSnapLines();
    clearModelSeesEls();
    for (const entry of boxNodes.values()) {
      releaseElementCss(entry.loraChip);
      releaseElementCss(entry.el);
    }
    boxNodes.clear();
    releaseElementCss(stage);
    releaseElementCss(draftMarquee);
    releaseElementCss(inlinePill);
    releaseElementCss(colorToggleBtn);
  }

  return {
    element: viewport,
    stage,
    inlineInput,
    render,
    focusInlineInput,
    finishActivePolygon,
    cancelActivePolygon,
    hasActivePolygon: () => Boolean(activePolyPoints && activePolyPoints.length),
    openLoraPicker: (boxId) => {
      if (boxId) focusInlineInput(boxId);
      requestAnimationFrame(() => loraBridge.openPicker());
    },
    cleanup,
  };
}
