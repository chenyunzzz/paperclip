import { describe, expect, it } from "vitest";
import {
  buildDriverArgs,
  parseDriverEnvelope,
  resolveDriverMode,
  resolveDriverProfile,
  LEGACY_RESUME_SUPPORTED,
} from "./driver.js";

describe("resolveDriverMode", () => {
  it("defaults to auto", () => {
    expect(resolveDriverMode({})).toBe("auto");
  });

  it("accepts driver and legacy", () => {
    expect(resolveDriverMode({ driver: "driver" })).toBe("driver");
    expect(resolveDriverMode({ driver: "legacy" })).toBe("legacy");
  });

  it("normalizes case and unknown values to auto", () => {
    expect(resolveDriverMode({ driver: "DRIVER" })).toBe("driver");
    expect(resolveDriverMode({ driver: "bogus" })).toBe("auto");
  });
});

describe("resolveDriverProfile", () => {
  it("defaults to paperclip", () => {
    expect(resolveDriverProfile({})).toBe("paperclip");
  });

  it("honors config.driverProfile", () => {
    expect(resolveDriverProfile({ driverProfile: "custom" })).toBe("custom");
    expect(resolveDriverProfile({ driverProfile: "  " })).toBe("paperclip");
  });
});

describe("LEGACY_RESUME_SUPPORTED", () => {
  it("is false (legacy headless cannot resume)", () => {
    expect(LEGACY_RESUME_SUPPORTED).toBe(false);
  });
});

describe("buildDriverArgs", () => {
  it("builds the base driver invocation", () => {
    const args = buildDriverArgs({ profile: "paperclip", task: "run tests", extraArgs: [] });
    expect(args).toEqual(["--profile", "paperclip", "--jsonl", "run tests"]);
  });

  it("passes --session-id when a session id is saved", () => {
    const args = buildDriverArgs({ profile: "paperclip", task: "continue", sessionId: "session-abc", extraArgs: [] });
    expect(args).toContain("--session-id");
    expect(args).toContain("session-abc");
  });

  it("omits --session-id when empty", () => {
    const args = buildDriverArgs({ profile: "paperclip", task: "x", sessionId: "", extraArgs: [] });
    expect(args).not.toContain("--session-id");
  });

  it("passes --model and --mode plan", () => {
    const args = buildDriverArgs({
      profile: "paperclip",
      task: "x",
      model: "deepseek-v4-flash",
      mode: "plan",
      extraArgs: [],
    });
    expect(args).toEqual([
      "--profile", "paperclip", "--jsonl",
      "--model", "deepseek-v4-flash",
      "--mode", "plan",
      "x",
    ]);
  });

  it("does not pass --mode for default", () => {
    const args = buildDriverArgs({ profile: "paperclip", task: "x", mode: undefined, extraArgs: [] });
    expect(args).not.toContain("--mode");
  });

  it("keeps the task as the single final argument with extraArgs before it", () => {
    const args = buildDriverArgs({ profile: "paperclip", task: "the task", extraArgs: ["--foo"] });
    expect(args[args.length - 1]).toBe("the task");
    expect(args).toContain("--foo");
  });
});

describe("parseDriverEnvelope", () => {
  it("parses init + usage + result", () => {
    const stdout = [
      '{"event":"init","session_id":"session-1","resume":false}',
      '{"event":"usage","input_tokens":10,"output_tokens":5,"cache_read_tokens":2,"thinking_tokens":1}',
      '{"event":"result","session_id":"session-1","status":"completed","response":"done","error":null,"usage":{"input_tokens":10,"output_tokens":5,"cache_read_tokens":2,"thinking_tokens":1},"duration_seconds":1.5,"num_turns":2,"resume":false,"truncated":false}',
    ].join("\n");
    const parsed = parseDriverEnvelope(stdout);
    expect(parsed.sessionId).toBe("session-1");
    expect(parsed.status).toBe("completed");
    expect(parsed.response).toBe("done");
    expect(parsed.error).toBeNull();
    expect(parsed.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 2,
      thinkingTokens: 1,
    });
    expect(parsed.durationSeconds).toBe(1.5);
    expect(parsed.numTurns).toBe(2);
    expect(parsed.resume).toBe(false);
    expect(parsed.truncated).toBe(false);
    expect(parsed.eventCount).toBe(3);
  });

  it("reads failed status and error detail", () => {
    const stdout = [
      '{"event":"init","session_id":"session-f","resume":true}',
      '{"event":"result","session_id":"session-f","status":"failed","response":"","error":{"code":"SERVER","message":"provider unavailable"},"usage":null,"duration_seconds":0.2,"num_turns":1,"resume":true,"truncated":false}',
    ].join("\n");
    const parsed = parseDriverEnvelope(stdout);
    expect(parsed.status).toBe("failed");
    expect(parsed.error).toEqual({ code: "SERVER", message: "provider unavailable" });
    expect(parsed.usage).toBeNull();
    expect(parsed.resume).toBe(true);
  });

  it("tolerates wrapper noise and non-JSON lines", () => {
    const stdout = [
      "[wrapper] booting",
      '{"event":"init","session_id":"s-n"}',
      "noise",
      '{"event":"result","session_id":"s-n","status":"completed","response":"ok","error":null,"usage":null,"resume":false,"truncated":false}',
    ].join("\n");
    const parsed = parseDriverEnvelope(stdout);
    expect(parsed.sessionId).toBe("s-n");
    expect(parsed.response).toBe("ok");
  });

  it("marks truncated on a warn event or result flag", () => {
    const warned = parseDriverEnvelope('{"event":"warn","code":"ENVELOPE_TRUNCATED"}\n{"event":"result","status":"completed","response":"x","error":null,"usage":null,"truncated":true}');
    expect(warned.truncated).toBe(true);
  });

  it("defaults status to unknown and usage null on bare output", () => {
    const parsed = parseDriverEnvelope("");
    expect(parsed.status).toBeNull();
    expect(parsed.usage).toBeNull();
    expect(parsed.sessionId).toBeNull();
  });

  it("uses the last result event", () => {
    const stdout = [
      '{"event":"result","session_id":"s1","status":"completed","response":"first","error":null,"usage":null,"truncated":false}',
      '{"event":"result","session_id":"s2","status":"completed","response":"second","error":null,"usage":null,"truncated":false}',
    ].join("\n");
    const parsed = parseDriverEnvelope(stdout);
    expect(parsed.sessionId).toBe("s2");
    expect(parsed.response).toBe("second");
  });

  it("keeps a null-only usage object when the envelope has no usage event but usage null", () => {
    const stdout = '{"event":"result","session_id":"s","status":"completed","response":"x","error":null,"usage":null,"truncated":false}';
    const parsed = parseDriverEnvelope(stdout);
    expect(parsed.usage).toBeNull();
  });
});