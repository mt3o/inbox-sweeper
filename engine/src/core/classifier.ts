// Port for classification. Interface only in this spike: the naive-Bayes learner and the
// Ollama / Claude Haiku escalation path are later work, each a new implementation of this.
import type { IndexedMessage } from "./types.ts";

export type Label = "keep" | "newsletter" | "notification" | "receipt" | "spam" | "unknown";

export interface Classification {
  label: Label;
  /** 0 to 1. Below the escalation threshold, a stronger classifier may be asked. */
  confidence: number;
  /** Which implementation answered, for the activity log. */
  source: string;
}

/** What a classifier may see. Never the full body: sender, subject and a capped preview. */
export type ClassifierInput = Pick<
  IndexedMessage,
  "fromAddress" | "fromDomain" | "subject" | "listKey" | "unsubscribe" | "dkimAligned"
> & { preview?: string };

export interface Classifier {
  classify(input: ClassifierInput): Promise<Classification>;
  /** The user's own decision on a message, to learn from. */
  train(input: ClassifierInput, label: Label): Promise<void>;
}
