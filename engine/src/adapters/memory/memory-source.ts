// Adapter: an in-memory mailbox behind the MessageSource port. For tests and, later,
// the Playwright fixture. It honours the same contract as the ImapFlow adapter.
import type { MessageSource } from "../../core/ports.ts";
import {
  FolderPath,
  ModSeq,
  SourceError,
  Uid,
  UidValidity,
  type FetchedFlags,
  type FetchedMessage,
  type FolderInfo,
  type FolderStatus,
} from "../../core/types.ts";

interface MemoryMessage extends FetchedMessage {
  modSeq: number;
  body: string;
}

interface MemoryFolder {
  uidValidity: number;
  uidNext: number;
  messages: Map<number, MemoryMessage>;
  highestModSeq: number;
}

export type NewMessage = Partial<Omit<FetchedMessage, "uid">> & { body?: string };

export class MemorySource implements MessageSource {
  private readonly folders = new Map<string, MemoryFolder>();
  /** Counts fetchHeaders/fetchFlags results handed out, so tests can prove a pass was incremental. */
  readonly served = { headers: 0, flags: 0 };
  private failing: { operation: "listUids" | "folderStatus" | "fetchHeaders"; path: string; after: number } | null = null;

  constructor(private readonly options: { condstore?: boolean } = {}) {}

  addFolder(path: string, uidValidity = 1): void {
    this.folders.set(path, { uidValidity, uidNext: 1, messages: new Map(), highestModSeq: 1 });
  }

  deleteFolder(path: string): void {
    this.folders.delete(path);
  }

  append(path: string, message: NewMessage = {}): Uid {
    const f = this.folder(path);
    const uid = f.uidNext++;
    f.messages.set(uid, {
      messageId: `<${path}-${uid}@memory.example>`,
      gmailMessageId: null,
      fromAddress: "someone@memory.example",
      fromName: null,
      subject: `Message ${uid}`,
      date: 1_700_000_000 + uid,
      internalDate: 1_700_000_000 + uid,
      size: 1000,
      listId: null,
      listUnsubscribe: null,
      listUnsubscribePost: null,
      authenticationResults: null,
      body: "",
      ...message,
      flags: [...(message.flags ?? [])].sort(),
      uid: Uid(uid),
      modSeq: ++f.highestModSeq,
    });
    return Uid(uid);
  }

  /**
   * Makes the next call of an operation on a folder fail the way a real server can.
   * For fetchHeaders, `after` messages are served first: a connection lost mid-fetch.
   */
  failNext(operation: "listUids" | "folderStatus" | "fetchHeaders", path: string, after = 0): void {
    this.failing = { operation, path, after };
  }

  private failIfAsked(operation: "listUids" | "folderStatus" | "fetchHeaders", path: string): void {
    if (this.failing?.operation !== operation || this.failing.path !== path) return;
    this.failing = null;
    throw new SourceError("network", `${operation} on ${path} failed`);
  }

  setFlags(path: string, uid: number, flags: string[]): void {
    const f = this.folder(path);
    const m = f.messages.get(uid);
    if (!m) throw new SourceError("not-found", `no message ${uid} in ${path}`);
    m.flags = [...flags].sort();
    m.modSeq = ++f.highestModSeq;
  }

  expunge(path: string, uid: number): void {
    const f = this.folder(path);
    // No mod-sequence bump: without QRESYNC a server need not record an expunge in
    // HIGHESTMODSEQ, so the indexer has to notice from the message count.
    f.messages.delete(uid);
  }

  /** What a server does when it loses its UID numbering: new UIDVALIDITY, UIDs start again. */
  resetUidValidity(path: string): void {
    const f = this.folder(path);
    const old = [...f.messages.values()];
    f.uidValidity++;
    f.uidNext = 1;
    f.messages = new Map();
    for (const m of old) {
      const uid = f.uidNext++;
      f.messages.set(uid, { ...m, uid: Uid(uid) });
    }
  }

  async capabilities(): Promise<ReadonlySet<string>> {
    return new Set(this.options.condstore ? ["IMAP4REV1", "CONDSTORE"] : ["IMAP4REV1"]);
  }

  async listFolders(): Promise<FolderInfo[]> {
    return [...this.folders.keys()].map((path) => ({
      path: FolderPath(path),
      specialUse: path === "INBOX" ? "\\Inbox" : null,
      selectable: true,
    }));
  }

  async folderStatus(path: FolderPath): Promise<FolderStatus> {
    this.failIfAsked("folderStatus", path);
    const f = this.folder(path);
    return {
      path,
      uidValidity: UidValidity(f.uidValidity),
      uidNext: f.uidNext,
      messages: f.messages.size,
      highestModSeq: this.options.condstore ? ModSeq(f.highestModSeq) : null,
    };
  }

  async *fetchHeaders(path: FolderPath, fromUid: number): AsyncIterable<FetchedMessage> {
    const all = [...this.folder(path).messages.values()].sort((a, b) => a.uid - b.uid);
    const wanted = all.filter((m) => m.uid >= fromUid);
    // Like IMAP "n:*": the newest message comes back even when its UID is below n.
    const last = all[all.length - 1];
    if (wanted.length === 0 && last) wanted.push(last);
    let servedNow = 0;
    for (const m of wanted) {
      if (this.failing?.operation === "fetchHeaders" && servedNow++ >= this.failing.after) this.failIfAsked("fetchHeaders", path);
      this.served.headers++;
      const { modSeq: _modSeq, body: _body, ...fetched } = m;
      yield { ...fetched, flags: [...fetched.flags] };
    }
  }

  async *fetchFlags(path: FolderPath, belowUid: number, changedSince: ModSeq | null): AsyncIterable<FetchedFlags> {
    const since = this.options.condstore && changedSince !== null ? Number(changedSince) : null;
    for (const m of this.folder(path).messages.values()) {
      if (m.uid >= belowUid) continue;
      if (since !== null && m.modSeq <= since) continue;
      this.served.flags++;
      yield { uid: m.uid, flags: [...m.flags] };
    }
  }

  async listUids(path: FolderPath): Promise<Uid[]> {
    this.failIfAsked("listUids", path);
    return [...this.folder(path).messages.keys()].sort((a, b) => a - b).map(Uid);
  }

  async peekBody(path: FolderPath, uid: Uid, maxBytes: number): Promise<string> {
    const m = this.folder(path).messages.get(uid);
    if (!m) throw new SourceError("not-found", `message ${uid} not in ${path}`);
    return m.body.slice(0, maxBytes);
  }

  async close(): Promise<void> {}

  private folder(path: string): MemoryFolder {
    const f = this.folders.get(path);
    if (!f) throw new SourceError("not-found", `no folder ${path}`);
    return f;
  }
}
