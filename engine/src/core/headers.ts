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
 * This gates whether unsubscribe is offered, and parts of the header are chosen by the
 * sender (the envelope address, the signing identity), so it is parsed as RFC 8601
 * structure, not searched as text: comments are dropped, quoted strings are kept whole,
 * and only a `header.d` / `header.i` property of a `dkim=pass` result counts.
 *
 * Only the header the caller passes is read. The caller must pass the topmost one: the
 * receiving server adds its own on top, and anything below may have been written by the sender.
 */
export function dkimAligned(authenticationResults: string | null, fromDomain: string | null): boolean {
  if (!authenticationResults || !fromDomain) return false;
  const from = cleanDomain(fromDomain);
  if (!from) return false;
  for (const tokens of authResultMethods(authenticationResults)) {
    if (tokens[0]?.toLowerCase() !== "dkim=pass") continue;
    const property = (name: string) => tokens.slice(1).find((t) => t.toLowerCase().startsWith(`${name}=`))?.slice(name.length + 1);
    const d = property("header.d");
    const i = property("header.i");
    // header.i is "local@domain"; the local part may itself contain "@", so take the last one.
    const signer = d !== undefined ? cleanDomain(unquote(d)) : i !== undefined ? cleanDomain(i.slice(i.lastIndexOf("@") + 1)) : null;
    if (!signer) continue;
    if (signer === from || from.endsWith(`.${signer}`) || signer.endsWith(`.${from}`)) return true;
  }
  return false;
}

const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** A lower-cased domain of at least two labels, or null for anything else (never a prefix of it). */
function cleanDomain(value: string): string | null {
  const domain = unquote(value).toLowerCase().replace(/\.$/, "");
  return DOMAIN.test(domain) ? domain : null;
}

function unquote(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
}

/**
 * Authentication-Results split into its methods, each as whitespace-separated tokens with
 * "=" joined ("dkim = pass" becomes "dkim=pass"). Comments (nested parentheses) are removed
 * and a quoted string stays inside one token, so a ";" or a fake result hidden in either is
 * never read as structure.
 */
function authResultMethods(header: string): string[][] {
  const methods: string[][] = [];
  let tokens: string[] = [];
  let token = "";
  let depth = 0;
  let quoted = false;
  const endToken = () => {
    if (token !== "") tokens.push(token);
    token = "";
  };
  for (let n = 0; n < header.length; n++) {
    const ch = header[n] as string;
    if (quoted) {
      token += ch;
      if (ch === "\\" && n + 1 < header.length) token += header[++n];
      else if (ch === '"') quoted = false;
    } else if (depth > 0) {
      if (ch === "\\") n++;
      else if (ch === "(") depth++;
      else if (ch === ")") depth--;
    } else if (ch === "(") {
      depth = 1;
      endToken();
    } else if (ch === '"') {
      quoted = true;
      token += ch;
    } else if (ch === ";") {
      endToken();
      methods.push(tokens);
      tokens = [];
    } else if (/\s/.test(ch)) {
      endToken();
    } else {
      token += ch;
    }
  }
  endToken();
  methods.push(tokens);
  // An unterminated comment or quote means the header is malformed: trust none of it.
  if (depth > 0 || quoted) return [];
  return methods.map(joinEquals).filter((m) => m.length > 0);
}

/** "dkim", "=", "pass"  and  "dkim=", "pass"  both become "dkim=pass". */
function joinEquals(tokens: string[]): string[] {
  const out: string[] = [];
  for (const t of tokens) {
    const last = out[out.length - 1];
    if (last !== undefined && (t.startsWith("=") || last.endsWith("="))) out[out.length - 1] = last + t;
    else out.push(t);
  }
  return out;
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
