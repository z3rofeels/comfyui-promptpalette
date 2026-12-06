import { parsePrompt } from "../engine/wildcard_engine.js";
import { jsonObjectRanges } from "../engine/json_literals.js";
import { formatArtistInsertion } from "./tag_search.js";

const MAX_TAG_CHARS = 100;
const MAX_TAG_WORDS = 9;
const WEIGHT_SUFFIX_RE = /:\s*[+-]?(?:\d+\.?\d*|\.\d+)\s*$/;
const VAR_REF_RE = /\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)/g;
const ANGLE_TAG_RE = /<[^<>\n]+>/g;

export function normalizeBooruTagKey(text) {
  return String(text ?? "")
    .trim()
    .replace(/\\([()])/g, "$1")
    .replace(/\s+/g, "_")
    .toLowerCase();
}

export function isCandidateBooruTagKey(key) {
  if (!key || key.length > MAX_TAG_CHARS) return false;
  if (/[<>{}|$#]/.test(key)) return false;
  if (/^[\d._:+-]+$/.test(key)) return false;
  if (!/[a-z0-9\u0080-\uffff]/i.test(key)) return false;
  return key.split("_").length <= MAX_TAG_WORDS;
}

const isEscaped = (text, index) => {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) slashes += 1;
  return slashes % 2 === 1;
};

function unescapedCount(text, start, end, char) {
  let count = 0;
  for (let i = start; i < end; i += 1) {
    if (text[i] === char && !isEscaped(text, i)) count += 1;
  }
  return count;
}

/**
 * Collect character ranges that belong to protected Prompt Palette syntax
 * (`# comments`, JSON literals, `<lora:...>`, `__wildcards__`, `{choices}`, `$vars`).
 */
export function collectProtectedRanges(sourceText) {
  const source = String(sourceText ?? "");
  if (!source) return [];
  const ranges = [];

  // 1. JSON object literals
  for (const range of jsonObjectRanges(source)) {
    ranges.push({ start: range.start, end: range.end });
  }

  // 2. Comment lines (# ...)
  let lineStart = 0;
  while (lineStart <= source.length) {
    const nl = source.indexOf("\n", lineStart);
    const lineEnd = nl < 0 ? source.length : nl;
    if (/^\s*#/.test(source.slice(lineStart, lineEnd))) {
      ranges.push({ start: lineStart, end: lineEnd });
    }
    if (nl < 0) break;
    lineStart = nl + 1;
  }

  // 3. Wildcard references (__...__)
  try {
    const parsed = parsePrompt(source);
    for (const w of parsed.wildcards || []) {
      ranges.push({ start: w.start, end: w.end });
    }
  } catch { /* fallback below handles other syntax */ }

  // 4. Angle-bracket tags (<lora:...>, <embedding:...>, etc.)
  ANGLE_TAG_RE.lastIndex = 0;
  let match;
  while ((match = ANGLE_TAG_RE.exec(source)) !== null) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
  }

  // 5. Variable references ($var, ${var})
  VAR_REF_RE.lastIndex = 0;
  while ((match = VAR_REF_RE.exec(source)) !== null) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
  }

  // 6. Curly-brace groups ({a|b}, {+a|b}, etc.)
  const braceStack = [];
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "{") {
      braceStack.push(i);
    } else if (ch === "}" && braceStack.length > 0) {
      const open = braceStack.pop();
      if (braceStack.length === 0) {
        ranges.push({ start: open, end: i + 1 });
      }
    }
  }
  // Unclosed '{' protects to end of its line so half-typed choices never trigger tags.
  if (braceStack.length > 0) {
    const open = braceStack[0];
    const nl = source.indexOf("\n", open);
    ranges.push({ start: open, end: nl < 0 ? source.length : nl });
  }

  if (ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [ranges[0]];
  for (let i = 1; i < ranges.length; i += 1) {
    const prev = merged[merged.length - 1];
    const cur = ranges[i];
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push({ start: cur.start, end: cur.end });
    }
  }
  return merged;
}

