/**
 * Pure state normalization, named/positional restoration, and serialization
 * guard for PromptPaletteRegionalRefiner.
 *
 * ComfyUI's frontend automatically injects a companion `control_after_generate`
 * widget after `seed`. When `seed` is converted to an input socket (or when
 * loading legacy 10-element `widgets_values` arrays without the control slot),
 * ComfyUI's positional serializer/deserializer can shift every subsequent
 * widget by one slot (causing `cfg` / `feather_override` -> `NaN`, `scheduler`
 * receiving a float like `"0.6"`, and `steps` / `denoise` / `mask_padding`
 * resetting). Storing a named snapshot in `properties.regional_refiner_v1` and
 * `widgets_values_named` while aligning `widgets_values` guarantees lossless
 * round-trip persistence across Classic and Nodes 2.0.
 */

export const REFINER_NODE_TYPE = "PromptPaletteRegionalRefiner";
export const REFINER_PROPERTY_KEY = "regional_refiner_v1";

export const CONTROL_AFTER_GENERATE_OPTIONS = Object.freeze([
  "fixed",
  "increment",
  "decrement",
  "randomize",
]);

export const LORA_MODE_OPTIONS = Object.freeze(["auto", "bypass"]);

export const REFINER_WIDGET_ORDER = Object.freeze([
  "seed",
  "control_after_generate",
  "steps",
  "cfg",
  "sampler_name",
  "scheduler",
  "denoise",
  "mask_padding",
  "feather_override",
  "include_scene_context",
  "lora_mode",
]);

export const REFINER_DEFAULTS = Object.freeze({
  seed: 0,
  control_after_generate: "fixed",
  steps: 20,
  cfg: 3.0,
  sampler_name: "euler",
  scheduler: "simple",
  denoise: 0.55,
  mask_padding: 0.06,
  feather_override: 0.0,
  include_scene_context: true,
  lora_mode: "auto",
});

const CONTROL_SET = new Set(CONTROL_AFTER_GENERATE_OPTIONS);

function isFiniteNumberLike(value) {
  if (typeof value === "boolean" || value === null || value === undefined || value === "") {
    return false;
  }
  const n = Number(value);
  return Number.isFinite(n);
}

function clampInt(value, fallback, min, max) {
  if (!isFiniteNumberLike(value)) return fallback;
  const n = Math.round(Number(value));
  return Math.max(min, Math.min(max, n));
}

function clampFloat(value, fallback, min, max, decimals = 4) {
  if (!isFiniteNumberLike(value)) return fallback;
  const clamped = Math.max(min, Math.min(max, Number(value)));
  const factor = 10 ** decimals;
  return Math.round(clamped * factor) / factor;
}

function coerceBool(value, fallback) {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === 1) return true;
  if (value === "false" || value === 0) return false;
  return fallback;
}

function coerceOption(value, allowed, fallback) {
  const list = Array.isArray(allowed) && allowed.length > 0 ? allowed : null;
  if (typeof value === "string" && value.length > 0) {
    if (list) {
      if (list.includes(value)) return value;
    } else if (!isFiniteNumberLike(value)) {
      return value;
    }
  }
  if (list) {
    if (list.includes(fallback)) return fallback;
    return list[0];
  }
  return fallback;
}

export function getWidgetOptions(node) {
  const widgets = Array.isArray(node?.widgets) ? node.widgets : [];
  const optionsFor = (name) => {
    const w = widgets.find((item) => item?.name === name);
    const vals = w?.options?.values;
    return Array.isArray(vals) && vals.length > 0 ? vals : null;
  };
  return {
    samplers: optionsFor("sampler_name"),
    schedulers: optionsFor("scheduler"),
    controls: optionsFor("control_after_generate") || CONTROL_AFTER_GENERATE_OPTIONS,
    loraModes: optionsFor("lora_mode") || LORA_MODE_OPTIONS,
  };
}

