import { randomUUID } from "node:crypto";

const DEFAULT_BASE = "https://opencode.ai/inference/go/openai/v1";
const DEFAULT_MODEL = "opencode-go/deepseek-v4.1-flash";
const USER_AGENT = "halflife-sentinel/1.0";

export type ModelRef = { providerID: string; modelID: string };

export type AskJsonOptions = {
  system?: string;
  prompt: string;
  model?: string;
  sessionId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type AskJsonResult = {
  text: string;
  model: string;
  providerID: string;
  usage?: unknown;
};

export class LlmError extends Error {
  readonly status: number;

  constructor(message: string, status = 502) {
    super(message);
    this.name = "LlmError";
    this.status = status;
  }
}

/** `opencode-go/deepseek-v4.1-flash` -> `{ providerID: "opencode-go", modelID: "deepseek-v4.1-flash" }` */
export function resolveModel(raw = process.env.OPENCODE_MODEL ?? DEFAULT_MODEL): ModelRef {
  const [providerID, ...rest] = raw.split("/");
  return { providerID, modelID: rest.join("/") || raw };
}

export function extractJson<T>(text: string): T | null {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fence ? fence[1] : text;
  const startObj = candidate.indexOf("{");
  const startArr = candidate.indexOf("[");
  const from =
    startObj === -1 ? startArr : startArr === -1 ? startObj : Math.min(startObj, startArr);
  if (from === -1) return null;
  const opener = candidate[from];
  const closer = opener === "{" ? "}" : "]";
  const end = candidate.lastIndexOf(closer);
  if (end <= from) return null;
  try {
    return JSON.parse(candidate.slice(from, end + 1)) as T;
  } catch {
    return null;
  }
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && "text" in part) {
        const text = (part as { text?: unknown }).text;
        return typeof text === "string" ? text : "";
      }
      return "";
    })
    .join("");
}

/**
 * Call OpenCode Go's OpenAI-compatible endpoint directly.
 *
 * This is intentionally a plain fetch, not an OpenCode server or CLI, so the
 * Next.js app can run on Vercel with only `OPENCODE_API_KEY` configured.
 */
export async function askJson(options: AskJsonOptions): Promise<AskJsonResult> {
  const key = process.env.OPENCODE_API_KEY?.trim();
  if (!key) {
    throw new LlmError("OPENCODE_API_KEY is not configured", 503);
  }

  const base = (process.env.OPENCODE_GO_BASE_URL ?? DEFAULT_BASE).replace(/\/$/, "");
  const model = resolveModel(options.model);
  const sessionId = options.sessionId?.trim() || randomUUID();
  const messages = [
    ...(options.system ? [{ role: "system" as const, content: options.system }] : []),
    { role: "user" as const, content: options.prompt },
  ];

  let response: Response;
  try {
    response = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
        "x-opencode-session": sessionId,
        "user-agent": USER_AGENT,
      },
      body: JSON.stringify({
        model: model.modelID,
        messages,
        temperature: 0.2,
      }),
      signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 120_000),
    });
  } catch (error) {
    throw new LlmError(error instanceof Error ? `opencode-go request failed: ${error.message}` : "opencode-go request failed");
  }

  const raw = await response.text();
  if (!response.ok) {
    const status = response.status === 401 || response.status === 403 ? 503 : 502;
    throw new LlmError(`opencode-go ${response.status}: ${raw.slice(0, 300)}`, status);
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new LlmError("opencode-go returned a non-JSON response", 502);
  }

  const choices = (body as { choices?: Array<{ message?: { content?: unknown } }> }).choices;
  const text = contentText(choices?.[0]?.message?.content);
  if (!text) {
    throw new LlmError("opencode-go returned no text", 502);
  }

  return {
    text,
    model: model.modelID,
    providerID: model.providerID,
    usage: (body as { usage?: unknown }).usage,
  };
}
