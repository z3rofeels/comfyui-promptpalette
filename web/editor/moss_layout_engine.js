/**
 * MOSS-Image Spatial Layout Engine (`abs_centralized` `yxyx`)
 * Pure ES module (zero DOM dependencies) for normalized geometry, coordinate conversion,
 * Type-to-Role inference, overlap/bounds validation, magnetic snap guides,
 * bidirectional JSON import/export, offline Magic Layout Assist, and undo/redo history.
 */

import {
  loraTags,
  mergeBodyPreservingLoraDock,
} from "../engine/lora_tags.js";
import {
  EMPHASIS_LEVELS,
  REGION_SHAPES,
  computeRegionBounds,
  decomposeRegionToMossBoxes,
  describePaintColor,
  normalizeHex,
  normalizePaintedPoints,
  normalizeStroke,
  transformRegionGeometry,
  translateRegionToMossDescription,
} from "./moss_paint_engine.js";

export const BBOX_ROLES = Object.freeze(["object", "character", "text"]);
export const MIN_BOX_NORM = 0.04;
export const MAX_HISTORY_STEPS = 80;
export const LORA_ISOLATION_MODES = Object.freeze(["hooks", "multipass"]);
export const LORA_FEATHER_PRESETS = Object.freeze({
  strict: 0.05,
  natural: 0.15,
  soft: 0.25,
});

/**
 * @typedef {Object} BoxLoraConfig
 * @property {string} name LoRA filename or relative path
 * @property {number} strength_model Model attention strength in [0.0, 1.5]
 * @property {number} strength_clip CLIP conditioning strength in [0.0, 1.5]
 * @property {number} feather Spatial mask perimeter feather ratio (Strict=0.05, Natural=0.15)
 */

