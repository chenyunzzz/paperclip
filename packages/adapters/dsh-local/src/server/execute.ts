import fs from "node:fs/promises";
import path from "node:path";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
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

/**
 * Execute one Paperclip heartbeat through the DSH headless profile.
 *
 * Invocation shape (verified against `dsh` 0.1.1-rc.2):
 *   dsh --profile headless "<task>"
 * The launcher parses only `--profile` (plus `--patch`/config dumps) and hands
 * every remaining argument to the booted profile's app verbatim; the headless
 * app joins the positional task words with spaces, so the task travels as ONE
 * argument. The current DSH headless bundle starts a fresh session every run;
 * the adapter captures the session id DSH persisted for the run's cwd so it
 * can be displayed and (once DSH supports it) resumed later.
 */
export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, authToken } = ctx;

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
  const sessionId = runtimeSessionId || null;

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
    !sessionId && bootstrapPromptTemplate.trim().length > 0
      ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
      : "";
  const wakePrompt = renderPaperclipWakePrompt(context.paperclipWake, { resumedSession: Boolean(sessionId) });
  const shouldUseResumeDeltaPrompt = Boolean(sessionId) && wakePrompt.length > 0;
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
  const commandSpecifier = resolveCommandSpecifier(config, profile);
  const args = [...commandSpecifier, ...extraArgs, prompt];

  const commandNotes = [
    `Prompt is passed to DSH as one argument after ${commandSpecifier.join(" ")}.`,
    `DSH_HOME resolved to ${dshHome}.`,
    sessionId
      ? `Saved session "${sessionId}" is from a previous run; the DSH headless profile starts a fresh session per run.`
      : "No saved session; this run starts fresh.",
  ];

  if (onMeta) {
    await onMeta({
      adapterType: "dsh_local",
      command,
      cwd,
      commandNotes,
      commandArgs: [...commandSpecifier, ...extraArgs, `<prompt ${prompt.length} chars>`],
      env: buildInvocationEnvForLogs(env, {
        runtimeEnv: buildDshRuntimeEnv(env),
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
    env: buildDshRuntimeEnv(env),
    timeoutSec,
    graceSec,
    onLog,
    onSpawn: ctx.onSpawn,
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

/** Merge the run env over the inherited process env with PATH normalization. */
function buildDshRuntimeEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(ensurePathInEnv({ ...process.env, ...env })).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}
