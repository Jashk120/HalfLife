import { afterEach, describe, expect, it, vi } from "vitest";

import { askJson, extractJson, resolveModel } from "../app/src/lib/llm";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("llm", () => {
  it("strips the provider prefix from the model id", () => {
    expect(resolveModel("opencode-go/deepseek-v4.1-flash")).toEqual({
      providerID: "opencode-go",
      modelID: "deepseek-v4.1-flash",
    });
  });

  it("extracts JSON from a fenced answer", () => {
    expect(extractJson('```json\n{"action":"wait"}\n```')).toEqual({ action: "wait" });
  });

  it("calls opencode-go directly with a session and user agent", async () => {
    vi.stubEnv("OPENCODE_API_KEY", "test-key");
    vi.stubEnv("OPENCODE_MODEL", "opencode-go/deepseek-v4.1-flash");
    vi.stubEnv("OPENCODE_GO_BASE_URL", "https://opencode.ai/inference/go/openai/v1");
    const fetchMock = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify({ choices: [{ message: { content: '{"action":"wait"}' } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await askJson({ system: "system", prompt: "prompt", sessionId: "session-1" });

    expect(result.text).toBe('{"action":"wait"}');
    expect(result.model).toBe("deepseek-v4.1-flash");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://opencode.ai/inference/go/openai/v1/chat/completions");
    const headers = init?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer test-key");
    expect(headers["x-opencode-session"]).toBe("session-1");
    expect(headers["user-agent"]).toBe("halflife-sentinel/1.0");
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe("deepseek-v4.1-flash");
    expect(body.messages[0]).toEqual({ role: "system", content: "system" });
  });

  it("fails clearly without a key", async () => {
    vi.stubEnv("OPENCODE_API_KEY", "");
    await expect(askJson({ prompt: "p" })).rejects.toMatchObject({ status: 503 });
  });
});
