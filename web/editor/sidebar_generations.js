import { api } from "../../../scripts/api.js";
import { API } from "../prompt_palette_api.js";
import { readEditorPreference, writeEditorPreference } from "../prompt_palette_state.js";
import {
  copyPromptPaletteThemeScope,
  downloadJsonFile,
  installPromptPaletteKeyboardBoundary,
  svgIcon,
} from "../prompt_palette_shared.js";
import { openCtxMenu } from "./context_menu.js";
import { historyRefinementSources, reviewHistoryRefinement } from "./history_restore.js";
import { loadSidebarDisplay, loadTheme, saveSidebarDisplay } from "./preferences.js";
import { colorForLora, loraIdentity } from "./lora_colors.js";
import { sidebarLayoutMetrics } from "./sidebar_layout.js";
import { PresentationScope, captureSidebarFocus, restoreSidebarFocus } from "./sidebar_presentation.js";
import { VirtualCollectionManager } from "../library/virtual_collection.js";
import {
  requestGenerationHistory,
  subscribeGenerationHistory,
  generationImageUrl,
  mergeUniqueGenerationRows,
} from "./generation_history.js";
import {
  extractGenerationMetadata,
  buildGenerationMetadataJson,
  fetchGenerationEnrichment,
  formatSamplerScheduler,
  formatParametersSummary,
  formatCompletePromptInfo,
  formatA1111Parameters,
  formatMarkdownSummary,
  formatLoraList,
  serializeWorkflowComponent,
  buildWorkflowSubset,
} from "./generation_metadata.js";

const PREF_SIDEBAR_GEN_STATE = "sidebarRecentGenerationsStateV1";
const VALID_LAYOUTS = new Set(["gallery", "list", "masonry", "filmstrip"]);
const WIDE_PARAM_KEYS = new Set(["model", "clip", "vae", "latent_profile"]);
const imageDimensionsCache = new Map();
const loraInfoCache = new Map();

function normalizeGenLayout(value) {
  if (value === "grid") return "gallery";
  return VALID_LAYOUTS.has(value) ? value : "gallery";
}

