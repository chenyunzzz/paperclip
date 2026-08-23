import { describe, expect, it } from "vitest";
import {
  parseAgyJsonLine,
  parseAgyResultEnvelope,
  parseAgyStreamJson,
  parseAgyStdoutResult,
} from "./parse.js";

describe("parseAgyJsonLine", () => {
  it("parses a valid NDJSON line", () => {
    const parsed = parseAgyJsonLine('{"event":"init","session_id":"s1"}');
    expect(parsed).toEqual({ event: "init", raw: { event: "init", session_id: "s1" } });
  });

  it("returns null for empty and whitespace lines", () => {
    expect(parseAgyJsonLine("")).toBeNull();
    expect(parseAgyJsonLine("   ")).toBeNull();
  });

  it("skips malformed JSON without throwing", () => {
    expect(parseAgyJsonLine("{not json")).toBeNull();
    expect(parseAgyJsonLine("plain text")).toBeNull();
  });

  it("returns null for valid JSON without an event field", () => {
    expect(parseAgyJsonLine('{"foo":1}')).toBeNull();
  });
});

describe("parseAgyStreamJson", () => {
  it("parses an init/step_update/result sequence in order", () => {
    const stdout = [
      '{"event":"init","session_id":"s1","resume":false}',
      '{"event":"step_update","step":1}',
      '{"event":"result","result":{"conversation_id":"conv-9","status":"SUCCESS","response":"done","usage":{"input_tokens":10,"output_tokens":5}}}',
    ].join("\n");
    const parsed = parseAgyStreamJson(stdout);
    expect(parsed.events.map((e) => e.event)).toEqual(["init", "step_update", "result"]);
    expect(parsed.finalResult).not.toBeNull();
    expect(parsed.finalResult?.conversationId).toBe("conv-9");
    expect(parsed.finalResult?.status).toBe("SUCCESS");
    expect(parsed.finalResult?.response).toBe("done");
  });

  it("takes the LAST result event", () => {
    const stdout = [
      '{"event":"result","result":{"conversation_id":"conv-1","status":"SUCCESS","response":"first"}}',
      '{"event":"result","result":{"conversation_id":"conv-2","status":"SUCCESS","response":"second"}}',
    ].join("\n");
    const parsed = parseAgyStreamJson(stdout);
    expect(parsed.finalResult?.conversationId).toBe("conv-2");
    expect(parsed.finalResult?.response).toBe("second");
  });

  it("falls back to a flat result envelope", () => {
    const stdout = '{"event":"result","conversation_id":"flat-1","status":"SUCCESS","response":"flat"}';
    const parsed = parseAgyStreamJson(stdout);
    expect(parsed.finalResult?.conversationId).toBe("flat-1");
    expect(parsed.finalResult?.response).toBe("flat");
  });

  it("tolerates malformed interleaved lines", () => {
    const stdout = [
      "noise",
      '{"event":"init"}',
      "{bad",
      '{"event":"result","result":{"status":"SUCCESS","response":"ok"}}',
    ].join("\n");
    const parsed = parseAgyStreamJson(stdout);
    expect(parsed.events.length).toBe(2);
    expect(parsed.finalResult?.response).toBe("ok");
  });

  it("returns null finalResult for non-result output", () => {
    const parsed = parseAgyStreamJson('{"event":"init"}');
    expect(parsed.finalResult).toBeNull();
  });
});

describe("parseAgyResultEnvelope", () => {
  it("maps every field including usage", () => {
    const result = parseAgyResultEnvelope({
      conversation_id: "conv-1",
      status: "SUCCESS",
      response: "the answer",
      error: "",
      duration_seconds: 1.25,
      num_turns: 3,
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        thinking_tokens: 10,
        cache_read_tokens: 20,
        total_tokens: 180,
      },
    });
    expect(result).toEqual({
      conversationId: "conv-1",
      status: "SUCCESS",
      response: "the answer",
      error: null,
      durationSeconds: 1.25,
      numTurns: 3,
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        thinkingTokens: 10,
        cacheReadTokens: 20,
        totalTokens: 180,
      },
    });
  });

  it("prefers snake_case over camelCase aliases", () => {
    const result = parseAgyResultEnvelope({
      conversationId: "camel",
      conversation_id: "snake",
      status: "SUCCESS",
      usage: { inputTokens: 1, input_tokens: 7 },
    });
    expect(result?.conversationId).toBe("snake");
    expect(result?.usage.inputTokens).toBe(7);
  });

  it("coerces null/missing numbers to null", () => {
    const result = parseAgyResultEnvelope({ status: "SUCCESS" });
    expect(result?.usage).toEqual({
      inputTokens: null,
      outputTokens: null,
      thinkingTokens: null,
      cacheReadTokens: null,
      totalTokens: null,
    });
  });

  it("returns null for garbage", () => {
    expect(parseAgyResultEnvelope(null)).toBeNull();
    expect(parseAgyResultEnvelope({})).not.toBeNull();
    expect(parseAgyResultEnvelope("text" as never)).toBeNull();
  });
});

describe("parseAgyStdoutResult", () => {
  it("parses stream-json stdout and reports eventCount", () => {
    const stdout = [
      '{"event":"init"}',
      '{"event":"result","result":{"status":"SUCCESS","response":"ok"}}',
    ].join("\n");
    const parsed = parseAgyStdoutResult(stdout);
    expect(parsed.eventCount).toBe(2);
    expect(parsed.finalResult?.response).toBe("ok");
  });

  it("falls back to a whole-stdout JSON envelope", () => {
    const stdout = JSON.stringify({ conversation_id: "c1", status: "SUCCESS", response: "plain json" });
    const parsed = parseAgyStdoutResult(stdout);
    expect(parsed.finalResult?.response).toBe("plain json");
    expect(parsed.eventCount).toBe(0);
  });

  it("returns null finalResult for empty or garbage stdout", () => {
    expect(parseAgyStdoutResult("").finalResult).toBeNull();
    expect(parseAgyStdoutResult("no json here").finalResult).toBeNull();
  });
});