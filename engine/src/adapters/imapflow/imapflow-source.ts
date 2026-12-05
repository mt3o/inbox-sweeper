// Adapter: MessageSource over ImapFlow. The only file that imports imapflow.
import { ImapFlow } from "imapflow";
import type { FetchMessageObject, MessageStructureObject } from "imapflow";
import { convert } from "html-to-text";
import iconv from "iconv-lite";
import { parseHeaderBlock } from "../../core/headers.ts";
import type { MessageSource } from "../../core/ports.ts";
import {
  FolderPath,
  GmailMessageId,
  ModSeq,
  SourceError,
  Uid,
  UidValidity,
  type FetchedFlags,
  type FetchedMessage,
  type FolderInfo,
  type FolderStatus,
} from "../../core/types.ts";

export interface ImapAccount {
  host: string;
  port: number;
  user: string;
  password: string;
}

const INDEX_HEADERS = ["list-id", "list-unsubscribe", "list-unsubscribe-post", "authentication-results"];

export class ImapFlowSource implements MessageSource {
  /** Only Gmail's X-GM-MSGID is a cross-folder identity; RFC 8474 EMAILID elsewhere is not treated as one. */
  private readonly gmail: boolean;

  private constructor(private readonly client: ImapFlow) {
    this.gmail = client.capabilities.has("X-GM-EXT-1");
  }

  static async connect(account: ImapAccount): Promise<ImapFlowSource> {
    const client = new ImapFlow({
      host: account.host,
      port: account.port,
      secure: true,
      auth: { user: account.user, pass: account.password },
      logger: false,
      disableAutoIdle: true,
    });
    // Without a listener a dropped connection becomes an uncaught 'error' event.
    client.on("error", () => {});
    try {
      await client.connect();
    } catch (cause) {
      throw toSourceError(cause, `could not connect to ${account.host}`);
    }
    return new ImapFlowSource(client);
  }

  async capabilities(): Promise<ReadonlySet<string>> {
    return new Set([...this.client.capabilities.keys()].map((c) => c.toUpperCase()));
  }

  async listFolders(): Promise<FolderInfo[]> {
    const list = await this.guard("list folders", () => this.client.list());
    return list.map((f) => ({
      path: FolderPath(f.path),
      specialUse: f.specialUse ?? null,
      selectable: !f.flags.has("\\Noselect") && !f.flags.has("\\NonExistent"),
    }));
  }

  async folderStatus(path: FolderPath): Promise<FolderStatus> {
    const wantModSeq = this.client.capabilities.has("CONDSTORE");
    const status = await this.guard(`status of ${path}`, () =>
      this.client.status(path, { messages: true, uidNext: true, uidValidity: true, highestModseq: wantModSeq }),
    );
    // ImapFlow answers false for any failure here, a dropped connection included.
    if (!status || status.uidValidity === undefined || status.uidNext === undefined || status.messages === undefined) {
      throw new SourceError(this.client.usable ? "protocol" : "network", `no status for folder ${path}`);
    }
    return {
      path,
      uidValidity: UidValidity(status.uidValidity),
      uidNext: status.uidNext,
      messages: status.messages,
      highestModSeq: status.highestModseq === undefined ? null : ModSeq(status.highestModseq),
    };
  }

  async *fetchHeaders(path: FolderPath, fromUid: number): AsyncIterable<FetchedMessage> {
    const lock = await this.lock(path);
    try {
      if (this.selectedIsEmpty()) return;
      const query = { uid: true, envelope: true, flags: true, size: true, internalDate: true, headers: INDEX_HEADERS };
      for await (const m of this.client.fetch(`${fromUid}:*`, query, { uid: true })) yield toFetched(m, this.gmail);
    } catch (cause) {
      throw toSourceError(cause, `fetching headers from ${path}`);
    } finally {
      lock.release();
    }
  }

  async *fetchFlags(path: FolderPath, belowUid: number, changedSince: ModSeq | null): AsyncIterable<FetchedFlags> {
    if (belowUid <= 1) return;
    const lock = await this.lock(path);
    try {
      if (this.selectedIsEmpty()) return;
      const options = changedSince === null ? { uid: true } : { uid: true, changedSince: BigInt(changedSince) };
      for await (const m of this.client.fetch(`1:${belowUid - 1}`, { uid: true, flags: true }, options)) {
        yield { uid: Uid(m.uid), flags: [...(m.flags ?? [])].sort() };
      }
    } catch (cause) {
      throw toSourceError(cause, `fetching flags from ${path}`);
    } finally {
      lock.release();
    }
  }

  async listUids(path: FolderPath): Promise<Uid[]> {
    const lock = await this.lock(path);
    try {
      if (this.selectedIsEmpty()) return [];
      // ImapFlow answers false when the server refuses the search. That is not "no messages":
      // the indexer removes whatever is missing from this list.
      const uids = await this.client.search({ all: true }, { uid: true });
      if (!Array.isArray(uids)) throw new SourceError(this.client.usable ? "protocol" : "network", `the server did not answer the search in ${path}`);
      return uids.map(Uid);
    } catch (cause) {
      throw toSourceError(cause, `listing UIDs of ${path}`);
    } finally {
      lock.release();
    }
  }