const AT_LORA_INLINE_RE = /(?:^|(?<=[\s,;(]))@lora:([^\s:,;<>|]+)(?::([+-]?(?:\d+(?:\.\d*)?|\.\d+))(?::([+-]?(?:\d+(?:\.\d*)?|\.\d+)))?)?/gi;
const AT_LORA_FRAGMENT_RE = /(?:^|[\s,;(])(@lora:([^\s:,;<>|]*))$/i;

/** @typedef {"object" | "character" | "text"} BoxRole */
/** @typedef {"standard" | "moss-sft"} MossSchemaMode */
/**
 * @typedef {Object} LayoutBox
 * @property {string} id
 * @property {number} x Normalized left in [0, 1]
 * @property {number} y Normalized top in [0, 1]
 * @property {number} w Normalized width in [MIN_BOX_NORM, 1]
 * @property {number} h Normalized height in [MIN_BOX_NORM, 1]
 * @property {BoxRole} role
 * @property {string} rawInput Raw inline pill text typed by user
 * @property {string} description Detailed visual or typography description
 * @property {string} text Exact rendered text (used only when role === "text")
 * @property {boolean} roleLocked True when user explicitly cycled/selected the role
 */

export const CANVAS_PRESETS = Object.freeze([
  { id: "1:1", label: "1:1", width: 1024, height: 1024 },
  { id: "16:9", label: "16:9", width: 1344, height: 768 },
  { id: "9:16", label: "9:16", width: 768, height: 1344 },
  { id: "4:5", label: "4:5", width: 896, height: 1120 },
  { id: "3:2", label: "3:2", width: 1248, height: 832 },
  { id: "2:3", label: "2:3", width: 832, height: 1248 },
]);

export const MAGIC_LAYOUT_EXAMPLES = Object.freeze([
  {
    label: "Noir Poster",
    prompt: "A movie poster: detective on the left in shadow, neon title 'MIDNIGHT RAIN' across the top, vintage car in the lower right",
  },
  {
    label: "Editorial Cover",
    prompt: "A fashion magazine cover: bold masthead \"CHRONICLE\" across the top, @editorial model in a trench coat in the center, small headline \"AUTUMN ISSUE\" in the bottom left",
  },
  {
    label: "Product Ad",
    prompt: "A minimalist studio advertisement: ceramic espresso cup in the center, bold banner \"MORNING RITUAL\" at the top, price tag \"SALE 50% OFF\" in the bottom right",
  },
  {
    label: "Sci-Fi Duel",
    prompt: "A cinematic sci-fi scene: @cyberpunk courier on the left, glowing hologram kiosk in the center, sleek hoverbike on the right, neon sign \"SECTOR 7\" at the top right",
  },
]);

const CHARACTER_KEYWORDS = new Set([
  "person", "people", "human", "man", "woman", "boy", "girl", "child", "kid", "baby", "elder",
  "character", "hero", "heroine", "villain", "protagonist", "portrait", "model", "figure", "silhouette",
  "detective", "investigator", "courier", "runner", "samurai", "ninja", "knight", "warrior", "soldier",
  "wizard", "mage", "witch", "alchemist", "archer", "hunter", "assassin", "ranger", "paladin", "monk",
  "astronaut", "pilot", "captain", "pirate", "sailor", "explorer", "traveler", "wanderer", "nomad",
  "scientist", "doctor", "nurse", "chef", "baker", "barista", "musician", "singer", "dancer", "artist",
  "painter", "photographer", "journalist", "reporter", "teacher", "student", "scholar", "librarian",
  "queen", "king", "prince", "princess", "empress", "emperor", "duke", "lady", "lord", "guard",
  "android", "cyborg", "robot", "mech", "mecha", "automaton", "alien", "elf", "dwarf", "fairy",
  "angel", "demon", "vampire", "ghost", "spirit", "mermaid", "centaur", "goblin", "orc", "monster",
  "creature", "beast", "dragon", "phoenix", "griffin", "unicorn", "cat", "kitten", "dog", "puppy",
  "wolf", "fox", "owl", "raven", "crow", "eagle", "hawk", "bird", "lion", "tiger", "bear", "deer",
  "horse", "rabbit", "bunny", "panda", "monkey", "whale", "shark", "dolphin", "octopus", "butterfly",
]);

let idCounter = 0;

export function createBoxId(prefix = "box") {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}`;
}

export function clamp(value, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return min;
  return Math.max(min, Math.min(max, num));
}

export function sanitizeCanvasSize(width, height) {
  const w = Math.max(64, Math.min(8192, Math.round(Number(width) || 1024)));
  const h = Math.max(64, Math.min(8192, Math.round(Number(height) || 1024)));
  return { width: w, height: h };
}

export function normalizeBoxRect(rect) {
  let x = clamp(rect?.x ?? 0.2, 0, 1 - MIN_BOX_NORM);
  let y = clamp(rect?.y ?? 0.2, 0, 1 - MIN_BOX_NORM);
  let w = clamp(rect?.w ?? 0.3, MIN_BOX_NORM, 1);
  let h = clamp(rect?.h ?? 0.3, MIN_BOX_NORM, 1);
  if (x + w > 1) {
    if (w <= 1) x = Math.max(0, 1 - w);
    else { x = 0; w = 1; }
  }
  if (y + h > 1) {
    if (h <= 1) y = Math.max(0, 1 - h);
    else { y = 0; h = 1; }
  }
  w = clamp(w, MIN_BOX_NORM, Math.max(MIN_BOX_NORM, 1 - x));
  h = clamp(h, MIN_BOX_NORM, Math.max(MIN_BOX_NORM, 1 - y));
  return {
    x: Number(x.toFixed(6)),
    y: Number(y.toFixed(6)),
    w: Number(w.toFixed(6)),
    h: Number(h.toFixed(6)),
  };
}

/**
 * Convert top-left pixel rect `(left, top, width, height)` to MOSS-Image
 * `abs_centralized` `yxyx` `[y_min, x_min, y_max, x_max]`.
 */
export function topLeftToAbsCentralized({ left, top, width, height }, canvasWidth, canvasHeight) {
  const { width: W, height: H } = sanitizeCanvasSize(canvasWidth, canvasHeight);
  const minX = -Math.floor(W / 2);
  const maxX = Math.ceil(W / 2);
  const minY = -Math.floor(H / 2);
  const maxY = Math.ceil(H / 2);

  const xMinRaw = Math.round(Number(left || 0) - W / 2);
  const xMaxRaw = Math.round((Number(left || 0) + Number(width || 0)) - W / 2);
  const yMinRaw = Math.round(Number(top || 0) - H / 2);
  const yMaxRaw = Math.round((Number(top || 0) + Number(height || 0)) - H / 2);

  const xMin = clamp(Math.min(xMinRaw, xMaxRaw), minX, maxX - 1);
  const xMax = clamp(Math.max(xMinRaw, xMaxRaw), xMin + 1, maxX);
  const yMin = clamp(Math.min(yMinRaw, yMaxRaw), minY, maxY - 1);
  const yMax = clamp(Math.max(yMinRaw, yMaxRaw), yMin + 1, maxY);

  return [yMin, xMin, yMax, xMax];
}

/**
 * Convert normalized box geometry `{ x, y, w, h }` to MOSS-Image
 * `abs_centralized` `yxyx` integer tuple `[y_min, x_min, y_max, x_max]`.
 */
export function normalizedToAbsCentralized(box, canvasWidth, canvasHeight) {
  const { width: W, height: H } = sanitizeCanvasSize(canvasWidth, canvasHeight);
  const rect = normalizeBoxRect(box);
  return topLeftToAbsCentralized(
    {
      left: rect.x * W,
      top: rect.y * H,
      width: rect.w * W,
      height: rect.h * H,
    },
    W,
    H,
  );
}

/**
 * Reverse conversion: MOSS-Image `abs_centralized` `yxyx` `[y_min, x_min, y_max, x_max]`
 * back into normalized `[0, 1]` geometry `{ x, y, w, h }`.
 */
export function absCentralizedToNormalized(bbox, canvasWidth, canvasHeight) {
  const { width: W, height: H } = sanitizeCanvasSize(canvasWidth, canvasHeight);
  const arr = Array.isArray(bbox) && bbox.length >= 4 ? bbox.map(Number) : [-128, -128, 128, 128];
  const rawY1 = Number.isFinite(arr[0]) ? arr[0] : -128;
  const rawX1 = Number.isFinite(arr[1]) ? arr[1] : -128;
  const rawY2 = Number.isFinite(arr[2]) ? arr[2] : 128;
  const rawX2 = Number.isFinite(arr[3]) ? arr[3] : 128;

  const y1 = Math.min(rawY1, rawY2);
  const y2 = Math.max(rawY1, rawY2);
  const x1 = Math.min(rawX1, rawX2);
  const x2 = Math.max(rawX1, rawX2);

  const left = clamp(x1 + W / 2, 0, W - 1);
  const right = clamp(x2 + W / 2, left + 1, W);
  const top = clamp(y1 + H / 2, 0, H - 1);
  const bottom = clamp(y2 + H / 2, top + 1, H);

  return normalizeBoxRect({
    x: left / W,
    y: top / H,
    w: (right - left) / W,
    h: (bottom - top) / H,
  });
}

/**
 * Update a normalized box from edited `abs_centralized` numeric coordinates.
 */
export function applyAbsCentralizedToBox(box, bbox, canvasWidth, canvasHeight) {
  const fromBounds = { x: box.x, y: box.y, w: box.w, h: box.h };
  const rect = absCentralizedToNormalized(bbox, canvasWidth, canvasHeight);
  return transformRegionGeometry(box, fromBounds, rect);
}

export function normalizeBoxLora(lora) {
  if (!lora || typeof lora !== "object") return null;
  const name = String(lora.name || "").trim();
  if (!name) return null;
  const rawModel = lora.strength_model ?? lora.strength ?? lora.weight ?? 1.0;
  const smNum = Number(rawModel);
  const strength_model = Number(clamp(Number.isFinite(smNum) ? smNum : 1.0, 0, 1.5).toFixed(2));
  const rawClip = lora.strength_clip ?? strength_model;
  const scNum = Number(rawClip);
  const strength_clip = Number(clamp(Number.isFinite(scNum) ? scNum : strength_model, 0, 1.5).toFixed(2));
  const rawFeather = lora.feather ?? LORA_FEATHER_PRESETS.natural;
  const fNum = Number(rawFeather);
  const feather = Number(clamp(Number.isFinite(fNum) ? fNum : LORA_FEATHER_PRESETS.natural, 0.01, 0.5).toFixed(2));
  const out = {
    name,
    strength_model,
    strength_clip,
    feather,
  };
  const spNum = lora.start_percent !== undefined && lora.start_percent !== null && lora.start_percent !== ""
    ? Number(lora.start_percent)
    : 0;
  const startPercent = Number.isFinite(spNum) ? Number(clamp(spNum, 0, 0.95).toFixed(2)) : 0;
  if (startPercent > 0) out.start_percent = startPercent;

  const epNum = lora.end_percent !== undefined && lora.end_percent !== null && lora.end_percent !== ""
    ? Number(lora.end_percent)
    : 1;
  let endPercent = Number.isFinite(epNum) ? Number(clamp(epNum, 0.05, 1).toFixed(2)) : 1;
  if (endPercent <= startPercent) endPercent = Number(Math.min(1, startPercent + 0.05).toFixed(2));
  if (endPercent < 1) out.end_percent = endPercent;

  if (lora.denoise !== undefined && lora.denoise !== null && lora.denoise !== "") {
    const dNum = Number(lora.denoise);
    if (Number.isFinite(dNum)) {
      out.denoise = Number(clamp(dNum, 0.05, 1).toFixed(2));
    }
  }
  const neg = String(lora.negative || "").trim().slice(0, 500);
  if (neg) out.negative = neg;
  return out;
}

/**
 * Detect an active `@lora:<query>` trigger at the caret for LoraPal autocomplete delegation.
 */
export function detectAtLoraFragment(text, caret) {
  const source = String(text ?? "");
  const pos = clamp(caret ?? source.length, 0, source.length);
  const before = source.slice(0, pos);
  const match = before.match(AT_LORA_FRAGMENT_RE);
  if (!match) return null;
  const token = match[1];
  const query = match[2] || "";
  const start = pos - token.length;
  return {
    kind: "lora",
    query,
    start,
    end: pos,
    modifier: "",
  };
}

/**
 * Extract `@lora:<name>[:<weight>[:<clip_weight>]]` tokens from box text and return
 * clean prompt text (preserving trigger words) plus normalized `lora` metadata.
 */
export function extractInlineBoxLora(rawText, { fallbackFeather = LORA_FEATHER_PRESETS.natural } = {}) {
  const source = String(rawText ?? "");
  let extracted = null;
  const stripped = source.replace(AT_LORA_INLINE_RE, (full, name, smStr, scStr) => {
    const cleanName = String(name || "").trim();
    if (!cleanName) return full;
    const sm = smStr !== undefined ? Number(smStr) : 1.0;
    const sc = scStr !== undefined ? Number(scStr) : sm;
    if (!Number.isFinite(sm) || !Number.isFinite(sc)) return full;
    extracted = normalizeBoxLora({
      name: cleanName,
      strength_model: sm,
      strength_clip: sc,
      feather: fallbackFeather,
    });
    return "";
  });
  const cleanText = stripped
    .replace(/\s*,\s*,+\s*/g, ", ")
    .replace(/^\s*,\s*|\s*,\s*$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return { cleanText, lora: extracted };
}

/**
 * Infer role, extracted text, and clean description from quick inline pill input.
 * - Strips `@lora:<name>[:<weight>]` metadata cleanly while preserving trigger words
 * - Wrapped in quotes (`"SALE 50% OFF"` or `'MIDNIGHT RAIN'`) -> role: "text"
 * - Prefixed with `@` (`@cyberpunk courier`) or containing character/creature nouns -> role: "character"
 * - Standard nouns/phrases -> role: "object"
 */
export function inferRoleFromInput(rawInput, { currentRole = "object", roleLocked = false } = {}) {
  const raw = String(rawInput ?? "");
  // Never misclassify an in-progress `@lora:` trigger as an `@character` prefix.
  const withoutBareTrigger = raw.replace(/(?:^|(?<=[\s,;(]))@lora:(?=\s|$)/gi, "");
  const { cleanText, lora } = extractInlineBoxLora(withoutBareTrigger);
  const trimmed = cleanText.trim();
  const safeCurrent = BBOX_ROLES.includes(currentRole) ? currentRole : "object";

  if (!trimmed) {
    return {
      role: roleLocked ? safeCurrent : (lora ? safeCurrent : "object"),
      text: "",
      description: "",
      lora,
      detectedBy: lora ? "lora-only" : "empty",
    };
  }

  // 1. Quote detection: fully wrapped or containing a quoted typography string
  const quotePatterns = [
    /^"([^"]+)"(?:\s*[-–:,]?\s*(.*))?$/,
    /^'([^']+)'(?:\s*[-–:,]?\s*(.*))?$/,
    /^“([^”]+)”(?:\s*[-–:,]?\s*(.*))?$/,
    /^‘([^’]+)’(?:\s*[-–:,]?\s*(.*))?$/,
  ];
  for (const re of quotePatterns) {
    const m = trimmed.match(re);
    if (m) {
      const extracted = m[1].replace(/\\n/g, "\n").trim();
      const extraDesc = (m[2] || "").trim();
      return {
        role: roleLocked ? safeCurrent : "text",
        text: extracted,
        description: extraDesc || defaultTypographyDescription(extracted),
        lora,
        detectedBy: "quote",
      };
    }
  }

  // Embedded quotes like: neon title "MIDNIGHT RAIN"
  const embeddedQuote = trimmed.match(/^(.*?)\s*(?:"([^"]+)"|'([^']+)'|“([^”]+)”|‘([^’]+)’)\s*(.*)$/);
  if (embeddedQuote) {
    const before = (embeddedQuote[1] || "").trim();
    const extracted = (embeddedQuote[2] || embeddedQuote[3] || embeddedQuote[4] || embeddedQuote[5] || "")
      .replace(/\\n/g, "\n")
      .trim();
    const after = (embeddedQuote[6] || "").trim();
    if (extracted) {
      const styleCue = [before, after].filter(Boolean).join(" ").trim();
      return {
        role: roleLocked ? safeCurrent : "text",
        text: extracted,
        description: styleCue || defaultTypographyDescription(extracted),
        lora,
        detectedBy: "quote",
      };
    }
  }

  // 2. Explicit `@` character prefix (e.g. `@cyberpunk courier`)
  if (trimmed.startsWith("@") && !/^@lora:/i.test(trimmed)) {
    const body = trimmed.slice(1).trim();
    return {
      role: roleLocked ? safeCurrent : "character",
      text: safeCurrent === "text" && roleLocked ? body : "",
      description: body || trimmed,
      lora,
      detectedBy: "at-prefix",
    };
  }

  // 3. Respect locked role if user explicitly cycled the role badge
  if (roleLocked) {
    if (safeCurrent === "text") {
      return {
        role: "text",
        text: trimmed.replace(/\\n/g, "\n"),
        description: defaultTypographyDescription(trimmed),
        lora,
        detectedBy: "locked",
      };
    }
    return {
      role: safeCurrent,
      text: "",
      description: trimmed,
      lora,
      detectedBy: "locked",
    };
  }

  // 4. Heuristic human/creature subject detection
  const words = trimmed.toLowerCase().match(/[a-z]+/g) || [];
  const isCharacter = words.some((word) => {
    if (CHARACTER_KEYWORDS.has(word)) return true;
    if (word.endsWith("s") && word.length > 3 && CHARACTER_KEYWORDS.has(word.slice(0, -1))) return true;
    return false;
  });
  if (isCharacter) {
    return {
      role: "character",
      text: "",
      description: trimmed,
      lora,
      detectedBy: "character-keyword",
    };
  }

  return {
    role: "object",
    text: "",
    description: trimmed,
    lora,
    detectedBy: "default",
  };
}

export function defaultTypographyDescription(text) {
  const clean = String(text || "").trim();
  if (!clean) return "Clean display typography.";
  const isUpper = clean === clean.toUpperCase() && /[A-Z]/.test(clean);
  const multiLine = clean.includes("\n");
  if (isUpper && multiLine) return "Bold uppercase display typography on two lines, crisp contrast.";
  if (isUpper) return "Bold uppercase display typography with crisp contrast.";
  return "Clean readable typography styled to match the scene lighting.";
}

export function nextRole(role) {
  const idx = BBOX_ROLES.indexOf(role);
  return BBOX_ROLES[(idx + 1) % BBOX_ROLES.length];
}

export function createBox({
  id = createBoxId(),
  x = 0.25,
  y = 0.25,
  w = 0.36,
  h = 0.36,
  role = "object",
  rawInput = "",
  description = "",
  text = "",
  roleLocked = false,
  lora = null,
  shape = "rect",
  color = "",
  strokes = [],
  points = [],
  includeColor = false,
  includeShapeCue = false,
  hidden = false,
  locked = false,
  emphasis = "normal",
  splitSweeps = false,
} = {}) {
  const safeShape = REGION_SHAPES.includes(shape) ? shape : "rect";
  const cleanStrokes = safeShape === "brush"
    ? (Array.isArray(strokes) ? strokes.map(normalizeStroke).filter(Boolean) : [])
    : [];
  const cleanPoints = (safeShape === "lasso" || safeShape === "polygon")
    ? normalizePaintedPoints(points)
    : [];
  const rawRect = (safeShape === "brush" && cleanStrokes.length) || ((safeShape === "lasso" || safeShape === "polygon") && cleanPoints.length >= 2)
    ? computeRegionBounds({ shape: safeShape, strokes: cleanStrokes, points: cleanPoints, x, y, w, h })
    : { x, y, w, h };
  const rect = normalizeBoxRect(rawRect);
  const safeRole = BBOX_ROLES.includes(role) ? role : "object";
  const resolvedRaw = rawInput || (safeRole === "text" && text ? `"${text}"` : description);
  const cleanColor = normalizeHex(color);
  const safeEmphasis = EMPHASIS_LEVELS.includes(emphasis) ? emphasis : "normal";
  return {
    id: String(id || createBoxId()),
    ...rect,
    role: safeRole,
    rawInput: resolvedRaw,
    description: String(description || ""),
    text: safeRole === "text" ? String(text || "") : "",
    roleLocked: Boolean(roleLocked),
    lora: normalizeBoxLora(lora),
    shape: safeShape,
    color: cleanColor,
    strokes: cleanStrokes,
    points: cleanPoints,
    includeColor: Boolean(includeColor && cleanColor),
    includeShapeCue: Boolean(includeShapeCue),
    hidden: Boolean(hidden),
    locked: Boolean(locked),
    emphasis: safeEmphasis,
    splitSweeps: Boolean(splitSweeps),
  };
}

export function updateBoxFromInlineInput(box, rawInput, { extractCompletedLora = false } = {}) {
  const inferred = inferRoleFromInput(rawInput, {
    currentRole: box.role,
    roleLocked: box.roleLocked,
  });
  const nextDesc = inferred.role === "text" && box.role === "text" && box.description && inferred.detectedBy === "quote"
    && inferred.description === defaultTypographyDescription(inferred.text)
    ? box.description
    : inferred.description;
  const nextLora = extractCompletedLora && inferred.lora
    ? normalizeBoxLora({ ...inferred.lora, feather: box.lora?.feather ?? inferred.lora.feather })
    : (box.lora ? normalizeBoxLora(box.lora) : null);
  const nextRaw = extractCompletedLora && inferred.lora
    ? (inferred.role === "text" && inferred.text ? `"${inferred.text}"` : (inferred.detectedBy === "at-prefix" ? `@${nextDesc}` : nextDesc))
    : String(rawInput ?? "");
  return {
    ...box,
    rawInput: nextRaw,
    role: inferred.role,
    text: inferred.role === "text" ? inferred.text : "",
    description: nextDesc,
    lora: nextLora,
  };
}

export function cycleBoxRole(box, explicitRole = null) {
  const role = explicitRole && BBOX_ROLES.includes(explicitRole) ? explicitRole : nextRole(box.role);
  let text = box.text || "";
  let description = box.description || "";
  if (role === "text") {
    if (!text) {
      const stripped = String(box.rawInput || box.description || "").replace(/^["'“‘@]+|["'”’]+$/g, "").trim();
      text = stripped;
    }
    if (!description || description === text) {
      description = defaultTypographyDescription(text);
    }
  } else {
    text = "";
  }
  return {
    ...box,
    role,
    text,
    description,
    roleLocked: true,
  };
}

/**
 * Z-Order manipulation: array order directly defines both visual stacking and JSON `items[]` order.
 */
export function reorderBoxes(boxes, id, direction) {
  const list = Array.isArray(boxes) ? [...boxes] : [];
  const idx = list.findIndex((b) => b.id === id);
  if (idx < 0) return list;
  const [item] = list.splice(idx, 1);
  if (direction === "front") {
    list.push(item);
  } else if (direction === "back") {
    list.unshift(item);
  } else if (direction === "forward") {
    list.splice(Math.min(list.length, idx + 1), 0, item);
  } else if (direction === "backward") {
    list.splice(Math.max(0, idx - 1), 0, item);
  } else {
    list.splice(idx, 0, item);
  }
  return list;
}

/**
 * Compute magnetic snap guides while dragging or resizing a box.
 * Snaps to center origin (0.5), rule-of-thirds (1/3, 2/3), margins (0.04, 0.96),
 * canvas edges (0, 1), and other boxes' edges & centers.
 */
export function computeSnapGuides(rect, otherBoxes = [], { snapEnabled = true, threshold = 0.014, mode = "move", edge = "" } = {}) {
  const base = normalizeBoxRect(rect);
  if (!snapEnabled) {
    return { rect: base, guides: { vertical: [], horizontal: [] } };
  }

  const vTargets = [0, 0.04, 1 / 3, 0.5, 2 / 3, 0.96, 1];
  const hTargets = [0, 0.04, 1 / 3, 0.5, 2 / 3, 0.96, 1];
  for (const other of otherBoxes) {
    if (!other) continue;
    vTargets.push(other.x, other.x + other.w / 2, other.x + other.w);
    hTargets.push(other.y, other.y + other.h / 2, other.y + other.h);
  }

  const vGuides = new Set();
  const hGuides = new Set();
  let { x, y, w, h } = base;

  const findNearest = (val, targets) => {
    let best = null;
    let bestDist = threshold;
    for (const t of targets) {
      const d = Math.abs(val - t);
      if (d <= bestDist) {
        bestDist = d;
        best = t;
      }
    }
    return best;
  };

  if (mode === "move") {
    const anchorsX = [
      { pos: x, apply: (t) => { x = t; } },
      { pos: x + w / 2, apply: (t) => { x = t - w / 2; } },
      { pos: x + w, apply: (t) => { x = t - w; } },
    ];
    let bestX = null;
    for (const a of anchorsX) {
      const hit = findNearest(a.pos, vTargets);
      if (hit !== null) {
        const dist = Math.abs(a.pos - hit);
        if (!bestX || dist < bestX.dist) bestX = { dist, hit, apply: a.apply };
      }
    }
    if (bestX) {
      bestX.apply(bestX.hit);
      vGuides.add(bestX.hit);
    }

    const anchorsY = [
      { pos: y, apply: (t) => { y = t; } },
      { pos: y + h / 2, apply: (t) => { y = t - h / 2; } },
      { pos: y + h, apply: (t) => { y = t - h; } },
    ];
    let bestY = null;
    for (const a of anchorsY) {
      const hit = findNearest(a.pos, hTargets);
      if (hit !== null) {
        const dist = Math.abs(a.pos - hit);
        if (!bestY || dist < bestY.dist) bestY = { dist, hit, apply: a.apply };
      }
    }
    if (bestY) {
      bestY.apply(bestY.hit);
      hGuides.add(bestY.hit);
    }
  } else if (mode === "resize") {
    if (edge.includes("w")) {
      const hit = findNearest(x, vTargets);
      if (hit !== null && x + w - hit >= MIN_BOX_NORM) {
        w = x + w - hit;
        x = hit;
        vGuides.add(hit);
      }
    } else if (edge.includes("e")) {
      const hit = findNearest(x + w, vTargets);
      if (hit !== null && hit - x >= MIN_BOX_NORM) {
        w = hit - x;
        vGuides.add(hit);
      }
    }
    if (edge.includes("n")) {
      const hit = findNearest(y, hTargets);
      if (hit !== null && y + h - hit >= MIN_BOX_NORM) {
        h = y + h - hit;
        y = hit;
        hGuides.add(hit);
      }
    } else if (edge.includes("s")) {
      const hit = findNearest(y + h, hTargets);
      if (hit !== null && hit - y >= MIN_BOX_NORM) {
        h = hit - y;
        hGuides.add(hit);
      }
    }
  }

  return {
    rect: normalizeBoxRect({ x, y, w, h }),
    guides: {
      vertical: Array.from(vGuides),
      horizontal: Array.from(hGuides),
    },
  };
}

/**
 * Overlap & bounds validation across all layout boxes.
 */
export function validateLayout(boxes, canvasWidth = 1024, canvasHeight = 1024) {
  const { width: W, height: H } = sanitizeCanvasSize(canvasWidth, canvasHeight);
  const list = Array.isArray(boxes) ? boxes : [];
  const overlaps = [];
  const warnings = [];
  const overlappingIds = new Set();

  for (let i = 0; i < list.length; i += 1) {
    const a = list[i];
    const bboxA = normalizedToAbsCentralized(a, W, H);
    const pxW = bboxA[3] - bboxA[1];
    const pxH = bboxA[2] - bboxA[0];
    if (pxW < 24 || pxH < 24) {
      warnings.push({
        code: "tiny-box",
        boxId: a.id,
        message: `Box #${i + 1} is very small (${pxW}×${pxH}px).`,
      });
    }
    if (a.role === "text" && !String(a.text || "").trim()) {
      warnings.push({
        code: "missing-text",
        boxId: a.id,
        message: `Text box #${i + 1} needs a literal text string.`,
      });
    }
    if (!String(a.description || "").trim() && !String(a.text || "").trim()) {
      warnings.push({
        code: "empty-description",
        boxId: a.id,
        message: `Box #${i + 1} has no description yet.`,
      });
    }

    for (let j = i + 1; j < list.length; j += 1) {
      const b = list[j];
      const ix1 = Math.max(a.x, b.x);
      const iy1 = Math.max(a.y, b.y);
      const ix2 = Math.min(a.x + a.w, b.x + b.w);
      const iy2 = Math.min(a.y + a.h, b.y + b.h);
      if (ix2 > ix1 && iy2 > iy1) {
        const inter = (ix2 - ix1) * (iy2 - iy1);
        const areaA = a.w * a.h;
        const areaB = b.w * b.h;
        const minArea = Math.max(1e-6, Math.min(areaA, areaB));
        const containment = inter / minArea;
        const iou = inter / Math.max(1e-6, areaA + areaB - inter);
        if (containment >= 0.08) {
          overlappingIds.add(a.id);
          overlappingIds.add(b.id);
          overlaps.push({
            backId: a.id,
            frontId: b.id,
            backIndex: i + 1,
            frontIndex: j + 1,
            iou: Number(iou.toFixed(3)),
            coverage: Math.round(containment * 100),
          });
          if (containment >= 0.15 && a.lora?.name && b.lora?.name && a.lora.name !== b.lora.name) {
            warnings.push({
              code: "lora-overlap",
              boxId: a.id,
              otherBoxId: b.id,
              message: `LoRA overlap: #${i + 1} & #${j + 1} (${Math.round(containment * 100)}%) use different LoRAs — keep Core Guard or Multi-Pass on to prevent blending.`,
            });
          }
        }
      }
    }
  }

  return {
    valid: warnings.filter((w) => w.code === "missing-text").length === 0,
    overlaps,
    warnings,
    overlappingIds,
  };
}

