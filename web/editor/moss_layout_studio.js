/**
 * MOSS-Image Spatial Layout Studio — Dual-Mode Synchronized Sidecar & Prompt Palette Bridge.
 * Progressive disclosure: Clean visual canvas + inline pills by default, expandable Pro Inspector
 * with live abs_centralized numeric inputs, Z-order stack, overlap diagnostics, live JSON preview,
 * Import JSON modal, Magic Layout Assist, and bidirectional Prompt Palette sync.
 *
 * Uses PresentationScope CSSOM declarations exclusively (zero inline `style` attributes).
 */

import { loadTheme } from "./preferences.js";
import { openLoraSidecar, resolveLoraTarget } from "./lora_sidecar.js";
import { colorForLora } from "./lora_colors.js";
import { sameLoraIdentity } from "../engine/lora_tags.js";
import { PresentationScope } from "./sidebar_presentation.js";
import { readEditorPreference, writeEditorPreference } from "../prompt_palette_state.js";
import {
  copyPromptPaletteThemeScope,
  installPromptPaletteKeyboardBoundary,
  onPromptPaletteAppearanceChanged,
  svgIcon,
} from "../prompt_palette_shared.js";
import { observePanelAnchor } from "./performance_runtime.js";
import { generationImageUrl, requestGenerationHistory } from "./generation_history.js";
import { createSpatialCanvas } from "./moss_layout_canvas.js";
import { loraStemName } from "./bboxLoraBridge.js";
import {
  EMPHASIS_LEVELS,
  PAINT_PALETTE,
  describePaintColor,
  normalizeHex,
  transformRegionGeometry,
} from "./moss_paint_engine.js";
import {
  CANVAS_PRESETS,
  LORA_FEATHER_PRESETS,
  LORA_ISOLATION_MODES,
  MAGIC_LAYOUT_EXAMPLES,
  applyAbsCentralizedToBox,
  clamp,
  computeModelSeesBoxes,
  createBox,
  createBoxId,
  createLayoutHistory,
  cycleBoxRole,
  formatMossLayoutJson,
  formatMossPromptPreservingLoras,
  harmonizeSceneCaption,
  looksLikeMossLayoutJson,
  normalizeBoxLora,
  normalizeBoxRect,
  normalizedToAbsCentralized,
  parseMossLayoutJson,
  parseNaturalLanguageLayout,
  reconcileImportedBoxesWithPaintedState,
  reorderBoxes,
  sanitizeCanvasSize,
  summarizePromptGlobalLoras,
  validateLayout,
} from "./moss_layout_engine.js";

const SIDECAR_GAP = 8;
const SIDECAR_MARGIN = 8;
const MIN_WIDTH = 300;
const MIN_HEIGHT = 360;
const MAX_WIDTH = 1280;
const MAX_HEIGHT = 1040;
const DEFAULT_WIDTH_SIMPLE = 620;
const DEFAULT_WIDTH_PRO = 920;
const DEFAULT_HEIGHT = 700;

const TYPOGRAPHY_STYLE_CHIPS = Object.freeze([
  ["Bold Sans", "Bold uppercase geometric sans-serif typography, crisp high contrast."],
  ["Editorial Serif", "Condensed modern editorial serif typography with clean kerning."],
  ["Neon Glow", "Glowing electric neon tube lettering casting subtle ambient reflections."],
  ["Minimal Upper", "Small tracked-out minimalist uppercase sans-serif label."],
  ["Handwritten", "Expressive brush-script handwritten lettering integrated naturally."],
]);

const BLUEPRINT_PROP_KEY = "prompt_palette_moss_studio_v2";
const SHAPE_GLYPHS = Object.freeze({
  rect: "▭",
  brush: "🖌",
  lasso: "◯",
  polygon: "⬠",
});
const EMPHASIS_LABELS = Object.freeze({
  subtle: "Sub",
  normal: "Norm",
  focal: "Focal",
});

let studioSequence = 0;

function make(tag, cls = "", text = "") {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text) el.textContent = text;
  return el;
}

function getViewportBounds() {
  return {
    vw: globalThis.innerWidth || document.documentElement?.clientWidth || 1280,
    vh: globalThis.innerHeight || document.documentElement?.clientHeight || 800,
  };
}

function getNodeScreenBounds(node, root) {
  if (root?.isConnected) {
    const r = root.getBoundingClientRect();
    if (r.width >= 40 && r.height >= 40 && r.bottom > 0 && r.right > 0) return r;
  }
  const { vw, vh } = getViewportBounds();
  return {
    left: Math.round(vw * 0.14),
    top: Math.round(vh * 0.08),
    right: Math.round(vw * 0.56),
    bottom: Math.round(vh * 0.72),
    width: Math.round(vw * 0.42),
    height: Math.round(vh * 0.64),
  };
}

/**
 * Inspect the active ComfyUI graph for a ResPal (`PromptPaletteResolutionSelector`) or latent node
 * to match target output dimensions automatically.
 */
function detectWorkflowCanvasResolution(node) {
  const graph = node?.graph || globalThis.app?.graph;
  const nodes = Array.isArray(graph?._nodes) ? graph._nodes : [];
  if (!nodes.length) return null;

  const readDims = (n) => {
    const widgets = Array.isArray(n?.widgets) ? n.widgets : [];
    const wWidget = widgets.find((w) => w?.name === "width");
    const hWidget = widgets.find((w) => w?.name === "height");
    const w = Number(wWidget?.value);
    const h = Number(hWidget?.value);
    if (Number.isFinite(w) && Number.isFinite(h) && w >= 64 && h >= 64) {
      return { width: Math.round(w), height: Math.round(h), source: n.title || n.type || "Canvas" };
    }
    return null;
  };

  // Prefer PromptPaletteResolutionSelector (ResPal)
  for (const n of nodes) {
    if (n?.type === "PromptPaletteResolutionSelector") {
      const dims = readDims(n);
      if (dims) return dims;
    }
  }
  for (const n of nodes) {
    if (/LatentImage/i.test(String(n?.type || ""))) {
      const dims = readDims(n);
      if (dims) return dims;
    }
  }
  return null;
}

