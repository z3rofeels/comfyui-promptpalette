import { jsonObjectRanges, maskJsonObjects } from "./json_literals.js";

const NUMBER = "[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?";
export const LORA_RE = new RegExp(`<lora:([^:<>\\r\\n]+)(?::(${NUMBER})(?::(${NUMBER}))?)?>`, "gi");
export function loraTags(text) {
  const masked = maskJsonObjects(String(text).split("\n").map(line => /^\s*#/.test(line) ? " ".repeat(line.length) : line).join("\n"));
  return [...masked.matchAll(LORA_RE)].filter(m => m[1].trim() && Number.isFinite(Number(m[2] ?? 1)) && Number.isFinite(Number(m[3] ?? m[2] ?? 1)))
    .map(m => ({ start: m.index, end: m.index + m[0].length, name: m[1].trim(), model: Number(m[2] ?? 1), clip: Number(m[3] ?? m[2] ?? 1), text: m[0] }));
}
export function loraAt(text, position) { return loraTags(text).find(tag => tag.start <= position && position < tag.end) || null; }
// Only top-level tags can move without changing a choice, variable, or rule.
export function standaloneLoraTags(text) {
  const source = maskJsonObjects(String(text).split("\n").map(line => /^\s*#/.test(line) ? " ".repeat(line.length) : line).join("\n"));
  const tokens = new RegExp(`${LORA_RE.source}|__[A-Za-z0-9_\\-/]+\\(|\\)__|[{}]|\\[(?:if|/if|switch|/switch)(?:\\s+[^\\]]+)?\\]`, "gi");
  const safe = new Set();
  let braces = 0, rules = 0, parameters = 0;
  for (const match of source.matchAll(tokens)) {
    const token = match[0];
    if (/^<lora:/i.test(token)) {
      if (!braces && !rules && !parameters && !/__|[{}$\[\]]/.test(match[1])) safe.add(match.index);
    } else if (token === "{") braces++;
    else if (token === "}") braces = Math.max(0, braces - 1);
    else if (token.startsWith("__")) parameters++;
    else if (token === ")__") parameters = Math.max(0, parameters - 1);
    else if (token.startsWith("[/")) rules = Math.max(0, rules - 1);
    else rules++;
  }
  return loraTags(text).filter(tag => safe.has(tag.start));
}
export function loraTagName(name) {
  const normalized = name.replace(/\\/g, "/");
  if (/[\r\n]/.test(normalized)) throw new Error("LoRA filenames cannot contain line breaks in prompt tags.");
  if (/[:<>{}|$%]|__|\[(?:if|elif|else|\/if|switch|case|default|\/switch)\b/i.test(normalized)) return normalized.split("/").map(part => encodeURIComponent(part).replace(/_/g, "%5F")).join("/");
  return normalized;
}
export function buildLoraExpression({ names, model = 1, clip = model, linked = true, strengths = [], mode = "stack", off = false }) {
  if (!names.length) throw new Error("Choose at least one local LoRA.");
  if (names.some(name => !name)) throw new Error("Choose a named LoRA file.");
  if (![model, clip, ...strengths].every(value => Number.isFinite(value) && Math.abs(value) <= 100)) throw new Error("Use finite strengths between −100 and 100.");
  if (mode === "stack" && strengths.length) throw new Error("Choose a variation mode to use a strength sweep.");
  const values = strengths.length ? strengths : [model];
  if (names.length * values.length > 256) throw new Error("Use at most 256 LoRA/strength alternatives.");
  const tag = (name, sm, sc) => `<lora:${name}:${sm}${sm === sc ? "" : `:${sc}`}>`;
  const options = names.flatMap(name => values.map(sm => tag(loraTagName(name), sm, linked ? sm : clip)));
  if (off) {
    const baseline = tag(loraTagName(names[0]), 0, 0);
    if (!options.includes(baseline)) options.push(baseline);
  }
  if (options.length > 256) throw new Error("Use at most 256 LoRA/strength alternatives, including Off.");
  if (mode === "stack") return options.join(" ");
  const prefix = { seeded: "", cycle: "+", previous: "-", random: "*", cartesian: "%", batch: "" }[mode];
  if (prefix === undefined) throw new Error("Unknown LoRA variation mode.");
  return `{${prefix}${options.join("|")}}`;
}

export function formatLoraTag(tag, model = tag.model, clip = tag.clip) {
  const number = value => Number(Math.max(-100, Math.min(100, value)).toFixed(4));
  model = number(model); clip = number(clip);
  return `<lora:${tag.name}:${model}${model === clip ? "" : `:${clip}`}>`;
}

// A mode action may replace a pure LoRA choice, never a surrounding prompt rule.
export function loraChoiceAt(text, position) {
  const tag = loraAt(text, position);
  if (!tag) return null;
  const stack = [], groups = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{") stack.push(i);
    else if (text[i] === "}" && stack.length) {
      const start = stack.pop();
      if (start < tag.start && i >= tag.end && text[start - 1] !== "$") groups.push({ start, end: i + 1 });
    }
  }
  for (const group of groups) {
    let inner = text.slice(group.start + 1, group.end - 1), mode = "";
    if (/^[+\-*~@%]/.test(inner)) { mode = inner[0]; inner = inner.slice(1); }
    const options = inner.split("|").map(value => value.trim());
    if (options.length > 1 && options.every(value => { const tags = loraTags(value); return tags.length === 1 && tags[0].text === value; })) return { ...group, mode, options, tag };
  }
  return { ...tag, mode: "", options: [tag.text], tag };
}

export function loraModeExpression(expression, mode) {
  const options = expression.options.length > 1 ? expression.options : [0.4, 0.7, 1].map(strength => formatLoraTag(expression.tag, strength, expression.tag.model === expression.tag.clip ? strength : expression.tag.clip));
  const prefix = { seeded: "", cycle: "+", previous: "-", random: "*", cartesian: "%", batch: "" }[mode];
  if (prefix === undefined) throw new Error("Unknown LoRA variation mode.");
  return `{${prefix}${options.join("|")}}`;
}

// Reject empty entries rather than silently treating a trailing comma as zero.
export function parseLoraStrengths(text) {
  if (!text.trim()) return [];
  return text.split(",").map(part => {
    const value = Number(part.trim());
    if (!part.trim() || !Number.isFinite(value) || Math.abs(value) > 100)
      throw new Error("Separate strengths between −100 and 100 with commas; leave no empty entries.");
    return value;
  });
}

export function missingLoraTriggers(source, triggers) {
  const plain = maskJsonObjects(source.split("\n").map(line => /^\s*#/.test(line) ? "" : line).join("\n")).replace(LORA_RE, " ").toLocaleLowerCase();
  const seen = new Set();
  return triggers.split(/[,;\n]+/).map(s => s.trim()).filter(word => {
    const key = word.toLocaleLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return !new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escaped}(?=$|[^\\p{L}\\p{N}_])`, "u").test(plain);
  }).join(", ");
}

export const LORA_DOCK_HEADER = "# --- LoRAs ---";
export const LORA_DOCK_HEADER_RE = /(?:^|\r?\n)[ \t]*#[ \t]*---[ \t]*LoRAs[ \t]*---[ \t]*(?=\r?\n|$)/i;
const PURE_LORA_CHOICE_RE = new RegExp(`\\{[+\\-*~@%]?\\s*${LORA_RE.source}(?:\\s*\\|\\s*${LORA_RE.source})+\\s*\\}`, "gi");
const LORA_DOCK_ITEM_RE = new RegExp(`${PURE_LORA_CHOICE_RE.source}|${LORA_RE.source}`, "gi");

export function isLoraDockSegment(segment, channel = "positive") {
  return segment?.type === "static" && (segment.channel || "positive") === channel && LORA_DOCK_HEADER_RE.test(segment.text || "");
}

export function stripStandaloneLoraTags(text) {
  const source = String(text ?? "");
  const tags = standaloneLoraTags(source);
  if (!tags.length) return { clean: source, tags: [] };
  let clean = source;
  for (let i = tags.length - 1; i >= 0; i--) {
    const tag = tags[i];
    let left = clean.slice(0, tag.start);
    let right = clean.slice(tag.end);
    if (/,[ \t]*$/.test(left) && /^[ \t]*,/.test(right)) {
      right = right.replace(/^[ \t]*,[ \t]*/, "");
      if (!/[ \t]$/.test(left) && right && !/^[ \t\r\n]/.test(right)) left += " ";
    } else if (/[ \t]$/.test(left) && /^[ \t]/.test(right)) {
      right = right.replace(/^[ \t]+/, "");
    } else if (/[ \t]$/.test(left) && /^[,;.)\]}]/.test(right)) {
      left = left.replace(/[ \t]+$/, "");
    } else if ((!left || /\r?\n[ \t]*$/.test(left)) && /^[ \t]+/.test(right)) {
      right = right.replace(/^[ \t]+/, "");
    } else if ((!right || /^[ \t]*\r?\n/.test(right)) && /[ \t]+$/.test(left)) {
      left = left.replace(/[ \t]+$/, "");
    }
    clean = left + right;
  }
  return {
    clean,
    tags: tags.map(t => formatLoraTag(t, t.model, t.clip)),
  };
}

export function splitLoraDock(source) {
  const text = String(source ?? "");
  const match = LORA_DOCK_HEADER_RE.exec(text);
  const rawBody = match ? text.slice(0, match.index) : text;
  const rawSection = match
    ? text.slice(match.index + match[0].length).replace(new RegExp(LORA_DOCK_HEADER_RE.source, "gi"), " ")
    : "";
  const { clean: strippedBody, tags: bodyTags } = stripStandaloneLoraTags(rawBody);
  const sectionItems = [];
  if (rawSection) {
    for (const m of rawSection.matchAll(LORA_DOCK_ITEM_RE)) {
      const token = m[0].trim();
      if (token.startsWith("{")) {
        sectionItems.push(token);
      } else {
        const parsed = loraTags(token)[0];
        if (parsed) sectionItems.push(formatLoraTag(parsed, parsed.model, parsed.clip));
      }
    }
  }
  const leftover = rawSection ? rawSection.replace(LORA_DOCK_ITEM_RE, " ").trim() : "";
  let body = strippedBody.replace(/[ \t]+$/gm, "").replace(/(?:\r?\n)+$/, "");
  if (leftover) body = body ? `${body}\n${leftover}` : leftover;
  return {
    body,
    items: [...bodyTags, ...sectionItems],
    hasHeader: !!match,
  };
}

export function dockLoraText(source, { appendLora = "", appendTriggers = "" } = {}) {
  const { body, items } = splitLoraDock(source);
  let nextBody = body.trimEnd();
  const triggers = String(appendTriggers ?? "").trim();
  if (triggers) {
    nextBody = nextBody ? `${nextBody}${/[\s]$/.test(nextBody) ? "" : " "}${triggers}` : triggers;
  }
  const nextItems = [...items];
  const extra = String(appendLora ?? "").trim();
  if (extra) nextItems.push(extra);
  if (!nextItems.length) return nextBody.trim();
  const dockBlock = `${LORA_DOCK_HEADER}\n${nextItems.join(" ")}`;
  return nextBody ? `${nextBody}\n\n${dockBlock}` : dockBlock;
}

export function normalizeLoraLookupKey(name) {
  let clean = String(name ?? "").trim();
  try {
    clean = decodeURIComponent(clean);
  } catch {
    /* keep raw string if percent-encoding is partial */
  }
  return clean
    .replace(/\\/g, "/")
    .replace(/\.(safetensors|ckpt|pt|pth|bin|gguf)$/i, "")
    .toLowerCase();
}

export function sameLoraIdentity(a, b) {
  const ka = normalizeLoraLookupKey(a);
  const kb = normalizeLoraLookupKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  if (ka.includes("/") !== kb.includes("/")) {
    return ka.split("/").pop() === kb.split("/").pop();
  }
  return false;
}

function clampSpatialNumber(value, lo, hi, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Number(Math.max(lo, Math.min(hi, num)).toFixed(2));
}

function findMossJsonSpan(source) {
  const text = String(source ?? "");
  if (!text.includes("{")) return null;
  for (const range of jsonObjectRanges(text)) {
    try {
      const parsed = JSON.parse(text.slice(range.start, range.end));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray(parsed.items)) {
        return { start: range.start, end: range.end, parsed };
      }
    } catch { /* ignore invalid JSON */ }
  }
  return null;
}

/**
 * Extract spatial LoRA assignments embedded inside a MOSS layout JSON object in `source`.
 * Keeps an O(1) fast-path when no JSON / `"lora"` key is present.
 */
export function extractSpatialBoxLoras(source) {
  const text = String(source ?? "");
  if (!text.includes("{") || !text.includes('"lora"')) return [];
  const found = findMossJsonSpan(text);
  if (!found) return [];
  const results = [];
  const items = found.parsed.items;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || typeof item !== "object" || !item.lora || typeof item.lora !== "object") continue;
    const name = String(item.lora.name || "").trim();
    if (!name) continue;
    const model = clampSpatialNumber(item.lora.strength_model ?? item.lora.strength ?? item.lora.weight, 0, 1.5, 1.0);
    const clip = clampSpatialNumber(item.lora.strength_clip, 0, 1.5, model);
    const feather = clampSpatialNumber(item.lora.feather, 0.01, 0.5, 0.15);
    const role = String(item.role || item.label || "object").toLowerCase().trim() || "object";
    const desc = String(item.description ?? item.caption ?? "").trim();
    const textVal = role === "text" ? String(item.text || "").trim() : "";
    const label = textVal ? `"${textVal}"` : (desc || `Box #${i + 1}`);
    results.push({
      jsonStart: found.start,
      jsonEnd: found.end,
      boxIndex: i,
      boxNumber: i + 1,
      role,
      label,
      name,
      model,
      clip,
      feather,
      bbox: Array.isArray(item.bbox) ? item.bbox.slice(0, 4) : null,
    });
  }
  return results;
}

/**
 * Update or remove (`patch === null`) `items[boxIndex].lora` inside a MOSS JSON prompt
 * while preserving everything outside the JSON object (including `# --- LoRAs ---` global LoRAs).
 */
export function updateSpatialBoxLoraInPrompt(source, boxIndex, patch) {
  const text = String(source ?? "");
  const found = findMossJsonSpan(text);
  if (!found) return { next: text, changed: false };
  const idx = Number(boxIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx >= found.parsed.items.length) {
    return { next: text, changed: false };
  }
  const item = found.parsed.items[idx];
  if (!item || typeof item !== "object") return { next: text, changed: false };

  if (patch === null) {
    if (!Object.hasOwn(item, "lora")) return { next: text, changed: false };
    delete item.lora;
  } else {
    const prev = item.lora && typeof item.lora === "object" ? item.lora : {};
    const name = String(patch.name ?? prev.name ?? "").trim();
    if (!name) return { next: text, changed: false };
    const strength_model = clampSpatialNumber(
      patch.strength_model ?? patch.model ?? prev.strength_model ?? prev.strength,
      0,
      1.5,
      1.0,
    );
    const strength_clip = clampSpatialNumber(
      patch.strength_clip ?? patch.clip ?? prev.strength_clip,
      0,
      1.5,
      strength_model,
    );
    const feather = clampSpatialNumber(patch.feather ?? prev.feather, 0.01, 0.5, 0.15);
    const nextLora = { name, strength_model, strength_clip, feather };
    const rawStart = patch.start_percent ?? prev.start_percent;
    if (rawStart !== undefined && rawStart !== null && rawStart !== "") {
      const sp = clampSpatialNumber(rawStart, 0, 0.95, 0);
      if (sp > 0) nextLora.start_percent = sp;
    }
    const rawEnd = patch.end_percent ?? prev.end_percent;
    if (rawEnd !== undefined && rawEnd !== null && rawEnd !== "") {
      const ep = clampSpatialNumber(rawEnd, 0.05, 1, 1);
      if (ep < 1) nextLora.end_percent = Math.max((nextLora.start_percent || 0) + 0.05, ep);
    }
    const rawDenoise = patch.denoise ?? prev.denoise;
    if (rawDenoise !== undefined && rawDenoise !== null && rawDenoise !== "") {
      const dn = clampSpatialNumber(rawDenoise, 0.05, 1, 0.55);
      nextLora.denoise = dn;
    }
    const rawNeg = String(patch.negative ?? prev.negative ?? "").trim().slice(0, 500);
    if (rawNeg) nextLora.negative = rawNeg;
    item.lora = nextLora;
  }

  const nextJson = JSON.stringify(found.parsed, null, 2);
  const next = text.slice(0, found.start) + nextJson + text.slice(found.end);
  return { next, changed: next !== text };
}

export function removeSpatialBoxLoraInPrompt(source, boxIndex) {
  return updateSpatialBoxLoraInPrompt(source, boxIndex, null);
}

export function clearAllSpatialBoxLorasInPrompt(source) {
  const text = String(source ?? "");
  const found = findMossJsonSpan(text);
  if (!found) return { next: text, removedCount: 0 };
  let removedCount = 0;
  for (const item of found.parsed.items) {
    if (item && typeof item === "object" && Object.hasOwn(item, "lora")) {
      delete item.lora;
      removedCount += 1;
    }
  }
  if (!removedCount) return { next: text, removedCount: 0 };
  const nextJson = JSON.stringify(found.parsed, null, 2);
  return {
    next: text.slice(0, found.start) + nextJson + text.slice(found.end),
    removedCount,
  };
}

/**
 * Replace the prompt body (e.g. with updated MOSS layout JSON) while preserving all existing
 * global LoRAs (`# --- LoRAs ---` dock, standalone `<lora:...>` tags, and dynamic pure-LoRA
 * `{+<lora:...>|...}` choice blocks) cleanly docked at the end of the prompt.
 */
export function mergeBodyPreservingLoraDock(existingPromptText, nextBodyText) {
  const existing = String(existingPromptText ?? "");
  const nextBody = String(nextBodyText ?? "").trimEnd();
  const { items: splitItems } = splitLoraDock(existing);

  // Also preserve any pure-LoRA dynamic choice groups authored in the body before a dock header.
  const headerMatch = LORA_DOCK_HEADER_RE.exec(existing);
  const rawBodyBeforeDock = headerMatch ? existing.slice(0, headerMatch.index) : existing;
  const maskedBody = maskJsonObjects(
    rawBodyBeforeDock.split("\n").map((line) => (/^\s*#/.test(line) ? " ".repeat(line.length) : line)).join("\n"),
  );
  const extraChoices = [];
  for (const m of maskedBody.matchAll(PURE_LORA_CHOICE_RE)) {
    const token = m[0].trim();
    if (token && !splitItems.includes(token) && !extraChoices.includes(token)) {
      extraChoices.push(token);
    }
  }

  const preservedItems = [...splitItems, ...extraChoices];
  if (!preservedItems.length) {
    return {
      text: nextBody,
      preservedCount: 0,
      preservedItems: [],
    };
  }
  const dockBlock = `${LORA_DOCK_HEADER}\n${preservedItems.join(" ")}`;
  return {
    text: nextBody ? `${nextBody}\n\n${dockBlock}` : dockBlock,
    preservedCount: preservedItems.length,
    preservedItems,
  };
}

export function mergeLoraIntoPrompt(source, lora, { dock = true } = {}) {
  const rawSource = String(source ?? "");
  const rawName = String(lora?.filename || lora?.name || "").trim();
  if (!rawName) throw new Error("Choose a valid LoRA first.");
  const smRaw = lora?.modelStrength ?? lora?.model ?? 1;
  const scRaw = lora?.clipStrength ?? lora?.clip ?? smRaw;
  const sm = Number.isFinite(Number(smRaw)) ? Number(smRaw) : 1;
  const sc = Number.isFinite(Number(scRaw)) ? Number(scRaw) : sm;
  const tagName = loraTagName(rawName);
  const tagText = formatLoraTag({ name: tagName }, sm, sc);

  const existing = loraTags(rawSource);
  const standaloneStarts = new Set(standaloneLoraTags(rawSource).map(t => t.start));
  const matches = existing.filter(t => sameLoraIdentity(t.name, rawName) || sameLoraIdentity(t.name, lora?.name));

  if (matches.length) {
    const exactMatch = matches.find(t => Math.abs(t.model - sm) < 1e-4 && Math.abs(t.clip - sc) < 1e-4);
    if (exactMatch) {
      return { action: "exists", next: rawSource, tagText };
    }
    const standaloneMatch = matches.find(t => standaloneStarts.has(t.start));
    if (standaloneMatch) {
      const replaced = rawSource.slice(0, standaloneMatch.start) + tagText + rawSource.slice(standaloneMatch.end);
      const next = dock && (standaloneLoraTags(replaced).length > 0 || LORA_DOCK_HEADER_RE.test(replaced))
        ? dockLoraText(replaced)
        : replaced;
      return { action: "updated", next, tagText };
    }
    return { action: "in-rule", next: rawSource, tagText };
  }

  if (dock) {
    return {
      action: "added",
      next: dockLoraText(rawSource, { appendLora: tagText }),
      tagText,
    };
  }
  const trimmed = rawSource.trimEnd();
  return {
    action: "added",
    next: trimmed ? `${trimmed} ${tagText}` : tagText,
    tagText,
  };
}

/**
 * Reorder standalone LoRA tags in the `# --- LoRAs ---` dock while preserving
 * prompt body text, pure-LoRA dynamic choices, and comments.
 */
export function reorderStandaloneLoraTag(source, fromIndex, toIndex) {
  const text = String(source ?? "");
  const standalone = standaloneLoraTags(text);
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= standalone.length || toIndex >= standalone.length) {
    return { next: text, changed: false };
  }
  const { body, items } = splitLoraDock(text);
  // Identify which dock entries are standalone tags (not `{...}` choice blocks)
  const standaloneDockIndices = [];
  for (let i = 0; i < items.length; i += 1) {
    if (!items[i].startsWith("{")) standaloneDockIndices.push(i);
  }
  if (fromIndex >= standaloneDockIndices.length || toIndex >= standaloneDockIndices.length) {
    return { next: text, changed: false };
  }
  const dockFrom = standaloneDockIndices[fromIndex];
  const dockTo = standaloneDockIndices[toIndex];
  const reordered = [...items];
  const [moved] = reordered.splice(dockFrom, 1);
  reordered.splice(dockTo, 0, moved);
  const dockBlock = `${LORA_DOCK_HEADER}\n${reordered.join(" ")}`;
  const cleanBody = body.trimEnd();
  const next = cleanBody ? `${cleanBody}\n\n${dockBlock}` : dockBlock;
  return { next, changed: next !== text };
}
