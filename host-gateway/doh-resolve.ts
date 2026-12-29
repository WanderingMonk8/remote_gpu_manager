import { isIP } from "node:net";

const DEFAULT_PROVIDERS = [
  "https://cloudflare-dns.com/dns-query",
  "https://dns.google/resolve",
];

const cache = new Map<string, { ip: string; expiresAt: number }>();

export function clearDohCache(): void {
  cache.clear();
}

function isUsableIpv4(ip: string): boolean {
  if (isIP(ip) !== 4) return false;
  if (ip === "0.0.0.0" || ip.startsWith("127.")) return false;
  return true;
}

/**
 * Resolve a hostname to an IPv4 address via DNS-over-HTTPS (port 443).
 * Used only as a fallback when system UDP :53 DNS fails with ENOTFOUND / EAI_AGAIN.
 */
export async function resolveHostViaDoh(
  hostname: string,
  options?: { timeoutMs?: number; fetchImpl?: typeof fetch; providers?: string[] },
): Promise<string | null> {
  const host = hostname.trim().toLowerCase();
  if (!host || !/^[a-z0-9.-]+$/.test(host) || isIP(host) !== 0) return null;

  const now = Date.now();
  const cached = cache.get(host);
  if (cached && cached.expiresAt > now) return cached.ip;

  const timeoutMs = Math.max(500, options?.timeoutMs ?? 4_000);
  const fetchImpl = options?.fetchImpl ?? fetch;
  const providers = options?.providers ?? DEFAULT_PROVIDERS;
  const outcomes: string[] = [];

  for (const base of providers) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `${base}?name=${encodeURIComponent(host)}&type=A`;
      const res = await fetchImpl(url, {
        headers: { Accept: "application/dns-json" },
        signal: controller.signal,
      });
      if (!res.ok) {
        outcomes.push(`http_${res.status}`);
        continue;
      }
      const body = await res.json() as { Status?: number; Answer?: Array<{ type?: number; data?: string; TTL?: number }> };
      if (body?.Status !== 0 || !Array.isArray(body.Answer)) {
        outcomes.push(`dns_status_${typeof body?.Status === "number" ? body.Status : "invalid"}`);
        continue;
      }
      for (const ans of body.Answer) {
        if (ans?.type === 1 && typeof ans.data === "string" && isUsableIpv4(ans.data)) {
          const ttlSec = typeof ans.TTL === "number" && Number.isFinite(ans.TTL) ? ans.TTL : 60;
          const clampedMs = Math.min(300, Math.max(15, ttlSec)) * 1_000;
          cache.set(host, { ip: ans.data, expiresAt: Date.now() + clampedMs });
          return ans.data;
        }
      }
      outcomes.push("no_usable_a_record");
    } catch {
      outcomes.push("network_error");
      // Try next DoH provider.
    } finally {
      clearTimeout(timer);
    }
  }
  console.warn(`[rgm-gateway] DoH lookup failed (${outcomes.join(",")})`);
  return null;
}