function isEditableInput(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

export function installMossLayoutStudio({
  root,
  node = null,
  editor,
  beforeOpen = () => {},
} = {}) {
  if (!root) return null;
  if (root.__ppMossLayoutStudio) return root.__ppMossLayoutStudio;

  const savedPrefs = readEditorPreference("mossLayoutStudioPrefsV1", {}) || {};
  const savedSize = readEditorPreference("mossLayoutStudioSizeV1", null);
  const savedDock = readEditorPreference("mossLayoutStudioDockV1", null);

  let inspectorMode = savedPrefs.proMode === true ? "pro" : "simple";
  const panelSize = {
    width: Number.isFinite(savedSize?.width)
      ? clamp(savedSize.width, MIN_WIDTH, MAX_WIDTH)
      : (inspectorMode === "pro" ? DEFAULT_WIDTH_PRO : DEFAULT_WIDTH_SIMPLE),
    height: Number.isFinite(savedSize?.height)
      ? clamp(savedSize.height, MIN_HEIGHT, MAX_HEIGHT)
      : DEFAULT_HEIGHT,
  };
  let floatingPosition = savedDock && Number.isFinite(savedDock.left) && Number.isFinite(savedDock.top)
    ? { left: savedDock.left, top: savedDock.top }
    : null;

  const persistPrefs = () => writeEditorPreference("mossLayoutStudioPrefsV1", {
    proMode: inspectorMode === "pro",
    schemaMode: state.schemaMode,
    showGuides: state.showGuides,
    snapEnabled: state.snapEnabled,
    splitSweeps: state.splitSweeps,
    includeColorByDefault: state.includeColorByDefault,
    brushSize: state.brushSize,
    activeColor: state.activeColor,
    loraIsolationMode: state.loraIsolationMode,
    loraMaskBounds: state.loraMaskBounds,
    loraBgIsolation: state.loraBgIsolation,
    loraStrictSeparation: state.loraStrictSeparation,
  });
  const persistSize = () => writeEditorPreference("mossLayoutStudioSizeV1", { ...panelSize });
  const persistPosition = () => writeEditorPreference("mossLayoutStudioDockV1", floatingPosition ? { ...floatingPosition } : null);

  function saveBlueprintToNode() {
    if (!node) return;
    if (!node.properties || typeof node.properties !== "object") node.properties = {};
    node.properties[BLUEPRINT_PROP_KEY] = {
      version: 2,
      width: state.width,
      height: state.height,
      schemaMode: state.schemaMode,
      summaryCaption: state.summaryCaption,
      summaryMeta: state.summaryMeta,
      summaryCanvas: state.summaryCanvas,
      backdropColor: state.backdropColor,
      includeBackdropColor: state.includeBackdropColor,
      splitSweeps: state.splitSweeps,
      loraIsolationMode: state.loraIsolationMode,
      loraMaskBounds: state.loraMaskBounds,
      loraBgIsolation: state.loraBgIsolation,
      loraStrictSeparation: state.loraStrictSeparation,
      boxes: state.boxes,
    };
  }

  function readBlueprintFromNode() {
    const bp = node?.properties?.[BLUEPRINT_PROP_KEY];
    if (!bp || typeof bp !== "object" || !Array.isArray(bp.boxes)) return null;
    return {
      ...bp,
      boxes: bp.boxes.map((b) => createBox(b)),
    };
  }

  // ---- Core Layout & Painting State + Undo/Redo History ---------------------
  let state = {
    width: 1024,
    height: 1024,
    schemaMode: savedPrefs.schemaMode === "moss-sft" ? "moss-sft" : "standard",
    summaryCaption: "",
    summaryMeta: ["composition"],
    summaryCanvas: "single",
    boxes: [],
    selectedIds: [],
    showGuides: savedPrefs.showGuides !== false,
    snapEnabled: savedPrefs.snapEnabled !== false,
    drawTool: "select", // "select" | "brush" | "lasso" | "polygon" | "rect" | "text"
    activeColor: normalizeHex(savedPrefs.activeColor) || PAINT_PALETTE[0].hex,
    brushSize: clamp(Number(savedPrefs.brushSize) || 0.048, 0.016, 0.16),
    includeColorByDefault: savedPrefs.includeColorByDefault === true,
    paintIntoSelected: false,
    backdropColor: "",
    includeBackdropColor: false,
    splitSweeps: savedPrefs.splitSweeps === true,
    loraIsolationMode: LORA_ISOLATION_MODES.includes(savedPrefs.loraIsolationMode) ? savedPrefs.loraIsolationMode : "hooks",
    loraMaskBounds: savedPrefs.loraMaskBounds === true,
    loraBgIsolation: savedPrefs.loraBgIsolation !== false,
    loraStrictSeparation: savedPrefs.loraStrictSeparation !== false,
    showModelSees: false,
    underlayUrl: "",
    underlayOpacity: 0.45,
    underlayObjectUrl: "",
  };

  const history = createLayoutHistory(state);

  // ---- Sidecar Window Root & PresentationScope (Zero Inline Styles) ---------
  const sidecar = make("div", "wg-root pp-ml-window");
  sidecar.id = `pp-moss-layout-${++studioSequence}`;
  sidecar.hidden = true;
  sidecar.dataset.mode = inspectorMode;
  sidecar.setAttribute("role", "dialog");
  sidecar.setAttribute("aria-label", "MOSS Spatial Layout Studio");
  sidecar.setAttribute("aria-modal", "false");

  const presentation = new PresentationScope(sidecar, {
    instanceAttr: "data-pp-ml-scope",
    layoutAttr: "data-pp-ml-el",
    portalAttr: "data-pp-ml-portal",
  });

  function setWindowRect(left, top, width, height) {
    const decl = presentation.getDeclaration(sidecar);
    if (!decl) return;
    decl.setProperty("left", `${Math.round(left)}px`);
    decl.setProperty("top", `${Math.round(top)}px`);
    decl.setProperty("width", `${Math.round(width)}px`);
    decl.setProperty("height", `${Math.round(height)}px`);
  }

  sidecar.addEventListener("pointerdown", (e) => { node?._ppCommandTarget?.activate?.(); e.stopPropagation(); });
  sidecar.addEventListener("mousedown", (e) => e.stopPropagation());
  sidecar.addEventListener("click", (e) => e.stopPropagation());
  sidecar.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });

  // ---- 1. Window Header -----------------------------------------------------
  const header = make("div", "pp-ml-header");
  const dragHandle = make("button", "pp-ml-drag");
  dragHandle.type = "button";
  dragHandle.title = "Drag to move · Double-click to toggle Follow Node";
  dragHandle.setAttribute("aria-label", "Move MOSS Spatial Layout Studio");
  dragHandle.innerHTML = `
    <span class="pp-ml-brandmark" aria-hidden="true">${svgIcon("grid", 14)}</span>
    <span class="pp-ml-title-wrap">
      <strong>Prompt Palette · Painting Studio</strong>
      <small>Paint, Shapes &amp; BBox Canvas · MOSS abs_centralized</small>
    </span>
  `;

  const headActions = make("div", "pp-ml-head-actions");

  const modeSwitch = make("div", "pp-ml-mode-switch");
  modeSwitch.setAttribute("role", "group");
  modeSwitch.setAttribute("aria-label", "Inspector complexity mode");
  const btnModeSimple = make("button", "pp-ml-mode-btn", "Simple");
  btnModeSimple.type = "button";
  btnModeSimple.title = "Clean canvas, inline pills & global scene caption";
  const btnModePro = make("button", "pp-ml-mode-btn", "Pro");
  btnModePro.type = "button";
  btnModePro.title = "Expand granular coordinates, Z-order layers & live JSON preview";
  modeSwitch.append(btnModeSimple, btnModePro);

  const btnFollow = make("button", "pp-ml-head-btn");
  btnFollow.type = "button";
  btnFollow.innerHTML = svgIcon("pin", 12);
  btnFollow.title = "Follow node / Free-float";
  btnFollow.setAttribute("aria-label", "Toggle Follow Node");

  const btnClose = make("button", "pp-ml-head-btn pp-ml-close-btn");
  btnClose.type = "button";
  btnClose.innerHTML = svgIcon("close", 13);
  btnClose.title = "Close Layout Studio (Esc)";
  btnClose.setAttribute("aria-label", "Close MOSS Layout Studio");

  headActions.append(modeSwitch, btnFollow, btnClose);
  header.append(dragHandle, headActions);

  // ---- 2. Magic Layout Assist Bar (Natural Language -> BBox JSON) -----------
  const magicBar = make("div", "pp-ml-magic-bar");
  const magicRow = make("div", "pp-ml-magic-row");
  const magicIcon = make("span", "pp-ml-magic-icon");
  magicIcon.setAttribute("aria-hidden", "true");
  magicIcon.innerHTML = svgIcon("sparkles", 13);

  const magicInput = make("input", "pp-ml-magic-input");
  magicInput.type = "text";
  magicInput.placeholder = 'Describe Layout: e.g. "A movie poster: detective on the left in shadow, neon title \'MIDNIGHT RAIN\' across the top, vintage car in the lower right"';
  magicInput.setAttribute("aria-label", "Describe spatial layout in natural language");

  const btnMagicRun = make("button", "pp-ml-btn pp-ml-btn-accent");
  btnMagicRun.type = "button";
  btnMagicRun.innerHTML = `${svgIcon("sparkles", 12)}<span>Sketch</span>`;
  btnMagicRun.title = "Parse natural language description into visual bounding boxes on canvas";

  magicRow.append(magicIcon, magicInput, btnMagicRun);

  const magicChips = make("div", "pp-ml-magic-chips");
  for (const example of MAGIC_LAYOUT_EXAMPLES) {
    const chip = make("button", "pp-ml-chip", example.label);
    chip.type = "button";
    chip.title = example.prompt;
    chip.addEventListener("click", () => {
      magicInput.value = example.prompt;
      runMagicLayoutAssist(example.prompt);
    });
    magicChips.appendChild(chip);
  }
  magicBar.append(magicRow, magicChips);

  // ---- 3. Compact Canvas Toolbar (Aspect Presets, Tools, Undo/Redo, Import) -
  const toolBar = make("div", "pp-ml-toolbar");

  const presetsGroup = make("div", "pp-ml-tool-group pp-ml-presets");
  presetsGroup.setAttribute("role", "group");
  presetsGroup.setAttribute("aria-label", "Canvas aspect ratio presets");
  const presetBtns = new Map();
  for (const preset of CANVAS_PRESETS) {
    const b = make("button", "pp-ml-preset-btn", preset.label);
    b.type = "button";
    b.title = `${preset.label} (${preset.width} × ${preset.height})`;
    b.addEventListener("click", () => setCanvasResolution(preset.width, preset.height));
    presetsGroup.appendChild(b);
    presetBtns.set(preset.id, { btn: b, preset });
  }

  const dimsGroup = make("div", "pp-ml-tool-group pp-ml-dims");
  const inputW = make("input", "pp-ml-dim-input");
  inputW.type = "number";
  inputW.min = "64";
  inputW.max = "4096";
  inputW.step = "16";
  inputW.setAttribute("aria-label", "Canvas width in pixels");
  const dimSep = make("span", "pp-ml-dim-sep", "×");
  const inputH = make("input", "pp-ml-dim-input");
  inputH.type = "number";
  inputH.min = "64";
  inputH.max = "4096";
  inputH.step = "16";
  inputH.setAttribute("aria-label", "Canvas height in pixels");
  const btnSyncRes = make("button", "pp-ml-tool-btn", "Sync Res");
  btnSyncRes.type = "button";
  btnSyncRes.title = "Match resolution from ResPal or Latent node in this workflow";
  dimsGroup.append(inputW, dimSep, inputH, btnSyncRes);

  const drawGroup = make("div", "pp-ml-tool-group");
  const btnModelSees = make("button", "pp-ml-tool-btn pp-ml-xray-toggle");
  btnModelSees.type = "button";
  btnModelSees.innerHTML = `<span class="pp-ml-xray-dot" aria-hidden="true"></span><span>Model Sees</span><span class="pp-ml-xray-count" data-el="xrayCount">0</span>`;
  btnModelSees.title = "Preview exact quantized MOSS abs_centralized rectangles (M)";
  const btnSplitSweeps = make("button", "pp-ml-tool-btn", "Split Sweeps");
  btnSplitSweeps.type = "button";
  btnSplitSweeps.title = "Automatically decompose diagonal/curved painted strokes into 2–4 tight MOSS sub-boxes";
  const btnGuides = make("button", "pp-ml-tool-btn", "Guides");
  btnGuides.type = "button";
  btnGuides.title = "Toggle rule-of-thirds & (0,0) center crosshair";
  const btnSnap = make("button", "pp-ml-tool-btn", "Snap");
  btnSnap.type = "button";
  btnSnap.title = "Toggle magnetic snapping (hold Alt while dragging to invert)";
  drawGroup.append(btnModelSees, btnSplitSweeps, btnGuides, btnSnap);

  const underlayGroup = make("div", "pp-ml-tool-group pp-ml-underlay-group");
  const btnLatestGen = make("button", "pp-ml-tool-btn");
  btnLatestGen.type = "button";
  btnLatestGen.innerHTML = `${svgIcon("sparkles", 11)}<span>Latest Gen</span>`;
  btnLatestGen.title = "Load latest generated image onto canvas as a translucent round-trip underlay";
  const btnTraceImg = make("button", "pp-ml-tool-btn");
  btnTraceImg.type = "button";
  btnTraceImg.innerHTML = `${svgIcon("upload", 11)}<span>Trace Img</span>`;
  btnTraceImg.title = "Load any reference image or sketch onto the canvas to paint over (or drag & drop onto canvas)";
  const traceFileInput = make("input", "pp-ml-hidden-file");
  traceFileInput.type = "file";
  traceFileInput.accept = "image/*";
  traceFileInput.hidden = true;
  const underlayOpacityRange = make("input", "pp-ml-underlay-slider");
  underlayOpacityRange.type = "range";
  underlayOpacityRange.min = "0.1";
  underlayOpacityRange.max = "0.9";
  underlayOpacityRange.step = "0.05";
  underlayOpacityRange.value = String(state.underlayOpacity);
  underlayOpacityRange.hidden = true;
  underlayOpacityRange.title = "Underlay image opacity";
  underlayOpacityRange.setAttribute("aria-label", "Underlay image opacity");
  const btnClearUnderlay = make("button", "pp-ml-icon-tool");
  btnClearUnderlay.type = "button";
  btnClearUnderlay.textContent = "×";
  btnClearUnderlay.hidden = true;
  btnClearUnderlay.title = "Remove canvas underlay image";
  btnClearUnderlay.setAttribute("aria-label", "Remove canvas underlay image");
  underlayGroup.append(btnLatestGen, btnTraceImg, traceFileInput, underlayOpacityRange, btnClearUnderlay);

  const utilGroup = make("div", "pp-ml-tool-group");
  const btnUndo = make("button", "pp-ml-icon-tool");
  btnUndo.type = "button";
  btnUndo.innerHTML = svgIcon("undo", 12);
  btnUndo.title = "Undo (Ctrl/Cmd+Z)";
  btnUndo.setAttribute("aria-label", "Undo");
  const btnRedo = make("button", "pp-ml-icon-tool");
  btnRedo.type = "button";
  btnRedo.innerHTML = svgIcon("redo", 12);
  btnRedo.title = "Redo (Ctrl/Cmd+Shift+Z)";
  btnRedo.setAttribute("aria-label", "Redo");
  const btnImport = make("button", "pp-ml-tool-btn");
  btnImport.type = "button";
  btnImport.innerHTML = `${svgIcon("upload", 11)}<span>Import JSON</span>`;
  btnImport.title = "Import raw MOSS-Image JSON back onto visual canvas";
  const btnClearAll = make("button", "pp-ml-icon-tool");
  btnClearAll.type = "button";
  btnClearAll.innerHTML = svgIcon("trash", 12);
  btnClearAll.title = "Clear all regions";
  btnClearAll.setAttribute("aria-label", "Clear all regions");
  utilGroup.append(btnUndo, btnRedo, btnImport, btnClearAll);

  toolBar.append(presetsGroup, dimsGroup, drawGroup, underlayGroup, utilGroup);
  const xrayCountEl = btnModelSees.querySelector('[data-el="xrayCount"]');

  // ---- 3b. Painter's Palette Bar (Tools, Brush Size, Pigments, Backdrop) ----
  const paletteBar = make("div", "pp-ml-palette-bar");
  paletteBar.setAttribute("role", "toolbar");
  paletteBar.setAttribute("aria-label", "Painting tools and artist pigment palette");

  const paintToolsGroup = make("div", "pp-ml-tool-group pp-ml-paint-tools");
  const paintToolDefs = [
    ["select", "↖", "Select", "Select, move & resize regions (V)"],
    ["brush", "🖌", "Brush", "Freehand paint region (B · hold Shift to add stroke to selected)"],
    ["lasso", "◯", "Lasso", "Draw organic freeform closed silhouette (L)"],
    ["polygon", "⬠", "Poly", "Click vertices to draw arbitrary polygon (P · Enter/dblclick to close)"],
    ["rect", "▭", "Box", "Draw classic MOSS bounding box (R)"],
    ["text", "T", "Text", "Drop typography region (T)"],
  ];
  const toolBtns = new Map();
  for (const [id, glyph, label, title] of paintToolDefs) {
    const b = make("button", "pp-ml-paint-tool-btn");
    b.type = "button";
    b.dataset.tool = id;
    b.title = title;
    b.innerHTML = `<span class="pp-ml-tool-glyph" aria-hidden="true">${glyph}</span><span>${label}</span>`;
    paintToolsGroup.appendChild(b);
    toolBtns.set(id, b);
  }

  const brushOptsGroup = make("div", "pp-ml-tool-group pp-ml-brush-opts");
  brushOptsGroup.hidden = true;
  const brushSizeLabel = make("span", "pp-ml-brush-lbl", "Size");
  const brushSizeInput = make("input", "pp-ml-brush-slider");
  brushSizeInput.type = "range";
  brushSizeInput.min = "0.018";
  brushSizeInput.max = "0.14";
  brushSizeInput.step = "0.006";
  brushSizeInput.value = String(state.brushSize);
  brushSizeInput.title = "Brush stroke width";
  brushSizeInput.setAttribute("aria-label", "Brush stroke width");
  const btnPaintInto = make("button", "pp-ml-tool-btn", "+ Stroke");
  btnPaintInto.type = "button";
  btnPaintInto.title = "Add strokes onto the currently selected brush region (or hold Shift while painting)";
  brushOptsGroup.append(brushSizeLabel, brushSizeInput, btnPaintInto);

  const pigmentsGroup = make("div", "pp-ml-tool-group pp-ml-pigments");
  const swatchBtns = new Map();
  for (const pig of PAINT_PALETTE) {
    const sw = make("button", "pp-ml-swatch");
    sw.type = "button";
    sw.dataset.hex = pig.hex;
    sw.title = `${pig.label} (${pig.hex})`;
    sw.setAttribute("aria-label", `Select ${pig.label} pigment`);
    const decl = presentation.getDeclaration?.(sw);
    if (decl) decl.setProperty("--pp-ml-swatch", pig.hex);
    pigmentsGroup.appendChild(sw);
    swatchBtns.set(pig.hex, sw);
  }

  const customColorWrap = make("label", "pp-ml-custom-swatch");
  customColorWrap.title = "Pick any custom pigment color";
  const customColorInput = make("input", "pp-ml-color-picker");
  customColorInput.type = "color";
  customColorInput.value = state.activeColor;
  customColorInput.setAttribute("aria-label", "Custom pigment color");
  customColorWrap.appendChild(customColorInput);

  const pigmentNameBadge = make("span", "pp-ml-pigment-name", describePaintColor(state.activeColor));
  const btnColorPrompt = make("button", "pp-ml-tool-btn", "Color→Prompt");
  btnColorPrompt.type = "button";
  btnColorPrompt.title = "Weave painted pigment names into MOSS region descriptions";
  const btnBackdropWash = make("button", "pp-ml-tool-btn", "Backdrop");
  btnBackdropWash.type = "button";
  btnBackdropWash.title = "Apply active pigment as canvas backdrop wash (click again to clear)";

  pigmentsGroup.append(customColorWrap, pigmentNameBadge, btnColorPrompt, btnBackdropWash);
  paletteBar.append(paintToolsGroup, brushOptsGroup, pigmentsGroup);

  // ---- 4. Main Workspace (Canvas + Pro Synchronized Inspector Drawer) -------
  const workspace = make("div", "pp-ml-workspace");
  const canvasPane = make("div", "pp-ml-canvas-pane");

  const canvas = createSpatialCanvas({
    presentation,
    getState: () => state,
    onBoxesPreview: (nextBoxes) => {
      state = { ...state, boxes: nextBoxes };
      renderAll({ skipHistory: true });
    },
    onBoxesCommit: (nextBoxes, opts = {}) => {
      const nextSelected = Array.isArray(opts.selectIds) ? opts.selectIds : state.selectedIds;
      commitState({
        ...state,
        boxes: nextBoxes,
        selectedIds: nextSelected,
        drawTool: opts.keepTool ? state.drawTool : "select",
      });
    },
    onSelect: (nextSelected) => {
      state = { ...state, selectedIds: nextSelected };
      history.replacePresent(state);
      renderAll({ skipHistory: true });
    },
    onOpenProInspector: () => setInspectorMode("pro"),
    onReorder: (id, dir) => {
      commitState({ ...state, boxes: reorderBoxes(state.boxes, id, dir) });
    },
    onDuplicate: (id) => duplicateBox(id),
    onDeleteSelected: () => deleteSelectedBoxes(),
    onImageFileDrop: (file) => loadUnderlayFromFile(file),
  });

  // Compact Canvas Footer Legend (Role indicators + guided placement hint)
  const canvasFooter = make("div", "pp-ml-canvas-footer");
  canvasFooter.innerHTML = `
    <span class="pp-ml-legend-item" data-role="character"><i class="pp-ml-dot"></i>Character (<code>@</code>)</span>
    <span class="pp-ml-legend-item" data-role="object"><i class="pp-ml-dot"></i>Object</span>
    <span class="pp-ml-legend-item" data-role="text"><i class="pp-ml-dot"></i>Text (<code>"…"</code>)</span>
    <span class="pp-ml-legend-spacer"></span>
    <span class="pp-ml-guide-note" data-el="canvasGuideNote">B Brush · L Lasso · P Poly · R Box · M Model Sees</span>
  `;

  canvasPane.append(canvas.element, canvasFooter);

  // ---- Pro Synchronized Inspector Drawer ------------------------------------
  const proDrawer = make("aside", "pp-ml-pro-drawer");
  proDrawer.setAttribute("aria-label", "Pro Spatial Inspector & MOSS JSON Preview");

  // Section A: Active Box Inspector
  const boxSection = make("section", "pp-ml-section");
  const boxSectionHead = make("div", "pp-ml-section-head");
  const boxSectionTitle = make("h4", "", "Active Box");
  const boxSectionBadge = make("span", "pp-ml-badge", "None");
  boxSectionHead.append(boxSectionTitle, boxSectionBadge);

  const boxEmptyNote = make("p", "pp-ml-muted-note", "Select or draw a box on the canvas to edit exact abs_centralized coordinates and styling.");

  const boxForm = make("div", "pp-ml-box-form");
  boxForm.hidden = true;

  // Role segmented control
  const roleSeg = make("div", "pp-ml-role-seg");
  roleSeg.setAttribute("role", "group");
  roleSeg.setAttribute("aria-label", "Box semantic role");
  const roleSegBtns = {};
  for (const [role, label] of [["object", "Object"], ["character", "Character"], ["text", "Text"]]) {
    const b = make("button", "pp-ml-role-seg-btn", label);
    b.type = "button";
    b.dataset.role = role;
    b.addEventListener("click", () => {
      const box = getPrimarySelectedBox();
      if (!box) return;
      const nextBoxes = state.boxes.map((item) => (item.id === box.id ? cycleBoxRole(item, role) : item));
      commitState({ ...state, boxes: nextBoxes });
    });
    roleSeg.appendChild(b);
    roleSegBtns[role] = b;
  }

  // Exact abs_centralized [y_min, x_min, y_max, x_max] live-synced inputs
  const coordsBlock = make("div", "pp-ml-coords-block");
  const coordsLabel = make("div", "pp-ml-field-label");
  coordsLabel.innerHTML = `<span>abs_centralized <code>[y_min, x_min, y_max, x_max]</code></span><small data-el="boxPxSize"></small>`;
  const boxPxSize = coordsLabel.querySelector('[data-el="boxPxSize"]');

  const coordsGrid = make("div", "pp-ml-coords-grid");
  const coordInputs = {};
  for (const [key, label] of [["yMin", "y_min"], ["xMin", "x_min"], ["yMax", "y_max"], ["xMax", "x_max"]]) {
    const wrap = make("label", "pp-ml-coord-field");
    wrap.append(make("span", "", label));
    const inp = make("input", "pp-ml-coord-input");
    inp.type = "number";
    inp.step = "1";
    inp.setAttribute("aria-label", label);
    inp.addEventListener("change", () => applyNumericCoordEdit());
    wrap.appendChild(inp);
    coordsGrid.appendChild(wrap);
    coordInputs[key] = inp;
  }
  coordsBlock.append(coordsLabel, coordsGrid);

  // Text literal field (shown only for role === "text")
  const textFieldWrap = make("div", "pp-ml-field-wrap");
  textFieldWrap.hidden = true;
  const textFieldLabel = make("label", "pp-ml-field-label", "Rendered text (exact string)");
  const textLiteralInput = make("textarea", "pp-ml-textarea pp-ml-textarea-sm");
  textLiteralInput.rows = 2;
  textLiteralInput.placeholder = "SALE 50% OFF (use newline for multi-line titles)";
  textLiteralInput.setAttribute("aria-label", "Exact rendered text string");

  const typoChipsWrap = make("div", "pp-ml-typo-chips");
  for (const [label, cue] of TYPOGRAPHY_STYLE_CHIPS) {
    const chip = make("button", "pp-ml-chip", label);
    chip.type = "button";
    chip.addEventListener("click", () => {
      const box = getPrimarySelectedBox();
      if (!box) return;
      const nextBoxes = state.boxes.map((item) => (item.id === box.id ? { ...item, description: cue } : item));
      commitState({ ...state, boxes: nextBoxes });
    });
    typoChipsWrap.appendChild(chip);
  }
  textFieldWrap.append(textFieldLabel, textLiteralInput, typoChipsWrap);

  // Granular description field
  const descFieldWrap = make("div", "pp-ml-field-wrap");
  const descFieldLabel = make("label", "pp-ml-field-label", "Visual / styling description");
  const descTextarea = make("textarea", "pp-ml-textarea");
  descTextarea.rows = 3;
  descTextarea.placeholder = "Describe pose, lighting, material, or typography weight/style…";
  descTextarea.setAttribute("aria-label", "Box visual or typography description");
  descFieldWrap.append(descFieldLabel, descTextarea);

  // Spatial LoRA section inside Active Box Inspector
  const loraBlock = make("div", "pp-ml-lora-block");
  const loraHead = make("div", "pp-ml-field-label");
  const loraHeadTitle = make("span", "", "Spatial LoRA (zero-bleed routing)");
  const btnPickBoxLora = make("button", "pp-ml-chip", "@lora: Pick…");
  btnPickBoxLora.type = "button";
  btnPickBoxLora.title = "Open LoraPal autocomplete on active box (@lora:)";
  btnPickBoxLora.addEventListener("click", () => {
    const box = getPrimarySelectedBox();
    if (box) canvas.openLoraPicker(box.id);
  });
  loraHead.append(loraHeadTitle, btnPickBoxLora);

  const loraNoneNote = make("div", "pp-ml-muted-note", "None — type @lora: inside the box pill to route a dedicated LoRA to this region.");
  const loraControls = make("div", "pp-ml-pro-lora-controls");
  loraControls.hidden = true;

  const loraNameRow = make("div", "pp-ml-pro-lora-name-row");
  const loraNameText = make("span", "pp-ml-pro-lora-name");
  const btnClearBoxLora = make("button", "pp-ml-pill-btn pp-ml-pill-btn-danger", "×");
  btnClearBoxLora.type = "button";
  btnClearBoxLora.title = "Remove Spatial LoRA";
  btnClearBoxLora.setAttribute("aria-label", "Remove spatial LoRA");
  btnClearBoxLora.addEventListener("click", () => {
    const box = getPrimarySelectedBox();
    if (!box) return;
    commitState({ ...state, boxes: state.boxes.map((b) => (b.id === box.id ? { ...b, lora: null } : b)) }, { announce: "Removed spatial LoRA from box." });
  });
  loraNameRow.append(loraNameText, btnClearBoxLora);

  const loraStrengthGrid = make("div", "pp-ml-pro-lora-grid");
  const loraModelWrap = make("label", "pp-ml-coord-field");
  loraModelWrap.append(make("span", "", "Model (0–1.5)"));
  const loraModelInput = make("input", "pp-ml-coord-input");
  loraModelInput.type = "number";
  loraModelInput.min = "0";
  loraModelInput.max = "1.5";
  loraModelInput.step = "0.05";
  loraModelWrap.appendChild(loraModelInput);

  const loraClipWrap = make("label", "pp-ml-coord-field");
  loraClipWrap.append(make("span", "", "CLIP (0–1.5)"));
  const loraClipInput = make("input", "pp-ml-coord-input");
  loraClipInput.type = "number";
  loraClipInput.min = "0";
  loraClipInput.max = "1.5";
  loraClipInput.step = "0.05";
  loraClipWrap.appendChild(loraClipInput);
  loraStrengthGrid.append(loraModelWrap, loraClipWrap);

  const loraFeatherRow = make("div", "pp-ml-pro-feather-row");
  const featherLbl = make("span", "pp-ml-pro-feather-lbl", "Edge feather");
  const btnFeatherStrict = make("button", "pp-ml-tool-btn", "Strict (0.05)");
  btnFeatherStrict.type = "button";
  const btnFeatherNatural = make("button", "pp-ml-tool-btn", "Natural (0.15)");
  btnFeatherNatural.type = "button";
  const btnFeatherSoft = make("button", "pp-ml-tool-btn", "Soft (0.25)");
  btnFeatherSoft.type = "button";
  btnFeatherSoft.title = "Soft DiT seam feather (0.25) — ideal for MOSS-Image / Flux.2";
  loraFeatherRow.append(featherLbl, btnFeatherStrict, btnFeatherNatural, btnFeatherSoft);

  // Hooks (1-Pass) scheduling & mask flags
  const loraHooksOpts = make("div", "pp-ml-pro-iso-panel");
  const loraTimingGrid = make("div", "pp-ml-pro-lora-grid");
  const loraStartWrap = make("label", "pp-ml-coord-field");
  loraStartWrap.append(make("span", "", "Hook Start (0–0.95)"));
  const loraStartInput = make("input", "pp-ml-coord-input");
  loraStartInput.type = "number";
  loraStartInput.min = "0";
  loraStartInput.max = "0.95";
  loraStartInput.step = "0.05";
  loraStartInput.title = "Timestep % where this LoRA activates (0.15 lets base pose form first)";
  loraStartWrap.appendChild(loraStartInput);

  const loraEndWrap = make("label", "pp-ml-coord-field");
  loraEndWrap.append(make("span", "", "Hook End (0.05–1.0)"));
  const loraEndInput = make("input", "pp-ml-coord-input");
  loraEndInput.type = "number";
  loraEndInput.min = "0.05";
  loraEndInput.max = "1";
  loraEndInput.step = "0.05";
  loraEndInput.title = "Timestep % where this LoRA turns off (1.0 = full pass)";
  loraEndWrap.appendChild(loraEndInput);
  loraTimingGrid.append(loraStartWrap, loraEndWrap);

  const loraTimingActions = make("div", "pp-ml-pro-feather-row");
  const btnPoseFirst = make("button", "pp-ml-chip", "Pose First (0.15)");
  btnPoseFirst.type = "button";
  btnPoseFirst.title = "Delay LoRA hook until 15% denoise so BBox poses separate before LoRA weights activate";
  loraTimingActions.appendChild(btnPoseFirst);

  const loraHookFlagsRow = make("div", "pp-ml-paint-flags");
  const chkBgIsolation = make("input");
  chkBgIsolation.type = "checkbox";
  const lblBgIsolation = make("label", "pp-ml-flag-check");
  lblBgIsolation.title = "Mask global scene prompt to 1 - sum(box_masks) so box descriptions are not diluted";
  lblBgIsolation.append(chkBgIsolation, make("span", "", "BG Mask"));

  const chkStrictSep = make("input");
  chkStrictSep.type = "checkbox";
  const lblStrictSep = make("label", "pp-ml-flag-check");
  lblStrictSep.title = "Zero out each box's feather inside other characters' cores to prevent face bleeding";
  lblStrictSep.append(chkStrictSep, make("span", "", "Core Guard"));

  const chkMaskBounds = make("input");
  chkMaskBounds.type = "checkbox";
  const lblMaskBounds = make("label", "pp-ml-flag-check");
  lblMaskBounds.title = "Restrict conditioning bounds strictly to each box's mask_bounds";
  lblMaskBounds.append(chkMaskBounds, make("span", "", "Mask Bounds"));
  loraHookFlagsRow.append(lblBgIsolation, lblStrictSep, lblMaskBounds);

  loraHooksOpts.append(loraTimingGrid, loraTimingActions, loraHookFlagsRow);

  // Multi-Pass Regional Inpainting controls
  const loraMultipassOpts = make("div", "pp-ml-pro-iso-panel");
  loraMultipassOpts.hidden = true;
  const mpDenoiseRow = make("div", "pp-ml-pro-feather-row");
  const mpDenoiseLbl = make("span", "pp-ml-pro-feather-lbl", "Pass Denoise");
  const loraDenoiseInput = make("input", "pp-ml-coord-input pp-ml-mp-denoise-input");
  loraDenoiseInput.type = "number";
  loraDenoiseInput.min = "0.05";
  loraDenoiseInput.max = "1";
  loraDenoiseInput.step = "0.05";
  loraDenoiseInput.placeholder = "0.55";
  loraDenoiseInput.title = "Per-box refinement denoise (0.45–0.65 recommended; blank uses Regional LoRA Refiner default)";
  mpDenoiseRow.append(mpDenoiseLbl, loraDenoiseInput);
  const mpDenoiseChips = [0.45, 0.55, 0.65].map((val) => {
    const c = make("button", "pp-ml-chip", val.toFixed(2));
    c.type = "button";
    c.dataset.denoise = String(val);
    c.addEventListener("click", () => updateActiveBoxLora({ denoise: val }));
    mpDenoiseRow.appendChild(c);
    return c;
  });
  const mpAutoDenoiseBtn = make("button", "pp-ml-chip", "Auto");
  mpAutoDenoiseBtn.type = "button";
  mpAutoDenoiseBtn.title = "Use Regional LoRA Refiner node default denoise";
  mpAutoDenoiseBtn.addEventListener("click", () => updateActiveBoxLora({ denoise: null }));
  mpDenoiseRow.appendChild(mpAutoDenoiseBtn);
  const mpNote = make("p", "pp-ml-muted-note", "Pass 1 runs clean without character LoRAs. Wire Prompt metadata (JSON) + Pass 1 latent into Regional LoRA Refiner.");
  loraMultipassOpts.append(mpDenoiseRow, mpNote);

  // Per-region negative prompt exclusions
  const loraNegWrap = make("label", "pp-ml-coord-field");
  loraNegWrap.append(make("span", "", "Region negative (anti-bleed exclusions)"));
  const loraNegInput = make("input", "pp-ml-coord-input pp-ml-lora-neg-input");
  loraNegInput.type = "text";
  loraNegInput.placeholder = "e.g. other character traits, merged face, extra limbs…";
  loraNegInput.setAttribute("aria-label", "Region negative exclusions");
  loraNegWrap.appendChild(loraNegInput);

  function updateActiveBoxLora(patch) {
    const box = getPrimarySelectedBox();
    if (!box?.lora) return;
    const nextLora = normalizeBoxLora({ ...box.lora, ...patch });
    commitState({ ...state, boxes: state.boxes.map((b) => (b.id === box.id ? { ...b, lora: nextLora } : b)) });
  }
  loraModelInput.addEventListener("change", () => updateActiveBoxLora({ strength_model: Number(loraModelInput.value) }));
  loraClipInput.addEventListener("change", () => updateActiveBoxLora({ strength_clip: Number(loraClipInput.value) }));
  btnFeatherStrict.addEventListener("click", () => updateActiveBoxLora({ feather: LORA_FEATHER_PRESETS.strict }));
  btnFeatherNatural.addEventListener("click", () => updateActiveBoxLora({ feather: LORA_FEATHER_PRESETS.natural }));
  btnFeatherSoft.addEventListener("click", () => updateActiveBoxLora({ feather: LORA_FEATHER_PRESETS.soft }));
  loraStartInput.addEventListener("change", () => updateActiveBoxLora({ start_percent: Number(loraStartInput.value) }));
  loraEndInput.addEventListener("change", () => updateActiveBoxLora({ end_percent: Number(loraEndInput.value) }));
  btnPoseFirst.addEventListener("click", () => {
    const box = getPrimarySelectedBox();
    if (!box?.lora) return;
    const isPoseFirst = Number(box.lora.start_percent || 0) >= 0.14;
    updateActiveBoxLora({ start_percent: isPoseFirst ? 0.0 : 0.15, end_percent: 1.0 });
  });
  loraDenoiseInput.addEventListener("change", () => {
    const raw = loraDenoiseInput.value.trim();
    updateActiveBoxLora({ denoise: raw === "" ? null : Number(raw) });
  });
  loraNegInput.addEventListener("change", () => updateActiveBoxLora({ negative: loraNegInput.value }));

  chkBgIsolation.addEventListener("change", () => {
    state = { ...state, loraBgIsolation: chkBgIsolation.checked };
    persistPrefs();
    commitState(state);
  });
  chkStrictSep.addEventListener("change", () => {
    state = { ...state, loraStrictSeparation: chkStrictSep.checked };
    persistPrefs();
    commitState(state);
  });
  chkMaskBounds.addEventListener("change", () => {
    state = { ...state, loraMaskBounds: chkMaskBounds.checked };
    persistPrefs();
    commitState(state);
  });

  loraControls.append(loraNameRow, loraStrengthGrid, loraFeatherRow, loraHooksOpts, loraMultipassOpts, loraNegWrap);
  loraBlock.append(loraHead, loraNoneNote, loraControls);

  // Z-order row
  const zOrderRow = make("div", "pp-ml-z-row");
  const zBtns = [
    ["back", "Back", "Send to back (Shift+[)"],
    ["backward", "↓ Down", "Send backward ([)"],
    ["forward", "↑ Up", "Bring forward (])"],
    ["front", "Front", "Bring to front (Shift+])"],
  ].map(([dir, label, title]) => {
    const b = make("button", "pp-ml-tool-btn", label);
    b.type = "button";
    b.title = title;
    b.addEventListener("click", () => {
      const box = getPrimarySelectedBox();
      if (box) commitState({ ...state, boxes: reorderBoxes(state.boxes, box.id, dir) });
    });
    zOrderRow.appendChild(b);
    return b;
  });

  // Paint, Pigment & Emphasis controls inside Active Region Inspector
  const paintRegionBlock = make("div", "pp-ml-paint-inspector");
  const paintRegionHead = make("div", "pp-ml-field-label");
  paintRegionHead.append(make("span", "", "Pigment, Shape & Emphasis"));
  const paintRegionPigment = make("small", "pp-ml-pigment-readout", "None");
  paintRegionHead.appendChild(paintRegionPigment);

  const emphasisSeg = make("div", "pp-ml-role-seg");
  emphasisSeg.setAttribute("role", "group");
  emphasisSeg.setAttribute("aria-label", "Region compositional emphasis");
  const emphasisBtns = {};
  for (const [lvl, label] of [["subtle", "Subtle"], ["normal", "Normal"], ["focal", "Focal"]]) {
    const b = make("button", "pp-ml-role-seg-btn", label);
    b.type = "button";
    b.addEventListener("click", () => {
      const box = getPrimarySelectedBox();
      if (!box) return;
      commitState({ ...state, boxes: state.boxes.map((it) => (it.id === box.id ? { ...it, emphasis: lvl } : it)) });
    });
    emphasisSeg.appendChild(b);
    emphasisBtns[lvl] = b;
  }

  const paintFlagsRow = make("div", "pp-ml-paint-flags");
  const chkColorPrompt = make("input");
  chkColorPrompt.type = "checkbox";
  const lblColorPrompt = make("label", "pp-ml-flag-check");
  lblColorPrompt.append(chkColorPrompt, make("span", "", "Color in prompt"));

  const chkShapeCue = make("input");
  chkShapeCue.type = "checkbox";
  const lblShapeCue = make("label", "pp-ml-flag-check");
  lblShapeCue.append(chkShapeCue, make("span", "", "Shape cue"));

  const chkRegionSplit = make("input");
  chkRegionSplit.type = "checkbox";
  const lblRegionSplit = make("label", "pp-ml-flag-check");
  lblRegionSplit.append(chkRegionSplit, make("span", "", "Split sweep"));

  chkColorPrompt.addEventListener("change", () => {
    const box = getPrimarySelectedBox();
    if (!box) return;
    commitState({ ...state, boxes: state.boxes.map((it) => (it.id === box.id ? { ...it, includeColor: chkColorPrompt.checked, color: it.color || state.activeColor } : it)) });
  });
  chkShapeCue.addEventListener("change", () => {
    const box = getPrimarySelectedBox();
    if (!box) return;
    commitState({ ...state, boxes: state.boxes.map((it) => (it.id === box.id ? { ...it, includeShapeCue: chkShapeCue.checked } : it)) });
  });
  chkRegionSplit.addEventListener("change", () => {
    const box = getPrimarySelectedBox();
    if (!box) return;
    commitState({ ...state, boxes: state.boxes.map((it) => (it.id === box.id ? { ...it, splitSweeps: chkRegionSplit.checked } : it)) });
  });

  paintFlagsRow.append(lblColorPrompt, lblShapeCue, lblRegionSplit);
  paintRegionBlock.append(paintRegionHead, emphasisSeg, paintFlagsRow);

  boxForm.append(roleSeg, paintRegionBlock, coordsBlock, textFieldWrap, descFieldWrap, loraBlock, zOrderRow);
  boxSection.append(boxSectionHead, boxEmptyNote, boxForm);

  // Section B: Z-Order Layer Stack & Overlap Intelligence
  const layersSection = make("section", "pp-ml-section");
  const layersHead = make("div", "pp-ml-section-head");
  layersHead.append(make("h4", "", "Layers (Z-Order = Prompt Order)"));
  const layersCount = make("span", "pp-ml-badge", "0");
  layersHead.appendChild(layersCount);
  const layersList = make("div", "pp-ml-layers-list");
  const diagStrip = make("div", "pp-ml-diag-strip");
  diagStrip.hidden = true;
  layersSection.append(layersHead, layersList, diagStrip);

  // Section C: Live MOSS-Image JSON Preview & Export
  const jsonSection = make("section", "pp-ml-section pp-ml-json-section");
  const jsonHead = make("div", "pp-ml-section-head");
  jsonHead.append(make("h4", "", "MOSS-Image JSON"));
  const schemaSelect = make("select", "pp-ml-schema-select");
  schemaSelect.setAttribute("aria-label", "MOSS JSON schema dialect");
  schemaSelect.innerHTML = `
    <option value="standard">MOSS Standard (role / description)</option>
    <option value="moss-sft">ComfyUI SFT Envelope (label / caption)</option>
  `;
  jsonHead.appendChild(schemaSelect);

  const jsonPre = make("pre", "pp-ml-json-pre");
  const jsonActions = make("div", "pp-ml-json-actions");
  const btnPullPrompt = make("button", "pp-ml-tool-btn", "Sync from Prompt");
  btnPullPrompt.type = "button";
  btnPullPrompt.title = "Import MOSS JSON currently inside the Prompt Palette editor";
  const btnCopyJsonPro = make("button", "pp-ml-tool-btn", "Copy JSON");
  btnCopyJsonPro.type = "button";
  jsonActions.append(btnPullPrompt, btnCopyJsonPro);
  jsonSection.append(jsonHead, jsonPre, jsonActions);

  proDrawer.append(boxSection, layersSection, jsonSection);
  workspace.append(canvasPane, proDrawer);

  // ---- 5. Global Scene Caption, Active LoRAs Bar & Action Bar (Always Visible)
  const bottomBar = make("div", "pp-ml-bottom-bar");

  // Unified Active LoRAs strip: shows preserved Global LoRAs from LoraPal + Box Spatial LoRAs + Isolation Mode
  const loraBar = make("div", "pp-ml-lora-bar");
  loraBar.setAttribute("role", "region");
  loraBar.setAttribute("aria-label", "Active Global and Spatial Box LoRAs");
  const loraBarLabel = make("span", "pp-ml-lora-bar-eyebrow");
  loraBarLabel.innerHTML = `${svgIcon("layers", 11)}<span>LoRAs</span>`;
  const loraBarChips = make("div", "pp-ml-lora-bar-chips");

  const isoSwitch = make("div", "pp-ml-iso-switch");
  isoSwitch.setAttribute("role", "group");
  isoSwitch.setAttribute("aria-label", "Spatial LoRA isolation strategy");
  const btnIsoHooks = make("button", "pp-ml-iso-btn", "Hooks 1-Pass");
  btnIsoHooks.type = "button";
  btnIsoHooks.dataset.iso = "hooks";
  btnIsoHooks.title = "Single-Pass Regional Hooks: ComfyUI Hook LoRAs + paired pos/neg masks (base MODEL stays clean)";
  const btnIsoMultipass = make("button", "pp-ml-iso-btn", "Multi-Pass");
  btnIsoMultipass.type = "button";
  btnIsoMultipass.dataset.iso = "multipass";
  btnIsoMultipass.title = "Multi-Pass Regional Inpainting (most reliable): Pass 1 renders base poses without character LoRAs; wire Regional LoRA Refiner for Pass 2+";
  isoSwitch.append(btnIsoHooks, btnIsoMultipass);

  const btnOpenLoraPal = make("button", "pp-ml-chip pp-ml-lora-bar-open");
  btnOpenLoraPal.type = "button";
  btnOpenLoraPal.innerHTML = `${svgIcon("layers", 11)}<span>LoraPal</span>`;
  btnOpenLoraPal.title = "Open LoraPal to view or adjust Global & Box LoRAs in one unified deck";
  loraBar.append(loraBarLabel, loraBarChips, isoSwitch, btnOpenLoraPal);

  const isoHintBar = make("div", "pp-ml-iso-hint");
  isoHintBar.hidden = true;

  const captionWrap = make("div", "pp-ml-caption-wrap");
  const captionLabel = make("span", "pp-ml-caption-eyebrow", "summary.caption");
  const captionInput = make("input", "pp-ml-caption-input");
  captionInput.type = "text";
  captionInput.placeholder = "Overall scene lighting, style, and atmosphere…";
  captionInput.setAttribute("aria-label", "Global summary caption");
  const btnHarmonize = make("button", "pp-ml-btn pp-ml-btn-soft");
  btnHarmonize.type = "button";
  btnHarmonize.innerHTML = `${svgIcon("sparkles", 12)}<span>Harmonize</span>`;
  btnHarmonize.title = "Integrate active region descriptions into summary.caption while preserving existing scene style";
  captionWrap.append(captionLabel, captionInput, btnHarmonize);

  const exportRow = make("div", "pp-ml-export-row");
  const statusEl = make("span", "pp-ml-status");
  statusEl.setAttribute("role", "status");
  statusEl.setAttribute("aria-live", "polite");
  const btnCopyJson = make("button", "pp-ml-btn", "Copy JSON");
  btnCopyJson.type = "button";
  const btnApplyPrompt = make("button", "pp-ml-btn pp-ml-btn-primary");
  btnApplyPrompt.type = "button";
  btnApplyPrompt.innerHTML = `${svgIcon("check", 12)}<span>Apply to Prompt</span><span class="pp-ml-dirty-dot" aria-hidden="true"></span>`;
  btnApplyPrompt.title = "Sync MOSS JSON to Prompt Palette (preserves all existing Global LoRAs in # --- LoRAs ---)";
  exportRow.append(statusEl, btnCopyJson, btnApplyPrompt);

  bottomBar.append(loraBar, isoHintBar, captionWrap, exportRow);

  // ---- 6. Import JSON Modal (inside sidecar) --------------------------------
  const importModal = make("div", "pp-ml-modal-backdrop");
  importModal.hidden = true;
  importModal.setAttribute("role", "dialog");
  importModal.setAttribute("aria-modal", "true");
  importModal.setAttribute("aria-label", "Import MOSS-Image JSON");

  const importCard = make("div", "pp-ml-modal-card");
  const importHead = make("div", "pp-ml-modal-head");
  importHead.append(make("strong", "", "Import MOSS-Image JSON"));
  const btnCloseImport = make("button", "pp-ml-head-btn");
  btnCloseImport.type = "button";
  btnCloseImport.innerHTML = svgIcon("close", 12);
  btnCloseImport.setAttribute("aria-label", "Close Import JSON dialog");
  importHead.appendChild(btnCloseImport);

  const importHint = make("p", "pp-ml-muted-note", "Paste MOSS-Image layout JSON (standard role/description or ComfyUI SFT label/caption). Coordinates in abs_centralized yxyx are reconstructed onto editable visual boxes.");
  const importTextarea = make("textarea", "pp-ml-import-textarea");
  importTextarea.rows = 10;
  importTextarea.spellcheck = false;
  importTextarea.placeholder = '{\n  "summary": { "caption": "..." },\n  "items": [\n    { "bbox": [-400, -400, -240, 400], "role": "text", "description": "Neon title", "text": "MIDNIGHT RAIN" }\n  ]\n}';

  const importValidation = make("div", "pp-ml-import-status");
  const importFoot = make("div", "pp-ml-modal-foot");
  const btnImportFromEditor = make("button", "pp-ml-btn", "Load from Editor");
  btnImportFromEditor.type = "button";
  const btnCancelImport = make("button", "pp-ml-btn", "Cancel");
  btnCancelImport.type = "button";
  const btnConfirmImport = make("button", "pp-ml-btn pp-ml-btn-primary", "Reconstruct on Canvas");
  btnConfirmImport.type = "button";
  importFoot.append(btnImportFromEditor, btnCancelImport, btnConfirmImport);

  importCard.append(importHead, importHint, importTextarea, importValidation, importFoot);
  importModal.appendChild(importCard);

  // ---- Multi-edge Window Resizers -------------------------------------------
  const resizers = ["w", "e", "s", "sw", "se"].map((edge) => {
    const handle = make("div", `pp-ml-win-resizer pp-ml-win-resizer-${edge}`);
    handle.dataset.edge = edge;
    return { el: handle, edge };
  });

  sidecar.append(header, magicBar, toolBar, paletteBar, workspace, bottomBar, importModal, ...resizers.map((r) => r.el));

  // ---- Helpers & State Mutators ---------------------------------------------
  let lastEditor = editor || null;
  let disposed = false;
  let stopAnchor = null;
  let winGesture = null;
  let statusTimer = 0;
  let lastSyncedJson = "";
  let watchedEditor = null;

  function setStatus(message, tone = "info") {
    clearTimeout(statusTimer);
    statusEl.textContent = message;
    statusEl.dataset.tone = tone;
    if (message) {
      statusTimer = setTimeout(() => {
        if (!disposed) {
          statusEl.textContent = "";
          delete statusEl.dataset.tone;
        }
      }, 4200);
    }
  }

  function getPrimarySelectedBox() {
    if (!state.selectedIds.length) return null;
    const id = state.selectedIds[state.selectedIds.length - 1];
    return state.boxes.find((b) => b.id === id) || null;
  }

  function commitState(nextState, { announce = "" } = {}) {
    state = history.commit({
      ...state,
      ...nextState,
    });
    saveBlueprintToNode();
    renderAll();
    if (announce) setStatus(announce, "success");
  }

  function setCanvasResolution(w, h, { silent = false } = {}) {
    const dims = sanitizeCanvasSize(w, h);
    if (dims.width === state.width && dims.height === state.height) return;
    commitState({ ...state, width: dims.width, height: dims.height });
    if (!silent) setStatus(`Canvas ${dims.width} × ${dims.height} — regions scaled proportionally with zero drift.`);
  }

  function setInspectorMode(mode) {
    const next = mode === "pro" ? "pro" : "simple";
    if (inspectorMode === next) return;
    inspectorMode = next;
    sidecar.dataset.mode = inspectorMode;
    const { vw } = getViewportBounds();
    if (inspectorMode === "pro" && panelSize.width < 820) {
      panelSize.width = Math.min(vw - SIDECAR_MARGIN * 2, DEFAULT_WIDTH_PRO);
      persistSize();
      placeSidecar();
    } else if (inspectorMode === "simple" && panelSize.width >= 860 && !savedSize) {
      panelSize.width = Math.min(vw - SIDECAR_MARGIN * 2, DEFAULT_WIDTH_SIMPLE);
      placeSidecar();
    }
    persistPrefs();
    renderAll({ skipHistory: true });
  }

  function dropQuickBox(role = "object") {
    const isText = role === "text";
    const offset = (state.boxes.length % 5) * 0.035;
    const created = createBox({
      x: isText ? 0.12 : clamp(0.24 + offset, 0.06, 0.56),
      y: isText ? clamp(0.06 + offset, 0.05, 0.72) : clamp(0.22 + offset, 0.06, 0.54),
      w: isText ? 0.76 : 0.36,
      h: isText ? 0.15 : 0.40,
      role,
      roleLocked: isText,
      shape: "rect",
    });
    commitState({
      ...state,
      boxes: [...state.boxes, created],
      selectedIds: [created.id],
      drawTool: "select",
    });
    canvas.focusInlineInput(created.id);
  }

  function duplicateBox(id) {
    const source = state.boxes.find((b) => b.id === id);
    if (!source) return;
    const rect = normalizeBoxRect({
      x: clamp(source.x + 0.04, 0, 1 - source.w),
      y: clamp(source.y + 0.04, 0, 1 - source.h),
      w: source.w,
      h: source.h,
    });
    const shifted = transformRegionGeometry(
      source,
      { x: source.x, y: source.y, w: source.w, h: source.h },
      rect,
    );
    const clone = createBox({
      ...shifted,
      id: createBoxId(),
      locked: false,
    });
    commitState({
      ...state,
      boxes: [...state.boxes, clone],
      selectedIds: [clone.id],
    }, { announce: "Duplicated region." });
  }

  function deleteSelectedBoxes() {
    if (!state.selectedIds.length) return;
    const removeSet = new Set(state.selectedIds);
    const removable = state.boxes.filter((b) => removeSet.has(b.id) && !b.locked);
    if (!removable.length) {
      setStatus("Selected region is locked — unlock it in Layers before deleting.", "warn");
      return;
    }
    const removableIds = new Set(removable.map((b) => b.id));
    const remaining = state.boxes.filter((b) => !removableIds.has(b.id));
    const keptSelection = state.selectedIds.filter((id) => !removableIds.has(id));
    commitState({
      ...state,
      boxes: remaining,
      selectedIds: keptSelection,
    }, { announce: `Removed ${removableIds.size} region${removableIds.size > 1 ? "s" : ""}.` });
  }

  function nudgeSelected(dxPx, dyPx) {
    if (!state.selectedIds.length) return;
    const selectedSet = new Set(state.selectedIds);
    const dx = dxPx / Math.max(1, state.width);
    const dy = dyPx / Math.max(1, state.height);
    let moved = false;
    const nextBoxes = state.boxes.map((b) => {
      if (!selectedSet.has(b.id) || b.locked) return b;
      moved = true;
      const nextRect = normalizeBoxRect({
        x: clamp(b.x + dx, 0, 1 - b.w),
        y: clamp(b.y + dy, 0, 1 - b.h),
        w: b.w,
        h: b.h,
      });
      return transformRegionGeometry(
        b,
        { x: b.x, y: b.y, w: b.w, h: b.h },
        nextRect,
      );
    });
    if (moved) commitState({ ...state, boxes: nextBoxes });
  }

  function setDrawTool(tool) {
    if (state.drawTool === "polygon" && tool !== "polygon") {
      canvas.cancelActivePolygon?.();
    }
    if (tool === "text") {
      dropQuickBox("text");
      return;
    }
    state = { ...state, drawTool: tool };
    renderAll();
    const tips = {
      select: "Select tool: drag regions, click to prompt, or drag handles to resize (V).",
      brush: "Brush tool: paint freely on canvas · hold Shift or toggle + Stroke to add onto selected region (B).",
      lasso: "Lasso tool: draw a freeform closed silhouette to prompt an organic area (L).",
      polygon: "Polygon tool: click vertices · click start point, double-click, or press Enter to close (P).",
      rect: "Box tool: drag or click to place a classic MOSS bounding box (R).",
    };
    if (tips[tool]) setStatus(tips[tool]);
  }

  function setActiveColor(hex) {
    const clean = normalizeHex(hex);
    if (!clean) return;
    state = { ...state, activeColor: clean };
    persistPrefs();
    const colorName = describePaintColor(clean);
    if (state.drawTool === "select" && state.selectedIds.length) {
      const selectedSet = new Set(state.selectedIds);
      let changed = false;
      const nextBoxes = state.boxes.map((b) => {
        if (!selectedSet.has(b.id) || b.locked) return b;
        changed = true;
        return { ...b, color: clean, includeColor: Boolean(b.includeColor || state.includeColorByDefault) };
      });
      if (changed) {
        commitState({ ...state, activeColor: clean, boxes: nextBoxes }, { announce: `Pigment applied: ${colorName}.` });
        return;
      }
    }
    renderAll();
    setStatus(`Active pigment: ${colorName}.`);
  }

  function revokeUnderlayObjectUrl() {
    if (state.underlayObjectUrl) {
      try { URL.revokeObjectURL(state.underlayObjectUrl); } catch { /* noop */ }
    }
  }

  function loadUnderlayFromFile(file) {
    if (!file) return;
    const isImg = /^image\//i.test(file.type || "") || /\.(png|jpe?g|webp|gif|bmp|svg)$/i.test(file.name || "");
    if (!isImg) {
      setStatus("Drop an image file (PNG, JPG, WebP) to use as a canvas trace underlay.", "warn");
      return;
    }
    revokeUnderlayObjectUrl();
    const objectUrl = URL.createObjectURL(file);
    state = { ...state, underlayUrl: objectUrl, underlayObjectUrl: objectUrl };
    renderAll();
    setStatus(`Loaded trace underlay (${file.name}) — paint or trace regions right over it.`, "success");
  }

  async function loadLatestGenUnderlay() {
    try {
      const res = await requestGenerationHistory("?limit=1&sort=newest");
      const item = res?.items?.[0];
      const url = item?.image ? generationImageUrl(item.image) : "";
      if (!url) {
        setStatus("No recent generated image found in history yet.", "warn");
        return;
      }
      revokeUnderlayObjectUrl();
      state = { ...state, underlayUrl: url, underlayObjectUrl: "" };
      renderAll();
      setStatus("Loaded latest generated image onto canvas — nudge or repaint regions to iterate!", "success");
    } catch {
      setStatus("Could not fetch latest generation image from history.", "warn");
    }
  }

  function clearUnderlay() {
    revokeUnderlayObjectUrl();
    state = { ...state, underlayUrl: "", underlayObjectUrl: "" };
    renderAll();
    setStatus("Removed canvas underlay image.");
  }

  function runMagicLayoutAssist(promptText) {
    const raw = String(promptText || "").trim();
    if (!raw) {
      setStatus("Type a spatial scene description first.", "warn");
      magicInput.focus();
      return;
    }
    const result = parseNaturalLanguageLayout(raw, { width: state.width, height: state.height });
    if (!result.boxes.length) {
      setStatus("Could not extract spatial elements — try separating items with commas.", "warn");
      return;
    }
    commitState({
      ...state,
      summaryCaption: result.summaryCaption,
      summaryMeta: result.summaryMeta,
      boxes: result.boxes,
      selectedIds: [result.boxes[0].id],
      drawTool: "select",
    }, { announce: `Generated ${result.boxes.length} spatial boxes — drag or click any box to refine.` });
  }

  function applyNumericCoordEdit() {
    const box = getPrimarySelectedBox();
    if (!box) return;
    const bbox = [
      Number(coordInputs.yMin.value),
      Number(coordInputs.xMin.value),
      Number(coordInputs.yMax.value),
      Number(coordInputs.xMax.value),
    ];
    if (bbox.some((n) => !Number.isFinite(n))) return;
    const updated = applyAbsCentralizedToBox(box, bbox, state.width, state.height);
    const nextBoxes = state.boxes.map((item) => (item.id === box.id ? updated : item));
    commitState({ ...state, boxes: nextBoxes });
  }

  function getActiveTarget() {
    return resolveLoraTarget(node, editor, lastEditor || editor, null);
  }

  function readCompiledPromptText() {
    const target = getActiveTarget();
    if (typeof target?.source === "string") return target.source;
    return editor?.value || lastEditor?.value || "";
  }

  function readActivePromptText() {
    const target = getActiveTarget();
    if (target?.surface && typeof target.surface.value === "string") {
      if (looksLikeMossLayoutJson(target.surface.value)) return target.surface.value;
    }
    if (typeof target?.source === "string" && target.source) return target.source;
    return lastEditor?.value || editor?.value || "";
  }

  function pullFromActiveEditor({ silent = false } = {}) {
    const text = readActivePromptText();
    if (!looksLikeMossLayoutJson(text)) {
      if (!silent) setStatus("Active prompt does not contain MOSS layout JSON yet.", "warn");
      return false;
    }
    const parsed = parseMossLayoutJson(text, { width: state.width, height: state.height });
    if (!parsed.ok) {
      if (!silent) setStatus(parsed.error, "warn");
      return false;
    }
    // Fast path: if the prompt JSON already matches our current painted blueprint verbatim,
    // keep exact vector strokes, Split Sweeps regions, and hidden layers untouched.
    if (state.boxes.length) {
      const currentJson = formatMossLayoutJson(state);
      const parsedFromCurrent = parseMossLayoutJson(currentJson, { width: state.width, height: state.height });
      const sameSummary = parsedFromCurrent.ok && parsedFromCurrent.summaryCaption === parsed.summaryCaption;
      const sameItems = parsedFromCurrent.ok
        && parsedFromCurrent.boxes.length === parsed.boxes.length
        && parsedFromCurrent.boxes.every((b, idx) => {
          const p = parsed.boxes[idx];
          return p
            && b.role === p.role
            && b.description === p.description
            && b.text === p.text
            && Math.abs(b.x - p.x) < 0.004
            && Math.abs(b.y - p.y) < 0.004
            && Math.abs(b.w - p.w) < 0.004
            && Math.abs(b.h - p.h) < 0.004;
        });
      const sameSpatialIso = parsedFromCurrent.ok
        && parsedFromCurrent.loraIsolationMode === parsed.loraIsolationMode
        && parsedFromCurrent.loraMaskBounds === parsed.loraMaskBounds
        && parsedFromCurrent.loraBgIsolation === parsed.loraBgIsolation
        && parsedFromCurrent.loraStrictSeparation === parsed.loraStrictSeparation;
      if (sameSummary && sameSpatialIso && sameItems) {
        lastSyncedJson = currentJson;
        if (!silent) setStatus("Canvas is already in sync with active prompt.", "success");
        return true;
      }
    }
    const reconciledBoxes = reconcileImportedBoxesWithPaintedState(parsed.boxes, state.boxes);
    state = {
      ...state,
      width: parsed.width,
      height: parsed.height,
      schemaMode: parsed.schemaMode,
      summaryCaption: parsed.summaryCaption,
      summaryMeta: parsed.summaryMeta.length ? parsed.summaryMeta : state.summaryMeta,
      summaryCanvas: parsed.summaryCanvas,
      loraIsolationMode: parsed.loraIsolationMode || state.loraIsolationMode,
      loraMaskBounds: parsed.loraMaskBounds ?? state.loraMaskBounds,
      loraBgIsolation: parsed.loraBgIsolation ?? state.loraBgIsolation,
      loraStrictSeparation: parsed.loraStrictSeparation ?? state.loraStrictSeparation,
      boxes: reconciledBoxes,
      selectedIds: reconciledBoxes.length ? [reconciledBoxes[0].id] : [],
      drawTool: "select",
    };
    history.clear(state);
    saveBlueprintToNode();
    lastSyncedJson = formatMossLayoutJson(state);
    renderAll();
    if (!silent) setStatus(`Loaded ${reconciledBoxes.length} regions from active prompt (${parsed.schemaMode}).`, "success");
    return true;
  }

  function applyJsonToPrompt() {
    const target = getActiveTarget();
    const surface = target?.surface || lastEditor || editor;
    if (!surface || target?.readOnly || surface.readOnly || surface.disabled || surface.getAttribute?.("aria-readonly") === "true") {
      setStatus("Prompt target is read-only — use Copy JSON instead.", "warn");
      return false;
    }
    const existingSurfaceText = typeof surface.value === "string" ? surface.value : "";
    const formatted = formatMossPromptPreservingLoras(existingSurfaceText, state);
    const nextText = formatted.text;
    const tools = surface.__ppPromptTools;
    if (typeof tools?.apply === "function") {
      tools.apply(nextText, nextText.length, nextText.length);
    } else {
      surface.value = nextText;
      try { surface.setSelectionRange?.(nextText.length, nextText.length); } catch { /* noop */ }
      surface.dispatchEvent(new Event("input", { bubbles: true }));
    }
    lastSyncedJson = formatted.jsonText;
    // Count all preserved global LoRAs from the compiled prompt (covers both plain editor and Fields Workspace)
    const totalGlobalLoras = summarizePromptGlobalLoras(readCompiledPromptText()).length;
    const parts = ["Synced MOSS JSON"];
    if (totalGlobalLoras > 0) {
      parts.push(`${totalGlobalLoras} Global LoRA${totalGlobalLoras === 1 ? "" : "s"} preserved`);
    }
    if (formatted.spatialBoxCount > 0) {
      parts.push(`${formatted.spatialBoxCount} Box LoRA${formatted.spatialBoxCount === 1 ? "" : "s"} registered in LoraPal`);
    }
    flashButton(btnApplyPrompt, "Applied!");
    setStatus(`${parts.join(" · ")}.`, "success");
    renderLoraBar();
    updateDirtyState();
    return true;
  }

  function updateDirtyState() {
    const currentJson = formatMossLayoutJson(state);
    const isDirty = state.boxes.length > 0 && currentJson !== lastSyncedJson;
    btnApplyPrompt.dataset.dirty = String(isDirty);
  }

  function renderLoraBar() {
    if (disposed) return;
    for (const el of loraBarChips.children) presentation.release?.(el);
    loraBarChips.replaceChildren();

    const isoMode = state.loraIsolationMode === "multipass" ? "multipass" : "hooks";
    btnIsoHooks.setAttribute("aria-pressed", String(isoMode === "hooks"));
    btnIsoMultipass.setAttribute("aria-pressed", String(isoMode === "multipass"));

    const globalLoras = summarizePromptGlobalLoras(readCompiledPromptText());
    const boxLoras = state.boxes
      .map((box, idx) => ({ box, idx, lora: normalizeBoxLora(box.lora) }))
      .filter((entry) => Boolean(entry.lora));

    const distinctBoxLoras = new Set(boxLoras.map((e) => e.lora.name));
    if (boxLoras.length > 0 && isoMode === "multipass") {
      isoHintBar.hidden = false;
      isoHintBar.dataset.mode = "multipass";
      isoHintBar.textContent = "Multi-Pass active: Pass 1 renders clean base poses without character LoRAs; wire Prompt metadata (JSON) + Pass 1 latent into Regional LoRA Refiner (0.45–0.65 denoise).";
    } else if (distinctBoxLoras.size >= 2) {
      isoHintBar.hidden = false;
      isoHintBar.dataset.mode = "hooks";
      isoHintBar.textContent = `${distinctBoxLoras.size} isolated LoRA regions (Hooks 1-Pass: base MODEL stays clean; paired pos/neg masks + Core Guard active). Switch to Multi-Pass for maximum face separation.`;
    } else {
      isoHintBar.hidden = true;
    }

    const theme = loadTheme();
    const frag = document.createDocumentFragment();

    if (!globalLoras.length && !boxLoras.length) {
      frag.appendChild(
        make(
          "span",
          "pp-ml-lora-bar-empty",
          "None active · Existing Global LoRAs stay preserved on Apply · Type @lora: in any box",
        ),
      );
      loraBarChips.appendChild(frag);
      return;
    }

    for (const gl of globalLoras) {
      const chip = make("span", "pp-ml-lora-bar-chip pp-ml-lora-bar-chip-global");
      const accent = colorForLora(gl.name, theme);
      const decl = presentation.getDeclaration?.(chip);
      if (decl) decl.setProperty("--pp-ml-lora-color", accent);
      const dot = make("span", "pp-ml-lora-dot");
      const scope = make("span", "pp-ml-lora-scope", "Global");
      const name = make("span", "pp-ml-lora-bar-name", loraStemName(gl.name));
      const wt = make("span", "pp-ml-lora-bar-wt", gl.model === gl.clip ? gl.model.toFixed(2) : `${gl.model.toFixed(2)}/${gl.clip.toFixed(2)}`);
      chip.title = `Global LoRA (preserved in # --- LoRAs --- on Apply): ${gl.name} · Model ${gl.model} / CLIP ${gl.clip}`;
      chip.append(dot, scope, name, wt);
      frag.appendChild(chip);
    }

    for (const { box, idx, lora } of boxLoras) {
      const alsoGlobal = globalLoras.some((gl) => sameLoraIdentity(gl.name, lora.name));
      const chip = make("button", `pp-ml-lora-bar-chip pp-ml-lora-bar-chip-box${alsoGlobal ? " is-dup" : ""}`);
      chip.type = "button";
      const accent = colorForLora(lora.name, theme);
      const decl = presentation.getDeclaration?.(chip);
      if (decl) decl.setProperty("--pp-ml-lora-color", accent);
      const dot = make("span", "pp-ml-lora-dot");
      const scope = make("span", "pp-ml-lora-scope", `Box #${idx + 1}`);
      const name = make("span", "pp-ml-lora-bar-name", loraStemName(lora.name));
      const wt = make("span", "pp-ml-lora-bar-wt", lora.strength_model.toFixed(2));
      chip.title = alsoGlobal
        ? `Box #${idx + 1} Spatial LoRA (also active globally — deduplicated at runtime): ${lora.name} · Click to select box`
        : `Box #${idx + 1} Spatial LoRA: ${lora.name} · Model ${lora.strength_model.toFixed(2)} / CLIP ${lora.strength_clip.toFixed(2)} · Click to select box`;
      chip.append(dot, scope, name, wt);
      chip.addEventListener("click", () => {
        state = { ...state, selectedIds: [box.id] };
        history.replacePresent(state);
        renderAll();
      });
      frag.appendChild(chip);
    }

    loraBarChips.appendChild(frag);
  }

  async function copyJsonToClipboard(btnEl) {
    const jsonText = formatMossLayoutJson(state);
    try {
      await navigator.clipboard.writeText(jsonText);
      flashButton(btnEl, "Copied!");
      setStatus("Copied MOSS-Image JSON to clipboard.", "success");
    } catch {
      setStatus("Clipboard blocked — copy directly from Pro JSON preview.", "warn");
    }
  }

  function flashButton(btn, label) {
    if (!btn) return;
    const prev = btn.innerHTML;
    btn.dataset.confirmed = "true";
    btn.textContent = label;
    setTimeout(() => {
      if (!disposed) {
        delete btn.dataset.confirmed;
        btn.innerHTML = prev;
      }
    }, 1200);
  }

  // ---- Import JSON Modal Controls -------------------------------------------
  function validateImportTextarea() {
    const raw = importTextarea.value.trim();
    if (!raw) {
      importValidation.textContent = "Paste MOSS-Image JSON above.";
      importValidation.dataset.state = "idle";
      btnConfirmImport.disabled = true;
      return null;
    }
    const res = parseMossLayoutJson(raw, { width: state.width, height: state.height });
    if (!res.ok) {
      importValidation.textContent = res.error;
      importValidation.dataset.state = "error";
      btnConfirmImport.disabled = true;
      return null;
    }
    importValidation.textContent = `Valid MOSS JSON · ${res.boxes.length} box${res.boxes.length === 1 ? "" : "es"} · ${res.width}×${res.height} (${res.schemaMode})`;
    importValidation.dataset.state = "valid";
    btnConfirmImport.disabled = false;
    return res;
  }

  function openImportModal() {
    importModal.hidden = false;
    if (!importTextarea.value.trim()) {
      const editorText = readActivePromptText();
      if (looksLikeMossLayoutJson(editorText)) importTextarea.value = editorText;
    }
    validateImportTextarea();
    requestAnimationFrame(() => importTextarea.focus());
  }

  function closeImportModal() {
    importModal.hidden = true;
  }

  // ---- Master Render Synchronization ----------------------------------------
  function renderAll() {
    if (disposed) return;
    const validation = validateLayout(state.boxes, state.width, state.height);

    // Mode switch
    sidecar.dataset.mode = inspectorMode;
    btnModeSimple.setAttribute("aria-pressed", String(inspectorMode === "simple"));
    btnModePro.setAttribute("aria-pressed", String(inspectorMode === "pro"));
    proDrawer.hidden = inspectorMode !== "pro";

    // Aspect presets & dimensions
    for (const { btn, preset } of presetBtns.values()) {
      const match = state.width === preset.width && state.height === preset.height;
      btn.setAttribute("aria-pressed", String(match));
    }
    if (document.activeElement !== inputW) inputW.value = String(state.width);
    if (document.activeElement !== inputH) inputH.value = String(state.height);

    // Paint tools & brush options
    for (const [id, btn] of toolBtns.entries()) {
      btn.setAttribute("aria-pressed", String(state.drawTool === id));
    }
    brushOptsGroup.hidden = state.drawTool !== "brush";
    if (document.activeElement !== brushSizeInput) brushSizeInput.value = String(state.brushSize);
    btnPaintInto.setAttribute("aria-pressed", String(Boolean(state.paintIntoSelected)));

    // Artist pigment swatches & backdrop wash
    const activeHexLower = String(state.activeColor || "").toLowerCase();
    for (const [hex, sw] of swatchBtns.entries()) {
      sw.setAttribute("aria-pressed", String(hex.toLowerCase() === activeHexLower));
    }
    if (document.activeElement !== customColorInput && state.activeColor) {
      customColorInput.value = state.activeColor;
    }
    pigmentNameBadge.textContent = describePaintColor(state.activeColor);
    const pigDecl = presentation.getDeclaration?.(pigmentNameBadge);
    if (pigDecl && state.activeColor) pigDecl.setProperty("--pp-ml-swatch", state.activeColor);
    btnColorPrompt.setAttribute("aria-pressed", String(Boolean(state.includeColorByDefault)));

    const hasBackdrop = Boolean(state.includeBackdropColor && state.backdropColor);
    btnBackdropWash.setAttribute("aria-pressed", String(hasBackdrop));
    btnBackdropWash.title = hasBackdrop
      ? `Backdrop wash active (${describePaintColor(state.backdropColor)}) — click with same pigment to clear, or pick another pigment to change`
      : "Apply active pigment as canvas backdrop wash (adds palette tone to summary.caption)";
    const bdDecl = presentation.getDeclaration?.(btnBackdropWash);
    if (bdDecl) {
      if (hasBackdrop) bdDecl.setProperty("--pp-ml-swatch", state.backdropColor);
      else bdDecl.removeProperty("--pp-ml-swatch");
    }

    // "What the Model Sees" X-Ray, Split Sweeps, Guides & Snap
    btnModelSees.setAttribute("aria-pressed", String(Boolean(state.showModelSees)));
    if (xrayCountEl) {
      xrayCountEl.textContent = String(computeModelSeesBoxes(state).length);
    }
    btnSplitSweeps.setAttribute("aria-pressed", String(Boolean(state.splitSweeps)));
    btnGuides.setAttribute("aria-pressed", String(state.showGuides));
    btnSnap.setAttribute("aria-pressed", String(state.snapEnabled));

    // Underlay controls
    const hasUnderlay = Boolean(state.underlayUrl);
    underlayOpacityRange.hidden = !hasUnderlay;
    btnClearUnderlay.hidden = !hasUnderlay;
    if (document.activeElement !== underlayOpacityRange) {
      underlayOpacityRange.value = String(state.underlayOpacity);
    }

    btnUndo.disabled = !history.canUndo();
    btnRedo.disabled = !history.canRedo();
    btnClearAll.disabled = state.boxes.length === 0;

    // Follow pin state
    btnFollow.setAttribute("aria-pressed", String(!floatingPosition));
    btnFollow.title = floatingPosition ? "Free-floating (click to follow node)" : "Following node (drag header to detach)";

    // Canvas render
    canvas.render(state, validation);

    // Global caption
    if (document.activeElement !== captionInput) {
      captionInput.value = state.summaryCaption || "";
    }

    // Active Global + Spatial LoRAs strip & unsynced state
    renderLoraBar();
    updateDirtyState();

    // Pro Inspector (only update DOM deeply when visible)
    if (inspectorMode === "pro") {
      renderProInspector(validation);
    }
  }

  function renderProInspector(validation) {
    const activeBox = getPrimarySelectedBox();
    const activeIdx = activeBox ? state.boxes.findIndex((b) => b.id === activeBox.id) : -1;

    if (!activeBox) {
      boxSectionBadge.textContent = "None";
      boxEmptyNote.hidden = false;
      boxForm.hidden = true;
    } else {
      const shapeTag = SHAPE_GLYPHS[activeBox.shape || "rect"] || "▭";
      boxSectionBadge.textContent = `${shapeTag} #${activeIdx + 1} · ${activeBox.role}`;
      boxEmptyNote.hidden = true;
      boxForm.hidden = false;

      for (const [role, btn] of Object.entries(roleSegBtns)) {
        btn.setAttribute("aria-pressed", String(activeBox.role === role));
      }

      // Paint, pigment & emphasis controls
      const isPainted = (activeBox.shape || "rect") !== "rect";
      paintRegionPigment.textContent = activeBox.color ? describePaintColor(activeBox.color) : "Role default";
      const prDecl = presentation.getDeclaration?.(paintRegionPigment);
      if (prDecl) {
        if (activeBox.color) prDecl.setProperty("--pp-ml-swatch", activeBox.color);
        else prDecl.removeProperty("--pp-ml-swatch");
      }
      const activeEmph = activeBox.emphasis || "normal";
      for (const [lvl, btn] of Object.entries(emphasisBtns)) {
        btn.setAttribute("aria-pressed", String(activeEmph === lvl));
      }
      chkColorPrompt.checked = Boolean(activeBox.includeColor);
      chkShapeCue.checked = Boolean(activeBox.includeShapeCue);
      chkRegionSplit.checked = activeBox.splitSweeps === true;
      lblShapeCue.hidden = !isPainted;
      lblRegionSplit.hidden = !isPainted;

      const [yMin, xMin, yMax, xMax] = normalizedToAbsCentralized(activeBox, state.width, state.height);
      boxPxSize.textContent = `${xMax - xMin} × ${yMax - yMin} px`;
      if (document.activeElement !== coordInputs.yMin) coordInputs.yMin.value = String(yMin);
      if (document.activeElement !== coordInputs.xMin) coordInputs.xMin.value = String(xMin);
      if (document.activeElement !== coordInputs.yMax) coordInputs.yMax.value = String(yMax);
      if (document.activeElement !== coordInputs.xMax) coordInputs.xMax.value = String(xMax);

      textFieldWrap.hidden = activeBox.role !== "text";
      if (activeBox.role === "text" && document.activeElement !== textLiteralInput) {
        textLiteralInput.value = activeBox.text || "";
      }
      if (document.activeElement !== descTextarea) {
        descTextarea.value = activeBox.description || "";
      }

      if (activeBox.lora?.name) {
        loraNoneNote.hidden = true;
        loraControls.hidden = false;
        loraNameText.textContent = loraStemName(activeBox.lora.name);
        loraNameText.title = activeBox.lora.name;
        if (document.activeElement !== loraModelInput) loraModelInput.value = String(activeBox.lora.strength_model);
        if (document.activeElement !== loraClipInput) loraClipInput.value = String(activeBox.lora.strength_clip);
        const fVal = Number(activeBox.lora.feather ?? LORA_FEATHER_PRESETS.natural);
        btnFeatherStrict.setAttribute("aria-pressed", String(fVal <= 0.08));
        btnFeatherNatural.setAttribute("aria-pressed", String(fVal > 0.08 && fVal < 0.21));
        btnFeatherSoft.setAttribute("aria-pressed", String(fVal >= 0.21));

        const isMultipass = state.loraIsolationMode === "multipass";
        loraHooksOpts.hidden = isMultipass;
        loraMultipassOpts.hidden = !isMultipass;

        const spVal = Number(activeBox.lora.start_percent ?? 0);
        const epVal = Number(activeBox.lora.end_percent ?? 1);
        if (document.activeElement !== loraStartInput) loraStartInput.value = String(spVal);
        if (document.activeElement !== loraEndInput) loraEndInput.value = String(epVal);
        btnPoseFirst.setAttribute("aria-pressed", String(spVal >= 0.14));

        chkBgIsolation.checked = state.loraBgIsolation !== false;
        chkStrictSep.checked = state.loraStrictSeparation !== false;
        chkMaskBounds.checked = Boolean(state.loraMaskBounds);

        const curDenoise = activeBox.lora.denoise;
        if (document.activeElement !== loraDenoiseInput) {
          loraDenoiseInput.value = curDenoise !== undefined && curDenoise !== null ? String(curDenoise) : "";
        }
        for (const chip of mpDenoiseChips) {
          const target = Number(chip.dataset.denoise);
          chip.setAttribute("aria-pressed", String(curDenoise !== undefined && Math.abs(Number(curDenoise) - target) < 0.01));
        }
        mpAutoDenoiseBtn.setAttribute("aria-pressed", String(curDenoise === undefined || curDenoise === null));

        if (document.activeElement !== loraNegInput) {
          loraNegInput.value = activeBox.lora.negative || "";
        }
      } else {
        loraNoneNote.hidden = false;
        loraControls.hidden = true;
      }

      zBtns[0].disabled = activeIdx <= 0;
      zBtns[1].disabled = activeIdx <= 0;
      zBtns[2].disabled = activeIdx >= state.boxes.length - 1;
      zBtns[3].disabled = activeIdx >= state.boxes.length - 1;
    }

    // Layer Stack (Z-Order = Prompt Order, with Hide, Lock, Pigment & Emphasis)
    const visibleCount = state.boxes.filter((b) => !b.hidden).length;
    layersCount.textContent = visibleCount === state.boxes.length
      ? String(state.boxes.length)
      : `${visibleCount}/${state.boxes.length}`;
    for (const el of layersList.children) presentation.release?.(el);
    const layerFrag = document.createDocumentFragment();
    if (!state.boxes.length) {
      layerFrag.appendChild(make("div", "pp-ml-muted-note", "No regions yet — paint with Brush/Lasso/Poly or draw a Box."));
    } else {
      state.boxes.forEach((box, idx) => {
        const row = make("div", "pp-ml-layer-row");
        row.dataset.role = box.role;
        row.dataset.shape = box.shape || "rect";
        row.dataset.selected = String(state.selectedIds.includes(box.id));
        row.dataset.hidden = String(Boolean(box.hidden));
        row.dataset.locked = String(Boolean(box.locked));
        if (box.color) {
          const rDecl = presentation.getDeclaration?.(row);
          if (rDecl) rDecl.setProperty("--pp-ml-layer-color", box.color);
        }

        const selectBtn = make("button", "pp-ml-layer-main");
        selectBtn.type = "button";
        const idxEl = make("span", "pp-ml-layer-idx", `#${idx + 1}`);
        const shapeEl = make("span", "pp-ml-layer-shape", SHAPE_GLYPHS[box.shape || "rect"] || "▭");
        const dotEl = make("span", "pp-ml-role-dot");
        const fallbackTitle = box.color ? `(${describePaintColor(box.color)})` : "(untitled)";
        const titleEl = make(
          "span",
          "pp-ml-layer-title",
          box.role === "text"
            ? (box.text ? `"${box.text.replace(/\n/g, " ")}"` : "(empty text)")
            : (box.description || fallbackTitle),
        );
        selectBtn.append(idxEl, shapeEl, dotEl, titleEl);
        if (box.lora?.name) {
          const loraTag = make("span", "pp-ml-layer-lora-badge", `${loraStemName(box.lora.name)} · ${Number(box.lora.strength_model).toFixed(2)}`);
          loraTag.title = `Spatial LoRA: ${box.lora.name}`;
          selectBtn.appendChild(loraTag);
        }
        selectBtn.addEventListener("click", (e) => {
          const next = e.shiftKey
            ? (state.selectedIds.includes(box.id) ? state.selectedIds.filter((x) => x !== box.id) : [...state.selectedIds, box.id])
            : [box.id];
          state = { ...state, selectedIds: next };
          history.replacePresent(state);
          renderAll();
        });

        const curEmph = box.emphasis || "normal";
        const emphBtn = make("button", "pp-ml-layer-emph", EMPHASIS_LABELS[curEmph] || "Norm");
        emphBtn.type = "button";
        emphBtn.dataset.emphasis = curEmph;
        emphBtn.title = "Cycle region emphasis: Subtle → Normal → Focal";
        emphBtn.addEventListener("click", () => {
          const order = EMPHASIS_LEVELS;
          const nextEmph = order[(order.indexOf(curEmph) + 1) % order.length];
          commitState({
            ...state,
            boxes: state.boxes.map((b) => (b.id === box.id ? { ...b, emphasis: nextEmph } : b)),
          });
        });

        const lockBtn = make("button", "pp-ml-layer-act pp-ml-layer-toggle", box.locked ? "🔒" : "🔓");
        lockBtn.type = "button";
        lockBtn.setAttribute("aria-pressed", String(Boolean(box.locked)));
        lockBtn.title = box.locked ? "Unlock region (allow drag/resize/delete)" : "Lock region position";
        lockBtn.addEventListener("click", () => {
          commitState({
            ...state,
            boxes: state.boxes.map((b) => (b.id === box.id ? { ...b, locked: !b.locked } : b)),
          });
        });

        const visBtn = make("button", "pp-ml-layer-act pp-ml-layer-toggle", box.hidden ? "◌" : "👁");
        visBtn.type = "button";
        visBtn.setAttribute("aria-pressed", String(Boolean(box.hidden)));
        visBtn.title = box.hidden ? "Show region (include in MOSS prompt)" : "Hide region (exclude from MOSS prompt without deleting)";
        visBtn.addEventListener("click", () => {
          commitState({
            ...state,
            boxes: state.boxes.map((b) => (b.id === box.id ? { ...b, hidden: !b.hidden } : b)),
          });
        });

        const upBtn = make("button", "pp-ml-layer-act", "↑");
        upBtn.type = "button";
        upBtn.title = "Bring forward in prompt/z-order";
        upBtn.disabled = idx >= state.boxes.length - 1;
        upBtn.addEventListener("click", () => commitState({ ...state, boxes: reorderBoxes(state.boxes, box.id, "forward") }));

        const downBtn = make("button", "pp-ml-layer-act", "↓");
        downBtn.type = "button";
        downBtn.title = "Send backward in prompt/z-order";
        downBtn.disabled = idx <= 0;
        downBtn.addEventListener("click", () => commitState({ ...state, boxes: reorderBoxes(state.boxes, box.id, "backward") }));

        row.append(selectBtn, emphBtn, lockBtn, visBtn, downBtn, upBtn);
        layerFrag.appendChild(row);
      });
    }
    layersList.replaceChildren(layerFrag);

    // Overlap & Validation Diagnostics
    const diagNotes = [];
    const hasLoraOverlap = validation.warnings.some((w) => w.code === "lora-overlap");
    for (const w of validation.warnings) {
      diagNotes.push(w.message);
    }
    for (const ov of validation.overlaps) {
      diagNotes.push(`Overlap: #${ov.frontIndex} sits in front of #${ov.backIndex} (${ov.coverage}% coverage).`);
    }
    diagStrip.hidden = diagNotes.length === 0;
    diagStrip.dataset.tone = hasLoraOverlap ? "warn" : "info";
    diagStrip.textContent = diagNotes.slice(0, 3).join(" ");

    // Live JSON Preview
    schemaSelect.value = state.schemaMode;
    jsonPre.textContent = formatMossLayoutJson(state);
  }

  // ---- Wire Controls --------------------------------------------------------
  btnModeSimple.addEventListener("click", () => setInspectorMode("simple"));
  btnModePro.addEventListener("click", () => setInspectorMode("pro"));
  btnClose.addEventListener("click", () => close({ restoreFocus: true }));
  btnFollow.addEventListener("click", () => {
    floatingPosition = floatingPosition ? null : {
      left: sidecar.getBoundingClientRect().left,
      top: sidecar.getBoundingClientRect().top,
    };
    persistPosition();
    placeSidecar();
    renderAll();
  });

  btnMagicRun.addEventListener("click", () => runMagicLayoutAssist(magicInput.value));
  magicInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      runMagicLayoutAssist(magicInput.value);
    }
  });

  inputW.addEventListener("change", () => setCanvasResolution(inputW.value, state.height));
  inputH.addEventListener("change", () => setCanvasResolution(state.width, inputH.value));
  btnSyncRes.addEventListener("click", () => {
    const dims = detectWorkflowCanvasResolution(node);
    if (!dims) {
      setStatus("No ResPal or Latent resolution node found in graph.", "warn");
      return;
    }
    setCanvasResolution(dims.width, dims.height, { silent: true });
    setStatus(`Matched ${dims.width} × ${dims.height} from ${dims.source}.`, "success");
  });

  // Painter's Palette Bar controls
  for (const [id, btn] of toolBtns.entries()) {
    btn.addEventListener("click", () => {
      if (id === "text") {
        setDrawTool("text");
        return;
      }
      const next = (state.drawTool === id && id !== "select") ? "select" : id;
      setDrawTool(next);
    });
  }
  brushSizeInput.addEventListener("input", () => {
    state = { ...state, brushSize: clamp(Number(brushSizeInput.value) || 0.048, 0.016, 0.16) };
    persistPrefs();
  });
  btnPaintInto.addEventListener("click", () => {
    state = { ...state, paintIntoSelected: !state.paintIntoSelected };
    renderAll();
    if (state.paintIntoSelected) setStatus("+ Stroke active: new brush strokes merge into the selected brush region.");
  });
  for (const [hex, sw] of swatchBtns.entries()) {
    sw.addEventListener("click", () => setActiveColor(hex));
  }
  customColorInput.addEventListener("input", () => setActiveColor(customColorInput.value));
  btnColorPrompt.addEventListener("click", () => {
    const next = !state.includeColorByDefault;
    state = { ...state, includeColorByDefault: next };
    persistPrefs();
    renderAll();
    setStatus(next ? "New painted regions will weave pigment color names into MOSS prompts." : "Pigments now act as visual organization colors only.");
  });
  btnBackdropWash.addEventListener("click", () => {
    const activeClean = normalizeHex(state.activeColor);
    const sameAsCurrent = state.includeBackdropColor && state.backdropColor && state.backdropColor.toLowerCase() === activeClean.toLowerCase();
    if (sameAsCurrent) {
      commitState({ ...state, backdropColor: "", includeBackdropColor: false }, { announce: "Cleared canvas backdrop wash." });
    } else if (activeClean) {
      commitState(
        { ...state, backdropColor: activeClean, includeBackdropColor: true },
        { announce: `Backdrop wash set to ${describePaintColor(activeClean)} (woven into summary.caption).` },
      );
    }
  });

  // X-Ray, Split Sweeps, Guides, Snap & Underlay controls
  btnModelSees.addEventListener("click", () => {
    const next = !state.showModelSees;
    state = { ...state, showModelSees: next };
    renderAll();
    if (next) {
      const count = computeModelSeesBoxes(state).length;
      setStatus(`Model Sees X-Ray ON · ${count} MOSS box${count === 1 ? "" : "es"} sent to model.`);
    }
  });
  btnSplitSweeps.addEventListener("click", () => {
    const next = !state.splitSweeps;
    persistPrefs();
    commitState(
      { ...state, splitSweeps: next },
      { announce: next ? "Split Sweeps ON — curved/diagonal strokes decompose into tighter MOSS sub-boxes." : "Split Sweeps OFF — one bounding box per painted region." },
    );
    persistPrefs();
  });
  btnGuides.addEventListener("click", () => {
    state = { ...state, showGuides: !state.showGuides };
    persistPrefs();
    renderAll();
  });
  btnSnap.addEventListener("click", () => {
    state = { ...state, snapEnabled: !state.snapEnabled };
    persistPrefs();
    renderAll();
  });

  btnLatestGen.addEventListener("click", () => { loadLatestGenUnderlay(); });
  btnTraceImg.addEventListener("click", () => traceFileInput.click());
  traceFileInput.addEventListener("change", () => {
    const file = traceFileInput.files?.[0];
    if (file) loadUnderlayFromFile(file);
    traceFileInput.value = "";
  });
  underlayOpacityRange.addEventListener("input", () => {
    state = { ...state, underlayOpacity: clamp(Number(underlayOpacityRange.value) || 0.45, 0.1, 0.9) };
    renderAll();
  });
  btnClearUnderlay.addEventListener("click", clearUnderlay);

  btnUndo.addEventListener("click", () => {
    const prev = history.undo();
    if (prev) {
      state = { ...state, ...prev };
      saveBlueprintToNode();
      renderAll();
    }
  });
  btnRedo.addEventListener("click", () => {
    const next = history.redo();
    if (next) {
      state = { ...state, ...next };
      saveBlueprintToNode();
      renderAll();
    }
  });
  btnImport.addEventListener("click", openImportModal);
  btnClearAll.addEventListener("click", () => {
    if (!state.boxes.length) return;
    commitState({ ...state, boxes: [], selectedIds: [] }, { announce: "Cleared all regions (Ctrl/Cmd+Z to undo)." });
  });

  // Pro form text inputs (live preview on input, commit on blur)
  let proDescBefore = null;
  descTextarea.addEventListener("focus", () => { proDescBefore = getPrimarySelectedBox()?.description ?? null; });
  descTextarea.addEventListener("input", () => {
    const box = getPrimarySelectedBox();
    if (!box) return;
    const val = descTextarea.value;
    state = {
      ...state,
      boxes: state.boxes.map((b) => (b.id === box.id
        ? { ...b, description: val, rawInput: b.role === "text" ? b.rawInput : (b.role === "character" ? `@${val}` : val) }
        : b)),
    };
    renderAll();
  });
  descTextarea.addEventListener("blur", () => {
    const box = getPrimarySelectedBox();
    if (box && proDescBefore !== null && box.description !== proDescBefore) {
      history.commit(state);
      renderAll();
    }
    proDescBefore = null;
  });

  let proTextBefore = null;
  textLiteralInput.addEventListener("focus", () => { proTextBefore = getPrimarySelectedBox()?.text ?? null; });
  textLiteralInput.addEventListener("input", () => {
    const box = getPrimarySelectedBox();
    if (!box) return;
    const val = textLiteralInput.value;
    state = {
      ...state,
      boxes: state.boxes.map((b) => (b.id === box.id
        ? { ...b, text: val, rawInput: val ? `"${val}"` : "" }
        : b)),
    };
    renderAll();
  });
  textLiteralInput.addEventListener("blur", () => {
    const box = getPrimarySelectedBox();
    if (box && proTextBefore !== null && box.text !== proTextBefore) {
      history.commit(state);
      renderAll();
    }
    proTextBefore = null;
  });

  schemaSelect.addEventListener("change", () => {
    const mode = schemaSelect.value === "moss-sft" ? "moss-sft" : "standard";
    state = { ...state, schemaMode: mode };
    history.replacePresent(state);
    persistPrefs();
    renderAll();
  });

  // Global caption input & Harmonize
  let captionBefore = null;
  captionInput.addEventListener("focus", () => { captionBefore = state.summaryCaption; });
  captionInput.addEventListener("input", () => {
    state = { ...state, summaryCaption: captionInput.value };
    if (inspectorMode === "pro") jsonPre.textContent = formatMossLayoutJson(state);
  });
  captionInput.addEventListener("blur", () => {
    if (captionBefore !== null && state.summaryCaption !== captionBefore) {
      history.commit(state);
      renderAll();
    }
    captionBefore = null;
  });

  btnHarmonize.addEventListener("click", () => {
    const harmonized = harmonizeSceneCaption(state);
    if (harmonized === String(state.summaryCaption || "").trim()) {
      setStatus("summary.caption is already aligned with active regions.");
      return;
    }
    commitState({ ...state, summaryCaption: harmonized }, { announce: "Harmonized summary.caption from active regions." });
  });

  btnPullPrompt.addEventListener("click", () => pullFromActiveEditor());
  btnCopyJson.addEventListener("click", () => copyJsonToClipboard(btnCopyJson));
  btnCopyJsonPro.addEventListener("click", () => copyJsonToClipboard(btnCopyJsonPro));
  btnApplyPrompt.addEventListener("click", () => applyJsonToPrompt());
  btnIsoHooks.addEventListener("click", () => {
    if (state.loraIsolationMode === "hooks") return;
    state = { ...state, loraIsolationMode: "hooks" };
    persistPrefs();
    commitState(state, { announce: "Hooks 1-Pass: uses ComfyUI Hook LoRAs + paired masks (base MODEL stays clean)." });
  });
  btnIsoMultipass.addEventListener("click", () => {
    if (state.loraIsolationMode === "multipass") return;
    state = { ...state, loraIsolationMode: "multipass" };
    persistPrefs();
    commitState(state, { announce: "Multi-Pass active: Pass 1 skips box LoRAs; wire Regional LoRA Refiner for Pass 2+." });
  });

  btnOpenLoraPal.addEventListener("click", () => {
    const target = getActiveTarget();
    const targetEd = target?.editor || editor || lastEditor;
    close();
    if (targetEd) openLoraSidecar(targetEd);
  });

  // Import modal handlers
  importTextarea.addEventListener("input", validateImportTextarea);
  btnCloseImport.addEventListener("click", closeImportModal);
  btnCancelImport.addEventListener("click", closeImportModal);
  importModal.addEventListener("click", (e) => {
    if (e.target === importModal) closeImportModal();
  });
  btnImportFromEditor.addEventListener("click", () => {
    importTextarea.value = readActivePromptText();
    validateImportTextarea();
  });
  btnConfirmImport.addEventListener("click", () => {
    const parsed = validateImportTextarea();
    if (!parsed) return;
    const reconciledBoxes = reconcileImportedBoxesWithPaintedState(parsed.boxes, state.boxes);
    commitState({
      ...state,
      width: parsed.width,
      height: parsed.height,
      schemaMode: parsed.schemaMode,
      summaryCaption: parsed.summaryCaption,
      summaryMeta: parsed.summaryMeta.length ? parsed.summaryMeta : state.summaryMeta,
      summaryCanvas: parsed.summaryCanvas,
      boxes: reconciledBoxes,
      selectedIds: reconciledBoxes.length ? [reconciledBoxes[0].id] : [],
      drawTool: "select",
    }, { announce: `Reconstructed ${reconciledBoxes.length} visual region${reconciledBoxes.length === 1 ? "" : "s"} on canvas.` });
    closeImportModal();
  });

  // ---- Keyboard-First Shortcuts (Scoped strictly to `sidecar`) --------------
  sidecar.addEventListener("keydown", (e) => {
    if (sidecar.hidden) return;
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key;
    const lower = key.toLowerCase();

    // Enter finishes an in-progress Polygon
    if (key === "Enter" && !isEditableInput(e.target) && importModal.hidden && canvas.hasActivePolygon?.()) {
      e.preventDefault();
      e.stopPropagation();
      canvas.finishActivePolygon?.();
      return;
    }

    // Esc closes topmost surface: Import Modal -> Active Polygon -> clear drawTool -> close Studio
    if (key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (!importModal.hidden) {
        closeImportModal();
        return;
      }
      if (canvas.hasActivePolygon?.()) {
        canvas.cancelActivePolygon?.();
        renderAll();
        return;
      }
      if (state.drawTool !== "select") {
        state = { ...state, drawTool: "select" };
        renderAll();
        return;
      }
      close({ restoreFocus: true });
      return;
    }

    // Undo / Redo works anywhere inside studio (except native text inputs unless canvas is focused)
    if (mod && lower === "z" && !isEditableInput(e.target)) {
      e.preventDefault();
      e.stopPropagation();
      const targetState = e.shiftKey ? history.redo() : history.undo();
      if (targetState) {
        state = { ...state, ...targetState };
        saveBlueprintToNode();
        renderAll();
      }
      return;
    }
    if (mod && lower === "y" && !isEditableInput(e.target)) {
      e.preventDefault();
      e.stopPropagation();
      const next = history.redo();
      if (next) {
        state = { ...state, ...next };
        saveBlueprintToNode();
        renderAll();
      }
      return;
    }

    // Ignore single-key canvas shortcuts while typing inside text fields
    if (isEditableInput(e.target)) return;
    if (!importModal.hidden) return;

    if (!mod && lower === "v") {
      e.preventDefault();
      setDrawTool("select");
      return;
    }
    if (!mod && lower === "b") {
      e.preventDefault();
      setDrawTool(state.drawTool === "brush" ? "select" : "brush");
      return;
    }
    if (!mod && lower === "l") {
      e.preventDefault();
      setDrawTool(state.drawTool === "lasso" ? "select" : "lasso");
      return;
    }
    if (!mod && lower === "p") {
      e.preventDefault();
      setDrawTool(state.drawTool === "polygon" ? "select" : "polygon");
      return;
    }
    if (!mod && lower === "r") {
      e.preventDefault();
      setDrawTool(state.drawTool === "rect" ? "select" : "rect");
      return;
    }
    if (!mod && lower === "t") {
      e.preventDefault();
      dropQuickBox("text");
      return;
    }
    if (!mod && lower === "m") {
      e.preventDefault();
      const next = !state.showModelSees;
      state = { ...state, showModelSees: next };
      renderAll();
      if (next) {
        const count = computeModelSeesBoxes(state).length;
        setStatus(`Model Sees X-Ray ON · ${count} MOSS box${count === 1 ? "" : "es"} sent to model.`);
      }
      return;
    }
    if (mod && lower === "d") {
      e.preventDefault();
      const active = getPrimarySelectedBox();
      if (active) duplicateBox(active.id);
      return;
    }
    if (key === "Delete" || key === "Backspace") {
      if (state.selectedIds.length) {
        e.preventDefault();
        deleteSelectedBoxes();
      }
      return;
    }
    if (key === "ArrowLeft" || key === "ArrowRight" || key === "ArrowUp" || key === "ArrowDown") {
      if (!state.selectedIds.length) return;
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      if (key === "ArrowLeft") nudgeSelected(-step, 0);
      else if (key === "ArrowRight") nudgeSelected(step, 0);
      else if (key === "ArrowUp") nudgeSelected(0, -step);
      else if (key === "ArrowDown") nudgeSelected(0, step);
      return;
    }
    if (key === "[" || key === "{" || key === "]" || key === "}") {
      const active = getPrimarySelectedBox();
      if (!active) return;
      e.preventDefault();
      const dir = (key === "[" || key === "{")
        ? (e.shiftKey ? "back" : "backward")
        : (e.shiftKey ? "front" : "forward");
      commitState({ ...state, boxes: reorderBoxes(state.boxes, active.id, dir) });
    }
  });

  // ---- Sidecar Window Placement, Dragging & Multi-Edge Resizing -------------
  function placeSidecar() {
    if (sidecar.hidden || disposed) return;
    const { vw, vh } = getViewportBounds();
    const width = clamp(panelSize.width, MIN_WIDTH, Math.min(MAX_WIDTH, vw - SIDECAR_MARGIN * 2));
    const height = clamp(panelSize.height, MIN_HEIGHT, Math.min(MAX_HEIGHT, vh - SIDECAR_MARGIN * 2));

    let left;
    let top;
    if (floatingPosition) {
      left = clamp(floatingPosition.left, SIDECAR_MARGIN, Math.max(SIDECAR_MARGIN, vw - width - SIDECAR_MARGIN));
      top = clamp(floatingPosition.top, SIDECAR_MARGIN, Math.max(SIDECAR_MARGIN, vh - height - SIDECAR_MARGIN));
    } else {
      const anchor = getNodeScreenBounds(node, root);
      const roomRight = vw - anchor.right - SIDECAR_GAP - SIDECAR_MARGIN;
      const roomLeft = anchor.left - SIDECAR_GAP - SIDECAR_MARGIN;
      if (roomRight >= width) left = anchor.right + SIDECAR_GAP;
      else if (roomLeft >= width) left = anchor.left - width - SIDECAR_GAP;
      else left = Math.round((vw - width) / 2);
      top = clamp(anchor.top, SIDECAR_MARGIN, Math.max(SIDECAR_MARGIN, vh - height - SIDECAR_MARGIN));
    }
    setWindowRect(left, top, width, height);
  }

  function startWinGesture(type, e, edge = "") {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const r = sidecar.getBoundingClientRect();
    winGesture = {
      type,
      edge,
      startX: e.clientX,
      startY: e.clientY,
      startRect: { left: r.left, top: r.top, width: r.width, height: r.height },
    };
    sidecar.classList.add("is-manipulating");
  }

  function onWinPointerMove(e) {
    if (!winGesture || disposed) return;
    const dx = e.clientX - winGesture.startX;
    const dy = e.clientY - winGesture.startY;
    const { vw, vh } = getViewportBounds();
    const sr = winGesture.startRect;

    if (winGesture.type === "move") {
      const left = clamp(sr.left + dx, SIDECAR_MARGIN, Math.max(SIDECAR_MARGIN, vw - sr.width - SIDECAR_MARGIN));
      const top = clamp(sr.top + dy, SIDECAR_MARGIN, Math.max(SIDECAR_MARGIN, vh - sr.height - SIDECAR_MARGIN));
      floatingPosition = { left, top };
      setWindowRect(left, top, sr.width, sr.height);
      return;
    }

    let left = sr.left;
    let top = sr.top;
    let width = sr.width;
    let height = sr.height;

    if (winGesture.edge.includes("e")) {
      width = clamp(sr.width + dx, MIN_WIDTH, Math.min(MAX_WIDTH, vw - sr.left - SIDECAR_MARGIN));
    }
    if (winGesture.edge.includes("w")) {
      const right = sr.left + sr.width;
      const nextLeft = clamp(sr.left + dx, SIDECAR_MARGIN, right - MIN_WIDTH);
      width = clamp(right - nextLeft, MIN_WIDTH, MAX_WIDTH);
      left = right - width;
    }
    if (winGesture.edge.includes("s")) {
      height = clamp(sr.height + dy, MIN_HEIGHT, Math.min(MAX_HEIGHT, vh - sr.top - SIDECAR_MARGIN));
    }
    panelSize.width = width;
    panelSize.height = height;
    if (winGesture.edge.includes("w") || floatingPosition) {
      floatingPosition = { left, top };
    }
    setWindowRect(left, top, width, height);
  }

  function finishWinGesture() {
    if (!winGesture) return;
    winGesture = null;
    sidecar.classList.remove("is-manipulating");
    persistSize();
    persistPosition();
    renderAll();
  }

  header.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button:not(.pp-ml-drag), select, input")) return;
    startWinGesture("move", e);
  });
  dragHandle.addEventListener("dblclick", (e) => {
    e.preventDefault();
    btnFollow.click();
  });
  for (const { el, edge } of resizers) {
    el.addEventListener("pointerdown", (e) => startWinGesture("resize", e, edge));
  }

  const onViewportResize = () => {
    if (!sidecar.hidden) placeSidecar();
  };
  window.addEventListener("pointermove", onWinPointerMove);
  window.addEventListener("pointerup", finishWinGesture);
  window.addEventListener("pointercancel", finishWinGesture);
  window.addEventListener("resize", onViewportResize, { passive: true });

  // ---- Lifecycle: Open / Close / Theme Sync / Cleanup -----------------------
  const keyboardCleanup = installPromptPaletteKeyboardBoundary(sidecar);

  const onPromptEditorChanged = () => {
    if (disposed || sidecar.hidden) return;
    renderLoraBar();
  };

  function watchActiveEditor(ed) {
    if (watchedEditor === ed) return;
    if (watchedEditor) {
      watchedEditor.removeEventListener("input", onPromptEditorChanged);
      watchedEditor.removeEventListener("pp-workspace-sync", onPromptEditorChanged);
    }
    watchedEditor = ed || null;
    if (watchedEditor) {
      watchedEditor.addEventListener("input", onPromptEditorChanged);
      watchedEditor.addEventListener("pp-workspace-sync", onPromptEditorChanged);
    }
  }

  function syncTheme() {
    copyPromptPaletteThemeScope(root, sidecar, presentation.getDeclaration?.(sidecar));
  }

  function open(targetEditor = null) {
    if (disposed) return false;
    if (targetEditor) lastEditor = targetEditor;
    beforeOpen?.();
    if (!sidecar.isConnected) document.body.appendChild(sidecar);
    syncTheme();
    watchActiveEditor(getActiveTarget()?.editor || editor || lastEditor);

    // Restore saved painted vector blueprint from node.properties before reconciling prompt JSON
    if (!state.boxes.length) {
      const bp = readBlueprintFromNode();
      if (bp) {
        state = {
          ...state,
          width: bp.width || state.width,
          height: bp.height || state.height,
          schemaMode: bp.schemaMode === "moss-sft" ? "moss-sft" : state.schemaMode,
          summaryCaption: typeof bp.summaryCaption === "string" ? bp.summaryCaption : state.summaryCaption,
          summaryMeta: Array.isArray(bp.summaryMeta) && bp.summaryMeta.length ? bp.summaryMeta : state.summaryMeta,
          summaryCanvas: typeof bp.summaryCanvas === "string" ? bp.summaryCanvas : state.summaryCanvas,
          backdropColor: typeof bp.backdropColor === "string" ? bp.backdropColor : "",
          includeBackdropColor: Boolean(bp.includeBackdropColor),
          splitSweeps: typeof bp.splitSweeps === "boolean" ? bp.splitSweeps : state.splitSweeps,
          loraIsolationMode: LORA_ISOLATION_MODES.includes(bp.loraIsolationMode) ? bp.loraIsolationMode : state.loraIsolationMode,
          loraMaskBounds: typeof bp.loraMaskBounds === "boolean" ? bp.loraMaskBounds : state.loraMaskBounds,
          loraBgIsolation: typeof bp.loraBgIsolation === "boolean" ? bp.loraBgIsolation : state.loraBgIsolation,
          loraStrictSeparation: typeof bp.loraStrictSeparation === "boolean" ? bp.loraStrictSeparation : state.loraStrictSeparation,
          boxes: bp.boxes,
          selectedIds: bp.boxes.length ? [bp.boxes[0].id] : [],
        };
        history.clear(state);
      } else {
        // Auto-sync canvas resolution from workflow ResPal/Latent when starting fresh
        const dims = detectWorkflowCanvasResolution(node);
        if (dims) {
          state = { ...state, width: dims.width, height: dims.height };
        }
      }
    }

    // Automatically visualize existing MOSS layout JSON from active prompt (reconciling painted strokes)
    const loaded = pullFromActiveEditor({ silent: true });
    if (!loaded) lastSyncedJson = "";

    sidecar.hidden = false;
    sidecar.classList.add("open");
    placeSidecar();
    renderAll();

    const trigger = root.querySelector('[data-act="mossLayout"]');
    if (trigger) trigger.setAttribute("aria-expanded", "true");

    stopAnchor?.();
    stopAnchor = observePanelAnchor({
      anchor: root,
      onChange: () => {
        if (!floatingPosition && !sidecar.hidden) placeSidecar();
      },
    });

    requestAnimationFrame(() => {
      if (!disposed && !sidecar.hidden) canvas.element.focus({ preventScroll: true });
    });
    return true;
  }

  function close({ restoreFocus = false } = {}) {
    if (sidecar.hidden) return;
    watchActiveEditor(null);
    closeImportModal();
    sidecar.hidden = true;
    sidecar.classList.remove("open");
    stopAnchor?.();
    stopAnchor = null;
    const trigger = root.querySelector('[data-act="mossLayout"]');
    if (trigger) trigger.setAttribute("aria-expanded", "false");
    if (restoreFocus) {
      (lastEditor || editor || trigger)?.focus?.({ preventScroll: true });
    }
  }

  const rememberTarget = (e) => {
    if (e.target?.__ppPromptTools && (!node || e.target.__ppPromptTools.node === node) && !e.target.readOnly && !e.target.disabled) {
      lastEditor = e.target;
    }
  };
  const closeForOtherTool = (e) => {
    const action = e.target.closest?.("[data-act]")?.dataset.act;
    if (!sidecar.hidden && ["picker", "loras", "styles", "edit", "importImage", "settings", "stash", "recipesShortcut", "variations", "ioRailToggle", "zenToggle"].includes(action)) {
      close();
    }
  };
  root.addEventListener("focusin", rememberTarget);
  root.addEventListener("click", closeForOtherTool, true);

  const triggerBtn = root.querySelector('[data-act="mossLayout"]');
  const onToggleClick = () => (sidecar.hidden ? open() : close({ restoreFocus: true }));
  triggerBtn?.addEventListener("click", onToggleClick);

  const unsubAppearance = onPromptPaletteAppearanceChanged(() => {
    if (disposed) return;
    if (!sidecar.hidden) syncTheme();
  });

  const observer = new MutationObserver(() => {
    if (!root.isConnected) manager.cleanup();
  });
  if (root.parentElement) observer.observe(root.parentElement, { childList: true, subtree: false });

  const manager = {
    open,
    close,
    toggle: () => (sidecar.hidden ? open() : close({ restoreFocus: true })),
    isOpen: () => !sidecar.hidden && sidecar.classList.contains("open"),
    cleanup() {
      if (disposed) return;
      close();
      disposed = true;
      clearTimeout(statusTimer);
      revokeUnderlayObjectUrl();
      unsubAppearance?.();
      keyboardCleanup?.();
      stopAnchor?.();
      observer.disconnect();
      watchActiveEditor(null);
      canvas.cleanup();
      presentation.cleanup?.();
      window.removeEventListener("pointermove", onWinPointerMove);
      window.removeEventListener("pointerup", finishWinGesture);
      window.removeEventListener("pointercancel", finishWinGesture);
      window.removeEventListener("resize", onViewportResize);
      root.removeEventListener("focusin", rememberTarget);
      root.removeEventListener("click", closeForOtherTool, true);
      triggerBtn?.removeEventListener("click", onToggleClick);
      sidecar.remove();
      if (root.__ppMossLayoutStudio === manager) delete root.__ppMossLayoutStudio;
      if (node?._ppMossLayoutStudio === manager) delete node._ppMossLayoutStudio;
    },
  };

  root.__ppMossLayoutStudio = manager;
  if (node) node._ppMossLayoutStudio = manager;
  return manager;
}

export function openMossLayoutStudio(editor, options = {}) {
  const node = editor?.__ppPromptTools?.node;
  if (node?._ppMossLayoutStudio) return node._ppMossLayoutStudio.open(editor, options);
  const root = editor?.closest?.(".wg-root, .pp-node, .wg-node") || editor?.parentElement;
  if (root?.__ppMossLayoutStudio) return root.__ppMossLayoutStudio.open(editor, options);
  return installMossLayoutStudio({ root: root || document.body, node, editor })?.open(editor, options) || false;
}
