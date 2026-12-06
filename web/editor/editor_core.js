import { installLoraSidecar } from "./lora_sidecar.js";
import { installStyleSelector } from "./style_selector.js";
import { installMossLayoutStudio } from "./moss_layout_studio.js";
import { sidebarEditingHandlers } from "./sidebar_targets.js";
import { createRecipeWorkspaceController } from "./recipe_workspace_controller.js";
import { setToolbarLabel, installToolbarLayout } from "./toolbar.js";
import { positiveAntonymsEnabled } from "./positive_antonyms.js";
import { attachImageImport } from "./image_import.js";
import { installHistoryRefinement } from "./history_restore.js";
import { editCompiledPrompt } from "./recipe_text_edit.js";
import { WORKSPACE_KEY } from "./recipe_workspace_model.js";
import { readEditorPreference, getPowerToolPreferences, getWorkspacePreferences, setWorkspacePreference, setPowerToolPreference, replacePowerToolPreferences } from "../prompt_palette_state.js";
import { buildResolvedDiff } from "../prompt_palette_power_tools.js";
import { registerPromptPaletteCommandTarget } from "../prompt_palette_command_bus.js";
import { API } from "../prompt_palette_api.js";
import { createPromptUsageStore, createPromptHistoryStore, closestPromptEntries } from "../prompt_quickness.js";
import { installPromptPaletteKeyboardBoundary } from "../prompt_palette_shared.js";
import {
  hideNativeWidget, installPromptStateGuard, nodeIsActive, bindPromptQueueSync, scheduleNodeTimer, cancelNodeTimer, clearNodeTimers,
  ioEnabled, syncIoSocket, migrateIoState, canonicalizeOutputs, setupIoRail, installSocketRailLayout,
} from "../prompt_palette_compat.js";
import { dialogConfirm, isDialogOpen, cleanupDialogOverlays } from "./dialogs.js";
import { loadTheme, saveTheme, loadPinned, loadExpandedCats, loadCatOrder, loadPickerView } from "./preferences.js";
import { hashStr, categoryOf, escapeHtml, currentUiSurface, categoryColorFromHue, bindPromptSeedInput } from "./text_utils.js";
import { getCaretCoords, closeAcMenu, acState, cleanupAutocomplete } from "./autocomplete.js";
import { openInjectMenuAtPoint, closeInjectMenu, injectState, cleanupInjector } from "./injector.js";
import { openCtxMenu, closeCtxMenu, ctxMenuOpen, cleanupContextMenu, attachEditorContextMenu, contextWildcardAtPoint } from "./context_menu.js";
import { cleanupThumbnailPicker } from "./thumbnails.js";
import { createEditorShell } from "./shell.js";
import { createRefinementController } from "./refinement_controller.js";
import { createPowerToolsController } from "./power_tools_controller.js";
import { createThemeController } from "./theme_controller.js";
import { createUtilityController } from "./utility_controller.js";
import { createWorkspaceController, syncWorkspaceSettingsSurface } from "./workspace_controller.js";
import { createLibraryController } from "./library_controller.js";
import { PromptSyntaxCache, renderPromptSyntax } from "./prompt_parser.js";
import { createPerformanceRuntime } from "./performance_runtime.js";
import { createPerformanceDiagnosticsController } from "./performance_diagnostics_controller.js";
import { notify } from "./notifications.js";
import { createReactiveRuntime } from "../runtime/reactive_runtime.js";
import { WildcardWorkerClient } from "../engine/wildcard_worker_client.js";
import { EditorUndoManager, TEXT_UNDO_LIMIT } from "./undo_manager.js";
import { PromptLibraryModel } from "../library/library_model.js";
import { createLibraryLookup } from "../engine/library_lookup.js";
import { upgradeEditorSurface } from "./editor_surface.js";
import { createSyntaxHighlighter, estimateChunkBoundaryOffsets } from "./syntax_highlighter.js";
import { createTagPainter, onTagColorsChanged } from "./booru_tag_colors.js";
import { historyShortcut } from "./history_keys.js";
import { createStatusBar, wildcardStatusText, applyTokenBadgeStats } from "./status_bar.js";
import { installPromptSlots } from "./prompt_slots.js";
import { attachEditorFindReplace } from "./editor_find_replace.js";
import { installSeedController } from "./seed_controller.js";
import { installPromptPreflightBadge, openPromptHygieneModal } from "./prompt_hygiene.js";
import { attachSmartPaste } from "./smart_paste.js";
import { attachCommandPaletteShortcut, attachEmptyQuickStart, openCommandPalette, closeCommandPalette } from "./command_palette.js";
import { openPromptTools } from "./prompt_tools_panel.js";
import { openLoraSidecar } from "./lora_sidecar.js";
import { installRecipeParamsStrip } from "./recipe_params.js";
import { syncWorkspaceGeneration } from "./workspace_generation.js";
import { togglePromptPaletteSidebarTab, isPromptPaletteSidebarTabOpen } from "./main_sidebar.js";

