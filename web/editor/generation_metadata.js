import { loraTags, normalizeLoraLookupKey } from "../engine/lora_tags.js";
import { diffPromptText } from "./history_comparison_model.js";

// Read-only metadata extraction and workflow component projection for Recent Generations.
// Reuses existing Prompt Palette generation records and ComfyUI history/image metadata.

const BASIC_PARAM_KEYS = new Set([
  "seed", "sampler_seed", "sampler", "scheduler", "cfg", "guidance", "steps", "resolution",
]);

const SAMPLER_CLASSES = new Set([
  "KSampler", "KSamplerAdvanced", "SamplerCustom", "SamplerCustomAdvanced",
  "KSamplerSelect", "BasicScheduler", "SDTurboScheduler", "BetaSamplingScheduler",
  "AlignYourStepsScheduler", "KarrasScheduler", "ExponentialScheduler",
  "PolyexponentialScheduler", "VPScheduler", "CFGGuider", "BasicGuider",
  "DualCFGGuider", "RandomNoise", "FluxGuidance", "ModelSamplingFlux",
  "ModelSamplingSD3", "ModelSamplingAuraFlow",
]);

const MODEL_LOADER_CLASSES = new Set([
  "CheckpointLoaderSimple", "CheckpointLoader", "ImageOnlyCheckpointLoader",
  "unCLIPCheckpointLoader", "UNETLoader", "DiffusionModelLoader", "UnetLoaderGGUF",
  "CLIPLoader", "DualCLIPLoader", "TripleCLIPLoader", "CLIPLoaderGGUF",
  "VAELoader", "LoraLoader", "LoraLoaderModelOnly",
]);

const PROMPT_CLASSES = new Set([
  "PromptPaletteEditor", "PromptPaletteCombinatorial",
  "CLIPTextEncode", "CLIPTextEncodeSDXL", "CLIPTextEncodeSDXLRefiner", "CLIPTextEncodeFlux",
]);

function isScalar(value) {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean";
}

function isLink(value) {
  return Array.isArray(value) && value.length === 2 && (typeof value[0] === "string" || typeof value[0] === "number");
}

function cleanString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? value : null;
}

function cleanScalarText(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  return null;
}

function resolveInputValue(graph, inputs, keys, depth = 0) {
  if (!inputs || typeof inputs !== "object" || depth > 4) return null;
  const keyList = Array.isArray(keys) ? keys : [keys];
  for (const key of keyList) {
    const raw = inputs[key];
    if (isScalar(raw)) {
      const text = cleanScalarText(raw);
      if (text !== null) return raw;
    }
    if (isLink(raw) && graph && typeof graph === "object") {
      const upstream = graph[String(raw[0])];
      if (upstream && typeof upstream.inputs === "object") {
        const linked = resolveInputValue(
          graph,
          upstream.inputs,
          [...keyList, "value", "seed", "noise_seed", "sampler_name", "scheduler", "steps", "cfg", "guidance", "denoise", "int", "float", "text"],
          depth + 1
        );
        if (linked !== null) return linked;
      }
    }
  }
  return null;
}

function collectOrderedGraphNodes(graph, startNodeId) {
  if (!graph || typeof graph !== "object") return { upstreamIds: [], allIds: [] };
  const allIds = Object.keys(graph).filter(id => graph[id] && typeof graph[id] === "object");
  const upstreamIds = [];
  const visited = new Set();
  const start = startNodeId != null ? String(startNodeId) : "";
  if (start && graph[start]) {
    const queue = [start];
    while (queue.length) {
      const nid = queue.shift();
      if (visited.has(nid)) continue;
      visited.add(nid);
      const node = graph[nid];
      if (!node || typeof node !== "object") continue;
      upstreamIds.push(nid);
      const inputs = node.inputs;
      if (inputs && typeof inputs === "object") {
        for (const val of Object.values(inputs)) {
          if (isLink(val)) {
            const targetId = String(val[0]);
            if (!visited.has(targetId) && graph[targetId]) queue.push(targetId);
          }
        }
      }
    }
  }
  const restIds = allIds.filter(id => !visited.has(id));
  return { upstreamIds, allIds: [...upstreamIds, ...restIds] };
}

export function parsePngTextChunks(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || 0);
  if (bytes.length < 8) return {};
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) return {};
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const latin1 = new TextDecoder("iso-8859-1");
  const out = {};
  let offset = 8;
  let reachedIend = false;
  while (offset + 8 <= bytes.length) {
    const length = ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
    const type = latin1.decode(bytes.subarray(offset + 4, offset + 8));
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) break;
    if (type === "IHDR" && length >= 8) {
      const w = ((bytes[dataStart] << 24) | (bytes[dataStart + 1] << 16) | (bytes[dataStart + 2] << 8) | bytes[dataStart + 3]) >>> 0;
      const h = ((bytes[dataStart + 4] << 24) | (bytes[dataStart + 5] << 16) | (bytes[dataStart + 6] << 8) | bytes[dataStart + 7]) >>> 0;
      if (w > 0 && h > 0) {
        out.width = w;
        out.height = h;
      }
    } else if (type === "tEXt") {
      const chunk = bytes.subarray(dataStart, dataEnd);
      const nul = chunk.indexOf(0);
      if (nul > 0) {
        const key = latin1.decode(chunk.subarray(0, nul));
        const text = decoder.decode(chunk.subarray(nul + 1));
        out[key] = text;
      }
    } else if (type === "iTXt") {
      const chunk = bytes.subarray(dataStart, dataEnd);
      const nul = chunk.indexOf(0);
      if (nul > 0 && nul + 3 <= chunk.length) {
        const key = latin1.decode(chunk.subarray(0, nul));
        const compFlag = chunk[nul + 1];
        let pos = nul + 3;
        const langEnd = chunk.indexOf(0, pos);
        if (langEnd >= 0) {
          pos = langEnd + 1;
          const transEnd = chunk.indexOf(0, pos);
          if (transEnd >= 0 && compFlag === 0) {
            out[key] = decoder.decode(chunk.subarray(transEnd + 1));
          }
        }
      }
    } else if (type === "IEND") {
      reachedIend = true;
      break;
    }
    offset = dataEnd + 4;
  }
  const parsed = {};
  for (const [key, value] of Object.entries(out)) {
    if (["prompt", "workflow", "prompt_palette", "prompt_palette_metadata"].includes(key)) {
      try { parsed[key] = JSON.parse(value); } catch { parsed[key] = value; }
    } else {
      parsed[key] = value;
    }
  }
  if (!reachedIend && bytes.length >= 524288) {
    Object.defineProperty(parsed, "__truncated", { value: true, enumerable: false });
  }
  return parsed;
}

function composeSourceParts(parts, processingMode = "") {
  const cleaned = parts.filter(part => typeof part === "string" && part.length > 0);
  if (!cleaned.length) return null;
  return cleaned.join(processingMode === "line by line" ? "\n" : " ");
}

function readSamplerConditioningText(graph, ref, visited = new Set()) {
  if (!graph || typeof graph !== "object" || !isLink(ref)) return null;
  const startId = String(ref[0]);
  const stack = [startId];
  while (stack.length && visited.size < 64) {
    const nid = stack.pop();
    if (visited.has(nid)) continue;
    visited.add(nid);
    const node = graph[nid];
    if (!node || typeof node !== "object") continue;
    const classType = String(node.class_type || "");
    const inputs = node.inputs && typeof node.inputs === "object" ? node.inputs : {};
    // Never read Prompt Palette's raw template text as a resolved prompt.
    if (classType === "PromptPaletteEditor" || classType === "PromptPaletteCombinatorial") {
      continue;
    }
    if (/CLIPTextEncode/i.test(classType)) {
      const multi = ["text_g", "text_l", "clip_l", "t5xxl"]
        .map(k => (typeof inputs[k] === "string" ? inputs[k].trim() : ""))
        .filter(Boolean);
      if (multi.length) return [...new Set(multi)].join("\n");
      if (typeof inputs.text === "string" && inputs.text.trim()) return inputs.text;
    }
    for (const key of ["conditioning", "conditioning_1", "conditioning_to", "positive", "negative", "text"]) {
      if (isLink(inputs[key])) stack.push(String(inputs[key][0]));
    }
  }
  return null;
}

function parseA1111Parameters(text) {
  if (typeof text !== "string" || !text.trim()) return {};
  const lines = text.trim().split(/\r?\n/);
  const result = {};
  let paramLineIndex = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/\b(Steps|Sampler|CFG scale|Seed|Model|Size):/i.test(lines[i])) {
      paramLineIndex = i;
      break;
    }
  }
  if (paramLineIndex >= 0) {
    const paramLine = lines.slice(paramLineIndex).join(" ");
    const pairs = paramLine.split(/,\s*(?=[A-Za-z0-9 _-]+:\s)/);
    for (const pair of pairs) {
      const idx = pair.indexOf(":");
      if (idx <= 0) continue;
      const k = pair.slice(0, idx).trim().toLowerCase();
      const v = pair.slice(idx + 1).trim();
      if (!v) continue;
      if (k === "steps") result.steps = Number(v) || v;
      else if (k === "sampler") result.sampler = v;
      else if (k === "schedule type" || k === "scheduler") result.scheduler = v;
      else if (k === "cfg scale" || k === "cfg") result.cfg = Number(v) || v;
      else if (k === "seed") result.samplerSeed = v;
      else if (k === "model") result.model = v;
      else if (k === "size") result.resolution = v.replace(/x/i, "×");
      else if (k === "denoising strength" || k === "denoise") result.denoise = Number(v) || v;
      else if (k === "clip skip") result.clipSkip = v;
    }
    const promptLines = lines.slice(0, paramLineIndex).join("\n");
    const negIdx = promptLines.indexOf("\nNegative prompt:");
    if (negIdx >= 0) {
      result.positive = cleanString(promptLines.slice(0, negIdx));
      result.negative = cleanString(promptLines.slice(negIdx + "\nNegative prompt:".length).trim());
    } else if (promptLines.startsWith("Negative prompt:")) {
      result.negative = cleanString(promptLines.slice("Negative prompt:".length).trim());
    } else {
      result.positive = cleanString(promptLines);
    }
  }
  return result;
}

function normalizeHistoryEntry(rawHistory, promptId) {
  if (!rawHistory || typeof rawHistory !== "object") return null;
  if (promptId && rawHistory[promptId] && typeof rawHistory[promptId] === "object") {
    return rawHistory[promptId];
  }
  if (Array.isArray(rawHistory.prompt) || rawHistory.outputs || rawHistory.status) {
    return rawHistory;
  }
  const keys = Object.keys(rawHistory);
  if (keys.length === 1 && rawHistory[keys[0]] && typeof rawHistory[keys[0]] === "object") {
    const candidate = rawHistory[keys[0]];
    if (Array.isArray(candidate.prompt) || candidate.outputs) return candidate;
  }
  return null;
}

