import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { execute, MaxRawEventLines } from "./execute.js";

/**
 * Integration-style tests that run a FAKE `agy` launcher (a node script) so
 * the adapter's process construction, env propagation, stream-json parsing,
 * usage mapping, timeout enforcement, and conversation resume are exercised
 * end-to-end without a real Antigravity install or any provider credentials.
 */

const FAKE_SCRIPT = `#!/usr/bin/env node
const mode = process.env.FAKE_MODE ?? "ok";
const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(name);
if (mode === "version") {
  process.stdout.write("1.1.19\\n");
  process.exit(0);
}
if (mode === "sleep") {
  setTimeout(() => process.exit(0), 90000);
  return;
}
if (mode === "env-check") {
  const keys = ["PAPERCLIP_RUN_ID", "PAPERCLIP_TASK_ID", "PAPERCLIP_API_KEY", "HOME"];
  for (const key of keys) process.stdout.write(key + "=" + (process.env[key] ?? "") + "\\n");
  process.exit(0);
}
if (mode === "no-usage") {
  process.stdout.write(JSON.stringify({ event: "result", result: {
    conversation_id: "conv-nu", status: "SUCCESS", response: "no usage here",
  } }) + "\\n");
  process.exit(0);
}
if (mode === "empty") {
  process.exit(0);
}
if (mode === "status-error") {
  process.stdout.write(JSON.stringify({ event: "result", result: {
    conversation_id: "conv-err", status: "ERROR", response: "",
    error: "model overloaded",
  } }) + "\\n");
  process.exit(0);
}
if (mode === "no-final-newline") {
  process.stdout.write(JSON.stringify({ event: "result", result: {
    conversation_id: "conv-tail", status: "SUCCESS", response: "tail answer",
  } }));
  process.exit(0);
}
if (mode === "fail") {
  process.stderr.write("agy: fatal boom\\n");
  process.exit(3);
}
if (mode === "noisy") {
  process.stdout.write("[wrapper] booting\\n");
  process.stdout.write(JSON.stringify({ event: "init", session_id: "s1" }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "step_update", step: 1, kind: "thinking" }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "result", result: {
    conversation_id: "conv-noise", status: "SUCCESS", response: "noisy answer",
    usage: { input_tokens: 3, output_tokens: 4, cache_read_tokens: 1, thinking_tokens: 2 },
  } }) + "\\n");
  process.exit(0);
}
if (mode === "resume-check") {
  process.stdout.write(JSON.stringify({
    seen_conversation: hasFlag("--conversation"),
    conversation_arg: hasFlag("--conversation") ? argv[argv.indexOf("--conversation") + 1] : null,
    argv_json: JSON.stringify(argv),
  }) + "\\n");
  process.exit(0);
}
if (mode === "raw-flood") {
  const lines = [];
  for (let i = 0; i < 25000; i += 1) lines.push(JSON.stringify({ event: "step_update", step: i }));
  // Drain-aware writes: a naive sync write loop can exit while the stdout
  // pipe still holds buffered bytes, dropping lines in the fake.
  const writeAll = () => new Promise((resolve, reject) => {
    let idx = 0;
    const write = () => {
      let ok = true;
      while (idx < lines.length && ok) {
        ok = process.stdout.write(lines[idx] + "\\n");
        idx += 1;
      }
      if (idx >= lines.length) { process.stdout.write(JSON.stringify({ event: "result", result: {
        conversation_id: "conv-flood", status: "SUCCESS", response: "flood done",
        usage: { input_tokens: 1, output_tokens: 1 },
      } }) + "\\n", resolve); return; }
      process.stdout.once("drain", write);
    };
    write();
  });
  writeAll().then(() => process.exit(0));
  return;
}
// default "ok": stream-json success
process.stdout.write(JSON.stringify({ event: "init", session_id: "s1", resume: false }) + "\\n");
process.stdout.write(JSON.stringify({ event: "result", result: {
  conversation_id: "conv-ok", status: "SUCCESS", response: "done " + argv[argv.length - 1].length + " chars",
  duration_seconds: 1.2, num_turns: 1,
  usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 2, thinking_tokens: 1, total_tokens: 18 },
} }) + "\\n");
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
      paperclipWorkspace: { cwd: opts.cwd ?? "/tmp/agy-test-workspace" },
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
let tmpRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-exec-"));
  fakeBin = path.join(tmpRoot, "fake-agy");
  fs.writeFileSync(fakeBin, FAKE_SCRIPT, "utf8");
  fs.chmodSync(fakeBin, 0o755);
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("execute — success and usage mapping", () => {
  it("returns session id, usage, and summary from the stream-json result", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({ config: { command: fakeBin }, cwd });
    const result = await execute(ctx);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.errorMessage).toBeNull();
    expect(result.sessionId).toBe("conv-ok");
    expect(result.sessionDisplayId).toBe("conv-ok");
    expect(result.sessionParams).toEqual({
      conversationId: "conv-ok",
      cwd,
    });
    expect(result.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cachedInputTokens: 2,
    });
    expect(result.usageBasis).toBe("per_run");
    expect(result.summary).toMatch(/^done \d+ chars$/);
    expect(result.provider).toBe("antigravity");
    expect(result.billingType).toBe("unknown");
    expect(result.resultJson).toMatchObject({
      eventCount: 2,
      durationSeconds: 1.2,
      numTurns: 1,
      response: expect.stringMatching(/^done \d+ chars$/),
      status: "SUCCESS",
      maxRawEventLines: MaxRawEventLines,
      rawEventsTruncated: false,
      usageRaw: {
        input_tokens: 10,
        output_tokens: 5,
        thinking_tokens: 1,
        cache_read_tokens: 2,
        total_tokens: 18,
      },
    });
  }, 20_000);

  it("keeps thinking tokens out of usage but inside resultJson", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({ config: { command: fakeBin }, cwd });
    const result = await execute(ctx);
    expect(result.usage).not.toHaveProperty("thinkingTokens");
    expect(result.resultJson?.usageRaw).toMatchObject({ thinking_tokens: 1 });
  }, 20_000);

  it("does not fabricate usage when the adapter reports none", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_MODE: "no-usage" } },
      cwd,
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    expect(result.usage).toBeUndefined();
    expect(result.usageBasis).toBeNull();
    expect(result.resultJson?.usageRaw).toMatchObject({
      input_tokens: null,
      output_tokens: null,
      thinking_tokens: null,
      cache_read_tokens: null,
      total_tokens: null,
    });
  }, 20_000);

  it("honors the configurable billingType", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({ config: { command: fakeBin, billingType: "subscription" }, cwd });
    const result = await execute(ctx);
    expect(result.billingType).toBe("subscription");
  }, 20_000);
});

describe("execute — status=ERROR with exit code 0", () => {
  it("marks the run failed even though the process exited 0", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_MODE: "status-error" } },
      cwd,
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.errorMessage).toBe("model overloaded");
    expect(result.summary).toBeNull();
  }, 20_000);
});

describe("execute — non-zero exit", () => {
  it("falls back to the last stderr line", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_MODE: "fail" } },
      cwd,
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(3);
    expect(result.errorMessage).toBe("agy: fatal boom");
  }, 20_000);
});

describe("execute — timeout", () => {
  it("returns timedOut when the child hangs", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_MODE: "sleep" }, timeoutSec: 1, graceSec: 1 },
      cwd,
    });
    const started = Date.now();
    const result = await execute(ctx);
    expect(result.timedOut).toBe(true);
    expect(result.errorMessage).toBe("Timed out after 1s");
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);
});

describe("execute — abnormal output parsing", () => {
  it("finds the final result through noisy wrapper output", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_MODE: "noisy" } },
      cwd,
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("noisy answer");
    expect(result.sessionId).toBe("conv-noise");
    expect(result.resultJson?.eventCount).toBe(3);
  }, 20_000);

  it("keeps a final result event when stdout has no trailing newline", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx, logs } = makeContext({
      config: { command: fakeBin, env: { FAKE_MODE: "no-final-newline" } },
      cwd,
    });
    const result = await execute(ctx);
    expect(result.summary).toBe("tail answer");
    expect(result.resultJson?.rawEvents).toEqual([
      expect.stringContaining('"event":"result"'),
    ]);
    expect(logs.some((entry) => entry.stream === "stdout" && entry.chunk.includes("tail answer"))).toBe(true);
  }, 20_000);
});

describe("execute — missing result envelope", () => {
  it("fails when agy exits successfully without a final result", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_MODE: "empty" } },
      cwd,
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    expect(result.errorMessage).toBe("agy produced no final result envelope");
    expect(result.summary).toBeNull();
  }, 20_000);
});

describe("execute — conversation resume", () => {
  it("passes --conversation when the saved cwd matches", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_MODE: "resume-check" } },
      cwd,
      runtime: {
        sessionParams: {
          conversationId: "conv-saved",
          cwd,
        },
      },
    });
    const result = await execute(ctx);
    const stdout = String(result.resultJson?.stdout ?? "");
    const parsed = JSON.parse(stdout);
    expect(parsed.seen_conversation).toBe(true);
    expect(parsed.conversation_arg).toBe("conv-saved");
  }, 20_000);

  it("does NOT pass --conversation when the saved cwd differs", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const other = path.join(tmpRoot, "other");
    fs.mkdirSync(other, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_MODE: "resume-check" } },
      cwd,
      runtime: {
        sessionParams: {
          conversationId: "conv-stale",
          cwd: other,
        },
      },
    });
    const result = await execute(ctx);
    const parsed = JSON.parse(String(result.resultJson?.stdout ?? "{}"));
    expect(parsed.seen_conversation).toBe(false);
  }, 20_000);

  it("resumes when project matches and skips when it does not", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx: matchCtx } = makeContext({
      config: { command: fakeBin, env: { FAKE_MODE: "resume-check" }, project: "proj-1" },
      cwd,
      runtime: { sessionParams: { conversationId: "conv-p", cwd, project: "proj-1" } },
    });
    const matchResult = await execute(matchCtx);
    expect(JSON.parse(String(matchResult.resultJson?.stdout ?? "{}")).seen_conversation).toBe(true);

    const { ctx: mismatchCtx } = makeContext({
      config: { command: fakeBin, env: { FAKE_MODE: "resume-check" }, project: "proj-2" },
      cwd,
      runtime: { sessionParams: { conversationId: "conv-p", cwd, project: "proj-1" } },
    });
    const mismatchResult = await execute(mismatchCtx);
    expect(JSON.parse(String(mismatchResult.resultJson?.stdout ?? "{}")).seen_conversation).toBe(false);
  }, 20_000);

  it("saves sessionParams with conversationId, cwd, project, model, agent", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, model: "mod-m", agent: "ag-a", project: "p-p" },
      cwd,
    });
    const result = await execute(ctx);
    expect(result.sessionParams).toEqual({
      conversationId: "conv-ok",
      cwd,
      project: "p-p",
      model: "mod-m",
      agent: "ag-a",
    });
  }, 20_000);
});

describe("execute — raw event bounding", () => {
  it("caps rawEvents and flags truncation", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_MODE: "raw-flood" } },
      cwd,
    });
    const result = await execute(ctx);
    const rawEvents = (result.resultJson?.rawEvents as string[]) ?? [];
    expect(rawEvents.length).toBeLessThanOrEqual(MaxRawEventLines);
    expect(result.resultJson?.rawEventsTruncated).toBe(true);
    // The enveloped result still parses from the full stdout.
    expect(result.sessionId).toBe("conv-flood");
  }, 30_000);
});

describe("execute — environment", () => {
  it("passes Paperclip env vars and auth token to the child without leaking keys to onMeta", async () => {
    const cwd = path.join(tmpRoot, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const onMetaArgs: unknown[] = [];
    const { ctx } = makeContext({
      config: { command: fakeBin, env: { FAKE_MODE: "env-check" } },
      cwd,
    });
    ctx.onMeta = async (meta) => {
      onMetaArgs.push(meta);
    };
    (ctx as unknown as { authToken?: string }).authToken = "super-secret-api-key";
    const result = await execute(ctx);
    const stdout = String(result.resultJson?.stdout ?? "");
    expect(stdout).toContain("PAPERCLIP_RUN_ID=run-1");
    expect(stdout).toContain("PAPERCLIP_TASK_ID=task-1");
    expect(stdout).toContain("PAPERCLIP_API_KEY=super-secret-api-key");
    const metaText = JSON.stringify(onMetaArgs);
    expect(metaText).not.toContain("super-secret-api-key");
  }, 20_000);
});
