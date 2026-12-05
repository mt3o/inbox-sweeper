// Ports for everything that changes a mailbox. Interfaces only in this spike:
// see docs/03-engineering-principles.md, "Actions: a phased pipeline, not the message bus".
import type { AccountId } from "./types.ts";

declare const brand: unique symbol;
export type JobId = string & { readonly [brand]: "JobId" };
export const JobId = (v: string) => v as JobId;

export type ActionKind = "archive" | "delete" | "move" | "mark-read" | "empty-trash" | "undo";

/** A mailbox change the user has confirmed. Recorded as a job before anything runs. */
export interface Action {
  accountId: AccountId;
  kind: ActionKind;
  /** Message identities (IndexedMessage.identity) the action applies to. */
  messages: string[];
  /** For "move": the target folder. For "undo": the job being reversed. */
  target?: string;
}

export type Phase = "check" | "prepare" | "execute" | "settle";
export const PHASES: readonly Phase[] = ["check", "prepare", "execute", "settle"];

export type JobStatus = "queued" | "running" | "done" | "vetoed" | "aborted" | "stopped";

/** The job row: queue position kept apart from each chunk's last finished phase. */
export interface Job {
  id: JobId;
  action: Action;
  status: JobStatus;
  chunkSize: number;
  chunksDone: number;
  chunksTotal: number;
  /** Last phase the chunk in progress finished, so a crash resumes instead of starting over. */
  currentChunkPhase: Phase | null;
}

/**
 * The only way to change a mailbox. Decides what runs when: one ordered queue per account,
 * large actions split into chunks, progress saved, resume after a crash. It hands each chunk
 * to an ActionPipeline and never touches the mailbox itself.
 */
export interface ActionQueue {
  enqueue(action: Action): Promise<JobId>;
  job(id: JobId): Promise<Job | null>;
  /** Picks up jobs a crash left unfinished. Called once at startup. */
  resume(): Promise<void>;
}

/** One chunk of one job: at most chunkSize messages. */
export interface ActionChunk {
  jobId: JobId;
  index: number;
  action: Action;
  messages: string[];
}

export type ChunkResult =
  | { ok: true; finished: Phase[] }
  | { ok: false; failedPhase: Phase; finished: Phase[]; error: Error };

/**
 * Runs one chunk through Check → Prepare → Execute → Settle. Reachable only from the
 * ActionQueue. It reports; the queue decides what a failure means (veto, abort, resume, retry).
 */
export interface ActionPipeline {
  run(chunk: ActionChunk, onPhaseFinished?: (phase: Phase) => void | Promise<void>): Promise<ChunkResult>;
}

/** A hook in Check, Prepare or Settle. Hooks never change the mailbox: only the executor does. */
export interface PhaseHook {
  name: string;
  phase: Exclude<Phase, "execute">;
  /** A hook that runs longer than this has failed. */
  timeoutMs?: number;
  run(chunk: ActionChunk): Promise<void>;
}

/** The one piece of code that changes the mailbox. */
export type ChunkExecutor = (chunk: ActionChunk) => Promise<void>;
