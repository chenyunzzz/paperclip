import type { TranscriptEntry } from "@paperclipai/adapter-utils";

/**
 * Browser-side transcript parser for agy_local runs.
 *
 * agy stream-json emits one NDJSON event per line (init / step_update /
 * result). The UI displays structured entries when a line parses as JSON with
 * an event field, and falls back to faithful plain-text rendering otherwise.
 * It is dependency-free and side-effect-free on purpose (the plugin loader
 * evals it in the browser).
 */
export function parseAgyStdoutLine(line: string, ts: string): TranscriptEntry[] {
  const trimmed = line.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("[paperclip]")) {
    return [{ kind: "system", ts, text: trimmed }];
  }

  const parsed = tryParseJson(trimmed);
  if (parsed && typeof parsed === "object" && parsed !== null) {
    const record = parsed as Record<string, unknown>;
    const event = record.event;
    if (typeof event === "string") {
      const kind = event.toLowerCase();
      if (kind === "result") {
        const resultField = record.result;
        const envelope =
          resultField && typeof resultField === "object"
            ? (resultField as Record<string, unknown>)
            : record;
        const text = String(envelope.response ?? envelope.error ?? "");
        const isError = !isSuccessStatus(String(envelope.status ?? ""));
        return [
          {
            kind: "result",
            ts,
            text: text || (isError ? `agy run ${isSuccessStatus(String(envelope.status ?? "")) ? "" : "failed"}` : ""),
            inputTokens: Number(envelope.input_tokens ?? envelope.inputTokens ?? 0),
            outputTokens: Number(envelope.output_tokens ?? envelope.outputTokens ?? 0),
            cachedTokens: Number(envelope.cache_read_tokens ?? envelope.cacheReadTokens ?? 0),
            costUsd: Number(envelope.cost_usd ?? envelope.costUsd ?? 0),
            subtype: "agy",
            isError,
            errors: isError ? [String(envelope.error ?? envelope.status ?? "")] : [],
          },
        ];
      }
        const responseText = parsedResponseText(record);
        const text = typeof responseText === "string" ? responseText : trimmed;
        return [{ kind: "stdout", ts, text: text || trimmed }];
    }
  }

  return [{ kind: "assistant", ts, text: trimmed }];
}

function parsedResponseText(parsed: Record<string, unknown>): unknown {
  if (typeof parsed.response === "string" && parsed.response.trim()) return parsed.response;
  if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message;
  return null;
}

function isSuccessStatus(status: string): boolean {
  const normalized = status.trim().toUpperCase();
  return normalized === "SUCCESS" || normalized === "SUCCEEDED" || normalized === "OK";
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
