import os from "node:os";
import path from "node:path";
import { asString } from "@paperclipai/adapter-utils/server-utils";

/**
 * The DSH CLI's default home when DSH_HOME is unset. The CLI resolves its home
 * the same way: `~/.dsh` unless DSH_HOME points elsewhere.
 */
export function defaultDshHome(): string {
  return path.join(os.homedir(), ".dsh");
}

/**
 * Resolve the DSH home directory for a run: explicit config.dshHome wins,
 * then the DSH_HOME environment variable, then the CLI default (~/.dsh).
 */
export function resolveDshHome(
  configDshHome: string | undefined,
  envDshHome: string | undefined,
): string {
  const explicit = asString(configDshHome, "").trim();
  if (explicit) return explicit;
  const inherited = asString(envDshHome, "").trim();
  if (inherited) return inherited;
  return defaultDshHome();
}
