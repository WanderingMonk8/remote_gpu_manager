/** Construct an importable API workflow only when the worker inventory is unambiguous. */
export type WorkflowLora = { name: string; weight: number };
export type SeedVR2Settings = { enabled: boolean; model: string; scale: number };
const SEEDVR2_MODELS = ["seedvr2_3b_int8_convrot.safetensors", "seedvr2_3b_fp8_e4m3fn.safetensors", "seedvr2_3b_fp16.safetensors", "seedvr2_3b_nvfp4.safetensors"];
const WORKFLOW_LORA_SLOTS = 20;
export const WORKFLOW_LORA_PLACEHOLDER = "__lumiverse_internal_placeholder__.safetensors";
export function validateSeedVR2Settings(value: SeedVR2Settings): SeedVR2Settings {
  if (!value || typeof value.enabled !== "boolean" || typeof value.model !== "string" || !SEEDVR2_MODELS.includes(value.model) ||
      typeof value.scale !== "number" || ![1.5, 2, 3, 4].includes(value.scale)) throw new Error("workflow_seedvr2_invalid");
  return value;
}
export function validateWorkflowShift(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) throw new Error("workflow_shift_invalid");
  return value;
}
export function validateWorkflowLora(value: unknown): WorkflowLora {
  const item = value as any;
  if (!item || typeof item.name !== "string" || item.name.length > 512 || /[\x00-\x1f\x7f]/.test(item.name) ||
      typeof item.weight !== "number" || !Number.isFinite(item.weight) || item.weight < -5 || item.weight > 5) throw new Error("workflow_lora_invalid");
  return { name: item.name, weight: item.weight };
}
export function workerLoraOptions(info: any): string[] {
  const options = info?.LoraLoaderModelOnly?.input?.required?.lora_name?.[0];
  if (!Array.isArray(options) || options.length > 10000 || options.some(name => typeof name !== "string" || name.length > 512 || /[\x00-\x1f\x7f]/.test(name))) throw new Error("workflow_lora_inventory_invalid");
  return options.filter(name => name !== WORKFLOW_LORA_PLACEHOLDER);
}
export function workflowFromInventory(info: Record<string, any>, lora: WorkflowLora = { name: "", weight: 1 }, shift: number | null = null, seedvr2?: SeedVR2Settings, imageToImage = false) {
  lora = validateWorkflowLora(lora);
  shift = validateWorkflowShift(shift);
  const choices = (node: string, field: string): string[] => {
    const values = info[node]?.input?.required?.[field]?.[0];
    if (!Array.isArray(values) || values.some(value => typeof value !== "string")) throw new Error("workflow_inventory_invalid");
    return values;
  };
  const checkpoints = choices("UNETLoader", "unet_name");
  const baseCheckpoints = checkpoints.filter(name => !/^seedvr2_/i.test(name));
  const encoders = choices("CLIPLoader", "clip_name");
  const vaes = choices("VAELoader", "vae_name");
  if (baseCheckpoints.length !== 1) throw new Error("workflow_model_ambiguous");
  const anima = encoders.includes("qwen_3_06b_base.safetensors") && vaes.includes("qwen_image_vae.safetensors");
  const moss = encoders.includes("qwen3.5_9b_w4a8_gptq.safetensors") && vaes.includes("flux2-vae_small.safetensors");
  if (anima === moss) throw new Error("workflow_family_ambiguous");
  if (anima && shift !== null) throw new Error("workflow_shift_moss_only");
  const turbo = anima && /turbo/i.test(baseCheckpoints[0]);
  const prefix = anima ? "anima" : "moss";
  const graph: Record<string, any> = {
    "1": { class_type: "UNETLoader", inputs: { unet_name: baseCheckpoints[0], weight_dtype: "default" } },
    "2": { class_type: "CLIPLoader", inputs: { clip_name: anima ? "qwen_3_06b_base.safetensors" : "qwen3.5_9b_w4a8_gptq.safetensors", type: anima ? "stable_diffusion" : "moss_image", device: "default" } },
    "3": { class_type: "VAELoader", inputs: { vae_name: anima ? "qwen_image_vae.safetensors" : "flux2-vae_small.safetensors" } },
    "4": { class_type: "CLIPTextEncode", inputs: { clip: ["2", 0], text: "a masterpiece illustration" } },
    "5": { class_type: "CLIPTextEncode", inputs: { clip: ["2", 0], text: "worst quality, low quality, blurry, watermark" } },
    "6": { class_type: anima ? "EmptyLatentImage" : "EmptyFlux2LatentImage", inputs: { width: 768, height: 768, batch_size: 1 } },
    "7": { class_type: "KSampler", inputs: { model: ["1", 0], positive: ["4", 0], negative: ["5", 0], latent_image: ["6", 0], seed: 0, steps: turbo ? 10 : anima ? 30 : 25, cfg: turbo ? 1 : anima ? 4.5 : 2.5, sampler_name: "er_sde", scheduler: "simple", denoise: 1 } },
    "8": { class_type: "VAEDecode", inputs: { samples: ["7", 0], vae: ["3", 0] } },
    "9": { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: `${prefix}/image` } },
  };
  if (imageToImage) {
    if (!["LoadImage", "ImageScale", "VAEEncode"].every(node => info[node])) throw new Error("workflow_img2img_nodes_missing");
    delete graph["6"];
    graph["10"] = { class_type: "LoadImage", inputs: { image: "reference.png" } };
    graph["11"] = { class_type: "ImageScale", inputs: { image: ["10", 0], upscale_method: "lanczos", width: 768, height: 768, crop: "disabled" } };
    graph["12"] = { class_type: "VAEEncode", inputs: { pixels: ["11", 0], vae: ["3", 0] } };
    graph["7"].inputs.latent_image = ["12", 0];
  }
  if (info.LoraLoader || lora.name || info.LoraLoaderModelOnly) {
    const nativeOptions = info.LoraLoader?.input?.required?.lora_name?.[0];
    if (info.LoraLoader && (!Array.isArray(nativeOptions) || !nativeOptions.includes(WORKFLOW_LORA_PLACEHOLDER))) throw new Error("workflow_lora_placeholder_missing");
    const starterOptions = info.LoraLoaderModelOnly?.input?.required?.lora_name?.[0];
    if (lora.name && (!Array.isArray(starterOptions) || !starterOptions.includes(WORKFLOW_LORA_PLACEHOLDER))) throw new Error("workflow_lora_placeholder_missing");
    const options = workerLoraOptions(info);
    let loraName = lora.name;
    let strength = lora.weight;
    if (loraName) {
      if (!options.includes(loraName)) throw new Error("workflow_lora_missing");
      const normalized = loraName.replace(/\\/g, "/");
      if ((normalized.startsWith("moss/") || normalized.startsWith("anima/")) && !normalized.startsWith(`${prefix}/`)) throw new Error("workflow_lora_family_mismatch");
    }
    if (loraName) {
      // This is controlled by the extension's starter-LoRA setting. Keep it
      // separate from the twenty native Lumiverse stack slots below.
      graph["900"] = { class_type: "LoraLoaderModelOnly", inputs: { model: ["1", 0], lora_name: loraName, strength_model: strength } };
    }
    if (!info.LoraLoader) throw new Error("workflow_lora_loader_missing");
    // Lumiverse recognizes LoraLoader's lora_name/strength_model/strength_clip
    // inputs as its native LoRA stack. Keep the starter LoRA separate, then
    // chain both model and CLIP outputs through the twenty Studio-controlled slots.
    let previousClip: [string, number] = ["2", 0];
    for (let slot = 0; slot < WORKFLOW_LORA_SLOTS; slot++) {
      const id = String(100 + slot);
      const previousModel: [string, number] = slot === 0 ? (loraName ? ["900", 0] : ["1", 0]) : [String(99 + slot), 0];
      graph[id] = {
        class_type: "LoraLoader",
        inputs: { model: previousModel, clip: previousClip, lora_name: WORKFLOW_LORA_PLACEHOLDER, strength_model: 0, strength_clip: 0 },
      };
      previousClip = [id, 1];
    }
    graph["7"].inputs.model = [String(99 + WORKFLOW_LORA_SLOTS), 0];
    graph["4"].inputs.clip = previousClip;
    graph["5"].inputs.clip = previousClip;
  }
  if (shift !== null) {
    if (!info.ModelSamplingAuraFlow) throw new Error("workflow_shift_node_missing");
    const shiftNode = String(100 + WORKFLOW_LORA_SLOTS);
    graph[shiftNode] = { class_type: "ModelSamplingAuraFlow", inputs: { model: graph["7"].inputs.model, shift } };
    graph["7"].inputs.model = [shiftNode, 0];
  }
  if (seedvr2?.enabled) {
    validateSeedVR2Settings(seedvr2);
    const requiredNodes = ["ImageScaleBy", "SeedVR2Preprocess", "SeedVR2Conditioning", "VAEEncode", "VAEDecode", "SeedVR2PostProcessing"];
    if (requiredNodes.some(node => !info[node])) throw new Error("workflow_seedvr2_nodes_missing");
    const unets = choices("UNETLoader", "unet_name");
    const vaeNames = choices("VAELoader", "vae_name");
    if (!unets.includes(seedvr2.model) || !vaeNames.includes("seedvr2_ema_vae_fp16.safetensors")) throw new Error("workflow_seedvr2_model_missing");
    graph["200"] = { class_type: "ImageScaleBy", inputs: { image: ["8", 0], upscale_method: "lanczos", scale_by: seedvr2.scale } };
    graph["201"] = { class_type: "SeedVR2Preprocess", inputs: { resized_images: ["200", 0] } };
    graph["202"] = { class_type: "VAELoader", inputs: { vae_name: "seedvr2_ema_vae_fp16.safetensors" } };
    graph["203"] = { class_type: "UNETLoader", inputs: { unet_name: seedvr2.model, weight_dtype: "default" } };
    graph["204"] = { class_type: "VAEEncode", inputs: { pixels: ["201", 0], vae: ["202", 0] } };
    graph["205"] = { class_type: "SeedVR2Conditioning", inputs: { model: ["203", 0], vae_conditioning: ["204", 0] } };
    graph["206"] = { class_type: "KSampler", inputs: { model: ["203", 0], seed: graph["7"].inputs.seed, steps: 1, cfg: 1, sampler_name: "euler", scheduler: "simple", positive: ["205", 0], negative: ["205", 1], latent_image: ["204", 0], denoise: 1 } };
    graph["207"] = { class_type: "VAEDecode", inputs: { samples: ["206", 0], vae: ["202", 0] } };
    graph["208"] = { class_type: "SeedVR2PostProcessing", inputs: { images: ["207", 0], original_resized_images: ["200", 0], color_correction_method: "lab" } };
    graph["9"].inputs.images = ["208", 0];
  }
  return graph;
}

