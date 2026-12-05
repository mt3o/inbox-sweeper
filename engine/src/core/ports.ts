// Ports: the interfaces the core defines and calls. Adapters implement them;
// the core never imports an adapter.
import type {
  AccountId,
  Bundle,
  BundleDimension,
  FetchedFlags,
  FetchedMessage,
  FolderInfo,
  FolderPath,
  FolderStatus,
  FolderSyncState,
  IndexedMessage,
  ModSeq,
  Uid,
  UidValidity,
} from "./types.ts";

/** A mailbox to read from. Read-only: every mailbox change goes through ActionQueue instead. */
export interface MessageSource {
  /** Upper-case capability names the server advertises. */
  capabilities(): Promise<ReadonlySet<string>>;
  listFolders(): Promise<FolderInfo[]>;
  folderStatus(path: FolderPath): Promise<FolderStatus>;
  /** Envelope and index headers for UIDs from fromUid upwards. Never fetches bodies. */
  fetchHeaders(path: FolderPath, fromUid: number): AsyncIterable<FetchedMessage>;
  /** Flags for UIDs below belowUid; only those changed since a mod-sequence when one is given. */
  fetchFlags(path: FolderPath, belowUid: number, changedSince: ModSeq | null): AsyncIterable<FetchedFlags>;
  /**
   * Every UID now in the folder, to spot messages that are gone. Must throw when the server
   * doesn't answer: an empty list means the folder is empty, and the index acts on that.
   */
  listUids(path: FolderPath): Promise<Uid[]>;
  /** The first maxBytes of the body text, without marking the message read. */
  peekBody(path: FolderPath, uid: Uid, maxBytes: number): Promise<string>;
  close(): Promise<void>;
}

/** The index, write side. A cache of the mailbox: every operation must survive wipe-and-reindex. */
export interface MailStore {
  folderState(accountId: AccountId, path: FolderPath): Promise<FolderSyncState | null>;
  saveFolderState(state: FolderSyncState): Promise<void>;
  /**
   * Adds or refreshes messages. A message's identity is fixed for its place
   * (account, folder, UIDVALIDITY, UID): callers never re-send a place with another identity.
   */
  upsertMessages(messages: IndexedMessage[]): Promise<void>;
  updateFlags(
    accountId: AccountId,
    path: FolderPath,
    uidValidity: UidValidity,
    changes: FetchedFlags[],
  ): Promise<number>;
  storedUids(accountId: AccountId, path: FolderPath, uidValidity: UidValidity): Promise<Uid[]>;
  removeMessages(accountId: AccountId, path: FolderPath, uidValidity: UidValidity, uids: Uid[]): Promise<number>;
  /** Drops everything indexed for a folder: used when UIDVALIDITY changes or the folder is gone. */
  removeFolder(accountId: AccountId, path: FolderPath): Promise<number>;
  knownFolders(accountId: AccountId): Promise<FolderPath[]>;
}

/** The index, read side for the dashboard. Narrow on purpose: no writes, no deletes. */
export interface BundleQuery {
  bundles(accountId: AccountId, dimension: BundleDimension, options?: BundleOptions): Promise<Bundle[]>;
  /** Messages counted once each, however many folders or labels they appear under. */
  messageCount(accountId: AccountId): Promise<number>;
}

export interface BundleOptions {
  limit?: number;
  /** "Now" in epoch seconds, for the age buckets. Defaults to the current time. */
  now?: number;
}
