import { asString, asStringArray } from "@paperclipai/adapter-utils/server-utils";

/**
 * Build the argv that invokes the DSH CLI for one run.
 *
 * Verified shape of the dsh launcher (0.1.1-rc.2): launcher flags come first
 * (`--profile <name>`), then everything after them reaches the booted profile's
 * app verbatim. The headless profile app parses `[task...]` and joins the words
 * with spaces, so the task must be passed as ONE argument.
 *
 * Scanning a user override: config.profile, then config.commandSpecifier; when
 * neither is present the default is `["--profile", "headless"]`.
 */
export function buildDshArgs(
  profile: string,
  task: string,
  extraArgs: string[],
): string[] {
  const spec = defaultCommandSpecifier(profile);
  const args = [...spec];
  if (extraArgs.length > 0) args.push(...extraArgs);
  args.push(task);
  return args;
}

/**
 * The launcher tokens that precede the task argument: `--profile <name>` by
 * default. A user can override the whole specifier when their launcher is not
 * named `dsh` or needs different flags.
 */
export function resolveCommandSpecifier(
  config: Record<string, unknown>,
  profile: string,
): string[] {
  const fromConfig = asStringArray(config.commandSpecifier);
  if (fromConfig.length > 0) return fromConfig;
  return defaultCommandSpecifier(profile);
}

function defaultCommandSpecifier(profile: string): string[] {
  const normalized = asString(profile, "headless").trim();
  return ["--profile", normalized || "headless"];
}
