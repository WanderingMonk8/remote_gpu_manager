// @bun
// host-gateway/upstream-error.ts
function upstreamErrorCode(error) {
  const e = error;
  if (e?.name === "AbortError" || e?.name === "TimeoutError")
    return "upstream_timeout";
  const details = [e?.cause?.code, e?.cause?.message, e?.message].filter((value) => typeof value === "string").join(" ");
  return /\b(?:ENOTFOUND|EAI_AGAIN|EAI_NONAME)\b/i.test(details) ? "upstream_dns_unresolved" : "upstream_unreachable";
}

// host-gateway/gateway.ts
import { timingSafeEqual } from "crypto";
import { appendFile, open, readFile, rename, stat, unlink } from "fs/promises";
import { request as httpsRequest } from "https";
import { Readable } from "stream";

// host-gateway/bootstrap.ts
var SAFE_BOOTSTRAP_ERRORS = new Set([
  "jupyter_unavailable",
  "kernel_create_failed",
  "kernel_connect_failed",
  "kernel_preamble_failed",
  "credential_injection_failed",
  "tailnet_state_restore_failed",
  "drive_cache_restore_failed",
  "civitai_cache_restore_failed",
  "notebook_cell_failed",
  "drive_cache_metadata_invalid",
  "drive_cache_integrity_failed",
  "drive_cache_transfer_failed",
  "drive_cache_metadata_network_failed",
  "drive_cache_download_network_failed",
  "drive_cache_configuration_invalid",
  "drive_cache_cell_timeout",
  "drive_cache_kernel_disconnected",
  "drive_cache_cell_error",
  "comfyui_health_check_failed",
  "funnel_missing",
  "bootstrap_failed"
]);
function safeBootstrapError(code) {
  return typeof code === "string" && (SAFE_BOOTSTRAP_ERRORS.has(code) || /^drive_cache_(?:metadata|download)_http_[45]\d{2}$/.test(code));
}

class BootstrapError extends Error {
  code;
  constructor(code) {
    super(code);
    this.code = code;
  }
}
async function runBootstrap(command, request, timeoutMs = 30 * 60000) {
  const proc = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const timeout = setTimeout(() => proc.kill(), timeoutMs);
  try {
    proc.stdin.write(JSON.stringify(request));
    proc.stdin.end();
    const reader = proc.stdout.getReader();
    const chunks = [];
    let size = 0;
    for (;; ) {
      const { done, value } = await reader.read();
      if (done)
        break;
      size += value.byteLength;
      if (size > 8 * 1024 * 1024) {
        proc.kill();
        throw new Error("bootstrap_output_too_large");
      }
      chunks.push(value);
    }
    const exit = await proc.exited;
    let result;
    try {
      result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new BootstrapError("bootstrap_failed");
    }
    if (exit !== 0 || result?.ok !== true) {
      const code = safeBootstrapError(result?.error) ? result.error : "bootstrap_failed";
      throw new BootstrapError(code);
    }
    if (result?.ok !== true || typeof result.funnel !== "string" || !result.state || typeof result.state !== "object" || Array.isArray(result.state) || typeof result.kernelId !== "string" || !/^[a-zA-Z0-9-]{1,100}$/.test(result.kernelId)) {
      throw new Error("bootstrap_invalid_response");
    }
    const loraInstalled = result.loraInstalled;
    if (loraInstalled !== undefined && (!Array.isArray(loraInstalled) || loraInstalled.length > 100 || loraInstalled.some((item) => typeof item?.url !== "string" || item.url.length > 8192 || typeof item.name !== "string" || item.name.length > 512)))
      throw new Error("bootstrap_invalid_response");
    const loraFailed = result.loraFailed;
    if (loraFailed !== undefined && (!Array.isArray(loraFailed) || loraFailed.length > 100 || loraFailed.some((item) => !Number.isSafeInteger(item?.index) || item.index < 1 || item.index > 100 || !["access_denied", "http_error", "invalid_file", "network_error", "download_failed"].includes(item.reason))))
      throw new Error("bootstrap_invalid_response");
    return { funnel: result.funnel, state: result.state, kernelId: result.kernelId, ...loraInstalled ? { loraInstalled } : {}, ...loraFailed ? { loraFailed } : {} };
  } catch (error) {
    if (error instanceof BootstrapError)
      throw error;
    throw new BootstrapError("bootstrap_failed");
  } finally {
    clearTimeout(timeout);
    proc.kill();
  }
}

// host-gateway/doh-resolve.ts
import { isIP } from "net";
var DEFAULT_PROVIDERS = [
  "https://cloudflare-dns.com/dns-query",
  "https://dns.google/resolve"
];
var cache = new Map;
function isUsableIpv4(ip) {
  if (isIP(ip) !== 4)
    return false;
  if (ip === "0.0.0.0" || ip.startsWith("127."))
    return false;
  return true;
}
async function resolveHostViaDoh(hostname, options) {
  const host = hostname.trim().toLowerCase();
  if (!host || !/^[a-z0-9.-]+$/.test(host) || isIP(host) !== 0)
    return null;
  const now = Date.now();
  const cached = cache.get(host);
  if (cached && cached.expiresAt > now)
    return cached.ip;
  const timeoutMs = Math.max(500, options?.timeoutMs ?? 4000);
  const fetchImpl = options?.fetchImpl ?? fetch;
  const providers = options?.providers ?? DEFAULT_PROVIDERS;
  const outcomes = [];
  for (const base of providers) {
    const controller = new AbortController;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `${base}?name=${encodeURIComponent(host)}&type=A`;
      const res = await fetchImpl(url, {
        headers: { Accept: "application/dns-json" },
        signal: controller.signal
      });
      if (!res.ok) {
        outcomes.push(`http_${res.status}`);
        continue;
      }
      const body = await res.json();
      if (body?.Status !== 0 || !Array.isArray(body.Answer)) {
        outcomes.push(`dns_status_${typeof body?.Status === "number" ? body.Status : "invalid"}`);
        continue;
      }
      for (const ans of body.Answer) {
        if (ans?.type === 1 && typeof ans.data === "string" && isUsableIpv4(ans.data)) {
          const ttlSec = typeof ans.TTL === "number" && Number.isFinite(ans.TTL) ? ans.TTL : 60;
          const clampedMs = Math.min(300, Math.max(15, ttlSec)) * 1000;
          cache.set(host, { ip: ans.data, expiresAt: Date.now() + clampedMs });
          return ans.data;
        }
      }
      outcomes.push("no_usable_a_record");
    } catch {
      outcomes.push("network_error");
    } finally {
      clearTimeout(timer);
    }
  }
  console.warn(`[rgm-gateway] DoH lookup failed (${outcomes.join(",")})`);
  return null;
}

// host-gateway/jupyter-connection.ts
class JupyterConnection {
  credentials;
  openSocket;
  socket = null;
  timer = null;
  generation = 0;
  failures = 0;
  sessionId = "";
  pending = new Map;
  current = "stopped";
  constructor(credentials, openSocket = (url, token) => new WebSocket(url, { headers: { "X-Colab-Runtime-Proxy-Token": token } })) {
    this.credentials = credentials;
    this.openSocket = openSocket;
  }
  status() {
    return this.current;
  }
  start(kernelId) {
    this.stop();
    const generation = this.generation;
    this.current = "connecting";
    this.connect(kernelId, generation);
  }
  stop() {
    this.generation++;
    if (this.timer)
      clearTimeout(this.timer);
    this.timer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket)
      socket.close();
    this.failures = 0;
    this.current = "stopped";
    this.rejectPending("jupyter_disconnected");
  }
  async execute(code, timeoutMs = 30000) {
    if (!code || code.length > 1e4 || !Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000)
      throw new Error("jupyter_request_invalid");
    const deadline = Date.now() + timeoutMs;
    while (this.current !== "connected" || !this.socket) {
      if (Date.now() >= deadline)
        throw new Error("jupyter_unavailable");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const socket = this.socket;
    const msgId = crypto.randomUUID();
    const session = this.sessionId;
    await new Promise((resolve, reject) => {
      const remaining = Math.max(1, deadline - Date.now());
      const pending = {
        resolve: () => {
          if (pending.timer)
            clearTimeout(pending.timer);
          this.pending.delete(msgId);
          resolve();
        },
        reject: (error) => {
          if (pending.timer)
            clearTimeout(pending.timer);
          this.pending.delete(msgId);
          reject(error);
        },
        timer: null,
        reply: false,
        idle: false
      };
      pending.timer = setTimeout(() => pending.reject(new Error("jupyter_execute_timeout")), remaining);
      this.pending.set(msgId, pending);
      try {
        socket.send(JSON.stringify({
          header: { msg_id: msgId, username: "rgm-gateway", session, date: new Date().toISOString(), msg_type: "execute_request", version: "5.3" },
          parent_header: {},
          metadata: {},
          content: { code, silent: false, store_history: false, user_expressions: {}, allow_stdin: false, stop_on_error: true },
          channel: "shell",
          buffers: []
        }));
      } catch {
        pending.reject(new Error("jupyter_disconnected"));
      }
    });
  }
  rejectPending(code) {
    for (const request of this.pending.values())
      request.reject(new Error(code));
  }
  receive(data) {
    try {
      const raw = typeof data === "string" ? data : data instanceof ArrayBuffer ? new TextDecoder().decode(data) : "";
      const message = JSON.parse(raw);
      const request = this.pending.get(message?.parent_header?.msg_id);
      if (!request)
        return;
      if (message.channel === "iopub" && message.header?.msg_type === "status" && message.content?.execution_state === "idle")
        request.idle = true;
      if (message.channel === "shell" && message.header?.msg_type === "execute_reply") {
        if (message.content?.status !== "ok") {
          const code = message.content?.evalue;
          const safeCodes = new Set(["worker_control_unavailable", "worker_restart_in_progress", "worker_unreachable", "worker_busy"]);
          request.reject(new Error(safeCodes.has(code) ? code : "jupyter_execute_failed"));
          return;
        }
        request.reply = true;
      }
      if (request.reply && request.idle)
        request.resolve();
    } catch {}
  }
  retry(kernelId, generation) {
    if (generation !== this.generation || this.timer)
      return;
    this.current = "reconnecting";
    const delay = Math.min(300000, 5000 * 2 ** Math.min(this.failures++, 6));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect(kernelId, generation);
    }, delay);
  }
  async connect(kernelId, generation) {
    try {
      const info = await this.credentials();
      if (generation !== this.generation)
        return;
      const base = new URL(info.url);
      if (base.protocol !== "https:" || !/^[a-z0-9.-]+\.colab\.dev$/i.test(base.hostname) || !info.token)
        throw new Error("invalid connection");
      const url = new URL(`/api/kernels/${encodeURIComponent(kernelId)}/channels`, base);
      url.protocol = "wss:";
      this.sessionId = crypto.randomUUID();
      url.searchParams.set("session_id", this.sessionId);
      url.searchParams.set("colab-runtime-proxy-token", info.token);
      const socket = this.openSocket(url.toString(), info.token);
      this.socket = socket;
      this.timer = setTimeout(() => {
        this.timer = null;
        if (this.socket === socket) {
          this.socket = null;
          socket.close();
          this.retry(kernelId, generation);
        }
      }, 30000);
      socket.onopen = () => {
        if (generation !== this.generation || this.socket !== socket)
          return;
        if (this.timer)
          clearTimeout(this.timer);
        this.timer = null;
        this.current = "connected";
        this.failures = 0;
        const expiry = Date.parse(info.expireTime || "");
        const delay = Number.isFinite(expiry) ? Math.max(30000, Math.min(3600000, expiry - Date.now() - 60000)) : 3600000;
        this.timer = setTimeout(() => {
          this.timer = null;
          if (this.socket === socket) {
            this.socket = null;
            socket.close();
            this.retry(kernelId, generation);
          }
        }, delay);
      };
      socket.onmessage = (event) => {
        if (generation === this.generation && this.socket === socket)
          this.receive(event.data);
      };
      const failed = () => {
        if (generation !== this.generation || this.socket !== socket)
          return;
        this.socket = null;
        if (this.timer)
          clearTimeout(this.timer);
        this.timer = null;
        socket.close();
        this.rejectPending("jupyter_disconnected");
        this.retry(kernelId, generation);
      };
      socket.onerror = failed;
      socket.onclose = failed;
    } catch {
      this.retry(kernelId, generation);
    }
  }
}

