import fs from "node:fs/promises";
import path from "node:path";
import type { AdapterExecutionContext, AdapterExecutionResult, UsageSummary } from "@paperclipai/adapter-utils";
import {
  asNumber,
  asString,
  asStringArray,
  buildPaperclipEnv,
  buildInvocationEnvForLogs,
  ensureAbsoluteDirectory,
  ensurePathInEnv,
  joinPromptSections,
  parseObject,
  renderTemplate,
  renderPaperclipWakePrompt,
  isPaperclipRecoveryWakePayload,
  stringifyPaperclipWakePayload,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  readPaperclipIssueWorkModeFromContext,
  refreshPaperclipWorkspaceEnvForExecution,
  runChildProcess,
} from "@paperclipai/adapter-utils/server-utils";
import { resolveDshHome } from "./dsh-home.js";
import { resolveCommandSpecifier } from "./args.js";
import { parseDshOutput } from "./parse.js";
import { captureDshSessionId } from "./paths.js";
import {
  buildDriverArgs,
  parseDriverEnvelope,
  probeDriverCapability,
  resolveDriverMode,
  resolveDriverProfile,
  LEGACY_RESUME_SUPPORTED,
} from "./driver.js";

/**
 * Execute one Paperclip heartbeat through DSH.
 *
 * Two modes:
 *
 * 1. DRIVER mode (preferred, auto-detected) — the installed dsh carries the
 *    Paperclip driver profile (`dsh --profile paperclip`), which speaks a
 *    deterministic JSONL contract:
 *
 *      dsh --profile paperclip --jsonl [--session-id <id>] [--model <m>] \
 *          [--mode plan|default] "<task>"
 *
 *    Sessions persist under $DSH_HOME/sessions and RESUME by explicit id, so
 *    sessionParams carries resumeSupported:true and the saved sessionId is
 *    genuinely reused by the next heartbeat. Usage is reported in the
 *    envelope when the model adapter accounted tokens; absent usage is never
 *    fabricated.
 *
 * 2. LEGACY mode (explicit fallback) — the legacy one-shot headless profile
 *    (`dsh --profile headless "<task>"`). It starts a fresh session every run;
 *    the adapter captures the persisted session id for display only and marks
 *    sessionParams resumeSupported:false. This is the historical behavior and
 *    is preserved exactly.
 *
 * Mode selection: config.driver is "auto" (default; probe once, prefer the
 * driver), "driver" (require the driver), or "legacy" (always legacy, never
 * probe). The probe only queries `dsh --profile paperclip --help` — never a
 * model.
 */
