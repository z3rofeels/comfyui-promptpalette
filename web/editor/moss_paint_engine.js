/**
 * Prompt Palette Painting Studio — Pure Geometry, Pigment & MOSS Translation Engine.
 * Zero DOM dependencies. Translates freehand brush strokes, organic lasso silhouettes,
 * arbitrary polygons, and artist pigment colors into MOSS-Image `abs_centralized` coordinates
 * and natural-language compositional cues.
 */

export const REGION_SHAPES = Object.freeze(["rect", "brush", "lasso", "polygon"]);
export const EMPHASIS_LEVELS = Object.freeze(["subtle", "normal", "focal"]);

export const PAINT_PALETTE = Object.freeze([
  { id: "cobalt", hex: "#3b82f6", label: "Cobalt Blue" },
  { id: "vermilion", hex: "#ef4444", label: "Vermilion Red" },
  { id: "emerald", hex: "#10b981", label: "Emerald Green" },
  { id: "amber", hex: "#f59e0b", label: "Amber Gold" },
  { id: "violet", hex: "#8b5cf6", label: "Violet Indigo" },
  { id: "rose", hex: "#ec4899", label: "Rose Magenta" },
  { id: "teal", hex: "#06b6d4", label: "Cerulean Teal" },
  { id: "sienna", hex: "#ea580c", label: "Burnt Sienna" },
  { id: "ochre", hex: "#eab308", label: "Warm Ochre" },
  { id: "moss", hex: "#65a30d", label: "Sage Moss" },
  { id: "ivory", hex: "#f5f0e6", label: "Ivory Cream" },
  { id: "slate", hex: "#475569", label: "Charcoal Slate" },
]);

const MIN_SPAN = 0.04;

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function round5(v) {
  return Number(clamp01(v).toFixed(5));
}