function classifyNodeCategory(classType) {
  const name = String(classType || "");
  if (PROMPT_CLASSES.has(name) || /Prompt|Conditioning|TextEncode/i.test(name)) return "prompt";
  if (SAMPLER_CLASSES.has(name) || /Sampler|Scheduler|Guider|Noise|Guidance/i.test(name)) return "sampler";
  if (MODEL_LOADER_CLASSES.has(name) || /Loader|Checkpoint|UNET|CLIP|VAE|Lora/i.test(name)) return "model";
  return "other";
}

function summarizeNodeInputs(inputs) {
  if (!inputs || typeof inputs !== "object") return "";
  const parts = [];
  const priorityKeys = [
    "ckpt_name", "unet_name", "model_name", "lora_name", "clip_name", "clip_name1", "vae_name",
    "sampler_name", "scheduler", "steps", "cfg", "guidance", "denoise", "seed", "noise_seed",
    "width", "height", "text",
  ];
  for (const key of priorityKeys) {
    if (!(key in inputs)) continue;
    const val = inputs[key];
    if (!isScalar(val)) continue;
    const str = String(val).trim();
    if (!str) continue;
    const shortVal = str.length > 42 ? `${str.slice(0, 39)}…` : str;
    parts.push(`${key}: ${shortVal}`);
    if (parts.length >= 4) break;
  }
  return parts.join(" · ");
}