function buildWildcardWidget(node, hiddenWidget) {
  const promptState = installPromptStateGuard(node, hiddenWidget);
  let recipeWorkspace = null;
  const theme = loadTheme();
  let powerTools = getPowerToolPreferences();
  let workspacePrefs = getWorkspacePreferences();
  const pinned = loadPinned();
  const expandedCats = loadExpandedCats();
  let catOrder = loadCatOrder();
  const usageStore = createPromptUsageStore();
  const historyStore = createPromptHistoryStore({ limit: 40 });
  let recentList = usageStore.libraryRecent(12);
  let knownSet = new Set();
  let lookupWildcard = createLibraryLookup([]);
  let libraryCache = [];
  const libraryModel = new PromptLibraryModel();
  let thumbMap = {};
  let thumbBust = {};
  let pickerViewMode = loadPickerView();
  let tokenRanges = [];
  const previewCache = new Map();
  let lastExecutionMetadata = node.properties?.prompt_palette_last_result || null;
  let starterAutocompleteRows = [];
  let disposed = false;

  let recipeSelectMode = false;
  let recipeSelection = new Set();
  let starterSaveSuggestion = "";

  function loadStash() {
    const value = readEditorPreference("stash", []);
    return Array.isArray(value) ? value : [];
  }
  let stash = loadStash();


  const root = createEditorShell();
  const cleanupToolbarLayout = installToolbarLayout(root, { loadTheme, saveTheme });
  const cleanupKeyboardBoundary = installPromptPaletteKeyboardBoundary(root);
  const performanceRuntime = createPerformanceRuntime({ node, root });
  const profiler = performanceRuntime.profiler;
  const reactiveRuntime = createReactiveRuntime({ node, profiler, visualActive: performanceRuntime.visualActive });
  const workerClient = new WildcardWorkerClient();
  function installLibraryRevision(value) {
    libraryCache = Array.isArray(value) ? value : [];
    const searchMode = "token";
    profiler.measure("library.index", () => libraryModel.rebuild(libraryCache, { buildSearchIndex: searchMode }));
    workerClient.setLibrary(libraryCache);
    return libraryCache;
  }
  const syntaxCache = new PromptSyntaxCache();
  let lastParsedPrompt = syntaxCache.parse("");
  let detachedSettingsPopup = null;
  const el = sel => root.querySelector(`[data-el="${sel}"]`) || detachedSettingsPopup?.querySelector(`[data-el="${sel}"]`);
  const originalTextarea = el("textarea");
  const editorSurface = upgradeEditorSurface(originalTextarea);
  const textarea = editorSurface.element;
  textarea.value = promptState.restore();
  const highlight = el("highlight");
  const syntaxHighlighter = createSyntaxHighlighter(textarea, highlight);
  const statusBar = createStatusBar(root, { node });
  const pickerDrawer = root.querySelector('[data-drawer="picker"]');
  const libraryTabs = Array.from(root.querySelectorAll("[data-library-tab]"));
  const libraryPanels = Array.from(root.querySelectorAll("[data-library-panel]"));
  const libraryDensityButtons = Array.from(root.querySelectorAll("[data-library-density]"));
  const libraryResizeHandle = el("libraryResizeHandle");
  const editDrawer = root.querySelector('[data-drawer="edit"]');
  const settingsPopup = el("settingsPopup");
  detachedSettingsPopup = settingsPopup;
  const stashPopup = el("stashPopup");
  const stashList = el("stashList");
  const historyList = el("historyList");
  const stashTabs = Array.from(stashPopup.querySelectorAll("[data-stash-tab]"));
  const stashPanels = Array.from(stashPopup.querySelectorAll("[data-stash-panel]"));
  const recipeSelectToggle = el("recipeSelectToggle");
  const recipeBar = el("recipeBar");
  const recipeBarCount = el("recipeBarCount");
  const editorReal = el("editorReal");
  const resolvedView = el("resolvedView");
  const previewStatus = el("previewStatus");
  const hintRight = el("hintRight");
  const tokenCountEl = el("tokenCount");
  const seedInput = el("seedInput");
  const seedModeSelect = el("seedModeSelect");
  const processingModeSelect = el("processingModeSelect");
  const previewModeSelect = el("previewModeSelect");
  const btnVariations = el("btnVariations");
  const btnResolve = el("btnResolve");
  const libraryManagerBtn = el("libraryManagerBtn");
  const doctorChip = el("doctorChip");
  const doctorLabel = el("doctorLabel");
  const doctorPopup = el("doctorPopup");
  const doctorSummary = el("doctorSummary");
  const doctorList = el("doctorList");
  const variationPopup = el("variationPopup");
  const variationCount = el("variationCount");
  const variationStatus = el("variationStatus");
  const variationList = el("variationList");
  const libraryManagerPopup = el("libraryManagerPopup");
  const libraryHealthSummary = el("libraryHealthSummary");
  const libraryHealthList = el("libraryHealthList");
  const libraryManagerSearch = el("libraryManagerSearch");
  const libraryManagerEntries = el("libraryManagerEntries");
  const libraryManagerSelectedCount = el("libraryManagerSelectedCount");
  const recipeBuilderPopup = el("recipeBuilderPopup");
  const recipeBuilderName = el("recipeBuilderName");
  const recipeBuilderOperator = el("recipeBuilderOperator");
  const recipeBuilderSeparator = el("recipeBuilderSeparator");
  const recipeBuilderPrefix = el("recipeBuilderPrefix");
  const recipeBuilderSuffix = el("recipeBuilderSuffix");
  const recipeBuilderList = el("recipeBuilderList");
  const recipeBuilderPreview = el("recipeBuilderPreview");
  const recipeBuilderStatus = el("recipeBuilderStatus");
  const performanceDiagnosticsToggle = el("togglePerformanceDiagnostics");
  const performanceDiagnosticsPanel = el("performanceDiagnosticsPanel");
  const performanceDiagnosticsReadout = el("performanceDiagnosticsReadout");
  let lastTokenStats = null;
  let lastTokenStatsSource = "";
  let resolvedRequestId = 0;
  let powerToolsController = null;
  let themeController = null;
  let utilityController = null;
  let workspaceController = null;
  let libraryController = null;
  const powerPopupEntries = [doctorPopup, variationPopup, libraryManagerPopup, recipeBuilderPopup];

  function closeAllPowerPopups(...args) { return powerToolsController?.closeAllPowerPopups(...args); }
  function updateDoctorStatus(...args) { return powerToolsController?.updateDoctorStatus(...args); }
  function openDoctor(...args) { return powerToolsController?.openDoctor(...args); }
  function openVariations(...args) { return powerToolsController?.openVariations(...args); }
  function openLibraryManager(...args) { return powerToolsController?.openLibraryManager(...args); }
  function applyPowerToolSettings(...args) { return powerToolsController?.applyPowerToolSettings(...args); }
  function syncPowerToolSettingsUI(...args) { return powerToolsController?.syncPowerToolSettingsUI(...args); }
  async function promptSaveRecipe(...args) { return await powerToolsController?.promptSaveRecipe(...args); }
  function renderCatPins(...args) { return themeController?.renderCatPins(...args); }
  function updateThemeJson(...args) { return themeController?.updateThemeJson(...args); }
  function closeSettings(...args) { return utilityController?.closeSettings(...args); }
  function openStash(...args) { return utilityController?.openStash(...args); }
  function closeStash(...args) { return utilityController?.closeStash(...args); }
  function renderHistoryList(...args) { return utilityController?.renderHistoryList(...args); }
  function openLibraryWorkspace(...args) { return workspaceController?.openLibraryWorkspace(...args); }
  function refreshLibrary(...args) { return libraryController?.refreshLibrary(...args); }
  function renderPickerList(...args) { return libraryController?.renderPickerList(...args); }
  function hideTip(...args) { return libraryController?.hideTip(...args); }
  function openEditForItem(...args) { return libraryController?.openEditForItem(...args); }
  function closeEditDrawer(...args) { return libraryController?.closeEditDrawer(...args); }
  function openPickerDrawer(...args) { return libraryController?.openPickerDrawer(...args); }
  function closePickerDrawer(...args) { return libraryController?.closePickerDrawer(...args); }
  function activateLibraryTab(...args) { return libraryController?.activateLibraryTab(...args); }
  function prepareStarterPacks(...args) { return libraryController?.prepareStarterPacks(...args); }

  workspaceController = createWorkspaceController({
    node, pickerDrawer, editDrawer, settingsPopup, stashPopup, doctorPopup, variationPopup, libraryManagerPopup, recipeBuilderPopup,
    libraryDensityButtons, libraryResizeHandle,
  });

  const seedWidget = node.widgets.find(w => w.name === "seed");
  const controlWidget =
    (seedWidget && seedWidget.linkedWidgets && seedWidget.linkedWidgets[0]) ||
    node.widgets.find(w => w !== seedWidget && /control.*generate/i.test(w.name || ""));
  const modeWidget = node.widgets.find(w => w.name === "processing_mode");
  [seedWidget, controlWidget, modeWidget, node.widgets?.find(w => w.__ppRecipeNegative)].forEach((widget) => { if (widget) widget.__ppOwnerNode = node; hideNativeWidget(widget); });

  function reassertHiddenWidgets() {
    node._ppSyncPositiveAntonyms?.();
    hideNativeWidget((Object.assign(hiddenWidget, { __ppOwnerNode: node })));
    [seedWidget, controlWidget, modeWidget, node.widgets?.find(w => w.__ppRecipeNegative)].forEach((widget) => { if (widget) widget.__ppOwnerNode = node; hideNativeWidget(widget); });
  }
  if (modeWidget) {
    processingModeSelect.addEventListener("change", () => {
      modeWidget.value = processingModeSelect.value;
      if (typeof modeWidget.callback === "function") modeWidget.callback(modeWidget.value, node.graph?.canvas, node);
      node.graph?.setDirtyCanvas(true, true);
      if (resolvedView.classList.contains("on")) reactiveRuntime.invalidate("preview", { reason: "processing-mode" });
    });
  } else {
    processingModeSelect.disabled = true;
  }

  const SEED_MODE_LABELS = {
    fixed: "Fixed \u2014 lock this prompt's seed",
    increment: "Increment \u2014 +1 each run",
    decrement: "Decrement \u2014 \u22121 each run",
    randomize: "Randomize \u2014 new seed each run",
  };
  let seedController = null;
  function syncSeedControlsFromWidgets(options) {
    if (seedWidget) {
      seedInput.value = seedWidget.value;
      seedInput.removeAttribute("aria-invalid");
    }
    if (controlWidget) {
      const values = (controlWidget.options && controlWidget.options.values) || ["fixed", "increment", "decrement", "randomize"];
      if (seedModeSelect.dataset.built !== "1") {
        seedModeSelect.innerHTML = values.map(v => `<option value="${escapeHtml(v)}">${escapeHtml(SEED_MODE_LABELS[v] || v)}</option>`).join("");
        seedModeSelect.dataset.built = "1";
      }
      seedModeSelect.value = controlWidget.value;
    } else {
      seedModeSelect.style.display = "none";
    }
    if (modeWidget) processingModeSelect.value = modeWidget.value;
    seedController?.sync(options);
  }
  const cleanupSeedInput = bindPromptSeedInput(seedInput, seedWidget, value => {
    seedWidget.value = value;
    if (typeof seedWidget.callback === "function") seedWidget.callback(seedWidget.value, node.graph?.canvas, node);
    node.graph?.setDirtyCanvas(true, true);
    reactiveRuntime.invalidate("seed", { value: seedWidget.value });
    seedController?.sync();
  });
  if (!seedWidget) {
    el("seedbar")?.querySelectorAll("input,button,select").forEach(x => x.disabled = true);
  }
  if (controlWidget && seedModeSelect) {
    seedModeSelect.addEventListener("change", () => {
      controlWidget.value = seedModeSelect.value;
      if (typeof controlWidget.callback === "function") controlWidget.callback(controlWidget.value, node.graph?.canvas, node);
      node.graph?.setDirtyCanvas(true, true);
      seedController?.sync();
    });
  }
  try {
    seedController = installSeedController({
      root,
      seedWidget,
      controlWidget,
      modeWidget,
      node,
      reactiveRuntime,
      theme,
      saveTheme,
    });
  } catch (seedErr) {
    console.warn("Prompt Palette: installSeedController error:", seedErr);
  }
  syncSeedControlsFromWidgets();

  const IO_INPUT_DEFS = [
    { key: "clip", type: "CLIP", label: "CLIP", desc: "Connect to turn this node into a live encoder \u2014 the resolved prompt and negative prompt get encoded into CONDITIONING via this CLIP instead of only being returned as text." },
    { key: "model", type: "MODEL", label: "Model", desc: "Auto/Bypass applies resolved <lora:name:model[:clip]> tags to connected MODEL and/or CLIP. Text-only Auto preserves tags. External leaves tags for another loader; Strip removes tags without loading." },
    { key: "prompt_prefix", type: "STRING", label: "Prompt prefix", desc: "Prepend externally-supplied text (resolved for wildcards too) before this node's own prompt \u2014 e.g. a shared style-preset text node." },
    { key: "prompt_suffix", type: "STRING", label: "Prompt suffix", desc: "Append externally-supplied text (resolved for wildcards too) after this node's own prompt." },
    { key: "enhancer_override", type: "STRING", label: "LLM / enhancer override", desc: "If connected and non-empty, this completely replaces the resolved prompt output \u2014 wire in an LLM prompt-enhancer node here." },
    { key: "external_seed", type: "INT", label: "External seed", desc: "Drive wildcard resolution from another node's seed instead of this node's own Seed control above." },
    { key: "negative_text", type: "STRING", label: "Negative prompt (text)", desc: "A second wildcard-aware text block, resolved independently and returned as its own negative_prompt output." },
    { key: "negative_prefix", type: "STRING", label: "Negative prefix", desc: "Prepend externally-supplied text (resolved for wildcards too) before the negative prompt \u2014 mirrors Prompt prefix but for the negative side." },
    { key: "negative_suffix", type: "STRING", label: "Negative suffix", desc: "Append externally-supplied text (resolved for wildcards too) after the negative prompt \u2014 mirrors Prompt suffix but for the negative side." },
    { key: "vars_in", type: "STRING", label: "Variables in", default: false, desc: "Receive resolved ${variable} values from an upstream Prompt Palette node's Variables output (or key=value lines)." },
  ];
  const IO_OUTPUT_DEFS = [
    { key: "model", slotIndex: 0, type: "MODEL", label: "Model (passthrough)", desc: "The connected Model, passed through — patched with any LoRAs pulled from <lora:...> tags this run in Auto/Bypass mode, otherwise unchanged. None if no Model is connected." },
    { key: "clip", slotIndex: 1, type: "CLIP", label: "CLIP (passthrough)", desc: "The connected CLIP, passed through — patched alongside Model above if LoRAs were applied, otherwise unchanged. None if no CLIP is connected." },
    { key: "conditioning", slotIndex: 2, type: "CONDITIONING", label: "Conditioning", desc: "The resolved prompt encoded via the connected CLIP. None unless a CLIP input is connected." },
    { key: "negative_conditioning", slotIndex: 3, type: "CONDITIONING", label: "Negative conditioning", desc: "The resolved negative prompt encoded via the connected CLIP. None unless a CLIP input is connected." },

    { key: "prompt", slotIndex: 4, type: "STRING", label: "Prompt", default: true, desc: "The final resolved prompt text (or the enhancer override, if that was used)." },
    { key: "negative_prompt", slotIndex: 5, type: "STRING", label: "Negative prompt", desc: "Resolved text from the Negative prompt input above." },
    { key: "seed_out", slotIndex: 6, type: "INT", label: "Seed used", desc: "The seed actually used to resolve this run — feed straight into a sampler's seed input." },
    { key: "wildcards_used", slotIndex: 7, type: "STRING", label: "Wildcards used (JSON)", desc: "A JSON list of every wildcard file name that got picked this run, for logging/debugging." },
    { key: "raw_text", slotIndex: 8, type: "STRING", label: "Raw text (unresolved)", desc: "Exactly what is typed into this node before wildcard resolution." },
    { key: "wildcards_used_count", slotIndex: 9, type: "INT", label: "Wildcards used (count)", desc: "How many distinct wildcard files were picked this run." },
    { key: "used_enhancer", slotIndex: 10, type: "BOOLEAN", label: "Used enhancer override", desc: "True if the enhancer override replaced the wildcard-resolved prompt." },
    { key: "clip_token_count", slotIndex: 11, type: "INT", label: "CLIP token count", default: true, desc: "Real CLIP-L token count of the prompt output. -1 if the tokenizer is unavailable or the connected text encoder is not CLIP-based." },
    { key: "prompt_metadata_json", slotIndex: 12, type: "STRING", label: "Prompt metadata (JSON)", default: false, desc: "Final and source prompts plus seed, wildcard, LoRA, and execution metadata for asset tools." },
    { key: "variables", slotIndex: 13, type: "STRING", label: "Variables (JSON)", default: false, desc: "Resolved ${variable} assignments from this run as JSON — connect to another Prompt Palette node's Variables in socket." },
  ];

  node.properties = node.properties || {};
  node.properties.wg_io = node.properties.wg_io || { inputs: {}, outputs: {} };

  const ioRail = setupIoRail(node, root, IO_INPUT_DEFS, IO_OUTPUT_DEFS);

  node._wgBaseInputDefs = IO_INPUT_DEFS;
  node._wgBaseOutputDefs = IO_OUTPUT_DEFS;

  scheduleNodeTimer(node, () => {
    const inputDefs = node._wgInputDefs || IO_INPUT_DEFS;
    const outputDefs = node._wgOutputDefs || IO_OUTPUT_DEFS;
    canonicalizeOutputs(node, outputDefs);
    migrateIoState(node, "input", inputDefs);
    migrateIoState(node, "output", outputDefs);
    inputDefs.forEach(def => syncIoSocket(node, "input", def, ioEnabled(node, "input", def)));
    outputDefs.forEach(def => syncIoSocket(node, "output", def, ioEnabled(node, "output", def)));
    ioRail.render();
  }, 0);

  node._wgRefreshIoToggles = function () {
    const inputDefs = node._wgInputDefs || IO_INPUT_DEFS;
    const outputDefs = node._wgOutputDefs || IO_OUTPUT_DEFS;
    canonicalizeOutputs(node, outputDefs);
    migrateIoState(node, "input", inputDefs);
    migrateIoState(node, "output", outputDefs);
    inputDefs.forEach(def => syncIoSocket(node, "input", def, ioEnabled(node, "input", def)));
    outputDefs.forEach(def => syncIoSocket(node, "output", def, ioEnabled(node, "output", def)));
    ioRail.render();
  };

  const hoverTip = document.createElement("div");
  hoverTip.className = "wg-tip";
  hoverTip.dataset.promptPaletteHover = "true";
  hoverTip.dataset.promptPaletteOwner = String(node.id ?? "node");
  document.body.appendChild(hoverTip);

  function buildCategoryColorMap(categoriesInUse) {
    const hues = {};
    categoriesInUse.forEach(cat => { hues[cat] = theme.categoryPins[cat] ? null : (hashStr(cat) % 360 + theme.hueRotate) % 360; });
    const entries = Object.entries(hues).filter(([, v]) => v !== null);
    entries.sort((a, b) => a[1] - b[1]);
    for (let i = 1; i < entries.length; i++) {
      if (entries[i][1] - entries[i - 1][1] < 20) entries[i][1] = entries[i - 1][1] + 20;
    }
    entries.forEach(([cat, hue]) => { hues[cat] = hue % 360; });
    return hues;
  }
  function colorForToken(name, categoryHueMap) {
    const cat = categoryOf(name);
    if (theme.categoryPins[cat]) return theme.categoryPins[cat];
    // Library entries use the same category color in the autocomplete/library UI and in the
    // prompt itself. Keep the token color tied to the entry category rather than a per-leaf
    // shade so selecting a Recent/Library row preserves the exact visual identity of the source.
    const hue = (hashStr(cat) % 360 + theme.hueRotate) % 360;
    return categoryColorFromHue(hue, theme.saturation, currentUiSurface());
  }
  function rebuildKnownLeafSet() {
    lookupWildcard = createLibraryLookup([...knownSet]);
    syntaxCache.clear();
    profiler.gauge("libraryEntries", knownSet.size);
  }
  function isKnown(name) {
    const value = String(name || "");
    return lookupWildcard(value).length > 0;
  }
  let lastPreviewBranchSelections = [];
  let lastPreviewBranchSource = "";
  let findReplaceController = null;
  let promptSlotsController = null;

  function activeBranchSelections(sourceText = textarea.value) {
    const meta = lastExecutionMetadata;
    if (meta && typeof meta === "object") {
      const metaSource = typeof meta.source_text === "string" ? meta.source_text : meta.source_prompt;
      if (metaSource === sourceText) {
        const execBranches = meta.extra?.branch_selections || meta.branch_selections;
        if (Array.isArray(execBranches) && execBranches.length) return execBranches;
      }
    }
    if (lastPreviewBranchSource === sourceText && Array.isArray(lastPreviewBranchSelections) && lastPreviewBranchSelections.length) {
      return lastPreviewBranchSelections;
    }
    return null;
  }

  function highlightText(text, parsedOverride = null) {
    const parsed = parsedOverride?.source === text ? parsedOverride : profiler.measure("editor.parse", () => syntaxCache.parse(text));
    lastParsedPrompt = parsed;
    const findDecs = findReplaceController?.getDecorations?.() || [];
    const chunkDecs = theme.chunkBoundaryIndicator === true
      ? estimateChunkBoundaryOffsets(text, { exactTotalTokens: lastTokenStatsSource === text ? lastTokenStats?.tokens : null })
      : [];
    const combinedExtra = findDecs.length || chunkDecs.length ? [...findDecs, ...chunkDecs] : null;
    const result = profiler.measure("editor.highlight", () => renderPromptSyntax(parsed, {
      isKnown,
      categoryOf,
      buildCategoryColorMap,
      colorForToken,
      tagPainter: createTagPainter(theme),
      branchSelections: activeBranchSelections(text),
      extraDecorations: combinedExtra,
    }));
    tokenRanges = result.ranges;
    profiler.gauge("parserCacheLines", syntaxCache.stats().cachedLines);
    return result;
  }

  function syncHiddenWidget(sourceText = textarea.value, { deferNotify = false, dispatchSync = true } = {}) {
    const changed = promptState.current() !== sourceText;
    if (changed || !promptState.isEstablished()) {
      promptState.commit(sourceText, deferNotify ? { deferNotify: true } : undefined);
    }
    if (changed && dispatchSync) {
      textarea.dispatchEvent(new CustomEvent("pp-workspace-sync"));
    }
  }

  const undoManager = new EditorUndoManager({
    initialValue: historyValue(),
    limit: TEXT_UNDO_LIMIT,
    coalesceMs: 0,
    schedule: (fn, ms) => scheduleNodeTimer(node, fn, ms),
    cancel: (handle) => cancelNodeTimer(node, handle),
    onState: () => updateUndoRedoButtons(),
  });

  function refreshFromHidden() {
    syncPowerToolSettingsUI();
    recipeWorkspace?.refresh();
    const restored = recipeWorkspace?.snapshot() ? textarea.value : promptState.restore();
    if (restored !== textarea.value) {
      textarea.value = restored;
      recipeWorkspace?.refresh();
      undoManager.reset(historyValue());
      render();
    }
    if (recipeWorkspace?.snapshot()) { syncHiddenWidget(); render(); }
    syncSeedControlsFromWidgets();
  }

  function flushUndoBurst() { return undoManager.flush(); }

  function historyValue(sourceText = textarea.value) {
    const workspace = node.properties?.[WORKSPACE_KEY];
    // Navigation cannot create a text edit or clear Redo after restoring one.
    return JSON.stringify({ text: sourceText, negative: node.widgets?.find(w => w.name === "negative_text")?.value || "", workspace: workspace ? { ...workspace, view: "workspace" } : null });
  }
  function restoreHistory(value) {
    const active = document.activeElement;
    const fieldId = root.contains(active) ? active.closest?.("[data-field-id]")?.dataset.fieldId : null;
    const editingMain = active === textarea;
    const workspaceView = recipeWorkspace?.snapshot()?.view;
    const saved = JSON.parse(value);
    // View switches are navigation, not text edits. Keep the surface the user
    // is typing in visible when an older text checkpoint restores its workspace.
    if (saved.workspace && editingMain) saved.workspace.view = "editor";
    else if (saved.workspace && fieldId) saved.workspace.view = "workspace";
    else if (saved.workspace && workspaceView) saved.workspace.view = workspaceView;
    textarea.value = saved.text;
    node._ppNegativePromptState?.commit(saved.negative || "");
    recipeWorkspace?.restore(saved.workspace, { commit: false });
    textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
    if (saved.workspace?.view === "workspace" && fieldId) recipeWorkspace?.focusField(fieldId);
    else if (!saved.workspace || editingMain || saved.workspace.view === "editor") textarea.focus({ preventScroll: true });
    render({ recordHistory: false });
    undoManager.rebase(historyValue());
  }

  function noteValueChange(sourceText = textarea.value) {
    const changed = undoManager.note(historyValue(sourceText));
    if (!changed) return;
    lastTokenStats = null;
    lastTokenStatsSource = "";
  }

  const cleanupImageImport = attachImageImport({ node, root, getState: historyValue, apply: ({ positive, negative, hasNegative }) => {
    const saved = recipeWorkspace?.snapshot();
    if (saved) {
      saved.recipe = editCompiledPrompt(saved.recipe, positive);
      if (hasNegative) saved.recipe = editCompiledPrompt(saved.recipe, negative, { channel: "negative" });
    }
    undoManager.note(historyValue()); undoManager.flush();
    if (saved) recipeWorkspace.restore(saved);
    else { textarea.value = positive; if (hasNegative) node._ppNegativePromptState.commit(negative); render(); }
    textarea.setSelectionRange(positive.length, positive.length);
    noteValueChange(); undoManager.flush();
  } });

  function updateUndoRedoButtons() {
    if (undoBtn) undoBtn.disabled = !undoManager.canUndo();
    if (redoBtn) redoBtn.disabled = !undoManager.canRedo();
  }

  function performUndo() {
    const prev = undoManager.undo(historyValue());
    if (prev === null) return;
    restoreHistory(prev);
    scheduleHistorySnapshot("Undo");
  }

  function performRedo() {
    const next = undoManager.redo(historyValue());
    if (next === null) return;
    restoreHistory(next);
    scheduleHistorySnapshot("Redo");
  }

  let historySnapshotTimer = null;
  let lastHistorySource = "";
  const HISTORY_IDLE_MS = 900;

  function addHistorySnapshot({ source = textarea.value, resolved = "", seed = null, reason = "Edited prompt", pinned = false, force = false } = {}) {
    cancelNodeTimer(node, historySnapshotTimer);
    historySnapshotTimer = null;
    const sourceText = String(source ?? "");
    const resolvedText = String(resolved ?? "");
    if (!sourceText.trim() && !resolvedText.trim()) return null;
    if (!force && sourceText === lastHistorySource && !resolvedText) return null;
    const entry = historyStore.add({ source: sourceText, resolved: resolvedText, seed, reason, pinned });
    if (entry) lastHistorySource = sourceText;
    if (stashPopup.classList.contains("open") && stashPopup.querySelector('[data-stash-panel="history"]')?.classList.contains("active")) {
      renderHistoryList();
    }
    return entry;
  }

  function scheduleHistorySnapshot(reason = "Edited prompt") {
    if (node._ppHistoryRefinement?.isRefining()) return;
    if (theme.promptHistoryEnabled === false) return;
    cancelNodeTimer(node, historySnapshotTimer);
    historySnapshotTimer = scheduleNodeTimer(node, () => {
      historySnapshotTimer = null;
      if (node._ppHistoryRefinement?.isRefining()) return;
      addHistorySnapshot({ reason });
    }, HISTORY_IDLE_MS);
  }

  function syncHighlightDom(lineHtml, sourceText) {
    const lines = Array.isArray(lineHtml) && lineHtml.length ? lineHtml : [""];
    let spans = highlight._ppLineSpans;
    if (!Array.isArray(spans) || spans.length !== lines.length || spans.some((span) => !span?.isConnected)) {
      const fragment = document.createDocumentFragment();
      spans = lines.map((html, index) => {
        const span = document.createElement("span");
        span.className = "wg-highlight-line";
        span.innerHTML = html;
        fragment.appendChild(span);
        if (index < lines.length - 1) fragment.appendChild(document.createTextNode("\n"));
        return span;
      });
      if (sourceText.endsWith("\n")) fragment.appendChild(document.createTextNode("\n"));
      highlight.replaceChildren(fragment);
      highlight._ppLineSpans = spans;
      highlight._ppTrailingNewline = sourceText.endsWith("\n");
      return;
    }
    for (let index = 0; index < lines.length; index++) {
      if (spans[index].innerHTML !== lines[index]) spans[index].innerHTML = lines[index];
    }
    const wantsTrailing = sourceText.endsWith("\n");
    if (highlight._ppTrailingNewline !== wantsTrailing) {
      if (wantsTrailing) highlight.appendChild(document.createTextNode("\n"));
      else if (highlight.lastChild?.nodeType === 3 && highlight.lastChild.textContent === "\n") highlight.lastChild.remove();
      highlight._ppTrailingNewline = wantsTrailing;
    }
  }

  function renderVisualsFromParsed(parsedOverride = null, sourceText = textarea.value) {
    let names = [], categoriesInUse = [];
    try {
      const result = highlightText(sourceText, parsedOverride);
      names = result.names;
      categoriesInUse = result.categoriesInUse;
      profiler.measure("editor.dom", () => {
        if (!syntaxHighlighter.render(result.decorations, sourceText)) syncHighlightDom(result.lineHtml, sourceText);
      });
    } catch (e) {
      console.error("Prompt Palette: highlighting failed", e);
      syntaxHighlighter.reset();
      highlight._ppLineSpans = null;
      highlight.style.display = "";
      highlight.replaceChildren(document.createTextNode(sourceText + (sourceText.endsWith("\n") ? "\n" : "")));
    }

    profiler.measure("editor.legend", () => {
      const legendItems = categoriesInUse.map((cat) => [cat, theme.categoryPins[cat] || categoryColorFromHue((hashStr(cat) % 360 + theme.hueRotate) % 360, theme.saturation, currentUiSurface())]);
      // Tags remain color-highlighted in the prompt, but their category key is not
      // repeated as a footer legend; wildcard categories are the useful legend here.
      statusBar.renderLegend(legendItems);
    });

    const knownCount = names.reduce((count, name) => count + (isKnown(name) ? 1 : 0), 0);
    const missingCount = names.length - knownCount;
    const hintText = wildcardStatusText(knownCount, missingCount);
    if (hintRight.textContent !== hintText) hintRight.textContent = hintText;
    const hintClickable = missingCount > 0;
    hintRight.disabled = !hintClickable;
    if (hintRight.classList.contains("wg-hint-clickable") !== hintClickable) hintRight.classList.toggle("wg-hint-clickable", hintClickable);
    const hintTitle = hintClickable ? "Click to repair the next missing wildcard" : "";
    if (hintRight.title !== hintTitle) hintRight.title = hintTitle;
    const len = sourceText.length;
    const charText = `${len.toLocaleString()} char${len === 1 ? "" : "s"}`;
    const charCount = el("charCount");
    if (charCount.textContent !== charText) charCount.textContent = charText;
    statusBar.refresh();
    updateUndoRedoButtons();
    profiler.count("editorRenders");
    if (profiler.enabled) profiler.gauge("domNodes", root.querySelectorAll("*").length);
  }


  let workerParseVersion = 0;
  function renderVisuals() {
    const source = textarea.value;
    if (!workerClient.shouldUseForPrompt(source)) {
      workerParseVersion += 1;
      return renderVisualsFromParsed(null, source);
    }
    const requestVersion = ++workerParseVersion;
    const charCount = el("charCount");
    const charText = `${source.length.toLocaleString()} char${source.length === 1 ? "" : "s"}`;
    if (charCount?.textContent !== charText) charCount.textContent = charText;
    updateUndoRedoButtons();
    workerClient.parse(source).then((parsed) => {
      if (requestVersion !== workerParseVersion || textarea.value !== source || !performanceRuntime.visualActive()) return;
      profiler.count("workerParses");
      renderVisualsFromParsed(parsed, source);
    }).catch(() => {
      if (requestVersion !== workerParseVersion || textarea.value !== source || !performanceRuntime.visualActive()) return;
      renderVisualsFromParsed(null, source);
    });
  }

  function scheduleDoctorCheck() {
    if (!powerTools.promptDoctor) return performanceRuntime.cancelTimer("doctor");
    performanceRuntime.debounce("doctor", 320, () => updateDoctorStatus(), { visual: true });
  }

  function scheduleResolvedPreview({ force = false } = {}) {
    if (!resolvedView.classList.contains("on")) {
      performanceRuntime.cancelTimer("preview");
      performanceRuntime.abortRequest("preview");
      return;
    }
    const mode = workspacePrefs.previewMode || "afterPause";
    if (!force && mode === "manual") {
      performanceRuntime.cancelTimer("preview");
      performanceRuntime.abortRequest("preview");
      return;
    }
    performanceRuntime.abortRequest("preview");
    const delay = force ? 0 : mode === "live" ? 70 : 260;
    performanceRuntime.debounce("preview", delay, () => refreshResolvedView(), { visual: true });
  }

  reactiveRuntime.subscribe("prompt", () => renderVisuals(), { key: "prompt-overlay", schedule: "frame", visual: true });
  reactiveRuntime.subscribe("theme", () => renderVisualsFromParsed(lastParsedPrompt, textarea.value), { key: "theme-projection", schedule: "frame", visual: true });
  reactiveRuntime.subscribe("library", () => {
    libraryController?.renderPickerList?.(libraryController.searchInput?.value || "");
    renderCatPins();
    renderVisualsFromParsed(lastParsedPrompt, textarea.value);
  }, { key: "library-projection", schedule: "frame", visual: true });
  reactiveRuntime.subscribe("doctor", () => scheduleDoctorCheck(), { key: "doctor-schedule", schedule: "microtask", visual: true });
  reactiveRuntime.subscribe(["preview", "seed"], () => scheduleResolvedPreview(), { key: "preview-schedule", schedule: "microtask", visual: true });
  reactiveRuntime.subscribe(["socket", "layout"], () => node._ppRendererAdapter?.requestLayout?.(), { key: "renderer-layout", schedule: "frame", visual: true });
  node._ppInvalidateRuntime = (channel, payload = null) => reactiveRuntime.invalidate(channel, payload);

  let refinementController = null;
  let preflightBadge = null;
  let smartPasteController = null;
  let emptyQuickStart = null;
  let recipeParams = null;
  function render({ asyncVisual = true, refreshPreview = true, refreshDoctor = true, recordHistory = true, deferNotify = false, dispatchSync = true } = {}) {
    recipeWorkspace?.reconcile();
    recipeWorkspace?.contextChanged();
    recipeParams?.refreshDetected?.();
    const sourceText = textarea.value;
    refinementController?.sourceChanged();
    findReplaceController?.refreshSource?.();
    emptyQuickStart?.sync?.();
    if (recordHistory) noteValueChange(sourceText);
    syncHiddenWidget(sourceText, { deferNotify, dispatchSync });
    reactiveRuntime.invalidate("prompt", { source: sourceText, asyncVisual });
    if (refreshDoctor) {
      preflightBadge?.schedule?.();
      reactiveRuntime.invalidate("doctor", { source: sourceText });
    }
    if (refreshPreview && resolvedView.classList.contains("on")) reactiveRuntime.invalidate("preview", { source: sourceText });
  }

  function renderThemeOnly() { reactiveRuntime.invalidate("theme", { reason: "theme" }); recipeWorkspace?.refresh(); }
  function renderLibraryOnly() {
    reactiveRuntime.invalidate("library", { reason: "library" });
    reactiveRuntime.invalidate("doctor", { reason: "library" });
    if (resolvedView.classList.contains("on")) reactiveRuntime.invalidate("preview", { reason: "library" });
    recipeWorkspace?.refresh();
  }

  performanceRuntime.setOnWake(() => {
    reactiveRuntime.batch(() => {
      reactiveRuntime.invalidate("prompt", { reason: "wake" });
      reactiveRuntime.invalidate("layout", { reason: "wake" });
      if (pickerDrawer.classList.contains("open")) reactiveRuntime.invalidate("library", { reason: "wake" });
      if (powerTools.promptDoctor) reactiveRuntime.invalidate("doctor", { reason: "wake" });
      if (resolvedView.classList.contains("on")) reactiveRuntime.invalidate("preview", { reason: "wake" });
    });
  });

  function updateTokenBadge(stats) {
    lastTokenStats = stats || null;
    lastTokenStatsSource = stats ? textarea.value : "";
    applyTokenBadgeStats(tokenCountEl, stats);
  }

  function matchingExecutionMetadata() {
    const metadata = lastExecutionMetadata;
    if (!metadata || metadata.batch || typeof metadata !== "object") return null;
    if (typeof metadata.source_text !== "string" || metadata.source_text !== textarea.value) return null;
    const mode = modeWidget ? modeWidget.value : "entire text as one";
    if (metadata.processing_mode && metadata.processing_mode !== mode) return null;
    if (!!metadata.positive_antonyms !== positiveAntonymsEnabled(node)) return null;
    if ((metadata.workspace_runtime || "") !== (node.widgets?.find(w => w.name === "workspace_runtime")?.serializeValue?.() || "")) return null;
    return typeof metadata.positive_prompt === "string" ? metadata : null;
  }

  function showSavedTokenCount(metadata) {
    const count = Number(metadata?.clip_token_count);
    if (!Number.isFinite(count) || count < 0) { updateTokenBadge(null); return; }
    lastTokenStats = { tokens: count, chunks: Math.max(1, Math.ceil(count / 77)), per_chunk: [], limit_per_chunk: 77 };
    lastTokenStatsSource = textarea.value;
    tokenCountEl.classList.remove("wg-token-warn", "wg-token-danger");
    tokenCountEl.textContent = `${count} token${count === 1 ? "" : "s"} · saved result`;
    tokenCountEl.title = "Token count recorded when this resolved prompt was executed.";
  }

  function renderResolvedText(resolved) {
    const output = String(resolved ?? "");
    if (!powerTools.resolvedDiff) {
      resolvedView.textContent = output;
      resolvedView.removeAttribute("data-diff");
      return;
    }
    const segments = buildResolvedDiff(textarea.value, output, lastParsedPrompt);
    resolvedView.innerHTML = segments.map((segment) => segment.type === "changed"
      ? `<span class="wg-resolved-changed">${escapeHtml(segment.text)}</span>`
      : escapeHtml(segment.text)).join("");
    resolvedView.dataset.diff = "on";
  }

  function setPreviewStatus(message = "", kind = "") {
    if (!previewStatus) return;
    previewStatus.textContent = message;
    previewStatus.hidden = !message;
    previewStatus.dataset.kind = kind;
    resolvedView.toggleAttribute("aria-busy", !!message && kind !== "error");
  }

  async function refreshResolvedView() {
    const requestId = ++resolvedRequestId;
    const source = textarea.value;
    const seed = seedWidget ? seedWidget.value : 0;
    const mode = modeWidget ? modeWidget.value : "entire text as one";
    const positiveAntonyms = positiveAntonymsEnabled(node);
    const workspaceWidget = node.widgets?.find(w => w.name === "workspace_runtime");
    const workspaceRuntime = workspaceWidget?.serializeValue?.() || "";
    const requestController = performanceRuntime.beginRequest("preview");
    const stillCurrent = () => requestId === resolvedRequestId
      && nodeIsActive(node)
      && !requestController.signal.aborted
      && textarea.value === source
      && (seedWidget ? seedWidget.value : 0) === seed
      && (modeWidget ? modeWidget.value : "entire text as one") === mode
      && positiveAntonymsEnabled(node) === positiveAntonyms
      && (workspaceWidget?.serializeValue?.() || "") === workspaceRuntime;

    const saved = matchingExecutionMetadata();
    if (saved) {
      performanceRuntime.endRequest("preview", requestController);
      if (!stillCurrent()) return;
      renderResolvedText(saved.positive_prompt);
      setPreviewStatus();
      showSavedTokenCount(saved);
      if (powerTools.promptDoctor) scheduleDoctorCheck();
      return;
    }
    setPreviewStatus("Resolving…", "loading");
    try {
      const modelProfile = loadTheme().tokenBudgetProfile || "auto";
      const result = await profiler.measureAsync("preview.resolve", () => API.resolve(source, seed, mode, { signal: requestController.signal, positiveAntonyms, workspaceRuntime, modelProfile }));
      performanceRuntime.endRequest("preview", requestController);
      if (!stillCurrent()) return;
      lastPreviewBranchSelections = Array.isArray(result.branchSelections) ? result.branchSelections : [];
      lastPreviewBranchSource = source;
      renderResolvedText(result.resolved);
      setPreviewStatus();
      updateTokenBadge(result.tokenStats);
      preflightBadge?.applyResolvedPreflight?.({
        embeddings: result.embeddings,
        missingLoras: result.missingLoras,
        duplicates: result.duplicates,
      });
      if (lastPreviewBranchSelections.length || theme.chunkBoundaryIndicator === true) renderVisualsFromParsed(lastParsedPrompt, textarea.value);
      if (powerTools.promptDoctor) scheduleDoctorCheck();
    } catch (e) {
      performanceRuntime.endRequest("preview", requestController);
      if (e?.name === "AbortError" || requestController.signal.aborted || !stillCurrent()) return;
      setPreviewStatus("Preview failed — server route unavailable", "error");
      updateTokenBadge(null);
    }
  }

  node._wgAcceptPromptMetadata = (metadata) => {
    if (!metadata || typeof metadata !== "object") return;
    lastExecutionMetadata = metadata;
    if (!metadata.batch && theme.promptHistoryEnabled !== false) {
      addHistorySnapshot({
        source: typeof metadata.source_text === "string" ? metadata.source_text : textarea.value,
        resolved: typeof metadata.positive_prompt === "string" ? metadata.positive_prompt : "",
        seed: metadata.seed,
        reason: "Queued prompt",
        force: true,
      });
    }
    renderVisualsFromParsed(lastParsedPrompt, textarea.value);
    if (resolvedView.classList.contains("on")) scheduleResolvedPreview();
  };

  const handleEditorInput = () => profiler.measure("editor.input", () => {
    profiler.count("editorInputs");
    render({ asyncVisual: true, refreshPreview: true, refreshDoctor: true, deferNotify: true, dispatchSync: false });
    scheduleHistorySnapshot();
  });
  const handleEditorFlush = () => promptState.flush?.();
  textarea.addEventListener("input", handleEditorInput);
  textarea.addEventListener("blur", handleEditorFlush);
  textarea.addEventListener("change", handleEditorFlush);
  const repaintEditorHighlights = () => {
    performanceRuntime.scheduleFrame("highlight-repaint", () => {
      if (!nodeIsActive(node) || !textarea.isConnected) return;
      renderVisualsFromParsed(lastParsedPrompt, textarea.value);
    });
  };
  textarea.addEventListener("focus", repaintEditorHighlights);
  textarea.addEventListener("blur", repaintEditorHighlights);
  // Tag categories arrive asynchronously (offline database lookup), so repaint when they do.
  const unsubscribeTagColors = onTagColorsChanged(repaintEditorHighlights);
  const syncHighlightScroll = () => { highlight.scrollTop = textarea.scrollTop; highlight.scrollLeft = textarea.scrollLeft; };
  textarea.addEventListener("scroll", syncHighlightScroll);

  const historyKey = (e) => {
    const action = historyShortcut(e);
    if (!action) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (action === "redo") performRedo(); else performUndo();
  };
  textarea.addEventListener("keydown", historyKey, true);
  // An IME composition fires many input events but is one edit.
  const holdUndoComposition = () => undoManager.hold();
  const releaseUndoComposition = () => {
    undoManager.release();
    if (recipeWorkspace?.isActive?.() || textarea.value !== promptState.current()) {
      render({ asyncVisual: true, refreshPreview: true, refreshDoctor: true, deferNotify: true, dispatchSync: false });
    }
    noteValueChange();
    undoManager.flush();
  };
  textarea.addEventListener("compositionstart", holdUndoComposition);
  textarea.addEventListener("compositionend", releaseUndoComposition);

  const libraryState = {};
  Object.defineProperties(libraryState, {
    recipeSelectMode: { get: () => recipeSelectMode, set: (value) => { recipeSelectMode = Boolean(value); } },
    catOrder: { get: () => catOrder, set: (value) => { catOrder = value; } },
    pickerViewMode: { get: () => pickerViewMode, set: (value) => { pickerViewMode = value; } },
    thumbMap: { get: () => thumbMap, set: (value) => { thumbMap = value || {}; } },
    knownSet: { get: () => knownSet, set: (value) => { knownSet = value instanceof Set ? value : new Set(value || []); rebuildKnownLeafSet(); } },
    recentList: { get: () => recentList, set: (value) => { recentList = Array.isArray(value) ? value : []; } },
    starterAutocompleteRows: { get: () => starterAutocompleteRows, set: (value) => { starterAutocompleteRows = Array.isArray(value) ? value : []; } },
    starterSaveSuggestion: { get: () => starterSaveSuggestion, set: (value) => { starterSaveSuggestion = String(value || ""); } },
    libraryCache: { get: () => libraryCache, set: (value) => { installLibraryRevision(value); } },
    thumbBust: { get: () => thumbBust, set: (value) => { thumbBust = value || {}; } },
    tokenRanges: { get: () => tokenRanges },
    libraryDensity: { get: () => workspaceController?.getLibraryDensity?.() || "medium" },
    workspacePrefs: { get: () => workspacePrefs },
    workerClient: { get: () => workerClient },
  });
  libraryController = createLibraryController({
    node, root, theme, state: libraryState, ioRail, textarea, hoverTip, previewCache, pinned, expandedCats, usageStore, recipeSelection,
    recipeSelectToggle, recipeBar, recipeBarCount, pickerDrawer, libraryTabs, libraryPanels, editDrawer, el, render,
    closeSettings, closeStash, openLibraryWorkspace, promptSaveRecipe,
    performanceRuntime, profiler, libraryModel, renderLibrary: renderLibraryOnly,
  });
  const { starterPackController, libraryButton, searchInput } = libraryController;
  workspaceController?.setLibraryDensityChangeHandler?.(() => libraryController.refreshDisplayGeometry());

  const utilityState = {};
  Object.defineProperties(utilityState, {
    stash: { get: () => stash, set: (value) => { stash = value; } },
    lastHistorySource: { get: () => lastHistorySource, set: (value) => { lastHistorySource = value; } },
  });
  utilityController = createUtilityController({
    node, root, theme, state: utilityState, ioRail, settingsPopup, stashPopup, stashList, historyList, stashTabs, stashPanels,
    doctorPopup, variationPopup, libraryManagerPopup, recipeBuilderPopup, pickerDrawer, libraryTabs, libraryPanels,
    doctorChip, btnVariations, libraryManagerBtn, libraryButton, historyStore, textarea,
    closeAllPowerPopups, closePickerDrawer, closeEditDrawer,
    syncPowerToolSettingsUI, renderCatPins, updateThemeJson, getThemeController: () => themeController, addHistorySnapshot,
  });

  const powerState = {};
  Object.defineProperties(powerState, {
    powerTools: { get: () => powerTools, set: (value) => { powerTools = value; } },
    libraryCache: { get: () => libraryCache },
    knownSet: { get: () => knownSet },
    lastTokenStatsSource: { get: () => lastTokenStatsSource },
    lastTokenStats: { get: () => lastTokenStats },
    parsedPrompt: { get: () => lastParsedPrompt },
    workerClient: { get: () => workerClient },
    libraryModel: { get: () => libraryModel },
  });
  powerToolsController = createPowerToolsController({
    node, root, settingsPopup, state: powerState, ioRail,
    doctorPopup, variationPopup, libraryManagerPopup, recipeBuilderPopup,
    doctorChip, doctorLabel, doctorSummary, doctorList, btnVariations, libraryManagerBtn,
    editorReal, resolvedView, btnResolve, textarea, variationStatus, variationList, variationCount,
    seedInput, seedWidget, modeWidget, libraryManagerSearch, libraryManagerEntries, libraryManagerSelectedCount,
    libraryHealthSummary, libraryHealthList, recipeBuilderOperator, recipeBuilderSeparator, recipeBuilderPrefix,
    recipeBuilderSuffix, recipeBuilderPreview, recipeBuilderList, recipeBuilderName, recipeBuilderStatus,
    previewCache, expandedCats, searchInput, closeSettings, closeStash,
    closePickerDrawer, closeEditDrawer, syncSeedControlsFromWidgets, refreshResolvedView,
    refreshLibrary, openEditForItem, renderPickerList, updateThemeJson, el, performanceRuntime, profiler,
  });

  refinementController = createRefinementController({
    node, root, textarea, render,
    onOpenWorkspace: (...args) => recipeWorkspace.open(...args),
    getSeed: () => seedWidget?.value ?? 0,
    getMode: () => modeWidget?.value || "entire text as one",
    getLibrary: () => libraryCache, refreshLibrary,
    variationGuard: () => { if (recipeWorkspace?.isActive()) throw new Error("Use Selection in a workspace field or choose a workspace Variation Lab scope."); },
    host: variationPopup.querySelector(".wg-settings-body"),
    openHost: () => powerToolsController.openSelectionLab(),
    atomicEdit: (text, start, end) => {
      undoManager.flush(); textarea.value = text; textarea.setSelectionRange(start, end);
      render(); undoManager.flush();
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    },
  });

  recipeWorkspace = createRecipeWorkspaceController({
    node, root, textarea, render: () => { render(); scheduleHistorySnapshot(); }, flushHistory: flushUndoBurst, holdHistory: () => undoManager.hold(), releaseHistory: () => { undoManager.release(); undoManager.flush(); }, onUndo: performUndo, onRedo: performRedo,
    onShowEditor: () => { editorReal.classList.remove("hidden"); resolvedView.classList.remove("on"); btnResolve.classList.remove("on"); setToolbarLabel(btnResolve, "Preview result"); },
    host: variationPopup.querySelector(".wg-settings-body"), openHost: () => powerToolsController.openSelectionLab(),
    openVariations: scope => powerToolsController.openVariations(scope),
    bindHover: (...args) => libraryController.bindEditorHover(...args),
    onLibrarySaved: path => libraryController.selectionSaved(path),
    getMatches: (...args) => libraryController.getAcMatches(...args),
    onCommit: (...args) => libraryController.commitAcItem(...args),
    paintSyntax: text => renderPromptSyntax(syntaxCache.parse(text), {
      isKnown, categoryOf, buildCategoryColorMap, colorForToken, tagPainter: createTagPainter(theme),
    }),
    getSeed: () => seedWidget?.value ?? 0,
    getMode: () => modeWidget?.value || "entire text as one",
    getLibrary: () => libraryCache, refreshLibrary,
  });
  node._ppRecipeWorkspace = recipeWorkspace;
  function syncWorkspaceSettingsUI() {
    syncWorkspaceSettingsSurface(root, settingsPopup, workspacePrefs, previewModeSelect);
  }

  function applyWorkspacePreferences({ preview = false } = {}) {
    syncWorkspaceSettingsUI();
    reactiveRuntime.invalidate("accessibility", { ...workspacePrefs });
    if (workspacePrefs.previewMode === "manual") { performanceRuntime.cancelTimer("preview"); performanceRuntime.abortRequest("preview"); }
    else if (preview && resolvedView.classList.contains("on")) reactiveRuntime.invalidate("preview", { reason: "preview-mode" });
  }

  function setWorkspaceLevel(level) {
    const next = ["core", "creator", "power"].includes(level) ? level : "creator";
    setWorkspacePreference("level", next);
    workspacePrefs = getWorkspacePreferences();
    const layout = next === "core" ? "minimal" : next === "power" ? "studio" : "balanced";
    settingsPopup.querySelector(`[data-layout-preset="${layout}"]`)?.click();
    if (next === "core" || next === "creator") {
      powerTools = replacePowerToolPreferences({ selectionTools: powerTools.selectionTools !== false });
    } else {
      powerTools = replacePowerToolPreferences({ selectionTools: powerTools.selectionTools !== false, promptDoctor: true, variationLab: true, resolvedDiff: true, libraryManager: true, recipeBuilder2: true, adjustableRecipes: true, nativeCommands: powerTools.nativeCommands });
    }
    powerToolsController?.applyPowerToolSettings({ refreshPreview: true });
    syncWorkspaceSettingsUI();
  }

  settingsPopup.querySelectorAll("[data-workspace-level]").forEach((button) => button.addEventListener("click", () => setWorkspaceLevel(button.dataset.workspaceLevel)));
  settingsPopup.querySelectorAll("[data-workspace-pref]").forEach((input) => input.addEventListener("change", () => {
    setWorkspacePreference(input.dataset.workspacePref, !!input.checked);
    workspacePrefs = getWorkspacePreferences();
    applyWorkspacePreferences();
  }));
  previewModeSelect?.addEventListener("change", () => {
    setWorkspacePreference("previewMode", previewModeSelect.value);
    workspacePrefs = getWorkspacePreferences();
    applyWorkspacePreferences({ preview: true });
  });
  applyWorkspacePreferences();


  const performanceDiagnosticsController = createPerformanceDiagnosticsController({
    node, root, settingsPopup,
    toggle: performanceDiagnosticsToggle,
    panel: performanceDiagnosticsPanel,
    readout: performanceDiagnosticsReadout,
    performanceRuntime, profiler,
    getLibraryController: () => libraryController,
    getLibrarySize: () => libraryCache.length,
    syntaxCache, previewCache, reactiveRuntime, workerClient,
    getToolRegistry: () => powerToolsController?.toolRegistry,
  });

  root.querySelector('[data-act="resolve"]').addEventListener("click", async (e) => {
    const on = resolvedView.classList.toggle("on");
    editorReal.classList.toggle("hidden", on);
    e.currentTarget.classList.toggle("on", on);
    setToolbarLabel(e.currentTarget, on ? "Edit prompt" : "Preview result");
    e.currentTarget.setAttribute("aria-pressed", String(on));
    e.currentTarget.setAttribute("aria-label", on ? "Return to prompt editor" : "Preview resolved prompt");
    e.currentTarget.title = on ? "Return to your editable prompt" : "Preview the wildcard-resolved result without changing your draft";
    if (on) await refreshResolvedView();
    else {
      resolvedRequestId += 1;
      performanceRuntime.cancelTimer("preview");
      performanceRuntime.abortRequest("preview");
      setPreviewStatus();
      updateTokenBadge(null);
    }
  });

  const copyBtn = root.querySelector('[data-act="copy"]');
  copyBtn.addEventListener("click", async () => {
    try {
      const copyText = resolvedView.classList.contains("on") ? resolvedView.textContent : textarea.value;
      await navigator.clipboard.writeText(copyText);
      const prevHtml = copyBtn.innerHTML;
      copyBtn.innerHTML = "&#10003;";
      copyBtn.classList.add("active");
      scheduleNodeTimer(node, () => { copyBtn.innerHTML = prevHtml; copyBtn.classList.remove("active"); }, 1100);
    } catch (e) {
      copyBtn.title = "Copy failed \u2014 clipboard permission denied";
    }
  });

  root.querySelector('[data-act="clear"]').addEventListener("click", async () => {
    if (!textarea.value) return;
    const ok = await dialogConfirm({
      title: "Clear Prompt",
      message: "Clear the entire prompt? (You can Ctrl+Z to undo this.)",
    });
    if (!ok) return;
    textarea.value = "";

    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    recipeWorkspace?.showEditor();
    textarea.focus();
  });

  const refreshBtn = root.querySelector('[data-act="refresh"]');
  refreshBtn.addEventListener("click", async () => {
    refreshBtn.classList.add("active");
    refreshBtn.disabled = true;
    try {
      const data = await API.refreshWildcards();
      await refreshLibrary(data);
      refreshBtn.title = "Refresh wildcard library from disk";
    } catch (e) {
      console.error("Prompt Palette: wildcard refresh failed", e);
      refreshBtn.title = e?.message || "Refresh failed";
      notify("error", "Wildcard refresh failed", e?.message || String(e));
    } finally {
      refreshBtn.classList.remove("active");
      refreshBtn.disabled = false;
    }
  });

  const undoBtn = root.querySelector('[data-act="undo"]');
  const redoBtn = root.querySelector('[data-act="redo"]');
  undoBtn.addEventListener("click", performUndo);
  redoBtn.addEventListener("click", performRedo);

  const generationsBtn = root.querySelector('[data-act="generations"]');
  const syncGenerationsBtnState = () => {
    if (!generationsBtn) return;
    const open = isPromptPaletteSidebarTabOpen("generations");
    generationsBtn.classList.toggle("active", open);
    generationsBtn.setAttribute("aria-pressed", String(open));
  };
  if (generationsBtn) {
    generationsBtn.addEventListener("click", () => {
      commandTarget?.activate?.();
      togglePromptPaletteSidebarTab("generations");
      syncGenerationsBtnState();
    });
    window.addEventListener("pp-main-sidebar-state", syncGenerationsBtnState);
    syncGenerationsBtnState();
  }

  node.updateWildcardSidePanels = function (data) {
    const items = (data && data.items) || [];
    hideTip(); previewCache.clear();
    installLibraryRevision(items);
    knownSet = new Set(items.map(i => i.path));
    rebuildKnownLeafSet();
    renderLibraryOnly();
  };

  textarea.addEventListener("dblclick", (e) => {
    const nativeStart = textarea.selectionStart;
    const nativeEnd = textarea.selectionEnd;
    const tok = tokenRanges.find(t => t.start <= nativeEnd && t.end >= nativeStart);
    if (tok) {

      textarea.selectionStart = tok.start;
      textarea.selectionEnd = tok.end;
      openEditForItem(tok.name);
    }
  });

  tokenCountEl?.addEventListener("click", () => {
    if (!tokenCountEl.textContent.trim()) return;
    openPromptTools(recipeWorkspace?.editingSurface?.() || textarea, { tab: "inspect" });
  });

  findReplaceController = attachEditorFindReplace({
    root,
    textarea,
    applyEdit: (nextValue, start, end) => {
      undoManager.note(historyValue());
      undoManager.flush();
      textarea.value = nextValue;
      textarea.setSelectionRange(start, end);
      render();
      undoManager.note(historyValue());
      undoManager.flush();
    },
    onStateChange: () => renderVisualsFromParsed(lastParsedPrompt, textarea.value),
  });
  node._ppFindReplace = findReplaceController;

  preflightBadge = installPromptPreflightBadge({
    root,
    textarea,
    getNegative: () => node.widgets?.find((w) => w.name === "negative_text")?.value || "",
    applyEdit: (nextValue, start, end) => {
      undoManager.note(historyValue());
      undoManager.flush();
      textarea.value = nextValue;
      textarea.setSelectionRange(start, end);
      render();
      undoManager.note(historyValue());
      undoManager.flush();
    },
    onInspect: () => openPromptTools(recipeWorkspace?.editingSurface?.() || textarea, { tab: "inspect" }),
    onPreflightResult: () => {
      statusBar.refresh();
      if (powerTools.promptDoctor) scheduleDoctorCheck();
    },
  });
  node._ppPreflightBadge = preflightBadge;

  smartPasteController = attachSmartPaste({
    root,
    textarea,
    getNegative: () => node.widgets?.find((w) => w.name === "negative_text")?.value || "",
    canSplitIntoFields: () => Boolean(recipeWorkspace),
    applyStructuredPaste: ({ positive, negative, hasNegative, seed }) => {
      undoManager.note(historyValue());
      undoManager.flush();
      const saved = recipeWorkspace?.snapshot();
      if (saved) {
        saved.recipe = editCompiledPrompt(saved.recipe, positive);
        if (hasNegative && negative != null) saved.recipe = editCompiledPrompt(saved.recipe, negative, { channel: "negative" });
        recipeWorkspace.restore(saved);
      } else {
        textarea.value = positive;
        if (hasNegative && negative != null) node._ppNegativePromptState?.commit(negative);
        render();
      }
      if (seed != null && seedWidget) {
        seedWidget.value = seed;
        seedWidget.callback?.(seed, node.graph?.canvas, node);
        syncSeedControlsFromWidgets();
      }
      textarea.setSelectionRange(positive.length, positive.length);
      noteValueChange();
      undoManager.flush();
    },
    applyFieldsPaste: ({ recipe, seed }) => {
      if (!powerTools.adjustableRecipes) {
        setPowerToolPreference("adjustableRecipes", true);
        powerTools = getPowerToolPreferences();
        applyPowerToolSettings();
      }
      undoManager.note(historyValue());
      undoManager.flush();
      if (recipe.negative) node._ppNegativePromptState?.commit(recipe.negative);
      recipeWorkspace.open(recipe, "Smart Paste");
      if (seed != null && seedWidget) {
        seedWidget.value = seed;
        seedWidget.callback?.(seed, node.graph?.canvas, node);
        syncSeedControlsFromWidgets();
      }
      noteValueChange();
      undoManager.flush();
    },
  });

  const toggleFieldsWorkspaceMode = () => {
    if (!powerTools.adjustableRecipes) {
      setPowerToolPreference("adjustableRecipes", true);
      powerTools = getPowerToolPreferences();
      applyPowerToolSettings();
    }
    if (recipeWorkspace?.isWorkspaceView?.()) {
      recipeWorkspace.showEditor();
      textarea.focus({ preventScroll: true });
    } else {
      recipeWorkspace?.openWorkspace?.();
    }
    emptyQuickStart?.sync?.();
  };

  const openStarterPacksQuick = (packId = "") => {
    if (theme.starterPacksEnabled === false) {
      theme.starterPacksEnabled = true;
      saveTheme(theme);
      themeController?.applyUiTheme?.();
    }
    openPickerDrawer("starter");
    activateLibraryTab("starter");
    prepareStarterPacks();
    if (packId) {
      const modelSel = el("starterModelSelect");
      if (modelSel && [...modelSel.options].some((o) => o.value === packId)) {
        modelSel.value = packId;
        modelSel.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
  };

  const editorWrapEl = root.querySelector(".wg-editor-wrap");
  recipeParams = installRecipeParamsStrip({
    node,
    host: editorWrapEl?.parentElement || root,
    beforeEl: editorWrapEl,
    getSourceText: () => textarea.value,
    insertSyntax: (token) => {
      const target = recipeWorkspace?.editingSurface?.() || textarea;
      const start = target.selectionStart ?? target.value.length;
      const end = target.selectionEnd ?? start;
      target.value = target.value.slice(0, start) + token + target.value.slice(end);
      target.focus({ preventScroll: true });
      target.setSelectionRange(start + token.length, start + token.length);
      target.dispatchEvent(new Event("input", { bubbles: true }));
    },
    onChange: () => {
      syncWorkspaceGeneration(node, recipeWorkspace?.snapshot?.()?.recipe || null);
      node._ppPromptSlots?.syncActiveSlot?.();
      if (resolvedView.classList.contains("on")) scheduleResolvedPreview();
      node.setDirtyCanvas?.(true, true);
    },
  });
  node._ppRecipeParams = recipeParams;

  const getCommandPaletteHost = () => ({
    node,
    root,
    textarea,
    getActiveEditor: () => recipeWorkspace?.editingSurface?.() || textarea,
    openFind: (opts) => findReplaceController?.openFind?.(opts),
    openStarterPacks: openStarterPacksQuick,
    openLibrary: () => openPickerDrawer("personal"),
    openEditEntry: () => openEditForItem(),
    openSettings: () => utilityController?.openSettings?.(),
    openStash,
    openDoctor,
    openVariations,
    openLibraryManager,
    openParams: () => recipeParams?.open?.(),
    toggleFieldsWorkspace: toggleFieldsWorkspaceMode,
    toggleDayNight: () => themeController?.toggleDayNight?.(),
    toggleZenMode: () => themeController?.toggleZenMode?.(),
    isFieldsActive: () => Boolean(recipeWorkspace?.isWorkspaceView?.()),
    isCombinatorial: false,
  });

  const cleanupCommandPaletteShortcut = attachCommandPaletteShortcut(root, getCommandPaletteHost);

  emptyQuickStart = attachEmptyQuickStart({
    root,
    textarea,
    isWorkspaceActive: () => Boolean(recipeWorkspace?.isWorkspaceView?.()),
    isPreviewActive: () => resolvedView.classList.contains("on"),
    onStarter: () => openStarterPacksQuick(""),
    onFields: toggleFieldsWorkspaceMode,
    onLoras: () => openLoraSidecar(textarea),
    onImport: () => (node._ppOpenImageImport ? node._ppOpenImageImport() : root.querySelector('[data-act="importImage"]')?.click()),
    onCommandPalette: () => openCommandPalette(getCommandPaletteHost()),
    onThemeSaved: (nextTheme) => {
      Object.assign(theme, nextTheme);
      updateThemeJson();
    },
  });

  promptSlotsController = installPromptSlots({
    node,
    root,
    textarea,
    getNegative: () => node.widgets?.find((w) => w.name === "negative_text")?.value || "",
    setNegative: (val) => node._ppNegativePromptState?.commit?.(val || ""),
    getWorkspace: () => recipeWorkspace?.snapshot?.() || null,
    setWorkspace: (ws) => recipeWorkspace?.restore?.(ws, { commit: true }),
    onSlotSwitched: (slotKey, _slot, { duplicated }) => {
      findReplaceController?.closeFind({ restoreFocus: false });
      undoManager.note(historyValue());
      undoManager.flush();
      render();
      notify(
        "info",
        duplicated ? `Copied to Slot ${slotKey}` : `Switched to Slot ${slotKey}`,
        duplicated ? `Duplicated current prompt into Slot ${slotKey}.` : `Active prompt slot: ${slotKey}`
      );
    },
  });
  node._ppPromptSlots = promptSlotsController;

  // Install after Slots so teardown can unwind configure hooks in reverse order.
  const cleanupHistoryRefinement = installHistoryRefinement({ node, root, textarea, getState: historyValue,
    history: undoManager, restoreState: restoreHistory,
    openVariations: () => powerToolsController.openVariations(),
    onFinish: cancelled => { if (!disposed) scheduleHistorySnapshot(cancelled ? "Edited prompt" : "Refined prompt"); },
    beginEdit: () => { undoManager.note(historyValue()); undoManager.flush(); },
    endEdit: () => { noteValueChange(); undoManager.flush(); }, render, syncControls: syncSeedControlsFromWidgets,
    onFocus: () => {
      closeAllPowerPopups(); closeSettings(); closeStash(); closePickerDrawer(); closeEditDrawer();
      editorReal.classList.remove("hidden"); resolvedView.classList.remove("on"); btnResolve.classList.remove("on");
      setToolbarLabel(btnResolve, "Preview result");
    } });

  const cleanupEditorContext = attachEditorContextMenu(textarea, {
    render, beforeOpen: () => { hideTip(); closeInjectMenu(); },
    promptTools: { node, apply: (text, start, end) => { undoManager.flush(); textarea.value = text; textarea.setSelectionRange(start, end); render(); undoManager.flush(); } },
    syntaxEnabled: () => theme.syntaxInjectorEnabled !== false,
    findAction: (opts) => findReplaceController.openFind(opts),
    selectionActions: ({ start, end }) => {
      const names = tokenRanges.filter(t => t.known && t.start >= start && t.end <= end).map(t => t.name);
      return names.length >= 2 ? [{ label: `Save ${names.length} library entries as Palette Recipe`, onSelect: () => promptSaveRecipe(names) }] : [];
    },
    tokenContext: (event, selection, handle) => {
      const tok = contextWildcardAtPoint(textarea, event, selection, tokenRanges);
      if (!tok || isKnown(tok.name)) return false;
      handle(); openMissingRepairAt(event.clientX, event.clientY, tok);
      return true;
    },
    syntaxAction: (event, selection) => {
      if (theme.syntaxInjectorEnabled === false) return;
      openInjectMenuAtPoint(event.clientX, event.clientY, "", textarea, render, selection.start === selection.end ? null : selection);
    },
  });
  const loraSidecar = installLoraSidecar({ root, node, editor: textarea, beforeOpen: () => { closeAllPowerPopups(); closeSettings(); closeStash(); closePickerDrawer(); closeEditDrawer(); ioRail.close(); node?._ppStyleSelector?.close?.(); node?._ppMossLayoutStudio?.close?.(); } });
  const styleSelector = installStyleSelector({
    root,
    node,
    editor: textarea,
    getNegative: () => node.widgets?.find((w) => w.name === "negative_text")?.value || "",
    setNegative: (val) => node._ppNegativePromptState?.commit?.(val || ""),
    beforeOpen: () => { closeAllPowerPopups(); closeSettings(); closeStash(); closePickerDrawer(); closeEditDrawer(); ioRail.close(); loraSidecar.close(); node?._ppMossLayoutStudio?.close?.(); },
  });
  const mossLayoutStudio = installMossLayoutStudio({
    root,
    node,
    editor: textarea,
    beforeOpen: () => { closeAllPowerPopups(); closeSettings(); closeStash(); closePickerDrawer(); closeEditDrawer(); ioRail.close(); loraSidecar.close(); styleSelector?.close?.(); },
  });

  function replaceMissingToken(target, path) {
    const current = textarea.value.slice(target.start, target.end);
    const modifier = current.match(/^__([+\-*%~@]?)/)?.[1] || "";
    const replacement = `__${modifier}${path}__`;
    textarea.setRangeText(replacement, target.start, target.end, "end");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.focus();
    notify("success", "Wildcard repaired", `${target.name} → ${path}`);
  }

  function openMissingRepairAt(x, y, target) {
    const suggestions = closestPromptEntries(target.name, knownSet, 4);
    const actions = suggestions.map((path) => ({
      label: `Replace with ${path}`, icon: "refresh", group: "fix",
      onSelect: () => replaceMissingToken(target, path),
    }));
    actions.push({
      label: "Search My Library…", icon: "gallery", group: "find",
      onSelect: () => {
        openPickerDrawer();
        activateLibraryTab("personal");
        searchInput.value = target.name.split("/").pop() || target.name;
        renderPickerList(searchInput.value);
        searchInput.focus({ preventScroll: true });
      },
    });
    openCtxMenu(x, y, actions);
  }

  function jumpToNextMissing() {
    const missing = tokenRanges.filter(t => !t.known);
    if (!missing.length) return;
    const caret = textarea.selectionEnd;
    const target = missing.find(t => t.start > caret) || missing[0];
    textarea.focus();
    textarea.selectionStart = target.start;
    textarea.selectionEnd = target.end;

    highlight.scrollTop = textarea.scrollTop;
    highlight.scrollLeft = textarea.scrollLeft;
    const coords = getCaretCoords(textarea, target.end);
    openMissingRepairAt(coords.left, coords.top + coords.lineHeight + 4, target);
  }
  hintRight.addEventListener("click", jumpToNextMissing);

  const handleOutsideClick = (e) => {
    if (isDialogOpen() || root.contains(e.target) || settingsPopup.contains(e.target)) return;
    if (stashPopup.classList.contains("open")) closeStash();
    closeAllPowerPopups();
  };
  const handleEscapeKey = (e) => {
    if (e.key !== "Escape" || e.defaultPrevented || isDialogOpen() || !root.contains(e.target)) return;

    let trigger = null;
    if (ctxMenuOpen) closeCtxMenu();
    else if (injectState && injectState.textarea === textarea) closeInjectMenu();
    else if (smartPasteController?.isOpen?.()) { smartPasteController.dismiss(); trigger = textarea; }
    else if (findReplaceController?.isOpen?.()) { findReplaceController.closeFind({ restoreFocus: true }); }
    else if (node._wgIoRailOpen) ioRail.close({ force: true });
    else if (powerPopupEntries.some((popup) => popup.classList.contains("open"))) {
      const popup = powerPopupEntries.find((item) => item.classList.contains("open"));
      trigger = root.querySelector(`[aria-controls="${popup.id}"]`); closeAllPowerPopups();
    }
    else if (node._ppLoraSidecar?.isOpen()) { node._ppLoraSidecar.close({ restoreFocus: true }); }
    else if (node._ppStyleSelector?.isOpen()) { node._ppStyleSelector.close({ restoreFocus: true }); }
    else if (stashPopup.classList.contains("open")) { trigger = root.querySelector('[data-act="stash"]'); closeStash(); }
    else if (editDrawer.classList.contains("open")) { trigger = root.querySelector('[data-act="edit"]'); closeEditDrawer(); }
    else if (pickerDrawer.classList.contains("open")) { trigger = libraryButton; closePickerDrawer(); }
    else return;
    e.preventDefault(); e.stopPropagation();
    trigger?.focus({ preventScroll: true });
  };

  document.addEventListener("click", handleOutsideClick);
  root.addEventListener("keydown", handleEscapeKey);
  document.addEventListener("keydown", handleEscapeKey);
  stashPopup.addEventListener("click", (e) => e.stopPropagation());
  powerPopupEntries.forEach((popup) => popup.addEventListener("click", (e) => e.stopPropagation()));

  const themeState = {};
  Object.defineProperties(themeState, {
    powerTools: { get: () => powerTools, set: (value) => { powerTools = value; } },
    libraryCache: { get: () => libraryCache },
    starterAutocompleteRows: { get: () => starterAutocompleteRows, set: (value) => { starterAutocompleteRows = value; } },
    historySnapshotTimer: { get: () => historySnapshotTimer, set: (value) => { historySnapshotTimer = value; } },
    activeLibraryTab: { get: () => libraryController?.activeLibraryTab || "personal" },
  });
  themeController = createThemeController({
    node, root, settingsPopup, theme, state: themeState, el, textarea, highlight, resolvedView, editorReal, btnResolve,
    starterPackController, libraryButton, searchInput, render: renderThemeOnly, applyPowerToolSettings, closeAllPowerPopups,
    closeSettings, closeStash, closePickerDrawer, closeEditDrawer, activateLibraryTab, prepareStarterPacks, renderPickerList,
  });

  if (recipeWorkspace?.snapshot()) recipeWorkspace.refresh();
  else textarea.value = promptState.restore();
  promptSlotsController?.syncActiveSlot?.();
  refreshLibrary().then(() => renderCatPins()).catch((error) => {
    console.error("Prompt Palette: initial wildcard refresh failed", error);
  });
  render();
  undoManager.reset(historyValue());

  const commandTarget = registerPromptPaletteCommandTarget(node, {
    ...sidebarEditingHandlers({
      node,
      mainEditor: textarea,
      getEditor: () => recipeWorkspace?.editingSurface() || textarea,
      useLibraryEntry: path => libraryController.insertWildcard(path),
      openLibraryItem: path => { openPickerDrawer("personal"); searchInput.value = path; renderPickerList(path); },
    }),
    openLibrary: () => openPickerDrawer("personal"),
    focusEditor: () => {
      closeAllPowerPopups(); closeSettings(); closeStash(); closePickerDrawer(); closeEditDrawer();
      editorReal.classList.remove("hidden"); resolvedView.classList.remove("on"); btnResolve.classList.remove("on");
      setToolbarLabel(btnResolve, "Preview result"); recipeWorkspace?.showEditor(); textarea.focus({ preventScroll: true });
    },
    togglePreview: () => btnResolve.click(),
    toggleIo: () => (node._wgToggleIoRail ? node._wgToggleIoRail() : root.querySelector('[data-act="ioRailToggle"]')?.click()),
    toggleGenerations: () => togglePromptPaletteSidebarTab("generations"),
    openStash,
    toggleDayNight: () => themeController?.toggleDayNight?.(),
    openDoctor,
    openVariations,
    openLibraryManager,
    openCommandPalette: () => openCommandPalette(getCommandPaletteHost()),
    tidyPrompt: () => openPromptHygieneModal(recipeWorkspace?.editingSurface?.() || textarea, { mode: "tidy" }),
  });
  root.addEventListener("pointerdown", commandTarget.activate, true);
  root.addEventListener("focusin", commandTarget.activate, true);

  // The settings coordinator owns the viewport portal mount. Every other Prompt Palette drawer stays node-local.
  const cleanupSettingsKeyboardBoundary = installPromptPaletteKeyboardBoundary(settingsPopup);

  const frame = document.createElement("div");
  frame.className = "wg-node-frame";
  frame.style.boxSizing = "border-box";
  frame.style.pointerEvents = "none";
  root.style.pointerEvents = "auto";
  frame.appendChild(root);
  node._wgInstallSocketRailWhenReady = () => {
    if (!node._wgInstallSocketRailWhenReady) return;
    delete node._wgInstallSocketRailWhenReady;
    installSocketRailLayout(node, node._wgInputDefs || IO_INPUT_DEFS, node._wgOutputDefs || IO_OUTPUT_DEFS, frame);
  };

  const cleanupQueueSync = bindPromptQueueSync(node, () => {
    syncSeedControlsFromWidgets({ recordHistory: true });
    reactiveRuntime.invalidate("seed", { value: seedWidget?.value });
  });

  return {
    root: frame,
    refreshFromHidden,
    refreshVisuals: () => {
      if (!frame.isConnected) return false;
      renderVisuals();
      return true;
    },
    reassertHiddenWidgets,
    reapplyTheme: () => themeController?.applyUiTheme?.(),
    cleanup: () => {
      if (disposed) return;
      cleanupHistoryRefinement();
      disposed = true; workerParseVersion++;
      findReplaceController?.cleanup();
      delete node._ppFindReplace;
      preflightBadge?.cleanup();
      delete node._ppPreflightBadge;
      smartPasteController?.cleanup();
      emptyQuickStart?.cleanup();
      recipeParams?.cleanup();
      delete node._ppRecipeParams;
      cleanupCommandPaletteShortcut();
      promptSlotsController?.cleanup();
      delete node._ppPromptSlots;
      cleanupQueueSync();
      seedController?.dispose();
      cleanupSeedInput();
      cleanupToolbarLayout();
      cleanupImageImport();
      recipeWorkspace.cleanup();
      delete node._ppRecipeWorkspace;
      refinementController.cleanup();
      workspaceController?.cleanup();
      delete node._wgBeforeIoRailOpen;
      delete node._wgAcceptPromptMetadata;
      ioRail.cleanup();
      libraryController?.cleanup();
      utilityController?.cleanup?.();
      document.removeEventListener("click", handleOutsideClick);
      window.removeEventListener("pp-main-sidebar-state", syncGenerationsBtnState);
      root.removeEventListener("keydown", handleEscapeKey);
      document.removeEventListener("keydown", handleEscapeKey);
      if (acState && acState.textarea === textarea) closeAcMenu();
      hoverTip.remove();
      if (injectState && injectState.textarea === textarea) closeInjectMenu();
      if (ctxMenuOpen) closeCtxMenu();
      powerToolsController?.cleanup();
      themeController?.cleanup?.();
      commandTarget.cleanup();
      root.removeEventListener("pointerdown", commandTarget.activate, true);
      root.removeEventListener("focusin", commandTarget.activate, true);
      cleanupKeyboardBoundary();
      undoManager.cleanup();
      textarea.removeEventListener("keydown", historyKey, true);
      textarea.removeEventListener("compositionstart", holdUndoComposition);
      textarea.removeEventListener("compositionend", releaseUndoComposition);
      syntaxHighlighter.clear();
      textarea.removeEventListener("focus", repaintEditorHighlights);
      textarea.removeEventListener("blur", repaintEditorHighlights);
      textarea.removeEventListener("scroll", syncHighlightScroll);
      unsubscribeTagColors();
      editorSurface.cleanup();
      statusBar.cleanup();
      loraSidecar?.cleanup();
      styleSelector?.cleanup();
      mossLayoutStudio?.cleanup();
      cleanupEditorContext();
      delete textarea.__ppExtractSelectionToWildcard;
      delete textarea.__ppSaveSelectionAsList;
      performanceDiagnosticsController.cleanup();
      cleanupSettingsKeyboardBoundary();
      settingsPopup.remove();
      delete node._wgInstallSocketRailWhenReady;
      delete node._wgRefreshIoToggles;
      delete node.updateWildcardSidePanels;
      promptState.flush?.();
      textarea.removeEventListener("input", handleEditorInput);
      textarea.removeEventListener("blur", handleEditorFlush);
      textarea.removeEventListener("change", handleEditorFlush);
      delete node._ppInvalidateRuntime;
      reactiveRuntime.cleanup();
      workerClient.cleanup();
      performanceRuntime.cleanup();
      clearNodeTimers(node);
    }
  };
}

const livePromptPaletteNodes = new Set();

function cleanupSharedPromptPaletteDom() {
  cleanupDialogOverlays();
  closeCommandPalette();
  cleanupAutocomplete();
  cleanupInjector();
  cleanupContextMenu();
  cleanupThumbnailPicker();
  document.querySelectorAll('.wg-tip[data-prompt-palette-hover="true"]').forEach((element) => element.remove());
}

export { buildWildcardWidget, livePromptPaletteNodes, cleanupSharedPromptPaletteDom };
