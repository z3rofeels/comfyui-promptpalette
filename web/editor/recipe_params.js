import { maskJsonObjects } from "../engine/json_literals.js";

export const PARAMS_PROP_KEY = "prompt_palette_params_v1";
export const MAX_RECIPE_PARAMS = 32;
export const PARAM_TYPES = ["select", "number", "toggle", "text"];

const VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function sanitizeParamName(raw) {
  let clean = String(raw ?? "")
    .trim()
    .replace(/[\s\-]+/g, "_")
    .replace(/[^A-Za-z0-9_]/g, "");
  if (!clean) return "param";
  if (!/^[A-Za-z_]/.test(clean)) clean = `p_${clean}`;
  return clean.slice(0, 48);
}

function finiteOr(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

export function normalizeRecipeParam(raw) {
  if (!raw || typeof raw !== "object") return null;
  const name = sanitizeParamName(raw.name || raw.label);
  if (!VAR_NAME_RE.test(name)) return null;
  const type = PARAM_TYPES.includes(raw.type) ? raw.type : "text";
  const label = String(raw.label ?? name).trim().slice(0, 60) || name;

  if (type === "select") {
    const rawOpts = Array.isArray(raw.options)
      ? raw.options
      : String(raw.options ?? "").split(/[\n,]+/);
    const options = [...new Set(rawOpts.map(v => String(v ?? "").trim()).filter(Boolean))].slice(0, 64);
    if (!options.length) options.push(String(raw.default ?? raw.value ?? "option").trim() || "option");
    const def = options.includes(String(raw.default ?? "")) ? String(raw.default) : options[0];
    const value = options.includes(String(raw.value ?? "")) ? String(raw.value) : def;
    return { name, label, type, options, default: def, value };
  }

  if (type === "number") {
    let min = finiteOr(raw.min, 0);
    let max = finiteOr(raw.max, 1);
    if (max <= min) max = min + 1;
    let step = Math.abs(finiteOr(raw.step, 0.05));
    if (step <= 0) step = 0.05;
    const clampNum = (v, fb) => {
      const n = finiteOr(v, fb);
      return String(Math.max(min, Math.min(max, Number(n.toFixed(6)))));
    };
    const def = clampNum(raw.default, min);
    const value = clampNum(raw.value, Number(def));
    return { name, label, type, min, max, step, default: def, value };
  }

  if (type === "toggle") {
    const asBoolStr = (v, fb = "false") => {
      if (v === true || String(v).trim().toLowerCase() === "true") return "true";
      if (v === false || String(v).trim().toLowerCase() === "false") return "false";
      return fb;
    };
    const def = asBoolStr(raw.default, "false");
    const value = asBoolStr(raw.value, def);
    return { name, label, type, default: def, value };
  }

  const def = String(raw.default ?? "").slice(0, 500);
  const value = raw.value != null ? String(raw.value).slice(0, 500) : def;
  return { name, label, type: "text", default: def, value };
}

export function normalizeRecipeParams(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (out.length >= MAX_RECIPE_PARAMS) break;
    const norm = normalizeRecipeParam(item);
    if (!norm || seen.has(norm.name)) continue;
    seen.add(norm.name);
    out.push(norm);
  }
  return out;
}

export function serializeParamValues(params) {
  const normalized = normalizeRecipeParams(params);
  const out = {};
  for (const p of normalized) {
    out[p.name] = String(p.value ?? p.default ?? "");
  }
  return out;
}

/**
 * Scan prompt source (outside JSON literals and # comments) for referenced
 * ${var} / [if var] / [switch var] identifiers not yet declared as parameters.
 */
export function extractDeclaredParams(text, existingParams = []) {
  const source = String(text ?? "");
  if (!source.trim()) return [];
  const masked = maskJsonObjects(
    source.split("\n").map(line => (/^\s*#/.test(line) ? " ".repeat(line.length) : line)).join("\n")
  );
  const existing = new Set(normalizeRecipeParams(existingParams).map(p => p.name));
  const assignedInline = new Set();
  const discovered = new Map();

  for (const m of masked.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\s*=/g)) {
    assignedInline.add(m[1]);
  }
  for (const m of masked.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::([^{}]*))?\}/g)) {
    const name = m[1];
    if (existing.has(name) || assignedInline.has(name) || discovered.has(name)) continue;
    const defVal = typeof m[2] === "string" && !/[{}]/.test(m[2]) ? m[2].trim() : "";
    discovered.set(name, { name, defaultValue: defVal });
  }
  for (const m of masked.matchAll(/\[(?:switch|if|elif)\s+([A-Za-z_][A-Za-z0-9_]*)\b/gi)) {
    const name = m[1];
    if (/^(?:not|true|false|and|or)$/i.test(name)) continue;
    if (existing.has(name) || assignedInline.has(name) || discovered.has(name)) continue;
    discovered.set(name, { name, defaultValue: "" });
  }
  return [...discovered.values()].slice(0, 16);
}