function maskProtectedText(source, protectedRanges) {
  if (!protectedRanges.length) return source;
  const chars = source.split("");
  for (const { start, end } of protectedRanges) {
    for (let i = start; i < end && i < chars.length; i += 1) {
      if (chars[i] !== "\n" && chars[i] !== ",") chars[i] = " ";
    }
  }
  return chars.join("");
}

/**
 * Parse a single comma/newline-delimited segment into a Booru tag descriptor
 * with exact inner core boundaries and syntax-safe outer wrapper boundaries.
 *
 * Examples:
 *   "black_hair"        -> key="black_hair", inner=[0,10], outer=[0,10]
 *   "(black_hair:1.2)"  -> key="black_hair", inner=[1,11], outer=[0,16]
 *   "[black_hair]"      -> key="black_hair", inner=[1,11], outer=[0,12]
 *   "(black_hair, blue)"-> piece 0: inner=[1,11], outer=[1,11] (keeps shared leading '(' outside)
 */
function parseSegmentToken(source, segStart, segEnd) {
  let trimStart = segStart;
  let trimEnd = segEnd;
  while (trimStart < trimEnd && /\s/.test(source[trimStart])) trimStart += 1;
  while (trimEnd > trimStart && /\s/.test(source[trimEnd - 1])) trimEnd -= 1;
  if (trimEnd <= trimStart) return null;

  let innerStart = trimStart;
  let innerEnd = trimEnd;

  // Record leading opener characters so we know which wrappers are balanced on this piece.
  const leadingOpeners = [];
  while (innerStart < innerEnd && (source[innerStart] === "(" || source[innerStart] === "[")) {
    leadingOpeners.push({ ch: source[innerStart], pos: innerStart });
    innerStart += 1;
  }

  let matchedOuterOpenCount = 0;
  let hasClosingWrapper = false;
  let strippedWeight = false;

  for (let guard = 0; guard < 10 && innerEnd > innerStart; guard += 1) {
    const lastIdx = innerEnd - 1;
    const last = source[lastIdx];
    const isUnmatchedParen =
      last === ")" &&
      !isEscaped(source, lastIdx) &&
      unescapedCount(source, innerStart, innerEnd, ")") > unescapedCount(source, innerStart, innerEnd, "(");
    const isUnmatchedBracket =
      last === "]" &&
      !isEscaped(source, lastIdx) &&
      unescapedCount(source, innerStart, innerEnd, "]") > unescapedCount(source, innerStart, innerEnd, "[");

    if (isUnmatchedParen || isUnmatchedBracket) {
      innerEnd -= 1;
      hasClosingWrapper = true;
      const expectedOpen = last === ")" ? "(" : "[";
      const remainingOpens = leadingOpeners.length - matchedOuterOpenCount;
      if (remainingOpens > 0 && leadingOpeners[remainingOpens - 1].ch === expectedOpen) {
        matchedOuterOpenCount += 1;
      }
      continue;
    }

    if (hasClosingWrapper && !strippedWeight) {
      const weightMatch = WEIGHT_SUFFIX_RE.exec(source.slice(innerStart, innerEnd));
      if (weightMatch) {
        innerEnd -= weightMatch[0].length;
        strippedWeight = true;
        continue;
      }
    }
    break;
  }

  while (innerStart < innerEnd && /\s/.test(source[innerStart])) innerStart += 1;
  while (innerEnd > innerStart && /\s/.test(source[innerEnd - 1])) innerEnd -= 1;
  if (innerEnd <= innerStart) return null;

  const rawInner = source.slice(innerStart, innerEnd);
  const key = normalizeBooruTagKey(rawInner);
  if (!isCandidateBooruTagKey(key)) return null;

  // Compute syntax-safe outer bounds: include only wrappers that belong to this token.
  // If trailing closers exist (e.g. `(black_hair:1.2)` or `blue_eyes:1.2)`), outerEnd
  // always reaches trimEnd so adjacent insertion lands outside `:weight)` and never breaks it.
  const outerStart =
    matchedOuterOpenCount > 0
      ? leadingOpeners[leadingOpeners.length - matchedOuterOpenCount].pos
      : innerStart;
  const outerEnd = hasClosingWrapper ? trimEnd : innerEnd;

  return {
    key,
    rawInner,
    rawOuter: source.slice(outerStart, outerEnd),
    innerStart,
    innerEnd,
    outerStart,
    outerEnd,
    usesSpaces: rawInner.includes(" ") && !rawInner.includes("_"),
    usesUnderscores: rawInner.includes("_"),
  };
}

