import { describe, expect, it } from "vitest";
import { sessionCodec } from "./index.js";

describe("sessionCodec.deserialize", () => {
  it("accepts a plain sessionParams object", () => {
    expect(sessionCodec.deserialize({ sessionId: "session-abc", cwd: "/work", dshHome: "/home/u/.dsh" })).toEqual({
      sessionId: "session-abc",
      cwd: "/work",
      dshHome: "/home/u/.dsh",
    });
  });

  it("accepts snake_case aliases", () => {
    expect(sessionCodec.deserialize({ session_id: "s1", workdir: "/w", dsh_home: "/h" })).toEqual({
      sessionId: "s1",
      cwd: "/w",
      dshHome: "/h",
    });
  });

  it("returns null for non-objects and missing session ids", () => {
    expect(sessionCodec.deserialize(null)).toBeNull();
    expect(sessionCodec.deserialize("session-abc")).toBeNull();
    expect(sessionCodec.deserialize({ cwd: "/work" })).toBeNull();
    expect(sessionCodec.deserialize([])).toBeNull();
  });
});

describe("sessionCodec.serialize", () => {
  it("round-trips a params object", () => {
    const raw = { sessionId: "session-xyz", cwd: "/a", dshHome: "/b" };
    expect(sessionCodec.serialize(raw)).toEqual(raw);
  });

  it("omits absent optional fields", () => {
    expect(sessionCodec.serialize({ sessionId: "s9" })).toEqual({ sessionId: "s9" });
  });

  it("returns null for null params", () => {
    expect(sessionCodec.serialize(null)).toBeNull();
  });

  it("cleans whitespace-only ids", () => {
    expect(sessionCodec.serialize({ sessionId: "   " })).toBeNull();
  });
});

describe("sessionCodec.getDisplayId", () => {
  it("returns the session id", () => {
    expect(sessionCodec.getDisplayId?.({ sessionId: "session-1" })).toBe("session-1");
    expect(sessionCodec.getDisplayId?.(null)).toBeNull();
    expect(sessionCodec.getDisplayId?.({ session_id: "s2" })).toBe("s2");
  });
});
