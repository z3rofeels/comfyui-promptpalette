import { API } from "../prompt_palette_api.js";
import {
  copyPromptPaletteThemeScope,
  installPromptPaletteKeyboardBoundary,
  onPromptPaletteAppearanceChanged,
  svgIcon,
} from "../prompt_palette_shared.js";
import { readEditorPreference, writeEditorPreference } from "../prompt_palette_state.js";
import { isComfyQueueShortcut } from "../editor_shortcuts.js";
import { getCaretCoords, closeAcMenu } from "./autocomplete.js";
import { recordInsertedTags } from "./booru_tag_colors.js";
import { editorOffsetAtPoint } from "./editor_hover.js";
import { notify } from "./notifications.js";
import { panelToneFor } from "./panel_tone.js";
import {
  loadTheme,
  DEFAULT_BOORU_COLORS_DARK,
  DEFAULT_BOORU_COLORS_LIGHT,
} from "./preferences.js";
import {
  extractPromptBooruTags,
  findBooruTagTokenAt,
  formatRelatedTagForInsert,
  insertRelatedTagAdjacent,
  normalizeBooruTagKey,
  replaceSeedBooruTag,
} from "./related_tags_model.js";
import { PresentationScope } from "./sidebar_presentation.js";
import { sanitizeHexColor, nudgeHexForContrast, currentUiSurface } from "./text_utils.js";

const BOORU_CATEGORY_BADGES = {
  general: "General",
  character: "Character",
  copyright: "Series",
  artist: "Artist",
  meta: "Meta",
  custom: "Custom",
};

const MAX_CACHE_ENTRIES = 128;
const relatedCache = new Map();
let cachedTreePromise = null;
let cachedTreeData = null;

let activePopover = null;
let pendingRequest = null;

export function relatedTagsSettings(theme = loadTheme()) {
  const mode = ["click", "modifier", "manual", "disabled"].includes(theme?.relatedTagsMode)
    ? theme.relatedTagsMode
    : "click";
  return {
    mode,
    enabled: mode !== "disabled",
    afterAutocomplete: mode !== "disabled" && theme?.relatedTagsAfterAutocomplete === true,
  };
}

export function isRelatedTagsOpenFor(editor) {
  return Boolean(activePopover && (!editor || activePopover.editor === editor));
}

export function closeRelatedTags({ restoreFocus = false } = {}) {
  if (pendingRequest) {
    pendingRequest.abort?.();
    pendingRequest = null;
  }
  if (!activePopover) return false;
  activePopover.close({ restoreFocus });
  return true;
}

