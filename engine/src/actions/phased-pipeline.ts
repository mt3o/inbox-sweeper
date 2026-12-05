// ActionPipeline built on @mt3o/middleware-pipe: one composeStack run per chunk.
//
// The four phases are an onion of four middlewares, taken from a registry by name:
//
//   check → prepare → settle → execute
//
// "settle" sits around "execute": it calls next() first and runs its hooks on the way out,
// so the order things happen in is Check → Prepare → Execute → Settle.
// "execute" is innermost and never calls next(). If it were left out of the stack, the
// library rejects with MiddlewareChainEndError (the 1.1.0 fix), so a chunk can't "succeed"
// without an executor.
import { composeStack, getFromRegistry } from "@mt3o/middleware-pipe";
import type { Middleware, MiddlewareRegistry } from "@mt3o/middleware-pipe";
import type { ActionChunk, ActionPipeline, ChunkExecutor, ChunkResult, Phase, PhaseHook } from "../core/actions.ts";

const DEFAULT_HOOK_TIMEOUT_MS = 30_000;
const STACK: Phase[] = ["check", "prepare", "settle", "execute"];

class PhaseFailure extends Error {
  constructor(
    readonly phase: Phase,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

type Run = { chunk: ActionChunk; finished: Phase[]; report: (phase: Phase) => void | Promise<void> };
type PhaseMiddleware = Middleware<Run, Run, void, void>;

export class PhasedPipeline implements ActionPipeline {
  private readonly hooks = new Map<string, PhaseHook>();

  constructor(
    private readonly executor: ChunkExecutor,
    private readonly options: { hookTimeoutMs?: number } = {},
  ) {}

  /** New behaviour is a new hook: undo is a "prepare" hook the action code never sees. */
  register(hook: PhaseHook): this {
    if (this.hooks.has(hook.name)) throw new Error(`hook "${hook.name}" is already registered`);
    this.hooks.set(hook.name, hook);
    return this;
  }

  async run(chunk: ActionChunk, onPhaseFinished: (phase: Phase) => void | Promise<void> = () => {}): Promise<ChunkResult> {
    const state: Run = { chunk, finished: [], report: onPhaseFinished };
    try {
      const stack = await getFromRegistry<Run, void>(STACK, this.registry());
      await composeStack<Run, void>(stack)(state);
      return { ok: true, finished: state.finished };
    } catch (error) {
      if (error instanceof PhaseFailure) {
        const cause = error.cause instanceof Error ? error.cause : new Error(error.message);
        return { ok: false, failedPhase: error.phase, finished: state.finished, error: cause };
      }
      throw error;
    }
  }

  private registry(): MiddlewareRegistry {
    const before = (phase: "check" | "prepare"): PhaseMiddleware => {
      const mw: PhaseMiddleware = async (run, next) => {
        await this.runPhase(phase, run, () => this.runHooks(phase, run.chunk));
        await next(run);
      };
      mw.Name = phase;
      return mw;
    };
    const settle: PhaseMiddleware = async (run, next) => {
      await next(run);
      await this.runPhase("settle", run, () => this.runHooks("settle", run.chunk));
    };
    settle.Name = "settle";
    const execute: Middleware<Run, never, never, void> = async (run) => {
      await this.runPhase("execute", run, () => this.executor(run.chunk));
    };
    execute.Name = "execute";
    return {
      check: async () => before("check"),
      prepare: async () => before("prepare"),
      settle: async () => settle,
      execute: async () => execute,
    };
  }

  private async runPhase(phase: Phase, run: Run, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (cause) {
      throw cause instanceof PhaseFailure ? cause : new PhaseFailure(phase, cause);
    }
    run.finished.push(phase);
    await run.report(phase);
  }

  private async runHooks(phase: Phase, chunk: ActionChunk): Promise<void> {
    for (const hook of this.hooks.values()) {
      if (hook.phase !== phase) continue;
      await withTimeout(hook.run(chunk), hook.timeoutMs ?? this.options.hookTimeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS, hook.name);
    }
  }
}

function withTimeout(work: Promise<void>, ms: number, name: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`hook "${name}" timed out after ${ms} ms`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
