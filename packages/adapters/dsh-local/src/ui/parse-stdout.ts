import type { TranscriptEntry } from "@paperclipai/adapter-utils";

/**
 * Browser-side transcript parser for dsh_local runs.
 *
 * DSH headless stdout is a single final assistant message; DSH itself writes
 * progress to other streams, so nearly every line lands in the run log as raw
 * text. This parser renders each line faithfully: the final assistant answer
 * as an assistant entry, and `[paperclip]` orchestration notes as system
 * entries. It is dependency-free and side-effect-free on purpose (the plugin
 * loader evals it in the browser).
 */
export function parseDshStdoutLine(line: string, ts: string): TranscriptEntry[] {
  const trimmed = line.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[paperclip]")) {
    return [{ kind: "system", ts, text: trimmed }];
  }
  if (trimmed.startsWith("dsh:")) {
    return [{ kind: "system", ts, text: trimmed }];
  }
  return [{ kind: "assistant", ts, text: trimmed }];
}
