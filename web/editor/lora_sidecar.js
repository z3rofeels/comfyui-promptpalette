import { createLoraPicker } from "./lora_picker.js";
import { compileWorkspace } from "./recipe_workspace_model.js";
import { PresentationScope } from "./sidebar_presentation.js";
import { readEditorPreference, writeEditorPreference } from "../prompt_palette_state.js";
import { copyPromptPaletteThemeScope, installPromptPaletteKeyboardBoundary, svgIcon } from "../prompt_palette_shared.js";
import { scheduleDomWidgetRemeasure } from "../prompt_palette_compat.js";
import { observePanelAnchor } from "./performance_runtime.js";

const make = (tag, cls = "", text = "") => { const el = document.createElement(tag); el.className = cls; el.textContent = text; return el; };
let sequence = 0;

const SIDECAR_GAP = 8;
const SIDECAR_MARGIN = 8;

export function resolveLoraTarget(node, mainEditor, activeSurface = null, range = null) {
  const surface = activeSurface?.isConnected ? activeSurface : (node?._ppRecipeWorkspace?.editingSurface?.() || mainEditor);
  const editor = mainEditor?.isConnected ? mainEditor : surface;
  if (!editor?.isConnected) return null;
  let effectiveRange = range;
  let readOnly = Boolean(editor.readOnly || editor.disabled || editor.getAttribute("aria-readonly") === "true" || editor.contentEditable === "false");
  if (surface && surface !== editor && node?._ppRecipeWorkspace?.isActive?.()) {
    const fieldId = surface.closest?.("[data-field-id]")?.dataset.fieldId;
    const ws = node._ppRecipeWorkspace.snapshot?.();
    const wsField = fieldId && ws?.recipe?.fields?.find(f => f.id === fieldId);
    if (ws?.recipe && (!wsField || (wsField.channel || "positive") === "positive")) {
      const span = fieldId ? compileWorkspace(ws.recipe).spans?.[fieldId] : null;
      const localStart = range?.start ?? surface.selectionStart ?? 0;
      const localEnd = range?.end ?? surface.selectionEnd ?? localStart;
      effectiveRange = span
        ? { start: span.start + localStart, end: span.start + localEnd }
        : { start: editor.value.length, end: editor.value.length };
      if (wsField && (surface.readOnly || surface.disabled || surface.getAttribute("aria-readonly") === "true")) {
        readOnly = true;
      }
    } else {
      effectiveRange = { start: editor.value.length, end: editor.value.length };
    }
  } else if (surface) {
    readOnly = readOnly || Boolean(surface.readOnly || surface.disabled || surface.getAttribute("aria-readonly") === "true" || surface.contentEditable === "false");
  }
  const start = effectiveRange?.start ?? editor.selectionStart ?? editor.value.length;
  const end = effectiveRange?.end ?? editor.selectionEnd ?? start;
  return {
    editor,
    surface: surface || editor,
    source: editor.value,
    start,
    end,
    direction: editor.selectionDirection,
    readOnly,
  };
}

