import { validateWorkflowLora, validateWorkflowShift, type WorkflowLora } from "./workflow-export";
import { validateCivitaiSelection, type CivitaiSelection } from "./civitai";
import { requiredModelCacheVersion, requiredModelFiles, seedvr2RequiredFiles, validateWorkbookSettings, type WorkbookSettings } from "./workbook-settings";
import { bundledWorkbook } from "./workbook";
/** Automation orchestration with injected enclave and loopback transport. */
export interface AutomationSecrets {
  controlToken: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  tailnetKey: string;
  basicUser: string;
  basicPass: string;
}

export interface AutomationStore {
  get(key: string, user: string): Promise<string | null>;
  put(key: string, value: string, user: string): Promise<void>;
  delete?(key: string, user: string): Promise<void>;
}
export type GatewayCall = (path: string, method: string, token: string, body?: unknown) => Promise<any>;
const SECRETS = "automation-credentials-v1";
const STATE = "automation-tailnet-state-v1";
const DRIVE = "automation-drive-cache-v1";
const PICKER = "automation-picker-config-v1";
const GPU = "automation-gpu-preference-v1";
const IDLE = "automation-idle-preference-v1";
const CIVITAI_SELECTION = "automation-civitai-selection-v1";
const CIVITAI_HISTORY = "automation-civitai-history-v1";
const CIVITAI_TOKEN = "automation-civitai-token-v1";
const HF_TOKEN = "automation-hf-token-v1";
const WORKBOOK_SETTINGS = "automation-workbook-settings-v1";
const WORKFLOW_LORA = "automation-workflow-lora-v1";
const WORKFLOW_SHIFT = "automation-workflow-shift-v1";
const LORA_HISTORY = "automation-lora-history-v1";
const LORA_PENDING = "automation-lora-pending-v1";
const LORA_FAILURES = "automation-lora-failures-v1";
const LAST_STARTUP = "automation-last-startup-v1";
const IDLE_CHOICES = new Set([0, 5, 10, 15, 30]);
export type DriveFile = { id: string; name: string };
export type PickerConfig = { clientId: string; apiKey: string; projectNumber: string };
export type GpuPreference = { accelerator: string; shape: string };
export type GpuChoice = GpuPreference & { confirmNonDefault: boolean };
export function validGpuPreference(choice: any): choice is GpuPreference {
  return typeof choice?.accelerator === "string" && /^[A-Z0-9_]{1,40}$/.test(choice.accelerator) &&
    typeof choice?.shape === "string" && /^SHAPE_[A-Z0-9_]{1,40}$/.test(choice.shape);
}
const DEFAULT_FILES = ["moss_image_sft_int8_convrot.safetensors", "qwen3.5_9b_w4a8_gptq.safetensors", "flux2-vae_small.safetensors"];
const MODEL_FILES = new Set([...DEFAULT_FILES, "moss_image_base_int8_convrot.safetensors", "moss_image_base_bf16.safetensors", "moss_image_sft_bf16.safetensors", "Anima-2.9B-preview-v1.safetensors", "Anima-2.9B-preview-v1_int8_convrot.safetensors", "qwen_3_06b_base.safetensors", "qwen_image_vae.safetensors",
  "seedvr2_3b_int8_convrot.safetensors", "seedvr2_3b_fp8_e4m3fn.safetensors", "seedvr2_3b_fp16.safetensors", "seedvr2_3b_nvfp4.safetensors", "seedvr2_ema_vae_fp16.safetensors",
  ...["base-v1.0", "turbo-v1.0", "turbo-v1.1", "turbo-v1.2", "turbo-v1.2b", "aesthetic-v1.0", "aesthetic-v1.0b", "aesthetic-v1.1", "preview", "preview2", "preview3-base"].map(name => `anima-${name}.safetensors`)]);

