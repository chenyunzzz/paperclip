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
  const profileIndex = args.indexOf("--profile");
  const profile = profileIndex >= 0 ? args[profileIndex + 1] : null;
  if (profile === "paperclip") {
    process.stdout.write(
      "Usage: dsh --profile paperclip [options] [task...]\\n" +
      "  --session-id <id>\\n" +
      "  --jsonl\\n"
    );
  } else {
    process.stdout.write("Usage: dsh --profile headless [options] [task...]\\n");
  }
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

describe("dsh_local testEnvironment — driver capability", () => {
  it("reports dsh_driver_ok when the paperclip driver profile is detected", async () => {
    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "dsh_local",
      config: { command: fakeBin, profile: "headless", dshHome: path.join(tmpRoot, "home") },
    });
    const codes = result.checks.map((check) => check.code);
    expect(codes).toContain("dsh_driver_ok");
    expect(codes).not.toContain("dsh_driver_unsupported");
    expect(result.status).toBe("pass");
  }, 20_000);

  it("reports a warning when the driver profile is unsupported (auto mode)", async () => {
    const plainBin = path.join(tmpRoot, "plain-dsh");
    fs.writeFileSync(
      plainBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") { process.stdout.write("0.1.1-plain\\n"); process.exit(0); }
if (args.includes("--help")) {
  const profileIndex = args.indexOf("--profile");
  const profile = profileIndex >= 0 ? args[profileIndex + 1] : null;
  if (profile === "paperclip") {
    process.stderr.write("dsh: profile \\"paperclip\\" does not exist\\n");
    process.exit(1);
  }
  process.stdout.write("Usage: dsh --profile headless [task...]\\n");
  process.exit(0);
}
process.stdout.write("OK\\n");
process.exit(0);
`,
      "utf8",
    );
    fs.chmodSync(plainBin, 0o755);
    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "dsh_local",
      config: { command: plainBin, profile: "headless" },
    });
    const codes = result.checks.map((check) => check.code);
    expect(codes).toContain("dsh_driver_unsupported");
    expect(result.status).toBe("warn");
  }, 20_000);

  it("fails loudly in driver-required mode when the driver is missing", async () => {
    const plainBin = path.join(tmpRoot, "plain-dsh2");
    fs.writeFileSync(
      plainBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") { process.stdout.write("0.1.1-plain\\n"); process.exit(0); }
if (args.includes("--help")) { process.stdout.write("Usage: dsh --profile headless [task...]\\n"); process.exit(0); }
process.stdout.write("OK\\n");
process.exit(0);
`,
      "utf8",
    );
    fs.chmodSync(plainBin, 0o755);
    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "dsh_local",
      config: { command: plainBin, profile: "headless", driver: "driver" },
    });
    const codes = result.checks.map((check) => check.code);
    expect(codes).toContain("dsh_driver_required_missing");
    expect(result.status).toBe("fail");
  }, 20_000);

  it("skips the driver probe entirely in legacy mode", async () => {
    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "dsh_local",
      config: { command: fakeBin, profile: "headless", driver: "legacy" },
    });
    const codes = result.checks.map((check) => check.code);
    expect(codes).not.toContain("dsh_driver_ok");
    expect(codes).not.toContain("dsh_driver_unsupported");
  }, 20_000);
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
      config: { command: slowLauncher, profile: "headless", helpProbeTimeoutSec: 1, driverProbeTimeoutSec: 1 },
    });
    expect(result.status).toBe("warn");
    const codes = result.checks.map((check) => check.code);
    expect(codes).toContain("dsh_profile_help_timed_out");
  }, 20_000);
});
