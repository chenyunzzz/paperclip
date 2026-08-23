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
- You want each Paperclip heartbeat to answer one task through \`dsh --profile headless\`
- You want the DSH CLI environment verified before agents run

Don't use when:
- The DSH CLI is not installed on the machine that runs Paperclip
- You need multi-turn conversation continuity across heartbeats (the current DSH
  headless profile starts a fresh session every run)

Core fields:
- cwd (string, optional): absolute working directory for the agent process (created if missing when possible)
- profile (string, optional): DSH profile to boot. Defaults to "headless".
- command (string, optional): the dsh CLI command. Defaults to "dsh".
- dshHome (string, optional): DSH_HOME override for the child process and the
  session directory discovery root. Defaults to the DSH_HOME environment
  variable, then to ~/.dsh (the CLI's default home).
- commandSpecifier (string, optional): when the launcher is not named \`dsh\`,
  the additional launcher token(s) (e.g. ["--profile","headless"]) used to place
  the task argument after the booted profile. Defaults to ["--profile", profile].

Operational fields:
- promptTemplate (string, optional): run prompt template
- timeoutSec (number, optional): run timeout in seconds
- graceSec (number, optional): SIGTERM grace period in seconds
- env (object, optional): KEY=VALUE environment variables for the child process

Notes:
- The adapter invokes \`dsh --profile <profile> <task>\` and streams stdout/stderr
  into the run log. It parses the final assistant text out of stdout and reports
  it as the result summary; a "dsh: <code>: <message>" stderr line with a
  non-zero exit is surfaced as the error message.
- DSH sessions persist under \$DSH_HOME/sessions/<encoded-cwd>/<encoded-session-id>/;
  the adapter captures the id of the session directory that appears for the run
  and returns it as sessionParams/sessionId so Paperclip can display it. The
  current DSH headless bundle starts a fresh session per run, so resumes are not
  yet possible — the adapter keeps the saved id for display and retries fresh on
  a missing session.
- Do not send API keys in the task prompt. Provide them through the env map or
  the shell environment that launched Paperclip.
`;

export { createServerAdapter } from "./server/index.js";
