/**
 * ResPal (PromptPaletteResolutionSelector) — Standalone ComfyUI Utility UI.
 *
 * Provides model-aware aspect-ratio presets, orientation swap, predictable
 * dimension snapping, live aspect preview, and bidirectional sync with the
 * node's backing ComfyUI widgets (Classic LiteGraph & Nodes 2.0).
 */
import { app } from "../../scripts/app.js";

const CSS_HREF = new URL("./css/resolution_pal.css", import.meta.url).href;
const PROPERTY_KEY = "resolution_pal_v1";
const WIDGET_NAMES = ["model_profile", "width", "height", "batch_size", "snap_to_multiple"];

const MP_TIERS = Object.freeze([0.25, 0.5, 1, 1.5, 2, 3, 4]);

const PROFILES = Object.freeze([
  {
    name: "SDXL / Pony / Illustrious",
    badge: "4ch · ÷64",
    channels: 4,
    downscale: 8,
    step: 64,
    min: 512,
    max: 4096,
    defaultW: 1024,
    defaultH: 1024,
    defaultMp: 1,
    sweetMp: [1, 1.5],
    maxSafeMp: 2.2,
    presets: [
      { ratio: "1:1", rw: 1, rh: 1, w: 1024, h: 1024 },
      { ratio: "4:5", rw: 4, rh: 5, w: 896, h: 1152 },
      { ratio: "2:3", rw: 2, rh: 3, w: 832, h: 1216 },
      { ratio: "9:16", rw: 9, rh: 16, w: 768, h: 1344 },
      { ratio: "4:3", rw: 4, rh: 3, w: 1152, h: 896 },
      { ratio: "3:2", rw: 3, rh: 2, w: 1216, h: 832 },
      { ratio: "16:9", rw: 16, rh: 9, w: 1344, h: 768 },
      { ratio: "21:9", rw: 21, rh: 9, w: 1536, h: 640 },
    ],
  },
  {
    name: "Flux.1 / SD3 / Z-Image / Anima / Krea 2",
    badge: "16ch · ÷16",
    channels: 16,
    downscale: 8,
    step: 16,
    min: 256,
    max: 4096,
    defaultW: 1024,
    defaultH: 1024,
    defaultMp: 1,
    sweetMp: [1, 1.5, 2],
    maxSafeMp: 4,
    presets: [
      { ratio: "1:1", rw: 1, rh: 1, w: 1024, h: 1024 },
      { ratio: "4:5", rw: 4, rh: 5, w: 896, h: 1120 },
      { ratio: "3:4", rw: 3, rh: 4, w: 864, h: 1152 },
      { ratio: "2:3", rw: 2, rh: 3, w: 832, h: 1248 },
      { ratio: "9:16", rw: 9, rh: 16, w: 768, h: 1360 },
      { ratio: "4:3", rw: 4, rh: 3, w: 1152, h: 864 },
      { ratio: "3:2", rw: 3, rh: 2, w: 1248, h: 832 },
      { ratio: "16:9", rw: 16, rh: 9, w: 1360, h: 768 },
    ],
  },
  {
    name: "Qwen-Image",
    badge: "16ch · ÷16",
    channels: 16,
    downscale: 8,
    step: 16,
    min: 256,
    max: 4096,
    defaultW: 1328,
    defaultH: 1328,
    defaultMp: 1.5,
    sweetMp: [1.5, 2],
    maxSafeMp: 4,
    presets: [
      { ratio: "1:1", rw: 1, rh: 1, w: 1328, h: 1328 },
      { ratio: "4:5", rw: 4, rh: 5, w: 1152, h: 1440 },
      { ratio: "3:4", rw: 3, rh: 4, w: 1104, h: 1472 },
      { ratio: "2:3", rw: 2, rh: 3, w: 1056, h: 1584 },
      { ratio: "9:16", rw: 9, rh: 16, w: 928, h: 1664 },
      { ratio: "4:3", rw: 4, rh: 3, w: 1472, h: 1104 },
      { ratio: "3:2", rw: 3, rh: 2, w: 1584, h: 1056 },
      { ratio: "16:9", rw: 16, rh: 9, w: 1664, h: 928 },
    ],
  },
  {
    name: "MOSS-Image / Flux.2",
    badge: "128ch · ÷16",
    channels: 128,
    downscale: 16,
    step: 16,
    min: 256,
    max: 4096,
    defaultW: 1024,
    defaultH: 1024,
    defaultMp: 1,
    sweetMp: [1, 1.5, 2],
    maxSafeMp: 4,
    presets: [
      { ratio: "1:1", rw: 1, rh: 1, w: 1024, h: 1024 },
      { ratio: "4:5", rw: 4, rh: 5, w: 896, h: 1120 },
      { ratio: "3:4", rw: 3, rh: 4, w: 864, h: 1152 },
      { ratio: "2:3", rw: 2, rh: 3, w: 832, h: 1248 },
      { ratio: "9:16", rw: 9, rh: 16, w: 768, h: 1360 },
      { ratio: "4:3", rw: 4, rh: 3, w: 1152, h: 864 },
      { ratio: "3:2", rw: 3, rh: 2, w: 1248, h: 832 },
      { ratio: "16:9", rw: 16, rh: 9, w: 1344, h: 768 },
    ],
  },
  {
    name: "SD 1.5",
    badge: "4ch · ÷64",
    channels: 4,
    downscale: 8,
    step: 64,
    min: 256,
    max: 2048,
    defaultW: 512,
    defaultH: 512,
    defaultMp: 0.25,
    sweetMp: [0.25, 0.5],
    maxSafeMp: 1,
    presets: [
      { ratio: "1:1", rw: 1, rh: 1, w: 512, h: 512 },
      { ratio: "4:5", rw: 4, rh: 5, w: 512, h: 640 },
      { ratio: "2:3", rw: 2, rh: 3, w: 512, h: 768 },
      { ratio: "9:16", rw: 9, rh: 16, w: 448, h: 768 },
      { ratio: "4:3", rw: 4, rh: 3, w: 640, h: 512 },
      { ratio: "3:2", rw: 3, rh: 2, w: 768, h: 512 },
      { ratio: "16:9", rw: 16, rh: 9, w: 768, h: 448 },
      { ratio: "1:1 HD", rw: 1, rh: 1, w: 768, h: 768 },
    ],
  },
]);