export function driveSelectionIssue(files: DriveFile[]): string | null {
  if (!Array.isArray(files) || files.length === 0) return "drive_selection_empty";
  if (files.length > 64) return "drive_selection_too_many";
  if (files.some(f => !f || typeof f.id !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(f.id) || typeof f.name !== "string")) {
    return "drive_selection_metadata_missing";
  }
  if (files.some(f => !MODEL_FILES.has(f.name))) return "drive_selection_unrecognized";
  if (new Set(files.map(f => f.name)).size !== files.length) return "drive_selection_duplicate";
  return null;
}

export class AutomationController {
  constructor(private store: AutomationStore, private call: GatewayCall) {}

  async saveCivitaiSelection(user: string, selection: unknown): Promise<void> {
    if (!user) throw new Error("user_required");
    const selected = validateCivitaiSelection(selection);
    const history = await this.getCivitaiHistory(user);
    const updated = [selected, ...history.filter(item => item.version.id !== selected.version.id || item.fileId !== selected.fileId)].slice(0, 50);
    const encode = (value: unknown) => JSON.stringify(value).replace(/[\u007f-\uffff]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
    await this.store.put(CIVITAI_HISTORY, encode(updated), user);
    await this.store.put(CIVITAI_SELECTION, encode(selected), user);
  }

  async getCivitaiHistory(user: string): Promise<CivitaiSelection[]> {
    if (!user) throw new Error("user_required");
    const raw = await this.store.get(CIVITAI_HISTORY, user);
    const history = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(history) || history.length > 50) throw new Error("civitai_history_invalid");
    const selections = history.map(validateCivitaiSelection);
    const current = await this.getCivitaiSelection(user);
    if (current && !selections.some(item => item.version.id === current.version.id && item.fileId === current.fileId)) selections.unshift(current);
    return selections.slice(0, 50);
  }

  async selectCivitaiHistory(user: string, versionId: number, fileId: number): Promise<CivitaiSelection> {
    const selection = (await this.getCivitaiHistory(user)).find(item => item.version.id === versionId && item.fileId === fileId);
    if (!selection) throw new Error("civitai_selection_invalid");
    await this.saveCivitaiSelection(user, selection);
    return selection;
  }

  async getCivitaiSelection(user: string): Promise<CivitaiSelection | null> {
    if (!user) throw new Error("user_required");
    const raw = await this.store.get(CIVITAI_SELECTION, user);
    return raw ? validateCivitaiSelection(JSON.parse(raw)) : null;
  }

  private async cacheRequirements(user: string, settings: WorkbookSettings): Promise<string[]> {
    const model = String(settings.MODEL_CHOICE);
    let base: string[];
    if (model !== "Custom Civitai") base = requiredModelFiles(model);
    else {
      const selection = await this.getCivitaiSelection(user);
      base = !selection ? [] : selection.version.family === "anima" ? ["qwen_3_06b_base.safetensors", "qwen_image_vae.safetensors"] : ["qwen3.5_9b_w4a8_gptq.safetensors", "flux2-vae_small.safetensors"];
    }
    return [...base, ...seedvr2RequiredFiles(settings.ENABLE_SEEDVR2_UPSCALE === true, String(settings.SEEDVR2_MODEL))];
  }

  private civitaiCacheKey(selection: CivitaiSelection): string {
    return `automation-civitai-cache-${selection.version.id}-${selection.fileId}`;
  }

  async getCivitaiCache(user: string): Promise<DriveFile | null> {
    const selection = await this.getCivitaiSelection(user);
    if (!selection) return null;
    const raw = await this.store.get(this.civitaiCacheKey(selection), user);
    if (!raw) return null;
    const file = JSON.parse(raw);
    const expected = selection.version.files.find(f => f.id === selection.fileId)?.name;
    if (!file || file.name !== expected || typeof file.id !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(file.id)) throw new Error("civitai_cache_invalid");
    return { id: file.id, name: file.name };
  }

