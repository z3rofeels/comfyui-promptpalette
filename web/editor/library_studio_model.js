import { jsonObjectRanges } from "../engine/json_literals.js";
import { categoryOf, isRecipeCategory, hashStr, categoryColorFromHue } from "./text_utils.js";

const WILDCARD_TOKEN_RE = /__([+\-*%~@]?)([A-Za-z0-9_\-/*]+)__/g;

export const WILDCARD_MODES = Object.freeze([
  { id: "", short: "Random", label: "Seeded random", hint: "Pick one seeded line per generation (__name__)" },
  { id: "+", short: "+ Seq", label: "Sequential", hint: "Advance to the next line each run (__+name__)" },
  { id: "-", short: "- Rev", label: "Reverse", hint: "Step backward through lines each run (__-name__)" },
  { id: "*", short: "* All", label: "Combinatorial", hint: "Expand every line in Combinatorial batches (__*name__)" },
  { id: "%", short: "% Uniq", label: "Unique", hint: "Avoid repeating already-picked lines in the prompt (__%name__)" },
  { id: "~", short: "~ Shuf", label: "Shuffle", hint: "Draw without replacement from a shuffled deck (__~name__)" },
  { id: "@", short: "@ Lock", label: "Locked", hint: "Reuse the exact same pick wherever referenced (__@name__)" },
]);

export function libraryStudioSettings(theme) {
  return {
    enabled: theme?.libraryStudioAutocomplete === true,
  };
}

export function leafOfPath(path) {
  const parts = String(path || "").split("/");
  return parts[parts.length - 1] || "";
}

export function dirOfPath(path) {
  const parts = String(path || "").split("/");
  return parts.length > 1 ? parts.slice(0, -1).join("/") : "";
}

export function normalizeLibraryStudioItems(rawItems) {
  if (!Array.isArray(rawItems) || !rawItems.length) return [];
  const seen = new Set();
  const normalized = [];
  for (const raw of rawItems) {
    const path = String(typeof raw === "string" ? raw : raw?.path || "").trim();
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const leaf = leafOfPath(path);
    const dir = dirOfPath(path);
    const category = categoryOf(path);
    const isRecipe = isRecipeCategory(category);
    const segments = dir ? dir.split("/").filter(Boolean) : [];
    const topFolder = isRecipe ? "RECIPES" : (segments[0] || "misc");
    const subFolder = isRecipe
      ? segments.slice(1).join("/")
      : segments.length > 1
        ? segments.slice(1).join("/")
        : "";
    const countNum = Number(typeof raw === "object" ? raw?.count : 0);
    normalized.push({
      path,
      lowerPath: path.toLowerCase(),
      leaf,
      lowerLeaf: leaf.toLowerCase(),
      dir,
      lowerDir: dir.toLowerCase(),
      category,
      topFolder,
      subFolder,
      segments,
      isRecipe,
      count: Number.isFinite(countNum) && countNum > 0 ? Math.round(countNum) : 0,
      type: typeof raw === "object" && raw?.type ? String(raw.type) : "txt",
    });
  }
  normalized.sort((a, b) => a.path.localeCompare(b.path));
  return normalized;
}

export function resolveLibraryCategoryColor(category, theme = {}, surfaceHex = null) {
  const key = String(category || "misc");
  const pin = theme?.categoryPins?.[key];
  if (pin) return pin;
  const hue = ((hashStr(key) % 360) + (Number(theme?.hueRotate) || 0)) % 360;
  const sat = Number(theme?.saturation) || 58;
  return surfaceHex ? categoryColorFromHue(hue, sat, surfaceHex) : categoryColorFromHue(hue, sat);
}

/**
 * Scan prompt text once (O(prompt)) for active __wildcard__ references,
 * ignoring `#` comment lines and literal JSON object blocks.
 */
export function extractPromptLibraryPaths(promptText) {
  const source = String(promptText || "");
  const present = new Set();
  if (!source.includes("__")) return present;

  const protectedSpans = [];
  let lineStart = 0;
  while (lineStart < source.length) {
    const nl = source.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? source.length : nl;
    if (/^\s*#/.test(source.slice(lineStart, lineEnd))) {
      protectedSpans.push({ start: lineStart, end: lineEnd });
    }
    lineStart = nl === -1 ? source.length : nl + 1;
  }
  for (const span of jsonObjectRanges(source)) {
    protectedSpans.push(span);
  }
  protectedSpans.sort((a, b) => a.start - b.start);

  const isProtected = (offset) => {
    for (const span of protectedSpans) {
      if (offset < span.start) return false;
      if (offset >= span.start && offset < span.end) return true;
    }
    return false;
  };

  WILDCARD_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = WILDCARD_TOKEN_RE.exec(source)) !== null) {
    if (isProtected(match.index)) continue;
    const key = String(match[2] || "").trim().toLowerCase();
    if (key) present.add(key);
  }
  return present;
}

