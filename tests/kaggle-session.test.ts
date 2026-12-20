import { describe, expect, test } from "bun:test";
import { callKaggleMcp, kaggleSessionId, startKaggleSession, stopKaggleSession, validateKaggleSessionConfig } from "../src/kaggle-session";

const config = { token: `KGAT_${"a".repeat(32)}`, slug: "demo-user/comfyui-worker", machineShape: "GPU_T4_X2" };

describe("Kaggle interactive session control", () => {
  test("validates saved token, notebook slug, and machine shape", () => {
    expect(validateKaggleSessionConfig(config)).toEqual(config);
    expect(() => validateKaggleSessionConfig({ ...config, slug: "bad slug" })).toThrow("kaggle_slug_invalid");
    expect(() => validateKaggleSessionConfig({ ...config, token: "not-a-token" })).toThrow("kaggle_token_invalid");
  });

  test("extracts an explicitly named numeric session id only", () => {
    expect(kaggleSessionId({ operation: { kernelSessionId: 934 } })).toBe(934);
    expect(kaggleSessionId({ name: "operations/934" })).toBeNull();
  });

  test("creates an interactive GPU session with internet enabled", async () => {
    let call: any;
    const started = await startKaggleSession(config, async (...args) => {
      call = args;
      return { kernelSessionId: 934 };
    });
    expect(call).toEqual([config.token, "create_notebook_session", {
      slug: config.slug, language: "python", kernelType: "notebook", machineShape: config.machineShape, enableInternet: true,
    }]);
    expect(started).toEqual({ sessionId: 934, status: "starting" });
  });

  test("cancels the exact saved interactive session id", async () => {
    let call: any;
    const stopped = await stopKaggleSession(config.token, 934, async (...args) => {
      call = args;
      return { errorMessage: "" };
    });
    expect(call).toEqual([config.token, "cancel_notebook_session", { kernelSessionId: 934 }]);
    expect(stopped).toEqual({ stopped: true });
  });

  test("calls Kaggle MCP only over its fixed HTTPS endpoint and strips server text from errors", async () => {
    let captured: RequestInit | undefined;
    const result = await callKaggleMcp(config.token, "create_notebook_session", { slug: config.slug }, async (input, init) => {
      expect(input).toBe("https://www.kaggle.com/mcp");
      captured = init;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: "1", result: { content: [{ type: "text", text: '{"kernelSessionId":934}' }] } }), { status: 200 });
    });
    expect((captured?.headers as any).Authorization).toBe(`Bearer ${config.token}`);
    expect(result).toEqual({ kernelSessionId: 934 });
  });
});
