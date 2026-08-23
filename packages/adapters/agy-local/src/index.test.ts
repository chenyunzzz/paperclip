import { describe, expect, it } from "vitest";
import { createServerAdapter, label, models, type } from "./index.js";

describe("agy-local adapter module", () => {
  it("declares the agy_local type and label", () => {
    expect(type).toBe("agy_local");
    expect(label).toBe("Google Antigravity CLI");
  });

  it("exposes a default model", () => {
    expect(models).toEqual([{ id: "default", label: "Default model" }]);
  });

  it("createServerAdapter returns the full module shape", () => {
    const adapter = createServerAdapter();
    expect(adapter.type).toBe("agy_local");
    expect(typeof adapter.execute).toBe("function");
    expect(typeof adapter.testEnvironment).toBe("function");
    expect(adapter.sessionCodec).toBeTruthy();
    expect(adapter.models).toEqual(models);
    expect(typeof adapter.agentConfigurationDoc).toBe("string");
    expect(adapter.agentConfigurationDoc).toContain("agy_local");
    expect(adapter.agentConfigurationDoc).toContain("--print");
  });

  it("documents the core config keys", () => {
    const doc = createServerAdapter().agentConfigurationDoc;
    for (const key of [
      "cwd",
      "command",
      "model",
      "effort",
      "agent",
      "project",
      "extraArgs",
      "timeoutSec",
      "graceSec",
      "env",
      "dangerouslySkipPermissions",
      "billingType",
    ]) {
      expect(doc).toContain(key);
    }
  });
});