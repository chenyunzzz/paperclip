import { asBoolean, asNumber, asString } from "@paperclipai/adapter-utils/server-utils";
import { spawn } from "node:child_process";

/**
 * DSH driver-mode contract for the Paperclip adapter.
 *
 * The upstream DSH project added a Paperclip-specific headless driver bundle
 * (`@deepseek-ai/dsh-paperclip`) that speaks a deterministic machine contract:
 *
 *   dsh --profile paperclip --jsonl [--session-id <id>] [--model <m>] \
 *       [--mode plan|default] "<task>"
 *
 * stdout (one JSON object per line, `--jsonl`):
 *   {"event":"init","session_id":...,"resume":bool}
 *   ... live session events (assistant/message, tool/call, tool/result, ...)
 *   {"event":"usage","input_tokens":N,"output_tokens":N,"cache_read_tokens":N,"thinking_tokens":N}
 *   {"event":"result","session_id":...,"status":"completed|failed|unknown",
 *    "response":...,"error":{code,message}|null,"usage":{...}|null,
 *    "duration_seconds":N,"num_turns":N,"resume":bool,"truncated":bool}
 *
 * The adapter auto-detects this driver by probing `dsh --profile paperclip
 * --help` for `--session-id` + `--jsonl`. Driver mode is preferred (real
 * session resume + usage); the legacy headless profile remains the explicit
 * fallback, and legacy runs are marked `resumeSupported:false`.
 */

/** Config values accepted for `config.driver`. */
export type DshDriverMode = "auto" | "driver" | "legacy";

/** The default profile that hosts the Paperclip driver bundle. */
export const DEFAULT_DRIVER_PROFILE = "paperclip";

/**
 * Parse the user's `config.driver` selection: "auto" (default, probe and
 * prefer the driver), "driver" (require the driver, error if unavailable),
 * "legacy" (always use the legacy headless fallback, never probe).
 */
export function resolveDriverMode(config: Record<string, unknown>): DshDriverMode {
  const raw = asString(config.driver, "auto").trim().toLowerCase();
  if (raw === "driver" || raw === "legacy") return raw;
  return "auto";
}

/**
 * Resolve the profile that hosts the Paperclip driver. `config.driverProfile`
 * overrides the shipped default ("paperclip").
 */
export function resolveDriverProfile(config: Record<string, unknown>): string {
  return asString(config.driverProfile, DEFAULT_DRIVER_PROFILE).trim() || DEFAULT_DRIVER_PROFILE;
}

/** Whether a legacy run should be marked resume-capable. Always false today. */
export const LEGACY_RESUME_SUPPORTED = false;

/** The launcher tokens that precede the task in driver mode. */
export function buildDriverArgs(input: {
  profile: string;
  task: string;
  sessionId?: string | null;
  model?: string | null;
  mode?: string;
  extraArgs: string[];
}): string[] {
  const args = ["--profile", input.profile, "--jsonl"];
  const sessionId = asString(input.sessionId ?? "", "").trim();
  if (sessionId) {
    args.push("--session-id", sessionId);
  }
  const model = asString(input.model ?? "", "").trim();
  if (model) {
    args.push("--model", model);
  }
  const mode = asString(input.mode ?? "", "").trim();
  if (mode === "plan") {
    args.push("--mode", "plan");
  }
  if (input.extraArgs.length > 0) args.push(...input.extraArgs);
  args.push(input.task);
  return args;
}

/** The parsed NDJSON envelope the driver emits. */
export interface DshDriverResult {
  sessionId: string | null;
  status: string | null;
  response: string | null;
  error: { code: string | null; message: string | null } | null;
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    thinkingTokens: number | null;
  } | null;
  durationSeconds: number | null;
  numTurns: number | null;
  resume: boolean;
  truncated: boolean;
  eventCount: number;
  truncatedEvents: boolean;
}

/**
 * Parse the driver's stdout into the adapter-facing result. Non-NDJSON
 * wrapper noise is tolerated; the LAST `result` event wins.
 */
