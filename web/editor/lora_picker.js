import { VirtualCollectionManager } from "../library/virtual_collection.js";
import { selectVisualIndex, visualItemRect, visualNeighborIndex } from "../library/visual_collection.js";
import { SIDEBAR_ASPECT_RATIOS, resolveSidebarGrid, sidebarLayoutMetrics } from "./sidebar_layout.js";
import { PresentationScope, captureSidebarFocus, restoreSidebarFocus } from "./sidebar_presentation.js";
import { loadSidebarDisplay, loadTheme, saveTheme } from "./preferences.js";
import { openCtxMenu } from "./context_menu.js";
import { colorForLora, customColorForLora, textColorForLora, loraIdentity } from "./lora_colors.js";
import { sanitizeHexColor } from "./text_utils.js";
import { onPromptPaletteAppearanceChanged, svgIcon } from "../prompt_palette_shared.js";
import { API } from "../prompt_palette_api.js";
import { createLoraPreviews, loraPreviewOptions } from "./lora_preview.js";
import { readEditorPreference, writeEditorPreference, STORAGE_KEY, resetPromptPaletteStateCacheForTests } from "../prompt_palette_state.js";
import {
  normalizeFolderPath,
  normalizeFavoriteFolders,
  loraFolderPath,
  folderMatchesTarget,
  matchesFavoriteFolders,
  reconcileFavoriteFolders,
  toggleFavoriteFolder,
  readFavoriteFoldersFromPreference,
} from "./lora_fave_folders.js";
import {
  cleanLoraPath,
  loraShortTitle,
  buildDuplicateIndex,
  findSimilarLoras,
  buildLoraFolderTree,
  collectBaseModelFacets,
  formatStrengthBadge,
  parseSweepSteps,
  filterAndSortLoras,
} from "./lora_workspace_model.js";
import {
  buildLoraExpression,
  parseLoraStrengths,
  missingLoraTriggers,
  formatLoraTag,
  loraAt,
  loraTags,
  standaloneLoraTags,
  LORA_DOCK_HEADER_RE,
  dockLoraText,
  splitLoraDock,
  sameLoraIdentity,
  extractSpatialBoxLoras,
  updateSpatialBoxLoraInPrompt,
  removeSpatialBoxLoraInPrompt,
  clearAllSpatialBoxLorasInPrompt,
  reorderStandaloneLoraTag,
} from "../engine/lora_tags.js";

const VIEW_OPTIONS = [["gallery", "Gallery"], ["masonry", "Masonry"], ["filmstrip", "Filmstrip"], ["list", "List"]];
const ASPECT_OPTIONS = [["natural", "Natural"], ["square", "1:1"], ["portrait", "3:4"], ["tall", "2:3"], ["landscape", "4:3"], ["wide", "16:9"]];
const SORT_OPTIONS = [
  ["name-asc", "Name (A → Z)"],
  ["name-desc", "Name (Z → A)"],
  ["folder", "Folder / Path"],
  ["favs", "Favorites first"],
  ["active", "Active first"],
  ["triggers", "Most triggers"],
];
const AUDITION_PRESETS = [
  { label: "Subtle 0.35", m: 0.35, c: 0.35, sweep: "", mode: "stack", off: false },
  { label: "Balanced 0.70", m: 0.70, c: 0.70, sweep: "", mode: "stack", off: false },
  { label: "Full 1.00", m: 1.00, c: 1.00, sweep: "", mode: "stack", off: false },
  { label: "Punchy 1.25", m: 1.25, c: 1.25, sweep: "", mode: "stack", off: false },
  { label: "A/B (0 / 0.8)", m: 0.80, c: 0.80, sweep: "0.8", mode: "cycle", off: true },
  { label: "3-Step", m: 1.00, c: 1.00, sweep: "0.4, 0.7, 1.0", mode: "cycle", off: false },
  { label: "5-Step Sweep", m: 1.00, c: 1.00, sweep: "0.2, 0.4, 0.6, 0.8, 1.0", mode: "cycle", off: false },
];

const mutedByEditor = new WeakMap();
const catalogPreferencesChanged = new EventTarget();

const make = (tag, cls = "", text = "") => {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text) el.textContent = text;
  return el;
};

const button = (text, fn, cls = "wg-button", icon = "") => {
  const b = make("button", cls);
  b.type = "button";
  if (icon) {
    b.innerHTML = svgIcon(icon, 12);
    if (text) b.append(make("span", "", text));
  } else {
    b.textContent = text;
  }
  if (fn) b.addEventListener("click", fn);
  return b;
};

function field(label, input, cls = "pp-tool-field pp-lora-field") {
  if (!input.hasAttribute("aria-label")) input.setAttribute("aria-label", label);
  const el = make("label", cls);
  el.append(make("span", "pp-lora-field-label", label), input);
  return el;
}

