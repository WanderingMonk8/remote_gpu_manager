/**
 * Remote GPU Manager — Spindle backend (M1).
 *
 * Responsibilities in M1 are deliberately thin: report the status of the
 * loopback host gateway and the upstream worker to the frontend panel.
 * The status probe performs exactly one allowlisted GET (/system_stats)
 * through the gateway — which itself forwards it upstream with injected
 * credentials. No provisioning calls, no token-guarded endpoints.
 */

import { AutomationController } from "./automation";
import { workflowFromInventory, workerLoraOptions } from "./workflow-export";
import { bundledWorkbook } from "./workbook";
import { parseCivitaiUrl, parseCivitaiVersion } from "./civitai";
import { GoogleReconnect } from "./google-reconnect";
import { probeKaggleWorker, validateKaggleWorkerUrl } from "./kaggle";
import { callKaggleMcp, startKaggleSession, stopKaggleSession, validateKaggleSessionConfig, type KaggleMcpCall } from "./kaggle-session";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

const DEFAULT_GATEWAY_URL = "http://127.0.0.1:8189";
const KAGGLE_WORKER_URL_KEY = "kaggle-worker-url-v1";
const KAGGLE_SESSION_CONFIG_KEY = "kaggle-session-config-v1";

const kaggleMcpCall: KaggleMcpCall = (token, name, request) => callKaggleMcp(token, name, request, async (url, init) => {
  const response = await spindle.cors(String(url), {
    method: init?.method ?? "POST",
    headers: init?.headers as Record<string, string> | undefined,
    body: typeof init?.body === "string" ? init.body : undefined,
  });
  return new Response(response.body, { status: response.status });
});

