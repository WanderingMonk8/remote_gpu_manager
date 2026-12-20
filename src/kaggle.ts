/** Validate the temporary, path-protected Kaggle smoke-test endpoint. */
export function validateKaggleWorkerUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 512) throw new Error("kaggle_url_invalid");
  let url: URL;
  try { url = new URL(value.trim()); }
  catch { throw new Error("kaggle_url_invalid"); }

  // The smoke notebook uses a Cloudflare Quick Tunnel and a random path token.
  // Limiting the host and URL shape prevents this feature from becoming a
  // general-purpose request to private network services.
  if (url.protocol !== "https:" || !url.hostname.toLowerCase().endsWith(".trycloudflare.com") ||
      url.port || url.username || url.password || url.search || url.hash ||
      !/^\/[A-Za-z0-9_-]{32,128}$/.test(url.pathname)) {
    throw new Error("kaggle_url_invalid");
  }
  return `${url.origin}${url.pathname}`;
}

export async function probeKaggleWorker(
  value: unknown,
  request: (url: string) => Promise<{ status: number; body: string }>,
): Promise<{ workerHealthy: true; httpStatus: 200 }> {
  const url = validateKaggleWorkerUrl(value);
  let response: { status: number; body: string };
  try { response = await request(`${url}/system_stats`); }
  catch { throw new Error("kaggle_worker_unreachable"); }
  if (response.status !== 200) throw new Error("kaggle_worker_unreachable");
  try {
    const body = JSON.parse(response.body);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
  } catch {
    throw new Error("kaggle_worker_invalid_response");
  }
  return { workerHealthy: true, httpStatus: 200 };
}
