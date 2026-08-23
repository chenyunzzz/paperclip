import type { AdapterSessionCodec, ServerAdapterModule } from "@paperclipai/adapter-utils";
import { type, models, agentConfigurationDoc } from "../index.js";
import { execute } from "./execute.js";
import { testEnvironment } from "./test.js";

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readResumeSupported(value: unknown): boolean | null {
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return null;
}

/**
 * Session codec for DSH runs. In DRIVER mode (the Paperclip driver profile)
 * the persisted session id is genuinely resumed via --session-id, so
 * resumeSupported is true. In LEGACY mode (headless fallback) the captured
 * session id is display-only and resumeSupported is false. The codec preserves
 * the session id, cwd, DSH_HOME, the producing driver, and the resume flag
 * when present; the plain legacy shape ({sessionId,cwd,dshHome}) round-trips
 * unchanged for backward compatibility.
 */
export const sessionCodec: AdapterSessionCodec = {
  deserialize(raw: unknown) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const sessionId =
      readNonEmptyString(record.sessionId) ??
      readNonEmptyString(record.session_id) ??
      readNonEmptyString(record.sessionID);
    if (!sessionId) return null;
    const cwd = readNonEmptyString(record.cwd) ?? readNonEmptyString(record.workdir);
    const dshHome = readNonEmptyString(record.dshHome) ?? readNonEmptyString(record.dsh_home);
    const driver = readNonEmptyString(record.driver);
    const resumeSupported = readResumeSupported(record.resumeSupported);
    return {
      sessionId,
      ...(cwd ? { cwd } : {}),
      ...(dshHome ? { dshHome } : {}),
      ...(driver ? { driver } : {}),
      ...(resumeSupported === null ? {} : { resumeSupported }),
    };
  },
  serialize(params: Record<string, unknown> | null) {
    if (!params) return null;
    const sessionId =
      readNonEmptyString(params.sessionId) ??
      readNonEmptyString(params.session_id) ??
      readNonEmptyString(params.sessionID);
    if (!sessionId) return null;
    const cwd = readNonEmptyString(params.cwd) ?? readNonEmptyString(params.workdir);
    const dshHome = readNonEmptyString(params.dshHome) ?? readNonEmptyString(params.dsh_home);
    const driver = readNonEmptyString(params.driver);
    const resumeSupported = readResumeSupported(params.resumeSupported);
    return {
      sessionId,
      ...(cwd ? { cwd } : {}),
      ...(dshHome ? { dshHome } : {}),
      ...(driver ? { driver } : {}),
      ...(resumeSupported === null ? {} : { resumeSupported }),
    };
  },
  getDisplayId(params: Record<string, unknown> | null) {
    if (!params) return null;
    return (
      readNonEmptyString(params.sessionId) ??
      readNonEmptyString(params.session_id) ??
      readNonEmptyString(params.sessionID)
    );
  },
};

export function createServerAdapter(): ServerAdapterModule {
  return {
    type,
    execute,
    testEnvironment,
    sessionCodec,
    models,
    agentConfigurationDoc,
  };
}
