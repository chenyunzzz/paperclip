import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { execute } from "./execute.js";
import { projectKey } from "./paths.js";

/**
 * Driver-mode integration tests. The FAKE dsh launcher implements the
 * Paperclip driver profile contract:
 *   dsh --profile paperclip --help       → lists --session-id and --jsonl
 *   dsh --profile paperclip --jsonl ...  → prints the NDJSON envelope
 * All behaviors are driven by FAKE_MODE; no real DSH or model is ever used.
 */

const FAKE_DRIVER_SCRIPT = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const mode = process.env.FAKE_DRIVER_MODE ?? "ok";
const has = (name) => args.includes(name);
const profileIndex = args.indexOf("--profile");
const profile = profileIndex >= 0 ? args[profileIndex + 1] : null;

if (args[0] === "--version") {
  process.stdout.write("0.1.1-test\\n");
  process.exit(0);
}

if (profile === "paperclip" && has("--help")) {
  process.stdout.write(
    "Usage: dsh --profile paperclip [options] [task...]\\n" +
    "Options:\\n" +
    "  --session-id <id>  resume the persisted session with this id\\n" +
    "  --model <model>    override the composed default model\\n" +
    "  --mode <plan|default>\\n" +
    "  --jsonl            emit the NDJSON event/result envelope\\n"
  );
  process.exit(0);
}

if (profile === "headless" && has("--help")) {
  process.stdout.write("Usage: dsh --profile headless [options] [task...]\\n");
  process.exit(0);
}

// A legacy unsupported profile: help without --session-id/--jsonl.
if (profile === "plain" && has("--help")) {
  process.stdout.write("Usage: dsh --profile plain [task...]\\n");
  process.exit(0);
}

const task = args[args.length - 1] ?? "";
if (profile !== "paperclip") {
  // Legacy headless fallback: echo the task like the real headless bundle.
  const sessionKey = process.env.FAKE_SESSION_KEY;
  if (sessionKey) {
    fs.mkdirSync(sessionKey, { recursive: true });
    fs.writeFileSync(path.join(sessionKey, "session.jsonl.zstd"), "{}");
  }
  process.stdout.write("OK " + task.length + " chars\\n");
  process.exit(0);
}

const sessionId = has("--session-id") ? args[args.indexOf("--session-id") + 1] : "session-fresh-0001";
const resumed = has("--session-id");
const model = has("--model") ? args[args.indexOf("--model") + 1] : null;
const usesJsonl = has("--jsonl");