function asObject(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        return parsed && typeof parsed === "object" ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
  return value && typeof value === "object" ? value : null;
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

function formatAspectRatio(w, h) {
  const wn = Number(w), hn = Number(h);
  if (!Number.isFinite(wn) || !Number.isFinite(hn) || wn <= 0 || hn <= 0) return null;
  const g = gcd(wn, hn);
  const rw = Math.round(wn / g);
  const rh = Math.round(hn / g);
  if (rw <= 64 && rh <= 64) return `${rw}:${rh}`;
  return `${(wn / hn).toFixed(2)}:1`;
}

function stripBraceSyntax(text) {
  // Remove brace dynamic blocks when scanning for unconditional static <lora:...> tags.
  return String(text ?? "").replace(/\{[^{}]*\}/g, "");
}

export function extractGenerationMetadata(record = {}, extra = {}) {
  const safeRecord = record && typeof record === "object" ? record : {};
  const historyEntry = normalizeHistoryEntry(extra.historyEntry || safeRecord.history, safeRecord.prompt_id);
  const embedded = extra.embedded && typeof extra.embedded === "object" ? extra.embedded : {};
  const fileInfo = extra.fileInfo && typeof extra.fileInfo === "object" ? extra.fileInfo : null;

  const promptTuple = Array.isArray(historyEntry?.prompt) ? historyEntry.prompt : null;
  const promptGraph = (
    asObject(promptTuple && promptTuple[2])
    || asObject(embedded.prompt)
    || asObject(safeRecord.prompt_graph)
    || (safeRecord.prompt && typeof safeRecord.prompt === "object" && !Array.isArray(safeRecord.prompt) ? safeRecord.prompt : null)
  );

  const extraData = promptTuple && promptTuple[3] && typeof promptTuple[3] === "object" ? promptTuple[3] : {};
  const extraPnginfo = extraData.extra_pnginfo && typeof extraData.extra_pnginfo === "object" ? extraData.extra_pnginfo : {};
  const workflow = (
    asObject(extraPnginfo.workflow)
    || asObject(embedded.workflow)
    || asObject(safeRecord.workflow)
  );

  const a1111 = parseA1111Parameters(
    typeof embedded.parameters === "string" ? embedded.parameters
    : typeof safeRecord.parameters === "string" ? safeRecord.parameters : ""
  );

  const contexts = Array.isArray(safeRecord.contexts) ? safeRecord.contexts.filter(c => c && typeof c === "object") : [];
  const roleByNodeId = new Map();
  for (const ctx of contexts) {
    if (ctx.node_id != null && ctx.channel_role) {
      roleByNodeId.set(String(ctx.node_id), ctx.channel_role);
    }
  }

  const matchedPpKey = safeRecord.pp_node_id != null ? String(safeRecord.pp_node_id) : "";
  const outIdx = Number.isInteger(safeRecord.output_index) ? safeRecord.output_index : 0;
  const unwrapPaletteUi = (raw) => {
    const parsed = typeof raw === "string" ? asObject(raw) : raw;
    if (Array.isArray(parsed)) {
      if (parsed.length === 1) return asObject(parsed[0]);
      if (parsed[outIdx] && typeof parsed[outIdx] === "object") return asObject(parsed[outIdx]);
      if (parsed.length > 0) return asObject(parsed[0]);
      return null;
    }
    return parsed && typeof parsed === "object" ? parsed : null;
  };
  const collectPaletteCandidates = () => {
    const out = [];
    const negOut = [];
    const seen = new Set();
    const pushCandidate = (rawObj, target = out) => {
      const obj = unwrapPaletteUi(rawObj);
      if (!obj || typeof obj !== "object" || seen.has(obj)) return;
      seen.add(obj);
      target.push(obj);
    };
    const historyOutputs = historyEntry?.outputs && typeof historyEntry.outputs === "object" ? historyEntry.outputs : {};
    const histPaletteContainer = asObject(extraPnginfo.prompt_palette);
    const histPaletteNodes = histPaletteContainer?.nodes && typeof histPaletteContainer.nodes === "object"
      ? histPaletteContainer.nodes : {};
    const embPaletteContainer = asObject(embedded.prompt_palette);
    const embPaletteNodes = embPaletteContainer?.nodes && typeof embPaletteContainer.nodes === "object"
      ? embPaletteContainer.nodes : {};

    // 1. Exact matched Prompt Palette node first
    if (matchedPpKey) {
      pushCandidate(historyOutputs[matchedPpKey]?.prompt_palette);
      pushCandidate(histPaletteNodes[matchedPpKey]);
      pushCandidate(embPaletteNodes[matchedPpKey]);
    }
    // 2. Context node IDs (route dedicated negative nodes separately)
    for (const ctx of contexts) {
      if (ctx.node_id == null) continue;
      const cid = String(ctx.node_id);
      const target = ctx.channel_role === "negative" ? negOut : out;
      pushCandidate(historyOutputs[cid]?.prompt_palette, target);
      pushCandidate(histPaletteNodes[cid], target);
      pushCandidate(embPaletteNodes[cid], target);
    }
    // 3. Primary / single-node metadata from history or image chunks
    pushCandidate(extraPnginfo.prompt_palette_metadata);
    pushCandidate(histPaletteContainer?.primary);
    pushCandidate(embedded.prompt_palette_metadata);
    pushCandidate(embPaletteContainer?.primary);
    // 4. Any remaining nodes in palette containers or history.outputs
    for (const [nid, nodeMeta] of Object.entries(histPaletteNodes)) {
      pushCandidate(nodeMeta, roleByNodeId.get(nid) === "negative" ? negOut : out);
    }
    for (const [nid, nodeMeta] of Object.entries(embPaletteNodes)) {
      pushCandidate(nodeMeta, roleByNodeId.get(nid) === "negative" ? negOut : out);
    }
    for (const [nid, o] of Object.entries(historyOutputs)) {
      if (o?.prompt_palette) pushCandidate(o.prompt_palette, roleByNodeId.get(nid) === "negative" ? negOut : out);
    }
    // 5. Fallback to workflow node properties (survives ComfyUI restarts / stripped chunks)
    if (workflow && Array.isArray(workflow.nodes)) {
      for (const wn of workflow.nodes) {
        if (!wn || typeof wn !== "object" || wn.id == null) continue;
        const nid = String(wn.id);
        const props = wn.properties && typeof wn.properties === "object" ? wn.properties : null;
        if (!props) continue;
        const target = roleByNodeId.get(nid) === "negative" ? negOut : out;
        if (props.prompt_palette_last_result && typeof props.prompt_palette_last_result === "object") {
          pushCandidate(props.prompt_palette_last_result, target);
        } else if (
          typeof props.prompt_palette_resolved_prompt === "string"
          || typeof props.prompt_palette_source_text === "string"
        ) {
          pushCandidate({
            positive_prompt: props.prompt_palette_resolved_prompt,
            negative_prompt: props.prompt_palette_resolved_negative_prompt,
            source_text: props.prompt_palette_source_text,
            source_prompt: props.prompt_palette_source_text,
          }, target);
        }
      }
    }
    return { paletteSources: out, negativePaletteSources: negOut };
  };
  const { paletteSources, negativePaletteSources } = collectPaletteCandidates();

  // Prompts extraction: always preserve raw input vs final resolved separately.
  let resolvedPositive = cleanString(safeRecord.resolved_positive);
  let resolvedNegative = cleanString(safeRecord.resolved_negative);
  let encodedPositive = null;
  let encodedNegative = null;
  let authoredPositive = cleanString(safeRecord.authored_positive);
  let authoredNegative = cleanString(safeRecord.authored_negative);
  let rawInputBody = null;
  let rawNegativeBody = null;
  let promptPrefix = null;
  let promptSuffix = null;
  let negativePrefix = null;
  let negativeSuffix = null;
  let enhancerOverride = null;
  let workspaceFields = null;
  let spatialLoraPlan = null;

  for (const ctx of contexts) {
    const role = ctx.channel_role || "positive";
    const ref = ctx.refinement && typeof ctx.refinement === "object" ? ctx.refinement : {};
    if (ref.spatial_lora_plan && typeof ref.spatial_lora_plan === "object" && !spatialLoraPlan) {
      spatialLoraPlan = ref.spatial_lora_plan;
    }
    if (ref.workspace_fields && typeof ref.workspace_fields === "object" && !workspaceFields) {
      workspaceFields = ref.workspace_fields;
    }
    if (role === "negative") {
      if (!resolvedNegative) {
        resolvedNegative = cleanString(ctx.resolved_prompt) || cleanString(ref.positive_prompt) || cleanString(ref.negative_prompt);
      }
      if (!encodedNegative) encodedNegative = cleanString(ref.encoded_prompt) || cleanString(ref.encoded_negative_prompt);
      if (!rawNegativeBody) {
        rawNegativeBody = cleanString(ctx.authored_positive) || cleanString(ref.source_text) || cleanString(ctx.authored_negative);
      }
      if (!authoredNegative) {
        authoredNegative = cleanString(ref.source_prompt) || cleanString(ctx.authored_positive) || cleanString(ref.source_text);
      }
      if (!negativePrefix) negativePrefix = cleanString(ref.prompt_prefix);
      if (!negativeSuffix) negativeSuffix = cleanString(ref.prompt_suffix);
      continue;
    }

    if (!resolvedPositive) {
      resolvedPositive = cleanString(ctx.resolved_prompt) || cleanString(ref.positive_prompt);
    }
    if (!resolvedNegative && (role === "both" || safeRecord.provenance === "verified")) {
      resolvedNegative = cleanString(ref.negative_prompt);
    }
    if (!encodedPositive) encodedPositive = cleanString(ref.encoded_prompt);
    if (!encodedNegative && (role === "both" || safeRecord.provenance === "verified")) {
      encodedNegative = cleanString(ref.encoded_negative_prompt);
    }
    if (!rawInputBody) {
      rawInputBody = cleanString(ctx.authored_positive) || cleanString(ref.source_text);
    }
    if (!rawNegativeBody) {
      rawNegativeBody = cleanString(ctx.authored_negative) || cleanString(ref.source_negative_text);
    }
    if (!authoredPositive) {
      authoredPositive = cleanString(ref.source_prompt) || cleanString(ctx.authored_positive) || cleanString(ref.source_text);
    }
    if (!authoredNegative) {
      authoredNegative = cleanString(ref.source_negative_prompt) || cleanString(ctx.authored_negative) || cleanString(ref.source_negative_text);
    }
    if (!promptPrefix) promptPrefix = cleanString(ref.prompt_prefix);
    if (!promptSuffix) promptSuffix = cleanString(ref.prompt_suffix);
    if (!negativePrefix) negativePrefix = cleanString(ref.negative_prefix);
    if (!negativeSuffix) negativeSuffix = cleanString(ref.negative_suffix);
    if (!enhancerOverride) enhancerOverride = cleanString(ref.enhancer_override);
  }

  let anyMultiBatch = false;
  let batchCount = null;
  for (const pal of paletteSources) {
    const singleBatchItem = pal.batch && Array.isArray(pal.prompts) && pal.prompts.length === 1 && pal.prompts[0] && typeof pal.prompts[0] === "object"
      ? pal.prompts[0]
      : null;
    if (pal.batch && !singleBatchItem) {
      anyMultiBatch = true;
      if (Number.isFinite(Number(pal.count)) && batchCount == null) batchCount = Number(pal.count);
    }
    const sourceObj = singleBatchItem || (!pal.batch ? pal : null);
    if (sourceObj) {
      if (!resolvedPositive) {
        resolvedPositive = cleanString(sourceObj.resolved_prompt) || cleanString(sourceObj.positive_prompt) || cleanString(sourceObj.prompt);
      }
      if (!resolvedNegative) {
        resolvedNegative = cleanString(sourceObj.resolved_negative_prompt) || cleanString(sourceObj.negative_prompt);
      }
      if (!encodedPositive) encodedPositive = cleanString(sourceObj.encoded_prompt);
      if (!encodedNegative) encodedNegative = cleanString(sourceObj.encoded_negative_prompt);
      if (!spatialLoraPlan && sourceObj.spatial_lora_plan && typeof sourceObj.spatial_lora_plan === "object") {
        spatialLoraPlan = sourceObj.spatial_lora_plan;
      }
      if (!workspaceFields && sourceObj.workspace_fields && typeof sourceObj.workspace_fields === "object") {
        workspaceFields = sourceObj.workspace_fields;
      }
    }
    if (!authoredPositive) {
      authoredPositive = cleanString(pal.source_prompt) || cleanString(pal.raw_prompt) || cleanString(pal.source_text);
    }
    if (!authoredNegative) {
      authoredNegative = cleanString(pal.source_negative_prompt) || cleanString(pal.source_negative_text);
    }
    if (!rawInputBody) rawInputBody = cleanString(pal.source_text);
    if (!rawNegativeBody) rawNegativeBody = cleanString(pal.source_negative_text);
    if (!promptPrefix) promptPrefix = cleanString(pal.prompt_prefix);
    if (!promptSuffix) promptSuffix = cleanString(pal.prompt_suffix);
    if (!negativePrefix) negativePrefix = cleanString(pal.negative_prefix);
    if (!negativeSuffix) negativeSuffix = cleanString(pal.negative_suffix);
    if (!enhancerOverride) enhancerOverride = cleanString(pal.enhancer_override);
  }
  for (const negPal of negativePaletteSources) {
    const singleBatchItem = negPal.batch && Array.isArray(negPal.prompts) && negPal.prompts.length === 1 && negPal.prompts[0] && typeof negPal.prompts[0] === "object"
      ? negPal.prompts[0]
      : null;
    const sourceObj = singleBatchItem || (!negPal.batch ? negPal : null);
    if (sourceObj && !resolvedNegative) {
      resolvedNegative = cleanString(sourceObj.resolved_prompt) || cleanString(sourceObj.positive_prompt) || cleanString(sourceObj.negative_prompt);
    }
    if (sourceObj && !encodedNegative) {
      encodedNegative = cleanString(sourceObj.encoded_prompt) || cleanString(sourceObj.encoded_negative_prompt);
    }
    if (!authoredNegative) {
      authoredNegative = cleanString(negPal.source_prompt) || cleanString(negPal.raw_prompt) || cleanString(negPal.source_text);
    }
    if (!rawNegativeBody) rawNegativeBody = cleanString(negPal.source_text);
    if (!negativePrefix) negativePrefix = cleanString(negPal.prompt_prefix);
    if (!negativeSuffix) negativeSuffix = cleanString(negPal.prompt_suffix);
  }
  if (!anyMultiBatch) {
    if (!resolvedPositive) {
      resolvedPositive = cleanString(extraPnginfo.resolved_prompt) || cleanString(extraPnginfo.positive_prompt)
        || cleanString(embedded.resolved_prompt) || cleanString(embedded.positive_prompt);
    }
    if (!resolvedNegative) {
      resolvedNegative = cleanString(extraPnginfo.negative_prompt) || cleanString(embedded.negative_prompt);
    }
  }
  if (!authoredPositive) {
    authoredPositive = cleanString(extraPnginfo.raw_prompt) || cleanString(extraPnginfo.prompt_source)
      || cleanString(embedded.raw_prompt) || cleanString(embedded.prompt_source);
  }
  if (!authoredNegative) {
    authoredNegative = cleanString(extraPnginfo.negative_prompt_source) || cleanString(embedded.negative_prompt_source);
  }

  // Wildcards, branch/wildcard selections, variables, and LoRAs
  const wildcardSet = new Set();
  for (const w of Array.isArray(safeRecord.wildcards_used) ? safeRecord.wildcards_used : []) {
    if (typeof w === "string" && w.trim()) wildcardSet.add(w.trim());
  }
  for (const pal of paletteSources) {
    for (const w of Array.isArray(pal.wildcards_used) ? pal.wildcards_used : []) {
      if (typeof w === "string" && w.trim()) wildcardSet.add(w.trim());
    }
  }

  const selections = [];
  const seenSelections = new Set();
  const pushSelection = (item) => {
    if (!item || typeof item !== "object" || !item.kind) return;
    const sig = JSON.stringify(item);
    if (seenSelections.has(sig)) return;
    seenSelections.add(sig);
    selections.push(item);
    if (item.kind === "wildcard" && typeof item.name === "string" && item.name.trim()) {
      wildcardSet.add(item.name.trim());
    }
  };

  const variables = {};
  const collectVariables = (obj) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof k === "string" && k && v != null && !(k in variables)) {
        variables[k] = String(v);
      }
    }
  };

  const loras = [];
  const loraIndexByKey = new Map();
  const effectiveLoraStrengths = (item) => {
    const status = String(item.status || "applied");
    const useEffective = status === "loaded" || status === "disabled";
    const sm = useEffective
      ? (item.effective_model_strength ?? item.model_strength ?? 1)
      : (item.model_strength ?? item.effective_model_strength ?? 1);
    const sc = useEffective
      ? (item.effective_clip_strength ?? item.clip_strength ?? sm)
      : (item.clip_strength ?? item.effective_clip_strength ?? sm);
    return { sm, sc, status };
  };
  const addLora = (name, modelStrength = 1, clipStrength = modelStrength, status = "applied", extraLora = {}) => {
    if (typeof name !== "string" || !name.trim()) return;
    const cleanName = name.trim();
    const sm = Number.isFinite(Number(modelStrength)) ? Number(modelStrength) : 1;
    const sc = Number.isFinite(Number(clipStrength)) ? Number(clipStrength) : sm;
    const filename = typeof extraLora.filename === "string" && extraLora.filename.trim() ? extraLora.filename.trim() : null;
    const normId = normalizeLoraLookupKey(filename || cleanName) || cleanName.toLowerCase();
    const key = `${normId}|${sm}|${sc}`;
    const source = typeof extraLora.source === "string" && extraLora.source ? extraLora.source : (status === "graph" ? "graph" : "positive");
    const authoredModelStrength = Number.isFinite(Number(extraLora.authoredModelStrength)) && Number(extraLora.authoredModelStrength) !== sm
      ? Number(extraLora.authoredModelStrength)
      : null;
    const authoredClipStrength = Number.isFinite(Number(extraLora.authoredClipStrength)) && Number(extraLora.authoredClipStrength) !== sc
      ? Number(extraLora.authoredClipStrength)
      : null;

    let existingIdx = loraIndexByKey.get(key);
    if (existingIdx === undefined) {
      const stem = normId.split("/").pop();
      existingIdx = loras.findIndex(item => {
        if (Math.abs(item.modelStrength - sm) >= 1e-4 || Math.abs(item.clipStrength - sc) >= 1e-4) return false;
        const itemKey = normalizeLoraLookupKey(item.filename || item.name);
        return itemKey === normId || (itemKey.includes("/") !== normId.includes("/") && itemKey.split("/").pop() === stem);
      });
    }
    if (existingIdx !== undefined && existingIdx >= 0) {
      const existing = loras[existingIdx];
      if (!existing.filename && filename) existing.filename = filename;
      if (["applied", "text_only", "external", "authored"].includes(existing.status) && status && !["applied", "text_only", "external", "authored"].includes(status)) {
        existing.status = status;
      }
      if (existing.authoredModelStrength == null && authoredModelStrength != null) existing.authoredModelStrength = authoredModelStrength;
      if (existing.authoredClipStrength == null && authoredClipStrength != null) existing.authoredClipStrength = authoredClipStrength;
      if (extraLora.spatial && !existing.spatial) {
        Object.assign(existing, {
          spatial: true,
          boxIndex: extraLora.boxIndex ?? existing.boxIndex ?? null,
          boxRole: extraLora.boxRole ?? existing.boxRole ?? null,
          feather: extraLora.feather ?? existing.feather ?? null,
          startPercent: extraLora.startPercent ?? existing.startPercent ?? null,
          endPercent: extraLora.endPercent ?? existing.endPercent ?? null,
          denoise: extraLora.denoise ?? existing.denoise ?? null,
          isolationMode: extraLora.isolationMode ?? existing.isolationMode ?? null,
        });
      }
      return;
    }
    loraIndexByKey.set(key, loras.length);
    loras.push({
      name: cleanName,
      filename,
      modelStrength: sm,
      clipStrength: sc,
      authoredModelStrength,
      authoredClipStrength,
      source,
      status: status || "applied",
      spatial: Boolean(extraLora.spatial),
      boxIndex: extraLora.boxIndex ?? null,
      boxRole: extraLora.boxRole ?? null,
      feather: extraLora.feather ?? null,
      startPercent: extraLora.startPercent ?? null,
      endPercent: extraLora.endPercent ?? null,
      denoise: extraLora.denoise ?? null,
      isolationMode: extraLora.isolationMode ?? null,
      dynamicSelection: null,
    });
  };

  let loraMode = null;
  let processingMode = null;
  let clipTokenCount = null;
  let usedEnhancer = false;
  let positiveAntonyms = false;

  for (const ctx of contexts) {
    for (const w of Array.isArray(ctx.wildcards_used) ? ctx.wildcards_used : []) {
      if (typeof w === "string" && w.trim()) wildcardSet.add(w.trim());
    }
    const ref = ctx.refinement && typeof ctx.refinement === "object" ? ctx.refinement : {};
    if (typeof ref.lora_mode === "string" && !loraMode) loraMode = ref.lora_mode;
    if (typeof ref.processing_mode === "string" && !processingMode) processingMode = ref.processing_mode;
    if (typeof ref.clip_token_count === "number" && ref.clip_token_count >= 0 && clipTokenCount == null) clipTokenCount = ref.clip_token_count;
    if (ref.used_enhancer === true) usedEnhancer = true;
    if (ref.positive_antonyms === true) positiveAntonyms = true;
    collectVariables(ref.variables);
    for (const sel of Array.isArray(ref.branch_selections) ? ref.branch_selections : []) {
      pushSelection(sel);
    }
    const refLoras = ref.loras;
    if (Array.isArray(refLoras)) {
      for (const item of refLoras) {
        if (item && typeof item.name === "string") {
          const { sm, sc, status } = effectiveLoraStrengths(item);
          addLora(
            item.name,
            sm,
            sc,
            status,
            {
              filename: item.filename,
              source: item.source || (ctx.channel_role === "negative" ? "negative" : "positive"),
              authoredModelStrength: item.model_strength,
              authoredClipStrength: item.clip_strength,
              spatial: Boolean(item.spatial || String(item.source || "").startsWith("spatial_box_")),
              feather: item.feather,
              startPercent: item.start_percent,
              endPercent: item.end_percent,
              denoise: item.denoise,
            }
          );
        }
      }
    }
  }

  for (const pal of [...paletteSources, ...negativePaletteSources]) {
    const isNegPal = negativePaletteSources.includes(pal);
    const singleBatchItem = pal.batch && Array.isArray(pal.prompts) && pal.prompts.length === 1 && pal.prompts[0] && typeof pal.prompts[0] === "object"
      ? pal.prompts[0]
      : null;
    if (!isNegPal) {
      if (typeof pal.lora_mode === "string" && !loraMode) loraMode = pal.lora_mode;
      if (typeof pal.processing_mode === "string" && !processingMode) processingMode = pal.processing_mode;
      if (typeof pal.clip_token_count === "number" && pal.clip_token_count >= 0 && clipTokenCount == null) {
        clipTokenCount = pal.clip_token_count;
      }
      if (pal.used_enhancer === true) usedEnhancer = true;
      if (pal.positive_antonyms === true) positiveAntonyms = true;
    }
    for (const w of Array.isArray(pal.wildcards_used) ? pal.wildcards_used : []) {
      if (typeof w === "string" && w.trim()) wildcardSet.add(w.trim());
    }
    collectVariables(pal.variables);
    for (const sel of Array.isArray(pal.branch_selections) ? pal.branch_selections : []) {
      pushSelection(sel);
    }
    const palLoras = singleBatchItem?.loras || (!pal.batch ? pal.loras : null);
    if (Array.isArray(palLoras)) {
      for (const item of palLoras) {
        if (item && typeof item.name === "string") {
          const { sm, sc, status } = effectiveLoraStrengths(item);
          addLora(
            item.name,
            sm,
            sc,
            status,
            {
              filename: item.filename,
              source: item.source || (isNegPal ? "negative" : "positive"),
              authoredModelStrength: item.model_strength,
              authoredClipStrength: item.clip_strength,
              spatial: Boolean(item.spatial || String(item.source || "").startsWith("spatial_box_")),
              feather: item.feather,
              startPercent: item.start_percent,
              endPercent: item.end_percent,
              denoise: item.denoise,
            }
          );
        }
      }
    }
  }

  if (spatialLoraPlan && Array.isArray(spatialLoraPlan.items)) {
    for (const sp of spatialLoraPlan.items) {
      if (!sp || typeof sp.lora_name !== "string") continue;
      addLora(sp.lora_name, sp.strength_model ?? 1, sp.strength_clip ?? sp.strength_model ?? 1, "loaded", {
        source: `spatial_box_${(Number(sp.index) || 0) + 1}`,
        spatial: true,
        boxIndex: (Number(sp.index) || 0) + 1,
        boxRole: sp.role || null,
        feather: sp.feather ?? null,
        startPercent: sp.start_percent ?? null,
        endPercent: sp.end_percent ?? null,
        denoise: sp.denoise ?? null,
        isolationMode: spatialLoraPlan.isolation_mode || null,
      });
    }
  }

  // Parameters from record / direct fields first
  const ctxWithSeed = contexts.find(c => c.seed_text != null || c.seed != null);
  const palWithSeed = paletteSources.find(p => p.seed != null && !p.batch);
  const paletteSeed = cleanScalarText(
    safeRecord.effective_seed_text ?? safeRecord.effective_seed ?? ctxWithSeed?.seed_text ?? ctxWithSeed?.seed ?? palWithSeed?.seed
  );

  let samplerSeed = cleanScalarText(safeRecord.sampler_seed ?? safeRecord.noise_seed ?? a1111.samplerSeed);
  let sampler = cleanScalarText(safeRecord.sampler ?? safeRecord.sampler_name ?? a1111.sampler);
  let scheduler = cleanScalarText(safeRecord.scheduler ?? a1111.scheduler);
  let cfg = cleanScalarText(safeRecord.cfg ?? safeRecord.cfg_scale ?? a1111.cfg);
  let guidance = cleanScalarText(safeRecord.guidance);
  let steps = cleanScalarText(safeRecord.steps ?? a1111.steps);
  let denoise = cleanScalarText(safeRecord.denoise ?? safeRecord.denoising_strength ?? a1111.denoise);
  let model = cleanScalarText(safeRecord.model ?? safeRecord.checkpoint ?? safeRecord.ckpt_name ?? safeRecord.unet_name ?? a1111.model);
  let clip = cleanScalarText(safeRecord.clip ?? safeRecord.clip_name);
  let vae = cleanScalarText(safeRecord.vae ?? safeRecord.vae_name);
  let width = cleanScalarText(safeRecord.width);
  let height = cleanScalarText(safeRecord.height);
  let resolution = cleanScalarText(safeRecord.resolution ?? a1111.resolution);
  let batchSize = cleanScalarText(safeRecord.batch_size);
  const extraParams = [];
  const seenExtraKeys = new Set();
  const pushExtraParam = (key, label, rawVal) => {
    const val = cleanScalarText(rawVal);
    if (val === null || seenExtraKeys.has(key)) return;
    seenExtraKeys.add(key);
    extraParams.push({ key, label, value: val, copyValue: val });
  };

  // Traverse promptGraph if available (upstream nodes first, then remaining nodes for virtual-link/GetNode graphs)
  const { upstreamIds, allIds } = collectOrderedGraphNodes(promptGraph, safeRecord.output_node_id);
  const upstreamSet = new Set(upstreamIds);
  const upstreamHasModelLoader = upstreamIds.some(id => {
    const ct = String(promptGraph?.[id]?.class_type || "");
    return MODEL_LOADER_CLASSES.has(ct) || /Checkpoint|UNET|DiffusionModel|Lora/i.test(ct);
  });

  for (const nid of allIds) {
    const node = promptGraph[nid];
    if (!node || typeof node !== "object") continue;
    const isUpstream = !upstreamSet.size || upstreamSet.has(nid);
    const classType = String(node.class_type || "");
    const inputs = node.inputs && typeof node.inputs === "object" ? node.inputs : {};

    if ((classType === "PromptPaletteEditor" || classType === "PromptPaletteCombinatorial") && (!matchedPpKey || nid === matchedPpKey || contexts.length <= 1 || roleByNodeId.has(nid))) {
      const nodeRole = roleByNodeId.get(nid) || "";
      if (!processingMode && typeof inputs.processing_mode === "string") {
        processingMode = inputs.processing_mode;
      }
      if (!loraMode && typeof inputs.lora_mode === "string") {
        loraMode = inputs.lora_mode;
      }
      if (nodeRole === "negative") {
        if (!rawNegativeBody && typeof inputs.text === "string") {
          rawNegativeBody = cleanString(inputs.text);
        }
        if (!authoredNegative && typeof inputs.text === "string") {
          authoredNegative = composeSourceParts(
            [inputs.prompt_prefix, inputs.text, inputs.prompt_suffix],
            typeof inputs.processing_mode === "string" ? inputs.processing_mode : ""
          );
        }
        if (!negativePrefix && typeof inputs.prompt_prefix === "string") negativePrefix = cleanString(inputs.prompt_prefix);
        if (!negativeSuffix && typeof inputs.prompt_suffix === "string") negativeSuffix = cleanString(inputs.prompt_suffix);
      } else {
        if (!rawInputBody && typeof inputs.text === "string") {
          rawInputBody = cleanString(inputs.text);
        }
        if (!rawNegativeBody && typeof inputs.negative_text === "string") {
          rawNegativeBody = cleanString(inputs.negative_text);
        }
        if (!authoredPositive && typeof inputs.text === "string") {
          authoredPositive = composeSourceParts(
            [inputs.prompt_prefix, inputs.text, inputs.prompt_suffix],
            typeof inputs.processing_mode === "string" ? inputs.processing_mode : ""
          );
        }
        if (!authoredNegative && typeof inputs.negative_text === "string") {
          authoredNegative = composeSourceParts(
            [inputs.negative_prefix, inputs.negative_text, inputs.negative_suffix],
            typeof inputs.processing_mode === "string" ? inputs.processing_mode : ""
          );
        }
        if (!promptPrefix && typeof inputs.prompt_prefix === "string") promptPrefix = cleanString(inputs.prompt_prefix);
        if (!promptSuffix && typeof inputs.prompt_suffix === "string") promptSuffix = cleanString(inputs.prompt_suffix);
        if (!negativePrefix && typeof inputs.negative_prefix === "string") negativePrefix = cleanString(inputs.negative_prefix);
        if (!negativeSuffix && typeof inputs.negative_suffix === "string") negativeSuffix = cleanString(inputs.negative_suffix);
        if (!enhancerOverride && typeof inputs.enhancer_override === "string") enhancerOverride = cleanString(inputs.enhancer_override);
      }
    }

    if (SAMPLER_CLASSES.has(classType) || /Sampler|Scheduler|Guider|Noise|Guidance/i.test(classType)) {
      if (!sampler) sampler = cleanScalarText(resolveInputValue(promptGraph, inputs, ["sampler_name", "sampler"]));
      if (!scheduler) scheduler = cleanScalarText(resolveInputValue(promptGraph, inputs, ["scheduler"]));
      if (!steps) steps = cleanScalarText(resolveInputValue(promptGraph, inputs, ["steps"]));
      if (!cfg) cfg = cleanScalarText(resolveInputValue(promptGraph, inputs, ["cfg", "cfg_scale"]));
      if (!guidance) guidance = cleanScalarText(resolveInputValue(promptGraph, inputs, ["guidance"]));
      if (!denoise) denoise = cleanScalarText(resolveInputValue(promptGraph, inputs, ["denoise"]));
      if (!samplerSeed) samplerSeed = cleanScalarText(resolveInputValue(promptGraph, inputs, ["seed", "noise_seed"]));
      if (!resolvedPositive && isLink(inputs.positive)) {
        resolvedPositive = cleanString(readSamplerConditioningText(promptGraph, inputs.positive));
      }
      if (!resolvedNegative && isLink(inputs.negative)) {
        resolvedNegative = cleanString(readSamplerConditioningText(promptGraph, inputs.negative));
      }
      if (inputs.start_at_step != null) pushExtraParam("start_at_step", "Start step", resolveInputValue(promptGraph, inputs, "start_at_step"));
      if (inputs.end_at_step != null) pushExtraParam("end_at_step", "End step", resolveInputValue(promptGraph, inputs, "end_at_step"));
      if (inputs.max_shift != null) pushExtraParam("max_shift", "Max shift", resolveInputValue(promptGraph, inputs, "max_shift"));
      if (inputs.base_shift != null) pushExtraParam("base_shift", "Base shift", resolveInputValue(promptGraph, inputs, "base_shift"));
      if (inputs.shift != null) pushExtraParam("shift", "Shift", resolveInputValue(promptGraph, inputs, "shift"));
      if (inputs.add_noise != null && inputs.add_noise !== "enable" && inputs.add_noise !== true) {
        pushExtraParam("add_noise", "Add noise", resolveInputValue(promptGraph, inputs, "add_noise"));
      }
      if (inputs.return_with_leftover_noise === "enable" || inputs.return_with_leftover_noise === true) {
        pushExtraParam("leftover_noise", "Leftover noise", resolveInputValue(promptGraph, inputs, "return_with_leftover_noise"));
      }
    }

    if ((MODEL_LOADER_CLASSES.has(classType) || /Loader|Checkpoint|UNET|DiffusionModel|Lora/i.test(classType)) && !/Upscale/i.test(classType)) {
      if (!model) {
        model = cleanScalarText(resolveInputValue(promptGraph, inputs, ["ckpt_name", "unet_name", "model_name", "diffusion_model", "model_path"]));
      }
      if (!clip) {
        const c1 = cleanScalarText(resolveInputValue(promptGraph, inputs, ["clip_name", "clip_name1"]));
        const c2 = cleanScalarText(resolveInputValue(promptGraph, inputs, ["clip_name2"]));
        const c3 = cleanScalarText(resolveInputValue(promptGraph, inputs, ["clip_name3"]));
        const c4 = cleanScalarText(resolveInputValue(promptGraph, inputs, ["clip_name4"]));
        const clips = [c1, c2, c3, c4].filter(Boolean);
        if (clips.length) clip = clips.join(" + ");
      }
      if (!vae) {
        vae = cleanScalarText(resolveInputValue(promptGraph, inputs, ["vae_name"]));
      }
      if ((isUpstream || !upstreamHasModelLoader) && (/LoraLoader/i.test(classType) || /Lora/i.test(classType))) {
        const loraNameVal = resolveInputValue(promptGraph, inputs, ["lora_name", "lora", "lora_path"]);
        if (typeof loraNameVal === "string" && loraNameVal.trim() && loraNameVal !== "None") {
          const sm = resolveInputValue(promptGraph, inputs, ["strength_model", "strength"]);
          const sc = resolveInputValue(promptGraph, inputs, ["strength_clip", "strength_model", "strength"]);
          addLora(loraNameVal, sm ?? 1, sc ?? sm ?? 1, "graph");
        }
        // Multi-LoRA loaders (e.g. rgthree Power Lora Loader, LoraLoaderStack, CR LoRA Stack)
        for (const [k, v] of Object.entries(inputs)) {
          if (/^lora_\d+$/i.test(k) && v && typeof v === "object" && !Array.isArray(v)) {
            if (v.on !== false && typeof v.lora === "string" && v.lora.trim() && v.lora !== "None") {
              const sm = v.strength ?? 1;
              const sc = v.strengthTwo ?? sm;
              addLora(v.lora, sm, sc, "graph");
            }
          }
          const stackMatch = /^lora_name_(\d+)$/i.exec(k);
          if (stackMatch && typeof v === "string" && v.trim() && v !== "None") {
            const idx = stackMatch[1];
            const sw = inputs[`switch_${idx}`];
            if (sw === false || String(sw || "").toLowerCase() === "off") continue;
            const sm = resolveInputValue(promptGraph, inputs, [`strength_model_${idx}`, `model_weight_${idx}`, `lora_wt_${idx}`, `lora_strength_${idx}`, `strength_${idx}`]);
            const sc = resolveInputValue(promptGraph, inputs, [`strength_clip_${idx}`, `clip_weight_${idx}`, `strength_model_${idx}`, `model_weight_${idx}`, `lora_wt_${idx}`, `lora_strength_${idx}`, `strength_${idx}`]);
            addLora(v, sm ?? 1, sc ?? sm ?? 1, "graph");
          }
        }
      }
      if (inputs.weight_dtype != null && inputs.weight_dtype !== "default") {
        pushExtraParam("weight_dtype", "Weight dtype", resolveInputValue(promptGraph, inputs, "weight_dtype"));
      }
    }

    if (classType === "CLIPSetLastLayer" && inputs.stop_at_clip_layer != null) {
      pushExtraParam("clip_skip", "CLIP skip", resolveInputValue(promptGraph, inputs, "stop_at_clip_layer"));
    }
    if (classType === "UpscaleModelLoader" && isScalar(inputs.model_name)) {
      pushExtraParam("upscaler", "Upscaler", resolveInputValue(promptGraph, inputs, "model_name"));
    }
    if (/ImageScaleBy/i.test(classType) && inputs.scale_by != null) {
      const scaleVal = resolveInputValue(promptGraph, inputs, "scale_by");
      const methodVal = resolveInputValue(promptGraph, inputs, "upscale_method");
      if (scaleVal != null) {
        pushExtraParam("upscale", "Upscale", methodVal ? `${scaleVal}× (${methodVal})` : `${scaleVal}×`);
      }
    }
    if (/ControlNetLoader/i.test(classType) && isScalar(inputs.control_net_name)) {
      pushExtraParam("controlnet", "ControlNet", resolveInputValue(promptGraph, inputs, "control_net_name"));
    }
    if (/ControlNetApply/i.test(classType) && inputs.strength != null) {
      pushExtraParam("controlnet_strength", "ControlNet str", resolveInputValue(promptGraph, inputs, "strength"));
    }

    if (/Empty.*Latent/i.test(classType) || classType === "PromptPaletteResolutionSelector" || (inputs.width != null && inputs.height != null && inputs.batch_size != null)) {
      if (!width) width = cleanScalarText(resolveInputValue(promptGraph, inputs, "width"));
      if (!height) height = cleanScalarText(resolveInputValue(promptGraph, inputs, "height"));
      if (!batchSize) batchSize = cleanScalarText(resolveInputValue(promptGraph, inputs, "batch_size"));
      if (inputs.length != null) pushExtraParam("length", "Frames / length", resolveInputValue(promptGraph, inputs, "length"));
      if (classType === "PromptPaletteResolutionSelector" && inputs.model_profile != null) {
        pushExtraParam("latent_profile", "Latent profile", resolveInputValue(promptGraph, inputs, "model_profile"));
      }
    }
  }

  // Fallback to workflow.nodes widgets_values if promptGraph was not present
  const workflowNodesById = new Map();
  if (workflow && Array.isArray(workflow.nodes)) {
    for (const wn of workflow.nodes) {
      if (!wn || typeof wn !== "object" || wn.id == null) continue;
      workflowNodesById.set(String(wn.id), wn);
      if (!promptGraph) {
        const wType = String(wn.type || "");
        const wVals = Array.isArray(wn.widgets_values) ? wn.widgets_values : [];
        if ((wType === "KSampler" || wType === "KSamplerAdvanced") && wVals.length >= 6) {
          const isAdv = wType === "KSamplerAdvanced";
          const sSeed = isAdv ? wVals[1] : wVals[0];
          const sSteps = isAdv ? wVals[3] : wVals[2];
          const sCfg = isAdv ? wVals[4] : wVals[3];
          const sSampler = isAdv ? wVals[5] : wVals[4];
          const sScheduler = isAdv ? wVals[6] : wVals[5];
          const sDenoise = isAdv ? null : wVals[6];
          if (!samplerSeed) samplerSeed = cleanScalarText(sSeed);
          if (!steps) steps = cleanScalarText(sSteps);
          if (!cfg) cfg = cleanScalarText(sCfg);
          if (!sampler) sampler = cleanScalarText(sSampler);
          if (!scheduler) scheduler = cleanScalarText(sScheduler);
          if (!denoise && sDenoise != null) denoise = cleanScalarText(sDenoise);
        } else if (/CheckpointLoader|UNETLoader/i.test(wType) && wVals.length >= 1 && !model) {
          model = cleanScalarText(wVals[0]);
        } else if (/Empty.*Latent/i.test(wType) && wVals.length >= 2) {
          if (!width) width = cleanScalarText(wVals[0]);
          if (!height) height = cleanScalarText(wVals[1]);
          if (!batchSize && wVals[2] != null) batchSize = cleanScalarText(wVals[2]);
        }
      }
    }
  }

  if (!width && (extra.dimensions?.width || embedded.width || fileInfo?.width)) {
    width = cleanScalarText(extra.dimensions?.width ?? embedded.width ?? fileInfo?.width);
  }
  if (!height && (extra.dimensions?.height || embedded.height || fileInfo?.height)) {
    height = cleanScalarText(extra.dimensions?.height ?? embedded.height ?? fileInfo?.height);
  }
  if (!resolvedPositive && a1111.positive) resolvedPositive = a1111.positive;
  if (!resolvedNegative && a1111.negative) resolvedNegative = a1111.negative;
  if (a1111.clipSkip != null) pushExtraParam("clip_skip", "CLIP skip", a1111.clipSkip);
  if (!resolution && width && height) resolution = `${width}×${height}`;
  const aspectRatio = formatAspectRatio(width, height);
  const megapixels = (Number(width) > 0 && Number(height) > 0) ? ((Number(width) * Number(height)) / 1e6).toFixed(2) : null;
  if (clipTokenCount != null && clipTokenCount >= 0) pushExtraParam("clip_tokens", "CLIP tokens", String(clipTokenCount));
  if (loraMode && (loras.length > 0 || loraMode !== "auto")) pushExtraParam("lora_mode", "LoRA mode", loraMode);
  if (processingMode && processingMode !== "entire text as one") pushExtraParam("processing_mode", "Processing", processingMode);
  if (positiveAntonyms) pushExtraParam("positive_antonyms", "Positive antonyms", "Enabled");
  if (usedEnhancer) pushExtraParam("used_enhancer", "Enhancer override", "Active");

  const primarySeed = paletteSeed ?? samplerSeed;

  // Build ordered parameterEntries containing ONLY values that actually exist
  const parameterEntries = [];
  const addParam = (key, label, value, copyValue = value) => {
    const text = cleanScalarText(value);
    if (text === null) return;
    parameterEntries.push({ key, label, value: text, copyValue: cleanScalarText(copyValue) ?? text });
  };

  if (primarySeed !== null) {
    addParam("seed", paletteSeed !== null && samplerSeed !== null && paletteSeed !== samplerSeed ? "Palette seed" : "Seed", primarySeed);
  }
  if (samplerSeed !== null && paletteSeed !== null && samplerSeed !== paletteSeed) {
    addParam("sampler_seed", "Sampler seed", samplerSeed);
  }
  addParam("sampler", "Sampler", sampler);
  addParam("scheduler", "Scheduler", scheduler);
  addParam("cfg", "CFG", cfg);
  addParam("guidance", "Guidance", guidance);
  addParam("steps", "Steps", steps);
  addParam("denoise", "Denoise", denoise);
  addParam("model", "Model", model);
  addParam("clip", "CLIP", clip);
  addParam("vae", "VAE", vae);
  addParam("resolution", "Dimensions", resolution);
  if (batchSize !== null && batchSize !== "1") {
    addParam("batch_size", "Batch size", batchSize);
  }
  for (const item of extraParams) {
    addParam(item.key, item.label, item.value, item.copyValue);
  }

  // Build workflow components (participating nodes & graph/workflow nodes)
  const workflowComponents = [];
  const seenComponentIds = new Set();
  const contextById = new Map();
  for (const ctx of contexts) {
    if (ctx.node_id != null) contextById.set(String(ctx.node_id), ctx);
  }

  // 1. Add participating Prompt Palette contexts first
  for (const ctx of contexts) {
    const id = String(ctx.node_id ?? `ctx-${workflowComponents.length + 1}`);
    seenComponentIds.add(id);
    const apiNode = promptGraph?.[id] || null;
    const wfNode = workflowNodesById.get(id) || null;
    const nodeType = ctx.node_type || apiNode?.class_type || wfNode?.type || "PromptPaletteEditor";
    const title = ctx.title || wfNode?.title || apiNode?._meta?.title || `${nodeType} #${id}`;
    const summaryParts = [];
    if (ctx.channel_role) summaryParts.push(`role: ${ctx.channel_role}`);
    const cSeed = ctx.seed_text ?? ctx.seed;
    if (cSeed != null) summaryParts.push(`seed: ${cSeed}`);
    if (ctx.wildcards_used?.length) summaryParts.push(`${ctx.wildcards_used.length} wildcard(s)`);
    if (ctx.refinement?.loras?.length) summaryParts.push(`${ctx.refinement.loras.length} LoRA(s)`);
    workflowComponents.push({
      id,
      title,
      nodeType,
      category: "prompt",
      summary: summaryParts.join(" · ") || summarizeNodeInputs(apiNode?.inputs),
      context: ctx,
      apiNode,
      workflowNode: wfNode,
    });
  }

  // 2. Add executed graph nodes
  for (const nid of allIds) {
    if (seenComponentIds.has(nid)) continue;
    seenComponentIds.add(nid);
    const apiNode = promptGraph[nid];
    const wfNode = workflowNodesById.get(nid) || null;
    const nodeType = String(apiNode?.class_type || wfNode?.type || "Node");
    const title = wfNode?.title || apiNode?._meta?.title || `${nodeType} #${nid}`;
    const category = classifyNodeCategory(nodeType);
    workflowComponents.push({
      id: nid,
      title,
      nodeType,
      category,
      summary: summarizeNodeInputs(apiNode?.inputs),
      context: null,
      apiNode,
      workflowNode: wfNode,
    });
  }

  // 3. Add any remaining UI workflow nodes if promptGraph was absent
  if (!allIds.length && workflowNodesById.size) {
    for (const [nid, wfNode] of workflowNodesById.entries()) {
      if (seenComponentIds.has(nid)) continue;
      seenComponentIds.add(nid);
      const nodeType = String(wfNode.type || "Node");
      const title = wfNode.title || `${nodeType} #${nid}`;
      const category = classifyNodeCategory(nodeType);
      const wVals = Array.isArray(wfNode.widgets_values)
        ? wfNode.widgets_values.filter(isScalar).slice(0, 4).map(v => String(v)).join(" · ")
        : "";
      workflowComponents.push({
        id: nid,
        title,
        nodeType,
        category,
        summary: wVals,
        context: null,
        apiNode: null,
        workflowNode: wfNode,
      });
    }
  }

  const positivePrompt = resolvedPositive ?? authoredPositive;
  const negativePrompt = resolvedNegative ?? authoredNegative;
  const variableEntries = Object.entries(variables).map(([name, value]) => ({ name, value }));

  // Extract any <lora:...> tags present in resolved prompt text (deduplicating against recorded LoRAs).
  if (resolvedPositive) {
    for (const t of loraTags(resolvedPositive)) {
      addLora(t.name, t.model, t.clip, "text_only", { source: "positive" });
    }
  }
  if (resolvedNegative) {
    for (const t of loraTags(resolvedNegative)) {
      addLora(t.name, t.model, t.clip, "text_only", { source: "negative" });
    }
  }

  // Also capture unconditional static <lora:...> tags from authored sources if missing
  // (e.g. legacy runs where tags were stripped during execution without history metadata).
  const hasRecordedLoraKey = name => {
    const nk = normalizeLoraLookupKey(name);
    const stem = nk.split("/").pop();
    return loras.some(item => {
      const ik = normalizeLoraLookupKey(item.filename || item.name);
      return ik === nk || (ik.includes("/") !== nk.includes("/") && ik.split("/").pop() === stem);
    });
  };
  if (authoredPositive) {
    for (const t of loraTags(stripBraceSyntax(authoredPositive))) {
      if (!hasRecordedLoraKey(t.name)) {
        addLora(t.name, t.model, t.clip, "authored", { source: "positive" });
      }
    }
  }
  if (authoredNegative) {
    for (const t of loraTags(stripBraceSyntax(authoredNegative))) {
      if (!hasRecordedLoraKey(t.name)) {
        addLora(t.name, t.model, t.clip, "authored", { source: "negative" });
      }
    }
  }

  // Annotate active LoRAs selected via dynamic syntax (e.g. {+<lora:a:0.4>|<lora:a:0.8>} or <lora:a:{+0.4|0.8}>).
  const rawSourcesText = [authoredPositive, authoredNegative, rawInputBody, rawNegativeBody].filter(Boolean).join("\n");
  for (const lora of loras) {
    const loraKey = normalizeLoraLookupKey(lora.filename || lora.name);
    const loraStem = loraKey.split("/").pop();
    const matchesKey = candidateName => {
      const ck = normalizeLoraLookupKey(candidateName);
      return ck === loraKey || (ck.includes("/") !== loraKey.includes("/") && ck.split("/").pop() === loraStem);
    };
    for (const sel of selections) {
      if (sel.kind !== "brace" || typeof sel.chosen !== "string") continue;
      const chosenTags = loraTags(sel.chosen);
      const matchedTag = chosenTags.find(t =>
        matchesKey(t.name) && Math.abs(t.model - lora.modelStrength) < 1e-4 && Math.abs(t.clip - lora.clipStrength) < 1e-4
      );
      if (matchedTag) {
        lora.dynamicSelection = {
          kind: "brace",
          raw: sel.raw || null,
          chosen: sel.chosen,
          optionsCount: Array.isArray(sel.options) ? sel.options.length : null,
        };
        break;
      }
      if (!chosenTags.length && typeof sel.raw === "string" && rawSourcesText.includes(sel.raw)) {
        const idx = rawSourcesText.indexOf(sel.raw);
        const before = rawSourcesText.slice(Math.max(0, idx - 160), idx);
        const inlineMatch = /<lora:([^:<>\r\n]+):([^>\r\n]*)$/i.exec(before);
        if (inlineMatch && matchesKey(inlineMatch[1])) {
          lora.dynamicSelection = {
            kind: "inline-strength",
            raw: sel.raw,
            chosen: sel.chosen,
            optionsCount: Array.isArray(sel.options) ? sel.options.length : null,
          };
          break;
        }
      }
    }
    if (!lora.dynamicSelection && rawSourcesText) {
      const escapedStem = loraStem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const dynBraceRe = new RegExp(`\\{[+\\-*~@%][^}]*<lora:[^:<>\r\n]*${escapedStem}[^}]*\\}`, "i");
      const dynInlineRe = new RegExp(`<lora:[^:<>\r\n]*${escapedStem}[^:<>\r\n]*:\\{[^}]+\\}>`, "i");
      const m = dynBraceRe.exec(rawSourcesText) || dynInlineRe.exec(rawSourcesText);
      if (m) {
        lora.dynamicSelection = { kind: "syntax", raw: m[0], chosen: null, optionsCount: null };
      }
    }
  }

  const basicParameterEntries = parameterEntries.filter(entry => BASIC_PARAM_KEYS.has(entry.key));
  const additionalParameterEntries = parameterEntries.filter(entry => !BASIC_PARAM_KEYS.has(entry.key));

  const positiveDiff = (authoredPositive && resolvedPositive && authoredPositive !== resolvedPositive)
    ? diffPromptText(authoredPositive, resolvedPositive)
    : null;
  const negativeDiff = (authoredNegative && resolvedNegative && authoredNegative !== resolvedNegative)
    ? diffPromptText(authoredNegative, resolvedNegative)
    : null;
  const promptsDiffer = Boolean(positiveDiff || negativeDiff);

  const rawEmbeddedEntries = [];
  for (const [k, v] of Object.entries(embedded)) {
    if (k === "width" || k === "height" || v == null) continue;
    const textVal = typeof v === "string" ? v : JSON.stringify(v, null, 2);
    if (textVal) rawEmbeddedEntries.push({ key: k, value: textVal, isJson: typeof v !== "string" });
  }

  return {
    id: safeRecord.id || null,
    promptId: cleanScalarText(safeRecord.prompt_id),
    filename: safeRecord.image?.filename || "",
    imagePath: safeRecord.image ? [safeRecord.image.type || "output", safeRecord.image.subfolder || "", safeRecord.image.filename || ""].filter(Boolean).join("/") : "",
    provenance: safeRecord.provenance || "run-associated",
    completedAt: safeRecord.completed_at || 0,
    workflowHash: cleanScalarText(safeRecord.workflow_hash),
    outputNodeId: cleanScalarText(safeRecord.output_node_id),
    outputIndex: Number.isInteger(safeRecord.output_index) ? safeRecord.output_index : 0,
    fileInfo,
    isMultiBatch: anyMultiBatch,
    batchCount,
    positivePrompt,
    resolvedPositive,
    encodedPositive,
    authoredPositive,
    rawInputBody,
    negativePrompt,
    resolvedNegative,
    encodedNegative,
    authoredNegative,
    rawNegativeBody,
    promptPrefix,
    promptSuffix,
    negativePrefix,
    negativeSuffix,
    enhancerOverride,
    positiveDiff,
    negativeDiff,
    promptsDiffer,
    workspaceFields,
    spatialLoraPlan,
    wildcardsUsed: [...wildcardSet],
    selections,
    variables,
    variableEntries,
    loras,
    loraMode,
    processingMode,
    clipTokenCount,
    usedEnhancer,
    positiveAntonyms,
    seed: primarySeed,
    paletteSeed,
    samplerSeed,
    sampler,
    scheduler,
    cfg,
    guidance,
    steps,
    denoise,
    model,
    clip,
    vae,
    width,
    height,
    resolution,
    aspectRatio,
    megapixels,
    batchSize,
    parameterEntries,
    basicParameterEntries,
    additionalParameterEntries,
    workflow,
    promptGraph,
    workflowComponents,
    rawEmbeddedEntries,
    hasWorkflow: Boolean(workflow || promptGraph),
    hasModelsOrLoras: Boolean(model || clip || vae || loras.length),
    hasPrompts: Boolean(
      positivePrompt || negativePrompt || wildcardSet.size || selections.length || variableEntries.length || loras.length
    ),
    hasParameters: parameterEntries.length > 0,
  };
}