export function normalizeRefinerState(raw, options = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const samplers = options.samplers || null;
  const schedulers = options.schedulers || null;
  const controls = options.controls || CONTROL_AFTER_GENERATE_OPTIONS;
  const loraModes = options.loraModes || LORA_MODE_OPTIONS;

  return {
    seed: clampInt(src.seed, REFINER_DEFAULTS.seed, 0, Number.MAX_SAFE_INTEGER),
    control_after_generate: coerceOption(
      src.control_after_generate,
      controls,
      REFINER_DEFAULTS.control_after_generate,
    ),
    steps: clampInt(src.steps, REFINER_DEFAULTS.steps, 1, 200),
    cfg: clampFloat(src.cfg, REFINER_DEFAULTS.cfg, 0.0, 30.0, 3),
    sampler_name: coerceOption(src.sampler_name, samplers, REFINER_DEFAULTS.sampler_name),
    scheduler: coerceOption(src.scheduler, schedulers, REFINER_DEFAULTS.scheduler),
    denoise: clampFloat(src.denoise, REFINER_DEFAULTS.denoise, 0.0, 1.0, 4),
    mask_padding: clampFloat(src.mask_padding, REFINER_DEFAULTS.mask_padding, 0.0, 0.35, 4),
    feather_override: clampFloat(src.feather_override, REFINER_DEFAULTS.feather_override, 0.0, 0.5, 4),
    include_scene_context: coerceBool(
      src.include_scene_context,
      REFINER_DEFAULTS.include_scene_context,
    ),
    lora_mode: coerceOption(src.lora_mode, loraModes, REFINER_DEFAULTS.lora_mode),
  };
}

/**
 * Parses positional `widgets_values` from either:
 * - canonical 11-slot layout: [seed, control_after_generate, steps, cfg, sampler, scheduler, denoise, mask_padding, feather_override, include_scene_context, lora_mode]
 * - legacy/shifted 10-slot layout (missing control_after_generate): [seed, steps, cfg, sampler, scheduler, denoise, mask_padding, feather_override, include_scene_context, lora_mode]
 */
export function parsePositionalWidgetsValues(values, options = {}) {
  if (!Array.isArray(values) || values.length === 0) {
    return normalizeRefinerState({}, options);
  }

  const slot1 = values[1];
  const slot1IsControl = typeof slot1 === "string" && CONTROL_SET.has(slot1);
  const slot3IsSamplerString =
    typeof values[3] === "string" && values[3].length > 0 && !isFiniteNumberLike(values[3]);
  const slot4IsSamplerString =
    typeof values[4] === "string" && values[4].length > 0 && !isFiniteNumberLike(values[4]);

  // Detect omitted control_after_generate slot (shifted by -1):
  // e.g. [42, 24, 3, "euler", "simple", 0.55, 0.06, 0, true, "auto"]
  const missingControlSlot =
    !slot1IsControl
    && (
      values.length === 10
      || (isFiniteNumberLike(slot1) && slot3IsSamplerString)
      || (slot3IsSamplerString && !slot4IsSamplerString)
    );

  if (missingControlSlot) {
    return normalizeRefinerState(
      {
        seed: values[0],
        control_after_generate: REFINER_DEFAULTS.control_after_generate,
        steps: values[1],
        cfg: values[2],
        sampler_name: values[3],
        scheduler: values[4],
        denoise: values[5],
        mask_padding: values[6],
        feather_override: values[7],
        include_scene_context: values[8],
        lora_mode: values[9],
      },
      options,
    );
  }

  return normalizeRefinerState(
    {
      seed: values[0],
      control_after_generate: values[1],
      steps: values[2],
      cfg: values[3],
      sampler_name: values[4],
      scheduler: values[5],
      denoise: values[6],
      mask_padding: values[7],
      feather_override: values[8],
      include_scene_context: values[9],
      lora_mode: values[10],
    },
    options,
  );
}

