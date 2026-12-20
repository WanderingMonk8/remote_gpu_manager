import { describe, expect, test } from "bun:test";
import { probeKaggleWorker, validateKaggleWorkerUrl } from "../src/kaggle";

describe("Kaggle smoke-test endpoint", () => {
  test("accepts only an HTTPS Quick Tunnel URL with a path capability", () => {
    const value = "https://sample.trycloudflare.com/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
    expect(validateKaggleWorkerUrl(value)).toBe(value);
  });

  test("rejects non-HTTPS, other hosts, and missing capability paths", () => {
    for (const value of [
      "http://sample.trycloudflare.com/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG",
      "https://example.com/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG",
      "https://sample.trycloudflare.com/",
      "https://user:pass@sample.trycloudflare.com/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG",
      "https://sample.trycloudflare.com/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG?next=1",
    ]) expect(() => validateKaggleWorkerUrl(value)).toThrow("kaggle_url_invalid");
  });

  test("probes only the ComfyUI health route and returns no endpoint details", async () => {
    const urls: string[] = [];
    const result = await probeKaggleWorker(
      "https://sample.trycloudflare.com/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG",
      async url => { urls.push(url); return { status: 200, body: '{"system":{}}' }; },
    );
    expect(urls).toEqual(["https://sample.trycloudflare.com/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG/system_stats"]);
    expect(result).toEqual({ workerHealthy: true, httpStatus: 200 });
  });

  test("maps unreachable and non-ComfyUI responses to safe error codes", async () => {
    const endpoint = "https://sample.trycloudflare.com/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
    await expect(probeKaggleWorker(endpoint, async () => { throw new Error("private network detail"); })).rejects.toThrow("kaggle_worker_unreachable");
    await expect(probeKaggleWorker(endpoint, async () => ({ status: 503, body: "" }))).rejects.toThrow("kaggle_worker_unreachable");
    await expect(probeKaggleWorker(endpoint, async () => ({ status: 200, body: "not-json" }))).rejects.toThrow("kaggle_worker_invalid_response");
  });
});