const automation = new AutomationController(
  { get: (key, user) => spindle.enclave.get(key, user), put: (key, value, user) => spindle.enclave.put(key, value, user), delete: async (key, user) => { await spindle.enclave.delete(key, user); } },
  async (path, method, token, body) => {
    // Never send credentials to the configurable status-probe URL.
    const res = await spindle.cors(`${DEFAULT_GATEWAY_URL}${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let data: any;
    try { data = JSON.parse(res.body); } catch { throw new Error("gateway_invalid_response"); }
    if (res.status < 200 || res.status >= 300) {
      const code = typeof data?.error === "string" && /^[a-z_]+$/.test(data.error) ? data.error : "gateway_error";
      throw new Error(code);
    }
    return data;
  },
);

const googleReconnect = new GoogleReconnect({
  state: () => spindle.oauth.createState(),
  getSecret: async (user, clientId) => {
    const raw = await spindle.enclave.get("google-web-reconnect-v1", user);
    if (!raw) return "";
    const saved = JSON.parse(raw);
    return saved.clientId === clientId && typeof saved.secret === "string" ? saved.secret : "";
  },
  commit: async (user, clientId, secret, refreshToken) => {
    await spindle.enclave.put("google-web-reconnect-v1", JSON.stringify({ clientId, secret }), user);
    await automation.save(user, { clientId, clientSecret: secret, refreshToken } as any);
  },
  request: async (url, options) => await spindle.cors(url, options) as { status: number; body: string },
});

spindle.oauth.onCallback(async params => {
  const pendingUser = googleReconnect.pendingUser(params.state);
  try {
    const user = await googleReconnect.finish(params);
    spindle.sendToFrontend({ type: "automation_result", action: "automation_google_reconnected", result: { saved: true } }, user);
  } catch (error) {
    const code = error instanceof Error && /^google_reconnect_(expired|cancelled|token_network|exchange_failed|invalid_client|invalid_grant|access_missing|refresh_missing|scope_missing|colab_network|colab_denied|colab_check_failed|save_failed)$/.test(error.message) ? error.message : "google_reconnect_failed";
    if (pendingUser) spindle.sendToFrontend({ type: "automation_error", action: "automation_google_reconnected", error: code }, pendingUser);
    throw new Error(code);
  }
});

async function civitaiMetadata(path: string, user: string): Promise<any> {
  if (!/^\/api\/v1\/(?:models|model-versions)\/[1-9]\d{0,14}$/.test(path)) throw new Error("civitai_url_invalid");
  const token = await automation.civitaiToken(user);
  const response = await spindle.cors(`https://civitai.com${path}`, { method: "GET", headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (response.status === 401 || response.status === 403) throw new Error("civitai_access_required");
  if (response.status !== 200 || typeof response.body !== "string" || response.body.length > 2_000_000) throw new Error("civitai_lookup_failed");
  try { return JSON.parse(response.body); } catch { throw new Error("civitai_lookup_failed"); }
}

async function getGatewayUrl(): Promise<string> {
  const saved = await spindle.storage.getJson<{ url?: string }>("gateway-url.json", { fallback: {} });
  return saved.url ?? DEFAULT_GATEWAY_URL;
}

function hintForStatus(status: number, body?: unknown): string | undefined {
  if (status === 502 && (body as any)?.error === "upstream_dns_unresolved") {
    return "The gateway cannot resolve the worker's tunnel hostname. It may be new, offline, or no longer current. Wait for DNS propagation, then check the worker; if it persists, verify the active tunnel address.";
  }
  switch (status) {
    case 401:
      return "Worker is reachable but rejected the upstream credentials — check the tunnel Basic Auth values saved under Automation credentials.";
    case 404:
      return "HTTP 404 from the worker. Check that the active tunnel points to the ComfyUI worker and that it serves /system_stats.";
    case 502:
      return "Gateway is up but its upstream fetch failed (network/DNS/TLS from the Lumiverse host). See gateway host logs for '[rgm-gateway] upstream fetch failed'.";
    case 504:
      return "Upstream timed out — worker may be overloaded or the tunnel path is slow.";
    default:
      return undefined;
  }
}

spindle.onFrontendMessage(async (payload: any, userId?: string) => {
  if (typeof payload?.type === "string" && payload.type.startsWith("automation_")) {
    try {
      if (!userId) throw new Error("user_required");
      let result: unknown;
      switch (payload.type) {
        case "automation_kaggle_connect": {
          const url = validateKaggleWorkerUrl(payload.url);
          result = await probeKaggleWorker(url, endpoint => spindle.cors(endpoint, { method: "GET" }));
          await automation.adoptKaggleWorker(userId, url);
          await spindle.enclave.put(KAGGLE_WORKER_URL_KEY, url, userId);
          break;
        }
        case "automation_kaggle_url_get": {
          const saved = await spindle.enclave.get(KAGGLE_WORKER_URL_KEY, userId);
          let url = "";
          if (saved) {
            try { url = validateKaggleWorkerUrl(saved); } catch { url = ""; }
          }
          result = { url };
          break;
        }
        case "automation_kaggle_url_forget": {
          await automation.forgetKaggleWorker(userId);
          await spindle.enclave.delete(KAGGLE_WORKER_URL_KEY, userId);
          result = { cleared: true };
          break;
        }
        case "automation_kaggle_session_config_get": {
          const raw = await spindle.enclave.get(KAGGLE_SESSION_CONFIG_KEY, userId);
          let saved: any = {};
          try { saved = raw ? JSON.parse(raw) : {}; } catch { saved = {}; }
          result = { slug: typeof saved.slug === "string" ? saved.slug : "", machineShape: typeof saved.machineShape === "string" ? saved.machineShape : "GPU_T4_X2", tokenSaved: typeof saved.token === "string" && saved.token.length > 0, running: saved.sessionActive === true };
          break;
        }
        case "automation_kaggle_session_config_save": {
          const raw = await spindle.enclave.get(KAGGLE_SESSION_CONFIG_KEY, userId);
          let previous: any = {};
          try { previous = raw ? JSON.parse(raw) : {}; } catch { previous = {}; }
          const token = typeof payload.token === "string" && payload.token.trim() ? payload.token.trim() : previous.token;
          const config = validateKaggleSessionConfig({ token, slug: payload.slug, machineShape: payload.machineShape });
          await spindle.enclave.put(KAGGLE_SESSION_CONFIG_KEY, JSON.stringify({ ...config, ...(previous.sessionActive === true ? { sessionActive: true } : {}), ...(Number.isSafeInteger(previous.sessionId) ? { sessionId: previous.sessionId } : {}) }), userId);
          result = { saved: true, tokenSaved: true, slug: config.slug, machineShape: config.machineShape };
          break;
        }
        case "automation_kaggle_session_start": {
          const raw = await spindle.enclave.get(KAGGLE_SESSION_CONFIG_KEY, userId);
          if (!raw) throw new Error("kaggle_session_config_missing");
          const saved = JSON.parse(raw);
          if (saved?.sessionActive === true) throw new Error("kaggle_session_already_running");
          const config = validateKaggleSessionConfig(saved);
          const started = await startKaggleSession(config, kaggleMcpCall);
          await spindle.enclave.put(KAGGLE_SESSION_CONFIG_KEY, JSON.stringify({ ...config, sessionActive: true, ...(started.sessionId ? { sessionId: started.sessionId } : {}) }), userId);
          result = { started: true, sessionIdKnown: started.sessionId !== null, status: started.status, notebookUrl: `https://www.kaggle.com/code/${config.slug}` };
          break;
        }
        case "automation_kaggle_session_stop": {
          const raw = await spindle.enclave.get(KAGGLE_SESSION_CONFIG_KEY, userId);
          if (!raw) throw new Error("kaggle_session_config_missing");
          const saved = JSON.parse(raw);
          if (!Number.isSafeInteger(saved?.sessionId) || saved.sessionId <= 0) throw new Error("kaggle_session_id_missing");
          await stopKaggleSession(saved.token, saved.sessionId, kaggleMcpCall);
          await spindle.enclave.put(KAGGLE_SESSION_CONFIG_KEY, JSON.stringify({ token: saved.token, slug: saved.slug, machineShape: saved.machineShape }), userId);
          result = { stopped: true };
          break;
        }
        case "automation_kaggle_session_tracking_clear": {
          const raw = await spindle.enclave.get(KAGGLE_SESSION_CONFIG_KEY, userId);
          if (!raw) throw new Error("kaggle_session_config_missing");
          const saved = JSON.parse(raw);
          await spindle.enclave.put(KAGGLE_SESSION_CONFIG_KEY, JSON.stringify({ token: saved.token, slug: saved.slug, machineShape: saved.machineShape }), userId);
          result = { cleared: true };
          break;
        }
        case "automation_google_reconnect": {
          const config = await automation.getPickerConfig(userId);
          result = await googleReconnect.begin(userId, config?.clientId ?? "", payload.secret ?? "", payload.origin, spindle.oauth.getCallbackUrl());
          break;
        }
        case "automation_save":
          await automation.save(userId, payload.secrets);
          result = { saved: true };
          break;
        case "automation_civitai_lookup": {
          const parsed = parseCivitaiUrl(payload.url);
          if (parsed.versionId) {
            const version = parseCivitaiVersion(await civitaiMetadata(`/api/v1/model-versions/${parsed.versionId}`, userId));
            if (parsed.modelId && parsed.modelId !== version.modelId) throw new Error("civitai_model_mismatch");
            result = { version };
          } else {
            const model = await civitaiMetadata(`/api/v1/models/${parsed.modelId}`, userId);
            if (model?.type !== "Checkpoint" || !Array.isArray(model.modelVersions)) throw new Error("civitai_model_unsupported");
            const versions = model.modelVersions.filter((v: any) => Number.isSafeInteger(v?.id) && v.id > 0).slice(0, 100)
              .map((v: any) => ({ id: v.id, name: typeof v.name === "string" ? v.name.slice(0, 120) : "Version" }));
            if (!versions.length) throw new Error("civitai_lookup_failed");
            result = { modelId: parsed.modelId, versions };
          }
          break;
        }
        case "automation_civitai_version": {
          if (!Number.isSafeInteger(payload.versionId) || payload.versionId <= 0) throw new Error("civitai_url_invalid");
          result = { version: parseCivitaiVersion(await civitaiMetadata(`/api/v1/model-versions/${payload.versionId}`, userId)) };
          break;
        }
        case "automation_civitai_cache_get":
          result = { saved: Boolean(await automation.getCivitaiCache(userId)) }; break;
        case "automation_civitai_cache_save":
          await automation.saveCivitaiCache(userId, payload.files); result = { saved: true }; break;
        case "automation_civitai_selection_get":
          result = { selection: await automation.getCivitaiSelection(userId), history: await automation.getCivitaiHistory(userId) }; break;
        case "automation_civitai_history_select": {
          if (!Number.isSafeInteger(payload.versionId) || !Number.isSafeInteger(payload.fileId)) throw new Error("civitai_selection_invalid");
          const selection = await automation.selectCivitaiHistory(userId, payload.versionId, payload.fileId);
          result = { selection, history: await automation.getCivitaiHistory(userId) }; break;
        }
        case "automation_civitai_selection_save": {
          if (!Number.isSafeInteger(payload.versionId) || !Number.isSafeInteger(payload.fileId)) throw new Error("civitai_selection_invalid");
          const version = parseCivitaiVersion(await civitaiMetadata(`/api/v1/model-versions/${payload.versionId}`, userId));
          await automation.saveCivitaiSelection(userId, { version, fileId: payload.fileId });
          result = { selection: await automation.getCivitaiSelection(userId), history: await automation.getCivitaiHistory(userId) }; break;
        }
        case "automation_civitai_token_save":
          await automation.saveCivitaiToken(userId, payload.token); result = await automation.civitaiTokenStatus(userId); break;
        case "automation_civitai_token_remove":
          await automation.removeCivitaiToken(userId); result = await automation.civitaiTokenStatus(userId); break;
        case "automation_civitai_token_status":
          result = await automation.civitaiTokenStatus(userId); break;
        case "automation_credentials_status":
          result = await automation.credentialsStatus(userId);
          break;
        case "automation_drive_status":
          result = await automation.driveStatus(userId);
          break;
        case "automation_save_drive":
          result = await automation.saveDriveFiles(userId, payload.files);
          break;
        case "automation_clear_drive":
          result = await automation.clearDriveFiles(userId);
          break;
        case "automation_picker_config_save":
          await automation.savePickerConfig(userId, payload.config);
          result = { saved: true };
          break;
        case "automation_picker_config_get":
          result = { config: await automation.getPickerConfig(userId) };
          break;
        case "automation_start": {
          const settings = await automation.getWorkbookSettings(userId);
          if (settings.MODEL_CHOICE === "Custom Civitai") {
            const saved = await automation.getCivitaiSelection(userId);
            if (!saved) throw new Error("civitai_selection_required");
            if (!await automation.getCivitaiCache(userId)) {
              const fresh = parseCivitaiVersion(await civitaiMetadata(`/api/v1/model-versions/${saved.version.id}`, userId));
              const oldFile = saved.version.files.find(f => f.id === saved.fileId);
              const newFile = fresh.files.find(f => f.id === saved.fileId);
              if (!oldFile || !newFile || fresh.modelId !== saved.version.modelId || fresh.family !== saved.version.family ||
                  newFile.name !== oldFile.name || newFile.sizeKB !== oldFile.sizeKB || newFile.sha256 !== oldFile.sha256) throw new Error("civitai_metadata_changed");
            }
          }
          await automation.start(userId, payload.choice);
          result = { status: "running" };
          break;
        }
        case "automation_workbook_settings_get":
          result = { settings: await automation.getWorkbookSettings(userId) }; break;
        case "automation_workbook_settings_save":
          await automation.saveWorkbookSettings(userId, payload.settings);
          result = { saved: true }; break;
        case "automation_workflow_lora_get": result = { lora: await automation.getWorkflowLora(userId) }; break;
        case "automation_lora_history_get":
          result = { entries: (await automation.getLoraHistory(userId)).map(({ id, name }) => ({ id, name })) }; break;
        case "automation_lora_history_url": {
          const entry = (await automation.getLoraHistory(userId)).find(item => item.id === payload.id);
          if (!entry) throw new Error("lora_history_not_found");
          result = { url: entry.url }; break;
        }
        case "automation_workflow_lora_save": await automation.saveWorkflowLora(userId, payload.lora); result = { saved: true }; break;
        case "automation_workflow_shift_get": result = { shift: await automation.getWorkflowShift(userId) }; break;
        case "automation_workflow_shift_save": await automation.saveWorkflowShift(userId, payload.shift); result = { saved: true }; break;
        case "automation_workflow_lora_options": {
          const workerRoute = payload.provider === "kaggle" ? "/kaggle" : "";
          const response = await spindle.cors(`${DEFAULT_GATEWAY_URL}${workerRoute}/object_info/LoraLoaderModelOnly`, { method: "GET" });
          if (response.status !== 200) throw new Error("workflow_worker_unreachable");
          let data: any; try { data = JSON.parse(response.body); } catch { throw new Error("workflow_lora_inventory_invalid"); }
          result = { options: workerLoraOptions(data), failures: await automation.getLoraFailures(userId) }; break;
        }
        case "automation_workflow_download": {
          const workerRoute = payload.provider === "kaggle" ? "/kaggle" : "";
          const provider = workerRoute ? "kaggle" : "colab";
          const inventory: Record<string, unknown> = {};
          const lora = await automation.getWorkflowLora(userId);
          const shift = await automation.getWorkflowShift(userId);
          const settings = await automation.getWorkbookSettings(userId);
          const seedvr2Enabled = settings.ENABLE_SEEDVR2_UPSCALE === true;
          const imageToImage = payload.imageToImage === true;
          const seedvr2Nodes = seedvr2Enabled ? ["ImageScaleBy", "SeedVR2Preprocess", "SeedVR2Conditioning", "VAEEncode", "VAEDecode", "SeedVR2PostProcessing"] : [];
          const imageNodes = imageToImage ? ["LoadImage", "ImageScale", "VAEEncode"] : [];
          const nodes = new Set(["UNETLoader", "CLIPLoader", "VAELoader", "LoraLoader", "LoraLoaderModelOnly", ...seedvr2Nodes, ...imageNodes, ...(shift !== null ? ["ModelSamplingAuraFlow"] : [])]);
          for (const node of nodes) {
            const response = await spindle.cors(`${DEFAULT_GATEWAY_URL}${workerRoute}/object_info/${node}`, { method: "GET" });
            if (response.status !== 200) throw new Error("workflow_worker_unreachable");
            let data: any;
            try { data = JSON.parse(response.body); } catch { throw new Error("workflow_inventory_invalid"); }
            inventory[node] = data?.[node];
          }
          const workflow = workflowFromInventory(inventory, lora, shift, { enabled: seedvr2Enabled, model: String(settings.SEEDVR2_MODEL), scale: Number(settings.SEEDVR2_SCALE) }, imageToImage);
          result = { workflow, imageToImage, provider, loraSlotsIncluded: Object.hasOwn(workflow, "100") };
          break;
        }
        case "automation_workbook_info":
          result = { sha256: (await bundledWorkbook()).sha256 };
          break;
        case "automation_gpu_specs": result = await automation.gpuSpecs(userId); break;
        case "automation_gpu_choice_get": result = { choice: await automation.getGpuPreference(userId) }; break;
        case "automation_gpu_choice_save":
          await automation.saveGpuPreference(userId, payload.choice);
          result = { saved: true };
          break;
        case "automation_last_startup_get": result = { failure: await automation.lastStartup(userId) }; break;
        case "automation_poll": {
          const pollResult = await automation.poll(userId);
          result = pollResult;
          if (pollResult.status === "finished" && pollResult.workerHealthy === true) {
            try { spindle.toast.success("Your Colab worker is ready.", { title: "Colab ready", userId }); }
            catch { /* A toast failure must not hide the completed bootstrap result. */ }
          }
          break;
        }
        case "automation_status": result = await automation.status(userId); break;
        case "automation_recover": result = await automation.recover(userId); break;
        case "automation_worker_restart": result = await automation.restartWorker(userId); break;
        case "automation_stop": result = await automation.stop(userId, payload.force === true); break;
        case "automation_idle_get": result = { minutes: await automation.getIdlePreference(userId) }; break;
        case "automation_idle": result = await automation.idle(userId, payload.minutes); break;
        default: throw new Error("unsupported_action");
      }
      spindle.sendToFrontend({ type: "automation_result", action: payload.type, result }, userId);
    } catch (err) {
      const message = (err as Error)?.message ?? "automation_failed";
      spindle.sendToFrontend({ type: "automation_error", action: payload.type,
        error: /^[a-z_]+$/.test(message) ? message : "automation_failed",
        ...(payload.type === "automation_workflow_download" ? { provider: payload.provider === "kaggle" ? "kaggle" : "colab" } : {}) }, userId);
    }
    return;
  }
  if (payload?.type === "set_gateway_url" && typeof payload.url === "string") {
    const url = payload.url.trim().replace(/\/+$/, "");
    if (!/^https?:\/\/[A-Za-z0-9._:[\]-]+$/.test(url)) {
      spindle.sendToFrontend({ type: "gateway_url_error", error: "URL must be http(s)://host[:port]" }, userId);
      return;
    }
    await spindle.storage.setJson("gateway-url.json", { url });
    spindle.sendToFrontend({ type: "gateway_url_saved", url }, userId);
    return;
  }

  if (payload?.type === "status") {
    const base = await getGatewayUrl();
    let gateway: { ok: boolean; status: number; hint?: string } = { ok: false, status: 0, hint: "No response from the gateway — check the gateway host logs for '[rgm-gateway]' and the extension's saved Gateway URL." };
    let upstream: { ok: boolean; status: number; hint?: string; body?: unknown } = { ok: false, status: 0 };
    try {
      // Single allowlisted probe; any HTTP status means the gateway is up.
      const res = await spindle.cors(`${base}/system_stats`, {
        method: "GET",
        headers: { "ngrok-skip-browser-warning": "1" },
      });
      gateway = { ok: true, status: res.status };
      let body: unknown;
      try {
        body = JSON.parse(res.body);
      } catch {
        body = undefined;
      }
      const hint = hintForStatus(res.status, body);
      upstream = { ok: res.status >= 200 && res.status < 300, status: res.status, hint, body };
      if (!upstream.ok) gateway.hint = hint;
    } catch {
      // Host-side failure to reach the gateway address (status 0).
    }
    spindle.sendToFrontend({ type: "status", gateway, upstream }, userId);
    return;
  }
});

spindle.log.info("remote-gpu-manager backend loaded (M1: status probe only; no provisioning)");
