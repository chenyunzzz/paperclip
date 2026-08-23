import { afterEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import { defaultDshHome, resolveDshHome } from "./dsh-home.js";

describe("defaultDshHome", () => {
  it("points at ~/.dsh", () => {
    vi.stubEnv("HOME", "/home/fakeuser");
    try {
      expect(defaultDshHome()).toBe(os.homedir() === "/home/fakeuser" ? "/home/fakeuser/.dsh" : `${os.homedir()}/.dsh`);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("resolveDshHome", () => {
  afterEach(() => {
    delete process.env.DSH_HOME;
  });

  it("prefers the explicit config path", () => {
    expect(resolveDshHome("/opt/dsh", "/env/dsh")).toBe("/opt/dsh");
  });

  it("falls back to the DSH_HOME env var", () => {
    process.env.DSH_HOME = "/env/dsh";
    expect(resolveDshHome("", "/env/dsh")).toBe("/env/dsh");
    expect(resolveDshHome(undefined, "/env/dsh")).toBe("/env/dsh");
  });

  it("falls back to the default home when nothing is set", () => {
    expect(resolveDshHome("", undefined)).toBe(defaultDshHome());
  });

  it("ignores whitespace-only values", () => {
    process.env.DSH_HOME = "   ";
    expect(resolveDshHome("   ", "   ")).toBe(defaultDshHome());
  });
});
