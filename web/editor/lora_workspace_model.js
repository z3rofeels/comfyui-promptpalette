import { normalizeFolderPath, loraFolderPath, folderMatchesTarget, matchesFavoriteFolders } from "./lora_fave_folders.js";

/**
 * Decode and normalize a LoRA catalog path into clean POSIX display form.
 */
export function cleanLoraPath(name) {
  if (typeof name !== "string") return "";
  try {
    return decodeURIComponent(name).replace(/\\/g, "/");
  } catch {
    return name.replace(/\\/g, "/");
  }
}

/**
 * Return the human-readable filename stem without folder path or extension.
 */
export function loraShortTitle(name) {
  const clean = cleanLoraPath(name);
  const base = clean.split("/").pop() || clean;
  return base.replace(/\.[^./]+$/, "");
}

/**
 * Normalize a LoRA filename stem to detect duplicates, versioned siblings,
 * or identically named files living in different folders.
 * Strips common version/architecture suffixes (e.g. _v1, -v2.0, _xl, _sdxl, _flux, _pony, _il).
 */
export function loraStemKey(name) {
  const stem = loraShortTitle(name).toLocaleLowerCase();
  const stripped = stem
    .replace(/[\s._-]+(?:v\d+(?:[._]\d+)*|ver\d+|r\d+|epoch\d+|step\d+|fp16|fp8|bf16|pruned|fixed|final|latest)$/i, "")
    .replace(/[\s._-]+(?:sdxl|xl|flux|pony|illustrious|il|sd15|sd1\.5|anima|qwen|moss|krea)$/i, "")
    .replace(/[\s._-]+(?:v\d+(?:[._]\d+)*)$/i, "")
    .replace(/[^a-z0-9]+/g, "");
  return stripped || stem.replace(/[^a-z0-9]+/g, "");
}

/**
 * Build a map from stemKey -> array of LoRA catalog names that share a stem
 * (duplicates across folders or closely versioned siblings), plus a Set of
 * all names belonging to a group of size >= 2.
 */
export function buildDuplicateIndex(names) {
  const byStem = new Map();
  for (const name of names) {
    const key = loraStemKey(name);
    if (!key || key.length < 3) continue;
    let bucket = byStem.get(key);
    if (!bucket) {
      bucket = [];
      byStem.set(key, bucket);
    }
    bucket.push(name);
  }
  const duplicateNames = new Set();
  const groups = new Map();
  for (const [key, bucket] of byStem.entries()) {
    if (bucket.length >= 2) {
      groups.set(key, bucket);
      for (const n of bucket) duplicateNames.add(n);
    }
  }
  return { duplicateNames, groups };
}

/**
 * Find similar or sibling LoRAs for a given LoRA:
 * 1) Same normalized stem (version siblings / cross-folder duplicates)
 * 2) Same folder neighbors (up to limit)
 */
export function findSimilarLoras(targetName, names, duplicateIndex = null, limit = 6) {
  if (!targetName || !Array.isArray(names) || !names.length) return [];
  const key = loraStemKey(targetName);
  const stemMatches = (duplicateIndex?.groups?.get(key) || [])
    .filter(n => n !== targetName)
    .map(name => ({ name, reason: "similar" }));

  const targetFolder = loraFolderPath(targetName);
  const seen = new Set([targetName, ...stemMatches.map(m => m.name)]);
  const folderMatches = [];
  if (targetFolder && stemMatches.length < limit) {
    for (const n of names) {
      if (seen.has(n)) continue;
      if (loraFolderPath(n) === targetFolder) {
        seen.add(n);
        folderMatches.push({ name: n, reason: "folder" });
        if (stemMatches.length + folderMatches.length >= limit) break;
      }
    }
  }
  return [...stemMatches.slice(0, limit), ...folderMatches].slice(0, limit);
}

/**
 * Build a hierarchical folder tree from catalog LoRA names.
 * Each node has: { path, name, depth, directCount, totalCount, isFavorite, children }.
 */
export function buildLoraFolderTree(names, favoriteFolders = new Set()) {
  const root = { path: "", name: "", depth: -1, directCount: 0, totalCount: 0, isFavorite: false, childrenMap: new Map() };
  const favSet = favoriteFolders instanceof Set ? favoriteFolders : new Set(favoriteFolders || []);

  for (const rawName of names) {
    const folder = loraFolderPath(rawName);
    root.totalCount += 1;
    if (!folder) {
      root.directCount += 1;
      continue;
    }
    const parts = folder.split("/").filter(Boolean);
    let cursor = root;
    let accum = "";
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      accum = accum ? `${accum}/${part}` : part;
      let child = cursor.childrenMap.get(part);
      if (!child) {
        child = {
          path: accum,
          name: part,
          depth: i,
          directCount: 0,
          totalCount: 0,
          isFavorite: favSet.has(accum),
          childrenMap: new Map(),
        };
        cursor.childrenMap.set(part, child);
      }
      child.totalCount += 1;
      if (i === parts.length - 1) child.directCount += 1;
      cursor = child;
    }
  }

  const finalize = (node) => {
    const children = [...node.childrenMap.values()]
      .map(finalize)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    return {
      path: node.path,
      name: node.name,
      depth: node.depth,
      directCount: node.directCount,
      totalCount: node.totalCount,
      isFavorite: favSet.has(node.path),
      children,
    };
  };

  return {
    rootDirectCount: root.directCount,
    totalCount: root.totalCount,
    children: finalize(root).children,
  };
}

