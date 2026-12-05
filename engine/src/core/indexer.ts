// The indexer: reads envelopes and headers from a MessageSource and keeps the MailStore
// in step with it. Core logic: it knows nothing about IMAP libraries or SQLite.
import { dkimAligned, domainOf, identityKey, normaliseListId, normaliseSubject, parseUnsubscribe } from "./headers.ts";
import type { MailStore, MessageSource } from "./ports.ts";
import type {
  AccountId,
  FetchedFlags,
  FetchedMessage,
  FolderInfo,
  FolderPath,
  IndexedMessage,
  IndexFolderResult,
  ModSeq,
  UidValidity,
} from "./types.ts";

export interface IndexerOptions {
  /** How many messages to write per store call (one transaction each). */
  batchSize?: number;
  /** Which folders to index. Defaults to every selectable folder. */
  folderFilter?: (folder: FolderInfo) => boolean;
  onProgress?: (folder: FolderPath, indexedSoFar: number) => void;
}

export class Indexer {
  private readonly batchSize: number;

  constructor(
    private readonly source: MessageSource,
    private readonly store: MailStore,
    private readonly options: IndexerOptions = {},
  ) {
    this.batchSize = options.batchSize ?? 5000;
  }

  async indexAccount(accountId: AccountId): Promise<IndexFolderResult[]> {
    const filter = this.options.folderFilter ?? (() => true);
    const folders = (await this.source.listFolders()).filter((f) => f.selectable && filter(f));
    const results: IndexFolderResult[] = [];
    for (const folder of folders) results.push(await this.indexFolder(accountId, folder.path));

    // Folders we indexed before that are gone, or no longer selected.
    const current = new Set<string>(folders.map((f) => f.path));
    for (const known of await this.store.knownFolders(accountId)) {
      if (current.has(known)) continue;
      const removed = await this.store.removeFolder(accountId, known);
      results.push({ folder: known, mode: "full", added: 0, removed, flagsUpdated: 0 });
    }
    return results;
  }

  /**
   * Incremental by default:
   *  - UIDVALIDITY changed: the stored UIDs are void, so drop the folder and index it again.
   *  - Otherwise fetch only UIDs from the saved UIDNEXT upwards.
   *  - Flags of older messages are always resynced; with CONDSTORE only those changed since
   *    the saved mod-sequence are fetched.
   *  - Gone messages are found by comparing the server's UID list with the stored one.
   * Every step is safe to repeat, so a pass that dies half-way is simply run again.
   */
  async indexFolder(accountId: AccountId, path: FolderPath): Promise<IndexFolderResult> {
    const status = await this.source.folderStatus(path);
    let previous = await this.store.folderState(accountId, path);
    let removed = 0;

    if (previous && previous.uidValidity !== status.uidValidity) {
      removed += await this.store.removeFolder(accountId, path);
      previous = null;
    }

    if (previous) {
      const stored = await this.store.storedUids(accountId, path, status.uidValidity);
      const nothingChanged =
        previous.uidNext === status.uidNext &&
        previous.highestModSeq !== null &&
        previous.highestModSeq === status.highestModSeq &&
        stored.length === status.messages;
      if (nothingChanged) return { folder: path, mode: "unchanged", added: 0, removed: 0, flagsUpdated: 0 };
    }

    const fromUid = previous ? previous.uidNext : 1;
    const added = await this.fetchNew(accountId, path, status.uidValidity, fromUid);

    let flagsUpdated = 0;
    if (previous) {
      flagsUpdated = await this.resyncFlags(accountId, path, status.uidValidity, previous.uidNext, previous.highestModSeq);
      removed += await this.removeGone(accountId, path, status.uidValidity);
    }

    await this.store.saveFolderState({
      accountId,
      path,
      uidValidity: status.uidValidity,
      uidNext: status.uidNext,
      highestModSeq: status.highestModSeq,
    });
    return { folder: path, mode: previous ? "incremental" : "full", added, removed, flagsUpdated };
  }

  private async fetchNew(accountId: AccountId, path: FolderPath, uidValidity: UidValidity, fromUid: number): Promise<number> {
    let batch: IndexedMessage[] = [];
    let added = 0;
    for await (const m of this.source.fetchHeaders(path, fromUid)) {
      // "UID FETCH n:*" always returns the newest message, even when its UID is below n.
      if (m.uid < fromUid) continue;
      batch.push(toIndexed(m, accountId, path, uidValidity));
      if (batch.length >= this.batchSize) {
        await this.store.upsertMessages(batch);
        added += batch.length;
        batch = [];
        this.options.onProgress?.(path, added);
      }
    }
    if (batch.length > 0) {
      await this.store.upsertMessages(batch);
      added += batch.length;
      this.options.onProgress?.(path, added);
    }
    return added;
  }

  private async resyncFlags(
    accountId: AccountId,
    path: FolderPath,
    uidValidity: UidValidity,
    belowUid: number,
    changedSince: ModSeq | null,
  ): Promise<number> {
    if (belowUid <= 1) return 0;
    let batch: FetchedFlags[] = [];
    let updated = 0;
    for await (const f of this.source.fetchFlags(path, belowUid, changedSince)) {
      batch.push(f);
      if (batch.length >= this.batchSize) {
        updated += await this.store.updateFlags(accountId, path, uidValidity, batch);
        batch = [];
      }
    }
    if (batch.length > 0) updated += await this.store.updateFlags(accountId, path, uidValidity, batch);
    return updated;
  }

  private async removeGone(accountId: AccountId, path: FolderPath, uidValidity: UidValidity): Promise<number> {
    const onServer = new Set<number>(await this.source.listUids(path));
    const gone = (await this.store.storedUids(accountId, path, uidValidity)).filter((uid) => !onServer.has(uid));
    return gone.length === 0 ? 0 : this.store.removeMessages(accountId, path, uidValidity, gone);
  }
}

export function toIndexed(m: FetchedMessage, accountId: AccountId, folder: FolderPath, uidValidity: UidValidity): IndexedMessage {
  const fromDomain = domainOf(m.fromAddress);
  return {
    ...m,
    accountId,
    folder,
    uidValidity,
    identity: identityKey(m.gmailMessageId, folder, uidValidity, m.uid),
    fromDomain,
    subjectNormalised: normaliseSubject(m.subject),
    listKey: normaliseListId(m.listId),
    unsubscribe: parseUnsubscribe(m.listUnsubscribe, m.listUnsubscribePost),
    dkimAligned: dkimAligned(m.authenticationResults, fromDomain),
  };
}

/** Unsubscribe is offered only to senders that pass aligned DKIM; otherwise the app suggests Block. */
export function unsubscribeOffered(m: Pick<IndexedMessage, "unsubscribe" | "dkimAligned">): boolean {
  return m.dkimAligned && (m.unsubscribe.oneClick || m.unsubscribe.web || m.unsubscribe.mailto);
}