function select(options, value, cls = "pp-lora-select") {
  const el = make("select", cls);
  for (const [key, label] of options) {
    const o = make("option", "", label);
    o.value = key;
    el.append(o);
  }
  el.value = value;
  return el;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function compactCount(value) {
  if (!Number.isFinite(value) || value <= 0) return "";
  return value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : value >= 1e3 ? `${(value / 1e3).toFixed(1)}k` : String(Math.round(value));
}

function safely(label, fn) {
  try { fn(); } catch (error) { console.warn(`[Prompt Palette] LoraPal: "${label}" could not render`, error); }
}

function sliderPercent(value, min, max) {
  const clamped = Math.max(min, Math.min(max, Number(value) || 0));
  return `${(((clamped - min) / (max - min)) * 100).toFixed(1)}%`;
}

export function createLoraPicker({
  host,
  editor,
  context,
  snapshot,
  guard,
  close,
  message,
  keepOpen = false,
  applied = () => {},
  variation = null,
  draft = null,
  sidebar = null,
}) {
  const initialCursorTag = loraAt(snapshot.source, snapshot.start);
  let names = [];
  let folders = [];
  let duplicateIndex = { duplicateNames: new Set(), groups: new Map() };
  let folderTree = { rootDirectCount: 0, totalCount: 0, children: [] };
  const collapsedFolders = new Set();

  // Strictly separated interaction states:
  // 1) Browsing: focusedLoraName (keyboard focus)
  // 2) Inspecting: inspectedName (contextual inspector, never mutates prompt or opens Audition)
  // 3) Batch selecting: batchSelected (explicit multi-select via checkbox / Ctrl+Click / Shift+Click / Space)
  // 4) Auditioning: auditionNames + auditionReplaceTag (intentional lab workflow)
  // 5) Swapping: swapTag (explicit replacement of a single active LoRA)
  let focusedLoraName = "";
  let inspectedName = draft?.inspectedName || (initialCursorTag ? initialCursorTag.name : "");
  let lastBatchAnchor = -1;
  const batchSelected = new Set(Array.isArray(draft?.batchNames) ? draft.batchNames : []);

  let auditionNames = new Set(
    variation != null && initialCursorTag
      ? [initialCursorTag.name]
      : (Array.isArray(draft?.auditionNames) ? draft.auditionNames : [])
  );
  let auditionReplaceTag = variation != null && initialCursorTag ? initialCursorTag : null;
  let auditionBaseline = auditionReplaceTag ? { model: auditionReplaceTag.model, clip: auditionReplaceTag.clip } : null;
  let auditionReturnPane = "inspector";
  let swapTag = null;

  let undoRecord = null;
  let dead = false;
  let active = true;
  let pending = null;
  let revision = 0;
  let inspectorRevision = 0;
  let loaded = false;
  let loadError = "";
  let lastMatchCount = 0;
  let lastRenderedMode = null;
  let lastRenderedImages = null;
  let searchRevision = 0;
  let searchTimer = 0;
  let copyTimer = 0;
  let activeInspectorMeta = null;

  const metadataPending = new Set();
  const metadataCache = new Map();
  const metadataInflight = new Map();
  const metadataResolvers = new Map();
  if (!mutedByEditor.has(editor)) mutedByEditor.set(editor, new Map());
  const mutedStrengths = mutedByEditor.get(editor);

  // Preferences
  const stored = readEditorPreference("lora-picker", {});
  const prefs = {
    images: stored?.previewControlVersion === 1 ? stored.images !== false : true,
    favorites: Array.isArray(stored?.favorites) ? stored.favorites.filter(v => typeof v === "string").slice(0, 512) : [],
    favoriteFolders: readFavoriteFoldersFromPreference(stored),
    viewMode: VIEW_OPTIONS.some(([key]) => key === readEditorPreference("loraViewMode")) ? readEditorPreference("loraViewMode") : "gallery",
    cardSize: Math.max(80, Math.min(240, Number(readEditorPreference("loraCardSize", 148)) || 148)),
    aspect: ASPECT_OPTIONS.some(([key]) => key === stored?.aspect) ? stored.aspect : "portrait",
    motion: stored?.motion !== false,
    fit: stored?.fit === "contain" ? "contain" : "cover",
    railOpen: stored?.railOpen !== false,
    inspectorOpen: stored?.inspectorOpen !== false,
  };
  const favorites = new Set(prefs.favorites);
  const favoriteFolders = new Set(prefs.favoriteFolders);

  let activeFilter = "all";
  let selectedFolder = "all";
  let baseModelFilter = "all";
  let activeSort = SORT_OPTIONS.some(([key]) => key === stored?.sort) ? stored.sort : "name-asc";

  // Workspace view states
  let rightPaneTab = variation != null ? "audition" : (draft?.rightPaneTab || "inspector");
  let compactTab = variation != null ? "audition" : (draft?.compactTab || "library");
  let navDrawerOpen = false;
  let isWideLayout = false;

  host.classList.add("pp-lora-picker", "pp-lp-studio");
  host.dataset.host = sidebar ? "sidebar" : "sidecar";
  const ownScope = sidebar?.presentation ? null : new PresentationScope(host);
  const presentation = sidebar?.presentation || ownScope;

  const isReadOnlyEditor = () => Boolean(editor.readOnly || editor.disabled || editor.getAttribute("aria-readonly") === "true");
  const identity = name => cleanLoraPath(name);
  const shortName = name => loraShortTitle(name);
  const catalogName = name => {
    const normalized = identity(name);
    const exact = names.find(n => identity(n) === normalized);
    if (exact) return exact;
    const matches = names.filter(n => identity(n).replace(/\.[^./]+$/, "") === normalized);
    return matches.length === 1 ? matches[0] : name;
  };

  function ensureEditable() {
    guard();
    if (isReadOnlyEditor()) throw new Error("This editor is read-only.");
  }

  const persist = () => {
    const prev = readEditorPreference("lora-picker", {});
    const base = prev && typeof prev === "object" && !Array.isArray(prev) ? prev : {};
    const nextFavoriteFolders = normalizeFavoriteFolders(favoriteFolders);
    if (sidebar) {
      writeEditorPreference("lora-picker", {
        ...base,
        previewControlVersion: 1,
        motion: prefs.motion,
        sort: activeSort,
        favorites: [...favorites].slice(0, 512),
        favoriteFolders: nextFavoriteFolders,
      });
    } else {
      writeEditorPreference("lora-picker", {
        ...base,
        previewControlVersion: 1,
        images: prefs.images,
        motion: prefs.motion,
        fit: prefs.fit,
        aspect: prefs.aspect,
        sort: activeSort,
        railOpen: prefs.railOpen,
        inspectorOpen: prefs.inspectorOpen,
        favorites: [...favorites].slice(0, 512),
        favoriteFolders: nextFavoriteFolders,
      });
      writeEditorPreference("loraViewMode", prefs.viewMode);
      writeEditorPreference("loraCardSize", prefs.cardSize);
    }
    catalogPreferencesChanged.dispatchEvent(new CustomEvent("change", { detail: host }));
  };

  // =========================================================================
  // Preview & Virtual Collection Plumbing
  // =========================================================================
  const list = make("div", "pp-lora-list pp-lp-list");
  list.tabIndex = -1;
  list.setAttribute("aria-label", "Local LoRA files");
  let collection = null;
  const virtual = new VirtualCollectionManager(list, { onVisibleCount: () => previews.pruneDetached() });

  const previewUrl = (name, options) => API.loraPreviewUrl(catalogName(name), options);
  const probePreview = async (name, options) => {
    const key = catalogName(name);
    const cached = metadataCache.get(key);
    if (cached?.has_preview != null) return cached;
    const inflight = metadataInflight.get(key);
    if (inflight) {
      await new Promise((resolve, reject) => {
        if (options?.signal?.aborted) { reject(new DOMException("Aborted", "AbortError")); return; }
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        options?.signal?.addEventListener("abort", onAbort, { once: true });
        inflight.then(() => {
          options?.signal?.removeEventListener("abort", onAbort);
          resolve();
        });
      });
      const populated = metadataCache.get(key);
      if (populated?.has_preview != null) return populated;
    }
    const result = await API.loraPreviewProbe(key, options);
    const meta = (result && !result.error) ? result : { has_preview: false };
    const existing = metadataCache.get(key) || {};
    metadataCache.set(key, { ...existing, ...meta, has_preview: meta.has_preview ?? false });
    return result;
  };

  const previews = createLoraPreviews(previewUrl, {
    root: list,
    rootMargin: "120px",
    canPlay: () => active && prefs.motion !== false,
    onReady: () => { if (!dead && prefs.viewMode === "masonry") virtual.refresh(); },
    onDimensions: (owner, width, height) => {
      if (dead || !collection) return;
      if (owner?.dataset?.loraName != null || list.contains(owner)) {
        collection.notifyMediaDimensions(owner, width, height);
      }
    },
    onMediaError: (owner) => {
      if (dead || !collection) return;
      if (owner?.dataset?.loraName != null || list.contains(owner)) {
        collection.notifyMediaError(owner);
      }
    },
    probe: probePreview,
    customBlob: (name, options) => API.loraPreviewBlob(catalogName(name), options),
    onError: (name, error) => { if (!dead) message(`${shortName(name)}: ${error}`, true); },
  });

  const inspectorPreviews = createLoraPreviews(previewUrl, {
    root: null,
    rootMargin: "120px",
    canPlay: () => active && prefs.motion !== false,
    probe: probePreview,
    customBlob: (name, options) => API.loraPreviewBlob(catalogName(name), options),
    onError: (name, error) => { if (!dead) message(`${shortName(name)}: ${error}`, true); },
  });

  const deckPreviews = createLoraPreviews(previewUrl, {
    root: null,
    rootMargin: "80px",
    canPlay: () => false,
    probe: probePreview,
    customBlob: (name, options) => API.loraPreviewBlob(catalogName(name), options),
    onError: () => {},
  });

  // =========================================================================
  // Top Workspace Navigation Bar
  // =========================================================================
  const topbar = make("nav", "pp-lp-topbar");
  topbar.setAttribute("aria-label", "LoraPal workspace navigation");

  const railToggleBtn = button("", () => {
    if (isWideLayout) {
      prefs.railOpen = !prefs.railOpen;
      persist();
      syncLayoutMode();
    } else {
      navDrawerOpen = !navDrawerOpen;
      syncLayoutMode();
    }
  }, "pp-lp-icon-btn pp-lp-rail-toggle", "sidebar");
  railToggleBtn.title = "Toggle folders & filters rail";
  railToggleBtn.setAttribute("aria-label", "Toggle folders and filters rail");

  const topTabs = make("div", "pp-lp-tabs");
  topTabs.setAttribute("role", "tablist");

  const tabLibrary = make("button", "pp-lp-tab pp-lp-tab-library");
  tabLibrary.type = "button";
  tabLibrary.setAttribute("role", "tab");
  tabLibrary.innerHTML = `${svgIcon("grid", 12)}<span>Library</span>`;
  tabLibrary.title = "Browse LoRA library (Alt+1)";

  const tabInspector = make("button", "pp-lp-tab");
  tabInspector.type = "button";
  tabInspector.setAttribute("role", "tab");
  const inspectorDot = make("span", "pp-lp-tab-dot");
  inspectorDot.hidden = true;
  tabInspector.innerHTML = `${svgIcon("info", 12)}<span>Inspector</span>`;
  tabInspector.append(inspectorDot);
  tabInspector.title = "Contextual LoRA Inspector (Alt+2)";

  const tabDeck = make("button", "pp-lp-tab");
  tabDeck.type = "button";
  tabDeck.setAttribute("role", "tab");
  const deckTabBadge = make("span", "pp-lp-tab-badge", "0");
  tabDeck.innerHTML = `${svgIcon("bolt", 12)}<span>Deck</span>`;
  tabDeck.append(deckTabBadge);
  tabDeck.title = "Active LoRA Deck & Saved Sets (Alt+3)";

  const tabAudition = make("button", "pp-lp-tab");
  tabAudition.type = "button";
  tabAudition.setAttribute("role", "tab");
  const auditionTabBadge = make("span", "pp-lp-tab-badge pp-lp-audition-badge");
  auditionTabBadge.hidden = true;
  tabAudition.innerHTML = `${svgIcon("sparkles", 12)}<span>Audition</span>`;
  tabAudition.append(auditionTabBadge);
  tabAudition.title = "LoRA Audition Lab (Alt+4)";

  const tabSettings = make("button", "pp-lp-tab pp-lp-tab-icon");
  tabSettings.type = "button";
  tabSettings.setAttribute("role", "tab");
  tabSettings.innerHTML = svgIcon("settings", 13);
  tabSettings.title = "LoRA Settings & Shortcuts";
  tabSettings.setAttribute("aria-label", "LoRA Settings");

  topTabs.append(tabLibrary, tabInspector, tabDeck, tabAudition, tabSettings);

  const paneToggleBtn = button("", () => {
    prefs.inspectorOpen = !prefs.inspectorOpen;
    persist();
    syncLayoutMode();
  }, "pp-lp-icon-btn pp-lp-pane-toggle", "panelRight");
  paneToggleBtn.title = "Toggle contextual side panel";
  paneToggleBtn.setAttribute("aria-label", "Toggle contextual side panel");

  const refreshBtn = button("", () => load(true), "pp-lp-icon-btn pp-lp-refresh-btn", "refresh");
  refreshBtn.title = "Rescan local LoRA catalog & previews";
  refreshBtn.setAttribute("aria-label", "Rescan local LoRA catalog");

  const topbarLeft = make("div", "pp-lp-topbar-left");
  topbarLeft.append(railToggleBtn, refreshBtn);
  const topbarRight = make("div", "pp-lp-topbar-right");
  topbarRight.append(topTabs, paneToggleBtn);
  topbar.append(topbarLeft, topbarRight);

  function activatePane(tabName, { ensureOpen = true } = {}) {
    if (tabName === "library") {
      compactTab = "library";
      navDrawerOpen = false;
    } else {
      rightPaneTab = tabName;
      compactTab = tabName;
      navDrawerOpen = false;
      if (isWideLayout && ensureOpen && !prefs.inspectorOpen) {
        prefs.inspectorOpen = true;
        persist();
      }
    }
    syncLayoutMode();
    if (tabName === "library" && loaded) {
      renderList(true);
      virtual.refresh();
    } else if (tabName === "inspector") {
      inspectorPreviews.refreshPlayback();
    }
  }

  tabLibrary.addEventListener("click", () => activatePane("library"));
  tabInspector.addEventListener("click", () => activatePane("inspector"));
  tabDeck.addEventListener("click", () => activatePane("deck"));
  tabAudition.addEventListener("click", () => activatePane("audition"));
  tabSettings.addEventListener("click", () => activatePane("settings"));

  // =========================================================================
  // Contextual Banners: Undo Bar & Swap Mode Bar
  // =========================================================================
  const undoBar = make("div", "pp-lp-banner pp-lp-undo-bar");
  undoBar.hidden = true;
  undoBar.setAttribute("role", "status");
  const undoText = make("span", "pp-lp-banner-text");
  const undoBtn = button("Undo", () => performUndo(), "wg-button pp-lp-banner-btn", "undo");
  const undoDismiss = make("button", "pp-lp-banner-close", "×");
  undoDismiss.type = "button";
  undoDismiss.setAttribute("aria-label", "Dismiss undo notice");
  undoDismiss.addEventListener("click", () => { undoRecord = null; undoBar.hidden = true; });
  undoBar.append(undoText, undoBtn, undoDismiss);

  function recordUndo(previousSource, label) {
    undoRecord = { previousSource, label };
    undoText.textContent = label;
    undoBar.hidden = false;
  }

  function performUndo() {
    if (!undoRecord) return;
    const snap = undoRecord;
    try {
      ensureEditable();
      undoRecord = null;
      undoBar.hidden = true;
      applyToEditor(snap.previousSource, snap.previousSource.length, snap.previousSource.length);
      message("Restored previous LoRA state.");
    } catch (err) {
      message(err.message, true);
    }
  }

  const swapBar = make("div", "pp-lp-banner pp-lp-swap-bar");
  swapBar.hidden = true;
  const swapText = make("span", "pp-lp-banner-text");
  const swapCancelBtn = button("Cancel swap", () => exitSwapMode(), "wg-button pp-lp-banner-btn");
  swapBar.append(swapText, swapCancelBtn);

  function enterSwapMode(tag) {
    swapTag = tag;
    swapText.textContent = `Swapping "${shortName(tag.name)}" · Click Swap on any LoRA below to replace it in place.`;
    swapBar.hidden = false;
    if (!isWideLayout) activatePane("library");
    patchMountedNodes();
    message(`Choose a replacement for ${shortName(tag.name)}.`);
  }

  function exitSwapMode() {
    if (!swapTag) return false;
    swapTag = null;
    swapBar.hidden = true;
    patchMountedNodes();
    return true;
  }

  // =========================================================================
  // Left Navigation Rail: Smart Views, Base Models, Fave Folders, Folder Tree
  // =========================================================================
  const navRail = make("aside", "pp-lp-nav-rail");
  navRail.setAttribute("aria-label", "LoRA library folders and filters");

  const navRailHead = make("div", "pp-lp-rail-head");
  navRailHead.append(make("span", "pp-lp-rail-title", "Library"));
  const navCloseBtn = make("button", "pp-lp-rail-close", "×");
  navCloseBtn.type = "button";
  navCloseBtn.setAttribute("aria-label", "Close navigation drawer");
  navCloseBtn.addEventListener("click", () => { navDrawerOpen = false; syncLayoutMode(); });
  navRailHead.append(navCloseBtn);

  const navScroll = make("div", "pp-lp-rail-scroll");
  const navSmartGroup = make("div", "pp-lp-nav-group");
  const navBaseGroup = make("div", "pp-lp-nav-group");
  navBaseGroup.hidden = true;
  const navFaveFoldersGroup = make("div", "pp-lp-nav-group");
  navFaveFoldersGroup.hidden = true;
  const navFoldersGroup = make("div", "pp-lp-nav-group");
  navScroll.append(navSmartGroup, navBaseGroup, navFaveFoldersGroup, navFoldersGroup);
  navRail.append(navRailHead, navScroll);

  const navScrim = make("div", "pp-lp-nav-scrim");
  navScrim.addEventListener("click", () => { navDrawerOpen = false; syncLayoutMode(); });

  function setFilterView(nextFilter, { resetFolder = false } = {}) {
    activeFilter = nextFilter;
    if (resetFolder) selectedFolder = "all";
    navDrawerOpen = false;
    syncLayoutMode();
    renderNavRail();
    renderActiveFiltersStrip();
    renderList(false, false, { resetScroll: true });
  }

  function setFolderFilter(folderPath) {
    selectedFolder = folderPath;
    if (folderPath !== "all" && activeFilter === "fave-folders") activeFilter = "all";
    navDrawerOpen = false;
    syncLayoutMode();
    renderNavRail();
    renderActiveFiltersStrip();
    renderList(false, false, { resetScroll: true });
  }

  function setBaseModelFilter(modelName) {
    baseModelFilter = baseModelFilter === modelName ? "all" : modelName;
    navDrawerOpen = false;
    syncLayoutMode();
    renderNavRail();
    renderActiveFiltersStrip();
    renderList(false, false, { resetScroll: true });
  }

  function toggleFolderFavorite(folder) {
    const normalized = normalizeFolderPath(folder);
    if (!normalized) return;
    const next = toggleFavoriteFolder(favoriteFolders, normalized);
    favoriteFolders.clear();
    for (const item of next) favoriteFolders.add(item);
    folderTree = buildLoraFolderTree(names, favoriteFolders);
    persist();
    renderNavRail();
    renderActiveFiltersStrip();
    if (inspectedName) renderInspector(inspectedName, activeInspectorMeta, false);
    if (activeFilter === "fave-folders") renderList(false, false, { resetScroll: true });
  }

  function renderNavRail() {
    const authoredNames = getAuthoredNames();
    let triggerCount = 0;
    let missingPreviewCount = 0;
    for (const n of names) {
      const m = metadataCache.get(n);
      if (m?.triggers?.length > 0) triggerCount += 1;
      if (m?.has_preview === false) missingPreviewCount += 1;
    }
    const faveFolderHitCount = names.reduce((acc, n) => acc + (matchesFavoriteFolders(n, favoriteFolders) ? 1 : 0), 0);

    // 1. Smart Views
    navSmartGroup.replaceChildren();
    navSmartGroup.append(make("div", "pp-lp-nav-label", "Views"));
    const smartViews = [
      { id: "all", label: "All LoRAs", icon: "layers", count: names.length },
      { id: "active", label: "Active in Prompt", icon: "bolt", count: authoredNames.size },
      { id: "favorites", label: "Favorites", icon: "starFilled", count: favorites.size },
      { id: "fave-folders", label: "Fave Folders", icon: "folder", count: faveFolderHitCount, hideZero: favoriteFolders.size === 0 },
      { id: "triggers", label: "Has Triggers", icon: "sparkles", count: triggerCount, hideZero: triggerCount === 0 },
      { id: "duplicates", label: "Similar Names", icon: "copy", count: duplicateIndex.duplicateNames.size, hideZero: duplicateIndex.duplicateNames.size === 0 },
      { id: "missing-preview", label: "Missing Preview", icon: "image", count: missingPreviewCount, hideZero: missingPreviewCount === 0 },
    ];
    for (const view of smartViews) {
      if (view.hideZero && activeFilter !== view.id) continue;
      const isCurrent = activeFilter === view.id && (view.id !== "all" || (selectedFolder === "all" && baseModelFilter === "all"));
      const item = make("button", `pp-lp-nav-item${isCurrent ? " is-active" : ""}`);
      item.type = "button";
      item.setAttribute("aria-pressed", String(isCurrent));
      item.innerHTML = `${svgIcon(view.icon, 12)}<span class="pp-lp-nav-text"></span><span class="pp-lp-nav-count"></span>`;
      item.querySelector(".pp-lp-nav-text").textContent = view.label;
      item.querySelector(".pp-lp-nav-count").textContent = String(view.count);
      item.addEventListener("click", () => {
        if (view.id === "all") {
          activeFilter = "all";
          selectedFolder = "all";
          baseModelFilter = "all";
          navDrawerOpen = false;
          syncLayoutMode();
          renderNavRail();
          renderActiveFiltersStrip();
          renderList(false, false, { resetScroll: true });
        } else {
          setFilterView(view.id, { resetFolder: view.id === "fave-folders" });
        }
      });
      navSmartGroup.append(item);
    }

    // 2. Base Models (auto-discovered from loaded metadata)
    const baseFacets = collectBaseModelFacets(names, metadataCache);
    navBaseGroup.replaceChildren();
    navBaseGroup.hidden = baseFacets.length === 0 && baseModelFilter === "all";
    if (!navBaseGroup.hidden) {
      navBaseGroup.append(make("div", "pp-lp-nav-label", "Base Models"));
      const chipsWrap = make("div", "pp-lp-facet-chips");
      for (const facet of baseFacets.slice(0, 12)) {
        const isCurrent = baseModelFilter === facet.model;
        const chip = make("button", `pp-lp-facet-chip${isCurrent ? " is-active" : ""}`);
        chip.type = "button";
        chip.setAttribute("aria-pressed", String(isCurrent));
        chip.append(make("span", "pp-lp-facet-name", facet.model), make("span", "pp-lp-facet-count", String(facet.count)));
        chip.title = `Filter by ${facet.model} (${facet.count})`;
        chip.addEventListener("click", () => setBaseModelFilter(facet.model));
        chipsWrap.append(chip);
      }
      navBaseGroup.append(chipsWrap);
    }

    // 3. Pinned Fave Folders
    navFaveFoldersGroup.replaceChildren();
    navFaveFoldersGroup.hidden = favoriteFolders.size === 0;
    if (!navFaveFoldersGroup.hidden) {
      navFaveFoldersGroup.append(make("div", "pp-lp-nav-label", "Favorite Folders"));
      const { all, missingSet } = loaded
        ? reconcileFavoriteFolders(favoriteFolders, folders)
        : { all: normalizeFavoriteFolders(favoriteFolders), missingSet: new Set() };
      for (const folder of all) {
        const isMissing = loaded && missingSet.has(folder);
        const isCurrent = !isMissing && selectedFolder === folder;
        const row = make("div", `pp-lp-tree-row pp-lp-fave-row${isCurrent ? " is-active" : ""}${isMissing ? " is-missing" : ""}`);
        const jump = make("button", "pp-lp-tree-btn");
        jump.type = "button";
        jump.innerHTML = `${svgIcon("folder", 12)}<span class="pp-lp-nav-text"></span>`;
        jump.querySelector(".pp-lp-nav-text").textContent = folder;
        jump.title = isMissing ? `Folder "${folder}" not found on disk` : `Filter to folder "${folder}"`;
        jump.addEventListener("click", () => {
          if (isMissing) {
            message(`Folder "${folder}" was not found on disk. Click × to remove it.`, true);
            return;
          }
          setFolderFilter(selectedFolder === folder ? "all" : folder);
        });
        if (isMissing) jump.append(make("span", "pp-lp-missing-tag", "Missing"));

        const unpin = make("button", "pp-lp-tree-star is-pinned", "×");
        unpin.type = "button";
        unpin.title = `Remove "${folder}" from favorite folders`;
        unpin.setAttribute("aria-label", `Remove ${folder} from favorite folders`);
        unpin.addEventListener("click", e => { e.stopPropagation(); toggleFolderFavorite(folder); });
        row.append(jump, unpin);
        navFaveFoldersGroup.append(row);
      }
    }

    // 4. Hierarchical Folder Tree
    for (const el of navFoldersGroup.querySelectorAll(".pp-lp-tree-row")) presentation.release(el);
    navFoldersGroup.replaceChildren();
    navFoldersGroup.append(make("div", "pp-lp-nav-label", `Folders (${folders.length})`));

    if (folderTree.rootDirectCount > 0) {
      const isRoot = selectedFolder === "__root__";
      const rootRow = make("div", `pp-lp-tree-row${isRoot ? " is-active" : ""}`);
      const rootBtn = make("button", "pp-lp-tree-btn");
      rootBtn.type = "button";
      rootBtn.innerHTML = `<span class="pp-lp-tree-spacer"></span>${svgIcon("folder", 12)}<span class="pp-lp-nav-text">(Root)</span><span class="pp-lp-nav-count"></span>`;
      rootBtn.querySelector(".pp-lp-nav-count").textContent = String(folderTree.rootDirectCount);
      rootBtn.title = "LoRAs stored directly in the root loras folder";
      rootBtn.addEventListener("click", () => setFolderFilter(isRoot ? "all" : "__root__"));
      rootRow.append(rootBtn);
      navFoldersGroup.append(rootRow);
    }

    const renderTreeNodes = (nodes) => {
      for (const node of nodes) {
        const hasChildren = node.children.length > 0;
        const isCollapsed = collapsedFolders.has(node.path);
        const isCurrent = selectedFolder === node.path;
        const isFav = favoriteFolders.has(node.path);

        const row = make("div", `pp-lp-tree-row${isCurrent ? " is-active" : ""}`);
        presentation.set(row, { "--pp-tree-depth": String(node.depth) });

        if (hasChildren) {
          const exp = make("button", "pp-lp-tree-exp");
          exp.type = "button";
          exp.innerHTML = svgIcon(isCollapsed ? "chevronRight" : "chevronDown", 10);
          exp.setAttribute("aria-label", `${isCollapsed ? "Expand" : "Collapse"} ${node.name}`);
          exp.addEventListener("click", (e) => {
            e.stopPropagation();
            if (collapsedFolders.has(node.path)) collapsedFolders.delete(node.path);
            else collapsedFolders.add(node.path);
            renderNavRail();
          });
          row.append(exp);
        } else {
          row.append(make("span", "pp-lp-tree-spacer"));
        }

        const btn = make("button", "pp-lp-tree-btn");
        btn.type = "button";
        btn.innerHTML = `${svgIcon("folder", 12)}<span class="pp-lp-nav-text"></span><span class="pp-lp-nav-count"></span>`;
        btn.querySelector(".pp-lp-nav-text").textContent = node.name;
        btn.querySelector(".pp-lp-nav-count").textContent = String(node.totalCount);
        btn.title = `${node.path} (${node.totalCount} LoRA${node.totalCount === 1 ? "" : "s"})`;
        btn.addEventListener("click", () => setFolderFilter(isCurrent ? "all" : node.path));

        const starBtn = make("button", `pp-lp-tree-star${isFav ? " is-pinned" : ""}`, isFav ? "★" : "☆");
        starBtn.type = "button";
        starBtn.setAttribute("aria-pressed", String(isFav));
        starBtn.setAttribute("aria-label", isFav ? `Unfavorite folder ${node.path}` : `Favorite folder ${node.path}`);
        starBtn.title = isFav ? `Unfavorite "${node.path}"` : `Pin "${node.path}" to Favorite Folders`;
        starBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          toggleFolderFavorite(node.path);
        });

        row.append(btn, starBtn);
        navFoldersGroup.append(row);

        if (hasChildren && !isCollapsed) {
          renderTreeNodes(node.children);
        }
      }
    };
    renderTreeNodes(folderTree.children);
  }

  // =========================================================================
  // Center Library Canvas: Search, View Controls, Active Filters, Batch Bar
  // =========================================================================
  const canvas = make("section", "pp-lp-canvas");
  canvas.setAttribute("aria-label", "LoRA catalog");

  const toolbar = make("div", "pp-lp-toolbar");
  const toolbarPrimary = make("div", "pp-lp-toolbar-row");

  const searchWrap = make("div", "pp-lora-search-wrap pp-lp-search-wrap");
  const searchIcon = make("span", "pp-lp-search-icon");
  searchIcon.innerHTML = svgIcon("search", 13);
  const search = make("input", "pp-lora-input pp-lora-search pp-lp-search");
  search.type = "search";
  search.placeholder = "Search LoRAs, folders, triggers, models…";
  search.setAttribute("aria-label", "Search local LoRAs");
  const searchHint = make("kbd", "pp-lp-kbd-hint", "/");
  const searchClear = make("button", "pp-lora-search-clear", "×");
  searchClear.type = "button";
  searchClear.hidden = true;
  searchClear.setAttribute("aria-label", "Clear search");
  searchClear.title = "Clear search (Esc)";

  const syncSearchClear = () => {
    const hasText = search.value.length > 0;
    searchClear.hidden = !hasText;
    searchHint.hidden = hasText;
  };
  const clearSearchQuery = ({ focusSearch = true } = {}) => {
    search.value = "";
    clearTimeout(searchTimer);
    searchRevision += 1;
    syncSearchClear();
    renderList(false, false, { resetScroll: true });
    if (focusSearch) search.focus({ preventScroll: true });
  };
  searchClear.addEventListener("click", () => clearSearchQuery({ focusSearch: true }));
  search.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.key === "Escape" && search.value.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      clearSearchQuery({ focusSearch: true });
      return;
    }
    if ((event.key === "ArrowDown" || event.key === "Enter") && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (collection?.items?.length) {
        event.preventDefault();
        event.stopPropagation();
        focusCatalogIndex(0);
      }
    }
  });
  searchWrap.append(searchIcon, search, searchHint, searchClear);

  const sortSelect = select(SORT_OPTIONS, activeSort, "pp-lora-select pp-lp-sort-select");
  sortSelect.setAttribute("aria-label", "Sort LoRAs");
  sortSelect.title = "Sort catalog";
  sortSelect.addEventListener("change", () => {
    activeSort = sortSelect.value;
    persist();
    renderList(false, false, { resetScroll: true });
  });

  toolbarPrimary.append(searchWrap, sortSelect);

  // Secondary Row: View Modes, Aspect, Previews, Size Slider (Sidecar only)
  const viewBar = make("div", "pp-lp-view-row");
  const viewModes = make("div", "pp-lora-view-modes");
  const viewButtons = VIEW_OPTIONS.map(([key, label]) => {
    const ctrl = button(label, () => {
      prefs.viewMode = key;
      persist();
      syncViewMode();
      renderList(false, false, { resetScroll: true });
    }, "pp-lora-view-btn");
    viewModes.append(ctrl);
    return [key, ctrl];
  });

  const aspectSelect = select(ASPECT_OPTIONS, prefs.aspect, "pp-lora-select pp-lora-aspect-select");
  aspectSelect.setAttribute("aria-label", "Preview aspect ratio");
  aspectSelect.title = "Gallery card aspect ratio";
  aspectSelect.addEventListener("change", () => {
    prefs.aspect = aspectSelect.value;
    persist();
    renderList(true);
  });

  const imagesToggle = make("input");
  imagesToggle.type = "checkbox";
  imagesToggle.setAttribute("aria-label", "Show LoRA previews");
  imagesToggle.checked = prefs.images;
  imagesToggle.addEventListener("change", () => {
    prefs.images = imagesToggle.checked;
    persist();
    syncViewMode();
    renderList();
    if (inspectedName) renderInspector(inspectedName, activeInspectorMeta, false);
  });
  const imagesLabel = make("label", "pp-tool-check pp-lora-check pp-lora-preview-toggle");
  imagesLabel.append(imagesToggle, make("span", "", "Previews"));

  const sizeLabel = make("label", "pp-lora-size-slider");
  const sizeInput = make("input");
  sizeInput.type = "range";
  sizeInput.min = "80";
  sizeInput.max = "240";
  sizeInput.step = "2";
  sizeInput.setAttribute("aria-label", "LoRA preview card size");
  sizeInput.value = String(prefs.cardSize);
  sizeInput.title = "Card size · Double-click to reset";
  const sizeOutput = make("output", "", `${prefs.cardSize}px`);
  sizeLabel.append(sizeInput, sizeOutput);

  const applyCardSize = (value, { save = true } = {}) => {
    const val = Math.max(80, Math.min(240, Math.round(Number(value) || 148)));
    prefs.cardSize = val;
    sizeInput.value = String(val);
    sizeOutput.textContent = `${val}px`;
    sizeInput.setAttribute("aria-valuetext", `${val} pixel cards`);
    presentation.set(sizeInput, { "--pp-size-progress": sliderPercent(val, 80, 240) });
    if (!sidebar) {
      presentation.set(host, { "--pp-lora-preview-size": `${val}px` });
    }
    if (save) persist();
  };
  sizeInput.addEventListener("input", () => { applyCardSize(Number(sizeInput.value), { save: false }); renderList(true); });
  sizeInput.addEventListener("change", () => { applyCardSize(Number(sizeInput.value), { save: true }); });
  sizeInput.addEventListener("dblclick", () => { applyCardSize(148, { save: true }); renderList(true); });

  function syncViewMode() {
    for (const [key, control] of viewButtons) {
      control.classList.toggle("is-active", prefs.viewMode === key);
      control.setAttribute("aria-pressed", String(prefs.viewMode === key));
    }
    list.classList.toggle("is-grid", prefs.viewMode === "gallery");
    list.classList.toggle("is-list", prefs.viewMode === "list");
    list.dataset.layout = prefs.viewMode;
    if (!sidebar) {
      aspectSelect.value = prefs.aspect;
      aspectSelect.hidden = prefs.viewMode !== "gallery" || !prefs.images;
    }
  }
  if (!sidebar) viewBar.append(viewModes, aspectSelect, imagesLabel, sizeLabel);

  // Active Filter Breadcrumbs & Count Strip
  const statusStrip = make("div", "pp-lp-status-strip");
  const filterChipsWrap = make("div", "pp-lp-active-filters");
  const countMeta = make("span", "pp-lora-count-meta pp-lp-count-meta");
  statusStrip.append(filterChipsWrap, countMeta);

  function renderActiveFiltersStrip() {
    filterChipsWrap.replaceChildren();
    const chips = [];
    const viewLabels = {
      active: "Active in Prompt",
      favorites: "Favorites",
      "fave-folders": "Fave Folders",
      triggers: "Has Triggers",
      duplicates: "Similar Names",
      "missing-preview": "Missing Preview",
    };
    if (activeFilter !== "all") {
      chips.push({
        label: viewLabels[activeFilter] || activeFilter,
        clear: () => setFilterView("all"),
      });
    }
    if (selectedFolder !== "all") {
      chips.push({
        label: selectedFolder === "__root__" ? "Folder: (Root)" : `Folder: ${selectedFolder}`,
        clear: () => setFolderFilter("all"),
      });
    }
    if (baseModelFilter !== "all") {
      chips.push({
        label: `Model: ${baseModelFilter}`,
        clear: () => { baseModelFilter = "all"; renderNavRail(); renderActiveFiltersStrip(); renderList(false, false, { resetScroll: true }); },
      });
    }

    // Quick inline filter pills when left rail is hidden/compact and no filters are active
    if (!chips.length && (!isWideLayout || !prefs.railOpen)) {
      const quickBar = make("div", "pp-lp-quick-pills");
      const quickDefs = [
        ["all", "All"],
        ["active", "Active"],
        ["favorites", "★ Favs"],
      ];
      if (favoriteFolders.size > 0) quickDefs.push(["fave-folders", "Fave Folders"]);
      for (const [id, label] of quickDefs) {
        const p = button(label, () => setFilterView(id, { resetFolder: id === "fave-folders" }), `pp-lp-quick-pill${activeFilter === id ? " is-active" : ""}`);
        p.setAttribute("aria-pressed", String(activeFilter === id));
        quickBar.append(p);
      }
      filterChipsWrap.append(quickBar);
      return;
    }

    for (const c of chips) {
      const pill = make("button", "pp-lp-filter-chip");
      pill.type = "button";
      pill.append(make("span", "", c.label), make("span", "pp-lp-filter-chip-x", "×"));
      pill.title = `Remove filter: ${c.label}`;
      pill.addEventListener("click", c.clear);
      filterChipsWrap.append(pill);
    }
    if (chips.length > 1) {
      filterChipsWrap.append(button("Clear all", () => resetAllFilters(), "pp-lp-filter-reset"));
    }
  }

  function resetAllFilters() {
    search.value = "";
    clearTimeout(searchTimer);
    searchRevision += 1;
    syncSearchClear();
    activeFilter = "all";
    selectedFolder = "all";
    baseModelFilter = "all";
    renderNavRail();
    renderActiveFiltersStrip();
    renderList(false, false, { resetScroll: true });
  }

  // Batch Selection Action Bar (only visible when batchSelected.size > 0)
  const batchBar = make("div", "pp-lp-batch-bar");
  batchBar.hidden = true;
  const batchCountEl = make("span", "pp-lp-batch-count");
  const batchActions = make("div", "pp-lp-batch-actions");
  const batchAddBtn = button("Add all", () => batchAddSelected(), "wg-button pp-lp-batch-btn is-primary", "plus");
  const batchAuditionBtn = button("Audition", () => openAuditionFor([...batchSelected]), "wg-button pp-lp-batch-btn", "sparkles");
  const batchFavBtn = button("Favorite", () => batchToggleFavorite(), "wg-button pp-lp-batch-btn", "star");
  const batchClearBtn = button("Clear", () => clearBatchSelection(), "wg-button pp-lp-batch-btn");
  batchActions.append(batchAddBtn, batchAuditionBtn, batchFavBtn, batchClearBtn);
  batchBar.append(batchCountEl, batchActions);

  function syncBatchBar() {
    const n = batchSelected.size;
    batchBar.hidden = n === 0;
    host.dataset.batchActive = String(n > 0);
    if (n > 0) {
      batchCountEl.textContent = `${n} selected`;
      batchAddBtn.disabled = isReadOnlyEditor();
      const allFav = [...batchSelected].every(name => favorites.has(name));
      batchFavBtn.querySelector("span").textContent = allFav ? "Unfavorite" : "Favorite";
    }
  }

  function clearBatchSelection() {
    if (!batchSelected.size) return false;
    batchSelected.clear();
    lastBatchAnchor = -1;
    syncBatchBar();
    syncCardStatesInDom();
    return true;
  }

  function toggleBatchSelected(name, { shiftKey = false } = {}) {
    const items = collection?.items || [];
    const idx = items.findIndex(item => item.name === name);
    if (shiftKey && lastBatchAnchor >= 0 && idx >= 0) {
      const lo = Math.min(lastBatchAnchor, idx);
      const hi = Math.max(lastBatchAnchor, idx);
      for (let i = lo; i <= hi; i += 1) {
        if (items[i]?.name) batchSelected.add(items[i].name);
      }
    } else {
      if (batchSelected.has(name)) batchSelected.delete(name);
      else batchSelected.add(name);
      lastBatchAnchor = idx;
    }
    syncBatchBar();
    syncCardStatesInDom();
  }

  function batchAddSelected() {
    if (!batchSelected.size) return;
    try {
      ensureEditable();
      const chosen = [...batchSelected];
      const tagCode = buildLoraExpression({ names: chosen, model: 1, clip: 1, linked: true, mode: "stack" });
      const next = dockLoraText(snapshot.source, { appendLora: tagCode });
      applyToEditor(next, next.length, next.length);
      clearBatchSelection();
      message(`Added ${chosen.length} LoRA${chosen.length === 1 ? "" : "s"} to prompt.`);
    } catch (err) {
      message(err.message, true);
    }
  }

  function batchToggleFavorite() {
    if (!batchSelected.size) return;
    const listNames = [...batchSelected];
    const allFav = listNames.every(name => favorites.has(name));
    for (const name of listNames) {
      if (allFav) favorites.delete(name);
      else if (favorites.size < 512) favorites.add(name);
    }
    persist();
    renderNavRail();
    if (activeFilter === "favorites" || activeSort === "favs") renderList();
    else patchMountedNodes();
    syncBatchBar();
    message(`${allFav ? "Removed" : "Added"} ${listNames.length} LoRA${listNames.length === 1 ? "" : "s"} ${allFav ? "from" : "to"} favorites.`);
  }

  toolbar.append(toolbarPrimary, ...(sidebar ? [] : [viewBar]), statusStrip, batchBar);

  // Compact Inspected Peek Bar (narrow/sidebar mode: gives immediate single-click feedback without interrupting browsing)
  const compactPeek = make("div", "pp-lp-compact-peek");
  compactPeek.hidden = true;
  const compactPeekMain = make("button", "pp-lp-peek-main");
  compactPeekMain.type = "button";
  const compactPeekTitle = make("strong", "pp-lp-peek-title");
  const compactPeekMeta = make("span", "pp-lp-peek-meta");
  compactPeekMain.append(compactPeekTitle, compactPeekMeta);
  compactPeekMain.addEventListener("click", () => {
    if (inspectedName) activatePane("inspector");
  });
  const compactPeekAudBtn = button("", () => {
    if (inspectedName) openAuditionFor([inspectedName]);
  }, "pp-lp-mini-btn", "sparkles");
  compactPeekAudBtn.title = "Open inspected LoRA in Audition Lab";
  compactPeekAudBtn.setAttribute("aria-label", "Audition inspected LoRA");
  const compactPeekOpenBtn = button("Inspect", () => activatePane("inspector"), "wg-button pp-lora-chip-btn");
  compactPeek.append(compactPeekMain, compactPeekAudBtn, compactPeekOpenBtn);

  function syncCompactPeek() {
    const show = !isWideLayout && compactTab === "library" && Boolean(inspectedName);
    compactPeek.hidden = !show;
    if (!show) return;
    const meta = activeInspectorMeta || metadataCache.get(inspectedName);
    const themeNow = loadTheme();
    presentation.set(compactPeek, { "--pp-lora-color": colorForLora(inspectedName, themeNow) });
    compactPeekTitle.textContent = meta?.title || shortName(inspectedName);
    const parts = [];
    if (meta?.base_model) parts.push(meta.base_model);
    if (meta?.triggers?.length) parts.push(`${meta.triggers.length} trig`);
    compactPeekMeta.textContent = parts.join(" · ") || loraFolderPath(inspectedName) || "root";
    compactPeekMain.title = `Open Inspector for ${inspectedName}`;
  }

  // Compact Active Deck Mini-Bar (at bottom of Library when Deck tab isn't open)
  const miniDeck = make("div", "pp-lp-mini-deck");
  miniDeck.hidden = true;
  const miniDeckChips = make("div", "pp-lp-mini-deck-chips");
  const miniDeckOpenBtn = button("Deck", () => activatePane("deck"), "wg-button pp-lp-mini-deck-open", "bolt");
  miniDeck.append(miniDeckChips, miniDeckOpenBtn);

  canvas.append(toolbar, list, compactPeek, miniDeck);

  // =========================================================================
  // Right Contextual Workspace Pane (Inspector | Deck | Audition | Settings)
  // =========================================================================
  const contextPane = make("aside", "pp-lp-context-pane");
  contextPane.setAttribute("aria-label", "LoRA Inspector, Deck, Audition Lab, and Settings");

  // --- 1. Persistent Contextual Inspector View ---
  const inspectorView = make("div", "pp-lp-panel pp-lp-inspector");
  const inspectorScroll = make("div", "pp-lp-panel-scroll");
  inspectorView.append(inspectorScroll);

  // --- 2. Pro LoRA Deck & Saved Sets View ---
  const deckView = make("div", "pp-lp-panel pp-lp-deck");
  const deckHeader = make("div", "pp-lp-panel-head");
  const deckHeadTitle = make("div", "pp-lp-panel-head-title");
  deckHeadTitle.innerHTML = `${svgIcon("bolt", 13)}<strong>Active LoRA Deck</strong>`;
  const deckCountPill = make("span", "pp-lora-deck-badge", "0");
  deckHeadTitle.append(deckCountPill);
  const clearDeckBtn = button("Clear all", () => clearAllActiveLoRAs(), "wg-button pp-lora-chip-btn danger-quiet", "trash");
  clearDeckBtn.title = "Remove all LoRA tags from prompt (undoable)";
  deckHeader.append(deckHeadTitle, clearDeckBtn);

  const deckScroll = make("div", "pp-lp-panel-scroll");
  const deckItems = make("div", "pp-lp-deck-items");

  // Integrated Saved LoRA Sets inside Deck
  const setsSection = make("section", "pp-lp-subcard pp-lp-sets-card");
  const setsHead = make("div", "pp-lp-subcard-head");
  setsHead.innerHTML = `${svgIcon("layers", 12)}<strong>Saved LoRA Sets</strong>`;
  const setsBody = make("div", "pp-lp-subcard-body");
  const setsSaveRow = make("div", "pp-lp-sets-save-row");
  const setNameInput = make("input", "pp-lora-input");
  setNameInput.placeholder = "Name this active stack…";
  setNameInput.maxLength = 80;
  setNameInput.setAttribute("aria-label", "Saved LoRA set name");
  const saveSetBtn = button("Save", () => saveCurrentDeckAsSet(), "wg-button pp-lora-chip-btn", "plus");
  saveSetBtn.title = "Save active standalone LoRAs and strengths as a reusable set";
  setsSaveRow.append(setNameInput, saveSetBtn);
  const setsList = make("div", "pp-lora-sets-list");
  setsBody.append(setsSaveRow, setsList);
  setsSection.append(setsHead, setsBody);

  deckScroll.append(deckItems, setsSection);
  deckView.append(deckHeader, deckScroll);

  // --- 3. Intentional LoRA Audition Lab View ---
  const auditionView = make("div", "pp-lp-panel pp-lp-audition");
  const auditionHeader = make("div", "pp-lp-panel-head");
  const auditionHeadTitle = make("div", "pp-lp-panel-head-title");
  auditionHeadTitle.innerHTML = `${svgIcon("sparkles", 13)}<strong>Audition Lab</strong>`;
  const auditionBaselineBadge = make("span", "pp-lp-baseline-badge");
  auditionBaselineBadge.hidden = true;
  auditionHeader.append(auditionHeadTitle, auditionBaselineBadge);

  const auditionScroll = make("div", "pp-lp-panel-scroll");
  const auditionEmpty = make("div", "pp-lp-empty-pane");
  const auditionWorkspace = make("div", "pp-lp-audition-workspace");

  // Audition target strip
  const auditionTargetsWrap = make("div", "pp-lp-audition-targets");

  // Audition strength sliders + inputs
  const numericInput = value => {
    const input = make("input", "pp-lora-input pp-lp-num-input");
    input.type = "number";
    input.min = "-100";
    input.max = "100";
    input.step = "0.05";
    input.value = String(value);
    return input;
  };
  const rangeSlider = (value, min = -2, max = 2) => {
    const input = make("input", "pp-lp-range");
    input.type = "range";
    input.min = String(min);
    input.max = String(max);
    input.step = "0.05";
    input.value = String(Math.max(min, Math.min(max, Number(value) || 0)));
    return input;
  };

  const audModel = numericInput(initialCursorTag?.model ?? draft?.model ?? 1);
  const audClip = numericInput(initialCursorTag?.clip ?? draft?.clip ?? 1);
  const audModelSlider = rangeSlider(audModel.value);
  const audClipSlider = rangeSlider(audClip.value);
  const audLinked = make("input");
  audLinked.type = "checkbox";
  audLinked.checked = initialCursorTag ? initialCursorTag.model === initialCursorTag.clip : draft?.linked !== false;

  const audMode = select([
    ["stack", "Stack (Standard)"],
    ["cycle", "Cycle (+) · Next step each run"],
    ["seeded", "Seeded · Deterministic pick"],
    ["previous", "Previous (-) each run"],
    ["cartesian", "Cartesian (%) · Full grid"],
    ["random", "Random (*) each run"],
    ["batch", "Batch · Combinatorial"],
  ], draft?.mode || (variation || "stack"));

  const audSweep = make("input", "pp-lora-input");
  audSweep.placeholder = "e.g. 0.4, 0.7, 1.0";
  audSweep.value = draft?.sweep || (variation ? "0.4, 0.7, 1.0" : "");

  const audOff = make("input");
  audOff.type = "checkbox";
  audOff.checked = draft?.off === true;
  const audOffLabel = make("label", "pp-tool-check pp-lora-check");
  audOffLabel.append(audOff, make("span", "", "Include Off (0.0) baseline for A/B comparison"));

  const audTriggersInput = make("input", "pp-lora-input");
  audTriggersInput.placeholder = "Optional trigger words added as plain text";
  audTriggersInput.value = draft?.triggers || "";

  const audStrengthCard = make("section", "pp-lp-subcard");
  const audStrengthHead = make("div", "pp-lp-subcard-head");
  audStrengthHead.append(make("strong", "", "Strength Controls"));
  const audStrengthTools = make("div", "pp-lp-inline-tools");
  const audSuggestedBtn = button("Suggested", () => {
    const [first] = auditionNames;
    const meta = first ? metadataCache.get(first) : null;
    if (!Number.isFinite(meta?.recommended_strength)) return;
    audModel.value = String(meta.recommended_strength);
    if (Number.isFinite(meta.recommended_clip_strength)) {
      audClip.value = String(meta.recommended_clip_strength);
      audLinked.checked = audModel.value === audClip.value;
    } else if (audLinked.checked) {
      audClip.value = audModel.value;
    }
    syncAuditionSlidersFromInputs();
    updateAudition();
  }, "wg-button pp-lora-chip-btn pp-lora-rec-btn");
  audSuggestedBtn.hidden = true;
  const audResetBtn = button("1.0", () => {
    audModel.value = "1";
    audClip.value = "1";
    audLinked.checked = true;
    for (const c of presetChips) c.classList.remove("is-active");
    syncAuditionSlidersFromInputs();
    updateAudition();
  }, "wg-button pp-lora-chip-btn pp-lora-weight-reset");
  audResetBtn.title = "Reset Model & CLIP strength to 1.0";
  const audLinkBtn = make("button", "wg-button pp-lora-chip-btn pp-lp-link-btn");
  audLinkBtn.type = "button";
  const syncAudLinkBtn = () => {
    audLinkBtn.setAttribute("aria-pressed", String(audLinked.checked));
    audLinkBtn.classList.toggle("is-active", audLinked.checked);
    audLinkBtn.innerHTML = `${svgIcon(audLinked.checked ? "link" : "unlink", 11)}<span>${audLinked.checked ? "Linked" : "Split"}</span>`;
    audLinkBtn.title = audLinked.checked ? "Model & CLIP linked (click to test independently)" : "Model & CLIP independent (click to link)";
  };
  audLinkBtn.addEventListener("click", () => {
    audLinked.checked = !audLinked.checked;
    if (audLinked.checked) audClip.value = audModel.value;
    syncAudLinkBtn();
    syncAuditionSlidersFromInputs();
    updateAudition();
  });
  syncAudLinkBtn();
  audStrengthTools.append(audSuggestedBtn, audLinkBtn, audResetBtn);
  audStrengthHead.append(audStrengthTools);

  const audStrengthBody = make("div", "pp-lp-subcard-body");
  const audModelRow = make("div", "pp-lp-slider-row");
  audModelRow.append(make("span", "pp-lp-slider-label", "Model"), audModelSlider, audModel);
  const audClipRow = make("div", "pp-lp-slider-row");
  audClipRow.append(make("span", "pp-lp-slider-label", "CLIP"), audClipSlider, audClip);
  audStrengthBody.append(audModelRow, audClipRow);
  audStrengthCard.append(audStrengthHead, audStrengthBody);

  // Presets + Sweep Step Builder
  const audSweepCard = make("section", "pp-lp-subcard");
  const audSweepHead = make("div", "pp-lp-subcard-head");
  audSweepHead.append(make("strong", "", "Presets & Strength Sweep"));
  const audSweepBody = make("div", "pp-lp-subcard-body");
  const presetsRow = make("div", "pp-lora-presets");
  const presetChips = [];
  for (const preset of AUDITION_PRESETS) {
    const chip = button(preset.label, () => {
      for (const c of presetChips) c.classList.remove("is-active");
      chip.classList.add("is-active");
      audModel.value = String(preset.m);
      audClip.value = String(preset.c);
      audLinked.checked = preset.m === preset.c;
      audSweep.value = preset.sweep;
      audMode.value = preset.mode;
      audOff.checked = preset.off;
      syncAudLinkBtn();
      syncAuditionSlidersFromInputs();
      renderSweepStepPills();
      updateAudition();
    }, "pp-lora-preset-chip");
    presetChips.push(chip);
    presetsRow.append(chip);
  }

  const sweepStepsPills = make("div", "pp-lp-sweep-pills");
  function renderSweepStepPills() {
    sweepStepsPills.replaceChildren();
    const steps = parseSweepSteps(audSweep.value);
    if (!steps.length) {
      sweepStepsPills.hidden = true;
      return;
    }
    sweepStepsPills.hidden = false;
    steps.forEach((step, index) => {
      const pill = make("button", "pp-lp-sweep-pill");
      pill.type = "button";
      pill.append(make("span", "", String(step)), make("span", "pp-lp-sweep-pill-x", "×"));
      pill.title = `Remove step ${step}`;
      pill.addEventListener("click", () => {
        const nextSteps = steps.filter((_, i) => i !== index);
        audSweep.value = nextSteps.join(", ");
        if (!nextSteps.length && audMode.value !== "stack" && auditionNames.size <= 1 && !audOff.checked) {
          audMode.value = "stack";
        }
        renderSweepStepPills();
        updateAudition();
      });
      sweepStepsPills.append(pill);
    });
  }

  audSweepBody.append(
    presetsRow,
    field("Variation mode", audMode),
    field("Strength steps (comma-separated)", audSweep),
    sweepStepsPills,
    audOffLabel,
  );
  audSweepCard.append(audSweepHead, audSweepBody);

  // Staged Triggers inside Audition Lab
  const audTriggersCard = make("section", "pp-lp-subcard");
  const audTriggersHead = make("div", "pp-lp-subcard-head");
  audTriggersHead.append(make("strong", "", "Trigger Words"));
  const audTriggersChips = make("div", "pp-lora-triggers-list");
  const audTriggersBody = make("div", "pp-lp-subcard-body");
  audTriggersBody.append(audTriggersChips, field("Triggers to include on Apply", audTriggersInput));
  audTriggersCard.append(audTriggersHead, audTriggersBody);

  // Syntax Preview
  const audPreviewCard = make("section", "pp-lp-subcard");
  const audPreviewHead = make("div", "pp-lp-subcard-head");
  audPreviewHead.append(make("strong", "", "Output Preview"));
  const audPreviewBody = make("div", "pp-lp-subcard-body");
  const audPreviewCode = make("code", "pp-tool-code pp-lora-code-preview");
  const audModeNote = make("p", "pp-tool-note pp-lora-mode-note");
  audPreviewBody.append(audPreviewCode, audModeNote);
  audPreviewCard.append(audPreviewHead, audPreviewBody);

  auditionWorkspace.append(auditionTargetsWrap, audStrengthCard, audSweepCard, audTriggersCard, audPreviewCard);
  auditionScroll.append(auditionEmpty, auditionWorkspace);

  const auditionFooter = make("div", "pp-lp-panel-foot");
  const audDiscardBtn = button("Discard", () => discardAudition(), "wg-button pp-lora-clear-btn");
  audDiscardBtn.title = "Exit audition without changing your prompt";
  const audApplyBtn = button("Apply to Prompt", () => commitAudition(), "wg-button primary pp-tool-primary pp-lora-apply-btn");
  auditionFooter.append(audDiscardBtn, audApplyBtn);

  auditionView.append(auditionHeader, auditionScroll, auditionFooter);

  // --- 4. Grouped LoRA Settings View ---
  const settingsView = make("div", "pp-lp-panel pp-lp-settings");
  const settingsHeader = make("div", "pp-lp-panel-head");
  const settingsHeadTitle = make("div", "pp-lp-panel-head-title");
  settingsHeadTitle.innerHTML = `${svgIcon("settings", 13)}<strong>LoRA Settings</strong>`;
  settingsHeader.append(settingsHeadTitle);

  const settingsScroll = make("div", "pp-lp-panel-scroll");

  // Group 1: Node Execution & Wiring
  const execCard = make("section", "pp-lp-subcard");
  execCard.append(make("div", "pp-lp-subcard-head", "Node Execution & Routing"));
  const execBody = make("div", "pp-lp-subcard-body");
  const hasPort = portName => context.node?.inputs?.some((input, index) =>
    input.name === portName && (typeof context.node.isInputConnected === "function" ? context.node.isInputConnected(index) : input.link != null)
  );
  const connRow = make("div", "pp-lp-conn-row");
  if (context.node) {
    const modelConn = hasPort("model");
    const clipConn = hasPort("clip");
    connRow.append(
      make("span", `pp-lp-conn-pill ${modelConn ? "is-ok" : "is-warn"}`, modelConn ? "MODEL Connected" : "MODEL Unconnected"),
      make("span", `pp-lp-conn-pill ${clipConn ? "is-ok" : "is-warn"}`, clipConn ? "CLIP Connected" : "CLIP Unconnected"),
    );
  } else {
    connRow.append(make("span", "pp-lp-conn-pill", "Text Insertion Target"));
  }
  const executionSelect = select([
    ["auto", "Auto · patch connected inputs"],
    ["external", "External loader · keep tags"],
    ["strip", "Text only · remove tags"],
    ["bypass", "Native bypass · patch connected inputs"],
  ], context.node?._ppLoraModeState?.current() ?? "auto");
  executionSelect.disabled = !context.node?._ppLoraModeState;
  executionSelect.addEventListener("change", () => {
    context.node._ppLoraModeState.commit(executionSelect.value);
    context.node.widgets?.find(w => w.name === "lora_mode")?.callback?.(executionSelect.value);
    catalogPreferencesChanged.dispatchEvent(new CustomEvent("change", { detail: host }));
  });
  const connNote = make("p", "pp-tool-note", context.node
    ? "Route Palette’s patched MODEL and CLIP outputs downstream. LoRAs in either prompt patch both channels."
    : "Choose execution mode directly on the destination Palette node.");
  execBody.append(connRow, field("LoRA execution mode", executionSelect), connNote);
  execCard.append(execBody);

  // Group 2: Editor & Prompting
  const editorCard = make("section", "pp-lp-subcard");
  editorCard.append(make("div", "pp-lp-subcard-head", "Editor Integration & Color"));
  const editorBody = make("div", "pp-lp-subcard-body");
  const editorOptions = make("div", "pp-lp-check-stack");
  for (const [key, label] of [
    ["loraAutocomplete", "Complete <lora: while typing"],
    ["highlightLoras", "Highlight LoRA tags in editor"],
  ]) {
    const input = make("input");
    input.type = "checkbox";
    input.checked = loadTheme()[key] === true;
    input.dataset.preference = key;
    const row = make("label", "pp-tool-check pp-lora-check");
    row.append(input, make("span", "", label));
    input.addEventListener("change", () => {
      const theme = loadTheme();
      saveTheme({ ...theme, [key]: input.checked });
    });
    editorOptions.append(row);
  }
  const defaultColor = make("input", "pp-lora-color-input");
  defaultColor.type = "color";
  defaultColor.setAttribute("aria-label", "Default LoRA color");
  defaultColor.addEventListener("change", () => saveTheme({ ...loadTheme(), loraColor: defaultColor.value }));
  const colorRow = make("div", "pp-lora-color-row");
  colorRow.append(
    field("Default LoRA color", defaultColor, "pp-lora-inline-field"),
    button("Reset to theme accent", () => saveTheme({ ...loadTheme(), loraColor: "" }), "wg-button pp-lora-chip-btn"),
  );
  editorBody.append(editorOptions, colorRow);
  editorCard.append(editorBody);

  // Group 3: Media & Preview Playback
  const mediaCard = make("section", "pp-lp-subcard");
  mediaCard.append(make("div", "pp-lp-subcard-head", "Previews & Media"));
  const mediaBody = make("div", "pp-lp-subcard-body");
  const fitSelect = select([["cover", "Fill frame (crop edges)"], ["contain", "Fit whole preview (no crop)"]], prefs.fit);
  const setFit = () => {
    presentation.set(host, { "--pp-lora-image-fit": prefs.fit });
    presentation.set(list, { "--pp-lora-image-fit": prefs.fit });
  };
  fitSelect.addEventListener("change", () => { prefs.fit = fitSelect.value; persist(); setFit(); });
  const motionSelect = select([["hover", "Play on hover / keyboard focus"], ["still", "Still frames only"]], prefs.motion ? "hover" : "still");
  motionSelect.addEventListener("change", () => {
    prefs.motion = motionSelect.value === "hover";
    persist();
    previews.refreshPlayback();
    inspectorPreviews.refreshPlayback();
  });
  mediaBody.append(
    field("Video previews", motionSelect),
    ...(sidebar ? [] : [field("Thumbnail framing", fitSelect)]),
    make("p", "pp-tool-note", "Local PNG, JPG, WebP, GIF, and MP4/WebM previews are discovered beside each LoRA file. Videos stay silent and honor reduced-motion preferences."),
  );
  mediaCard.append(mediaBody);

  // Group 4: Keyboard Shortcuts Reference
  const shortcutsCard = make("section", "pp-lp-subcard");
  shortcutsCard.append(make("div", "pp-lp-subcard-head", "Keyboard Shortcuts"));
  const shortcutsBody = make("div", "pp-lp-shortcuts-grid");
  for (const [k, desc] of [
    ["/", "Focus search"],
    ["↑ ↓ ← →", "Browse catalog"],
    ["Enter", "Inspect focused LoRA"],
    ["Space", "Toggle batch select"],
    ["A", "Quick add / remove LoRA"],
    ["F", "Toggle favorite"],
    ["L", "Open in Audition Lab"],
    ["Alt + 1–4", "Switch workspace view"],
    ["Esc", "Clear search / exit mode / close"],
  ]) {
    const row = make("div", "pp-lp-shortcut-row");
    row.append(make("kbd", "pp-lp-kbd", k), make("span", "", desc));
    shortcutsBody.append(row);
  }
  shortcutsCard.append(shortcutsBody);

  settingsScroll.append(execCard, editorCard, mediaCard, shortcutsCard);
  settingsView.append(settingsHeader, settingsScroll);

  contextPane.append(inspectorView, deckView, auditionView, settingsView);

  // Main 3-Pane Studio Shell
  const shell = make("div", "pp-lp-shell");
  shell.append(navScrim, navRail, canvas, contextPane);
  host.append(topbar, undoBar, swapBar, shell);

  // Initialize dynamic CSS variables
  setFit();
  applyCardSize(prefs.cardSize, { save: false });
  syncViewMode();
  defaultColor.value = sanitizeHexColor(loadTheme().loraColor, accentHex());

  // =========================================================================
  // Responsive Layout Synchronization
  // =========================================================================
  function syncLayoutMode() {
    const w = host.clientWidth || (sidebar ? 360 : 880);
    isWideLayout = !sidebar && w >= 720;
    const showNavRailWide = isWideLayout && prefs.railOpen && w >= 820;

    host.dataset.layoutMode = isWideLayout ? "wide" : "compact";
    host.dataset.railOpen = String(showNavRailWide);
    host.dataset.drawerOpen = String(!showNavRailWide && navDrawerOpen);
    host.dataset.paneOpen = String(isWideLayout ? prefs.inspectorOpen : compactTab !== "library");
    host.dataset.rightTab = rightPaneTab;
    host.dataset.compactTab = compactTab;

    railToggleBtn.setAttribute("aria-pressed", String(showNavRailWide || navDrawerOpen));
    paneToggleBtn.hidden = !isWideLayout;
    paneToggleBtn.setAttribute("aria-pressed", String(prefs.inspectorOpen));

    tabLibrary.hidden = isWideLayout;

    const activeTabKey = isWideLayout ? (prefs.inspectorOpen ? rightPaneTab : "") : compactTab;
    const tabMap = [
      ["library", tabLibrary],
      ["inspector", tabInspector],
      ["deck", tabDeck],
      ["audition", tabAudition],
      ["settings", tabSettings],
    ];
    for (const [key, btn] of tabMap) {
      const selectedTab = activeTabKey === key;
      btn.classList.toggle("is-active", selectedTab);
      btn.setAttribute("aria-selected", String(selectedTab));
    }

    const activePanel = isWideLayout ? rightPaneTab : compactTab;
    inspectorView.hidden = activePanel !== "inspector";
    deckView.hidden = activePanel !== "deck";
    auditionView.hidden = activePanel !== "audition";
    settingsView.hidden = activePanel !== "settings";

    inspectorDot.hidden = !inspectedName;
    syncCompactPeek();
    syncMiniDeckVisibility();
    renderActiveFiltersStrip();
  }

  function syncMiniDeckVisibility() {
    const authored = loraTags(snapshot.source);
    const spatial = extractSpatialBoxLoras(snapshot.source);
    const total = authored.length + spatial.length;
    const deckAlreadyVisible = (isWideLayout && prefs.inspectorOpen && rightPaneTab === "deck")
      || (!isWideLayout && compactTab === "deck");
    miniDeck.hidden = total === 0 || deckAlreadyVisible;
  }

  // =========================================================================
  // Color & Theme Helpers
  // =========================================================================
  function accentHex() {
    try {
      const ctx = document.createElement("canvas").getContext("2d");
      ctx.fillStyle = "#b8a0f0";
      ctx.fillStyle = getComputedStyle(host).getPropertyValue("--wg-accent").trim() || "#b8a0f0";
      return sanitizeHexColor(ctx.fillStyle, "#b8a0f0");
    } catch { return "#b8a0f0"; }
  }

  function sharedRenderTheme() {
    const renderTheme = loadTheme();
    let renderAccent = "";
    return { theme: renderTheme, accent: () => renderAccent || (renderAccent = accentHex()) };
  }

  function swatchHex(name, shared = null) {
    return customColorForLora(name, shared?.theme ?? loadTheme()) || (shared?.accent ?? accentHex)();
  }

  function colorSwatch(name, onChange = null, shared = null) {
    const input = make("input", "pp-lora-entry-color");
    input.type = "color";
    input.value = swatchHex(name, shared);
    input.title = `Color for ${shortName(name)}`;
    input.setAttribute("aria-label", input.title);
    input.addEventListener("click", event => event.stopPropagation());
    input.addEventListener("change", event => {
      event.stopPropagation();
      const theme = loadTheme();
      saveTheme({ ...theme, loraColors: { ...theme.loraColors, [loraIdentity(name)]: input.value } });
      patchMountedNodes();
      renderActiveDeck();
      if (inspectedName === catalogName(name)) {
        const nextTheme = loadTheme();
        presentation.set(inspectorView, {
          "--pp-lora-color": colorForLora(name, nextTheme),
          "--pp-lora-text": textColorForLora(name, nextTheme),
        });
      }
      onChange?.();
    });
    return input;
  }

  function resetLoraCustomColor(name) {
    const theme = loadTheme();
    const colors = { ...theme.loraColors };
    const cleanTarget = loraIdentity(name).replace(/\.[^./]+$/, "").toLowerCase();
    for (const key of Object.keys(colors)) {
      if (loraIdentity(key) === loraIdentity(name) || loraIdentity(key).replace(/\.[^./]+$/, "").toLowerCase() === cleanTarget) {
        delete colors[key];
      }
    }
    saveTheme({ ...theme, loraColors: colors });
    patchMountedNodes();
    renderActiveDeck();
  }

  // =========================================================================
  // Active LoRA Lookup & Mutations
  // =========================================================================
  function getActiveMap() {
    const map = new Map();
    for (const tag of loraTags(snapshot.source)) {
      const key = catalogName(tag.name);
      if (!map.has(key)) map.set(key, { type: "global", tag });
    }
    for (const sp of extractSpatialBoxLoras(snapshot.source)) {
      const key = catalogName(sp.name);
      if (!map.has(key)) map.set(key, { type: "spatial", spatial: sp });
    }
    return map;
  }

  const getAuthoredNames = () => new Set([
    ...loraTags(snapshot.source).map(t => catalogName(t.name)),
    ...extractSpatialBoxLoras(snapshot.source).map(s => catalogName(s.name)),
  ]);

  function activateLora(name, { modelStrength = 1, clipStrength = modelStrength, triggers = "" } = {}) {
    try {
      ensureEditable();
      const key = catalogName(name);
      const sm = Number(modelStrength);
      const sc = Number(clipStrength);
      if (![sm, sc].every(v => Number.isFinite(v) && Math.abs(v) <= 100)) {
        throw new Error("Enter strengths between −100 and 100.");
      }
      const loraCode = buildLoraExpression({ names: [key], model: sm, clip: sc, linked: sm === sc, mode: "stack" });
      const missing = triggers ? missingLoraTriggers(snapshot.source, triggers) : "";
      const next = dockLoraText(snapshot.source, { appendLora: loraCode, appendTriggers: missing });
      applyToEditor(next, next.length, next.length);
      message(`Added ${shortName(key)} (${formatStrengthBadge(sm, sc)}) to prompt.`);
    } catch (err) {
      message(err.message, true);
    }
  }

  function replaceActiveTagWithLora(tag, replacementName) {
    try {
      ensureEditable();
      const key = catalogName(replacementName);
      const newTagText = formatLoraTag({ name: key }, tag.model, tag.clip);
      const rawNext = snapshot.source.slice(0, tag.start) + newTagText + snapshot.source.slice(tag.end);
      const next = (standaloneLoraTags(rawNext).length > 0 || LORA_DOCK_HEADER_RE.test(rawNext))
        ? dockLoraText(rawNext)
        : rawNext;
      exitSwapMode();
      applyToEditor(next, next.length, next.length);
      message(`Swapped ${shortName(tag.name)} → ${shortName(key)}.`);
    } catch (err) {
      message(err.message, true);
    }
  }

  function updateGlobalTagStrength(tag, newModel, newClip) {
    try {
      ensureEditable();
      if (![newModel, newClip].every(v => Number.isFinite(v) && Math.abs(v) <= 100)) {
        throw new Error("Enter strengths between −100 and 100.");
      }
      const newTagText = formatLoraTag(tag, newModel, newClip);
      const rawNext = snapshot.source.slice(0, tag.start) + newTagText + snapshot.source.slice(tag.end);
      if (standaloneLoraTags(rawNext).length > 0 || LORA_DOCK_HEADER_RE.test(rawNext)) {
        const next = dockLoraText(rawNext);
        applyToEditor(next, next.length, next.length);
      } else {
        applyToEditor(rawNext, tag.start, tag.start + newTagText.length);
      }
    } catch (err) {
      message(err.message, true);
    }
  }

  function removeGlobalTag(tag, muteKey = "") {
    try {
      ensureEditable();
      if (!standaloneLoraTags(snapshot.source).some(t => t.start === tag.start)) {
        message("This LoRA belongs to a choice or rule. Remove its alternative directly in the prompt.", true);
        return;
      }
      const prevSource = snapshot.source;
      if (muteKey) mutedStrengths.delete(muteKey);
      const rawNext = `${snapshot.source.slice(0, tag.start)} ${snapshot.source.slice(tag.end)}`;
      const next = dockLoraText(rawNext);
      applyToEditor(next, next.length, next.length);
      recordUndo(prevSource, `Removed ${shortName(tag.name)} from prompt`);
      message(`Removed ${shortName(tag.name)} from prompt.`);
    } catch (err) {
      message(err.message, true);
    }
  }

  function insertTriggersIntoPrompt(triggersList) {
    try {
      ensureEditable();
      const rawText = Array.isArray(triggersList) ? triggersList.join(", ") : String(triggersList || "");
      const missing = missingLoraTriggers(snapshot.source, rawText);
      if (!missing) {
        message("Those trigger words are already in the prompt.");
        return;
      }
      const { body, items, hasHeader } = splitLoraDock(snapshot.source);
      const trimmedBody = body.trimEnd();
      const sep = trimmedBody ? (/[,;\s]$/.test(trimmedBody) ? " " : ", ") : "";
      const nextBody = `${trimmedBody}${sep}${missing}`;
      let next;
      if (items.length || hasHeader) {
        next = items.length ? `${nextBody}\n\n# --- LoRAs ---\n${items.join(" ")}` : nextBody;
      } else {
        next = nextBody;
      }
      applyToEditor(next, next.length, next.length);
      message(`Inserted trigger${missing.includes(",") ? "s" : ""}: ${missing}`);
    } catch (err) {
      message(err.message, true);
    }
  }

  function clearAllActiveLoRAs() {
    try {
      ensureEditable();
      const authored = loraTags(snapshot.source);
      const spatial = extractSpatialBoxLoras(snapshot.source);
      if (!authored.length && !spatial.length) return;
      if (authored.length && standaloneLoraTags(snapshot.source).length !== authored.length) {
        message("Edit LoRA choices, variables and conditional rules in the prompt before clearing all tags.", true);
        return;
      }
      const prevSource = snapshot.source;
      let next = authored.length ? splitLoraDock(snapshot.source).body.trim() : snapshot.source;
      if (spatial.length) next = clearAllSpatialBoxLorasInPrompt(next).next;
      mutedStrengths.clear();
      applyToEditor(next, 0, 0);
      recordUndo(prevSource, `Cleared ${authored.length + spatial.length} LoRA${authored.length + spatial.length === 1 ? "" : "s"}`);
      message("Cleared all LoRAs from prompt.");
    } catch (err) {
      message(err.message, true);
    }
  }

  // =========================================================================
  // Persistent Contextual Inspector Rendering
  // =========================================================================
  async function inspectLora(name, { focusPane = false } = {}) {
    if (!name) {
      inspectedName = "";
      activeInspectorMeta = null;
      inspectorPreviews.clear(inspectorScroll);
      renderInspectorEmpty();
      inspectorDot.hidden = true;
      syncCardStatesInDom();
      return;
    }
    const key = catalogName(name);
    inspectedName = key;
    inspectorDot.hidden = false;
    syncCardStatesInDom();

    if (focusPane) {
      activatePane("inspector", { ensureOpen: true });
    } else if (isWideLayout && prefs.inspectorOpen && rightPaneTab === "settings") {
      // Keep deliberate Audition or Deck sessions undisturbed; only switch back from Settings when inspecting
      rightPaneTab = "inspector";
      syncLayoutMode();
    }

    const id = ++inspectorRevision;
    const cached = metadataCache.get(key) || metadataCache.get(name);
    const hasFull = cached && (cached._full || cached.triggers !== undefined || cached.metadata_sources !== undefined);
    renderInspector(key, cached || null, !hasFull);
    syncCompactPeek();

    if (!hasFull) {
      const meta = await getMetadata(key);
      if (dead || id !== inspectorRevision) return;
      renderInspector(key, meta, false);
      syncCompactPeek();
    }
  }

  function renderInspectorEmpty() {
    inspectorPreviews.clear(inspectorScroll);
    inspectorScroll.replaceChildren();
    const wrap = make("div", "pp-lp-empty-pane");
    const iconEl = make("div", "pp-lp-empty-icon");
    iconEl.innerHTML = svgIcon("info", 22);
    wrap.append(
      iconEl,
      make("strong", "", "Contextual LoRA Inspector"),
      make("p", "pp-tool-note", "Click any LoRA in the library to inspect its artwork, trigger words, metadata, and strengths here — without interrupting your browsing or spawning extra windows."),
    );
    const activeEntries = loraTags(snapshot.source);
    if (activeEntries.length) {
      wrap.append(button(`Inspect active: ${shortName(activeEntries[0].name)}`, () => inspectLora(activeEntries[0].name), "wg-button pp-lora-chip-btn", "bolt"));
    }
    inspectorScroll.append(wrap);
  }

  function renderInspector(name, meta, isLoading = false) {
    activeInspectorMeta = meta;
    inspectorPreviews.clear(inspectorScroll);
    for (const el of inspectorScroll.querySelectorAll(".pp-lp-range, .pp-lp-similar-chip")) presentation.release(el);
    inspectorScroll.replaceChildren();

    const themeNow = loadTheme();
    presentation.set(inspectorView, {
      "--pp-lora-color": colorForLora(name, themeNow),
      "--pp-lora-text": textColorForLora(name, themeNow),
    });

    const displayName = identity(name);
    const cleanTitle = meta?.title || shortName(name);
    const folderPath = loraFolderPath(name);
    const isFav = favorites.has(name);
    const activeEntry = getActiveMap().get(name) || null;
    const previewChoices = prefs.images && meta ? loraPreviewOptions(meta) : [];

    // 1. Hero Artwork & Identity
    safely("inspector-hero", () => {
      const heroCard = make("div", "pp-lp-insp-hero");
      const artWrap = make("div", "pp-lp-insp-art");
      if (prefs.images) {
        inspectorPreviews.append(artWrap, name, meta, { fallback: shortName(name).slice(0, 12) });
      } else {
        const ph = make("div", "pp-lora-card-placeholder");
        ph.append(make("i", "", "◆"), make("span", "", "Previews off"));
        artWrap.append(ph);
      }

      const artActions = make("div", "pp-lp-insp-art-actions");
      const setImgBtn = button(meta?.custom_preview ? "Change" : "Set image", () => chooseThumbnail(name), "pp-lp-art-btn", "image");
      setImgBtn.title = "Choose a local custom preview image";
      artActions.append(setImgBtn);
      if (meta?.custom_preview) {
        const resetImgBtn = button("Original", () => removeThumbnail(name), "pp-lp-art-btn");
        resetImgBtn.title = "Revert to original folder preview";
        artActions.append(resetImgBtn);
      }
      artWrap.append(artActions);
      heroCard.append(artWrap);

      if (previewChoices.length > 1) {
        const strip = make("div", "pp-lora-detail-strip pp-lp-insp-strip");
        const thumbs = [];
        const showPreview = (key) => {
          inspectorPreviews.clear(artWrap);
          const existingFrame = artWrap.querySelector(".pp-lora-preview-frame");
          existingFrame?.remove();
          inspectorPreviews.append(artWrap, name, meta, { preferredIndex: key === "custom" ? null : Number(key) });
          artWrap.append(artActions);
          thumbs.forEach(([k, el]) => el.classList.toggle("is-active", k === key));
        };
        previewChoices.slice(0, 8).forEach((option, idx) => {
          const key = option.custom ? "custom" : String(option.index);
          const thumb = make("button", `pp-lora-detail-thumb${idx === 0 ? " is-active" : ""}`);
          thumb.type = "button";
          thumb.title = option.custom ? "Custom thumbnail" : `${option.type === "video" ? "Video" : "Image"}: ${option.name}`;
          inspectorPreviews.append(thumb, name, meta, { owner: thumb, preferredIndex: option.custom ? null : option.index, fallback: "" });
          thumb.addEventListener("click", () => showPreview(key));
          thumbs.push([key, thumb]);
          strip.append(thumb);
        });
        heroCard.append(strip);
      }

      const titleRow = make("div", "pp-lp-insp-title-row");
      const titleEl = make("h3", "pp-lp-insp-title", cleanTitle);
      titleEl.title = displayName;
      const titleTools = make("div", "pp-lp-insp-title-tools");
      const favBtn = button("", () => {
        toggleFavorite(name);
        renderInspector(name, meta, isLoading);
      }, `pp-lp-icon-btn${isFav ? " is-fav" : ""}`, isFav ? "starFilled" : "star");
      favBtn.setAttribute("aria-pressed", String(isFav));
      favBtn.title = isFav ? "Remove from favorites" : "Add to favorites";
      favBtn.setAttribute("aria-label", favBtn.title);

      let resetColorBtn = null;
      const swatch = colorSwatch(name, () => {
        if (resetColorBtn) resetColorBtn.hidden = !customColorForLora(name, loadTheme());
      });
      resetColorBtn = button("Reset", () => {
        resetLoraCustomColor(name);
        renderInspector(name, meta, isLoading);
      }, "wg-button pp-lora-chip-btn");
      resetColorBtn.hidden = !customColorForLora(name, themeNow);
      resetColorBtn.title = "Reset LoRA color to theme accent";
      titleTools.append(swatch, resetColorBtn, favBtn);
      titleRow.append(titleEl, titleTools);
      heroCard.append(titleRow);

      const badges = make("div", "pp-lora-badge-list");
      if (activeEntry) {
        const badgeText = activeEntry.type === "spatial"
          ? `Box #${activeEntry.spatial.boxNumber} · ${formatStrengthBadge(activeEntry.spatial.model, activeEntry.spatial.clip)}`
          : `Active · ${formatStrengthBadge(activeEntry.tag.model, activeEntry.tag.clip)}`;
        badges.append(make("span", "pp-lora-pill pp-lp-pill-active", badgeText));
      }
      if (meta?.base_model) badges.append(make("span", "pp-lora-pill pp-lora-pill-model", meta.base_model));
      if (meta?.version) badges.append(make("span", "pp-lora-pill pp-lora-pill-version", meta.version));
      const sizeStr = formatBytes(meta?.size_bytes);
      if (sizeStr) badges.append(make("span", "pp-lora-pill pp-lora-pill-version", sizeStr));
      if (meta?.author) badges.append(make("span", "pp-lora-detail-byline", `by ${meta.author}`));
      heroCard.append(badges);

      if (folderPath) {
        const folderRow = make("div", "pp-lp-insp-folder-row");
        const jumpBtn = make("button", "pp-lp-insp-folder-btn");
        jumpBtn.type = "button";
        jumpBtn.innerHTML = `${svgIcon("folder", 11)}<span></span>`;
        jumpBtn.querySelector("span").textContent = folderPath;
        jumpBtn.title = `Filter library to "${folderPath}"`;
        jumpBtn.addEventListener("click", () => {
          setFolderFilter(folderPath);
          if (!isWideLayout) activatePane("library");
        });
        const isFolderFav = favoriteFolders.has(folderPath);
        const fStar = button("", () => toggleFolderFavorite(folderPath), `pp-lp-mini-star${isFolderFav ? " is-active" : ""}`, isFolderFav ? "starFilled" : "star");
        fStar.title = isFolderFav ? `Unfavorite folder "${folderPath}"` : `Favorite folder "${folderPath}"`;
        fStar.setAttribute("aria-label", fStar.title);
        folderRow.append(jumpBtn, fStar);
        heroCard.append(folderRow);
      }

      if (meta?.civitai_url) {
        const link = make("a", "pp-lora-detail-link", "Open local metadata link on Civitai ↗");
        link.href = meta.civitai_url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        heroCard.append(link);
      }

      inspectorScroll.append(heroCard);
    });

    // 2. Contextual Activation & Live Strength Controls
    safely("inspector-controls", () => {
      const ctrlCard = make("section", "pp-lp-subcard pp-lp-insp-actions-card");
      const ctrlBody = make("div", "pp-lp-subcard-body");
      const readOnlyNow = isReadOnlyEditor();

      if (activeEntry?.type === "global") {
        const tag = activeEntry.tag;
        const head = make("div", "pp-lp-subcard-head");
        head.append(make("strong", "", "Live Prompt Strength"));
        const isMuted = tag.model === 0 && tag.clip === 0;
        const resetOneBtn = button("1.0", () => updateGlobalTagStrength(tag, 1, 1), "wg-button pp-lora-chip-btn");
        resetOneBtn.disabled = readOnlyNow;
        const muteBtn = button(isMuted ? "Unmute" : "Mute", () => {
          const muteKey = `${tag.name}\x000`;
          if (isMuted) {
            const prev = mutedStrengths.get(muteKey) || { model: 1, clip: 1 };
            updateGlobalTagStrength(tag, prev.model, prev.clip);
          } else {
            mutedStrengths.set(muteKey, { model: tag.model, clip: tag.clip });
            updateGlobalTagStrength(tag, 0, 0);
          }
        }, `wg-button pp-lora-chip-btn${isMuted ? " is-muted" : ""}`);
        muteBtn.disabled = readOnlyNow;
        const headTools = make("div", "pp-lp-inline-tools");
        headTools.append(resetOneBtn, muteBtn);
        head.append(headTools);
        ctrlCard.append(head);

        let isLinkedLive = tag.model === tag.clip;
        const mNum = numericInput(tag.model);
        const cNum = numericInput(tag.clip);
        const mSld = rangeSlider(tag.model);
        const cSld = rangeSlider(tag.clip);
        mNum.disabled = readOnlyNow;
        cNum.disabled = readOnlyNow;
        mSld.disabled = readOnlyNow;
        cSld.disabled = readOnlyNow;
        presentation.set(mSld, { "--pp-slider-pct": sliderPercent(tag.model, -2, 2) });
        presentation.set(cSld, { "--pp-slider-pct": sliderPercent(tag.clip, -2, 2) });

        mSld.addEventListener("input", () => {
          mNum.value = mSld.value;
          presentation.set(mSld, { "--pp-slider-pct": sliderPercent(mSld.value, -2, 2) });
          if (isLinkedLive) {
            cNum.value = mSld.value;
            cSld.value = mSld.value;
            presentation.set(cSld, { "--pp-slider-pct": sliderPercent(mSld.value, -2, 2) });
          }
        });
        mSld.addEventListener("change", () => updateGlobalTagStrength(tag, Number(mNum.value), Number(cNum.value)));
        cSld.addEventListener("input", () => {
          isLinkedLive = false;
          cNum.value = cSld.value;
          presentation.set(cSld, { "--pp-slider-pct": sliderPercent(cSld.value, -2, 2) });
        });
        cSld.addEventListener("change", () => updateGlobalTagStrength(tag, Number(mNum.value), Number(cNum.value)));
        mNum.addEventListener("change", () => updateGlobalTagStrength(tag, Number(mNum.value), isLinkedLive ? Number(mNum.value) : Number(cNum.value)));
        cNum.addEventListener("change", () => { isLinkedLive = false; updateGlobalTagStrength(tag, Number(mNum.value), Number(cNum.value)); });

        const mRow = make("div", "pp-lp-slider-row");
        mRow.append(make("span", "pp-lp-slider-label", "Model"), mSld, mNum);
        const cRow = make("div", "pp-lp-slider-row");
        cRow.append(make("span", "pp-lp-slider-label", "CLIP"), cSld, cNum);
        ctrlBody.append(mRow, cRow);

        const ctaRow = make("div", "pp-lp-insp-cta-row");
        const audBtn = button("Audition…", () => openAuditionFor([name], { replaceTag: tag }), "wg-button pp-lora-chip-btn", "sparkles");
        const swpBtn = button("Swap", () => enterSwapMode(tag), "wg-button pp-lora-chip-btn", "swap");
        swpBtn.disabled = readOnlyNow;
        const remBtn = button("Remove", () => removeGlobalTag(tag, `${tag.name}\x000`), "wg-button pp-lora-chip-btn danger-quiet", "trash");
        remBtn.disabled = readOnlyNow;
        ctaRow.append(audBtn, swpBtn, remBtn);
        ctrlBody.append(ctaRow);
      } else {
        const initM = Number.isFinite(meta?.recommended_strength) ? meta.recommended_strength : 1;
        const initC = Number.isFinite(meta?.recommended_clip_strength) ? meta.recommended_clip_strength : initM;
        const mNum = numericInput(initM);
        const cNum = numericInput(initC);
        const quickRow = make("div", "pp-lp-quick-strength-row");
        quickRow.append(field("Model", mNum, "pp-deck-strength"), field("CLIP", cNum, "pp-deck-strength"));
        if (Number.isFinite(meta?.recommended_strength)) {
          const recPill = make("span", "pp-lp-rec-hint", `Suggested ${meta.recommended_strength}`);
          recPill.title = "Pre-filled from author’s local metadata";
          quickRow.append(recPill);
        }
        const ctaRow = make("div", "pp-lp-insp-cta-row");
        const addBtn = button(
          swapTag ? `Swap into "${shortName(swapTag.name)}"` : "Add to Prompt",
          () => {
            if (swapTag) replaceActiveTagWithLora(swapTag, name);
            else activateLora(name, { modelStrength: Number(mNum.value), clipStrength: Number(cNum.value) });
          },
          "wg-button primary pp-tool-primary pp-lora-apply-btn",
          swapTag ? "swap" : "plus",
        );
        addBtn.disabled = readOnlyNow;
        const audBtn = button("Audition…", () => openAuditionFor([name], { modelStrength: Number(mNum.value), clipStrength: Number(cNum.value) }), "wg-button pp-lora-chip-btn", "sparkles");
        ctaRow.append(addBtn, audBtn);
        ctrlBody.append(quickRow, ctaRow);
      }

      ctrlCard.append(ctrlBody);
      inspectorScroll.append(ctrlCard);
    });

    // 3. Trigger Words Section (with live in-prompt detection!)
    safely("inspector-triggers", () => {
      const trigCard = make("section", "pp-lp-subcard pp-lp-triggers-card");
      const trigHead = make("div", "pp-lp-subcard-head");
      const trigTitle = make("div", "pp-lp-triggers-head-left");
      trigTitle.append(make("strong", "", "Trigger Words"));
      if (meta?.triggers?.length) trigTitle.append(make("span", "pp-lora-trigger-count-badge", String(meta.triggers.length)));
      const trigTools = make("div", "pp-lp-inline-tools");
      const copyBtn = button("Copy", () => copyTriggersList(meta?.triggers || [], copyBtn), "wg-button pp-lora-chip-btn", "copy");
      copyBtn.disabled = !meta?.triggers?.length;
      const insertAllBtn = button("Insert all", () => insertTriggersIntoPrompt(meta?.triggers || []), "wg-button pp-lora-chip-btn", "plus");
      insertAllBtn.disabled = !meta?.triggers?.length || isReadOnlyEditor();
      trigTools.append(copyBtn, insertAllBtn);
      trigHead.append(trigTitle, trigTools);

      const trigBody = make("div", "pp-lp-subcard-body");
      const trigList = make("div", "pp-lora-triggers-list");
      if (isLoading) {
        trigList.append(make("span", "pp-tool-note", "Reading local metadata…"));
      } else if (!meta?.triggers?.length) {
        trigList.append(make("span", "pp-tool-note", "No trigger words recorded locally."));
      } else {
        for (const trig of meta.triggers) {
          const alreadyInPrompt = !missingLoraTriggers(snapshot.source, trig);
          const chip = button(alreadyInPrompt ? `✓ ${trig}` : trig, () => {
            if (isReadOnlyEditor()) {
              copyTriggersList([trig], chip);
              return;
            }
            insertTriggersIntoPrompt([trig]);
          }, `pp-lora-trigger-chip${alreadyInPrompt ? " is-in-prompt" : ""}`);
          chip.title = alreadyInPrompt
            ? `"${trig}" is already in your prompt`
            : `Click to insert "${trig}" directly into your prompt`;
          trigList.append(chip);
        }
      }
      trigBody.append(trigList);
      trigCard.append(trigHead, trigBody);
      inspectorScroll.append(trigCard);
    });

    // 4. Stats, Description & Tags
    safely("inspector-about", () => {
      const stats = [];
      const downloads = compactCount(meta?.download_count);
      if (downloads) stats.push(["Downloads", downloads]);
      const likes = compactCount(meta?.thumbs_up);
      if (likes) stats.push(["Likes", likes]);
      if (meta?.triggers?.length) stats.push(["Triggers", String(meta.triggers.length)]);

      if (stats.length || meta?.description || meta?.tags?.length || meta?.metadata_sources?.length) {
        const aboutCard = make("section", "pp-lp-subcard");
        aboutCard.append(make("div", "pp-lp-subcard-head", "Model Details"));
        const aboutBody = make("div", "pp-lp-subcard-body");

        if (stats.length) {
          const statsRow = make("div", "pp-lora-detail-stats");
          for (const [label, value] of stats) {
            const stat = make("span", "pp-lora-stat");
            stat.append(make("b", "", value), make("small", "", label));
            statsRow.append(stat);
          }
          aboutBody.append(statsRow);
        }

        const descCard = make("div", "pp-lora-detail-desc");
        if (meta?.description) descCard.textContent = meta.description;
        else descCard.append(make("span", "pp-tool-note", isLoading ? "Reading local description…" : "No description in local metadata."));
        aboutBody.append(descCard);

        if (meta?.tags?.length) {
          const tagsWrap = make("div", "pp-lora-detail-tags");
          for (const t of meta.tags.slice(0, 16)) tagsWrap.append(make("span", "pp-lora-tag-chip", t));
          aboutBody.append(tagsWrap);
        }

        if (meta?.metadata_sources?.length || (meta?.preview_name && !meta?.custom_preview)) {
          const prov = [];
          if (meta.metadata_sources?.length) prov.push(`Sources: ${meta.metadata_sources.join(", ")}`);
          if (meta.preview_name && !meta.custom_preview) prov.push(`Artwork: ${meta.preview_name}`);
          aboutBody.append(make("small", "pp-lora-metadata-source", prov.join(" · ")));
        }
        aboutCard.append(aboutBody);
        inspectorScroll.append(aboutCard);
      }
    });

    // 5. Similar & Folder Siblings (for duplicate spotting & quick comparison)
    safely("inspector-similar", () => {
      const related = findSimilarLoras(name, names, duplicateIndex, 6);
      if (!related.length) return;
      const simCard = make("section", "pp-lp-subcard");
      simCard.append(make("div", "pp-lp-subcard-head", "Similar & Folder Siblings"));
      const simBody = make("div", "pp-lp-similar-list");
      for (const rel of related) {
        const chip = make("button", "pp-lp-similar-chip");
        chip.type = "button";
        presentation.set(chip, { "--pp-lora-color": colorForLora(rel.name, themeNow) });
        const nameSpan = make("span", "pp-lp-similar-name", shortName(rel.name));
        const reasonSpan = make("span", `pp-lp-similar-tag ${rel.reason === "similar" ? "is-dup" : ""}`, rel.reason === "similar" ? "Similar name" : "Same folder");
        chip.append(nameSpan, reasonSpan);
        chip.title = rel.name;
        chip.addEventListener("click", () => inspectLora(rel.name));
        simBody.append(chip);
      }
      simCard.append(simBody);
      inspectorScroll.append(simCard);
    });
  }

  async function copyTriggersList(triggers, btnEl = null) {
    if (!triggers?.length) {
      message("No trigger words to copy.", true);
      return;
    }
    const cleanText = triggers.join(", ");
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cleanText);
      } else {
        const ta = make("textarea", "pp-lora-clipboard-proxy");
        ta.value = cleanText;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }
      if (btnEl) {
        clearTimeout(copyTimer);
        const origHtml = btnEl.innerHTML;
        btnEl.innerHTML = `${svgIcon("check", 11)}<span>Copied!</span>`;
        btnEl.classList.add("is-copied");
        copyTimer = setTimeout(() => {
          copyTimer = 0;
          if (!dead && btnEl.isConnected) {
            btnEl.innerHTML = origHtml;
            btnEl.classList.remove("is-copied");
          }
        }, 1400);
      }
      message(`Copied ${triggers.length} trigger word${triggers.length === 1 ? "" : "s"}.`);
    } catch {
      message("Clipboard write failed.", true);
    }
  }

  // =========================================================================
  // Pro Active LoRA Deck & Mini-Deck Rendering
  // =========================================================================
  function renderActiveDeck() {
    deckPreviews.clear(deckItems);
    for (const el of deckItems.querySelectorAll(".pp-lp-deck-card, .pp-lp-range")) presentation.release(el);
    for (const el of miniDeckChips.children) presentation.release(el);
    deckItems.replaceChildren();
    miniDeckChips.replaceChildren();

    const authored = loraTags(snapshot.source);
    const standalone = standaloneLoraTags(snapshot.source);
    const standaloneIndexByStart = new Map(standalone.map((t, i) => [t.start, i]));
    const spatialLoras = extractSpatialBoxLoras(snapshot.source);
    const totalActive = authored.length + spatialLoras.length;

    deckTabBadge.textContent = String(totalActive);
    deckCountPill.textContent = String(totalActive);
    clearDeckBtn.hidden = totalActive === 0;
    syncMiniDeckVisibility();

    if (!totalActive) {
      mutedStrengths.clear();
      const empty = make("div", "pp-lp-empty-pane pp-lp-empty-compact");
      empty.append(
        make("strong", "", "No Active LoRAs"),
        make("p", "pp-tool-note", "Click + Add on any LoRA in the library to activate it here. Model shapes visuals; CLIP shapes text understanding."),
      );
      deckItems.append(empty);
      return;
    }

    const deckTheme = loadTheme();
    const showScopeBadges = spatialLoras.length > 0;
    const readOnlyNow = isReadOnlyEditor();
    const occurrences = new Map();

    // Populate Mini-Deck Bar
    for (const tag of authored.slice(0, 6)) {
      const chip = make("button", "pp-lp-mini-chip");
      chip.type = "button";
      presentation.set(chip, { "--pp-lora-color": colorForLora(tag.name, deckTheme) });
      chip.append(
        make("span", "pp-lp-mini-chip-name", shortName(tag.name)),
        make("span", "pp-lp-mini-chip-val", formatStrengthBadge(tag.model, tag.clip)),
      );
      chip.title = `${tag.name} · Model ${tag.model}, CLIP ${tag.clip} · Click to inspect`;
      chip.addEventListener("click", () => inspectLora(tag.name, { focusPane: true }));
      miniDeckChips.append(chip);
    }
    for (const sp of spatialLoras.slice(0, Math.max(0, 6 - authored.length))) {
      const chip = make("button", "pp-lp-mini-chip is-spatial");
      chip.type = "button";
      presentation.set(chip, { "--pp-lora-color": colorForLora(sp.name, deckTheme) });
      chip.append(
        make("span", "pp-lp-mini-chip-name", `#${sp.boxNumber} ${shortName(sp.name)}`),
        make("span", "pp-lp-mini-chip-val", formatStrengthBadge(sp.model, sp.clip)),
      );
      chip.title = `Box #${sp.boxNumber}: ${sp.name} · Click to inspect`;
      chip.addEventListener("click", () => inspectLora(sp.name, { focusPane: true }));
      miniDeckChips.append(chip);
    }
    if (totalActive > 6) {
      miniDeckChips.append(make("span", "pp-lp-mini-more", `+${totalActive - 6} more`));
    }
    miniDeckOpenBtn.querySelector("span").textContent = `Deck (${totalActive})`;

    // Populate Full Pro Deck Mixer Cards
    for (const tag of authored) {
      const ordinal = occurrences.get(tag.name) || 0;
      occurrences.set(tag.name, ordinal + 1);
      const muteKey = `${tag.name}\0${ordinal}`;
      const isMuted = tag.model === 0 && tag.clip === 0;
      const standaloneIdx = standaloneIndexByStart.get(tag.start);
      const canMoveUp = standaloneIdx != null && standaloneIdx > 0 && !readOnlyNow;
      const canMoveDown = standaloneIdx != null && standaloneIdx < standalone.length - 1 && !readOnlyNow;
      const catKey = catalogName(tag.name);

      const card = make("div", `pp-lp-deck-card${isMuted ? " is-muted" : ""}`);
      presentation.set(card, { "--pp-lora-color": colorForLora(tag.name, deckTheme) });

      const topRow = make("div", "pp-lp-deck-top");
      if (prefs.images) {
        const thumb = make("div", "pp-lp-deck-thumb");
        deckPreviews.append(thumb, catKey, metadataCache.get(catKey), { owner: card, fallback: "◆" });
        topRow.append(thumb);
      }

      const titleGroup = make("div", "pp-lp-deck-title-col");
      const nameRow = make("div", "pp-deck-title-group");
      if (showScopeBadges) {
        const scopePill = make("span", "pp-deck-scope-pill is-global", "Global");
        scopePill.title = "Global LoRA docked in # --- LoRAs ---";
        nameRow.append(scopePill);
      }
      const nameEl = make("button", "pp-deck-name", shortName(tag.name));
      nameEl.type = "button";
      nameEl.title = `${tag.name} · Click to inspect`;
      nameEl.addEventListener("click", () => inspectLora(catKey, { focusPane: true }));
      nameRow.append(nameEl);
      titleGroup.append(nameRow);

      const quickActions = make("div", "pp-lp-deck-actions");
      if (standalone.length > 1 && standaloneIdx != null) {
        const upBtn = button("", () => reorderActiveLoRA(standaloneIdx, standaloneIdx - 1), "pp-lp-mini-btn", "arrowUp");
        upBtn.disabled = !canMoveUp;
        upBtn.title = "Move LoRA up in stack";
        upBtn.setAttribute("aria-label", `Move ${shortName(tag.name)} up`);
        const downBtn = button("", () => reorderActiveLoRA(standaloneIdx, standaloneIdx + 1), "pp-lp-mini-btn", "arrowDown");
        downBtn.disabled = !canMoveDown;
        downBtn.title = "Move LoRA down in stack";
        downBtn.setAttribute("aria-label", `Move ${shortName(tag.name)} down`);
        quickActions.append(upBtn, downBtn);
      }

      const muteBtn = button(isMuted ? "Muted" : "Mute", () => {
        if (isMuted) {
          const prev = mutedStrengths.get(muteKey) || { model: 1, clip: 1 };
          updateGlobalTagStrength(tag, prev.model, prev.clip);
        } else {
          mutedStrengths.set(muteKey, { model: tag.model, clip: tag.clip });
          updateGlobalTagStrength(tag, 0, 0);
        }
      }, `pp-deck-mute${isMuted ? " is-muted" : ""}`);
      muteBtn.disabled = readOnlyNow;
      muteBtn.setAttribute("aria-pressed", String(isMuted));

      const audBtn = button("", () => openAuditionFor([catKey], { replaceTag: tag }), "pp-lp-mini-btn", "sparkles");
      audBtn.title = `Audition ${shortName(tag.name)} strengths & sweeps`;
      audBtn.setAttribute("aria-label", `Audition ${shortName(tag.name)}`);

      const swapBtn = button("", () => enterSwapMode(tag), "pp-lp-mini-btn", "swap");
      swapBtn.disabled = readOnlyNow;
      swapBtn.title = `Swap ${shortName(tag.name)} with another LoRA`;
      swapBtn.setAttribute("aria-label", `Swap ${shortName(tag.name)}`);

      const delBtn = make("button", "pp-deck-del", "×");
      delBtn.type = "button";
      delBtn.disabled = readOnlyNow;
      delBtn.title = `Remove ${shortName(tag.name)} (undoable)`;
      delBtn.setAttribute("aria-label", `Remove ${shortName(tag.name)}`);
      delBtn.addEventListener("click", () => removeGlobalTag(tag, muteKey));

      quickActions.append(muteBtn, audBtn, swapBtn, delBtn);
      topRow.append(titleGroup, quickActions);

      // Interactive Strength Mixer Rows
      let rowLinked = tag.model === tag.clip;
      const slidersWrap = make("div", "pp-lp-deck-sliders");
      const mNum = numericInput(tag.model);
      const cNum = numericInput(tag.clip);
      const mSld = rangeSlider(tag.model);
      const cSld = rangeSlider(tag.clip);
      mNum.disabled = readOnlyNow;
      cNum.disabled = readOnlyNow;
      mSld.disabled = readOnlyNow;
      cSld.disabled = readOnlyNow;
      presentation.set(mSld, { "--pp-slider-pct": sliderPercent(tag.model, -2, 2) });
      presentation.set(cSld, { "--pp-slider-pct": sliderPercent(tag.clip, -2, 2) });

      mSld.addEventListener("input", () => {
        mNum.value = mSld.value;
        presentation.set(mSld, { "--pp-slider-pct": sliderPercent(mSld.value, -2, 2) });
        if (rowLinked) {
          cNum.value = mSld.value;
          cSld.value = mSld.value;
          presentation.set(cSld, { "--pp-slider-pct": sliderPercent(mSld.value, -2, 2) });
        }
      });
      mSld.addEventListener("change", () => updateGlobalTagStrength(tag, Number(mNum.value), Number(cNum.value)));
      cSld.addEventListener("input", () => {
        rowLinked = false;
        cNum.value = cSld.value;
        presentation.set(cSld, { "--pp-slider-pct": sliderPercent(cSld.value, -2, 2) });
      });
      cSld.addEventListener("change", () => updateGlobalTagStrength(tag, Number(mNum.value), Number(cNum.value)));
      mNum.addEventListener("change", () => updateGlobalTagStrength(tag, Number(mNum.value), rowLinked ? Number(mNum.value) : Number(cNum.value)));
      cNum.addEventListener("change", () => { rowLinked = false; updateGlobalTagStrength(tag, Number(mNum.value), Number(cNum.value)); });

      const resetOne = make("button", "pp-deck-reset", "1.0");
      resetOne.type = "button";
      resetOne.disabled = readOnlyNow;
      resetOne.title = "Reset Model & CLIP to 1.0";
      resetOne.addEventListener("click", () => updateGlobalTagStrength(tag, 1, 1));

      const mRow = make("div", "pp-lp-slider-row is-compact");
      mRow.append(make("span", "pp-lp-slider-label", "M"), mSld, mNum, resetOne);
      const cRow = make("div", "pp-lp-slider-row is-compact");
      const linkMini = make("button", `pp-lp-mini-btn${rowLinked ? " is-active" : ""}`);
      linkMini.type = "button";
      linkMini.innerHTML = svgIcon(rowLinked ? "link" : "unlink", 11);
      linkMini.title = rowLinked ? "Model & CLIP linked" : "Model & CLIP split";
      linkMini.addEventListener("click", () => {
        rowLinked = !rowLinked;
        linkMini.classList.toggle("is-active", rowLinked);
        linkMini.innerHTML = svgIcon(rowLinked ? "link" : "unlink", 11);
        if (rowLinked && Number(mNum.value) !== Number(cNum.value)) {
          updateGlobalTagStrength(tag, Number(mNum.value), Number(mNum.value));
        }
      });
      cRow.append(make("span", "pp-lp-slider-label", "C"), cSld, cNum, linkMini);
      slidersWrap.append(mRow, cRow);

      card.append(topRow, slidersWrap);
      deckItems.append(card);
    }

    // Spatial MOSS Box LoRAs inside unified Deck
    for (const sp of spatialLoras) {
      const muteKey = `spatial\0${sp.boxIndex}\0${sp.name}`;
      const alsoGlobal = authored.some(t => sameLoraIdentity(t.name, sp.name));
      const isMuted = sp.model === 0 && sp.clip === 0;
      const catKey = catalogName(sp.name);

      const card = make("div", `pp-lp-deck-card is-spatial${isMuted ? " is-muted" : ""}`);
      presentation.set(card, { "--pp-lora-color": colorForLora(sp.name, deckTheme) });

      const syncSpatial = (patch) => {
        try {
          ensureEditable();
          const { next, changed } = updateSpatialBoxLoraInPrompt(snapshot.source, sp.boxIndex, patch);
          if (changed) applyToEditor(next, next.length, next.length);
        } catch (err) { message(err.message, true); }
      };

      const topRow = make("div", "pp-lp-deck-top");
      const titleGroup = make("div", "pp-lp-deck-title-col");
      const nameRow = make("div", "pp-deck-title-group");
      const scopePill = make("span", "pp-deck-scope-pill is-spatial", `Box #${sp.boxNumber}`);
      scopePill.title = `MOSS Spatial Box #${sp.boxNumber} (${sp.role}): ${sp.label}`;
      nameRow.append(scopePill);
      if (alsoGlobal) {
        const dupPill = make("span", "pp-deck-scope-pill is-dup", "Also Global");
        dupPill.title = "Also active globally · Deduplicated at runtime";
        nameRow.append(dupPill);
      }
      const nameEl = make("button", "pp-deck-name", shortName(sp.name));
      nameEl.type = "button";
      nameEl.addEventListener("click", () => inspectLora(catKey, { focusPane: true }));
      nameRow.append(nameEl);
      titleGroup.append(nameRow);

      const quickActions = make("div", "pp-lp-deck-actions");
      const isStrict = sp.feather <= 0.08;
      const featherBtn = make("button", `pp-deck-btn pp-deck-feather${isStrict ? " is-strict" : ""}`, isStrict ? "Strict" : "Natural");
      featherBtn.type = "button";
      featherBtn.disabled = readOnlyNow;
      featherBtn.title = isStrict ? "Strict feather (0.05) · Click for Natural (0.15)" : "Natural feather (0.15) · Click for Strict (0.05)";
      featherBtn.addEventListener("click", () => syncSpatial({ feather: isStrict ? 0.15 : 0.05 }));

      const muteBtn = button(isMuted ? "Muted" : "Mute", () => {
        if (isMuted) {
          const prev = mutedStrengths.get(muteKey) || { model: 0.85, clip: 0.85 };
          syncSpatial({ strength_model: prev.model, strength_clip: prev.clip });
        } else {
          mutedStrengths.set(muteKey, { model: sp.model, clip: sp.clip });
          syncSpatial({ strength_model: 0, strength_clip: 0 });
        }
      }, `pp-deck-mute${isMuted ? " is-muted" : ""}`);
      muteBtn.disabled = readOnlyNow;

      const delBtn = make("button", "pp-deck-del", "×");
      delBtn.type = "button";
      delBtn.disabled = readOnlyNow;
      delBtn.title = `Remove ${shortName(sp.name)} from Box #${sp.boxNumber}`;
      delBtn.addEventListener("click", () => {
        try {
          ensureEditable();
          const prevSource = snapshot.source;
          mutedStrengths.delete(muteKey);
          const { next, changed } = removeSpatialBoxLoraInPrompt(snapshot.source, sp.boxIndex);
          if (changed) {
            applyToEditor(next, next.length, next.length);
            recordUndo(prevSource, `Removed ${shortName(sp.name)} from Box #${sp.boxNumber}`);
          }
        } catch (err) { message(err.message, true); }
      });

      quickActions.append(featherBtn, muteBtn, delBtn);
      topRow.append(titleGroup, quickActions);

      const slidersWrap = make("div", "pp-lp-deck-sliders");
      const mNum = numericInput(sp.model); mNum.min = "0"; mNum.max = "1.5"; mNum.disabled = readOnlyNow;
      const cNum = numericInput(sp.clip); cNum.min = "0"; cNum.max = "1.5"; cNum.disabled = readOnlyNow;
      const mSld = rangeSlider(sp.model, 0, 1.5); mSld.disabled = readOnlyNow;
      const cSld = rangeSlider(sp.clip, 0, 1.5); cSld.disabled = readOnlyNow;
      presentation.set(mSld, { "--pp-slider-pct": sliderPercent(sp.model, 0, 1.5) });
      presentation.set(cSld, { "--pp-slider-pct": sliderPercent(sp.clip, 0, 1.5) });

      mSld.addEventListener("input", () => { mNum.value = mSld.value; presentation.set(mSld, { "--pp-slider-pct": sliderPercent(mSld.value, 0, 1.5) }); });
      mSld.addEventListener("change", () => syncSpatial({ strength_model: Number(mNum.value), strength_clip: Number(cNum.value) }));
      cSld.addEventListener("input", () => { cNum.value = cSld.value; presentation.set(cSld, { "--pp-slider-pct": sliderPercent(cSld.value, 0, 1.5) }); });
      cSld.addEventListener("change", () => syncSpatial({ strength_model: Number(mNum.value), strength_clip: Number(cNum.value) }));
      mNum.addEventListener("change", () => syncSpatial({ strength_model: Number(mNum.value), strength_clip: Number(cNum.value) }));
      cNum.addEventListener("change", () => syncSpatial({ strength_model: Number(mNum.value), strength_clip: Number(cNum.value) }));

      const mRow = make("div", "pp-lp-slider-row is-compact");
      mRow.append(make("span", "pp-lp-slider-label", "M"), mSld, mNum);
      const cRow = make("div", "pp-lp-slider-row is-compact");
      cRow.append(make("span", "pp-lp-slider-label", "C"), cSld, cNum);
      slidersWrap.append(mRow, cRow);

      card.append(topRow, slidersWrap);
      deckItems.append(card);
    }
  }

  function reorderActiveLoRA(fromIdx, toIdx) {
    try {
      ensureEditable();
      const { next, changed } = reorderStandaloneLoraTag(snapshot.source, fromIdx, toIdx);
      if (changed) {
        applyToEditor(next, next.length, next.length);
        message("Reordered LoRA stack.");
      }
    } catch (err) {
      message(err.message, true);
    }
  }

  // =========================================================================
  // Saved LoRA Sets
  // =========================================================================
  const readSets = () => {
    const saved = readEditorPreference("loraSetsV1", []);
    return Array.isArray(saved)
      ? saved.filter(set => typeof set?.name === "string" && Array.isArray(set.entries) && set.entries.length
        && set.entries.every(entry => typeof entry?.name === "string" && [entry.model, entry.clip].every(n => Number.isFinite(n) && Math.abs(n) <= 100)))
      : [];
  };

  function saveSets(sets) {
    writeEditorPreference("loraSetsV1", sets);
    catalogPreferencesChanged.dispatchEvent(new CustomEvent("change", { detail: host }));
    renderSets();
  }

  function captureSet() {
    const entries = standaloneLoraTags(snapshot.source);
    if (!entries.length || entries.length !== loraTags(snapshot.source).length) {
      throw new Error("Save a deck of standalone LoRAs. Choices and rules must be edited in the prompt first.");
    }
    return entries.map(({ name, model, clip }) => ({ name, model, clip }));
  }

  function saveCurrentDeckAsSet() {
    try {
      const name = setNameInput.value.trim();
      if (!name) throw new Error("Give this LoRA set a name first.");
      const sets = readSets();
      if (sets.some(set => set.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
        throw new Error("A set with that name already exists.");
      }
      saveSets([...sets, { name, entries: captureSet() }]);
      setNameInput.value = "";
      message(`Saved LoRA set "${name}".`);
    } catch (error) {
      message(error.message, true);
    }
  }

  function recallSet(set, replace) {
    try {
      ensureEditable();
      const missing = set.entries.filter(entry => !names.includes(catalogName(entry.name)));
      if (missing.length) {
        throw new Error(`Set needs unavailable LoRAs: ${missing.map(e => shortName(e.name)).join(", ")}.`);
      }
      const prevSource = snapshot.source;
      let source = snapshot.source;
      if (replace) {
        const tags = standaloneLoraTags(source);
        if (tags.length !== loraTags(source).length) {
          throw new Error("Replace deck preserves prompt rules. Edit LoRA choices first or use Add.");
        }
        source = splitLoraDock(source).body;
      }
      const text = set.entries.map(entry => formatLoraTag(entry, entry.model, entry.clip)).join(" ");
      const next = dockLoraText(source, { appendLora: text });
      applyToEditor(next, next.length, next.length);
      if (replace) recordUndo(prevSource, `Replaced deck with "${set.name}"`);
      message(`${replace ? "Recalled" : "Added"} set "${set.name}".`);
    } catch (error) {
      message(error.message, true);
    }
  }

  function renderSets() {
    setsList.replaceChildren();
    const sets = readSets();
    if (!sets.length) {
      setsList.append(make("p", "pp-tool-note", "Save active LoRA stacks with their Model & CLIP strengths for 1-click recall across sessions."));
      return;
    }
    for (const set of sets) {
      const row = make("div", "pp-lora-set");
      row.append(
        make("strong", "", set.name),
        make("small", "pp-lora-set-description", set.entries.map(e => `${shortName(e.name)} (${formatStrengthBadge(e.model, e.clip)})`).join(" · ")),
      );
      const actions = make("div", "pp-lora-set-actions");
      actions.append(
        button("Add", () => recallSet(set, false), "wg-button pp-lora-chip-btn"),
        button("Replace", () => recallSet(set, true), "wg-button pp-lora-chip-btn"),
        button("Update", () => {
          try {
            const entries = captureSet();
            saveSets(readSets().map(item => item.name === set.name ? { ...item, entries } : item));
            message(`Updated "${set.name}" from active deck.`);
          } catch (error) { message(error.message, true); }
        }, "wg-button pp-lora-chip-btn"),
        button("Delete", () => {
          const previous = readSets();
          saveSets(previous.filter(item => item.name !== set.name));
          const undo = button("Undo delete", () => {
            const latest = readSets();
            if (!latest.some(item => item.name === set.name)) saveSets([...latest, set]);
          }, "wg-button pp-lora-chip-btn");
          setsList.append(undo);
        }, "wg-button pp-lora-chip-btn danger-quiet"),
      );
      row.append(actions);
      setsList.append(row);
    }
  }

  // =========================================================================
  // Intentional LoRA Audition Lab Logic
  // =========================================================================
  let auditionCode = "";
  let auditionStagedLora = "";
  let auditionStagedTriggers = "";

  function syncAuditionSlidersFromInputs() {
    const mVal = Math.max(-2, Math.min(2, Number(audModel.value) || 0));
    const cVal = Math.max(-2, Math.min(2, Number(audClip.value) || 0));
    audModelSlider.value = String(mVal);
    audClipSlider.value = String(cVal);
    presentation.set(audModelSlider, { "--pp-slider-pct": sliderPercent(mVal, -2, 2) });
    presentation.set(audClipSlider, { "--pp-slider-pct": sliderPercent(cVal, -2, 2) });
  }

  audModelSlider.addEventListener("input", () => {
    audModel.value = audModelSlider.value;
    if (audLinked.checked) {
      audClip.value = audModel.value;
      audClipSlider.value = audModelSlider.value;
    }
    syncAuditionSlidersFromInputs();
    updateAudition();
  });
  audClipSlider.addEventListener("input", () => {
    audLinked.checked = false;
    audClip.value = audClipSlider.value;
    syncAudLinkBtn();
    syncAuditionSlidersFromInputs();
    updateAudition();
  });
  audModel.addEventListener("input", () => {
    if (audLinked.checked) audClip.value = audModel.value;
    syncAuditionSlidersFromInputs();
    updateAudition();
  });
  audClip.addEventListener("input", () => {
    audLinked.checked = false;
    syncAudLinkBtn();
    syncAuditionSlidersFromInputs();
    updateAudition();
  });
  audSweep.addEventListener("input", () => {
    if (audSweep.value.trim() && audMode.value === "stack") audMode.value = "cycle";
    renderSweepStepPills();
    updateAudition();
  });
  audMode.addEventListener("change", updateAudition);
  audOff.addEventListener("change", updateAudition);
  audTriggersInput.addEventListener("input", updateAudition);

  function openAuditionFor(targetNames, { replaceTag = null, modelStrength = null, clipStrength = null, presetMode = null, presetSweep = null, presetOff = null } = {}) {
    const resolvedList = targetNames.map(n => catalogName(n)).filter(Boolean);
    if (!resolvedList.length) return;
    auditionReturnPane = isWideLayout ? rightPaneTab : compactTab;
    if (auditionReturnPane === "audition") auditionReturnPane = isWideLayout ? "inspector" : "library";

    auditionNames = new Set(resolvedList);
    auditionReplaceTag = replaceTag;
    auditionBaseline = replaceTag ? { model: replaceTag.model, clip: replaceTag.clip } : null;

    if (replaceTag) {
      audModel.value = String(replaceTag.model);
      audClip.value = String(replaceTag.clip);
      audLinked.checked = replaceTag.model === replaceTag.clip;
    } else if (modelStrength != null) {
      audModel.value = String(modelStrength);
      audClip.value = String(clipStrength ?? modelStrength);
      audLinked.checked = audModel.value === audClip.value;
    } else {
      audModel.value = "1";
      audClip.value = "1";
      audLinked.checked = true;
    }

    if (presetMode) audMode.value = presetMode;
    else if (resolvedList.length > 1 && audMode.value === "stack") audMode.value = "cycle";
    if (presetSweep !== null) audSweep.value = presetSweep;
    if (presetOff !== null) audOff.checked = presetOff;

    syncAudLinkBtn();
    syncAuditionSlidersFromInputs();
    renderSweepStepPills();
    renderAuditionTargetsAndTriggers();
    updateAudition();
    activatePane("audition", { ensureOpen: true });
    clearBatchSelection();
  }

  function discardAudition() {
    auditionNames.clear();
    auditionReplaceTag = null;
    auditionBaseline = null;
    audSweep.value = "";
    audMode.value = "stack";
    audOff.checked = false;
    audTriggersInput.value = "";
    for (const c of presetChips) c.classList.remove("is-active");
    renderSweepStepPills();
    renderAuditionTargetsAndTriggers();
    updateAudition();
    activatePane(auditionReturnPane || (isWideLayout ? "inspector" : "library"));
    message("Audition discarded. Prompt unchanged.");
  }

  function renderAuditionTargetsAndTriggers() {
    for (const el of auditionTargetsWrap.children) presentation.release(el);
    auditionTargetsWrap.replaceChildren();
    audTriggersChips.replaceChildren();

    const hasTargets = auditionNames.size > 0;
    auditionEmpty.hidden = hasTargets;
    auditionWorkspace.hidden = !hasTargets;
    auditionFooter.hidden = !hasTargets;

    auditionTabBadge.hidden = !hasTargets;
    auditionTabBadge.textContent = String(auditionNames.size);

    if (!hasTargets) {
      auditionBaselineBadge.hidden = true;
      auditionEmpty.replaceChildren();
      const iconEl = make("div", "pp-lp-empty-icon");
      iconEl.innerHTML = svgIcon("sparkles", 22);
      auditionEmpty.append(
        iconEl,
        make("strong", "", "LoRA Audition Lab"),
        make("p", "pp-tool-note", "Test Model & CLIP strengths independently, build multi-step sweeps, or A/B compare multiple LoRAs — without interrupting your browsing."),
      );
      const quickBtns = make("div", "pp-lp-empty-actions");
      if (inspectedName) {
        quickBtns.append(button(`Audition ${shortName(inspectedName)}`, () => openAuditionFor([inspectedName]), "wg-button pp-lora-chip-btn", "sparkles"));
      }
      const firstActive = loraTags(snapshot.source)[0];
      if (firstActive && catalogName(firstActive.name) !== inspectedName) {
        quickBtns.append(button(`Audition active: ${shortName(firstActive.name)}`, () => openAuditionFor([firstActive.name], { replaceTag: firstActive }), "wg-button pp-lora-chip-btn", "bolt"));
      }
      if (quickBtns.childElementCount) auditionEmpty.append(quickBtns);
      return;
    }

    if (auditionBaseline) {
      auditionBaselineBadge.hidden = false;
      auditionBaselineBadge.textContent = `Baseline ${formatStrengthBadge(auditionBaseline.model, auditionBaseline.clip)}`;
    } else {
      auditionBaselineBadge.hidden = true;
    }

    const themeNow = loadTheme();
    for (const name of auditionNames) {
      const chip = make("div", "pp-lp-aud-chip");
      presentation.set(chip, { "--pp-lora-color": colorForLora(name, themeNow) });
      chip.append(make("span", "pp-lp-aud-chip-name", shortName(name)));
      const rm = make("button", "pp-lp-aud-chip-rm", "×");
      rm.type = "button";
      rm.title = `Remove ${shortName(name)} from audition`;
      rm.addEventListener("click", () => {
        auditionNames.delete(name);
        if (auditionReplaceTag && catalogName(auditionReplaceTag.name) === name) {
          auditionReplaceTag = null;
          auditionBaseline = null;
        }
        renderAuditionTargetsAndTriggers();
        updateAudition();
      });
      chip.append(rm);
      auditionTargetsWrap.append(chip);
    }

    if (inspectedName && !auditionNames.has(inspectedName)) {
      const addInspBtn = button(`+ Compare ${shortName(inspectedName)}`, () => {
        auditionNames.add(inspectedName);
        if (auditionNames.size > 1 && audMode.value === "stack") audMode.value = "cycle";
        renderAuditionTargetsAndTriggers();
        updateAudition();
      }, "wg-button pp-lora-chip-btn");
      auditionTargetsWrap.append(addInspBtn);
    }

    // Show Suggested Strength button for single LoRA if metadata provides it
    const [first] = auditionNames;
    const firstMeta = auditionNames.size === 1 ? metadataCache.get(first) : null;
    if (Number.isFinite(firstMeta?.recommended_strength)) {
      audSuggestedBtn.hidden = false;
      audSuggestedBtn.textContent = `Suggested ${firstMeta.recommended_strength}`;
    } else {
      audSuggestedBtn.hidden = true;
    }

    // Aggregate trigger chips for all auditioned LoRAs
    const seenTrigs = new Set();
    const collectedTrigs = [];
    for (const name of auditionNames) {
      const m = metadataCache.get(name);
      if (!m?.triggers) {
        getMetadata(name).then(() => {
          if (!dead && auditionNames.has(name)) renderAuditionTargetsAndTriggers();
        });
        continue;
      }
      for (const t of m.triggers) {
        const lower = t.toLocaleLowerCase();
        if (seenTrigs.has(lower)) continue;
        seenTrigs.add(lower);
        collectedTrigs.push(t);
      }
    }
    if (!collectedTrigs.length) {
      audTriggersChips.append(make("span", "pp-tool-note", "No local trigger words for selected LoRA(s)."));
    } else {
      for (const trig of collectedTrigs) {
        const chip = button(trig, () => {
          const parts = audTriggersInput.value.split(",").map(x => x.trim()).filter(Boolean);
          const idx = parts.findIndex(p => p.toLocaleLowerCase() === trig.toLocaleLowerCase());
          if (idx >= 0) parts.splice(idx, 1);
          else parts.push(trig);
          audTriggersInput.value = parts.join(", ");
          chip.classList.toggle("is-staged", idx < 0);
          updateAudition();
        }, "pp-lora-trigger-chip");
        const isStaged = audTriggersInput.value.split(",").some(x => x.trim().toLocaleLowerCase() === trig.toLocaleLowerCase());
        chip.classList.toggle("is-staged", isStaged);
        chip.title = `Toggle "${trig}" in audition triggers`;
        audTriggersChips.append(chip);
      }
    }
  }

  function updateAudition() {
    if (audLinked.checked) audClip.value = audModel.value;
    audOff.disabled = audMode.value === "stack";
    if (audOff.disabled) audOff.checked = false;

    audModeNote.textContent = audMode.value === "batch"
      ? "Unmarked choices enumerate in Combinatorial."
      : audMode.value === "cycle"
      ? "Advances to the next strength or LoRA alternative on each generation."
      : audMode.value === "stack"
      ? "Stacks all selected LoRAs simultaneously at the configured strengths."
      : "Zero disables a LoRA cleanly without loading its weights.";

    try {
      ensureEditable();
      if (!auditionNames.size) throw new Error("Choose a LoRA to audition.");
      if (!audModel.value.trim() || !audClip.value.trim()) throw new Error("Enter both Model and CLIP strengths.");
      const strengths = parseLoraStrengths(audSweep.value);

      const loraCode = buildLoraExpression({
        names: [...auditionNames],
        model: Number(audModel.value),
        clip: Number(audClip.value),
        linked: audLinked.checked,
        strengths,
        mode: audMode.value,
        off: audOff.checked,
      });

      const baseSource = auditionReplaceTag
        ? `${snapshot.source.slice(0, auditionReplaceTag.start)} ${snapshot.source.slice(auditionReplaceTag.end)}`
        : snapshot.source;
      const triggers = missingLoraTriggers(baseSource, audTriggersInput.value);
      auditionStagedLora = loraCode;
      auditionStagedTriggers = triggers;
      auditionCode = triggers ? `${loraCode} ${triggers}` : loraCode;
      audPreviewCode.textContent = auditionCode;
      audApplyBtn.disabled = false;
      audApplyBtn.textContent = auditionReplaceTag
        ? "Update Active LoRA"
        : (audMode.value === "stack" ? "Apply to Prompt" : "Apply Audition");
    } catch (error) {
      auditionCode = "";
      auditionStagedLora = "";
      auditionStagedTriggers = "";
      audPreviewCode.textContent = error.message;
      audApplyBtn.disabled = true;
    }
  }

  function commitAudition() {
    try {
      ensureEditable();
      updateAudition();
      if (!auditionCode || audApplyBtn.disabled) return;
      const prevSource = snapshot.source;
      let next;
      if (auditionReplaceTag) {
        const replaced = `${snapshot.source.slice(0, auditionReplaceTag.start)}${auditionStagedLora}${snapshot.source.slice(auditionReplaceTag.end)}`;
        if (standaloneLoraTags(replaced).length > 0 || LORA_DOCK_HEADER_RE.test(replaced)) {
          next = dockLoraText(replaced, { appendTriggers: auditionStagedTriggers });
        } else {
          next = auditionStagedTriggers ? `${replaced.trimEnd()} ${auditionStagedTriggers}` : replaced;
        }
      } else {
        next = dockLoraText(snapshot.source, { appendLora: auditionStagedLora, appendTriggers: auditionStagedTriggers });
      }
      const end = next.length;
      const start = Math.max(0, end - auditionStagedLora.length);
      if (!keepOpen) close();
      editor.focus({ preventScroll: true });
      applyToEditor(next, start, end);
      recordUndo(prevSource, "Applied LoRA audition");
      if (keepOpen) {
        auditionReplaceTag = null;
        auditionBaseline = null;
        audTriggersInput.value = "";
        renderAuditionTargetsAndTriggers();
        updateAudition();
        message("Audition applied to prompt.");
      }
    } catch (err) {
      message(err.message, true);
    }
  }

  // =========================================================================
  // Metadata Fetching & Incremental Patching
  // =========================================================================
  const metadataQueue = new Set();
  let metadataFrame = 0;

  async function getMetadata(name) {
    const key = catalogName(name);
    const cached = metadataCache.get(key) || metadataCache.get(name);
    if (cached && (cached._full || cached.triggers !== undefined || cached.metadata_sources !== undefined)) {
      return cached;
    }
    const id = revision;
    try {
      const info = await API.loraInfo(key);
      if (dead || id !== revision) return cached || null;
      if (info && !info.error) {
        const enriched = { ...cached, ...info, _full: true };
        metadataCache.set(key, enriched);
        metadataCache.set(name, enriched);
        return enriched;
      }
    } catch {}
    return cached || null;
  }

  async function chooseThumbnail(name) {
    const input = make("input");
    input.type = "file";
    input.accept = "image/png,image/jpeg,image/webp";
    input.addEventListener("change", async () => {
      const file = input.files?.[0];
      if (!file || dead) return;
      if (file.size > 8 * 1024 * 1024) { message("Choose an image up to 8 MB.", true); return; }
      try {
        const result = await API.setLoraThumbnail(catalogName(name), file);
        if (result?.error || result?.ok === false) throw new Error(result.error || "Could not save thumbnail");
        if (dead) return;
        revision += 1;
        metadataPending.clear();
        metadataCache.delete(catalogName(name));
        renderList(false, true);
        if (inspectedName === catalogName(name)) inspectLora(name);
        message("Custom thumbnail saved. Original model preview is preserved.");
      } catch (error) {
        if (!dead) message(error.message, true);
      }
    }, { once: true });
    input.click();
  }

  async function removeThumbnail(name) {
    try {
      const result = await API.removeLoraThumbnail(catalogName(name));
      if (result?.error || result?.ok === false) throw new Error(result.error || "Could not remove thumbnail");
      if (dead) return;
      revision += 1;
      metadataPending.clear();
      metadataCache.delete(catalogName(name));
      renderList(false, true);
      if (inspectedName === catalogName(name)) inspectLora(name);
      message("Custom thumbnail removed.");
    } catch (error) {
      if (!dead) message(error.message, true);
    }
  }

  function resolveMetadataInflight(batch) {
    for (const name of batch) {
      metadataPending.delete(name);
      metadataInflight.delete(name);
      const resolve = metadataResolvers.get(name);
      metadataResolvers.delete(name);
      resolve?.();
    }
  }

  function clearAllMetadataPending() {
    metadataQueue.clear();
    metadataPending.clear();
    for (const resolve of metadataResolvers.values()) resolve?.();
    metadataResolvers.clear();
    metadataInflight.clear();
  }

  const requestMetadata = name => {
    if (metadataCache.has(name) || metadataPending.has(name)) return;
    metadataPending.add(name);
    metadataQueue.add(name);
    if (!metadataInflight.has(name)) {
      let resolve;
      metadataInflight.set(name, new Promise(r => { resolve = r; }));
      metadataResolvers.set(name, resolve);
    }
    if (!metadataFrame) metadataFrame = setTimeout(flushMetadata, 0);
  };

  let navMetaRefreshTimer = 0;
  function scheduleNavMetaRefresh() {
    if (navMetaRefreshTimer) return;
    navMetaRefreshTimer = setTimeout(() => {
      navMetaRefreshTimer = 0;
      if (!dead && loaded) renderNavRail();
    }, 220);
  }

  async function flushMetadata() {
    metadataFrame = 0;
    const batch = [...metadataQueue].slice(0, 80);
    const id = revision;
    batch.forEach(name => metadataQueue.delete(name));
    try {
      const res = await API.loraBatchInfo(batch);
      if (dead || id !== revision) return;
      for (const name of batch) metadataCache.set(name, res?.info?.[name] || {});
      resolveMetadataInflight(batch);
      patchBatchMetadata(batch);
      scheduleNavMetaRefresh();
      if (batchAffectsCurrentView(batch)) renderList(false, false, { resetScroll: false });
    } catch (error) {
      if (id === revision) resolveMetadataInflight(batch);
      if (!dead && id === revision) {
        batch.forEach(name => metadataCache.set(name, {}));
        message(`Local metadata could not be loaded: ${error.message}.`, true);
      }
    } finally {
      if (id === revision) resolveMetadataInflight(batch);
      if (!dead && metadataQueue.size) metadataFrame = setTimeout(flushMetadata, 0);
    }
  }

  function batchAffectsCurrentView(batch) {
    const query = search.value.trim().toLocaleLowerCase();
    const needsMetaCheck = Boolean(query) || activeFilter === "triggers" || activeFilter === "missing-preview" || baseModelFilter !== "all" || activeSort === "triggers";
    if (!needsMetaCheck) return false;
    const currentSet = new Set((collection?.items || []).map(item => item.name));
    return batch.some(name => {
      if (currentSet.has(name)) return activeSort === "triggers";
      const meta = metadataCache.get(name);
      if (activeFilter === "triggers" && meta?.triggers?.length > 0) return true;
      if (activeFilter === "missing-preview" && meta?.has_preview === false) return true;
      if (baseModelFilter !== "all" && meta?.base_model === baseModelFilter) return true;
      if (query) {
        return [meta?.base_model, meta?.title, meta?.author, ...(meta?.triggers || []), ...(meta?.tags || [])]
          .some(v => typeof v === "string" && v.toLocaleLowerCase().includes(query));
      }
      return false;
    });
  }

  // =========================================================================
  // Catalog Card / Row Rendering & In-Place DOM Patching
  // =========================================================================
  const updateCountText = (matchCount = lastMatchCount) => {
    if (!loaded) {
      countMeta.textContent = loadError || "Loading catalog…";
      return;
    }
    const total = names.length;
    countMeta.textContent = matchCount === total
      ? `${total} LoRA${total === 1 ? "" : "s"}`
      : `${matchCount} of ${total}`;
    countMeta.title = `${matchCount} shown · ${total} total local LoRAs`;
  };

  function patchItemNode(el, name, shared = sharedRenderTheme(), activeMap = getActiveMap()) {
    if (!el) return;
    const meta = metadataCache.get(name);
    const isInspected = inspectedName === name;
    const isBatchChecked = batchSelected.has(name);
    const activeEntry = activeMap.get(name) || null;
    const isInPrompt = Boolean(activeEntry);
    const isFav = favorites.has(name);
    const isCard = el.classList.contains("pp-lora-card");

    el.classList.toggle("is-inspected", isInspected);
    el.classList.toggle("is-batch-selected", isBatchChecked);
    el.classList.toggle("is-in-prompt", isInPrompt);
    el.classList.toggle("is-favorited", isFav);

    presentation.set(el, {
      "--pp-lora-color": colorForLora(name, shared.theme),
      "--pp-lora-text": textColorForLora(name, shared.theme),
    });

    const checkBtn = el.querySelector(".pp-lp-check-btn");
    if (checkBtn) {
      checkBtn.classList.toggle("is-checked", isBatchChecked);
      checkBtn.setAttribute("aria-pressed", String(isBatchChecked));
      checkBtn.innerHTML = isBatchChecked ? svgIcon("check", 11) : "";
    }

    const activeBadge = el.querySelector(".pp-lora-in-prompt-badge");
    if (activeBadge) {
      activeBadge.hidden = !isInPrompt;
      if (isInPrompt) {
        activeBadge.textContent = activeEntry.type === "spatial"
          ? `#${activeEntry.spatial.boxNumber} ${formatStrengthBadge(activeEntry.spatial.model, activeEntry.spatial.clip)}`
          : formatStrengthBadge(activeEntry.tag.model, activeEntry.tag.clip);
      }
    }

    const star = el.querySelector(".pp-lp-star-btn");
    if (star) {
      star.textContent = isFav ? "★" : "☆";
      star.classList.toggle("is-active", isFav);
      star.setAttribute("aria-pressed", String(isFav));
      star.title = isFav ? "Remove from favorites" : "Add to favorites";
    }

    const addBtn = el.querySelector(".pp-lp-activate-btn");
    if (addBtn) {
      addBtn.classList.toggle("is-active", isInPrompt && !swapTag);
      addBtn.classList.toggle("is-swap", Boolean(swapTag));
      if (swapTag) {
        addBtn.textContent = isCard ? "Swap" : "⇄";
        addBtn.title = `Replace ${shortName(swapTag.name)} with ${shortName(name)}`;
      } else if (isInPrompt) {
        addBtn.textContent = isCard ? "✓ Active" : "✓";
        addBtn.title = `Active in prompt · Click to remove ${shortName(name)} (undoable)`;
      } else {
        addBtn.textContent = isCard ? "+ Add" : "+";
        addBtn.title = `Add ${shortName(name)} to prompt`;
      }
    }

    const titleEl = el.querySelector(isCard ? ".pp-lora-card-body > strong" : ".pp-lora-row-info > strong");
    if (titleEl) {
      titleEl.textContent = meta?.title || shortName(name);
    }

    const modelBadge = el.querySelector(".pp-lora-model-badge");
    if (modelBadge) {
      modelBadge.textContent = meta?.base_model || "";
      if (isCard) modelBadge.hidden = !meta?.base_model;
      else {
        modelBadge.classList.toggle("is-empty", !meta?.base_model);
        modelBadge.setAttribute("aria-hidden", String(!meta?.base_model));
      }
    }

    if (isCard) {
      const metaEl = el.querySelector(".pp-lora-card-meta");
      if (metaEl) {
        let trigPill = metaEl.querySelector(".pp-lora-card-triggers");
        if (meta?.triggers?.length) {
          const text = `${meta.triggers.length} trig`;
          if (!trigPill) {
            trigPill = make("span", "pp-lora-card-triggers", text);
            metaEl.append(trigPill);
          } else {
            trigPill.textContent = text;
          }
        } else if (trigPill) {
          trigPill.remove();
        }
      }
    }

    el.title = [
      name,
      meta?.base_model,
      meta?.triggers?.length && `Triggers: ${meta.triggers.slice(0, 8).join(", ")}`,
    ].filter(Boolean).join("\n");
  }

  function patchMountedNodes() {
    const shared = sharedRenderTheme();
    const activeMap = getActiveMap();
    for (const el of list.querySelectorAll("[data-lora-name]")) {
      patchItemNode(el, el.dataset.loraName, shared, activeMap);
    }
  }

  function syncCardStatesInDom() {
    for (const el of list.querySelectorAll("[data-lora-name]")) {
      const n = el.dataset.loraName;
      el.classList.toggle("is-inspected", inspectedName === n);
      const checked = batchSelected.has(n);
      el.classList.toggle("is-batch-selected", checked);
      const checkBtn = el.querySelector(".pp-lp-check-btn");
      if (checkBtn) {
        checkBtn.classList.toggle("is-checked", checked);
        checkBtn.setAttribute("aria-pressed", String(checked));
        checkBtn.innerHTML = checked ? svgIcon("check", 11) : "";
      }
    }
  }

  function patchBatchMetadata(batch) {
    const batchSet = new Set(batch);
    const shared = sharedRenderTheme();
    const activeMap = getActiveMap();
    for (const el of list.querySelectorAll("[data-lora-name]")) {
      const name = el.dataset.loraName;
      if (!batchSet.has(name)) continue;
      patchItemNode(el, name, shared, activeMap);
      const meta = metadataCache.get(name);
      if (meta?.preview_width && meta?.preview_height && !el.classList.contains("pp-media-loaded")) {
        collection?.notifyMediaDimensions(el, meta.preview_width, meta.preview_height);
      }
    }
  }

  function handleQuickActivateClick(name) {
    if (swapTag) {
      replaceActiveTagWithLora(swapTag, name);
      return;
    }
    const activeEntry = getActiveMap().get(name);
    if (activeEntry?.type === "global") {
      removeGlobalTag(activeEntry.tag, `${activeEntry.tag.name}\x000`);
    } else if (activeEntry?.type === "spatial") {
      inspectLora(name, { focusPane: true });
      message("Spatial box LoRAs can be adjusted in the Inspector or Deck.");
    } else {
      activateLora(name);
    }
  }

  function toggleFavorite(name) {
    if (favorites.has(name)) favorites.delete(name);
    else if (favorites.size < 512) favorites.add(name);
    persist();
    renderNavRail();
    if (activeFilter === "favorites" || activeSort === "favs") {
      renderList();
      return;
    }
    patchMountedNodes();
    syncBatchBar();
  }

  // =========================================================================
  // Keyboard Navigation (Roving TabIndex + Non-Intrusive Desktop Shortcuts)
  // =========================================================================
  function syncRovingTabIndex() {
    const mounted = [...list.querySelectorAll("[data-lora-name]")];
    if (!mounted.length) return;
    let activeEl = focusedLoraName ? mounted.find(el => el.dataset.loraName === focusedLoraName) : null;
    if (!activeEl) {
      activeEl = mounted[0];
      if (activeEl?.dataset.loraName && (!focusedLoraName || !collection?.items?.some(it => it.name === focusedLoraName))) {
        focusedLoraName = activeEl.dataset.loraName;
      }
    }
    for (const el of mounted) el.tabIndex = el === activeEl ? 0 : -1;
  }

  function focusCatalogIndex(targetIndex) {
    const items = collection?.items;
    if (!items?.length) return;
    const index = Math.max(0, Math.min(items.length - 1, targetIndex));
    const item = items[index];
    if (!item) return;
    focusedLoraName = item.name;

    if (prefs.viewMode === "filmstrip") {
      selectVisualIndex(collection, index);
      syncRovingTabIndex();
      list.querySelector(".pp-film-detail [data-lora-name]")?.focus?.({ preventScroll: true });
      return;
    }

    const cs = typeof getComputedStyle === "function" ? getComputedStyle(list) : null;
    const padTop = parseFloat(cs?.paddingTop) || 0;
    const padBottom = parseFloat(cs?.paddingBottom) || 0;
    const viewHeight = list.clientHeight || 240;

    if (prefs.viewMode === "masonry") {
      const rect = visualItemRect(collection, index);
      if (index === 0) {
        if (list.scrollTop !== 0) list.scrollTop = 0;
      } else if (rect) {
        const itemTop = padTop + rect.y;
        const itemBottom = itemTop + rect.height + padBottom;
        if (itemTop < list.scrollTop + padTop) list.scrollTop = Math.max(0, itemTop - padTop);
        else if (itemBottom > list.scrollTop + viewHeight) list.scrollTop = Math.max(0, itemBottom - viewHeight);
      }
    } else {
      const cols = prefs.viewMode === "gallery" ? Math.max(1, collection.columns()) : 1;
      const stride = prefs.viewMode === "gallery" ? collection.effectiveCardHeight(cols) : collection.estimateRowHeight;
      const row = Math.floor(index / cols);
      if (index === 0) {
        if (list.scrollTop !== 0) list.scrollTop = 0;
      } else {
        const itemTop = padTop + row * stride;
        const itemBottom = itemTop + stride + padBottom;
        if (itemTop < list.scrollTop + padTop) list.scrollTop = Math.max(0, itemTop - padTop);
        else if (itemBottom > list.scrollTop + viewHeight) list.scrollTop = Math.max(0, itemBottom - viewHeight);
      }
    }

    collection.render();
    syncRovingTabIndex();
    const el = [...list.querySelectorAll("[data-lora-name]")].find(node => node.dataset.loraName === item.name);
    el?.focus?.({ preventScroll: true });
    el?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }

  list.addEventListener("focusin", event => {
    const itemEl = event.target instanceof Element ? event.target.closest("[data-lora-name]") : null;
    if (itemEl?.dataset.loraName) {
      focusedLoraName = itemEl.dataset.loraName;
      syncRovingTabIndex();
    }
  });

  list.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const targetEl = event.target instanceof Element ? event.target : null;
    if (!targetEl || targetEl.closest(".pp-film-strip, input, select, textarea")) return;
    const itemEl = targetEl.closest("[data-lora-name]");
    if (!itemEl || itemEl !== targetEl) return;
    const itemName = itemEl.dataset.loraName;

    // Distinct keyboard actions matching Browsing != Selecting != Auditioning != Activating
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      inspectLora(itemName, { focusPane: !isWideLayout });
      return;
    }
    if (event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      toggleBatchSelected(itemName, { shiftKey: event.shiftKey });
      return;
    }
    const lower = event.key.toLowerCase();
    if (!event.shiftKey && lower === "a") {
      event.preventDefault();
      event.stopPropagation();
      handleQuickActivateClick(itemName);
      return;
    }
    if (!event.shiftKey && lower === "f") {
      event.preventDefault();
      event.stopPropagation();
      toggleFavorite(itemName);
      return;
    }
    if (!event.shiftKey && lower === "i") {
      event.preventDefault();
      event.stopPropagation();
      inspectLora(itemName, { focusPane: true });
      return;
    }
    if (!event.shiftKey && lower === "l") {
      event.preventDefault();
      event.stopPropagation();
      openAuditionFor([itemName]);
      return;
    }

    if (event.shiftKey || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(event.key)) return;
    const items = collection?.items;
    if (!items?.length) return;
    const index = items.findIndex(item => item.name === itemName);
    if (index < 0) return;

    let nextIndex = index;
    if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = items.length - 1;
    else if (prefs.viewMode === "filmstrip") {
      if (event.key === "ArrowLeft" || event.key === "ArrowUp") nextIndex = Math.max(0, index - 1);
      else if (event.key === "ArrowRight" || event.key === "ArrowDown") nextIndex = Math.min(items.length - 1, index + 1);
      else if (event.key === "PageUp") nextIndex = Math.max(0, index - 5);
      else if (event.key === "PageDown") nextIndex = Math.min(items.length - 1, index + 5);
    } else if (prefs.viewMode === "masonry") {
      if (event.key === "ArrowUp") nextIndex = visualNeighborIndex(collection, index, "up");
      else if (event.key === "ArrowDown") nextIndex = visualNeighborIndex(collection, index, "down");
      else if (event.key === "ArrowLeft") nextIndex = visualNeighborIndex(collection, index, "left");
      else if (event.key === "ArrowRight") nextIndex = visualNeighborIndex(collection, index, "right");
      else {
        const dir = event.key === "PageUp" ? "up" : "down";
        for (let step = 0; step < 3; step += 1) nextIndex = visualNeighborIndex(collection, nextIndex, dir);
      }
    } else if (prefs.viewMode === "gallery") {
      const cols = Math.max(1, collection?.columns?.() || 1);
      const cardH = Math.max(1, collection?.effectiveCardHeight?.(cols) || 150);
      const pageRows = Math.max(1, Math.floor((list.clientHeight || 240) / cardH));
      if (event.key === "ArrowLeft") nextIndex = Math.max(0, index - 1);
      else if (event.key === "ArrowRight") nextIndex = Math.min(items.length - 1, index + 1);
      else if (event.key === "ArrowUp") nextIndex = Math.max(0, index - cols);
      else if (event.key === "ArrowDown") nextIndex = Math.min(items.length - 1, index + cols);
      else if (event.key === "PageUp") nextIndex = Math.max(0, index - pageRows * cols);
      else if (event.key === "PageDown") nextIndex = Math.min(items.length - 1, index + pageRows * cols);
    } else {
      const rowH = Math.max(1, collection?.estimateRowHeight || 48);
      const pageRows = Math.max(1, Math.floor((list.clientHeight || 240) / rowH));
      if (event.key === "ArrowUp" || event.key === "ArrowLeft") nextIndex = Math.max(0, index - 1);
      else if (event.key === "ArrowDown" || event.key === "ArrowRight") nextIndex = Math.min(items.length - 1, index + 1);
      else if (event.key === "PageUp") nextIndex = Math.max(0, index - pageRows);
      else if (event.key === "PageDown") nextIndex = Math.min(items.length - 1, index + pageRows);
    }
    event.preventDefault();
    event.stopPropagation();
    if (nextIndex !== index) focusCatalogIndex(nextIndex);
  });

  // Workspace-scoped keyboard shortcuts (never attached globally to document)
  host.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.isComposing) return;
    const targetEl = event.target instanceof Element ? event.target : null;
    const isTextControl = Boolean(targetEl?.closest("input, textarea, select, [contenteditable]"));

    if (event.key === "Escape") {
      if (navDrawerOpen) {
        event.preventDefault();
        event.stopPropagation();
        navDrawerOpen = false;
        syncLayoutMode();
        return;
      }
      if (swapTag) {
        event.preventDefault();
        event.stopPropagation();
        exitSwapMode();
        return;
      }
      if (batchSelected.size > 0) {
        event.preventDefault();
        event.stopPropagation();
        clearBatchSelection();
        return;
      }
      if (!isWideLayout && compactTab !== "library") {
        event.preventDefault();
        event.stopPropagation();
        activatePane("library");
        return;
      }
    }

    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (event.key === "1") { event.preventDefault(); event.stopPropagation(); activatePane("library"); return; }
      if (event.key === "2") { event.preventDefault(); event.stopPropagation(); activatePane("inspector"); return; }
      if (event.key === "3") { event.preventDefault(); event.stopPropagation(); activatePane("deck"); return; }
      if (event.key === "4") { event.preventDefault(); event.stopPropagation(); activatePane("audition"); return; }
    }

    const isSlash = event.key === "/" && !isTextControl && !event.altKey && !event.ctrlKey && !event.metaKey;
    const isFind = (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "f";
    if (isSlash || isFind) {
      event.preventDefault();
      event.stopPropagation();
      if (!isWideLayout && compactTab !== "library") activatePane("library");
      search.focus();
      search.select();
    }
  });

  // =========================================================================
  // Virtual Catalog Rendering
  // =========================================================================
  let catalogWidth = 0;
  let catalogHeight = 0;

  function attachContextMenu(element, name) {
    element.addEventListener("contextmenu", event => {
      event.preventDefault();
      event.stopPropagation();
      const parentFolder = normalizeFolderPath(loraFolderPath(name));
      const isFolderFav = Boolean(parentFolder && favoriteFolders.has(parentFolder));
      const activeEntry = getActiveMap().get(name);

      openCtxMenu(event.clientX, event.clientY, [
        { label: "Inspect details & triggers", onSelect: () => inspectLora(name, { focusPane: true }), group: "details" },
        {
          label: activeEntry?.type === "global" ? "Remove from prompt" : "Add to prompt",
          onSelect: () => handleQuickActivateClick(name),
          group: "lora",
        },
        ...(swapTag ? [{
          label: `Replace "${shortName(swapTag.name)}" with this LoRA`,
          onSelect: () => replaceActiveTagWithLora(swapTag, name),
          group: "lora",
        }] : []),
        {
          label: batchSelected.has(name) ? "Remove from batch selection" : "Add to batch selection",
          onSelect: () => toggleBatchSelected(name),
          group: "lora",
        },
        { label: "Open in Audition Lab…", onSelect: () => openAuditionFor([name], { replaceTag: activeEntry?.type === "global" ? activeEntry.tag : null }), group: "audition" },
        { label: "Audition: 3-step sweep (0.4 / 0.7 / 1.0)", onSelect: () => openAuditionFor([name], { presetMode: "cycle", presetSweep: "0.4, 0.7, 1.0", presetOff: false }), group: "audition" },
        { label: "Audition: A/B Trial (0.0 vs 0.8)", onSelect: () => openAuditionFor([name], { presetMode: "cycle", presetSweep: "0.8", presetOff: true }), group: "audition" },
        { label: favorites.has(name) ? "Remove from favorites" : "Add to favorites", onSelect: () => toggleFavorite(name), group: "org" },
        ...(parentFolder ? [{
          label: isFolderFav ? `Unfavorite folder "${parentFolder}"` : `Favorite folder "${parentFolder}"`,
          icon: isFolderFav ? "starFilled" : "star",
          group: "org",
          onSelect: () => toggleFolderFavorite(parentFolder),
        }] : []),
        { label: "Set / change thumbnail…", onSelect: () => chooseThumbnail(name), group: "appearance" },
        { label: "Remove custom thumbnail", disabled: !metadataCache.get(name)?.custom_preview, onSelect: () => removeThumbnail(name), group: "appearance" },
        {
          label: "Copy trigger words",
          onSelect: async () => {
            const meta = await getMetadata(name);
            if (meta?.triggers?.length) copyTriggersList(meta.triggers);
            else message(`No trigger words found for ${shortName(name)}.`);
          },
          group: "clipboard",
        },
        {
          label: "Reset LoRA color",
          disabled: !customColorForLora(name, loadTheme()),
          onSelect: () => {
            resetLoraCustomColor(name);
            if (inspectedName === name) renderInspector(name, activeInspectorMeta, false);
          },
          group: "appearance",
        },
      ]);
    });
  }

  function renderList(geometryOnly = false, forceClearPreviews = false, { resetScroll = false } = {}) {
    if (dead) return;
    if (sidebar && list.clientWidth <= 0) {
      const state = loadSidebarDisplay();
      prefs.viewMode = state.layouts.loras || "gallery";
      prefs.images = state.chrome.images;
      prefs.fit = state.chrome.fit;
      prefs.aspect = state.aspect;
      setFit();
      syncViewMode();
      list.dataset.images = String(prefs.images);
      list.dataset.fillRows = String(state.chrome.fillRows !== false);
      updateCountText(lastMatchCount);
      return;
    }

    const uiScale = Math.max(0.75, Math.min(2, Number(sidebar ? sidebar.uiScale?.() : loadTheme().uiFontScale) || 1));
    let metrics;
    let fillRows = true;
    let rowEstimate = 52;
    let rowHeightPx = 48;

    if (sidebar) {
      const state = loadSidebarDisplay();
      prefs.viewMode = state.layouts.loras || "gallery";
      prefs.images = state.chrome.images;
      prefs.fit = state.chrome.fit;
      prefs.aspect = state.aspect;
      setFit();
      syncViewMode();
      const cs = typeof getComputedStyle === "function" ? getComputedStyle(list) : null;
      const padX = (parseFloat(cs?.paddingLeft) || 0) + (parseFloat(cs?.paddingRight) || 0);
      const innerWidth = Math.max(120, (list.clientWidth || 320) - padX);
      metrics = sidebarLayoutMetrics("loras", uiScale, innerWidth);
      fillRows = state.chrome.fillRows !== false;
      rowHeightPx = Math.ceil(metrics.rowHeight);
      rowEstimate = rowHeightPx + 4;
    } else {
      syncViewMode();
      const cs = typeof getComputedStyle === "function" ? getComputedStyle(list) : null;
      const padX = (parseFloat(cs?.paddingLeft) || 0) + (parseFloat(cs?.paddingRight) || 0);
      const rawWidth = list.clientWidth || Math.max(240, canvas.clientWidth - 16) || prefs.cardSize * 2;
      const availWidth = Math.max(120, rawWidth - padX);
      const grid = resolveSidebarGrid(availWidth, prefs.cardSize, true, 10);
      const isNaturalRatio = prefs.aspect === "natural";
      const ratio = isNaturalRatio ? 1 : (SIDEBAR_ASPECT_RATIOS[prefs.aspect] ?? 0.75);
      const baseRowH = prefs.images ? Math.max(48, Math.min(104, Math.round(prefs.cardSize * 0.38) + 14)) : 44;
      rowHeightPx = Math.ceil(baseRowH * Math.max(1, uiScale));
      rowEstimate = rowHeightPx + 4;
      metrics = {
        ...grid,
        mode: prefs.viewMode,
        aspect: prefs.aspect,
        isNaturalRatio,
        ratio,
        density: grid.cardWidth < 96 ? "tiny" : grid.cardWidth < 150 ? "micro" : "normal",
        rowHeight: rowHeightPx,
      };
    }

    list.dataset.layout = metrics.mode;
    list.dataset.density = metrics.density;
    list.dataset.aspect = metrics.aspect;
    list.dataset.images = String(prefs.images);
    list.dataset.fillRows = String(fillRows);

    const listCss = {
      "--pp-lora-card-size": `${metrics.cardWidth}px`,
      "--pp-lora-row-height": `${rowHeightPx}px`,
      "--pp-lora-ratio": (!prefs.images && !sidebar && metrics.mode === "gallery")
        ? String(Math.max(2.6, metrics.cardWidth / 34))
        : String(metrics.ratio),
      "--pp-lora-image-fit": prefs.fit,
    };
    if (!sidebar) listCss["--pp-lora-preview-size"] = `${prefs.cardSize}px`;
    const listDecl = presentation.declaration(list);
    if (!prefs.images && !sidebar && ["masonry", "filmstrip"].includes(metrics.mode)) {
      listCss["--pp-natural-ratio"] = String(Math.max(2.6, metrics.cardWidth / 34));
    } else {
      listDecl?.removeProperty("--pp-natural-ratio");
    }
    presentation.set(list, listCss);

    if (!loaded) {
      updateCountText(0);
      return;
    }

    const modeChanged = lastRenderedMode !== null && metrics.mode !== lastRenderedMode;
    const shouldResetScroll = Boolean(resetScroll || modeChanged);
    const isListMode = metrics.mode === "list";
    const structuralModeChanged = lastRenderedMode !== null && (
      (lastRenderedMode === "list") !== isListMode
      || (metrics.mode !== lastRenderedMode && (["masonry", "filmstrip"].includes(metrics.mode) || ["masonry", "filmstrip"].includes(lastRenderedMode)))
    );
    const imagesToggled = lastRenderedImages !== null && lastRenderedImages !== prefs.images;
    const needsFullRebuild = forceClearPreviews || structuralModeChanged || imagesToggled;
    if (needsFullRebuild) geometryOnly = false;

    const activeMap = getActiveMap();
    const authoredNames = new Set(activeMap.keys());
    let hits;
    if (geometryOnly && collection) {
      hits = collection.items.map(item => item.name);
    } else {
      hits = filterAndSortLoras({
        names,
        query: search.value,
        activeFilter,
        selectedFolder,
        baseModelFilter,
        activeSort,
        favorites,
        favoriteFolders,
        authoredNames,
        duplicateNames: duplicateIndex.duplicateNames,
        metadataCache,
      });
      lastMatchCount = hits.length;
    }

    updateCountText(hits.length);

    if (!hits.length) {
      if (collection) {
        previews.clear(list);
        virtual.clear();
        collection = null;
      }
      const emptyWrap = make("div", "pp-lora-empty-state");
      const hasAnyFilter = Boolean(search.value.trim()) || selectedFolder !== "all" || activeFilter !== "all" || baseModelFilter !== "all";
      let headline = "No LoRAs found";
      let detail = "Add .safetensors LoRA files to ComfyUI’s loras folder, then click Refresh.";
      if (names.length) {
        if (activeFilter === "favorites" && !search.value.trim()) {
          headline = "No favorite LoRAs yet";
          detail = "Click ☆ on any LoRA card or press F while browsing to pin your go-to models.";
        } else if (activeFilter === "active" && !search.value.trim()) {
          headline = "No active LoRAs in this prompt";
          detail = "Switch to All LoRAs and click + Add on any model to activate it.";
        } else if (activeFilter === "missing-preview") {
          headline = "Every scanned LoRA has a preview";
          detail = "All local LoRAs currently inspected have local artwork or custom thumbnails.";
        } else if (activeFilter === "duplicates") {
          headline = "No similar or duplicate LoRA names";
          detail = "Your library stems look clean with no duplicate version siblings.";
        } else {
          headline = "No matching LoRAs";
          detail = "Try widening your search query, base model facet, or folder filter.";
        }
      }
      emptyWrap.append(make("strong", "", headline), make("p", "pp-tool-empty", detail));
      if (names.length && hasAnyFilter) {
        emptyWrap.append(button("Reset filters", () => resetAllFilters(), "wg-button pp-lora-chip-btn"));
      }
      list.replaceChildren(emptyWrap);
      lastRenderedMode = metrics.mode;
      lastRenderedImages = prefs.images;
      list.scrollTop = 0;
      catalogWidth = list.clientWidth;
      catalogHeight = list.clientHeight;
      return;
    }

    const renderShared = sharedRenderTheme();
    const renderItem = name => {
      requestMetadata(name);
      const meta = metadataCache.get(name);
      const isInspected = inspectedName === name;
      const isBatchChecked = batchSelected.has(name);
      const activeEntry = activeMap.get(name) || null;
      const isInPrompt = Boolean(activeEntry);
      const isFav = favorites.has(name);
      const isDuplicate = duplicateIndex.duplicateNames.has(name);
      const cleanName = shortName(name);
      const folderName = loraFolderPath(name);

      if (metrics.mode !== "list") {
        const card = make("div", `pp-lora-card${isInspected ? " is-inspected" : ""}${isBatchChecked ? " is-batch-selected" : ""}${isInPrompt ? " is-in-prompt" : ""}${isFav ? " is-favorited" : ""}`);
        card.dataset.loraName = name;
        card.tabIndex = focusedLoraName === name ? 0 : -1;
        card.setAttribute("role", "group");
        card.setAttribute("aria-label", name);
        presentation.set(card, {
          "--pp-lora-color": colorForLora(name, renderShared.theme),
          "--pp-lora-text": textColorForLora(name, renderShared.theme),
        });

        const media = make("div", "pp-lora-card-media");
        const topLeft = make("div", "pp-lp-card-tl");
        const checkBtn = make("button", `pp-lp-check-btn${isBatchChecked ? " is-checked" : ""}`);
        checkBtn.type = "button";
        checkBtn.setAttribute("aria-label", `Select ${cleanName} for batch actions`);
        checkBtn.setAttribute("aria-pressed", String(isBatchChecked));
        checkBtn.title = "Select for batch actions (Space or Ctrl+Click)";
        if (isBatchChecked) checkBtn.innerHTML = svgIcon("check", 11);
        checkBtn.addEventListener("click", e => {
          e.stopPropagation();
          toggleBatchSelected(name, { shiftKey: e.shiftKey });
        });

        const inPromptBadge = make("span", "pp-lora-in-prompt-badge");
        inPromptBadge.hidden = !isInPrompt;
        if (isInPrompt) {
          inPromptBadge.textContent = activeEntry.type === "spatial"
            ? `#${activeEntry.spatial.boxNumber} ${formatStrengthBadge(activeEntry.spatial.model, activeEntry.spatial.clip)}`
            : formatStrengthBadge(activeEntry.tag.model, activeEntry.tag.clip);
        }
        topLeft.append(checkBtn, inPromptBadge);

        const topRight = make("div", "pp-lp-card-tr");
        const audBtn = button("", e => {
          e.stopPropagation();
          openAuditionFor([name], { replaceTag: activeEntry?.type === "global" ? activeEntry.tag : null });
        }, "pp-lp-card-action pp-lp-aud-action", "sparkles");
        audBtn.title = `Audition ${cleanName} (L)`;
        audBtn.setAttribute("aria-label", `Audition ${cleanName}`);

        const inspBtn = button("", e => {
          e.stopPropagation();
          inspectLora(name, { focusPane: true });
        }, "pp-lp-card-action pp-lp-insp-action", "info");
        inspBtn.title = `Inspect ${cleanName} details & triggers (I)`;
        inspBtn.setAttribute("aria-label", `Inspect ${cleanName}`);

        const star = button(isFav ? "★" : "☆", e => {
          e.stopPropagation();
          toggleFavorite(name);
        }, `pp-lp-card-action pp-lp-star-btn${isFav ? " is-active" : ""}`);
        star.setAttribute("aria-label", `Favorite ${cleanName}`);
        star.setAttribute("aria-pressed", String(isFav));
        star.title = isFav ? "Remove from favorites (F)" : "Add to favorites (F)";

        topRight.append(audBtn, inspBtn, star);

        const modelBadge = make("span", "pp-lora-model-badge", meta?.base_model || "");
        modelBadge.hidden = !meta?.base_model;

        media.append(topLeft, topRight, modelBadge);

        if (prefs.images) {
          previews.append(media, name, meta, { owner: card, fallback: cleanName.slice(0, 10) });
        } else if (sidebar) {
          const ph = make("div", "pp-lora-card-placeholder");
          ph.append(make("i", "", "◆"), make("span", "", cleanName.slice(0, 10)));
          media.appendChild(ph);
        }

        const body = make("div", "pp-lora-card-body");
        const titleEl = make("strong", "", meta?.title || cleanName);
        titleEl.title = name;

        const metaEl = make("div", "pp-lora-card-meta");
        const folderEl = make("span", "pp-lora-card-folder", folderName || "root");
        metaEl.append(folderEl);
        if (isDuplicate) {
          const dupDot = make("span", "pp-lp-dup-dot", "≈");
          dupDot.title = "Similar or version-sibling LoRA exists in library";
          metaEl.append(dupDot);
        }
        if (meta?.triggers?.length) {
          metaEl.append(make("span", "pp-lora-card-triggers", `${meta.triggers.length} trig`));
        }

        const activateBtn = button(
          swapTag ? "Swap" : (isInPrompt ? "✓ Active" : "+ Add"),
          e => { e.stopPropagation(); handleQuickActivateClick(name); },
          `wg-button pp-lp-activate-btn${isInPrompt && !swapTag ? " is-active" : ""}${swapTag ? " is-swap" : ""}`,
        );
        activateBtn.setAttribute("aria-label", swapTag ? `Swap with ${cleanName}` : (isInPrompt ? `Remove ${cleanName} from prompt` : `Add ${cleanName} to prompt`));

        const footRow = make("div", "pp-lp-card-foot");
        footRow.append(metaEl, activateBtn);
        body.append(titleEl, footRow);
        card.append(media, body);

        // Single click = Inspect only (never pops up Audition or mutates prompt!)
        // Ctrl/Cmd+Click or Shift+Click = Batch select
        card.addEventListener("click", event => {
          if (event.target.closest("button, input, select, textarea, a") || globalThis.getSelection?.()?.toString()) return;
          if (event.ctrlKey || event.metaKey || event.shiftKey) {
            toggleBatchSelected(name, { shiftKey: event.shiftKey });
            return;
          }
          inspectLora(name, { focusPane: false });
        });

        attachContextMenu(card, name);
        return card;
      }

      // List Row View
      const row = make("div", `pp-lora-row${isInspected ? " is-inspected" : ""}${isBatchChecked ? " is-batch-selected" : ""}${isInPrompt ? " is-in-prompt" : ""}${isFav ? " is-favorited" : ""}`);
      row.dataset.loraName = name;
      row.tabIndex = focusedLoraName === name ? 0 : -1;
      row.setAttribute("role", "group");
      row.setAttribute("aria-label", name);
      presentation.set(row, {
        "--pp-lora-color": colorForLora(name, renderShared.theme),
        "--pp-lora-text": textColorForLora(name, renderShared.theme),
      });

      const checkBtn = make("button", `pp-lp-check-btn is-inline${isBatchChecked ? " is-checked" : ""}`);
      checkBtn.type = "button";
      checkBtn.setAttribute("aria-label", `Select ${cleanName}`);
      checkBtn.setAttribute("aria-pressed", String(isBatchChecked));
      if (isBatchChecked) checkBtn.innerHTML = svgIcon("check", 11);
      checkBtn.addEventListener("click", e => {
        e.stopPropagation();
        toggleBatchSelected(name, { shiftKey: e.shiftKey });
      });
      row.append(checkBtn);

      if (prefs.images) {
        previews.append(row, name, meta, { className: "pp-lora-row-thumb", owner: row });
      }

      const info = make("div", "pp-lora-row-info");
      info.append(
        make("strong", "", meta?.title || cleanName),
        make("small", "", [folderName || "root", meta?.triggers?.length ? `${meta.triggers.length} triggers` : ""].filter(Boolean).join(" · ")),
      );
      row.append(info);

      const tools = make("div", "pp-lora-row-tools");
      const inPromptBadge = make("span", "pp-lora-in-prompt-badge");
      inPromptBadge.hidden = !isInPrompt;
      if (isInPrompt) {
        inPromptBadge.textContent = activeEntry.type === "spatial"
          ? `#${activeEntry.spatial.boxNumber} ${formatStrengthBadge(activeEntry.spatial.model, activeEntry.spatial.clip)}`
          : formatStrengthBadge(activeEntry.tag.model, activeEntry.tag.clip);
      }
      const rowBadge = make("span", "pp-lora-model-badge", meta?.base_model || "");
      rowBadge.classList.toggle("is-empty", !meta?.base_model);
      rowBadge.setAttribute("aria-hidden", String(!meta?.base_model));

      const audBtn = button("", e => {
        e.stopPropagation();
        openAuditionFor([name], { replaceTag: activeEntry?.type === "global" ? activeEntry.tag : null });
      }, "pp-lp-mini-btn", "sparkles");
      audBtn.title = `Audition ${cleanName}`;
      audBtn.setAttribute("aria-label", `Audition ${cleanName}`);

      const inspBtn = button("", e => {
        e.stopPropagation();
        inspectLora(name, { focusPane: true });
      }, "pp-lp-mini-btn", "info");
      inspBtn.title = `Inspect ${cleanName}`;
      inspBtn.setAttribute("aria-label", `Inspect ${cleanName}`);

      const star = button(isFav ? "★" : "☆", e => {
        e.stopPropagation();
        toggleFavorite(name);
      }, `pp-lp-mini-btn pp-lp-star-btn${isFav ? " is-active" : ""}`);
      star.setAttribute("aria-label", `Favorite ${cleanName}`);
      star.setAttribute("aria-pressed", String(isFav));

      const activateBtn = button(
        swapTag ? "⇄" : (isInPrompt ? "✓" : "+"),
        e => { e.stopPropagation(); handleQuickActivateClick(name); },
        `wg-button pp-lora-row-add pp-lp-activate-btn${isInPrompt && !swapTag ? " is-active" : ""}${swapTag ? " is-swap" : ""}`,
      );
      activateBtn.setAttribute("aria-label", swapTag ? `Swap with ${cleanName}` : (isInPrompt ? `Remove ${cleanName}` : `Add ${cleanName}`));

      tools.append(inPromptBadge, rowBadge, audBtn, inspBtn, star, activateBtn);
      row.append(tools);

      row.addEventListener("click", event => {
        if (event.target.closest("button, input, select, textarea, a") || globalThis.getSelection?.()?.toString()) return;
        if (event.ctrlKey || event.metaKey || event.shiftKey) {
          toggleBatchSelected(name, { shiftKey: event.shiftKey });
          return;
        }
        inspectLora(name, { focusPane: false });
      });

      attachContextMenu(row, name);
      return row;
    };

    const renderThumbnail = (item, btn) => {
      requestMetadata(item.name);
      if (prefs.images) previews.append(btn, item.name, metadataCache.get(item.name), { owner: btn, fallback: "◆" });
    };

    const sidebarTiny = Boolean(sidebar && metrics.density === "tiny");
    const bodyAllowance = prefs.images
      ? (sidebarTiny ? 6 : Math.ceil(66 * uiScale))
      : (sidebarTiny ? Math.ceil(54 * uiScale) : Math.ceil(32 + 66 * uiScale));
    const cardHeightForWidth = prefs.images
      ? (width => width / (metrics.isNaturalRatio ? 1 : metrics.ratio) + bodyAllowance + 8)
      : (() => bodyAllowance + 8);

    const layout = {
      mode: metrics.mode === "gallery" ? "grid" : metrics.mode,
      minCardWidth: metrics.cardWidth,
      columnCount: metrics.mode === "masonry" && !fillRows ? null : metrics.columns,
      fixedCardWidth: metrics.mode === "masonry" ? !fillRows : true,
      estimateRowHeight: rowEstimate,
      estimateCardHeight: cardHeightForWidth(metrics.cardWidth),
      estimateChromeHeight: bodyAllowance,
      cardHeightForWidth,
      imageAspectRatio: metrics.ratio,
      itemKey: item => item.name,
      getItemRatio: item => {
        const m = metadataCache.get(item.name);
        return m?.preview_width && m?.preview_height ? { width: m.preview_width, height: m.preview_height } : null;
      },
    };

    const items = hits.map(name => ({ name }));
    if (!collection) {
      if (needsFullRebuild) previews.clear(list);
      list.replaceChildren();
      if (shouldResetScroll && list.scrollTop !== 0) list.scrollTop = 0;
      collection = virtual.mount(list, {
        ...layout,
        items,
        renderItem: item => renderItem(item.name),
        renderThumbnail,
        gap: 10,
        styleDeclaration: presentation.declaration,
        releaseStyle: el => presentation.release(el),
        captureFocus: () => captureSidebarFocus(list, "[data-lora-name]", "loraName"),
        restoreFocus: snap => restoreSidebarFocus(list, "[data-lora-name]", "loraName", snap),
      });
      syncRovingTabIndex();
    } else if (geometryOnly) {
      const anchor = !shouldResetScroll ? virtual.captureViewportAnchor() : null;
      if (shouldResetScroll && list.scrollTop !== 0) list.scrollTop = 0;
      collection.updateLayout(layout);
      if (anchor) virtual.restoreViewportAnchor(anchor);
      collection.render();
      syncRovingTabIndex();
    } else {
      const focusSnap = captureSidebarFocus(list, "[data-lora-name]", "loraName");
      if (shouldResetScroll && list.scrollTop !== 0) list.scrollTop = 0;
      if (needsFullRebuild) previews.clear(list);
      collection.renderItem = item => renderItem(item.name);
      collection.updateLayout(layout);
      if (needsFullRebuild) {
        collection.setItems(items);
      } else {
        collection.updateItems(items, {
          patchNode: (el, item) => patchItemNode(el, item.name, renderShared, activeMap),
        });
      }
      collection.render();
      restoreSidebarFocus(list, "[data-lora-name]", "loraName", focusSnap);
      syncRovingTabIndex();
    }

    lastRenderedMode = metrics.mode;
    lastRenderedImages = prefs.images;
    catalogWidth = list.clientWidth;
    catalogHeight = list.clientHeight;
  }

  // =========================================================================
  // Catalog Loading & Editor Synchronization
  // =========================================================================
  async function load(forceRefresh = false) {
    pending?.abort();
    const controller = (pending = new AbortController());
    const id = ++revision;
    const hadPrevious = loaded && names.length > 0;
    if (!hadPrevious) loaded = false;
    loadError = "";
    refreshBtn.disabled = true;
    try {
      countMeta.textContent = forceRefresh ? "Refreshing…" : "Loading…";
      const response = await API.loras({ signal: controller.signal, refresh: forceRefresh });
      if (dead || id !== revision) return;
      metadataCache.clear();
      clearAllMetadataPending();
      if (forceRefresh) API.bumpPreviewRevision?.();
      names = Array.isArray(response.names) ? [...new Set(response.names.filter(v => typeof v === "string"))] : [];
      folders = Array.isArray(response.folders) ? response.folders.filter(v => typeof v === "string").map(f => f.replace(/\\/g, "/")) : [];
      duplicateIndex = buildDuplicateIndex(names);
      folderTree = buildLoraFolderTree(names, favoriteFolders);
      loaded = true;

      if (catalogPrefsDirty) {
        catalogPrefsDirty = false;
        applyCatalogPreferencesFromStore({ render: false });
      }
      if (selectedFolder !== "all" && selectedFolder !== "__root__" && !folders.includes(selectedFolder)) {
        selectedFolder = "all";
      }

      // Resolve any catalog names in inspection / audition sets
      if (inspectedName) inspectedName = catalogName(inspectedName);
      else if (names.length) inspectedName = names[0];
      if (auditionNames.size) {
        auditionNames = new Set([...auditionNames].map(catalogName));
      }

      renderNavRail();
      renderActiveFiltersStrip();
      renderActiveDeck();
      renderSets();
      renderAuditionTargetsAndTriggers();
      renderList(false, forceRefresh);
      if (inspectedName) inspectLora(inspectedName, { focusPane: false });
      else renderInspectorEmpty();
      updateAudition();
    } catch (error) {
      if (!dead && id === revision && error.name !== "AbortError") {
        loadError = error.message;
        if (hadPrevious) {
          loaded = true;
          updateCountText(lastMatchCount);
        } else {
          countMeta.textContent = error.message;
        }
        message(error.message, true);
      }
    } finally {
      if (!dead && id === revision) refreshBtn.disabled = false;
    }
  }

  let applying = false;
  function applyToEditor(next, start, end) {
    applying = true;
    try {
      if (context.apply) {
        context.apply(next, start, end);
      } else {
        editor.value = next;
        editor.setSelectionRange(start, end);
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      }
    } finally {
      applying = false;
    }
    const actual = typeof editor.value === "string" ? editor.value : next;
    Object.assign(snapshot, { source: actual, start, end });
    applied({ source: actual, start, end });
    renderActiveDeck();
    renderNavRail();
    if (inspectedName) renderInspector(inspectedName, activeInspectorMeta, false);
    if (activeFilter === "active") renderList();
    else patchMountedNodes();
    syncBatchBar();
    updateAudition();
  }

  // Deep metadata search fallback (bounded local batches, never blocks UI)
  search.addEventListener("input", () => {
    syncSearchClear();
    renderList(false, false, { resetScroll: true });
    clearTimeout(searchTimer);
    const id = ++searchRevision;
    const catalogRev = revision;
    if (!search.value.trim()) return;
    searchTimer = setTimeout(async () => {
      const remaining = names.filter(n => !metadataCache.has(n));
      for (let offset = 0; offset < remaining.length; offset += 80) {
        if (dead || id !== searchRevision || catalogRev !== revision) return;
        try {
          const slice = remaining.slice(offset, offset + 80);
          const response = await API.loraBatchInfo(slice);
          if (dead || id !== searchRevision || catalogRev !== revision) return;
          for (const [name, info] of Object.entries(response?.info || {})) metadataCache.set(name, info);
          resolveMetadataInflight(slice);
          patchBatchMetadata(slice);
          scheduleNavMetaRefresh();
          if (batchAffectsCurrentView(slice)) renderList(false, false, { resetScroll: false });
        } catch { return; }
      }
    }, 240);
  });

  // Appearance & Cross-Panel Preference Sync
  let appearanceDirty = false;
  function loraAppearanceSignature(theme) {
    const prefValues = Array.from(editorOptions.querySelectorAll("input"), input => `${input.dataset.preference}:${theme[input.dataset.preference] === true}`);
    return `${theme.loraColor || ""}|${JSON.stringify(theme.loraColors || {})}|${theme.uiFontScale}|${prefValues.join(",")}|${readEditorPreference("activeUiTheme", "")}`;
  }
  let lastAppearanceSig = loraAppearanceSignature(loadTheme());
  function syncAppearanceNow(theme = loadTheme()) {
    appearanceDirty = false;
    defaultColor.value = sanitizeHexColor(theme.loraColor, accentHex());
    for (const input of editorOptions.querySelectorAll("input")) input.checked = theme[input.dataset.preference] === true;
    patchMountedNodes();
    renderList(true);
    renderActiveDeck();
    if (inspectedName) renderInspector(inspectedName, activeInspectorMeta, false);
  }
  const unsubscribe = onPromptPaletteAppearanceChanged(() => {
    if (dead) return;
    const theme = loadTheme();
    const sig = loraAppearanceSignature(theme);
    if (sig === lastAppearanceSig) return;
    lastAppearanceSig = sig;
    if (!active) { appearanceDirty = true; return; }
    syncAppearanceNow(theme);
  });

  let catalogPrefsDirty = false;
  function applyCatalogPreferencesFromStore({ render = true } = {}) {
    catalogPrefsDirty = false;
    renderSets();
    const saved = readEditorPreference("lora-picker", {});
    favorites.clear();
    for (const name of saved.favorites || []) favorites.add(name);
    favoriteFolders.clear();
    for (const folder of readFavoriteFoldersFromPreference(saved)) favoriteFolders.add(folder);
    folderTree = buildLoraFolderTree(names, favoriteFolders);
    prefs.motion = saved.motion !== false;
    motionSelect.value = prefs.motion ? "hover" : "still";
    if (saved.sort && SORT_OPTIONS.some(([key]) => key === saved.sort)) {
      activeSort = saved.sort;
      sortSelect.value = activeSort;
    }
    if (context.node?._ppLoraModeState) executionSelect.value = context.node._ppLoraModeState.current() ?? "auto";
    if (!sidebar) {
      const savedView = readEditorPreference("loraViewMode");
      if (VIEW_OPTIONS.some(([key]) => key === savedView)) prefs.viewMode = savedView;
      const savedSize = Number(readEditorPreference("loraCardSize", prefs.cardSize));
      if (Number.isFinite(savedSize)) applyCardSize(savedSize, { save: false });
      if (ASPECT_OPTIONS.some(([key]) => key === saved.aspect)) {
        prefs.aspect = saved.aspect;
        aspectSelect.value = prefs.aspect;
      }
      prefs.images = saved.images !== false;
      prefs.fit = saved.fit === "contain" ? "contain" : "cover";
      imagesToggle.checked = prefs.images;
      fitSelect.value = prefs.fit;
      setFit();
      syncViewMode();
    }
    renderNavRail();
    renderActiveFiltersStrip();
    previews.refreshPlayback();
    inspectorPreviews.refreshPlayback();
    if (render) renderList();
  }

  const syncCatalogPreferences = event => {
    if (event.detail === host || dead) return;
    if (!active || !loaded) { catalogPrefsDirty = true; return; }
    applyCatalogPreferencesFromStore();
  };
  catalogPreferencesChanged.addEventListener("change", syncCatalogPreferences);

  const onStorageSync = event => {
    if (dead || (event.key !== null && event.key !== STORAGE_KEY)) return;
    resetPromptPaletteStateCacheForTests();
    if (!active || !loaded) { catalogPrefsDirty = true; return; }
    applyCatalogPreferencesFromStore();
  };
  globalThis.addEventListener?.("storage", onStorageSync);

  // Live Sync from Editor Changes
  let inputSyncDirty = false;
  let lastSyncedSource = snapshot.source;
  let lastSyncedStart = snapshot.start;
  let lastSyncedEnd = snapshot.end;
  const hasLoraTagText = text => typeof text === "string" && (text.toLowerCase().includes("<lora:") || text.includes('"lora"'));

  const syncFromEditor = (force = false) => {
    if (applying) return;
    if (!active) { inputSyncDirty = true; return; }
    inputSyncDirty = false;
    const nextSource = editor.value;
    const nextStart = editor.selectionStart;
    const nextEnd = editor.selectionEnd;
    if (!force && nextSource === lastSyncedSource && nextStart === lastSyncedStart && nextEnd === lastSyncedEnd) return;
    lastSyncedSource = nextSource;
    lastSyncedStart = nextStart;
    lastSyncedEnd = nextEnd;
    const hadLoras = hasLoraTagText(snapshot.source);
    const hasLoras = hasLoraTagText(nextSource);
    const previousTags = hadLoras ? loraTags(snapshot.source) : null;
    const previousSpatial = hadLoras ? extractSpatialBoxLoras(snapshot.source) : null;
    snapshot.source = nextSource;
    const nextTags = hasLoras ? loraTags(nextSource) : null;
    const nextSpatial = hasLoras ? extractSpatialBoxLoras(nextSource) : null;
    applied({ source: nextSource, start: nextStart, end: nextEnd });
    if (context.node?._ppLoraModeState) executionSelect.value = context.node._ppLoraModeState.current() ?? "auto";

    const tagsChanged = (hadLoras || hasLoras) && (
      JSON.stringify(previousTags || []) !== JSON.stringify(nextTags || [])
      || JSON.stringify(previousSpatial || []) !== JSON.stringify(nextSpatial || [])
    );
    if (tagsChanged) {
      renderActiveDeck();
      renderNavRail();
      if (inspectedName) renderInspector(inspectedName, activeInspectorMeta, false);
      if (activeFilter === "active") renderList();
      else patchMountedNodes();
    }
    if (auditionNames.size > 0 || tagsChanged) updateAudition();
  };
  const onEditorInput = () => syncFromEditor(false);
  editor.addEventListener("input", onEditorInput);
  editor.addEventListener("pp-workspace-sync", onEditorInput);

  // Initial Paint
  syncAuditionSlidersFromInputs();
  renderSweepStepPills();
  syncBatchBar();
  syncLayoutMode();
  renderActiveDeck();
  renderSets();
  renderAuditionTargetsAndTriggers();
  renderInspectorEmpty();
  updateAudition();
  load(false);

  // Observe both host (for responsive 3-pane <-> compact transitions) and list (for virtualization)
  const resize = new ResizeObserver(() => {
    if (dead) return;
    const prevWide = isWideLayout;
    syncLayoutMode();
    if (prevWide !== isWideLayout && loaded) {
      renderList(true);
    } else if (list.clientWidth && list.clientWidth !== catalogWidth) {
      catalogWidth = list.clientWidth;
      catalogHeight = list.clientHeight;
      renderList(true);
    } else if (list.clientHeight && list.clientHeight !== catalogHeight) {
      catalogHeight = list.clientHeight;
      virtual.refresh();
    }
  });
  resize?.observe(host);
  resize?.observe(list);

  return {
    isLoaded: () => loaded,
    closeFlyout: () => {
      if (navDrawerOpen) { navDrawerOpen = false; syncLayoutMode(); return true; }
      if (swapTag) { exitSwapMode(); return true; }
      if (batchSelected.size > 0) { clearBatchSelection(); return true; }
      if (!isWideLayout && compactTab !== "library") { activatePane("library"); return true; }
      return false;
    },
    syncTheme: () => {
      if (dead) return;
      if (inspectedName) {
        const themeNow = loadTheme();
        presentation.set(inspectorView, {
          "--pp-lora-color": colorForLora(inspectedName, themeNow),
          "--pp-lora-text": textColorForLora(inspectedName, themeNow),
        });
      }
    },
    setActive(value) {
      active = !!value;
      if (active) {
        if (appearanceDirty) syncAppearanceNow();
        if (catalogPrefsDirty && loaded) applyCatalogPreferencesFromStore();
        if (inputSyncDirty) syncFromEditor(true);
        syncLayoutMode();
        if (loaded && list.clientWidth && list.clientWidth !== catalogWidth) {
          catalogWidth = list.clientWidth;
          catalogHeight = list.clientHeight;
          renderList(true);
        } else if (loaded && list.clientHeight && list.clientHeight !== catalogHeight) {
          catalogHeight = list.clientHeight;
          virtual.refresh();
        }
      }
      previews.refreshPlayback();
      inspectorPreviews.refreshPlayback();
    },
    refreshAppearance(geometryOnly = false) {
      if (dead) return;
      if (!loaded) {
        if (sidebar) {
          const state = loadSidebarDisplay();
          prefs.viewMode = state.layouts.loras || "gallery";
          prefs.images = state.chrome.images;
          prefs.fit = state.chrome.fit;
          prefs.aspect = state.aspect;
          setFit();
          syncViewMode();
        }
        return;
      }
      renderList(Boolean(geometryOnly));
    },
    syncTarget(range = null, sourceOverride = null) {
      if (sourceOverride && typeof sourceOverride.source === "string") {
        snapshot.source = sourceOverride.source;
        snapshot.start = sourceOverride.start ?? 0;
        snapshot.end = sourceOverride.end ?? snapshot.start;
      } else {
        snapshot.source = editor.value;
        snapshot.start = range?.start ?? editor.selectionStart ?? snapshot.source.length;
        snapshot.end = range?.end ?? editor.selectionEnd ?? snapshot.start;
      }
      lastSyncedSource = snapshot.source;
      lastSyncedStart = snapshot.start;
      lastSyncedEnd = snapshot.end;
      const tagAtCursor = loraAt(snapshot.source, snapshot.start);
      if (tagAtCursor) {
        inspectLora(catalogName(tagAtCursor.name), { focusPane: false });
      }
      renderActiveDeck();
      renderNavRail();
      if (activeFilter === "active") renderList();
      else patchMountedNodes();
      syncBatchBar();
      updateAudition();
    },
    focus: () => search.focus(),
    draft: () => ({
      inspectedName,
      batchNames: [...batchSelected],
      auditionNames: [...auditionNames],
      rightPaneTab,
      compactTab,
      model: Number(audModel.value),
      clip: Number(audClip.value),
      linked: audLinked.checked,
      mode: audMode.value,
      sweep: audSweep.value,
      off: audOff.checked,
      triggers: audTriggersInput.value,
    }),
    cleanup() {
      dead = true;
      clearTimeout(copyTimer);
      clearTimeout(navMetaRefreshTimer);
      inspectorPreviews.destroy();
      deckPreviews.destroy();
      for (const el of deckItems.querySelectorAll(".pp-lp-deck-card, .pp-lp-range")) presentation.release(el);
      for (const el of inspectorScroll.querySelectorAll(".pp-lp-range, .pp-lp-similar-chip")) presentation.release(el);
      for (const el of navFoldersGroup.querySelectorAll(".pp-lp-tree-row")) presentation.release(el);
      for (const el of auditionTargetsWrap.children) presentation.release(el);
      for (const el of miniDeckChips.children) presentation.release(el);
      presentation.release(inspectorView);
      presentation.release(compactPeek);
      presentation.release(audModelSlider);
      presentation.release(audClipSlider);
      presentation.release(list);
      presentation.release(sizeInput);
      presentation.release(host);
      unsubscribe();
      catalogPreferencesChanged.removeEventListener("change", syncCatalogPreferences);
      globalThis.removeEventListener?.("storage", onStorageSync);
      resize?.disconnect();
      virtual.cleanup();
      clearAllMetadataPending();
      clearTimeout(metadataFrame);
      previews.destroy();
      ownScope?.cleanup();
      revision += 1;
      searchRevision += 1;
      clearTimeout(searchTimer);
      pending?.abort();
      editor.removeEventListener("input", onEditorInput);
      editor.removeEventListener("pp-workspace-sync", onEditorInput);
    },
  };
}
