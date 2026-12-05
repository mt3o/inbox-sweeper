import { expect, test } from "bun:test";
import { loadConfig } from "../src/config.ts";

test("defaults apply, the environment overrides them, explicit overrides win", () => {
  expect(loadConfig({}).actions.chunkSize).toBe(500);
  const fromEnv = loadConfig({ INBOX_SWEEPER_ACTION_CHUNK_SIZE: "50", INBOX_SWEEPER_INDEX_PATH: "/tmp/a.sqlite" });
  expect(fromEnv.actions.chunkSize).toBe(50);
  expect(fromEnv.actions.hookTimeoutMs).toBe(30_000);
  expect(fromEnv.index.path).toBe("/tmp/a.sqlite");
  expect(loadConfig({ INBOX_SWEEPER_INDEX_PATH: "/tmp/a.sqlite" }, { index: { path: "/tmp/b.sqlite" } }).index.path).toBe("/tmp/b.sqlite");
});

test("a bad number in the environment is refused", () => {
  expect(() => loadConfig({ INBOX_SWEEPER_ACTION_CHUNK_SIZE: "lots" })).toThrow("positive whole number");
});