function make(tag, className = "", text = "") {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function btn(text, onClick, className = "") {
  const el = make("button", className, text);
  el.type = "button";
  el.addEventListener("click", onClick);
  return el;
}

function pill(text, tone = "", title = "") {
  const el = make("span", "pp-sidebar-gen-pill", text);
  if (tone) el.dataset.tone = tone;
  if (title) el.title = title;
  return el;
}

function shortModelName(value) {
  return String(value ?? "").split(/[\\/]/).pop().replace(/\.(safetensors|ckpt|pt|pth|gguf|bin)$/i, "");
}

const PROMPT_PREVIEW_TOKEN_RE = /(?<comment>(?<=^|\n)[ \t]*#[^\n]*)|(?<lora><lora:[^>\n]+>)|(?<wildcard>__[^\s_\n](?:[^\n_]|_(?!_))*?__)|(?<variable>\$\{[A-Za-z0-9_.-]+(?::[^}\n]*)?\}|\$[A-Za-z_][A-Za-z0-9_]*)|(?<logic>\[(?:\/?(?:if|elif|else|switch|case|default))\b[^\]\n]*\])|(?<choice>\{[^{}\n]+\})|(?<weight>\([^()\n]+:-?\d+(?:\.\d+)?\))/g;
const PROMPT_PREVIEW_KINDS = ["comment", "lora", "wildcard", "variable", "logic", "choice", "weight"];

/**
 * Tokenize prompt text into syntax spans while preserving exact character-for-character roundtrip.
 */
export function tokenizePromptPreview(text) {
  const src = String(text ?? "");
  if (!src) return [];
  const tokens = [];
  let lastIndex = 0;
  for (const match of src.matchAll(PROMPT_PREVIEW_TOKEN_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      tokens.push({ kind: "text", value: src.slice(lastIndex, idx) });
    }
    const groups = match.groups || {};
    const kind = PROMPT_PREVIEW_KINDS.find(k => groups[k] !== undefined) || "text";
    tokens.push({ kind, value: match[0] });
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < src.length) {
    tokens.push({ kind: "text", value: src.slice(lastIndex) });
  }
  return tokens;
}

/**
 * Split a checkpoint/CLIP/VAE path into folder, stem name, and extension for scannable display.
 */
export function splitAssetPath(path) {
  const full = String(path ?? "");
  if (!full) return { folder: "", name: "", ext: "", full: "" };
  const normalized = full.replace(/\\/g, "/");
  const slashIdx = normalized.lastIndexOf("/");
  const folder = slashIdx >= 0 ? normalized.slice(0, slashIdx + 1) : "";
  const base = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const dotIdx = base.lastIndexOf(".");
  const hasExt = dotIdx > 0;
  return {
    folder,
    name: hasExt ? base.slice(0, dotIdx) : base,
    ext: hasExt ? base.slice(dotIdx) : "",
    full,
  };
}

/**
 * Format a timestamp into a compact relative age label.
 */
export function formatRelativeTime(timestampMs, nowMs = Date.now()) {
  const ts = Number(timestampMs);
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const diffSec = Math.max(0, Math.floor((Number(nowMs) - ts) / 1000));
  if (diffSec < 60) return "Just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay <= 14) return `${diffDay}d ago`;
  return new Date(ts).toLocaleDateString([], { month: "short", day: "numeric" });
}

function formatLoraStatusLabel(status) {
  switch (status) {
    case "loaded": return "Applied";
    case "external": return "External";
    case "graph": return "Graph";
    case "multipass_deferred": return "Multi-Pass";
    case "disabled": return "Disabled (0)";
    case "missing": return "Missing";
    case "ambiguous": return "Ambiguous";
    case "stripped": return "Stripped";
    case "text_only": return "Text only";
    case "authored": return "From source";
    default: return "Applied";
  }
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatLoraStrengthLabel(lora) {
  const sm = Number.isFinite(lora.modelStrength) ? lora.modelStrength : 1;
  const sc = Number.isFinite(lora.clipStrength) ? lora.clipStrength : sm;
  return sm === sc ? `Strength ${sm}` : `Model ${sm} · CLIP ${sc}`;
}

function loraTagSyntax(lora) {
  const sm = Number.isFinite(lora.modelStrength) ? lora.modelStrength : 1;
  const sc = Number.isFinite(lora.clipStrength) ? lora.clipStrength : sm;
  return `<lora:${lora.name}:${sm}${sc !== sm ? `:${sc}` : ""}>`;
}

function rememberBounded(map, key, value, max = 160) {
  if (!key) return;
  if (map.size >= max && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function resolveRecordDimensions(record, meta) {
  const cached = record?.id ? imageDimensionsCache.get(record.id) : null;
  if (cached?.width > 0 && cached?.height > 0) return cached;
  const mw = Number(meta?.width || record?.width);
  const mh = Number(meta?.height || record?.height);
  if (Number.isFinite(mw) && mw > 0 && Number.isFinite(mh) && mh > 0) {
    return { width: mw, height: mh };
  }
  return null;
}

export function createSidebarGenerations(host, {
  mode = "split",
  presentation = null,
  hoverPreview = null,
  uiScale = () => 1,
  getNode,
  insertPrompt,
  addLora = null,
  addLoras = null,
  restore,
  onOpenTab = null,
  announce = () => {},
} = {}) {
  const isTabMode = mode === "tab";
  const savedState = readEditorPreference(PREF_SIDEBAR_GEN_STATE, {}) || {};
  let isOpen = isTabMode ? true : savedState.open !== false;
  let sortOrder = savedState.sort === "oldest" ? "oldest" : "newest";
  let flyoutWide = savedState.flyoutWide === true;
  let promptViewMode = ["stacked", "resolved", "original", "diff"].includes(savedState.promptViewMode)
    ? savedState.promptViewMode
    : "stacked";
  let jsonViewMode = "structured";
  let nodeSearchQuery = "";
  let visible = true;
  let active = !isTabMode;
  let disposed = false;

  // Migrate any legacy layout preference into loadSidebarDisplay().layouts.generations
  if (savedState.layout && !readEditorPreference("sidebarDisplayV1", null)?.layouts?.generations) {
    saveSidebarDisplay({ layouts: { generations: normalizeGenLayout(savedState.layout) } });
  }

  let prefs = null;
  let rows = [];
  let cursor = null;
  let selectedId = null;
  let selectedRecord = null;
  let selectedExtra = {};
  let selectedNodeIds = new Set();
  const sectionOpenState = new Map();
  let lastGeometry = "";

  let listSequence = 0;
  let inspectSequence = 0;
  let loraEnrichSequence = 0;
  let refineSequence = 0;
  let listController = null;
  let inspectController = null;
  let loraEnrichController = null;
  let refineReview = null;
  let searchDebounce = 0;
  let unsubscribeCapture = null;
  let collection = null;
  let lastRenderedImages = null;
  let lastRenderedItems = null;
  let pendingItemsSync = false;
  const copyTimers = new WeakMap();
  const cardRecords = new WeakMap();
  const activeMeterNodes = [];

  // One layout control lives in the sidebar toolbar. The Generations tab has its own saved layout;
  // the Recent Generations section on the Library tab follows the Library layout.
  const layoutKey = isTabMode ? "generations" : "library";

  function currentLayoutMode() {
    return normalizeGenLayout(loadSidebarDisplay().layouts?.[layoutKey]);
  }

  function persistState() {
    const prev = readEditorPreference(PREF_SIDEBAR_GEN_STATE, {}) || {};
    writeEditorPreference(PREF_SIDEBAR_GEN_STATE, {
      ...prev,
      ...(isTabMode ? {} : { open: isOpen }),
      sort: sortOrder,
      flyoutWide,
      promptViewMode,
    });
  }

  function flashButtonFeedback(buttonEl, feedbackLabel = "✓ Copied") {
    if (!buttonEl || !buttonEl.isConnected) return;
    const prevTimer = copyTimers.get(buttonEl);
    if (prevTimer) clearTimeout(prevTimer);
    const labelSpan = buttonEl.querySelector?.(".pp-gen-btn-label");
    const targetEl = labelSpan || (!buttonEl.childElementCount ? buttonEl : null);
    if (targetEl) {
      const originalText = buttonEl.dataset.originalLabel ?? targetEl.textContent;
      buttonEl.dataset.originalLabel = originalText;
      targetEl.textContent = feedbackLabel;
    }
    buttonEl.dataset.copied = "true";
    const timer = setTimeout(() => {
      copyTimers.delete(buttonEl);
      if (!buttonEl.isConnected) return;
      delete buttonEl.dataset.copied;
      const labelSpanNow = buttonEl.querySelector?.(".pp-gen-btn-label");
      const restoreTarget = labelSpanNow || (!buttonEl.childElementCount ? buttonEl : null);
      if (restoreTarget && buttonEl.dataset.originalLabel != null) {
        restoreTarget.textContent = buttonEl.dataset.originalLabel;
      }
    }, 1200);
    copyTimers.set(buttonEl, timer);
  }

  async function copyValue(text, label, buttonEl = null) {
    const str = String(text ?? "");
    if (!str) {
      announce(`No ${label} available to copy.`, true);
      return false;
    }
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(str);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied) {
      try {
        const temp = document.createElement("textarea");
        temp.value = str;
        temp.setAttribute("readonly", "true");
        temp.className = "pp-sr-only";
        document.body.append(temp);
        temp.select();
        copied = document.execCommand("copy");
        temp.remove();
      } catch {
        copied = false;
      }
    }
    if (!copied) {
      announce(`Clipboard unavailable while copying ${label}.`, true);
      return false;
    }
    announce(`Copied ${label}.`);
    flashButtonFeedback(buttonEl, "✓ Copied");
    return true;
  }

  // Root container: <details> in split Library view, <section> in dedicated Generations tab
  const section = make(
    isTabMode ? "section" : "details",
    `pp-sidebar-generations${isTabMode ? " pp-sidebar-generations--tab" : ""}`
  );
  section.dataset.genView = mode;
  if (!isTabMode) section.open = isOpen;

  const summary = make(isTabMode ? "header" : "summary", "pp-sidebar-gen-summary");
  const summaryIcon = make("span", "pp-sidebar-gen-summary-icon");
  summaryIcon.innerHTML = svgIcon("history", 15);
  const summaryTitle = make("strong", "pp-sidebar-gen-summary-title", "Recent Generations");
  const countBadge = make("span", "pp-sidebar-gen-badge", "0");
  summary.append(summaryIcon, summaryTitle, countBadge);

  if (!isTabMode && onOpenTab) {
    const openTabBtn = btn("Tab ↗", event => {
      event.preventDefault();
      event.stopPropagation();
      onOpenTab();
    }, "pp-sidebar-gen-tab-jump");
    openTabBtn.title = "Open Recent Generations in its own dedicated tab";
    openTabBtn.setAttribute("aria-label", "Open Recent Generations tab");
    summary.append(openTabBtn);
  }

  section.append(summary);

  const body = make("div", "pp-sidebar-gen-body");
  section.append(body);

  // Search + compact controls
  const controls = make("div", "pp-sidebar-gen-controls");
  const searchWrap = make("div", "pp-sidebar-gen-search-wrap");
  const searchInput = make("input", "pp-sidebar-gen-search");
  searchInput.type = "search";
  searchInput.placeholder = "Filter prompts, models, seeds…";
  searchInput.setAttribute("aria-label", "Search recent generations");

  const searchClearBtn = btn("×", () => {
    searchInput.value = "";
    syncSearchClear();
    clearTimeout(searchDebounce);
    searchInput.focus();
    refresh(false, { resetScroll: true });
  }, "pp-sidebar-gen-search-clear");
  searchClearBtn.title = "Clear search (Esc)";
  searchClearBtn.setAttribute("aria-label", "Clear search");
  searchClearBtn.hidden = true;
  function syncSearchClear() {
    searchClearBtn.hidden = !searchInput.value;
  }
  searchWrap.append(searchInput, searchClearBtn);

  const toolbar = make("div", "pp-sidebar-gen-toolbar");
  const favFilterBtn = btn("", () => {
    const next = favFilterBtn.getAttribute("aria-pressed") !== "true";
    favFilterBtn.setAttribute("aria-pressed", String(next));
    favFilterBtn.classList.toggle("active", next);
    syncFavFilterBtn();
    refresh(false, { resetScroll: true });
  }, "pp-sidebar-icon pp-sidebar-gen-fav-filter");
  favFilterBtn.title = "Filter favorite generations";
  favFilterBtn.setAttribute("aria-label", "Filter favorite generations");
  favFilterBtn.setAttribute("aria-pressed", "false");
  function syncFavFilterBtn() {
    const activeFav = favFilterBtn.getAttribute("aria-pressed") === "true";
    favFilterBtn.innerHTML = svgIcon(activeFav ? "starFilled" : "star", 13);
  }
  syncFavFilterBtn();

  const dateSelect = make("select", "pp-sidebar-gen-date");
  dateSelect.setAttribute("aria-label", "Recent generations date filter");
  for (const [val, text] of [["0", "All time"], ["1", "24h"], ["7", "7d"], ["30", "30d"]]) {
    dateSelect.append(new Option(text, val));
  }

  function resetAllFilters() {
    searchInput.value = "";
    syncSearchClear();
    clearTimeout(searchDebounce);
    favFilterBtn.setAttribute("aria-pressed", "false");
    favFilterBtn.classList.remove("active");
    syncFavFilterBtn();
    dateSelect.value = "0";
    refresh(false, { resetScroll: true });
  }

  const sortBtn = btn("", () => {
    sortOrder = sortOrder === "newest" ? "oldest" : "newest";
    syncSortButton();
    persistState();
    refresh(false, { resetScroll: true });
  }, "pp-sidebar-gen-sort");
  function syncSortButton() {
    const isOldest = sortOrder === "oldest";
    sortBtn.textContent = isOldest ? "Oldest ↑" : "Newest ↓";
    sortBtn.dataset.sort = sortOrder;
    sortBtn.setAttribute("aria-pressed", String(isOldest));
    sortBtn.title = isOldest ? "Sorted oldest first — click to show newest first" : "Sorted newest first — click to show oldest first";
    sortBtn.setAttribute("aria-label", isOldest ? "Sort oldest first; click for newest first" : "Sort newest first; click for oldest first");
  }
  syncSortButton();

  const refreshBtn = btn("", async () => {
    refreshBtn.disabled = true;
    try {
      if (prefs?.enabled) await requestGenerationHistory("/sync", "POST", {});
      await refresh();
      if (selectedId) await inspectGeneration(selectedId, { quiet: true });
    } catch (error) {
      announce(error.message || String(error), true);
    } finally {
      if (!disposed) refreshBtn.disabled = false;
    }
  }, "pp-sidebar-icon pp-sidebar-gen-refresh");
  refreshBtn.innerHTML = svgIcon("refresh", 14);
  refreshBtn.title = "Refresh recent generations";
  refreshBtn.setAttribute("aria-label", "Refresh recent generations");

  const settingsDetails = make("details", "pp-sidebar-gen-settings");
  const settingsSummary = make("summary", "pp-sidebar-icon");
  settingsSummary.innerHTML = svgIcon("settings", 14);
  settingsSummary.title = "Generation tracking settings";
  settingsSummary.setAttribute("aria-label", "Generation tracking settings");
  settingsDetails.append(settingsSummary);

  toolbar.append(favFilterBtn, dateSelect, sortBtn, refreshBtn, settingsDetails);
  controls.append(searchWrap, toolbar);

  const settingsPanel = make("div", "pp-sidebar-gen-settings-body");
  const enableToggle = make("input");
  enableToggle.type = "checkbox";
  enableToggle.setAttribute("aria-label", "Record Prompt Palette generations");
  const enableLabel = make("label", "pp-sidebar-toggle");
  enableLabel.append(enableToggle, make("span", "", "Record Prompt Palette generations"));

  const captureToggle = make("input");
  captureToggle.type = "checkbox";
  captureToggle.setAttribute("aria-label", "Store authored prompt text and Fields state");
  const captureLabel = make("label", "pp-sidebar-toggle");
  captureLabel.append(captureToggle, make("span", "", "Store authored prompts & Fields"));

  let importing = false;
  let importCancelled = false;
  const importBtn = btn("Import ComfyUI history", async () => {
    if (importing) {
      importCancelled = true;
      return;
    }
    importing = true;
    importCancelled = false;
    importBtn.textContent = "Cancel import";
    try {
      let offset = 0;
      let total = 0;
      do {
        const page = await requestGenerationHistory("/sync", "POST", { import_existing: true, offset });
        total += Number(page?.added) || 0;
        announce(`Indexed ${total} generation(s)…`);
        offset = page?.next_offset ?? null;
      } while (offset !== null && !importCancelled && !disposed);
      await refresh();
    } catch (error) {
      announce(error.message || String(error), true);
    } finally {
      importing = false;
      if (!disposed) importBtn.textContent = "Import ComfyUI history";
    }
  }, "pp-sidebar-gen-import-btn");

  const settingsNote = make("small", "pp-sidebar-note", "Hiding Recent Generations in Sidebar settings only hides this view; generation tracking stays active.");
  settingsPanel.append(enableLabel, captureLabel, importBtn, settingsNote);
  body.append(controls, settingsPanel);
  settingsPanel.hidden = true;
  settingsDetails.addEventListener("toggle", () => {
    settingsPanel.hidden = !settingsDetails.open;
  });

  // Thumbnail list / gallery / masonry / filmstrip container (virtualized)
  const listEl = make("div", "pp-sidebar-gen-list");
  listEl.setAttribute("role", "list");
  listEl.setAttribute("aria-label", "Recent generations list");
  const virtual = new VirtualCollectionManager(listEl);

  const loadMoreBtn = btn("Load more", () => refresh(true), "pp-sidebar-gen-more");
  loadMoreBtn.hidden = true;

  body.append(listEl, loadMoreBtn);
  if (isTabMode) host.append(section);
  else host.prepend(section);

  const ownedPresentation = presentation ? null : new PresentationScope(section);
  const scope = presentation || ownedPresentation;

  // Generation details popout: a Civitai-style right-hand flyout mounted on <body>
  // beside the sidebar so the gallery remains visible and usable while browsing.
  const flyoutEl = make("aside", "wg-root pp-gen-flyout");
  flyoutEl.hidden = true;
  flyoutEl.setAttribute("role", "dialog");
  flyoutEl.setAttribute("aria-modal", "false");
  flyoutEl.setAttribute("aria-label", "Generation details");

  const flyHead = make("header", "pp-gen-flyout-head");
  const flyTitle = make("span", "pp-gen-flyout-title");
  flyTitle.innerHTML = `${svgIcon("history", 13)}<span>Generation info</span>`;
  const flyNameBadge = make("span", "pp-gen-flyout-name-badge");
  const flyHeadTools = make("div", "pp-gen-flyout-tools");
  const flyCloseBtn = make("button", "wg-close-btn");
  flyCloseBtn.type = "button";
  flyCloseBtn.innerHTML = svgIcon("close", 14);
  flyCloseBtn.setAttribute("aria-label", "Close generation details");
  flyCloseBtn.title = "Close (Esc)";
  flyHead.append(flyTitle, flyNameBadge, flyHeadTools, flyCloseBtn);

  const flyJumpBar = make("nav", "pp-gen-jump-bar");
  flyJumpBar.setAttribute("aria-label", "Jump to metadata section");
  flyJumpBar.hidden = true;
  const flyBody = make("div", "pp-gen-flyout-body");
  const flyFoot = make("footer", "pp-gen-flyout-foot");
  flyoutEl.append(flyHead, flyJumpBar, flyBody, flyFoot);

  for (const type of ["pointerdown", "mousedown", "click", "dblclick", "contextmenu"]) {
    flyoutEl.addEventListener(type, event => event.stopPropagation());
  }
  flyoutEl.addEventListener("wheel", event => event.stopPropagation(), { passive: true });
  const releaseFlyoutKeyboard = installPromptPaletteKeyboardBoundary(flyoutEl);
  flyoutEl.addEventListener("keydown", event => {
    if (event.key === "Escape" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      closeInspector();
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("input, textarea, select")) return;
      const idx = rows.findIndex(r => r.id === selectedId);
      if (idx < 0) return;
      const nextIdx = event.key === "ArrowLeft" ? idx - 1 : idx + 1;
      if (nextIdx >= 0 && nextIdx < rows.length) {
        event.preventDefault();
        event.stopPropagation();
        inspectGeneration(rows[nextIdx].id);
      }
    }
  });
  flyCloseBtn.addEventListener("click", () => closeInspector());

  let flyoutTimer = 0;
  let flyoutRectKey = "";
  const flyoutAnchor = () => section.closest(".pp-main-sidebar") || section;

  function syncFlyoutTheme() {
    const themeRoot = section.closest(".pp-main-sidebar, .wg-root") || section;
    if (presentation?.syncPortalTheme) {
      presentation.syncPortalTheme(flyoutEl);
      return;
    }
    copyPromptPaletteThemeScope(themeRoot, flyoutEl, scope.declaration(flyoutEl, { portal: true }));
    for (const cls of ["wg-high-contrast", "wg-reduce-motion", "wg-no-animations", "wg-disable-animations", "wg-large-text"]) {
      flyoutEl.classList.toggle(cls, themeRoot.classList?.contains(cls) === true);
    }
  }

  function placeFlyout(force = false) {
    if (disposed || flyoutEl.hidden || !flyoutEl.isConnected) return;
    const anchor = flyoutAnchor();
    const rect = anchor.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8) {
      hideFlyout();
      return;
    }
    const vw = globalThis.innerWidth || 1024;
    const vh = globalThis.innerHeight || 768;
    const key = [rect.left, rect.top, rect.right, rect.bottom, vw, vh, flyoutWide ? 1 : 0].map(Number).join();
    if (!force && key === flyoutRectKey) return;
    flyoutRectKey = key;
    const margin = 8;
    const gap = 8;
    const maxW = flyoutWide ? 720 : 540;
    const width = Math.max(320, Math.min(maxW, vw - margin * 2));
    const roomRight = vw - margin - rect.right - gap;
    const roomLeft = rect.left - margin - gap;
    let left;
    if (roomRight >= width) left = rect.right + gap;
    else if (roomLeft >= width) left = rect.left - gap - width;
    else left = Math.max(margin, vw - margin - width);
    const desiredMinHeight = Math.min(540, Math.max(280, vh - margin * 2));
    const top = Math.max(margin, Math.min(rect.top || margin, vh - margin - desiredMinHeight));
    const maxHeight = Math.max(280, vh - margin - top);
    flyoutEl.dataset.wide = String(flyoutWide);
    scope.set(flyoutEl, {
      "--pp-fly-left": `${Math.round(left)}px`,
      "--pp-fly-top": `${Math.round(top)}px`,
      "--pp-fly-width": `${Math.round(width)}px`,
      "--pp-fly-max-height": `${Math.round(maxHeight)}px`,
    });
  }

  function showFlyout() {
    if (disposed) return;
    if (!flyoutEl.isConnected) document.body.append(flyoutEl);
    syncFlyoutTheme();
    flyoutEl.hidden = false;
    placeFlyout(true);
    if (!flyoutTimer) flyoutTimer = setInterval(placeFlyout, 150);
  }

  function hideFlyout() {
    flyoutEl.hidden = true;
    clearInterval(flyoutTimer);
    flyoutTimer = 0;
  }

  const onFlyoutResize = () => placeFlyout(true);
  globalThis.addEventListener?.("resize", onFlyoutResize);

  function computeMetrics() {
    const rawWidth = listEl.clientWidth || body.clientWidth || host.clientWidth || 0;
    const availWidth = rawWidth > 0 ? Math.max(120, rawWidth) : 0;
    const metrics = sidebarLayoutMetrics(layoutKey, uiScale(), availWidth || 320);
    const layoutMode = normalizeGenLayout(metrics.mode);
    const display = loadSidebarDisplay();
    const images = display.chrome?.images !== false;
    const fit = display.chrome?.fit === "contain" ? "contain" : "cover";
    const fillRows = display.chrome?.fillRows !== false;
    const imageHeight = images ? Math.max(28, Math.round(metrics.cardWidth / metrics.ratio)) : 0;
    const listDensity = layoutMode === "list"
      ? (metrics.rowHeight < 42 ? "tiny" : metrics.rowHeight < 54 ? "micro" : "normal")
      : metrics.density;
    return {
      ...metrics,
      mode: layoutMode,
      images,
      fit,
      fillRows,
      imageHeight,
      listDensity,
      rawWidth,
      availWidth,
    };
  }

  function applyMetricsToDOM(m) {
    section.dataset.layout = m.mode;
    listEl.dataset.layout = m.mode;
    listEl.dataset.density = m.listDensity;
    listEl.dataset.aspect = m.aspect;
    scope.set(listEl, {
      "--pp-gen-columns": m.columns,
      "--pp-gen-card-width": `${m.cardWidth}px`,
      "--pp-gen-image-height": `${m.imageHeight}px`,
      "--pp-gen-row-height": `${Math.round(m.rowHeight)}px`,
      "--pp-gen-scale": m.scale,
      "--pp-gen-ratio": m.ratio,
    });
  }

  function syncCapture() {
    unsubscribeCapture?.();
    unsubscribeCapture = null;
    // Keep tracking active even when the sidebar section is collapsed or hidden.
    if (prefs?.enabled && !disposed) {
      unsubscribeCapture = subscribeGenerationHistory(() => {
        if (visible && active && isOpen) refresh();
      });
    }
  }

  async function saveTrackingSettings() {
    if (!prefs) return;
    try {
      prefs = await requestGenerationHistory("/settings", "PUT", {
        enabled: enableToggle.checked,
        capture_prompts: captureToggle.checked,
        max_entries: Number(prefs.max_entries) || 10000,
        revision: prefs.revision || 0,
      });
      syncCapture();
      API.publishMetadataChange?.({ namespace: "settings", action: "generation-history", prefs });
      if (prefs.enabled) {
        await requestGenerationHistory("/sync", "POST", {});
        await refresh();
      } else {
        renderList();
      }
    } catch (error) {
      enableToggle.checked = !!prefs.enabled;
      captureToggle.checked = !!prefs.capture_prompts;
      announce(error.message || String(error), true);
    }
  }

  enableToggle.addEventListener("change", saveTrackingSettings);
  captureToggle.addEventListener("change", saveTrackingSettings);

  async function toggleFavorite(record, event) {
    event?.stopPropagation();
    try {
      const saved = await requestGenerationHistory(`/${encodeURIComponent(record.id)}`, "PATCH", {
        favorite: !record.favorite,
        revision: record.revision,
      });
      Object.assign(record, saved);
      if (selectedRecord?.id === record.id) Object.assign(selectedRecord, saved);
      API.publishMetadataChange?.({ namespace: "generations", action: "annotate", id: record.id });
      renderList({ itemsChanged: true });
      if (selectedRecord?.id === record.id) renderInspector();
    } catch (error) {
      announce(error.message || String(error), true);
    }
  }

  async function usePromptInTarget(text, channel = "positive", record = selectedRecord, buttonEl = null) {
    if (!text) return;
    try {
      if (restore && channel === "negative") {
        await restore({ text, channel, record, requiresConfirmation: true });
        flashButtonFeedback(buttonEl, "✓ Sent");
        announce("Sent negative prompt to target node.");
        return;
      }
      if (insertPrompt && channel === "positive") {
        const ok = await insertPrompt(text);
        if (ok) {
          flashButtonFeedback(buttonEl, "✓ Inserted");
          return;
        }
      }
      if (restore) {
        await restore({ text, channel, record, requiresConfirmation: true });
        flashButtonFeedback(buttonEl, "✓ Sent");
        announce(`Sent ${channel} prompt to target node.`);
      }
    } catch (error) {
      announce(error.message || String(error), true);
    }
  }

  async function openRefinement(record) {
    const version = ++refineSequence;
    refineReview?.close();
    refineReview = null;
    try {
      const target = getNode?.();
      const adapter = target?._ppHistoryRefinement;
      if (!adapter?.alive()) {
        throw new Error("Choose an open Prompt Palette or Combinatorial node in 'Insert into' first.");
      }
      const baseline = adapter.state();
      const fresh = await requestGenerationHistory(`/${encodeURIComponent(record.id)}`);
      if (disposed || version !== refineSequence) return;
      if (getNode?.() !== target || adapter !== target?._ppHistoryRefinement || adapter.state() !== baseline) {
        throw new Error("The target editor changed. Choose Refine again.");
      }
      const review = reviewHistoryRefinement(target, fresh, {
        promote: false,
        getTarget: getNode,
        validateRecord: async () => {
          const current = await requestGenerationHistory(`/${encodeURIComponent(fresh.id)}`);
          if (disposed || version !== refineSequence || current.revision !== fresh.revision) {
            throw new Error("The generation changed. Review Refine again.");
          }
        },
      });
      refineReview = review;
      const applied = await review.done;
      if (refineReview === review) refineReview = null;
      if (applied && !disposed) {
        announce("Refinement opened in the selected node. Use Commit or Cancel there.");
      }
    } catch (error) {
      announce(error.message || String(error), true);
    }
  }

  function buildSubParts(record, meta, dims, activeMode, primaryLabel) {
    const subParts = [];
    if (activeMode === "list" && record.image?.filename && primaryLabel !== record.image.filename) {
      subParts.push(record.image.filename);
    }
    if (meta.seed != null) subParts.push(`#${meta.seed}`);
    if (meta.sampler) subParts.push(meta.sampler);
    if (dims) subParts.push(`${dims.width}×${dims.height}`);
    else if (record.completed_at) subParts.push(new Date(record.completed_at).toLocaleDateString());
    return subParts;
  }

  function syncCardBadges(media, record, dims, activeMode) {
    let badges = media.querySelector(".pp-sidebar-gen-badges");
    const wantRes = (activeMode === "masonry" || activeMode === "filmstrip") && dims;
    const wantAny = record.provenance === "verified" || Boolean(record.favorite) || Boolean(wantRes);
    if (!wantAny) {
      badges?.remove();
      return;
    }
    if (!badges) {
      badges = make("span", "pp-sidebar-gen-badges");
      media.append(badges);
    }
    let vBadge = badges.querySelector(".pp-sidebar-gen-verified");
    if (record.provenance === "verified") {
      if (!vBadge) {
        vBadge = make("span", "pp-sidebar-gen-verified", "✓");
        vBadge.title = "Verified Prompt Palette output";
        badges.prepend(vBadge);
      }
    } else {
      vBadge?.remove();
    }
    let fBadge = badges.querySelector(".pp-sidebar-gen-fav");
    if (record.favorite) {
      if (!fBadge) {
        fBadge = make("span", "pp-sidebar-gen-fav", "★");
        fBadge.title = "Favorite";
        if (vBadge) vBadge.after(fBadge);
        else badges.prepend(fBadge);
      }
    } else {
      fBadge?.remove();
    }
    let resTag = badges.querySelector(".pp-sidebar-gen-res");
    if (wantRes) {
      if (!resTag) {
        resTag = make("span", "pp-sidebar-gen-res");
        badges.append(resTag);
      }
      resTag.textContent = `${dims.width}×${dims.height}`;
    } else {
      resTag?.remove();
    }
  }

  function syncFavQuickBtn(favQuick, record) {
    if (!favQuick) return;
    const isFav = Boolean(record?.favorite);
    favQuick.innerHTML = svgIcon(isFav ? "starFilled" : "star", 12);
    favQuick.title = isFav ? "Unfavorite" : "Favorite";
    favQuick.setAttribute("aria-label", `${favQuick.title} ${record?.image?.filename || "generation"}`);
    favQuick.setAttribute("aria-pressed", String(isFav));
  }

  function makeQuickCopyBtn(card, record, meta) {
    const copyQuick = btn("", event => {
      event.stopPropagation();
      const cur = cardRecords.get(card) || record;
      const curMeta = extractGenerationMetadata(cur, { dimensions: imageDimensionsCache.get(cur.id) });
      copyValue(curMeta.positivePrompt || meta.positivePrompt, "positive prompt", copyQuick);
    }, "pp-sidebar-icon pp-sidebar-gen-quick-copy");
    copyQuick.innerHTML = svgIcon("copy", 12);
    copyQuick.title = "Copy positive prompt";
    copyQuick.setAttribute("aria-label", `Copy positive prompt for ${record.image?.filename || "generation"}`);
    return copyQuick;
  }

  function patchCard(card, record) {
    cardRecords.set(card, record);
    const isSelected = Boolean(selectedId && record.id === selectedId);
    card.classList.toggle("is-selected", isSelected);
    card.dataset.provenance = record.provenance === "verified" ? "verified" : "context";
    card.dataset.favorite = String(Boolean(record.favorite));
    card.querySelector(".pp-sidebar-gen-card-select")?.setAttribute("aria-pressed", String(isSelected));
    const extra = selectedRecord?.id === record.id
      ? { ...selectedExtra, dimensions: imageDimensionsCache.get(record.id) }
      : { dimensions: imageDimensionsCache.get(record.id) };
    const meta = extractGenerationMetadata(record, extra);
    const dims = resolveRecordDimensions(record, meta);
    const activeMode = currentLayoutMode();
    const media = card.querySelector(".pp-sidebar-gen-media");
    if (media) syncCardBadges(media, record, dims, activeMode);
    const primaryLabel = activeMode === "list" && meta.positivePrompt
      ? meta.positivePrompt.replace(/\s+/g, " ").trim()
      : (record.image?.filename || "Generation");
    const titleEl = card.querySelector(".pp-sidebar-gen-filename");
    if (titleEl) titleEl.textContent = primaryLabel;
    const subParts = buildSubParts(record, meta, dims, activeMode, primaryLabel);
    const subEl = card.querySelector(".pp-sidebar-gen-sub");
    if (subEl) subEl.textContent = subParts.join(" · ") || (record.provenance === "verified" ? "Verified" : "Run context");
    syncFavQuickBtn(card.querySelector(".pp-sidebar-gen-quick-fav"), record);
    const copyQuick = card.querySelector(".pp-sidebar-gen-quick-copy");
    if (copyQuick) copyQuick.hidden = !meta.positivePrompt;
    if (hoverPreview && !record.missing && record.image?.filename) {
      hoverPreview.bind(card, {
        title: record.image.filename,
        subtitle: subParts.join(" · "),
        prompt: meta.positivePrompt || "",
        image: generationImageUrl(record.image),
      });
    }
  }

  function renderCard(record, metrics) {
    const extra = selectedRecord?.id === record.id
      ? { ...selectedExtra, dimensions: imageDimensionsCache.get(record.id) }
      : { dimensions: imageDimensionsCache.get(record.id) };
    const meta = extractGenerationMetadata(record, extra);
    const card = make("article", "pp-sidebar-gen-card");
    card.setAttribute("role", "listitem");
    card.dataset.generationId = record.id;
    card.dataset.provenance = record.provenance === "verified" ? "verified" : "context";
    card.dataset.favorite = String(Boolean(record.favorite));
    cardRecords.set(card, record);
    const isSelected = selectedId === record.id;
    card.classList.toggle("is-selected", isSelected);

    const media = make("div", "pp-sidebar-gen-media");

    if (!record.missing && record.image?.filename && metrics.images) {
      const img = make("img", "pp-sidebar-gen-thumb");
      img.alt = record.image.filename;
      img.loading = "lazy";
      img.decoding = "async";
      img.addEventListener("load", () => {
        if (disposed || !img.naturalWidth || !img.naturalHeight) return;
        const cur = cardRecords.get(card) || record;
        const nextDims = { width: img.naturalWidth, height: img.naturalHeight };
        rememberBounded(imageDimensionsCache, cur.id, nextDims, 2048);
        const activeMode = currentLayoutMode();
        if (activeMode === "masonry" || activeMode === "filmstrip") {
          syncCardBadges(media, cur, nextDims, activeMode);
        }
        collection?.notifyMediaDimensions(card, img.naturalWidth, img.naturalHeight);
        if (selectedRecord?.id === cur.id && !meta.resolution) {
          renderInspector();
        }
      }, { once: true });
      img.addEventListener("error", () => {
        collection?.notifyMediaError(card);
        img.replaceWith(make("span", "pp-sidebar-gen-fallback", "No preview"));
      }, { once: true });
      img.src = generationImageUrl(record.image);
      media.append(img);
    } else if (record.missing) {
      media.append(make("span", "pp-sidebar-gen-fallback", "Missing"));
    } else if (!metrics.images) {
      media.hidden = true;
    } else {
      media.append(make("span", "pp-sidebar-gen-fallback", "No preview"));
    }

    const dims = resolveRecordDimensions(record, meta);
    syncCardBadges(media, record, dims, metrics.mode);

    if (metrics.mode !== "list") {
      const cardActions = make("div", "pp-sidebar-gen-card-actions");
      const favQuick = btn("", event => {
        const cur = cardRecords.get(card) || record;
        toggleFavorite(cur, event);
      }, "pp-sidebar-icon pp-sidebar-gen-quick-fav");
      syncFavQuickBtn(favQuick, record);
      cardActions.append(favQuick);
      const copyQuick = makeQuickCopyBtn(card, record, meta);
      copyQuick.hidden = !meta.positivePrompt;
      cardActions.append(copyQuick);
      media.append(cardActions);
    }

    const selectBtn = btn("", () => {
      const cur = cardRecords.get(card) || record;
      inspectGeneration(cur.id);
    }, "pp-sidebar-gen-card-select");
    selectBtn.setAttribute("aria-label", `Inspect ${record.image?.filename || "generation"}`);
    selectBtn.setAttribute("aria-pressed", String(isSelected));

    const caption = make("div", "pp-sidebar-gen-caption");
    const primaryLabel = metrics.mode === "list" && meta.positivePrompt
      ? meta.positivePrompt.replace(/\s+/g, " ").trim()
      : (record.image?.filename || "Generation");
    const title = make("strong", "pp-sidebar-gen-filename", primaryLabel);
    const subParts = buildSubParts(record, meta, dims, metrics.mode, primaryLabel);

    const subtitle = make(
      "small",
      "pp-sidebar-gen-sub",
      subParts.join(" · ") || (record.provenance === "verified" ? "Verified" : "Run context")
    );
    caption.append(title, subtitle);

    if (metrics.mode === "filmstrip" && meta.positivePrompt) {
      caption.append(make("p", "pp-sidebar-gen-excerpt", meta.positivePrompt.replace(/\s+/g, " ").trim()));
    }

    selectBtn.append(caption);
    card.append(media, selectBtn);

    if (metrics.mode === "list") {
      const rowActions = make("div", "pp-sidebar-gen-row-actions");
      if (meta.positivePrompt) {
        rowActions.append(makeQuickCopyBtn(card, record, meta));
      }
      const favQuick = btn("", event => {
        const cur = cardRecords.get(card) || record;
        toggleFavorite(cur, event);
      }, "pp-sidebar-icon pp-sidebar-gen-quick-fav");
      syncFavQuickBtn(favQuick, record);
      rowActions.append(favQuick);
      card.append(rowActions);
    }

    if (hoverPreview && !record.missing && record.image?.filename) {
      hoverPreview.bind(card, {
        title: record.image.filename,
        subtitle: subParts.join(" · "),
        prompt: meta.positivePrompt || "",
        image: generationImageUrl(record.image),
      });
    }

    card.addEventListener("contextmenu", event => {
      event.preventDefault();
      event.stopPropagation();
      const cur = cardRecords.get(card) || record;
      const currentMeta = extractGenerationMetadata(
        selectedRecord?.id === cur.id ? selectedRecord : cur,
        selectedRecord?.id === cur.id
          ? { ...selectedExtra, dimensions: imageDimensionsCache.get(cur.id) }
          : { dimensions: imageDimensionsCache.get(cur.id) }
      );
      const items = [
        { label: "Inspect generation metadata", icon: "eye", group: "inspect", onSelect: () => inspectGeneration(cur.id) },
      ];
      if (currentMeta.positivePrompt) {
        items.push({ label: "Copy positive prompt", icon: "copy", group: "copy", onSelect: () => copyValue(currentMeta.positivePrompt, "positive prompt") });
        items.push({ label: "Use positive prompt in target", icon: "plus", group: "use", onSelect: () => usePromptInTarget(currentMeta.positivePrompt, "positive", cur) });
      }
      if (currentMeta.negativePrompt) {
        items.push({ label: "Copy negative prompt", icon: "copy", group: "copy", onSelect: () => copyValue(currentMeta.negativePrompt, "negative prompt") });
      }
      if (currentMeta.seed != null) {
        items.push({ label: `Copy seed (${currentMeta.seed})`, icon: "dice", group: "copy", onSelect: () => copyValue(currentMeta.seed, "seed") });
      }
      const completeInfo = formatCompletePromptInfo(currentMeta);
      if (completeInfo) {
        items.push({ label: "Copy complete prompt info", icon: "copy", group: "copy", onSelect: () => copyValue(completeInfo, "complete prompt information") });
      }
      if (currentMeta.hasWorkflow) {
        items.push({
          label: "Copy complete workflow",
          icon: "copy",
          group: "copy",
          onSelect: () => copyValue(JSON.stringify(currentMeta.workflow || currentMeta.promptGraph, null, 2), "complete workflow"),
        });
      }
      items.push({
        label: cur.favorite ? "Remove from favorites" : "Add to favorites",
        icon: "star",
        group: "item",
        onSelect: () => toggleFavorite(cur),
      });
      openCtxMenu(event.clientX, event.clientY, items);
    });

    return card;
  }

  function syncCardSelection() {
    if (disposed) return;
    section.dataset.inspecting = String(Boolean(selectedRecord));
    for (const card of listEl.querySelectorAll(".pp-sidebar-gen-card")) {
      const isSelected = Boolean(selectedId && card.dataset.generationId === selectedId);
      card.classList.toggle("is-selected", isSelected);
      card.querySelector(".pp-sidebar-gen-card-select")?.setAttribute("aria-pressed", String(isSelected));
    }
  }

  // Closes the inspector; when focus was inside it, hands focus back to the card that opened it
  // so keyboard users land where they started instead of at the top of the page.
  function closeInspector() {
    if (disposed || !selectedId) return;
    const returnId = selectedId;
    const hadFocus = flyoutEl.contains(document.activeElement);
    inspectController?.abort();
    loraEnrichController?.abort();
    selectedId = null;
    selectedRecord = null;
    selectedExtra = {};
    syncCardSelection();
    renderInspector();
    if (hadFocus) {
      const cards = listEl.querySelectorAll(".pp-sidebar-gen-card");
      const card = [...cards].find(el => el.dataset.generationId === returnId);
      card?.querySelector(".pp-sidebar-gen-card-select")?.focus();
    }
  }

  // Keyboard support is scoped to this panel's own element (no global listeners).
  const CARD_NAV_STEP = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 };
  section.addEventListener("keydown", event => {
    if (disposed || event.defaultPrevented || event.isComposing) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest("dialog, [role='dialog'], [role='menu']")) return;

    if (event.key === "Escape") {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (target === searchInput && searchInput.value) {
        // First Esc clears the search; the next one closes the inspector.
        event.preventDefault();
        event.stopPropagation();
        searchInput.value = "";
        syncSearchClear();
        clearTimeout(searchDebounce);
        refresh(false, { resetScroll: true });
        return;
      }
      if (target instanceof HTMLSelectElement || !selectedId) return;
      event.preventDefault();
      event.stopPropagation();
      closeInspector();
      return;
    }

    // Arrow keys / Home / End move focus between cards in display order (selection stays explicit).
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const cardButton = target.closest(".pp-sidebar-gen-card-select");
    if (!cardButton || !(event.key in CARD_NAV_STEP || event.key === "Home" || event.key === "End")) return;
    const buttons = [...listEl.querySelectorAll(".pp-sidebar-gen-card-select")];
    const index = buttons.indexOf(cardButton);
    if (index < 0) return;
    let nextIndex = index;
    if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = buttons.length - 1;
    else nextIndex = Math.max(0, Math.min(buttons.length - 1, index + CARD_NAV_STEP[event.key]));
    event.preventDefault();
    event.stopPropagation();
    if (nextIndex !== index) buttons[nextIndex].focus();
  });

  function renderList({ itemsChanged = true, resetScroll = false } = {}) {
    if (disposed) return;
    const metrics = computeMetrics();
    countBadge.textContent = rows.length
      ? `${rows.length}${cursor ? "+" : ""}`
      : prefs?.enabled === false ? "Off" : "0";
    section.dataset.inspecting = String(Boolean(selectedRecord));

    if (!rows.length) {
      virtual.clear();
      collection = null;
      lastRenderedImages = null;
      lastRenderedItems = null;
      pendingItemsSync = false;
      applyMetricsToDOM(metrics);
      const hasFilters = Boolean(searchInput.value.trim() || favFilterBtn.getAttribute("aria-pressed") === "true" || dateSelect.value !== "0");
      const emptyMsg = hasFilters
        ? "No matching generations. Clear search or filters."
        : prefs?.enabled === false
          ? "Generation recording is off. Turn on 'Record Prompt Palette generations' in settings (⚙) or import ComfyUI history."
          : "No recent generations indexed yet. Queue a run or import existing ComfyUI history.";
      if (hasFilters) {
        const emptyBox = make("div", "pp-sidebar-gen-empty-box");
        emptyBox.append(
          make("p", "pp-sidebar-note pp-sidebar-gen-empty", emptyMsg),
          btn("Reset filters", resetAllFilters, "pp-sidebar-gen-reset-filters")
        );
        listEl.replaceChildren(emptyBox);
      } else {
        listEl.replaceChildren(make("p", "pp-sidebar-note pp-sidebar-gen-empty", emptyMsg));
      }
      return;
    }

    if (metrics.rawWidth <= 0) {
      if (itemsChanged) pendingItemsSync = true;
      lastGeometry = "";
      return;
    }

    const needItemsUpdate = itemsChanged || pendingItemsSync || lastRenderedItems !== rows;
    pendingItemsSync = false;
    const oldScroll = listEl.scrollTop;
    applyMetricsToDOM(metrics);

    const virtualMode = metrics.mode === "gallery" ? "grid" : metrics.mode;
    const chromeHeight = metrics.listDensity === "tiny" ? 0 : metrics.listDensity === "micro" ? 30 : 44;
    const cardHeightForWidth = width => {
      if (!metrics.images) return (metrics.listDensity === "tiny" ? 28 : 44) + 8;
      const effectiveRatio = metrics.isNaturalRatio ? 1 : metrics.ratio;
      const mediaHeight = Math.max(28, Math.round(width / effectiveRatio));
      return mediaHeight + chromeHeight + 8;
    };
    const layoutOptions = {
      mode: virtualMode,
      minCardWidth: metrics.cardWidth,
      columnCount: virtualMode === "masonry" ? (metrics.fillRows ? metrics.columns : null) : (virtualMode === "grid" ? metrics.columns : 1),
      fixedCardWidth: virtualMode === "masonry" ? !metrics.fillRows : virtualMode === "grid",
      imageAspectRatio: metrics.images ? (metrics.isNaturalRatio ? 1 : metrics.ratio) : 0,
      estimateRowHeight: Math.max(32, Math.round(metrics.rowHeight)),
      estimateCardHeight: cardHeightForWidth(metrics.cardWidth),
      estimateChromeHeight: chromeHeight,
      cardHeightForWidth,
      gap: 8,
      itemKey: record => record.id,
      getItemRatio: record => {
        const d = resolveRecordDimensions(record, null);
        return d ? { width: d.width, height: d.height } : null;
      },
      thumbnailUrl: record => (!record.missing && record.image?.filename) ? generationImageUrl(record.image) : "",
    };

    if (!collection) {
      listEl.replaceChildren();
      collection = virtual.mount(listEl, {
        ...layoutOptions,
        items: rows,
        renderItem: record => renderCard(record, metrics),
        preserveViewport: true,
        styleDeclaration: scope.declaration,
        releaseStyle: el => scope.release(el),
        captureFocus: () => captureSidebarFocus(listEl, ".pp-sidebar-gen-card", "generationId"),
        restoreFocus: snapshot => restoreSidebarFocus(listEl, ".pp-sidebar-gen-card", "generationId", snapshot),
      });
    } else {
      const modeChanged = virtualMode !== collection.mode;
      const imagesChanged = lastRenderedImages !== null && lastRenderedImages !== metrics.images;
      const anchor = !needItemsUpdate && !modeChanged ? virtual.captureViewportAnchor() : null;
      collection.renderItem = record => renderCard(record, metrics);
      collection.updateLayout(layoutOptions);
      if (imagesChanged) {
        collection.setItems(rows);
      } else if (modeChanged) {
        if (needItemsUpdate) collection.setItems(rows);
      } else if (needItemsUpdate) {
        collection.updateItems(rows, { patchNode: patchCard });
      }
      collection.render();
      if (resetScroll) listEl.scrollTop = 0;
      else if (anchor) virtual.restoreViewportAnchor(anchor);
      else if (!modeChanged) listEl.scrollTop = oldScroll;
      virtual.refresh();
    }

    lastRenderedImages = metrics.images;
    lastRenderedItems = rows;
  }

  function refreshAppearance({ force = false } = {}) {
    if (disposed) return;
    if (!flyoutEl.hidden) {
      syncFlyoutTheme();
      placeFlyout(true);
    }
    const m = computeMetrics();
    if (m.rawWidth <= 0) {
      lastGeometry = "";
      if (!rows.length) renderList({ itemsChanged: false });
      return;
    }
    const geometry = `${m.mode}|${m.scale}|${m.columns}|${Math.round(m.cardWidth)}|${Math.round(m.rowHeight)}|${Math.round(m.availWidth)}|${m.aspect}|${m.ratio}|${m.fillRows}|${m.images}|${m.fit}|${m.listDensity}`;
    if (!force && geometry === lastGeometry && collection) {
      applyMetricsToDOM(m);
      return;
    }
    lastGeometry = geometry;
    renderList({ itemsChanged: false });
  }

  const listResize = new ResizeObserver(() => {
    if (!disposed && visible && (isTabMode || isOpen)) {
      refreshAppearance();
      if (selectedRecord && flyoutEl.hidden && flyoutAnchor().getBoundingClientRect().width >= 8) {
        showFlyout();
      }
    }
  });
  listResize.observe(listEl);

  function lookupCachedLoraInfo(lora) {
    if (!lora) return undefined;
    if (lora.filename && loraInfoCache.has(lora.filename)) return loraInfoCache.get(lora.filename);
    if (lora.name && loraInfoCache.has(lora.name)) return loraInfoCache.get(lora.name);
    return undefined;
  }

  async function enrichLorasForMeta(meta, recordId) {
    if (disposed || !meta?.loras?.length || typeof API.loraBatchInfo !== "function") return;
    const missing = [];
    const seenReq = new Set();
    for (const lora of meta.loras) {
      const lookup = lora.filename || lora.name;
      if (!lookup || seenReq.has(lookup) || lookupCachedLoraInfo(lora) !== undefined) continue;
      seenReq.add(lookup);
      missing.push(lookup);
    }
    if (!missing.length) return;
    const seq = ++loraEnrichSequence;
    loraEnrichController?.abort();
    const controller = (loraEnrichController = new AbortController());
    try {
      const data = await API.loraBatchInfo(missing, { signal: controller.signal });
      if (disposed || controller.signal.aborted || seq !== loraEnrichSequence) return;
      const infoMap = data?.info && typeof data.info === "object" ? data.info : {};
      for (const reqName of missing) {
        const entry = infoMap[reqName] || null;
        rememberBounded(loraInfoCache, reqName, entry, 256);
        if (entry?.filename && entry.filename !== reqName) {
          rememberBounded(loraInfoCache, entry.filename, entry, 256);
        }
      }
      if (selectedRecord?.id === recordId) {
        renderInspector();
      }
    } catch {
      /* Local LoRA metadata enrichment is optional; keep base display. */
    } finally {
      if (loraEnrichController === controller) loraEnrichController = null;
    }
  }

  function iconBtn(iconName, iconSize, label, onClick, className = "") {
    const el = btn("", onClick, className);
    el.innerHTML = svgIcon(iconName, iconSize);
    el.append(make("span", "pp-gen-btn-label", label));
    return el;
  }

  function releaseMeterNodes() {
    while (activeMeterNodes.length) {
      scope.release(activeMeterNodes.pop());
    }
  }

  function renderPromptVariantBlock({ channel, kind, label, badgeText, extraBadge = "", text, record }) {
    const block = make("div", "pp-sidebar-gen-prompt-block");
    block.dataset.promptChannel = channel;
    block.dataset.promptKind = kind;

    const str = String(text ?? "");
    const trimmed = str.trim();
    const wordCount = trimmed ? trimmed.split(/\s+/).length : 0;
    const charCount = str.length;

    const headRow = make("div", "pp-sidebar-gen-prompt-head");
    const labelGroup = make("div", "pp-gen-prompt-label-group");
    labelGroup.append(make("span", "pp-sidebar-gen-label", label));
    if (badgeText) {
      labelGroup.append(make("span", "pp-gen-prompt-kind-pill", badgeText));
    }
    if (extraBadge) {
      labelGroup.append(make("span", "pp-gen-prompt-meta-pill", extraBadge));
    }
    if (charCount > 0) {
      labelGroup.append(make("span", "pp-gen-prompt-meta-pill", `${wordCount}w · ${charCount}c`));
    }

    const actions = make("div", "pp-sidebar-gen-btn-row");
    const rolePrefix = kind === "raw" ? "raw-" : "";
    const copyBtn = iconBtn("copy", 11, "Copy", e => copyValue(text, `${label.toLowerCase()}`, e.currentTarget), "pp-sidebar-gen-copy-btn");
    copyBtn.dataset.copyRole = `${rolePrefix}${channel}`;
    copyBtn.setAttribute("aria-label", `Copy ${label.toLowerCase()}`);
    actions.append(copyBtn);

    if (insertPrompt || restore) {
      const useBtn = iconBtn("plus", 11, "Use", e => usePromptInTarget(text, channel, record, e.currentTarget), "pp-sidebar-gen-copy-btn pp-sidebar-gen-use-btn");
      useBtn.setAttribute("aria-label", `Use ${label.toLowerCase()} in target node`);
      useBtn.title = kind === "raw"
        ? "Send original raw input prompt (with wildcards and syntax) to target node"
        : "Send final resolved prompt to target node";
      actions.append(useBtn);
    }

    const pre = make("pre", "pp-sidebar-gen-prompt-text");
    pre.dataset.promptText = `${rolePrefix}${channel}`;
    for (const tok of tokenizePromptPreview(text)) {
      if (tok.kind === "text") {
        pre.append(document.createTextNode(tok.value));
      } else {
        pre.append(make("span", `pp-gen-tok pp-gen-tok-${tok.kind}`, tok.value));
      }
    }

    if (charCount > 260 || str.split("\n").length > 5) {
      const expandBtn = btn("Expand", () => {
        const next = !pre.classList.toggle("is-expanded");
        const expanded = !next;
        expandBtn.textContent = expanded ? "Compact" : "Expand";
        expandBtn.setAttribute("aria-expanded", String(expanded));
      }, "pp-sidebar-gen-copy-btn pp-gen-prompt-expand-btn");
      expandBtn.setAttribute("aria-expanded", "false");
      expandBtn.setAttribute("aria-label", `Toggle full height for ${label.toLowerCase()}`);
      actions.append(expandBtn);
    }

    headRow.append(labelGroup, actions);
    block.append(headRow, pre);
    return block;
  }

  function renderDiffCard({ label, diff, rawText, resolvedText }) {
    const card = make("div", "pp-gen-diff-card");
    const headRow = make("div", "pp-sidebar-gen-prompt-head");
    const labelGroup = make("div", "pp-gen-prompt-label-group");
    labelGroup.append(make("span", "pp-sidebar-gen-label", label));
    if (diff.additions > 0) {
      labelGroup.append(make("span", "pp-gen-prompt-meta-pill pp-gen-diff-stat-add", `+${diff.additions}`));
    }
    if (diff.removals > 0) {
      labelGroup.append(make("span", "pp-gen-prompt-meta-pill pp-gen-diff-stat-del", `−${diff.removals}`));
    }

    const actions = make("div", "pp-sidebar-gen-btn-row");
    const diffSummaryText = `Original:\n${rawText}\n\nResolved:\n${resolvedText}`;
    actions.append(
      iconBtn("copy", 11, "Copy both", e => copyValue(diffSummaryText, "original and resolved prompts", e.currentTarget), "pp-sidebar-gen-copy-btn")
    );
    headRow.append(labelGroup, actions);

    const pre = make("pre", "pp-gen-diff-pre");
    for (const part of diff.parts) {
      if (part.type === "equal") {
        pre.append(document.createTextNode(part.text));
      } else if (part.type === "add") {
        pre.append(make("ins", "", part.text));
      } else if (part.type === "remove") {
        pre.append(make("del", "", part.text));
      }
    }
    card.append(headRow, pre);
    return card;
  }

  function handleAddLoraToPrompt(lora, buttonEl = null) {
    if (!lora) return;
    const shortName = String(lora.filename || lora.name).split(/[\\/]/).pop().replace(/\.[^.]+$/, "");
    try {
      if (typeof addLora === "function") {
        const result = addLora(lora);
        if (result?.added > 0) {
          flashButtonFeedback(buttonEl, "✓ Added");
          announce(`Added ${shortName} to prompt & LoRA Deck.`);
        } else if (result?.updated > 0) {
          flashButtonFeedback(buttonEl, "✓ Updated");
          announce(`Updated ${shortName} strength in prompt & LoRA Deck.`);
        } else if (result?.inRule > 0) {
          flashButtonFeedback(buttonEl, "✓ In rule");
          announce(`${shortName} is already referenced in a prompt rule.`);
        } else {
          flashButtonFeedback(buttonEl, "✓ In prompt");
          announce(`${shortName} is already in the prompt.`);
        }
        return;
      }
      if (insertPrompt) {
        usePromptInTarget(loraTagSyntax(lora), "positive", selectedRecord, buttonEl);
      }
    } catch (error) {
      announce(error.message || String(error), true);
    }
  }

  function handleAddAllLorasToPrompt(loras, buttonEl = null) {
    if (!Array.isArray(loras) || !loras.length) return;
    try {
      if (typeof addLoras === "function") {
        const result = addLoras(loras);
        const changed = (result?.added || 0) + (result?.updated || 0);
        if (changed > 0) {
          const parts = [];
          if (result.added) parts.push(`added ${result.added}`);
          if (result.updated) parts.push(`updated ${result.updated}`);
          flashButtonFeedback(buttonEl, result.added ? `✓ Added ${result.added}` : `✓ Updated ${result.updated}`);
          announce(`LoRAs ${parts.join(", ")} in prompt & LoRA Deck.`);
        } else {
          flashButtonFeedback(buttonEl, "✓ In prompt");
          announce("All listed LoRAs are already present in the prompt.");
        }
        return;
      }
      if (insertPrompt) {
        usePromptInTarget(loras.map(loraTagSyntax).join(" "), "positive", selectedRecord, buttonEl);
      }
    } catch (error) {
      announce(error.message || String(error), true);
    }
  }

  let sectionToggleObserver = null;
  function createCollapsibleSection(sectionKey, title, { defaultOpen = false, badgeText = "", icon = "" } = {}) {
    const isOpenNow = sectionOpenState.has(sectionKey) ? sectionOpenState.get(sectionKey) : defaultOpen;
    const sectionEl = make("details", "pp-gen-section pp-sidebar-gen-group");
    sectionEl.dataset.section = sectionKey;
    sectionEl.open = Boolean(isOpenNow);
    sectionEl.addEventListener("toggle", () => {
      sectionOpenState.set(sectionKey, sectionEl.open);
      sectionToggleObserver?.();
    });
    const summaryEl = make("summary", "pp-sidebar-gen-group-summary");
    const titleEl = make("span", "pp-sidebar-gen-group-title");
    if (icon) {
      const iconEl = make("span", "pp-gen-section-icon");
      iconEl.innerHTML = svgIcon(icon, 12);
      titleEl.append(iconEl);
    }
    titleEl.append(make("span", "", title));
    summaryEl.append(titleEl);
    if (badgeText) {
      summaryEl.append(make("span", "pp-sidebar-gen-badge", badgeText));
    }
    const caretEl = make("span", "pp-gen-section-caret");
    caretEl.innerHTML = svgIcon("chevronDown", 13);
    summaryEl.append(caretEl);
    const bodyEl = make("div", "pp-sidebar-gen-group-body");
    sectionEl.append(summaryEl, bodyEl);
    return { sectionEl, bodyEl };
  }

  function renderParamGrid(entries) {
    const paramGrid = make("div", "pp-sidebar-gen-params");
    for (const entry of entries) {
      const itemBtn = btn("", e => copyValue(entry.copyValue, entry.label, e.currentTarget), "pp-sidebar-gen-param");
      itemBtn.dataset.paramKey = entry.key;
      if (WIDE_PARAM_KEYS.has(entry.key) || String(entry.value).length > 12) {
        itemBtn.classList.add("is-wide");
      }
      itemBtn.title = `Copy ${entry.label}: ${entry.copyValue}`;
      itemBtn.setAttribute("aria-label", `Copy ${entry.label}`);
      const copyHint = make("span", "pp-sidebar-gen-param-copy-hint");
      copyHint.innerHTML = svgIcon("copy", 11);
      itemBtn.append(
        make("span", "pp-sidebar-gen-param-label", entry.label),
        make("strong", "pp-sidebar-gen-param-value", entry.value),
        copyHint
      );
      paramGrid.append(itemBtn);
    }
    return paramGrid;
  }

  function renderInspector() {
    if (disposed) return;
    releaseMeterNodes();
    if (!selectedRecord) {
      hideFlyout();
      delete flyoutEl.dataset.recordId;
      flyJumpBar.replaceChildren();
      flyJumpBar.hidden = true;
      flyBody.replaceChildren();
      flyHeadTools.replaceChildren();
      flyFoot.replaceChildren();
      flyNameBadge.textContent = "";
      section.dataset.inspecting = "false";
      return;
    }

    const record = selectedRecord;
    const meta = extractGenerationMetadata(record, {
      ...selectedExtra,
      dimensions: imageDimensionsCache.get(record.id),
    });

    section.dataset.inspecting = "true";
    flyNameBadge.textContent = record.image?.filename || "Generation";
    flyNameBadge.title = record.image?.filename || "Generation";

    flyHeadTools.replaceChildren();
    const rowIdx = rows.findIndex(r => r.id === record.id);
    if (rowIdx >= 0) {
      const navGroup = make("div", "pp-gen-nav-group");
      const prevBtn = btn("‹", () => {
        if (rowIdx > 0) inspectGeneration(rows[rowIdx - 1].id);
      }, "pp-gen-nav-btn");
      prevBtn.disabled = rowIdx <= 0;
      prevBtn.title = "Previous generation (Alt+←)";
      prevBtn.setAttribute("aria-label", "Previous generation");

      const posEl = make("span", "pp-gen-nav-pos", `${rowIdx + 1} / ${rows.length}`);
      posEl.title = `Generation ${rowIdx + 1} of ${rows.length}`;

      const nextBtn = btn("›", () => {
        if (rowIdx < rows.length - 1) inspectGeneration(rows[rowIdx + 1].id);
      }, "pp-gen-nav-btn");
      nextBtn.disabled = rowIdx >= rows.length - 1;
      nextBtn.title = "Next generation (Alt+→)";
      nextBtn.setAttribute("aria-label", "Next generation");

      navGroup.append(prevBtn, posEl, nextBtn);
      flyHeadTools.append(navGroup);
    }

    const wideBtn = btn("", () => {
      flyoutWide = !flyoutWide;
      wideBtn.setAttribute("aria-pressed", String(flyoutWide));
      wideBtn.title = flyoutWide ? "Standard panel width" : "Expand panel width";
      wideBtn.setAttribute("aria-label", wideBtn.title);
      persistState();
      placeFlyout(true);
    }, "pp-sidebar-icon pp-gen-wide-btn");
    wideBtn.innerHTML = svgIcon("zen", 13);
    wideBtn.setAttribute("aria-pressed", String(flyoutWide));
    wideBtn.title = flyoutWide ? "Standard panel width" : "Expand panel width";
    wideBtn.setAttribute("aria-label", wideBtn.title);
    flyHeadTools.append(wideBtn);

    let expandAllBtn = null;
    const syncExpandAllBtn = () => {
      if (!expandAllBtn) return;
      const sections = [...flyBody.querySelectorAll(".pp-gen-section")];
      const allOpen = sections.length > 0 && sections.every(s => s.open);
      expandAllBtn.setAttribute("aria-pressed", String(allOpen));
      expandAllBtn.title = allOpen ? "Collapse all metadata sections" : "Expand all metadata sections";
      expandAllBtn.setAttribute("aria-label", expandAllBtn.title);
    };
    expandAllBtn = btn("", () => {
      const sections = [...flyBody.querySelectorAll(".pp-gen-section")];
      if (!sections.length) return;
      const shouldOpen = !sections.every(s => s.open);
      for (const sec of sections) {
        sec.open = shouldOpen;
        if (sec.dataset.section) sectionOpenState.set(sec.dataset.section, shouldOpen);
      }
      syncExpandAllBtn();
    }, "pp-sidebar-icon pp-gen-expand-all-btn");
    expandAllBtn.innerHTML = svgIcon("layers", 13);
    sectionToggleObserver = syncExpandAllBtn;
    flyHeadTools.append(expandAllBtn);

    const favBtn = btn("", e => toggleFavorite(record, e), "pp-sidebar-icon pp-sidebar-gen-fav-btn");
    favBtn.innerHTML = svgIcon(record.favorite ? "starFilled" : "star", 13);
    favBtn.title = record.favorite ? "Remove from favorites" : "Add to favorites";
    favBtn.setAttribute("aria-label", "Favorite generation");
    favBtn.setAttribute("aria-pressed", String(Boolean(record.favorite)));
    flyHeadTools.append(favBtn);

    // Ensure selectedNodeIds has valid defaults
    const validIds = new Set(meta.workflowComponents.map(c => String(c.id)));
    for (const id of [...selectedNodeIds]) {
      if (!validIds.has(id)) selectedNodeIds.delete(id);
    }
    if (!selectedNodeIds.size && validIds.size) {
      for (const id of validIds) selectedNodeIds.add(id);
    }

    const sameRecord = flyoutEl.dataset.recordId === String(record.id);
    const prevScroll = sameRecord ? flyBody.scrollTop : 0;
    if (!sameRecord) {
      sectionOpenState.clear();
      nodeSearchQuery = "";
    }
    flyoutEl.dataset.recordId = String(record.id);

    flyBody.replaceChildren();
    const jumpEntries = [];
    const registerSection = (sectionEl, jumpLabel, countText = "") => {
      flyBody.append(sectionEl);
      jumpEntries.push({ key: sectionEl.dataset.section, label: jumpLabel, count: countText, el: sectionEl });
    };

    // 1. Hero: artwork, identity badges, quick stat tiles, Copy-As export bar
    const hero = make("header", "pp-gen-hero");
    const hasArtwork = !record.missing && Boolean(record.image?.filename);
    hero.dataset.media = hasArtwork ? "image" : "none";
    if (hasArtwork) {
      const thumbLink = make("a", "pp-gen-hero-art");
      thumbLink.href = generationImageUrl(record.image);
      thumbLink.target = "_blank";
      thumbLink.rel = "noopener";
      thumbLink.title = "Open full-resolution image in new tab";
      thumbLink.setAttribute("aria-label", "Open full-resolution image in new tab");
      const miniThumb = make("img", "pp-gen-hero-img");
      miniThumb.src = generationImageUrl(record.image);
      miniThumb.alt = record.image.filename || "";
      miniThumb.decoding = "async";
      const artWidth = Number(meta.width), artHeight = Number(meta.height);
      if (artWidth > 0 && artHeight > 0) {
        miniThumb.width = artWidth;
        miniThumb.height = artHeight;
      }
      miniThumb.addEventListener("error", () => {
        thumbLink.remove();
        hero.dataset.media = "none";
      }, { once: true });
      thumbLink.append(miniThumb);
      if (meta.fileInfo?.format || meta.fileInfo?.size_bytes) {
        const chipParts = [meta.fileInfo.format, formatBytes(meta.fileInfo.size_bytes)].filter(Boolean);
        if (chipParts.length) thumbLink.append(make("span", "pp-gen-hero-file-chip", chipParts.join(" · ")));
      }
      hero.append(thumbLink);
    }

    const heroInfo = make("div", "pp-gen-hero-info");
    const heroTitle = make("strong", "pp-gen-hero-title", record.image?.filename || "Generation");
    heroTitle.title = record.image?.filename || "Generation";
    heroInfo.append(heroTitle);

    const badgeList = make("div", "pp-gen-badge-list");
    badgeList.append(record.provenance === "verified"
      ? pill("✓ Verified", "verified", "One positive Prompt Palette path fed this image, so its recorded prompt and seed are attributed to it.")
      : pill("Run context", "context", "Prompts and parameters come from the run that produced this image."));
    if (meta.model) badgeList.append(pill(shortModelName(meta.model), "model", `Model: ${meta.model}`));
    if (meta.resolution) {
      const dimsLabel = [meta.resolution, meta.aspectRatio, meta.megapixels ? `${meta.megapixels} MP` : ""].filter(Boolean).join(" · ");
      badgeList.append(pill(dimsLabel, "dims", "Image dimensions, aspect ratio, and megapixels"));
    }
    if (meta.loras.length > 0) {
      badgeList.append(pill(`${meta.loras.length} LoRA${meta.loras.length === 1 ? "" : "s"}`, "lora", "Active LoRAs in generation"));
    }
    if (meta.clipTokenCount != null && meta.clipTokenCount >= 0) {
      badgeList.append(pill(`${meta.clipTokenCount} tokens`, "tokens", "Resolved CLIP token count"));
    }
    heroInfo.append(badgeList);

    if (record.completed_at) {
      const fullDate = new Date(record.completed_at).toLocaleString();
      const shortDate = new Date(record.completed_at).toLocaleString([], {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
      const rel = formatRelativeTime(record.completed_at);
      const subTimeEl = make("small", "pp-gen-hero-sub", rel ? `${rel} · ${shortDate}` : shortDate);
      subTimeEl.title = fullDate;
      heroInfo.append(subTimeEl);
    }

    const quickStats = [];
    if (meta.seed != null) quickStats.push({ label: "Seed", value: String(meta.seed), copy: String(meta.seed) });
    if (meta.sampler) quickStats.push({ label: "Sampler", value: meta.sampler, copy: formatSamplerScheduler(meta) || meta.sampler });
    if (meta.steps != null) quickStats.push({ label: "Steps", value: String(meta.steps), copy: String(meta.steps) });
    if (meta.cfg != null) quickStats.push({ label: "CFG", value: String(meta.cfg), copy: String(meta.cfg) });
    else if (meta.guidance != null) quickStats.push({ label: "Guidance", value: String(meta.guidance), copy: String(meta.guidance) });
    if (quickStats.length < 4 && meta.loras.length) {
      quickStats.push({
        label: "LoRAs",
        value: String(meta.loras.length),
        copy: formatLoraList(meta.loras, "tags"),
      });
    }
    if (quickStats.length) {
      const statRow = make("div", "pp-gen-stat-row");
      for (const st of quickStats) {
        const statBtn = btn("", e => copyValue(st.copy, st.label.toLowerCase(), e.currentTarget), "pp-gen-stat");
        statBtn.dataset.statKey = st.label.toLowerCase();
        statBtn.title = `Click to copy ${st.label}: ${st.copy}`;
        statBtn.setAttribute("aria-label", `Copy ${st.label}: ${st.copy}`);
        const statCopyIcon = make("span", "pp-gen-stat-copy");
        statCopyIcon.innerHTML = svgIcon("copy", 10);
        statBtn.append(make("b", "", st.value), make("small", "", st.label), statCopyIcon);
        statRow.append(statBtn);
      }
      heroInfo.append(statRow);
    }

    const quickBar = make("div", "pp-gen-hero-toolbar pp-gen-export-bar");
    if (meta.positivePrompt) {
      const copyPosHeroBtn = iconBtn("copy", 11, "Copy prompt", e => copyValue(meta.positivePrompt, "positive prompt", e.currentTarget), "pp-sidebar-gen-copy-btn");
      copyPosHeroBtn.title = "Copy final positive prompt";
      quickBar.append(copyPosHeroBtn);
    }
    const a1111Text = formatA1111Parameters(meta);
    if (a1111Text) {
      const copyA1111Btn = iconBtn("copy", 11, "A1111", e => copyValue(a1111Text, "A1111 / Civitai parameters", e.currentTarget), "pp-sidebar-gen-copy-btn");
      copyA1111Btn.dataset.copyRole = "a1111";
      copyA1111Btn.title = "Copy A1111 / Civitai-compatible prompt & parameters block";
      quickBar.append(copyA1111Btn);
    }
    const completePromptText = formatCompletePromptInfo(meta);
    if (completePromptText) {
      const copyAllPromptBtn = iconBtn("copy", 11, "Full info", e => copyValue(completePromptText, "complete prompt information", e.currentTarget), "pp-sidebar-gen-copy-btn");
      copyAllPromptBtn.dataset.copyRole = "complete-prompt";
      copyAllPromptBtn.title = "Copy complete human-readable prompt & metadata summary";
      quickBar.append(copyAllPromptBtn);
    }
    const mdText = formatMarkdownSummary(meta);
    if (mdText) {
      const copyMdBtn = iconBtn("copy", 11, "Markdown", e => copyValue(mdText, "Markdown summary", e.currentTarget), "pp-sidebar-gen-copy-btn");
      copyMdBtn.dataset.copyRole = "markdown";
      copyMdBtn.title = "Copy structured Markdown summary";
      quickBar.append(copyMdBtn);
    }
    if (meta.hasWorkflow) {
      const wfJson = JSON.stringify(meta.workflow || meta.promptGraph, null, 2);
      const copyWfQuickBtn = iconBtn("copy", 11, "Workflow", e => copyValue(wfJson, "complete workflow", e.currentTarget), "pp-sidebar-gen-copy-btn");
      copyWfQuickBtn.dataset.copyRole = "complete-workflow-quick";
      copyWfQuickBtn.title = "Copy complete ComfyUI workflow JSON";
      quickBar.append(copyWfQuickBtn);
    }
    const canRefine = historyRefinementSources(record, { includeFields: false }).length > 0 || historyRefinementSources(record).length > 0;
    const refineAdapter = getNode?.()?._ppHistoryRefinement;
    const refineReason = !getNode
      ? ""
      : !refineAdapter?.alive?.()
        ? "Choose an open Prompt Palette or Combinatorial node in 'Insert into' first."
        : refineAdapter.isRefining?.()
          ? "Commit or Cancel the active refinement in the target node first."
          : "";
    if (canRefine && getNode) {
      const refineBtn = iconBtn("sparkles", 11, "Refine…", () => openRefinement(record), "pp-sidebar-gen-action pp-sidebar-gen-action--primary");
      refineBtn.disabled = Boolean(refineReason);
      refineBtn.title = refineReason || "Open recorded prompt data in the target node with Commit / Cancel";
      refineBtn.setAttribute("aria-label", "Refine generation in target node");
      if (refineReason) refineBtn.setAttribute("aria-description", refineReason);
      quickBar.append(refineBtn);
    }
    if (quickBar.childNodes.length) heroInfo.append(quickBar);

    hero.append(heroInfo);
    flyBody.append(hero);

    // 2. Prompts & Expansion (Default Expanded: Resolved, Original Raw, Diff, Negative, Encoded, Prefix/Suffix)
    const hasMainPositive = Boolean(meta.resolvedPositive || meta.authoredPositive);
    const hasMainNegative = Boolean(meta.resolvedNegative || meta.authoredNegative);
    if (hasMainPositive || hasMainNegative || meta.isMultiBatch) {
      const promptBadge = meta.promptsDiffer
        ? "Raw ≠ Final"
        : (meta.clipTokenCount != null && meta.clipTokenCount >= 0 ? `${meta.clipTokenCount}t` : "");
      const { sectionEl: promptsSection, bodyEl: promptsBody } = createCollapsibleSection("prompts", "Prompts & Expansion", {
        defaultOpen: true,
        badgeText: promptBadge,
        icon: "sparkles",
      });

      const promptBar = make("div", "pp-gen-prompt-toolbar");
      const modeChoices = [
        ["stacked", "All"],
        ...(meta.resolvedPositive || meta.resolvedNegative ? [["resolved", "Final"]] : []),
        ...(meta.authoredPositive || meta.authoredNegative ? [["original", "Original"]] : []),
        ...(meta.promptsDiffer ? [["diff", "Diff"]] : []),
      ];
      const activePromptMode = modeChoices.some(([id]) => id === promptViewMode) ? promptViewMode : "stacked";
      if (modeChoices.length > 1) {
        const segBar = make("div", "pp-gen-seg-bar");
        segBar.setAttribute("role", "group");
        segBar.setAttribute("aria-label", "Prompt view mode");
        for (const [modeId, modeLabel] of modeChoices) {
          const mBtn = btn(modeLabel, () => {
            promptViewMode = modeId;
            persistState();
            renderInspector();
          }, "pp-gen-seg-btn");
          mBtn.setAttribute("aria-pressed", String(activePromptMode === modeId));
          segBar.append(mBtn);
        }
        promptBar.append(segBar);
      }

      const promptCopyRow = make("div", "pp-sidebar-gen-btn-row");
      if (meta.resolvedPositive && meta.authoredPositive && meta.resolvedPositive !== meta.authoredPositive) {
        promptCopyRow.append(
          iconBtn("copy", 11, "Copy both", e => copyValue(
            `Final Resolved:\n${meta.resolvedPositive}\n\nOriginal Raw:\n${meta.authoredPositive}`,
            "resolved and original prompts",
            e.currentTarget
          ), "pp-sidebar-gen-copy-btn")
        );
      } else if (meta.positivePrompt) {
        promptCopyRow.append(
          iconBtn("copy", 11, "Copy positive", e => copyValue(meta.positivePrompt, "positive prompt", e.currentTarget), "pp-sidebar-gen-copy-btn")
        );
      }
      if (meta.negativePrompt) {
        promptCopyRow.append(
          iconBtn("copy", 11, "Copy negative", e => copyValue(meta.negativePrompt, "negative prompt", e.currentTarget), "pp-sidebar-gen-copy-btn")
        );
      }
      promptBar.append(promptCopyRow);
      promptsBody.append(promptBar);

      const showResolved = activePromptMode === "stacked" || activePromptMode === "resolved";
      const showOriginal = activePromptMode === "stacked" || activePromptMode === "original";
      const showDiff = activePromptMode === "diff" || (activePromptMode === "stacked" && meta.promptsDiffer);

      if (showResolved && meta.resolvedPositive) {
        promptsBody.append(renderPromptVariantBlock({
          channel: "positive",
          kind: "resolved",
          label: "Final Resolved Positive",
          badgeText: meta.promptsDiffer ? "Resolved · Expanded" : "Resolved",
          extraBadge: meta.clipTokenCount != null && meta.clipTokenCount >= 0 ? `${meta.clipTokenCount} CLIPt` : "",
          text: meta.resolvedPositive,
          record,
        }));
      }
      if (showResolved && meta.encodedPositive && meta.encodedPositive !== meta.resolvedPositive) {
        promptsBody.append(renderPromptVariantBlock({
          channel: "positive",
          kind: "resolved",
          label: "Encoded CLIP Positive",
          badgeText: "LoRA tags stripped",
          text: meta.encodedPositive,
          record,
        }));
      }
      if (showOriginal && meta.authoredPositive) {
        const matchesResolved = Boolean(meta.resolvedPositive && meta.authoredPositive === meta.resolvedPositive);
        promptsBody.append(renderPromptVariantBlock({
          channel: "positive",
          kind: "raw",
          label: "Original Raw Positive",
          badgeText: meta.isMultiBatch ? "Batch template" : (matchesResolved ? "Matches final" : "Raw syntax"),
          text: meta.authoredPositive,
          record,
        }));
      }
      if (showDiff && meta.positiveDiff) {
        promptsBody.append(renderDiffCard({
          label: "Positive Expansion Diff (Original → Final)",
          diff: meta.positiveDiff,
          rawText: meta.authoredPositive,
          resolvedText: meta.resolvedPositive,
        }));
      } else if (activePromptMode === "diff" && !meta.positiveDiff && meta.positivePrompt) {
        promptsBody.append(renderPromptVariantBlock({
          channel: "positive",
          kind: "resolved",
          label: "Positive Prompt (Unchanged)",
          badgeText: "Identical",
          text: meta.positivePrompt,
          record,
        }));
      }

      if (meta.promptPrefix || meta.promptSuffix || meta.enhancerOverride) {
        const affixRow = make("div", "pp-gen-prefix-row");
        for (const [lbl, val] of [
          ["Prefix", meta.promptPrefix],
          ["Suffix", meta.promptSuffix],
          ["Enhancer", meta.enhancerOverride],
        ]) {
          if (!val) continue;
          const chip = btn("", e => copyValue(val, lbl.toLowerCase(), e.currentTarget), "pp-gen-prefix-chip");
          chip.title = `${lbl}: ${val} (click to copy)`;
          chip.append(make("span", "", lbl), make("code", "", val));
          affixRow.append(chip);
        }
        promptsBody.append(affixRow);
      }

      if (meta.isMultiBatch && !meta.resolvedPositive) {
        promptsBody.append(make(
          "p",
          "pp-gen-batch-note",
          `Multi-prompt Combinatorial batch (${meta.batchCount ?? "multiple"} prompts). Individual image-to-row prompt attribution is not inferred.`
        ));
      } else if (meta.resolvedPositive && !meta.authoredPositive) {
        promptsBody.append(make(
          "p",
          "pp-gen-batch-note",
          "Original raw prompt wasn't stored for this run. Enable 'Store authored prompts & Fields' in ⚙ to retain raw vs resolved diffs on future runs."
        ));
      } else if (!meta.resolvedPositive && meta.authoredPositive) {
        promptsBody.append(make(
          "p",
          "pp-gen-batch-note",
          "Only the original template was recovered; the final expanded prompt was absent from saved history and image metadata."
        ));
      }

      if (showResolved && meta.resolvedNegative) {
        promptsBody.append(renderPromptVariantBlock({
          channel: "negative",
          kind: "resolved",
          label: "Final Resolved Negative",
          badgeText: meta.negativeDiff ? "Resolved · Expanded" : "Resolved",
          text: meta.resolvedNegative,
          record,
        }));
      }
      if (showResolved && meta.encodedNegative && meta.encodedNegative !== meta.resolvedNegative) {
        promptsBody.append(renderPromptVariantBlock({
          channel: "negative",
          kind: "resolved",
          label: "Encoded CLIP Negative",
          badgeText: "LoRA tags stripped",
          text: meta.encodedNegative,
          record,
        }));
      }
      if (showOriginal && meta.authoredNegative) {
        const negMatches = Boolean(meta.resolvedNegative && meta.authoredNegative === meta.resolvedNegative);
        promptsBody.append(renderPromptVariantBlock({
          channel: "negative",
          kind: "raw",
          label: "Original Raw Negative",
          badgeText: negMatches ? "Matches final" : "Raw syntax",
          text: meta.authoredNegative,
          record,
        }));
      }
      if (showDiff && meta.negativeDiff) {
        promptsBody.append(renderDiffCard({
          label: "Negative Expansion Diff (Original → Final)",
          diff: meta.negativeDiff,
          rawText: meta.authoredNegative,
          resolvedText: meta.resolvedNegative,
        }));
      }
      if (meta.negativePrefix || meta.negativeSuffix) {
        const negAffixRow = make("div", "pp-gen-prefix-row");
        for (const [lbl, val] of [["Neg Prefix", meta.negativePrefix], ["Neg Suffix", meta.negativeSuffix]]) {
          if (!val) continue;
          const chip = btn("", e => copyValue(val, lbl.toLowerCase(), e.currentTarget), "pp-gen-prefix-chip");
          chip.title = `${lbl}: ${val} (click to copy)`;
          chip.append(make("span", "", lbl), make("code", "", val));
          negAffixRow.append(chip);
        }
        promptsBody.append(negAffixRow);
      }

      registerSection(promptsSection, "Prompts", meta.promptsDiffer ? "Diff" : "");
    }

    // 3. Dedicated LoRAs Section (Default Expanded when LoRAs exist)
    if (meta.loras.length > 0) {
      const { sectionEl: lorasSection, bodyEl: lorasBody } = createCollapsibleSection("loras", "LoRAs", {
        defaultOpen: true,
        badgeText: String(meta.loras.length),
        icon: "layers",
      });
      const allLoraSyntax = formatLoraList(meta.loras, "tags");
      const allLoraDock = formatLoraList(meta.loras, "dock");
      const allLoraNames = formatLoraList(meta.loras, "names");
      const loraHeadActions = make("div", "pp-sidebar-gen-btn-row");
      const copyLorasBtn = iconBtn("copy", 11, "Copy tags", e => copyValue(allLoraSyntax, "LoRA tags", e.currentTarget), "pp-sidebar-gen-copy-btn");
      copyLorasBtn.dataset.copyRole = "loras";
      copyLorasBtn.setAttribute("aria-label", "Copy all LoRA tags");
      loraHeadActions.append(copyLorasBtn);

      loraHeadActions.append(
        iconBtn("copy", 11, "Copy Dock", e => copyValue(allLoraDock, "LoRA dock block", e.currentTarget), "pp-sidebar-gen-copy-btn"),
        iconBtn("copy", 11, "Copy names", e => copyValue(allLoraNames, "LoRA filenames", e.currentTarget), "pp-sidebar-gen-copy-btn")
      );

      if (addLoras || addLora || insertPrompt) {
        const addAllBtn = iconBtn(
          "plus",
          11,
          meta.loras.length > 1 ? "Add all to Prompt" : "Add to Prompt",
          e => handleAddAllLorasToPrompt(meta.loras, e.currentTarget),
          "pp-sidebar-gen-copy-btn pp-sidebar-gen-use-btn"
        );
        addAllBtn.dataset.loraAction = "add-all";
        addAllBtn.setAttribute("aria-label", "Add all generation LoRAs to target prompt and LoRA Deck");
        addAllBtn.title = "Insert all active LoRAs into the target prompt & LoRA Deck without duplicating";
        loraHeadActions.append(addAllBtn);
      }
      lorasBody.append(loraHeadActions);

      const loraList = make("div", "pp-gen-lora-list");
      const loraTheme = loadTheme();
      for (const lora of meta.loras) {
        const tag = loraTagSyntax(lora);
        const displayTarget = lora.filename || lora.name;
        const shortName = String(displayTarget).split(/[\\/]/).pop().replace(/\.[^.]+$/, "");
        const localInfo = lookupCachedLoraInfo(lora);

        const card = make("article", "pp-gen-lora-card");
        card.dataset.loraName = String(lora.name);
        scope.category(card, `lora:${loraIdentity(displayTarget)}`, colorForLora(displayTarget, loraTheme));

        const topRow = make("div", "pp-gen-lora-top");
        const titleWrap = make("div", "pp-gen-lora-name-wrap");
        const nameEl = make("strong", "pp-gen-lora-name", shortName);
        nameEl.title = displayTarget;
        titleWrap.append(nameEl);

        const cardActions = make("div", "pp-sidebar-gen-btn-row");
        if (addLora || insertPrompt) {
          const addBtn = iconBtn("plus", 11, "Add", e => handleAddLoraToPrompt(lora, e.currentTarget), "pp-sidebar-gen-copy-btn pp-sidebar-gen-use-btn");
          addBtn.dataset.loraAction = "add-one";
          addBtn.title = `Add ${tag} to target prompt and LoRA Deck (skips duplicates)`;
          addBtn.setAttribute("aria-label", `Add ${shortName} to prompt`);
          cardActions.append(addBtn);
        }
        const copyTagBtn = iconBtn("copy", 11, "Tag", e => copyValue(tag, `LoRA ${shortName}`, e.currentTarget), "pp-sidebar-gen-copy-btn");
        copyTagBtn.title = `Copy ${tag}`;
        copyTagBtn.setAttribute("aria-label", `Copy ${tag}`);
        const copyNameBtn = btn("Name", e => copyValue(displayTarget, `filename ${shortName}`, e.currentTarget), "pp-sidebar-gen-copy-btn");
        copyNameBtn.title = `Copy path/name: ${displayTarget}`;
        cardActions.append(copyTagBtn, copyNameBtn);

        topRow.append(titleWrap, cardActions);

        const badgeRow = make("div", "pp-gen-lora-badges");
        badgeRow.append(make("span", "pp-gen-lora-strength", formatLoraStrengthLabel(lora)));
        const statusEl = make("span", "pp-gen-lora-status", formatLoraStatusLabel(lora.status));
        statusEl.dataset.loraStatus = lora.status || "loaded";
        badgeRow.append(statusEl);
        if (lora.spatial) {
          const spLabel = [
            lora.boxIndex ? `Box #${lora.boxIndex}` : "Spatial",
            lora.boxRole || "",
            lora.feather != null ? `feather ${lora.feather}` : "",
          ].filter(Boolean).join(" · ");
          badgeRow.append(make("span", "pp-gen-lora-spatial", spLabel));
        }
        if (lora.dynamicSelection) {
          const dynBadge = make("span", "pp-gen-lora-dynamic", "Active variation");
          dynBadge.title = lora.dynamicSelection.raw
            ? `Resolved from ${lora.dynamicSelection.raw}`
            : "Selected from dynamic LoRA syntax";
          badgeRow.append(dynBadge);
        }
        if (lora.source === "negative") {
          badgeRow.append(make("span", "pp-gen-lora-source", "Negative"));
        }
        if (localInfo?.base_model) {
          badgeRow.append(make("span", "pp-gen-lora-base", localInfo.base_model));
        }
        if (localInfo?.recommended_strength != null) {
          badgeRow.append(make("span", "pp-gen-lora-source", `Rec ${localInfo.recommended_strength}`));
        }
        if (localInfo?.civitai_url) {
          const cLink = make("a", "pp-gen-lora-link", "Civitai ↗");
          cLink.href = localInfo.civitai_url;
          cLink.target = "_blank";
          cLink.rel = "noopener noreferrer";
          badgeRow.append(cLink);
        }

        const meter = make("div", "pp-gen-lora-meter");
        const meterFill = make("div", "pp-gen-lora-meter-fill");
        const pct = Math.min(100, Math.max(4, Math.round((Math.abs(Number.isFinite(lora.modelStrength) ? lora.modelStrength : 1) / 2) * 100)));
        const meterDecl = scope.declaration(meterFill, { portal: true });
        meterDecl?.setProperty("--pp-lora-meter", `${pct}%`);
        activeMeterNodes.push(meterFill);
        meter.append(meterFill);

        card.append(topRow, badgeRow, meter);

        if (displayTarget !== shortName) {
          const pathLine = make("small", "pp-gen-lora-note", displayTarget);
          card.append(pathLine);
        }
        if (localInfo?.author || localInfo?.version) {
          const metaLine = [localInfo.title, localInfo.version, localInfo.author ? `by ${localInfo.author}` : ""].filter(Boolean).join(" · ");
          if (metaLine) card.append(make("small", "pp-gen-lora-note", metaLine));
        }
        if (lora.dynamicSelection?.raw) {
          card.append(make(
            "small",
            "pp-gen-lora-note pp-gen-lora-note--dynamic",
            `Used ${tag} from ${lora.dynamicSelection.raw}`
          ));
        }
        if (lora.authoredModelStrength != null || lora.authoredClipStrength != null) {
          const authoredStr = lora.authoredClipStrength != null && lora.authoredClipStrength !== (lora.authoredModelStrength ?? lora.modelStrength)
            ? `${lora.authoredModelStrength ?? lora.modelStrength} / ${lora.authoredClipStrength}`
            : String(lora.authoredModelStrength ?? lora.modelStrength);
          card.append(make("small", "pp-gen-lora-note", `Authored tag strength: ${authoredStr} · Applied: ${formatLoraStrengthLabel(lora)}`));
        }
        if (lora.spatial && (lora.startPercent != null || lora.endPercent != null || lora.denoise != null || lora.isolationMode)) {
          const spDetails = [
            lora.isolationMode ? `mode ${lora.isolationMode}` : "",
            (lora.startPercent != null || lora.endPercent != null) ? `steps ${Math.round((lora.startPercent ?? 0) * 100)}%–${Math.round((lora.endPercent ?? 1) * 100)}%` : "",
            lora.denoise != null ? `denoise ${lora.denoise}` : "",
          ].filter(Boolean).join(" · ");
          if (spDetails) card.append(make("small", "pp-gen-lora-note", spDetails));
        }

        if (localInfo?.triggers?.length) {
          const trigWrap = make("div", "pp-gen-lora-triggers");
          const trigHead = make("div", "pp-gen-lora-triggers-head");
          trigHead.append(make("span", "pp-gen-lora-triggers-label", `Triggers (${localInfo.triggers.length})`));
          const copyTrigBtn = btn(
            "Copy triggers",
            e => copyValue(localInfo.triggers.join(", "), `triggers for ${shortName}`, e.currentTarget),
            "pp-sidebar-gen-copy-btn"
          );
          trigHead.append(copyTrigBtn);
          const trigChips = make("div", "pp-sidebar-gen-chips");
          for (const trig of localInfo.triggers) {
            const tChip = btn(trig, e => copyValue(trig, `trigger ${trig}`, e.currentTarget), "pp-sidebar-gen-chip pp-gen-chip--trigger");
            tChip.title = `Click to copy trigger word "${trig}"`;
            trigChips.append(tChip);
          }
          trigWrap.append(trigHead, trigChips);
          card.append(trigWrap);
        }

        loraList.append(card);
      }

      lorasBody.append(loraList);
      registerSection(lorasSection, "LoRAs", String(meta.loras.length));
      enrichLorasForMeta(meta, record.id);
    }

    // 4. Basic Generation Information (Default Expanded)
    if (meta.basicParameterEntries.length > 0) {
      const displayBasicEntries = meta.basicParameterEntries.map(entry => {
        if (entry.key === "resolution" && (meta.aspectRatio || meta.megapixels)) {
          const extraDims = [meta.aspectRatio, meta.megapixels ? `${meta.megapixels} MP` : ""].filter(Boolean).join(" · ");
          return { ...entry, value: `${entry.value} (${extraDims})` };
        }
        return entry;
      });
      const { sectionEl: basicSection, bodyEl: basicBody } = createCollapsibleSection("basic-info", "Basic Generation Info", {
        defaultOpen: true,
        badgeText: String(displayBasicEntries.length),
        icon: "settings",
      });
      const basicActions = make("div", "pp-sidebar-gen-btn-row");
      const samplerSchedText = formatSamplerScheduler(meta);
      if (samplerSchedText) {
        const copySamplerSchedBtn = iconBtn(
          "copy",
          11,
          "Sampler & scheduler",
          e => copyValue(samplerSchedText, "sampler and scheduler", e.currentTarget),
          "pp-sidebar-gen-copy-btn"
        );
        copySamplerSchedBtn.dataset.copyRole = "sampler-scheduler";
        copySamplerSchedBtn.setAttribute("aria-label", "Copy sampler and scheduler");
        basicActions.append(copySamplerSchedBtn);
      }
      const basicSummary = meta.basicParameterEntries.map(entry => `${entry.label}: ${entry.value}`).join(", ");
      if (basicSummary) {
        const copyBasicBtn = iconBtn(
          "copy",
          11,
          "Copy basic info",
          e => copyValue(basicSummary, "basic generation parameters", e.currentTarget),
          "pp-sidebar-gen-copy-btn"
        );
        copyBasicBtn.dataset.copyRole = "basic-parameters";
        copyBasicBtn.setAttribute("aria-label", "Copy basic generation parameters");
        basicActions.append(copyBasicBtn);
      }
      if (a1111Text) {
        basicActions.append(
          iconBtn("copy", 11, "Copy A1111", e => copyValue(a1111Text, "A1111 parameters", e.currentTarget), "pp-sidebar-gen-copy-btn")
        );
      }
      if (basicActions.childNodes.length) basicBody.append(basicActions);
      basicBody.append(renderParamGrid(displayBasicEntries));
      registerSection(basicSection, "Params", String(displayBasicEntries.length));
    }

    // 5. Models, Encoders & Technical Info
    const modelRows = [
      meta.model ? { key: "model", label: "Checkpoint / Model", value: meta.model } : null,
      meta.clip ? { key: "clip", label: "CLIP / Text Encoder", value: meta.clip } : null,
      meta.vae ? { key: "vae", label: "VAE", value: meta.vae } : null,
    ].filter(Boolean);
    const extraOnlyParams = meta.additionalParameterEntries.filter(entry => !["model", "clip", "vae"].includes(entry.key));
    const ledgerEntries = [
      meta.promptId ? { key: "run_id", label: "Run ID", value: meta.promptId, copyValue: meta.promptId } : null,
      meta.outputNodeId ? { key: "output_node", label: "Output node", value: `#${meta.outputNodeId} (img ${meta.outputIndex + 1})`, copyValue: meta.outputNodeId } : null,
      meta.workflowHash ? { key: "workflow_hash", label: "Workflow SHA", value: `${meta.workflowHash.slice(0, 12)}…`, copyValue: meta.workflowHash } : null,
      meta.imagePath ? { key: "image_path", label: "File path", value: meta.imagePath, copyValue: meta.imagePath } : null,
      meta.fileInfo?.size_bytes ? { key: "file_size", label: "File size", value: [meta.fileInfo.format, formatBytes(meta.fileInfo.size_bytes)].filter(Boolean).join(" · "), copyValue: formatBytes(meta.fileInfo.size_bytes) } : null,
    ].filter(Boolean);

    if (modelRows.length > 0 || extraOnlyParams.length > 0 || ledgerEntries.length > 0) {
      const extraCount = modelRows.length + extraOnlyParams.length;
      const { sectionEl: modelSection, bodyEl: modelBody } = createCollapsibleSection("model-meta", "Models, Technical & File Info", {
        defaultOpen: modelRows.length > 0 || extraOnlyParams.length > 0,
        badgeText: String(extraCount || ledgerEntries.length),
        icon: "info",
      });

      const allParamsText = formatParametersSummary(meta);
      if (allParamsText) {
        const metaActions = make("div", "pp-sidebar-gen-btn-row");
        const copyAllParamsBtn = iconBtn(
          "copy",
          11,
          "Copy all parameters",
          e => copyValue(allParamsText, "all generation parameters", e.currentTarget),
          "pp-sidebar-gen-copy-btn"
        );
        copyAllParamsBtn.dataset.copyRole = "all-parameters";
        copyAllParamsBtn.setAttribute("aria-label", "Copy all generation parameters");
        metaActions.append(copyAllParamsBtn);
        modelBody.append(metaActions);
      }

      if (modelRows.length) {
        const modelLedger = make("div", "pp-gen-model-list");
        for (const item of modelRows) {
          const row = btn("", e => copyValue(item.value, item.label, e.currentTarget), "pp-gen-model-row");
          row.title = `Click to copy ${item.label}: ${item.value}`;
          const parts = splitAssetPath(item.value);
          const valEl = make("strong", "pp-gen-model-value");
          if (parts.folder) valEl.append(make("span", "pp-gen-model-dir", parts.folder));
          valEl.append(make("span", "pp-gen-model-name", `${parts.name}${parts.ext}`));
          row.append(
            make("span", "pp-gen-model-label", item.label),
            valEl
          );
          modelLedger.append(row);
        }
        modelBody.append(modelLedger);
      }

      if (extraOnlyParams.length) {
        modelBody.append(renderParamGrid(extraOnlyParams));
      }
      if (ledgerEntries.length) {
        modelBody.append(renderParamGrid(ledgerEntries));
      }
      registerSection(modelSection, "Models", extraCount ? String(extraCount) : "");
    }

    // 6. Wildcards, Choices, Variables & Fields
    const fieldEntries = meta.workspaceFields ? Object.entries(meta.workspaceFields).filter(([, v]) => typeof v === "string" && v.trim()) : [];
    if (meta.selections.length || meta.wildcardsUsed.length || meta.variableEntries.length || fieldEntries.length) {
      const selCount = meta.selections.length || meta.wildcardsUsed.length || meta.variableEntries.length || fieldEntries.length;
      const { sectionEl: selSection, bodyEl: selBody } = createCollapsibleSection("selections", "Wildcards, Choices & Variables", {
        defaultOpen: false,
        badgeText: String(selCount),
        icon: "branch",
      });
      const wcBlock = make("div", "pp-sidebar-gen-tags-block");
      wcBlock.dataset.resource = "wildcard";
      const wcHeadActions = make("div", "pp-sidebar-gen-btn-row");
      if (meta.selections.length) {
        const allSelText = meta.selections.map(sel => {
          if (sel.kind === "wildcard") return `__${sel.mode || ""}${sel.name}__ -> ${sel.chosen || ""}`;
          if (sel.kind === "brace") return `${sel.raw || "{choice}"} -> ${sel.chosen || ""}`;
          return `${sel.open_expr || sel.block || "conditional"} -> ${sel.chosen_expr || sel.chosen_tag || ""}`;
        }).join("\n");
        const copySelBtn = iconBtn("copy", 11, "Copy selections", e => copyValue(allSelText, "wildcard and choice selections", e.currentTarget), "pp-sidebar-gen-copy-btn");
        copySelBtn.setAttribute("aria-label", "Copy wildcard and choice selections");
        wcHeadActions.append(copySelBtn);
      }
      if (meta.wildcardsUsed.length) {
        const allWcText = meta.wildcardsUsed.map(w => `__${w.replace(/^__|__$/g, "")}__`).join(", ");
        const copyWcBtn = iconBtn("copy", 11, "Copy wildcards", e => copyValue(allWcText, "wildcards", e.currentTarget), "pp-sidebar-gen-copy-btn");
        copyWcBtn.dataset.copyRole = "wildcards";
        copyWcBtn.setAttribute("aria-label", "Copy wildcards");
        wcHeadActions.append(copyWcBtn);
      }
      if (meta.variableEntries.length) {
        wcHeadActions.append(
          iconBtn("copy", 11, "Copy variables JSON", e => copyValue(JSON.stringify(meta.variables, null, 2), "variables JSON", e.currentTarget), "pp-sidebar-gen-copy-btn")
        );
      }
      if (wcHeadActions.childNodes.length) wcBlock.append(wcHeadActions);

      if (meta.selections.length) {
        const selList = make("div", "pp-gen-selection-list");
        for (const sel of meta.selections) {
          if (sel.kind === "wildcard") {
            const token = `__${sel.mode || ""}${sel.name}__`;
            const row = btn("", e => copyValue(sel.chosen || token, `wildcard ${sel.name}`, e.currentTarget), "pp-gen-selection-row");
            row.dataset.selectionKind = "wildcard";
            row.title = sel.chosen ? `Click to copy picked text: ${sel.chosen}` : `Click to copy ${token}`;
            row.append(
              make("span", "pp-gen-selection-kind", "WC"),
              make("span", "pp-gen-selection-source", token),
              make("span", "pp-gen-selection-arrow", "→"),
              make("span", "pp-gen-selection-value", sel.chosen || "(resolved)")
            );
            selList.append(row);
          } else if (sel.kind === "brace") {
            const srcLabel = sel.raw || (Array.isArray(sel.options) ? `{${sel.options.join("|")}}` : "{choice}");
            const chosenText = sel.chosen || (Array.isArray(sel.chosen_options) ? sel.chosen_options.join(", ") : "");
            const row = btn("", e => copyValue(chosenText || srcLabel, "selected choice", e.currentTarget), "pp-gen-selection-row");
            row.dataset.selectionKind = "brace";
            row.title = `${srcLabel} → ${chosenText}`;
            row.append(
              make("span", "pp-gen-selection-kind", "Choice"),
              make("span", "pp-gen-selection-source", srcLabel),
              make("span", "pp-gen-selection-arrow", "→"),
              make("span", "pp-gen-selection-value", chosenText)
            );
            selList.append(row);
          } else if (sel.kind === "conditional") {
            const srcLabel = sel.open_expr ? `[${sel.block} ${sel.open_expr}]` : `[${sel.block || "if"}]`;
            const chosenText = sel.chosen_expr ? `${sel.chosen_tag}: ${sel.chosen_expr}` : (sel.chosen_tag || "taken");
            const row = btn("", e => copyValue(chosenText, "conditional branch", e.currentTarget), "pp-gen-selection-row");
            row.dataset.selectionKind = "conditional";
            row.append(
              make("span", "pp-gen-selection-kind", "Logic"),
              make("span", "pp-gen-selection-source", srcLabel),
              make("span", "pp-gen-selection-arrow", "→"),
              make("span", "pp-gen-selection-value", chosenText)
            );
            selList.append(row);
          }
        }
        wcBlock.append(selList);
      }

      if (meta.variableEntries.length) {
        const varRow = make("div", "pp-sidebar-gen-chips");
        for (const entry of meta.variableEntries) {
          const chip = btn(`$${entry.name} = ${entry.value}`, e => copyValue(entry.value, `variable $${entry.name}`, e.currentTarget), "pp-sidebar-gen-chip pp-gen-chip--var");
          chip.title = `Click to copy value for $${entry.name}`;
          varRow.append(chip);
        }
        wcBlock.append(varRow);
      }

      if (fieldEntries.length) {
        const fieldGrid = make("div", "pp-gen-field-grid");
        for (const [fid, fval] of fieldEntries) {
          const fCard = btn("", e => copyValue(fval, `field ${fid}`, e.currentTarget), "pp-gen-field-card");
          fCard.title = `Click to copy field ${fid}`;
          fCard.append(make("small", "", fid), make("span", "", fval));
          fieldGrid.append(fCard);
        }
        wcBlock.append(fieldGrid);
      }

      if (meta.wildcardsUsed.length) {
        const chips = make("div", "pp-sidebar-gen-chips");
        for (const w of meta.wildcardsUsed) {
          const cleanW = w.replace(/^__|__$/g, "");
          const token = `__${cleanW}__`;
          const chip = btn(cleanW, e => copyValue(token, `wildcard ${cleanW}`, e.currentTarget), "pp-sidebar-gen-chip pp-sidebar-gen-chip--wildcard");
          chip.title = `Click to copy ${token}`;
          chips.append(chip);
        }
        wcBlock.append(chips);
      }

      selBody.append(wcBlock);
      registerSection(selSection, "Wildcards", String(selCount));
    }

    // 7. Notes & Tags (Inline annotation editor + copy chips)
    const cleanNotes = typeof record.notes === "string" ? record.notes.trim() : "";
    const recordTags = Array.isArray(record.tags) ? record.tags.filter(t => typeof t === "string" && t.trim()) : [];
    const { sectionEl: notesSection, bodyEl: notesBody } = createCollapsibleSection("notes", "Notes & Tags", {
      defaultOpen: false,
      badgeText: recordTags.length ? String(recordTags.length) : (cleanNotes ? "Note" : ""),
      icon: "edit",
    });
    if (recordTags.length) {
      const tagChips = make("div", "pp-sidebar-gen-chips");
      for (const tag of recordTags) {
        const tChip = btn(tag, e => copyValue(tag, `tag ${tag}`, e.currentTarget), "pp-sidebar-gen-chip");
        tChip.title = `Click to copy "${tag}"`;
        tagChips.append(tChip);
      }
      notesBody.append(tagChips);
    }
    const notesForm = make("div", "pp-gen-notes-form");
    const notesLabel = make("label", "pp-gen-notes-label", "Notes");
    const notesInput = make("textarea", "pp-gen-notes-textarea");
    notesInput.value = record.notes || "";
    notesInput.maxLength = 10000;
    notesInput.placeholder = "Add observations, recipe notes, or test outcomes…";
    notesLabel.append(notesInput);

    const tagsLabel = make("label", "pp-gen-notes-label", "Tags (comma-separated)");
    const tagsInput = make("input", "pp-gen-notes-input");
    tagsInput.type = "text";
    tagsInput.value = recordTags.join(", ");
    tagsInput.placeholder = "portrait, test, hero";
    tagsLabel.append(tagsInput);

    const notesActions = make("div", "pp-gen-notes-actions");
    const saveStatusEl = make("span", "pp-gen-notes-status");
    const saveNotesBtn = btn("Save annotations", async () => {
      saveNotesBtn.disabled = true;
      saveStatusEl.textContent = "Saving…";
      try {
        const nextTags = tagsInput.value.split(",").map(s => s.trim()).filter(Boolean);
        const saved = await requestGenerationHistory(`/${encodeURIComponent(record.id)}`, "PATCH", {
          notes: notesInput.value,
          tags: nextTags,
          revision: record.revision,
        });
        Object.assign(record, saved);
        if (selectedRecord?.id === record.id) Object.assign(selectedRecord, saved);
        API.publishMetadataChange?.({ namespace: "generations", action: "annotate", id: record.id });
        announce("Saved generation annotations.");
        renderList({ itemsChanged: true });
        renderInspector();
      } catch (error) {
        saveStatusEl.textContent = "";
        announce(error.message || String(error), true);
      } finally {
        if (!disposed) saveNotesBtn.disabled = false;
      }
    }, "pp-sidebar-gen-action pp-sidebar-gen-action--primary");
    if (cleanNotes) {
      notesActions.append(iconBtn("copy", 11, "Copy notes", e => copyValue(cleanNotes, "generation notes", e.currentTarget), "pp-sidebar-gen-copy-btn"));
    }
    notesActions.append(saveNotesBtn, saveStatusEl);
    notesForm.append(notesLabel, tagsLabel, notesActions);
    notesBody.append(notesForm);
    registerSection(notesSection, "Notes", recordTags.length ? String(recordTags.length) : (cleanNotes ? "•" : ""));

    // 8. Workflow & Node Components Section
    if (meta.hasWorkflow || meta.workflowComponents.length > 0) {
      const { sectionEl: wfGroup, bodyEl: wfBody } = createCollapsibleSection("workflow", "Workflow & Nodes", {
        defaultOpen: false,
        badgeText: String(meta.workflowComponents.length),
        icon: "io",
      });
      const wfActions = make("div", "pp-sidebar-gen-btn-row");

      const fullWfObj = meta.workflow || meta.promptGraph;
      if (fullWfObj) {
        const fullWfText = JSON.stringify(fullWfObj, null, 2);
        const copyFullWfBtn = iconBtn(
          "copy",
          11,
          "Copy workflow",
          e => copyValue(fullWfText, "complete workflow", e.currentTarget),
          "pp-sidebar-gen-copy-btn"
        );
        copyFullWfBtn.dataset.copyRole = "workflow";
        copyFullWfBtn.setAttribute("aria-label", "Copy complete workflow");
        wfActions.append(copyFullWfBtn);
      }

      if (meta.promptGraph && meta.workflow) {
        const apiGraphText = JSON.stringify(meta.promptGraph, null, 2);
        const copyApiBtn = iconBtn(
          "copy",
          11,
          "Copy API prompt",
          e => copyValue(apiGraphText, "executable API prompt", e.currentTarget),
          "pp-sidebar-gen-copy-btn"
        );
        copyApiBtn.dataset.copyRole = "prompt-graph";
        copyApiBtn.setAttribute("aria-label", "Copy executable prompt graph");
        wfActions.append(copyApiBtn);
      }

      if (fullWfObj) {
        const dlWfBtn = iconBtn(
          "download",
          11,
          "Download .json",
          () => {
            const stem = String(meta.filename || "generation").replace(/\.[^.]+$/, "");
            downloadJsonFile(`${stem}-workflow.json`, fullWfObj);
            announce("Downloaded workflow JSON.");
          },
          "pp-sidebar-gen-copy-btn"
        );
        wfActions.append(dlWfBtn);
      }

      let copySubsetBtn = null;
      const syncSubsetBtn = () => {
        if (!copySubsetBtn) return;
        const count = selectedNodeIds.size;
        copySubsetBtn.disabled = count === 0;
        const labelSpan = copySubsetBtn.querySelector(".pp-gen-btn-label");
        if (labelSpan) labelSpan.textContent = `Copy selected (${count})`;
        else copySubsetBtn.textContent = `Copy selected (${count})`;
        delete copySubsetBtn.dataset.originalLabel;
      };

      if (meta.workflowComponents.length > 0) {
        copySubsetBtn = iconBtn(
          "copy",
          11,
          `Copy selected (${selectedNodeIds.size})`,
          e => {
            const subsetText = buildWorkflowSubset(meta, selectedNodeIds);
            copyValue(subsetText, `selected workflow portion (${selectedNodeIds.size} node${selectedNodeIds.size === 1 ? "" : "s"})`, e.currentTarget);
          },
          "pp-sidebar-gen-copy-btn"
        );
        copySubsetBtn.dataset.copyRole = "workflow-subset";
        copySubsetBtn.setAttribute("aria-label", "Copy selected workflow portion");
        wfActions.append(copySubsetBtn);
      }

      if (wfActions.childNodes.length) wfBody.append(wfActions);

      let activeNodeFilter = selectedNodeIds.size === meta.workflowComponents.length ? "all" : "";
      const filterButtons = new Map();
      const syncNodeFilterPills = () => {
        for (const [cat, fBtn] of filterButtons.entries()) {
          fBtn.setAttribute("aria-pressed", String(activeNodeFilter === cat));
        }
      };

      if (meta.workflowComponents.length > 1) {
        const filterRow = make("div", "pp-sidebar-gen-btn-row pp-sidebar-gen-node-filters");
        const selectCategory = cat => {
          activeNodeFilter = cat;
          selectedNodeIds.clear();
          for (const comp of meta.workflowComponents) {
            if (cat === "all" || comp.category === cat) selectedNodeIds.add(String(comp.id));
          }
          for (const cb of wfBody.querySelectorAll("[data-node-select]")) {
            cb.checked = selectedNodeIds.has(cb.dataset.nodeSelect);
          }
          syncNodeFilterPills();
          syncSubsetBtn();
        };
        for (const [cat, label] of [["all", "All"], ["prompt", "Prompting"], ["sampler", "Sampling"], ["model", "Models"], ["other", "Other"]]) {
          if (cat !== "all" && !meta.workflowComponents.some(c => c.category === cat)) continue;
          const filterBtn = btn(label, () => selectCategory(cat), "pp-sidebar-gen-pill-btn");
          filterBtn.setAttribute("aria-label", `Select ${label.toLowerCase()} workflow nodes`);
          filterBtn.setAttribute("aria-pressed", String(activeNodeFilter === cat));
          filterButtons.set(cat, filterBtn);
          filterRow.append(filterBtn);
        }
        wfBody.append(filterRow);
      }

      if (meta.workflowComponents.length > 0) {
        let nodeList = null;
        if (meta.workflowComponents.length > 4) {
          const nodeSearchInput = make("input", "pp-gen-node-search");
          nodeSearchInput.type = "search";
          nodeSearchInput.value = nodeSearchQuery;
          nodeSearchInput.placeholder = `Search ${meta.workflowComponents.length} nodes by name, type, #id, or value…`;
          nodeSearchInput.setAttribute("aria-label", "Filter workflow nodes");
          nodeSearchInput.addEventListener("input", () => {
            nodeSearchQuery = nodeSearchInput.value;
            const q = nodeSearchQuery.trim().toLowerCase();
            if (!nodeList) return;
            for (const row of nodeList.querySelectorAll(".pp-sidebar-gen-node")) {
              const hay = row.dataset.searchText || "";
              row.hidden = Boolean(q && !hay.includes(q));
            }
          });
          wfBody.append(nodeSearchInput);
        }

        nodeList = make("div", "pp-sidebar-gen-nodes");
        for (const comp of meta.workflowComponents) {
          const row = make("div", "pp-sidebar-gen-node");
          row.dataset.nodeId = String(comp.id);
          row.dataset.nodeCategory = comp.category;
          const searchHay = `${comp.title} ${comp.nodeType} #${comp.id} ${comp.summary || ""}`.toLowerCase();
          row.dataset.searchText = searchHay;
          if (nodeSearchQuery.trim() && !searchHay.includes(nodeSearchQuery.trim().toLowerCase())) {
            row.hidden = true;
          }

          const checkLabel = make("label", "pp-sidebar-gen-node-check");
          const check = make("input");
          check.type = "checkbox";
          check.checked = selectedNodeIds.has(String(comp.id));
          check.dataset.nodeSelect = String(comp.id);
          check.setAttribute("aria-label", `Select ${comp.title} for workflow copy`);
          check.addEventListener("change", () => {
            if (check.checked) selectedNodeIds.add(String(comp.id));
            else selectedNodeIds.delete(String(comp.id));
            activeNodeFilter = "";
            syncNodeFilterPills();
            syncSubsetBtn();
          });

          const info = make("div", "pp-sidebar-gen-node-info");
          const headLine = make("div", "pp-sidebar-gen-node-title");
          headLine.append(
            make("strong", "", comp.title),
            make("small", "pp-sidebar-gen-node-type", `#${comp.id}`)
          );
          info.append(headLine);
          if (comp.summary) {
            info.append(make("small", "pp-sidebar-gen-node-summary", comp.summary));
          }

          checkLabel.append(check, info);

          const copyNodeBtn = iconBtn(
            "copy",
            11,
            "Copy node",
            e => copyValue(serializeWorkflowComponent(comp), `node ${comp.title}`, e.currentTarget),
            "pp-sidebar-gen-copy-btn"
          );
          copyNodeBtn.dataset.copyRole = "node-component";
          copyNodeBtn.setAttribute("aria-label", `Copy node ${comp.title}`);

          row.append(checkLabel, copyNodeBtn);
          nodeList.append(row);
        }
        wfBody.append(nodeList);
      }

      registerSection(wfGroup, "Workflow", String(meta.workflowComponents.length));
    }

    // 9. Raw Metadata & JSON Inspector
    const metadataJsonText = buildGenerationMetadataJson(record, meta, selectedExtra);
    const promptJsonText = meta.promptGraph ? JSON.stringify(meta.promptGraph, null, 2) : "";
    const embeddedChunks = meta.rawEmbeddedEntries || [];
    if (metadataJsonText || promptJsonText || embeddedChunks.length) {
      const { sectionEl: jsonSection, bodyEl: jsonBody } = createCollapsibleSection("json", "Raw Metadata & JSON", {
        defaultOpen: false,
        badgeText: embeddedChunks.length ? `${embeddedChunks.length} chunks` : "",
        icon: "dots",
      });

      const jsonTabs = [
        ...(metadataJsonText ? [["structured", "Structured JSON"]] : []),
        ...(promptJsonText ? [["prompt_graph", "API Prompt"]] : []),
        ...(embeddedChunks.length ? [["chunks", `Embedded (${embeddedChunks.length})`]] : []),
      ];
      const activeJsonMode = jsonTabs.some(([id]) => id === jsonViewMode) ? jsonViewMode : (jsonTabs[0]?.[0] || "structured");
      if (jsonTabs.length > 1) {
        const jSeg = make("div", "pp-gen-seg-bar");
        jSeg.setAttribute("role", "group");
        jSeg.setAttribute("aria-label", "Metadata JSON view");
        for (const [jId, jLabel] of jsonTabs) {
          const jBtn = btn(jLabel, () => {
            jsonViewMode = jId;
            renderInspector();
          }, "pp-gen-seg-btn");
          jBtn.setAttribute("aria-pressed", String(activeJsonMode === jId));
          jSeg.append(jBtn);
        }
        jsonBody.append(jSeg);
      }

      const jsonActions = make("div", "pp-sidebar-gen-btn-row");
      if (activeJsonMode === "structured" && metadataJsonText) {
        const copyJsonBtn = iconBtn("copy", 11, "Copy JSON", e => copyValue(metadataJsonText, "generation metadata JSON", e.currentTarget), "pp-sidebar-gen-copy-btn");
        copyJsonBtn.dataset.copyRole = "generation-json";
        copyJsonBtn.setAttribute("aria-label", "Copy generation metadata JSON");
        const dlJsonBtn = iconBtn("download", 11, "Download .json", () => {
          const stem = String(meta.filename || "generation").replace(/\.[^.]+$/, "");
          downloadJsonFile(`${stem}-metadata.json`, JSON.parse(metadataJsonText));
          announce("Downloaded metadata JSON.");
        }, "pp-sidebar-gen-copy-btn");
        jsonActions.append(copyJsonBtn, dlJsonBtn);
        jsonBody.append(jsonActions);
        const jsonPre = make("pre", "pp-gen-json-view", metadataJsonText);
        jsonPre.setAttribute("aria-label", "Generation metadata JSON");
        jsonBody.append(jsonPre);
      } else if (activeJsonMode === "prompt_graph" && promptJsonText) {
        const copyPromptJsonBtn = iconBtn("copy", 11, "Copy Prompt JSON", e => copyValue(promptJsonText, "ComfyUI prompt JSON", e.currentTarget), "pp-sidebar-gen-copy-btn");
        copyPromptJsonBtn.dataset.copyRole = "prompt-graph-json";
        copyPromptJsonBtn.setAttribute("aria-label", "Copy ComfyUI prompt JSON");
        const dlApiBtn = iconBtn("download", 11, "Download .json", () => {
          const stem = String(meta.filename || "generation").replace(/\.[^.]+$/, "");
          downloadJsonFile(`${stem}-api-prompt.json`, meta.promptGraph);
          announce("Downloaded API prompt JSON.");
        }, "pp-sidebar-gen-copy-btn");
        jsonActions.append(copyPromptJsonBtn, dlApiBtn);
        jsonBody.append(jsonActions);
        const jsonPre = make("pre", "pp-gen-json-view", promptJsonText);
        jsonPre.setAttribute("aria-label", "ComfyUI prompt JSON");
        jsonBody.append(jsonPre);
      } else if (activeJsonMode === "chunks" && embeddedChunks.length) {
        const chunkList = make("div", "pp-gen-chunk-list");
        for (const chunk of embeddedChunks) {
          const card = make("div", "pp-gen-chunk-card");
          const cHead = make("div", "pp-gen-chunk-head");
          cHead.append(
            make("span", "pp-gen-chunk-key", chunk.key),
            iconBtn("copy", 11, "Copy", e => copyValue(chunk.value, `embedded chunk ${chunk.key}`, e.currentTarget), "pp-sidebar-gen-copy-btn")
          );
          card.append(cHead, make("pre", "pp-gen-chunk-pre", chunk.value));
          chunkList.append(card);
        }
        jsonBody.append(chunkList);
      }
      registerSection(jsonSection, "JSON", embeddedChunks.length ? String(embeddedChunks.length) : "");
    }

    // Populate sticky Jump Bar for 1-click navigation across all sections
    flyJumpBar.replaceChildren();
    if (jumpEntries.length > 1) {
      flyJumpBar.hidden = false;
      for (const item of jumpEntries) {
        const jBtn = btn("", () => {
          item.el.open = true;
          sectionOpenState.set(item.key, true);
          syncExpandAllBtn();
          for (const p of flyJumpBar.querySelectorAll(".pp-gen-jump-pill")) {
            p.dataset.active = String(p === jBtn);
          }
          const reduceMotion = flyoutEl.classList.contains("wg-reduce-motion")
            || globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
          item.el.scrollIntoView?.({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
        }, "pp-gen-jump-pill");
        jBtn.append(make("span", "", item.label));
        if (item.count) jBtn.append(make("span", "pp-gen-jump-count", item.count));
        flyJumpBar.append(jBtn);
      }
    } else {
      flyJumpBar.hidden = true;
    }

    syncExpandAllBtn();

    // Footer matching LoRA Info popout footer
    flyFoot.replaceChildren();
    flyFoot.append(make("span", "pp-gen-flyout-hint", "Click values to copy · Gallery stays active · Esc closes"));
    if (canRefine && getNode) {
      const footRefineBtn = iconBtn("sparkles", 12, "Refine in node…", () => openRefinement(record), "pp-sidebar-gen-action pp-sidebar-gen-action--primary pp-gen-flyout-cta");
      footRefineBtn.disabled = Boolean(refineReason);
      footRefineBtn.title = refineReason || "Open recorded prompt data in the target node with Commit / Cancel";
      if (refineReason) footRefineBtn.setAttribute("aria-description", refineReason);
      flyFoot.append(footRefineBtn);
    } else if (meta.authoredPositive && (insertPrompt || restore)) {
      const footUseBtn = iconBtn("plus", 12, "Use raw prompt", e => usePromptInTarget(meta.authoredPositive, "positive", record, e.currentTarget), "pp-sidebar-gen-action pp-sidebar-gen-action--primary pp-gen-flyout-cta");
      flyFoot.append(footUseBtn);
    } else if (meta.positivePrompt && (insertPrompt || restore)) {
      const footUseBtn = iconBtn("plus", 12, "Use prompt", e => usePromptInTarget(meta.positivePrompt, "positive", record, e.currentTarget), "pp-sidebar-gen-action pp-sidebar-gen-action--primary pp-gen-flyout-cta");
      flyFoot.append(footUseBtn);
    }

    if (visible && active && isOpen) {
      showFlyout();
      if (sameRecord && prevScroll > 0) flyBody.scrollTop = prevScroll;
    } else {
      hideFlyout();
    }
  }

  async function inspectGeneration(id, { quiet = false } = {}) {
    if (disposed || !id) return;
    const version = ++inspectSequence;
    inspectController?.abort();
    const controller = (inspectController = new AbortController());

    const existing = rows.find(r => r.id === id) || (selectedRecord?.id === id ? selectedRecord : null);
    selectedId = id;
    if (existing && (selectedRecord?.id !== id || flyoutEl.hidden)) {
      if (selectedRecord?.id !== id) {
        selectedRecord = existing;
        selectedExtra = {};
        selectedNodeIds.clear();
      }
      syncCardSelection();
      renderInspector();
    }

    try {
      const fresh = await requestGenerationHistory(`/${encodeURIComponent(id)}`, "GET", undefined, controller.signal);
      if (disposed || controller.signal.aborted || version !== inspectSequence) return;
      const changedRecord = JSON.stringify(selectedRecord) !== JSON.stringify(fresh);
      selectedRecord = fresh;
      const idx = rows.findIndex(r => r.id === id);
      if (idx >= 0) rows[idx] = fresh;
      syncCardSelection();
      if (changedRecord || flyoutEl.hidden) renderInspector();

      const extra = await fetchGenerationEnrichment(
        fresh,
        (route, opts) => api.fetchApi(route, opts),
        controller.signal
      );
      if (disposed || controller.signal.aborted || version !== inspectSequence) return;
      if (extra.historyEntry || extra.embedded || extra.fileInfo) {
        selectedExtra = extra;
        const ew = extra.embedded?.width || extra.fileInfo?.width;
        const eh = extra.embedded?.height || extra.fileInfo?.height;
        if (ew && eh) {
          rememberBounded(imageDimensionsCache, fresh.id, { width: ew, height: eh }, 2048);
        }
        renderInspector();
      }
    } catch (error) {
      if (!disposed && error?.name !== "AbortError" && !quiet) {
        announce(error.message || String(error), true);
      }
    } finally {
      if (inspectController === controller) inspectController = null;
    }
  }

  async function refresh(append = false, { resetScroll = false } = {}) {
    if (disposed) return;
    const version = ++listSequence;
    listController?.abort();
    const controller = (listController = new AbortController());
    if (append) {
      loadMoreBtn.disabled = true;
      loadMoreBtn.textContent = "Loading…";
    }
    try {
      const favOnly = favFilterBtn.getAttribute("aria-pressed") === "true";
      const days = Number(dateSelect.value) || 0;
      const params = new URLSearchParams({
        q: searchInput.value.trim(),
        favorite: String(favOnly),
        missing: "false",
        since: days > 0 ? String(Date.now() - days * 86400000) : "0",
        sort: sortOrder,
      });
      if (append && cursor) params.set("cursor", cursor);
      const page = await requestGenerationHistory(`?${params}`, "GET", undefined, controller.signal);
      if (disposed || controller.signal.aborted || version !== listSequence) return;
      const items = Array.isArray(page?.items) ? page.items : [];
      rows = mergeUniqueGenerationRows(rows, items, append);
      cursor = page?.next_cursor || null;
      loadMoreBtn.hidden = !cursor;

      if (selectedId) {
        const updated = rows.find(r => r.id === selectedId);
        if (updated) selectedRecord = { ...selectedRecord, ...updated };
      }
      renderList({ itemsChanged: true, resetScroll });
      if (selectedRecord) renderInspector();
    } catch (error) {
      if (!disposed && error?.name !== "AbortError" && visible && active) {
        announce(error.message || String(error), true);
      }
    } finally {
      if (listController === controller) listController = null;
      if (!disposed && listController === null) {
        loadMoreBtn.disabled = false;
        loadMoreBtn.textContent = "Load more";
      }
    }
  }

  if (!isTabMode) {
    section.addEventListener("toggle", () => {
      isOpen = section.open;
      persistState();
      if (!isOpen) {
        hideFlyout();
      } else if (visible && active) {
        refreshAppearance({ force: true });
        refresh();
        if (selectedRecord) showFlyout();
      }
    });
  }

  searchInput.addEventListener("input", () => {
    syncSearchClear();
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => refresh(false, { resetScroll: true }), 120);
  });
  dateSelect.addEventListener("change", () => refresh(false, { resetScroll: true }));

  const unsubMetadata = API.onMetadataChange?.(detail => {
    if (disposed) return;
    if (detail.namespace === "settings" && detail.prefs && typeof detail.prefs === "object") {
      prefs = detail.prefs;
      enableToggle.checked = !!prefs.enabled;
      captureToggle.checked = !!prefs.capture_prompts;
      syncCapture();
      renderList();
      return;
    }
    if (["generations", "settings", "all"].includes(detail.namespace)) {
      if (detail.namespace === "generations" && detail.action === "delete" && detail.id === selectedId) {
        selectedId = null;
        selectedRecord = null;
        selectedExtra = {};
        renderInspector();
      }
      if (visible && active && isOpen) refresh();
    }
  });

  // Initial settings & list load
  (async () => {
    try {
      prefs = await requestGenerationHistory("/settings");
      if (disposed) return;
      enableToggle.checked = !!prefs?.enabled;
      captureToggle.checked = !!prefs?.capture_prompts;
      enableToggle.disabled = prefs?.capture_available === false;
      syncCapture();
      if (prefs?.enabled && visible && active) {
        await requestGenerationHistory("/sync", "POST", {});
      }
      if (visible && active) {
        await refresh();
      }
    } catch {
      if (!disposed && visible && active) {
        await refresh();
      }
    }
  })();

  return {
    element: section,
    refresh,
    refreshAppearance,
    inspectGeneration,
    setVisible(nextVisible) {
      if (disposed) return;
      const next = nextVisible !== false;
      if (visible === next) return;
      visible = next;
      section.hidden = !visible;
      // Hiding the section never disables generation tracking (syncCapture stays alive).
      if (!visible) {
        hideFlyout();
      } else if (active && isOpen) {
        refreshAppearance({ force: true });
        refresh();
        if (selectedRecord) showFlyout();
      }
    },
    setActive(nextActive) {
      if (disposed) return;
      const next = Boolean(nextActive);
      if (active === next) return;
      active = next;
      if (!active) {
        hideFlyout();
      } else if (visible && isOpen) {
        const latestState = readEditorPreference(PREF_SIDEBAR_GEN_STATE, {}) || {};
        const latestSort = latestState.sort === "oldest" ? "oldest" : "newest";
        if (latestSort !== sortOrder) {
          sortOrder = latestSort;
          syncSortButton();
        }
        refreshAppearance({ force: true });
        if (prefs?.enabled) {
          requestGenerationHistory("/sync", "POST", {}).then(() => refresh()).catch(() => refresh());
        } else {
          refresh();
        }
        if (selectedRecord) showFlyout();
      }
    },
    refreshTarget() {
      if (disposed || !selectedRecord) return;
      renderInspector();
    },
    cleanup() {
      if (disposed) return;
      disposed = true;
      importCancelled = true;
      hideFlyout();
      releaseFlyoutKeyboard();
      globalThis.removeEventListener?.("resize", onFlyoutResize);
      clearTimeout(searchDebounce);
      listResize.disconnect();
      listController?.abort();
      inspectController?.abort();
      loraEnrichController?.abort();
      refineReview?.close();
      refineReview = null;
      unsubscribeCapture?.();
      unsubMetadata?.();
      releaseMeterNodes();
      virtual.cleanup();
      collection = null;
      if (ownedPresentation) {
        ownedPresentation.cleanup();
      } else if (presentation) {
        presentation.release(listEl);
        presentation.release(flyoutEl);
      }
      flyoutEl.remove();
      section.remove();
    },
  };
}
