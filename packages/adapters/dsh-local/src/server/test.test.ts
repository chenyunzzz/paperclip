import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { testEnvironment } from "./test.js";

/**
 * Exercise the environment probes against a FAKE `dsh` launcher so no real
 * DSH install or credentials are required: version detection, profile help
 * probe, and failure classification all run against the fake binary.
 */

const FAKE_LAUNCHER = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("0.1.1-fake\\n");
  process.exit(0);
}
if (args.includes("--help")) {
  process.stdout.write("Usage: dsh --profile headless [options] [task...]\\n");
  process.exit(0);
}
process.stdout.write("OK\\n");
process.exit(0);
`;

let fakeBin: string;
let tmpRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-testenv-"));
  fakeBin = path.join(tmpRoot, "fake-dsh");
  fs.writeFileSync(fakeBin, FAKE_LAUNCHER, "utf8");
  fs.chmodSync(fakeBin, 0o755);
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("dsh_local testEnvironment", () => {
  it("reports a healthy host: CLI detected and profile help boots", async () => {
    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "dsh_local",
      config: { command: fakeBin, profile: "headless", dshHome: path.join(tmpRoot, "home") },
    });
    expect(result.status).toBe("pass");
    const codes = result.checks.map((check) => check.code);
    expect(codes).toEqual(
      expect.arrayContaining(["dsh_home_resolved", "dsh_cli_detected", "dsh_profile_help_ok"]),
    );
    const version = result.checks.find((check) => check.code === "dsh_cli_detected");
    expect(version?.message).toContain("0.1.1-fake");
  }, 20_000);

  it("fails when the CLI cannot run", async () => {
    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "dsh_local",
      config: { command: path.join(tmpRoot, "missing-dsh"), profile: "headless" },
    });
    expect(result.status).toBe("fail");
    const codes = result.checks.map((check) => check.code);
    expect(codes).toContain("dsh_command_unresolvable");
  }, 20_000);

  it("warns on a profile help probe timeout", async () => {
    const slowLauncher = path.join(tmpRoot, "slow-dsh");
    fs.writeFileSync(
      slowLauncher,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") { process.stdout.write("0.1.1-slow\\n"); process.exit(0); }
setTimeout(() => process.exit(0), 120000);
`,
      "utf8",
    );
    fs.chmodSync(slowLauncher, 0o755);
    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "dsh_local",
      config: { command: slowLauncher, profile: "headless", helpProbeTimeoutSec: 1 },
    });
    expect(result.status).toBe("warn");
    const codes = result.checks.map((check) => check.code);
    expect(codes).toContain("dsh_profile_help_timed_out");
  }, 20_000);
});
