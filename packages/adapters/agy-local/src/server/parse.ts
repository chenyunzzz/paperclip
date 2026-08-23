import { asNumber, asString, parseJson, parseObject } from "@paperclipai/adapter-utils/server-utils";

/** One parsed NDJSON event line emitted by `agy --output-format stream-json`. */
export interface AgyStreamEvent {
  /** Raw event kind: init | step_update | result (unknown kinds are tolerated). */
  event: string;
  /** The parsed JSON object of the whole line. */
  raw: Record<string, unknown>;
}

/** Final result fields shared by `--output-format json` and the stream-json `result` event. */
export interface AgyFinalResult {
  conversationId: string | null;
  status: string | null;
  response: string | null;
  error: string | null;
  durationSeconds: number | null;
  numTurns: number | null;
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
    thinkingTokens: number | null;
    cacheReadTokens: number | null;
    totalTokens: number | null;
  };
}

/** Result of {@link parseAgyStreamJson}. */
export interface AgyParsedStream {
  /** Every parseable event line, in order. */
  events: AgyStreamEvent[];
  /** The last `result` event's parsed envelope, or null. */
  finalResult: AgyFinalResult | null;
}

/** Result of {@link parseAgyStdoutResult}. */
export interface AgyParsedStdout extends AgyParsedStream {
  /** Number of NDJSON event lines detected in the stdout (bounded by the caller's cap, not here). */
  eventCount: number;
}

/**
 * Parse one `agy` NDJSON line. Returns null for empty/whitespace lines and
 * lines that are not valid JSON — malformed lines are skipped, never thrown.
 */
export function parseAgyJsonLine(line: string): AgyStreamEvent | null {
  if (!line || !line.trim()) return null;
  const raw = parseJson(line);
  if (!raw) return null;
  const event = asString(raw.event, "").trim();
  if (!event) return null;
  return { event, raw };
}

/**
 * Parse the full stdout of `agy --print --output-format stream-json`.
 *
 * stream-json emits one NDJSON line per event:
 * - {"event":"init", ...}
 * - {"event":"step_update", ...}
 * - {"event":"result", "result": { response, status, conversation_id, usage, ... }}
 *
 * The final `result` event's `.result` field holds the same envelope as
 * `--output-format json`. Malformed interleaved lines are skipped.
 */
export function parseAgyStreamJson(stdout: string): AgyParsedStream {
  const events: AgyStreamEvent[] = [];
  let finalResult: AgyFinalResult | null = null;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const event = parseAgyJsonLine(rawLine);
    if (!event) continue;
    events.push(event);
    if (event.event !== "result") continue;
    const resultField = parseObject(event.raw.result);
    // Prefer the nested `result` envelope; tolerate a flat result line.
    const envelope = Object.keys(resultField).length > 0 ? resultField : event.raw;
    const parsed = parseAgyResultEnvelope(envelope);
    if (parsed) finalResult = parsed;
  }

  return { events, finalResult };
}

/**
 * Parse a JSON object shaped like the final result envelope, either the
 * top-level `--output-format json` object or the `result` field of the
 * stream-json `result` event:
 *
 *   { conversation_id, status, response, error, duration_seconds,
 *     num_turns, usage: { input_tokens, output_tokens, thinking_tokens,
 *                         cache_read_tokens, total_tokens } }
 *
 * snake_case (the verified agy spelling) wins over camelCase aliases, which
 * tolerate hand-built fixtures. Missing fields become null; unknown fields are
 * ignored.
 */
export function parseAgyResultEnvelope(envelope: Record<string, unknown> | null | undefined): AgyFinalResult | null {
  if (!envelope || typeof envelope !== "object") return null;
  const usage = parseObject(envelope.usage);
  const inputTokens = asNumberOrNull(usage.input_tokens ?? usage.inputTokens);
  const outputTokens = asNumberOrNull(usage.output_tokens ?? usage.outputTokens);
  const thinkingTokens = asNumberOrNull(usage.thinking_tokens ?? usage.thinkingTokens);
  const cacheReadTokens = asNumberOrNull(usage.cache_read_tokens ?? usage.cacheReadTokens);
  const totalTokens = asNumberOrNull(usage.total_tokens ?? usage.totalTokens);
  return {
    conversationId: asString(envelope.conversation_id ?? envelope.conversationId ?? "", "").trim() || null,
    status: asString(envelope.status ?? "", "").trim() || null,
    response: asString(envelope.response ?? "", "").trim() || null,
    error: asString(envelope.error ?? "", "").trim() || null,
    durationSeconds: asNumberOrNull(envelope.duration_seconds ?? envelope.durationSeconds),
    numTurns: asNumberOrNull(envelope.num_turns ?? envelope.numTurns),
    usage: {
      inputTokens,
      outputTokens,
      thinkingTokens,
      cacheReadTokens,
      totalTokens,
    },
  };
}

/**
 * Parse the result out of an agy run's stdout, tolerating both output
 * formats the adapter may see:
 *
 * - stream-json (the format the adapter always requests): NDJSON lines whose
 *   final `result` event carries the envelope in `.result`.
 * - plain json (fallback when a wrapper/older agy ignores --output-format):
 *   the whole stdout is one JSON object shaped like the envelope.
 *
 * Returns the parsed events, the final result envelope (or null), and the
 * number of NDJSON lines recognized so callers can bound their own collection.
 */
export function parseAgyStdoutResult(stdout: string): AgyParsedStdout {
  const stream = parseAgyStreamJson(stdout);
  if (stream.finalResult) {
    return { ...stream, eventCount: stream.events.length };
  }
  const trimmed = stdout.trim();
  if (trimmed) {
    const whole = parseJson(trimmed);
    if (whole) {
      const envelope = parseAgyResultEnvelope(whole);
      if (envelope) {
        return { events: [], finalResult: envelope, eventCount: 0 };
      }
    }
  }
  return { ...stream, eventCount: stream.events.length };
}

function asNumberOrNull(value: unknown): number | null {
  const n = asNumber(value, Number.NaN);
  return Number.isFinite(n) ? n : null;
}