// host-gateway/job-tracker.ts
class JobTracker {
  onEvent;
  pending = new Set;
  uncertain = false;
  submitting = 0;
  lastActivity = null;
  lastEvent = "none";
  constructor(onEvent = () => {}) {
    this.onEvent = onEvent;
  }
  mark(event) {
    this.lastActivity = new Date().toISOString();
    this.lastEvent = event;
    this.onEvent(event);
  }
  restoreUncertain() {
    this.uncertain = true;
    this.mark("restored_uncertain");
  }
  submissionStarted() {
    this.submitting++;
    this.mark("submission_started");
  }
  submissionFinished(status, body) {
    this.submitting = Math.max(0, this.submitting - 1);
    if (status !== null && status >= 400 && status < 500) {
      this.mark("submission_rejected");
      return;
    }
    const id = body?.prompt_id;
    if (status !== null && status >= 200 && status < 300 && typeof id === "string" && /^[0-9a-fA-F-]{36}$/.test(id)) {
      this.pending.add(id);
      this.mark("job_accepted");
    } else {
      this.uncertain = true;
      this.mark("submission_uncertain");
    }
  }
  websocket(message) {
    if (typeof message !== "string" || message.length > 65536)
      return false;
    try {
      const event = JSON.parse(message);
      const id = event?.data?.prompt_id;
      if (typeof id !== "string" || !this.pending.has(id))
        return false;
      if (event.type === "execution_success" || event.type === "execution_error" || event.type === "execution_interrupted" || event.type === "executing" && event.data.node === null) {
        this.pending.delete(id);
        this.mark("job_finished");
        return true;
      } else if (["executing", "progress", "execution_start", "execution_cached"].includes(event.type)) {
        this.mark("job_progress");
        return true;
      }
    } catch {}
    return false;
  }
  history(id, body) {
    const entry = body?.[id];
    if (this.pending.has(id) && entry?.status?.completed === true) {
      this.pending.delete(id);
      this.mark("job_finished");
    }
  }
  reset() {
    this.pending.clear();
    this.uncertain = false;
    this.submitting = 0;
    this.mark("runtime_ended");
  }
  snapshot() {
    return { state: this.uncertain ? "uncertain" : this.submitting ? "submitting" : this.pending.size ? "active" : "idle", pendingJobs: this.pending.size, lastActivity: this.lastActivity, lastEvent: this.lastEvent };
  }
  blocksIdle() {
    return this.uncertain || this.submitting > 0 || this.pending.size > 0;
  }
}

// host-gateway/gateway.ts
var VERSION = "0.2.0-m5";
var env = (name, fallback) => {
  const v = process.env[name];
  if (v && v.length > 0)
    return v;
  if (fallback !== undefined)
    return fallback;
  throw new Error(`Missing required environment variable ${name}`);
};
var GATEWAY_PORT = Number(env("GATEWAY_PORT", "8189"));
var GATEWAY_UPSTREAM = env("GATEWAY_UPSTREAM").replace(/\/+$/, "");
if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(GATEWAY_UPSTREAM)) {
  GATEWAY_UPSTREAM = `https://${GATEWAY_UPSTREAM}`;
  console.warn(`[rgm-gateway] GATEWAY_UPSTREAM had no scheme; defaulting to ${GATEWAY_UPSTREAM}`);
}
var BASIC_AUTH = process.env.GATEWAY_BASIC_AUTH ?? "";
var SKIP_BROWSER_WARNING = (process.env.GATEWAY_SKIP_BROWSER_WARNING ?? "1") === "1";
var CONTROL_TOKEN = process.env.GATEWAY_CONTROL_TOKEN ?? "";
var STARTED_AT = Date.now();
var LIFECYCLE_ENABLED = (process.env.GATEWAY_LIFECYCLE ?? "") === "1";
var BOOTSTRAP_ENABLED = process.env.GATEWAY_BOOTSTRAP === "1";
var BOOTSTRAP_PYTHON = process.env.GATEWAY_BOOTSTRAP_PYTHON ?? "python3";
var BOOTSTRAP_SCRIPT = process.env.GATEWAY_BOOTSTRAP_SCRIPT ?? "tools/colab-bootstrap-worker.py";
var INTENT_FILE = process.env.RUNTIME_INTENT_FILE ?? "";
var UPSTREAM_STATE_FILE = process.env.GATEWAY_UPSTREAM_STATE_FILE ?? (INTENT_FILE ? `${INTENT_FILE}.upstream.json` : "");
var COLAB_BASE = (process.env.COLAB_BASE ?? "https://colaboratory.googleapis.com").replace(/\/+$/, "");
var OAUTH_TOKEN_URL = process.env.OAUTH_TOKEN_URL ?? "https://oauth2.googleapis.com/token";
var DRIVE_BASE = (process.env.DRIVE_BASE ?? "https://www.googleapis.com/drive/v3").replace(/\/+$/, "");
var RUNTIME_PREFIX = "rgm-gw-";
var SPEC_ACCELERATOR = process.env.RUNTIME_ACCELERATOR ?? "T4";
var SPEC_SHAPE = process.env.RUNTIME_SHAPE ?? "STANDARD";
var CREATE_TIMEOUT_MS = Number(process.env.RUNTIME_CREATE_TIMEOUT_MS ?? 300000);
var IDLE_CHECK_MS = Math.max(1000, Number(process.env.RUNTIME_IDLE_CHECK_MS ?? 30000));
var MONITOR_CHECK_MS = Math.max(1e4, Number(process.env.RUNTIME_MONITOR_CHECK_MS ?? 60000));
var DNS_READY_TIMEOUT_MS = Math.max(0, Number(process.env.GATEWAY_DNS_READY_TIMEOUT_MS ?? 300000));
var DNS_READY_INTERVAL_MS = Math.max(100, Number(process.env.GATEWAY_DNS_READY_INTERVAL_MS ?? 5000));
var idleMinutes = Number(process.env.RUNTIME_IDLE_MINUTES ?? 10);
if (!Number.isFinite(idleMinutes) || idleMinutes < 0)
  idleMinutes = 10;
