import { describe, expect, test } from "bun:test";
import { WORKFLOW_LORA_PLACEHOLDER, workerLoraOptions, workflowDisplayName, workflowFromInventory, workflowMappings } from "../src/workflow-export";

const inventory = (models: string[], encoder: string[], vae: string[]) => ({
  UNETLoader: { input: { required: { unet_name: [models] } } },
  CLIPLoader: { input: { required: { clip_name: [encoder] } } },
  VAELoader: { input: { required: { vae_name: [vae] } } },
  LoraLoader: { input: { required: { lora_name: [[WORKFLOW_LORA_PLACEHOLDER]] } } },
  LoraLoaderModelOnly: { input: { required: { lora_name: [[WORKFLOW_LORA_PLACEHOLDER]] } } },
});

describe("worker workflow export", () => {
  test("exports an image-to-image graph with a mappable reference image for both families", () => {
    const moss = inventory(["moss_image_sft_int8_convrot.safetensors"], ["qwen3.5_9b_w4a8_gptq.safetensors"], ["flux2-vae_small.safetensors"]);
    for (const node of ["LoadImage", "ImageScale", "VAEEncode"]) moss[node] = {};
    const mossGraph = workflowFromInventory(moss, undefined, null, undefined, true);
    expect(mossGraph["10"]).toEqual({ class_type: "LoadImage", inputs: { image: "reference.png" } });
    expect(mossGraph["11"].inputs).toMatchObject({ image: ["10", 0], width: 768, height: 768 });
    expect(mossGraph["12"]).toEqual({ class_type: "VAEEncode", inputs: { pixels: ["11", 0], vae: ["3", 0] } });
    expect(mossGraph["7"].inputs.latent_image).toEqual(["12", 0]);
    expect(mossGraph["9"].inputs.images).toEqual(["8", 0]);

    const anima = inventory(["Anima-2.9B-preview-v1.safetensors"], ["qwen_3_06b_base.safetensors"], ["qwen_image_vae.safetensors"]);
    for (const node of ["LoadImage", "ImageScale", "VAEEncode"]) anima[node] = {};
    const animaGraph = workflowFromInventory(anima, undefined, null, undefined, true);
    expect(animaGraph["2"].inputs.type).toBe("stable_diffusion");
    expect(animaGraph["12"].inputs.vae).toEqual(["3", 0]);
    expect(() => workflowFromInventory(inventory(["moss"], ["qwen3.5_9b_w4a8_gptq.safetensors"], ["flux2-vae_small.safetensors"]), undefined, null, undefined, true)).toThrow("workflow_img2img_nodes_missing");
  });

  test("uses the actual worker checkpoint and Anima components", () => {
    const graph = workflowFromInventory(inventory(["Anima-2.9B-preview-v1.safetensors"], ["qwen_3_06b_base.safetensors"], ["qwen_image_vae.safetensors"]));
    expect(graph["1"].inputs.unet_name).toBe("Anima-2.9B-preview-v1.safetensors");
    expect(graph["2"].inputs.type).toBe("stable_diffusion");
    expect(graph["6"].class_type).toBe("EmptyLatentImage");
  });
  test("inserts the selected installed LoRA and weight into the starter graph", () => {
    const data: Record<string, any> = inventory(["moss_image_sft_int8_convrot.safetensors"], ["qwen3.5_9b_w4a8_gptq.safetensors"], ["flux2-vae_small.safetensors"]);
    data.LoraLoaderModelOnly = { input: { required: { lora_name: [["moss/example.safetensors", WORKFLOW_LORA_PLACEHOLDER]] } } };
    const graph = workflowFromInventory(data, { name: "moss/example.safetensors", weight: 0.65 });
    expect(graph["900"]).toEqual({ class_type: "LoraLoaderModelOnly", inputs: { model: ["1", 0], lora_name: "moss/example.safetensors", strength_model: 0.65 } });
    expect(graph["100"]).toEqual({ class_type: "LoraLoader", inputs: { model: ["900", 0], clip: ["2", 0], lora_name: WORKFLOW_LORA_PLACEHOLDER, strength_model: 0, strength_clip: 0 } });
    expect(graph["7"].inputs.model).toEqual(["119", 0]);
    expect(() => workflowFromInventory(data, { name: "moss/missing.safetensors", weight: 1 })).toThrow("workflow_lora_missing");
    expect(() => workflowFromInventory(data, { name: "moss/example.safetensors", weight: 6 })).toThrow("workflow_lora_invalid");
    data.LoraLoaderModelOnly.input.required.lora_name[0].push("anima/wrong.safetensors");
    expect(() => workflowFromInventory(data, { name: "anima/wrong.safetensors", weight: 1 })).toThrow("workflow_lora_family_mismatch");
  });
  test("exports a separate extension starter and twenty inert Lumiverse LoRA slots", () => {
    const data: Record<string, any> = inventory(["moss_image_sft_int8_convrot.safetensors"], ["qwen3.5_9b_w4a8_gptq.safetensors"], ["flux2-vae_small.safetensors"]);
    data.LoraLoaderModelOnly = { input: { required: { lora_name: [["moss/example.safetensors", "anima/wrong.safetensors", WORKFLOW_LORA_PLACEHOLDER]] } } };
    const inertGraph = workflowFromInventory(data);
    expect(inertGraph["900"]).toBeUndefined();
    for (let slot = 0; slot < 20; slot++) {
      expect(inertGraph[String(100 + slot)].inputs.strength_model).toBe(0);
      expect(inertGraph[String(100 + slot)].inputs.strength_clip).toBe(0);
      expect(inertGraph[String(100 + slot)].inputs.lora_name).toBe(WORKFLOW_LORA_PLACEHOLDER);
    }
    expect(inertGraph["7"].inputs.model).toEqual(["119", 0]);

    const graph = workflowFromInventory(data, { name: "moss/example.safetensors", weight: 0.65 });
    for (let slot = 0; slot < 20; slot++) {
      const id = String(100 + slot);
      expect(graph[id].class_type).toBe("LoraLoader");
      expect(graph[id].inputs.model).toEqual(slot === 0 ? ["900", 0] : [String(99 + slot), 0]);
      expect(graph[id].inputs.clip).toEqual(slot === 0 ? ["2", 0] : [String(99 + slot), 1]);
      expect(graph[id].inputs.lora_name).toBe(WORKFLOW_LORA_PLACEHOLDER);
      expect(graph[id].inputs.strength_model).toBe(0);
    }
    expect(graph["7"].inputs.model).toEqual(["119", 0]);
  });
  test("includes the same twenty LoRA fields in text-to-image and image-to-image exports", () => {
    const data: Record<string, any> = inventory(["Anima-Turbo-v1.2.safetensors"], ["qwen_3_06b_base.safetensors"], ["qwen_image_vae.safetensors"]);
    data.LoraLoaderModelOnly = { input: { required: { lora_name: [[WORKFLOW_LORA_PLACEHOLDER]] } } };
    for (const node of ["LoadImage", "ImageScale", "VAEEncode"]) data[node] = {};

    const textToImage = workflowFromInventory(data);
    const imageToImage = workflowFromInventory(data, undefined, null, undefined, true);
    for (const graph of [textToImage, imageToImage]) {
      for (let slot = 0; slot < 20; slot++) {
        const id = String(100 + slot);
        expect(graph[id].class_type).toBe("LoraLoader");
        expect(graph[id].inputs.lora_name).toBe(WORKFLOW_LORA_PLACEHOLDER);
        expect(graph[id].inputs.strength_model).toBe(0);
        expect(graph[id].inputs.strength_clip).toBe(0);
      }
      expect(graph["7"].inputs.model).toEqual(["119", 0]);
      expect(graph["4"].inputs.clip).toEqual(["119", 1]);
      expect(graph["5"].inputs.clip).toEqual(["119", 1]);
    }
    expect(textToImage["6"].class_type).toBe("EmptyLatentImage");
    expect(imageToImage["12"].class_type).toBe("VAEEncode");
    expect(imageToImage["7"].inputs.latent_image).toEqual(["12", 0]);
  });
  test("uses the internal placeholder when no real LoRA is installed and hides it from starter choices", () => {
    const data: Record<string, any> = inventory(["moss_image_sft_int8_convrot.safetensors"], ["qwen3.5_9b_w4a8_gptq.safetensors"], ["flux2-vae_small.safetensors"]);
    data.LoraLoaderModelOnly = { input: { required: { lora_name: [[WORKFLOW_LORA_PLACEHOLDER]] } } };
    expect(workerLoraOptions(data)).toEqual([]);
    const graph = workflowFromInventory(data);
    expect(graph["900"]).toBeUndefined();
    expect(graph["100"].inputs).toMatchObject({ lora_name: WORKFLOW_LORA_PLACEHOLDER, strength_model: 0, strength_clip: 0 });
    expect(graph["119"].inputs).toMatchObject({ lora_name: WORKFLOW_LORA_PLACEHOLDER, strength_model: 0, strength_clip: 0 });
    expect(() => workflowFromInventory({ ...data, LoraLoader: { input: { required: { lora_name: [[]] } } } })).toThrow("workflow_lora_placeholder_missing");
  });
  test("refuses ambiguous checkpoints or families", () => {
    expect(() => workflowFromInventory(inventory(["one", "two"], ["qwen_3_06b_base.safetensors"], ["qwen_image_vae.safetensors"]))).toThrow("workflow_model_ambiguous");
    expect(() => workflowFromInventory(inventory(["one"], [], []))).toThrow("workflow_family_ambiguous");
  });
  test("adds the MOSS shift node after the LoRA stack, leaving defaults untouched", () => {
    const data: Record<string, any> = inventory(["moss.safetensors"], ["qwen3.5_9b_w4a8_gptq.safetensors"], ["flux2-vae_small.safetensors"]);
    data.LoraLoaderModelOnly = { input: { required: { lora_name: [["moss/example.safetensors", WORKFLOW_LORA_PLACEHOLDER]] } } };
    data.ModelSamplingAuraFlow = { input: { required: {} } };
    const lora = { name: "moss/example.safetensors", weight: 1 };
    const graph = workflowFromInventory(data, lora, 5);
    expect(graph["120"]).toEqual({ class_type: "ModelSamplingAuraFlow", inputs: { model: ["119", 0], shift: 5 } });
    expect(graph["7"].inputs.model).toEqual(["120", 0]);
    expect(workflowFromInventory(data, lora)["120"]).toBeUndefined();
    expect(() => workflowFromInventory(data, lora, -1)).toThrow("workflow_shift_invalid");
    const anima = inventory(["anima"], ["qwen_3_06b_base.safetensors"], ["qwen_image_vae.safetensors"]);
    expect(() => workflowFromInventory(anima, undefined, 5)).toThrow("workflow_shift_moss_only");
  });
  test("routes every generated image through SeedVR2 only when enabled", () => {
    const data: Record<string, any> = inventory(["moss_image_sft_int8_convrot.safetensors", "seedvr2_3b_int8_convrot.safetensors"], ["qwen3.5_9b_w4a8_gptq.safetensors"], ["flux2-vae_small.safetensors", "seedvr2_ema_vae_fp16.safetensors"]);
    for (const node of ["ImageScaleBy", "SeedVR2Preprocess", "SeedVR2Conditioning", "VAEEncode", "VAEDecode", "SeedVR2PostProcessing"]) data[node] = {};
    const graph = workflowFromInventory(data, undefined, null, { enabled: true, model: "seedvr2_3b_int8_convrot.safetensors", scale: 2 });
    expect(graph["9"].inputs.images).toEqual(["208", 0]);
    expect(graph["200"].inputs.scale_by).toBe(2);
    expect(graph["208"].inputs.images).toEqual(["207", 0]);
    expect(workflowFromInventory(data)["9"].inputs.images).toEqual(["8", 0]);
    expect(() => workflowFromInventory(data, undefined, null, { enabled: true, model: "not-a-seed-model.safetensors", scale: 2 })).toThrow("workflow_seedvr2_invalid");
    expect(() => workflowFromInventory(data, undefined, null, { enabled: true, model: "seedvr2_3b_int8_convrot.safetensors", scale: 5 })).toThrow("workflow_seedvr2_invalid");
    delete data.SeedVR2Conditioning;
    expect(() => workflowFromInventory(data, undefined, null, { enabled: true, model: "seedvr2_3b_int8_convrot.safetensors", scale: 2 })).toThrow("workflow_seedvr2_nodes_missing");
  });
  test("builds deterministic Lumiverse mappings for txt2img and img2img without mapping the starter LoRA", () => {
    const data: Record<string, any> = inventory(["moss_image_sft_int8_convrot.safetensors"], ["qwen3.5_9b_w4a8_gptq.safetensors"], ["flux2-vae_small.safetensors"]);
    data.LoraLoaderModelOnly = { input: { required: { lora_name: [["moss/starter.safetensors", WORKFLOW_LORA_PLACEHOLDER]] } } };
    for (const node of ["LoadImage", "ImageScale", "VAEEncode"]) data[node] = {};
    const lora = { name: "moss/starter.safetensors", weight: 1 };

    const txt = workflowFromInventory(data, lora, null, undefined, false);
    const txtMappings = workflowMappings(txt, false);
    expect(txtMappings).toContainEqual({ nodeId: "1", fieldName: "unet_name", mappedAs: "unet" });
    expect(txtMappings).toContainEqual({ nodeId: "4", fieldName: "text", mappedAs: "positive_prompt" });
    expect(txtMappings).toContainEqual({ nodeId: "5", fieldName: "text", mappedAs: "negative_prompt" });
    expect(txtMappings).toContainEqual({ nodeId: "6", fieldName: "width", mappedAs: "width" });
    expect(txtMappings).toContainEqual({ nodeId: "6", fieldName: "height", mappedAs: "height" });
    expect(txtMappings).toContainEqual({ nodeId: "7", fieldName: "seed", mappedAs: "seed" });
    expect(txtMappings).toContainEqual({ nodeId: "100", fieldName: "lora_name", mappedAs: "lora_name" });
    expect(txtMappings).toContainEqual({ nodeId: "119", fieldName: "strength_clip", mappedAs: "lora_strength_clip" });
    expect(txtMappings.some(m => m.nodeId === "900")).toBe(false);
    expect(txtMappings.some(m => m.mappedAs === "init_image")).toBe(false);
    expect(workflowDisplayName(txt, false)).toBe("moss_image_sft_int8_convrot (txt2img)");

    const img = workflowFromInventory(data, lora, null, undefined, true);
    const imgMappings = workflowMappings(img, true);
    expect(imgMappings).toContainEqual({ nodeId: "10", fieldName: "image", mappedAs: "init_image" });
    expect(imgMappings).toContainEqual({ nodeId: "11", fieldName: "width", mappedAs: "width" });
    expect(imgMappings).toContainEqual({ nodeId: "11", fieldName: "height", mappedAs: "height" });
    expect(imgMappings).toContainEqual({ nodeId: "7", fieldName: "denoise", mappedAs: "denoise" });
    expect(imgMappings.some(m => m.nodeId === "6")).toBe(false);
    expect(workflowDisplayName(img, true)).toBe("moss_image_sft_int8_convrot (img2img)");
  });
});