export function buildGenerationMetadataJson(record = {}, meta = null, extra = {}) {
  const safeRecord = record && typeof record === "object" ? record : {};
  const info = meta || extractGenerationMetadata(safeRecord, extra);
  const historyEntry = normalizeHistoryEntry(extra.historyEntry || safeRecord.history, safeRecord.prompt_id);
  const embedded = extra.embedded && typeof extra.embedded === "object" ? extra.embedded : {};
  const promptTuple = Array.isArray(historyEntry?.prompt) ? historyEntry.prompt : null;
  const extraPnginfo = promptTuple?.[3]?.extra_pnginfo && typeof promptTuple[3].extra_pnginfo === "object"
    ? promptTuple[3].extra_pnginfo
    : {};

  const payload = {
    id: info.id || safeRecord.id || null,
    prompt_id: info.promptId || safeRecord.prompt_id || null,
    filename: info.filename || null,
    provenance: info.provenance,
    completed_at: info.completedAt || null,
  };
  if (info.width && info.height) {
    payload.dimensions = {
      width: Number(info.width) || info.width,
      height: Number(info.height) || info.height,
      ...(info.aspectRatio ? { aspect_ratio: info.aspectRatio } : {}),
      ...(info.megapixels ? { megapixels: Number(info.megapixels) } : {}),
    };
  }
  if (info.fileInfo) payload.file_info = info.fileInfo;

  const prompts = {};
  if (info.authoredPositive) prompts.original_positive = info.authoredPositive;
  if (info.resolvedPositive) prompts.resolved_positive = info.resolvedPositive;
  if (info.encodedPositive && info.encodedPositive !== info.resolvedPositive) prompts.encoded_positive = info.encodedPositive;
  if (info.promptPrefix) prompts.prompt_prefix = info.promptPrefix;
  if (info.promptSuffix) prompts.prompt_suffix = info.promptSuffix;
  if (info.authoredNegative) prompts.original_negative = info.authoredNegative;
  if (info.resolvedNegative) prompts.resolved_negative = info.resolvedNegative;
  if (info.encodedNegative && info.encodedNegative !== info.resolvedNegative) prompts.encoded_negative = info.encodedNegative;
  if (info.negativePrefix) prompts.negative_prefix = info.negativePrefix;
  if (info.negativeSuffix) prompts.negative_suffix = info.negativeSuffix;
  if (info.enhancerOverride) prompts.enhancer_override = info.enhancerOverride;
  if (info.positiveDiff) prompts.positive_diff = { additions: info.positiveDiff.additions, removals: info.positiveDiff.removals };
  if (Object.keys(prompts).length) payload.prompts = prompts;

  if (info.loras.length) {
    payload.loras = info.loras.map(item => ({
      name: item.name,
      ...(item.filename ? { filename: item.filename } : {}),
      model_strength: item.modelStrength,
      clip_strength: item.clipStrength,
      ...(item.authoredModelStrength != null ? { authored_model_strength: item.authoredModelStrength } : {}),
      ...(item.authoredClipStrength != null ? { authored_clip_strength: item.authoredClipStrength } : {}),
      status: item.status,
      source: item.source,
      ...(item.spatial ? { spatial: true, ...(item.boxIndex != null ? { box_index: item.boxIndex } : {}), ...(item.feather != null ? { feather: item.feather } : {}) } : {}),
      ...(item.dynamicSelection ? { dynamic_selection: item.dynamicSelection } : {}),
    }));
  }

  const models = {};
  if (info.model) models.model = info.model;
  if (info.clip) models.clip = info.clip;
  if (info.vae) models.vae = info.vae;
  if (Object.keys(models).length) payload.models = models;

  if (info.parameterEntries.length) {
    const params = {};
    for (const p of info.parameterEntries) params[p.key] = p.value;
    payload.parameters = params;
  }

  if (info.wildcardsUsed.length) payload.wildcards_used = info.wildcardsUsed;
  if (info.selections.length) payload.selections = info.selections;
  if (info.variableEntries.length) payload.variables = info.variables;
  if (info.workspaceFields) payload.workspace_fields = info.workspaceFields;
  if (info.spatialLoraPlan) payload.spatial_lora_plan = info.spatialLoraPlan;
  if (typeof safeRecord.notes === "string" && safeRecord.notes.trim()) payload.notes = safeRecord.notes.trim();
  if (Array.isArray(safeRecord.tags) && safeRecord.tags.length) payload.tags = safeRecord.tags;

  const paletteMeta = (
    asObject(extraPnginfo.prompt_palette)
    || asObject(extraPnginfo.prompt_palette_metadata)
    || asObject(embedded.prompt_palette)
    || asObject(embedded.prompt_palette_metadata)
  );
  if (paletteMeta) payload.prompt_palette = paletteMeta;
  else if (Array.isArray(safeRecord.contexts) && safeRecord.contexts.length) payload.contexts = safeRecord.contexts;
  if (info.promptGraph) payload.prompt_graph = info.promptGraph;
  if (typeof embedded.parameters === "string" && embedded.parameters.trim()) {
    payload.raw_parameters = embedded.parameters;
  }
  return JSON.stringify(payload, null, 2);
}

