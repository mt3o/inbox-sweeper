// Domain types. Distinct ("branded") types instead of bare strings and numbers,
// so a Uid can't be passed where a UidValidity is expected.

declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

export type AccountId = Brand<string, "AccountId">;
export type FolderPath = Brand<string, "FolderPath">;
export type Uid = Brand<number, "Uid">;
/** UIDVALIDITY is a 32-bit unsigned number, kept as a string so it never loses precision. */
export type UidValidity = Brand<string, "UidValidity">;
/** CONDSTORE mod-sequence: 63-bit, kept as a decimal string. */
export type ModSeq = Brand<string, "ModSeq">;
/** Gmail X-GM-MSGID: 64-bit, kept as a decimal string. */
export type GmailMessageId = Brand<string, "GmailMessageId">;
/** The value a bundle groups on: an address, a domain, a List-Id, a bucket name… */
export type BundleKey = Brand<string, "BundleKey">;

export const AccountId = (v: string) => v as AccountId;
export const FolderPath = (v: string) => v as FolderPath;
export const Uid = (v: number) => v as Uid;
export const UidValidity = (v: bigint | number | string) => String(v) as UidValidity;
export const ModSeq = (v: bigint | number | string) => String(v) as ModSeq;
export const GmailMessageId = (v: string) => v as GmailMessageId;
export const BundleKey = (v: string) => v as BundleKey;

export interface FolderInfo {
  path: FolderPath;
  /** "\\Inbox", "\\All", "\\Trash", "\\Junk", … when the server says so. */
  specialUse: string | null;
  /** False for containers that can't hold mail (\Noselect). */
  selectable: boolean;
}

export interface FolderStatus {
  path: FolderPath;
  uidValidity: UidValidity;
  uidNext: number;
  messages: number;
  /** Null when the server has no CONDSTORE, or none for this folder. */
  highestModSeq: ModSeq | null;
}

/** What the indexer reads from the server for one message: envelope and a few headers, never the body. */
export interface FetchedMessage {
  uid: Uid;
  messageId: string | null;
  gmailMessageId: GmailMessageId | null;
  fromAddress: string | null;
  fromName: string | null;
  subject: string | null;
  /** The Date header, epoch seconds. Null when missing or unparseable. */
  date: number | null;
  /** When the server received it, epoch seconds. */
  internalDate: number | null;
  size: number;
  flags: string[];
  listId: string | null;
  listUnsubscribe: string | null;
  listUnsubscribePost: string | null;
  authenticationResults: string | null;
}

export interface FetchedFlags {
  uid: Uid;
  flags: string[];
}

/** A message as the index stores it: what was fetched, plus where it lives and what we derived. */
export interface IndexedMessage extends FetchedMessage {
  accountId: AccountId;
  folder: FolderPath;
  uidValidity: UidValidity;
  /** One per real message. See identityKey(). */
  identity: string;
  fromDomain: string | null;
  subjectNormalised: string | null;
  /** List-Id reduced to the id inside the angle brackets, lower-cased. */
  listKey: string | null;
  unsubscribe: UnsubscribeMethods;
  /** True when Authentication-Results reports a DKIM pass aligned with the From domain. */
  dkimAligned: boolean;
}

export interface UnsubscribeMethods {
  /** RFC 8058: an HTTPS URL plus List-Unsubscribe-Post: List-Unsubscribe=One-Click. */
  oneClick: boolean;
  /** An http(s) link to open in the browser. */
  web: boolean;
  /** A mailto: address, handed to the user's mail client. The app never sends mail. */
  mailto: boolean;
}

/** Where the indexer got to in a folder, so the next pass only fetches what changed. */
export interface FolderSyncState {
  accountId: AccountId;
  path: FolderPath;
  uidValidity: UidValidity;
  uidNext: number;
  highestModSeq: ModSeq | null;
}

export type BundleDimension = "sender" | "domain" | "subject" | "list" | "size" | "age";

export interface Bundle {
  dimension: BundleDimension;
  key: BundleKey;
  count: number;
  totalSize: number;
  /** Unread messages divided by all messages, 0 to 1. */
  unreadShare: number;
}

export interface IndexFolderResult {
  folder: FolderPath;
  mode: "full" | "incremental" | "unchanged" | "failed";
  added: number;
  removed: number;
  flagsUpdated: number;
  /** Set when mode is "failed": this folder was skipped, the others were still indexed. */
  error?: SourceError;
}

/** Errors as values at the edge: adapters turn library failures into these. */
export type SourceErrorKind = "auth" | "network" | "protocol" | "not-found";

export class SourceError extends Error {
  constructor(
    readonly kind: SourceErrorKind,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "SourceError";
  }
}
