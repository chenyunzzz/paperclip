import { describe, expect, it } from "vitest";
import {
  extractDshFatalError,
  extractFinalAssistantText,
  parseDshOutput,
} from "./parse.js";

describe("extractFinalAssistantText", () => {
  it("returns the last non-empty line", () => {
    expect(extractFinalAssistantText("line one\n\nline two\n")).toBe("line two");
  });

  it("returns empty string for whitespace-only stdout", () => {
    expect(extractFinalAssistantText("  \n\t\n")).toBe("");
  });

  it("returns empty string for empty stdout", () => {
    expect(extractFinalAssistantText("")).toBe("");
  });
});

describe("extractDshFatalError", () => {
  it("extracts the dsh: line from stderr", () => {
    expect(extractDshFatalError("noise\ndsh: NO_ADAPTER: no adapter registered\nmore")).toBe(
      "NO_ADAPTER: no adapter registered",
    );
  });

  it("returns null when no dsh: line exists", () => {
    expect(extractDshFatalError("plain error\n")).toBeNull();
  });

  it("returns null for an empty stderr", () => {
    expect(extractDshFatalError("")).toBeNull();
  });
});

describe("parseDshOutput", () => {
  it("reports a clean run: result + summary from stdout, no error", () => {
    const out = parseDshOutput("The tests passed.\n", "", 0);
    expect(out.result).toBe("The tests passed.");
    expect(out.summary).toBe("The tests passed.");
    expect(out.errorMessage).toBeNull();
  });

  it("surfaces the dsh fatal line on a non-zero exit", () => {
    const out = parseDshOutput("", "dsh: NO_ADAPTER: no adapter registered for provider \"x\"\n", 1);
    expect(out.exitCode).toBe(1);
    expect(out.errorMessage).toBe('NO_ADAPTER: no adapter registered for provider "x"');
    expect(out.summary).toContain("NO_ADAPTER");
  });

  it("falls back to the first stderr line when no dsh: prefix exists", () => {
    const out = parseDshOutput("", "some other failure\n", 2);
    expect(out.errorMessage).toBe("some other failure");
  });

  it("keeps the result text on failure when nothing else is available", () => {
    const out = parseDshOutput("partial answer\n", "", 1);
    expect(out.errorMessage).toBeNull(); // no stderr detail to report
    expect(out.summary).toBe("partial answer");
  });
});
