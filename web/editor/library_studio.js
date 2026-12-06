import { API } from "../prompt_palette_api.js";
import { isComfyQueueShortcut } from "../editor_shortcuts.js";
import {
  copyPromptPaletteThemeScope,
  installPromptPaletteKeyboardBoundary,
  onPromptPaletteAppearanceChanged,
} from "../prompt_palette_shared.js";
import {
  getWorkspacePreferences,
  readEditorPreference,
  writeEditorPreference,
} from "../prompt_palette_state.js";
import { createPromptUsageStore } from "../prompt_quickness.js";
import {
  WILDCARD_MODES,
  appendWildcardAdjacent,
  buildLibraryFolderTree,
  computeLibraryStudioSections,
  extractPromptLibraryPaths,
  formatFolderGlobPath,
  formatInlineChoiceFromLines,
  formatWeightNumber,
  formatWildcardInsertion,
  libraryStudioSettings,
  normalizeLibraryStudioItems,
  resolveLibraryCategoryColor,
} from "./library_studio_model.js";
import { notify } from "./notifications.js";
import { panelToneFor } from "./panel_tone.js";
import {
  loadPinned,
  loadTheme,
  onLibraryPinsChanged,
  savePinned,
  saveTheme,
} from "./preferences.js";
import { PresentationScope } from "./sidebar_presentation.js";
import { currentUiSurface, nudgeHexForContrast, sanitizeHexColor } from "./text_utils.js";
import { libraryThumbnailActions } from "./thumbnails.js";

const INITIAL_RENDER_LIMIT = 160;
const RENDER_STEP = 160;
const MAX_PREVIEW_CACHE = 256;
const MAX_ALT_CACHE = 64;

const SORT_CYCLE = ["alpha", "lines", "inPrompt"];
const SORT_LABELS = {
  alpha: "A\u2013Z",
  lines: "Lines \u2193",
  inPrompt: "In prompt",
};

let cachedLibraryItems = null;
let cachedLibraryPromise = null;
let cachedThumbMap = null;
let cachedThumbPromise = null;
let catalogRevision = 0;
const linePreviewCache = new Map();
const alternativesCache = new Map();

let usageStoreInstance = null;
let activeStudio = null;
let pendingOpenToken = 0;
let unsubLibraryInvalidation = null;

function usageStore() {
  if (!usageStoreInstance) usageStoreInstance = createPromptUsageStore();
  return usageStoreInstance;
}

function ensureCatalogInvalidationHook() {
  if (unsubLibraryInvalidation) return;
  unsubLibraryInvalidation = API.onLibraryChanged(() => {
    catalogRevision += 1;
    cachedLibraryItems = null;
    cachedLibraryPromise = null;
    cachedThumbMap = null;
    cachedThumbPromise = null;
    linePreviewCache.clear();
    alternativesCache.clear();
    if (activeStudio) {
      activeStudio.reloadCatalog();
    }
  });
}

async function loadLibraryCatalog() {
  ensureCatalogInvalidationHook();
  if (cachedLibraryItems) return cachedLibraryItems;
  if (!cachedLibraryPromise) {
    const rev = catalogRevision;
    cachedLibraryPromise = API.list()
      .then((raw) => {
        const items = normalizeLibraryStudioItems(raw);
        if (rev === catalogRevision) cachedLibraryItems = items;
        return items;
      })
      .catch((error) => {
        if (rev === catalogRevision) cachedLibraryPromise = null;
        throw error;
      });
  }
  return cachedLibraryPromise;
}

async function loadThumbMap() {
  ensureCatalogInvalidationHook();
  if (cachedThumbMap) return cachedThumbMap;
  if (!cachedThumbPromise) {
    const rev = catalogRevision;
    cachedThumbPromise = API.categories()
      .then((map) => {
        const safe = map && typeof map === "object" ? map : {};
        if (rev === catalogRevision) cachedThumbMap = safe;
        return safe;
      })
      .catch(() => {
        if (rev === catalogRevision) cachedThumbPromise = null;
        return {};
      });
  }
  return cachedThumbPromise;
}

async function fetchWildcardLinePreview(path) {
  if (!path) return null;
  if (linePreviewCache.has(path)) {
    const hit = linePreviewCache.get(path);
    linePreviewCache.delete(path);
    linePreviewCache.set(path, hit);
    return hit;
  }
  const result = await API.preview(path).catch(() => null);
  const lines = Array.isArray(result?.lines)
    ? result.lines.map((l) => String(l || "").trim()).filter(Boolean).slice(0, 4)
    : [];
  linePreviewCache.set(path, lines);
  while (linePreviewCache.size > MAX_PREVIEW_CACHE) {
    linePreviewCache.delete(linePreviewCache.keys().next().value);
  }
  return lines;
}

async function fetchWildcardAllLines(path) {
  if (!path) return [];
  if (alternativesCache.has(path)) {
    const hit = alternativesCache.get(path);
    alternativesCache.delete(path);
    alternativesCache.set(path, hit);
    return hit;
  }
  const result = await API.alternatives(path).catch(() => null);
  const raw = Array.isArray(result?.lines) ? result.lines : (Array.isArray(result?.items) ? result.items : []);
  const lines = raw.map((l) => String(l || "").trim()).filter(Boolean);
  alternativesCache.set(path, lines);
  while (alternativesCache.size > MAX_ALT_CACHE) {
    alternativesCache.delete(alternativesCache.keys().next().value);
  }
  return lines;
}

function readPref(key, fallback) {
  try {
    const val = readEditorPreference(key, fallback);
    return val === undefined ? fallback : val;
  } catch {
    return fallback;
  }
}

function writePref(key, value) {
  try {
    writeEditorPreference(key, value);
  } catch { /* layout preferences are optional */ }
}