const PROFILE_MAP = new Map(PROFILES.map((p) => [p.name, p]));
const DEFAULT_PROFILE = PROFILES[0];

let stylesheetPromise = null;

function ensureStylesheet() {
  if (stylesheetPromise) return stylesheetPromise;
  if (typeof document === "undefined") return Promise.resolve(null);
  const existing = document.querySelector('link[data-resolution-pal-style="resolution-pal"]');
  if (existing) {
    stylesheetPromise = Promise.resolve(existing);
    return stylesheetPromise;
  }
  stylesheetPromise = new Promise((resolve, reject) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = CSS_HREF;
    link.dataset.resolutionPalStyle = "resolution-pal";
    link.addEventListener("load", () => resolve(link), { once: true });
    link.addEventListener("error", () => {
      link.remove();
      stylesheetPromise = null;
      reject(new Error(`ResPal failed to load stylesheet: ${CSS_HREF}`));
    }, { once: true });
    document.head.appendChild(link);
  });
  return stylesheetPromise;
}

function isComfyQueueShortcut(event) {
  return !event.isComposing && event.keyCode !== 229 && !event.altKey
    && (event.ctrlKey || event.metaKey) && event.key === "Enter";
}

function installKeyboardBoundary(target) {
  if (!target?.addEventListener) return () => {};
  const stop = (event) => {
    if (!isComfyQueueShortcut(event)) event.stopPropagation();
  };
  const events = ["keydown", "keyup", "keypress", "copy", "cut", "paste"];
  for (const type of events) target.addEventListener(type, stop);
  return () => {
    for (const type of events) target.removeEventListener(type, stop);
  };
}

function getProfile(name) {
  return PROFILE_MAP.get(name) || DEFAULT_PROFILE;
}

function snapDimension(value, multiple, minDim, maxDim) {
  const num = Number(value);
  const safe = Number.isFinite(num) ? num : minDim;
  const step = Math.max(1, Math.round(multiple));
  const clamped = Math.max(minDim, Math.min(maxDim, safe));
  let snapped = Math.round(clamped / step) * step;
  if (snapped < minDim) snapped = Math.ceil(minDim / step) * step;
  if (snapped > maxDim) snapped = Math.floor(maxDim / step) * step;
  return Math.max(step, snapped);
}

function dimensionsForAspectAndMp(profile, rw, rh, mp, snapToMultiple) {
  const safeRw = Math.max(0.01, Number(rw) || 1);
  const safeRh = Math.max(0.01, Number(rh) || 1);
  const safeMp = Math.max(0.1, Number(mp) || 1);
  // Diffusion models use 1024x1024 = 1,048,576 px as 1 MP (so 4 MP = 2048x2048).
  const targetPixels = safeMp * 1_048_576;
  const ratio = safeRw / safeRh;
  const multiple = Math.max(profile.downscale, snapToMultiple ? profile.step : profile.downscale);
  return {
    w: snapDimension(Math.sqrt(targetPixels * ratio), multiple, profile.min, profile.max),
    h: snapDimension(Math.sqrt(targetPixels / ratio), multiple, profile.min, profile.max),
  };
}

function inferClosestMp(w, h) {
  const actualMp = (w * h) / 1_048_576;
  let best = MP_TIERS[0];
  let bestDiff = Infinity;
  for (const tier of MP_TIERS) {
    const diff = Math.abs(actualMp - tier);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = tier;
    }
  }
  return best;
}

function normalizeState(raw) {
  const profile = getProfile(raw?.model_profile);
  const snap = raw?.snap_to_multiple !== false;
  const multiple = Math.max(profile.downscale, snap ? profile.step : profile.downscale);
  const width = snapDimension(raw?.width ?? profile.defaultW, multiple, profile.min, profile.max);
  const height = snapDimension(raw?.height ?? profile.defaultH, multiple, profile.min, profile.max);
  const batchRaw = Number(raw?.batch_size);
  const batch_size = Number.isFinite(batchRaw) ? Math.max(1, Math.min(4096, Math.round(batchRaw))) : 1;
  const mpRaw = Number(raw?.target_mp);
  const target_mp = Number.isFinite(mpRaw) && mpRaw > 0 ? mpRaw : inferClosestMp(width, height);
  return {
    model_profile: profile.name,
    width,
    height,
    batch_size,
    snap_to_multiple: snap,
    target_mp,
  };
}