  async saveCivitaiCache(user: string, files: DriveFile[]): Promise<void> {
    const selection = await this.getCivitaiSelection(user);
    if (!selection) throw new Error("civitai_selection_required");
    const expected = selection.version.files.find(f => f.id === selection.fileId)?.name;
    if (!Array.isArray(files) || files.length !== 1 || files[0]?.name !== expected || typeof files[0].id !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(files[0].id)) throw new Error("civitai_cache_invalid");
    await this.store.put(this.civitaiCacheKey(selection), JSON.stringify({ id: files[0].id, name: files[0].name }).replace(/[\u007f-\uffff]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`), user);
  }

  async saveCivitaiToken(user: string, token: unknown): Promise<void> {
    if (!user) throw new Error("user_required");
    if (typeof token !== "string" || token.length > 1024 || /[^\x21-\x7e]/.test(token)) throw new Error("civitai_token_invalid");
    if (token) await this.store.put(CIVITAI_TOKEN, token, user);
  }

  async removeCivitaiToken(user: string): Promise<void> {
    if (!user) throw new Error("user_required");
    if (this.store.delete) await this.store.delete(CIVITAI_TOKEN, user);
    else await this.store.put(CIVITAI_TOKEN, "", user);
  }

  async civitaiTokenStatus(user: string): Promise<{ saved: boolean }> {
    if (!user) throw new Error("user_required");
    return { saved: Boolean(await this.store.get(CIVITAI_TOKEN, user)) };
  }

  async civitaiToken(user: string): Promise<string> {
    if (!user) throw new Error("user_required");
    return (await this.store.get(CIVITAI_TOKEN, user)) ?? "";
  }

  async saveHfToken(user: string, token: unknown): Promise<void> {
    if (!user) throw new Error("user_required");
    if (typeof token !== "string" || token.length > 1024 || /[^\x21-\x7e]/.test(token)) throw new Error("hf_token_invalid");
    if (token) await this.store.put(HF_TOKEN, token, user);
  }

  async removeHfToken(user: string): Promise<void> {
    if (!user) throw new Error("user_required");
    if (this.store.delete) await this.store.delete(HF_TOKEN, user);
    else await this.store.put(HF_TOKEN, "", user);
  }

  async hfTokenStatus(user: string): Promise<{ saved: boolean }> {
    if (!user) throw new Error("user_required");
    return { saved: Boolean(await this.store.get(HF_TOKEN, user)) };
  }

  async hfToken(user: string): Promise<string> {
    if (!user) throw new Error("user_required");
    return (await this.store.get(HF_TOKEN, user)) ?? "";
  }

  async saveWorkflowLora(user: string, input: unknown): Promise<void> {
    if (!user) throw new Error("user_required");
    await this.store.put(WORKFLOW_LORA, JSON.stringify(validateWorkflowLora(input)), user);
  }
  async getWorkflowLora(user: string): Promise<WorkflowLora> {
    if (!user) throw new Error("user_required");
    const saved = await this.store.get(WORKFLOW_LORA, user);
    return validateWorkflowLora(saved ? JSON.parse(saved) : { name: "", weight: 1 });
  }
  async saveWorkflowShift(user: string, shift: unknown): Promise<void> {
    if (!user) throw new Error("user_required");
    await this.store.put(WORKFLOW_SHIFT, JSON.stringify(validateWorkflowShift(shift)), user);
  }
  async getWorkflowShift(user: string): Promise<number | null> {
    if (!user) throw new Error("user_required");
    const saved = await this.store.get(WORKFLOW_SHIFT, user);
    return validateWorkflowShift(saved === null ? null : JSON.parse(saved));
  }

  async getLoraHistory(user: string): Promise<Array<{ id: string; name: string; url: string }>> {
    if (!user) throw new Error("user_required");
    const raw = await this.store.get(LORA_HISTORY, user);
    const entries = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(entries) || entries.length > 100) throw new Error("lora_history_invalid");
    return entries;
  }

  async getLoraFailures(user: string): Promise<Array<{ index: number; reason: string }> | null> {
    if (!user) throw new Error("user_required");
    const raw = await this.store.get(LORA_FAILURES, user);
    if (raw === null) return null;
    const entries = JSON.parse(raw);
    if (!Array.isArray(entries) || entries.length > 100 || entries.some((item: any) => !Number.isSafeInteger(item?.index) || item.index < 1 || item.index > 100 || !["access_denied", "http_error", "invalid_file", "network_error", "download_failed"].includes(item.reason))) throw new Error("lora_failure_report_invalid");
    return entries;
  }

  private async recordLoraHistory(user: string, installed: unknown): Promise<void> {
    if (!Array.isArray(installed)) return;
    const pending = await this.store.get(LORA_PENDING, user);
    if (!pending) return;
    const allowed = new Set(JSON.parse(pending) as string[]);
    const history = await this.getLoraHistory(user);
    for (const item of installed.slice(0, 100)) {
      if (typeof item?.url !== "string" || !allowed.has(item.url) || typeof item.name !== "string" ||
          item.name.length > 255 || !/^[^/\\\x00-\x1f\x7f]+\.safetensors$/i.test(item.name)) continue;
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(item.url));
      const id = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
      const old = history.findIndex(entry => entry.id === id);
      if (old >= 0) history.splice(old, 1);
      history.unshift({ id, name: item.name, url: item.url });
    }
    await this.store.put(LORA_HISTORY, JSON.stringify(history.slice(0, 100)).replace(/[\u007f-\uffff]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`), user);
  }