function make(tag, className = "", text = "") {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function compactPostCount(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return "";
  const abs = Math.abs(num);
  if (abs < 1000) return num.toLocaleString();
  const units = [[1e9, "B"], [1e6, "M"], [1e3, "K"]];
  for (const [threshold, suffix] of units) {
    if (abs >= threshold) {
      const scaled = num / threshold;
      const digits = scaled >= 100 ? 0 : 1;
      return `${scaled.toFixed(digits).replace(/\.0$/, "")}${suffix}`;
    }
  }
  return num.toLocaleString();
}

function readBooruSpacesPreference() {
  try {
    const saved = readEditorPreference("booruInsertOptions", null);
    return saved?.spaces === true;
  } catch {
    return false;
  }
}

function readStudioCompactPreference() {
  try {
    return readEditorPreference("relatedTagsStudioCompact", false) === true;
  } catch {
    return false;
  }
}

function writeStudioCompactPreference(compact) {
  try {
    writeEditorPreference("relatedTagsStudioCompact", compact === true);
  } catch { /* layout preference is optional */ }
}

function applyBooruPaletteVars(popover, decl, theme = loadTheme()) {
  if (!decl) return;
  const tone = popover.dataset.rtTone === "light" ? "light" : "dark";
  const defaults = tone === "light" ? DEFAULT_BOORU_COLORS_LIGHT : DEFAULT_BOORU_COLORS_DARK;
  const saved = theme.booruColors && typeof theme.booruColors === "object" ? theme.booruColors : {};
  const base = theme.booruColorsCustomized ? { ...defaults, ...saved } : { ...defaults };
  const panelHex = tone === "light" ? "#f4f1ea" : currentUiSurface();
  for (const [key, fallback] of Object.entries(defaults)) {
    const color = nudgeHexForContrast(sanitizeHexColor(base[key], fallback), panelHex);
    decl.setProperty(`--pp-booru-${key}`, color);
  }
}

function cacheKey(tagKey, existingKey, limit) {
  return `${tagKey}\u0000${limit}\u0000${existingKey}`;
}

function getCachedRelated(tagKey, existingKey, limit) {
  const key = cacheKey(tagKey, existingKey, limit);
  if (!relatedCache.has(key)) return null;
  const value = relatedCache.get(key);
  relatedCache.delete(key);
  relatedCache.set(key, value);
  return value;
}

function setCachedRelated(tagKey, existingKey, limit, data) {
  const key = cacheKey(tagKey, existingKey, limit);
  if (relatedCache.has(key)) relatedCache.delete(key);
  relatedCache.set(key, data);
  while (relatedCache.size > MAX_CACHE_ENTRIES) {
    relatedCache.delete(relatedCache.keys().next().value);
  }
}

async function fetchRelated(tagKey, existingTags, { limit = 64, signal } = {}) {
  const sortedExisting = [...existingTags].sort();
  const existingKey = sortedExisting.join(",");
  const hit = getCachedRelated(tagKey, existingKey, limit);
  if (hit) return hit;
  const result = await API.booruRelated(tagKey, {
    existingTags: sortedExisting,
    limit,
    signal,
  });
  if (result && typeof result === "object") {
    setCachedRelated(tagKey, existingKey, limit, result);
  }
  return result;
}

function loadCategoryTree() {
  if (cachedTreeData) return Promise.resolve(cachedTreeData);
  if (!cachedTreePromise) {
    cachedTreePromise = API.booruTree()
      .then((data) => {
        if (data && Array.isArray(data.domains)) {
          cachedTreeData = data;
          return data;
        }
        return { domains: [] };
      })
      .catch(() => {
        cachedTreePromise = null;
        return { domains: [] };
      });
  }
  return cachedTreePromise;
}

/**
 * Open the contextual Tag Expansion Studio for the Booru tag at `offset` (or current caret).
 *
 * When `passive` is true (plain click trigger), we verify the tag and fetch suggestions
 * before mounting the studio so clicking ordinary non-tag prose never flashes a UI.
 */
export async function openRelatedTags(
  editor,
  {
    offset = null,
    anchorPoint = null,
    applyEdit = null,
    passive = false,
    explicit = false,
    limit = 64,
  } = {},
) {
  const settings = relatedTagsSettings();
  if (!settings.enabled) return null;
  if (!editor?.isConnected) return null;
  if (editor.readOnly || editor.disabled || editor.getAttribute("aria-readonly") === "true") {
    if (explicit) {
      notify("info", "Read-only prompt", "Switch to an editable prompt field to expand tags.");
    }
    return null;
  }

  const initialSource = editor.value || "";
  const targetOffset = Number.isFinite(offset) ? offset : (editor.selectionStart ?? 0);
  const initialToken = findBooruTagTokenAt(initialSource, targetOffset);
  if (!initialToken) {
    if (explicit) {
      notify("info", "No Booru tag at cursor", "Place the cursor on a Booru tag to view Related Tags.");
    }
    return null;
  }

  const existingSet = extractPromptBooruTags(initialSource);
  existingSet.delete(initialToken.key);

  const abortCtrl = typeof AbortController === "function" ? new AbortController() : null;
  pendingRequest?.abort?.();
  const requestToken = { abort: () => abortCtrl?.abort() };
  pendingRequest = requestToken;

  let data;
  try {
    data = await fetchRelated(initialToken.key, existingSet, {
      limit,
      signal: abortCtrl?.signal,
    });
  } catch (error) {
    if (pendingRequest === requestToken) pendingRequest = null;
    if (error?.name === "AbortError") return null;
    if (explicit) {
      notify("error", "Related Tags unavailable", error?.message || "Could not load related tags.");
    }
    return null;
  }

  if (pendingRequest !== requestToken) return null;
  pendingRequest = null;
  if (!editor.isConnected || editor.value !== initialSource) return null;
  if (editor.selectionStart !== editor.selectionEnd) return null;

  if (!data?.found || !data?.seed) {
    if (explicit) {
      notify("info", "Unrecognized tag", `"${initialToken.rawInner}" is not in the local Booru database.`);
    }
    return null;
  }

  const initialItems = Array.isArray(data.items) ? data.items : [];
  if (passive && initialItems.length === 0) {
    return null;
  }

  closeAcMenu();
  closeRelatedTags({ restoreFocus: false });

  return mountTagExpansionStudio(editor, {
    seedToken: initialToken,
    seedMeta: data.seed,
    items: initialItems,
    folders: Array.isArray(data.folders) ? data.folders : [],
    anchorPoint,
    applyEdit,
    limit,
  });
}

function buildFallbackFolders(items) {
  const map = new Map();
  const order = [];
  for (const item of items) {
    const id = item.folder_id || item.relation || "related";
    if (!map.has(id)) {
      order.push(id);
      map.set(id, {
        id,
        label: item.folder_label || item.relation_label || "Related",
        facet: item.facet || item.category || "pair",
        relation: item.relation || "pair",
        count: 0,
      });
    }
    map.get(id).count += 1;
  }
  return order.map((id) => map.get(id));
}

function mountTagExpansionStudio(
  editor,
  { seedToken: startToken, seedMeta: startMeta, items: startItems, folders: startFolders, anchorPoint, applyEdit, limit = 64 },
) {
  let closed = false;
  let internalEdit = false;
  let seedToken = { ...startToken };
  let seedMeta = { ...startMeta };
  let relatedItems = startItems.slice();
  let relatedFolders = startFolders.length ? startFolders.slice() : buildFallbackFolders(relatedItems);
  let treeDomains = cachedTreeData?.domains ? cachedTreeData.domains : [];
  let compactMode = readStudioCompactPreference();

  // Active navigation selection: { source: "all" | "related" | "tree", id: string, label: string, facet: string }
  let activeView = { source: "all", id: "__all__", label: "All Related", facet: seedMeta.facet || "all" };
  let filterQuery = "";
  const expandedDomains = new Set();

  let anchorEnd = seedToken.outerEnd;
  let visibleEntries = [];
  let activeIndex = -1;
  let swapAbort = null;
  const addedInSession = [];
  const addedSet = new Set();

  const popover = make("div", "pp-related-popover wg-root");
  popover.dataset.promptPaletteGlobal = "true";
  popover.dataset.rtCompact = compactMode ? "true" : "false";
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-label", `Tag Expansion Studio for ${seedMeta.tag}`);

  const presentation = new PresentationScope(popover, {
    scopeAttr: "data-pp-rt-scope",
    layoutAttr: "data-pp-rt-layout",
  });
  const scope = editor.closest(".wg-root, .wg-node, .pp-node, .ppwc-surface");
  const syncTheme = () => {
    const decl = presentation.declaration(popover, { portal: true });
    if (scope) {
      copyPromptPaletteThemeScope(scope, popover, decl);
      popover.classList.toggle("wg-high-contrast", scope.classList.contains("wg-high-contrast"));
    }
    const tone = panelToneFor(scope || popover);
    popover.dataset.rtTone = tone;
    applyBooruPaletteVars(popover, decl, loadTheme());
  };
  syncTheme();

  // ---- Header ----
  const head = make("div", "pp-rt-head");
  const headInfo = make("div", "pp-rt-head-info");
  const seedBeacon = make("span", "pp-rt-seed-beacon");
  seedBeacon.setAttribute("aria-hidden", "true");
  const seedTitle = make("strong", "pp-rt-seed-title");
  const seedBadge = make("span", "pp-rt-cat-badge");
  const aliasHint = make("span", "pp-rt-alias-hint");
  aliasHint.hidden = true;
  headInfo.append(seedBeacon, seedTitle, seedBadge, aliasHint);

  const headActions = make("div", "pp-rt-head-actions");
  const sessionBadge = make("span", "pp-rt-session-count");
  sessionBadge.hidden = true;
  const modePill = make("span", "pp-rt-mode-pill", "+ Append");
  modePill.title = "Click or press Enter to append without replacing the seed tag";

  const layoutBtn = make("button", "pp-rt-icon-btn");
  layoutBtn.type = "button";
  layoutBtn.dataset.rtToggleCompact = "true";

  const closeBtn = make("button", "pp-rt-icon-btn", "\u00d7");
  closeBtn.type = "button";
  closeBtn.dataset.rtClose = "true";
  closeBtn.title = "Close (Esc)";
  closeBtn.setAttribute("aria-label", "Close Tag Expansion Studio (Esc)");

  headActions.append(sessionBadge, modePill, layoutBtn, closeBtn);
  head.append(headInfo, headActions);

  // ---- Two-Pane Workspace ----
  const workspace = make("div", "pp-rt-workspace");
  const treePane = make("nav", "pp-rt-tree");
  treePane.setAttribute("aria-label", "Tag categories");

  const stagePane = make("div", "pp-rt-stage");
  const stageBar = make("div", "pp-rt-stage-bar");
  const stageTitleWrap = make("div", "pp-rt-stage-title-wrap");
  const stageLed = make("span", "pp-rt-led");
  stageLed.setAttribute("aria-hidden", "true");
  const stageTitle = make("span", "pp-rt-stage-title");
  const stageSub = make("span", "pp-rt-stage-sub");
  stageTitleWrap.append(stageLed, stageTitle, stageSub);

  const filterWrap = make("div", "pp-rt-filter-wrap");
  const filterInput = make("input", "pp-rt-filter-input");
  filterInput.type = "text";
  filterInput.placeholder = "Filter all tags\u2026";
  filterInput.setAttribute("aria-label", "Filter related and category tags");
  filterInput.autocomplete = "off";
  filterInput.spellcheck = false;
  const filterClearBtn = make("button", "pp-rt-filter-clear", "\u00d7");
  filterClearBtn.type = "button";
  filterClearBtn.dataset.rtClearFilter = "true";
  filterClearBtn.title = "Clear filter (Esc)";
  filterClearBtn.setAttribute("aria-label", "Clear filter");
  filterClearBtn.hidden = true;
  filterWrap.append(filterInput, filterClearBtn);

  stageBar.append(stageTitleWrap, filterWrap);

  const canvasEl = make("div", "pp-rt-canvas");
  canvasEl.setAttribute("role", "listbox");
  canvasEl.setAttribute("aria-label", "Tag suggestions");

  stagePane.append(stageBar, canvasEl);
  workspace.append(treePane, stagePane);

  // ---- Session Stack Bar & Footer ----
  const sessionBar = make("div", "pp-rt-session-bar");
  sessionBar.hidden = true;
  const sessionLabel = make("span", "pp-rt-session-label", "Added");
  const sessionPills = make("div", "pp-rt-session-pills");
  sessionBar.append(sessionLabel, sessionPills);

  const footer = make("div", "pp-rt-footer");
  const footerHint = make("span", "pp-rt-footer-hint", "Click or Enter to append \u00b7 Shift+Click to swap seed \u00b7 Browse folders to build out prompt");
  const footerKeys = make("span", "pp-rt-footer-keys");
  footerKeys.append(
    make("span", "pp-rt-kbd", "\u2191\u2193"),
    make("span", "pp-rt-kbd", "Enter"),
    make("span", "pp-rt-kbd", "Esc"),
  );
  footer.append(footerHint, footerKeys);

  popover.append(head, workspace, sessionBar, footer);
  document.body.append(popover);

  const cleanupKeys = installPromptPaletteKeyboardBoundary(popover);
  const cleanupTheme = onPromptPaletteAppearanceChanged(syncTheme);

  function syncCompactButton() {
    popover.dataset.rtCompact = compactMode ? "true" : "false";
    layoutBtn.textContent = compactMode ? "\u2922" : "\u2921";
    layoutBtn.title = compactMode ? "Expand to two-pane studio with folder tree" : "Switch to compact view";
    layoutBtn.setAttribute("aria-label", layoutBtn.title);
    layoutBtn.setAttribute("aria-pressed", String(!compactMode));
  }

  function syncHeader() {
    const cat = Object.hasOwn(BOORU_CATEGORY_BADGES, seedMeta.category) ? seedMeta.category : "general";
    popover.dataset.rtSeedCategory = cat;
    seedTitle.textContent = seedMeta.tag;
    seedTitle.title = seedMeta.count
      ? `${seedMeta.tag} (${compactPostCount(seedMeta.count)} posts)`
      : seedMeta.tag;
    seedBadge.textContent = BOORU_CATEGORY_BADGES[cat];
    if (seedMeta.matched_alias && normalizeBooruTagKey(seedMeta.matched_alias) !== normalizeBooruTagKey(seedMeta.tag)) {
      aliasHint.textContent = `via ${seedMeta.matched_alias}`;
      aliasHint.hidden = false;
    } else {
      aliasHint.textContent = "";
      aliasHint.hidden = true;
    }
    popover.setAttribute("aria-label", `Tag Expansion Studio for ${seedMeta.tag}`);
    syncCompactButton();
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
      ...addedInSession.map((tag) => make("span", "pp-rt-session-pill", `+ ${tag}`)),
    );
    sessionBar.hidden = false;
    sessionPills.scrollLeft = sessionPills.scrollWidth;
  }

  function currentPresentTags() {
    const present = extractPromptBooruTags(editor.value || "");
    for (const added of addedSet) present.add(added);
    present.add(normalizeBooruTagKey(seedMeta.tag));
    return present;
  }

  function isTagPresent(tag, present = currentPresentTags()) {
    const key = normalizeBooruTagKey(tag);
    return !key || present.has(key);
  }

  function countPresentInTags(tags, present) {
    let count = 0;
    for (const t of tags) {
      if (present.has(normalizeBooruTagKey(t.tag))) count += 1;
    }
    return count;
  }

  function findTreeFolderById(folderId) {
    for (const domain of treeDomains) {
      for (const folder of domain.folders || []) {
        if (folder.id === folderId) return { domain, folder };
      }
    }
    return null;
  }

  /**
   * Build the ordered sections to render in the right-hand chip canvas.
   * Each section: { id, title, facet, badge, items: [{ tag, category, count, facet, relation }] }
   */
  function computeSections() {
    const q = filterQuery.trim().toLowerCase();
    if (q) {
      // Live filter searches BOTH related tags and the entire 10-domain Prompt Explorer tree!
      const seen = new Set();
      const matchedRelated = [];
      for (const item of relatedItems) {
        const key = normalizeBooruTagKey(item.tag);
        if (seen.has(key)) continue;
        if (
          item.tag.toLowerCase().includes(q) ||
          item.tag.replace(/_/g, " ").toLowerCase().includes(q) ||
          (item.folder_label || "").toLowerCase().includes(q)
        ) {
          seen.add(key);
          matchedRelated.push(item);
        }
      }

      const sections = [];
      if (matchedRelated.length) {
        sections.push({
          id: "filter-related",
          title: `Related to ${seedMeta.tag}`,
          facet: seedMeta.facet || "all",
          badge: "Related",
          items: matchedRelated,
        });
      }

      for (const domain of treeDomains) {
        for (const folder of domain.folders || []) {
          const hits = [];
          const folderMatches = folder.label.toLowerCase().includes(q) || domain.label.toLowerCase().includes(q);
          for (const t of folder.tags || []) {
            const key = normalizeBooruTagKey(t.tag);
            if (seen.has(key)) continue;
            if (folderMatches || t.tag.toLowerCase().includes(q) || t.tag.replace(/_/g, " ").toLowerCase().includes(q)) {
              seen.add(key);
              hits.push({
                tag: t.tag,
                category: t.category || "general",
                count: t.count || 0,
                facet: folder.facet || domain.facet,
                relation: "pair",
              });
            }
          }
          if (hits.length) {
            sections.push({
              id: `filter-tree-${folder.id}`,
              title: folder.label,
              facet: folder.facet || domain.facet,
              badge: domain.label,
              items: hits,
            });
          }
        }
      }
      return sections;
    }

    if (activeView.source === "tree") {
      const found = findTreeFolderById(activeView.id);
      if (!found) return [];
      const { domain, folder } = found;
      return [{
        id: `tree-${folder.id}`,
        title: folder.label,
        facet: folder.facet || domain.facet,
        badge: domain.label,
        items: (folder.tags || []).map((t) => ({
          tag: t.tag,
          category: t.category || "general",
          count: t.count || 0,
          facet: folder.facet || domain.facet,
          relation: folder.exclusive ? "alternative" : "pair",
        })),
      }];
    }

    if (activeView.source === "related") {
      const folder = relatedFolders.find((f) => f.id === activeView.id);
      const items = relatedItems.filter((it) => (it.folder_id || it.relation) === activeView.id);
      return items.length
        ? [{
            id: `rel-${activeView.id}`,
            title: folder?.label || activeView.label,
            facet: folder?.facet || activeView.facet,
            badge: folder?.relation === "alternative" ? "Shift+Click to swap" : "Related",
            items,
          }]
        : [];
    }

    // Default: "All Related" — cleanly grouped into semantic color-coded folder sections!
    const grouped = new Map();
    for (const f of relatedFolders) {
      grouped.set(f.id, {
        id: `rel-${f.id}`,
        title: f.label,
        facet: f.facet || "pair",
        badge: f.relation === "alternative" ? "Swap" : "",
        items: [],
      });
    }
    for (const item of relatedItems) {
      const fid = item.folder_id || item.relation || "related";
      if (!grouped.has(fid)) {
        grouped.set(fid, {
          id: `rel-${fid}`,
          title: item.folder_label || item.relation_label || "Related",
          facet: item.facet || item.category || "pair",
          badge: item.relation === "alternative" ? "Swap" : "",
          items: [],
        });
      }
      grouped.get(fid).items.push(item);
    }
    return [...grouped.values()].filter((sec) => sec.items.length > 0);
  }

  function renderTree(present = currentPresentTags()) {
    treePane.replaceChildren();

    const relEye = make("div", "pp-rt-tree-eyebrow", "Related folders");
    treePane.append(relEye);

    // "All Related" root node
    const allBtn = make("button", `pp-rt-folder-btn${!filterQuery && activeView.source === "all" ? " active" : ""}`);
    allBtn.type = "button";
    allBtn.dataset.rtNavSource = "all";
    allBtn.dataset.rtNavId = "__all__";
    allBtn.dataset.rtFacet = seedMeta.facet || "all";
    const allLed = make("span", "pp-rt-led");
    const allLabel = make("span", "pp-rt-folder-label", "All Related");
    const allCounts = make("span", "pp-rt-folder-counts");
    const allActiveCount = countPresentInTags(relatedItems, present);
    if (allActiveCount > 0) allCounts.append(make("span", "pp-rt-folder-active-dot", `${allActiveCount}\u2713`));
    allCounts.append(make("span", "pp-rt-folder-count", String(relatedItems.length)));
    allBtn.append(allLed, allLabel, allCounts);
    treePane.append(allBtn);

    // Semantic folders matched to the seed tag
    for (const folder of relatedFolders) {
      const isAct = !filterQuery && activeView.source === "related" && activeView.id === folder.id;
      const btn = make("button", `pp-rt-folder-btn${isAct ? " active" : ""}`);
      btn.type = "button";
      btn.dataset.rtNavSource = "related";
      btn.dataset.rtNavId = folder.id;
      btn.dataset.rtFacet = folder.facet || "pair";
      btn.title = `${folder.label} (${folder.count} tags)`;

      const led = make("span", "pp-rt-led");
      const label = make("span", "pp-rt-folder-label", folder.label);
      const counts = make("span", "pp-rt-folder-counts");
      const folderItems = relatedItems.filter((it) => (it.folder_id || it.relation) === folder.id);
      const inPromptCount = countPresentInTags(folderItems, present);
      if (inPromptCount > 0) counts.append(make("span", "pp-rt-folder-active-dot", `${inPromptCount}\u2713`));
      counts.append(make("span", "pp-rt-folder-count", String(folder.count)));

      btn.append(led, label, counts);
      treePane.append(btn);
    }

    // Prompt Explorer (10 color-coded collapsible domains for building out the rest of the prompt!)
    if (treeDomains.length) {
      treePane.append(make("div", "pp-rt-tree-divider"));
      treePane.append(make("div", "pp-rt-tree-eyebrow", "Explore prompt tree"));

      for (const domain of treeDomains) {
        const isExpanded = expandedDomains.has(domain.id);
        const domBtn = make("button", "pp-rt-domain-btn");
        domBtn.type = "button";
        domBtn.dataset.rtDomainToggle = domain.id;
        domBtn.dataset.rtFacet = domain.facet || "all";
        domBtn.setAttribute("aria-expanded", String(isExpanded));
        domBtn.title = `${domain.label} (${domain.folders.length} categories, ${domain.count} tags)`;

        const chev = make("span", "pp-rt-chevron", "\u25b8");
        const led = make("span", "pp-rt-led");
        const label = make("span", "pp-rt-folder-label", domain.label);
        const counts = make("span", "pp-rt-folder-counts");

        let domActive = 0;
        for (const f of domain.folders || []) {
          domActive += countPresentInTags(f.tags || [], present);
        }
        if (domActive > 0) counts.append(make("span", "pp-rt-folder-active-dot", `${domActive}\u2713`));
        counts.append(make("span", "pp-rt-folder-count", String(domain.folders.length)));

        domBtn.append(chev, led, label, counts);
        treePane.append(domBtn);

        const childWrap = make("div", "pp-rt-domain-children");
        childWrap.hidden = !isExpanded;
        for (const folder of domain.folders || []) {
          const isAct = !filterQuery && activeView.source === "tree" && activeView.id === folder.id;
          const fBtn = make("button", `pp-rt-folder-btn is-child${isAct ? " active" : ""}`);
          fBtn.type = "button";
          fBtn.dataset.rtNavSource = "tree";
          fBtn.dataset.rtNavId = folder.id;
          fBtn.dataset.rtFacet = folder.facet || domain.facet;
          fBtn.title = `${domain.label} \u203a ${folder.label} (${folder.count} tags)`;

          const fLed = make("span", "pp-rt-led");
          const fLabel = make("span", "pp-rt-folder-label", folder.label);
          const fCounts = make("span", "pp-rt-folder-counts");
          const fActive = countPresentInTags(folder.tags || [], present);
          if (fActive > 0) fCounts.append(make("span", "pp-rt-folder-active-dot", `${fActive}\u2713`));
          fCounts.append(make("span", "pp-rt-folder-count", String(folder.count)));

          fBtn.append(fLed, fLabel, fCounts);
          childWrap.append(fBtn);
        }
        treePane.append(childWrap);
      }
    }
  }

  function firstSelectableIndex(present = currentPresentTags()) {
    return visibleEntries.findIndex((item) => !isTagPresent(item.tag, present));
  }

  function stepSelectableIndex(from, delta, present = currentPresentTags()) {
    if (!visibleEntries.length) return -1;
    let idx = from;
    for (let step = 0; step < visibleEntries.length; step += 1) {
      idx = idx < 0
        ? (delta > 0 ? 0 : visibleEntries.length - 1)
        : (idx + delta + visibleEntries.length) % visibleEntries.length;
      if (!isTagPresent(visibleEntries[idx].tag, present)) return idx;
    }
    return -1;
  }

  function syncActiveChip() {
    const chips = canvasEl.querySelectorAll(".pp-rt-chip");
    chips.forEach((chip) => {
      const idx = Number(chip.dataset.rtIndex);
      const isAct = idx === activeIndex && activeIndex >= 0;
      chip.classList.toggle("active", isAct);
      chip.setAttribute("aria-selected", String(isAct));
      if (isAct) chip.scrollIntoView?.({ block: "nearest" });
    });
  }

  function renderStage(present = currentPresentTags()) {
    const sections = computeSections();
    visibleEntries = [];

    const totalCount = sections.reduce((sum, s) => sum + s.items.length, 0);
    if (filterQuery.trim()) {
      stageTitleWrap.dataset.rtFacet = "all";
      stageTitle.textContent = `Search "${filterQuery.trim()}"`;
      stageSub.textContent = `${totalCount} ${totalCount === 1 ? "match" : "matches"}`;
    } else {
      stageTitleWrap.dataset.rtFacet = activeView.facet || "all";
      stageTitle.textContent = activeView.label;
      stageSub.textContent = `${totalCount} ${totalCount === 1 ? "tag" : "tags"}`;
    }
    filterClearBtn.hidden = !filterQuery;

    canvasEl.replaceChildren();
    if (!sections.length) {
      canvasEl.append(
        make(
          "div",
          "pp-rt-empty",
          filterQuery.trim()
            ? `No tags matching "${filterQuery.trim()}". Try another word or browse the category tree.`
            : "No specific related tags found here. Explore the category tree on the left to build out your prompt.",
        ),
      );
      activeIndex = -1;
      return;
    }

    const showSectionHeaders = sections.length > 1 || Boolean(filterQuery.trim()) || activeView.source === "all";

    for (const sec of sections) {
      const secEl = make("section", "pp-rt-section");
      secEl.dataset.rtFacet = sec.facet || "pair";

      if (showSectionHeaders) {
        const secHead = make("div", "pp-rt-section-head");
        const secLed = make("span", "pp-rt-led");
        secLed.setAttribute("aria-hidden", "true");
        const secTitle = make("span", "pp-rt-section-title", sec.title);
        const secCount = make("span", "pp-rt-section-count", `${sec.items.length}`);
        secHead.append(secLed, secTitle, secCount);
        if (sec.badge) secHead.append(make("span", "pp-rt-section-badge", sec.badge));
        secEl.append(secHead);
      }

      const grid = make("div", "pp-rt-chip-grid");
      for (const item of sec.items) {
        const idx = visibleEntries.length;
        visibleEntries.push(item);

        const added = isTagPresent(item.tag, present);
        const cat = Object.hasOwn(BOORU_CATEGORY_BADGES, item.category) ? item.category : "general";
        const facet = item.facet || sec.facet || cat;

        const chip = make("div", `pp-rt-chip${added ? " is-added" : ""}${idx === activeIndex ? " active" : ""}`);
        chip.setAttribute("role", "option");
        chip.setAttribute("aria-selected", String(idx === activeIndex));
        if (added) chip.setAttribute("aria-disabled", "true");
        chip.dataset.rtIndex = String(idx);
        chip.dataset.rtCategory = cat;
        chip.dataset.rtFacet = facet;
        chip.title = added
          ? `${item.tag} — already in prompt`
          : `${item.tag}${item.count ? ` (${compactPostCount(item.count)} posts)` : ""} — Click to append · Shift+Click to replace ${seedMeta.tag}`;

        const led = make("span", "pp-rt-chip-led");
        led.setAttribute("aria-hidden", "true");

        const copy = make("span", "pp-rt-chip-copy");
        copy.append(make("span", "pp-rt-tag-name", item.tag));
        if (item.count) {
          copy.append(make("span", "pp-rt-chip-sub", compactPostCount(item.count)));
        }

        const end = make("span", "pp-rt-chip-end");
        if (added) {
          end.append(make("span", "pp-rt-added-check", "\u2713"));
        } else {
          const swapBtn = make("button", "pp-rt-swap-btn");
          swapBtn.type = "button";
          swapBtn.dataset.rtSwap = String(idx);
          swapBtn.title = `Replace ${seedMeta.tag} with ${item.tag} (Shift+Click)`;
          swapBtn.setAttribute("aria-label", `Replace ${seedMeta.tag} with ${item.tag}`);
          swapBtn.innerHTML = svgIcon("refresh", 11);
          end.append(swapBtn);
        }

        chip.append(led, copy, end);
        grid.append(chip);
      }

      secEl.append(grid);
      canvasEl.append(secEl);
    }

    if (activeIndex < 0 || activeIndex >= visibleEntries.length || isTagPresent(visibleEntries[activeIndex]?.tag, present)) {
      activeIndex = firstSelectableIndex(present);
      syncActiveChip();
    }
  }

  function renderAll() {
    const present = currentPresentTags();
    renderTree(present);
    renderStage(present);
    syncSessionChrome();
  }

  function positionPopover() {
    if (closed) return;
    let ax = anchorPoint?.x;
    let ay = anchorPoint?.y;
    let lineH = 18;
    if (!Number.isFinite(ax) || !Number.isFinite(ay)) {
      const coords = getCaretCoords(editor, Math.min(seedToken.outerEnd, (editor.value || "").length));
      ax = coords.left;
      ay = coords.top;
      lineH = coords.lineHeight || 18;
    }
    const pad = 12;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const targetH = compactMode ? 440 : 540;
    const belowTop = ay + lineH + 8;
    const roomBelow = vh - belowTop - pad;
    const roomAbove = ay - 8 - pad;
    const placeBelow = roomBelow >= Math.min(targetH, 320) || roomBelow >= roomAbove;
    const availableV = Math.max(260, placeBelow ? roomBelow : roomAbove);
    const maxH = Math.min(targetH, Math.max(260, Math.min(availableV, vh - pad * 2)));

    const decl = presentation.declaration(popover, { portal: true });
    decl?.setProperty("--pp-rt-max-h", `${Math.round(maxH)}px`);

    const rect = popover.getBoundingClientRect();
    const pw = rect.width || (compactMode ? 412 : 664);
    const ph = Math.min(rect.height || maxH, maxH);

    // Center gently around the clicked tag when room permits, clamping strictly to viewport bounds.
    const desiredLeft = ax - Math.min(120, pw * 0.2);
    const left = Math.max(pad, Math.min(desiredLeft, vw - pw - pad));
    const rawTop = placeBelow ? belowTop : ay - ph - 8;
    const top = Math.max(pad, Math.min(rawTop, vh - ph - pad));

    decl?.setProperty("--pp-rt-left", `${Math.round(left)}px`);
    decl?.setProperty("--pp-rt-top", `${Math.round(top)}px`);
  }

  function commitEditorChange(nextText, caretStart, caretEnd, { keepFilterFocus = false } = {}) {
    internalEdit = true;
    try {
      const customApply = applyEdit || editor.__ppPromptTools?.apply;
      if (typeof customApply === "function") {
        customApply(nextText, caretStart, caretEnd);
      } else {
        editor.value = nextText;
        editor.setSelectionRange?.(caretStart, caretEnd);
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      }
      if (!keepFilterFocus) {
        editor.focus({ preventScroll: true });
      }
    } finally {
      internalEdit = false;
    }
  }

  function appendEntry(index) {
    if (closed) return;
    const item = visibleEntries[index];
    if (!item) return;
    const present = currentPresentTags();
    if (isTagPresent(item.tag, present)) return;

    const theme = loadTheme();
    const formatted = formatRelatedTagForInsert(item.tag, {
      category: item.category,
      preferSpaces: readBooruSpacesPreference(),
      seedToken,
      animaArtistFormatting: theme.animaArtistFormatting === true,
    });
    if (!formatted) return;

    const keepFilterFocus = document.activeElement === filterInput;
    const currentText = editor.value || "";
    const result = insertRelatedTagAdjacent(currentText, anchorEnd, formatted);
    anchorEnd = result.nextAnchorEnd;

    const key = normalizeBooruTagKey(item.tag);
    if (!addedSet.has(key)) {
      addedSet.add(key);
      addedInSession.push(item.tag);
    }
    recordInsertedTags(formatted, item.category || "general");
    commitEditorChange(result.text, result.insertEnd, result.insertEnd, { keepFilterFocus });

    const nextPresent = currentPresentTags();
    activeIndex = stepSelectableIndex(index, 1, nextPresent);
    renderAll();
  }

  async function replaceWithEntry(index) {
    if (closed) return;
    const item = visibleEntries[index];
    if (!item) return;
    const present = currentPresentTags();
    if (isTagPresent(item.tag, present)) return;

    const theme = loadTheme();
    const formatted = formatRelatedTagForInsert(item.tag, {
      category: item.category,
      preferSpaces: readBooruSpacesPreference(),
      seedToken,
      animaArtistFormatting: theme.animaArtistFormatting === true,
    });
    if (!formatted) return;

    const currentText = editor.value || "";
    if (currentText.slice(seedToken.innerStart, seedToken.innerEnd) !== seedToken.rawInner) {
      close({ restoreFocus: true });
      return;
    }

    const oldOuterEnd = seedToken.outerEnd;
    const swapped = replaceSeedBooruTag(currentText, seedToken, formatted);
    const delta = swapped.nextToken.outerEnd - oldOuterEnd;
    seedToken = swapped.nextToken;
    anchorEnd = Math.max(seedToken.outerEnd, anchorEnd + delta);
    seedMeta = {
      tag: item.tag,
      category: item.category || "general",
      facet: item.facet || "general",
      count: item.count || 0,
      matched_alias: "",
    };

    recordInsertedTags(formatted, item.category || "general");
    commitEditorChange(swapped.text, swapped.end, swapped.end);
    syncHeader();

    swapAbort?.abort();
    swapAbort = typeof AbortController === "function" ? new AbortController() : null;
    try {
      const refreshedExisting = extractPromptBooruTags(editor.value || "");
      refreshedExisting.delete(normalizeBooruTagKey(seedMeta.tag));
      const fresh = await fetchRelated(seedMeta.tag, refreshedExisting, {
        limit,
        signal: swapAbort?.signal,
      });
      if (closed) return;
      if (fresh?.found && fresh?.seed) {
        seedMeta = fresh.seed;
        relatedItems = Array.isArray(fresh.items) ? fresh.items : [];
        relatedFolders = Array.isArray(fresh.folders) && fresh.folders.length
          ? fresh.folders
          : buildFallbackFolders(relatedItems);
        activeView = { source: "all", id: "__all__", label: "All Related", facet: seedMeta.facet || "all" };
        filterQuery = "";
        filterInput.value = "";
        syncHeader();
        activeIndex = -1;
        renderAll();
        positionPopover();
      } else {
        close({ restoreFocus: true });
      }
    } catch (error) {
      if (error?.name !== "AbortError" && !closed) {
        renderAll();
      }
    }
  }

  // ---- Interactions inside Studio ----
  // Keep focus in the editor on all studio clicks EXCEPT clicking into the inline filter input.
  popover.addEventListener("mousedown", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target === filterInput) {
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.button !== 0) return;

    if (target.closest("[data-rt-close]")) {
      close({ restoreFocus: true });
      return;
    }
    if (target.closest("[data-rt-toggle-compact]")) {
      compactMode = !compactMode;
      writeStudioCompactPreference(compactMode);
      syncCompactButton();
      positionPopover();
      return;
    }
    if (target.closest("[data-rt-clear-filter]")) {
      filterQuery = "";
      filterInput.value = "";
      activeIndex = -1;
      renderAll();
      filterInput.focus({ preventScroll: true });
      return;
    }

    const domainBtn = target.closest("[data-rt-domain-toggle]");
    if (domainBtn) {
      const domId = domainBtn.dataset.rtDomainToggle;
      if (expandedDomains.has(domId)) expandedDomains.delete(domId);
      else expandedDomains.add(domId);
      renderTree();
      return;
    }

    const navBtn = target.closest("[data-rt-nav-source]");
    if (navBtn) {
      const src = navBtn.dataset.rtNavSource;
      const id = navBtn.dataset.rtNavId;
      filterQuery = "";
      filterInput.value = "";
      if (src === "all") {
        activeView = { source: "all", id: "__all__", label: "All Related", facet: seedMeta.facet || "all" };
      } else if (src === "related") {
        const folder = relatedFolders.find((f) => f.id === id);
        activeView = { source: "related", id, label: folder?.label || id, facet: folder?.facet || "pair" };
      } else if (src === "tree") {
        const found = findTreeFolderById(id);
        activeView = {
          source: "tree",
          id,
          label: found ? `${found.domain.label} \u203a ${found.folder.label}` : id,
          facet: found?.folder?.facet || found?.domain?.facet || "all",
        };
      }
      activeIndex = -1;
      canvasEl.scrollTop = 0;
      renderAll();
      return;
    }

    const swapBtn = target.closest("[data-rt-swap]");
    if (swapBtn) {
      const idx = Number(swapBtn.dataset.rtSwap);
      if (Number.isFinite(idx)) replaceWithEntry(idx);
      return;
    }

    const chip = target.closest(".pp-rt-chip");
    if (!chip || chip.classList.contains("is-added")) return;
    const idx = Number(chip.dataset.rtIndex);
    if (!Number.isFinite(idx)) return;
    if (event.shiftKey) replaceWithEntry(idx);
    else appendEntry(idx);
  });

  popover.addEventListener("mouseover", (event) => {
    const chip = event.target instanceof Element ? event.target.closest(".pp-rt-chip") : null;
    if (!chip || chip.classList.contains("is-added")) return;
    const idx = Number(chip.dataset.rtIndex);
    if (Number.isFinite(idx) && idx !== activeIndex) {
      activeIndex = idx;
      syncActiveChip();
    }
  });

  popover.addEventListener("wheel", (event) => {
    event.stopPropagation();
  }, { passive: true });

  filterInput.addEventListener("input", () => {
    filterQuery = filterInput.value || "";
    activeIndex = -1;
    canvasEl.scrollTop = 0;
    renderAll();
  });

  filterInput.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (filterQuery) {
        filterQuery = "";
        filterInput.value = "";
        activeIndex = -1;
        renderAll();
      } else {
        close({ restoreFocus: true });
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const next = stepSelectableIndex(activeIndex, event.key === "ArrowDown" ? 1 : -1);
      if (next >= 0) {
        event.preventDefault();
        event.stopPropagation();
        activeIndex = next;
        syncActiveChip();
      }
      return;
    }
    if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (activeIndex >= 0 && visibleEntries[activeIndex] && !isTagPresent(visibleEntries[activeIndex].tag)) {
        event.preventDefault();
        event.stopPropagation();
        if (event.shiftKey) replaceWithEntry(activeIndex);
        else appendEntry(activeIndex);
      }
    }
  });

  popover.addEventListener("keydown", (event) => {
    if (event.target === filterInput) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close({ restoreFocus: true });
    }
  });

  function handleDocMouseDown(event) {
    if (closed) return;
    if (!popover.contains(event.target)) {
      close({ restoreFocus: false });
    }
  }

  function handleEditorKeyDown(event) {
    if (closed) return;
    if (event.isComposing || event.keyCode === 229) {
      close({ restoreFocus: false });
      return;
    }
    if (isComfyQueueShortcut(event)) {
      close({ restoreFocus: false });
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      close({ restoreFocus: true });
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const next = stepSelectableIndex(activeIndex, event.key === "ArrowDown" ? 1 : -1);
      if (next >= 0) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        activeIndex = next;
        syncActiveChip();
      }
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      const present = currentPresentTags();
      const targetIdx = event.key === "Home"
        ? firstSelectableIndex(present)
        : stepSelectableIndex(0, -1, present);
      if (targetIdx >= 0) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        activeIndex = targetIdx;
        syncActiveChip();
      }
      return;
    }
    if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (activeIndex >= 0 && visibleEntries[activeIndex] && !isTagPresent(visibleEntries[activeIndex].tag)) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (event.shiftKey) replaceWithEntry(activeIndex);
        else appendEntry(activeIndex);
        return;
      }
    }

    // Zero typing interference: any character key, Backspace, Delete, Tab, or edit shortcut
    // immediately dismisses the studio and flows natively to the editor & autocomplete.
    const isModifierOnly = ["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(event.key);
    if (!isModifierOnly) {
      close({ restoreFocus: false });
    }
  }

  function handleEditorInput() {
    if (!closed && !internalEdit) {
      close({ restoreFocus: false });
    }
  }

  function handleEditorComposition() {
    if (!closed) close({ restoreFocus: false });
  }

  function handleEditorBlur(event) {
    if (closed) return;
    const next = event.relatedTarget;
    if (next && popover.contains(next)) return;
    close({ restoreFocus: false });
  }

  function handleViewportChange(event) {
    if (closed) return;
    if (event.target instanceof Node && popover.contains(event.target)) return;
    if (event.type === "resize") close({ restoreFocus: false });
    else positionPopover();
  }

  function close({ restoreFocus = false } = {}) {
    if (closed) return;
    closed = true;
    swapAbort?.abort();
    document.removeEventListener("mousedown", handleDocMouseDown, true);
    document.removeEventListener("scroll", handleViewportChange, true);
    window.removeEventListener("resize", handleViewportChange);
    editor.removeEventListener("keydown", handleEditorKeyDown, true);
    editor.removeEventListener("input", handleEditorInput, true);
    editor.removeEventListener("compositionstart", handleEditorComposition, true);
    editor.removeEventListener("blur", handleEditorBlur);
    cleanupKeys();
    cleanupTheme();
    presentation.cleanup();
    popover.remove();
    if (activePopover?.popover === popover) activePopover = null;
    if (restoreFocus && editor.isConnected) {
      editor.focus({ preventScroll: true });
    }
  }

  document.addEventListener("mousedown", handleDocMouseDown, true);
  document.addEventListener("scroll", handleViewportChange, true);
  window.addEventListener("resize", handleViewportChange);
  editor.addEventListener("keydown", handleEditorKeyDown, true);
  editor.addEventListener("input", handleEditorInput, true);
  editor.addEventListener("compositionstart", handleEditorComposition, true);
  editor.addEventListener("blur", handleEditorBlur);

  syncHeader();
  renderAll();
  activePopover = { popover, editor, close };
  positionPopover();

  // Lazily hydrate the 10-domain Prompt Explorer tree (cached in memory after first open).
  if (!treeDomains.length) {
    loadCategoryTree().then((tree) => {
      if (closed) return;
      treeDomains = Array.isArray(tree?.domains) ? tree.domains : [];
      if (treeDomains.length) renderTree();
    });
  }

  return activePopover;
}