function gcd(a, b) {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

function formatAspect(w, h) {
  const d = gcd(w, h);
  const rw = Math.round(w / d);
  const rh = Math.round(h / d);
  if (rw <= 25 && rh <= 25) return `${rw}:${rh}`;
  const decimal = (w / Math.max(1, h)).toFixed(2);
  return `${decimal}:1`;
}

function findVueNodeElement(node) {
  if (typeof document === "undefined" || node?.id == null) return null;
  try {
    const escaped = String(node.id).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return document.querySelector(`.lg-node[data-node-id="${escaped}"]`);
  } catch {
    return null;
  }
}

function nodeUsesVueDom(node) {
  return Boolean(findVueNodeElement(node));
}

function hideBackingWidget(node, widget) {
  if (!widget) return;
  widget.options ||= {};
  widget.hidden = true;
  widget.options.hidden = true;
  widget.options.canvasOnly = true;
  if (!nodeUsesVueDom(node)) {
    if (!widget._rpClassicHiddenState) {
      widget._rpClassicHiddenState = {
        type: widget.type,
        draw: widget.draw,
        computeSize: widget.computeSize,
      };
    }
    widget.type = "hidden";
    widget.draw = () => {};
    widget.computeSize = () => [0, -4];
  } else if (widget._rpClassicHiddenState) {
    widget.type = widget._rpClassicHiddenState.type;
    widget.draw = widget._rpClassicHiddenState.draw;
    widget.computeSize = widget._rpClassicHiddenState.computeSize;
  }
  if (widget.element) {
    widget.element.hidden = true;
    widget.element.classList?.add("rp-hidden-native-widget");
    widget.element.setAttribute?.("aria-hidden", "true");
  }
}

function hideAllBackingWidgets(node) {
  for (const name of WIDGET_NAMES) {
    const w = node.widgets?.find((item) => item?.name === name);
    if (w) hideBackingWidget(node, w);
  }
}

function installResponsiveWidgetWidth(node, domWidget) {
  if (!domWidget || domWidget._rpWidthGuard) return () => {};
  const original = Object.getOwnPropertyDescriptor(domWidget, "width");
  if (original && original.configurable === false) return () => {};
  let vueWidth = original?.value ?? domWidget.width;
  Object.defineProperty(domWidget, "width", {
    configurable: true,
    enumerable: original?.enumerable ?? true,
    get() {
      if (!nodeUsesVueDom(node)) return undefined;
      if (original?.get) {
        try { return original.get.call(this); } catch { return vueWidth; }
      }
      return vueWidth;
    },
    set(value) {
      if (!nodeUsesVueDom(node)) return;
      if (original?.set) {
        try { original.set.call(this, value); return; } catch {}
      }
      vueWidth = value;
    },
  });
  Object.defineProperty(domWidget, "_rpWidthGuard", { value: true, configurable: true });
  return () => {
    try {
      delete domWidget._rpWidthGuard;
      if (original) Object.defineProperty(domWidget, "width", original);
      else delete domWidget.width;
    } catch {}
  };
}

function getAvailableDomHeight(node, domWidget) {
  const bodyHeight = Number(node?.size?.[1]) || 0;
  const widgetY = Number.isFinite(domWidget?.y)
    ? Number(domWidget.y)
    : (Number(node?.widgets_start_y) || 0);
  return Math.max(0, bodyHeight - widgetY);
}

function applyNodeChrome(node) {
  if (!node) return;
  const graph = node.graph;
  const updates = [
    ["color", "#1d1a16"],
    ["bgcolor", "#171513"],
    ["boxcolor", "#2d2721"],
  ];
  for (const [property, newValue] of updates) {
    const oldValue = node[property];
    if (oldValue === newValue) continue;
    node[property] = newValue;
    if ((property === "color" || property === "bgcolor") && typeof graph?.trigger === "function") {
      try {
        graph.trigger("node:property:changed", {
          nodeId: node.id,
          property,
          oldValue,
          newValue,
        });
      } catch {}
    }
  }
}

function readNodeState(node, info) {
  const named = info?.widgets_values_named || node?.widgets_values_named;
  if (named && typeof named === "object" && !Array.isArray(named)) {
    return normalizeState(named);
  }
  const prop = info?.properties?.[PROPERTY_KEY] || node?.properties?.[PROPERTY_KEY];
  if (prop && typeof prop === "object") {
    return normalizeState(prop);
  }
  const values = Array.isArray(info?.widgets_values) ? info.widgets_values : null;
  if (values && values.length >= 4) {
    return normalizeState({
      model_profile: values[0],
      width: values[1],
      height: values[2],
      batch_size: values[3],
      snap_to_multiple: values[4] ?? true,
    });
  }
  const fromWidgets = {};
  for (const name of WIDGET_NAMES) {
    const w = node.widgets?.find((item) => item?.name === name);
    if (w && w.value !== undefined) fromWidgets[name] = w.value;
  }
  return normalizeState(fromWidgets);
}

function writeNodeState(node, state) {
  const clean = normalizeState(state);
  node.properties ||= {};
  node.properties[PROPERTY_KEY] = { ...clean };
  for (const name of WIDGET_NAMES) {
    const w = node.widgets?.find((item) => item?.name === name);
    if (w) w.value = clean[name];
  }
  return clean;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const MIN_NODE_WIDTH = 300;
const DEFAULT_NODE_SIZE = Object.freeze([340, 480]);
const HERO_MIN_HEIGHT = 112;
const ORIENT_LABEL = Object.freeze({ portrait: "Portrait", square: "Square", landscape: "Landscape" });
const ORIENT_SHAPE = Object.freeze({ portrait: [2, 3], square: [1, 1], landscape: [3, 2] });
const NAV_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]);

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  setAttrs(el, attrs);
  return el;
}