export function installRecipeParamsStrip({
  node,
  host,
  beforeEl = null,
  getSourceText = () => "",
  onChange = () => {},
  insertSyntax = null,
} = {}) {
  if (!host) {
    return {
      open() {},
      close() {},
      toggle() {},
      isOpen: () => false,
      getParams: () => [],
      setParams() {},
      refreshDetected() {},
      syncFromNode() {},
      cleanup() {},
    };
  }

  let disposed = false;
  let forceOpen = false;
  let collapsed = false;
  let editingName = null;
  let addingNew = false;

  const strip = document.createElement("section");
  strip.className = "pp-params-strip";
  strip.setAttribute("aria-label", "Recipe parameters");
  strip.hidden = true;
  if (beforeEl && beforeEl.parentElement === host) {
    beforeEl.before(strip);
  } else {
    host.prepend(strip);
  }

  const readParams = () => normalizeRecipeParams(node?.properties?.[PARAMS_PROP_KEY]);

  const writeParams = (nextList, { notify = true } = {}) => {
    const normalized = normalizeRecipeParams(nextList);
    if (node) {
      node.properties ||= {};
      node.properties[PARAMS_PROP_KEY] = normalized.length ? normalized : null;
    }
    if (notify) onChange(normalized);
    render();
    return normalized;
  };

  const makeEl = (tag, cls = "", text = "") => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text) el.textContent = text;
    return el;
  };

  function openEditorForm(targetParam = null, suggestedName = "", suggestedDefault = "") {
    addingNew = !targetParam;
    editingName = targetParam ? targetParam.name : null;
    collapsed = false;
    forceOpen = true;
    render({ formSeed: targetParam || { name: suggestedName, label: suggestedName, type: "text", default: suggestedDefault, value: suggestedDefault } });
  }

  function render({ formSeed = null } = {}) {
    if (disposed) return;
    const params = readParams();
    const detected = extractDeclaredParams(getSourceText(), params);
    const shouldShow = forceOpen || params.length > 0;
    strip.hidden = !shouldShow;
    if (!shouldShow) {
      strip.replaceChildren();
      return;
    }

    strip.replaceChildren();
    const header = makeEl("div", "pp-params-head");
    const titleWrap = makeEl("div", "pp-params-title-wrap");
    const toggleCollapse = makeEl("button", "pp-params-collapse-btn", collapsed ? `▸ Parameters (${params.length})` : `▾ Parameters (${params.length})`);
    toggleCollapse.type = "button";
    toggleCollapse.setAttribute("aria-expanded", String(!collapsed));
    toggleCollapse.addEventListener("click", () => {
      collapsed = !collapsed;
      render();
    });
    titleWrap.append(toggleCollapse);

    if (!collapsed && detected.length) {
      const detectedWrap = makeEl("div", "pp-params-detected");
      for (const item of detected.slice(0, 6)) {
        const chip = makeEl("button", "pp-param-detect-pill", `+ \${${item.name}}`);
        chip.type = "button";
        chip.title = `Promote \${${item.name}} into an interactive parameter control`;
        chip.addEventListener("click", () => openEditorForm(null, item.name, item.defaultValue));
        detectedWrap.append(chip);
      }
      titleWrap.append(detectedWrap);
    }

    const actions = makeEl("div", "pp-params-head-actions");
    const addBtn = makeEl("button", "wg-button pp-params-action-btn", "+ Param");
    addBtn.type = "button";
    addBtn.title = "Define a new interactive $param control";
    addBtn.addEventListener("click", () => openEditorForm(null));
    actions.append(addBtn);

    if (params.length) {
      const resetBtn = makeEl("button", "wg-button pp-params-action-btn", "Reset");
      resetBtn.type = "button";
      resetBtn.title = "Reset all parameter values to their defaults";
      resetBtn.addEventListener("click", () => {
        writeParams(params.map(p => ({ ...p, value: p.default })));
      });
      actions.append(resetBtn);
    }
    if (!params.length) {
      const closeBtn = makeEl("button", "pp-params-close-btn", "×");
      closeBtn.type = "button";
      closeBtn.setAttribute("aria-label", "Close parameters panel");
      closeBtn.addEventListener("click", () => {
        forceOpen = false;
        addingNew = false;
        editingName = null;
        render();
      });
      actions.append(closeBtn);
    }
    header.append(titleWrap, actions);
    strip.append(header);

    if (collapsed) return;

    if (addingNew || editingName) {
      const seed = formSeed || params.find(p => p.name === editingName) || { name: "", label: "", type: "text", default: "" };
      const form = makeEl("form", "pp-param-form");
      const nameIn = makeEl("input", "pp-param-input");
      nameIn.placeholder = "var_name";
      nameIn.value = seed.name || "";
      nameIn.setAttribute("aria-label", "Parameter variable name");

      const labelIn = makeEl("input", "pp-param-input");
      labelIn.placeholder = "Display label";
      labelIn.value = seed.label || "";
      labelIn.setAttribute("aria-label", "Parameter label");

      const typeSel = makeEl("select", "pp-param-select");
      typeSel.setAttribute("aria-label", "Parameter control type");
      for (const [k, t] of [["select", "Select"], ["number", "Number slider"], ["toggle", "Toggle"], ["text", "Text"]]) {
        const opt = makeEl("option", "", t);
        opt.value = k;
        typeSel.append(opt);
      }
      typeSel.value = PARAM_TYPES.includes(seed.type) ? seed.type : "text";

      const optsIn = makeEl("input", "pp-param-input pp-param-wide");
      optsIn.placeholder = "Comma-separated options (e.g. warm, cool, neon)";
      optsIn.value = Array.isArray(seed.options) ? seed.options.join(", ") : "";
      optsIn.setAttribute("aria-label", "Select options");

      const minIn = makeEl("input", "pp-param-num-input");
      minIn.type = "number";
      minIn.step = "any";
      minIn.value = seed.min ?? 0;
      minIn.setAttribute("aria-label", "Minimum value");

      const maxIn = makeEl("input", "pp-param-num-input");
      maxIn.type = "number";
      maxIn.step = "any";
      maxIn.value = seed.max ?? 1.5;
      maxIn.setAttribute("aria-label", "Maximum value");

      const stepIn = makeEl("input", "pp-param-num-input");
      stepIn.type = "number";
      stepIn.step = "any";
      stepIn.value = seed.step ?? 0.05;
      stepIn.setAttribute("aria-label", "Step increment");

      const defIn = makeEl("input", "pp-param-input");
      defIn.placeholder = "Default value";
      defIn.value = seed.default ?? "";
      defIn.setAttribute("aria-label", "Default value");

      const rangeRow = makeEl("div", "pp-param-form-sub");
      rangeRow.append(
        makeEl("span", "", "Min"), minIn,
        makeEl("span", "", "Max"), maxIn,
        makeEl("span", "", "Step"), stepIn,
      );

      const syncTypeFields = () => {
        const t = typeSel.value;
        optsIn.hidden = t !== "select";
        rangeRow.hidden = t !== "number";
        defIn.placeholder = t === "toggle" ? "true or false" : "Default value";
      };
      typeSel.addEventListener("change", syncTypeFields);
      syncTypeFields();

      const saveBtn = makeEl("button", "wg-button pp-tool-primary pp-params-action-btn", editingName ? "Save param" : "Add param");
      saveBtn.type = "submit";
      const cancelBtn = makeEl("button", "wg-button pp-params-action-btn", "Cancel");
      cancelBtn.type = "button";
      cancelBtn.addEventListener("click", () => {
        addingNew = false;
        editingName = null;
        render();
      });

      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const candidate = normalizeRecipeParam({
          name: nameIn.value,
          label: labelIn.value || nameIn.value,
          type: typeSel.value,
          options: optsIn.value,
          min: minIn.value,
          max: maxIn.value,
          step: stepIn.value,
          default: defIn.value,
          value: editingName && seed.name === sanitizeParamName(nameIn.value) ? seed.value : defIn.value,
        });
        if (!candidate) return;
        const filtered = params.filter(p => p.name !== editingName && p.name !== candidate.name);
        filtered.push(candidate);
        addingNew = false;
        editingName = null;
        writeParams(filtered);
        if (typeof insertSyntax === "function" && !getSourceText().includes(`\${${candidate.name}`)) {
          insertSyntax(`\${${candidate.name}}`);
        }
      });

      const topRow = makeEl("div", "pp-param-form-row");
      topRow.append(nameIn, labelIn, typeSel, defIn);
      const bottomRow = makeEl("div", "pp-param-form-row");
      bottomRow.append(optsIn, rangeRow, saveBtn, cancelBtn);
      form.append(topRow, bottomRow);
      strip.append(form);
    }

    if (params.length) {
      const grid = makeEl("div", "pp-params-grid");
      for (const param of params) {
        const card = makeEl("div", "pp-param-card");
        card.dataset.paramName = param.name;

        const labelRow = makeEl("div", "pp-param-card-head");
        const labelBtn = makeEl("button", "pp-param-name-btn", param.label);
        labelBtn.type = "button";
        labelBtn.title = `Insert \${${param.name}} at cursor`;
        labelBtn.addEventListener("click", () => {
          insertSyntax?.(`\${${param.name}}`);
        });

        const miniActions = makeEl("div", "pp-param-card-actions");
        const editBtn = makeEl("button", "pp-param-mini-btn", "✎");
        editBtn.type = "button";
        editBtn.title = `Edit ${param.name}`;
        editBtn.setAttribute("aria-label", `Edit parameter ${param.label}`);
        editBtn.addEventListener("click", () => openEditorForm(param));

        const removeBtn = makeEl("button", "pp-param-mini-btn", "×");
        removeBtn.type = "button";
        removeBtn.title = `Remove ${param.name}`;
        removeBtn.setAttribute("aria-label", `Remove parameter ${param.label}`);
        removeBtn.addEventListener("click", () => {
          writeParams(params.filter(p => p.name !== param.name));
        });
        miniActions.append(editBtn, removeBtn);
        labelRow.append(labelBtn, miniActions);
        card.append(labelRow);

        const updateValue = (nextVal) => {
          const updated = params.map(p => (p.name === param.name ? normalizeRecipeParam({ ...p, value: nextVal }) : p));
          writeParams(updated);
        };

        if (param.type === "select") {
          const sel = makeEl("select", "pp-param-control-select");
          sel.setAttribute("aria-label", param.label);
          for (const optVal of param.options) {
            const opt = makeEl("option", "", optVal);
            opt.value = optVal;
            sel.append(opt);
          }
          sel.value = param.value;
          sel.addEventListener("change", () => updateValue(sel.value));
          card.append(sel);
        } else if (param.type === "number") {
          const row = makeEl("div", "pp-param-slider-wrap");
          const range = makeEl("input", "pp-param-range");
          range.type = "range";
          range.min = String(param.min);
          range.max = String(param.max);
          range.step = String(param.step);
          range.value = String(param.value);
          range.setAttribute("aria-label", `${param.label} slider`);

          const num = makeEl("input", "pp-param-num-readout");
          num.type = "number";
          num.min = String(param.min);
          num.max = String(param.max);
          num.step = String(param.step);
          num.value = String(param.value);
          num.setAttribute("aria-label", `${param.label} numeric value`);

          range.addEventListener("input", () => {
            num.value = range.value;
          });
          range.addEventListener("change", () => updateValue(range.value));
          num.addEventListener("change", () => updateValue(num.value));
          row.append(range, num);
          card.append(row);
        } else if (param.type === "toggle") {
          const toggleLabel = makeEl("label", "pp-param-toggle-wrap");
          const check = makeEl("input");
          check.type = "checkbox";
          check.checked = param.value === "true";
          check.setAttribute("aria-label", param.label);
          const stateText = makeEl("span", "pp-param-toggle-state", check.checked ? "On" : "Off");
          check.addEventListener("change", () => updateValue(check.checked ? "true" : "false"));
          toggleLabel.append(check, stateText);
          card.append(toggleLabel);
        } else {
          const input = makeEl("input", "pp-param-control-text");
          input.type = "text";
          input.value = param.value;
          input.placeholder = param.default || param.name;
          input.setAttribute("aria-label", param.label);
          input.addEventListener("change", () => updateValue(input.value));
          card.append(input);
        }
        grid.append(card);
      }
      strip.append(grid);
    }
  }

  render();

  return {
    open() {
      forceOpen = true;
      collapsed = false;
      render();
    },
    close() {
      forceOpen = false;
      addingNew = false;
      editingName = null;
      render();
    },
    toggle() {
      if (strip.hidden) this.open();
      else if (readParams().length === 0) this.close();
      else {
        collapsed = !collapsed;
        render();
      }
    },
    isOpen: () => !strip.hidden,
    getParams: () => readParams(),
    setParams(list, { notify = true } = {}) {
      return writeParams(list, { notify });
    },
    refreshDetected() {
      if (!strip.hidden || readParams().length > 0) render();
    },
    syncFromNode() {
      render();
    },
    cleanup() {
      disposed = true;
      strip.remove();
    },
  };
}
