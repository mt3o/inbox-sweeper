// Pure parsing of the few headers the index keeps. No I/O.
import type { FetchedMessage, GmailMessageId, UnsubscribeMethods } from "./types.ts";

/** Splits a raw header block into lower-cased names and unfolded values, in the order received. */
export function parseHeaderBlock(raw: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const unfolded = raw.replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    const list = out.get(name);
    if (list) list.push(value);
    else out.set(name, [value]);
  }
  return out;
}

export function domainOf(address: string | null): string | null {
  if (!address) return null;
  const at = address.lastIndexOf("@");
  if (at < 0 || at === address.length - 1) return null;
  return address.slice(at + 1).toLowerCase();
}

const REPLY_PREFIX = /^\s*((re|fwd?|aw|wg|odp|pd|sv|vs)(\[\d+\])?\s*:\s*)+/i;

/**
 * A subject reduced to what a series has in common: reply prefixes dropped, digit runs
 * replaced by "#", whitespace collapsed, lower-cased. "Re: Digest #12" and "Digest #13" match.
 */
export function normaliseSubject(subject: string | null): string | null {
  if (subject === null) return null;
  const s = subject.replace(REPLY_PREFIX, "").replace(/\d+/g, "#").replace(/\s+/g, " ").trim().toLowerCase();
  return s === "" ? null : s;
}

/** "Shop Weekly <shop.list.example>" and "<shop.list.example>" are the same list. */
export function normaliseListId(listId: string | null): string | null {
  if (!listId) return null;
  const inner = /<([^>]+)>/.exec(listId)?.[1] ?? listId;
  const key = inner.trim().toLowerCase();
  return key === "" ? null : key;
}

export function parseUnsubscribe(listUnsubscribe: string | null, listUnsubscribePost: string | null): UnsubscribeMethods {
  const targets = [...(listUnsubscribe ?? "").matchAll(/<([^>]+)>/g)].map((m) => (m[1] ?? "").trim().toLowerCase());
  const https = targets.some((t) => t.startsWith("https://"));
  const postsOneClick = /(^|[\s;,])list-unsubscribe=one-click\s*$/i.test((listUnsubscribePost ?? "").trim());
  return {
    oneClick: https && postsOneClick,
    web: targets.some((t) => t.startsWith("https://") || t.startsWith("http://")),
    mailto: targets.some((t) => t.startsWith("mailto:")),
  };
}

/**
 * True when Authentication-Results reports dkim=pass for a signing domain aligned with the
 * From domain (same domain, or one a subdomain of the other: "relaxed" alignment without a
 * public-suffix list).
 *
 * Only the header the caller passes is read. The caller must pass the topmost one: the
 * receiving server adds its own on top, and anything below may have been written by the sender.
 */
export function dkimAligned(authenticationResults: string | null, fromDomain: string | null): boolean {
  if (!authenticationResults || !fromDomain) return false;
  const from = fromDomain.toLowerCase();
  for (const method of authenticationResults.split(";")) {
    if (!/^\s*dkim\s*=\s*pass\b/i.test(method)) continue;
    const d = /\bheader\.d\s*=\s*"?([a-z0-9.-]+)"?/i.exec(method)?.[1] ?? /\bheader\.i\s*=\s*"?[^@\s;"]*@([a-z0-9.-]+)"?/i.exec(method)?.[1];
    if (!d) continue;
    const signer = d.toLowerCase();
    if (signer === from || from.endsWith(`.${signer}`) || signer.endsWith(`.${from}`)) return true;
  }
  return false;
}

/**
 * One key per real message. Gmail shows a message under every label as a separate
 * folder entry with the same X-GM-MSGID, so that is the key there. Elsewhere a message
 * is its place in a folder; Message-Id is too unreliable to be the key on its own.
 */
export function identityKey(
  gmailMessageId: GmailMessageId | null,
  folder: string,
  uidValidity: string,
  uid: number,
): string {
  return gmailMessageId ? `gm:${gmailMessageId}` : `uid:${folder}:${uidValidity}:${uid}`;
}

export function isSeen(m: Pick<FetchedMessage, "flags">): boolean {
  return m.flags.includes("\\Seen");
}