export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken } = ctx;

  const promptTemplate = asString(config.promptTemplate, DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE);
  const command = asString(config.command, "dsh");
  const profile = asString(config.profile, "headless");
  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 20);

  const workspaceContext = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const workspaceSource = asString(workspaceContext.source, "");
  const configuredCwd = asString(config.cwd, "");
  const cwd = workspaceCwd || configuredCwd || process.cwd();
  await ensureAbsoluteDirectory(cwd, { createIfMissing: true });

  const envConfig = parseObject(config.env);
  const env: Record<string, string> = { ...buildPaperclipEnv(agent) };
  env.PAPERCLIP_RUN_ID = runId;
  const wakeTaskId =
    (typeof context.taskId === "string" && context.taskId.trim().length > 0 && context.taskId.trim()) ||
    (typeof context.issueId === "string" && context.issueId.trim().length > 0 && context.issueId.trim()) ||
    null;
  const wakeReason =
    typeof context.wakeReason === "string" && context.wakeReason.trim().length > 0
      ? context.wakeReason.trim()
      : null;
  const wakeCommentId =
    (typeof context.wakeCommentId === "string" && context.wakeCommentId.trim().length > 0 && context.wakeCommentId.trim()) ||
    (typeof context.commentId === "string" && context.commentId.trim().length > 0 && context.commentId.trim()) ||
    null;
  const wakePayloadJson = stringifyPaperclipWakePayload(context.paperclipWake);
  const issueWorkMode = readPaperclipIssueWorkModeFromContext(context);
  if (wakeTaskId) env.PAPERCLIP_TASK_ID = wakeTaskId;
  if (issueWorkMode) env.PAPERCLIP_ISSUE_WORK_MODE = issueWorkMode;
  if (wakeReason) env.PAPERCLIP_WAKE_REASON = wakeReason;
  if (wakeCommentId) env.PAPERCLIP_WAKE_COMMENT_ID = wakeCommentId;
  if (wakePayloadJson) env.PAPERCLIP_WAKE_PAYLOAD_JSON = wakePayloadJson;
  refreshPaperclipWorkspaceEnvForExecution({
    env,
    envConfig,
    workspaceCwd,
    workspaceSource,
    workspaceId: asString(workspaceContext.workspaceId, ""),
    workspaceRepoUrl: asString(workspaceContext.repoUrl, ""),
    workspaceRepoRef: asString(workspaceContext.repoRef, ""),
    workspaceHints: Array.isArray(context.paperclipWorkspaces)
      ? context.paperclipWorkspaces.filter(
          (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
        )
      : [],
    agentHome: asString(workspaceContext.agentHome, ""),
    executionTargetIsRemote: false,
    executionCwd: cwd,
  });
  if (authToken) {
    env.PAPERCLIP_API_KEY = authToken;
  }

  // DSH_HOME: explicit config wins, then the inherited env, then ~/.dsh.
  const dshHome = resolveDshHome(asString(config.dshHome, ""), process.env.DSH_HOME);
  env.DSH_HOME = dshHome;

  const runtimeSessionParams = parseObject(runtime.sessionParams);
  const runtimeSessionId = asString(runtimeSessionParams.sessionId, runtime.sessionId ?? "");
  const rawResumeSupported = runtimeSessionParams.resumeSupported;
  const savedResumeSupported =
    typeof rawResumeSupported === "boolean"
      ? rawResumeSupported
      : asString(rawResumeSupported, "").trim().toLowerCase() !== "false";
  const resumableSessionId = savedResumeSupported ? runtimeSessionId : "";

  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  const instructionsDir = instructionsFilePath ? `${path.dirname(instructionsFilePath)}/` : "";
  let instructionsPrefix = "";
  if (instructionsFilePath) {
    try {
      const instructionsContents = await fs.readFile(instructionsFilePath, "utf8");
      instructionsPrefix =
        `${instructionsContents}\n\n` +
        `The above agent instructions were loaded from ${instructionsFilePath}. ` +
        `Resolve any relative file references from ${instructionsDir}.\n\n`;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await onLog(
        "stdout",
        `[paperclip] Warning: could not read agent instructions file "${instructionsFilePath}": ${reason}\n`,
      );
    }
  }

  const templateData = {
    agentId: agent.id,
    companyId: agent.companyId,
    runId,
    company: { id: agent.companyId },
    agent,
    run: { id: runId, source: "on_demand" },
    context,
  };
  const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
  const renderedBootstrapPrompt =
    !resumableSessionId && bootstrapPromptTemplate.trim().length > 0
      ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
      : "";
  const wakePrompt = renderPaperclipWakePrompt(context.paperclipWake, { resumedSession: Boolean(resumableSessionId) });
  const shouldUseResumeDeltaPrompt = Boolean(resumableSessionId) && wakePrompt.length > 0;
  const renderedPrompt =
    shouldUseResumeDeltaPrompt || isPaperclipRecoveryWakePayload(context.paperclipWake)
      ? ""
      : renderTemplate(promptTemplate, templateData);
  const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
  const prompt = joinPromptSections([
    instructionsPrefix,
    renderedBootstrapPrompt,
    wakePrompt,
    sessionHandoffNote,
    renderedPrompt,
  ]);
  const promptMetrics = {
    promptChars: prompt.length,
    instructionsChars: instructionsPrefix.length,
    bootstrapPromptChars: renderedBootstrapPrompt.length,
    wakePromptChars: wakePrompt.length,
    sessionHandoffChars: sessionHandoffNote.length,
    heartbeatPromptChars: renderedPrompt.length,
  };

  const extraArgs = (() => {
    const fromExtraArgs = asStringArray(config.extraArgs);
    if (fromExtraArgs.length > 0) return fromExtraArgs;
    return asStringArray(config.args);
  })();

  // -------------------------------------------------------------------------
  // Driver / legacy mode resolution
  // -------------------------------------------------------------------------
  const driverMode = resolveDriverMode(config);
  const driverProfile = resolveDriverProfile(config);
  const driverProbeTimeoutSec = Math.max(1, asNumber(config.driverProbeTimeoutSec, 15));
  const runtimeEnv = buildDshRuntimeEnv(env);

  let useDriver = false;
  let driverProbeError: string | null = null;
  if (driverMode === "driver") {
    // Required driver: probe to confirm and fail loud on a missing contract.
    const probe = await probeDriverCapability({
      command,
      profile: driverProfile,
      cwd,
      env: runtimeEnv,
      timeoutSec: driverProbeTimeoutSec,
    });
    useDriver = probe.supported;
    if (!useDriver) {
      driverProbeError = probe.timedOut
        ? `DSH driver probe timed out (${command} --profile ${driverProfile} --help)`
        : probe.error
          ? `DSH driver unavailable: ${probe.error}`
          : `DSH driver profile "${driverProfile}" does not implement the Paperclip contract (--session-id / --jsonl missing). Set config.driver to "legacy" to use the headless fallback.`;
    }
  } else if (driverMode === "legacy") {
    useDriver = false;
  } else {
    // auto: prefer the driver when the profile supports it.
    const probe = await probeDriverCapability({
      command,
      profile: driverProfile,
      cwd,
      env: runtimeEnv,
      timeoutSec: driverProbeTimeoutSec,
    });
    useDriver = probe.supported;
    if (!probe.supported) {
      driverProbeError = probe.timedOut ? "driver probe timed out" : probe.error ?? "driver profile unsupported";
    }
  }

  if (driverMode === "driver" && !useDriver) {
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      errorMessage: driverProbeError ?? "DSH driver mode required but unavailable",
      errorCode: "dsh_driver_unavailable",
      provider: "deepseek",
      biller: "deepseek",
      billingType: "unknown",
      costUsd: null,
      clearSession: false,
    };
  }

  if (useDriver) {
    return runDriverHeartbeat({
      runId,
      agent,
      config,
      command,
      driverProfile,
      cwd,
      dshHome,
      env,
      prompt,
      promptMetrics,
      runtimeSessionId: savedResumeSupported ? runtimeSessionId || null : null,
      savedResumeSupported,
      timeoutSec,
      graceSec,
      extraArgs,
      onLog,
      onMeta,
      onSpawn,
      context,
      runtimeEnv,
      driverFallbackError: driverMode === "auto" ? (driverProbeError ?? null) : null,
    });
  }

  return runLegacyHeartbeat({
    runId,
    agent,
    config,
    command,
    profile,
    cwd,
    dshHome,
    env,
    prompt,
    promptMetrics,
    runtimeSessionId: runtimeSessionId || null,
    timeoutSec,
    graceSec,
    extraArgs,
    onLog,
    onMeta,
    onSpawn,
    context,
    runtimeEnv,
    autoDriverUnavailable: driverMode === "auto" ? driverProbeError : null,
  });
}

