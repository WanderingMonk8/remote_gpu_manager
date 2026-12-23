/** Private stdio interface to the Colab bootstrap worker. Never log its payload. */
export interface BootstrapRequest {
  runtime: { name: string; connectionInfo: { url: string; token: string } };
  credentials: { TS_AUTHKEY: string; BASIC_AUTH_USER: string; BASIC_AUTH_PASS: string; CIVITAI_TOKEN?: string; HF_TOKEN?: string };
  state: Record<string, string>;
  drive?: { token: string; files: Array<{ id: string; name: string }> };
  workbook: { content: string; sha256: string };
  civitai?: unknown;
}

export interface BootstrapResult {
  funnel: string;
  state: Record<string, string>;
  kernelId: string;
  loraInstalled?: Array<{ url: string; name: string }>;
  loraFailed?: Array<{ index: number; reason: string }>;
}

const SAFE_BOOTSTRAP_ERRORS = new Set([
  "jupyter_unavailable", "kernel_create_failed", "kernel_connect_failed",
  "kernel_preamble_failed", "credential_injection_failed", "tailnet_state_restore_failed",
  "drive_cache_restore_failed", "civitai_cache_restore_failed", "notebook_cell_failed",
  "drive_cache_metadata_invalid", "drive_cache_integrity_failed", "drive_cache_transfer_failed",
  "drive_cache_metadata_network_failed", "drive_cache_download_network_failed",
  "drive_cache_configuration_invalid", "drive_cache_cell_timeout",
  "drive_cache_kernel_disconnected", "drive_cache_cell_error",
  "comfyui_health_check_failed", "funnel_missing", "bootstrap_failed",
]);

function safeBootstrapError(code: unknown): code is string {
  return typeof code === "string" && (SAFE_BOOTSTRAP_ERRORS.has(code) ||
    /^drive_cache_(?:metadata|download)_http_[45]\d{2}$/.test(code));
}

export class BootstrapError extends Error {
  constructor(readonly code: string) { super(code); }
}

export async function runBootstrap(
  command: string[], request: BootstrapRequest, timeoutMs = 30 * 60_000,
): Promise<BootstrapResult> {
  const proc = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const timeout = setTimeout(() => proc.kill(), timeoutMs);
  try {
    proc.stdin.write(JSON.stringify(request));
    proc.stdin.end();
    // The worker emits a single bounded JSON document. Read incrementally so a
    // faulty process cannot cause unbounded memory use in the gateway.
    const reader = proc.stdout.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8 * 1024 * 1024) {
        proc.kill();
        throw new Error("bootstrap_output_too_large");
      }
      chunks.push(value);
    }
    const exit = await proc.exited;
    let result: any;
    try { result = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new BootstrapError("bootstrap_failed"); }
    if (exit !== 0 || result?.ok !== true) {
      const code = safeBootstrapError(result?.error)
        ? result.error : "bootstrap_failed";
      throw new BootstrapError(code);
    }
    if (result?.ok !== true || typeof result.funnel !== "string" ||
        !result.state || typeof result.state !== "object" || Array.isArray(result.state) ||
        typeof result.kernelId !== "string" || !/^[a-zA-Z0-9-]{1,100}$/.test(result.kernelId)) {
      throw new Error("bootstrap_invalid_response");
    }
    const loraInstalled = result.loraInstalled;
    if (loraInstalled !== undefined && (!Array.isArray(loraInstalled) || loraInstalled.length > 100 || loraInstalled.some((item: any) =>
      typeof item?.url !== "string" || item.url.length > 8192 || typeof item.name !== "string" || item.name.length > 512))) throw new Error("bootstrap_invalid_response");
    const loraFailed = result.loraFailed;
    if (loraFailed !== undefined && (!Array.isArray(loraFailed) || loraFailed.length > 100 || loraFailed.some((item: any) =>
      !Number.isSafeInteger(item?.index) || item.index < 1 || item.index > 100 || !["access_denied", "http_error", "invalid_file", "network_error", "download_failed"].includes(item.reason)))) throw new Error("bootstrap_invalid_response");
    return { funnel: result.funnel, state: result.state, kernelId: result.kernelId, ...(loraInstalled ? { loraInstalled } : {}), ...(loraFailed ? { loraFailed } : {}) };
  } catch (error) {
    if (error instanceof BootstrapError) throw error;
    throw new BootstrapError("bootstrap_failed");
  } finally {
    clearTimeout(timeout);
    proc.kill();
  }
}