export function installLoraSidecar({ root, node = null, editor, beforeOpen = () => {}, inlineHost = null }) {
  if (root.__ppLoraSidecar) return root.__ppLoraSidecar;

  const getViewportBounds = () => {
    const vw = globalThis.innerWidth || document.documentElement?.clientWidth || 1024;
    const vh = globalThis.innerHeight || document.documentElement?.clientHeight || 768;
    return { vw, vh };
  };

  const DEFAULT_STUDIO_WIDTH = 940;
  const DEFAULT_STUDIO_HEIGHT = 680;
  const MAX_STUDIO_WIDTH = 1440;
  const MAX_STUDIO_HEIGHT = 1040;

  const savedSize = readEditorPreference("loraSidecarSizeV2", null);
  const panelSize = {
    width: Number.isFinite(savedSize?.width) ? Math.max(320, Math.min(MAX_STUDIO_WIDTH, savedSize.width)) : DEFAULT_STUDIO_WIDTH,
    height: Number.isFinite(savedSize?.height) ? Math.max(300, Math.min(MAX_STUDIO_HEIGHT, savedSize.height)) : DEFAULT_STUDIO_HEIGHT,
  };
  const persistSize = () => writeEditorPreference("loraSidecarSizeV2", { ...panelSize });

  let floatingPosition = null;
  const persistPosition = () => writeEditorPreference("loraSidecarPositionV1", floatingPosition ? { ...floatingPosition } : null);

  const isInline = !!inlineHost;
  const sidecar = make("div", isInline ? "wg-drawer left wg-library-popup pp-lora-sidecar pp-lora-inline" : "wg-root pp-lora-sidecar-window");
  sidecar.id = `pp-loras-${++sequence}`;
  sidecar.hidden = true;
  sidecar.setAttribute("role", "dialog");
  sidecar.setAttribute("aria-label", "LoraPal");
  sidecar.setAttribute("aria-modal", "false");
  const presentation = new PresentationScope(sidecar);

  if (!isInline) {
    sidecar.addEventListener("pointerdown", (e) => { node?._ppCommandTarget?.activate?.(); e.stopPropagation(); });
    sidecar.addEventListener("mousedown", (e) => e.stopPropagation());
    sidecar.addEventListener("click", (e) => e.stopPropagation());
    sidecar.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
  } else {
    sidecar.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
  }

  // Window Header
  const header = make("div", "wg-library-sidecar-head pp-lora-window-head");
  const dragHandle = make("button", "wg-library-sidecar-drag pp-lora-sidecar-drag");
  dragHandle.type = "button";
  if (!isInline) {
    dragHandle.setAttribute("data-lora-drag", "");
    dragHandle.setAttribute("aria-label", "Move LoraPal; use arrow keys. Double-click to toggle Follow Node.");
    dragHandle.title = "Drag to move · Arrow keys move · Double-click to toggle Follow Node";
  } else {
    dragHandle.setAttribute("aria-label", "LoraPal");
  }

  dragHandle.innerHTML = `<span class="pp-lora-brandmark" aria-hidden="true">${svgIcon("layers", 14)}</span><span class="pp-lora-title-wrap"><strong>LoraPal</strong></span>`;

  const ctrls = make("div", "pp-lora-window-ctrls");
  const useCursor = make("button", "wg-button pp-lora-win-btn");
  useCursor.type = "button";
  useCursor.innerHTML = `${svgIcon("select", 12)}<span>Use cursor</span>`;
  useCursor.title = "Target the editor’s current selection or cursor";

  const followBtn = make("button", "wg-button pp-lora-win-btn");
  followBtn.type = "button";
  followBtn.setAttribute("data-lora-follow", "");
  followBtn.innerHTML = `${svgIcon("pin", 12)}<span>Follow node</span>`;
  followBtn.title = "Keep sidecar beside node as canvas pans and zooms";
  followBtn.setAttribute("aria-pressed", String(!floatingPosition));

  const resetBtn = make("button", "wg-button pp-lora-win-btn");
  resetBtn.type = "button";
  resetBtn.setAttribute("data-lora-reset", "");
  resetBtn.innerHTML = `${svgIcon("undo", 12)}<span>Reset</span>`;
  resetBtn.title = "Restore default window size and dock beside node";

  const closeButton = make("button", "wg-close-btn");
  closeButton.type = "button";
  closeButton.innerHTML = svgIcon("close", 14);
  closeButton.setAttribute("aria-label", "Close LoraPal");

  if (!isInline) {
    ctrls.append(useCursor, followBtn, resetBtn);
  } else {
    ctrls.append(useCursor);
  }
  header.append(dragHandle, ctrls, closeButton);

  // Body & Footer
  const body = make("div", "pp-lora-body");
  const footer = make("div", "pp-lora-window-foot");
  const status = make("div", "pp-tool-status");
  status.setAttribute("role", "status");

  const resizeHandle = make("button", "pp-lora-sidecar-resize", "◢");
  resizeHandle.type = "button";
  resizeHandle.setAttribute("data-lora-resize", "");
  resizeHandle.setAttribute("aria-label", "Resize LoraPal; use arrow keys");
  resizeHandle.title = "Drag to resize · Arrow keys resize";

  const resizers = [];
  if (!isInline) {
    footer.append(status, resizeHandle);
    sidecar.append(header, body, footer);

    const edges = [
      { edge: "e", cls: "pp-lora-resizer-e", title: "Drag right border to resize width" },
      { edge: "w", cls: "pp-lora-resizer-w", title: "Drag left border to resize width" },
      { edge: "s", cls: "pp-lora-resizer-s", title: "Drag bottom border to resize height" },
      { edge: "sw", cls: "pp-lora-resizer-sw", title: "Drag bottom-left corner to resize" },
      { edge: "se", cls: "pp-lora-resizer-se", title: "Drag bottom-right corner to resize" },
    ];
    for (const item of edges) {
      const resizer = make("div", `pp-lora-resizer ${item.cls}`);
      resizer.setAttribute("data-lora-edge", item.edge);
      resizer.title = item.title;
      sidecar.appendChild(resizer);
      resizers.push({ el: resizer, edge: item.edge });
    }
    resizers.push({ el: resizeHandle, edge: "se" });
    document.body.appendChild(sidecar);
  } else {
    sidecar.append(header, body, status);
    inlineHost.appendChild(sidecar);
  }

  const trigger = root.querySelector('[data-act="loras"]');
  trigger?.setAttribute("aria-controls", sidecar.id);

  let picker = null, activeEditor = editor, lastEditor = editor, disposed = false;
  let activeSnapshot = null, activeContext = null, activeProjection = "", activeReadOnly = false;
  let gesture = null, stopPlacement = null, sidecarPlacement = "", themeObserver = null;

  const setStatus = (text, error = false) => {
    status.textContent = text;
    status.classList.toggle("is-error", error);
  };

  function syncTheme() {
    if (isInline || !sidecar.isConnected) return;
    const scope = root.closest?.(".wg-node, .pp-node, .ppwc-surface") || root;
    copyPromptPaletteThemeScope(scope, sidecar, presentation.declaration(sidecar));
    for (const cls of ["wg-high-contrast", "wg-reduce-motion", "wg-no-animations", "wg-disable-animations", "wg-large-text"]) {
      sidecar.classList.toggle(cls, scope.classList?.contains(cls) === true);
    }
    picker?.syncTheme?.();
  }

  function finishGesture() {
    if (!gesture) return;
    const { target, id, type } = gesture;
    gesture = null;
    if (target?.hasPointerCapture?.(id)) {
      try { target.releasePointerCapture(id); } catch {}
    }
    sidecar.classList.remove("is-manipulating");
    if (type === "resize") {
      persistSize();
      persistPosition();
    } else {
      persistPosition();
    }
  }

  function getNodeScreenBounds(node, root) {
    if (root && root.isConnected) {
      const r = root.getBoundingClientRect();
      if (r.width >= 40 && r.height >= 40 && r.bottom > 0 && r.right > 0) {
        return r;
      }
    }
    if (node && node.pos && node.size) {
      const canvas = node.graph?.canvas || globalThis.app?.canvas || globalThis.LGraphCanvas?.active_canvas;
      if (canvas?.ds) {
        const p1 = canvas.ds.toScreen(node.pos[0], node.pos[1]);
        const p2 = canvas.ds.toScreen(node.pos[0] + node.size[0], node.pos[1] + node.size[1]);
        const w = Math.abs(p2[0] - p1[0]);
        const h = Math.abs(p2[1] - p1[1]);
        if (w >= 40 && h >= 40) {
          return {
            left: Math.min(p1[0], p2[0]),
            top: Math.min(p1[1], p2[1]),
            right: Math.max(p1[0], p2[0]),
            bottom: Math.max(p1[1], p2[1]),
            width: w,
            height: h,
          };
        }
      }
    }
    const vw = globalThis.innerWidth || 1024;
    const vh = globalThis.innerHeight || 768;
    return {
      left: Math.round(vw * 0.15),
      top: Math.round(vh * 0.1),
      right: Math.round(vw * 0.55),
      bottom: Math.round(vh * 0.7),
      width: Math.round(vw * 0.4),
      height: Math.round(vh * 0.6),
    };
  }

  function placeSidecar() {
    if (isInline || sidecar.hidden) return;
    if (gesture) return;
    const { vw, vh } = getViewportBounds();
    const maxW = Math.max(200, vw - SIDECAR_MARGIN * 2);
    const maxH = Math.max(200, vh - SIDECAR_MARGIN * 2);
    const width = Math.min(Math.max(320, panelSize.width), maxW);
    const height = Math.min(Math.max(260, panelSize.height), maxH);

    let left, top;
    if (floatingPosition) {
      left = floatingPosition.left;
      top = floatingPosition.top;
    } else {
      const bounds = getNodeScreenBounds(node, root);
      // Prefer docking to the right of node
      let dockLeft = bounds.right + SIDECAR_GAP;
      // If right side doesn't fit, dock to the left of node
      if (dockLeft + width > vw - SIDECAR_MARGIN) {
        dockLeft = bounds.left - SIDECAR_GAP - width;
      }
      // If neither side fits cleanly, pick side with more screen space
      if (dockLeft < SIDECAR_MARGIN && bounds.right + SIDECAR_GAP + width > vw - SIDECAR_MARGIN) {
        const spaceLeft = Math.max(0, bounds.left - SIDECAR_MARGIN);
        const spaceRight = Math.max(0, vw - SIDECAR_MARGIN - bounds.right);
        dockLeft = spaceRight >= spaceLeft ? bounds.right + SIDECAR_GAP : bounds.left - SIDECAR_GAP - width;
      }
      left = dockLeft;
      top = bounds.top;
    }

    // Unconditional viewport clamp: 100% of the window stays visible on screen
    left = Math.max(SIDECAR_MARGIN, Math.min(left, vw - width - SIDECAR_MARGIN));
    top = Math.max(SIDECAR_MARGIN, Math.min(top, vh - height - SIDECAR_MARGIN));

    const key = [Math.round(left), Math.round(top), Math.round(width), Math.round(height), floatingPosition ? "f" : "a"].join();
    if (key === sidecarPlacement) return;
    sidecarPlacement = key;

    presentation.set(sidecar, {
      left: `${Math.round(left)}px`,
      top: `${Math.round(top)}px`,
      width: `${Math.round(width)}px`,
      height: `${Math.round(height)}px`,
    });
    followBtn.setAttribute("aria-pressed", String(!floatingPosition));
  }

  function toggleFollow() {
    finishGesture();
    if (floatingPosition) {
      floatingPosition = null;
      persistPosition();
    } else {
      const r = sidecar.getBoundingClientRect();
      floatingPosition = { left: r.left, top: r.top };
      persistPosition();
    }
    sidecarPlacement = "";
    placeSidecar();
  }

  function resetWindow() {
    finishGesture();
    const { vw, vh } = getViewportBounds();
    panelSize.width = Math.min(DEFAULT_STUDIO_WIDTH, Math.max(320, vw - SIDECAR_MARGIN * 2));
    panelSize.height = Math.min(DEFAULT_STUDIO_HEIGHT, Math.max(300, vh - SIDECAR_MARGIN * 2));
    floatingPosition = null;
    persistSize();
    persistPosition();
    sidecarPlacement = "";
    placeSidecar();
  }

  function onPointerMove(e) {
    if (!gesture || e.pointerId !== gesture.id) return;
    e.preventDefault();
    e.stopPropagation();
    const { vw, vh } = getViewportBounds();
    const maxW = Math.max(200, vw - SIDECAR_MARGIN * 2);
    const maxH = Math.max(200, vh - SIDECAR_MARGIN * 2);

    if (gesture.type === "resize") {
      const { edge, startX, startY, startLeft, startTop, startWidth, startHeight } = gesture;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;

      let newWidth = startWidth;
      let newHeight = startHeight;
      let newLeft = startLeft;
      let newTop = startTop;

      if (edge.includes("e")) {
        const rawW = startWidth + dx;
        const maxAllowedW = Math.min(MAX_STUDIO_WIDTH, maxW, vw - startLeft - SIDECAR_MARGIN);
        newWidth = Math.max(320, Math.min(maxAllowedW, rawW));
      } else if (edge.includes("w")) {
        const startRight = startLeft + startWidth;
        const rawW = startWidth - dx;
        const maxAllowedW = Math.min(MAX_STUDIO_WIDTH, maxW, startRight - SIDECAR_MARGIN);
        newWidth = Math.max(320, Math.min(maxAllowedW, rawW));
        newLeft = startRight - newWidth;
      }

      if (edge.includes("s")) {
        const rawH = startHeight + dy;
        const maxAllowedH = Math.min(MAX_STUDIO_HEIGHT, maxH, vh - startTop - SIDECAR_MARGIN);
        newHeight = Math.max(300, Math.min(maxAllowedH, rawH));
      } else if (edge.includes("n")) {
        const startBottom = startTop + startHeight;
        const rawH = startHeight - dy;
        const maxAllowedH = Math.min(MAX_STUDIO_HEIGHT, maxH, startBottom - SIDECAR_MARGIN);
        newHeight = Math.max(300, Math.min(maxAllowedH, rawH));
        newTop = startBottom - newHeight;
      }

      panelSize.width = Math.round(newWidth);
      panelSize.height = Math.round(newHeight);
      floatingPosition.left = Math.round(Math.max(SIDECAR_MARGIN, Math.min(newLeft, vw - panelSize.width - SIDECAR_MARGIN)));
      floatingPosition.top = Math.round(Math.max(SIDECAR_MARGIN, Math.min(newTop, vh - panelSize.height - SIDECAR_MARGIN)));

      presentation.set(sidecar, {
        left: `${floatingPosition.left}px`,
        top: `${floatingPosition.top}px`,
        width: `${panelSize.width}px`,
        height: `${panelSize.height}px`,
      });
    } else if (gesture.type === "move") {
      const { startX, startY, startLeft, startTop } = gesture;
      const width = Math.min(panelSize.width, maxW);
      const height = Math.min(panelSize.height, maxH);
      floatingPosition = {
        left: Math.round(Math.max(SIDECAR_MARGIN, Math.min(startLeft + (e.clientX - startX), vw - width - SIDECAR_MARGIN))),
        top: Math.round(Math.max(SIDECAR_MARGIN, Math.min(startTop + (e.clientY - startY), vh - height - SIDECAR_MARGIN))),
      };

      presentation.set(sidecar, {
        left: `${floatingPosition.left}px`,
        top: `${floatingPosition.top}px`,
      });
    }
  }

  function onKeyDown(e, isResize, edge = "se") {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key) || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    const step = e.shiftKey ? 40 : 10;
    const dx = e.key === "ArrowRight" ? step : e.key === "ArrowLeft" ? -step : 0;
    const dy = e.key === "ArrowDown" ? step : e.key === "ArrowUp" ? -step : 0;
    const { vw, vh } = getViewportBounds();
    const rect = sidecar.getBoundingClientRect();
    if (isResize) {
      if (!floatingPosition) floatingPosition = { left: rect.left, top: rect.top };
      if (edge.includes("w")) {
        const nextW = Math.max(320, Math.min(MAX_STUDIO_WIDTH, vw - SIDECAR_MARGIN * 2, panelSize.width - dx));
        floatingPosition.left = Math.max(SIDECAR_MARGIN, Math.min(floatingPosition.left + (panelSize.width - nextW), vw - nextW - SIDECAR_MARGIN));
        panelSize.width = nextW;
      } else {
        panelSize.width = Math.max(320, Math.min(MAX_STUDIO_WIDTH, vw - rect.left - SIDECAR_MARGIN, panelSize.width + dx));
      }
      if (edge.includes("n")) {
        const nextH = Math.max(300, Math.min(MAX_STUDIO_HEIGHT, vh - SIDECAR_MARGIN * 2, panelSize.height - dy));
        floatingPosition.top = Math.max(SIDECAR_MARGIN, Math.min(floatingPosition.top + (panelSize.height - nextH), vh - nextH - SIDECAR_MARGIN));
        panelSize.height = nextH;
      } else {
        panelSize.height = Math.max(300, Math.min(MAX_STUDIO_HEIGHT, vh - rect.top - SIDECAR_MARGIN, panelSize.height + dy));
      }
      persistSize();
      persistPosition();
    } else {
      if (!floatingPosition) floatingPosition = { left: rect.left, top: rect.top };
      floatingPosition.left = Math.max(SIDECAR_MARGIN, Math.min(floatingPosition.left + dx, vw - panelSize.width - SIDECAR_MARGIN));
      floatingPosition.top = Math.max(SIDECAR_MARGIN, Math.min(floatingPosition.top + dy, vh - panelSize.height - SIDECAR_MARGIN));
      persistPosition();
    }
    sidecarPlacement = "";
    placeSidecar();
  }

  const onViewportResize = () => {
    if (sidecar.hidden || isInline) return;
    sidecarPlacement = "";
    placeSidecar();
  };

  function startMove(e) {
    if (e.button !== 0 || gesture) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = sidecar.getBoundingClientRect();
    floatingPosition = { left: rect.left, top: rect.top };
    followBtn.setAttribute("aria-pressed", "false");
    gesture = {
      type: "move",
      target: e.currentTarget,
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startLeft: rect.left,
      startTop: rect.top,
    };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
    sidecar.classList.add("is-manipulating");
  }

  function startResize(e, edge) {
    if (e.button !== 0 || gesture) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = sidecar.getBoundingClientRect();
    floatingPosition = { left: rect.left, top: rect.top };
    followBtn.setAttribute("aria-pressed", "false");
    gesture = {
      type: "resize",
      edge,
      target: e.currentTarget,
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startLeft: rect.left,
      startTop: rect.top,
      startWidth: rect.width,
      startHeight: rect.height,
    };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
    sidecar.classList.add("is-manipulating");
  }

  // Setup dragging & resizing
  if (!isInline) {
    dragHandle.addEventListener("dblclick", (e) => { e.stopPropagation(); toggleFollow(); });
    header.addEventListener("dblclick", (e) => {
      if (e.target.closest("button:not(.pp-lora-sidecar-drag)")) return;
      e.stopPropagation();
      toggleFollow();
    });
    followBtn.addEventListener("click", (e) => { e.stopPropagation(); toggleFollow(); });
    resetBtn.addEventListener("click", (e) => { e.stopPropagation(); resetWindow(); });

    header.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button:not(.pp-lora-sidecar-drag), select, input, textarea, a")) return;
      startMove(e);
    });
    dragHandle.addEventListener("pointerdown", startMove);
    dragHandle.addEventListener("keydown", (e) => onKeyDown(e, false));

    for (const { el, edge } of resizers) {
      el.addEventListener("pointerdown", (e) => startResize(e, edge));
    }
    resizeHandle.addEventListener("keydown", (e) => onKeyDown(e, true, "se"));

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", finishGesture);
    window.addEventListener("pointercancel", finishGesture);
    window.addEventListener("resize", onViewportResize, { passive: true });
  }
  const releaseKeyboardBoundary = installPromptPaletteKeyboardBoundary(sidecar);

  function close({ restoreFocus = false } = {}) {
    finishGesture();
    observer.disconnect();
    stopPlacement?.(); stopPlacement = null;
    picker?.cleanup();
    picker = null;
    activeSnapshot = null;
    activeContext = null;
    activeProjection = "";
    activeReadOnly = false;
    body.replaceChildren();
    sidecar.classList.remove("open");
    sidecar.hidden = true;
    sidecar.setAttribute("inert", "");
    sidecar.setAttribute("aria-hidden", "true");
    trigger?.classList.remove("active");
    trigger?.setAttribute("aria-expanded", "false");
    themeObserver?.disconnect();
    if (restoreFocus) {
      const focusTarget = (node?._ppRecipeWorkspace?.isActive?.() && node._ppRecipeWorkspace.editingSurface?.()) || activeEditor;
      if (focusTarget?.isConnected) focusTarget.focus({ preventScroll: true });
    }
    if (node) scheduleDomWidgetRemeasure(node);
  }

  function observeDisconnectTargets() {
    observer.disconnect();
    // Watch direct child removals along root's and activeEditor's ancestor chains
    // without subtree: true so unrelated ComfyUI DOM mutations never fire here.
    const seen = new Set();
    for (let el = root?.parentElement; el; el = el.parentElement) {
      if (!seen.has(el)) {
        seen.add(el);
        observer.observe(el, { childList: true, subtree: false });
      }
    }
    if (!seen.size && document.body) {
      observer.observe(document.body, { childList: true, subtree: false });
    }
    for (let el = activeEditor?.parentElement; el && el !== root; el = el.parentElement) {
      if (!seen.has(el)) {
        seen.add(el);
        observer.observe(el, { childList: true, subtree: false });
      }
    }
    if (root && activeEditor && activeEditor !== root && !seen.has(root)) {
      observer.observe(root, { childList: true, subtree: false });
    }
  }

  function open(target = lastEditor || editor, { range = null, focus = true, variation = null } = {}) {
    if (disposed) return false;
    const resolved = resolveLoraTarget(node, editor, target, range);
    if (!resolved) return false;
    const { editor: effectiveTarget, surface, readOnly } = resolved;
    const draft = picker?.draft?.();
    beforeOpen();
    node?._ppCommandTarget?.activate?.();
    picker?.cleanup();
    body.replaceChildren();
    lastEditor = surface;
    activeEditor = effectiveTarget;
    observeDisconnectTargets();

    const context = effectiveTarget.__ppPromptTools || {};
    const snapshot = {
      source: resolved.source,
      start: resolved.start,
      end: resolved.end,
      direction: resolved.direction,
    };
    activeContext = context;
    activeSnapshot = snapshot;
    activeReadOnly = readOnly;
    activeProjection = context.project?.(snapshot.source) ?? snapshot.source;

    const guard = () => {
      if (activeReadOnly) throw new Error("This editor is read-only.");
      if (!effectiveTarget.isConnected || effectiveTarget.value !== activeSnapshot.source || (activeContext.project?.(activeSnapshot.source) ?? activeSnapshot.source) !== activeProjection) {
        const text = "Editor changed · choose Use cursor to retarget active selection.";
        setStatus(text, true);
        throw new Error(text);
      }
    };

    sidecar.hidden = false;
    sidecar.removeAttribute("inert");
    sidecar.setAttribute("aria-hidden", "false");
    sidecar.classList.add("open");
    trigger?.classList.add("active");
    trigger?.setAttribute("aria-expanded", "true");

    syncTheme();
    themeObserver?.disconnect();
    themeObserver = new MutationObserver(syncTheme);
    for (let el = root; el; el = el.parentElement) {
      themeObserver.observe(el, { attributes: true, attributeFilter: ["style", "class", "data-wg-tone", "data-wg-finish"] });
    }

    // Preserve any user-dragged floatingPosition across Use cursor (rebase) and reopens;
    // when floatingPosition is null, placeSidecar() docks beside the node.
    sidecarPlacement = "";
    placeSidecar();
    stopPlacement?.();
    stopPlacement = isInline ? null : observePanelAnchor(root, placeSidecar);

    setStatus(readOnly ? "Browse & inspect freely · choose an editable field and Use cursor to activate LoRAs." : "Click to inspect · + Add to activate · Sparkles to audition · Space to multi-select.");

    picker = createLoraPicker({
      host: body,
      editor: effectiveTarget,
      context,
      snapshot,
      guard,
      close,
      message: setStatus,
      keepOpen: true,
      variation,
      draft,
      applied(next) {
        Object.assign(snapshot, next);
        activeProjection = activeContext.project?.(snapshot.source) ?? snapshot.source;
        setStatus("Applied · keep editing, auditioning or choose Use cursor to insert elsewhere.");
      },
    });

    if (focus) picker.focus();
    if (node) scheduleDomWidgetRemeasure(node);
    return true;
  }

  const remember = event => {
    if (event.target?.__ppPromptTools && (!node || event.target.__ppPromptTools.node === node) && !event.target.readOnly && !event.target.disabled) {
      lastEditor = event.target;
    }
  };

  const closeForOtherTool = event => {
    const action = event.target.closest?.("[data-act]")?.dataset.act;
    if (sidecar.classList.contains("open") && ["picker", "edit", "settings", "stash", "recipesShortcut", "variations", "ioRailToggle", "zenToggle", "styles", "mossLayout", "importImage"].includes(action)) {
      close();
    }
  };

  const toggle = () => sidecar.classList.contains("open") ? close({ restoreFocus: true }) : open();
  const rebase = () => {
    const resolved = resolveLoraTarget(node, editor, lastEditor || activeEditor, null);
    if (picker && resolved && resolved.editor === activeEditor && resolved.editor.isConnected && activeSnapshot) {
      lastEditor = resolved.surface;
      activeReadOnly = resolved.readOnly;
      Object.assign(activeSnapshot, {
        source: resolved.source,
        start: resolved.start,
        end: resolved.end,
        direction: resolved.direction,
      });
      activeProjection = activeContext?.project?.(activeSnapshot.source) ?? activeSnapshot.source;
      picker.syncTarget({ start: resolved.start, end: resolved.end });
      setStatus(activeReadOnly
        ? "Target is read-only · choose an editable field and Use cursor."
        : "Retargeted active cursor / selection.");
      return true;
    }
    return open(lastEditor || activeEditor, { focus: false });
  };
  const escape = event => {
    if (event.key !== "Escape" || event.defaultPrevented || !sidecar.classList.contains("open")) return;
    if (picker?.closeFlyout?.({ restoreFocus: true })) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    close({ restoreFocus: true });
  };

  trigger?.addEventListener("click", toggle);
  closeButton.addEventListener("click", () => close({ restoreFocus: true }));
  useCursor.addEventListener("mousedown", event => event.preventDefault());
  useCursor.addEventListener("click", rebase);
  root.addEventListener("click", closeForOtherTool, true);
  root.addEventListener("focusin", remember);
  sidecar.addEventListener("keydown", escape);

  const manager = {
    open,
    close,
    isOpen: () => sidecar.classList.contains("open"),
    cleanup() {
      if (disposed) return;
      close();
      disposed = true;
      stopPlacement?.(); stopPlacement = null;
      observer.disconnect();
      themeObserver?.disconnect();
      if (!isInline) {
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", finishGesture);
        window.removeEventListener("pointercancel", finishGesture);
        window.removeEventListener("resize", onViewportResize);
      }
      trigger?.removeEventListener("click", toggle);
      root.removeEventListener("click", closeForOtherTool, true);
      root.removeEventListener("focusin", remember);
      releaseKeyboardBoundary();
      presentation.cleanup();
      sidecar.remove();
      if (root.__ppLoraSidecar === manager) delete root.__ppLoraSidecar;
      if (node?._ppLoraSidecar === manager) delete node._ppLoraSidecar;
    },
  };

  const observer = new MutationObserver(() => {
    if (!root.isConnected) manager.cleanup();
    else if (picker && !activeEditor.isConnected) close();
  });

  root.__ppLoraSidecar = manager;
  if (node) node._ppLoraSidecar = manager;
  return manager;
}

export function openLoraSidecar(editor, options = {}) {
  const node = editor?.__ppPromptTools?.node;
  if (node?._ppLoraSidecar) return node._ppLoraSidecar.open(editor, options);
  for (let el = editor; el; el = el.parentElement) {
    if (el.__ppLoraSidecar) return el.__ppLoraSidecar.open(editor, options);
  }
  const root = editor?.closest?.(".wg-root, .pp-node, .wg-node") || editor?.parentElement;
  if (root?.__ppLoraSidecar) return root.__ppLoraSidecar.open(editor, options);

  return installLoraSidecar({ root: root || document.body, node, editor })?.open(editor, options) || false;
}