var upstreamUrl = new URL(GATEWAY_UPSTREAM);
if (upstreamUrl.protocol !== "http:" && upstreamUrl.protocol !== "https:") {
  throw new Error("GATEWAY_UPSTREAM must be http(s)");
}
var AUTHORIZATION = BASIC_AUTH.length > 0 ? `Basic ${Buffer.from(BASIC_AUTH, "utf8").toString("base64")}` : null;
var UPSTREAM_ALLOW = (process.env.GATEWAY_UPSTREAM_ALLOW ?? ".ts.net,.trycloudflare.com").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
var ALLOW_HTTP_UPSTREAM = (process.env.GATEWAY_UPSTREAM_ALLOW_HTTP ?? "") === "1";
async function persistUpstreamConfig(url, basicAuth) {
  if (!UPSTREAM_STATE_FILE)
    return;
  const tempPath = `${UPSTREAM_STATE_FILE}.${crypto.randomUUID()}.tmp`;
  let file;
  try {
    file = await open(tempPath, "wx", 384);
    await file.writeFile(JSON.stringify({ url, basicAuth }));
    await file.sync();
    await file.close();
    file = undefined;
    await rename(tempPath, UPSTREAM_STATE_FILE);
  } catch (error) {
    try {
      await file?.close();
    } catch {}
    try {
      await unlink(tempPath);
    } catch {}
    throw error;
  }
}
async function restoreUpstreamConfig() {
  if (!UPSTREAM_STATE_FILE)
    return;
  let raw;
  try {
    raw = await readFile(UPSTREAM_STATE_FILE, "utf8");
  } catch (error) {
    if (error.code === "ENOENT")
      return;
    console.warn("[rgm-gateway] saved worker endpoint unavailable");
    return;
  }
  try {
    const saved = JSON.parse(raw);
    if (typeof saved?.url !== "string" || typeof saved?.basicAuth !== "string")
      throw new Error("invalid");
    const parsed = new URL(saved.url);
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol !== "https:" && !(ALLOW_HTTP_UPSTREAM && parsed.protocol === "http:") || !UPSTREAM_ALLOW.some((suffix) => host.endsWith(suffix)) || parsed.origin !== saved.url || saved.basicAuth && !/^[^:\s]+:.+$/.test(saved.basicAuth))
      throw new Error("invalid");
    GATEWAY_UPSTREAM = parsed.origin;
    AUTHORIZATION = saved.basicAuth ? `Basic ${Buffer.from(saved.basicAuth, "utf8").toString("base64")}` : null;
    console.log("[rgm-gateway] restored saved worker endpoint");
  } catch {
    console.warn("[rgm-gateway] saved worker endpoint is invalid; using configured default");
  }
}
var BODY_PROMPT = 1 * 1024 * 1024;
var BODY_QUEUE = 64 * 1024;
var BODY_UPLOAD = 100 * 1024 * 1024;
var ROUTES = [
  { method: "GET", pattern: /^\/system_stats$/, maxBytes: 16 * 1024, timeoutMs: 1e4, expectJson: true },
  { method: "GET", pattern: /^\/object_info(\/[A-Za-z0-9_]+)?$/, maxBytes: 64 * 1024 * 1024, timeoutMs: 120000, expectJson: true },
  { method: "POST", pattern: /^\/prompt$/, maxBytes: BODY_PROMPT, timeoutMs: 120000, expectJson: true },
  { method: "GET", pattern: /^\/history\/[0-9a-fA-F-]{36}$/, maxBytes: 4 * 1024 * 1024, timeoutMs: 60000, expectJson: true },
  { method: "GET", pattern: /^\/view$/, maxBytes: 100 * 1024 * 1024, timeoutMs: 60000 },
  { method: "GET", pattern: /^\/queue$/, maxBytes: 256 * 1024, timeoutMs: 1e4, expectJson: true },
  { method: "POST", pattern: /^\/queue$/, maxBytes: BODY_QUEUE, timeoutMs: 1e4, expectJson: true },
  { method: "POST", pattern: /^\/interrupt$/, maxBytes: 4096, timeoutMs: 1e4, expectJson: true },
  { method: "POST", pattern: /^\/upload\/image$/, maxBytes: BODY_UPLOAD, timeoutMs: 120000 }
];
var WS_PATH = /^\/ws$/;
function matchRoute(method, path) {
  for (const rule of ROUTES) {
    if (rule.method === method && rule.pattern.test(path))
      return rule;
  }
  return null;
}
var audit = (method, path, status, ms, bytes) => {
  const size = typeof bytes === "number" ? ` bytes=${bytes}` : "";
  console.log(`${new Date().toISOString()} ${method} ${path} -> ${status} ${ms}ms${size}`);
};
async function fetchViaResolvedIp(urlStr, ip, init, signal) {
  const target = new URL(urlStr);
  const headers = {};
  if (init.headers) {
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
  }
  headers.host = target.host;
  let bodyBuf;
  if (init.body !== undefined && init.body !== null) {
    if (typeof init.body === "string")
      bodyBuf = Buffer.from(init.body, "utf8");
    else if (init.body instanceof Uint8Array)
      bodyBuf = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength);
    else if (init.body instanceof ArrayBuffer)
      bodyBuf = Buffer.from(init.body);
    else
      throw new TypeError("Unsupported request body type for DoH fallback");
    if (!headers["content-length"])
      headers["content-length"] = String(bodyBuf.byteLength);
  }
  return new Promise((resolve, reject) => {
    const req = httpsRequest({
      hostname: ip,
      port: target.port ? Number(target.port) : 443,
      path: `${target.pathname}${target.search}`,
      method: init.method ?? "GET",
      headers,
      servername: target.hostname,
      rejectUnauthorized: true
    }, (res) => {
      const respHeaders = new Headers;
      for (const [key, val] of Object.entries(res.headers)) {
        if (val === undefined)
          continue;
        if (Array.isArray(val))
          val.forEach((v) => respHeaders.append(key, v));
        else
          respHeaders.set(key, val);
      }
      const status = res.statusCode ?? 502;
      const body = status === 204 || status === 304 ? null : Readable.toWeb(res);
      resolve(new Response(body, { status, headers: respHeaders }));
    });
    const onAbort = () => {
      const err = new Error("Aborted");
      err.name = "AbortError";
      req.destroy(err);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => {
      signal.removeEventListener("abort", onAbort);
      reject(err);
    });
    req.on("close", () => signal.removeEventListener("abort", onAbort));
    if (bodyBuf)
      req.write(bodyBuf);
    req.end();
  });
}
var loggedDohFallback = false;
async function upstreamFetch(path, init, signal) {
  const urlStr = GATEWAY_UPSTREAM + path;
  try {
    return await fetch(urlStr, { ...init, signal, redirect: "manual" });
  } catch (err) {
    if (upstreamErrorCode(err) !== "upstream_dns_unresolved" || !urlStr.startsWith("https://"))
      throw err;
    const host = new URL(urlStr).hostname;
    const ip = await resolveHostViaDoh(host);
    if (!ip)
      throw err;
    if (!loggedDohFallback) {
      loggedDohFallback = true;
      console.log("[rgm-gateway] upstream DNS resolved via DoH fallback");
    }
    return fetchViaResolvedIp(urlStr, ip, init, signal);
  }
}
async function proxyStreamingView(path, init, rule) {
  const controller = new AbortController;
  const timer = setTimeout(() => controller.abort(), rule.timeoutMs);
  let upstream;
  try {
    upstream = await upstreamFetch(path, init, controller.signal);
  } catch (err) {
    clearTimeout(timer);
    const e = err;
    const detail = String(e?.cause?.code ?? e?.cause?.message ?? e?.message ?? e?.name ?? "error").slice(0, 200);
    console.warn(`[rgm-gateway] ${path.split("?")[0]} upstream fetch failed: ${e?.name ?? "Error"} (${detail})`);
    const code = upstreamErrorCode(err);
    throw new HttpError(code === "upstream_timeout" ? 504 : 502, code);
  }
  const contentType = (upstream.headers.get("content-type") ?? "application/octet-stream").split(";")[0];
  const declared = Number(upstream.headers.get("content-length") ?? "");
  const encoding = upstream.headers.get("content-encoding");
  const headers = { "Content-Type": contentType };
  if (!encoding && Number.isFinite(declared) && declared > 0) {
    headers["Content-Length"] = String(declared);
  }
  if (!upstream.body) {
    clearTimeout(timer);
    console.log(`[rgm-gateway] /view upstream ${upstream.status} with no body`);
    return new Response(null, { status: upstream.status, headers });
  }
  const reader = upstream.body.getReader();
  let transferred = 0;
  let settled = false;
  const settle = (message) => {
    if (settled)
      return;
    settled = true;
    clearTimeout(timer);
    const total = declared > 0 ? `/${declared}` : "";
    console.log(`[rgm-gateway] /view body ${message} (${transferred}${total} bytes)`);
  };
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) {
          controller.close();
          settle("delivered");
          return;
        }
        transferred += value.byteLength;
        if (transferred > rule.maxBytes) {
          try {
            await reader.cancel("too large");
          } catch {}
          controller.error(new HttpError(502, "upstream_response_too_large"));
          settle("aborted: too large");
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        settle(`failed: ${String(err?.message ?? err).slice(0, 160)}`);
        try {
          controller.error(err);
        } catch {}
      }
    },
    cancel(reason) {
      settle(`cancelled by client: ${String(reason ?? "no reason").slice(0, 160)}`);
      try {
        reader.cancel(reason);
      } catch {}
    }
  });
  console.log(`[rgm-gateway] /view streaming ${upstream.status} (${declared > 0 ? `${declared} bytes` : "length unknown"})`);
  return new Response(stream, { status: upstream.status, headers });
}
function upstreamHeaders(extra = {}) {
  const h = { ...extra };
  if (AUTHORIZATION)
    h["Authorization"] = AUTHORIZATION;
  if (SKIP_BROWSER_WARNING)
    h["ngrok-skip-browser-warning"] = "1";
  return h;
}
async function readBounded(req, maxBytes) {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > maxBytes) {
    throw new HttpError(413, "request_body_too_large");
  }
  const buf = await req.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new HttpError(413, "request_body_too_large");
  }
  return buf;
}

