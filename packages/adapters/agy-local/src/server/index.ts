import type { AdapterSessionCodec, ServerAdapterModule } from "@paperclipai/adapter-utils";
import { type, models, agentConfigurationDoc } from "../index.js";
import { execute } from "./execute.js";
import { testEnvironment } from "./test.js";
import { sessionCodec as agySessionCodec } from "./session-codec.js";

/**
 * Session codec for Antigravity runs: the persisted conversation id is the
 * display identity; cwd and project ride along for resume gating.
 */
export const sessionCodec: AdapterSessionCodec = agySessionCodec;

export function createServerAdapter(): ServerAdapterModule {
  return {
    type,
    execute,
    testEnvironment,
    sessionCodec,
    models,
    agentConfigurationDoc,
  };
}
