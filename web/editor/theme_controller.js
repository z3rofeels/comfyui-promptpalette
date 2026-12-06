import { normalizePromptPaletteMenuScale, downloadJsonFile, pickJsonFile, normalizeThemeFilename, svgIcon, applyPromptPaletteThemeScope, promptPaletteEffectSettings, clearLegacyPromptPaletteGlobalTheme, applyPromptPaletteNodeChrome, onPromptPaletteAppearanceChanged } from "../prompt_palette_shared.js";
import { FIELD_EDITOR_DEFAULTS, normalizeFieldEditorPreferences } from "./field_editor_preferences.js";
import { replacePowerToolPreferences } from "../prompt_palette_state.js";
import { searchPromptPaletteHelp } from "../prompt_quickness.js";
import { scheduleNodeTimer, cancelNodeTimer } from "../prompt_palette_compat.js";
import { TOOLBAR_BUTTONS, applyToolbarVisibility, setToolbarLabel, normalizeToolbarPreferences } from "./toolbar.js";
import {
  loadTheme, defaultTheme, saveTheme, loadCategoryPalettes, saveCategoryPalettes, categoryPaletteSnapshot,
  UI_THEME_KEYS, BUILTIN_UI_THEMES, THEME_PACKS, normalizeUiThemeName, loadUiThemes, saveUiThemes,
  DEFAULT_BOORU_COLORS_DARK, DEFAULT_BOORU_COLORS_LIGHT,
  loadActiveUiThemeName, saveActiveUiThemeName,
} from "./preferences.js";
import {
  hashStr, categoryOf, escapeHtml, sanitizeHexColor, contrastRatio, nudgeHexForContrast, relativeLuminance, currentUiSurface, categoryColorFromHue,
} from "./text_utils.js";
import { dialogPrompt, dialogConfirm, dialogChoice } from "./dialogs.js";
import { closeInjectMenu, injectState } from "./injector.js";
import { notify } from "./notifications.js";

