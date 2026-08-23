import { buildSandboxNpmInstallCommand } from "@paperclipai/adapter-utils";

export const type = "dsh_local";
export const label = "DeepSeek Harness (DSH)";

/** Command that installs the DSH CLI inside an npm-based sandbox runtime. */
export const SANDBOX_INSTALL_COMMAND = buildSandboxNpmInstallCommand("dsh");

export const models = [
  { id: "default", label: "Profile default model" },
];

export const agentConfigurationDoc = `# dsh_local agent configuration

Adapter: dsh_local

Use when:
- You want Paperclip to run the DeepSeek Harness CLI locally on the host machine as the agent runtime
- You want each Paperclip heartbeat to answer one task through DSH, resuming the
  persisted session across heartbeats when the Paperclip driver profile is installed
- You want the DSH CLI environment verified before agents run

Don't use when:
- The DSH CLI is not installed on the machine that runs Paperclip
- You need a stable machine-readable driver contract and neither the driver profile
  nor the legacy headless fallback is acceptable

Core fields:
- cwd (string, optional): absolute working directory for the agent process (created if missing when possible)
- profile (string, optional): DSH profile to boot for the LEGACY fallback. Defaults to "headless".
- driver (string, optional): execution mode — "auto" (default), "driver", or "legacy".
  "auto" probes the driver profile and prefers it when available; "driver" requires
  the driver and fails loud when it is missing; "legacy" always uses the one-shot
  headless fallback and never probes.
- driverProfile (string, optional): the profile that hosts the Paperclip driver.
  Defaults to "paperclip" (dsh --profile paperclip --jsonl --session-id ...).
- driverProbeTimeoutSec (number, optional): bounded timeout for the driver
  capability probe (dsh --profile paperclip --help). Defaults to 15.
- command (string, optional): the dsh CLI command. Defaults to "dsh".
- dshHome (string, optional): DSH_HOME override for the child process and the
  session directory discovery root. Defaults to the DSH_HOME environment
  variable, then to ~/.dsh (the CLI's default home).
- commandSpecifier (string, optional): when the launcher is not named \`dsh\`,
  the additional launcher token(s) (e.g. ["--profile","headless"]) used to place
  the task argument after the booted profile in LEGACY mode. Defaults to ["--profile", profile].
- model (string, optional): model override passed to the driver via --model.
- planMode (string, optional): "plan" activates plan mode for the driver run
  (--mode plan); any other value leaves the session mode untouched.

Operational fields:
- promptTemplate (string, optional): run prompt template
- timeoutSec (number, optional): run timeout in seconds
- graceSec (number, optional): SIGTERM grace period in seconds
- env (object, optional): KEY=VALUE environment variables for the child process
- extraArgs (string array, optional): extra CLI arguments appended before the
  task in either mode. config.args is accepted as an alias. For driver mode,
  extraArgs must not collide with the driver's own flags (--session-id/--model/--mode/--jsonl).

Notes:
- DRIVER mode: the installed dsh carries the Paperclip driver profile
  (@deepseek-ai/dsh-paperclip). The adapter invokes
  \`dsh --profile paperclip --jsonl [--session-id <id>]\` and parses the NDJSON
  envelope: final response → summary, status/error → failure, usage
  (input/output/cache/thinking) → Paperclip usage with usageBasis per_run. The
  result envelope's session_id is saved into sessionParams with
  resumeSupported=true and genuinely resumed by the next heartbeat via
  --session-id. No usage is fabricated when the model adapter reports none.
- LEGACY mode (explicit fallback): \`dsh --profile headless <task>\` starts a
  fresh session every run. The adapter captures the persisted session id for
  display, marks sessionParams resumeSupported=false, and retries fresh on a
  missing session. This preserves the historical behavior exactly.
- DSH sessions persist under \$DSH_HOME/sessions/<encoded-cwd>/<encoded-session-id>/.
- Do not send API keys in the task prompt. Provide them through the env map or
  the shell environment that launched Paperclip.
`;

export { createServerAdapter } from "./server/index.js";
