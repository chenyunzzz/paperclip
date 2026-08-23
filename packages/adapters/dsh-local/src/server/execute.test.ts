import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { execute } from "./execute.js";
import { projectKey } from "./paths.js";

/**
 * Integration-style tests that run a FAKE `dsh` launcher (a node script) so
 * the adapter's process construction, env propagation, stdout/stderr capture,
 * timeout enforcement, and session capture are exercised end-to-end without a
 * real DSH install or any provider credentials.
 */

const FAKE_SCRIPT = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE ?? "ok";
if (args[0] === "--version") {
  process.stdout.write("0.1.1-test\\n");
  process.exit(0);
}
if (args.includes("--help")) {
  process.stdout.write("Usage: dsh [options] [command] [args...]\\n");
  process.exit(0);
}
const task = args[args.length - 1] ?? "";
if (mode === "fail") {
  process.stderr.write('dsh: NO_ADAPTER: no adapter registered for provider "fake"\\n');
  process.exit(1);
}
if (mode === "fail-plain") {
  process.stderr.write("something else went wrong\\n");
  process.exit(3);
}
if (mode === "sleep") {
  setTimeout(() => process.exit(0), 90000);
  return;
}
if (mode === "noisy") {
  process.stdout.write("[wrapper] booting\\n\\n");
  process.stdout.write("line one\\nTHE_FINAL_ANSWER\\n");
  process.exit(0);
}
if (mode === "env-check") {
  const keys = ["DSH_HOME", "PAPERCLIP_RUN_ID", "PAPERCLIP_TASK_ID"];
  for (const key of keys) process.stdout.write(key + "=" + (process.env[key] ?? "") + "\\n");
  process.exit(0);
}
// default "ok": echo the task and materialize a session dir like the real
// headless bundle would (newest dir under $DSH_HOME/sessions/<key>/).
const sessionKey = process.env.FAKE_SESSION_KEY;
if (sessionKey) {
  fs.mkdirSync(sessionKey, { recursive: true });
  fs.writeFileSync(path.join(sessionKey, "session.jsonl.zstd"), "{}");
}
process.stdout.write("OK " + task.length + " chars\\n");
process.exit(0);
`;

interface CtxOptions {
  config?: Record<string, unknown>;
  runtime?: Record<string, unknown>;
  cwd?: string;
}

function makeContext(opts: CtxOptions = {}): {
  ctx: AdapterExecutionContext;
  logs: { stream: "stdout" | "stderr"; chunk: string }[];
} {
  const logs: { stream: "stdout" | "stderr"; chunk: string }[] = [];
  const config = opts.config ?? {};
  const ctx = {
    runId: "run-1",
    agent: { id: "agent-1", companyId: "company-1", name: "Agent One", adapterConfig: config },
    runtime: {
      sessionId: null,
      sessionParams: null,
      sessionDisplayId: null,
      taskKey: null,
      ...(opts.runtime ?? {}),
    },
    config,
    context: {
      paperclipWorkspace: { cwd: opts.cwd ?? "/tmp/dsh-test-workspace" },
      taskId: "task-1",
    },
    onLog: async (stream: "stdout" | "stderr", chunk: string) => {
      logs.push({ stream, chunk });
    },
    onMeta: async () => {},
    onSpawn: async () => {},
  } as unknown as AdapterExecutionContext;
  return { ctx, logs };
}

let fakeBin: string;
let tmpHomeRoot: string;
const tmpRoot = os.tmpdir();

async function beforeCase(): Promise<void> {
  tmpHomeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-exec-"));
  fakeBin = path.join(tmpHomeRoot, "fake-dsh");
  fs.writeFileSync(fakeBin, FAKE_SCRIPT, "utf8");
  fs.chmodSync(fakeBin, 0o755);
}

beforeEach(async () => {
  await beforeCase();
});

afterEach(() => {
  fs.rmSync(tmpHomeRoot, { recursive: true, force: true });
});

describe("execute — process construction and environment", () => {
  it("passes PAPERCLIP_RUN_ID/PAPERCLIP_TASK_ID and DSH_HOME to the child", async () => {
    const cwd = path.join(tmpHomeRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, timeoutSec: 30, dshHome: path.join(tmpHomeRoot, "home"), env: { FAKE_MODE: "env-check" } },
      cwd,
    });
    (ctx.context as Record<string, unknown>).paperclipWorkspace = { cwd };
    (ctx.context as Record<string, unknown>).taskId = "task-1";
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    const stdout = String(result.resultJson?.stdout ?? "");
    expect(stdout).toContain("DSH_HOME=");
    expect(stdout).toContain("PAPERCLIP_RUN_ID=run-1");
    expect(stdout).toContain("PAPERCLIP_TASK_ID=task-1");
  }, 20_000);
});

describe("execute — success", () => {
  it("returns the final stdout line as the summary with a captured session id", async () => {
    const cwd = path.join(tmpHomeRoot, "cwd");
    fs.mkdirSync(cwd, { recursive: true });
    const dshHome = path.join(tmpHomeRoot, "home");
    const sessionDir = path.join(dshHome, "sessions", projectKey(cwd), "session-fake-0001");
    const { ctx } = makeContext({
      config: {
        command: fakeBin,
        dshHome,
        env: { FAKE_SESSION_KEY: sessionDir },
      },
      cwd,
    });
    const result = await execute(ctx);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.errorMessage).toBeNull();
    expect(result.summary).toMatch(/^OK \d+ chars$/);
    expect(result.resultJson).toBeTruthy();
    expect(result.resultJson).not.toBeNull();
    expect(result.sessionId).toBe("session-fake-0001");
    expect(result.sessionParams).toEqual({
      sessionId: "session-fake-0001",
      cwd,
      dshHome,
      driver: "legacy-headless",
      resumeSupported: false,
    });
  }, 20_000);
});

describe("execute — non-zero exit codes", () => {
  it("surfaces the dsh fatal line as the error message", async () => {
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_MODE: "fail" } },
      cwd: path.join(tmpHomeRoot, "cwd"),
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(1);
    expect(result.timedOut).toBe(false);
    expect(result.errorMessage).toContain("NO_ADAPTER");
    expect(result.summary).toContain("NO_ADAPTER");
  }, 20_000);

  it("falls back to the first stderr line without a dsh: prefix", async () => {
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_MODE: "fail-plain" } },
      cwd: path.join(tmpHomeRoot, "cwd"),
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(3);
    expect(result.errorMessage).toBe("something else went wrong");
  }, 20_000);
});

describe("execute — timeout", () => {
  it("returns timedOut with the configured timeout message", async () => {
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_MODE: "sleep" }, timeoutSec: 1, graceSec: 1 },
      cwd: path.join(tmpHomeRoot, "cwd"),
    });
    const started = Date.now();
    const result = await execute(ctx);
    const elapsed = Date.now() - started;
    expect(result.timedOut).toBe(true);
    expect(result.errorMessage).toBe("Timed out after 1s");
    expect(elapsed).toBeLessThan(10_000);
  }, 20_000);
});

describe("execute — abnormal output parsing", () => {
  it("takes the last non-empty stdout line as the summary", async () => {
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_MODE: "noisy" } },
      cwd: path.join(tmpHomeRoot, "cwd"),
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("THE_FINAL_ANSWER");
  }, 20_000);
});