/**
 * Build the hierarchical, color-coded folder tree from normalized library items.
 */
export function buildLibraryFolderTree(
  items,
  { pinned = new Set(), recents = [], inPromptPaths = new Set() } = {},
) {
  const list = Array.isArray(items) ? items : [];
  const pinSet = pinned instanceof Set ? pinned : new Set(pinned || []);
  const recentSet = new Set(Array.isArray(recents) ? recents : []);
  const presentSet = inPromptPaths instanceof Set ? inPromptPaths : new Set(inPromptPaths || []);

  let totalInPrompt = 0;
  let favoriteCount = 0;
  let favoriteInPrompt = 0;
  let recentCount = 0;
  let recentInPrompt = 0;
  let recipeCount = 0;
  let recipeInPrompt = 0;

  const domainMap = new Map();

  for (const item of list) {
    const inPrompt = presentSet.has(item.lowerPath);
    if (inPrompt) totalInPrompt += 1;

    if (pinSet.has(item.path)) {
      favoriteCount += 1;
      if (inPrompt) favoriteInPrompt += 1;
    }
    if (recentSet.has(item.path)) {
      recentCount += 1;
      if (inPrompt) recentInPrompt += 1;
    }
    if (item.isRecipe) {
      recipeCount += 1;
      if (inPrompt) recipeInPrompt += 1;
    }

    const domKey = item.topFolder || "misc";
    let domain = domainMap.get(domKey);
    if (!domain) {
      domain = {
        id: domKey,
        label: domKey,
        category: domKey,
        isRecipe: item.isRecipe,
        count: 0,
        inPromptCount: 0,
        directCount: 0,
        folderMap: new Map(),
      };
      domainMap.set(domKey, domain);
    }
    domain.count += 1;
    if (inPrompt) domain.inPromptCount += 1;

    if (item.subFolder) {
      const folderId = item.category;
      let folder = domain.folderMap.get(folderId);
      if (!folder) {
        folder = {
          id: folderId,
          label: item.subFolder,
          category: folderId,
          domainId: domKey,
          count: 0,
          inPromptCount: 0,
        };
        domain.folderMap.set(folderId, folder);
      }
      folder.count += 1;
      if (inPrompt) folder.inPromptCount += 1;
    } else {
      domain.directCount += 1;
    }
  }

  const domains = [...domainMap.values()]
    .map((dom) => {
      const folders = [...dom.folderMap.values()].sort((a, b) => a.label.localeCompare(b.label));
      return {
        id: dom.id,
        label: dom.label,
        category: dom.category,
        isRecipe: dom.isRecipe,
        count: dom.count,
        inPromptCount: dom.inPromptCount,
        directCount: dom.directCount,
        folders,
      };
    })
    .sort((a, b) => {
      if (a.isRecipe !== b.isRecipe) return a.isRecipe ? 1 : -1;
      if ((a.id === "misc") !== (b.id === "misc")) return a.id === "misc" ? 1 : -1;
      return a.label.localeCompare(b.label);
    });

  return {
    summary: {
      total: list.length,
      inPromptCount: totalInPrompt,
      favoriteCount,
      favoriteInPrompt,
      recentCount,
      recentInPrompt,
      recipeCount,
      recipeInPrompt,
    },
    domains,
  };
}

function scoreLibraryItem(item, queryLower, words, pinSet, recentRank) {
  if (!queryLower) return 0;
  let score = Infinity;
  if (item.lowerLeaf === queryLower) score = 0;
  else if (item.lowerLeaf.startsWith(queryLower)) score = 10;
  else if (item.lowerLeaf.includes(queryLower)) score = 20;
  else if (item.lowerPath === queryLower) score = 5;
  else if (item.lowerPath.startsWith(queryLower)) score = 15;
  else if (item.lowerPath.includes(queryLower)) score = 30;
  else if (words.length > 1 && words.every((w) => item.lowerPath.includes(w))) score = 40;
  else return Infinity;

  if (pinSet.has(item.path)) score -= 3;
  const rIdx = recentRank.get(item.path);
  if (rIdx != null) score -= Math.max(0.5, 2.5 - rIdx * 0.15);
  return score;
}

/**
 * Filter, rank, and group library entries into color-coded sections for the Studio chip grid.
 */