/**
 * Scan all non-protected Booru-like tag tokens in `sourceText`.
 */
export function scanPromptBooruTokens(sourceText) {
  const source = String(sourceText ?? "");
  if (!source) return [];
  const protectedRanges = collectProtectedRanges(source);
  const masked = maskProtectedText(source, protectedRanges);
  const tokens = [];

  let from = 0;
  while (from <= masked.length) {
    let stop = from;
    while (stop < masked.length && masked[stop] !== "," && masked[stop] !== "\n") stop += 1;
    if (stop > from) {
      // Skip segments that intersect protected zones internally (e.g. `foo __bar__` is not one tag)
      const segMasked = masked.slice(from, stop);
      const token = parseSegmentToken(segMasked, 0, segMasked.length);
      if (token) {
        const absInnerStart = from + token.innerStart;
        const absInnerEnd = from + token.innerEnd;
        const absOuterStart = from + token.outerStart;
        const absOuterEnd = from + token.outerEnd;
        const touchesProtected = protectedRanges.some(
          (r) => r.start < absOuterEnd && r.end > absOuterStart,
        );
        if (!touchesProtected) {
          tokens.push({
            ...token,
            rawInner: source.slice(absInnerStart, absInnerEnd),
            rawOuter: source.slice(absOuterStart, absOuterEnd),
            innerStart: absInnerStart,
            innerEnd: absInnerEnd,
            outerStart: absOuterStart,
            outerEnd: absOuterEnd,
          });
        }
      }
    }
    if (stop >= masked.length) break;
    from = stop + 1;
  }
  return tokens;
}

/**
 * Find the Booru tag token at `offset` (or null if inside protected syntax or whitespace/comma).
 */
export function findBooruTagTokenAt(sourceText, offset) {
  const source = String(sourceText ?? "");
  if (!source || !Number.isFinite(offset) || offset < 0 || offset > source.length) return null;
  const protectedRanges = collectProtectedRanges(source);
  if (protectedRanges.some((r) => offset >= r.start && offset < r.end)) return null;

  const tokens = scanPromptBooruTokens(source);
  return (
    tokens.find((tok) => offset >= tok.innerStart && offset <= tok.innerEnd) ||
    tokens.find((tok) => offset >= tok.outerStart && offset <= tok.outerEnd) ||
    null
  );
}

/**
 * Extract the normalized set of all Booru tags currently present in `sourceText`.
 */
export function extractPromptBooruTags(sourceText) {
  const set = new Set();
  for (const token of scanPromptBooruTokens(sourceText)) {
    set.add(token.key);
  }
  return set;
}

/**
 * Format a canonical Booru tag for insertion, matching existing Prompt Palette escaping
 * and underscore/space conventions.
 */
export function formatRelatedTagForInsert(
  tag,
  {
    category = "general",
    preferSpaces = false,
    seedToken = null,
    animaArtistFormatting = false,
  } = {},
) {
  const raw = String(tag ?? "").trim();
  if (!raw) return "";
  let text = formatArtistInsertion({ category, value: raw }, raw, animaArtistFormatting === true);
  // Escape literal parentheses (e.g. `bow_(weapon)` -> `bow_\(weapon\)`) while keeping
  // already escaped parentheses intact.
  text = text.replace(/(\\*)[()]/g, (match, slashes) => (slashes.length % 2 ? match : `\\${match}`));
  const useSpaces = seedToken?.usesSpaces
    ? true
    : seedToken?.usesUnderscores
      ? false
      : preferSpaces === true;
  if (useSpaces && !(animaArtistFormatting && category === "artist")) {
    text = text.replace(/_/g, " ");
  }
  return text;
}

