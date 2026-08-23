import { asString } from "@paperclipai/adapter-utils/server-utils";

/** The prefix the DSH headless bundle writes to stderr for fatal run errors. */
const DSH_FATAL_PREFIX = "dsh: ";

/**
 * Extract the final assistant text from the headless bundle's stdout. The
 * runner prints exactly one line: the last non-empty assistant message text,
 * followed by a newline. Empty or whitespace-only stdout yields "".
 */
export function extractFinalAssistantText(stdout: string): string {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length > 0 ? lines[lines.length - 1] : "";
}

/**
 * Extract a `dsh: ...` fatal line from stderr. The headless runner writes
 * `dsh: <code>: <message>` for a terminal `turn/end` error and `dsh: <message>`
 * for direct-driver failures.
 */
export function extractDshFatalError(stderr: string): string | null {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (!line.startsWith(DSH_FATAL_PREFIX)) continue;
    const detail = asString(line.slice(DSH_FATAL_PREFIX.length), "").trim();
    if (detail) return detail;
  }
  return null;
}

function firstNonEmptyLine(text: string): string | null {
  const line = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return line ?? null;
}

/** Result of {@link parseDshOutput}. */
export type DshParsedOutput = {
  exitCode: number | null;
  /** Last non-empty assistant text from stdout. */
  result: string;
  /** The run summary: dsh fatal detail on failure, otherwise the last assistant text. */
  summary: string;
  /** Failure detail, or null when the run ended cleanly. */
  errorMessage: string | null;
};

/**
 * Combine stdout/stderr into the adapter's result message fields.
 *
 * - `result`: last non-empty assistant text from stdout (the headless runner's
 *   one printed line).
 * - `errorMessage`: the extracted `dsh: ...` fatal detail when the run did not
 *   exit 0, falling back to the first non-empty stderr line.
 * - `summary`: error detail on failure (so the run record shows why it failed),
 *   otherwise the last assistant text.
 */
export function parseDshOutput(stdout: string, stderr: string, exitCode: number | null): DshParsedOutput {
  const result = extractFinalAssistantText(stdout);
  const dshError = extractDshFatalError(stderr);
  const failed = (exitCode ?? 0) !== 0;
  const fallbackFailure = failed ? firstNonEmptyLine(stderr) : null;
  return {
    exitCode,
    result,
    summary: failed ? (dshError ?? fallbackFailure ?? result) : result,
    errorMessage: failed ? (dshError ?? fallbackFailure) : null,
  };
}