const runEnrichmentCache = new Map();

function rememberEnrichmentBounded(key, value, max = 128) {
  if (!key) return;
  if (runEnrichmentCache.size >= max && !runEnrichmentCache.has(key)) {
    const oldest = runEnrichmentCache.keys().next().value;
    if (oldest !== undefined) runEnrichmentCache.delete(oldest);
  }
  runEnrichmentCache.set(key, value);
}

export async function fetchGenerationEnrichment(record, fetchApi, signal = null) {
  const cacheKey = record?.id ? `id:${record.id}` : record?.prompt_id ? `run:${record.prompt_id}` : "";
  if (cacheKey && runEnrichmentCache.has(cacheKey)) {
    return runEnrichmentCache.get(cacheKey);
  }
  const result = { historyEntry: null, embedded: null, fileInfo: null };
  if (typeof fetchApi !== "function") return result;

  if (record?.id) {
    try {
      const metaRes = await fetchApi(
        `/zf-prompt-palette/api/v1/generations/${encodeURIComponent(record.id)}/metadata`,
        signal ? { signal } : undefined
      );
      if (metaRes?.ok) {
        const data = await metaRes.json();
        if (data && typeof data === "object") {
          if (data.history_entry && typeof data.history_entry === "object") {
            result.historyEntry = data.history_entry;
          }
          if (data.embedded && typeof data.embedded === "object" && Object.keys(data.embedded).length) {
            result.embedded = data.embedded;
          }
          if (data.file_info && typeof data.file_info === "object") {
            result.fileInfo = data.file_info;
          }
        }
      }
    } catch {
      /* Server-side metadata endpoint is optional; fall back to /history and PNG chunks. */
    }
  }

  if (!result.historyEntry && record?.prompt_id) {
    try {
      const res = await fetchApi(`/history/${encodeURIComponent(record.prompt_id)}`, signal ? { signal } : undefined);
      if (res?.ok) {
        const data = await res.json();
        if (data && typeof data === "object") {
          result.historyEntry = data[record.prompt_id] || (Array.isArray(data.prompt) ? data : null);
        }
      }
    } catch {
      /* ComfyUI history endpoint is optional enrichment; fallback to record or image chunks. */
    }
  }

  const hasGraph = Array.isArray(result.historyEntry?.prompt) && result.historyEntry.prompt[2];
  const histExtra = Array.isArray(result.historyEntry?.prompt) ? result.historyEntry.prompt[3]?.extra_pnginfo : null;
  const histOutputs = result.historyEntry?.outputs;
  const hasHistoryPalette = Boolean(
    histExtra?.prompt_palette || histExtra?.prompt_palette_metadata
    || (histOutputs && typeof histOutputs === "object" && Object.values(histOutputs).some(o => o && typeof o === "object" && o.prompt_palette))
  );

  if (!result.embedded && (!hasGraph || !hasHistoryPalette) && !record?.missing && record?.image?.filename && /\.png$/i.test(record.image.filename)) {
    try {
      const viewUrl = `/view?${new URLSearchParams(record.image)}`;
      const res = await fetchApi(viewUrl, {
        ...(signal ? { signal } : {}),
        headers: { Range: "bytes=0-524287" },
      });
      if (res?.ok) {
        const buf = await res.arrayBuffer();
        let chunks = parsePngTextChunks(buf);
        // Retry once without a tight range if a large workflow pushed prompt_palette or prompt past 512 KiB.
        if (chunks.__truncated && (!chunks.prompt_palette || !chunks.prompt)) {
          const fullRes = await fetchApi(viewUrl, signal ? { signal } : undefined);
          if (fullRes?.ok) {
            chunks = parsePngTextChunks(await fullRes.arrayBuffer());
          }
        }
        if (Object.keys(chunks).length) result.embedded = chunks;
      }
    } catch {
      /* Embedded PNG chunk enrichment is best-effort. */
    }
  }

  if (cacheKey && (result.historyEntry || result.embedded || result.fileInfo)) {
    rememberEnrichmentBounded(cacheKey, result, 128);
  }
  return result;
}