function setAttrs(el, attrs) {
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function orientationOf(w, h) {
  const ratio = w / Math.max(1, h);
  if (Math.abs(ratio - 1) < 0.015) return "square";
  return ratio > 1 ? "landscape" : "portrait";
}

/** Rectangle attributes for a w:h shape centered inside a `box` square, longest side = `max`. */
function shapeRectAttrs(w, h, box, max) {
  const ratio = Math.max(0.05, w / Math.max(1, h));
  const rw = ratio >= 1 ? max : max * ratio;
  const rh = ratio >= 1 ? max / ratio : max;
  return {
    x: round2((box - rw) / 2),
    y: round2((box - rh) / 2),
    width: round2(rw),
    height: round2(rh),
  };
}

function shapeIcon(className, w, h, box, max, rx) {
  const svg = svgEl("svg", { class: className, viewBox: `0 0 ${box} ${box}`, "aria-hidden": "true", focusable: "false" });
  const rect = svgEl("rect", { ...shapeRectAttrs(w, h, box, max), rx });
  svg.appendChild(rect);
  return { svg, rect };
}

function swapIconMarkup() {
  return '<svg class="rp-swap-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M7 4v13"/><path d="m3.5 13.5 3.5 3.5 3.5-3.5"/><path d="M17 20V7"/><path d="m20.5 10.5-3.5-3.5-3.5 3.5"/></svg>';
}

/** Arrow / Home / End focus movement between buttons in a row or wrapping grid. */
function installArrowNavigation(container, selector) {
  const onKeyDown = (event) => {
    if (!NAV_KEYS.has(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
    const items = Array.from(container.querySelectorAll(selector)).filter((item) => !item.disabled);
    const index = items.indexOf(event.target);
    if (index < 0 || !items.length) return;
    const firstTop = items[0].offsetTop;
    let columns = items.findIndex((item) => item.offsetTop !== firstTop);
    if (columns <= 0) columns = items.length;
    let next = index;
    if (event.key === "ArrowLeft") next = Math.max(0, index - 1);
    else if (event.key === "ArrowRight") next = Math.min(items.length - 1, index + 1);
    else if (event.key === "ArrowUp") next = index - columns >= 0 ? index - columns : index;
    else if (event.key === "ArrowDown") next = index + columns < items.length ? index + columns : index;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    event.preventDefault();
    items[next]?.focus();
  };
  container.addEventListener("keydown", onKeyDown);
  return () => container.removeEventListener("keydown", onKeyDown);
}

function presetDims(profile, preset, state) {
  const useNativeDefault = Math.abs(state.target_mp - profile.defaultMp) < 0.05;
  return useNativeDefault
    ? { w: preset.w, h: preset.h }
    : dimensionsForAspectAndMp(profile, preset.rw, preset.rh, state.target_mp, state.snap_to_multiple);
}

function sortedPresets(profile) {
  return profile.presets
    .map((preset, index) => ({ preset, index }))
    .sort((a, b) => (a.preset.rw / a.preset.rh) - (b.preset.rw / b.preset.rh) || a.index - b.index)
    .map((item) => item.preset);
}

function buildSurface(node) {
  const surface = el("div", "rp-surface");
  const removeBoundary = installKeyboardBoundary(surface);
  const cleanups = [removeBoundary];

  /* ── Header: model profile + latent spec ───────────────────────────── */
  const header = el("div", "rp-header");
  const profileSelect = el("select", "rp-profile-select");
  profileSelect.title = "Model profile (latent format & snapping)";
  profileSelect.setAttribute("aria-label", "Model profile");
  for (const p of PROFILES) {
    const opt = document.createElement("option");
    opt.value = p.name;
    opt.textContent = p.name;
    profileSelect.appendChild(opt);
  }
  const specPill = el("span", "rp-spec-pill");
  header.append(profileSelect, specPill);

  /* ── Hero: live canvas preview + readout + orientation ─────────────── */
  const hero = el("div", "rp-hero");
  const stage = el("div", "rp-stage");
  const heroSvg = svgEl("svg", {
    class: "rp-hero-svg",
    viewBox: "-3 -3 106 106",
    preserveAspectRatio: "xMidYMid meet",
    "aria-hidden": "true",
    focusable: "false",
  });
  const heroSky = svgEl("rect", { class: "rp-hero-sky", x: 0, y: 0, width: 100, height: 100, rx: 2 });
  const heroThirds = svgEl("path", { class: "rp-hero-thirds", "vector-effect": "non-scaling-stroke" });
  const heroSun = svgEl("circle", { class: "rp-hero-sun", cx: 66, cy: 33, r: 8 });
  const heroHillBack = svgEl("path", { class: "rp-hero-hill-back" });
  const heroHillFront = svgEl("path", { class: "rp-hero-hill-front" });
  const heroBust = svgEl("path", { class: "rp-hero-bust" });
  const heroFrame = svgEl("rect", {
    class: "rp-hero-frame", x: 0, y: 0, width: 100, height: 100, rx: 2, "vector-effect": "non-scaling-stroke",
  });
  heroSvg.append(heroSky, heroThirds, heroSun, heroHillBack, heroHillFront, heroBust, heroFrame);
  const stageBadge = el("span", "rp-stage-badge");
  stage.append(heroSvg, stageBadge);

  const meta = el("div", "rp-meta");
  const dimsRow = el("div", "rp-dims");
  const dimW = el("span", "rp-dims-num");
  const dimX = el("span", "rp-dims-x", "×");
  const dimH = el("span", "rp-dims-num");
  dimsRow.append(dimW, dimX, dimH);

  const chips = el("div", "rp-chips");
  const ratioChip = el("span", "rp-chip rp-chip-ratio");
  const mpChip = el("span", "rp-chip rp-chip-mp");
  chips.append(ratioChip, mpChip);
  const latentLine = el("div", "rp-latent");

  const orientRow = el("div", "rp-orient-row");
  const orientSeg = el("div", "rp-orient-seg");
  orientSeg.setAttribute("role", "group");
  orientSeg.setAttribute("aria-label", "Orientation");
  const orientButtons = {};
  for (const key of ["portrait", "square", "landscape"]) {
    const btn = el("button", "rp-orient-btn");
    btn.type = "button";
    btn.dataset.orient = key;
    btn.title = `${ORIENT_LABEL[key]} orientation`;
    btn.setAttribute("aria-label", `${ORIENT_LABEL[key]} orientation`);
    const [sw, sh] = ORIENT_SHAPE[key];
    btn.appendChild(shapeIcon("rp-orient-icon", sw, sh, 20, 15, 1.6).svg);
    btn.addEventListener("click", () => setOrientation(key));
    orientSeg.appendChild(btn);
    orientButtons[key] = btn;
  }
  cleanups.push(installArrowNavigation(orientSeg, ".rp-orient-btn"));

  const swapBtn = el("button", "rp-swap-btn");
  swapBtn.type = "button";
  swapBtn.title = "Swap width and height (flip portrait ⇄ landscape)";
  swapBtn.setAttribute("aria-label", "Swap width and height");
  swapBtn.innerHTML = swapIconMarkup();
  orientRow.append(orientSeg, swapBtn);

  meta.append(dimsRow, chips, latentLine, orientRow);
  hero.append(stage, meta);

  /* ── Aspect tiles ──────────────────────────────────────────────────── */
  const aspectSection = el("div", "rp-section rp-aspect-section");
  const aspectHead = el("div", "rp-section-head");
  const aspectTitle = el("span", "rp-eyebrow", "Aspect");
  const legend = el("span", "rp-legend");
  legend.setAttribute("aria-hidden", "true");
  const legendTall = el("span", "rp-legend-item");
  legendTall.dataset.orient = "portrait";
  legendTall.append(shapeIcon("rp-legend-icon", 2, 3, 14, 11, 1.2).svg, el("span", "", "Tall"));
  const legendLine = el("span", "rp-legend-line");
  const legendWide = el("span", "rp-legend-item");
  legendWide.dataset.orient = "landscape";
  legendWide.append(el("span", "", "Wide"), shapeIcon("rp-legend-icon", 3, 2, 14, 11, 1.2).svg);
  legend.append(legendTall, legendLine, legendWide);
  aspectHead.append(aspectTitle, legend);
  const tilesGrid = el("div", "rp-tiles");
  tilesGrid.setAttribute("role", "group");
  tilesGrid.setAttribute("aria-label", "Aspect ratio presets");
  cleanups.push(installArrowNavigation(tilesGrid, ".rp-tile"));
  aspectSection.append(aspectHead, tilesGrid);

  /* ── Megapixel ladder ──────────────────────────────────────────────── */
  const mpRow = el("div", "rp-mp-row");
  const mpLabel = el("span", "rp-eyebrow rp-mp-label", "Size");
  mpLabel.title = "Target megapixels (1 MP = 1024×1024)";
  const mpPills = el("div", "rp-mp-pills");
  mpPills.setAttribute("role", "group");
  mpPills.setAttribute("aria-label", "Target megapixels");
  const mpButtons = MP_TIERS.map((tier, index) => {
    const btn = el("button", "rp-mp-btn");
    btn.type = "button";
    btn.dataset.tier = String(index);
    btn.append(el("span", "rp-mp-text", String(tier)), el("span", "rp-mp-bar"));
    btn.addEventListener("click", () => {
      const profile = getProfile(state.model_profile);
      const { w, h } = dimensionsForAspectAndMp(profile, state.width, state.height, tier, state.snap_to_multiple);
      apply({ target_mp: tier, width: w, height: h });
    });
    mpPills.appendChild(btn);
    return { tier, btn };
  });
  cleanups.push(installArrowNavigation(mpPills, ".rp-mp-btn"));
  mpRow.append(mpLabel, mpPills);

  /* ── Custom dimensions ─────────────────────────────────────────────── */
  const controlsRow = el("div", "rp-controls-row");
  const makeNumberField = (labelText, ariaLabel, title) => {
    const wrap = el("label", "rp-field");
    wrap.title = title;
    const lbl = el("span", "rp-field-label", labelText);
    lbl.setAttribute("aria-hidden", "true");
    const input = el("input", "rp-num-input");
    input.type = "number";
    input.setAttribute("aria-label", ariaLabel);
    wrap.append(lbl, input);
    return { wrap, input };
  };
  const widthField = makeNumberField("W", "Width in pixels", "Custom width in pixels");
  const heightField = makeNumberField("H", "Height in pixels", "Custom height in pixels");
  const batchField = makeNumberField("×", "Batch size", "Latent batch size");
  batchField.wrap.classList.add("rp-field-batch");
  batchField.input.min = "1";
  batchField.input.max = "4096";
  batchField.input.step = "1";

  const snapBtn = el("button", "rp-snap-btn");
  snapBtn.type = "button";
  controlsRow.append(widthField.wrap, heightField.wrap, batchField.wrap, snapBtn);

  const warningPill = el("div", "rp-warning-pill");
  warningPill.setAttribute("role", "status");
  warningPill.hidden = true;

  surface.append(header, hero, aspectSection, mpRow, controlsRow, warningPill);

  let state = writeNodeState(node, readNodeState(node));
  let tiles = [];
  let tilesProfile = null;
  let lastDimsKey = "";
  let popFlip = false;
  let swapFlip = false;

  const buildTiles = (profile) => {
    const hadFocus = tilesGrid.contains(document.activeElement);
    tiles = sortedPresets(profile).map((preset) => {
      const btn = el("button", "rp-tile");
      btn.type = "button";
      const iconWrap = el("span", "rp-tile-icon");
      const { svg, rect } = shapeIcon("rp-tile-svg", preset.rw, preset.rh, 40, 32, 2.5);
      iconWrap.appendChild(svg);
      const ratioEl = el("span", "rp-tile-ratio", preset.ratio);
      const pxEl = el("span", "rp-tile-px");
      const check = el("span", "rp-tile-check", "✓");
      check.setAttribute("aria-hidden", "true");
      btn.append(check, iconWrap, ratioEl, pxEl);
      const tile = { preset, btn, rect, pxEl, dims: { w: preset.w, h: preset.h } };
      btn.addEventListener("click", () => apply({ width: tile.dims.w, height: tile.dims.h }));
      return tile;
    });
    tilesGrid.replaceChildren(...tiles.map((tile) => tile.btn));
    tilesProfile = profile.name;
    if (hadFocus) tiles[0]?.btn.focus();
  };

  const renderHero = (w, h, orient) => {
    const vw = w >= h ? 100 : (100 * w) / h;
    const vh = h >= w ? 100 : (100 * h) / w;
    const s = Math.min(vw, vh);
    const pad = 3;
    heroSvg.setAttribute("viewBox", `${-pad} ${-pad} ${round2(vw + pad * 2)} ${round2(vh + pad * 2)}`);
    for (const rect of [heroSky, heroFrame]) setAttrs(rect, { width: round2(vw), height: round2(vh) });
    heroThirds.setAttribute(
      "d",
      `M${round2(vw / 3)} 0V${round2(vh)}M${round2((2 * vw) / 3)} 0V${round2(vh)}`
        + `M0 ${round2(vh / 3)}H${round2(vw)}M0 ${round2((2 * vh) / 3)}H${round2(vw)}`,
    );
    const sunX = orient === "portrait" ? vw * 0.74 : (2 * vw) / 3;
    const sunY = orient === "portrait" ? vh * 0.2 : vh / 3;
    setAttrs(heroSun, { cx: round2(sunX), cy: round2(sunY), r: round2(s * (orient === "landscape" ? 0.1 : 0.08)) });
    heroHillBack.setAttribute(
      "d",
      `M0 ${round2(vh * 0.74)}Q${round2(vw * 0.3)} ${round2(vh * 0.6)} ${round2(vw * 0.58)} ${round2(vh * 0.72)}`
        + `T${round2(vw)} ${round2(vh * 0.67)}V${round2(vh)}H0Z`,
    );
    heroHillFront.setAttribute(
      "d",
      `M0 ${round2(vh * 0.87)}Q${round2(vw * 0.42)} ${round2(vh * 0.77)} ${round2(vw)} ${round2(vh * 0.89)}V${round2(vh)}H0Z`,
    );
    if (orient === "landscape") {
      heroBust.classList.add("is-hidden");
    } else {
      heroBust.classList.remove("is-hidden");
      const cx = orient === "portrait" ? vw / 2 : vw * 0.38;
      const r = s * (orient === "portrait" ? 0.15 : 0.12);
      const headY = vh - s * (orient === "portrait" ? 0.6 : 0.46);
      const shoulderY = headY + r * 1.45;
      const x1 = cx - s * (orient === "portrait" ? 0.34 : 0.26);
      const x2 = cx + s * (orient === "portrait" ? 0.34 : 0.26);
      heroBust.setAttribute(
        "d",
        `M${round2(cx - r)} ${round2(headY)}a${round2(r)} ${round2(r)} 0 1 0 ${round2(r * 2)} 0a${round2(r)} ${round2(r)} 0 1 0 ${round2(-r * 2)} 0Z`
          + `M${round2(x1)} ${round2(vh)}V${round2(vh - s * 0.06)}Q${round2(x1)} ${round2(shoulderY)} ${round2(cx)} ${round2(shoulderY)}`
          + `Q${round2(x2)} ${round2(shoulderY)} ${round2(x2)} ${round2(vh - s * 0.06)}V${round2(vh)}Z`,
      );
    }
  };

  const render = () => {
    const profile = getProfile(state.model_profile);
    if (tilesProfile !== profile.name) buildTiles(profile);

    profileSelect.value = profile.name;
    specPill.textContent = profile.badge;
    specPill.title = `${profile.channels}-channel latent · ${profile.downscale}× downscale · snaps to multiples of ${profile.step}`;

    const stepValue = String(state.snap_to_multiple ? profile.step : profile.downscale);
    for (const field of [widthField, heightField]) {
      field.input.min = String(profile.min);
      field.input.max = String(profile.max);
      field.input.step = stepValue;
    }
    widthField.input.value = String(state.width);
    heightField.input.value = String(state.height);
    batchField.input.value = String(state.batch_size);

    snapBtn.classList.toggle("is-on", state.snap_to_multiple);
    snapBtn.setAttribute("aria-pressed", String(state.snap_to_multiple));
    snapBtn.textContent = state.snap_to_multiple ? `Snap ÷${profile.step}` : `Free ÷${profile.downscale}`;
    snapBtn.title = state.snap_to_multiple
      ? `Rounding to multiples of ${profile.step} (recommended). Click to allow any multiple of ${profile.downscale}.`
      : `Rounding to the minimum multiple of ${profile.downscale}. Click to snap to ${profile.step}.`;

    const { width: w, height: h } = state;
    const orient = orientationOf(w, h);
    const actualMp = (w * h) / 1_048_576;

    // Aspect tiles: true-to-shape glyphs, orientation tint, explicit pressed state.
    let activePreset = null;
    for (const tile of tiles) {
      tile.dims = presetDims(profile, tile.preset, state);
      const { w: tw, h: th } = tile.dims;
      const tileOrient = orientationOf(tw, th);
      setAttrs(tile.rect, shapeRectAttrs(tw, th, 40, 32));
      tile.pxEl.textContent = `${tw}×${th}`;
      tile.btn.dataset.orient = tileOrient;
      const active = tw === w && th === h;
      if (active && !activePreset) activePreset = tile.preset;
      tile.btn.classList.toggle("is-active", active);
      tile.btn.setAttribute("aria-pressed", String(active));
      const label = `${tile.preset.ratio} ${ORIENT_LABEL[tileOrient]} — ${tw} × ${th}`;
      tile.btn.title = label;
      tile.btn.setAttribute("aria-label", label);
    }

    // Hero readout.
    hero.dataset.orient = orient;
    surface.dataset.orient = orient;
    dimW.textContent = String(w);
    dimH.textContent = String(h);
    ratioChip.textContent = activePreset ? activePreset.ratio : formatAspect(w, h);
    ratioChip.title = activePreset ? `Preset ${activePreset.ratio}` : "Custom aspect ratio";
    mpChip.textContent = `${actualMp.toFixed(2)} MP`;
    stageBadge.textContent = ORIENT_LABEL[orient];
    latentLine.textContent = `Latent ${Math.round(w / profile.downscale)}×${Math.round(h / profile.downscale)} · ${profile.channels}ch`;
    latentLine.title = `Latent tensor: ${profile.channels} channels at 1/${profile.downscale} scale`;
    for (const [key, btn] of Object.entries(orientButtons)) {
      const active = key === orient;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    }

    const dimsKey = `${w}x${h}`;
    if (dimsKey !== lastDimsKey) {
      renderHero(w, h, orient);
      if (lastDimsKey) {
        popFlip = !popFlip;
        heroSvg.classList.toggle("rp-pop-a", popFlip);
        heroSvg.classList.toggle("rp-pop-b", !popFlip);
      }
      lastDimsKey = dimsKey;
    }

    // Megapixel ladder.
    for (const { tier, btn } of mpButtons) {
      const sweet = Boolean(profile.sweetMp?.includes(tier));
      const over = tier > profile.maxSafeMp;
      const active = Math.abs(state.target_mp - tier) < 0.05;
      btn.classList.toggle("is-active", active);
      btn.classList.toggle("is-sweet", sweet);
      btn.classList.toggle("is-over-ceiling", over);
      btn.setAttribute("aria-pressed", String(active));
      const note = sweet
        ? ` — recommended sweet spot for ${profile.name}`
        : over ? ` — above ${profile.maxSafeMp} MP recommended ceiling` : "";
      btn.title = `${tier} MP${note}`;
      btn.setAttribute("aria-label", `${tier} megapixels${note}`);
    }

    if (actualMp > profile.maxSafeMp + 0.08) {
      warningPill.hidden = false;
      warningPill.textContent = `⚠ Above ${profile.maxSafeMp} MP recommended ceiling for ${profile.name}`;
    } else {
      warningPill.hidden = true;
    }
  };

  /* ── Size management: grow the node when content needs room ───────── */
  let fitFrame = 0;
  let minContentHeight = 0;
  let minNodeHeight = 0;
  const raf = globalThis.requestAnimationFrame || ((cb) => setTimeout(cb, 16));
  const caf = globalThis.cancelAnimationFrame || clearTimeout;

  const fit = () => {
    fitFrame = 0;
    if (node._rpDisposed || !surface.isConnected || node.flags?.collapsed) return;
    const clientHeight = surface.clientHeight;
    if (!clientHeight) return;
    const heroMin = Math.max(HERO_MIN_HEIGHT, meta.offsetHeight + 12);
    const required = Math.ceil(surface.scrollHeight - Math.max(0, hero.offsetHeight - heroMin));
    minContentHeight = required;
    const nodeHeight = Number(node.size?.[1]) || 0;
    if (nodeHeight > 0) minNodeHeight = Math.ceil(nodeHeight - clientHeight + required);
    if (required > clientHeight + 1 && nodeHeight > 0 && !findVueNodeElement(node)) {
      const width = Math.max(MIN_NODE_WIDTH, Number(node.size?.[0]) || DEFAULT_NODE_SIZE[0]);
      if (typeof node.setSize === "function") node.setSize([width, minNodeHeight]);
      else node.size = [width, minNodeHeight];
      node.setDirtyCanvas?.(true, true);
    }
  };
  const scheduleFit = () => {
    if (!fitFrame) fitFrame = raf(fit);
  };
  let resizeObserver = null;
  if (typeof ResizeObserver === "function") {
    resizeObserver = new ResizeObserver(scheduleFit);
    resizeObserver.observe(surface);
    resizeObserver.observe(tilesGrid);
  }
  cleanups.push(() => {
    resizeObserver?.disconnect();
    if (fitFrame) caf(fitFrame);
    fitFrame = 0;
  });

  const apply = (patch) => {
    const prevWarning = warningPill.hidden;
    state = writeNodeState(node, { ...state, ...patch });
    render();
    if (prevWarning !== warningPill.hidden) scheduleFit();
    node.setDirtyCanvas?.(true, true);
  };

  function setOrientation(target) {
    const profile = getProfile(state.model_profile);
    const current = orientationOf(state.width, state.height);
    if (current === target) return;
    if (target === "square") {
      const preset = profile.presets.find((p) => p.rw === p.rh);
      const dims = preset
        ? presetDims(profile, preset, state)
        : dimensionsForAspectAndMp(profile, 1, 1, state.target_mp, state.snap_to_multiple);
      apply({ width: dims.w, height: dims.h });
      return;
    }
    if (current === "square") {
      const [rw, rh] = ORIENT_SHAPE[target];
      const preset = profile.presets.find((p) => p.rw === rw && p.rh === rh);
      const dims = preset
        ? presetDims(profile, preset, state)
        : dimensionsForAspectAndMp(profile, rw, rh, state.target_mp, state.snap_to_multiple);
      apply({ width: dims.w, height: dims.h });
      return;
    }
    apply({ width: state.height, height: state.width });
  }

  profileSelect.addEventListener("change", () => {
    const nextProfile = getProfile(profileSelect.value);
    const prevProfile = getProfile(state.model_profile);
    const wasDefault = state.width === prevProfile.defaultW && state.height === prevProfile.defaultH;
    apply({
      model_profile: nextProfile.name,
      target_mp: wasDefault ? nextProfile.defaultMp : state.target_mp,
      width: wasDefault ? nextProfile.defaultW : state.width,
      height: wasDefault ? nextProfile.defaultH : state.height,
    });
  });

  swapBtn.addEventListener("click", () => {
    swapFlip = !swapFlip;
    swapBtn.classList.toggle("is-flipped", swapFlip);
    apply({ width: state.height, height: state.width });
  });

  snapBtn.addEventListener("click", () => {
    apply({ snap_to_multiple: !state.snap_to_multiple });
  });

  widthField.input.addEventListener("change", () => {
    apply({ width: widthField.input.value });
  });
  heightField.input.addEventListener("change", () => {
    apply({ height: heightField.input.value });
  });
  batchField.input.addEventListener("change", () => {
    apply({ batch_size: batchField.input.value });
  });

  render();

  return {
    surface,
    getState: () => state,
    minContentHeight: () => minContentHeight,
    minNodeHeight: () => minNodeHeight,
    scheduleFit,
    syncFromConfigure: (info) => {
      state = writeNodeState(node, readNodeState(node, info));
      render();
      scheduleFit();
    },
    syncForSerialize: (serialized) => {
      const clean = writeNodeState(node, state);
      if (serialized && typeof serialized === "object") {
        serialized.properties ||= {};
        serialized.properties[PROPERTY_KEY] = { ...clean };
        serialized.widgets_values_named = { ...clean };
      }
    },
    cleanup: () => {
      for (const fn of cleanups.splice(0)) {
        try { fn(); } catch {}
      }
    },
  };
}

app.registerExtension({
  name: "z3rofeels.PromptPaletteResolutionSelector",

  async nodeCreated(node) {
    if (
      node.comfyClass !== "PromptPaletteResolutionSelector"
      && node.type !== "PromptPaletteResolutionSelector"
    ) {
      return;
    }
    if (node.__rpInitialized || node.__rpInitializing) return;
    Object.defineProperty(node, "__rpInitializing", { value: true, configurable: true });

    node.resizable = true;
    if (
      !Array.isArray(node.size)
      || node.size[0] < MIN_NODE_WIDTH
      || node.size[1] < DEFAULT_NODE_SIZE[1] - 120
    ) {
      const next = [Math.max(DEFAULT_NODE_SIZE[0], Number(node.size?.[0]) || 0), DEFAULT_NODE_SIZE[1]];
      if (typeof node.setSize === "function") node.setSize(next);
      else node.size = next;
    }

    hideAllBackingWidgets(node);
    applyNodeChrome(node);
    let ui = null;
    let cleanupWidthGuard = null;

    try {
      await ensureStylesheet();
      if (node._rpDisposed) return;

      hideAllBackingWidgets(node);
      applyNodeChrome(node);
      ui = buildSurface(node);

      let domWidget = null;
      domWidget = node.addDOMWidget("resolution_pal_surface", "div", ui.surface, {
        getValue: () => `${ui.getState().width}x${ui.getState().height}`,
        setValue: () => {},
        serialize: false,
        hideOnZoom: false,
        getMinHeight: () => 0,
        getMaxHeight: () => getAvailableDomHeight(node, domWidget),
        getHeight: () => getAvailableDomHeight(node, domWidget),
        afterResize: () => {
          ui.scheduleFit();
          node.setDirtyCanvas?.(true, true);
        },
      });

      cleanupWidthGuard = installResponsiveWidgetWidth(node, domWidget);

      const prevComputeSize = node.computeSize;
      node.computeSize = function () {
        return [MIN_NODE_WIDTH, ui.minNodeHeight() || DEFAULT_NODE_SIZE[1] - 40];
      };

      const prevOnConfigure = node.onConfigure;
      node.onConfigure = function (info) {
        const res = prevOnConfigure?.apply(this, arguments);
        if (!this._rpDisposed) {
          hideAllBackingWidgets(this);
          applyNodeChrome(this);
          ui.syncFromConfigure(info);
        }
        return res;
      };

      const prevOnSerialize = node.onSerialize;
      node.onSerialize = function (serialized) {
        const res = prevOnSerialize?.apply(this, arguments);
        ui.syncForSerialize(serialized);
        return res;
      };

      const prevOnRemoved = node.onRemoved;
      node.onRemoved = function () {
        this._rpDisposed = true;
        cleanupWidthGuard?.();
        ui?.cleanup();
        if (prevComputeSize) this.computeSize = prevComputeSize;
        if (prevOnConfigure) this.onConfigure = prevOnConfigure;
        if (prevOnSerialize) this.onSerialize = prevOnSerialize;
        if (prevOnRemoved) this.onRemoved = prevOnRemoved;
        return prevOnRemoved?.apply(this, arguments);
      };

      ui.scheduleFit();
      Object.defineProperty(node, "__rpInitialized", { value: true, configurable: true });
    } catch (error) {
      cleanupWidthGuard?.();
      ui?.cleanup();
      console.error("ResPal initialization failed:", error);
    } finally {
      delete node.__rpInitializing;
    }
  },

  loadedGraphNode(node) {
    if (
      node.comfyClass !== "PromptPaletteResolutionSelector"
      && node.type !== "PromptPaletteResolutionSelector"
    ) {
      return;
    }
    hideAllBackingWidgets(node);
    applyNodeChrome(node);
  },
});