/**
 * Compute the exact quantized MOSS `abs_centralized` rectangles emitted for all visible regions.
 * Drives both `serializeMossLayout` and the "What the Model Sees" X-Ray preview overlay.
 */
export function computeModelSeesBoxes(state) {
  const { width, height } = sanitizeCanvasSize(state?.width, state?.height);
  const boxes = Array.isArray(state?.boxes) ? state.boxes : [];
  const globalSplit = Boolean(state?.splitSweeps);
  const projected = [];

  boxes.forEach((box, regionIndex) => {
    if (!box || box.hidden) return;
    const parts = decomposeRegionToMossBoxes(box, {
      maxBoxes: 4,
      splitSweeps: globalSplit || Boolean(box.splitSweeps),
    });
    const role = BBOX_ROLES.includes(box.role) ? box.role : "object";
    const fallbackDesc = role === "text" ? defaultTypographyDescription(box.text) : "";
    const resolvedDesc = translateRegionToMossDescription(box, box.description || fallbackDesc);
    parts.forEach((part) => {
      const bbox = normalizedToAbsCentralized(part, width, height);
      const partSuffix = part.subCount > 1
        ? ` (section ${part.subIndex + 1} of ${part.subCount})`
        : "";
      projected.push({
        regionId: box.id,
        regionIndex,
        regionNumber: regionIndex + 1,
        subIndex: part.subIndex,
        subCount: part.subCount,
        tag: part.subCount > 1 ? `#${regionIndex + 1}${String.fromCharCode(97 + part.subIndex)}` : `#${regionIndex + 1}`,
        x: part.x,
        y: part.y,
        w: part.w,
        h: part.h,
        bbox,
        fillRatio: part.fillRatio,
        role,
        description: (resolvedDesc + partSuffix).trim(),
        text: role === "text" ? String(box.text || "") : "",
        color: box.color || "",
        shape: box.shape || "rect",
        lora: normalizeBoxLora(box.lora),
      });
    });
  });

  return projected;
}

