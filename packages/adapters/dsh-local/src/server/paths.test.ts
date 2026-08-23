import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  captureDshSessionId,
  decodeSessionSegment,
  encodeSegment,
  projectKey,
  projectSessionsDir,
} from "./paths.js";

describe("encodeSegment", () => {
  it("keeps safe code units literal", () => {
    expect(encodeSegment("session-abc-123")).toBe("session-abc-123");
  });

  it("escapes unsafe code units with ~XXXX", () => {
    expect(encodeSegment("a/b")).toBe("a~002Fb");
    expect(encodeSegment("a b")).toBe("a~0020b");
  });

  it("escapes a literal tilde", () => {
    expect(encodeSegment("a~b")).toBe("a~007Eb");
  });

  it("handles lone surrogates losslessly", () => {
    const lone = "x\uD800y";
    const encoded = encodeSegment(lone);
    expect(encoded).not.toContain("\uD800");
    expect(decodeSessionSegment(encoded)).toBe(lone);
  });
});

describe("projectKey", () => {
  it("turns separators into dashes", () => {
    expect(projectKey("/home/cheny/workspace")).toBe("--home-cheny-workspace--");
  });

  it("falls back to root for root-only input", () => {
    expect(projectKey("/")).toBe("--root--");
  });
});

describe("decodeSessionSegment", () => {
  it("passes plain ids through", () => {
    expect(decodeSessionSegment("session-deadbeef")).toBe("session-deadbeef");
  });

  it("decodes escapes back to the original", () => {
    expect(decodeSessionSegment("a~002Fb")).toBe("a/b");
    expect(decodeSessionSegment("s~0020x")).toBe("s x");
  });
});

describe("projectSessionsDir", () => {
  it("joins the dsh home, sessions, and the project key", () => {
    expect(projectSessionsDir("/home/u/.dsh", "/home/u/work")).toBe(
      path.join("/home/u/.dsh", "sessions", "--home-u-work--"),
    );
  });
});

describe("captureDshSessionId", () => {
  function makeFixture(
    files: Array<{ projectDir: string; name: string; mtime: Date }>,
  ): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-test-"));
    for (const f of files) {
      const dir = path.join(root, "sessions", f.projectDir, f.name);
      fs.mkdirSync(dir, { recursive: true });
      const marker = path.join(dir, "session.jsonl.zstd");
      fs.writeFileSync(marker, "{}");
      fs.utimesSync(marker, f.mtime, f.mtime);
    }
    return root;
  }

  it("returns null when no session dir exists", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-test-"));
    const result = await captureDshSessionId(root, "/tmp/nope", null);
    expect(result.sessionId).toBeNull();
  });

  it("returns the newest session dir for the exact cwd project", async () => {
    const root = makeFixture([
      {
        projectDir: projectKey("/home/u/work"),
        name: encodeSegment("session-old"),
        mtime: new Date("2026-01-01T00:00:00Z"),
      },
      {
        projectDir: projectKey("/home/u/work"),
        name: encodeSegment("session-new"),
        mtime: new Date("2026-01-02T00:00:00Z"),
      },
    ]);
    const result = await captureDshSessionId(root, "/home/u/work", null);
    expect(result.sessionId).toBe("session-new");
    expect(result.sessionDir).toBe(path.join(root, "sessions", projectKey("/home/u/work")));
  });

  it("falls back to a wildcard scan across projects", async () => {
    const root = makeFixture([
      {
        projectDir: "--somewhere-else--",
        name: encodeSegment("session-other"),
        mtime: new Date("2026-01-03T00:00:00Z"),
      },
    ]);
    const result = await captureDshSessionId(root, "/tmp/unknown-cwd", null);
    expect(result.sessionId).toBe("session-other");
  });

  it("filters by startedAt when given", async () => {
    const root = makeFixture([
      {
        projectDir: projectKey("/home/u/work"),
        name: encodeSegment("session-old"),
        mtime: new Date("2026-01-01T00:00:00Z"),
      },
      {
        projectDir: projectKey("/home/u/work"),
        name: encodeSegment("session-new"),
        mtime: new Date("2026-01-02T00:00:00Z"),
      },
    ]);
    const startedAt = new Date("2026-01-01T12:00:00Z").toISOString();
    const result = await captureDshSessionId(root, "/home/u/work", startedAt);
    expect(result.sessionId).toBe("session-new");
  });

  it("ignores non-session directories", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-test-"));
    fs.mkdirSync(path.join(root, "sessions", "--x--", "not-a-session"), { recursive: true });
    const result = await captureDshSessionId(root, "/x", null);
    expect(result.sessionId).toBeNull();
  });
});