export function formatSamplerScheduler(meta) {
  if (!meta) return "";
  if (meta.sampler && meta.scheduler) return `${meta.sampler} / ${meta.scheduler}`;
  return meta.sampler || meta.scheduler || "";
}

export function formatParametersSummary(meta) {
  if (!meta?.parameterEntries?.length) return "";
  return meta.parameterEntries.map(entry => `${entry.label}: ${entry.value}`).join(", ");
}

export function formatLoraList(loras, style = "tags") {
  if (!Array.isArray(loras) || !loras.length) return "";
  if (style === "names") {
    return loras.map(l => l.filename || l.name).join("\n");
  }
  const tags = loras.map(l => {
    const sm = Number.isFinite(l.modelStrength) ? l.modelStrength : 1;
    const sc = Number.isFinite(l.clipStrength) ? l.clipStrength : sm;
    return `<lora:${l.name}:${sm}${sc !== sm ? `:${sc}` : ""}>`;
  });
  if (style === "dock") {
    return `# --- LoRAs ---\n${tags.join("\n")}`;
  }
  return tags.join(" ");
}

export function formatA1111Parameters(meta) {
  if (!meta) return "";
  const lines = [];
  let pos = String(meta.resolvedPositive || meta.authoredPositive || "").trim();
  const posLoras = (meta.loras || []).filter(l => l.source !== "negative" && l.status !== "disabled" && l.status !== "stripped");
  if (posLoras.length) {
    const missingTags = posLoras
      .map(l => {
        const sm = Number.isFinite(l.modelStrength) ? l.modelStrength : 1;
        const sc = Number.isFinite(l.clipStrength) ? l.clipStrength : sm;
        const tag = `<lora:${l.name}:${sm}${sc !== sm ? `:${sc}` : ""}>`;
        return pos.includes(`<lora:${l.name}`) ? "" : tag;
      })
      .filter(Boolean);
    if (missingTags.length) {
      pos = pos ? `${pos} ${missingTags.join(" ")}` : missingTags.join(" ");
    }
  }
  if (pos) lines.push(pos);
  const neg = String(meta.resolvedNegative || meta.authoredNegative || "").trim();
  if (neg) lines.push(`Negative prompt: ${neg}`);

  const fields = [];
  if (meta.steps != null) fields.push(`Steps: ${meta.steps}`);
  if (meta.sampler) fields.push(`Sampler: ${meta.sampler}`);
  if (meta.scheduler) fields.push(`Schedule type: ${meta.scheduler}`);
  if (meta.cfg != null) fields.push(`CFG scale: ${meta.cfg}`);
  else if (meta.guidance != null) fields.push(`CFG scale: ${meta.guidance}`);
  if (meta.seed != null) fields.push(`Seed: ${meta.seed}`);
  if (meta.width && meta.height) fields.push(`Size: ${meta.width}x${meta.height}`);
  if (meta.model) fields.push(`Model: ${String(meta.model).split(/[\\/]/).pop().replace(/\.[^.]+$/, "")}`);
  if (meta.denoise != null) fields.push(`Denoising strength: ${meta.denoise}`);
  const clipSkip = meta.additionalParameterEntries?.find(e => e.key === "clip_skip");
  if (clipSkip) fields.push(`Clip skip: ${clipSkip.value}`);
  if (fields.length) lines.push(fields.join(", "));
  return lines.join("\n");
}