/**
 * Serialize layout state to strict MOSS-Image JSON.
 * - `schemaMode === "standard"` conforms strictly to:
 *   `{ summary: { caption }, items: [{ bbox, role, description, text? }] }`
 *   (with `text` strictly omitted unless `role === "text"`).
 * - `schemaMode === "moss-sft"` outputs the ComfyUI MOSS-Image SFT envelope
 *   (`summary.{meta,canvas,caption}`, `items[].{label,caption,text?,bbox}`,
 *   `bbox_coord_space: "abs_centralized"`, `bbox_format: "yxyx"`).
 * - Hidden layers are omitted non-destructively; painted shapes translate their pigment color,
 *   silhouette, emphasis, and optional multi-box decomposition cleanly into valid MOSS items.
 */
export function serializeMossLayout(state, { schemaMode = state?.schemaMode || "standard" } = {}) {
  const rawCaption = String(state?.summaryCaption || "").trim();
  const backdropPhrase = state?.includeBackdropColor && state?.backdropColor
    ? describePaintColor(state.backdropColor)
    : "";
  const caption = backdropPhrase && !new RegExp(`\\b${backdropPhrase.split(/\s+/).pop()}\\b`, "i").test(rawCaption)
    ? (rawCaption ? `${rawCaption.replace(/\.+$/, "")}, set against a ${backdropPhrase} backdrop.` : `A scene set against a ${backdropPhrase} backdrop.`)
    : rawCaption;

  const projected = computeModelSeesBoxes(state);
  const hasSpatialLoras = projected.some((entry) => Boolean(entry.lora));
  const isoMode = LORA_ISOLATION_MODES.includes(state?.loraIsolationMode) ? state.loraIsolationMode : "hooks";
  const maskBounds = Boolean(state?.loraMaskBounds);
  const bgIsolation = state?.loraBgIsolation !== false;
  const strictSeparation = state?.loraStrictSeparation !== false;
  const spatialLoraConfig = hasSpatialLoras && (isoMode !== "hooks" || maskBounds || !bgIsolation || !strictSeparation)
    ? {
        mode: isoMode,
        mask_bounds: maskBounds,
        bg_isolation: bgIsolation,
        strict_separation: strictSeparation,
      }
    : null;

  if (schemaMode === "moss-sft") {
    const meta = Array.isArray(state?.summaryMeta) && state.summaryMeta.length
      ? state.summaryMeta.map((m) => String(m).trim()).filter(Boolean)
      : ["composition"];
    const items = projected.map((entry) => {
      const item = {
        label: entry.role || "object",
        caption: entry.description,
      };
      if (entry.role === "text") {
        item.text = entry.text;
      }
      item.bbox = entry.bbox;
      if (entry.lora) item.lora = entry.lora;
      return item;
    });
    const doc = {
      summary: {
        meta,
        canvas: String(state?.summaryCanvas || "single"),
        caption,
      },
      items,
      bbox_coord_space: "abs_centralized",
      bbox_format: "yxyx",
    };
    if (spatialLoraConfig) doc.spatial_lora = spatialLoraConfig;
    return doc;
  }

  // Strict standard MOSS-Image BBox schema
  const items = projected.map((entry) => {
    const item = {
      bbox: entry.bbox,
      role: entry.role,
      description: entry.description,
    };
    if (entry.role === "text") {
      item.text = entry.text;
    }
    if (entry.lora) {
      item.lora = entry.lora;
    }
    return item;
  });

  const stdDoc = {
    summary: {
      caption,
    },
    items,
  };
  if (spatialLoraConfig) stdDoc.spatial_lora = spatialLoraConfig;
  return stdDoc;
}

