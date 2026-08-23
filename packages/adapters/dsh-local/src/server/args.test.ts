import { describe, expect, it } from "vitest";
import {
  buildDshArgs,
  resolveCommandSpecifier,
} from "./args.js";

describe("resolveCommandSpecifier", () => {
  it("defaults to --profile headless", () => {
    expect(resolveCommandSpecifier({}, "headless")).toEqual(["--profile", "headless"]);
  });

  it("uses the configured profile", () => {
    expect(resolveCommandSpecifier({}, "tui")).toEqual(["--profile", "tui"]);
  });

  it("prefers the configured commandSpecifier", () => {
    expect(
      resolveCommandSpecifier({ commandSpecifier: ["--profile", "web", "--no-open"] }, "headless"),
    ).toEqual(["--profile", "web", "--no-open"]);
  });

  it("normalizes a whitespace-only profile back to headless", () => {
    expect(resolveCommandSpecifier({}, "   ")).toEqual(["--profile", "headless"]);
  });
});

describe("buildDshArgs", () => {
  it("places the task as ONE argument after the profile flag pair", () => {
    const args = buildDshArgs("headless", "Run the tests.", []);
    expect(args).toEqual(["--profile", "headless", "Run the tests."]);
  });

  it("appends extra args before the task", () => {
    const args = buildDshArgs("headless", "task text", ["--patch", "./extra.yml"]);
    expect(args).toEqual(["--profile", "headless", "--patch", "./extra.yml", "task text"]);
  });

  it("keeps newlines inside the single task argument", () => {
    const task = "first line\nsecond line";
    const args = buildDshArgs("headless", task, []);
    expect(args).toEqual(["--profile", "headless", task]);
  });
});