export function parseDriverEnvelope(stdout: string): DshDriverResult {
  let sessionId: string | null = null;
  let resume = false;
  let truncated = false;
  let status: string | null = null;
  let response: string | null = null;
  let error: { code: string | null; message: string | null } | null = null;
  let usage: DshDriverResult["usage"] = null;
  let durationSeconds: number | null = null;
  let numTurns: number | null = null;
  let eventCount = 0;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
    const record = parsed as Record<string, unknown>;
    const event = asString(record.event, "");
    if (event === "init") {
      sessionId = asString(record.session_id, "") || null;
      resume = asBoolean(record.resume, false);
      eventCount += 1;
      continue;
    }
    if (event === "warn") {
      truncated = true;
      eventCount += 1;
      continue;
    }
    if (event === "usage") {
      usage = {
        inputTokens: asOptionalNumber(record.input_tokens),
        outputTokens: asOptionalNumber(record.output_tokens),
        cacheReadTokens: asOptionalNumber(record.cache_read_tokens),
        thinkingTokens: asOptionalNumber(record.thinking_tokens),
      };
      eventCount += 1;
      continue;
    }
    if (event === "result") {
      sessionId = asString(record.session_id, "") || sessionId;
      status = asString(record.status, "") || "unknown";
      response = asString(record.response, "") || null;
      const errorField = record.error;
      const errorRecord =
        typeof errorField === "object" && errorField !== null && !Array.isArray(errorField)
          ? (errorField as Record<string, unknown>)
          : null;
      const errorCode = errorRecord ? asString(errorRecord.code, "") : "";
      const errorMessage = errorRecord ? asString(errorRecord.message, "") : "";
      error = errorCode || errorMessage ? { code: errorCode || null, message: errorMessage || null } : null;
      const usageField = record.usage;
      if (typeof usageField === "object" && usageField !== null && !Array.isArray(usageField)) {
        const u = usageField as Record<string, unknown>;
        usage = {
          inputTokens: asOptionalNumber(u.input_tokens),
          outputTokens: asOptionalNumber(u.output_tokens),
          cacheReadTokens: asOptionalNumber(u.cache_read_tokens),
          thinkingTokens: asOptionalNumber(u.thinking_tokens),
        };
      }
      durationSeconds = asOptionalNumber(record.duration_seconds);
      numTurns = asOptionalNumber(record.num_turns);
      resume = asBoolean(record.resume, resume);
      truncated = truncated || asBoolean(record.truncated, false);
      eventCount += 1;
      continue;
    }
    // step/tool/todo events count toward the envelope volume.
    eventCount += 1;
  }

  return {
    sessionId,
    status,
    response,
    error,
    usage,
    durationSeconds,
    numTurns,
    resume,
    truncated,
    eventCount,
    truncatedEvents: eventCount >= MAX_DRIVER_ENVELOPE_LINES,
  };
}

/** Envelope line volume above which a driver run is treated as truncated. */
export const MAX_DRIVER_ENVELOPE_LINES = 20_000;

function asOptionalNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value;
}

/** One bounded probe of the driver profile's usage text. */
export interface DriverProbe {
  supported: boolean;
  helpText: string;
  error: string | null;
  timedOut: boolean;
}

/**
 * Probe whether the installed DSH launcher carries the Paperclip driver
 * profile. Runs `dsh --profile <driverProfile> --help` with a bounded timeout;
 * the driver is supported iff the usage text lists `--session-id` AND `--jsonl`
 * (the markers the driver contract is built on). Never sends a prompt.
 */
export async function probeDriverCapability(input: {
  command: string;
  profile: string;
  cwd: string;
  env: Record<string, string>;
  timeoutSec: number;
}): Promise<DriverProbe> {
  return new Promise((resolve) => {
    const child = spawn(input.command, ["--profile", input.profile, "--help"], {
      cwd: input.cwd,
      env: input.env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve({ supported: false, helpText: `${stdout}\n${stderr}`, error: null, timedOut: true });
    }, Math.max(1, input.timeoutSec) * 1000);
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ supported: false, helpText: "", error: err.message, timedOut: false });
    });
    child.on("close", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const helpText = `${stdout}\n${stderr}`;
      const ok = (code ?? 1) === 0;
      resolve({
        supported: ok && /\-\-session\-id/.test(helpText) && /\-\-jsonl/.test(helpText),
        helpText,
        error: ok ? null : stderr.trim() || null,
        timedOut: false,
      });
    });
  });
}