  async saveWorkbookSettings(user: string, input: unknown): Promise<void> {
    if (!user) throw new Error("user_required");
    const settings = validateWorkbookSettings(input);
    await this.store.put(WORKBOOK_SETTINGS, JSON.stringify(settings), user);
  }

  async getWorkbookSettings(user: string): Promise<WorkbookSettings> {
    if (!user) throw new Error("user_required");
    const saved = await this.store.get(WORKBOOK_SETTINGS, user);
    return validateWorkbookSettings(saved ? JSON.parse(saved) : {});
  }

  async saveGpuPreference(user: string, choice: GpuPreference): Promise<void> {
    if (!user) throw new Error("user_required");
    if (!validGpuPreference(choice)) throw new Error("gpu_preference_invalid");
    await this.store.put(GPU, JSON.stringify({ accelerator: choice.accelerator, shape: choice.shape }), user);
  }

  async getGpuPreference(user: string): Promise<GpuPreference | null> {
    if (!user) throw new Error("user_required");
    const saved = await this.store.get(GPU, user);
    if (!saved) return null;
    const choice = JSON.parse(saved);
    if (!validGpuPreference(choice)) throw new Error("gpu_preference_invalid");
    return { accelerator: choice.accelerator, shape: choice.shape };
  }

  async savePickerConfig(user: string, config: PickerConfig): Promise<void> {
    if (!user || !config || typeof config.clientId !== "string" ||
        typeof config.apiKey !== "string" || typeof config.projectNumber !== "string" ||
        (config.projectNumber.trim() !== "" && !/^\d+$/.test(config.projectNumber.trim()))) {
      throw new Error("picker_config_invalid");
    }
    await this.store.put(PICKER, JSON.stringify({ clientId: config.clientId.trim(), apiKey: config.apiKey.trim(),
      projectNumber: config.projectNumber.trim() }), user);
  }

  async getPickerConfig(user: string): Promise<PickerConfig | null> {
    if (!user) throw new Error("user_required");
    const saved = await this.store.get(PICKER, user);
    if (!saved) return null;
    const config = JSON.parse(saved);
    return { clientId: config.clientId, apiKey: config.apiKey, projectNumber: config.projectNumber };
  }

  async save(user: string, secrets: AutomationSecrets): Promise<void> {
    if (!user || !secrets || typeof secrets !== "object") throw new Error("invalid_credentials");
    const saved = await this.store.get(SECRETS, user);
    const previous: Partial<AutomationSecrets> = saved ? JSON.parse(saved) : {};
    const keys: (keyof AutomationSecrets)[] = ["controlToken", "clientId", "clientSecret", "refreshToken", "tailnetKey", "basicUser", "basicPass"];
    const merged = {} as AutomationSecrets;
    for (const key of keys) {
      const incoming = secrets[key];
      if (incoming !== undefined && typeof incoming !== "string") throw new Error("invalid_credentials");
      const value = incoming?.trim() ? incoming : previous[key];
      merged[key] = value || "";
    }
    if (merged.basicUser && !/^[^:\s]+$/.test(merged.basicUser)) throw new Error("invalid_basic_user");
    await this.store.put(SECRETS, JSON.stringify(merged), user);
  }

