import { envOpt } from "../shared/config.ts";

const API = "https://api.anthropic.com/v1";
const headers = () => ({ "x-api-key": envOpt("ANTHROPIC_API_KEY") ?? "", "anthropic-version": "2023-06-01", "content-type": "application/json" });

export const llmAvailable = (): boolean => Boolean(envOpt("ANTHROPIC_API_KEY"));

let modelIds: Promise<string[]> | undefined;
async function listModels(): Promise<string[]> {
  modelIds ??= fetch(`${API}/models?limit=100`, { headers: headers(), signal: AbortSignal.timeout(20_000) })
    .then(async (r) => (r.ok ? (((await r.json()) as { data?: { id: string }[] }).data ?? []).map((m) => m.id) : []))
    .catch(() => []);
  return modelIds;
}

/** Picks a model: explicit setting first, otherwise the newest listed model of the wanted family. */
export async function pickModel(kind: "answer" | "judge"): Promise<string> {
  const explicit = envOpt(kind === "answer" ? "ANTHROPIC_MODEL" : "ANTHROPIC_JUDGE_MODEL");
  if (explicit) return explicit;
  const ids = await listModels();
  const family = kind === "answer" ? "sonnet" : "haiku";
  return ids.find((id) => id.includes(family)) ?? ids[0] ?? (kind === "answer" ? "claude-sonnet-4-5" : "claude-haiku-4-5");
}

export async function complete(a: { model: string; system: string; user: string; maxTokens?: number }): Promise<string> {
  const res = await fetch(`${API}/messages`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ model: a.model, max_tokens: a.maxTokens ?? 1500, system: a.system, messages: [{ role: "user", content: a.user }] }),
    signal: AbortSignal.timeout(90_000),
  });
  const body = (await res.json().catch(() => ({}))) as { content?: { type: string; text?: string }[]; error?: { message?: string } };
  if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${body.error?.message ?? "request failed"}`);
  return (body.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
}

/**
 * Extracts a JSON object ("{") or array ("[") from model output that may have prose or a code
 * fence around it, or bracketed text such as "[P3]" before it: every opening bracket is tried
 * until one parses.
 */
export function parseJson<T>(text: string, open: "{" | "[" = "{"): T {
  const close = open === "{" ? "}" : "]";
  const end = text.lastIndexOf(close);
  for (let start = text.indexOf(open); start >= 0 && start < end; start = text.indexOf(open, start + 1)) {
    try {
      return JSON.parse(text.slice(start, end + 1)) as T;
    } catch {
      /* not the start of the JSON; try the next bracket */
    }
  }
  throw new Error("model returned no parseable JSON");
}