export function findRefinerWidget(node, name) {
  const widgets = Array.isArray(node?.widgets) ? node.widgets : [];
  if (name === "control_after_generate") {
    const seedWidget = widgets.find((w) => w?.name === "seed");
    const linked = seedWidget?.linkedWidgets?.[0];
    if (linked) return linked;
    return (
      widgets.find((w) => w?.name === "control_after_generate")
      || widgets.find((w) => w !== seedWidget && /control.*generate/i.test(w?.name || ""))
      || null
    );
  }
  return widgets.find((w) => w?.name === name) || null;
}

export function readLiveWidgetState(node) {
  const options = getWidgetOptions(node);
  const raw = {};
  for (const name of REFINER_WIDGET_ORDER) {
    const w = findRefinerWidget(node, name);
    if (w && w.value !== undefined) {
      raw[name] = w.value;
    }
  }
  return normalizeRefinerState(raw, options);
}

export function readRefinerState(node, info) {
  const options = getWidgetOptions(node);

  const propFromInfo = info?.properties?.[REFINER_PROPERTY_KEY];
  if (propFromInfo && typeof propFromInfo === "object" && !Array.isArray(propFromInfo)) {
    return normalizeRefinerState(propFromInfo, options);
  }

  const namedFromInfo = info?.widgets_values_named;
  if (namedFromInfo && typeof namedFromInfo === "object" && !Array.isArray(namedFromInfo)) {
    return normalizeRefinerState(namedFromInfo, options);
  }

  if (Array.isArray(info?.widgets_values) && info.widgets_values.length > 0) {
    return parsePositionalWidgetsValues(info.widgets_values, options);
  }

  const propFromNode = node?.properties?.[REFINER_PROPERTY_KEY];
  if (propFromNode && typeof propFromNode === "object" && !Array.isArray(propFromNode)) {
    return normalizeRefinerState(propFromNode, options);
  }

  return readLiveWidgetState(node);
}

export function writeRefinerState(node, state) {
  const options = getWidgetOptions(node);
  const clean = normalizeRefinerState(state, options);
  node.properties ||= {};
  node.properties[REFINER_PROPERTY_KEY] = { version: 1, ...clean };

  for (const name of REFINER_WIDGET_ORDER) {
    const w = findRefinerWidget(node, name);
    if (w) {
      w.value = clean[name];
    }
  }
  return clean;
}

export function serializeRefinerState(node, serialized) {
  const clean = writeRefinerState(node, readLiveWidgetState(node));
  if (!serialized || typeof serialized !== "object") {
    return clean;
  }

  serialized.properties ||= {};
  serialized.properties[REFINER_PROPERTY_KEY] = { version: 1, ...clean };
  serialized.widgets_values_named = {
    ...(serialized.widgets_values_named && typeof serialized.widgets_values_named === "object"
      ? serialized.widgets_values_named
      : {}),
    ...clean,
  };

  // Emit a clean canonical positional array aligned with `node.widgets` so
  // positional-only loaders and external parsers stay 1:1 with named state.
  const widgets = Array.isArray(node?.widgets) ? node.widgets : [];
  if (widgets.length > 0) {
    const seedWidget = widgets.find((w) => w?.name === "seed");
    const controlWidget = findRefinerWidget(node, "control_after_generate");
    const positional = [];
    for (const w of widgets) {
      if (!w) continue;
      if (w === controlWidget) {
        positional.push(clean.control_after_generate);
      } else if (Object.prototype.hasOwnProperty.call(clean, w.name)) {
        positional.push(clean[w.name]);
      } else if (w.serialize !== false) {
        positional.push(w.value);
      }
    }
    if (positional.length > 0) {
      serialized.widgets_values = positional;
    }
  } else {
    serialized.widgets_values = REFINER_WIDGET_ORDER.map((name) => clean[name]);
  }
  return clean;
}

