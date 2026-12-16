import { describe, expect, test } from "bun:test";
import { runBootstrap } from "../host-gateway/bootstrap";

const request = {
  runtime: { name: "runtimes/test", connectionInfo: { url: "https://example.invalid", token: "proxy-secret" } },
  credentials: { TS_AUTHKEY: "tailnet-secret", BASIC_AUTH_USER: "user", BASIC_AUTH_PASS: "password-secret" },
  state: { "tailscaled.state": "private-state" },
};

describe("bootstrap worker stdio", () => {
  test("passes credentials privately and returns the worker result", async () => {
    const script = `const req = await Bun.stdin.json();
      if (req.credentials.TS_AUTHKEY !== 'tailnet-secret') process.exit(1);
      console.log(JSON.stringify({ok:true, funnel:'https://worker.example', state:req.state, kernelId:'kernel-1'}));`;
    const result = await runBootstrap([process.execPath, "-e", script], request, 5000);
    expect(result).toEqual({ funnel: "https://worker.example", state: request.state, kernelId: "kernel-1" });
  });

  test("does not expose worker output or secrets in an error", async () => {
    const script = `console.error('password-secret'); console.log('proxy-secret'); process.exit(1)`;
    await expect(runBootstrap([process.execPath, "-e", script], request, 5000)).rejects.toThrow("bootstrap_failed");
  });
  test("passes only an allowlisted bootstrap stage code through worker failures", async () => {
    const script = `console.log(JSON.stringify({ok:false,error:'drive_cache_restore_failed'})); process.exit(1)`;
    await expect(runBootstrap([process.execPath, "-e", script], request, 5000)).rejects.toThrow("drive_cache_restore_failed");
    const driveDenied = `console.log(JSON.stringify({ok:false,error:'drive_cache_download_http_403'})); process.exit(1)`;
    await expect(runBootstrap([process.execPath, "-e", driveDenied], request, 5000)).rejects.toThrow("drive_cache_download_http_403");
    const configuration = `console.log(JSON.stringify({ok:false,error:'drive_cache_configuration_invalid'})); process.exit(1)`;
    await expect(runBootstrap([process.execPath, "-e", configuration], request, 5000)).rejects.toThrow("drive_cache_configuration_invalid");
    const untrusted = `console.log(JSON.stringify({ok:false,error:'untrusted_value'})); process.exit(1)`;
    await expect(runBootstrap([process.execPath, "-e", untrusted], request, 5000)).rejects.toThrow("bootstrap_failed");
    const malformed = `console.log(JSON.stringify({ok:false,error:'drive_cache_download_http_999'})); process.exit(1)`;
    await expect(runBootstrap([process.execPath, "-e", malformed], request, 5000)).rejects.toThrow("bootstrap_failed");
  });
  test("passes the successful LoRA report through the worker bridge", async () => {
    const script = `console.log(JSON.stringify({ok:true, funnel:'https://worker.example', state:{}, kernelId:'kernel-1', loraInstalled:[{url:'https://civitai.red/api/download/models/1',name:'model.safetensors'}]}))`;
    const result = await runBootstrap([process.execPath, "-e", script], request, 5000);
    expect(result.loraInstalled).toEqual([{ url: "https://civitai.red/api/download/models/1", name: "model.safetensors" }]);
  });
  test("passes sanitized download failures through the worker bridge", async () => {
    const script = `console.log(JSON.stringify({ok:true, funnel:'https://worker.example', state:{}, kernelId:'kernel-1', loraFailed:[{index:1,reason:'access_denied'}]}))`;
    const result = await runBootstrap([process.execPath, "-e", script], request, 5000);
    expect(result.loraFailed).toEqual([{ index: 1, reason: "access_denied" }]);
  });
});
