import { describe, expect, it } from "vitest";
import { sessionCodec } from "./session-codec.js";

describe("agy sessionCodec", () => {
  it("serializes and deserializes conversationId plus cwd and project", () => {
    const params = { conversationId: "conv-9", cwd: "/workspace", project: "proj-1" };
    const serialized = sessionCodec.serialize(params);
    expect(serialized).toEqual({ conversationId: "conv-9", cwd: "/workspace", project: "proj-1" });
    expect(sessionCodec.deserialize(serialized)).toEqual({
      conversationId: "conv-9",
      cwd: "/workspace",
      project: "proj-1",
    });
  });

  it("accepts snake_case and sessionId aliases on deserialize", () => {
    expect(sessionCodec.deserialize({ conversation_id: "a", cwd: "/x" })).toEqual({
      conversationId: "a",
      cwd: "/x",
    });
    expect(sessionCodec.deserialize({ sessionId: "b" })).toEqual({ conversationId: "b" });
    expect(sessionCodec.deserialize({ session_id: "c" })).toEqual({ conversationId: "c" });
  });

  it("accepts snake_case and sessionId aliases on serialize", () => {
    expect(sessionCodec.serialize({ conversation_id: "a" })).toEqual({ conversationId: "a" });
    expect(sessionCodec.serialize({ sessionId: "b" })).toEqual({ conversationId: "b" });
  });

  it("omits empty cwd/project", () => {
    expect(sessionCodec.serialize({ conversationId: "x", cwd: "", project: "" })).toEqual({
      conversationId: "x",
    });
  });

  it("returns null without an id", () => {
    expect(sessionCodec.serialize(null)).toBeNull();
    expect(sessionCodec.serialize({})).toBeNull();
    expect(sessionCodec.deserialize({})).toBeNull();
    expect(sessionCodec.deserialize(null)).toBeNull();
    expect(sessionCodec.deserialize("nope")).toBeNull();
  });

  it("getDisplayId falls back across alias spellings", () => {
    expect(sessionCodec.getDisplayId?.({ conversationId: "x" })).toBe("x");
    expect(sessionCodec.getDisplayId?.({ conversation_id: "y" })).toBe("y");
    expect(sessionCodec.getDisplayId?.({ sessionId: "z" })).toBe("z");
    expect(sessionCodec.getDisplayId?.({})).toBeNull();
    expect(sessionCodec.getDisplayId?.(null)).toBeNull();
  });

  it("round trips through serialize then deserialize including cwd+project", () => {
    const original = { conversationId: "conv-r", cwd: "/repo", project: "proj-r" };
    const restored = sessionCodec.deserialize(sessionCodec.serialize(original));
    expect(restored).toEqual(original);
  });
});