export function computeLibraryStudioSections(
  items,
  {
    query = "",
    activeView = { source: "all", id: "__all__" },
    searchScope = null,
    sort = "alpha",
    pinned = new Set(),
    recents = [],
    inPromptPaths = new Set(),
    limit = 160,
  } = {},
) {
  const list = Array.isArray(items) ? items : [];
  const pinSet = pinned instanceof Set ? pinned : new Set(pinned || []);
  const recentList = Array.isArray(recents) ? recents : [];
  const recentRank = new Map(recentList.map((p, i) => [p, i]));
  const presentSet = inPromptPaths instanceof Set ? inPromptPaths : new Set(inPromptPaths || []);
  const q = String(query || "").trim().toLowerCase();
  const words = q ? q.split(/[\s_/]+/).filter(Boolean) : [];
  const maxItems = Math.max(20, Number(limit) || 160);
  const sortMode = ["alpha", "lines", "inPrompt"].includes(sort) ? sort : "alpha";

  const viewSource = activeView?.source || "all";
  const viewId = activeView?.id || "__all__";

  const matchedDomainCounts = new Map();
  const matchedFolderCounts = new Map();

  let scoped = list;
  if (!q) {
    if (viewSource === "favorites") {
      scoped = list.filter((it) => pinSet.has(it.path));
    } else if (viewSource === "recents") {
      const byPath = new Map(list.map((it) => [it.path, it]));
      scoped = recentList.map((p) => byPath.get(p)).filter(Boolean);
    } else if (viewSource === "recipes") {
      scoped = list.filter((it) => it.isRecipe);
    } else if (viewSource === "domain") {
      scoped = list.filter((it) => it.topFolder === viewId);
    } else if (viewSource === "folder") {
      scoped = list.filter((it) => it.category === viewId);
    }
    if (viewSource !== "recents") {
      if (sortMode === "lines") {
        scoped = scoped.slice().sort((a, b) => (b.count - a.count) || a.path.localeCompare(b.path));
      } else if (sortMode === "inPrompt") {
        scoped = scoped.slice().sort((a, b) => {
          const aIn = presentSet.has(a.lowerPath) ? 0 : 1;
          const bIn = presentSet.has(b.lowerPath) ? 0 : 1;
          return (aIn - bIn) || a.path.localeCompare(b.path);
        });
      }
    }
  } else {
    // Live search always scans the full library so typing `__` never hides a match in another folder,
    // while recording per-folder match counts and honoring optional search-within-folder narrowing.
    const scored = [];
    for (const item of list) {
      const score = scoreLibraryItem(item, q, words, pinSet, recentRank);
      if (Number.isFinite(score)) {
        matchedDomainCounts.set(item.topFolder, (matchedDomainCounts.get(item.topFolder) || 0) + 1);
        if (item.subFolder) {
          matchedFolderCounts.set(item.category, (matchedFolderCounts.get(item.category) || 0) + 1);
        }
        if (searchScope?.source === "domain" && item.topFolder !== searchScope.id) continue;
        if (searchScope?.source === "folder" && item.category !== searchScope.id) continue;
        scored.push({ item, score });
      }
    }
    scored.sort((a, b) => {
      if (sortMode === "lines") return (b.item.count - a.item.count) || (a.score - b.score) || a.item.path.localeCompare(b.item.path);
      if (sortMode === "inPrompt") {
        const aIn = presentSet.has(a.item.lowerPath) ? 0 : 1;
        const bIn = presentSet.has(b.item.lowerPath) ? 0 : 1;
        if (aIn !== bIn) return aIn - bIn;
      }
      return a.score - b.score || a.item.path.length - b.item.path.length || a.item.path.localeCompare(b.item.path);
    });
    scoped = scored.map((entry) => entry.item);
  }

  const totalMatches = scoped.length;
  const visible = scoped.slice(0, maxItems);
  const truncated = totalMatches > visible.length;

  if (!visible.length) {
    return { sections: [], totalMatches: 0, truncated: false, matchedDomainCounts, matchedFolderCounts };
  }

  if (!q && viewSource === "recents") {
    return {
      sections: [{
        id: "sec-recents",
        title: "Recently used",
        category: visible[0]?.category || "misc",
        badge: "Recent",
        items: visible,
      }],
      totalMatches,
      truncated,
      matchedDomainCounts,
      matchedFolderCounts,
    };
  }

  if (!q && viewSource === "folder") {
    return {
      sections: [{
        id: `sec-folder-${viewId}`,
        title: viewId,
        category: viewId,
        badge: "",
        items: visible,
      }],
      totalMatches,
      truncated,
      matchedDomainCounts,
      matchedFolderCounts,
    };
  }

  // Flat sorted list when explicitly sorting by line count or active-in-prompt so order stays obvious.
  if (!q && sortMode !== "alpha") {
    return {
      sections: [{
        id: `sec-sorted-${sortMode}`,
        title: sortMode === "lines" ? "Sorted by line count" : "In prompt first",
        category: visible[0]?.category || "misc",
        badge: sortMode === "lines" ? "Most lines" : "In prompt",
        items: visible,
      }],
      totalMatches,
      truncated,
      matchedDomainCounts,
      matchedFolderCounts,
    };
  }

  // Group into color-coded category sections while preserving section order of first appearance.
  const grouped = new Map();
  for (const item of visible) {
    const key = item.category || "misc";
    let sec = grouped.get(key);
    if (!sec) {
      sec = {
        id: `sec-${key}`,
        title: key,
        category: key,
        badge: item.isRecipe ? "Recipe" : "",
        items: [],
      };
      grouped.set(key, sec);
    }
    sec.items.push(item);
  }

  return {
    sections: [...grouped.values()],
    totalMatches,
    truncated,
    matchedDomainCounts,
    matchedFolderCounts,
  };
}

