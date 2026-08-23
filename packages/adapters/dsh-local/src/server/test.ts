import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
} from "@paperclipai/adapter-utils";
import {
  asNumber,
  asString,
  asStringArray,
  ensurePathInEnv,
  parseObject,
} from "@paperclipai/adapter-utils/server-utils";
import { spawn } from "node:child_process";
import { resolveDshHome } from "./dsh-home.js";
import { resolveCommandSpecifier } from "./args.js";
import { probeDriverCapability, resolveDriverMode, resolveDriverProfile } from "./driver.js";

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
 * Run a fixed-argument probe of the DSH CLI with a bounded timeout. No prompt
 * is ever sent to a model; probes only query the launcher and the profile's
 * own usage text.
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
 * Environment diagnostics for the DSH adapter.
 *
 * Checks (in order):
 * 1. DSH_HOME resolution (config > env > ~/.dsh).
 * 2. The `dsh` CLI is resolvable and reports a version.
 * 3. `dsh --profile <profile> --help` boots the profile and prints its usage.
 * None of the probes send any prompt to a model — they only query the CLI.
 */
export async function testEnvironment(
  ctx: AdapterEnvironmentTestContext,
): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  const config = parseObject(ctx.config);
  const command = asString(config.command, "dsh");
  const profile = asString(config.profile, "headless");
  const cwd = asString(config.cwd, "") || process.cwd();
  const envConfig = parseObject(config.env);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(envConfig)) {
    if (typeof value === "string") env[key] = value;
  }

  const dshHome = resolveDshHome(asString(config.dshHome, ""), process.env.DSH_HOME);
  env.DSH_HOME = dshHome;
  checks.push({
    code: "dsh_home_resolved",
    level: "info",
    message: `DSH_HOME resolves to ${dshHome}`,
  });

  const runtimeEnv = stringEnv(ensurePathInEnv({ ...process.env, ...env }));
  const versionProbe = await runProbe(command, ["--version"], cwd, runtimeEnv, 15);
  const version = firstNonEmptyLine(versionProbe.stdout) ?? firstNonEmptyLine(versionProbe.stderr);
  if (versionProbe.timedOut) {
    checks.push({
      code: "dsh_cli_probe_timed_out",
      level: "warn",
      message: `DSH CLI version probe timed out (${command} --version)`,
      hint: "The launcher may be hanging; verify dsh runs manually.",
    });
  } else if ((versionProbe.exitCode ?? 1) !== 0) {
    checks.push({
      code: "dsh_command_unresolvable",
      level: "error",
      message: `DSH CLI command is not executable: ${command}`,
      detail: (firstNonEmptyLine(versionProbe.stderr) ?? firstNonEmptyLine(versionProbe.stdout)) || undefined,
      hint: "Install the DSH CLI on PATH, or set config.command to the launcher path.",
    });
  } else {
    checks.push({
      code: "dsh_cli_detected",
      level: "info",
      message: `DSH CLI detected: ${command}${version ? ` (${version})` : ""}`,
    });
  }

  const commandSpecifier = resolveCommandSpecifier(config, profile);
  const probeTimeoutSec = Math.max(1, asNumber(config.helpProbeTimeoutSec, 60));

  // The headless profile's help is the app's own: `dsh --profile headless --help`
  // prints the profile usage. Any launcher parse error (unknown profile/flag)
  // surfaces here as a non-zero exit with a commander error on stderr.
  const helpProbe = await runProbe(command, [...commandSpecifier, "--help"], cwd, runtimeEnv, probeTimeoutSec);
  if (helpProbe.timedOut) {
    checks.push({
      code: "dsh_profile_help_timed_out",
      level: "warn",
      message: `DSH profile help probe timed out (${command} ${commandSpecifier.join(" ")} --help)`,
      hint: "The profile may be slow to boot. Retry, or run the command manually to verify.",
    });
  } else if ((helpProbe.exitCode ?? 1) !== 0) {
    checks.push({
      code: "dsh_profile_help_failed",
      level: "error",
      message: `DSH booted no usable profile: ${command} ${commandSpecifier.join(" ")} --help`,
      detail: (firstNonEmptyLine(helpProbe.stderr) ?? firstNonEmptyLine(helpProbe.stdout)) || undefined,
      hint: "Verify the profile exists under $DSH_HOME/profiles and can boot offline.",
    });
  } else {
    const helpText = firstNonEmptyLine(helpProbe.stdout) || firstNonEmptyLine(helpProbe.stderr);
    const hasUsage = /\bUsage\b/i.test(helpText);
    checks.push({
      code: "dsh_profile_help_ok",
      level: "info",
      message: `DSH profile boots and prints usage: ${command} ${commandSpecifier.join(" ")} --help`,
      ...(hasUsage ? {} : { hint: "The profile printed no usage line; the run may still work." }),
    });
  }

  // Driver capability: when driver mode is not explicitly disabled, probe the
  // Paperclip driver profile so the operator sees whether real session resume
  // is available. The probe only queries `dsh --profile <driverProfile> --help`.
  const driverMode = resolveDriverMode(config);
  if (driverMode !== "legacy") {
    const driverProfile = resolveDriverProfile(config);
    const probeTimeoutSec = Math.max(1, asNumber(config.driverProbeTimeoutSec, 15));
    const driverProbe = await probeDriverCapability({
      command,
      profile: driverProfile,
      cwd,
      env: runtimeEnv,
      timeoutSec: probeTimeoutSec,
    });
    if (driverProbe.timedOut) {
      checks.push({
        code: "dsh_driver_probe_timed_out",
        level: "warn",
        message: `DSH driver probe timed out (${command} --profile ${driverProfile} --help)`,
        hint: "The driver profile may be slow to boot. Runs will fall back to the legacy headless profile in auto mode.",
      });
    } else if (!driverProbe.supported) {
      checks.push({
        code: driverMode === "driver" ? "dsh_driver_required_missing" : "dsh_driver_unsupported",
        level: driverMode === "driver" ? "error" : "warn",
        message:
          driverMode === "driver"
            ? `DSH driver profile "${driverProfile}" is required (config.driver="driver") but does not implement the Paperclip contract`
            : `DSH driver profile "${driverProfile}" is not available; runs fall back to the legacy headless profile (no session resume)`,
        detail: driverProbe.error ?? undefined,
        hint: "Install the @deepseek-ai/dsh-paperclip bundle under $DSH_HOME/profiles/paperclip, or set config.driver to \"legacy\" to silence this check.",
      });
    } else {
      checks.push({
        code: "dsh_driver_ok",
        level: "info",
        message: `DSH Paperclip driver detected on profile "${driverProfile}" (session resume + JSONL envelope available)`,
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
