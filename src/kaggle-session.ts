export type KaggleSessionConfig = {
  token: string;
  slug: string;
  machineShape: string;
};

export type KaggleMcpCall = (token: string, name: string, request: Record<string, unknown>) => Promise<unknown>;

function safeError(code: string): Error { return new Error(code); }

export function validateKaggleSessionConfig(value: unknown): KaggleSessionConfig {
  const input = value as Partial<KaggleSessionConfig> | null;
  const token = typeof input?.token === "string" ? input.token.trim() : "";
  const slug = typeof input?.slug === "string" ? input.slug.trim() : "";
  const machineShape = typeof input?.machineShape === "string" ? input.machineShape.trim() : "";
  if (!/^KGAT[A-Za-z0-9._-]{20,512}$/.test(token)) throw safeError("kaggle_token_invalid");
  if (!/^[A-Za-z0-9_-]{2,50}\/[A-Za-z0-9_-]{2,100}$/.test(slug)) throw safeError("kaggle_slug_invalid");
  if (!/^[A-Za-z0-9_-]{2,80}$/.test(machineShape)) throw safeError("kaggle_machine_shape_invalid");
  return { token, slug, machineShape };
}

/** Extract only an explicit Kaggle session id; never infer from unrelated operation IDs. */
export function kaggleSessionId(value: unknown): number | null {
  const seen = new Set<object>();
  const find = (item: unknown, depth: number): number | null => {
    if (!item || typeof item !== "object" || depth > 6 || seen.has(item)) return null;
    seen.add(item);
    const record = item as Record<string, unknown>;
    for (const key of ["kernelSessionId", "kernel_session_id", "sessionId", "session_id"]) {
      const candidate = record[key];
      if ((typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate > 0) ||
          (typeof candidate === "string" && /^[1-9]\d{0,9}$/.test(candidate))) return Number(candidate);
    }
    for (const child of Object.values(record)) {
      const found = find(child, depth + 1);
      if (found) return found;
    }
    return null;
  };
  return find(value, 0);
}

export async function callKaggleMcp(token: string, name: string, request: Record<string, unknown>, fetcher: typeof fetch = fetch): Promise<unknown> {
  const response = await fetcher("https://www.kaggle.com/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method: "tools/call", params: { name, arguments: { request } } }),
    signal: AbortSignal.timeout(30_000),
    redirect: "error",
  });
  if (!response.ok) throw safeError(response.status === 401 || response.status === 403 ? "kaggle_auth_failed" : "kaggle_api_unavailable");
  let raw = await response.text();
  if (raw.length > 1_000_000) throw safeError("kaggle_api_invalid_response");
  if (raw.startsWith("event:") || raw.includes("\ndata:")) {
    const messages = raw.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).filter(Boolean);
    raw = messages.at(-1) ?? "";
  }
  let envelope: any;
  try { envelope = JSON.parse(raw); } catch { throw safeError("kaggle_api_invalid_response"); }
  if (envelope?.error) throw safeError("kaggle_api_request_failed");
  const result = envelope?.result;
  if (result?.isError) {
    const message = Array.isArray(result.content) ? result.content.map((part: any) => part?.text ?? "").join(" ") : "";
    if (/unauthenticated|permission/i.test(message)) throw safeError("kaggle_auth_failed");
    throw safeError("kaggle_api_request_failed");
  }
  if (!result) throw safeError("kaggle_api_invalid_response");
  if (result.structuredContent !== undefined) return result.structuredContent;
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (typeof part?.text !== "string") continue;
      try { return JSON.parse(part.text); } catch { /* Plain informational text is not actionable. */ }
    }
  }
  return result;
}

export async function startKaggleSession(config: KaggleSessionConfig, call: KaggleMcpCall = callKaggleMcp): Promise<{ sessionId: number | null; status: string }> {
  const validated = validateKaggleSessionConfig(config);
  let result: unknown;
  try {
    result = await call(validated.token, "create_notebook_session", {
      slug: validated.slug,
      language: "python",
      kernelType: "notebook",
      machineShape: validated.machineShape,
      enableInternet: true,
    });
  } catch (error) {
    throw safeError(error instanceof Error && /^kaggle_(auth_failed|api_unavailable|api_invalid_response|api_request_failed)$/.test(error.message) ? error.message : "kaggle_api_unavailable");
  }
  return { sessionId: kaggleSessionId(result), status: "starting" };
}

export async function stopKaggleSession(token: string, sessionId: number, call: KaggleMcpCall = callKaggleMcp): Promise<{ stopped: true }> {
  if (!/^KGAT[A-Za-z0-9._-]{20,512}$/.test(token) || !Number.isSafeInteger(sessionId) || sessionId <= 0) throw safeError("kaggle_session_invalid");
  try {
    const result: any = await call(token, "cancel_notebook_session", { kernelSessionId: sessionId });
    if (typeof result?.errorMessage === "string" && result.errorMessage) throw safeError("kaggle_cancel_failed");
    return { stopped: true };
  } catch (error) {
    throw safeError(error instanceof Error && /^kaggle_(auth_failed|api_unavailable|api_invalid_response|api_request_failed|cancel_failed)$/.test(error.message) ? error.message : "kaggle_cancel_failed");
  }
}