export type WorkflowFieldMapping = {
  nodeId: string;
  fieldName: string;
  mappedAs: string;
  autoDetected?: boolean;
};

/** Build exact Lumiverse field mappings for a workflow created by workflowFromInventory. */
export function workflowMappings(workflow: Record<string, any>, imageToImage = false): WorkflowFieldMapping[] {
  const mappings: WorkflowFieldMapping[] = [];
  const add = (nodeId: string, fieldName: string, mappedAs: string) => {
    if (workflow[nodeId]?.inputs && Object.hasOwn(workflow[nodeId].inputs, fieldName)) {
      mappings.push({ nodeId, fieldName, mappedAs });
    }
  };
  add("1", "unet_name", "unet");
  add("4", "text", "positive_prompt");
  add("5", "text", "negative_prompt");
  if (imageToImage) {
    add("10", "image", "init_image");
    add("11", "width", "width");
    add("11", "height", "height");
    add("7", "denoise", "denoise");
  } else {
    add("6", "width", "width");
    add("6", "height", "height");
  }
  add("7", "seed", "seed");
  add("7", "steps", "steps");
  add("7", "cfg", "cfg");
  add("7", "sampler_name", "sampler_name");
  add("7", "scheduler", "scheduler");
  for (let slot = 0; slot < WORKFLOW_LORA_SLOTS; slot++) {
    const id = String(100 + slot);
    if (workflow[id]?.class_type === "LoraLoader") {
      add(id, "lora_name", "lora_name");
      add(id, "strength_model", "lora_strength_model");
      add(id, "strength_clip", "lora_strength_clip");
    }
  }
  return mappings;
}

export function workflowDisplayName(workflow: Record<string, any>, imageToImage = false): string {
  const raw = typeof workflow?.["1"]?.inputs?.unet_name === "string" ? workflow["1"].inputs.unet_name : "worker-model";
  const base = raw.replace(/\.safetensors$/i, "").slice(0, 80);
  return `${base} (${imageToImage ? "img2img" : "txt2img"})`;
}