/**
 * Round-trip reconciliation: when importing a MOSS JSON prompt back onto the canvas, preserve
 * painted vector geometry (strokes, polygons, pigments, locks) for any existing region whose
 * bounds (or Split-Sweeps sub-boxes) match the imported boxes so users never lose artwork on round-trip edits.
 */
export function reconcileImportedBoxesWithPaintedState(importedBoxes, existingBoxes) {
  const existing = Array.isArray(existingBoxes) ? existingBoxes : [];
  const incoming = Array.isArray(importedBoxes) ? importedBoxes : [];
  if (!existing.length || !incoming.length) return incoming;

  const stripSection = (s) => String(s || "").replace(/\s*\(section\s+\d+\s+of\s+\d+\)\s*$/i, "").trim();

  const used = new Set();
  const out = [];
  let i = 0;
  while (i < incoming.length) {
    const imp = incoming[i];
    const baseDesc = stripSection(imp.description);

    // Check if a run of contiguous imported boxes came from a Split-Sweeps painted region
    let matchedSplit = null;
    let runEnd = i + 1;
    while (
      runEnd < incoming.length
      && incoming[runEnd].role === imp.role
      && stripSection(incoming[runEnd].description) === baseDesc
      && incoming[runEnd].text === imp.text
    ) {
      runEnd += 1;
    }
    if (runEnd - i >= 2) {
      const group = incoming.slice(i, runEnd);
      const gx1 = Math.min(...group.map((g) => g.x));
      const gy1 = Math.min(...group.map((g) => g.y));
      const gx2 = Math.max(...group.map((g) => g.x + g.w));
      const gy2 = Math.max(...group.map((g) => g.y + g.h));
      const unionRect = { x: gx1, y: gy1, w: gx2 - gx1, h: gy2 - gy1 };
      let bestDist = 0.08;
      for (const prev of existing) {
        if (!prev || prev.hidden || used.has(prev.id) || (prev.shape || "rect") === "rect") continue;
        const dist = Math.abs(prev.x - unionRect.x) + Math.abs(prev.y - unionRect.y)
          + Math.abs(prev.w - unionRect.w) + Math.abs(prev.h - unionRect.h);
        if (dist <= bestDist) {
          bestDist = dist;
          matchedSplit = { prev, unionRect };
        }
      }
    }

    if (matchedSplit) {
      const { prev, unionRect } = matchedSplit;
      used.add(prev.id);
      const transformed = transformRegionGeometry(
        prev,
        { x: prev.x, y: prev.y, w: prev.w, h: prev.h },
        unionRect,
      );
      out.push({
        ...transformed,
        role: imp.role,
        lora: imp.lora ?? prev.lora,
      });
      i = runEnd;
      continue;
    }

    let best = null;
    let bestDist = 0.045;
    for (const prev of existing) {
      if (!prev || prev.hidden || used.has(prev.id) || (prev.shape || "rect") === "rect") continue;
      const dist = Math.abs(prev.x - imp.x) + Math.abs(prev.y - imp.y) + Math.abs(prev.w - imp.w) + Math.abs(prev.h - imp.h);
      if (dist <= bestDist) {
        bestDist = dist;
        best = prev;
      }
    }
    if (!best) {
      out.push(imp);
    } else {
      used.add(best.id);
      const transformed = transformRegionGeometry(
        best,
        { x: best.x, y: best.y, w: best.w, h: best.h },
        { x: imp.x, y: imp.y, w: imp.w, h: imp.h },
      );
      out.push({
        ...transformed,
        role: imp.role,
        description: imp.description,
        text: imp.text,
        rawInput: imp.rawInput,
        lora: imp.lora,
      });
    }
    i += 1;
  }

  return out;
}

export function formatMossLayoutJson(state, options = {}) {
  return JSON.stringify(serializeMossLayout(state, options), null, 2);
}

/**
 * Format MOSS layout JSON and preserve any global LoRAs already active in `existingPromptText`
 * (docked cleanly under `# --- LoRAs ---` at the end of the prompt).
 */
export function formatMossPromptPreservingLoras(existingPromptText, state, options = {}) {
  const jsonText = formatMossLayoutJson(state, options);
  const merged = mergeBodyPreservingLoraDock(existingPromptText, jsonText);
  const spatialBoxCount = Array.isArray(state?.boxes)
    ? state.boxes.filter((b) => Boolean(normalizeBoxLora(b?.lora))).length
    : 0;
  return {
    text: merged.text,
    jsonText,
    preservedGlobalCount: merged.preservedCount,
    preservedGlobalItems: merged.preservedItems,
    spatialBoxCount,
  };
}

