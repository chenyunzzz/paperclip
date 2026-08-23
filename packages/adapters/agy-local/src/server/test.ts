import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
} from "@paperclipai/adapter-utils";
import {
  asNumber,
  asString,
  ensurePathInEnv,
  parseObject,
} from "@paperclipai/adapter-utils/server-utils";
import { spawn } from "node:child_process";

function summarizeStatus(checks: AdapterEnvironmentCheck[]): AdapterEnvironmentTestResult["status"] {
  if (checks.some((check) => check.level === "error")) return "fail";
  if (checks.some((check) => check.level === "warn")) return "warn";
  return "pass";
}

function firstNonEmptyLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

/** Normalize a ProcessEnv-shaped object to Record<string, string>. */
function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

interface CommandProbe {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Run a fixed-argument probe of the agy CLI with a bounded timeout. No prompt
 * is ever sent to a model; probes only query the CLI binary itself.
 */
function runProbe(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutSec: number,
): Promise<CommandProbe> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: ensurePathInEnv({ ...process.env, ...env }),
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
      resolve({ exitCode: null, stdout, stderr, timedOut: true });
    }, timeoutSec * 1000);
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
      resolve({ exitCode: null, stdout, stderr: `${err.message}\n`, timedOut: false });
    });
    child.on("close", (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr, timedOut: false });
    });
  });
}

/**
 * Environment diagnostics for the agy adapter.
 *
 * Checks (in order):
 * 1. The agy CLI (config.command or "agy") is resolvable and reports a version.
 * 2. `agy --help` prints usage.
 * 3. `agy --print --output-format json --help`... --output-format is probed
 *    via the help text: the flag must appear for stream-json output to work.
 *
 * None of the probes send any prompt to a model and no permission flags are
 * probed — --dangerously-skip-permissions is intentionally never exercised.
 */
export async function testEnvironment(
  ctx: AdapterEnvironmentTestContext,
): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  const config = parseObject(ctx.config);
  const command = asString(config.command, "agy");
  const cwd = asString(config.cwd, "") || process.cwd();
  const envConfig = parseObject(config.env);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(envConfig)) {
    if (typeof value === "string") env[key] = value;
  }
  const runtimeEnv = stringEnv(ensurePathInEnv({ ...process.env, ...env }));

  // Version probe: `agy --version` must resolve and exit 0.
  const versionProbe = await runProbe(command, ["--version"], cwd, runtimeEnv, 15);
  const version = firstNonEmptyLine(versionProbe.stdout) ?? firstNonEmptyLine(versionProbe.stderr);
  if (versionProbe.timedOut) {
    checks.push({
      code: "agy_version_probe_timed_out",
      level: "warn",
      message: `agy version probe timed out (${command} --version)`,
      hint: "The binary may be hanging; verify agy runs manually.",
    });
  } else if ((versionProbe.exitCode ?? 1) !== 0) {
    checks.push({
      code: "agy_command_unresolvable",
      level: "error",
      message: `agy CLI command is not executable: ${command}`,
      detail: (firstNonEmptyLine(versionProbe.stderr) ?? firstNonEmptyLine(versionProbe.stdout)) || undefined,
      hint: "Install the Google Antigravity CLI on PATH, or set config.command to the launcher path.",
    });
  } else {
    checks.push({
      code: "agy_cli_detected",
      level: "info",
      message: `Antigravity CLI detected: ${command}${version ? ` (${version})` : ""}`,
    });
  }

  const probeTimeoutSec = Math.max(1, asNumber(config.helpProbeTimeoutSec, 60));

  // Help probe: `agy --help` must print usage (covers flag discovery).
  const helpProbe = await runProbe(command, ["--help"], cwd, runtimeEnv, probeTimeoutSec);
  if (helpProbe.timedOut) {
    checks.push({
      code: "agy_help_timed_out",
      level: "warn",
      message: `agy help probe timed out (${command} --help)`,
      hint: "The CLI may be slow to boot. Retry, or run the command manually to verify.",
    });
  } else if ((helpProbe.exitCode ?? 1) !== 0) {
    checks.push({
      code: "agy_help_failed",
      level: "error",
      message: `agy --help failed to print usage`,
      detail: (firstNonEmptyLine(helpProbe.stderr) ?? firstNonEmptyLine(helpProbe.stdout)) || undefined,
      hint: "Verify the Antigravity CLI can boot offline.",
    });
  } else {
    const helpText = firstNonEmptyLine(helpProbe.stdout) || firstNonEmptyLine(helpProbe.stderr);
    const hasUsage = /\bUsage\b/i.test(helpText);
    checks.push({
      code: "agy_help_ok",
      level: "info",
      message: `agy prints usage: ${command} --help`,
      ...(hasUsage ? {} : { hint: "The CLI printed no usage line; the run may still work." }),
    });
  }

  // Output-format support: the adapter relies on `--output-format stream-json`
  // for its result envelope; the help text must list the flag.
  if ((helpProbe.exitCode ?? 1) === 0 && !helpProbe.timedOut) {
    const helpText = `${helpProbe.stdout}\n${helpProbe.stderr}`;
    const hasOutputFormat = /\boutput-format\b/i.test(helpText);
    const hasStreamJson = /\bstream-json\b/i.test(helpText);
    if (!hasOutputFormat) {
      checks.push({
        code: "agy_output_format_unsupported",
        level: "warn",
        message: `agy help does not list --output-format; stream-json result parsing may fail`,
        hint: "The adapter needs agy --print --output-format stream-json. Update the CLI or set config.command to a wrapper.",
      });
    } else if (!hasStreamJson) {
      checks.push({
        code: "agy_stream_json_unsupported",
        level: "warn",
        message: `agy --output-format does not list stream-json; the adapter will fall back to plain json parsing`,
        hint: "Fallback JSON parsing is attempted, but stream-json is the verified contract.",
      });
    } else {
      checks.push({
        code: "agy_output_format_ok",
        level: "info",
        message: "agy --output-format stream-json is supported",
      });
    }
  }

  return {
    adapterType: ctx.adapterType,
    status: summarizeStatus(checks),
    checks,
    testedAt: new Date().toISOString(),
  };
}
