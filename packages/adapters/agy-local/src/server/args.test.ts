import { afterEach, describe, expect, it, vi } from "vitest";
import { buildAgyArgs, canResumeAgySession, getExtraArgs, shouldSkipPermissions } from "./args.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("buildAgyArgs", () => {
  it("builds the fixed prefix with the prompt as the single final argument", () => {
    const args = buildAgyArgs({}, { prompt: "run the tests" });
    expect(args).toEqual(["--print", "--output-format", "stream-json", "run the tests"]);
  });

  it("inserts --conversation right after the fixed prefix", () => {
    const args = buildAgyArgs({}, { prompt: "continue", conversationId: "conv-9" });
    expect(args).toEqual([
      "--print",
      "--output-format",
      "stream-json",
      "--conversation",
      "conv-9",
      "continue",
    ]);
  });

  it("drops an empty conversation id", () => {
    const args = buildAgyArgs({}, { prompt: "x", conversationId: "" });
    expect(args).not.toContain("--conversation");
  });

  it("appends model, effort, agent, project in stable order", () => {
    const args = buildAgyArgs(
      { model: "mod-1", effort: "high", agent: "ag-1", project: "proj-1" },
      { prompt: "do it" },
    );
    expect(args).toEqual([
      "--print", "--output-format", "stream-json",
      "--model", "mod-1",
      "--effort", "high",
      "--agent", "ag-1",
      "--project", "proj-1",
      "do it",
    ]);
  });

  it("passes --json-schema as one argument", () => {
    const args = buildAgyArgs(
      { jsonSchema: '{"type":"object"}' },
      { prompt: "do it" },
    );
    expect(args).toContain("--json-schema");
    expect(args).toContain('{"type":"object"}');
  });

  it("adds --dangerously-skip-permissions from config", () => {
    const args = buildAgyArgs(
      { dangerouslySkipPermissions: true },
      { prompt: "do it" },
    );
    expect(args).toContain("--dangerously-skip-permissions");
  });

  it("adds --dangerously-skip-permissions from env", () => {
    vi.stubEnv("PAPERCLIP_AGY_DANGEROUS", "true");
    const args = buildAgyArgs({}, { prompt: "do it" });
    expect(args).toContain("--dangerously-skip-permissions");
  });

  it("keeps the prompt last even with extraArgs", () => {
    const args = buildAgyArgs(
      { extraArgs: ["--foo", "bar"] },
      { prompt: "the prompt" },
    );
    expect(args[args.length - 1]).toBe("the prompt");
    expect(args).toContain("--foo");
  });

  it("prefers extraArgs over the args alias", () => {
    expect(getExtraArgs({ extraArgs: ["--x"], args: ["--y"] })).toEqual(["--x"]);
    expect(getExtraArgs({ args: ["--y"] })).toEqual(["--y"]);
    expect(getExtraArgs({})).toEqual([]);
  });

  it("passes a prompt with newlines as a single argument", () => {
    const args = buildAgyArgs({}, { prompt: "line one\nline two" });
    expect(args[args.length - 1]).toBe("line one\nline two");
  });
});

describe("shouldSkipPermissions", () => {
  it("respects config true", () => {
    expect(shouldSkipPermissions({ dangerouslySkipPermissions: true })).toBe(true);
  });

  it("respects env exactly 'true'", () => {
    vi.stubEnv("PAPERCLIP_AGY_DANGEROUS", "true");
    expect(shouldSkipPermissions({})).toBe(true);
    vi.stubEnv("PAPERCLIP_AGY_DANGEROUS", "1");
    expect(shouldSkipPermissions({})).toBe(false);
  });

  it("defaults to false", () => {
    expect(shouldSkipPermissions({})).toBe(false);
  });
});

describe("canResumeAgySession", () => {
  const base = {
    savedConversationId: "conv-1",
    savedCwd: "/workspace",
    savedProject: null,
    resolvedCwd: "/workspace",
    configProject: null,
  };

  it("resumes when cwd matches and no project is configured", () => {
    expect(canResumeAgySession(base)).toBe(true);
  });

  it("does not resume on a cwd mismatch", () => {
    expect(canResumeAgySession({ ...base, resolvedCwd: "/other" })).toBe(false);
  });

  it("does not resume without a saved cwd", () => {
    expect(canResumeAgySession({ ...base, savedCwd: null })).toBe(false);
  });

  it("does not resume without a saved conversation id", () => {
    expect(canResumeAgySession({ ...base, savedConversationId: null })).toBe(false);
  });

  it("resumes when both project and cwd match", () => {
    expect(
      canResumeAgySession({
        ...base,
        savedProject: "proj-1",
        configProject: "proj-1",
      }),
    ).toBe(true);
  });

  it("does not resume on a project mismatch", () => {
    expect(
      canResumeAgySession({
        ...base,
        savedProject: "proj-old",
        configProject: "proj-new",
      }),
    ).toBe(false);
  });

  it("does not resume when a project is configured but none was saved", () => {
    expect(canResumeAgySession({ ...base, savedProject: null, configProject: "proj-1" })).toBe(false);
  });
});