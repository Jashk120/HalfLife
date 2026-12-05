import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { LlmConfig } from "./config.ts";

export type LlmAnswer<T> = {
  json: T | null;
  text: string;
  model: string;
  durationMs: number;
};

const ANSI = /\u001b\[[0-9;]*m/g;

export function extractJson<T>(text: string): T | null {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fence ? fence[1] : text;
  const startObj = candidate.indexOf("{");
  const startArr = candidate.indexOf("[");
  const from = startObj === -1 ? startArr : startArr === -1 ? startObj : Math.min(startObj, startArr);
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

function run(command: string, args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`LLM call timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * Ask the locally configured opencode runtime for a JSON answer.
 *
 * The prompt is attached as a file instead of being placed on the command line,
 * so long market contexts do not hit argv limits. No tools are auto-approved:
 * the agent is asked to reason over the attached data and answer with JSON.
 */
export async function askJson<T>(
  cfg: LlmConfig,
  input: { system: string; prompt: string; title?: string; stateDir: string },
): Promise<LlmAnswer<T>> {
  const started = Date.now();
  const dir = join(input.stateDir, "prompts");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `prompt-${Date.now()}-${process.pid}.md`);
  writeFileSync(file, `${input.system}\n\n---\n\n${input.prompt}\n`, "utf8");

  const args = ["run", "--model", cfg.model];
  if (cfg.agent) args.push("--agent", cfg.agent);
  args.push(
    "--archived",
    "--title",
    input.title ?? "halflife-sentinel",
    "--file",
    file,
    "Read the attached task. Respond with ONLY the requested JSON object, no prose and no markdown fences.",
  );

  const result = await run("opencode", args, cfg.timeoutMs);
  const stdout = result.stdout.replace(ANSI, "").trim();
  const stderr = result.stderr.replace(ANSI, "").trim();
  if (result.code !== 0) {
    throw new Error(`opencode run failed (exit ${result.code}): ${(stderr || stdout).slice(0, 500)}`);
  }

  return {
    json: extractJson<T>(stdout),
    text: stdout,
    model: cfg.model,
    durationMs: Date.now() - started,
  };
}
