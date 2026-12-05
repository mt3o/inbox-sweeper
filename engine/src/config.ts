// Configuration, assembled with config-layers: built-in defaults first, then whatever the
// environment overrides. Later layers (saved settings, per-account overrides) slot in between.
import { LayeredConfig } from "config-layers";

export interface EngineConfig {
  index: { path: string };
  indexer: { batchSize: number };
  actions: { chunkSize: number; hookTimeoutMs: number };
  preview: { maxBytes: number };
}

const DEFAULTS: EngineConfig = {
  index: { path: "inbox-sweeper.sqlite" },
  indexer: { batchSize: 5000 },
  actions: { chunkSize: 500, hookTimeoutMs: 30_000 },
  preview: { maxBytes: 4096 },
};

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

function fromEnvironment(env: Record<string, string | undefined>): DeepPartial<EngineConfig> {
  const layer: DeepPartial<EngineConfig> = {};
  const number = (name: string): number | undefined => {
    const raw = env[name];
    if (raw === undefined || raw === "") return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive whole number, got "${raw}"`);
    return n;
  };
  if (env.INBOX_SWEEPER_INDEX_PATH) layer.index = { path: env.INBOX_SWEEPER_INDEX_PATH };
  const batchSize = number("INBOX_SWEEPER_INDEX_BATCH_SIZE");
  if (batchSize !== undefined) layer.indexer = { batchSize };
  const chunkSize = number("INBOX_SWEEPER_ACTION_CHUNK_SIZE");
  if (chunkSize !== undefined) layer.actions = { chunkSize };
  return layer;
}

export function loadConfig(env: Record<string, string | undefined> = process.env, overrides: DeepPartial<EngineConfig> = {}) {
  return LayeredConfig.fromLayers<EngineConfig>([
    { name: "defaults", config: DEFAULTS },
    { name: "environment", config: fromEnvironment(env) },
    { name: "overrides", config: overrides },
  ]);
}