  /**
   * The start of the message's text, as plain text. Uses BODY.PEEK, which never sets \Seen,
   * and the folder is opened read-only as well.
   */
  async peekBody(path: FolderPath, uid: Uid, maxBytes: number): Promise<string> {
    const lock = await this.lock(path);
    try {
      const head = await this.client.fetchOne(String(uid), { uid: true, bodyStructure: true }, { uid: true });
      if (!head || !head.bodyStructure) throw new SourceError("not-found", `message ${uid} not in ${path}`);
      const part = pickTextPart(head.bodyStructure);
      if (!part) return "";
      const key = part.part ?? "1";
      const got = await this.client.fetchOne(String(uid), { uid: true, bodyParts: [{ key, start: 0, maxLength: maxBytes }] }, { uid: true });
      const raw = got ? [...(got.bodyParts?.values() ?? [])][0] : undefined;
      if (!raw) return "";
      const text = decodePart(raw, part);
      return part.type.toLowerCase() === "text/html" ? convert(text, { wordwrap: false }) : text;
    } catch (cause) {
      throw toSourceError(cause, `peeking at message ${uid} in ${path}`);
    } finally {
      lock.release();
    }
  }

  async close(): Promise<void> {
    try {
      await this.client.logout();
    } catch {
      this.client.close();
    }
  }

  private lock(path: FolderPath) {
    return this.guard(`open ${path}`, () => this.client.getMailboxLock(path, { readOnly: true }));
  }

  private selectedIsEmpty(): boolean {
    return this.client.mailbox === false || this.client.mailbox.exists === 0;
  }

  private async guard<T>(what: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (cause) {
      throw toSourceError(cause, what);
    }
  }
}

function toFetched(m: FetchMessageObject, gmail: boolean): FetchedMessage {
  const from = m.envelope?.from?.[0];
  const headers = parseHeaderBlock(m.headers?.toString("utf8") ?? "");
  const first = (name: string) => headers.get(name)?.[0] ?? null;
  return {
    uid: Uid(m.uid),
    messageId: m.envelope?.messageId ?? null,
    gmailMessageId: gmail && m.emailId ? GmailMessageId(m.emailId) : null,
    fromAddress: from?.address ? from.address.toLowerCase() : null,
    fromName: from?.name ? from.name : null,
    subject: m.envelope?.subject ?? null,
    date: toEpoch(m.envelope?.date),
    internalDate: toEpoch(m.internalDate),
    size: m.size ?? 0,
    flags: [...(m.flags ?? [])].sort(),
    listId: first("list-id"),
    listUnsubscribe: first("list-unsubscribe"),
    listUnsubscribePost: first("list-unsubscribe-post"),
    // Topmost only: the receiving server adds its own on top; lower ones may be forged.
    authenticationResults: first("authentication-results"),
  };
}

function toEpoch(value: Date | string | undefined): number | null {
  if (value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function pickTextPart(root: MessageStructureObject): MessageStructureObject | null {
  const parts: MessageStructureObject[] = [];
  const walk = (node: MessageStructureObject) => {
    if (node.childNodes && node.childNodes.length > 0) node.childNodes.forEach(walk);
    else if (node.disposition?.toLowerCase() !== "attachment") parts.push(node);
  };
  walk(root);
  return (
    parts.find((p) => p.type.toLowerCase() === "text/plain") ?? parts.find((p) => p.type.toLowerCase() === "text/html") ?? null
  );
}

function decodePart(raw: Buffer, part: MessageStructureObject): string {
  const encoding = (part.encoding ?? "7bit").toLowerCase();
  let bytes: Uint8Array = raw;
  if (encoding === "base64") {
    // A partial fetch can cut a base64 group in half: drop the incomplete tail.
    const clean = raw.toString("ascii").replace(/[^A-Za-z0-9+/]/g, "");
    bytes = Buffer.from(clean.slice(0, clean.length - (clean.length % 4)), "base64");
  } else if (encoding === "quoted-printable") {
    const text = raw.toString("latin1").replace(/=\r?\n/g, "").replace(/=[0-9A-Fa-f]?$/, "");
    bytes = Buffer.from(text.replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))), "latin1");
  }
  // iconv-lite, because Bun's TextDecoder lacks the legacy charsets old mail is full of
  // (iso-8859-2, windows-1250, koi8-r).
  const charset = part.parameters?.charset ?? "utf-8";
  const text = iconv.decode(Buffer.from(bytes), iconv.encodingExists(charset) ? charset : "utf-8");
  // The byte limit can cut the last character in half.
  return text.replace(/\uFFFD+$/, "");
}

function toSourceError(cause: unknown, what: string): SourceError {
  if (cause instanceof SourceError) return cause;
  const e = cause as { authenticationFailed?: boolean; code?: string; responseStatus?: string; message?: string };
  const detail = e?.message ?? String(cause);
  if (e?.authenticationFailed) return new SourceError("auth", `${what}: sign-in was refused`, { cause });
  if (e?.code === "NotFound") return new SourceError("not-found", `${what}: ${detail}`, { cause });
  if (e?.responseStatus === "NO" || e?.responseStatus === "BAD") return new SourceError("protocol", `${what}: ${detail}`, { cause });
  if (typeof e?.code === "string" && /^(E[A-Za-z_]+|ERR_.*|NoConnection|ClosedAfterConnect.*|.*Timeout.*)$/.test(e.code)) {
    return new SourceError("network", `${what}: ${detail}`, { cause });
  }
  return new SourceError("protocol", `${what}: ${detail}`, { cause });
}