export function attachRefinerPersistence(node) {
  if (!node || node.__ppRefinerPersistenceAttached) return;
  Object.defineProperty(node, "__ppRefinerPersistenceAttached", {
    value: true,
    configurable: true,
  });

  let restoring = false;
  let configuredOnce = false;
  let configureGen = 0;
  let editedSinceConfigure = false;
  let lastClean = null;
  const wrappedCallbacks = [];

  const syncSnapshotFromWidgets = () => {
    if (restoring || node._ppRefinerDisposed) return;
    editedSinceConfigure = true;
    lastClean = writeRefinerState(node, readLiveWidgetState(node));
  };

  const hookWidgetCallbacks = () => {
    for (const name of REFINER_WIDGET_ORDER) {
      const w = findRefinerWidget(node, name);
      if (!w || w.__ppRefinerHooked) continue;
      const origCallback = w.callback;
      const wrapped = function (...args) {
        const res = origCallback?.apply(this, args);
        syncSnapshotFromWidgets();
        return res;
      };
      w.callback = wrapped;
      Object.defineProperty(w, "__ppRefinerHooked", { value: true, configurable: true });
      wrappedCallbacks.push({ widget: w, origCallback, wrapped });
    }
  };

  // Fresh drop: ensure clean defaults (`control_after_generate = "fixed"`) and
  // guard against any uninitialized/NaN widget values.
  hookWidgetCallbacks();
  if (!node.properties?.[REFINER_PROPERTY_KEY]) {
    const controlWidget = findRefinerWidget(node, "control_after_generate");
    if (controlWidget && controlWidget.value === "randomize") {
      controlWidget.value = REFINER_DEFAULTS.control_after_generate;
    }
    lastClean = writeRefinerState(node, readLiveWidgetState(node));
  }

  const prevOnConfigure = node.onConfigure;
  const wrappedOnConfigure = function (info) {
    const res = prevOnConfigure?.apply(this, arguments);
    if (!this._ppRefinerDisposed) {
      configuredOnce = true;
      const myGen = ++configureGen;
      editedSinceConfigure = false;
      hookWidgetCallbacks();
      restoring = true;
      try {
        lastClean = writeRefinerState(this, readRefinerState(this, info));
      } finally {
        restoring = false;
      }
      const expected = { ...lastClean };
      queueMicrotask(() => {
        if (
          this._ppRefinerDisposed
          || !configuredOnce
          || editedSinceConfigure
          || myGen !== configureGen
        ) {
          return;
        }
        hookWidgetCallbacks();
        restoring = true;
        try {
          writeRefinerState(this, expected);
        } finally {
          restoring = false;
        }
        this.setDirtyCanvas?.(true, true);
      });
      this.setDirtyCanvas?.(true, true);
    }
    return res;
  };
  node.onConfigure = wrappedOnConfigure;

  const prevOnSerialize = node.onSerialize;
  const wrappedOnSerialize = function (serialized) {
    const res = prevOnSerialize?.apply(this, arguments);
    if (!this._ppRefinerDisposed) {
      hookWidgetCallbacks();
      lastClean = serializeRefinerState(this, serialized);
    }
    return res;
  };
  node.onSerialize = wrappedOnSerialize;

  const prevOnRemoved = node.onRemoved;
  const wrappedOnRemoved = function () {
    this._ppRefinerDisposed = true;
    for (const entry of wrappedCallbacks.splice(0)) {
      if (entry.widget.callback === entry.wrapped) {
        entry.widget.callback = entry.origCallback;
      }
      delete entry.widget.__ppRefinerHooked;
    }
    if (this.onConfigure === wrappedOnConfigure) {
      if (prevOnConfigure) this.onConfigure = prevOnConfigure;
      else delete this.onConfigure;
    }
    if (this.onSerialize === wrappedOnSerialize) {
      if (prevOnSerialize) this.onSerialize = prevOnSerialize;
      else delete this.onSerialize;
    }
    if (this.onRemoved === wrappedOnRemoved) {
      if (prevOnRemoved) this.onRemoved = prevOnRemoved;
      else delete this.onRemoved;
    }
    delete this.__ppRefinerPersistenceAttached;
    return prevOnRemoved?.apply(this, arguments);
  };
  node.onRemoved = wrappedOnRemoved;
}
