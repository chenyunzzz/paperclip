import { asBoolean, asString, asStringArray } from "@paperclipai/adapter-utils/server-utils";

export interface AgyArgsParams {
  /** The prompt to run, passed as a SINGLE final argument. */
  prompt: string;
  /** Resume a previous conversation by id. */
  conversationId?: string | null;
}

/**
 * Build the argv that invokes the Antigravity CLI (`agy`) for one
 * non-interactive run.
 *
 * Verified shape of `agy` 1.1.19:
 *   agy --print --output-format stream-json [--conversation <id>]
 *       [--model <m>] [--effort <e>] [--agent <a>] [--project <p>]
 *       [--json-schema <schema>] [--dangerously-skip-permissions]
 *       [extraArgs...] "<prompt>"
 *
 * The prompt is always the LAST argument — never mid-args. --input-format
 * stream-json / daemon mode are never used: Paperclip's runChildProcess closes
 * stdin, so the prompt must travel as one positional argument.
 */
export function buildAgyArgs(
  config: Record<string, unknown>,
  params: AgyArgsParams,
): string[] {
  const args = ["--print", "--output-format", "stream-json"];

  const conversationId = asString(params.conversationId ?? "", "").trim();
  if (conversationId) {
    args.push("--conversation", conversationId);
  }

  const model = asString(config.model, "").trim();
  if (model) args.push("--model", model);

  const effort = asString(config.effort, "").trim();
  if (effort) args.push("--effort", effort);

  const agent = asString(config.agent, "").trim();
  if (agent) args.push("--agent", agent);

  const project = asString(config.project, "").trim();
  if (project) args.push("--project", project);

  const jsonSchema = asString(config.jsonSchema, "").trim();
  if (jsonSchema) args.push("--json-schema", jsonSchema);

  if (shouldSkipPermissions(config)) {
    args.push("--dangerously-skip-permissions");
  }

  const extraArgs = getExtraArgs(config);
  if (extraArgs.length > 0) args.push(...extraArgs);

  const prompt = asString(params.prompt, "");
  args.push(prompt);

  return args;
}

/**
 * --dangerously-skip-permissions is passed only when the agent config opts in
 * (config.dangerouslySkipPermissions === true) OR the PAPERCLIP_AGY_DANGEROUS
 * environment variable is exactly "true".
 */
export function shouldSkipPermissions(config: Record<string, unknown>): boolean {
  if (asBoolean(config.dangerouslySkipPermissions, false)) return true;
  return process.env.PAPERCLIP_AGY_DANGEROUS === "true";
}

/** config.extraArgs wins over the config.args alias; both are string arrays. */
export function getExtraArgs(config: Record<string, unknown>): string[] {
  const fromExtraArgs = asStringArray(config.extraArgs);
  if (fromExtraArgs.length > 0) return fromExtraArgs;
  return asStringArray(config.args);
}

/**
 * Decide whether a saved Antigravity conversation may be resumed for this run.
 *
 * Resume ONLY when BOTH the saved workspace cwd strictly equals the resolved
 * execution cwd AND (when a project is configured) the saved project equals
 * config.project. The Antigravity session is scoped by the project derived
 * from the cwd, so a mismatched cwd or project must start fresh.
 */
export function canResumeAgySession(input: {
  savedConversationId: string | null;
  savedCwd: string | null;
  savedProject: string | null;
  resolvedCwd: string;
  configProject: string | null;
}): boolean {
  if (!input.savedConversationId) return false;
  if (!input.savedCwd) return false;
  if (input.savedCwd !== input.resolvedCwd) return false;
  const configProject = input.configProject?.trim() || null;
  if (configProject) {
    if (!input.savedProject) return false;
    if (input.savedProject !== configProject) return false;
  }
  return true;
}