/**
 * Attach configurable Related Tags triggers (`click`, `modifier`, `manual` Alt+R) to an editor.
 * Returns a cleanup function that removes all listeners and closes any open studio for this editor.
 */
export function attachRelatedTags(editor, { applyEdit = null } = {}) {
  if (!editor) return () => {};
  let pointerDown = null;

  const onMouseDown = (event) => {
    if (event.button !== 0) {
      pointerDown = null;
      return;
    }
    pointerDown = { x: event.clientX, y: event.clientY, time: Date.now() };
  };

  const onClick = (event) => {
    const down = pointerDown;
    pointerDown = null;

    const settings = relatedTagsSettings();
    if (!settings.enabled || settings.mode === "manual") return;
    if (event.button !== 0 || event.detail > 1) return;
    if (editor.readOnly || editor.disabled || editor.getAttribute("aria-readonly") === "true") return;

    // Require zero drag distance and no active range selection.
    if (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 3) return;
    if (editor.selectionStart !== editor.selectionEnd) return;

    const hasModifier = event.altKey || event.ctrlKey || event.metaKey;
    if (settings.mode === "click") {
      if (hasModifier || event.shiftKey) return;
    } else if (settings.mode === "modifier") {
      if (!hasModifier || event.shiftKey) return;
    } else {
      return;
    }

    const hitOffset = editorOffsetAtPoint(editor, event.clientX, event.clientY);
    const offset = hitOffset >= 0 ? hitOffset : (editor.selectionStart ?? -1);
    const token = findBooruTagTokenAt(editor.value || "", offset);
    if (!token) return;

    if (settings.mode === "modifier") {
      event.preventDefault();
      event.stopPropagation();
    }

    openRelatedTags(editor, {
      offset,
      anchorPoint: { x: event.clientX, y: event.clientY + 6 },
      applyEdit,
      passive: settings.mode === "click",
      explicit: settings.mode === "modifier",
    });
  };

  const onKeyDown = (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.code === "KeyR") {
      const settings = relatedTagsSettings();
      if (!settings.enabled) return;
      if (editor.readOnly || editor.disabled || editor.getAttribute("aria-readonly") === "true") return;
      event.preventDefault();
      event.stopPropagation();
      openRelatedTags(editor, {
        offset: editor.selectionStart ?? 0,
        applyEdit,
        passive: false,
        explicit: true,
      });
    }
  };

  editor.addEventListener("mousedown", onMouseDown);
  editor.addEventListener("click", onClick);
  editor.addEventListener("keydown", onKeyDown);

  return () => {
    if (activePopover?.editor === editor) closeRelatedTags({ restoreFocus: false });
    editor.removeEventListener("mousedown", onMouseDown);
    editor.removeEventListener("click", onClick);
    editor.removeEventListener("keydown", onKeyDown);
  };
}