if (mode === "fail") {
  process.stdout.write(JSON.stringify({ event: "init", session_id: sessionId, resume: resumed }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "result", session_id: sessionId, status: "failed", response: "", error: { code: "SERVER", message: "provider unavailable" }, usage: null, duration_seconds: 0.1, num_turns: 1, resume: resumed, truncated: false }) + "\\n");
  process.exit(0);
}
if (mode === "exit-nonzero") {
  process.stdout.write(JSON.stringify({ event: "result", session_id: sessionId, status: "completed", response: "ok", error: null, usage: null, truncated: false }) + "\\n");
  process.stderr.write("dsh: something broke\\n");
  process.exit(3);
}
if (mode === "sleep") {
  setTimeout(() => process.exit(0), 90000);
  return;
}
if (mode === "no-usage") {
  process.stdout.write(JSON.stringify({ event: "init", session_id: sessionId, resume: resumed }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "result", session_id: sessionId, status: "completed", response: "no usage", error: null, usage: null, duration_seconds: 0.1, num_turns: 1, resume: resumed, truncated: false }) + "\\n");
  process.exit(0);
}
if (mode === "empty") {
  process.exit(0);
}
if (mode === "probe-check") {
  // Verify the invocation shape.
  process.stdout.write(JSON.stringify({ event: "init", session_id: sessionId, resume: resumed }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "usage", input_tokens: 10, output_tokens: 5, cache_read_tokens: 2, thinking_tokens: 1 }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "result", session_id: sessionId, status: "completed", response: "probe " + JSON.stringify({ usesJsonl, resumed, model, taskLen: task.length }), error: null, usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 2, thinking_tokens: 1 }, duration_seconds: 0.5, num_turns: 1, resume: resumed, truncated: false }) + "\\n");
  process.exit(0);
}
// default ok
process.stdout.write(JSON.stringify({ event: "init", session_id: sessionId, resume: resumed }) + "\\n");
process.stdout.write(JSON.stringify({ event: "usage", input_tokens: 10, output_tokens: 5, cache_read_tokens: 2, thinking_tokens: 1 }) + "\\n");
process.stdout.write(JSON.stringify({ event: "result", session_id: sessionId, status: "completed", response: "driver done", error: null, usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 2, thinking_tokens: 1 }, duration_seconds: 1.0, num_turns: 2, resume: resumed, truncated: false }) + "\\n");
process.exit(0);
`;

function makeContext(opts: {
  config?: Record<string, unknown>;
  runtime?: Record<string, unknown>;
  cwd?: string;
}): { ctx: AdapterExecutionContext } {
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
      paperclipWorkspace: { cwd: opts.cwd ?? "/tmp/dsh-driver-test" },
      taskId: "task-1",
    },
    onLog: async () => {},
    onMeta: async () => {},
    onSpawn: async () => {},
  } as unknown as AdapterExecutionContext;
  return { ctx };
}

let fakeBin: string;
let tmpRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-driver-"));
  fakeBin = path.join(tmpRoot, "fake-dsh");
  fs.writeFileSync(fakeBin, FAKE_DRIVER_SCRIPT, "utf8");
  fs.chmodSync(fakeBin, 0o755);
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("execute — driver mode (auto)", () => {
  it("auto-detects the driver and runs the JSONL contract with usage", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({ config: { command: fakeBin, dshHome: path.join(tmpRoot, "home") }, cwd });
    const result = await execute(ctx);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.errorMessage).toBeNull();
    expect(result.sessionId).toBe("session-fresh-0001");
    expect(result.sessionParams).toEqual({
      sessionId: "session-fresh-0001",
      cwd,
      dshHome: path.join(tmpRoot, "home"),
      driver: "paperclip",
      resumeSupported: true,
    });
    expect(result.summary).toBe("driver done");
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 2 });
    expect(result.usageBasis).toBe("per_run");
    expect(result.resultJson).toMatchObject({
      driver: "paperclip",
      envelopeStatus: "completed",
      eventCount: 3,
      durationSeconds: 1.0,
      numTurns: 2,
    });
  }, 20_000);

  it("resumes an explicitly saved session id via --session-id", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, dshHome: path.join(tmpRoot, "home"), env: { FAKE_DRIVER_MODE: "probe-check" } },
      cwd,
      runtime: { sessionParams: { sessionId: "session-saved-9", cwd, resumeSupported: true } },
    });
    const result = await execute(ctx);
    const response = String(result.resultJson?.stdout ?? "");
    expect(response).toContain('"resume":true');
    expect(response).toContain("model\\\":null");
    const parsed = JSON.parse(response.split("\n").filter(Boolean).pop() ?? "{}");
    expect(parsed).toMatchObject({ status: "completed", resume: true });
    expect(result.sessionId).toBe("session-saved-9");
    expect(result.sessionParams).toMatchObject({ sessionId: "session-saved-9", resumeSupported: true });
  }, 20_000);

  it("does not pass a legacy session id to the driver", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_DRIVER_MODE: "probe-check" } },
      cwd,
      runtime: { sessionParams: { sessionId: "legacy-session", cwd, resumeSupported: false } },
    });
    const result = await execute(ctx);
    expect(String(result.resultJson?.stdout ?? "")).toContain('"resume":false');
    expect(result.sessionParams).toMatchObject({ resumeSupported: true });
  }, 20_000);

  it("passes the model override to --model", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, model: "deepseek-v4-flash", env: { FAKE_DRIVER_MODE: "probe-check" } },
      cwd,
    });
    const result = await execute(ctx);
    expect(String(result.resultJson?.stdout ?? "")).toContain("model\\\":\\\"deepseek-v4-flash");
    expect(result.model).toBe("deepseek-v4-flash");
  }, 20_000);

  it("marks a failed envelope status as a failed run even with exit 0", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_DRIVER_MODE: "fail" } },
      cwd,
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    expect(result.errorMessage).toBe("provider unavailable");
    expect(result.summary).toBeNull();
  }, 20_000);

  it("fails on a non-zero driver exit", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_DRIVER_MODE: "exit-nonzero" } },
      cwd,
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(3);
    expect(result.errorMessage).toBe("dsh exited with code 3");
  }, 20_000);

  it("times out with a clean timedOut result", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_DRIVER_MODE: "sleep" }, timeoutSec: 1, graceSec: 1 },
      cwd,
    });
    const result = await execute(ctx);
    expect(result.timedOut).toBe(true);
    expect(result.errorMessage).toBe("Timed out after 1s");
  }, 20_000);

  it("does not fabricate usage when the envelope reports none", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_DRIVER_MODE: "no-usage" } },
      cwd,
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    expect(result.usage).toBeUndefined();
    expect(result.usageBasis).toBeNull();
  }, 20_000);

  it("fails when the driver exits without a completed result envelope", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_DRIVER_MODE: "empty" } },
      cwd,
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    expect(result.errorMessage).toBe("dsh produced no completed result envelope");
    expect(result.summary).toBeNull();
  }, 20_000);
});

describe("execute — mode selection", () => {
  it("falls back to legacy headless in auto mode when the driver profile is unsupported", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    // Fake headless (no --jsonl driver contract); driver probe sees no paperclip profile.
    // Point config.profile at headless and let auto-mode probe fail → legacy path.
    const { ctx } = makeContext({
      config: {
        command: fakeBin,
        driverProfile: "plain",
        dshHome: path.join(tmpRoot, "home"),
      },
      cwd,
    });
    const result = await execute(ctx);
    expect(result.timedOut).toBe(false);
    expect(result.provider).toBe("deepseek");
    // Legacy path: headless profile echoes the task (exit 0) and captures the
    // session id from the session dir we materialized.
    expect(result.exitCode).toBe(0);
    expect(result.summary).toMatch(/^OK \d+ chars$/);
  }, 20_000);

  it("fails loud when driver mode is required but the driver is unavailable", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, driver: "driver", driverProfile: "plain", dshHome: path.join(tmpRoot, "home") },
      cwd,
    });
    const result = await execute(ctx);
    expect(result.errorCode).toBe("dsh_driver_unavailable");
    expect(result.errorMessage).toContain("does not implement the Paperclip contract");
  }, 20_000);

  it("legacy mode never probes the driver", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const dshHome = path.join(tmpRoot, "home");
    const sessionDir = path.join(dshHome, "sessions", projectKey(cwd), "session-legacy-1");
    const { ctx } = makeContext({
      config: {
        command: fakeBin,
        driver: "legacy",
        profile: "headless",
        dshHome,
        env: { FAKE_SESSION_KEY: sessionDir },
      },
      cwd,
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    expect(result.sessionParams).toMatchObject({
      driver: "legacy-headless",
      resumeSupported: false,
    });
  }, 20_000);
});
