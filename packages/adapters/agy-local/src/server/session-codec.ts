import type { AdapterSessionCodec } from "@paperclipai/adapter-utils";

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Session codec for Antigravity runs. The adapter persists the Antigravity
 * conversation id (returned by `agy --print` as conversation_id) so the next
 * heartbeat can resume it with `--conversation <id>`. The cwd and project that
 * produced the conversation ride along; resume is gated on both matching the
 * current run (see canResumeAgySession).
 */
export const sessionCodec: AdapterSessionCodec = {
  deserialize(raw: unknown) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const conversationId =
      readNonEmptyString(record.conversationId) ??
      readNonEmptyString(record.conversation_id) ??
      readNonEmptyString(record.sessionId) ??
      readNonEmptyString(record.session_id);
    if (!conversationId) return null;
    const cwd = readNonEmptyString(record.cwd);
    const project = readNonEmptyString(record.project);
    return {
      conversationId,
      ...(cwd ? { cwd } : {}),
      ...(project ? { project } : {}),
    };
  },
  serialize(params: Record<string, unknown> | null) {
    if (!params) return null;
    const conversationId =
      readNonEmptyString(params.conversationId) ??
      readNonEmptyString(params.conversation_id) ??
      readNonEmptyString(params.sessionId) ??
      readNonEmptyString(params.session_id);
    if (!conversationId) return null;
    const cwd = readNonEmptyString(params.cwd);
    const project = readNonEmptyString(params.project);
    return {
      conversationId,
      ...(cwd ? { cwd } : {}),
      ...(project ? { project } : {}),
    };
  },
  getDisplayId(params: Record<string, unknown> | null) {
    if (!params) return null;
    return (
      readNonEmptyString(params.conversationId) ??
      readNonEmptyString(params.conversation_id) ??
      readNonEmptyString(params.sessionId) ??
      readNonEmptyString(params.session_id)
    );
  },
};
