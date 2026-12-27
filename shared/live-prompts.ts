import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import shipped from "./loop-prompts.json" with { type: "json" };

export type PromptSet = Record<string, { base: string; body: string }>;
export const promptRev = (text: string) =>
  createHash("sha256").update(text.replaceAll("\r\n", "\n")).digest("hex").slice(0, 16);

// Source processes re-read atomic replacements. Packaged binaries use only
// the build input, never a JSON file in the user's working directory.
const source =
  import.meta.url.startsWith("file:") && import.meta.url.endsWith("/shared/live-prompts.ts")
    ? fileURLToPath(new URL("./loop-prompts.json", import.meta.url))
    : undefined;
let stamp = "";
let current: PromptSet = shipped;
function read(): PromptSet {
  if (!source) return shipped;
  try {
    const st = statSync(source, { bigint: true });
    const key = [st.ino, st.mtimeNs, st.ctimeNs, st.size].join("/");
    if (key !== stamp) {
      current = JSON.parse(readFileSync(source, "utf8"));
      stamp = key;
    }
    return current;
  } catch {
    return shipped;
  }
}

export function livePrompt(id: string, original: string) {
  const entry = read()?.[id];
  return entry && typeof entry.body === "string" && entry.body.trim() && entry.base === promptRev(original)
    ? entry.body
    : original;
}

// Bind data only after picking the instruction. Never search/replace user text.
export function renderPrompt(id: string, original: string, variables: Record<string, string>) {
  return livePrompt(id, original).replace(/\{\{([^{}]+)\}\}/g, (token, key) =>
    Object.hasOwn(variables, key) ? variables[key]! : token,
  );
}