// ---------------------------------------------------------------------------
// Driver heartbeat
// ---------------------------------------------------------------------------

interface DriverHeartbeatInput {
  runId: string;
  agent: AdapterExecutionContext["agent"];
  config: Record<string, unknown>;
  command: string;
  driverProfile: string;
  cwd: string;
  dshHome: string;
  env: Record<string, string>;
  prompt: string;
  promptMetrics: Record<string, number>;
  runtimeSessionId: string | null;
  savedResumeSupported: boolean;
  timeoutSec: number;
  graceSec: number;
  extraArgs: string[];
  onLog: AdapterExecutionContext["onLog"];
  onMeta: AdapterExecutionContext["onMeta"];
  onSpawn: AdapterExecutionContext["onSpawn"];
  context: AdapterExecutionContext["context"];
  runtimeEnv: Record<string, string>;
  driverFallbackError: string | null;
}

/** Run one heartbeat through the Paperclip driver and map its envelope. */
async function runDriverHeartbeat(input: DriverHeartbeatInput): Promise<AdapterExecutionResult> {
  const {
    runId,
    agent,
    config,
    command,
    driverProfile,
    cwd,
    dshHome,
    env,
    prompt,
    promptMetrics,
    runtimeSessionId,
    timeoutSec,
    graceSec,
    extraArgs,
    onLog,
    onMeta,
    onSpawn,
    context,
    runtimeEnv,
    driverFallbackError,
  } = input;

  const model = asString(config.model, "").trim() || null;
  const planMode = asString(config.planMode, "").trim().toLowerCase();
  const args = buildDriverArgs({
    profile: driverProfile,
    task: prompt,
    sessionId: runtimeSessionId,
    model: model ?? undefined,
    mode: planMode === "plan" ? "plan" : undefined,
    extraArgs,
  });

  const commandNotes = [
    `Driver profile "${driverProfile}" emits a JSONL result envelope; session resume is real when a saved id is passed via --session-id.`,
    `DSH_HOME resolved to ${dshHome}.`,
    runtimeSessionId
      ? `Resuming DSH session "${runtimeSessionId}" via --session-id (saved run marked resumeSupported=${runtimeSessionId ? "true" : "false"}, cwd ${cwd}).`
      : "No saved session; the driver starts a fresh session and reports its id in the result envelope.",
    ...(driverFallbackError ? [`Note: driver was probed but fell back to legacy this run: ${driverFallbackError}`] : []),
  ];

  if (onMeta) {
    await onMeta({
      adapterType: "dsh_local",
      command,
      cwd,
      commandNotes,
      commandArgs: args.map((arg) => (arg === prompt ? `<prompt ${prompt.length} chars>` : arg)),
      env: buildInvocationEnvForLogs(env, {
        runtimeEnv,
        includeRuntimeKeys: ["HOME", "DSH_HOME"],
        resolvedCommand: command,
      }),
      prompt,
      promptMetrics,
      context,
    });
  }

  const proc = await runChildProcess(runId, command, args, {
    cwd,
    env: runtimeEnv,
    timeoutSec,
    graceSec,
    onLog,
    onSpawn,
  });

  const envelope = parseDriverEnvelope(proc.stdout);

  if (proc.timedOut) {
    return {
      exitCode: proc.exitCode,
      signal: proc.signal,
      timedOut: true,
      errorMessage: `Timed out after ${timeoutSec}s`,
      clearSession: false,
    };
  }

  // Failure iff: the driver's own status is not completed, or an error was
  // reported, or the process exited non-zero (a process exit 0 with a failed
  // envelope status must still fail the run).
  const failed =
    envelope.status !== "completed" ||
    envelope.error !== null ||
    (proc.exitCode ?? 0) !== 0;

  const resolvedSessionId = envelope.sessionId ?? runtimeSessionId ?? null;
  const sessionParams = resolvedSessionId
    ? {
        sessionId: resolvedSessionId,
        cwd,
        dshHome,
        driver: driverProfile,
        resumeSupported: true,
      }
    : null;

  const usage = mapDriverUsage(envelope.usage);

  return {
    exitCode: proc.exitCode,
    signal: proc.signal,
    timedOut: false,
    errorMessage: failed
      ? (envelope.error?.message ??
        (envelope.status === null ? "dsh produced no completed result envelope" : `dsh exited with code ${proc.exitCode ?? -1}`))
      : null,
    sessionId: resolvedSessionId,
    sessionParams,
    sessionDisplayId: resolvedSessionId,
    provider: "deepseek",
    biller: "deepseek",
    model,
    billingType: "unknown",
    costUsd: null,
    usage: usage ? { ...usage } : undefined,
    usageBasis: usage ? "per_run" : null,
    resultJson: {
      stdout: proc.stdout,
      stderr: proc.stderr,
      driver: driverProfile,
      envelopeStatus: envelope.status,
      envelopeError: envelope.error,
      envelopeTruncated: envelope.truncated || envelope.truncatedEvents,
      eventCount: envelope.eventCount,
      durationSeconds: envelope.durationSeconds,
      numTurns: envelope.numTurns,
      usageRaw: envelope.usage,
      resume: envelope.resume,
    },
    summary: !failed && envelope.response?.trim() ? envelope.response.trim() : null,
    clearSession: false,
  };
}

