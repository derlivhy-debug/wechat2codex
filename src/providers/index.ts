import type { Logger } from "pino";

import type { LoadedConfig, ProviderAdapter, ProviderId } from "../types.js";
import { ClaudeProvider } from "./claude-provider.js";
import { CodexProvider } from "./codex-provider.js";

export function createProviderMap(config: LoadedConfig, logger: Logger): Map<ProviderId, ProviderAdapter> {
  return new Map<ProviderId, ProviderAdapter>([
    ["codex", new CodexProvider(config, logger)],
    ["claude", new ClaudeProvider(config, logger)],
  ]);
}
