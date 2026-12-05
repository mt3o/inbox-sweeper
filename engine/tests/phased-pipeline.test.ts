import { expect, test } from "bun:test";
import { PhasedPipeline } from "../src/actions/phased-pipeline.ts";
import { JobId, type ActionChunk, type Phase } from "../src/core/actions.ts";
import { AccountId } from "../src/core/types.ts";

const chunk: ActionChunk = {
  jobId: JobId("job-1"),
  index: 0,
  action: { accountId: AccountId("me@memory.example"), kind: "archive", messages: ["uid:INBOX:1:1"] },
  messages: ["uid:INBOX:1:1"],
};

function recorder() {
  const log: string[] = [];
  const pipeline = new PhasedPipeline(async () => void log.push("execute"))
    .register({ name: "protections", phase: "check", run: async () => void log.push("check") })
    .register({ name: "undo-record", phase: "prepare", run: async () => void log.push("prepare") })
    .register({ name: "update-index", phase: "settle", run: async () => void log.push("settle") });
  return { log, pipeline };
}

test("phases run in order, each reported as it finishes", async () => {
  const { log, pipeline } = recorder();
  const reported: Phase[] = [];
  const result = await pipeline.run(chunk, (phase) => void reported.push(phase));
  expect(log).toEqual(["check", "prepare", "execute", "settle"]);
  expect(reported).toEqual(["check", "prepare", "execute", "settle"]);
  expect(result).toEqual({ ok: true, finished: ["check", "prepare", "execute", "settle"] });
});

test("a failing Check hook vetoes: nothing after it runs", async () => {
  const { log, pipeline } = recorder();
  pipeline.register({ name: "spend-cap", phase: "check", run: async () => { throw new Error("over the cap"); } });
  const result = await pipeline.run(chunk);
  expect(log).toEqual(["check"]);
  expect(result).toMatchObject({ ok: false, failedPhase: "check", finished: [] });
  expect(result.ok === false && result.error.message).toBe("over the cap");
});

test("a failing Prepare hook aborts before the mailbox is touched", async () => {
  const log: string[] = [];
  const pipeline = new PhasedPipeline(async () => void log.push("execute")).register({
    name: "undo-record", phase: "prepare", run: async () => { throw new Error("disk full"); },
  });
  const result = await pipeline.run(chunk);
  expect(log).toEqual([]);
  expect(result).toMatchObject({ ok: false, failedPhase: "prepare", finished: ["check"] });
});

test("a failing executor is reported as Execute, and Settle does not run", async () => {
  const log: string[] = [];
  const pipeline = new PhasedPipeline(async () => { throw new Error("connection lost"); }).register({
    name: "update-index", phase: "settle", run: async () => void log.push("settle"),
  });
  const result = await pipeline.run(chunk);
  expect(log).toEqual([]);
  expect(result).toMatchObject({ ok: false, failedPhase: "execute", finished: ["check", "prepare"] });
});

test("a failing Settle hook is reported as Settle, with Execute already finished", async () => {
  const pipeline = new PhasedPipeline(async () => {}).register({
    name: "update-index", phase: "settle", run: async () => { throw new Error("index locked"); },
  });
  expect(await pipeline.run(chunk)).toMatchObject({ ok: false, failedPhase: "settle", finished: ["check", "prepare", "execute"] });
});

test("a hook that outlives its timeout has failed", async () => {
  const log: string[] = [];
  const pipeline = new PhasedPipeline(async () => void log.push("execute")).register({
    name: "slow-check", phase: "check", timeoutMs: 20, run: () => new Promise((resolve) => setTimeout(resolve, 500)),
  });
  const result = await pipeline.run(chunk);
  expect(log).toEqual([]);
  expect(result).toMatchObject({ ok: false, failedPhase: "check" });
  expect(result.ok === false && result.error.message).toContain("timed out");
});

test("two hooks can't share a name", () => {
  const { pipeline } = recorder();
  expect(() => pipeline.register({ name: "undo-record", phase: "prepare", run: async () => {} })).toThrow("already registered");
});

test("if saving progress fails before the mailbox is touched, the chunk stops there", async () => {
  const { log, pipeline } = recorder();
  const result = await pipeline.run(chunk, (phase) => { if (phase === "prepare") throw new Error("job row not saved"); });
  expect(log).toEqual(["check", "prepare"]);
  expect(result).toMatchObject({ ok: false, failedPhase: "prepare", finished: ["check"] });
});

test("if saving progress fails after Execute, Settle still runs and the failure is returned", async () => {
  const { log, pipeline } = recorder();
  const result = await pipeline.run(chunk, (phase) => { if (phase === "execute") throw new Error("job row not saved"); });
  expect(log).toEqual(["check", "prepare", "execute", "settle"]);
  expect(result).toMatchObject({ ok: true, finished: ["check", "prepare", "execute", "settle"] });
  expect(result.reportError?.message).toBe("job row not saved");
});

test("a timed-out hook is told to stop, and can't change what a retry sees", async () => {
  let aborted = false;
  let wroteAfterAbort = false;
  const pipeline = new PhasedPipeline(async () => {}).register({
    name: "slow-undo", phase: "prepare", timeoutMs: 20,
    run: async (c, signal) => {
      signal.addEventListener("abort", () => { aborted = true; });
      c.messages.push("uid:INBOX:1:999"); // a hook misbehaving on its own copy
      await new Promise((resolve) => setTimeout(resolve, 60));
      if (!signal.aborted) wroteAfterAbort = true;
    },
  });
  const result = await pipeline.run(chunk);
  expect(result).toMatchObject({ ok: false, failedPhase: "prepare" });
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(aborted).toBe(true);
  expect(wroteAfterAbort).toBe(false);
  expect(chunk.messages).toEqual(["uid:INBOX:1:1"]);
});

test("a timeout must be a positive, finite number", () => {
  const pipeline = new PhasedPipeline(async () => {});
  for (const timeoutMs of [0, -5, Infinity, Number.NaN]) {
    expect(() => pipeline.register({ name: `bad-${timeoutMs}`, phase: "check", timeoutMs, run: async () => {} })).toThrow("positive, finite");
  }
});