/**
 * Summarize global `<lora:...>` tags currently active in a Prompt Palette editor string
 * (outside MOSS JSON literals) for live display inside MOSS Layout Studio.
 */
export function summarizePromptGlobalLoras(promptText) {
  const tags = loraTags(String(promptText ?? ""));
  return tags.map((t) => ({
    name: t.name,
    model: t.model,
    clip: t.clip,
    text: t.text,
  }));
}

/**
 * Extract first balanced JSON object from raw text (supports ```json code fences and raw editor text).
 */
export function extractJsonObjectFromText(rawText) {
  const str = String(rawText || "").trim();
  if (!str) return null;
  const fenced = str.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : str;
  if (candidate.startsWith("{")) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch { /* fall through to balanced scan */ }
  }
  const start = candidate.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(candidate.slice(start, i + 1));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * Quick non-throwing detector for whether editor text already contains a MOSS layout JSON document.
 */
export function looksLikeMossLayoutJson(rawText) {
  const obj = extractJsonObjectFromText(rawText);
  if (!obj) return false;
  if (!Array.isArray(obj.items)) return false;
  if (obj.bbox_coord_space === "abs_centralized") return true;
  if (obj.summary && typeof obj.summary === "object") return true;
  return obj.items.some((item) => Array.isArray(item?.bbox) && item.bbox.length === 4);
}

/**
 * Bidirectional JSON parser: imports BOTH standard MOSS JSON (`role`/`description`)
 * and ComfyUI MOSS SFT JSON (`label`/`caption` + `bbox_coord_space`) back onto the visual canvas.
 */
export function parseMossLayoutJson(rawInput, { width = 1024, height = 1024 } = {}) {
  const obj = typeof rawInput === "string" ? extractJsonObjectFromText(rawInput) : rawInput;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { ok: false, error: "Expected a valid MOSS-Image JSON object with `summary` and `items`." };
  }
  if (!Array.isArray(obj.items)) {
    return { ok: false, error: "JSON is missing an `items` array of bounding boxes." };
  }

  let { width: W, height: H } = sanitizeCanvasSize(width, height);

  // Auto-expand canvas bounds if imported abs_centralized coordinates exceed current canvas
  let maxAbsX = 0;
  let maxAbsY = 0;
  for (const item of obj.items) {
    if (!Array.isArray(item?.bbox) || item.bbox.length < 4) continue;
    const [y1, x1, y2, x2] = item.bbox.map(Number);
    if (Number.isFinite(x1)) maxAbsX = Math.max(maxAbsX, Math.abs(x1));
    if (Number.isFinite(x2)) maxAbsX = Math.max(maxAbsX, Math.abs(x2));
    if (Number.isFinite(y1)) maxAbsY = Math.max(maxAbsY, Math.abs(y1));
    if (Number.isFinite(y2)) maxAbsY = Math.max(maxAbsY, Math.abs(y2));
  }
  if (maxAbsX > W / 2) W = Math.ceil((maxAbsX * 2) / 64) * 64;
  if (maxAbsY > H / 2) H = Math.ceil((maxAbsY * 2) / 64) * 64;

  const isSft = Boolean(
    obj.bbox_coord_space
    || obj.bbox_format
    || obj.items.some((it) => typeof it?.label === "string" || typeof it?.caption === "string"),
  );

  const boxes = [];
  for (let i = 0; i < obj.items.length; i += 1) {
    const item = obj.items[i];
    if (!item || typeof item !== "object") continue;
    if (!Array.isArray(item.bbox) || item.bbox.length < 4) continue;
    const rect = absCentralizedToNormalized(item.bbox, W, H);
    const rawRole = String(item.role || item.label || "object").toLowerCase().trim();
    const role = BBOX_ROLES.includes(rawRole)
      ? rawRole
      : (rawRole === "person" || rawRole === "subject" || rawRole === "human" ? "character" : "object");
    const description = String(item.description ?? item.caption ?? "").trim();
    const text = role === "text" ? String(item.text ?? "").trim() : "";
    const rawInputText = role === "text"
      ? (text ? `"${text}"` : description)
      : (role === "character" ? `@${description}` : description);
    const lora = normalizeBoxLora(item.lora);
    boxes.push(createBox({
      ...rect,
      role,
      description,
      text,
      rawInput: rawInputText,
      roleLocked: true,
      lora,
    }));
  }

  const summaryCaption = String(obj.summary?.caption || obj.caption || "").trim();
  const summaryMeta = Array.isArray(obj.summary?.meta)
    ? obj.summary.meta.map((m) => String(m).trim()).filter(Boolean)
    : [];
  const summaryCanvas = String(obj.summary?.canvas || "single");

  const rawSpatial = obj.spatial_lora && typeof obj.spatial_lora === "object" ? obj.spatial_lora : null;
  const rawIsoMode = String(rawSpatial?.mode || "hooks").toLowerCase().trim();
  const loraIsolationMode = LORA_ISOLATION_MODES.includes(rawIsoMode) ? rawIsoMode : "hooks";

  return {
    ok: true,
    schemaMode: isSft ? "moss-sft" : "standard",
    width: W,
    height: H,
    summaryCaption,
    summaryMeta,
    summaryCanvas,
    loraIsolationMode,
    loraMaskBounds: Boolean(rawSpatial?.mask_bounds),
    loraBgIsolation: rawSpatial ? rawSpatial.bg_isolation !== false : true,
    loraStrictSeparation: rawSpatial ? rawSpatial.strict_separation !== false : true,
    boxes,
  };
}

/**
 * Split natural language clauses while protecting quoted strings.
 */