  async saveDriveFiles(user: string, files: DriveFile[]): Promise<{ saved: true; complete: boolean; missing: string[] }> {
    if (!user) throw new Error("user_required");
    const issue = driveSelectionIssue(files);
    if (issue) throw new Error(issue);
    const saved = await this.store.get(DRIVE, user);
    const previous = saved ? JSON.parse(saved) as DriveFile[] : [];
    const merged = new Map(previous.map(file => [file.name, file]));
    for (const file of files) merged.set(file.name, { id: file.id, name: file.name });
    const allFiles = [...merged.values()];
    const settings = await this.getWorkbookSettings(user);
    const missing = (await this.cacheRequirements(user, settings)).filter(name => !merged.has(name));
    await this.store.put(DRIVE, JSON.stringify(allFiles), user);
    return { saved: true, complete: missing.length === 0, missing };
  }

  async clearDriveFiles(user: string): Promise<{ saved: false }> {
    if (!user) throw new Error("user_required");
    await this.store.put(DRIVE, "[]", user);
    return { saved: false };
  }

  async credentialsStatus(user: string): Promise<{ saved: boolean }> {
    if (!user) throw new Error("user_required");
    const saved = await this.store.get(SECRETS, user);
    const values = saved ? JSON.parse(saved) : {};
    return { saved: ["controlToken", "clientId", "clientSecret", "refreshToken", "tailnetKey", "basicUser", "basicPass"].every(key => typeof values[key] === "string" && values[key].trim()) };
  }

  async driveStatus(user: string): Promise<{ saved: boolean; missing: string[]; savedNames: string[] }> {
    if (!user) throw new Error("user_required");
    const saved = await this.store.get(DRIVE, user);
    const files: DriveFile[] = saved ? JSON.parse(saved) : [];
    if (!Array.isArray(files) || (files.length > 0 && driveSelectionIssue(files))) throw new Error("drive_selection_invalid");
    const settings = await this.getWorkbookSettings(user);
    return { saved: files.length > 0, missing: (await this.cacheRequirements(user, settings)).filter(name => !files.some(file => file.name === name)), savedNames: files.map(file => file.name) };
  }

