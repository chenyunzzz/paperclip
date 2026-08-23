import fs from "node:fs/promises";
import path from "node:path";
import type { AdapterBillingType, AdapterExecutionContext, AdapterExecutionResult, UsageSummary } from "@paperclipai/adapter-utils";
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
import { buildAgyArgs, canResumeAgySession } from "./args.js";
import { parseAgyJsonLine, parseAgyStdoutResult, type AgyFinalResult } from "./parse.js";

/**
 * Hard cap on the number of raw NDJSON event lines collected into the result
 * envelope. Beyond this the adapter stops retaining new event lines and sets
 * rawEventsTruncated so a flood of `step_update` events can never blow up the
 * persisted run payload.
 */
export const MaxRawEventLines = 20000;

/** How many of the most recent raw event lines to keep when the cap is hit. */
const RawEventTailKeep = 50;

/**
 * Extract the conversation id from saved sessionParams regardless of the key
 * spelling used by older run records (conversationId | conversation_id |
 * sessionId | session_id).
 */
function readConversationId(params: Record<string, unknown> | null): string | null {
  if (!params) return null;
  const raw =
    params.conversationId ??
    params.conversation_id ??
    params.sessionId ??
    params.session_id;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** The status strings that count as a successful Antigravity run (case-insensitive). */
function isSuccessStatus(status: string | null): boolean {
  if (!status) return false;
  const normalized = status.toUpperCase();
  return (
    normalized === "SUCCESS" ||
    normalized === "SUCCEEDED" ||
    normalized === "SUCCESSFUL" ||
    normalized === "OK"
  );
}

/**
 * Map a raw Antigravity usage object onto Paperclip's UsageSummary. Never
 * fabricates numbers: without positive input/output tokens the usage is null.
 * cache_read_tokens counts as cachedInputTokens only when both cachedInput
 * and input tokens are positive numbers.
 */
function mapUsage(usage: AgyFinalResult["usage"]): UsageSummary | null {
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
  const cacheRead = usage.cacheReadTokens;
  if (typeof cacheRead === "number" && Number.isFinite(cacheRead) && cacheRead > 0) {
    summary.cachedInputTokens = cacheRead;
  }
  return summary;
}

/**
 * Execute one Paperclip heartbeat through the Google Antigravity CLI.
 *
 * Invocation shape (verified against `agy` 1.1.19):
 *   agy --print --output-format stream-json [--conversation <id>] \
 *       [--model <m>] [--effort <e>] [--agent <a>] [--project <p>] \
 *       [--json-schema <schema>] [--dangerously-skip-permissions] [extra...] "<prompt>"
 *
 * The prompt is passed as ONE positional argument — --input-format stream-json
 * (daemon mode) is never used because Paperclip's runChildProcess closes stdin.
 * Each heartbeat spawns exactly one agy process in the Paperclip workspace cwd;
 * conversation continuity is achieved by resuming the persisted Antigravity
 * conversation with --conversation <id> when the saved run cwd (and project,
 * when configured) still match.
 */
export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, authToken } = ctx;

  const promptTemplate = asString(config.promptTemplate, DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE);
  const command = asString(config.command, "agy");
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

  // -- Session resume ---------------------------------------------------------
  // A saved Antigravity conversation is only reused when BOTH the previous cwd
  // STRICTLY equals the resolved execution cwd AND (when a project is
  // configured) the saved project equals config.project. Antigravity scopes
  // sessions by the project derived from the cwd, so any mismatch starts fresh.
  const runtimeSessionParams = parseObject(runtime.sessionParams);
  const savedConversationId = readConversationId(runtimeSessionParams);
  const savedCwd =
    typeof runtimeSessionParams.cwd === "string" && runtimeSessionParams.cwd.trim().length > 0
      ? runtimeSessionParams.cwd.trim()
      : null;
  const savedProject =
    typeof runtimeSessionParams.project === "string" && runtimeSessionParams.project.trim().length > 0
      ? runtimeSessionParams.project.trim()
      : null;
  const configProject = asString(config.project, "").trim() || null;
  const canResume = canResumeAgySession({
    savedConversationId,
    savedCwd,
    savedProject,
    resolvedCwd: cwd,
    configProject,
  });
  const conversationId = canResume ? savedConversationId : null;
  if (savedConversationId && !conversationId) {
    await onLog(
      "stdout",
      `[paperclip] Antigravity conversation "${savedConversationId}" (saved for cwd "${
        savedCwd ?? "(unknown)"
      }", project "${savedProject ?? "(none)"}") does not match the current run and will not be resumed in "${cwd}". Starting a fresh conversation.\n`,
    );
  }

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
    !conversationId && bootstrapPromptTemplate.trim().length > 0
      ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
      : "";
  const wakePrompt = renderPaperclipWakePrompt(context.paperclipWake, { resumedSession: Boolean(conversationId) });
  const shouldUseResumeDeltaPrompt = Boolean(conversationId) && wakePrompt.length > 0;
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

  const args = buildAgyArgs(config, { prompt, conversationId });

  const commandNotes = [
    "Prompt is passed to agy as ONE positional argument after the option flags.",
    conversationId
      ? `Resuming Antigravity conversation "${conversationId}" via --conversation.`
      : "No resumable conversation; this run starts a fresh Antigravity conversation.",
  ];

  if (onMeta) {
    await onMeta({
      adapterType: "agy_local",
      command,
      cwd,
      commandNotes,
      commandArgs: args.map((arg) => (arg === prompt ? `<prompt ${prompt.length} chars>` : arg)),
      env: buildInvocationEnvForLogs(env, {
        runtimeEnv: buildAgyRuntimeEnv(env),
        includeRuntimeKeys: ["HOME"],
        resolvedCommand: command,
      }),
      prompt,
      promptMetrics,
      context,
    });
  }

  // -- Streaming NDJSON collection -----------------------------------------
  // While the child runs we forward each complete stdout line to the run log
  // (so `step_update` events show up live) and collect the raw event lines
  // into a bounded array for the result envelope. Partial lines are buffered
  // until a newline arrives. Non-parseable lines are still forwarded verbatim
  // so no output is lost from the run log.
  const rawEventHead: string[] = [];
  const rawEventTail: string[] = [];
  let rawEventsTruncated = false;
  let pendingStdout = "";

  const collectEventLine = (line: string): void => {
    if (rawEventsTruncated) {
      if (rawEventTail.length >= RawEventTailKeep) rawEventTail.shift();
      rawEventTail.push(line);
      return;
    }
    if (rawEventHead.length + rawEventTail.length < MaxRawEventLines - RawEventTailKeep) {
      rawEventHead.push(line);
      return;
    }
    rawEventsTruncated = true;
    if (rawEventTail.length >= RawEventTailKeep) rawEventTail.shift();
    rawEventTail.push(line);
  };

  const forwardChunk = async (stream: "stdout" | "stderr", chunk: string): Promise<void> => {
    if (stream === "stderr") {
      await onLog("stderr", chunk);
      return;
    }
    pendingStdout += chunk;
    const lines = pendingStdout.split(/\r?\n/);
    pendingStdout = lines.pop() ?? "";
    for (const line of lines) {
      await onLog("stdout", `${line}\n`);
      if (parseAgyJsonLine(line)) collectEventLine(line);
    }
  };

  const proc = await runChildProcess(runId, command, args, {
    cwd,
    env: buildAgyRuntimeEnv(env),
    timeoutSec,
    graceSec,
    onLog: forwardChunk,
    onSpawn: ctx.onSpawn,
  });

  // Flush any partial trailing line produced without a final newline.
  if (pendingStdout.length > 0) {
    const trailingLine = pendingStdout;
    pendingStdout = "";
    await onLog("stdout", trailingLine);
    if (parseAgyJsonLine(trailingLine)) collectEventLine(trailingLine);
  }

  const rawEvents = [...rawEventHead, ...rawEventTail];

  const parsed = parseAgyStdoutResult(proc.stdout);
  const finalResult: AgyFinalResult | null = parsed.finalResult;

  // Failure iff: non-zero exit / timed out / status != SUCCESS (case-insensitive)
  // / an error field. When no result envelope could be parsed at all, fall back
  // to the exit code alone (never fabricate a status).
  const failed =
    !finalResult ||
    (proc.exitCode ?? 0) !== 0 ||
    proc.timedOut ||
    !isSuccessStatus(finalResult.status) ||
    Boolean(finalResult.error);

  const lastStderrLine = lastNonEmptyLine(proc.stderr);
  const errorMessage = finalResult && finalResult.error
    ? finalResult.error
    : failed
      ? lastStderrLine ||
        (finalResult ? `agy exited with code ${proc.exitCode ?? -1}` : "agy produced no final result envelope")
      : null;

  if (proc.timedOut) {
    return {
      exitCode: proc.exitCode,
      signal: proc.signal,
      timedOut: true,
      errorMessage: `Timed out after ${timeoutSec}s`,
      clearSession: false,
    };
  }

  const usageSummary = finalResult ? mapUsage(finalResult.usage) : null;

  const resolvedConversationId = finalResult?.conversationId || conversationId || null;

  const sessionParams = resolvedConversationId
    ? {
        conversationId: resolvedConversationId,
        cwd,
        ...(configProject ? { project: configProject } : {}),
        ...(String(config.model ?? "").trim() ? { model: String(config.model).trim() } : {}),
        ...(String(config.agent ?? "").trim() ? { agent: String(config.agent).trim() } : {}),
      }
    : null;

  return {
    exitCode: proc.exitCode,
    signal: proc.signal,
    timedOut: false,
    errorMessage,
    usage: usageSummary ? { ...usageSummary } : undefined,
    usageBasis: usageSummary ? "per_run" : null,
    sessionId: resolvedConversationId,
    sessionParams,
    sessionDisplayId: resolvedConversationId,
    provider: "antigravity",
    biller: "antigravity",
    model: String(config.model ?? "").trim() || null,
    billingType: (asString(config.billingType, "unknown") || "unknown") as AdapterBillingType,
    costUsd: null,
    resultJson: {
      stdout: proc.stdout,
      stderr: proc.stderr,
      rawEvents,
      rawEventsTruncated,
      maxRawEventLines: MaxRawEventLines,
      eventCount: parsed.eventCount,
      durationSeconds: finalResult?.durationSeconds ?? null,
      numTurns: finalResult?.numTurns ?? null,
      response: finalResult?.response ?? null,
      status: finalResult?.status ?? null,
      usageRaw: finalResult
        ? {
            input_tokens: finalResult.usage.inputTokens,
            output_tokens: finalResult.usage.outputTokens,
            thinking_tokens: finalResult.usage.thinkingTokens,
            cache_read_tokens: finalResult.usage.cacheReadTokens,
            total_tokens: finalResult.usage.totalTokens,
          }
        : null,
      errorField: finalResult?.error ?? null,
    },
    summary:
      finalResult && !failed && finalResult.response?.trim()
        ? finalResult.response.trim()
        : null,
    clearSession: false,
  };
}

function compactString(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? value : "";
}

function lastNonEmptyLine(text: string): string | null {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length > 0 ? (lines[lines.length - 1] ?? null) : null;
}

/** Merge the run env over the inherited process env with PATH normalization. */
function buildAgyRuntimeEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(ensurePathInEnv({ ...process.env, ...env })).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}
