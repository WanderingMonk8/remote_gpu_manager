import { beforeEach, describe, expect, test } from "bun:test";
import { clearDohCache, resolveHostViaDoh } from "../host-gateway/doh-resolve";

beforeEach(() => {
  clearDohCache();
});

describe("DoH fallback resolver", () => {
  test("resolves an A record and caches it within TTL", async () => {
    let calls = 0;
    const mockFetch = (async () => {
      calls++;
      return Response.json({ Status: 0, Answer: [{ type: 1, data: "198.51.100.10", TTL: 120 }] });
    }) as unknown as typeof fetch;

    const first = await resolveHostViaDoh("worker.example.ts.net", { fetchImpl: mockFetch });
    const second = await resolveHostViaDoh("worker.example.ts.net", { fetchImpl: mockFetch });
    expect(first).toBe("198.51.100.10");
    expect(second).toBe("198.51.100.10");
    expect(calls).toBe(1);
  });

  test("falls back to the second provider when the first fails", async () => {
    let calls = 0;
    const mockFetch = (async () => {
      calls++;
      if (calls === 1) return new Response("err", { status: 502 });
      return Response.json({ Status: 0, Answer: [{ type: 1, data: "203.0.113.5", TTL: 60 }] });
    }) as unknown as typeof fetch;

    const ip = await resolveHostViaDoh("fallback.example.ts.net", { fetchImpl: mockFetch });
    expect(ip).toBe("203.0.113.5");
    expect(calls).toBe(2);
  });

  test("rejects loopback, invalid IPs, and non-zero DNS statuses", async () => {
    const mockFetch = (async () =>
      Response.json({ Status: 0, Answer: [{ type: 1, data: "127.0.0.1", TTL: 60 }] })
    ) as unknown as typeof fetch;
    expect(await resolveHostViaDoh("bad.example.ts.net", { fetchImpl: mockFetch })).toBeNull();

    const nxFetch = (async () => Response.json({ Status: 3, Answer: [] })) as unknown as typeof fetch;
    expect(await resolveHostViaDoh("nx.example.ts.net", { fetchImpl: nxFetch })).toBeNull();
  });
});