export function formatMarkdownSummary(meta) {
  if (!meta) return "";
  const lines = [`# ${meta.filename || "Generation"}`];
  if (meta.completedAt) lines.push(`- **Generated:** ${new Date(meta.completedAt).toISOString()}`);
  lines.push(`- **Attribution:** ${meta.provenance === "verified" ? "Verified Prompt Palette" : "Run-associated"}`);
  if (meta.resolvedPositive || meta.authoredPositive) {
    lines.push("", "## Positive Prompt", "```", meta.resolvedPositive || meta.authoredPositive, "```");
  }
  if (meta.authoredPositive && meta.resolvedPositive && meta.authoredPositive !== meta.resolvedPositive) {
    lines.push("", "## Original Raw Positive", "```", meta.authoredPositive, "```");
  }
  if (meta.resolvedNegative || meta.authoredNegative) {
    lines.push("", "## Negative Prompt", "```", meta.resolvedNegative || meta.authoredNegative, "```");
  }
  if (meta.authoredNegative && meta.resolvedNegative && meta.authoredNegative !== meta.resolvedNegative) {
    lines.push("", "## Original Raw Negative", "```", meta.authoredNegative, "```");
  }
  if (meta.loras?.length) {
    lines.push("", "## LoRAs");
    for (const l of meta.loras) {
      const str = l.modelStrength === l.clipStrength ? `${l.modelStrength}` : `model ${l.modelStrength} / clip ${l.clipStrength}`;
      lines.push(`- \`${l.filename || l.name}\` (${str}, ${l.status}${l.spatial ? ", spatial" : ""})`);
    }
  }
  if (meta.parameterEntries?.length) {
    lines.push("", "## Parameters", "| Parameter | Value |", "| --- | --- |");
    for (const p of meta.parameterEntries) {
      lines.push(`| ${p.label} | ${String(p.value).replace(/\|/g, "\\|")} |`);
    }
  }
  if (meta.wildcardsUsed?.length) {
    lines.push("", "## Wildcards", meta.wildcardsUsed.map(w => `- \`__${w}__\``).join("\n"));
  }
  return lines.join("\n");
}