/**
 * Detect surrounding separator convention near `anchorOffset` so inserted tags blend
 * naturally with comma-spaced, tight-comma, or newline-delimited prompts.
 */
function detectSeparatorStyle(source, anchorOffset) {
  const before = source.slice(0, anchorOffset);
  const after = source.slice(anchorOffset);
  const commaWithSpace = /,\s+/.test(source);
  const anyComma = source.includes(",");
  const newlineSeparated = !anyComma && source.includes("\n") && (after.startsWith("\n") || before.includes("\n"));
  if (newlineSeparated) return "\n";
  if (anyComma && !commaWithSpace && /,[A-Za-z0-9(\[]/.test(source)) return ",";
  return ", ";
}

/**
 * Non-destructively insert `formattedTag` immediately after `anchorEnd` (the closing
 * boundary of the seed token or the previously stacked tag), preserving all surrounding
 * text, weights, and separators.
 */
export function insertRelatedTagAdjacent(sourceText, anchorEnd, formattedTag) {
  const source = String(sourceText ?? "");
  const cleanTag = String(formattedTag ?? "").trim();
  const pos = Math.max(0, Math.min(source.length, Number(anchorEnd) || 0));
  if (!cleanTag) {
    return { text: source, insertStart: pos, insertEnd: pos, nextAnchorEnd: pos };
  }

  const sep = detectSeparatorStyle(source, pos);
  const before = source.slice(0, pos);
  const after = source.slice(pos);

  // If the anchor already ends with a separator (unlikely for outerEnd, defensive check),
  // avoid doubling it.
  const needsLeadingSep =
    before.length > 0 &&
    !(sep === "\n" ? /\n$/.test(before) : /,\s*$/.test(before));
  const prefix = needsLeadingSep ? sep : (sep === ", " && /,$/.test(before) ? " " : "");

  const inserted = prefix + cleanTag;
  const insertStart = pos + prefix.length;
  const insertEnd = pos + inserted.length;

  // If `after` starts with non-separator text on the same line (e.g., user had no comma yet),
  // keep a clean separator after the newly inserted tag too.
  let suffix = "";
  if (after.length > 0 && !/^(?:\s*[,;\n\r]|$)/.test(after)) {
    suffix = sep;
  }

  const nextText = before + inserted + suffix + after;
  return {
    text: nextText,
    insertStart,
    insertEnd,
    nextAnchorEnd: insertEnd,
  };
}

/**
 * Replace the inner core tag of `token` while preserving any surrounding weight wrapper
 * (e.g. `(black_hair:1.2)` -> `(brown_hair:1.2)`).
 */
export function replaceSeedBooruTag(sourceText, token, formattedTag) {
  const source = String(sourceText ?? "");
  const cleanTag = String(formattedTag ?? "").trim();
  if (!token || !cleanTag) {
    return { text: source, start: 0, end: 0, nextToken: token };
  }
  const nextText = source.slice(0, token.innerStart) + cleanTag + source.slice(token.innerEnd);
  const delta = cleanTag.length - (token.innerEnd - token.innerStart);
  const nextToken = {
    ...token,
    key: normalizeBooruTagKey(cleanTag),
    rawInner: cleanTag,
    innerEnd: token.innerStart + cleanTag.length,
    outerEnd: token.outerEnd + delta,
    rawOuter: nextText.slice(token.outerStart, token.outerEnd + delta),
  };
  return {
    text: nextText,
    start: token.innerStart,
    end: token.innerStart + cleanTag.length,
    nextToken,
  };
}