export function formatWeightNumber(weight) {
  const num = Number(weight);
  if (!Number.isFinite(num)) return "1";
  const clamped = Math.max(0.1, Math.min(2.5, Math.round(num * 100) / 100));
  return String(clamped).replace(/\.0+$/, "").replace(/(\.\d*[1-9])0+$/, "$1");
}

export function wrapWithWeight(expr, weight = 1) {
  const text = String(expr || "").trim();
  if (!text) return "";
  const num = Number(weight);
  if (!Number.isFinite(num) || Math.abs(num - 1) < 0.005) return text;
  return `(${text}:${formatWeightNumber(num)})`;
}

export function formatWildcardInsertion(path, { modifier = "", weight = 1 } = {}) {
  const cleanPath = String(path || "").trim();
  if (!cleanPath) return "";
  const cleanMod = ["+", "-", "*", "%", "~", "@"].includes(modifier) ? modifier : "";
  return wrapWithWeight(`__${cleanMod}${cleanPath}__`, weight);
}

export function formatFolderGlobPath(activeView, domains = []) {
  if (!activeView || !activeView.id) return "";
  const id = String(activeView.id).trim();
  if (!id || id === "misc" || id === "RECIPES" || id.startsWith("RECIPES/")) return "";
  if (activeView.source === "domain") {
    const dom = (domains || []).find((d) => d.id === id);
    if (!dom || dom.isRecipe || dom.count <= 0) return "";
    return dom.folders?.length > 0 ? `${id}/**` : `${id}/*`;
  }
  if (activeView.source === "folder") {
    return `${id}/*`;
  }
  return "";
}

export function formatInlineChoiceFromLines(lines, { modifier = "", weight = 1 } = {}) {
  const clean = (Array.isArray(lines) ? lines : [])
    .map((line) => String(line || "").trim())
    .filter(Boolean);
  if (!clean.length) return "";
  if (clean.length === 1) return wrapWithWeight(clean[0], weight);
  const choiceMod = ["+", "-", "*", "%"].includes(modifier) ? modifier : "";
  return wrapWithWeight(`{${choiceMod}${clean.join("|")}}`, weight);
}

/**
 * Append a wildcard token right after `anchorEnd` in stacking / multi-pick mode,
 * inserting a clean `, ` separator when needed.
 */
export function appendWildcardAdjacent(promptText, anchorEnd, token) {
  const source = String(promptText || "");
  const cleanToken = String(token || "").trim();
  const safeAnchor = Math.max(0, Math.min(source.length, Number(anchorEnd) || 0));
  if (!cleanToken) {
    return { text: source, insertStart: safeAnchor, insertEnd: safeAnchor, nextAnchorEnd: safeAnchor };
  }

  const before = source.slice(0, safeAnchor);
  const after = source.slice(safeAnchor);
  const trimmedBefore = before.replace(/[ \t]+$/, "");
  const needsLeadingComma = trimmedBefore.length > 0 && !/[,;\n|({[]$/.test(trimmedBefore);
  const needsLeadingSpace = trimmedBefore.length > 0 && !/[\s({[|]$/.test(before);
  const prefix = needsLeadingComma ? ", " : (needsLeadingSpace && !before.endsWith(" ") ? " " : "");
  const needsTrailingComma = after.length > 0 && !/^\s*[,;\n|)}\]]/.test(after);
  const suffix = needsTrailingComma ? ", " : "";

  const text = before + prefix + cleanToken + suffix + after;
  const insertStart = before.length + prefix.length;
  const insertEnd = insertStart + cleanToken.length;
  return {
    text,
    insertStart,
    insertEnd,
    nextAnchorEnd: insertEnd,
  };
}