export function normalizeHex(hex) {
  const raw = String(hex || "").trim();
  if (!raw) return "";
  const m3 = raw.match(/^#?([0-9a-f]{3})$/i);
  if (m3) {
    const [r, g, b] = m3[1].split("");
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  const m6 = raw.match(/^#?([0-9a-f]{6})$/i);
  return m6 ? `#${m6[1].toLowerCase()}` : "";
}

function hexToHsl(hex) {
  const clean = normalizeHex(hex);
  if (!clean) return null;
  const r = parseInt(clean.slice(1, 3), 16) / 255;
  const g = parseInt(clean.slice(3, 5), 16) / 255;
  const b = parseInt(clean.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }
  return { h, s, l };
}

/**
 * Convert any arbitrary `#RRGGBB` paint color into an evocative natural-language artist pigment phrase.
 * Never outputs raw hex codes into the prompt.
 */
export function describePaintColor(hex) {
  const clean = normalizeHex(hex);
  if (!clean) return "";
  const exact = PAINT_PALETTE.find((p) => p.hex === clean);
  if (exact) return exact.label.toLowerCase();

  const hsl = hexToHsl(clean);
  if (!hsl) return "";
  const { h, s, l } = hsl;

  if (l <= 0.12) return "deep obsidian black";
  if (l >= 0.92 && s <= 0.25) return "crisp ivory white";
  if (s <= 0.12) {
    if (l < 0.30) return "dark charcoal slate";
    if (l < 0.55) return "muted stone grey";
    if (l < 0.78) return "soft silver grey";
    return "pale pearl grey";
  }

  let hueName = "red";
  if (h < 12 || h >= 345) hueName = l < 0.36 ? "crimson" : "vermilion red";
  else if (h < 28) hueName = l < 0.42 ? "burnt sienna" : "coral orange";
  else if (h < 45) hueName = s > 0.55 ? "amber orange" : "warm terracotta";
  else if (h < 62) hueName = l < 0.45 ? "warm ochre" : "golden yellow";
  else if (h < 85) hueName = s < 0.45 ? "olive moss" : "chartreuse green";
  else if (h < 145) hueName = s < 0.42 ? "sage green" : "emerald green";
  else if (h < 175) hueName = "jade teal";
  else if (h < 200) hueName = "cerulean cyan";
  else if (h < 232) hueName = l < 0.42 ? "cobalt blue" : "sky blue";
  else if (h < 262) hueName = "indigo blue";
  else if (h < 292) hueName = l > 0.65 ? "lavender violet" : "royal violet";
  else if (h < 325) hueName = "magenta plum";
  else hueName = "rose pink";

  let tone = "";
  if (l < 0.28) tone = "deep ";
  else if (l > 0.74) tone = "pale ";
  else if (s < 0.38) tone = "muted ";
  else if (s > 0.76 && l > 0.44 && l < 0.68) tone = "vibrant ";

  if (tone && hueName.startsWith(tone.trim())) return hueName;
  return `${tone}${hueName}`.trim();
}

export function normalizePoint(pt) {
  return { x: round5(pt?.x ?? 0.5), y: round5(pt?.y ?? 0.5) };
}

/**
 * Decimate dense freehand pointer samples while preserving curves and corners.
 */
export function simplifyPoints(points, minDist = 0.008) {
  const list = Array.isArray(points) ? points.map(normalizePoint) : [];
  if (list.length <= 2) return list;
  const out = [list[0]];
  let prev = list[0];
  const minSq = minDist * minDist;
  for (let i = 1; i < list.length - 1; i += 1) {
    const p = list[i];
    const dx = p.x - prev.x;
    const dy = p.y - prev.y;
    if (dx * dx + dy * dy >= minSq) {
      out.push(p);
      prev = p;
    }
  }
  const last = list[list.length - 1];
  const dx = last.x - prev.x;
  const dy = last.y - prev.y;
  if (dx * dx + dy * dy >= minSq * 0.25 || out.length < 2) {
    out.push(last);
  }
  return out;
}

export function normalizeStroke(stroke) {
  if (!stroke || typeof stroke !== "object") return null;
  const pts = simplifyPoints(stroke.points, 0.006);
  if (!pts.length) return null;
  const rawW = Number(stroke.width);
  const width = Number(Math.max(0.012, Math.min(0.24, Number.isFinite(rawW) ? rawW : 0.048)).toFixed(4));
  return { points: pts, width };
}

export function normalizePaintedPoints(points) {
  if (!Array.isArray(points)) return [];
  return points.map(normalizePoint);
}

/**
 * Compute tight normalized `{ x, y, w, h }` bounding box for any rect, brush, lasso, or polygon region.
 */
export function computeRegionBounds(region) {
  const shape = REGION_SHAPES.includes(region?.shape) ? region.shape : "rect";
  if (shape === "brush" && Array.isArray(region?.strokes) && region.strokes.length) {
    let minX = 1;
    let minY = 1;
    let maxX = 0;
    let maxY = 0;
    let any = false;
    for (const s of region.strokes) {
      const half = Math.max(0.008, (Number(s?.width) || 0.045) * 0.5);
      for (const p of s?.points || []) {
        any = true;
        minX = Math.min(minX, clamp01(p.x - half));
        minY = Math.min(minY, clamp01(p.y - half));
        maxX = Math.max(maxX, clamp01(p.x + half));
        maxY = Math.max(maxY, clamp01(p.y + half));
      }
    }
    if (any) {
      const w = Math.max(MIN_SPAN, maxX - minX);
      const h = Math.max(MIN_SPAN, maxY - minY);
      const x = Math.min(minX, 1 - w);
      const y = Math.min(minY, 1 - h);
      return {
        x: Number(clamp01(x).toFixed(6)),
        y: Number(clamp01(y).toFixed(6)),
        w: Number(Math.min(1, w).toFixed(6)),
        h: Number(Math.min(1, h).toFixed(6)),
      };
    }
  }
  if ((shape === "lasso" || shape === "polygon") && Array.isArray(region?.points) && region.points.length >= 2) {
    let minX = 1;
    let minY = 1;
    let maxX = 0;
    let maxY = 0;
    for (const p of region.points) {
      minX = Math.min(minX, clamp01(p.x));
      minY = Math.min(minY, clamp01(p.y));
      maxX = Math.max(maxX, clamp01(p.x));
      maxY = Math.max(maxY, clamp01(p.y));
    }
    const w = Math.max(MIN_SPAN, maxX - minX);
    const h = Math.max(MIN_SPAN, maxY - minY);
    const x = Math.min(minX, 1 - w);
    const y = Math.min(minY, 1 - h);
    return {
      x: Number(clamp01(x).toFixed(6)),
      y: Number(clamp01(y).toFixed(6)),
      w: Number(Math.min(1, w).toFixed(6)),
      h: Number(Math.min(1, h).toFixed(6)),
    };
  }
  const x = clamp01(region?.x ?? 0.2);
  const y = clamp01(region?.y ?? 0.2);
  const w = Math.max(MIN_SPAN, Math.min(1 - x, Number(region?.w) || 0.3));
  const h = Math.max(MIN_SPAN, Math.min(1 - y, Number(region?.h) || 0.3));
  return {
    x: Number(x.toFixed(6)),
    y: Number(y.toFixed(6)),
    w: Number(w.toFixed(6)),
    h: Number(h.toFixed(6)),
  };
}

export function computePolygonArea(points) {
  if (!Array.isArray(points) || points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) * 0.5;
}

function distToSegmentSq(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1e-10) {
    const dx = px - ax;
    const dy = py - ay;
    return dx * dx + dy * dy;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / lenSq));
  const cx = ax + t * vx;
  const cy = ay + t * vy;
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy;
}

export function pointInPolygon(px, py, points) {
  if (!Array.isArray(points) || points.length < 3) return false;
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const xi = points[i].x;
    const yi = points[i].y;
    const xj = points[j].x;
    const yj = points[j].y;
    const intersect = (yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Compute how tightly a painted region fills its axis-aligned bounding box (0..1).
 * Low fill ratios (< 0.48) flag sweeping/diagonal/concave shapes that benefit from Split Sweeps.
 */
export function computeRegionFillRatio(region) {
  const shape = REGION_SHAPES.includes(region?.shape) ? region.shape : "rect";
  if (shape === "rect") return 1.0;
  const bounds = computeRegionBounds(region);
  const boxArea = Math.max(1e-6, bounds.w * bounds.h);

  if ((shape === "lasso" || shape === "polygon") && Array.isArray(region.points) && region.points.length >= 3) {
    return Math.max(0.05, Math.min(1, computePolygonArea(region.points) / boxArea));
  }

  if (shape === "brush" && Array.isArray(region.strokes) && region.strokes.length) {
    const N = 20;
    let covered = 0;
    for (let r = 0; r < N; r += 1) {
      const py = bounds.y + ((r + 0.5) / N) * bounds.h;
      for (let c = 0; c < N; c += 1) {
        const px = bounds.x + ((c + 0.5) / N) * bounds.w;
        if (hitTestBrushStrokes(region.strokes, px, py, 0)) covered += 1;
      }
    }
    return Math.max(0.05, Math.min(1, covered / (N * N)));
  }

  return 1.0;
}

function hitTestBrushStrokes(strokes, nx, ny, pad = 0.012) {
  for (const s of strokes || []) {
    const pts = s?.points || [];
    if (!pts.length) continue;
    const rad = Math.max(0.008, (Number(s.width) || 0.045) * 0.5) + pad;
    const radSq = rad * rad;
    if (pts.length === 1) {
      const dx = nx - pts[0].x;
      const dy = ny - pts[0].y;
      if (dx * dx + dy * dy <= radSq) return true;
      continue;
    }
    for (let i = 0; i < pts.length - 1; i += 1) {
      if (distToSegmentSq(nx, ny, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y) <= radSq) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Accurate pointer hit-test against a painted region (polygon interior or brush ribbon).
 */
export function hitTestPaintedRegion(region, nx, ny) {
  const shape = REGION_SHAPES.includes(region?.shape) ? region.shape : "rect";
  if (shape === "brush") {
    return hitTestBrushStrokes(region.strokes, nx, ny, 0.014);
  }
  if ((shape === "lasso" || shape === "polygon") && Array.isArray(region.points) && region.points.length >= 3) {
    if (pointInPolygon(nx, ny, region.points)) return true;
    // Also allow clicking near polygon edge
    const edgeSq = 0.014 * 0.014;
    for (let i = 0; i < region.points.length; i += 1) {
      const a = region.points[i];
      const b = region.points[(i + 1) % region.points.length];
      if (distToSegmentSq(nx, ny, a.x, a.y, b.x, b.y) <= edgeSq) return true;
    }
    return false;
  }
  const b = computeRegionBounds(region);
  return nx >= b.x && nx <= b.x + b.w && ny >= b.y && ny <= b.y + b.h;
}

/**
 * Quantize a region into 1 or (when `splitSweeps` is enabled on low-fill sweeps/curves) 2–4 tight
 * MOSS-compatible normalized rectangles.
 */
export function decomposeRegionToMossBoxes(region, { maxBoxes = 4, splitSweeps = false } = {}) {
  const bounds = computeRegionBounds(region);
  const fillRatio = computeRegionFillRatio(region);
  const shape = REGION_SHAPES.includes(region?.shape) ? region.shape : "rect";
  const single = [{ ...bounds, subIndex: 0, subCount: 1, fillRatio }];

  const shouldSplit = Boolean(splitSweeps || region?.splitSweeps) && shape !== "rect" && fillRatio < 0.52;
  if (!shouldSplit) return single;

  // Sample covered cells on a 24x24 grid inside bounds to decompose arbitrary brushes & concave polygons
  const G = 24;
  const cells = [];
  for (let r = 0; r < G; r += 1) {
    const py = bounds.y + ((r + 0.5) / G) * bounds.h;
    for (let c = 0; c < G; c += 1) {
      const px = bounds.x + ((c + 0.5) / G) * bounds.w;
      const hit = shape === "brush"
        ? hitTestBrushStrokes(region.strokes, px, py, 0)
        : pointInPolygon(px, py, region.points);
      if (hit) cells.push({ x: px, y: py });
    }
  }
  if (cells.length < 6) return single;

  const slices = Math.max(2, Math.min(maxBoxes, fillRatio < 0.28 ? 4 : 3));
  const splitHorizontal = bounds.w >= bounds.h;
  const cellW = bounds.w / G;
  const cellH = bounds.h / G;

  const subRects = [];
  for (let i = 0; i < slices; i += 1) {
    const lo = (splitHorizontal ? bounds.x : bounds.y) + (i / slices) * (splitHorizontal ? bounds.w : bounds.h);
    const hi = (splitHorizontal ? bounds.x : bounds.y) + ((i + 1) / slices) * (splitHorizontal ? bounds.w : bounds.h);
    const group = cells.filter((pt) => {
      const v = splitHorizontal ? pt.x : pt.y;
      return i === slices - 1 ? (v >= lo && v <= hi + 1e-6) : (v >= lo && v < hi);
    });
    if (!group.length) continue;
    let minX = 1;
    let minY = 1;
    let maxX = 0;
    let maxY = 0;
    for (const pt of group) {
      minX = Math.min(minX, clamp01(pt.x - cellW * 0.6));
      minY = Math.min(minY, clamp01(pt.y - cellH * 0.6));
      maxX = Math.max(maxX, clamp01(pt.x + cellW * 0.6));
      maxY = Math.max(maxY, clamp01(pt.y + cellH * 0.6));
    }
    const w = Math.max(MIN_SPAN, maxX - minX);
    const h = Math.max(MIN_SPAN, maxY - minY);
    subRects.push({
      x: Number(clamp01(Math.min(minX, 1 - w)).toFixed(6)),
      y: Number(clamp01(Math.min(minY, 1 - h)).toFixed(6)),
      w: Number(Math.min(1, w).toFixed(6)),
      h: Number(Math.min(1, h).toFixed(6)),
    });
  }

  if (subRects.length <= 1) return single;
  const totalSubArea = subRects.reduce((acc, r) => acc + r.w * r.h, 0);
  if (totalSubArea >= bounds.w * bounds.h * 0.84) return single;

  return subRects.map((rect, idx) => ({
    ...rect,
    subIndex: idx,
    subCount: subRects.length,
    fillRatio,
  }));
}

/**
 * Analyze geometric traits of a painted region using neutral spatial/form language only.
 * Never introduces tool names (brush, lasso, polygon) or artistic-style words (painterly, painted).
 */
export function analyzePaintedShape(region) {
  const shape = REGION_SHAPES.includes(region?.shape) ? region.shape : "rect";
  const bounds = computeRegionBounds(region);
  const fillRatio = computeRegionFillRatio(region);
  const colorPhrase = region?.includeColor === true && region?.color ? describePaintColor(region.color) : "";

  let shapeCue = "";
  if (shape === "brush" && Array.isArray(region.strokes) && region.strokes.length) {
    const firstPts = region.strokes[0].points || [];
    const start = firstPts[0];
    const end = firstPts[firstPts.length - 1];
    const aspect = bounds.w / Math.max(0.01, bounds.h);
    if (start && end && firstPts.length >= 3) {
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const isDiag = Math.abs(dx) > 0.12 && Math.abs(dy) > 0.12 && Math.abs(Math.abs(dx) - Math.abs(dy)) < Math.max(Math.abs(dx), Math.abs(dy)) * 0.65;
      if (isDiag && fillRatio < 0.55) {
        shapeCue = (dx > 0 && dy < 0) || (dx < 0 && dy > 0)
          ? "diagonal span from lower-left to upper-right"
          : "diagonal span from upper-left to lower-right";
      } else if (fillRatio < 0.45 && Math.hypot(dx, dy) < Math.max(bounds.w, bounds.h) * 0.65) {
        shapeCue = "curved arc";
      } else if (aspect > 2.2) {
        shapeCue = "wide horizontal span";
      } else if (aspect < 0.45) {
        shapeCue = "tall vertical span";
      }
    }
  } else if (shape === "polygon" && Array.isArray(region.points)) {
    const n = region.points.length;
    if (n === 3) shapeCue = "triangular form";
    else if (n === 4 && fillRatio < 0.72) shapeCue = "angled diamond form";
    else if (n <= 6) shapeCue = "angular geometric form";
    else shapeCue = "faceted geometric form";
  } else if (shape === "lasso") {
    const aspect = bounds.w / Math.max(0.01, bounds.h);
    if (fillRatio < 0.46) shapeCue = "curved crescent form";
    else if (aspect > 2.1) shapeCue = "elongated horizontal form";
    else if (aspect < 0.48) shapeCue = "tall vertical form";
  }

  const emphasis = EMPHASIS_LEVELS.includes(region?.emphasis) ? region.emphasis : "normal";
  const emphasisCue = emphasis === "focal"
    ? "prominent focal subject"
    : emphasis === "subtle"
      ? "subtle background detail"
      : "";

  return {
    shape,
    bounds,
    fillRatio,
    colorPhrase,
    shapeCue,
    emphasis,
    emphasisCue,
  };
}

/**
 * Resolve a region's MOSS description strictly from user-authored text plus only
 * explicitly opted-in color, geometric shape cue, or emphasis settings.
 * Tool type (`brush`/`lasso`/`polygon`/`rect`) never injects style or tool language.
 */
export function translateRegionToMossDescription(region, fallbackDescription = "") {
  const base = String(fallbackDescription || region?.description || "").trim();
  const shape = REGION_SHAPES.includes(region?.shape) ? region.shape : "rect";
  const traits = analyzePaintedShape(region);
  const parts = [];

  if (traits.emphasisCue && (!base || !new RegExp(traits.emphasisCue.split(" ")[0], "i").test(base))) {
    if (base) parts.push(`${traits.emphasisCue}: ${base}`);
    else parts.push(traits.emphasisCue);
  } else if (base) {
    parts.push(base);
  }

  if (traits.colorPhrase) {
    const colorWords = traits.colorPhrase.split(/\s+/);
    const primaryColorWord = colorWords[colorWords.length - 1];
    const alreadyHasColor = base && new RegExp(`\\b${primaryColorWord}\\b`, "i").test(base);
    if (!alreadyHasColor) {
      parts.push(base ? `in ${traits.colorPhrase}` : traits.colorPhrase);
    }
  }

  if (shape !== "rect" && region?.includeShapeCue === true && traits.shapeCue) {
    parts.push(`in a ${traits.shapeCue}`);
  }

  return parts.join(", ").replace(/\s+,/g, ",").trim();
}

/**
 * Proportionally transform brush strokes & polygon vertices when moving or resizing a painted region.
 */
export function transformRegionGeometry(region, fromBounds, toBounds) {
  const shape = REGION_SHAPES.includes(region?.shape) ? region.shape : "rect";
  if (shape === "rect") return { ...region, ...toBounds };

  const fw = Math.max(1e-4, fromBounds.w);
  const fh = Math.max(1e-4, fromBounds.h);
  const mapPt = (pt) => ({
    x: round5(toBounds.x + ((pt.x - fromBounds.x) / fw) * toBounds.w),
    y: round5(toBounds.y + ((pt.y - fromBounds.y) / fh) * toBounds.h),
  });

  if (shape === "brush" && Array.isArray(region.strokes)) {
    const scaleAvg = (toBounds.w / fw + toBounds.h / fh) * 0.5;
    const strokes = region.strokes.map((s) => ({
      width: Number(Math.max(0.012, Math.min(0.24, (s.width || 0.045) * scaleAvg)).toFixed(4)),
      points: (s.points || []).map(mapPt),
    }));
    return { ...region, ...toBounds, strokes };
  }

  if ((shape === "lasso" || shape === "polygon") && Array.isArray(region.points)) {
    return { ...region, ...toBounds, points: region.points.map(mapPt) };
  }

  return { ...region, ...toBounds };
}

/**
 * Convert normalized `[0, 1]` points into a smooth SVG path inside a `1000 × 1000` viewBox.
 */
export function pointsToSmoothSvgPath(points, { closed = false, sharp = false } = {}) {
  const pts = Array.isArray(points) ? points : [];
  if (!pts.length) return "";
  const sx = (p) => (clamp01(p.x) * 1000).toFixed(1);
  const sy = (p) => (clamp01(p.y) * 1000).toFixed(1);

  if (pts.length === 1) {
    const x = sx(pts[0]);
    const y = sy(pts[0]);
    return `M ${x} ${y} L ${(Number(x) + 0.5).toFixed(1)} ${y}`;
  }
  if (sharp || pts.length === 2) {
    const cmds = [`M ${sx(pts[0])} ${sy(pts[0])}`];
    for (let i = 1; i < pts.length; i += 1) {
      cmds.push(`L ${sx(pts[i])} ${sy(pts[i])}`);
    }
    if (closed) cmds.push("Z");
    return cmds.join(" ");
  }

  if (closed) {
    const firstMidX = (((pts[pts.length - 1].x + pts[0].x) * 0.5) * 1000).toFixed(1);
    const firstMidY = (((pts[pts.length - 1].y + pts[0].y) * 0.5) * 1000).toFixed(1);
    const cmds = [`M ${firstMidX} ${firstMidY}`];
    for (let i = 0; i < pts.length; i += 1) {
      const cur = pts[i];
      const next = pts[(i + 1) % pts.length];
      const mx = (((cur.x + next.x) * 0.5) * 1000).toFixed(1);
      const my = (((cur.y + next.y) * 0.5) * 1000).toFixed(1);
      cmds.push(`Q ${sx(cur)} ${sy(cur)} ${mx} ${my}`);
    }
    cmds.push("Z");
    return cmds.join(" ");
  }

  const cmds = [`M ${sx(pts[0])} ${sy(pts[0])}`];
  for (let i = 1; i < pts.length - 1; i += 1) {
    const cur = pts[i];
    const next = pts[i + 1];
    const mx = (((cur.x + next.x) * 0.5) * 1000).toFixed(1);
    const my = (((cur.y + next.y) * 0.5) * 1000).toFixed(1);
    cmds.push(`Q ${sx(cur)} ${sy(cur)} ${mx} ${my}`);
  }
  const last = pts[pts.length - 1];
  cmds.push(`L ${sx(last)} ${sy(last)}`);
  return cmds.join(" ");
}