/**
 * Map the driver envelope's usage onto Paperclip's UsageSummary. Never
 * fabricates: without positive input/output tokens, usage is null.
 */
function mapDriverUsage(
  usage: { inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; thinkingTokens: number | null } | null,
): UsageSummary | null {
  if (!usage) return null;
  const inputTokens = usage.inputTokens;
  const outputTokens = usage.outputTokens;
  if (
    typeof inputTokens !== "number" ||
    !Number.isFinite(inputTokens) ||
    inputTokens < 0 ||
    typeof outputTokens !== "number" ||
    !Number.isFinite(outputTokens) ||
    outputTokens < 0
  ) {
    return null;
  }
  const summary: UsageSummary = { inputTokens, outputTokens };
  if (typeof usage.cacheReadTokens === "number" && Number.isFinite(usage.cacheReadTokens) && usage.cacheReadTokens > 0) {
    summary.cachedInputTokens = usage.cacheReadTokens;
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Legacy heartbeat (unchanged behavior, resumeSupported:false)
// ---------------------------------------------------------------------------

interface LegacyHeartbeatInput {
  runId: string;
  agent: AdapterExecutionContext["agent"];
  config: Record<string, unknown>;
  command: string;
  profile: string;
  cwd: string;
  dshHome: string;
  env: Record<string, string>;
  prompt: string;
  promptMetrics: Record<string, number>;
  runtimeSessionId: string | null;
  timeoutSec: number;
  graceSec: number;
  extraArgs: string[];
  onLog: AdapterExecutionContext["onLog"];
  onMeta: AdapterExecutionContext["onMeta"];
  onSpawn: AdapterExecutionContext["onSpawn"];
  context: AdapterExecutionContext["context"];
  runtimeEnv: Record<string, string>;
  autoDriverUnavailable: string | null;
}

/** Run one heartbeat through the legacy headless profile (fresh session every run). */
async function runLegacyHeartbeat(input: LegacyHeartbeatInput): Promise<AdapterExecutionResult> {
  const {
    runId,
    agent,
    config,
    command,
    profile,
    cwd,
    dshHome,
    env,
    prompt,
    promptMetrics,
    runtimeSessionId,
    timeoutSec,
    graceSec,
    extraArgs,
    onLog,
    onMeta,
    onSpawn,
    context,
    runtimeEnv,
    autoDriverUnavailable,
  } = input;

  const commandSpecifier = resolveCommandSpecifier(config, profile);
  const args = [...commandSpecifier, ...extraArgs, prompt];

  const commandNotes = [
    `Prompt is passed to DSH as one argument after ${commandSpecifier.join(" ")}.`,
    `DSH_HOME resolved to ${dshHome}.`,
    sessionIdNote(runtimeSessionId),
    ...(autoDriverUnavailable ? [`Note: driver mode unavailable, using legacy headless: ${autoDriverUnavailable}`] : []),
  ];

  if (onMeta) {
    await onMeta({
      adapterType: "dsh_local",
      command,
      cwd,
      commandNotes,
      commandArgs: [...commandSpecifier, ...extraArgs, `<prompt ${prompt.length} chars>`],
      env: buildInvocationEnvForLogs(env, {
        runtimeEnv,
        includeRuntimeKeys: ["HOME", "DSH_HOME"],
        resolvedCommand: command,
      }),
      prompt,
      promptMetrics,
      context,
    });
  }

  const startedAt = new Date().toISOString();
  const proc = await runChildProcess(runId, command, args, {
    cwd,
    env: runtimeEnv,
    timeoutSec,
    graceSec,
    onLog,
    onSpawn,
  });

  const parsedOutput = parseDshOutput(proc.stdout, proc.stderr, proc.exitCode);
  const sessionCapture = await captureDshSessionId(dshHome, cwd, startedAt);

  if (proc.timedOut) {
    return {
      exitCode: proc.exitCode,
      signal: proc.signal,
      timedOut: true,
      errorMessage: `Timed out after ${timeoutSec}s`,
      clearSession: false,
    };
  }

  const failed = (proc.exitCode ?? 0) !== 0;
  const resolvedSessionId = sessionCapture.sessionId ?? runtimeSessionId ?? null;
  const sessionParams = resolvedSessionId
    ? {
        sessionId: resolvedSessionId,
        cwd,
        dshHome,
        driver: "legacy-headless",
        resumeSupported: LEGACY_RESUME_SUPPORTED,
      }
    : null;

  return {
    exitCode: proc.exitCode,
    signal: proc.signal,
    timedOut: false,
    errorMessage: failed ? (parsedOutput.errorMessage ?? `dsh exited with code ${proc.exitCode ?? -1}`) : null,
    sessionId: resolvedSessionId,
    sessionParams,
    sessionDisplayId: resolvedSessionId,
    provider: "deepseek",
    biller: "deepseek",
    model: asString(config.model, "").trim() || null,
    billingType: "unknown",
    costUsd: null,
    resultJson: {
      stdout: proc.stdout,
      stderr: proc.stderr,
    },
    summary: parsedOutput.summary || null,
    clearSession: false,
  };
}

function sessionIdNote(sessionId: string | null): string {
  return sessionId
    ? `Saved session "${sessionId}" is from a previous run; the DSH headless profile starts a fresh session per run (resumeSupported=false).`
    : "No saved session; this run starts fresh.";
}

/** Merge the run env over the inherited process env with PATH normalization. */
function buildDshRuntimeEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(ensurePathInEnv({ ...process.env, ...env })).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}