export function formatCompletePromptInfo(meta) {
  if (!meta) return "";
  const sections = [];
  if (meta.resolvedPositive) {
    sections.push(`Final resolved positive:\n${meta.resolvedPositive}`);
  } else if (meta.authoredPositive) {
    sections.push(`Original positive input:\n${meta.authoredPositive}`);
  }
  if (meta.encodedPositive && meta.encodedPositive !== meta.resolvedPositive) {
    sections.push(`Encoded CLIP text:\n${meta.encodedPositive}`);
  }
  if (meta.authoredPositive && meta.resolvedPositive && meta.authoredPositive !== meta.resolvedPositive) {
    sections.push(`Original positive input:\n${meta.authoredPositive}`);
  }
  if (meta.resolvedNegative) {
    sections.push(`Negative prompt:\n${meta.resolvedNegative}`);
  } else if (meta.authoredNegative) {
    sections.push(`Original negative input:\n${meta.authoredNegative}`);
  }
  if (meta.authoredNegative && meta.resolvedNegative && meta.authoredNegative !== meta.resolvedNegative) {
    sections.push(`Original negative input:\n${meta.authoredNegative}`);
  }
  if (meta.loras?.length) {
    sections.push(`LoRAs: ${formatLoraList(meta.loras, "tags")}`);
  }
  if (meta.wildcardsUsed?.length) {
    sections.push(`Wildcards: ${meta.wildcardsUsed.join(", ")}`);
  }
  if (meta.variableEntries?.length) {
    sections.push(`Variables: ${meta.variableEntries.map(v => `${v.name}=${v.value}`).join(", ")}`);
  }
  const paramSummary = formatParametersSummary(meta);
  if (paramSummary) {
    sections.push(`Parameters: ${paramSummary}`);
  }
  return sections.join("\n\n");
}

export function serializeWorkflowComponent(component) {
  if (!component) return "";
  const payload = {
    id: component.id,
    title: component.title,
    type: component.nodeType,
    category: component.category,
  };
  if (component.workflowNode) payload.workflow_node = component.workflowNode;
  if (component.apiNode) payload.api_node = component.apiNode;
  if (component.context) payload.prompt_palette_context = component.context;
  return JSON.stringify(payload, null, 2);
}

export function buildWorkflowSubset(meta, selectedIds) {
  if (!meta) return "";
  const idSet = new Set(Array.from(selectedIds || [], id => String(id)));
  const components = (meta.workflowComponents || []).filter(c => idSet.has(String(c.id)));
  if (!components.length) return "";

  if (meta.workflow && Array.isArray(meta.workflow.nodes)) {
    const nodes = meta.workflow.nodes.filter(n => n && idSet.has(String(n.id)));
    const links = Array.isArray(meta.workflow.links)
      ? meta.workflow.links.filter(link => Array.isArray(link) && idSet.has(String(link[1])) && idSet.has(String(link[3])))
      : [];
    const subset = {
      version: meta.workflow.version ?? 0.4,
      nodes,
      links,
    };
    if (meta.promptGraph) {
      const apiSubset = {};
      for (const id of idSet) {
        if (meta.promptGraph[id]) apiSubset[id] = meta.promptGraph[id];
      }
      if (Object.keys(apiSubset).length) subset.prompt = apiSubset;
    }
    return JSON.stringify(subset, null, 2);
  }

  if (meta.promptGraph) {
    const apiSubset = {};
    for (const id of idSet) {
      if (meta.promptGraph[id]) apiSubset[id] = meta.promptGraph[id];
    }
    return JSON.stringify(apiSubset, null, 2);
  }

  return JSON.stringify(
    components.map(c => c.context || { id: c.id, title: c.title, type: c.nodeType }),
    null,
    2
  );
}
