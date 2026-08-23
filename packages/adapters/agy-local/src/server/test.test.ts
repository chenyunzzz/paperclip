import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { testEnvironment } from "./test.js";

/**
 * testEnvironment probes must never hang: the fake agy binary answers
 * --version/--help instantly, and the help probe timeout is configurable for
 * the hang case.
 */

const FAKE_SCRIPT = `#!/usr/bin/env node
const mode = process.env.FAKE_MODE ?? "ok";
const has = (flag) => process.argv.includes(flag);
if (has("--version")) {
  process.stdout.write("1.1.19\\n");
  process.exit(0);
}
if (has("--help")) {
  if (mode === "slow-help") {
    setTimeout(() => process.exit(0), 90000);
    return;
  }
  process.stdout.write("Usage of agy.bin:\\n  --output-format  Output format for print mode (text, json, stream-json) (default text)\\n");
  process.exit(0);
}
process.exit(0);
`;

let fakeBin: string;
let tmpRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-test-"));
  fakeBin = path.join(tmpRoot, "fake-agy");
  fs.writeFileSync(fakeBin, FAKE_SCRIPT, "utf8");
  fs.chmodSync(fakeBin, 0o755);
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("agy testEnvironment", () => {
  it("passes when the CLI resolves and supports stream-json", async () => {
    const result = await testEnvironment({
      adapterType: "agy_local",
      companyId: "company-1",
      config: { command: fakeBin, cwd: tmpRoot },
    });
    expect(result.status).toBe("pass");
    const codes = result.checks.map((c) => c.code);
    expect(codes).toContain("agy_cli_detected");
    expect(codes).toContain("agy_help_ok");
    expect(codes).toContain("agy_output_format_ok");
  }, 20_000);

  it("fails when the CLI is not resolvable", async () => {
    const result = await testEnvironment({
      adapterType: "agy_local",
      companyId: "company-1",
      config: { command: path.join(tmpRoot, "does-not-exist"), cwd: tmpRoot },
    });
    expect(result.status).toBe("fail");
    expect(result.checks.some((c) => c.code === "agy_command_unresolvable")).toBe(true);
  }, 20_000);

  it("warns (not hangs) when the help probe times out", async () => {
    const result = await testEnvironment({
      adapterType: "agy_local",
      companyId: "company-1",
      config: {
        command: fakeBin,
        cwd: tmpRoot,
        env: { FAKE_MODE: "slow-help" },
        helpProbeTimeoutSec: 1,
      },
    });
    expect(result.status).toBe("warn");
    expect(result.checks.some((c) => c.code === "agy_help_timed_out")).toBe(true);
  }, 20_000);

  it("flags missing output-format support as a warning", async () => {
    const noFormatBin = path.join(tmpRoot, "no-format-agy");
    fs.writeFileSync(
      noFormatBin,
      `#!/usr/bin/env node
if (process.argv.includes("--version")) { process.stdout.write("1.1.19\\n"); process.exit(0); }
if (process.argv.includes("--help")) { process.stdout.write("Usage: agy\\nno format flags here\\n"); process.exit(0); }
process.exit(0);
`,
      "utf8",
    );
    fs.chmodSync(noFormatBin, 0o755);
    const result = await testEnvironment({
      adapterType: "agy_local",
      companyId: "company-1",
      config: { command: noFormatBin, cwd: tmpRoot },
    });
    expect(result.status).toBe("warn");
    expect(result.checks.some((c) => c.code === "agy_output_format_unsupported")).toBe(true);
  }, 20_000);
});