function make(tag, className = "", text = "") {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function appendHighlighted(parent, value, query) {
  const text = String(value || "");
  const q = String(query || "").trim();
  if (!q) {
    parent.textContent = text;
    return;
  }
  const lower = text.toLocaleLowerCase();
  const lowerQ = q.toLocaleLowerCase();
  const idx = lower.indexOf(lowerQ);
  if (idx < 0) {
    parent.textContent = text;
    return;
  }
  if (idx > 0) parent.append(document.createTextNode(text.slice(0, idx)));
  parent.append(make("span", "pp-ls-match", text.slice(idx, idx + q.length)));
  if (idx + q.length < text.length) {
    parent.append(document.createTextNode(text.slice(idx + q.length)));
  }
}

function modeMeta(id) {
  return WILDCARD_MODES.find((m) => m.id === id) || WILDCARD_MODES[0];
}

export function isLibraryStudioOpenFor(editor) {
  return Boolean(activeStudio && (!editor || activeStudio.editor === editor));
}

export function isLibraryStudioElement(node) {
  return Boolean(activeStudio && node instanceof Node && activeStudio.popover.contains(node));
}

export function closeLibraryStudio({ restoreFocus = false } = {}) {
  pendingOpenToken += 1;
  if (!activeStudio) return false;
  activeStudio.close({ restoreFocus });
  return true;
}

export function handleLibraryStudioEditorKeyDown(event, editor) {
  if (!activeStudio || activeStudio.editor !== editor) return false;
  return activeStudio.handleEditorKeyDown(event);
}

/**
 * Open or live-update the spacious two-pane Library Studio picker anchored near the editor caret.
 * Used both as an opt-in upgrade for `__` wildcard autocomplete and for standalone browsing.
 */
export async function openOrUpdateLibraryStudio(
  editor,
  fragment,
  {
    getCaretCoords = null,
    onCommit = null,
    onRecentsChanged = null,
    onSwitchToClassic = null,
    suppressNextInput = null,
    anchorPoint = null,
    stackMode = false,
    explicit = false,
  } = {},
) {
  if (!editor?.isConnected) return null;
  if (editor.readOnly || editor.disabled || editor.getAttribute("aria-readonly") === "true") {
    if (explicit) {
      notify("info", "Read-only prompt", "Switch to an editable prompt field to insert library entries.");
    }
    return null;
  }

  const normalizedFrag = {
    kind: fragment?.kind || "insert",
    query: String(fragment?.query || ""),
    modifier: String(fragment?.modifier || ""),
    start: Number.isFinite(fragment?.start) ? fragment.start : (editor.selectionStart ?? 0),
    end: Number.isFinite(fragment?.end) ? fragment.end : (editor.selectionEnd ?? editor.selectionStart ?? 0),
    anchor: Number.isFinite(fragment?.anchor) ? fragment.anchor : (editor.selectionStart ?? 0),
  };

  // Seamless live update while typing `__query` — never flicker or destroy the Studio!
  if (
    activeStudio
    && activeStudio.editor === editor
    && activeStudio.fragment.kind === "wildcard"
    && normalizedFrag.kind === "wildcard"
    && activeStudio.fragment.start === normalizedFrag.start
    && !activeStudio.hasReplacedFragment
  ) {
    activeStudio.updateFragment(normalizedFrag, {
      getCaretCoords,
      onCommit,
      onRecentsChanged,
      onSwitchToClassic,
      suppressNextInput,
    });
    return activeStudio;
  }

  const token = ++pendingOpenToken;
  let items;
  try {
    items = await loadLibraryCatalog();
  } catch (error) {
    if (explicit) {
      notify("error", "Library unavailable", error?.message || "Could not load wildcard library.");
    }
    return null;
  }
  if (token !== pendingOpenToken || !editor.isConnected) return null;

  closeLibraryStudio({ restoreFocus: false });

  return mountLibraryStudio(editor, {
    items,
    fragment: normalizedFrag,
    getCaretCoords,
    onCommit,
    onRecentsChanged,
    onSwitchToClassic,
    suppressNextInput,
    anchorPoint,
    stackMode,
  });
}

function mountLibraryStudio(
  editor,
  {
    items: initialItems,
    fragment: initialFragment,
    getCaretCoords,
    onCommit,
    onRecentsChanged,
    onSwitchToClassic,
    suppressNextInput,
    anchorPoint,
    stackMode: initialStackMode = false,
  },
) {
  let closed = false;
  let items = initialItems.slice();
  let thumbMap = cachedThumbMap || {};
  let fragment = { ...initialFragment };
  let callbacks = { getCaretCoords, onCommit, onRecentsChanged, onSwitchToClassic, suppressNextInput };

  let compactMode = readPref("libraryStudioCompact", false) === true;
  let cardView = readPref("libraryStudioCardView", "chips") === "gallery" ? "gallery" : "chips";
  let sortMode = SORT_CYCLE.includes(readPref("libraryStudioSort", "alpha")) ? readPref("libraryStudioSort", "alpha") : "alpha";
  let stackMode = Boolean(initialStackMode);
  let hasReplacedFragment = fragment.kind !== "wildcard";
  let anchorEnd = fragment.end;

  // Interactive mode & weight composer (defaults to typed modifier & neutral 1.0x)
  let selectedModifier = fragment.modifier || "";
  let selectedWeight = 1;
  let composerOpen = Boolean(selectedModifier);

  // Navigation & search state
  let activeView = { source: "all", id: "__all__", label: "All Library", category: "misc" };
  let searchScope = null; // Optional folder narrowing during search: { source: "domain"|"folder", id, label }
  let localFilterQuery = "";
  let renderLimit = INITIAL_RENDER_LIMIT;
  let lastTreeDomains = [];
  const expandedDomains = new Set();

  // Peek & Pick Lines state
  let peekOpen = false;
  let peekPath = "";
  let peekLines = [];
  let peekLoading = false;
  let peekFilter = "";
  let peekHighlightIdx = -1;
  let peekSeq = 0;
  const peekSelectedLines = new Set();

  let visibleEntries = [];
  let activeIndex = 0;
  let previewTimer = 0;
  let previewSeq = 0;
  let hoverTipTimer = 0;
  let hoverTipEl = null;
  let panelHex = currentUiSurface();
  let ctxRequestSeq = 0;

  const addedInSession = [];

  const popover = make("div", "pp-libstudio-popover wg-root");
  popover.dataset.promptPaletteGlobal = "true";
  popover.dataset.lsCompact = compactMode ? "true" : "false";
  popover.dataset.lsCardView = cardView;
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-label", "Library Studio");

  const presentation = new PresentationScope(popover, {
    scopeAttr: "data-pp-ls-scope",
    layoutAttr: "data-pp-ls-layout",
    entryToneAttr: "data-pp-ls-tone",
  });
  const scope = editor.closest(".wg-root, .wg-node, .pp-node, .ppwc-surface");

  function categoryColor(cat) {
    const theme = loadTheme();
    const raw = resolveLibraryCategoryColor(cat, theme, panelHex);
    return nudgeHexForContrast(sanitizeHexColor(raw, "#d49a52"), panelHex);
  }

  function applyCategoryTone(el, cat) {
    const key = String(cat || "misc");
    presentation.category(el, key, categoryColor(key));
  }

  function syncTheme() {
    const decl = presentation.declaration(popover, { portal: true });
    if (scope) {
      copyPromptPaletteThemeScope(scope, popover, decl);
      popover.classList.toggle("wg-high-contrast", scope.classList.contains("wg-high-contrast"));
    }
    const tone = panelToneFor(scope || popover);
    popover.dataset.lsTone = tone;
    panelHex = tone === "light" ? "#f4f1ea" : currentUiSurface();
    for (const cat of presentation.categories.keys()) {
      presentation.category(null, cat, categoryColor(cat));
    }
  }
  syncTheme();

  // ---- Header ----
  const head = make("div", "pp-ls-head");
  const headInfo = make("div", "pp-ls-head-info");
  const beacon = make("span", "pp-ls-beacon");
  beacon.setAttribute("aria-hidden", "true");
  const titleEl = make("strong", "pp-ls-title", "Library Studio");

  const modeToggleBtn = make("button", "pp-ls-mode-trigger", "Random");
  modeToggleBtn.type = "button";
  modeToggleBtn.dataset.lsToggleComposer = "true";
  modeToggleBtn.title = "Choose wildcard draw mode (+ - * % ~ @) or optional weight wrapper";

  const queryPill = make("span", "pp-ls-query-pill");
  queryPill.hidden = true;
  headInfo.append(beacon, titleEl, modeToggleBtn, queryPill);

  const headActions = make("div", "pp-ls-head-actions");
  const sessionBadge = make("span", "pp-ls-session-count");
  sessionBadge.hidden = true;

  const stackBtn = make("button", "pp-ls-pill-btn", "+ Stack");
  stackBtn.type = "button";
  stackBtn.dataset.lsToggleStack = "true";
  stackBtn.title = "Keep Studio open to stack multiple wildcards in a row (or Shift+Click any item)";

  const imagesBtn = make("button", "pp-ls-pill-btn", "Images");
  imagesBtn.type = "button";
  imagesBtn.dataset.lsToggleImages = "true";
  imagesBtn.title = "Show attached thumbnails and hover previews";

  const classicBtn = make("button", "pp-ls-pill-btn", "Classic");
  classicBtn.type = "button";
  classicBtn.dataset.lsSwitchClassic = "true";
  classicBtn.title = "Switch back to the compact classic autocomplete menu";
  classicBtn.hidden = typeof callbacks.onSwitchToClassic !== "function";

  const layoutBtn = make("button", "pp-ls-icon-btn");
  layoutBtn.type = "button";
  layoutBtn.dataset.lsToggleCompact = "true";

  const closeBtn = make("button", "pp-ls-icon-btn", "\u00d7");
  closeBtn.type = "button";
  closeBtn.dataset.lsClose = "true";
  closeBtn.title = "Close (Esc)";
  closeBtn.setAttribute("aria-label", "Close Library Studio (Esc)");

  headActions.append(sessionBadge, stackBtn, imagesBtn, classicBtn, layoutBtn, closeBtn);
  head.append(headInfo, headActions);

  // ---- Collapsible Mode & Weight Composer Bar ----
  const composerBar = make("div", "pp-ls-composer-bar");
  composerBar.hidden = !composerOpen;
  const modeGroup = make("div", "pp-ls-mode-group");
  modeGroup.setAttribute("role", "group");
  modeGroup.setAttribute("aria-label", "Wildcard draw mode");
  for (const m of WILDCARD_MODES) {
    const btn = make("button", "pp-ls-mode-btn", m.short);
    btn.type = "button";
    btn.dataset.lsMode = m.id;
    btn.title = `${m.label} \u2014 ${m.hint}`;
    modeGroup.append(btn);
  }

  const weightGroup = make("div", "pp-ls-weight-group");
  const weightDec = make("button", "pp-ls-weight-step", "\u2212");
  weightDec.type = "button";
  weightDec.dataset.lsWeightDelta = "-0.05";
  weightDec.title = "Decrease weight by 0.05 (Alt+\u2193)";
  weightDec.setAttribute("aria-label", "Decrease weight");
  const weightValBtn = make("button", "pp-ls-weight-val", "1.0\u00d7");
  weightValBtn.type = "button";
  weightValBtn.dataset.lsWeightReset = "true";
  weightValBtn.title = "Optional weight wrapper (click to reset to 1.0\u00d7, or use Alt+\u2191/\u2193)";
  const weightInc = make("button", "pp-ls-weight-step", "+");
  weightInc.type = "button";
  weightInc.dataset.lsWeightDelta = "0.05";
  weightInc.title = "Increase weight by 0.05 (Alt+\u2191)";
  weightInc.setAttribute("aria-label", "Increase weight");
  weightGroup.append(weightDec, weightValBtn, weightInc);

  composerBar.append(modeGroup, weightGroup);

  // ---- Two-Pane Workspace ----
  const workspace = make("div", "pp-ls-workspace");
  const treePane = make("nav", "pp-ls-tree");
  treePane.setAttribute("aria-label", "Library folders");

  const stagePane = make("div", "pp-ls-stage");
  const stageBar = make("div", "pp-ls-stage-bar");
  const stageTitleWrap = make("div", "pp-ls-stage-title-wrap");
  const stageLed = make("span", "pp-ls-led");
  stageLed.setAttribute("aria-hidden", "true");
  const stageTitle = make("span", "pp-ls-stage-title");
  const stageSub = make("span", "pp-ls-stage-sub");
  const scopeResetBtn = make("button", "pp-ls-scope-pill");
  scopeResetBtn.type = "button";
  scopeResetBtn.dataset.lsClearScope = "true";
  scopeResetBtn.hidden = true;
  const poolFolderBtn = make("button", "pp-ls-pool-btn");
  poolFolderBtn.type = "button";
  poolFolderBtn.dataset.lsPoolFolder = "true";
  poolFolderBtn.hidden = true;
  const clearRecentsBtn = make("button", "pp-ls-clear-recents", "Clear");
  clearRecentsBtn.type = "button";
  clearRecentsBtn.dataset.lsClearRecents = "true";
  clearRecentsBtn.title = "Clear recent library picks";
  clearRecentsBtn.hidden = true;
  stageTitleWrap.append(stageLed, stageTitle, stageSub, scopeResetBtn, poolFolderBtn, clearRecentsBtn);

  const stageControls = make("div", "pp-ls-stage-controls");
  const sortBtn = make("button", "pp-ls-mini-btn", SORT_LABELS[sortMode]);
  sortBtn.type = "button";
  sortBtn.dataset.lsCycleSort = "true";
  sortBtn.title = "Sort entries (A\u2013Z / Most lines / In prompt first)";

  const viewBtn = make("button", "pp-ls-mini-btn", cardView === "gallery" ? "Gallery" : "Chips");
  viewBtn.type = "button";
  viewBtn.dataset.lsToggleCardView = "true";
  viewBtn.title = "Switch between compact Chips and visual Gallery cards";

  const filterWrap = make("div", "pp-ls-filter-wrap");
  const filterInput = make("input", "pp-ls-filter-input");
  filterInput.type = "text";
  filterInput.placeholder = "Filter library\u2026";
  filterInput.setAttribute("aria-label", "Filter library entries");
  filterInput.autocomplete = "off";
  filterInput.spellcheck = false;
  const filterClearBtn = make("button", "pp-ls-filter-clear", "\u00d7");
  filterClearBtn.type = "button";
  filterClearBtn.dataset.lsClearFilter = "true";
  filterClearBtn.title = "Clear filter (Esc)";
  filterClearBtn.setAttribute("aria-label", "Clear filter");
  filterClearBtn.hidden = true;
  filterWrap.append(filterInput, filterClearBtn);

  stageControls.append(sortBtn, viewBtn, filterWrap);
  stageBar.append(stageTitleWrap, stageControls);

  const canvasEl = make("div", "pp-ls-canvas");
  canvasEl.setAttribute("role", "listbox");
  canvasEl.setAttribute("aria-label", "Library entries");

  // ---- Inline Peek & Pick Lines Explorer (collapsed by default) ----
  const peekDrawer = make("div", "pp-ls-peek-drawer");
  peekDrawer.hidden = true;
  const peekHead = make("div", "pp-ls-peek-head");
  const peekTitleWrap = make("div", "pp-ls-peek-title-wrap");
  const peekTitle = make("span", "pp-ls-peek-title");
  const peekCount = make("span", "pp-ls-peek-count");
  peekTitleWrap.append(peekTitle, peekCount);

  const peekActions = make("div", "pp-ls-peek-actions");
  const peekFilterInput = make("input", "pp-ls-peek-filter");
  peekFilterInput.type = "text";
  peekFilterInput.placeholder = "Filter lines\u2026";
  peekFilterInput.setAttribute("aria-label", "Filter lines inside wildcard");
  peekFilterInput.autocomplete = "off";
  peekFilterInput.spellcheck = false;

  const peekRollBtn = make("button", "pp-ls-mini-btn", "\u{1F3B2} Roll");
  peekRollBtn.type = "button";
  peekRollBtn.dataset.lsPeekRoll = "true";
  peekRollBtn.title = "Highlight a random line from this wildcard";

  const peekChoiceBtn = make("button", "pp-ls-choice-btn", "Insert {a|b}");
  peekChoiceBtn.type = "button";
  peekChoiceBtn.dataset.lsPeekInsertChoice = "true";
  peekChoiceBtn.title = "Insert checked lines as an inline {a|b} choice block";
  peekChoiceBtn.hidden = true;

  const peekCloseBtn = make("button", "pp-ls-icon-btn", "\u00d7");
  peekCloseBtn.type = "button";
  peekCloseBtn.dataset.lsPeekClose = "true";
  peekCloseBtn.title = "Close line explorer";
  peekCloseBtn.setAttribute("aria-label", "Close line explorer");

  peekActions.append(peekFilterInput, peekRollBtn, peekChoiceBtn, peekCloseBtn);
  peekHead.append(peekTitleWrap, peekActions);

  const peekList = make("div", "pp-ls-peek-list");
  peekDrawer.append(peekHead, peekList);

  // ---- Live Wildcard Preview Bar ----
  const previewBar = make("div", "pp-ls-preview-bar");
  const previewName = make("span", "pp-ls-preview-name");
  const previewLines = make("span", "pp-ls-preview-lines", "Hover or select an entry to preview its lines");
  const previewActions = make("div", "pp-ls-preview-actions");
  const bakeBtn = make("button", "pp-ls-mini-btn", "\u{1F3B2} Bake");
  bakeBtn.type = "button";
  bakeBtn.dataset.lsBakeRandom = "true";
  bakeBtn.title = "Roll and insert one concrete random line from the selected wildcard instead of __name__";
  const peekToggleBtn = make("button", "pp-ls-mini-btn", "Peek \u25b4");
  peekToggleBtn.type = "button";
  peekToggleBtn.dataset.lsTogglePeek = "true";
  peekToggleBtn.title = "Inspect all lines inside this wildcard, insert a specific line, or build a {a|b} choice";
  previewActions.append(bakeBtn, peekToggleBtn);
  previewBar.append(previewName, previewLines, previewActions);

  stagePane.append(stageBar, canvasEl, peekDrawer, previewBar);
  workspace.append(treePane, stagePane);

  // ---- Session Stack Bar & Footer ----
  const sessionBar = make("div", "pp-ls-session-bar");
  sessionBar.hidden = true;
  const sessionLabel = make("span", "pp-ls-session-label", "Added");
  const sessionPills = make("div", "pp-ls-session-pills");
  sessionBar.append(sessionLabel, sessionPills);

  const footer = make("div", "pp-ls-footer");
  const footerHint = make(
    "span",
    "pp-ls-footer-hint",
    "Click / Enter to insert \u00b7 Shift+Click to stack \u00b7 Peek to pick exact lines \u00b7 Alt+\u2191\u2193 weight",
  );
  const footerKeys = make("span", "pp-ls-footer-keys");
  footerKeys.append(
    make("span", "pp-ls-kbd", "\u2191\u2193"),
    make("span", "pp-ls-kbd", "Enter"),
    make("span", "pp-ls-kbd", "Tab"),
    make("span", "pp-ls-kbd", "Esc"),
  );
  footer.append(footerHint, footerKeys);

  popover.append(head, composerBar, workspace, sessionBar, footer);
  document.body.append(popover);

  const cleanupKeys = installPromptPaletteKeyboardBoundary(popover);
  const cleanupTheme = onPromptPaletteAppearanceChanged(() => {
    syncTheme();
    syncHeader();
    renderAll();
  });
  const cleanupPins = onLibraryPinsChanged(() => {
    if (!closed) renderAll();
  });

  function hideHoverPreview() {
    clearTimeout(hoverTipTimer);
    hoverTipTimer = 0;
    if (hoverTipEl) {
      presentation.release(hoverTipEl);
      hoverTipEl.remove();
      hoverTipEl = null;
    }
  }

  function scheduleHoverPreview(chipEl, thumbUrl) {
    hideHoverPreview();
    if (!thumbUrl || getWorkspacePreferences().disableHoverPreviews) return;
    hoverTipTimer = setTimeout(() => {
      hoverTipTimer = 0;
      if (closed || !chipEl.isConnected || getWorkspacePreferences().disableHoverPreviews) return;
      const tip = make("div", "pp-ls-hover-preview wg-root");
      tip.dataset.promptPaletteGlobal = "true";
      tip.setAttribute("aria-hidden", "true");
      presentation.syncPortalTheme(tip);
      const img = document.createElement("img");
      img.alt = "";
      img.src = thumbUrl;
      img.addEventListener("error", hideHoverPreview, { once: true });
      tip.append(img);
      document.body.append(tip);
      hoverTipEl = tip;

      const popRect = popover.getBoundingClientRect();
      const chipRect = chipEl.getBoundingClientRect();
      const tipRect = tip.getBoundingClientRect();
      const w = tipRect.width || 196;
      const h = tipRect.height || 196;
      const gap = 10;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const rightX = popRect.right + gap;
      const leftX = popRect.left - w - gap;
      const left = rightX + w <= vw - 8 ? rightX : Math.max(8, leftX);
      const top = Math.max(8, Math.min(chipRect.top, vh - h - 8));
      presentation.set(tip, { left: `${Math.round(left)}px`, top: `${Math.round(top)}px` });
    }, 280);
  }

  function effectiveQuery() {
    if (localFilterQuery.trim()) return localFilterQuery.trim();
    if (fragment.kind === "wildcard" && !hasReplacedFragment && fragment.query.trim()) {
      return fragment.query.trim();
    }
    return "";
  }

  function adjustWeight(delta) {
    selectedWeight = Math.max(0.1, Math.min(2.5, Math.round((selectedWeight + delta) * 100) / 100));
    if (Math.abs(selectedWeight - 1) >= 0.005) composerOpen = true;
    syncHeader();
    updatePreviewBarFor(visibleEntries[activeIndex] || null);
  }

  function syncHeader() {
    const theme = loadTheme();
    popover.dataset.lsCompact = compactMode ? "true" : "false";
    popover.dataset.lsCardView = cardView;
    layoutBtn.textContent = compactMode ? "\u2922" : "\u2921";
    layoutBtn.title = compactMode ? "Expand to two-pane studio with folder tree" : "Switch to compact view";
    layoutBtn.setAttribute("aria-label", layoutBtn.title);
    layoutBtn.setAttribute("aria-pressed", String(!compactMode));

    const meta = modeMeta(selectedModifier);
    const hasCustomWeight = Math.abs(selectedWeight - 1) >= 0.005;
    modeToggleBtn.textContent = hasCustomWeight ? `${meta.short} \u00b7 ${formatWeightNumber(selectedWeight)}\u00d7` : meta.short;
    modeToggleBtn.classList.toggle("active", composerOpen || Boolean(selectedModifier) || hasCustomWeight);
    modeToggleBtn.setAttribute("aria-expanded", String(composerOpen));

    composerBar.hidden = !composerOpen;
    modeGroup.querySelectorAll(".pp-ls-mode-btn").forEach((btn) => {
      const active = btn.dataset.lsMode === selectedModifier;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
    weightValBtn.textContent = `${formatWeightNumber(selectedWeight)}\u00d7`;
    weightValBtn.classList.toggle("is-weighted", hasCustomWeight);

    stackBtn.classList.toggle("active", stackMode);
    stackBtn.setAttribute("aria-pressed", String(stackMode));

    const showImages = theme.autocompletePreviews !== false;
    imagesBtn.classList.toggle("active", showImages);
    imagesBtn.setAttribute("aria-pressed", String(showImages));

    sortBtn.textContent = SORT_LABELS[sortMode] || SORT_LABELS.alpha;
    sortBtn.classList.toggle("active", sortMode !== "alpha");
    viewBtn.textContent = cardView === "gallery" ? "Gallery" : "Chips";
    viewBtn.classList.toggle("active", cardView === "gallery");

    classicBtn.hidden = typeof callbacks.onSwitchToClassic !== "function";

    if (fragment.kind === "wildcard" && !hasReplacedFragment && fragment.query) {
      queryPill.textContent = `__${selectedModifier}${fragment.query}`;
      queryPill.hidden = false;
    } else {
      queryPill.textContent = "";
      queryPill.hidden = true;
    }

    peekToggleBtn.textContent = peekOpen ? "Peek \u25be" : "Peek \u25b4";
    peekToggleBtn.classList.toggle("active", peekOpen);
    peekToggleBtn.setAttribute("aria-expanded", String(peekOpen));
    peekDrawer.hidden = !peekOpen;
  }

  function syncSessionChrome() {
    if (!addedInSession.length) {
      sessionBadge.hidden = true;
      sessionBar.hidden = true;
      return;
    }
    sessionBadge.textContent = `+${addedInSession.length} added`;
    sessionBadge.hidden = false;
    sessionPills.replaceChildren(
      ...addedInSession.map((token) => make("span", "pp-ls-session-pill", `+ ${token}`)),
    );
    sessionBar.hidden = false;
    sessionPills.scrollLeft = sessionPills.scrollWidth;
  }

  function renderPeekDrawer() {
    peekDrawer.hidden = !peekOpen;
    if (!peekOpen) return;
    const item = visibleEntries[activeIndex] || null;
    if (!item) {
      peekTitle.textContent = "No entry selected";
      peekCount.textContent = "";
      peekList.replaceChildren(make("div", "pp-ls-peek-empty", "Select a library entry to inspect its lines."));
      peekChoiceBtn.hidden = true;
      return;
    }

    peekTitle.textContent = item.path;
    applyCategoryTone(peekTitle, item.category);

    if (peekLoading && peekPath === item.path) {
      peekCount.textContent = "Loading\u2026";
      peekList.replaceChildren(make("div", "pp-ls-peek-empty", "Loading wildcard lines\u2026"));
      peekChoiceBtn.hidden = true;
      return;
    }

    const q = peekFilter.trim().toLowerCase();
    const filtered = q
      ? peekLines.map((text, idx) => ({ text, idx })).filter((row) => row.text.toLowerCase().includes(q))
      : peekLines.map((text, idx) => ({ text, idx }));

    peekCount.textContent = q
      ? `${filtered.length} / ${peekLines.length} lines`
      : `${peekLines.length} ${peekLines.length === 1 ? "line" : "lines"}`;

    if (peekSelectedLines.size >= 2) {
      peekChoiceBtn.textContent = `Insert {${peekSelectedLines.size}}`;
      peekChoiceBtn.hidden = false;
    } else {
      peekChoiceBtn.hidden = true;
    }

    if (!filtered.length) {
      peekList.replaceChildren(
        make("div", "pp-ls-peek-empty", q ? `No lines matching "${peekFilter.trim()}".` : "This wildcard file has no lines yet."),
      );
      return;
    }

    const rows = filtered.slice(0, 200).map(({ text, idx }) => {
      const checked = peekSelectedLines.has(idx);
      const row = make("div", `pp-ls-peek-row${checked ? " is-checked" : ""}${idx === peekHighlightIdx ? " is-rolled" : ""}`);
      row.dataset.lsPeekLineIdx = String(idx);
      row.title = `${text} \u2014 Click to insert this exact line \u00b7 Check 2+ lines to build {a|b}`;

      const cb = make("button", `pp-ls-peek-check${checked ? " on" : ""}`, checked ? "\u2713" : "");
      cb.type = "button";
      cb.dataset.lsPeekCheck = String(idx);
      cb.setAttribute("aria-pressed", String(checked));
      cb.setAttribute("aria-label", checked ? "Deselect line" : "Select line for {a|b} choice");

      const num = make("span", "pp-ls-peek-num", String(idx + 1));
      const copy = make("span", "pp-ls-peek-text");
      appendHighlighted(copy, text, q);

      row.append(cb, num, copy);
      return row;
    });
    peekList.replaceChildren(...rows);
    if (peekHighlightIdx >= 0) {
      const rolled = peekList.querySelector(`.pp-ls-peek-row[data-ls-peek-line-idx="${peekHighlightIdx}"]`);
      rolled?.scrollIntoView?.({ block: "nearest" });
    }
  }

  function loadPeekForActiveItem() {
    const item = visibleEntries[activeIndex] || null;
    if (!item) {
      peekPath = "";
      peekLines = [];
      peekSelectedLines.clear();
      renderPeekDrawer();
      return;
    }
    if (peekPath === item.path && !peekLoading) {
      renderPeekDrawer();
      return;
    }
    peekPath = item.path;
    peekLines = [];
    peekSelectedLines.clear();
    peekHighlightIdx = -1;
    peekFilter = "";
    peekFilterInput.value = "";
    peekLoading = true;
    renderPeekDrawer();

    const seq = ++peekSeq;
    const targetPath = item.path;
    fetchWildcardAllLines(targetPath).then((lines) => {
      if (closed || seq !== peekSeq || peekPath !== targetPath) return;
      peekLoading = false;
      peekLines = lines;
      renderPeekDrawer();
    });
  }

  function updatePreviewBarFor(item) {
    clearTimeout(previewTimer);
    previewTimer = 0;
    const hasItem = Boolean(item);
    bakeBtn.disabled = !hasItem;
    peekToggleBtn.disabled = !hasItem;
    if (!item) {
      previewName.textContent = "";
      previewLines.textContent = "Hover or select an entry to preview its lines";
      if (peekOpen) loadPeekForActiveItem();
      return;
    }
    const tokenText = formatWildcardInsertion(item.path, { modifier: selectedModifier, weight: selectedWeight });
    previewName.textContent = tokenText;
    applyCategoryTone(previewName, item.category);

    const cached = linePreviewCache.get(item.path);
    if (cached) {
      previewLines.textContent = cached.length
        ? cached.join("  \u00b7  ")
        : item.count ? `${item.count} entries` : "Empty entry";
    } else {
      previewLines.textContent = item.count ? `${item.count} lines \u2026` : "Loading preview\u2026";
      const seq = ++previewSeq;
      const targetPath = item.path;
      previewTimer = setTimeout(() => {
        previewTimer = 0;
        fetchWildcardLinePreview(targetPath).then((lines) => {
          if (closed || seq !== previewSeq) return;
          previewLines.textContent = lines?.length
            ? lines.join("  \u00b7  ")
            : item.count ? `${item.count} entries` : "No preview lines";
        });
      }, 120);
    }

    if (peekOpen && peekPath !== item.path) {
      loadPeekForActiveItem();
    }
  }

  function syncActiveChip() {
    const chips = canvasEl.querySelectorAll(".pp-ls-chip");
    chips.forEach((chip) => {
      const idx = Number(chip.dataset.lsIndex);
      const isAct = idx === activeIndex && activeIndex >= 0;
      chip.classList.toggle("active", isAct);
      chip.setAttribute("aria-selected", String(isAct));
      if (isAct) chip.scrollIntoView?.({ block: "nearest" });
    });
    updatePreviewBarFor(visibleEntries[activeIndex] || null);
  }

  function renderTree(pinned, recents, inPromptPaths, matchedDomainCounts = null, matchedFolderCounts = null) {
    const tree = buildLibraryFolderTree(items, { pinned, recents, inPromptPaths });
    lastTreeDomains = tree.domains;
    const queryActive = Boolean(effectiveQuery());
    treePane.replaceChildren();

    treePane.append(make("div", "pp-ls-tree-eyebrow", "Quick views"));

    const addSmartBtn = (source, id, label, count, activeCount, iconText = "", accentCat = "") => {
      const isAct = queryActive
        ? (source === "all" && !searchScope)
        : (activeView.source === source && activeView.id === id);
      const btn = make("button", `pp-ls-folder-btn${isAct ? " active" : ""}`);
      btn.type = "button";
      btn.dataset.lsNavSource = source;
      btn.dataset.lsNavId = id;
      btn.dataset.lsNavLabel = label;
      btn.title = `${label} (${count} entries)`;
      if (accentCat) applyCategoryTone(btn, accentCat);
      else btn.dataset.lsSpecial = source;

      if (iconText) btn.append(make("span", "pp-ls-glyph", iconText));
      else btn.append(make("span", "pp-ls-led"));

      btn.append(make("span", "pp-ls-folder-label", label));
      const counts = make("span", "pp-ls-folder-counts");
      if (activeCount > 0) counts.append(make("span", "pp-ls-folder-active-dot", `${activeCount}\u2713`));
      counts.append(make("span", "pp-ls-folder-count", String(count)));
      btn.append(counts);
      treePane.append(btn);
    };

    addSmartBtn("all", "__all__", "All Library", tree.summary.total, tree.summary.inPromptCount);
    if (tree.summary.favoriteCount > 0 || activeView.source === "favorites") {
      addSmartBtn("favorites", "__favorites__", "Favorites", tree.summary.favoriteCount, tree.summary.favoriteInPrompt, "\u2605");
    }
    if (tree.summary.recentCount > 0 || activeView.source === "recents") {
      addSmartBtn("recents", "__recents__", "Recent", tree.summary.recentCount, tree.summary.recentInPrompt, "\u25f7");
    }
    if (tree.summary.recipeCount > 0 || activeView.source === "recipes") {
      addSmartBtn("recipes", "__recipes__", "Recipes", tree.summary.recipeCount, tree.summary.recipeInPrompt, "\u{1F4D6}", "RECIPES");
    }

    if (tree.domains.length) {
      treePane.append(make("div", "pp-ls-tree-divider"));
      treePane.append(make("div", "pp-ls-tree-eyebrow", queryActive ? "Filter by folder" : "Folders"));

      for (const dom of tree.domains) {
        const hasChildren = dom.folders.length > 0;
        const domMatches = queryActive ? (matchedDomainCounts?.get(dom.id) || 0) : dom.count;
        const isDim = queryActive && domMatches === 0;

        if (!hasChildren) {
          const isAct = queryActive
            ? (searchScope?.source === "domain" && searchScope.id === dom.id)
            : (activeView.source === "domain" && activeView.id === dom.id);
          const btn = make("button", `pp-ls-folder-btn${isAct ? " active" : ""}${isDim ? " is-dim" : ""}`);
          btn.type = "button";
          btn.dataset.lsNavSource = "domain";
          btn.dataset.lsNavId = dom.id;
          btn.dataset.lsNavLabel = dom.label;
          btn.title = `${dom.label} (${domMatches} ${queryActive ? "matches" : "entries"})`;
          applyCategoryTone(btn, dom.category);

          btn.append(make("span", "pp-ls-led"));
          btn.append(make("span", "pp-ls-folder-label", dom.label));
          const counts = make("span", "pp-ls-folder-counts");
          if (!queryActive && dom.inPromptCount > 0) counts.append(make("span", "pp-ls-folder-active-dot", `${dom.inPromptCount}\u2713`));
          counts.append(make("span", "pp-ls-folder-count", String(domMatches)));
          btn.append(counts);
          treePane.append(btn);
          continue;
        }

        const isExpanded = expandedDomains.has(dom.id) || (queryActive && domMatches > 0 && dom.folders.some((f) => (matchedFolderCounts?.get(f.id) || 0) > 0));
        const isDomAct = queryActive
          ? (searchScope?.source === "domain" && searchScope.id === dom.id)
          : (activeView.source === "domain" && activeView.id === dom.id);
        const domBtn = make("button", `pp-ls-domain-btn${isDomAct ? " active" : ""}${isDim ? " is-dim" : ""}`);
        domBtn.type = "button";
        domBtn.dataset.lsDomainToggle = dom.id;
        domBtn.dataset.lsNavLabel = dom.label;
        domBtn.setAttribute("aria-expanded", String(isExpanded));
        domBtn.title = `${dom.label} (${dom.folders.length} subfolders, ${domMatches} ${queryActive ? "matches" : "entries"})`;
        applyCategoryTone(domBtn, dom.category);

        domBtn.append(
          make("span", "pp-ls-chevron", "\u25b8"),
          make("span", "pp-ls-led"),
          make("span", "pp-ls-folder-label", dom.label),
        );
        const counts = make("span", "pp-ls-folder-counts");
        if (!queryActive && dom.inPromptCount > 0) counts.append(make("span", "pp-ls-folder-active-dot", `${dom.inPromptCount}\u2713`));
        counts.append(make("span", "pp-ls-folder-count", String(domMatches)));
        domBtn.append(counts);
        treePane.append(domBtn);

        const childWrap = make("div", "pp-ls-domain-children");
        childWrap.hidden = !isExpanded;
        for (const folder of dom.folders) {
          const fMatches = queryActive ? (matchedFolderCounts?.get(folder.id) || 0) : folder.count;
          const fDim = queryActive && fMatches === 0;
          const isAct = queryActive
            ? (searchScope?.source === "folder" && searchScope.id === folder.id)
            : (activeView.source === "folder" && activeView.id === folder.id);
          const fBtn = make("button", `pp-ls-folder-btn is-child${isAct ? " active" : ""}${fDim ? " is-dim" : ""}`);
          fBtn.type = "button";
          fBtn.dataset.lsNavSource = "folder";
          fBtn.dataset.lsNavId = folder.id;
          fBtn.dataset.lsNavLabel = `${dom.label} \u203a ${folder.label}`;
          fBtn.title = `${folder.id} (${fMatches} ${queryActive ? "matches" : "entries"})`;
          applyCategoryTone(fBtn, folder.category);

          fBtn.append(
            make("span", "pp-ls-led"),
            make("span", "pp-ls-folder-label", folder.label),
          );
          const fCounts = make("span", "pp-ls-folder-counts");
          if (!queryActive && folder.inPromptCount > 0) fCounts.append(make("span", "pp-ls-folder-active-dot", `${folder.inPromptCount}\u2713`));
          fCounts.append(make("span", "pp-ls-folder-count", String(fMatches)));
          fBtn.append(fCounts);
          childWrap.append(fBtn);
        }
        treePane.append(childWrap);
      }
    }
  }

  function renderStage(pinned, recents, inPromptPaths) {
    hideHoverPreview();
    const q = effectiveQuery();
    const theme = loadTheme();
    const showImages = theme.autocompletePreviews !== false;
    const rev = API.previewRevision();

    const { sections, totalMatches, truncated, matchedDomainCounts, matchedFolderCounts } = computeLibraryStudioSections(items, {
      query: q,
      activeView,
      searchScope: q ? searchScope : null,
      sort: sortMode,
      pinned,
      recents,
      inPromptPaths,
      limit: renderLimit,
    });

    visibleEntries = [];

    if (q) {
      stageTitleWrap.dataset.lsSpecial = "all";
      delete stageTitleWrap.dataset.ppLsTone;
      stageTitle.textContent = `Search "${q}"`;
      stageSub.textContent = `${totalMatches} ${totalMatches === 1 ? "match" : "matches"}`;
      if (searchScope) {
        scopeResetBtn.textContent = `in ${searchScope.label} \u00d7`;
        scopeResetBtn.title = "Clear folder filter to search all folders";
        scopeResetBtn.hidden = false;
      } else {
        scopeResetBtn.hidden = true;
      }
      poolFolderBtn.hidden = true;
    } else {
      scopeResetBtn.hidden = true;
      delete stageTitleWrap.dataset.lsSpecial;
      if (["domain", "folder", "recipes"].includes(activeView.source)) {
        applyCategoryTone(stageTitleWrap, activeView.category || activeView.id);
      } else {
        stageTitleWrap.dataset.lsSpecial = activeView.source;
        delete stageTitleWrap.dataset.ppLsTone;
      }
      stageTitle.textContent = activeView.label;
      stageSub.textContent = `${totalMatches} ${totalMatches === 1 ? "entry" : "entries"}`;

      const globPath = formatFolderGlobPath(activeView, lastTreeDomains);
      if (globPath) {
        const globToken = formatWildcardInsertion(globPath, { modifier: selectedModifier, weight: selectedWeight });
        poolFolderBtn.textContent = `+ Pool ${globPath.endsWith("/**") ? "**" : "*"}`;
        poolFolderBtn.title = `Insert ${globToken} to draw randomly from every wildcard in this folder`;
        poolFolderBtn.dataset.lsGlobPath = globPath;
        applyCategoryTone(poolFolderBtn, activeView.category || activeView.id);
        poolFolderBtn.hidden = false;
      } else {
        poolFolderBtn.hidden = true;
      }
    }

    clearRecentsBtn.hidden = Boolean(q) || activeView.source !== "recents" || recents.length === 0;
    filterClearBtn.hidden = !localFilterQuery;

    canvasEl.replaceChildren();
    if (!sections.length) {
      const emptyMsg = q
        ? (searchScope
            ? `No entries matching "${q}" inside ${searchScope.label}. Click "${searchScope.label} \u00d7" to search all folders.`
            : `No library entries matching "${q}". Try another keyword or clear the filter.`)
        : activeView.source === "favorites"
          ? "No favorite entries yet. Click the star on any library card to pin it here."
          : activeView.source === "recents"
            ? "No recent library picks yet."
            : "Your wildcard library is empty. Add .txt or .yaml files to your wildcards folder.";
      canvasEl.append(make("div", "pp-ls-empty", emptyMsg));
      activeIndex = -1;
      updatePreviewBarFor(null);
      return { matchedDomainCounts, matchedFolderCounts };
    }

    const showSectionHeaders = sections.length > 1 || Boolean(q) || activeView.source === "all" || activeView.source === "domain";
    const showSubPath = Boolean(q) || ["all", "favorites", "recents", "recipes"].includes(activeView.source) || sortMode !== "alpha";

    for (const sec of sections) {
      const secEl = make("section", "pp-ls-section");
      applyCategoryTone(secEl, sec.category);

      if (showSectionHeaders) {
        const secHead = make("div", "pp-ls-section-head");
        const secLed = make("span", "pp-ls-led");
        secLed.setAttribute("aria-hidden", "true");
        secHead.append(
          secLed,
          make("span", "pp-ls-section-title", sec.title),
          make("span", "pp-ls-section-count", String(sec.items.length)),
        );
        if (sec.badge) secHead.append(make("span", "pp-ls-section-badge", sec.badge));
        secEl.append(secHead);
      }

      const grid = make("div", "pp-ls-chip-grid");
      for (const item of sec.items) {
        const idx = visibleEntries.length;
        visibleEntries.push(item);

        const inPrompt = inPromptPaths.has(item.lowerPath);
        const isFav = pinned.has(item.path);
        const thumbRel = showImages ? (thumbMap[item.path] || thumbMap[item.path.replace(/\.txt$/i, "")]) : "";
        const thumbUrl = thumbRel ? API.thumbnailUrl(thumbRel, `&v=${rev}`) : "";

        const chip = make(
          "div",
          `pp-ls-chip${inPrompt ? " is-in-prompt" : ""}${idx === activeIndex ? " active" : ""}${thumbUrl ? " has-thumb" : ""}`,
        );
        chip.setAttribute("role", "option");
        chip.setAttribute("aria-selected", String(idx === activeIndex));
        chip.dataset.lsIndex = String(idx);
        chip.dataset.lsPath = item.path;
        if (thumbUrl) chip.dataset.lsThumbUrl = thumbUrl;
        applyCategoryTone(chip, item.category);
        chip.title = `${item.path}${item.count ? ` (${item.count} lines)` : ""}${inPrompt ? " \u2014 already in prompt" : ""} \u2014 Click to insert \u00b7 Shift+Click to stack \u00b7 Right-click for actions`;

        if (thumbUrl) {
          const img = document.createElement("img");
          img.className = "pp-ls-thumb";
          img.alt = "";
          img.loading = "lazy";
          img.decoding = "async";
          img.src = thumbUrl;
          img.addEventListener("error", () => {
            img.remove();
            chip.classList.remove("has-thumb");
            delete chip.dataset.lsThumbUrl;
          }, { once: true });
          chip.append(img);
        } else if (item.isRecipe) {
          const glyph = make("span", "pp-ls-chip-recipe-glyph", "\u{1F4D6}");
          glyph.setAttribute("aria-hidden", "true");
          chip.append(glyph);
        } else {
          const led = make("span", "pp-ls-chip-led");
          led.setAttribute("aria-hidden", "true");
          chip.append(led);
        }

        const copy = make("span", "pp-ls-chip-copy");
        const nameEl = make("span", "pp-ls-chip-name");
        appendHighlighted(nameEl, item.leaf, q);
        copy.append(nameEl);

        const metaParts = [];
        if (showSubPath && item.dir) metaParts.push(item.dir);
        if (item.count) metaParts.push(`${item.count}`);
        if (metaParts.length) {
          const subEl = make("span", "pp-ls-chip-sub");
          if (showSubPath && item.dir) {
            appendHighlighted(subEl, item.dir, q);
            if (item.count) subEl.append(document.createTextNode(` \u00b7 ${item.count}`));
          } else {
            subEl.textContent = `${item.count} ${item.count === 1 ? "line" : "lines"}`;
          }
          copy.append(subEl);
        }

        const end = make("span", "pp-ls-chip-end");
        if (inPrompt) {
          const check = make("span", "pp-ls-in-prompt-badge", "\u2713");
          check.title = "Already referenced in prompt";
          end.append(check);
        }

        const starBtn = make("button", `pp-ls-star-btn${isFav ? " on" : ""}`, isFav ? "\u2605" : "\u2606");
        starBtn.type = "button";
        starBtn.dataset.lsStar = item.path;
        starBtn.setAttribute("aria-pressed", String(isFav));
        starBtn.title = isFav ? "Remove from Favorites" : "Pin to Favorites";
        starBtn.setAttribute("aria-label", starBtn.title);
        end.append(starBtn);

        chip.append(copy, end);
        grid.append(chip);
      }

      secEl.append(grid);
      canvasEl.append(secEl);
    }

    if (truncated) {
      const remaining = totalMatches - visibleEntries.length;
      const moreBtn = make("button", "pp-ls-more-btn", `Show more (${remaining} remaining)`);
      moreBtn.type = "button";
      moreBtn.dataset.lsShowMore = "true";
      canvasEl.append(moreBtn);
    }

    if (activeIndex < 0 || activeIndex >= visibleEntries.length) {
      activeIndex = visibleEntries.length ? 0 : -1;
    }
    syncActiveChip();
    return { matchedDomainCounts, matchedFolderCounts };
  }

  function renderAll() {
    const pinned = loadPinned();
    let recents = [];
    try {
      recents = usageStore().libraryRecent(24);
    } catch { /* recents are optional */ }
    const inPromptPaths = extractPromptLibraryPaths(editor.value || "");
    // Render stage first when searching so we can feed per-folder match counts into the tree.
    const stageCounts = renderStage(pinned, recents, inPromptPaths);
    renderTree(pinned, recents, inPromptPaths, stageCounts.matchedDomainCounts, stageCounts.matchedFolderCounts);
    syncSessionChrome();
  }

  function positionPopover() {
    if (closed) return;
    let ax = anchorPoint?.x;
    let ay = anchorPoint?.y;
    let lineH = 18;
    if ((!Number.isFinite(ax) || !Number.isFinite(ay)) && typeof callbacks.getCaretCoords === "function") {
      const coords = callbacks.getCaretCoords(editor, Math.min(fragment.anchor ?? fragment.end, (editor.value || "").length));
      ax = coords?.left;
      ay = coords?.top;
      lineH = coords?.lineHeight || 18;
    }
    if (!Number.isFinite(ax) || !Number.isFinite(ay)) {
      const rect = editor.getBoundingClientRect();
      ax = rect.left + 20;
      ay = rect.top + 28;
    }
    const pad = 12;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const targetH = compactMode ? 464 : 568;
    const belowTop = ay + lineH + 8;
    const roomBelow = vh - belowTop - pad;
    const roomAbove = ay - 8 - pad;
    const placeBelow = roomBelow >= Math.min(targetH, 320) || roomBelow >= roomAbove;
    const availableV = Math.max(260, placeBelow ? roomBelow : roomAbove);
    const maxH = Math.min(targetH, Math.max(260, Math.min(availableV, vh - pad * 2)));

    const decl = presentation.declaration(popover, { portal: true });
    decl?.setProperty("--pp-ls-max-h", `${Math.round(maxH)}px`);

    const rect = popover.getBoundingClientRect();
    const pw = rect.width || (compactMode ? 436 : 744);
    const ph = Math.min(rect.height || maxH, maxH);

    const desiredLeft = ax - Math.min(120, pw * 0.18);
    const left = Math.max(pad, Math.min(desiredLeft, vw - pw - pad));
    const rawTop = placeBelow ? belowTop : ay - ph - 8;
    const top = Math.max(pad, Math.min(rawTop, vh - ph - pad));

    decl?.setProperty("--pp-ls-left", `${Math.round(left)}px`);
    decl?.setProperty("--pp-ls-top", `${Math.round(top)}px`);
  }

  function recordLibraryCommit(item) {
    if (!item?.path) return;
    if (typeof callbacks.onCommit === "function") {
      callbacks.onCommit({
        value: item.path,
        label: item.path,
        kind: item.isRecipe ? "recipe" : "library",
        insertMode: "library",
      });
    } else {
      try { usageStore().recordLibrary(item.path); } catch { /* recents are optional */ }
    }
  }

  function commitRawText(textToInsert, { keepOpen = false, recordItem = null, allowRecipeHook = false } = {}) {
    if (closed) return;
    const clean = String(textToInsert || "").trim();
    if (!clean) return;
    if (editor.readOnly || editor.disabled || editor.getAttribute("aria-readonly") === "true") {
      close({ restoreFocus: false });
      return;
    }

    const shouldStack = keepOpen || stackMode;
    const keepFilterFocus = shouldStack && (document.activeElement === filterInput || document.activeElement === peekFilterInput);
    const source = editor.value || "";

    if (allowRecipeHook && recordItem && !shouldStack && !hasReplacedFragment && editor.__ppRecipeInsert) {
      const start = Math.max(0, Math.min(source.length, fragment.start));
      const end = Math.max(start, Math.min(source.length, fragment.end));
      if (editor.__ppRecipeInsert(recordItem.path, {
        source,
        start,
        end,
        fallback: clean,
        committed: () => recordLibraryCommit(recordItem),
      })) {
        close({ restoreFocus: true });
        return;
      }
    }

    let nextText;
    let nextCaret;

    if (!hasReplacedFragment && fragment.kind === "wildcard") {
      const start = Math.max(0, Math.min(source.length, fragment.start));
      const end = Math.max(start, Math.min(source.length, fragment.end));
      nextText = source.slice(0, start) + clean + source.slice(end);
      nextCaret = start + clean.length;
      hasReplacedFragment = true;
      anchorEnd = nextCaret;
    } else {
      const insertAt = hasReplacedFragment
        ? Math.max(0, Math.min(source.length, anchorEnd))
        : Math.max(0, Math.min(source.length, editor.selectionEnd ?? anchorEnd));
      const result = appendWildcardAdjacent(source, insertAt, clean);
      nextText = result.text;
      nextCaret = result.insertEnd;
      anchorEnd = result.nextAnchorEnd;
      hasReplacedFragment = true;
    }

    callbacks.suppressNextInput?.(editor, { keepStudio: shouldStack });
    editor.value = nextText;
    editor.setSelectionRange?.(nextCaret, nextCaret);
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    callbacks.suppressNextInput?.(null);
    if (recordItem) recordLibraryCommit(recordItem);

    if (shouldStack) {
      stackMode = true;
      addedInSession.push(clean.length > 42 ? `${clean.slice(0, 39)}\u2026` : clean);
      syncHeader();
      renderAll();
      if (!keepFilterFocus) editor.focus({ preventScroll: true });
    } else {
      close({ restoreFocus: true });
    }
  }

  function commitEntry(index, { keepOpen = false } = {}) {
    const item = visibleEntries[index];
    if (!item) return;
    const token = formatWildcardInsertion(item.path, { modifier: selectedModifier, weight: selectedWeight });
    commitRawText(token, {
      keepOpen,
      recordItem: item,
      allowRecipeHook: !selectedModifier && Math.abs(selectedWeight - 1) < 0.005,
    });
  }

  async function bakeRandomLineFor(item, { keepOpen = false } = {}) {
    if (!item) return;
    const lines = await fetchWildcardAllLines(item.path);
    if (closed) return;
    if (!lines.length) {
      notify("info", "Empty wildcard", `"${item.path}" has no lines to roll.`);
      return;
    }
    const pick = lines[Math.floor(Math.random() * lines.length)];
    const formatted = formatInlineChoiceFromLines([pick], { weight: selectedWeight });
    commitRawText(formatted, { keepOpen, recordItem: item });
  }

  function activeGridColumns() {
    const activeChip = canvasEl.querySelector(`.pp-ls-chip[data-ls-index="${activeIndex}"]`);
    const grid = activeChip?.closest(".pp-ls-chip-grid");
    if (!grid || typeof getComputedStyle !== "function") return 1;
    const cols = getComputedStyle(grid).gridTemplateColumns;
    if (!cols) return 1;
    const count = cols.split(/\s+/).filter(Boolean).length;
    return Math.max(1, count);
  }

  function stepSelection(delta) {
    if (!visibleEntries.length) return false;
    const count = visibleEntries.length;
    activeIndex = activeIndex < 0
      ? (delta > 0 ? 0 : count - 1)
      : (activeIndex + delta + count) % count;
    syncActiveChip();
    return true;
  }

  function handleEditorKeyDown(event) {
    if (closed) return false;
    if (event.isComposing || event.keyCode === 229) return false;
    if (isComfyQueueShortcut(event)) {
      close({ restoreFocus: false });
      return false;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      event.stopPropagation();
      adjustWeight(event.key === "ArrowUp" ? 0.05 : -0.05);
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (peekOpen) {
        peekOpen = false;
        syncHeader();
      } else {
        close({ restoreFocus: true });
      }
      return true;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!visibleEntries.length) return false;
      event.preventDefault();
      event.stopPropagation();
      const stride = event.altKey ? 1 : activeGridColumns();
      stepSelection(event.key === "ArrowDown" ? stride : -stride);
      return true;
    }
    if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && (!fragment.query || event.altKey)) {
      if (!visibleEntries.length) return false;
      event.preventDefault();
      event.stopPropagation();
      stepSelection(event.key === "ArrowRight" ? 1 : -1);
      return true;
    }
    if ((event.key === "Home" || event.key === "End") && !fragment.query) {
      if (!visibleEntries.length) return false;
      event.preventDefault();
      event.stopPropagation();
      activeIndex = event.key === "Home" ? 0 : visibleEntries.length - 1;
      syncActiveChip();
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      if (!visibleEntries.length || activeIndex < 0) return false;
      event.preventDefault();
      event.stopPropagation();
      commitEntry(activeIndex, { keepOpen: event.shiftKey && event.key === "Enter" });
      return true;
    }
    return false;
  }

  // ---- Interactions inside Studio ----
  popover.addEventListener("mousedown", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target === filterInput || target === peekFilterInput) {
      event.stopPropagation();
      return;
    }
    if (event.button === 2 && target.closest(".pp-ls-chip")) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.button !== 0) return;

    if (target.closest("[data-ls-close]")) {
      close({ restoreFocus: true });
      return;
    }
    if (target.closest("[data-ls-toggle-composer]")) {
      composerOpen = !composerOpen;
      syncHeader();
      positionPopover();
      return;
    }
    const modeBtn = target.closest("[data-ls-mode]");
    if (modeBtn) {
      selectedModifier = modeBtn.dataset.lsMode || "";
      syncHeader();
      updatePreviewBarFor(visibleEntries[activeIndex] || null);
      if (!effectiveQuery()) renderStage(loadPinned(), usageStore().libraryRecent(24), extractPromptLibraryPaths(editor.value || ""));
      return;
    }
    const weightDeltaBtn = target.closest("[data-ls-weight-delta]");
    if (weightDeltaBtn) {
      adjustWeight(Number(weightDeltaBtn.dataset.lsWeightDelta) || 0);
      return;
    }
    if (target.closest("[data-ls-weight-reset]")) {
      selectedWeight = 1;
      syncHeader();
      updatePreviewBarFor(visibleEntries[activeIndex] || null);
      return;
    }
    if (target.closest("[data-ls-toggle-compact]")) {
      compactMode = !compactMode;
      writePref("libraryStudioCompact", compactMode);
      syncHeader();
      positionPopover();
      return;
    }
    if (target.closest("[data-ls-toggle-stack]")) {
      stackMode = !stackMode;
      syncHeader();
      return;
    }
    if (target.closest("[data-ls-toggle-images]")) {
      const latest = loadTheme();
      latest.autocompletePreviews = latest.autocompletePreviews === false;
      saveTheme(latest);
      syncHeader();
      renderAll();
      return;
    }
    if (target.closest("[data-ls-cycle-sort]")) {
      const nextIdx = (SORT_CYCLE.indexOf(sortMode) + 1) % SORT_CYCLE.length;
      sortMode = SORT_CYCLE[nextIdx];
      writePref("libraryStudioSort", sortMode);
      syncHeader();
      activeIndex = 0;
      canvasEl.scrollTop = 0;
      renderAll();
      return;
    }
    if (target.closest("[data-ls-toggle-card-view]")) {
      cardView = cardView === "gallery" ? "chips" : "gallery";
      writePref("libraryStudioCardView", cardView);
      syncHeader();
      return;
    }
    if (target.closest("[data-ls-switch-classic]")) {
      const switchCb = callbacks.onSwitchToClassic;
      const latest = loadTheme();
      latest.libraryStudioAutocomplete = false;
      saveTheme(latest);
      close({ restoreFocus: true });
      switchCb?.();
      return;
    }
    if (target.closest("[data-ls-clear-filter]")) {
      localFilterQuery = "";
      filterInput.value = "";
      searchScope = null;
      renderLimit = INITIAL_RENDER_LIMIT;
      activeIndex = 0;
      renderAll();
      filterInput.focus({ preventScroll: true });
      return;
    }
    if (target.closest("[data-ls-clear-scope]")) {
      searchScope = null;
      renderLimit = INITIAL_RENDER_LIMIT;
      activeIndex = 0;
      renderAll();
      return;
    }
    if (target.closest("[data-ls-pool-folder]")) {
      const globPath = poolFolderBtn.dataset.lsGlobPath;
      if (globPath) {
        const token = formatWildcardInsertion(globPath, { modifier: selectedModifier, weight: selectedWeight });
        commitRawText(token, { keepOpen: event.shiftKey });
      }
      return;
    }
    if (target.closest("[data-ls-clear-recents]")) {
      try {
        usageStore().clearAutocompleteRecent();
        callbacks.onRecentsChanged?.();
      } catch { /* recents are optional */ }
      renderAll();
      return;
    }
    if (target.closest("[data-ls-show-more]")) {
      renderLimit += RENDER_STEP;
      renderAll();
      return;
    }
    if (target.closest("[data-ls-bake-random]")) {
      const item = visibleEntries[activeIndex];
      if (item) bakeRandomLineFor(item, { keepOpen: event.shiftKey });
      return;
    }
    if (target.closest("[data-ls-toggle-peek]")) {
      peekOpen = !peekOpen;
      syncHeader();
      if (peekOpen) loadPeekForActiveItem();
      return;
    }
    if (target.closest("[data-ls-peek-close]")) {
      peekOpen = false;
      syncHeader();
      return;
    }
    if (target.closest("[data-ls-peek-roll]")) {
      if (peekLines.length) {
        peekHighlightIdx = Math.floor(Math.random() * peekLines.length);
        renderPeekDrawer();
      }
      return;
    }
    if (target.closest("[data-ls-peek-insert-choice]")) {
      const picked = [...peekSelectedLines].sort((a, b) => a - b).map((i) => peekLines[i]).filter(Boolean);
      const expr = formatInlineChoiceFromLines(picked, { modifier: selectedModifier, weight: selectedWeight });
      const item = visibleEntries[activeIndex] || null;
      peekSelectedLines.clear();
      commitRawText(expr, { keepOpen: event.shiftKey, recordItem: item });
      return;
    }

    const peekCheckBtn = target.closest("[data-ls-peek-check]");
    if (peekCheckBtn) {
      const idx = Number(peekCheckBtn.dataset.lsPeekCheck);
      if (Number.isFinite(idx)) {
        if (peekSelectedLines.has(idx)) peekSelectedLines.delete(idx);
        else peekSelectedLines.add(idx);
        renderPeekDrawer();
      }
      return;
    }
    const peekRow = target.closest("[data-ls-peek-line-idx]");
    if (peekRow) {
      const idx = Number(peekRow.dataset.lsPeekLineIdx);
      const text = peekLines[idx];
      if (text) {
        const expr = formatInlineChoiceFromLines([text], { weight: selectedWeight });
        commitRawText(expr, { keepOpen: event.shiftKey, recordItem: visibleEntries[activeIndex] || null });
      }
      return;
    }

    const starBtn = target.closest("[data-ls-star]");
    if (starBtn) {
      const path = starBtn.dataset.lsStar;
      if (path) {
        const pinned = loadPinned();
        if (pinned.has(path)) pinned.delete(path);
        else pinned.add(path);
        savePinned(pinned);
        renderAll();
      }
      return;
    }

    const domainBtn = target.closest("[data-ls-domain-toggle]");
    if (domainBtn) {
      const domId = domainBtn.dataset.lsDomainToggle;
      const label = domainBtn.dataset.lsNavLabel || domId;
      if (expandedDomains.has(domId)) expandedDomains.delete(domId);
      else expandedDomains.add(domId);
      renderLimit = INITIAL_RENDER_LIMIT;
      if (effectiveQuery()) {
        searchScope = searchScope?.source === "domain" && searchScope.id === domId
          ? null
          : { source: "domain", id: domId, label };
      } else {
        activeView = { source: "domain", id: domId, label, category: domId };
      }
      activeIndex = 0;
      canvasEl.scrollTop = 0;
      renderAll();
      return;
    }

    const navBtn = target.closest("[data-ls-nav-source]");
    if (navBtn) {
      const src = navBtn.dataset.lsNavSource;
      const id = navBtn.dataset.lsNavId;
      const label = navBtn.dataset.lsNavLabel || id;
      renderLimit = INITIAL_RENDER_LIMIT;
      if (effectiveQuery() && (src === "domain" || src === "folder")) {
        searchScope = searchScope?.source === src && searchScope.id === id
          ? null
          : { source: src, id, label };
      } else {
        localFilterQuery = "";
        filterInput.value = "";
        searchScope = null;
        activeView = {
          source: src,
          id,
          label,
          category: src === "recipes" ? "RECIPES" : (src === "domain" || src === "folder" ? id : "misc"),
        };
      }
      activeIndex = 0;
      canvasEl.scrollTop = 0;
      renderAll();
      return;
    }

    const chip = target.closest(".pp-ls-chip");
    if (!chip) return;
    const idx = Number(chip.dataset.lsIndex);
    if (!Number.isFinite(idx)) return;
    commitEntry(idx, { keepOpen: event.shiftKey });
  });

  popover.addEventListener("mouseover", (event) => {
    const chip = event.target instanceof Element ? event.target.closest(".pp-ls-chip") : null;
    if (!chip) {
      hideHoverPreview();
      return;
    }
    const idx = Number(chip.dataset.lsIndex);
    if (Number.isFinite(idx) && idx !== activeIndex) {
      activeIndex = idx;
      syncActiveChip();
    }
    if (chip.dataset.lsThumbUrl) {
      scheduleHoverPreview(chip, chip.dataset.lsThumbUrl);
    } else {
      hideHoverPreview();
    }
  });

  popover.addEventListener("mouseleave", hideHoverPreview);

  popover.addEventListener("contextmenu", async (event) => {
    const chip = event.target instanceof Element ? event.target.closest(".pp-ls-chip") : null;
    if (!chip) return;
    const idx = Number(chip.dataset.lsIndex);
    const item = visibleEntries[idx];
    if (!item) return;
    event.preventDefault();
    event.stopPropagation();
    hideHoverPreview();

    const seq = ++ctxRequestSeq;
    try {
      const { openCtxMenu } = await import("./context_menu.js");
      if (closed || seq !== ctxRequestSeq || !editor.isConnected) return;
      const pinned = loadPinned();
      const isFav = pinned.has(item.path);
      const token = formatWildcardInsertion(item.path, { modifier: selectedModifier, weight: selectedWeight });
      const actions = [
        {
          label: "Insert wildcard",
          icon: "plus",
          group: "insert",
          onSelect: () => commitEntry(idx, { keepOpen: false }),
        },
        {
          label: "Insert & keep Studio open",
          icon: "layers",
          group: "insert",
          onSelect: () => commitEntry(idx, { keepOpen: true }),
        },
        {
          label: "Bake one random line",
          icon: "dice",
          group: "insert",
          onSelect: () => bakeRandomLineFor(item, { keepOpen: false }),
        },
        {
          label: "Peek & pick lines\u2026",
          icon: "search",
          group: "insert",
          onSelect: () => {
            activeIndex = idx;
            syncActiveChip();
            peekOpen = true;
            syncHeader();
            loadPeekForActiveItem();
          },
        },
        {
          label: "Copy wildcard reference",
          icon: "copy",
          group: "clipboard",
          onSelect: () => navigator.clipboard?.writeText(token),
        },
        {
          label: isFav ? "Remove from Favorites" : "Pin to Favorites",
          icon: "star",
          group: "library",
          onSelect: () => {
            const next = loadPinned();
            if (next.has(item.path)) next.delete(item.path);
            else next.add(item.path);
            savePinned(next);
            if (!closed) renderAll();
          },
        },
      ];
      const thumbnails = await loadThumbMap().catch(() => null);
      if (closed || seq !== ctxRequestSeq || !editor.isConnected) return;
      if (thumbnails) {
        actions.push(
          ...libraryThumbnailActions(item.path, {
            hasThumbnail: !!thumbnails[item.path],
            editable: Object.hasOwn(thumbnails, item.path),
            isActive: () => editor.isConnected,
          }),
        );
      }
      openCtxMenu(event.clientX, event.clientY, actions, { scope });
    } catch (error) {
      if (editor.isConnected) {
        notify("error", "Library actions unavailable", error?.message || String(error));
      }
    }
  });

  popover.addEventListener("wheel", (event) => {
    event.stopPropagation();
  }, { passive: true });

  filterInput.addEventListener("input", () => {
    localFilterQuery = filterInput.value || "";
    if (!localFilterQuery.trim()) searchScope = null;
    renderLimit = INITIAL_RENDER_LIMIT;
    activeIndex = 0;
    canvasEl.scrollTop = 0;
    renderAll();
  });

  filterInput.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (isComfyQueueShortcut(event)) {
      close({ restoreFocus: false });
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      event.stopPropagation();
      adjustWeight(event.key === "ArrowUp" ? 0.05 : -0.05);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (localFilterQuery) {
        localFilterQuery = "";
        filterInput.value = "";
        searchScope = null;
        renderLimit = INITIAL_RENDER_LIMIT;
        activeIndex = 0;
        renderAll();
      } else if (peekOpen) {
        peekOpen = false;
        syncHeader();
      } else {
        close({ restoreFocus: true });
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (visibleEntries.length) {
        event.preventDefault();
        event.stopPropagation();
        const stride = activeGridColumns();
        stepSelection(event.key === "ArrowDown" ? stride : -stride);
      }
      return;
    }
    if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && !localFilterQuery) {
      if (visibleEntries.length) {
        event.preventDefault();
        event.stopPropagation();
        stepSelection(event.key === "ArrowRight" ? 1 : -1);
      }
      return;
    }
    if ((event.key === "Enter" || event.key === "Tab") && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (activeIndex >= 0 && visibleEntries[activeIndex]) {
        event.preventDefault();
        event.stopPropagation();
        commitEntry(activeIndex, { keepOpen: event.shiftKey && event.key === "Enter" });
      }
    }
  });

  peekFilterInput.addEventListener("input", () => {
    peekFilter = peekFilterInput.value || "";
    renderPeekDrawer();
  });

  peekFilterInput.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (peekFilter) {
        peekFilter = "";
        peekFilterInput.value = "";
        renderPeekDrawer();
      } else {
        peekOpen = false;
        syncHeader();
      }
    }
  });

  popover.addEventListener("keydown", (event) => {
    if (event.target === filterInput || event.target === peekFilterInput) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (peekOpen) {
        peekOpen = false;
        syncHeader();
      } else {
        close({ restoreFocus: true });
      }
    }
  });

  function handleDocMouseDown(event) {
    if (closed) return;
    const target = event.target;
    if (popover.contains(target) || target === editor || editor.contains?.(target)) return;
    if (target instanceof Element && target.closest(".wg-ctx-menu")) return;
    close({ restoreFocus: false });
  }

  function handleViewportChange(event) {
    if (closed) return;
    hideHoverPreview();
    if (event.target instanceof Node && popover.contains(event.target)) return;
    if (event.type === "resize") close({ restoreFocus: false });
    else positionPopover();
  }

  function updateFragment(nextFragment, nextCallbacks = {}) {
    if (closed) return;
    const prevMod = fragment.modifier;
    fragment = { ...nextFragment };
    anchorEnd = fragment.end;
    callbacks = { ...callbacks, ...nextCallbacks };
    if (fragment.modifier !== prevMod) {
      selectedModifier = fragment.modifier || "";
    }
    localFilterQuery = "";
    filterInput.value = "";
    searchScope = null;
    renderLimit = INITIAL_RENDER_LIMIT;
    activeIndex = 0;
    canvasEl.scrollTop = 0;
    syncHeader();
    renderAll();
    positionPopover();
  }

  function reloadCatalog() {
    if (closed) return;
    Promise.all([loadLibraryCatalog(), loadThumbMap()])
      .then(([freshItems, freshThumbs]) => {
        if (closed) return;
        items = freshItems.slice();
        thumbMap = freshThumbs || {};
        renderAll();
        if (peekOpen) loadPeekForActiveItem();
      })
      .catch(() => { /* keep showing previous snapshot on transient failure */ });
  }

  function close({ restoreFocus = false } = {}) {
    if (closed) return;
    closed = true;
    clearTimeout(previewTimer);
    hideHoverPreview();
    document.removeEventListener("mousedown", handleDocMouseDown, true);
    document.removeEventListener("scroll", handleViewportChange, true);
    window.removeEventListener("resize", handleViewportChange);
    cleanupKeys();
    cleanupTheme();
    cleanupPins();
    presentation.cleanup();
    popover.remove();
    if (activeStudio?.popover === popover) activeStudio = null;
    if (restoreFocus && editor.isConnected) {
      editor.focus({ preventScroll: true });
    }
  }

  document.addEventListener("mousedown", handleDocMouseDown, true);
  document.addEventListener("scroll", handleViewportChange, true);
  window.addEventListener("resize", handleViewportChange);

  syncHeader();
  renderAll();

  const instance = {
    popover,
    editor,
    get fragment() { return fragment; },
    get hasReplacedFragment() { return hasReplacedFragment; },
    updateFragment,
    reloadCatalog,
    handleEditorKeyDown,
    close,
  };
  activeStudio = instance;
  positionPopover();

  // Lazily hydrate thumbnails if not yet cached.
  if (!cachedThumbMap && loadTheme().autocompletePreviews !== false) {
    loadThumbMap().then((map) => {
      if (closed) return;
      thumbMap = map || {};
      if (Object.keys(thumbMap).length) {
        renderStage(loadPinned(), usageStore().libraryRecent(24), extractPromptLibraryPaths(editor.value || ""));
      }
    });
  }

  return instance;
}

export { libraryStudioSettings };