class HttpError extends Error {
  status;
  code;
  detail;
  constructor(status, code, detail) {
    super(code);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}
var errJson = (status, code) => Response.json({ error: code }, { status, headers: { "Content-Type": "application/json" } });
async function fetchUpstream(path, init, rule, attemptsOverride) {
  const maxAttempts = attemptsOverride ?? (init.method === "GET" ? 3 : 1);
  for (let attempt = 1;attempt <= maxAttempts; attempt++) {
    const controller = new AbortController;
    const timer = setTimeout(() => controller.abort(), rule.timeoutMs);
    try {
      const res = await upstreamFetch(path, init, controller.signal);
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > rule.maxBytes) {
        throw new HttpError(502, "upstream_response_too_large");
      }
      return {
        status: res.status,
        contentType: res.headers.get("content-type") ?? "application/octet-stream",
        body: buf
      };
    } catch (err) {
      if (err instanceof HttpError)
        throw err;
      const e = err;
      const detail = e?.cause?.code ?? e?.cause?.message ?? e?.cause ?? e?.message ?? e?.name ?? "error";
      const detailStr = String(detail).slice(0, 200);
      const retriable = e?.name !== "AbortError" && !/too large|invalid/i.test(detailStr);
      if (attempt < maxAttempts && retriable) {
        console.warn(`[rgm-gateway] upstream fetch failed (${detailStr}); retrying idempotent GET (${attempt}/${maxAttempts})`);
        await new Promise((r) => setTimeout(r, 250 * attempt));
        continue;
      }
      console.warn(`[rgm-gateway] upstream fetch failed: ${e?.name ?? "Error"} (${detailStr})`);
      const code = upstreamErrorCode(err);
      throw new HttpError(code === "upstream_timeout" ? 504 : 502, code);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new HttpError(502, "upstream_unreachable");
}
var RESTART_WORKER_CODE = `
import threading
_rgm_worker = globals().get('worker')
if not isinstance(_rgm_worker, dict) or not callable(globals().get('comfy_ready')) or not callable(globals().get('stop_owned_server')) or not callable(globals().get('start_comfy')):
    raise RuntimeError('worker_control_unavailable')
if _rgm_worker.get('rgm_restart_in_progress'):
    raise RuntimeError('worker_restart_in_progress')
if not comfy_ready():
    raise RuntimeError('worker_unreachable')
require_idle()
_rgm_worker['rgm_restart_in_progress'] = True
_rgm_worker['comfy_armed'] = False
def _rgm_restart_comfy_worker():
    try:
        _rgm_mode = globals().get('RUNNING_VRAM') or globals().get('VRAM_MODE')
        stop_owned_server()
        if not start_comfy(_rgm_mode):
            raise RuntimeError('comfyui_restart_failed')
        _rgm_worker['restarts'] = int(_rgm_worker.get('restarts', 0)) + 1
        if callable(globals().get('_set_error')): _set_error('comfy')
        if callable(globals().get('_save_status')): _save_status(comfy_ok=True)
        if callable(globals().get('wlog')): wlog('ComfyUI restarted from Lumiverse')
    except Exception as _rgm_error:
        _rgm_worker['comfy_armed'] = True
        if callable(globals().get('_set_error')): _set_error('comfy', 'comfy_restart_failed')
        if callable(globals().get('_save_status')): _save_status(comfy_ok=False)
        print('Worker restart failed:', type(_rgm_error).__name__)
    finally:
        _rgm_worker['rgm_restart_in_progress'] = False
threading.Thread(target=_rgm_restart_comfy_worker, name='rgm-manual-comfy-restart', daemon=True).start()
`;
async function handleControl(req, path) {
  if (!CONTROL_TOKEN)
    return errJson(404, "control_not_enabled");
  const auth = req.headers.get("authorization") ?? "";
  const expected = `Bearer ${CONTROL_TOKEN}`;
  const a = Buffer.from(auth);
  const b = Buffer.from(expected);
  const match = a.length === b.length && timingSafeEqual(a, b);
  if (!match)
    return errJson(401, "control_auth_required");
  if (path === "/gateway/v1/worker/restart") {
    if (req.method !== "POST")
      return errJson(405, "method_not_allowed");
    if (!LIFECYCLE_ENABLED)
      return errJson(403, "lifecycle_disabled");
    if (!owned)
      return errJson(404, "no_owned_runtime");
    if (!owned.kernelId)
      return errJson(409, "worker_control_unavailable");
    if (provisioning || bootstrapJob?.status === "running" || stopping || workerRestarting)
      return errJson(409, "worker_restart_in_progress");
    workerRestarting = true;
    try {
      if (workInFlight || jobs.blocksIdle())
        return errJson(409, "worker_busy");
      const observedWork = lastWorkAt;
      if (!await queueIsIdle())
        return errJson(409, "worker_busy");
      if (lastWorkAt !== observedWork || workInFlight || jobs.blocksIdle())
        return errJson(409, "worker_busy");
      if (jupyter.status() !== "connected")
        return errJson(503, "jupyter_unavailable");
      await jupyter.execute(RESTART_WORKER_CODE);
      const deadline = Date.now() + 180000;
      let observedWorkerStop = false;
      while (Date.now() < deadline) {
        try {
          const health = await upstreamFetch("/system_stats", { headers: upstreamHeaders() }, AbortSignal.timeout(3000));
          if (health.ok && observedWorkerStop) {
            noteWork();
            recordDiagnostic("worker_restart_confirmed");
            return Response.json({ restarted: true, workerHealthy: true, runtimePreserved: true });
          }
          if (!health.ok)
            observedWorkerStop = true;
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      recordDiagnostic("worker_restart_timeout");
      return errJson(504, "worker_restart_timeout");
    } catch (error) {
      const code = error?.message;
      const known = new Set(["jupyter_unavailable", "jupyter_disconnected", "jupyter_execute_timeout", "jupyter_execute_failed", "jupyter_request_invalid"]);
      if (code === "worker_busy")
        return errJson(409, code);
      if (code === "worker_control_unavailable" || code === "worker_restart_in_progress" || code === "worker_unreachable")
        return errJson(409, code);
      return errJson(503, known.has(code) ? code : "worker_restart_failed");
    } finally {
      workerRestarting = false;
    }
  }
  if (path.startsWith("/gateway/v1/runtime")) {
    if (!LIFECYCLE_ENABLED)
      return errJson(403, "lifecycle_disabled");
    try {
      return await handleRuntime(req, path);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      const code = err instanceof HttpError ? err.code : "lifecycle_error";
      const detail = err instanceof HttpError ? err.detail : undefined;
      return Response.json(detail ? { error: code, detail } : { error: code }, { status });
    }
  }
  if (path === "/gateway/v1/upstream") {
    if (req.method === "GET") {
      return Response.json({ upstream: GATEWAY_UPSTREAM, auth: Boolean(AUTHORIZATION) });
    }
    if (req.method !== "PUT" && req.method !== "POST") {
      return errJson(405, "method_not_allowed");
    }
    let body;
    try {
      body = JSON.parse(new TextDecoder().decode(await readBounded(req, 8192)));
    } catch {
      return errJson(400, "invalid_json");
    }
    const raw = String(body?.url ?? "").trim();
    if (!raw)
      return errJson(400, "url_required");
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return errJson(400, "url_invalid");
    }
    if (parsed.protocol !== "https:" && !(ALLOW_HTTP_UPSTREAM && parsed.protocol === "http:")) {
      return errJson(400, "https_required");
    }
    const host = parsed.hostname.toLowerCase();
    if (!UPSTREAM_ALLOW.some((suffix) => host.endsWith(suffix))) {
      return errJson(403, "host_not_allowed");
    }
    const basic = typeof body?.basic_auth === "string" ? body.basic_auth.trim() : "";
    if (basic && !/^[^:\s]+:.+$/.test(basic)) {
      return errJson(400, "basic_auth_invalid");
    }
    try {
      await persistUpstreamConfig(parsed.origin, basic);
    } catch {
      console.warn("[rgm-gateway] worker endpoint could not be saved");
      return errJson(500, "upstream_state_write_failed");
    }
    const previous = GATEWAY_UPSTREAM;
    GATEWAY_UPSTREAM = parsed.origin;
    if (basic) {
      AUTHORIZATION = `Basic ${Buffer.from(basic, "utf8").toString("base64")}`;
    }
    console.log(`[rgm-gateway] upstream adopted: ${previous} -> ${GATEWAY_UPSTREAM} ` + `(auth: ${AUTHORIZATION ? "basic" : "NONE"})`);
    return Response.json({ ok: true, upstream: GATEWAY_UPSTREAM, auth: Boolean(AUTHORIZATION) });
  }
  if (path === "/gateway/v1/status") {
    const probeStart = Date.now();
    try {
      const controller = new AbortController;
      const timer = setTimeout(() => controller.abort(), 1e4);
      const res = await upstreamFetch("/system_stats", { headers: upstreamHeaders() }, controller.signal);
      clearTimeout(timer);
      return Response.json({
        gateway: { version: VERSION, uptimeSeconds: Math.floor((Date.now() - STARTED_AT) / 1000) },
        upstream: { configured: GATEWAY_UPSTREAM, reachable: res.ok, status: res.status, latencyMs: Date.now() - probeStart }
      });
    } catch (err) {
      return Response.json({
        gateway: { version: VERSION, uptimeSeconds: Math.floor((Date.now() - STARTED_AT) / 1000) },
        upstream: { configured: GATEWAY_UPSTREAM, reachable: false, lastError: err?.name ?? "error" }
      }, { status: 502 });
    }
  }
  return errJson(404, "route_not_allowed");
}
var creds = null;
var accessToken = null;
var owned = null;
var jupyter = new JupyterConnection(async () => {
  if (!owned)
    throw new Error("runtime unavailable");
  const name = owned.name;
  const got = await colabRequest("GET", `/v1beta/${name}`);
  if (got.status !== 200 || owned?.name !== name || typeof got.json?.connectionInfo?.url !== "string" || typeof got.json?.connectionInfo?.token !== "string")
    throw new Error("connection unavailable");
  return got.json.connectionInfo;
});
var provisioning = false;
var stopping = false;
var workerRestarting = false;
var workInFlight = 0;
var DIAGNOSTICS_FILE = INTENT_FILE ? `${INTENT_FILE}.diagnostics.jsonl` : "";
var diagnosticWrites = Promise.resolve();
var lastDiagnostic = null;
var lastRuntimeObservation = null;
function recordDiagnostic(event) {
  if (!DIAGNOSTICS_FILE || event === "job_progress")
    return;
  const job = jobs.snapshot();
  const at = new Date().toISOString();
  lastDiagnostic = { at, event };
  if (event.startsWith("provider_") || event.startsWith("worker_") || event.endsWith("stop_confirmed") || event === "idle_stop_requested")
    lastRuntimeObservation = { at, event };
  const entry = JSON.stringify({ at, event, jobState: job.state, pendingJobs: job.pendingJobs }) + `
`;
  diagnosticWrites = diagnosticWrites.then(async () => {
    let size = 0;
    try {
      size = (await stat(DIAGNOSTICS_FILE)).size;
    } catch (error) {
      if (error.code !== "ENOENT")
        throw error;
    }
    if (size < 1024 * 1024 - 4096)
      await appendFile(DIAGNOSTICS_FILE, entry, { mode: 384 });
  }).catch(() => {
    console.warn("[rgm-gateway] diagnostic record unavailable");
  });
}
var jobs = new JobTracker(recordDiagnostic);
var bootstrapJob = null;
var uncertainCreate = false;
var lastWorkAt = Date.now();
function noteWork() {
  lastWorkAt = Date.now();
}
function isWorkRoute(method, path) {
  if (method === "POST")
    return path === "/prompt" || path === "/upload/image";
  if (method === "GET")
    return path === "/view" || /^\/history\/[0-9a-fA-F-]{36}$/.test(path);
  return false;
}
async function ensureAccessToken() {
  if (accessToken && accessToken.expiresAt > Date.now() + 60000)
    return accessToken.value;
  if (!creds)
    throw new HttpError(401, "auth_required", "POST /gateway/v1/runtime/credentials first");
  const params = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    refresh_token: creds.refreshToken
  });
  const res = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString()
  });
  if (!res.ok)
    throw new HttpError(401, "auth_required", "token refresh refused");
  const j = await res.json();
  if (!j.access_token)
    throw new HttpError(401, "auth_required", "token response had no access_token");
  accessToken = { value: j.access_token, expiresAt: Date.now() + (j.expires_in ?? 3600) * 1000 - 60000 };
  return accessToken.value;
}
async function colabRequest(method, path, body, timeoutMs = 30000) {
  for (let attempt = 0;attempt < 2; attempt++) {
    const token = await ensureAccessToken();
    const controller = new AbortController;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(COLAB_BASE + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal
      });
    } catch (err) {
      clearTimeout(timer);
      if (err?.name === "AbortError")
        throw new HttpError(504, "timeout");
      throw new HttpError(502, "offline");
    }
    clearTimeout(timer);
    if (res.status !== 401) {
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return { status: res.status, json };
    }
    accessToken = null;
  }
  throw new HttpError(401, "auth_required");
}
function colabError(status, json) {
  const googleStatus = String(json?.error?.status ?? "");
  const message = String(json?.error?.message ?? "").slice(0, 200);
  if (status === 401 || status === 403)
    return new HttpError(401, "auth_required", message);
  if (status === 429)
    return new HttpError(429, "quota_exceeded", message);
  if (googleStatus === "FAILED_PRECONDITION")
    return new HttpError(403, "policy_restricted", message);
  if (status === 503 || googleStatus === "UNAVAILABLE")
    return new HttpError(503, "offline", message);
  return new HttpError(502, "colab_error", message);
}
async function eligibleGpuSpecs() {
  const { status, json } = await colabRequest("GET", "/v1beta/runtimespecs");
  if (status !== 200)
    throw colabError(status, json);
  if (!Array.isArray(json?.runtimeSpecs))
    throw new HttpError(502, "colab_invalid_response");
  return json.runtimeSpecs.filter((e) => e?.eligible === true && e?.key?.variant === "VARIANT_GPU" && typeof e.key.accelerator === "string" && /^[A-Z0-9_]{1,40}$/.test(e.key.accelerator) && typeof e.key.shape === "string" && /^SHAPE_[A-Z0-9_]{1,40}$/.test(e.key.shape)).map((e) => ({ variant: e.key.variant, accelerator: e.key.accelerator, shape: e.key.shape }));
}
async function pickEligibleSpec(accelerator, shape) {
  const hit = (await eligibleGpuSpecs()).find((e) => e.accelerator === accelerator && e.shape === shape);
  if (!hit) {
    throw new HttpError(403, "policy_restricted", `${accelerator} ${shape} is not eligible for this account right now`);
  }
  return hit;
}
function maskRuntime(r) {
  return {
    name: r.name,
    url: r.url,
    spec: r.spec,
    adoptedAt: r.adoptedAt,
    tokenExpiresAt: r.tokenExpireTime,
    tokenPresent: Boolean(r.url)
  };
}
async function reconcile() {
  if (!creds)
    return;
  const { status, json } = await colabRequest("GET", "/v1beta/runtimes");
  if (status !== 200)
    throw colabError(status, json);
  const mine = (json?.runtimes ?? []).filter((r) => r?.name?.startsWith(`runtimes/${RUNTIME_PREFIX}`));
  if (mine.length > 1) {
    throw new HttpError(409, "multiple_owned_runtimes", "Resolve multiple manager runtimes before continuing");
  }
  if (mine.length > 0) {
    const r = mine[0];
    let savedKernelId;
    if (INTENT_FILE) {
      try {
        const intent = JSON.parse(await readFile(INTENT_FILE, "utf8"));
        if (intent.name !== r.name)
          throw new Error("mismatch");
        if (typeof intent.kernelId === "string" && /^[a-zA-Z0-9-]{1,100}$/.test(intent.kernelId))
          savedKernelId = intent.kernelId;
      } catch {
        throw new HttpError(409, "ownership_unverified", "Runtime does not match the persistent allocation intent");
      }
    }
    owned = {
      name: r.name,
      url: r.connectionInfo?.url ?? "",
      spec: r.runtimeSpec ?? { variant: "VARIANT_GPU", accelerator: SPEC_ACCELERATOR, shape: `SHAPE_${SPEC_SHAPE}` },
      adoptedAt: new Date().toISOString(),
      tokenExpireTime: r.connectionInfo?.expireTime ?? "",
      ...savedKernelId ? { kernelId: savedKernelId } : {}
    };
    if (savedKernelId)
      jupyter.start(savedKernelId);
    lastMonitorState = "";
    console.log(`[rgm-gateway] lifecycle: adopted existing runtime ${owned.name}`);
  }
}
async function persistKernelId(name, kernelId) {
  if (!INTENT_FILE)
    return;
  const raw = await readFile(INTENT_FILE, "utf8");
  const intent = JSON.parse(raw);
  if (intent?.name !== name)
    throw new Error("allocation_intent_changed");
  const tempPath = `${INTENT_FILE}.${crypto.randomUUID()}.tmp`;
  const file = await open(tempPath, "wx", 384);
  try {
    await file.writeFile(JSON.stringify({ name, kernelId }));
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    await rename(tempPath, INTENT_FILE);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}
async function startRuntime(req, fromBootstrap = false) {
  if (provisioning || !fromBootstrap && bootstrapJob?.status === "running")
    return errJson(409, "provisioning_in_progress");
  if (owned)
    return Response.json({ runtime: maskRuntime(owned), state: owned.url ? "ready" : "starting", reused: true });
  if (!creds)
    return errJson(401, "auth_required");
  if (uncertainCreate)
    return errJson(409, "allocation_uncertain");
  provisioning = true;
  try {
    let input = {};
    try {
      const body = new TextDecoder().decode(await readBounded(req, 4096));
      if (body)
        input = JSON.parse(body);
    } catch {
      return errJson(400, "invalid_json");
    }
    if (!input || typeof input !== "object" || Array.isArray(input))
      return errJson(400, "runtime_spec_invalid");
    const accelerator = input.accelerator ?? SPEC_ACCELERATOR;
    const shape = input.shape ?? `SHAPE_${SPEC_SHAPE}`;
    if (typeof accelerator !== "string" || !/^[A-Z0-9_]{1,40}$/.test(accelerator) || typeof shape !== "string" || !/^SHAPE_[A-Z0-9_]{1,40}$/.test(shape))
      return errJson(400, "runtime_spec_invalid");
    if ((accelerator !== "T4" || shape !== "SHAPE_STANDARD") && input.confirm_non_default !== true) {
      return errJson(400, "gpu_confirmation_required");
    }
    await reconcile();
    if (owned)
      return Response.json({ runtime: maskRuntime(owned), state: "ready", reused: true });
    if (INTENT_FILE) {
      try {
        await readFile(INTENT_FILE, "utf8");
        return errJson(409, "allocation_uncertain");
      } catch (error) {
        if (error.code !== "ENOENT")
          throw new Error("intent_unavailable");
      }
    }
    const spec = await pickEligibleSpec(accelerator, shape);
    const runtimeId = RUNTIME_PREFIX + crypto.randomUUID().slice(0, 8);
    if (INTENT_FILE) {
      try {
        const file = await open(INTENT_FILE, "wx", 384);
        try {
          await file.writeFile(JSON.stringify({ name: `runtimes/${runtimeId}` }));
          await file.sync();
        } finally {
          await file.close();
        }
      } catch (error) {
        if (error.code === "EEXIST")
          return errJson(409, "allocation_uncertain");
        throw new Error("intent_unavailable");
      }
    }
    let created;
    try {
      created = await colabRequest("POST", `/v1beta/runtimes?runtimeId=${runtimeId}`, { runtimeSpec: spec });
    } catch (error) {
      uncertainCreate = true;
      throw error;
    }
    const { status, json } = created;
    if (status !== 200 && status !== 201) {
      if (status >= 500 || status === 408)
        uncertainCreate = true;
      else if (INTENT_FILE)
        await unlink(INTENT_FILE);
      throw colabError(status, json);
    }
    const name = `runtimes/${runtimeId}`;
    let operation = json;
    const operationName = operation?.name;
    if (typeof operationName !== "string" || !/^operations\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(operationName)) {
      uncertainCreate = true;
      throw new HttpError(502, "colab_operation_invalid");
    }
    const operationDeadline = Date.now() + CREATE_TIMEOUT_MS;
    try {
      while (operation?.done !== true) {
        if (Date.now() > operationDeadline)
          throw new HttpError(504, "colab_allocation_timeout");
        await new Promise((resolve) => setTimeout(resolve, 5000));
        const result = await colabRequest("GET", `/v1/${operationName}`);
        if (result.status !== 200)
          throw colabError(result.status, result.json);
        operation = result.json;
        if (!operation || operation.name !== operationName || operation.done !== undefined && typeof operation.done !== "boolean")
          throw new HttpError(502, "colab_operation_invalid");
      }
    } catch (error) {
      uncertainCreate = true;
      throw error;
    }
    if (operation.error) {
      const code = operation.error.code;
      const definiteRejection = [3, 7, 8, 9, 16].includes(code);
      if (definiteRejection && INTENT_FILE)
        await unlink(INTENT_FILE);
      else if (!definiteRejection)
        uncertainCreate = true;
      const reason = Array.isArray(operation.error.details) ? operation.error.details.find((d) => typeof d?.reason === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(d.reason))?.reason : undefined;
      console.warn(`[rgm-gateway] lifecycle: Colab allocation rejected (code ${Number.isInteger(code) ? code : "unknown"}${reason ? `, reason ${reason}` : ""})`);
      if (code === 9 && reason === "NO_RUNTIMES")
        throw new HttpError(503, "colab_no_runtimes");
      if (code === 9)
        throw new HttpError(403, "colab_precondition_failed");
      if (code === 8)
        throw new HttpError(429, "quota_exceeded");
      if (code === 7 || code === 16)
        throw new HttpError(401, "auth_required");
      throw new HttpError(502, "colab_allocation_failed");
    }
    if (!operation.response || operation.response.name !== name) {
      uncertainCreate = true;
      throw new HttpError(502, "colab_operation_invalid");
    }
    owned = { name, url: "", spec, adoptedAt: new Date().toISOString(), tokenExpireTime: "" };
    lastMonitorState = "";
    const deadline = Date.now() + CREATE_TIMEOUT_MS;
    for (;; ) {
      const got = await colabRequest("GET", `/v1beta/${name}`);
      if (got.status === 200) {
        const url = got.json?.connectionInfo?.url;
        if (url) {
          owned = {
            name,
            url,
            spec: got.json?.runtimeSpec ?? spec,
            adoptedAt: new Date().toISOString(),
            tokenExpireTime: got.json?.connectionInfo?.expireTime ?? ""
          };
          console.log(`[rgm-gateway] lifecycle: runtime ready ${name} (${spec.accelerator} ${spec.shape})`);
          return Response.json({ runtime: maskRuntime(owned), state: "ready" });
        }
      } else if (got.status !== 404) {
        throw colabError(got.status, got.json);
      }
      if (Date.now() > deadline) {
        throw new HttpError(504, "timeout", "runtime created but connectionInfo never appeared");
      }
      await new Promise((r) => setTimeout(r, 5000));
    }
  } finally {
    provisioning = false;
  }
}
async function statusRuntime() {
  if (owned) {
    const got = await colabRequest("GET", `/v1beta/${owned.name}`);
    if (got.status === 404) {
      recordDiagnostic("provider_runtime_missing");
      jupyter.stop();
      owned = null;
      jobs.reset();
    } else if (got.status !== 200) {
      throw colabError(got.status, got.json);
    } else {
      owned = {
        ...owned,
        url: got.json?.connectionInfo?.url ?? owned.url,
        tokenExpireTime: got.json?.connectionInfo?.expireTime ?? owned.tokenExpireTime
      };
    }
  } else {
    await reconcile();
  }
  let worker = "not_checked";
  if (owned?.url) {
    try {
      const response = await upstreamFetch("/system_stats", { headers: upstreamHeaders() }, AbortSignal.timeout(3000));
      worker = response.ok ? "reachable" : "unreachable";
    } catch {
      worker = "unreachable";
    }
  }
  const remaining = idleMinutes > 0 ? Math.max(0, idleMinutes * 60000 - (Date.now() - lastWorkAt)) : null;
  return Response.json({
    runtime: owned ? maskRuntime(owned) : null,
    state: provisioning || owned && !owned.url ? "starting" : owned ? "ready" : "offline",
    worker,
    jupyter: jupyter.status(),
    job: jobs.snapshot(),
    lastDiagnostic,
    lastRuntimeObservation,
    idle: {
      minutes: idleMinutes,
      lastWorkAt: new Date(lastWorkAt).toISOString(),
      remainingSeconds: remaining === null ? null : Math.round(remaining / 1000)
    }
  });
}
async function recoverAllocation(req) {
  if (provisioning || stopping || bootstrapJob?.status === "running")
    return errJson(409, "provisioning_in_progress");
  if (!creds)
    return errJson(401, "auth_required");
  if (!INTENT_FILE)
    return errJson(409, "recovery_intent_required");
  let input;
  try {
    input = JSON.parse(new TextDecoder().decode(await readBounded(req, 4096)));
  } catch {
    return errJson(400, "recovery_confirmation_required");
  }
  if (input?.confirmed !== true)
    return errJson(400, "recovery_confirmation_required");
  provisioning = true;
  try {
    let raw;
    try {
      raw = await readFile(INTENT_FILE, "utf8");
    } catch {
      return errJson(409, "recovery_intent_required");
    }
    let name;
    try {
      name = JSON.parse(raw).name;
    } catch {
      return errJson(409, "recovery_intent_invalid");
    }
    if (typeof name !== "string" || !/^runtimes\/rgm-gw-[a-zA-Z0-9-]+$/.test(name))
      return errJson(409, "recovery_intent_invalid");
    const listed = await colabRequest("GET", "/v1beta/runtimes");
    if (listed.status !== 200)
      throw colabError(listed.status, listed.json);
    if (!listed.json || typeof listed.json !== "object" || Array.isArray(listed.json) || listed.json.runtimes !== undefined && !Array.isArray(listed.json.runtimes) || listed.json.nextPageToken)
      return errJson(502, "colab_invalid_response");
    const runtimes = listed.json.runtimes ?? [];
    if (runtimes.some((r) => r?.name?.startsWith(`runtimes/${RUNTIME_PREFIX}`)))
      return errJson(409, "recovery_runtime_present");
    const exact = await colabRequest("GET", `/v1beta/${name}`);
    if (exact.status === 200)
      return errJson(409, "recovery_runtime_present");
    if (exact.status !== 404)
      throw colabError(exact.status, exact.json);
    if (await readFile(INTENT_FILE, "utf8") !== raw)
      return errJson(409, "recovery_intent_changed");
    await rename(INTENT_FILE, `${INTENT_FILE}.resolved-${crypto.randomUUID()}`);
    owned = null;
    jupyter.stop();
    uncertainCreate = false;
    jobs.reset();
    return Response.json({ recovered: true });
  } finally {
    provisioning = false;
  }
}
async function queueIsIdle() {
  const rule = ROUTES.find((r) => r.method === "GET" && r.pattern.test("/queue"));
  if (!rule)
    throw new Error("queue_unavailable");
  const q = await fetchUpstream("/queue", { method: "GET", headers: upstreamHeaders() }, rule);
  if (q.status < 200 || q.status >= 300)
    throw new Error("queue_unavailable");
  const data = JSON.parse(new TextDecoder().decode(q.body));
  if (!Array.isArray(data.queue_running) || !Array.isArray(data.queue_pending))
    throw new Error("queue_unavailable");
  return data.queue_running.length === 0 && data.queue_pending.length === 0;
}
async function stopRuntime(force = false, reason = "manual") {
  if (workerRestarting)
    return errJson(409, "worker_restart_in_progress");
  if (provisioning || bootstrapJob?.status === "running" || stopping)
    return errJson(409, "provisioning_in_progress");
  if (!owned)
    return errJson(404, "no_owned_runtime");
  stopping = true;
  try {
    if (!force) {
      if (workInFlight || jobs.blocksIdle())
        return errJson(409, "runtime_busy");
      const observedWork = lastWorkAt;
      try {
        if (!await queueIsIdle())
          return errJson(409, "runtime_busy");
      } catch {
        return errJson(409, "queue_unavailable");
      }
      if (lastWorkAt !== observedWork || workInFlight)
        return errJson(409, "runtime_busy");
    }
    const name = owned.name;
    const { status, json } = await colabRequest("DELETE", `/v1beta/${name}`);
    if (status !== 200 && status !== 204 && status !== 404)
      throw colabError(status, json);
    const check = await colabRequest("GET", `/v1beta/${name}`);
    if (check.status === 404) {
      owned = null;
      jupyter.stop();
      recordDiagnostic(force ? "force_stop_confirmed" : reason === "idle" ? "idle_stop_confirmed" : "manual_stop_confirmed");
      jobs.reset();
      if (INTENT_FILE) {
        try {
          const intent = JSON.parse(await readFile(INTENT_FILE, "utf8"));
          if (intent.name === name)
            await unlink(INTENT_FILE);
        } catch (error) {
          if (error.code !== "ENOENT")
            console.warn("[rgm-gateway] lifecycle: intent cleanup failed");
        }
      }
      console.log(`[rgm-gateway] lifecycle: deleted ${name} (confirmed)`);
      return Response.json({ deleted: true, name, confirmed: true });
    }
    return Response.json({
      deleted: false,
      name,
      confirmed: false,
      detail: "delete accepted but runtime still listed; recheck GET /gateway/v1/runtime"
    }, { status: 202 });
  } finally {
    stopping = false;
  }
}
async function validateWorkbook(workbook) {
  if (!workbook || typeof workbook.content !== "string" || new TextEncoder().encode(workbook.content).byteLength > 1024 * 1024 || typeof workbook.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(workbook.sha256))
    return false;
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(workbook.content));
  const actual = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (actual !== workbook.sha256)
    return false;
  try {
    const notebook = JSON.parse(workbook.content);
    if (!Array.isArray(notebook?.cells) || notebook.cells.length > 100 || ![2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 25].every((i) => notebook.cells[i]?.cell_type === "code" && Array.isArray(notebook.cells[i].source) && notebook.cells[i].source.every((line) => typeof line === "string")))
      return false;
    const marker = 'USE_DRIVE = True # @param {type:"boolean"}';
    return notebook.cells[4].source.join("").split(marker).length === 2;
  } catch {
    return false;
  }
}
async function bootstrapRuntime(req) {
  if (!BOOTSTRAP_ENABLED)
    return errJson(403, "bootstrap_disabled");
  if (provisioning)
    return errJson(409, "provisioning_in_progress");
  if (!owned)
    return errJson(404, "no_owned_runtime");
  let body;
  try {
    body = JSON.parse(new TextDecoder().decode(await readBounded(req, 8 * 1024 * 1024)));
  } catch {
    return errJson(400, "invalid_json");
  }
  const { ts_authkey, basic_user, basic_pass, state, drive_files, workbook, civitai, lora_civitai_token, hf_token } = body ?? {};
  if (!await validateWorkbook(workbook))
    return errJson(400, "workbook_invalid");
  if (typeof ts_authkey !== "string" || typeof basic_user !== "string" || !/^[^:\s]+$/.test(basic_user) || typeof basic_pass !== "string" || !basic_pass || !state || typeof state !== "object" || Array.isArray(state) || lora_civitai_token !== undefined && (typeof lora_civitai_token !== "string" || lora_civitai_token.length > 1024 || /[^\x21-\x7e]/.test(lora_civitai_token)) || hf_token !== undefined && (typeof hf_token !== "string" || hf_token.length > 1024 || /[^\x21-\x7e]/.test(hf_token)) || Object.values(state).some((v) => typeof v !== "string")) {
    return errJson(400, "bootstrap_input_invalid");
  }
  provisioning = true;
  try {
    const got = await colabRequest("GET", `/v1beta/${owned.name}`);
    if (got.status !== 200)
      throw colabError(got.status, got.json);
    const connection = got.json?.connectionInfo;
    if (typeof connection?.url !== "string" || typeof connection?.token !== "string") {
      return errJson(409, "connection_not_ready");
    }
    const result = await runBootstrap([BOOTSTRAP_PYTHON, BOOTSTRAP_SCRIPT], {
      runtime: { name: owned.name, connectionInfo: { url: connection.url, token: connection.token } },
      workbook,
      credentials: { TS_AUTHKEY: ts_authkey, BASIC_AUTH_USER: basic_user, BASIC_AUTH_PASS: basic_pass, ...lora_civitai_token ? { CIVITAI_TOKEN: lora_civitai_token } : {}, ...hf_token ? { HF_TOKEN: hf_token } : {} },
      state,
      ...civitai ? { civitai } : {},
      ...Array.isArray(drive_files) && drive_files.length ? { drive: { token: await ensureAccessToken(), files: drive_files } } : {}
    });
    owned.kernelId = result.kernelId;
    try {
      await persistKernelId(owned.name, result.kernelId);
    } catch {
      console.warn("[rgm-gateway] lifecycle: Jupyter resume checkpoint unavailable");
    }
    jupyter.start(result.kernelId);
    const adopted = await handleControl(new Request("http://127.0.0.1/gateway/v1/upstream", {
      method: "PUT",
      headers: { Authorization: `Bearer ${CONTROL_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ url: result.funnel, basic_auth: `${basic_user}:${basic_pass}` })
    }), "/gateway/v1/upstream");
    if (!adopted.ok) {
      return Response.json({ ok: true, workerHealthy: false, error: "bootstrap_endpoint_invalid", state: result.state, loraInstalled: result.loraInstalled, loraFailed: result.loraFailed }, { headers: { "Cache-Control": "no-store" } });
    }
    let workerHealthy = false;
    try {
      const rule = ROUTES.find((r) => r.method === "GET" && r.pattern.test("/system_stats"));
      if (rule) {
        const deadline = Date.now() + DNS_READY_TIMEOUT_MS;
        let waitedForDns = false;
        while (true) {
          try {
            const health = await fetchUpstream("/system_stats", { method: "GET", headers: upstreamHeaders() }, rule, 1);
            workerHealthy = health.status >= 200 && health.status < 300;
            if (waitedForDns && workerHealthy)
              console.log("[rgm-gateway] worker DNS resolved");
            break;
          } catch (err) {
            const remaining = deadline - Date.now();
            if (err instanceof HttpError && err.code === "upstream_dns_unresolved" && remaining > 0) {
              if (!waitedForDns) {
                waitedForDns = true;
                console.log("[rgm-gateway] waiting for worker DNS resolution...");
              }
              await new Promise((r) => setTimeout(r, Math.min(DNS_READY_INTERVAL_MS, remaining)));
              continue;
            }
            throw err;
          }
        }
      }
    } catch {}
    noteWork();
    return Response.json({ ok: true, workerHealthy, upstream: GATEWAY_UPSTREAM, state: result.state, loraInstalled: result.loraInstalled, loraFailed: result.loraFailed }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof HttpError)
      throw err;
    if (err instanceof BootstrapError)
      return errJson(502, err.code);
    return errJson(502, "bootstrap_failed");
  } finally {
    provisioning = false;
  }
}
async function bootstrapControl(req) {
  if (!BOOTSTRAP_ENABLED)
    return errJson(403, "bootstrap_disabled");
  const headers = { "Cache-Control": "no-store" };
  if (req.method === "GET") {
    return Response.json({ ...bootstrapJob ?? { status: "idle" }, workbook_transfer: 1, model_cache: 4, bootstrap_allocation: 1, lora_downloads: 1, hf_token: 1 }, { headers });
  }
  if (req.method === "DELETE") {
    if (bootstrapJob?.status === "running")
      return errJson(409, "provisioning_in_progress");
    bootstrapJob = null;
    return Response.json({ ok: true }, { headers });
  }
  if (req.method !== "POST")
    return errJson(405, "method_not_allowed");
  if (bootstrapJob)
    return errJson(409, "bootstrap_result_pending");
  bootstrapJob = { status: "running" };
  let input;
  try {
    input = await readBounded(req, 8 * 1024 * 1024);
  } catch {
    bootstrapJob = null;
    return errJson(400, "bootstrap_input_invalid");
  }
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(input));
  } catch {
    bootstrapJob = null;
    return errJson(400, "invalid_json");
  }
  if (payload?.allocate !== undefined && (!await validateWorkbook(payload.workbook) || typeof payload.ts_authkey !== "string" || !payload.ts_authkey || typeof payload.basic_user !== "string" || !/^[^:\s]+$/.test(payload.basic_user) || typeof payload.basic_pass !== "string" || !payload.basic_pass || payload.lora_civitai_token !== undefined && (typeof payload.lora_civitai_token !== "string" || payload.lora_civitai_token.length > 1024 || /[^\x21-\x7e]/.test(payload.lora_civitai_token)) || payload.hf_token !== undefined && (typeof payload.hf_token !== "string" || payload.hf_token.length > 1024 || /[^\x21-\x7e]/.test(payload.hf_token)) || !payload.state || typeof payload.state !== "object" || Array.isArray(payload.state) || Object.values(payload.state).some((value) => typeof value !== "string"))) {
    bootstrapJob = null;
    return errJson(400, "bootstrap_input_invalid");
  }
  const privateRequest = new Request("http://127.0.0.1/", { method: "POST", body: input });
  (async () => {
    try {
      if (payload?.allocate !== undefined) {
        const allocation = await startRuntime(new Request("http://127.0.0.1/", { method: "POST", body: JSON.stringify(payload.allocate) }), true);
        const allocationResult = await allocation.json();
        if (!allocation.ok || allocationResult.reused) {
          bootstrapJob = {
            status: "finished",
            httpStatus: allocation.ok ? 409 : allocation.status,
            result: { error: allocationResult.reused ? "runtime_already_exists" : allocationResult.error ?? "allocation_failed" }
          };
          return;
        }
      }
      const response = await bootstrapRuntime(privateRequest);
      bootstrapJob = { status: "finished", httpStatus: response.status, result: await response.json() };
    } catch (error) {
      bootstrapJob = {
        status: "finished",
        httpStatus: error instanceof HttpError ? error.status : 500,
        result: { error: error instanceof HttpError ? error.code : "bootstrap_failed" }
      };
    }
  })();
  return Response.json({ status: "running" }, { status: 202, headers });
}
async function putCredentials(req) {
  let body;
  try {
    body = JSON.parse(new TextDecoder().decode(await readBounded(req, 8192)));
  } catch {
    return errJson(400, "invalid_json");
  }
  const { client_id, client_secret, refresh_token } = body ?? {};
  if (![client_id, client_secret, refresh_token].every((v) => typeof v === "string" && v.length > 0)) {
    return errJson(400, "credentials_invalid");
  }
  creds = { clientId: client_id, clientSecret: client_secret, refreshToken: refresh_token };
  accessToken = null;
  console.log("[rgm-gateway] lifecycle: Colab credentials stored in memory (enclave custody per ADR-006)");
  return Response.json({ ok: true });
}
var PRD_IDLE_CHOICES = new Set([5, 10, 15, 30]);
function setIdle(body) {
  const minutes = body?.minutes;
  if (minutes === null || minutes === 0) {
    idleMinutes = 0;
    return Response.json({ idleMinutes: 0, idle: "disabled" });
  }
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes < 0.01 || minutes > 1440 || minutes >= 1 && !PRD_IDLE_CHOICES.has(minutes)) {
    return errJson(400, "idle_minutes_invalid");
  }
  idleMinutes = minutes;
  noteWork();
  return Response.json({ idleMinutes });
}
async function handleRuntime(req, path) {
  if (path === "/gateway/v1/runtime/workbook-check" && req.method === "POST") {
    try {
      const body = JSON.parse(new TextDecoder().decode(await readBounded(req, 2 * 1024 * 1024)));
      return await validateWorkbook(body?.workbook) ? Response.json({ ok: true }) : errJson(400, "workbook_invalid");
    } catch {
      return errJson(400, "workbook_invalid");
    }
  }
  if (path === "/gateway/v1/runtime/bootstrap")
    return bootstrapControl(req);
  if (path === "/gateway/v1/runtime/specs" && req.method === "GET") {
    return Response.json({ specs: await eligibleGpuSpecs() });
  }
  if (path === "/gateway/v1/runtime/cache-check" && req.method === "POST") {
    let body;
    try {
      body = JSON.parse(new TextDecoder().decode(await readBounded(req, 16384)));
    } catch {
      return errJson(400, "invalid_json");
    }
    const files = body?.files;
    if (!Array.isArray(files) || !files.length || files.length > 16 || files.some((f) => typeof f?.id !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(f.id) || typeof f.name !== "string" || !(f.name.length <= 180 && /\.safetensors$/i.test(f.name) && !/[\x00-\x1f\x7f/\\]/.test(f.name)))) {
      return errJson(400, "drive_selection_invalid");
    }
    const token = await ensureAccessToken();
    for (const file of files) {
      const url = `${DRIVE_BASE}/files/${encodeURIComponent(file.id)}?fields=id,name,size,md5Checksum`;
      let response;
      try {
        response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
      } catch {
        return errJson(502, "drive_unreachable");
      }
      if (!response.ok)
        return errJson(403, "drive_access_required");
      let metadata;
      try {
        metadata = await response.json();
      } catch {
        return errJson(502, "drive_invalid_response");
      }
      if (metadata.name !== file.name || !metadata.size || !metadata.md5Checksum)
        return errJson(409, "drive_file_mismatch");
    }
    return Response.json({ ok: true, count: files.length });
  }
  if (path === "/gateway/v1/runtime/recover" && req.method === "POST")
    return recoverAllocation(req);
  if (path === "/gateway/v1/runtime/credentials") {
    if (req.method === "POST")
      return putCredentials(req);
    if (req.method === "DELETE") {
      creds = null;
      accessToken = null;
      console.log("[rgm-gateway] lifecycle: credentials cleared from memory");
      return Response.json({ ok: true, cleared: true });
    }
  }
  if (path === "/gateway/v1/runtime") {
    if (req.method === "POST")
      return startRuntime(req);
    if (req.method === "GET")
      return statusRuntime();
    if (req.method === "DELETE")
      return stopRuntime(new URL(req.url).searchParams.get("force") === "1");
  }
  if (path === "/gateway/v1/runtime/idle" && req.method === "PUT") {
    let body;
    try {
      body = JSON.parse(new TextDecoder().decode(await readBounded(req, 4096)));
    } catch {
      return errJson(400, "invalid_json");
    }
    return setIdle(body);
  }
  return errJson(404, "route_not_allowed");
}
if (LIFECYCLE_ENABLED) {
  setInterval(() => {
    (async () => {
      try {
        if (!owned || idleMinutes <= 0 || provisioning || workerRestarting || bootstrapJob?.status === "running" || jobs.blocksIdle())
          return;
        if (Date.now() - lastWorkAt < idleMinutes * 60000)
          return;
        if (!await queueIsIdle()) {
          noteWork();
          return;
        }
        recordDiagnostic("idle_stop_requested");
        console.log(`[rgm-gateway] lifecycle: idle ${idleMinutes} min without work; deleting ${owned.name}`);
        await stopRuntime(false, "idle");
      } catch (err) {
        console.warn(`[rgm-gateway] lifecycle idle check skipped: ${String(err?.message ?? err).slice(0, 120)}`);
      }
    })();
  }, IDLE_CHECK_MS);
}
var monitorInFlight = false;
var lastMonitorState = "";
if (LIFECYCLE_ENABLED)
  setInterval(() => {
    if (monitorInFlight || !owned || !creds || provisioning || stopping || workerRestarting)
      return;
    monitorInFlight = true;
    const name = owned.name;
    (async () => {
      let observation = "provider_status_unavailable";
      try {
        const response = await colabRequest("GET", `/v1beta/${name}`);
        if (response.status === 404)
          observation = "provider_runtime_missing";
        else if (response.status === 200) {
          try {
            const health = await upstreamFetch("/system_stats", { headers: upstreamHeaders() }, AbortSignal.timeout(3000));
            observation = health.ok ? "worker_reachable" : "worker_unreachable";
          } catch {
            observation = "worker_unreachable";
          }
        }
      } catch {}
      if (owned?.name === name && !stopping && observation !== lastMonitorState) {
        lastMonitorState = observation;
        recordDiagnostic(observation);
      }
    })().finally(() => {
      monitorInFlight = false;
    });
  }, MONITOR_CHECK_MS);
if (DIAGNOSTICS_FILE) {
  try {
    const info = await stat(DIAGNOSTICS_FILE);
    if (info.size >= 1024 * 1024 - 4096)
      jobs.restoreUncertain();
    else {
      const lines = (await readFile(DIAGNOSTICS_FILE, "utf8")).trim().split(`
`);
      const last = JSON.parse(lines[lines.length - 1]);
      if (typeof last.at === "string" && typeof last.event === "string")
        lastDiagnostic = { at: last.at, event: last.event };
      for (const line of lines.toReversed()) {
        const entry = JSON.parse(line);
        if (typeof entry.at === "string" && typeof entry.event === "string" && (entry.event.startsWith("provider_") || entry.event.startsWith("worker_") || entry.event.endsWith("stop_confirmed") || entry.event === "idle_stop_requested")) {
          lastRuntimeObservation = { at: entry.at, event: entry.event };
          break;
        }
      }
      if (["active", "submitting", "uncertain"].includes(last.jobState))
        jobs.restoreUncertain();
    }
  } catch (error) {
    if (error.code !== "ENOENT")
      jobs.restoreUncertain();
  }
}
await restoreUpstreamConfig();
var server = Bun.serve({
  hostname: "127.0.0.1",
  port: GATEWAY_PORT,
  idleTimeout: 255,
  async fetch(req, server) {
    const started = Date.now();
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const ms = () => Date.now() - started;
    let countedWork = false;
    let submissionPending = false;
    try {
      if (path.startsWith("/gateway/")) {
        const res = await handleControl(req, path);
        audit(req.method, path, res.status, ms());
        return res;
      }
      if (WS_PATH.test(path)) {
        if (req.method !== "GET" || !req.headers.get("upgrade")?.toLowerCase().includes("websocket")) {
          const res = errJson(405, "ws_upgrade_required");
          audit(req.method, path, res.status, ms());
          return res;
        }
        const clientId = url.searchParams.get("clientId");
        if (!clientId || !/^[A-Za-z0-9_-]{1,128}$/.test(clientId)) {
          const res = errJson(400, "clientId_required");
          audit(req.method, path, res.status, ms());
          return res;
        }
        const upgraded = server.upgrade(req, { data: { upstream: null, clientId } });
        audit(req.method, path, upgraded ? 101 : 400, ms());
        return upgraded ? undefined : errJson(400, "ws_upgrade_failed");
      }
      const rule = matchRoute(req.method, path);
      if (!rule) {
        const res = errJson(403, "route_not_allowed");
        audit(req.method, path, res.status, ms());
        return res;
      }
      if (isWorkRoute(req.method, path)) {
        if (stopping)
          return errJson(503, "runtime_stopping");
        if (workerRestarting)
          return errJson(503, "worker_restarting");
        workInFlight++;
        countedWork = true;
        noteWork();
      }
      const body = req.method === "POST" ? new Uint8Array(await readBounded(req, rule.maxBytes)) : undefined;
      const contentType = req.headers.get("content-type") ?? "application/json";
      const upstreamInit = {
        method: req.method,
        headers: upstreamHeaders(body ? { "Content-Type": contentType } : {}),
        body
      };
      if (path === "/view") {
        const res = await proxyStreamingView(path + url.search, upstreamInit, rule);
        if (res.ok)
          noteWork();
        audit(req.method, path, res.status, ms());
        if (countedWork && res.body) {
          const reader = res.body.getReader();
          let released = false;
          const release = () => {
            if (!released) {
              released = true;
              workInFlight--;
              noteWork();
            }
          };
          const stream = new ReadableStream({
            async pull(controller) {
              try {
                const chunk = await reader.read();
                if (chunk.done) {
                  release();
                  controller.close();
                } else
                  controller.enqueue(chunk.value);
              } catch (error) {
                release();
                controller.error(error);
              }
            },
            async cancel(reason) {
              try {
                await reader.cancel(reason);
              } finally {
                release();
              }
            }
          });
          countedWork = false;
          return new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers });
        }
        return res;
      }
      if (req.method === "POST" && path === "/prompt") {
        jobs.submissionStarted();
        submissionPending = true;
        await diagnosticWrites;
      }
      const upstream = await fetchUpstream(path + (req.method === "GET" ? url.search : ""), upstreamInit, rule);
      if (submissionPending) {
        let data;
        try {
          data = JSON.parse(new TextDecoder().decode(upstream.body));
        } catch {
          data = null;
        }
        jobs.submissionFinished(upstream.status, data);
        submissionPending = false;
      }
      const historyMatch = path.match(/^\/history\/([0-9a-fA-F-]{36})$/);
      if (historyMatch && upstream.status >= 200 && upstream.status < 300) {
        try {
          jobs.history(historyMatch[1], JSON.parse(new TextDecoder().decode(upstream.body)));
        } catch {}
      }
      if (upstream.status >= 200 && upstream.status < 300 && isWorkRoute(req.method, path)) {
        noteWork();
      }
      if (rule.expectJson && upstream.status >= 200 && upstream.status < 300) {
        try {
          JSON.parse(new TextDecoder().decode(upstream.body));
        } catch {
          const res = errJson(502, "upstream_invalid_json");
          audit(req.method, path, res.status, ms());
          return res;
        }
      }
      const resHeaders = { "Content-Type": upstream.contentType.split(";")[0] };
      const res = new Response(upstream.body, {
        status: upstream.status,
        headers: resHeaders
      });
      audit(req.method, path, upstream.status, ms(), upstream.body.byteLength);
      return res;
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      const code = err instanceof HttpError ? err.code : "gateway_error";
      const res = errJson(status, code);
      audit(req.method, path, status, ms());
      return res;
    } finally {
      if (submissionPending)
        jobs.submissionFinished(null);
      if (countedWork)
        workInFlight--;
    }
  },
  websocket: {
    async open(ws) {
      const { clientId } = ws.data;
      const upstreamUrlWs = `${GATEWAY_UPSTREAM.replace(/^http/, "ws")}/ws?clientId=${encodeURIComponent(clientId)}`;
      const upstream = new WebSocket(upstreamUrlWs, {
        headers: upstreamHeaders()
      });
      ws.data.upstream = upstream;
      const handshake = setTimeout(() => {
        try {
          upstream.close();
        } catch {}
        try {
          ws.close(1011, "upstream_handshake_timeout");
        } catch {}
      }, 1e4);
      upstream.addEventListener("open", () => clearTimeout(handshake), { once: true });
      upstream.addEventListener("error", () => {
        clearTimeout(handshake);
        try {
          ws.close(1011, "upstream_error");
        } catch {}
      });
      upstream.addEventListener("close", (event) => {
        clearTimeout(handshake);
        try {
          ws.close(event.code === 1005 ? 1000 : event.code, "upstream_closed");
        } catch {}
      });
      upstream.addEventListener("message", (event) => {
        if (jobs.websocket(event.data))
          noteWork();
        try {
          const data = event.data;
          const bytes = typeof data === "string" ? new TextEncoder().encode(data).length : data?.byteLength ?? 0;
          const preview = typeof data === "string" ? data.slice(0, 80) : `binary ${bytes}B`;
          console.log(`[rgm-gateway] upstream ws message clientId=${clientId} bytes=${bytes} preview=${preview}`);
          ws.send(data);
        } catch {}
      });
    },
    message(ws, message) {
      noteWork();
      const upstream = ws.data.upstream;
      if (upstream && upstream.readyState === WebSocket.OPEN) {
        try {
          upstream.send(message);
        } catch {}
      }
    },
    close(ws, code, reason) {
      const upstream = ws.data.upstream;
      ws.data.upstream = null;
      if (upstream && upstream.readyState <= WebSocket.OPEN) {
        try {
          upstream.close(Number.isFinite(code) ? code : 1000, reason?.slice(0, 120) || "client_closed");
        } catch {}
      }
    }
  }
});
console.log(`remote-gpu-manager gateway ${VERSION} on 127.0.0.1:${GATEWAY_PORT} -> ${GATEWAY_UPSTREAM} ` + `(auth: ${AUTHORIZATION ? "basic" : "NONE"}; lifecycle: ${LIFECYCLE_ENABLED ? "on" : "off (manual mode)"})`);
