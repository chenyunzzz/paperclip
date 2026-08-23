export const type = "agy_local";
export const label = "Google Antigravity CLI";

export const models = [
  { id: "default", label: "Default model" },
];

export const agentConfigurationDoc = `# agy_local agent configuration

Adapter: agy_local

Use when:
- You want Paperclip to run the Google Antigravity CLI (\`agy\`) locally on the
  host machine as the agent runtime
- You want each Paperclip heartbeat to answer one prompt through
  \`agy --output-format stream-json --print=\"<prompt>\"\`, resuming the persisted
  Antigravity conversation across heartbeats
- You want the Antigravity CLI environment verified before agents run

Don't use when:
- The Antigravity CLI is not installed on the machine that runs Paperclip
- You need interaction with an Antigravity TUI session (this adapter only
  drives non-interactive \`--print\` runs)

Core fields:
- cwd (string, optional): absolute working directory for the agent process
  (created if missing when possible). Defaults to the Paperclip workspace cwd,
  then to the process cwd. The antigravity session is scoped by the project
  the CLI derives from this cwd, so every run must start in this directory.
- command (string, optional): the agy CLI command. Defaults to "agy".
- model (string, optional): --model value passed to agy.
- effort (string, optional): reasoning effort, one of low|medium|high.
- agent (string, optional): --agent value (agent for the current CLI session).
- project (string, optional): --project value (project ID or name). When set,
  a saved session is only resumed when both the workspace cwd AND this project
  match the saved sessionParams.
- jsonSchema (string, optional): --json-schema value (JSON schema string passed
  as a single argument).
- extraArgs (string array, optional): extra CLI arguments appended before the
  --print prompt. config.args is accepted as an alias.
- dangerouslySkipPermissions (boolean, optional): when true (or the
  PAPERCLIP_AGY_DANGEROUS environment variable is "true"), passes
  --dangerously-skip-permissions to auto-approve tool permission requests.
- env (object, optional): KEY=VALUE environment variables for the child
  process.

Operational fields:
- timeoutSec (number, optional): run timeout in seconds. Defaults to 0 = no
  timeout.
- graceSec (number, optional): SIGTERM grace period in seconds. Defaults to 20.
- helpProbeTimeoutSec (number, optional): bounded timeout for the environment
  probe's --help check. Defaults to 60.

Billing fields:
- billingType (string, optional): how Antigravity bills this agent; one of
  api|subscription|metered_api|credits|fixed|unknown. Defaults to "unknown".

Notes:
- Each Paperclip heartbeat spawns ONE \`agy\` process with the prompt attached
  to --print as a single argument (never via --input-format stream-json). The
  process cwd MUST be the Paperclip workspace cwd.
- Sessions resume via \`--conversation <id>\`; there is no persistent daemon.
- Do not send API keys in the task prompt. Provide them through the env map or
  the shell environment that launched Paperclip.
`;

export { createServerAdapter } from "./server/index.js";