export function createThemeController(ctx) {
  const {
    node, root, settingsPopup, theme, el, textarea, highlight, resolvedView, editorReal, btnResolve,
    starterPackController, libraryButton, searchInput,
    render, applyPowerToolSettings, closeAllPowerPopups, closeStash, closePickerDrawer, closeEditDrawer,
    activateLibraryTab, prepareStarterPacks, renderPickerList,
  } = ctx;
  const settingsRoot = settingsPopup || root;

  // Initialize UI theme state before any font/swatch helpers run synchronously
  // during setup (hoisted function declarations would otherwise hit TDZ on
  // `customUiThemes` / `activeUiThemeName`).
  let customUiThemes = loadUiThemes();
  let activeUiThemeName = loadActiveUiThemeName();
  let suppressLocalAppearanceSync = false;
  let settingsUiDirty = false;
  function isSettingsOpen() { return !settingsPopup || !settingsPopup.hidden; }

  function allUiThemes() { return { ...BUILTIN_UI_THEMES, ...customUiThemes }; }
  function isBuiltinUiTheme(name) { return !!BUILTIN_UI_THEMES[name] && !customUiThemes[name]; }
  if (!allUiThemes()[activeUiThemeName]) activeUiThemeName = "Cinder";

  function nodeOverrideUiThemeName() {
    const raw = node?.properties?.prompt_palette_ui_theme;
    if (typeof raw !== "string" || !raw.trim()) return "";
    const normalized = normalizeUiThemeName(raw.trim());
    return allUiThemes()[normalized] ? normalized : "";
  }
  function effectiveUiThemeName() {
    return nodeOverrideUiThemeName() || activeUiThemeName;
  }

  const fontFamilyInput = el("fontFamilyInput");
  const fontStatus = el("fontStatus");
  const editorFontRange = el("editorFontRange"), editorFontOut = el("editorFontOut");
  const uiFontRange = el("uiFontRange"), uiFontOut = el("uiFontOut");
  const menuScaleRange = el("menuScaleRange"), menuScaleOut = el("menuScaleOut");
  const promptTextColorInput = el("promptTextColor");
  const promptTextColorAuto = el("promptTextColorAuto");

  function setFontStatus(msg, isErr) {
    fontStatus.textContent = msg || "";
    fontStatus.className = "wg-status" + (isErr ? " err" : "");
  }

  function interfaceTextColor() {
    const name = effectiveUiThemeName();
    const colors = allUiThemes()[name] || BUILTIN_UI_THEMES.Cinder;
    return sanitizeHexColor(colors.text, BUILTIN_UI_THEMES.Cinder.text);
  }
  function resolvedPromptTextColor() {
    return theme.promptTextColorMode === "custom"
      ? sanitizeHexColor(theme.promptTextColor, interfaceTextColor())
      : interfaceTextColor();
  }
  function currentTypography() {
    return {
      "font-family": theme.fontFamily?.trim() ? `"${theme.fontFamily.trim()}"` : "",
      "editor-font-size": `${theme.editorFontSize}px`,
      "ui-font-scale": theme.uiFontScale,
      "menu-scale": normalizePromptPaletteMenuScale(theme.menuScale),
      "prompt-text": resolvedPromptTextColor(),
    };
  }
  function applyFontSettings() {
    clearLegacyPromptPaletteGlobalTheme();
    const typography = currentTypography();
    applyPromptPaletteThemeScope(root, {}, typography);
    if (settingsRoot !== root) applyPromptPaletteThemeScope(settingsRoot, {}, typography);

    highlight.scrollTop = textarea.scrollTop;
    highlight.scrollLeft = textarea.scrollLeft;
  }

  let libraryTypographyTimer = null;
  function refreshLibraryTypographyGeometry() {
    cancelNodeTimer(node, libraryTypographyTimer);
    libraryTypographyTimer = scheduleNodeTimer(node, () => {
      libraryTypographyTimer = null;
      renderPickerList(searchInput.value);
    }, 40);
  }

  function refreshFontControlsUI() {
    fontFamilyInput.value = theme.fontFamily || "";
    editorFontRange.value = theme.editorFontSize;
    editorFontOut.textContent = `${theme.editorFontSize}px`;
    uiFontRange.value = Math.round(theme.uiFontScale * 100);
    uiFontOut.textContent = `${Math.round(theme.uiFontScale * 100)}%`;
    if (menuScaleRange) menuScaleRange.value = Math.round(normalizePromptPaletteMenuScale(theme.menuScale) * 100);
    if (menuScaleOut) menuScaleOut.textContent = `${menuScaleRange.value}%`;
    promptTextColorAuto.checked = theme.promptTextColorMode !== "custom";
    promptTextColorInput.disabled = promptTextColorAuto.checked;
    promptTextColorInput.value = resolvedPromptTextColor();
    const hex = el("promptTextColorHex"); if (hex) { hex.value = promptTextColorInput.value; hex.disabled = promptTextColorAuto.checked; }
    const mode = el("promptTextColorStatus"); if (mode) mode.textContent = promptTextColorAuto.checked ? "Theme default" : "Custom override";
  }
  refreshFontControlsUI();

  fontFamilyInput.addEventListener("input", () => {
    theme.fontFamily = fontFamilyInput.value;
    saveTheme(theme); applyFontSettings(); refreshLibraryTypographyGeometry(); updateThemeJson();
  });
  editorFontRange.addEventListener("input", () => {
    theme.editorFontSize = parseFloat(editorFontRange.value);
    editorFontOut.textContent = `${theme.editorFontSize}px`;
    saveTheme(theme); applyFontSettings(); updateThemeJson();
  });
  uiFontRange.addEventListener("input", () => {
    theme.uiFontScale = parseInt(uiFontRange.value, 10) / 100;
    uiFontOut.textContent = `${uiFontRange.value}%`;
    saveTheme(theme); applyFontSettings(); refreshLibraryTypographyGeometry(); updateThemeJson();
  });
  const setMenuScale = value => {
    theme.menuScale = normalizePromptPaletteMenuScale(value);
    saveTheme(theme); applyFontSettings(); refreshFontControlsUI(); updateThemeJson();
  };
  menuScaleRange?.addEventListener("input", () => setMenuScale(Number(menuScaleRange.value) / 100));
  settingsRoot.querySelector('[data-act="menuScaleReset"]')?.addEventListener("click", () => setMenuScale(1));
  promptTextColorInput.addEventListener("input", () => {
    theme.promptTextColor = promptTextColorInput.value;
    theme.promptTextColorMode = "custom";
    saveTheme(theme); applyFontSettings(); refreshFontControlsUI(); updateThemeJson();
  });
  el("promptTextColorHex")?.addEventListener("change", event => {
    const value = sanitizeHexColor(event.target.value, resolvedPromptTextColor());
    theme.promptTextColor = value; theme.promptTextColorMode = "custom";
    saveTheme(theme); applyFontSettings(); refreshFontControlsUI(); updateThemeJson();
  });
  settingsRoot.querySelector('[data-act="promptTextColorReset"]')?.addEventListener("click", () => {
    theme.promptTextColorMode = "theme";
    saveTheme(theme); applyFontSettings(); refreshFontControlsUI(); updateThemeJson();
  });
  promptTextColorAuto.addEventListener("change", () => {
    theme.promptTextColorMode = promptTextColorAuto.checked ? "theme" : "custom";
    if (!promptTextColorAuto.checked) theme.promptTextColor = resolvedPromptTextColor();
    saveTheme(theme); applyFontSettings(); refreshFontControlsUI(); updateThemeJson();
  });
  settingsRoot.querySelector('[data-act="fontClear"]').addEventListener("click", () => {
    theme.fontFamily = "";
    fontFamilyInput.value = "";
    saveTheme(theme); applyFontSettings(); refreshLibraryTypographyGeometry(); updateThemeJson();
    setFontStatus("using default fonts");
  });
  settingsRoot.querySelector('[data-act="fontBrowseLocal"]').addEventListener("click", async () => {

    if (typeof window.queryLocalFonts !== "function") {
      setFontStatus("Your browser doesn't support browsing installed fonts (Chrome/Edge only). Type a font name manually \u2014 it must already be installed on your system for the browser to render it.", true);
      return;
    }
    try {
      const fonts = await window.queryLocalFonts();
      const families = Array.from(new Set(fonts.map(f => f.family))).sort();
      if (!families.length) { setFontStatus("no local fonts found", true); return; }
      fontStatus.innerHTML = "";
      fontStatus.className = "wg-status";
      const sel = document.createElement("select");
      sel.className = "wg-theme-select";
      sel.innerHTML = `<option value="">${families.length} installed fonts found \u2014 pick one\u2026</option>` +
        families.map(f => `<option value="${escapeHtml(f)}">${escapeHtml(f)}</option>`).join("");
      sel.addEventListener("change", () => {
        if (!sel.value) return;
        theme.fontFamily = sel.value;
        fontFamilyInput.value = sel.value;
        saveTheme(theme); applyFontSettings(); refreshLibraryTypographyGeometry(); updateThemeJson();
        setFontStatus(`using "${sel.value}"`);
      });
      fontStatus.appendChild(sel);
    } catch (e) {
      setFontStatus("font permission denied or unavailable", true);
    }
  });

  const hueRange = el("hueRange"), hueOut = el("hueOut");
  const satRange = el("satRange"), satOut = el("satOut");
  hueRange.value = theme.hueRotate; hueOut.textContent = theme.hueRotate + "\u00b0";
  satRange.value = theme.saturation; satOut.textContent = theme.saturation + "%";

  const categoryColorSearch = el("categoryColorSearch");
  const categoryCount = el("categoryCount");
  const categoryPresetSelect = el("categoryPresetSelect");
  const categoryPresetStatus = el("categoryPresetStatus");
  const themePackStatus = el("themePackStatus");
  const autocompleteRecentLimit = el("autocompleteRecentLimit");
  const toggleBooruAutocompleteCb = el("toggleBooruAutocomplete");
  const booruAutocompleteMode = el("booruAutocompleteMode");
  const booruAutocompleteMinChars = el("booruAutocompleteMinChars");
  const toggleAutocompletePreviews = el("toggleAutocompletePreviews");
  const toggleLibraryStudioAutocomplete = el("toggleLibraryStudioAutocomplete");
  const booruSourceDatabase = el("booruSourceDatabase");
  const booruSourceCustomWords = el("booruSourceCustomWords");
  const toggleBooruPromptColorsCb = el("toggleBooruPromptColors");
  const relatedTagsModeSelect = el("relatedTagsMode");
  const toggleRelatedTagsAfterAcCb = el("toggleRelatedTagsAfterAc");
  const toggleAnimaArtistFormatting = el("toggleAnimaArtistFormatting");
  const toggleStyleSelectorCb = el("toggleStyleSelector");
  const toggleMossLayoutCb = el("toggleMossLayout");
  const toggleStyleAutocompleteCb = el("toggleStyleAutocomplete");
  const styleAutocompleteModeSelect = el("styleAutocompleteMode");
  const styleModelFilterSelect = el("styleModelFilter");
  const styleMossDialectSelect = el("styleMossDialect");
  const toggleChunkBoundaryCb = el("toggleChunkBoundary");
  const toggleEmptyQuickStartCb = el("toggleEmptyQuickStart");
  const booruColorRoot = el("booruColors");
  let categoryFilter = "";
  let categoryPalettes = loadCategoryPalettes();
  let automaticControlOpen = false;

  function automaticCategoryColor(cat, index = 0, total = 1) {
    const distributed = total > 1 ? (theme.hueRotate + index * (360 / total)) % 360 : (hashStr(cat) % 360 + theme.hueRotate) % 360;
    return categoryColorFromHue(distributed, theme.saturation);
  }

  function setCategoryPresetStatus(message, isError = false) {
    categoryPresetStatus.textContent = message || "";
    categoryPresetStatus.className = `wg-status${isError ? " err" : ""}`;
  }
  function renderCategoryPresetSelect(selected = categoryPresetSelect.value) {
    categoryPalettes = loadCategoryPalettes();
    const names = Object.keys(categoryPalettes).sort((a, b) => a.localeCompare(b));
    categoryPresetSelect.innerHTML = `<option value="">${names.length ? "Choose saved palette…" : "No saved palettes"}</option>` + names.map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join("");
    if (selected && categoryPalettes[selected]) categoryPresetSelect.value = selected;
  }
  async function saveCategoryPalette(defaultName = "Category palette") {
    categoryPalettes = loadCategoryPalettes();
    let name = await dialogPrompt({ title: "Save category palette", message: "Preset name:", defaultValue: defaultName });
    if (!name) return null;
    name = name.trim();
    if (!name) return null;
    if (categoryPalettes[name]) {
      const overwrite = await dialogConfirm({ title: "Replace palette", message: `Replace “${name}”?` });
      if (!overwrite) return null;
    }
    categoryPalettes[name] = categoryPaletteSnapshot(theme);
    saveCategoryPalettes(categoryPalettes);
    renderCategoryPresetSelect(name);
    setCategoryPresetStatus(`Saved “${name}”.`);
    return name;
  }
  function restoreCategoryPalette(name) {
    categoryPalettes = loadCategoryPalettes();
    const saved = categoryPalettes[name];
    if (!saved) return false;
    theme.hueRotate = Math.max(0, Math.min(359, Number(saved.hueRotate) || 0));
    theme.saturation = Math.max(30, Math.min(90, Number(saved.saturation) || 58));
    theme.categoryPins = Object.fromEntries(Object.entries(saved.categoryPins || {}).map(([key, value]) => [key, sanitizeHexColor(value, automaticCategoryColor(key))]));
    if (saved.booruColors && typeof saved.booruColors === "object") {
      theme.booruColors = Object.fromEntries(BOORU_CATEGORY_KEYS.map((key) => [key, sanitizeHexColor(saved.booruColors[key], (theme.booruColors || {})[key] || currentBooruDefaultPalette()[key])]));
      theme.booruColorsCustomized = saved.booruColorsCustomized !== false;
    }
    hueRange.value = theme.hueRotate;
    hueOut.textContent = `${theme.hueRotate}°`;
    satRange.value = theme.saturation;
    satOut.textContent = `${theme.saturation}%`;
    saveTheme(theme);
    renderCatPins();
    renderBooruColors();
    render();
    updateThemeJson();
    setCategoryPresetStatus(`Restored “${name}”.`);
    return true;
  }
  async function prepareAutomaticControls() {
    categoryPalettes = loadCategoryPalettes();
    if (!Object.keys(theme.categoryPins || {}).length) return true;
    const choice = await dialogChoice({
      title: "Custom colors are locked",
      message: "Save a preset before Auto Shift replaces them?",
      choices: [
        { label: "Save & continue", value: "save", primary: true },
        { label: "Continue", value: "continue" },
        { label: "Cancel", value: "cancel" },
      ],
    });
    if (!choice || choice === "cancel") return false;
    if (choice === "save") {
      const name = await saveCategoryPalette(`Before Auto Shift ${Object.keys(categoryPalettes).length + 1}`);
      if (!name) return false;
    }
    theme.categoryPins = {};
    saveTheme(theme);
    renderCatPins();
    render();
    updateThemeJson();
    setCategoryPresetStatus(choice === "save" ? "Saved. Automatic colors enabled." : "Automatic colors enabled.");
    return true;
  }
  async function applyAutomaticControl(kind, value) {
    if (automaticControlOpen) return;
    automaticControlOpen = true;
    const ok = await prepareAutomaticControls();
    automaticControlOpen = false;
    if (!ok) {
      hueRange.value = theme.hueRotate;
      satRange.value = theme.saturation;
      return;
    }
    if (kind === "hue") {
      theme.hueRotate = value;
      hueRange.value = value;
      hueOut.textContent = `${value}°`;
    } else {
      theme.saturation = value;
      satRange.value = value;
      satOut.textContent = `${value}%`;
    }
    saveTheme(theme);
    renderCatPins();
    render();
    updateThemeJson();
  }

  function renderCatPins() {
    const wrap = el("catPins");
    const categories = Array.from(new Set(ctx.state.libraryCache.map(l => categoryOf(l.path)))).sort();
    const visible = categories.filter(cat => cat.toLowerCase().includes(categoryFilter));
    categoryCount.textContent = `${visible.length}/${categories.length}`;
    wrap.innerHTML = "";
    if (!visible.length) {
      wrap.innerHTML = '<div class="wg-empty-state">No matching categories.</div>';
      return;
    }
    visible.forEach((cat, index) => {
      const row = document.createElement("div");
      row.className = "wg-category-row";
      const isPinned = !!theme.categoryPins[cat];
      const current = isPinned ? sanitizeHexColor(theme.categoryPins[cat]) : automaticCategoryColor(cat, index, visible.length);
      row.innerHTML = `
        <div class="wg-category-copy"><strong>${escapeHtml(cat)}</strong><small>${isPinned ? "Custom override" : "Automatic palette"}</small></div>
        <div class="wg-category-controls">
          <button type="button" class="wg-color-chip" style="--chip:${current}" aria-label="Choose color for ${escapeHtml(cat)}"></button>
          <input type="text" class="wg-hex-input" value="${current}" maxlength="7" aria-label="Hex color for ${escapeHtml(cat)}">
          <input type="color" value="${current}" aria-label="Pick color for ${escapeHtml(cat)}">
          <button class="wg-reset-color" title="Use automatic color" ${isPinned ? "" : "disabled"}>Auto</button>
        </div>`;
      const chip = row.querySelector(".wg-color-chip");
      const hex = row.querySelector(".wg-hex-input");
      const picker = row.querySelector('input[type="color"]');
      const reset = row.querySelector(".wg-reset-color");
      const commit = (value) => {
        const safe = sanitizeHexColor(value, current);
        theme.categoryPins[cat] = safe;
        hex.value = safe;
        picker.value = safe;
        chip.style.setProperty("--chip", safe);
        reset.disabled = false;
        row.querySelector("small").textContent = "Custom override";
        saveTheme(theme);
        render();
        updateThemeJson();
      };
      chip.addEventListener("click", () => picker.click());
      picker.addEventListener("input", e => commit(e.target.value));
      hex.addEventListener("change", e => commit(e.target.value));
      hex.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); hex.blur(); } });
      reset.addEventListener("click", () => {
        delete theme.categoryPins[cat];
        saveTheme(theme);
        renderCatPins();
        render();
        updateThemeJson();
      });
      wrap.appendChild(row);
    });
  }

  const BOORU_CATEGORY_KEYS = ["general", "artist", "copyright", "character", "meta", "custom"];
  const BOORU_CATEGORY_LABELS = {
    general: "General", artist: "Artist", copyright: "Copyright / series",
    character: "Character", meta: "Meta", custom: "Custom words",
  };

  function currentBooruContrastSurface() {
    const raw = settingsRoot ? getComputedStyle(settingsRoot).backgroundColor : "";
    const rgb = raw.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    const panel = rgb ? `#${[rgb[1], rgb[2], rgb[3]].map(channel => Number(channel).toString(16).padStart(2, "0")).join("")}` : "";
    return sanitizeHexColor(panel, currentUiSurface());
  }

  function currentBooruDefaultPalette(surface = currentBooruContrastSurface()) {
    return relativeLuminance(surface) > 0.45 ? DEFAULT_BOORU_COLORS_LIGHT : DEFAULT_BOORU_COLORS_DARK;
  }

  function resolvedBooruColors(surface = currentBooruContrastSurface()) {
    const defaults = currentBooruDefaultPalette(surface);
    const saved = theme.booruColors && typeof theme.booruColors === "object" ? theme.booruColors : {};
    const base = theme.booruColorsCustomized ? { ...defaults, ...saved } : { ...defaults };
    return Object.fromEntries(BOORU_CATEGORY_KEYS.map((key) => [
      key, nudgeHexForContrast(sanitizeHexColor(base[key], defaults[key]), surface),
    ]));
  }

  function renderBooruColors() {
    if (!booruColorRoot) return;
    const surface = currentBooruContrastSurface();
    const colors = resolvedBooruColors(surface);
    booruColorRoot.innerHTML = "";
    BOORU_CATEGORY_KEYS.forEach((key) => {
      const row = document.createElement("div");
      row.className = "wg-category-row";
      const value = colors[key];
      const rawSaved = sanitizeHexColor(theme.booruColors?.[key], value);
      const adjusted = nudgeHexForContrast(rawSaved, surface) !== rawSaved;
      row.innerHTML = `
        <div class="wg-category-copy"><strong>${escapeHtml(BOORU_CATEGORY_LABELS[key])}</strong><small>${adjusted ? "Adjusted for contrast" : (theme.booruColorsCustomized ? "Custom override" : "Theme default")}</small></div>
        <div class="wg-category-controls">
          <button type="button" class="wg-color-chip" style="--chip:${value}" aria-label="Choose booru color for ${escapeHtml(BOORU_CATEGORY_LABELS[key])}"></button>
          <input type="text" class="wg-hex-input" value="${value}" maxlength="7" aria-label="Hex color for ${escapeHtml(BOORU_CATEGORY_LABELS[key])}">
          <input type="color" value="${value}" aria-label="Pick color for ${escapeHtml(BOORU_CATEGORY_LABELS[key])}">
        </div>`;
      const chip = row.querySelector(".wg-color-chip");
      const hex = row.querySelector(".wg-hex-input");
      const picker = row.querySelector('input[type="color"]');
      const commit = (rawValue) => {
        const safe = nudgeHexForContrast(sanitizeHexColor(rawValue, value), currentBooruContrastSurface());
        theme.booruColors = { ...(theme.booruColors || {}), [key]: safe };
        theme.booruColorsCustomized = true;
        hex.value = safe;
        picker.value = safe;
        chip.style.setProperty("--chip", safe);
        row.querySelector("small").textContent = safe !== sanitizeHexColor(rawValue, value) ? "Adjusted for contrast" : "Custom override";
        saveTheme(theme);
        render();
        updateThemeJson();
      };
      chip.addEventListener("click", () => picker.click());
      picker.addEventListener("input", e => commit(e.target.value));
      hex.addEventListener("change", e => commit(e.target.value));
      hex.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); hex.blur(); } });
      booruColorRoot.appendChild(row);
    });
    booruColorRoot.dataset.contrast = contrastRatio(colors.general, surface).toFixed(2);
  }

  hueRange.addEventListener("input", () => {
    const value = parseInt(hueRange.value, 10);
    if (Object.keys(theme.categoryPins || {}).length) {
      hueRange.value = theme.hueRotate;
      applyAutomaticControl("hue", value);
      return;
    }
    theme.hueRotate = value;
    hueOut.textContent = `${value}°`;
    saveTheme(theme); renderCatPins(); render(); updateThemeJson();
  });
  satRange.addEventListener("input", () => {
    const value = parseInt(satRange.value, 10);
    if (Object.keys(theme.categoryPins || {}).length) {
      satRange.value = theme.saturation;
      applyAutomaticControl("saturation", value);
      return;
    }
    theme.saturation = value;
    satOut.textContent = `${value}%`;
    saveTheme(theme); renderCatPins(); render(); updateThemeJson();
  });
  settingsRoot.querySelector('[data-act="categoryPresetSave"]').addEventListener("click", () => saveCategoryPalette());
  settingsRoot.querySelector('[data-act="categoryPresetRestore"]').addEventListener("click", () => {
    if (!categoryPresetSelect.value) return setCategoryPresetStatus("Choose a saved palette.", true);
    restoreCategoryPalette(categoryPresetSelect.value);
  });
  settingsRoot.querySelector('[data-act="categoryPresetDelete"]').addEventListener("click", async () => {
    const name = categoryPresetSelect.value;
    if (!name) return setCategoryPresetStatus("Choose a saved palette.", true);
    const ok = await dialogConfirm({ title: "Delete category palette", message: `Delete “${name}”?` });
    if (!ok) return;
    categoryPalettes = loadCategoryPalettes();
    delete categoryPalettes[name];
    saveCategoryPalettes(categoryPalettes);
    renderCategoryPresetSelect();
    setCategoryPresetStatus(`Deleted “${name}”.`);
  });
  renderCategoryPresetSelect();

  categoryColorSearch.addEventListener("input", () => {
    categoryFilter = categoryColorSearch.value.trim().toLowerCase();
    renderCatPins();
  });
  settingsRoot.querySelector('[data-act="categoryAutoPalette"]').addEventListener("click", () => {
    const categories = Array.from(new Set(ctx.state.libraryCache.map(l => categoryOf(l.path)))).sort();
    categories.forEach((cat, index) => { theme.categoryPins[cat] = automaticCategoryColor(cat, index, categories.length); });
    saveTheme(theme); renderCatPins(); render(); updateThemeJson();
    notify("success", "Fixed palette created", `${categories.length} category colors were distributed evenly.`);
  });
  settingsRoot.querySelector('[data-act="categoryResetAll"]').addEventListener("click", async () => {
    const ok = await prepareAutomaticControls();
    if (!ok) return;
    theme.categoryPins = {};
    saveTheme(theme); renderCatPins(); render(); updateThemeJson();
  });
  settingsRoot.querySelector('[data-act="booruColorsReset"]')?.addEventListener("click", () => {
    // Clear overrides instead of retaining a stale per-category snapshot.
    // The resolver will supply the live light/dark defaults from the current surface.
    theme.booruColors = {};
    theme.booruColorsCustomized = false;
    saveTheme(theme);
    renderBooruColors();
    render();
    updateThemeJson();
  });

  function buildThemePack() {
    const colors = allUiThemes()[activeUiThemeName] || BUILTIN_UI_THEMES.Cinder;
    return {
      schema: "comfyui.prompt-palette.theme",
      version: 4,
      name: activeUiThemeName || "Prompt Palette Theme",
      exportedAt: new Date().toISOString(),
      interface: { name: activeUiThemeName, colors: { ...colors } },
      tokens: {
        hueRotate: Number(theme.hueRotate) || 0,
        saturation: Number(theme.saturation) || 58,
        categoryPins: { ...(theme.categoryPins || {}) },
        booruColors: { ...resolvedBooruColors() },
        booruColorsCustomized: !!theme.booruColorsCustomized,
        promptTextColor: sanitizeHexColor(theme.promptTextColor, "#f1eee8"),
        promptTextColorMode: theme.promptTextColorMode === "custom" ? "custom" : "theme",
      },
      typography: {
        fontFamily: theme.fontFamily || "",
        editorFontSize: Number(theme.editorFontSize) || 12.5,
        uiFontScale: Number(theme.uiFontScale) || 1,
        menuScale: normalizePromptPaletteMenuScale(theme.menuScale),
      },
      effects: {
        cornerRadius: Math.max(4, Math.min(18, Number(theme.cornerRadius) || 10)),
      },
      layout: Object.fromEntries(Object.entries(theme).filter(([key]) => key.startsWith("show") || [
        "syntaxInjectorEnabled", "promptHistoryEnabled", "starterPacksEnabled", "booruAutocompleteEnabled",
        "booruAutocompleteMode", "booruAutocompleteMinChars", "booruSourceDatabase", "booruSourceCustomWords", "booruPromptColors", "relatedTagsMode", "relatedTagsAfterAutocomplete", "animaArtistFormatting",
        "styleSelectorEnabled", "mossLayoutEnabled", "styleAutocompleteEnabled", "styleAutocompleteMode", "styleModelFilter", "styleMossDialect",
        "autocompletePreviews", "libraryStudioAutocomplete", "autocompleteRecentLimit", "zenMode", "layoutPreset", "dayTheme", "nightTheme", "toolbarMode", "toolbarScale", "toolbarSize", "toolbarOrder", "statusBarMode",
        "workspaceSnapGrid", "fieldEditorColumns", "fieldEditorMinHeight", "fieldColorTarget",
      ].includes(key))),
    };
  }

  function setThemePackStatus(message, isError = false) {
    themePackStatus.textContent = message || "";
    themePackStatus.className = `wg-status${isError ? " err" : ""}`;
  }

  function parseThemePack(parsed) {
    if (!parsed || typeof parsed !== "object") throw new Error("Theme file is empty or invalid.");
    if (parsed.schema === "comfyui.prompt-palette.theme") {
      if (Number(parsed.version) > 4) throw new Error(`Theme schema v${parsed.version} is newer than this build supports.`);
      return parsed;
    }

    if (parsed.colors || UI_THEME_KEYS.some(([key]) => parsed[key])) {
      return {
        schema: "comfyui.prompt-palette.theme", version: 4,
        name: parsed.name || "Imported theme",
        interface: { name: parsed.name || "Imported theme", colors: parsed.colors || parsed },
      };
    }

    return {
      schema: "comfyui.prompt-palette.theme", version: 4,
      name: parsed.name || "Imported Prompt Palette preferences",
      tokens: parsed,
      typography: parsed,
      effects: parsed,
      layout: parsed,
    };
  }

  function applyThemePack(rawPack) {
    const pack = parseThemePack(rawPack);
    if (pack.interface?.colors) {
      const nameBase = String(pack.interface.name || pack.name || "Imported theme").trim() || "Imported theme";
      let name = nameBase;
      let suffix = 2;
      while (allUiThemes()[name]) name = `${nameBase} ${suffix++}`;
      const colors = {};
      UI_THEME_KEYS.forEach(([key]) => { colors[key] = sanitizeHexColor(pack.interface.colors[key], BUILTIN_UI_THEMES.Cinder[key]); });
      customUiThemes[name] = colors;
      saveUiThemes(customUiThemes);
      activeUiThemeName = name;
      activeThemePackId = "custom";
      saveActiveUiThemeName(name);
    }
    if (pack.tokens) {
      if (Number.isFinite(Number(pack.tokens.hueRotate))) theme.hueRotate = Math.max(0, Math.min(359, Number(pack.tokens.hueRotate)));
      if (Number.isFinite(Number(pack.tokens.saturation))) theme.saturation = Math.max(30, Math.min(90, Number(pack.tokens.saturation)));
      if (pack.tokens.categoryPins && typeof pack.tokens.categoryPins === "object") {
        theme.categoryPins = Object.fromEntries(Object.entries(pack.tokens.categoryPins).map(([key, value]) => [key, sanitizeHexColor(value, automaticCategoryColor(key))]));
      }
      if (pack.tokens.booruColors && typeof pack.tokens.booruColors === "object") {
        const defaults = currentBooruDefaultPalette();
        theme.booruColors = Object.fromEntries(BOORU_CATEGORY_KEYS.map((key) => [key, sanitizeHexColor(pack.tokens.booruColors[key], defaults[key])]));
        theme.booruColorsCustomized = pack.tokens.booruColorsCustomized !== false;
      }
      if (pack.tokens.promptTextColor) theme.promptTextColor = sanitizeHexColor(pack.tokens.promptTextColor, theme.promptTextColor);
      if (["theme", "custom"].includes(pack.tokens.promptTextColorMode)) theme.promptTextColorMode = pack.tokens.promptTextColorMode;
    }
    if (pack.typography) {
      if (typeof pack.typography.fontFamily === "string") theme.fontFamily = pack.typography.fontFamily.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 120);
      if (Number.isFinite(Number(pack.typography.editorFontSize))) theme.editorFontSize = Math.max(10, Math.min(64, Number(pack.typography.editorFontSize)));
      if (Number.isFinite(Number(pack.typography.uiFontScale))) theme.uiFontScale = Math.max(.8, Math.min(2, Number(pack.typography.uiFontScale)));
      if (Object.hasOwn(pack.typography, "menuScale")) theme.menuScale = normalizePromptPaletteMenuScale(pack.typography.menuScale);
    }
    if (pack.effects && typeof pack.effects === "object") {
      // Older v4 theme exports may contain surfaceStyle/atmosphere fields.
      // They are intentionally ignored; v2 now uses one consistent surface treatment.
      if (Number.isFinite(Number(pack.effects.cornerRadius))) theme.cornerRadius = Math.max(4, Math.min(18, Number(pack.effects.cornerRadius)));
    }
    const wasShowingIo = theme.showIoBtn !== false;
    if (pack.layout && typeof pack.layout === "object") {
      const defaults = defaultTheme();
      for (const [key, value] of Object.entries(pack.layout)) {
        if (key === "toolbarOrder" && Array.isArray(value)) { theme.toolbarOrder = value.filter(item => typeof item === "string"); continue; }
        if (!(key in defaults) || !["boolean", "string", "number"].includes(typeof value)) continue;
        if (key === "booruAutocompleteMode") {
          theme[key] = ["auto", "onDemand", "off"].includes(value) ? value : "off";
        } else if (key === "relatedTagsMode") {
          theme[key] = ["click", "modifier", "manual", "disabled"].includes(value) ? value : "click";
        } else if (key === "styleAutocompleteMode") {
          theme[key] = ["auto", "onDemand", "off"].includes(value) ? value : "off";
        } else if (key === "styleModelFilter") {
          theme[key] = ["auto", "both", "krea2", "moss"].includes(value) ? value : "auto";
        } else if (key === "styleMossDialect") {
          theme[key] = ["caption", "tags", "layout"].includes(value) ? value : "caption";
        } else if (key === "autocompleteRecentLimit") {
          theme[key] = Math.max(5, Math.min(10, Math.round(Number(value) || 5)));
        } else if (key === "booruAutocompleteMinChars") {
          theme[key] = Math.max(1, Math.min(12, Math.round(Number(value) || 2)));
        } else if (key === "layoutPreset") {
          theme[key] = ["minimal", "balanced", "studio", "custom"].includes(value) ? value : "custom";
        } else {
          theme[key] = value;
        }
      }
      const legacyKeys = TOOLBAR_BUTTONS
        .map(([, key]) => key)
        .filter((key) => !["showImportImageBtn", "showLorasBtn", "showGenerationsBtn", "showRefineBtn", "showIoBtn", "showZenBtn"].includes(key));
      const legacyPackAllOff = legacyKeys.every((key) => pack.layout[key] === false);
      if (!Object.hasOwn(pack.layout, "showGenerationsBtn") && (pack.layout.layoutPreset === "minimal" || legacyPackAllOff)) theme.showGenerationsBtn = false;
      if (!Object.hasOwn(pack.layout, "showRefineBtn") && (pack.layout.layoutPreset === "minimal" || legacyPackAllOff)) theme.showRefineBtn = false;
      if (!Object.hasOwn(pack.layout, "showZenBtn") && (pack.layout.layoutPreset === "minimal" || legacyPackAllOff)) theme.showZenBtn = false;
      if (!Object.hasOwn(pack.layout, "showIoBtn") && legacyPackAllOff) theme.showIoBtn = false;
    }
    if (wasShowingIo && theme.showIoBtn === false) root.dispatchEvent(new Event("pp-io-rail-hide"));
    if (pack.layout && Object.hasOwn(pack.layout, "toolbarSize") && !Object.hasOwn(pack.layout, "toolbarScale")) {
      Object.assign(theme, normalizeToolbarPreferences({ ...theme, toolbarScale: undefined }));
    } else Object.assign(theme, normalizeToolbarPreferences(theme));
    saveTheme(theme);
    hueRange.value = theme.hueRotate; hueOut.textContent = `${theme.hueRotate}°`;
    satRange.value = theme.saturation; satOut.textContent = `${theme.saturation}%`;
    refreshFontControlsUI();
    applyFontSettings();
    refreshLibraryTypographyGeometry();
    applyUiTheme();
    refreshUiThemeUI();
    applyToolbarSettings();
    refreshToolbarSettingsUI();
    applyStarterPacksSetting();
    applyPowerToolSettings();
    applyZenMode();
    renderCatPins();
    renderBooruColors();
    render();
    updateThemeJson();
    return pack;
  }

  function updateThemeJson() {
    el("themeJson").value = JSON.stringify(buildThemePack(), null, 2);
  }
  settingsRoot.querySelector('[data-act="copyTheme"]').addEventListener("click", async (e) => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(buildThemePack(), null, 2));
      setThemePackStatus("Theme pack copied to clipboard.");
    } catch { setThemePackStatus("Clipboard permission was denied.", true); }
  });
  settingsRoot.querySelector('[data-act="pasteTheme"]').addEventListener("click", async () => {
    try {
      const parsed = JSON.parse(await navigator.clipboard.readText());
      const pack = applyThemePack(parsed);
      setThemePackStatus(`Imported “${pack.name || "theme"}” from the clipboard.`);
    } catch (error) { setThemePackStatus(error?.message || "Clipboard does not contain a valid Prompt Palette theme.", true); }
  });
  settingsRoot.querySelector('[data-act="resetTheme"]').addEventListener("click", async () => {
    const ok = await dialogConfirm({ title: "Reset Prompt Palette", message: "Reset appearance, layout, category colors, typography, and optional power tools to defaults?" });
    if (!ok) return;
    Object.assign(theme, defaultTheme());
    ctx.state.powerTools = replacePowerToolPreferences({});
    if (node?.properties && Object.prototype.hasOwnProperty.call(node.properties, "prompt_palette_ui_theme")) {
      delete node.properties.prompt_palette_ui_theme;
    }
    activeUiThemeName = "Cinder";
    activeThemePackId = primaryPackForTheme(activeUiThemeName)?.id || "all";
    saveActiveUiThemeName(activeUiThemeName);
    saveTheme(theme);
    hueRange.value = 0; hueOut.textContent = "0°";
    satRange.value = 58; satOut.textContent = "58%";
    refreshFontControlsUI(); applyFontSettings(); refreshLibraryTypographyGeometry(); applyUiTheme(); refreshUiThemeUI();
    applyToolbarSettings(); refreshToolbarSettingsUI(); applyStarterPacksSetting(); applyPowerToolSettings({ refreshPreview: true }); applyZenMode(); renderCatPins(); renderBooruColors(); render(); updateThemeJson();
    setThemePackStatus("Preferences reset to Cinder.");
  });

  const uiThemeGallery = el("uiThemeGallery");
  const uiThemeSwatches = el("uiThemeSwatches");
  const uiThemeStatus = el("uiThemeStatus");
  const uiThemeActiveName = el("uiThemeActiveName");
  const uiThemeActivePack = el("uiThemeActivePack");
  const uiThemePackStrip = el("uiThemePackStrip");
  const uiThemeCount = el("uiThemeCount");
  const cornerRadiusRange = el("cornerRadiusRange");
  const cornerRadiusOut = el("cornerRadiusOut");
  const helpSearch = el("helpSearch");
  const helpResults = el("helpResults");

  function applyUiTheme({ skipRender = false } = {}) {
    const t = allUiThemes()[effectiveUiThemeName()] || BUILTIN_UI_THEMES.Cinder;
    const effects = promptPaletteEffectSettings(theme);
    const typography = currentTypography();
    clearLegacyPromptPaletteGlobalTheme();
    applyPromptPaletteThemeScope(root, t, typography, effects);
    if (settingsRoot !== root) applyPromptPaletteThemeScope(settingsRoot, t, typography, effects);

    applyPromptPaletteNodeChrome(node, t);
    highlight.scrollTop = textarea.scrollTop;
    highlight.scrollLeft = textarea.scrollLeft;
    if (isSettingsOpen()) refreshFontControlsUI();
    else settingsUiDirty = true;
    if (typeof updateDayNightIcon === "function") updateDayNightIcon();
    if (!skipRender) {
      if (isSettingsOpen() && typeof renderCatPins === "function") renderCatPins();
      else if (typeof renderCatPins === "function") settingsUiDirty = true;
      if (typeof render === "function") render();
    }
  }
  function setUiThemeStatus(msg, isErr) {
    uiThemeStatus.textContent = msg || "";
    uiThemeStatus.className = "wg-status" + (isErr ? " err" : "");
  }
  function primaryPackForTheme(name) {
    return THEME_PACKS.find((pack) => pack.themes.includes(name)) || null;
  }
  function themeTone(colors) {
    const raw = sanitizeHexColor(colors?.bg, BUILTIN_UI_THEMES.Cinder.bg).slice(1);
    const rgb = [0, 2, 4].map((offset) => parseInt(raw.slice(offset, offset + 2), 16) / 255);
    const linear = rgb.map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    const luminance = 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
    return luminance > 0.42 ? "Light" : "Dark";
  }
  function packAccent(pack, themes) {
    const first = (pack?.themes || []).map((name) => themes[name]).find(Boolean);
    return sanitizeHexColor(first?.accent, BUILTIN_UI_THEMES.Cinder.accent);
  }

  let activeThemePackId = primaryPackForTheme(activeUiThemeName)?.id || (customUiThemes[activeUiThemeName] ? "custom" : "all");

  function renderThemePackStrip() {
    if (!uiThemePackStrip) return;
    const themes = allUiThemes();
    const packs = [{ id: "all", name: "All themes", tone: "Browse", description: "Every built-in palette.", themes: Object.keys(BUILTIN_UI_THEMES) }, ...THEME_PACKS];
    if (Object.keys(customUiThemes).length) packs.push({ id: "custom", name: "My Themes", tone: "Custom", description: "Your editable palette copies.", themes: Object.keys(customUiThemes) });
    const allAccent = themes[activeUiThemeName]?.accent || BUILTIN_UI_THEMES.Cinder.accent;
    const packKey = packs.map((pack) => `${pack.id}:${(pack.themes || []).filter((name) => themes[name]).length}`).join("\0");
    if (uiThemePackStrip.dataset.packKey === packKey) {
      for (const button of uiThemePackStrip.querySelectorAll("[data-theme-pack]")) {
        const active = button.dataset.themePack === activeThemePackId;
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", String(active));
        if (button.dataset.themePack === "all") button.style.setProperty("--pack-accent", allAccent);
      }
      return;
    }
    uiThemePackStrip.dataset.packKey = packKey;
    uiThemePackStrip.innerHTML = "";
    if (uiThemeCount) uiThemeCount.textContent = `${Object.keys(BUILTIN_UI_THEMES).length} palettes`;
    for (const pack of packs) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `wg-theme-pack-card${pack.id === activeThemePackId ? " active" : ""}`;
      button.dataset.themePack = pack.id;
      button.setAttribute("aria-pressed", String(pack.id === activeThemePackId));
      button.title = pack.description;
      const count = (pack.themes || []).filter((name) => themes[name]).length;
      button.style.setProperty("--pack-accent", pack.id === "all" ? allAccent : packAccent(pack, themes));
      button.innerHTML = `<span class="wg-theme-pack-dot" aria-hidden="true"></span><span class="wg-theme-pack-copy"><strong>${escapeHtml(pack.name)}</strong><small>${escapeHtml(pack.tone)} · ${count}</small></span>`;
      uiThemePackStrip.appendChild(button);
    }
  }

  function selectUiTheme(name, { preservePack = false } = {}) {
    const normalized = normalizeUiThemeName(String(name || ""));
    if (!allUiThemes()[normalized]) return false;
    const hadNodeOverride = !!(node?.properties && Object.prototype.hasOwnProperty.call(node.properties, "prompt_palette_ui_theme"));
    if (hadNodeOverride) delete node.properties.prompt_palette_ui_theme;
    if (!preservePack) activeThemePackId = primaryPackForTheme(normalized)?.id || (customUiThemes[normalized] ? "custom" : activeThemePackId);
    if (normalized === activeUiThemeName) {
      if (hadNodeOverride) applyUiTheme();
      if (isSettingsOpen()) refreshUiThemeUI();
      else settingsUiDirty = true;
      return true;
    }
    activeUiThemeName = normalized;
    suppressLocalAppearanceSync = true;
    try {
      saveActiveUiThemeName(normalized);
    } finally {
      suppressLocalAppearanceSync = false;
    }
    applyUiTheme();
    if (isSettingsOpen()) refreshUiThemeUI();
    else settingsUiDirty = true;
    return true;
  }

  function galleryThemeNames() {
    if (activeThemePackId === "custom") return Object.keys(customUiThemes).sort((a, b) => a.localeCompare(b));
    if (activeThemePackId === "all") return THEME_PACKS.flatMap((pack) => pack.themes).filter((name, index, list) => list.indexOf(name) === index && allUiThemes()[name]);
    const pack = THEME_PACKS.find((entry) => entry.id === activeThemePackId);
    return (pack?.themes || []).filter((name) => allUiThemes()[name]);
  }

  function renderUiThemeGallery() {
    const themes = allUiThemes();
    const names = galleryThemeNames();
    if (!names.length) {
      delete uiThemeGallery.dataset.galleryKey;
      uiThemeGallery.innerHTML = '<div class="wg-empty-state">No palettes in this collection yet.</div>';
      return;
    }
    const galleryKey = names.map((name) => {
      if (isBuiltinUiTheme(name)) return name;
      const c = themes[name] || {};
      return `${name}:${c.bg}:${c["panel-bg"]}:${c.surface}:${c.border}:${c.accent}:${c.text}`;
    }).join("\0");
    const currentThemeName = effectiveUiThemeName();
    if (uiThemeGallery.dataset.galleryKey === galleryKey) {
      for (const button of uiThemeGallery.querySelectorAll("[data-theme-name]")) {
        const active = button.dataset.themeName === currentThemeName;
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", String(active));
      }
      return;
    }
    uiThemeGallery.dataset.galleryKey = galleryKey;
    uiThemeGallery.innerHTML = "";
    names.forEach((name) => {
      const colors = themes[name];
      const pack = primaryPackForTheme(name);
      const button = document.createElement("button");
      button.type = "button";
      button.className = `wg-theme-gallery-card${name === currentThemeName ? " active" : ""}`;
      button.dataset.themeName = name;
      button.setAttribute("aria-pressed", String(name === currentThemeName));
      button.setAttribute("aria-label", `Use ${name} interface theme`);
      button.title = `Use ${name}${isBuiltinUiTheme(name) ? "" : " custom theme"}`;
      button.style.setProperty("--theme-bg", sanitizeHexColor(colors.bg, BUILTIN_UI_THEMES.Cinder.bg));
      button.style.setProperty("--theme-panel", sanitizeHexColor(colors["panel-bg"], BUILTIN_UI_THEMES.Cinder["panel-bg"]));
      button.style.setProperty("--theme-surface", sanitizeHexColor(colors.surface, BUILTIN_UI_THEMES.Cinder.surface));
      button.style.setProperty("--theme-border", sanitizeHexColor(colors.border, BUILTIN_UI_THEMES.Cinder.border));
      button.style.setProperty("--theme-accent", sanitizeHexColor(colors.accent, BUILTIN_UI_THEMES.Cinder.accent));
      button.style.setProperty("--theme-text", sanitizeHexColor(colors.text, BUILTIN_UI_THEMES.Cinder.text));
      const collection = pack?.name || (customUiThemes[name] ? "My Themes" : "Theme");
      button.innerHTML = `
        <span class="wg-theme-card-preview" aria-hidden="true">
          <span class="wg-theme-card-top"><i></i><i></i><i></i></span>
          <span class="wg-theme-card-body"><i class="wg-theme-card-side"></i><span><i></i><i></i></span></span>
        </span>
        <span class="wg-theme-gallery-copy"><strong>${escapeHtml(name)}</strong><small>${escapeHtml(collection)} · ${themeTone(colors)}</small></span>`;
      uiThemeGallery.appendChild(button);
    });
  }

  // Delegation survives gallery re-renders and keeps ComfyUI's canvas handlers out of theme clicks.
  uiThemeGallery.addEventListener("pointerdown", (event) => event.stopPropagation());
  uiThemeGallery.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-theme-name]");
    if (!button || !uiThemeGallery.contains(button)) return;
    event.preventDefault();
    event.stopPropagation();
    selectUiTheme(button.dataset.themeName, { preservePack: true });
  });

  uiThemePackStrip?.addEventListener("pointerdown", (event) => event.stopPropagation());
  uiThemePackStrip?.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-theme-pack]");
    if (!button || !uiThemePackStrip.contains(button)) return;
    event.preventDefault();
    event.stopPropagation();
    activeThemePackId = button.dataset.themePack || "all";
    renderThemePackStrip();
    renderUiThemeGallery();
  });

  function refreshAppearanceControlsUI() {
    if (cornerRadiusRange) cornerRadiusRange.value = String(Math.round(Number(theme.cornerRadius ?? 10)));
    if (cornerRadiusOut) cornerRadiusOut.textContent = `${Math.round(Number(theme.cornerRadius ?? 10))}px`;
  }
  function applyCornerRadiusEffects() {
    const effects = promptPaletteEffectSettings(theme);
    applyPromptPaletteThemeScope(root, {}, {}, effects);
    if (settingsRoot !== root) applyPromptPaletteThemeScope(settingsRoot, {}, {}, effects);
  }
  cornerRadiusRange?.addEventListener("input", () => {
    const value = Math.max(4, Math.min(18, parseInt(cornerRadiusRange.value, 10) || 10));
    if (cornerRadiusOut) cornerRadiusOut.textContent = `${value}px`;
    theme.cornerRadius = value;
    saveTheme(theme);
    applyCornerRadiusEffects();
    updateThemeJson();
  });
  function updateUiThemePreview() {
    const displayName = effectiveUiThemeName();
    const t = allUiThemes()[displayName] || BUILTIN_UI_THEMES.Cinder;
    if (uiThemeActiveName) uiThemeActiveName.textContent = displayName;
    if (uiThemeActivePack) {
      const pack = primaryPackForTheme(displayName);
      uiThemeActivePack.textContent = pack ? `${pack.name} · ${themeTone(t)}` : `My Themes · ${themeTone(t)}`;
    }
  }
  function renderUiThemeSwatches() {
    const t = allUiThemes()[activeUiThemeName] || BUILTIN_UI_THEMES.Cinder;
    const locked = isBuiltinUiTheme(activeUiThemeName);
    uiThemeSwatches.innerHTML = "";
    UI_THEME_KEYS.forEach(([key, label]) => {
      const item = document.createElement("label");
      item.className = "wg-swatch-item";
      const title = document.createElement("span");
      title.className = "wg-swatch-label";
      title.textContent = label;
      const controls = document.createElement("span");
      controls.className = "wg-swatch-controls";
      const hex = document.createElement("input");
      hex.type = "text";
      hex.className = "wg-swatch-hex";
      hex.maxLength = 7;
      hex.value = sanitizeHexColor(t[key], BUILTIN_UI_THEMES.Cinder[key]);
      hex.disabled = locked;
      hex.setAttribute("aria-label", `${label} hex color`);
      const input = document.createElement("input");
      input.type = "color";
      input.value = hex.value;
      input.disabled = locked;
      input.setAttribute("aria-label", `${label} color`);
      const commit = (value) => {
        if (locked) return;
        const safe = sanitizeHexColor(value, customUiThemes[activeUiThemeName][key]);
        customUiThemes[activeUiThemeName][key] = safe;
        hex.value = safe;
        input.value = safe;
        saveUiThemes(customUiThemes);
        applyUiTheme();
        updateUiThemePreview();
        updateThemeJson();
      };
      input.addEventListener("input", e => commit(e.target.value));
      hex.addEventListener("change", e => commit(e.target.value));
      controls.append(hex, input);
      item.append(title, controls);
      uiThemeSwatches.appendChild(item);
    });
    updateUiThemePreview();
    const textContrast = contrastRatio(
      sanitizeHexColor(t.text, BUILTIN_UI_THEMES.Cinder.text),
      sanitizeHexColor(t.surface, BUILTIN_UI_THEMES.Cinder.surface),
    );
    const contrastGrade = textContrast >= 7 ? "AAA" : textContrast >= 4.5 ? "AA" : "low contrast";
    const baseStatus = locked ? "Built-in theme — duplicate it to unlock every color." : "Custom theme — changes are saved live.";
    setUiThemeStatus(`${baseStatus} Text contrast ${textContrast.toFixed(1)}:1 (${contrastGrade}).`, textContrast < 4.5);
  }

  function refreshUiThemeUI() { renderThemePackStrip(); renderUiThemeGallery(); renderUiThemeSwatches(); refreshDayNightSelects(); refreshAppearanceControlsUI(); renderBooruColors(); updateThemeJson(); }

  function renderHelpResults() {
    const items = searchPromptPaletteHelp(helpSearch?.value || "");
    helpResults.innerHTML = "";
    if (!items.length) {
      helpResults.innerHTML = '<div class="wg-empty-state">No guide topic matches that search.</div>';
      return;
    }
    items.forEach((item, index) => {
      const details = document.createElement("details");
      details.className = "wg-help-item";
      details.open = !!helpSearch?.value.trim() && index === 0;
      const summary = document.createElement("summary");
      summary.textContent = item.title;
      const body = document.createElement("p");
      body.textContent = item.body;
      details.append(summary, body);
      helpResults.appendChild(details);
    });
  }
  helpSearch.addEventListener("input", renderHelpResults);

  const toolbarSeedExtra = el("seedbar");
  const dayNightBtn = el("dayNightBtn");
  const toggleSeedControlsCb = el("toggleSeedControls");
  const toggleSeedFortuneCb = el("toggleSeedFortune");
  const fieldEditorControls = [...settingsRoot.querySelectorAll("[data-field-preference]")];
  const toggleDayNightBtnCb = el("toggleDayNightBtn");
  const toggleSyntaxInjectorCb = el("toggleSyntaxInjector");
  const togglePromptHistoryCb = el("togglePromptHistory");
  const toggleStarterPacksCb = el("toggleStarterPacks");
  const dayThemeSelect = el("dayThemeSelect");
  const nightThemeSelect = el("nightThemeSelect");

  const TOOLBAR_BTN_TOGGLES = TOOLBAR_BUTTONS.map(([name, key, toggle]) => [el(name), key, el(toggle)]);

  const zenBtn = el("zenBtn");
  const toggleZenModeCb = el("toggleZenMode");
  const TOOLBAR_KEYS = TOOLBAR_BTN_TOGGLES.map(([, key]) => key);
  const LAYOUT_PRESETS = {
    minimal: {
      showGalleryBtn: true, showLorasBtn: false, showGenerationsBtn: false, showEditBtn: false, showImportImageBtn: false, showRecipesBtn: false, showStashBtn: false, showSlotsBtn: false,
      showRefreshBtn: false, showUndoBtn: false, showRedoBtn: false, showResolveBtn: true, showRefineBtn: false,
      showCopyBtn: true, showClearBtn: false, showIoBtn: true, showZenBtn: false, showSeedControls: false, seedFortuneEnabled: false, showDayNightBtn: false,
      syntaxInjectorEnabled: false,
    },
    balanced: {
      showGalleryBtn: true, showLorasBtn: true, showGenerationsBtn: true, showEditBtn: true, showImportImageBtn: true, showRecipesBtn: true, showStashBtn: true, showSlotsBtn: true,
      showRefreshBtn: true, showUndoBtn: true, showRedoBtn: true, showResolveBtn: true, showRefineBtn: true,
      showCopyBtn: true, showClearBtn: true, showIoBtn: true, showZenBtn: true, showSeedControls: false, seedFortuneEnabled: true, showDayNightBtn: true,
      syntaxInjectorEnabled: true,
    },
    studio: {
      showGalleryBtn: true, showLorasBtn: true, showGenerationsBtn: true, showEditBtn: true, showImportImageBtn: true, showRecipesBtn: true, showStashBtn: true, showSlotsBtn: true,
      showRefreshBtn: true, showUndoBtn: true, showRedoBtn: true, showResolveBtn: true, showRefineBtn: true,
      showCopyBtn: true, showClearBtn: true, showIoBtn: true, showZenBtn: true, showSeedControls: true, seedFortuneEnabled: true, showDayNightBtn: true,
      syntaxInjectorEnabled: true,
    },
  };

  function applyZenMode() {
    const on = !!theme.zenMode;
    root.classList.toggle("wg-zen", on);
    if (zenBtn) {
      zenBtn.classList.toggle("active", on);
      zenBtn.title = on ? "Exit Zen mode" : "Enter Zen mode";
    }
    if (toggleZenModeCb) toggleZenModeCb.checked = on;
    if (on) {
      node._wgCloseIoRail?.({ force: true });
      node._ppLoraSidecar?.close();
      node._ppStyleSelector?.close();
      closeAllPowerPopups();
      closeStash();
      closePickerDrawer();
      closeEditDrawer();
      if (resolvedView.classList.contains("on")) {
        resolvedView.classList.remove("on");
        editorReal.classList.remove("hidden");
        btnResolve.classList.remove("on");
        setToolbarLabel(btnResolve, "Preview result");
        btnResolve.setAttribute("aria-pressed", "false");
        btnResolve.setAttribute("aria-label", "Preview resolved prompt");
        btnResolve.title = "Preview the wildcard-resolved result without changing your draft";
      }
    }
  }
  function setLayoutPreset(name) {
    const preset = LAYOUT_PRESETS[name];
    if (!preset) return;
    const hidingIo = preset.showIoBtn === false && theme.showIoBtn !== false;
    Object.assign(theme, preset, { layoutPreset: name, zenMode: false });
    if (hidingIo) root.dispatchEvent(new Event("pp-io-rail-hide"));
    saveTheme(theme);
    applyToolbarSettings();
    refreshToolbarSettingsUI();
    applyStarterPacksSetting();
    applyZenMode();
    updateThemeJson();
  }
  function markLayoutCustom() {
    if (theme.layoutPreset !== "custom") {
      theme.layoutPreset = "custom";
      settingsRoot.querySelectorAll("[data-layout-preset]").forEach(button => button.classList.remove("active"));
    }
  }
  function applyToolbarSettings() {
    // Seed controls live behind the toolbar Seed module; the panel itself never takes a row.
    const seedPanelBtn = el("btnSeedPanel");
    if (seedPanelBtn) seedPanelBtn.hidden = !theme.showSeedControls;
    if (!theme.showSeedControls) root.dispatchEvent(new Event("pp-seed-panel-close"));
    const fortuneChip = toolbarSeedExtra?.querySelector('[data-el="seedFortuneBadge"]');
    if (fortuneChip) {
      fortuneChip.hidden = theme.seedFortuneEnabled === false;
    }
    const wheelBtn = toolbarSeedExtra?.querySelector('[data-act="seedOpenWheel"]');
    if (wheelBtn) {
      wheelBtn.hidden = theme.seedFortuneEnabled === false;
    }
    if (dayNightBtn) dayNightBtn.toggleAttribute("data-toolbar-hidden", !theme.showDayNightBtn);
    applyToolbarVisibility(root, theme, settingsRoot);
    settingsRoot.querySelectorAll("[data-layout-preset]").forEach(button => {
      button.classList.toggle("active", button.dataset.layoutPreset === theme.layoutPreset);
    });
  }
  function refreshToolbarSettingsUI() {
    if (toggleAutocompletePreviews) toggleAutocompletePreviews.checked = theme.autocompletePreviews !== false;
    if (toggleLibraryStudioAutocomplete) toggleLibraryStudioAutocomplete.checked = theme.libraryStudioAutocomplete === true;
    if (toggleSeedControlsCb) toggleSeedControlsCb.checked = !!theme.showSeedControls;
    if (toggleSeedFortuneCb) toggleSeedFortuneCb.checked = theme.seedFortuneEnabled !== false;
    const fieldPreferences = normalizeFieldEditorPreferences(theme);
    for (const control of fieldEditorControls) {
      const value = fieldPreferences[control.dataset.fieldPreference];
      if (control.type === "checkbox") control.checked = value;
      else control.value = String(value);
    }
    toggleDayNightBtnCb.checked = !!theme.showDayNightBtn;
    toggleSyntaxInjectorCb.checked = theme.syntaxInjectorEnabled !== false;
    togglePromptHistoryCb.checked = theme.promptHistoryEnabled !== false;
    toggleStarterPacksCb.checked = theme.starterPacksEnabled !== false;
    autocompleteRecentLimit.value = String(Math.max(5, Math.min(10, Math.round(Number(theme.autocompleteRecentLimit) || 5))));
    toggleBooruAutocompleteCb.checked = theme.booruAutocompleteEnabled === true;
    booruAutocompleteMode.value = ["auto", "onDemand", "off"].includes(theme.booruAutocompleteMode) ? theme.booruAutocompleteMode : "off";
    booruAutocompleteMinChars.value = Math.max(1, Math.min(12, Number(theme.booruAutocompleteMinChars) || 2));
    booruSourceDatabase.checked = theme.booruSourceDatabase !== false;
    booruSourceCustomWords.checked = theme.booruSourceCustomWords !== false;
    toggleBooruPromptColorsCb.checked = theme.booruPromptColors !== false;
    if (relatedTagsModeSelect) relatedTagsModeSelect.value = ["click", "modifier", "manual", "disabled"].includes(theme.relatedTagsMode) ? theme.relatedTagsMode : "click";
    if (toggleRelatedTagsAfterAcCb) {
      toggleRelatedTagsAfterAcCb.checked = theme.relatedTagsAfterAutocomplete === true;
      toggleRelatedTagsAfterAcCb.disabled = theme.relatedTagsMode === "disabled";
    }
    toggleAnimaArtistFormatting.checked = theme.animaArtistFormatting === true;
    if (toggleStyleSelectorCb) toggleStyleSelectorCb.checked = theme.styleSelectorEnabled === true;
    if (toggleMossLayoutCb) toggleMossLayoutCb.checked = theme.mossLayoutEnabled === true;
    if (toggleStyleAutocompleteCb) toggleStyleAutocompleteCb.checked = theme.styleAutocompleteEnabled === true;
    if (styleAutocompleteModeSelect) styleAutocompleteModeSelect.value = ["auto", "onDemand", "off"].includes(theme.styleAutocompleteMode) ? theme.styleAutocompleteMode : "off";
    if (styleModelFilterSelect) styleModelFilterSelect.value = ["auto", "both", "krea2", "moss"].includes(theme.styleModelFilter) ? theme.styleModelFilter : "auto";
    if (styleMossDialectSelect) styleMossDialectSelect.value = ["caption", "tags", "layout"].includes(theme.styleMossDialect) ? theme.styleMossDialect : "caption";
    if (toggleChunkBoundaryCb) toggleChunkBoundaryCb.checked = theme.chunkBoundaryIndicator === true;
    if (toggleEmptyQuickStartCb) toggleEmptyQuickStartCb.checked = theme.emptyQuickStartEnabled !== false;
    if (toggleZenModeCb) toggleZenModeCb.checked = !!theme.zenMode;
    TOOLBAR_BTN_TOGGLES.forEach(([, key, cb]) => {
      if (cb) cb.checked = theme[key] !== false;
    });
    settingsRoot.querySelectorAll("[data-layout-preset]").forEach(button => {
      button.classList.toggle("active", button.dataset.layoutPreset === theme.layoutPreset);
    });
  }
  function applyStarterPacksSetting() {
    const enabled = theme.starterPacksEnabled !== false;
    const starterTab = root.querySelector('[data-library-tab="starter"]');
    const starterPanel = root.querySelector('[data-library-panel="starter"]');
    const librarySubtitle = el("librarySubtitle");
    if (starterTab) {
      starterTab.hidden = !enabled;
      starterTab.setAttribute("aria-hidden", String(!enabled));
      if (!enabled) starterTab.tabIndex = -1;
    }
    if (librarySubtitle) {
      librarySubtitle.textContent = enabled
        ? "Model-ready starters, syntax examples, and your wildcard-backed library."
        : "Your wildcard-backed library.";
    }
    if (!enabled) {
      ctx.state.starterAutocompleteRows = [];
      starterPackController.setActive(false);
      activateLibraryTab("personal");
    } else {
      prepareStarterPacks();
      if (starterPanel && ctx.state.activeLibraryTab === "starter") starterPackController.activate();
    }
    libraryButton.title = enabled ? "Prompt Library — Starter Packs and My Library" : "Prompt Library — My Library";
    libraryButton.setAttribute("aria-label", libraryButton.title);
  }

  function refreshDayNightSelects() {
    const themes = allUiThemes();
    const names = Object.keys(themes).sort();
    const previousDay = theme.dayTheme;
    const previousNight = theme.nightTheme;
    theme.dayTheme = normalizeUiThemeName(theme.dayTheme);
    theme.nightTheme = normalizeUiThemeName(theme.nightTheme);
    if (!themes[theme.dayTheme]) theme.dayTheme = names.includes("Porcelain") ? "Porcelain" : names[0];
    if (!themes[theme.nightTheme]) theme.nightTheme = names.includes("Cinder") ? "Cinder" : names[0];
    if (theme.dayTheme !== previousDay || theme.nightTheme !== previousNight) saveTheme(theme);
    [[dayThemeSelect, "dayTheme"], [nightThemeSelect, "nightTheme"]].forEach(([sel, key]) => {
      sel.innerHTML = names.map(n =>
        `<option value="${escapeHtml(n)}" ${n === theme[key] ? "selected" : ""}>${escapeHtml(n)}</option>`
      ).join("");
    });
  }
  function updateDayNightIcon() {
    const inNight = theme.nightTheme && effectiveUiThemeName() === theme.nightTheme;
    const caption = dayNightBtn.querySelector(".wg-toolbar-caption");
    dayNightBtn.innerHTML = svgIcon(inNight ? "sun" : "moon");
    if (caption) dayNightBtn.appendChild(caption);
    dayNightBtn.title = inNight ? "Switch to day theme" : "Switch to night theme";
  }

  TOOLBAR_BTN_TOGGLES.forEach(([, key, cb]) => {
    if (!cb) return;
    cb.addEventListener("change", () => {
      theme[key] = cb.checked;
      if (key === "showIoBtn" && !cb.checked) root.dispatchEvent(new Event("pp-io-rail-hide"));
      markLayoutCustom();
      saveTheme(theme);
      applyToolbarSettings();
      updateThemeJson();
    });
  });
  if (toggleSeedControlsCb) {
    toggleSeedControlsCb.addEventListener("change", () => {
      theme.showSeedControls = toggleSeedControlsCb.checked;
      markLayoutCustom();
      saveTheme(theme);
      applyToolbarSettings();
      updateThemeJson();
    });
  }
  if (toggleSeedFortuneCb) {
    toggleSeedFortuneCb.addEventListener("change", () => {
      theme.seedFortuneEnabled = toggleSeedFortuneCb.checked;
      markLayoutCustom();
      saveTheme(theme);
      applyToolbarSettings();
      updateThemeJson();
    });
  }
  for (const control of fieldEditorControls) {
    control.addEventListener("change", () => {
      const key = control.dataset.fieldPreference;
      theme[key] = control.type === "checkbox" ? control.checked : control.value;
      Object.assign(theme, normalizeFieldEditorPreferences(theme));
      saveTheme(theme);
      updateThemeJson();
    });
  }
  settingsRoot.querySelector('[data-act="resetFieldEditorUi"]')?.addEventListener("click", () => {
    Object.assign(theme, FIELD_EDITOR_DEFAULTS);
    saveTheme(theme);
    refreshToolbarSettingsUI();
    updateThemeJson();
  });
  toggleDayNightBtnCb.addEventListener("change", () => {
    theme.showDayNightBtn = toggleDayNightBtnCb.checked;
    markLayoutCustom();
    saveTheme(theme);
    applyToolbarSettings();
    updateThemeJson();
  });
  toggleSyntaxInjectorCb.addEventListener("change", () => {
    theme.syntaxInjectorEnabled = toggleSyntaxInjectorCb.checked;
    markLayoutCustom();
    saveTheme(theme);
    updateThemeJson();
    if (!theme.syntaxInjectorEnabled && injectState && injectState.textarea === textarea) closeInjectMenu();

    renderPickerList(searchInput.value);
  });
  togglePromptHistoryCb.addEventListener("change", () => {
    theme.promptHistoryEnabled = togglePromptHistoryCb.checked;
    if (!theme.promptHistoryEnabled) {
      cancelNodeTimer(node, ctx.state.historySnapshotTimer);
      ctx.state.historySnapshotTimer = null;
    }
    saveTheme(theme);
    updateThemeJson();
  });
  toggleStarterPacksCb.addEventListener("change", () => {
    theme.starterPacksEnabled = toggleStarterPacksCb.checked;
    saveTheme(theme);
    applyStarterPacksSetting();
    updateThemeJson();
  });
  autocompleteRecentLimit.addEventListener("change", () => {
    theme.autocompleteRecentLimit = Math.max(5, Math.min(10, Math.round(Number(autocompleteRecentLimit.value) || 5)));
    autocompleteRecentLimit.value = String(theme.autocompleteRecentLimit);
    saveTheme(theme);
    updateThemeJson();
  });
  toggleAutocompletePreviews?.addEventListener("change", () => {
    theme.autocompletePreviews = toggleAutocompletePreviews.checked;
    saveTheme(theme); updateThemeJson();
  });
  toggleLibraryStudioAutocomplete?.addEventListener("change", () => {
    theme.libraryStudioAutocomplete = toggleLibraryStudioAutocomplete.checked;
    saveTheme(theme); updateThemeJson();
  });
  toggleBooruAutocompleteCb.addEventListener("change", () => {
    theme.booruAutocompleteEnabled = toggleBooruAutocompleteCb.checked;
    if (theme.booruAutocompleteEnabled && theme.booruAutocompleteMode === "off") theme.booruAutocompleteMode = "auto";
    if (!theme.booruAutocompleteEnabled) theme.booruAutocompleteMode = "off";
    booruAutocompleteMode.value = theme.booruAutocompleteMode;
    saveTheme(theme);
    updateThemeJson();
  });
  booruAutocompleteMode.addEventListener("change", () => {
    theme.booruAutocompleteMode = ["auto", "onDemand", "off"].includes(booruAutocompleteMode.value) ? booruAutocompleteMode.value : "auto";
    theme.booruAutocompleteEnabled = theme.booruAutocompleteMode !== "off";
    saveTheme(theme);
    refreshToolbarSettingsUI();
    updateThemeJson();
  });
  booruAutocompleteMinChars.addEventListener("change", () => {
    theme.booruAutocompleteMinChars = Math.max(1, Math.min(12, Math.round(Number(booruAutocompleteMinChars.value) || 2)));
    booruAutocompleteMinChars.value = theme.booruAutocompleteMinChars;
    saveTheme(theme);
    updateThemeJson();
  });
  toggleBooruPromptColorsCb.addEventListener("change", () => {
    theme.booruPromptColors = toggleBooruPromptColorsCb.checked;
    saveTheme(theme);
    render();
    updateThemeJson();
  });
  relatedTagsModeSelect?.addEventListener("change", () => {
    theme.relatedTagsMode = ["click", "modifier", "manual", "disabled"].includes(relatedTagsModeSelect.value) ? relatedTagsModeSelect.value : "click";
    if (toggleRelatedTagsAfterAcCb) toggleRelatedTagsAfterAcCb.disabled = theme.relatedTagsMode === "disabled";
    saveTheme(theme);
    updateThemeJson();
  });
  toggleRelatedTagsAfterAcCb?.addEventListener("change", () => {
    theme.relatedTagsAfterAutocomplete = toggleRelatedTagsAfterAcCb.checked;
    saveTheme(theme);
    updateThemeJson();
  });
  toggleAnimaArtistFormatting.addEventListener("change", () => {
    theme.animaArtistFormatting = toggleAnimaArtistFormatting.checked;
    saveTheme(theme);
    updateThemeJson();
  });
  toggleStyleSelectorCb?.addEventListener("change", () => {
    theme.styleSelectorEnabled = toggleStyleSelectorCb.checked;
    saveTheme(theme);
    applyToolbarSettings();
    updateThemeJson();
  });
  toggleMossLayoutCb?.addEventListener("change", () => {
    theme.mossLayoutEnabled = toggleMossLayoutCb.checked;
    saveTheme(theme);
    applyToolbarSettings();
    updateThemeJson();
  });
  toggleStyleAutocompleteCb?.addEventListener("change", () => {
    theme.styleAutocompleteEnabled = toggleStyleAutocompleteCb.checked;
    if (theme.styleAutocompleteEnabled && theme.styleAutocompleteMode === "off") theme.styleAutocompleteMode = "auto";
    if (!theme.styleAutocompleteEnabled) theme.styleAutocompleteMode = "off";
    if (styleAutocompleteModeSelect) styleAutocompleteModeSelect.value = theme.styleAutocompleteMode;
    saveTheme(theme);
    updateThemeJson();
  });
  styleAutocompleteModeSelect?.addEventListener("change", () => {
    theme.styleAutocompleteMode = ["auto", "onDemand", "off"].includes(styleAutocompleteModeSelect.value) ? styleAutocompleteModeSelect.value : "auto";
    theme.styleAutocompleteEnabled = theme.styleAutocompleteMode !== "off";
    saveTheme(theme);
    refreshToolbarSettingsUI();
    updateThemeJson();
  });
  styleModelFilterSelect?.addEventListener("change", () => {
    theme.styleModelFilter = ["auto", "both", "krea2", "moss"].includes(styleModelFilterSelect.value) ? styleModelFilterSelect.value : "auto";
    saveTheme(theme);
    updateThemeJson();
  });
  styleMossDialectSelect?.addEventListener("change", () => {
    theme.styleMossDialect = ["caption", "tags", "layout"].includes(styleMossDialectSelect.value) ? styleMossDialectSelect.value : "caption";
    saveTheme(theme);
    updateThemeJson();
  });
  toggleChunkBoundaryCb?.addEventListener("change", () => {
    theme.chunkBoundaryIndicator = toggleChunkBoundaryCb.checked;
    saveTheme(theme);
    render();
    updateThemeJson();
  });
  toggleEmptyQuickStartCb?.addEventListener("change", () => {
    theme.emptyQuickStartEnabled = toggleEmptyQuickStartCb.checked;
    saveTheme(theme);
    updateThemeJson();
  });
  [booruSourceDatabase, booruSourceCustomWords].forEach((input) => input.addEventListener("change", () => {
    theme[input === booruSourceDatabase ? "booruSourceDatabase" : "booruSourceCustomWords"] = input.checked;
    saveTheme(theme);
    updateThemeJson();
  }));
  settingsRoot.querySelectorAll("[data-layout-preset]").forEach(button => {
    button.addEventListener("click", () => setLayoutPreset(button.dataset.layoutPreset));
  });
  settingsRoot.querySelector('[data-act="toolbarAllOn"]').addEventListener("click", () => {
    TOOLBAR_KEYS.forEach(key => { theme[key] = true; });
    theme.showSeedControls = true;
    theme.seedFortuneEnabled = true;
    theme.showDayNightBtn = true;
    theme.layoutPreset = "custom";
    saveTheme(theme); applyToolbarSettings(); refreshToolbarSettingsUI(); updateThemeJson();
  });
  settingsRoot.querySelector('[data-act="toolbarAllOff"]').addEventListener("click", () => {
    TOOLBAR_KEYS.forEach(key => { theme[key] = false; });
    theme.showSeedControls = false;
    theme.seedFortuneEnabled = false;
    theme.showDayNightBtn = false;
    theme.layoutPreset = "custom";
    root.dispatchEvent(new Event("pp-io-rail-hide"));
    saveTheme(theme); applyToolbarSettings(); refreshToolbarSettingsUI(); updateThemeJson();
  });
  settingsRoot.querySelector('[data-act="openPortsFromSettings"]')?.addEventListener("click", () => {
    ctx.closeSettings?.({ restoreFocus: false, reason: "io-rail" });
    node._wgOpenIoRail?.({ focusSearch: true });
  });
  function toggleZenMode() {
    theme.zenMode = !theme.zenMode;
    saveTheme(theme);
    applyZenMode();
    updateThemeJson();
  }
  zenBtn?.addEventListener("click", toggleZenMode);
  toggleZenModeCb?.addEventListener("change", () => {
    theme.zenMode = toggleZenModeCb.checked;
    saveTheme(theme);
    applyZenMode();
    updateThemeJson();
  });

  dayThemeSelect.addEventListener("change", () => {
    theme.dayTheme = dayThemeSelect.value;
    saveTheme(theme);
    updateDayNightIcon();
  });
  nightThemeSelect.addEventListener("change", () => {
    theme.nightTheme = nightThemeSelect.value;
    saveTheme(theme);
    updateDayNightIcon();
  });
  dayNightBtn.addEventListener("click", () => {
    const target = effectiveUiThemeName() === theme.nightTheme ? theme.dayTheme : theme.nightTheme;
    selectUiTheme(target);
  });

  settingsRoot.querySelector('[data-act="uiThemeNew"]').addEventListener("click", async () => {
    const base = allUiThemes()[activeUiThemeName] || BUILTIN_UI_THEMES.Cinder;
    let name = await dialogPrompt({
      title: "New Theme",
      message: "Name for the new theme:",
      defaultValue: `${activeUiThemeName} copy`,
    });
    if (!name) return;
    name = name.trim();
    if (!name) return;
    if (allUiThemes()[name]) return setUiThemeStatus("A theme with that name already exists.", true);
    customUiThemes[name] = { ...base };
    saveUiThemes(customUiThemes);
    activeUiThemeName = name;
    activeThemePackId = "custom";
    saveActiveUiThemeName(name);
    applyUiTheme();
    refreshUiThemeUI();
    updateThemeJson();
  });
  settingsRoot.querySelector('[data-act="uiThemeRename"]').addEventListener("click", async () => {
    if (isBuiltinUiTheme(activeUiThemeName)) return setUiThemeStatus("built-in themes can't be renamed", true);
    let name = await dialogPrompt({
      title: "Rename Theme",
      message: "Rename theme:",
      defaultValue: activeUiThemeName,
    });
    if (!name) return;
    name = name.trim();
    if (!name || name === activeUiThemeName) return;
    if (allUiThemes()[name]) return setUiThemeStatus("a theme with that name already exists", true);
    customUiThemes[name] = customUiThemes[activeUiThemeName];
    delete customUiThemes[activeUiThemeName];
    saveUiThemes(customUiThemes);
    activeUiThemeName = name;
    activeThemePackId = "custom";
    saveActiveUiThemeName(name);
    refreshUiThemeUI();
    updateThemeJson();
  });
  settingsRoot.querySelector('[data-act="uiThemeDelete"]').addEventListener("click", async () => {
    if (isBuiltinUiTheme(activeUiThemeName)) return setUiThemeStatus("Built-in themes can't be deleted.", true);
    const doomed = activeUiThemeName;
    const ok = await dialogConfirm({ title: "Delete theme", message: `Delete “${doomed}”? This cannot be undone.` });
    if (!ok) return;
    delete customUiThemes[doomed];
    saveUiThemes(customUiThemes);
    if (node?.properties && Object.prototype.hasOwnProperty.call(node.properties, "prompt_palette_ui_theme")) {
      delete node.properties.prompt_palette_ui_theme;
    }
    activeUiThemeName = "Cinder";
    activeThemePackId = primaryPackForTheme(activeUiThemeName)?.id || "all";
    saveActiveUiThemeName(activeUiThemeName);
    applyUiTheme();
    refreshUiThemeUI();
    updateThemeJson();
    setUiThemeStatus(`Deleted “${doomed}”.`);
  });
  async function importThemeText(text, sourceLabel = "file") {
    const parsed = JSON.parse(text);
    const pack = applyThemePack(parsed);
    setThemePackStatus(`Imported “${pack.name || "theme"}” from ${sourceLabel}.`);
    setUiThemeStatus(`Imported as “${activeUiThemeName}”.`);
  }
  settingsRoot.querySelector('[data-act="uiThemeImport"]').addEventListener("click", async () => {
    try {
      const files = await pickJsonFile();
      if (!files.length) return;
      await importThemeText(files[0].text, files[0].file.name);
    } catch (error) {
      setThemePackStatus(error?.message || "That file is not a valid Prompt Palette theme.", true);
    }
  });
  settingsRoot.querySelector('[data-act="uiThemeExport"]').addEventListener("click", () => {
    const pack = buildThemePack();
    downloadJsonFile(normalizeThemeFilename(pack.name), pack);
    setThemePackStatus(`Exported “${pack.name}”.`);
  });
  const themeDropZone = el("themeDropZone");
  ["dragenter", "dragover"].forEach(type => themeDropZone.addEventListener(type, event => {
    event.preventDefault();
    themeDropZone.classList.add("dragging");
  }));
  ["dragleave", "drop"].forEach(type => themeDropZone.addEventListener(type, event => {
    event.preventDefault();
    themeDropZone.classList.remove("dragging");
  }));
  themeDropZone.addEventListener("drop", async event => {
    const file = Array.from(event.dataTransfer?.files || []).find(item => item.type === "application/json" || item.name.toLowerCase().endsWith(".json"));
    if (!file) return setThemePackStatus("Drop a JSON theme file here.", true);
    try { await importThemeText(await file.text(), file.name); }
    catch (error) { setThemePackStatus(error?.message || "That file is not a valid Prompt Palette theme.", true); }
  });
  themeDropZone.addEventListener("click", () => settingsRoot.querySelector('[data-act="uiThemeImport"]').click());
  themeDropZone.tabIndex = 0;
  themeDropZone.addEventListener("keydown", event => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      settingsRoot.querySelector('[data-act="uiThemeImport"]').click();
    }
  });

  function syncSettingsUiIfDirty() {
    if (!settingsUiDirty) return;
    settingsUiDirty = false;
    refreshUiThemeUI();
    refreshFontControlsUI();
    refreshToolbarSettingsUI();
    if (typeof renderCatPins === "function") renderCatPins();
  }

  let lastSyncedAppearance = null;
  function captureAppearanceSignature(t, activeName, customThemes) {
    const activeColors = (BUILTIN_UI_THEMES[activeName] && !customThemes[activeName])
      ? activeName
      : JSON.stringify(customThemes[activeName] || {});
    const buttonStates = TOOLBAR_BUTTONS.map(([, key]) => `${key}:${t[key] !== false}`).join("|");
    return {
      colors: `${activeName}|${activeColors}`,
      typography: `${t.fontFamily || ""}|${t.editorFontSize}|${t.uiFontScale}|${t.menuScale}|${t.promptTextColorMode}|${t.promptTextColor}`,
      effects: `${t.cornerRadius ?? 10}`,
      toolbar: `${t.toolbarMode}|${t.toolbarSize}|${t.toolbarScale}|${(t.toolbarOrder || []).join(",")}|${t.showSeedControls}|${t.seedFortuneEnabled}|${t.showDayNightBtn}|${t.showPositiveAntonymsBtn}|${t.styleSelectorEnabled}|${t.mossLayoutEnabled}|${buttonStates}|${t.layoutPreset}`,
      render: `${t.booruPromptColors}|${t.hueRotate}|${t.saturation}|${JSON.stringify(t.categoryPins || {})}|${JSON.stringify(t.booruColors || {})}|${!!t.booruColorsCustomized}`,
    };
  }
  lastSyncedAppearance = captureAppearanceSignature(theme, activeUiThemeName, customUiThemes);

  const cleanupAppearanceSync = onPromptPaletteAppearanceChanged(() => {
    if (suppressLocalAppearanceSync) {
      lastSyncedAppearance = captureAppearanceSignature(theme, activeUiThemeName, customUiThemes);
      return;
    }
    const nextTheme = loadTheme();
    const nextCustomUiThemes = loadUiThemes();
    let nextActiveUiThemeName = loadActiveUiThemeName();
    if (!BUILTIN_UI_THEMES[nextActiveUiThemeName] && !nextCustomUiThemes[nextActiveUiThemeName]) nextActiveUiThemeName = "Cinder";

    const nextSig = captureAppearanceSignature(nextTheme, nextActiveUiThemeName, nextCustomUiThemes);
    const prevSig = lastSyncedAppearance;
    lastSyncedAppearance = nextSig;

    const colorsChanged = !prevSig || nextSig.colors !== prevSig.colors;
    const typographyChanged = !prevSig || nextSig.typography !== prevSig.typography;
    const effectsChanged = !prevSig || nextSig.effects !== prevSig.effects;
    const toolbarChanged = !prevSig || nextSig.toolbar !== prevSig.toolbar;
    const renderChanged = !prevSig || nextSig.render !== prevSig.render;
    const zenChanged = root.classList.contains("wg-zen") !== !!nextTheme.zenMode;
    const hidingIo = theme.showIoBtn !== false && nextTheme.showIoBtn === false;

    const previousGeometryKey = `${theme.fontFamily || ""}|${theme.editorFontSize}|${theme.uiFontScale}`;
    const nextGeometryKey = `${nextTheme.fontFamily || ""}|${nextTheme.editorFontSize}|${nextTheme.uiFontScale}`;
    const previousActiveTheme = activeUiThemeName;

    Object.assign(theme, nextTheme);
    customUiThemes = nextCustomUiThemes;
    activeUiThemeName = nextActiveUiThemeName;
    if (activeUiThemeName !== previousActiveTheme) {
      activeThemePackId = primaryPackForTheme(activeUiThemeName)?.id || (customUiThemes[activeUiThemeName] ? "custom" : "all");
    }

    if (colorsChanged) {
      applyUiTheme({ skipRender: true });
      if (typeof render === "function") render();
    } else {
      if (typographyChanged) applyFontSettings();
      if (effectsChanged) applyCornerRadiusEffects();
      if (renderChanged && typeof render === "function") render();
    }

    if (previousGeometryKey !== nextGeometryKey) refreshLibraryTypographyGeometry();
    if (hidingIo) root.dispatchEvent(new Event("pp-io-rail-hide"));
    if (toolbarChanged) applyToolbarSettings();
    if (zenChanged) applyZenMode();

    if (isSettingsOpen()) {
      if (colorsChanged || effectsChanged || renderChanged) refreshUiThemeUI();
      if (typographyChanged) refreshFontControlsUI();
      if (toolbarChanged) refreshToolbarSettingsUI();
      if (renderChanged && typeof renderCatPins === "function") renderCatPins();
    } else if (colorsChanged || typographyChanged || effectsChanged || toolbarChanged || renderChanged) {
      settingsUiDirty = true;
    }
  });

  try {
    applyUiTheme();
    refreshUiThemeUI();
    applyToolbarSettings();
    refreshToolbarSettingsUI();
    applyStarterPacksSetting();
    applyPowerToolSettings();
    applyZenMode();
    updateThemeJson();
  } catch (e) {
    console.error("Prompt Palette: interface setup failed", e);
  }

  return {
    renderCatPins,
    updateThemeJson,
    applyUiTheme,
    refreshUiThemeUI,
    applyFontSettings,
    applyToolbarSettings,
    refreshToolbarSettingsUI,
    applyStarterPacksSetting,
    applyZenMode,
    renderHelpResults,
    syncSettingsUiIfDirty,
    toggleDayNight: () => selectUiTheme(effectiveUiThemeName() === theme.nightTheme ? theme.dayTheme : theme.nightTheme),
    toggleZenMode,
    cleanup: cleanupAppearanceSync,
  };
}
