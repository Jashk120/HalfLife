const DEFAULT_BASE = process.env.OPENCODE_SERVER_URL ?? "http://127.0.0.1:4096";

export type OpencodeModel = { providerID: string; modelID: string };

export function defaultModel(): OpencodeModel {
  const raw = process.env.OPENCODE_MODEL ?? "opencode-go/deepseek-v4.1-flash";
  const [providerID, ...rest] = raw.split("/");
  return { providerID, modelID: rest.join("/") };
}

type Session = { id: string };
type Part = { type: string; text?: string };
type MessageResponse = {
  info?: { error?: unknown; agent?: string; cost?: number };
  parts?: Part[];
};

export class OpencodeClient {
  private base: string;
  private sessionId: string | null = null;

  constructor(base = DEFAULT_BASE) {
    this.base = base.replace(/\/$/, "");
  }

  async health(): Promise<boolean> {
    try {
      const response = await fetch(`${this.base}/global/health`, { signal: AbortSignal.timeout(3_000) });
      return response.ok;
    } catch {
      return false;
    }
  }

  async createSession(title = "halflife-dashboard"): Promise<string> {
    const response = await fetch(`${this.base}/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title }),
    });
    if (!response.ok) throw new Error(`opencode session create failed: ${response.status}`);
    return ((await response.json()) as Session).id;
  }

  async ask(
    prompt: string,
    opts: { system?: string; agent?: string; model?: OpencodeModel; sessionId?: string } = {},
  ): Promise<{ text: string; sessionId: string; cost: number | null }> {
    const sessionId = opts.sessionId ?? (await this.createSession());
    const body = {
      parts: [{ type: "text", text: opts.system ? `${opts.system}\n\n---\n\n${prompt}` : prompt }],
      model: opts.model ?? defaultModel(),
      agent: opts.agent ?? process.env.OPENCODE_AGENT ?? "general",
    };
    const response = await fetch(`${this.base}/session/${sessionId}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`opencode message failed: ${response.status} ${detail.slice(0, 300)}`);
    }
    const data = (await response.json()) as MessageResponse;
    const text = (data.parts ?? [])
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text as string)
      .join("");
    return { text, sessionId, cost: data.info?.cost ?? null };
  }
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
