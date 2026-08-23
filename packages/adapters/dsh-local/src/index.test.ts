import { describe, expect, it } from "vitest";
import { type, label, models, createServerAdapter, agentConfigurationDoc } from "./index.js";

describe("dsh-local root entry (plugin-loader shape)", () => {
  it("exposes the adapter metadata", () => {
    expect(type).toBe("dsh_local");
    expect(label.length).toBeGreaterThan(0);
    expect(Array.isArray(models)).toBe(true);
    expect(agentConfigurationDoc).toContain("dsh_local");
  });

  it("createServerAdapter returns a valid ServerAdapterModule", () => {
    const adapter = createServerAdapter();
    expect(adapter.type).toBe("dsh_local");
    expect(typeof adapter.execute).toBe("function");
    expect(typeof adapter.testEnvironment).toBe("function");
    expect(adapter.sessionCodec).toBeDefined();
    expect(adapter.sessionCodec?.deserialize({ sessionId: "s1" })).toEqual({ sessionId: "s1" });
    expect(adapter.models).toEqual(models);
  });
});