/**
 * Collect distinct base models discovered in loaded metadata cache, sorted by frequency.
 */
export function collectBaseModelFacets(names, metadataCache) {
  const counts = new Map();
  for (const name of names) {
    const bm = String(metadataCache.get(name)?.base_model || "").trim();
    if (!bm) continue;
    counts.set(bm, (counts.get(bm) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([model, count]) => ({ model, count }))
    .sort((a, b) => b.count - a.count || a.model.localeCompare(b.model));
}

/**
 * Format compact Model / CLIP strength label for cards and active badges.
 */
export function formatStrengthBadge(model, clip = model) {
  const fmt = (n) => {
    const num = Number(n);
    if (!Number.isFinite(num)) return "1.0";
    const fixed = Number(num.toFixed(2));
    return Number.isInteger(fixed) ? fixed.toFixed(1) : String(fixed);
  };
  const m = Number(model);
  const c = Number(clip);
  if (m === 0 && c === 0) return "Muted";
  if (Math.abs(m - c) < 1e-4) return fmt(m);
  return `${fmt(m)} / ${fmt(c)}`;
}

/**
 * Parse a comma-separated sweep text into clean numeric values for pill editing.
 */
export function parseSweepSteps(text) {
  if (typeof text !== "string" || !text.trim()) return [];
  const out = [];
  for (const part of text.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const val = Number(trimmed);
    if (Number.isFinite(val) && Math.abs(val) <= 100) {
      out.push(Number(val.toFixed(2)));
    }
  }
  return out;
}

/**
 * Filter and sort LoRA catalog names across search, smart view, base model,
 * folder, and sort options.
 */
export function filterAndSortLoras({
  names,
  query = "",
  activeFilter = "all",
  selectedFolder = "all",
  baseModelFilter = "all",
  activeSort = "name-asc",
  favorites,
  favoriteFolders,
  authoredNames,
  duplicateNames,
  metadataCache,
}) {
  const q = String(query || "").trim().toLocaleLowerCase();
  const normalizedFolder = selectedFolder === "all" || selectedFolder === "__root__"
    ? selectedFolder
    : normalizeFolderPath(selectedFolder);

  const hits = names.filter((name) => {
    const meta = metadataCache.get(name);
    if (q) {
      const lower = name.toLocaleLowerCase();
      const matched = lower.includes(q)
        || [meta?.base_model, meta?.title, meta?.author, ...(meta?.triggers || []), ...(meta?.tags || [])]
          .some(v => typeof v === "string" && v.toLocaleLowerCase().includes(q));
      if (!matched) return false;
    }

    if (activeFilter === "favorites" && !favorites.has(name)) return false;
    if (activeFilter === "fave-folders" && !matchesFavoriteFolders(name, favoriteFolders)) return false;
    if (activeFilter === "active" && !authoredNames.has(name)) return false;
    if (activeFilter === "triggers" && !(meta?.triggers?.length > 0)) return false;
    if (activeFilter === "missing-preview" && meta?.has_preview !== false) return false;
    if (activeFilter === "duplicates" && !duplicateNames?.has(name)) return false;

    if (baseModelFilter !== "all") {
      const bm = String(meta?.base_model || "").trim();
      if (bm !== baseModelFilter) return false;
    }

    if (normalizedFolder === "__root__") {
      if (loraFolderPath(name) !== "") return false;
    } else if (normalizedFolder && normalizedFolder !== "all") {
      if (!folderMatchesTarget(loraFolderPath(name), normalizedFolder)) return false;
    }

    return true;
  });

  hits.sort((a, b) => {
    if (activeSort === "active") {
      const diff = Number(authoredNames.has(b)) - Number(authoredNames.has(a));
      if (diff !== 0) return diff;
    } else if (activeSort === "favs") {
      const diff = Number(favorites.has(b)) - Number(favorites.has(a));
      if (diff !== 0) return diff;
    } else if (activeSort === "name-desc") {
      return loraShortTitle(b).localeCompare(loraShortTitle(a), undefined, { numeric: true, sensitivity: "base" }) || b.localeCompare(a);
    } else if (activeSort === "folder") {
      const fA = a.replace(/\\/g, "/"), fB = b.replace(/\\/g, "/");
      const diff = fA.localeCompare(fB, undefined, { numeric: true, sensitivity: "base" });
      if (diff !== 0) return diff;
    } else if (activeSort === "triggers") {
      const tA = metadataCache.get(a)?.triggers?.length || 0;
      const tB = metadataCache.get(b)?.triggers?.length || 0;
      if (tB !== tA) return tB - tA;
    }
    return loraShortTitle(a).localeCompare(loraShortTitle(b), undefined, { numeric: true, sensitivity: "base" }) || a.localeCompare(b);
  });

  return hits;
}
