import { libraryDisplayMarkup, libraryFilterBarMarkup, libraryScrollbarMarkup } from "./library_display.js";
import { libraryEditShell } from "./library_edit_shell.js";
import { svgIcon } from "../prompt_palette_shared.js";
import { statusBarMarkup, statusBarSettingsMarkup } from "./status_bar.js";
import { toolbarDesignerMarkup } from "./toolbar.js";
import { promptSlotsMarkup } from "./prompt_slots.js";
import { editorFindReplaceMarkup } from "./editor_find_replace.js";
import { smartPasteMarkup } from "./smart_paste.js";
import { emptyQuickStartMarkup } from "./command_palette.js";
import { fieldEditorSettingsMarkup } from "./field_editor_preferences.js";

export function createEditorShell() {
  const root = document.createElement("div");
  root.className = "wg-node wg-root";
  root.innerHTML = `
    <div class="wg-toolbar" data-el="toolbar">
      <div class="wg-toolbar-group left" data-el="toolbarMajor" aria-label="Prompt tools">
        <button class="wg-icon-btn" data-act="picker" data-el="btnGallery" title="Prompt Library — Starter Packs and My Library" aria-label="Open Prompt Library" aria-expanded="false">${svgIcon("gallery")}</button>
        <button type="button" class="wg-icon-btn" data-act="loras" data-el="btnLoras" title="LoraPal · browse local LoRAs beside the editor" aria-label="Open LoraPal" aria-expanded="false">${svgIcon("layers")}</button>
        <button type="button" class="wg-icon-btn" data-act="generations" data-el="btnGenerations" title="Recent Generations — open or close the Recent Generations side panel" aria-label="Toggle Recent Generations side panel" aria-pressed="false">${svgIcon("history")}</button>
        <button type="button" class="wg-icon-btn" data-act="styles" data-el="btnStyles" title="Style Studio · curated Krea 2 &amp; MOSS styles, cameras, angles &amp; poses" aria-label="Open Style Studio" aria-expanded="false" hidden>${svgIcon("palette")}</button>
        <button type="button" class="wg-icon-btn" data-act="mossLayout" data-el="btnMossLayout" title="MOSS Spatial Layout Studio · visual bounding-box canvas (abs_centralized yxyx)" aria-label="Open MOSS Spatial Layout Studio" aria-expanded="false" hidden>${svgIcon("grid")}</button>
        <button class="wg-icon-btn" data-act="edit" data-el="btnEdit" title="Create or edit a My Library entry" aria-label="Create or edit My Library entry">${svgIcon("edit")}</button>
        <button type="button" class="wg-icon-btn" data-act="importImage" data-el="btnImportImage" title="Import authored or resolved prompts from a generated image" aria-label="Import prompt from image" aria-expanded="false">${svgIcon("upload")}</button>
        <button class="wg-icon-btn" data-act="recipesShortcut" data-el="btnRecipes" title="Open recipes in My Library" aria-label="Open recipes">${svgIcon("recipe")}</button>
        <button class="wg-icon-btn" data-act="stash" data-el="btnStash" title="Prompt Stash — save and restore drafts" aria-label="Open Prompt Stash" aria-expanded="false">${svgIcon("stash")}</button>
        ${promptSlotsMarkup()}
      </div>
      <div class="wg-toolbar-center">
        <button class="wg-pill wg-pill-resolve" data-act="resolve" data-el="btnResolve" title="Preview the wildcard-resolved result" aria-label="Preview resolved prompt" aria-pressed="false">${svgIcon("bolt")}<span class="wg-toolbar-label">Preview result</span></button>
        <button class="wg-pill wg-power-pill" data-act="variations" data-el="btnVariations" title="Variation Lab — preview choices, compare versions and apply a result" aria-label="Open Variation Lab" hidden>${svgIcon("branch")}<span class="wg-toolbar-label">Variation Lab</span></button>
        <button type="button" class="wg-pill" data-act="refine" data-el="btnRefine" title="Refine the active draft, then Commit or Cancel" aria-label="Refine active draft">${svgIcon("edit")}<span class="wg-toolbar-label">Refine</span></button>
        <button type="button" class="wg-icon-btn" data-act="positiveAntonyms" data-el="btnPositiveAntonyms" title="Positive Antonyms · generated positive output only" aria-label="Toggle Positive Antonyms for this node" aria-pressed="false" hidden>${svgIcon("doctor")}</button>
      </div>
      <div class="wg-toolbar-group right" aria-label="Prompt Palette utilities">
        <button class="wg-icon-btn" data-act="refresh" data-el="btnRefresh" title="Rescan My Library files" aria-label="Rescan My Library">${svgIcon("refresh")}</button>
        <button class="wg-icon-btn" data-act="undo" data-el="btnUndo" title="Undo prompt edit (Ctrl+Z)" aria-label="Undo prompt edit">${svgIcon("undo")}</button>
        <button class="wg-icon-btn" data-act="redo" data-el="btnRedo" title="Redo prompt edit (Ctrl+Shift+Z)" aria-label="Redo prompt edit">${svgIcon("redo")}</button>
        <button class="wg-icon-btn" data-act="copy" data-el="btnCopy" title="Copy current prompt" aria-label="Copy prompt">${svgIcon("copy")}</button>
        <button class="wg-icon-btn" data-act="clear" data-el="btnClear" title="Clear prompt after confirmation" aria-label="Clear prompt">${svgIcon("trash")}</button>
        <button type="button" class="wg-icon-btn wg-io-toggle-btn" data-act="ioRailToggle" data-el="btnIoRail" aria-expanded="false" title="Open Ports manager" aria-label="Open Ports manager">${svgIcon("io", 13)}<span data-io-count></span></button>
        <button class="wg-icon-btn" data-el="dayNightBtn" data-act="dayNightToggle" title="Switch day/night theme" aria-label="Switch day or night theme">${svgIcon("moon")}</button>
        <button class="wg-icon-btn" data-el="zenBtn" data-act="zenToggle" title="Toggle Zen mode" aria-label="Toggle Zen mode">${svgIcon("zen")}</button>
        <button type="button" class="wg-pill wg-seed-toolbar-btn" data-act="seedPanel" data-el="btnSeedPanel" title="Seed — value, run behavior, Seed Lab &amp; Wheel of Fortune (Shift+Click: Wheel)" aria-label="Open seed controls" aria-haspopup="dialog" aria-expanded="false" hidden>${svgIcon("wheel")}<span class="wg-toolbar-label wg-seed-toolbar-label"><span class="wg-seed-toolbar-value" data-el="seedToolbarValue">0</span><small class="wg-seed-toolbar-mode" data-el="seedToolbarMode"></small></span></button>
        <button class="wg-icon-btn wg-settings-anchor" data-el="settingsBtn" data-act="settings" title="Prompt Palette settings" aria-label="Open Prompt Palette settings" aria-expanded="false">${svgIcon("settings")}</button>
      </div>
    </div>
      <!-- Seed panel: opened from the toolbar Seed module and portaled beside it, so it never
           takes a row of node height. Existing data-el/data-act bindings are unchanged. -->
      <div class="wg-seed-controls wg-seed-panel" data-el="seedbar" role="dialog" aria-label="Seed and generation controls" hidden inert>
        <div class="wg-seed-panel-row">
          <div class="wg-seed-stepper-group" title="Seed controls — roll, nudge or enter seed">
            <button type="button" class="wg-icon-btn wg-seed-spin-btn" data-act="seedRandomizeNow" title="Spin / Roll a new random seed (Shift+Click: Wheel of Fortune)" aria-label="Randomize seed">${svgIcon("dice", 13)}</button>
            <button type="button" class="wg-seed-step-btn" data-act="seedDecrement" title="Decrement seed by 1 (Shift+Click: -10)" aria-label="Decrement seed">${svgIcon("minus", 11)}</button>
            <input type="number" class="wg-seed-input" data-el="seedInput" min="0" step="1" title="Prompt seed — click to type, roll or step" aria-label="Prompt seed">
            <button type="button" class="wg-seed-step-btn" data-act="seedIncrement" title="Increment seed by 1 (Shift+Click: +10)" aria-label="Increment seed">${svgIcon("plus", 11)}</button>
          </div>
          <button type="button" class="wg-icon-btn wg-seed-action-btn" data-act="seedCopy" title="Copy seed to clipboard" aria-label="Copy seed">${svgIcon("copy", 12)}</button>
        </div>

        <div class="wg-seed-panel-row wg-seed-panel-selects">
          <label class="wg-seed-panel-field"><span>After run</span><select class="wg-seed-mode" data-el="seedModeSelect" title="What happens to the seed after each run"></select></label>
          <label class="wg-seed-panel-field"><span>Lines</span><select class="wg-seed-mode" data-el="processingModeSelect" title="How multi-line prompts are resolved">
            <option value="entire text as one">Entire text as one</option>
            <option value="line by line">Line by line</option>
          </select></label>
        </div>

        <div class="wg-seed-panel-row">
          <button type="button" class="wg-seed-fortune-chip" data-el="seedFortuneBadge" title="Seed Fortune &amp; Meaning — click to open Seed Lab &amp; Wheel of Fortune" aria-label="Seed Fortune">
            <span class="wg-seed-fortune-spark">${svgIcon("sparkles", 11)}</span>
            <span class="wg-seed-fortune-name" data-el="seedFortuneName">Serendipity</span>
            <span class="wg-seed-fortune-rating" data-el="seedFortuneRating">98%</span>
          </button>
          <div class="wg-seed-actions-group">
            <button type="button" class="wg-icon-btn wg-seed-action-btn wg-seed-wheel-btn" data-act="seedOpenWheel" title="Open Wheel of Fortune Seed Hunt" aria-label="Wheel of Fortune">${svgIcon("wheel", 13)}</button>
            <button type="button" class="wg-icon-btn wg-seed-action-btn" data-act="seedMenuToggle" data-el="seedMenuBtn" title="Seed Lab, history, and presets" aria-label="Seed options">${svgIcon("dots", 13)}</button>
          </div>
        </div>

        <div class="wg-seed-hub-popover" data-el="seedHubPopover" role="dialog" aria-label="Seed Lab and Wheel of Fortune" hidden inert>
          <div class="wg-seed-hub-head">
            <div class="wg-seed-hub-title">
              ${svgIcon("sparkles", 13)}
              <span>Seed Lab</span>
            </div>
            <div class="wg-seed-hub-actions">
              <button type="button" class="wg-close-btn" data-act="closeSeedHub" title="Close">${svgIcon("close", 12)}</button>
            </div>
          </div>
          <div class="wg-seed-hub-body" data-el="seedHubBody"></div>
        </div>
      </div>
    <div class="wg-main">
      <div class="wg-drawer left wg-library-popup" data-drawer="picker" role="region" aria-label="My Library" aria-hidden="true" hidden inert>
        <div class="wg-drawer-resize-handle wg-library-resize-handle" data-el="libraryResizeHandle" role="separator" aria-orientation="vertical" aria-label="Resize Prompt Library" tabindex="0" title="Drag to resize Prompt Library · Double-click to reset"></div>
        <div class="wg-library-head">
          <div class="wg-library-tabs" role="tablist" aria-label="Library sections">
            <button type="button" class="active" data-library-tab="starter" role="tab" aria-selected="true">Starter Packs</button>
            <button type="button" data-library-tab="personal" role="tab" aria-selected="false">My Library</button>
          </div>
          <div class="wg-search wg-library-head-search" data-library-personal hidden><input type="search" placeholder="Search prompts…" data-el="search" aria-label="Search My Library"></div>
          <small data-el="librarySubtitle" hidden></small>
          <div class="wg-library-head-tools">
              <button data-library-personal hidden class="wg-icon-btn" data-act="recipeSelect" data-el="recipeSelectToggle" title="Select entries to combine into a Palette Recipe" aria-label="Select entries for a Palette Recipe">${svgIcon("palette")}</button>
              <button data-library-personal hidden class="wg-icon-btn" data-act="pickerViewToggle" data-el="pickerViewToggle" title="Toggle card or list view" aria-label="Toggle My Library view">${svgIcon("grid")}</button>

            <button type="button" class="wg-icon-btn wg-library-customize-btn" data-library-customize-toggle aria-expanded="false" aria-label="Library display and organization settings" title="Library settings — thumbnail size, aspect ratio, sections &amp; sorting">${svgIcon("settings", 13)}</button>
            <button class="wg-icon-btn wg-library-manager-btn" data-act="libraryManager" data-el="libraryManagerBtn" title="Library Manager" aria-label="Open Library Manager" hidden>${svgIcon("settings", 13)}</button>
            <button class="wg-close-btn" data-act="closePickerDrawer" title="Close Library" aria-label="Close Library">${svgIcon("close", 14)}</button>
          </div>
        </div>
        ${libraryDisplayMarkup()}
        <section class="wg-library-panel wg-starter-panel active" data-library-panel="starter" role="tabpanel">
          <div class="wg-starter-controls">
            <label class="wg-starter-model-select-wrap"><span>Pack</span><select data-el="starterModelSelect" aria-label="Starter Pack collection"></select></label>
            <div class="wg-search wg-starter-search"><input type="search" placeholder="Search this pack…" data-el="starterSearch" aria-label="Search selected Starter Pack collection"></div>
          </div>
          <div class="wg-starter-model-summary" data-el="starterModelSummary"></div>
          <div class="wg-starter-results-row">
            <div class="wg-starter-filters" role="group" aria-label="Starter Pack filter">
              <button type="button" class="active" data-starter-filter="all" aria-pressed="true">All</button>
              <button type="button" data-starter-filter="favorites" aria-pressed="false">★ Favorites</button>
              <button type="button" data-starter-filter="recent" aria-pressed="false">↺ Recent</button>
            </div>
            <div class="wg-starter-results-head"><span data-el="starterCount"></span><span class="wg-starter-status" data-el="starterStatus" role="status"></span></div>
          </div>
          <div class="wg-starter-tree" data-el="starterTree" aria-label="Starter Pack categories"></div>
          ${libraryScrollbarMarkup("starter")}
        </section>
        <section class="wg-library-panel wg-personal-panel" data-library-panel="personal" role="tabpanel" hidden>
          ${libraryFilterBarMarkup()}
          <div class="wg-recipe-bar" data-el="recipeBar">
            <span data-el="recipeBarCount">0 selected</span>
            <div class="wg-recipe-bar-btns">
              <button type="button" class="wg-pill" data-act="recipeSave">Add to RECIPES</button>
              <button type="button" class="wg-pill" data-act="recipeCancel">Clear</button>
            </div>
          </div>
          <div class="wg-list" data-el="pickerList"></div>
          ${libraryScrollbarMarkup("personal")}
        </section>
      </div>
      <div class="wg-body">
        <div class="wg-editor-wrap">
          ${editorFindReplaceMarkup()}
          ${smartPasteMarkup()}
          <div class="wg-editor-real" data-el="editorReal">
            <div class="wg-editor-layer wg-highlight" data-el="highlight"></div>
            <textarea class="wg-editor-layer wg-textarea" data-el="textarea" spellcheck="true"></textarea>
            ${emptyQuickStartMarkup()}
          </div>
          <div class="wg-resolved" data-el="resolvedView"></div><div class="wg-preview-status" data-el="previewStatus" hidden aria-live="polite"></div>
        </div>
        ${statusBarMarkup({ doctor: true })}
      </div>
      <div class="wg-drawer right" data-drawer="edit">
        ${libraryEditShell()}
      </div>
      <div class="wg-drawer right wg-settings-popup wg-stash-popup" data-el="stashPopup" role="region" aria-label="Prompt Stash" aria-hidden="true" hidden inert>
        <div class="wg-settings-head">
          <span>Prompt Stash</span>
          <button class="wg-close-btn" data-act="closeStash" title="Close Prompt Stash" aria-label="Close Prompt Stash">${svgIcon("close", 14)}</button>
        </div>
        <div class="wg-settings-body">
          <div class="wg-stash-tabs" role="tablist" aria-label="Prompt recovery sections">
            <button type="button" class="active" data-stash-tab="drafts" role="tab" aria-selected="true">Saved drafts</button>
            <button type="button" data-stash-tab="history" role="tab" aria-selected="false">History</button>
          </div>
          <section class="wg-stash-panel active" data-stash-panel="drafts" role="tabpanel">
            <button type="button" class="wg-stash-save" data-act="stashSave" title="Save the current prompt text as a local draft">${svgIcon("stash", 13)} Save current prompt</button>
            <div data-el="stashList"></div>
          </section>
          <section class="wg-stash-panel" data-stash-panel="history" role="tabpanel" hidden>
            <div class="wg-history-head"><span>Automatic local recovery</span><button type="button" data-act="historyClear">Clear unpinned</button></div>
            <div data-el="historyList"></div>
          </section>
        </div>
      </div>
      <div class="wg-drawer right wg-settings-popup wg-power-popup" data-el="doctorPopup" role="region" aria-label="Prompt Doctor" aria-hidden="true" hidden inert>
        <div class="wg-settings-head"><span>Prompt Doctor</span><button class="wg-close-btn" data-act="closeDoctor" title="Close Prompt Doctor" aria-label="Close Prompt Doctor">${svgIcon("close", 14)}</button></div>
        <div class="wg-settings-body"><div class="wg-power-summary" data-el="doctorSummary"></div><div class="wg-power-list" data-el="doctorList"></div></div>
      </div>
      <div class="wg-drawer right wg-settings-popup wg-power-popup" data-el="variationPopup" role="region" aria-label="Variation Lab" aria-hidden="true" hidden inert>
        <div class="wg-settings-head"><span>Variation Lab</span><button class="wg-close-btn" data-act="closeVariations" title="Close Variation Lab" aria-label="Close Variation Lab">${svgIcon("close", 14)}</button></div>
        <div class="wg-settings-body">
          <div class="wg-panel-title"><div><h3>Resolve before you queue</h3><p>Preview alternatives from the same prompt across seeds.</p></div></div>
          <div class="wg-field-row"><label class="wg-field"><span>Versions</span><select data-el="variationCount" class="wg-theme-select"><option>4</option><option>8</option><option>12</option><option>16</option></select></label><button class="wg-button primary" data-act="variationRefresh">Resolve</button></div>
          <div class="wg-status" data-el="variationStatus" role="status" aria-live="polite" aria-atomic="true"></div>
          <div class="wg-variation-results" data-el="variationResults" hidden>
            <span data-el="variationSummary" role="status"></span>
            <label><input type="checkbox" data-el="variationUnique"> Unique results only</label>
            <div class="wg-variation-selection">
              <span data-el="variationKept" role="status">Keep previews to make a shortlist.</span>
              <button type="button" class="wg-button" data-el="variationCopyKept" disabled title="Copy kept positive prompts, separated by blank lines">Copy kept</button>
              <button type="button" class="wg-button" data-el="variationClearKept" disabled>Clear kept</button>
            </div>
          </div>
          <div class="wg-variation-grid" data-el="variationList"></div>
        </div>
      </div>
      <div class="wg-drawer right wg-settings-popup wg-power-popup" data-el="libraryManagerPopup" role="region" aria-label="Library Manager" aria-hidden="true" hidden inert>
        <div class="wg-settings-head"><span>Library Manager</span><button class="wg-close-btn" data-act="closeLibraryManager" title="Close Library Manager" aria-label="Close Library Manager">${svgIcon("close", 14)}</button></div>
        <div class="wg-settings-body">
          <div class="wg-panel-title"><div><h3>Library health</h3><p>Find missing files, duplicates, and broken references.</p></div><button class="wg-button" data-act="libraryAuditRefresh">Rescan</button></div>
          <div class="wg-library-health-summary" data-el="libraryHealthSummary"></div>
          <div class="wg-search-field wg-manager-search"><input type="search" data-el="libraryManagerSearch" placeholder="Filter My Library entries…" aria-label="Filter My Library entries"></div>
          <div class="wg-panel-title wg-manager-subhead"><div><h3>Manage entries</h3><p>Rename, copy, edit, or delete your text entries.</p></div></div>
          <div class="wg-manager-bulk" data-el="libraryManagerBulk"><span data-el="libraryManagerSelectedCount">0 selected</span><div><button type="button" class="wg-button" data-act="librarySelectVisible">Select visible</button><button type="button" class="wg-button" data-act="libraryBulkMove">Move…</button><button type="button" class="wg-button" data-act="libraryBulkCopy">Copy…</button><button type="button" class="wg-button" data-act="libraryBulkPrefix">Prefix…</button><button type="button" class="wg-button" data-act="libraryUndo" disabled title="Undo the last safely reversible library change">Undo last</button><button type="button" class="wg-button" data-act="libraryBulkClear">Clear</button></div></div>
          <div class="wg-library-manager-entries" data-el="libraryManagerEntries"></div>
          <div class="wg-panel-title wg-manager-subhead"><div><h3>Audit findings</h3><p>Potential cleanup items found in the current library.</p></div></div>
          <div class="wg-power-list" data-el="libraryHealthList"></div>
        </div>
      </div>
      <div class="wg-drawer right wg-settings-popup wg-power-popup" data-el="recipeBuilderPopup" role="region" aria-label="Recipe Builder" aria-hidden="true" hidden inert>
        <div class="wg-settings-head"><span>Recipe Builder</span><button class="wg-close-btn" data-act="closeRecipeBuilder" title="Close Recipe Builder" aria-label="Close Recipe Builder">${svgIcon("close", 14)}</button></div>
        <div class="wg-settings-body">
          <div class="wg-panel-title"><div><h3>Build a Palette Recipe</h3><p>Reorder ingredients, choose how they resolve, preview the source, then save.</p></div></div>
          <label class="wg-field"><span>Recipe name</span><input type="text" class="wg-theme-select" data-el="recipeBuilderName" placeholder="portrait-stack"></label>
          <div class="wg-two-col">
            <label class="wg-field"><span>Wildcard mode</span><select class="wg-theme-select" data-el="recipeBuilderOperator"><option value="seeded">Seeded</option><option value="unseeded">Unseeded</option><option value="forward">Sequential +</option><option value="backward">Sequential −</option><option value="combinatorial">Combinatorial %</option></select></label>
            <label class="wg-field"><span>Separator</span><select class="wg-theme-select" data-el="recipeBuilderSeparator"><option value=", ">Comma</option><option value="; ">Semicolon</option><option value="&#10;">New line</option><option value=" ">Space</option></select></label>
          </div>
          <div class="wg-two-col"><label class="wg-field"><span>Prefix</span><input type="text" class="wg-theme-select" data-el="recipeBuilderPrefix" placeholder="optional"></label><label class="wg-field"><span>Suffix</span><input type="text" class="wg-theme-select" data-el="recipeBuilderSuffix" placeholder="optional"></label></div>
          <div class="wg-recipe-builder-list" data-el="recipeBuilderList"></div>
          <label class="wg-field"><span>Recipe source preview</span><textarea data-el="recipeBuilderPreview" class="wg-recipe-builder-preview" readonly></textarea></label>
          <div class="wg-status" data-el="recipeBuilderStatus"></div>
          <div class="wg-button-row"><button class="wg-button" data-act="recipeBuilderCancel">Cancel</button><button class="wg-button primary" data-act="recipeBuilderSave">Save recipe</button></div>
        </div>
      </div>
      <div class="wg-drawer right wg-settings-popup wg-settings-pro" data-el="settingsPopup" role="dialog" aria-label="Prompt Palette settings" aria-hidden="true" hidden inert>
        <div class="wg-settings-head wg-settings-head-pro">
          <div>
            <span>Prompt Palette</span>
            <small>Settings</small>
          </div>
          <button class="wg-close-btn" data-act="closeSettings" title="Close settings" aria-label="Close Prompt Palette settings">${svgIcon("close", 15)}</button>
        </div>
        <div class="wg-settings-shell">
          <nav class="wg-settings-nav" role="tablist" aria-label="Settings sections">
            <button role="tab" aria-selected="true" class="active" data-settings-tab="appearance"><span>Appearance</span><small>Themes, fonts, roundness</small></button>
            <button role="tab" aria-selected="false" data-settings-tab="layout"><span>Toolbar &amp; layout</span><small>Size, visibility, order</small></button>
            <button role="tab" aria-selected="false" data-settings-tab="editor"><span>Editor &amp; suggestions</span><small>History, Booru, Anima</small></button>
            <button role="tab" aria-selected="false" data-settings-tab="power"><span>Power tools</span><small>Optional advanced tools</small></button>
            <button role="tab" aria-selected="false" data-settings-tab="colors"><span>Tag &amp; category colors</span><small>Wildcards, Booru palettes</small></button>
            <button role="tab" aria-selected="false" data-settings-tab="data"><span>Backup</span><small>Import, export, reset</small></button>
            <button role="tab" aria-selected="false" data-settings-tab="guide"><span>Guide</span><small>Search local help</small></button>
          </nav>
          <div class="wg-settings-body">
            <section role="tabpanel" class="wg-settings-panel active" data-settings-panel="appearance">
              <div class="wg-panel-title wg-settings-intro"><div><h3>Theme studio</h3><p>Choose a collection, then a palette. The same look applies across all three Prompt Palette nodes.</p></div><span class="wg-badge" data-el="uiThemeCount">Curated packs + custom</span></div>

              <div class="wg-theme-studio">
                <div class="wg-theme-pack-strip" data-el="uiThemePackStrip" aria-label="Theme collections"></div>
                <div class="wg-theme-gallery" data-el="uiThemeGallery" aria-label="Theme gallery"></div>
                <div class="wg-theme-selection-bar">
                  <div class="wg-theme-selection-copy">
                    <small>Selected palette</small>
                    <strong data-el="uiThemeActiveName">Cinder</strong>
                    <span data-el="uiThemeActivePack">Night · Dark</span>
                  </div>
                  <button class="wg-button primary" data-act="uiThemeNew">Customize theme</button>
                </div>
              </div>
              <div class="wg-status" data-el="uiThemeStatus"></div>

              <section class="wg-settings-card wg-day-night-card">
                <div class="wg-panel-title"><div><h3>Day / night quick switch</h3><p>Pick two favorites for the optional toolbar toggle.</p></div></div>
                <div class="wg-day-night-layout">
                  <div class="wg-two-col">
                    <label class="wg-field"><span>Day</span><select class="wg-theme-select" data-el="dayThemeSelect"></select></label>
                    <label class="wg-field"><span>Night</span><select class="wg-theme-select" data-el="nightThemeSelect"></select></label>
                  </div>
                  <label class="wg-toggle-card"><div><strong>Toolbar shortcut</strong><small>Show the day / night switch in the node toolbar.</small></div><input type="checkbox" data-el="toggleDayNightBtn"></label>
                </div>
              </section>

              <details class="wg-settings-disclosure">
                <summary><span><strong>Advanced palette editor</strong><small>Duplicate a built-in palette to unlock all 12 color tokens.</small></span><b>12 colors</b></summary>
                <div class="wg-settings-disclosure-body">
                  <div class="wg-button-row">
                    <button class="wg-button" data-act="uiThemeRename">Rename custom</button>
                    <button class="wg-button danger-quiet" data-act="uiThemeDelete">Delete custom</button>
                  </div>
                  <div class="wg-swatch-grid" data-el="uiThemeSwatches"></div>
                </div>
              </details>

              <div class="wg-settings-card-grid">
                <section class="wg-settings-card">
                  <div class="wg-panel-title"><div><h3>Wildcard token palette</h3><p>Shape automatic folder colors without touching custom pinned colors.</p></div></div>
                  <label class="wg-range-field"><span>Auto shift <output data-el="hueOut">0°</output></span><input type="range" class="wg-range" data-el="hueRange" min="0" max="359" value="0" title="Auto Shift affects automatic colors. Custom colors are locked."></label>
                  <label class="wg-range-field"><span>Color intensity <output data-el="satOut">58%</output></span><input type="range" class="wg-range" data-el="satRange" min="30" max="90" step="1" value="58"></label>
                  <div class="wg-inline-note">Custom category colors stay locked exactly as you set them.</div>
                </section>

                <section class="wg-settings-card">
                  <div class="wg-panel-title"><div><h3>Typography</h3><p>Readable defaults, with full control when you want it.</p></div></div>
                  <label class="wg-field"><span>Font family</span><input type="text" class="wg-theme-select" data-el="fontFamilyInput" list="wg-font-suggestions" placeholder="Default system / monospace stack"></label>
                  <datalist id="wg-font-suggestions"><option value="Atkinson Hyperlegible"><option value="OpenDyslexic"><option value="Arial"><option value="Verdana"><option value="Segoe UI"><option value="Georgia"><option value="Consolas"><option value="Cascadia Code"><option value="Courier New"></datalist>
                  <div class="wg-button-row"><button class="wg-button" data-act="fontBrowseLocal">Browse fonts</button><button class="wg-button" data-act="fontClear">Default</button></div>
                  <div class="wg-status" data-el="fontStatus"></div>
                  <label class="wg-range-field"><span>Prompt text <output data-el="editorFontOut">12.5px</output></span><input type="range" class="wg-range" data-el="editorFontRange" min="10" max="64" step="0.5" value="12.5"></label>
                  <label class="wg-range-field"><span>Interface text <output data-el="uiFontOut">100%</output></span><input type="range" class="wg-range" data-el="uiFontRange" min="80" max="200" step="5" value="100"></label>
                  <p class="wg-hint">Interface text sizes settings and panels. Prompt text and the modular toolbar have their own controls.</p>
                  <label class="wg-range-field"><span>Menus &amp; hover cards <output data-el="menuScaleOut">100%</output></span><input type="range" class="wg-range" data-el="menuScaleRange" min="80" max="250" step="5" value="100"></label>
                  <p class="wg-hint">Autocomplete, syntax, right-click menus and library hover previews. Stays readable at any canvas zoom; does not resize library tiles.</p>
                  <div class="wg-menu-size-preview" aria-label="Menu size preview"><strong>Menu preview</strong><small>Syntax · autocomplete · hover cards</small></div>
                  <div class="wg-button-row"><button type="button" class="wg-button" data-act="menuScaleReset">Reset menu size</button></div>
                  <label class="wg-range-field"><span>Corner roundness <output data-el="cornerRadiusOut">10px</output></span><input type="range" class="wg-range" data-el="cornerRadiusRange" min="4" max="18" step="1" value="10"></label>
                  <label class="wg-toggle-card"><div><strong>Match theme text</strong><small>Keep prompt text cohesive with the selected palette.</small></div><input type="checkbox" data-el="promptTextColorAuto" checked></label>
                  <div class="wg-color-field"><div><strong>Prompt text color</strong><small data-el="promptTextColorStatus">Theme default</small></div><div class="wg-color-inputs"><input type="color" data-el="promptTextColor" value="#f1eee8" aria-label="Prompt text color"><input type="text" data-el="promptTextColorHex" maxlength="7" aria-label="Prompt text hex color"><button type="button" class="wg-button" data-act="promptTextColorReset">Use theme</button></div></div>
                </section>
              </div>
            </section>

            <section role="tabpanel" class="wg-settings-panel" data-settings-panel="layout">
              ${toolbarDesignerMarkup()}
              ${statusBarSettingsMarkup()}
              <div class="wg-section-divider"></div>
              <div class="wg-panel-title"><div><h3>Workspace level</h3><p>Optional presets only. They change existing toggles; every setting remains individually editable.</p></div><span class="wg-badge">Presets</span></div>
              <div class="wg-preset-grid wg-workspace-level-grid" role="group" aria-label="Prompt Palette workspace level">
                <button type="button" data-workspace-level="core"><strong>Core</strong><small>Editor + essentials</small></button>
                <button type="button" data-workspace-level="creator"><strong>Creator</strong><small>Familiar default</small></button>
                <button type="button" data-workspace-level="power"><strong>Power User</strong><small>Enable advanced tools</small></button>
              </div>
              <div class="wg-inline-note">Choosing a level is never required. It is only a shortcut for the same optional controls below.</div>
              <div class="wg-section-divider"></div>
              <div class="wg-panel-title"><div><h3>Visibility presets</h3><p>Change existing toggles while keeping your toolbar size, presentation and order.</p></div></div>
              <div class="wg-preset-grid">
                <button data-layout-preset="minimal"><strong>Minimal</strong><small>Writing first</small></button>
                <button data-layout-preset="balanced" class="active"><strong>Balanced</strong><small>Best default</small></button>
                <button data-layout-preset="studio"><strong>Studio</strong><small>Everything ready</small></button>
              </div>
              <label class="wg-zen-card"><div><strong>Zen mode</strong><small>Hide drawers, secondary chrome, legend, and utility controls. Settings always remains available.</small></div><input type="checkbox" data-el="toggleZenMode"></label>
              <label class="wg-toggle-card"><div><strong>Starter Packs</strong><small>Show the optional built-in prompt and syntax library. My Library remains available when this is off.</small></div><input type="checkbox" data-el="toggleStarterPacks"></label>
              <div class="wg-button-row">
                <button type="button" class="wg-button" data-act="toolbarAllOn">All toolbar on</button>
                <button type="button" class="wg-button" data-act="toolbarAllOff">All toolbar off</button>
                <button type="button" class="wg-button" data-act="openPortsFromSettings" title="Open this node's Ports manager even when the Inputs / outputs toolbar button is hidden">Manage ports…</button>
              </div>
              <div class="wg-section-divider"></div>
              <div class="wg-panel-title"><div><h3>Toolbar modules</h3><p>Settings is permanently available and cannot be hidden.</p></div></div>
              <div class="wg-toggle-grid">
                <label class="wg-toggle-card"><div><strong>Prompt Library</strong><small>Starter Packs and your entries.</small></div><input type="checkbox" data-el="toggleGalleryBtn"></label>
                <label class="wg-toggle-card"><div><strong>LoraPal</strong><small>Open the local LoRA sidecar. Hiding this shortcut keeps menu actions available.</small></div><input type="checkbox" data-el="toggleLorasBtn"></label>
                <label class="wg-toggle-card"><div><strong>Recent Generations</strong><small>Show the toolbar button to open or close the Recent Generations side panel.</small></div><input type="checkbox" data-el="toggleGenerationsBtn"></label>
                <label class="wg-toggle-card"><div><strong>Wildcard editor</strong><small>Create and edit files.</small></div><input type="checkbox" data-el="toggleEditBtn"></label>
                <label class="wg-toggle-card"><div><strong>Image prompt import</strong><small>Show the toolbar shortcut. Import stays available in the editor menu and by image drop.</small></div><input type="checkbox" data-el="toggleImportImageBtn"></label>
                <label class="wg-toggle-card"><div><strong>Recipes</strong><small>Build combinatorial sets.</small></div><input type="checkbox" data-el="toggleRecipesBtn"></label>
                <label class="wg-toggle-card"><div><strong>Prompt stash</strong><small>Local drafts.</small></div><input type="checkbox" data-el="toggleStashBtn"></label>
                <label class="wg-toggle-card"><div><strong>Quick slots A–D</strong><small>Four prompt drafts saved with your workflow. Click the active letter or right-click any slot for names and previews. Copying over a saved draft requires review.</small></div><input type="checkbox" data-el="toggleSlotsBtn"></label>
                <label class="wg-toggle-card"><div><strong>Refresh</strong><small>Rescan My Library files.</small></div><input type="checkbox" data-el="toggleRefreshBtn"></label>
                <label class="wg-toggle-card"><div><strong>Undo</strong><small>Prompt history.</small></div><input type="checkbox" data-el="toggleUndoBtn"></label>
                <label class="wg-toggle-card"><div><strong>Redo</strong><small>Prompt history.</small></div><input type="checkbox" data-el="toggleRedoBtn"></label>
                <label class="wg-toggle-card"><div><strong>Resolved preview</strong><small>Inspect final text.</small></div><input type="checkbox" data-el="toggleResolveBtn"></label>
                <label class="wg-toggle-card"><div><strong>Preview update mode</strong><small>Manual never resolves while typing. After pause matches the familiar behavior. Live updates quickly.</small></div><select data-el="previewModeSelect" aria-label="Preview update mode"><option value="manual">Manual</option><option value="afterPause">After pause</option><option value="live">Live</option></select></label>
                <label class="wg-toggle-card"><div><strong>Refine</strong><small>Show the Commit / Cancel draft refinement button. Refine stays available in Command Palette.</small></div><input type="checkbox" data-el="toggleRefineBtn"></label>
                <label class="wg-toggle-card"><div><strong>Copy</strong><small>Copy prompt text.</small></div><input type="checkbox" data-el="toggleCopyBtn"></label>
                <label class="wg-toggle-card"><div><strong>Clear</strong><small>Clear the editor.</small></div><input type="checkbox" data-el="toggleClearBtn"></label>
                <label class="wg-toggle-card"><div><strong>Inputs / outputs (Ports)</strong><small>Show the Ports manager button. Hiding it never affects active sockets or connected wires; Manage ports above and Command Palette stay available.</small></div><input type="checkbox" data-el="toggleIoBtn"></label>
                <label class="wg-toggle-card"><div><strong>Zen shortcut</strong><small>Show the Zen mode toggle button in the toolbar. Zen mode itself stays available above and in Command Palette.</small></div><input type="checkbox" data-el="toggleZenBtn"></label>
                <label class="wg-toggle-card"><div><strong>Seed controls</strong><small>Toolbar Seed button: seed, mode, line handling.</small></div><input type="checkbox" data-el="toggleSeedControls"></label>
                <label class="wg-toggle-card"><div><strong>Seed Fortunes &amp; Wheel</strong><small>Archetype omens and seed hunting game in the Seed panel.</small></div><input type="checkbox" data-el="toggleSeedFortune"></label>
              </div>
              ${fieldEditorSettingsMarkup()}
            </section>
  
            <section role="tabpanel" class="wg-settings-panel" data-settings-panel="editor">
              <div class="wg-panel-title"><div><h3>Editor &amp; suggestions</h3><p>Local history, syntax helpers and artist autocomplete. All suggestions stay on your machine.</p></div></div>
              <div class="wg-toggle-grid">
                <label class="wg-toggle-card"><div><strong>Syntax injector</strong><small>Type { or press Ctrl+Space. Right-click opens Palette actions and wildcard modes; Alt/Option + right-click checks spelling.</small></div><input type="checkbox" data-el="toggleSyntaxInjector"></label>
                <label class="wg-toggle-card"><div><strong>Autocomplete images</strong><small>Show attached thumbnails and hover previews. Suggestions without images stay as text.</small></div><input type="checkbox" data-el="toggleAutocompletePreviews"></label>
                <label class="wg-toggle-card"><div><strong>Library Studio autocomplete</strong><small>Upgrade the compact wildcard dropdown to a spacious, color-coded two-pane folder tree and multi-column chip picker when typing __. Classic autocomplete stays one click away.</small></div><input type="checkbox" data-el="toggleLibraryStudioAutocomplete"></label>
                <label class="wg-toggle-card"><div><strong>Automatic history</strong><small>Keep local recovery checkpoints after editing pauses and queues.</small></div><input type="checkbox" data-el="togglePromptHistory"></label>
                <label class="wg-toggle-card"><div><strong>Recent items in autocomplete</strong><small>How many recent picks the autocomplete menu keeps (5-10). Use Clear or &times; on a recent row to leave only the ones you want.</small></div><select data-el="autocompleteRecentLimit" aria-label="Recent items kept in autocomplete"><option value="5">5</option><option value="6">6</option><option value="7">7</option><option value="8">8</option><option value="9">9</option><option value="10">10</option></select></label>
                <label class="wg-toggle-card"><div><strong>Booru autocomplete</strong><small>Suggest database tags while typing ordinary prompt words. Wildcard name autocomplete is unaffected.</small></div><input type="checkbox" data-el="toggleBooruAutocomplete"></label>
                <label class="wg-toggle-card"><div><strong>Booru trigger</strong><small>Auto opens while typing, or only when you press Ctrl+Space.</small></div><select data-el="booruAutocompleteMode" aria-label="Booru autocomplete trigger"><option value="off">Off</option><option value="auto">Auto</option><option value="onDemand">On demand (Ctrl+Space)</option></select></label>
                <label class="wg-toggle-card"><div><strong>Minimum characters</strong><small>Counts the search term. Filter with artist:, character:, series:, general: or meta: before the term.</small></div><input type="number" data-el="booruAutocompleteMinChars" min="1" max="12" step="1" inputmode="numeric"></label>
                <div class="wg-toggle-card"><div><strong>Booru sources</strong><small>Choose which local sources feed the same autocomplete menu.</small></div><span class="wg-inline-checks"><label><input type="checkbox" data-el="booruSourceDatabase"> Database</label><label><input type="checkbox" data-el="booruSourceCustomWords"> Custom words</label></span></div>
                <label class="wg-toggle-card"><div><strong>Color tags in prompt</strong><small>Keep booru and custom-word tags in their category color after you insert them, so the whole prompt stays easy to scan. Wildcard colors are unaffected.</small></div><input type="checkbox" data-el="toggleBooruPromptColors"></label>
                <label class="wg-toggle-card"><div><strong>Related Tags trigger</strong><small>Suggest complementary Booru tags when clicking a tag in the prompt and append without replacing it. Use Shift+Click on a suggestion to swap instead.</small></div><select data-el="relatedTagsMode" aria-label="Related Tags trigger mode"><option value="click">Click on tag (Default)</option><option value="modifier">Alt / Ctrl+Cmd + Click</option><option value="manual">Manual only (Menu / Alt+R)</option><option value="disabled">Disabled</option></select></label>
                <label class="wg-toggle-card"><div><strong>Open Related Tags after autocomplete</strong><small>Automatically show complementary Related Tags right after accepting a Booru autocomplete pick. Off by default.</small></div><input type="checkbox" data-el="toggleRelatedTagsAfterAc"></label>
                <label class="wg-toggle-card"><div><strong>Anima Artist Formatting (@)</strong><small>Insert database artists as @Artist Name with spaces. Custom words and other categories stay as stored.</small></div><input type="checkbox" data-el="toggleAnimaArtistFormatting"></label>
                <label class="wg-toggle-card"><div><strong>Style Studio · Krea 2 &amp; MOSS (beta)</strong><small>Show the opt-in Style Studio sidecar button for curated Krea 2 and MOSS-Image styles, cameras, lenses, angles, poses, lighting, and model dialect tools.</small></div><input type="checkbox" data-el="toggleStyleSelector"></label>
                <label class="wg-toggle-card"><div><strong>MOSS Spatial Layout Studio</strong><small>Show the opt-in toolbar button for the visual bounding-box layout canvas (abs_centralized yxyx, Type-to-Role pills, Magic Layout Assist &amp; JSON sync). Always available via Command Palette (Ctrl/Cmd+K).</small></div><input type="checkbox" data-el="toggleMossLayout"></label>
                <label class="wg-toggle-card"><div><strong>Style autocomplete (Krea 2 &amp; MOSS)</strong><small>Suggest curated styles while typing (min 2 chars) or with prefixes like style:, cam:, lens:, angle:, pose:, light:, krea:, moss:. Off by default.</small></div><input type="checkbox" data-el="toggleStyleAutocomplete"></label>
                <label class="wg-toggle-card"><div><strong>Style autocomplete trigger</strong><small>Choose whether Style autocomplete opens automatically as you type or only on demand (Ctrl+Space).</small></div><select data-el="styleAutocompleteMode" aria-label="Style autocomplete trigger"><option value="off">Off</option><option value="auto">Auto</option><option value="onDemand">On demand (Ctrl+Space)</option></select></label>
                <label class="wg-toggle-card"><div><strong>Style model filter</strong><small>Auto matches connected Krea 2 or MOSS nodes, or filter manually across curated model packs.</small></div><select data-el="styleModelFilter" aria-label="Style model filter"><option value="auto">Auto (detect node)</option><option value="both">Both (Krea 2 &amp; MOSS)</option><option value="krea2">Krea 2 only</option><option value="moss">MOSS-Image only</option></select></label>
                <label class="wg-toggle-card"><div><strong>Default MOSS dialect</strong><small>Default insertion syntax when targeting MOSS-Image: Natural Caption prose, Ordered Booru SFW Tags, or Spatial JSON Layout.</small></div><select data-el="styleMossDialect" aria-label="Default MOSS dialect"><option value="caption">Natural Caption</option><option value="tags">Ordered Booru Tags (SFW)</option><option value="layout">Spatial JSON Layout</option></select></label>
                <label class="wg-toggle-card"><div><strong>CLIP-L chunk boundary marker</strong><small>Subtle inline highlight where 75-token CLIP chunks split. Off by default.</small></div><input type="checkbox" data-el="toggleChunkBoundary"></label>
                <label class="wg-toggle-card"><div><strong>Empty-editor quick-start pills</strong><small>Show unobtrusive Starter Packs, Fields, LoRAs, Import, and Command Palette shortcuts when an empty editor is focused.</small></div><input type="checkbox" data-el="toggleEmptyQuickStart"></label>
              </div>
            </section>

            <section role="tabpanel" class="wg-settings-panel" data-settings-panel="power">
              <div class="wg-panel-title"><div><h3>Optional power tools</h3><p>Every power tool is independent. Turn on only what earns space in your workflow.</p></div><span class="wg-badge">All optional</span></div>
              <div class="wg-power-note">The classic Prompt Palette workflow remains the baseline. Disabling a tool removes its UI rather than leaving dead controls behind.</div>
              <div class="wg-toggle-grid">
                <label class="wg-toggle-card"><div><strong>Selection tools</strong><small>Show the Selection bar (Replace, Vary, weights, favorites, recipe fields) when text is selected. Ctrl/Cmd+Up/Down weighting works either way. Presets and Disable all never change this switch.</small></div><input type="checkbox" data-power-tool="selectionTools"></label>
                <label class="wg-toggle-card"><div><strong>Prompt Doctor</strong><small>Local syntax and prompt health checks. Adds one small themed status chip in the footer.</small></div><input type="checkbox" data-power-tool="promptDoctor"></label>
                <label class="wg-toggle-card"><div><strong>Variation Lab</strong><small>Compare 4–16 deterministic resolved versions before queueing.</small></div><input type="checkbox" data-power-tool="variationLab"></label>
                <label class="wg-toggle-card"><div><strong>Resolved Diff</strong><small>Highlight text that changed between your source prompt and resolved preview.</small></div><input type="checkbox" data-power-tool="resolvedDiff"></label>
                <label class="wg-toggle-card"><div><strong>Library Manager</strong><small>Audit empty entries, duplicate content, broken recipes, and orphan thumbnails.</small></div><input type="checkbox" data-power-tool="libraryManager"></label>
                <label class="wg-toggle-card"><div><strong>Recipe Builder 2</strong><small>Use the richer reorder, operator, separator, prefix, and suffix builder when saving RECIPES.</small></div><input type="checkbox" data-power-tool="recipeBuilder2"></label>
                <label class="wg-toggle-card"><div><strong>Adjustable recipes</strong><small>Selection fields, Recipe draft, fill panels, and recipe pack import/export in both prompt editors. Saved drafts are kept when disabled.</small></div><input type="checkbox" data-power-tool="adjustableRecipes"></label>
                <label class="wg-toggle-card"><div><strong>Positive Antonyms</strong><small>Generated positive output only: “blurry, low resolution” becomes “sharp focus, high resolution”. Complete comma, semicolon or newline descriptors are supported; selections, prose and weighted expressions stay literal. Your draft and negatives are kept.</small></div><input type="checkbox" data-el="positiveAntonymsEnabled"></label>
                <label class="wg-toggle-card"><div><strong>Positive Antonyms shortcut</strong><small>Show its optional toggle in the shared toolbar.</small></div><input type="checkbox" data-el="togglePositiveAntonymsBtn"></label>
                <label class="wg-toggle-card"><div><strong>ComfyUI command palette</strong><small>Optionally register Prompt Palette commands. Prompt Palette assigns no keyboard shortcuts. Restart after changing this option.</small></div><input type="checkbox" data-power-tool="nativeCommands"></label>
              </div>
              <div class="wg-button-row">
                <button class="wg-button" data-act="powerToolsAllOn">Enable all</button>
                <button class="wg-button" data-act="powerToolsAllOff">Disable all</button>
              </div>
              <div class="wg-status" data-el="powerToolsStatus"></div>
              <div class="wg-section-divider"></div>
              <div class="wg-panel-title"><div><h3>Performance diagnostics</h3><p>Local developer profiler for finding UI stalls. Nothing is sent anywhere.</p></div><span class="wg-badge">Off by default</span></div>
              <label class="wg-toggle-card"><div><strong>Enable diagnostics</strong><small>Measure editor, library, preview, and Nodes 2 adapter work. Adds a tiny amount of profiling overhead while enabled.</small></div><input type="checkbox" data-el="togglePerformanceDiagnostics"></label>
              <div class="wg-performance-diagnostics" data-el="performanceDiagnosticsPanel" hidden>
                <pre data-el="performanceDiagnosticsReadout" aria-live="polite"></pre>
                <div class="wg-button-row"><button class="wg-button" data-act="performanceReset">Reset samples</button><button class="wg-button" data-act="performanceCopy">Copy report</button></div>
                <div class="wg-inline-note">Targets: normal editor work under 16.7 ms, library search feedback around 50 ms or less, zero repeated work from hidden or collapsed nodes.</div>
              </div>
              <div class="wg-section-divider"></div>
              <div class="wg-panel-title"><div><h3>Accessibility & motion</h3><p>Optional comfort controls. They affect Prompt Palette only.</p></div><span class="wg-badge">Local</span></div>
              <div class="wg-toggle-grid">
                <label class="wg-toggle-card"><div><strong>Reduce motion</strong><small>Prefer restrained transitions and movement.</small></div><input type="checkbox" data-workspace-pref="reduceMotion"></label>
                <label class="wg-toggle-card"><div><strong>Disable animations</strong><small>Remove Prompt Palette transitions entirely.</small></div><input type="checkbox" data-workspace-pref="disableAnimations"></label>
                <label class="wg-toggle-card"><div><strong>Disable hover previews</strong><small>Do not fetch or show wildcard previews on hover.</small></div><input type="checkbox" data-workspace-pref="disableHoverPreviews"></label>
                <label class="wg-toggle-card"><div><strong>High contrast</strong><small>Increase separation between text, borders, and controls.</small></div><input type="checkbox" data-workspace-pref="highContrast"></label>
                <label class="wg-toggle-card"><div><strong>Larger UI text</strong><small>Increase Prompt Palette interface text without changing prompt content.</small></div><input type="checkbox" data-workspace-pref="largeText"></label>
                <label class="wg-toggle-card"><div><strong>Keyboard navigation</strong><small>Keep arrow-key navigation and focus helpers enabled.</small></div><input type="checkbox" data-workspace-pref="keyboardNavigation"></label>
              </div>
            </section>

            <section role="tabpanel" class="wg-settings-panel" data-settings-panel="colors">
              <div class="wg-panel-title"><div><h3>Category color manager</h3><p>Search, preview, pin, or return categories to automatic color assignment.</p></div><span class="wg-badge" data-el="categoryCount">0</span></div>
              <div class="wg-inline-note">Wildcard text and legend markers use your library category colors. This stays inside Prompt Palette. Booru tag colors below are kept in a separate palette so folders named character or artist cannot collide with them.</div>
              <div class="wg-search-field"><input type="search" data-el="categoryColorSearch" placeholder="Search category names…"></div>
              <div class="wg-field-row">
                <select class="wg-theme-select" data-el="categoryPresetSelect" aria-label="Saved category palette"></select>
                <button class="wg-button" data-act="categoryPresetSave">Save</button>
              </div>
              <div class="wg-button-row">
                <button class="wg-button" data-act="categoryPresetRestore">Restore</button>
                <button class="wg-button danger-quiet" data-act="categoryPresetDelete">Delete</button>
                <button class="wg-button" data-act="categoryAutoPalette">Create fixed palette</button>
                <button class="wg-button" data-act="categoryResetAll">Use automatic colors</button>
              </div>
              <div class="wg-status" data-el="categoryPresetStatus"></div>
              <div class="wg-category-manager" data-el="catPins"></div>

              <div class="wg-section-divider"></div>
              <div class="wg-panel-title"><div><h3>Booru tag colors</h3><p>These are separate from wildcard folder colors. One editable color per tag category is nudged for readable contrast on the current theme.</p></div><span class="wg-badge">Booru only</span></div>
              <div class="wg-inline-note">Customize tag categories independently of wildcard folders. Use theme defaults to restore the palette’s automatic colors.</div>
              <div class="wg-button-row"><button class="wg-button" data-act="booruColorsReset">Use theme defaults</button></div>
              <div class="wg-category-manager" data-el="booruColors"></div>
            </section>
  
  
  
            <section role="tabpanel" class="wg-settings-panel" data-settings-panel="data">
              <div class="wg-panel-title"><div><h3>Theme packs</h3><p>One versioned file contains interface colors, token colors, typography, and layout choices.</p></div><span class="wg-badge">v4 schema</span></div>
              <div class="wg-import-drop" data-el="themeDropZone"><strong>Drop a Prompt Palette theme here</strong><small>or use Import file below. Older theme JSON is migrated automatically.</small></div>
              <div class="wg-button-row">
                <button class="wg-button primary" data-act="uiThemeImport">Import file</button>
                <button class="wg-button" data-act="uiThemeExport">Export file</button>
              </div>
              <div class="wg-button-row">
                <button class="wg-button" data-act="copyTheme">Copy pack</button>
                <button class="wg-button" data-act="pasteTheme">Paste pack</button>
                <button class="wg-button danger-quiet" data-act="resetTheme">Reset preferences</button>
              </div>
              <div class="wg-theme-export"><textarea data-el="themeJson" readonly aria-label="Theme pack JSON preview"></textarea></div>
              <div class="wg-status" data-el="themePackStatus"></div>
            </section>

            <section role="tabpanel" class="wg-settings-panel" data-settings-panel="guide">
              <div class="wg-panel-title"><div><h3>Prompt Palette guide</h3><p>Search the shortcuts and power features already built into the node.</p></div><span class="wg-badge">Local help</span></div>
              <div class="wg-search-field"><input type="search" data-el="helpSearch" placeholder="Search wildcard, history, metadata…" aria-label="Search Prompt Palette guide"></div>
              <div class="wg-help-results" data-el="helpResults"></div>
            </section>
          </div>
        </div>
        <div class="wg-settings-footer">
          <a class="wg-credit-link" href="https://github.com/z3rofeels/comfyui-promptpalette" target="_blank" rel="noopener noreferrer" title="Prompt Palette on GitHub">
            <span class="wg-credit-icon">${svgIcon("github", 13)}</span><span>made by <strong>Z3rofeels</strong></span>
          </a>
        </div>
      </div>
    </div>
  `;
  root.querySelectorAll(".wg-status").forEach(status => { status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite"); });
  return root;
}