function splitSpatialClauses(text) {
  const clauses = [];
  let buf = "";
  let quote = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      buf += ch;
      if ((quote === "\"" && ch === "\"") || (quote === "'" && ch === "'") || (quote === "“" && ch === "”") || (quote === "‘" && ch === "’")) {
        quote = "";
      }
      continue;
    }
    if (ch === "\"" || ch === "'" || ch === "“" || ch === "‘") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === "," || ch === ";" || ch === "\n") {
      if (buf.trim()) clauses.push(buf.trim());
      buf = "";
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) clauses.push(buf.trim());

  // Further split on ` and ` when outside quotes and both halves look substantial
  const refined = [];
  for (const clause of clauses) {
    const parts = [];
    let cur = "";
    let q = "";
    for (let i = 0; i < clause.length; i += 1) {
      const ch = clause[i];
      if (q) {
        cur += ch;
        if ((q === "\"" && ch === "\"") || (q === "'" && ch === "'") || (q === "“" && ch === "”") || (q === "‘" && ch === "’")) q = "";
        continue;
      }
      if (ch === "\"" || ch === "'" || ch === "“" || ch === "‘") {
        q = ch;
        cur += ch;
        continue;
      }
      if (/^ and /i.test(clause.slice(i)) && cur.trim().split(/\s+/).length >= 3) {
        const rest = clause.slice(i + 5).trim();
        if (rest.split(/\s+/).length >= 3 && /\b(left|right|top|bottom|center|middle|upper|lower|front|back|banner|title|sign|text|@|["'“‘])\b/i.test(rest)) {
          parts.push(cur.trim());
          cur = "";
          i += 4;
          continue;
        }
      }
      cur += ch;
    }
    if (cur.trim()) parts.push(cur.trim());
    refined.push(...parts);
  }
  return refined;
}

/**
 * Determine normalized box geometry from spatial language cues in a clause.
 */
function inferSpatialRect(clause, role, fallbackIndex) {
  const lower = clause.toLowerCase();

  const hasTop = /\b(across the top|at the top|top edge|upper|header|masthead|sky|above|top)\b/.test(lower);
  const hasBottom = /\b(across the bottom|at the bottom|bottom edge|lower|footer|below|underneath|bottom)\b/.test(lower);
  const hasLeft = /\b(on the left|left side|left edge|far left|left)\b/.test(lower);
  const hasRight = /\b(on the right|right side|right edge|far right|right)\b/.test(lower);
  const hasCenter = /\b(in the center|centered|center|middle|focal)\b/.test(lower);
  const hasAcross = /\b(across|banner|full width|wide|spanning|header|masthead|footer)\b/.test(lower);
  const hasForeground = /\b(foreground|close-?up|front)\b/.test(lower);
  const hasBackground = /\b(background|behind|distant|horizon)\b/.test(lower);

  const isLarge = /\b(large|huge|giant|massive|hero|prominent|tall)\b/.test(lower);
  const isSmall = /\b(small|tiny|subtle|mini|badge|stamp|tag|icon|logo)\b/.test(lower);

  let x = 0.22;
  let y = 0.24;
  let w = 0.56;
  let h = 0.52;
  let explicit = false;

  if (role === "text") {
    w = isSmall ? 0.34 : (hasAcross || (!hasLeft && !hasRight) ? 0.82 : 0.44);
    h = isSmall ? 0.11 : (isLarge ? 0.22 : 0.16);
    if (hasTop) {
      y = 0.05;
      explicit = true;
    } else if (hasBottom) {
      y = 1 - h - 0.05;
      explicit = true;
    } else if (hasCenter) {
      y = 0.5 - h / 2;
      explicit = true;
    } else {
      y = 0.06;
    }

    if (hasLeft && !hasRight) {
      x = 0.05;
      if (!hasAcross) w = Math.min(w, 0.44);
      explicit = true;
    } else if (hasRight && !hasLeft) {
      if (!hasAcross) w = Math.min(w, 0.44);
      x = 1 - w - 0.05;
      explicit = true;
    } else {
      x = (1 - w) / 2;
    }
    return { rect: normalizeBoxRect({ x, y, w, h }), explicit };
  }

  // Non-text (character / object)
  w = isLarge ? 0.54 : (isSmall ? 0.26 : (role === "character" ? 0.40 : 0.42));
  h = isLarge ? 0.68 : (isSmall ? 0.26 : (role === "character" ? 0.64 : 0.38));

  if (hasTop && !hasBottom) {
    y = 0.08;
    h = Math.min(h, 0.42);
    explicit = true;
  } else if (hasBottom && !hasTop) {
    h = Math.min(h, 0.40);
    y = 1 - h - 0.06;
    explicit = true;
  } else if (hasForeground) {
    y = Math.max(0.32, 1 - h - 0.04);
    explicit = true;
  } else if (hasBackground) {
    y = 0.14;
    w = Math.max(w, 0.62);
    h = Math.max(h, 0.46);
    explicit = true;
  } else if (hasCenter) {
    y = (1 - h) / 2;
    explicit = true;
  } else {
    y = role === "character" ? 0.24 : 0.32;
  }

  if (hasLeft && !hasRight) {
    x = 0.05;
    explicit = true;
  } else if (hasRight && !hasLeft) {
    x = 1 - w - 0.05;
    explicit = true;
  } else if (hasCenter) {
    x = (1 - w) / 2;
    explicit = true;
  } else if (!explicit) {
    // Balanced rule-of-thirds fallback slots when user omits explicit coordinates
    const slots = [
      { x: 0.28, y: 0.22, w: 0.44, h: 0.58 },
      { x: 0.06, y: 0.26, w: 0.38, h: 0.56 },
      { x: 0.56, y: 0.26, w: 0.38, h: 0.56 },
      { x: 0.30, y: 0.58, w: 0.40, h: 0.34 },
    ];
    const slot = slots[fallbackIndex % slots.length];
    return { rect: normalizeBoxRect(slot), explicit: false };
  } else {
    x = (1 - w) / 2;
  }

  return { rect: normalizeBoxRect({ x, y, w, h }), explicit };
}

/**
 * Offline Magic Layout Assist: parses a natural language spatial prompt into
 * initial bounding boxes, semantic roles, typography text, and a scene caption.
 */
export function parseNaturalLanguageLayout(promptText, { width = 1024, height = 1024 } = {}) {
  const raw = String(promptText || "").trim();
  const { width: W, height: H } = sanitizeCanvasSize(width, height);
  if (!raw) {
    return {
      summaryCaption: "",
      summaryMeta: [],
      boxes: [],
      width: W,
      height: H,
    };
  }

  let framingPrefix = "";
  let body = raw;
  const colonIdx = raw.indexOf(":");
  if (colonIdx > 0 && colonIdx < 80) {
    const head = raw.slice(0, colonIdx).trim();
    const tail = raw.slice(colonIdx + 1).trim();
    if (tail) {
      framingPrefix = head;
      body = tail;
    }
  }

  const meta = [];
  const lowerAll = raw.toLowerCase();
  if (/\bposter\b/.test(lowerAll)) meta.push("poster");
  else if (/\bmagazine|cover\b/.test(lowerAll)) meta.push("magazine cover");
  else if (/\binfographic|diagram\b/.test(lowerAll)) meta.push("infographic");
  else if (/\badvertisement|ad\b|product\b/.test(lowerAll)) meta.push("advertisement");
  else if (/\bcomic|panel\b/.test(lowerAll)) meta.push("comic");
  else meta.push("composition");

  const clauses = splitSpatialClauses(body);
  const boxes = [];
  let unplacedIdx = 0;

  for (const clause of clauses) {
    const inferred = inferRoleFromInput(clause);
    const { rect, explicit } = inferSpatialRect(clause, inferred.role, unplacedIdx);
    if (!explicit) unplacedIdx += 1;

    const cleanDesc = inferred.description || clause;
    const rawPill = inferred.role === "text" && inferred.text
      ? `"${inferred.text}"`
      : (inferred.role === "character" && clause.startsWith("@") ? clause : cleanDesc);

    boxes.push(createBox({
      ...rect,
      role: inferred.role,
      rawInput: rawPill,
      description: cleanDesc,
      text: inferred.role === "text" ? inferred.text : "",
      roleLocked: false,
    }));
  }

  // Sort z-order subtly: background/large scenes first, characters/objects middle, text banners on top
  const roleWeight = { object: 1, character: 2, text: 3 };
  boxes.sort((a, b) => {
    const areaDiff = (b.w * b.h) - (a.w * a.h);
    const rw = (roleWeight[a.role] || 1) - (roleWeight[b.role] || 1);
    if (rw !== 0) return rw;
    return areaDiff;
  });

  const summaryCaption = harmonizeSceneCaption({
    summaryCaption: framingPrefix,
    boxes,
  });

  return {
    summaryCaption,
    summaryMeta: meta,
    boxes,
    width: W,
    height: H,
  };
}

/**
 * Describe where a normalized box sits on the canvas in natural spatial terms.
 */
export function describeBoxRegion(box) {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const isWide = box.w >= 0.65;
  const v = cy < 0.30 ? "top" : (cy > 0.70 ? "bottom" : "center");
  const h = isWide ? "across" : (cx < 0.36 ? "left" : (cx > 0.64 ? "right" : "center"));

  if (h === "across" && v === "top") return "across the top";
  if (h === "across" && v === "bottom") return "across the bottom";
  if (h === "across") return "spanning the center";
  if (v === "center" && h === "center") return "in the center";
  if (v === "center") return `on the ${h}`;
  if (h === "center") return `at the ${v}`;
  return `in the ${v === "top" ? "upper" : "lower"} ${h}`;
}

const SPATIAL_CUE_RE = /\b(left|right|top|bottom|center|middle|upper|lower|across|foreground|background|beside|next to|behind|in front of|above|below|under|over|corner)\b/i;

function normalizeClauseForMatch(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/^(?:a|an|the)\s+/i, "")
    .replace(/[.,;:\s]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function lowercaseLeadingArticle(phrase) {
  return String(phrase || "").replace(/^(A|An|The)(\s+)/, (_, art, sp) => `${art.toLowerCase()}${sp}`);
}

function captionAlreadyMentionsBox(caption, box, resolvedDesc) {
  const hay = String(caption || "").toLowerCase();
  if (!hay) return false;
  if (box.role === "text" && box.text) {
    const literal = String(box.text).replace(/\n/g, " ").trim().toLowerCase();
    if (literal && hay.includes(literal)) return true;
  }
  const core = normalizeClauseForMatch(resolvedDesc || box.description);
  return core.length >= 3 && hay.includes(core);
}

/**
 * Integrate active region descriptions with the existing `summary.caption` using minimal,
 * style-neutral edits. Preserves user-authored wording and existing scene style without
 * inventing artistic-style, lighting, or tool-metadata language.
 */
export function harmonizeSceneCaption(state) {
  const boxes = (Array.isArray(state?.boxes) ? state.boxes : []).filter((b) => b && !b.hidden);
  const existing = String(state?.summaryCaption || "").trim();

  const backdropPhrase = state?.includeBackdropColor && state?.backdropColor
    ? describePaintColor(state.backdropColor)
    : "";
  const backdropWord = backdropPhrase ? backdropPhrase.split(/\s+/).pop() : "";
  const hasBackdropIn = (text) => Boolean(backdropWord && new RegExp(`\\b${backdropWord}\\b`, "i").test(String(text || "")));

  if (!boxes.length) {
    if (existing) {
      if (backdropPhrase && !hasBackdropIn(existing)) {
        return `${existing.replace(/\.+$/, "")}, against a ${backdropPhrase} backdrop.`;
      }
      return existing;
    }
    return backdropPhrase ? `A scene against a ${backdropPhrase} backdrop.` : "";
  }

  // Build normalized entries for all non-empty visible regions
  const boxEntries = [];
  for (const box of boxes) {
    const region = describeBoxRegion(box);
    if (box.role === "text") {
      const cleanText = String(box.text || "").replace(/\n/g, " ").trim();
      const rawDesc = String(box.description || "").trim();
      if (!cleanText && !rawDesc) continue;
      const label = cleanText ? `"${cleanText}"` : "display text";
      const isDefaultTypo = /^bold uppercase display|^clean readable typography|^clean display typography/i.test(rawDesc);
      const cue = rawDesc && !isDefaultTypo
        ? `${rawDesc.replace(/\.+$/, "")} reading ${label}`
        : `text reading ${label}`;
      const hasSpatial = SPATIAL_CUE_RE.test(cue);
      boxEntries.push({
        box,
        rawText: cue,
        resolvedDesc: cue,
        region,
        hasSpatial,
        withRegion: hasSpatial ? cue : `${cue} ${region}`,
      });
      continue;
    }
    const enriched = translateRegionToMossDescription(box);
    if (!enriched) continue;
    const trimmed = enriched.trim();
    const noDot = trimmed.replace(/\.+$/, "").trim();
    const hasSpatial = SPATIAL_CUE_RE.test(noDot);
    boxEntries.push({
      box,
      rawText: trimmed,
      resolvedDesc: noDot,
      region,
      hasSpatial,
      withRegion: hasSpatial ? noDot : `${noDot} ${region}`,
    });
  }

  if (!boxEntries.length) {
    if (existing) {
      if (backdropPhrase && !hasBackdropIn(existing)) {
        return `${existing.replace(/\.+$/, "")}, against a ${backdropPhrase} backdrop.`;
      }
      return existing;
    }
    return backdropPhrase ? `A scene against a ${backdropPhrase} backdrop.` : "";
  }

  // Detect if `existing` was previously harmonized (so repeated clicks are idempotent)
  // without truncating user-authored captions that contain `with` or unrelated `featuring`.
  let baseScene = existing;
  let strippedPreviousHarmonize = false;
  if (existing) {
    const featMatch = existing.match(/^(.*?)(?:,\s*|\s+)\bfeaturing\b\s+([\s\S]+)$/i);
    if (featMatch) {
      const head = featMatch[1].replace(/[.,;:\s]+$/, "").trim();
      const tail = featMatch[2].trim();
      const tailMentionsCurrentBox = boxEntries.some((entry) => captionAlreadyMentionsBox(tail, entry.box, entry.resolvedDesc));
      const tailHasLegacySuffix = /,\s*unified with natural lighting/i.test(tail);
      if (head && (tailMentionsCurrentBox || tailHasLegacySuffix)) {
        baseScene = head;
        strippedPreviousHarmonize = true;
      }
    }
  }

  // Preserve an existing caption untouched if every active region and backdrop is already represented
  const missingEntries = baseScene
    ? boxEntries.filter((entry) => !captionAlreadyMentionsBox(baseScene, entry.box, entry.resolvedDesc))
    : boxEntries;
  const needsBackdrop = Boolean(backdropPhrase && !hasBackdropIn(baseScene));

  if (baseScene && !strippedPreviousHarmonize && !missingEntries.length && !needsBackdrop) {
    return existing;
  }

  const backdropTail = needsBackdrop ? ` against a ${backdropPhrase} backdrop` : "";
  const joinPhrases = (list) => {
    if (list.length === 1) return list[0];
    if (list.length === 2) return `${list[0]} and ${list[1]}`;
    return `${list.slice(0, -1).join(", ")}, and ${list[list.length - 1]}`;
  };

  if (baseScene) {
    const cleanBase = baseScene.replace(/\.+$/, "").trim();
    if (!missingEntries.length) {
      return needsBackdrop ? `${cleanBase},${backdropTail}.` : `${cleanBase}.`;
    }
    const phrases = missingEntries.map((entry) => lowercaseLeadingArticle(entry.withRegion));
    const joined = joinPhrases(phrases);
    const useComma = /[,;:]|\bwith\b/i.test(cleanBase);
    return `${cleanBase}${useComma ? ", featuring" : " featuring"} ${joined}${backdropTail}.`;
  }

  // No existing scene caption: check for a concrete format meta (excluding generic "composition")
  const concreteMeta = Array.isArray(state?.summaryMeta)
    ? state.summaryMeta.map((m) => String(m || "").trim()).find((m) => m && m.toLowerCase() !== "composition")
    : "";

  if (concreteMeta) {
    const article = /^[aeiou]/i.test(concreteMeta) ? "An" : "A";
    const phrases = boxEntries.map((entry) => lowercaseLeadingArticle(entry.withRegion));
    return `${article} ${concreteMeta} featuring ${joinPhrases(phrases)}${backdropTail}.`;
  }

  // Single region with no existing scene caption: preserve user phrasing directly
  if (boxEntries.length === 1 && !backdropTail) {
    const only = boxEntries[0];
    if (only.hasSpatial || only.region === "in the center") {
      return only.rawText;
    }
    return `${only.withRegion}.`;
  }

  const phrases = boxEntries.map((entry, idx) => (idx === 0 ? entry.withRegion : lowercaseLeadingArticle(entry.withRegion)));
  return `${joinPhrases(phrases)}${backdropTail}.`;
}

/**
 * Immutable Undo / Redo History stack for layout state snapshots.
 */
export function createLayoutHistory(initialState, maxSteps = MAX_HISTORY_STEPS) {
  const cloneBox = (b) => ({
    ...b,
    lora: b.lora ? { ...b.lora } : null,
    strokes: Array.isArray(b.strokes) ? b.strokes.map((st) => ({ ...st, points: (st.points || []).map((p) => ({ ...p })) })) : [],
    points: Array.isArray(b.points) ? b.points.map((p) => ({ ...p })) : [],
  });
  const cloneState = (s) => ({
    width: s.width,
    height: s.height,
    schemaMode: s.schemaMode || "standard",
    summaryCaption: s.summaryCaption || "",
    summaryMeta: Array.isArray(s.summaryMeta) ? [...s.summaryMeta] : [],
    summaryCanvas: s.summaryCanvas || "single",
    backdropColor: s.backdropColor || "",
    includeBackdropColor: Boolean(s.includeBackdropColor),
    splitSweeps: Boolean(s.splitSweeps),
    loraIsolationMode: LORA_ISOLATION_MODES.includes(s.loraIsolationMode) ? s.loraIsolationMode : "hooks",
    loraMaskBounds: Boolean(s.loraMaskBounds),
    loraBgIsolation: s.loraBgIsolation !== false,
    loraStrictSeparation: s.loraStrictSeparation !== false,
    boxes: Array.isArray(s.boxes) ? s.boxes.map(cloneBox) : [],
    selectedIds: Array.isArray(s.selectedIds) ? [...s.selectedIds] : [],
  });

  const past = [];
  const future = [];
  let present = cloneState(initialState);

  return {
    current: () => cloneState(present),
    canUndo: () => past.length > 0,
    canRedo: () => future.length > 0,
    commit(nextState) {
      past.push(present);
      if (past.length > maxSteps) past.shift();
      present = cloneState(nextState);
      future.length = 0;
      return cloneState(present);
    },
    replacePresent(nextState) {
      present = cloneState(nextState);
      return cloneState(present);
    },
    undo() {
      if (!past.length) return null;
      future.push(present);
      present = past.pop();
      return cloneState(present);
    },
    redo() {
      if (!future.length) return null;
      past.push(present);
      present = future.pop();
      return cloneState(present);
    },
    clear(nextState) {
      past.length = 0;
      future.length = 0;
      present = cloneState(nextState);
      return cloneState(present);
    },
  };
}