  private async secrets(user: string): Promise<AutomationSecrets> {
    if (!user) throw new Error("user_required");
    const saved = await this.store.get(SECRETS, user);
    if (!saved) throw new Error("credentials_required");
    const values = JSON.parse(saved) as AutomationSecrets;
    for (const key of ["controlToken", "clientId", "clientSecret", "refreshToken", "tailnetKey", "basicUser", "basicPass"] as const) {
      if (typeof values[key] !== "string" || !values[key].trim()) throw new Error(`missing_${key.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`)}`);
    }
    return values;
  }

  async status(user: string): Promise<any> {
    const s = await this.secrets(user);
    await this.call("/gateway/v1/runtime/credentials", "POST", s.controlToken,
      { client_id: s.clientId, client_secret: s.clientSecret, refresh_token: s.refreshToken });
    return this.call("/gateway/v1/runtime", "GET", s.controlToken);
  }

  async gpuSpecs(user: string): Promise<any> {
    const s = await this.secrets(user);
    await this.call("/gateway/v1/runtime/credentials", "POST", s.controlToken,
      { client_id: s.clientId, client_secret: s.clientSecret, refresh_token: s.refreshToken });
    return this.call("/gateway/v1/runtime/specs", "GET", s.controlToken);
  }

  async start(user: string, choice?: GpuChoice): Promise<void> {
    const s = await this.secrets(user);
    if (choice) await this.saveGpuPreference(user, choice);
    const savedState = await this.store.get(STATE, user);
    const state = savedState ? JSON.parse(savedState) : {};
    const savedDrive = await this.store.get(DRIVE, user);
    const driveFiles = savedDrive ? JSON.parse(savedDrive) as DriveFile[] : [];
    if (!Array.isArray(driveFiles) || (driveFiles.length > 0 && driveSelectionIssue(driveFiles))) throw new Error("drive_selection_invalid");
    const workbookSettings = await this.getWorkbookSettings(user);
    const custom = workbookSettings.MODEL_CHOICE === "Custom Civitai" ? await this.getCivitaiSelection(user) : null;
    if (workbookSettings.MODEL_CHOICE === "Custom Civitai" && !custom) throw new Error("civitai_selection_required");
    const requiredFiles = await this.cacheRequirements(user, workbookSettings);
    const customCache = custom ? await this.getCivitaiCache(user) : null;
    const filesToRestore = driveFiles.filter(file => requiredFiles.includes(file.name));
    if (customCache) filesToRestore.push(customCache);
    const existing = await this.call("/gateway/v1/runtime/bootstrap", "GET", s.controlToken);
    if (existing.status !== "idle") throw new Error("bootstrap_result_pending");
    if (existing.workbook_transfer !== 1 || existing.bootstrap_allocation !== 1) throw new Error("gateway_workbook_update_required");
    if ((existing.model_cache ?? 1) < requiredModelCacheVersion(String(workbookSettings.MODEL_CHOICE))) throw new Error("gateway_model_cache_update_required");
    const loraUrls = String(workbookSettings.LORA_URLS).replace(/\n/g, ",").split(",").map(url => url.trim()).filter(Boolean);
    const needsCivitai = loraUrls.some(url => { try { const host = new URL(url).hostname.toLowerCase(); return ["civitai.com", "www.civitai.com", "civitai.red", "www.civitai.red"].includes(host); } catch { return false; } });
    const loraToken = needsCivitai ? await this.civitaiToken(user) : "";
    if (loraToken && existing.lora_downloads !== 1) throw new Error("gateway_lora_update_required");
    const hfToken = await this.hfToken(user);
    if (hfToken && existing.hf_token !== 1) throw new Error("gateway_hf_token_update_required");
    const workbook = await bundledWorkbook(workbookSettings);
    await this.call("/gateway/v1/runtime/workbook-check", "POST", s.controlToken, { workbook });
    await this.call("/gateway/v1/runtime/credentials", "POST", s.controlToken,
      { client_id: s.clientId, client_secret: s.clientSecret, refresh_token: s.refreshToken });
    if (filesToRestore.length) await this.call("/gateway/v1/runtime/cache-check", "POST", s.controlToken, { files: filesToRestore });
    const idleMinutes = await this.getIdlePreference(user);
    if (idleMinutes !== null) await this.call("/gateway/v1/runtime/idle", "PUT", s.controlToken, { minutes: idleMinutes });
    await this.store.put(LORA_PENDING, JSON.stringify(loraUrls), user);
    await this.call("/gateway/v1/runtime/bootstrap", "POST", s.controlToken,
      { allocate: choice ? { accelerator: choice.accelerator, shape: choice.shape, confirm_non_default: choice.confirmNonDefault } : {},
        ts_authkey: s.tailnetKey, basic_user: s.basicUser, basic_pass: s.basicPass, state, drive_files: filesToRestore, workbook, ...(loraToken ? { lora_civitai_token: loraToken } : {}), ...(hfToken ? { hf_token: hfToken } : {}), ...(custom ? { civitai: { ...custom, token: await this.civitaiToken(user) } } : {}) });
  }

  async lastStartup(user: string): Promise<{ error: string; at: string } | null> {
    if (!user) throw new Error("user_required");
    const raw = await this.store.get(LAST_STARTUP, user);
    if (!raw) return null;
    const result = JSON.parse(raw);
    if (!result || typeof result.error !== "string" || !/^[a-z0-9_]{1,80}$/.test(result.error) ||
        typeof result.at !== "string" || !Number.isFinite(Date.parse(result.at))) throw new Error("startup_record_invalid");
    return { error: result.error, at: result.at };
  }

  async poll(user: string): Promise<{ status: string; workerHealthy?: boolean; error?: string; loraFailed?: Array<{ index: number; reason: string }> }> {
    const { controlToken } = await this.secrets(user);
    const job = await this.call("/gateway/v1/runtime/bootstrap", "GET", controlToken);
    if (job.status !== "finished") return { status: job.status };
    if (job.httpStatus !== 200 || !job.result?.ok) {
      // Clear only after capturing a nonsecret failure, permitting an explicit retry.
      const error = typeof job.result?.error === "string" && /^[a-z0-9_]{1,80}$/.test(job.result.error) ? job.result.error : "bootstrap_failed";
      await this.store.put(LAST_STARTUP, JSON.stringify({ error, at: new Date().toISOString() }), user);
      await this.call("/gateway/v1/runtime/bootstrap", "DELETE", controlToken);
      return { status: "failed", error };
    }
    if (!job.result.state || typeof job.result.state["tailscaled.state"] !== "string") {
      throw new Error("identity_missing");
    }
    // Save before acknowledging: an enclave failure must leave the job recoverable.
    await this.store.put(STATE, JSON.stringify(job.result.state), user);
    await this.recordLoraHistory(user, job.result.loraInstalled);
    if (Array.isArray(job.result.loraFailed)) await this.store.put(LORA_FAILURES, JSON.stringify(job.result.loraFailed), user);
    else await this.store.put(LORA_FAILURES, "[]", user);
    await this.call("/gateway/v1/runtime/bootstrap", "DELETE", controlToken);
    return { status: "finished", workerHealthy: job.result.workerHealthy === true,
      ...(Array.isArray(job.result.loraFailed) ? { loraFailed: job.result.loraFailed } : {}),
      ...(typeof job.result.error === "string" && /^[a-z0-9_]+$/.test(job.result.error) ? { error: job.result.error } : {}) };
  }

  async recover(user: string): Promise<any> {
    const s = await this.secrets(user);
    await this.call("/gateway/v1/runtime/credentials", "POST", s.controlToken,
      { client_id: s.clientId, client_secret: s.clientSecret, refresh_token: s.refreshToken });
    return this.call("/gateway/v1/runtime/recover", "POST", s.controlToken, { confirmed: true });
  }

  async restartWorker(user: string): Promise<any> {
    const { controlToken } = await this.secrets(user);
    return this.call("/gateway/v1/worker/restart", "POST", controlToken, {});
  }

  async stop(user: string, force = false): Promise<any> {
    const s = await this.secrets(user);
    await this.call("/gateway/v1/runtime/credentials", "POST", s.controlToken,
      { client_id: s.clientId, client_secret: s.clientSecret, refresh_token: s.refreshToken });
    // A restarted gateway discovers its owned runtime before deletion.
    await this.call("/gateway/v1/runtime", "GET", s.controlToken);
    return this.call(`/gateway/v1/runtime${force ? "?force=1" : ""}`, "DELETE", s.controlToken);
  }

  async getIdlePreference(user: string): Promise<number | null> {
    if (!user) throw new Error("user_required");
    const saved = await this.store.get(IDLE, user);
    if (saved === null) return null;
    const minutes = JSON.parse(saved);
    if (typeof minutes !== "number" || !IDLE_CHOICES.has(minutes)) throw new Error("idle_minutes_invalid");
    return minutes;
  }

  async idle(user: string, minutes: number): Promise<any> {
    if (!IDLE_CHOICES.has(minutes)) throw new Error("idle_minutes_invalid");
    const { controlToken } = await this.secrets(user);
    const result = await this.call("/gateway/v1/runtime/idle", "PUT", controlToken, { minutes });
    await this.store.put(IDLE, JSON.stringify(minutes), user);
    return result;
  }
}
