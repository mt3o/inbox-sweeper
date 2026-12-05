#!/usr/bin/env bun
// Smoke test for doc 05, task 1: does ImapFlow run clean under Bun, against a plain IMAP
// server and against Gmail? Prints counts and yes/no answers only, never mail contents.
//
//   bun --env-file=../.env run scripts/smoke.ts
//
// Reads TEST_IMAP_HOST/PORT/USER/PASS and TEST_GMAIL_USER/TEST_GMAIL_APP_PASSWORD.
// Read-only, with one exception spelled out in gmailPeekLeavesUnseen().
import { lookup } from "node:dns/promises";
import { ImapFlow } from "imapflow";
import { ImapFlowSource } from "../src/adapters/imapflow/imapflow-source.ts";
import { FolderPath, Uid } from "../src/core/types.ts";

const CAPS = ["X-GM-EXT-1", "CONDSTORE", "QRESYNC", "MOVE", "UIDPLUS", "PREVIEW", "IDLE", "ENABLE", "OBJECTID", "SPECIAL-USE"];
const results: Record<string, unknown> = { bun: Bun.version };

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

function client(host: string, port: number, user: string, pass: string, extra: Record<string, unknown> = {}) {
  const c = new ImapFlow({ host, port, secure: port === 993, auth: { user, pass }, logger: false, disableAutoIdle: true, ...extra });
  c.on("error", () => {});
  return c;
}

async function basics(c: ImapFlow) {
  const folders = await c.list();
  const lock = await c.getMailboxLock("INBOX", { readOnly: true });
  try {
    const exists = c.mailbox ? c.mailbox.exists : 0;
    const from = Math.max(1, exists - 4);
    const envelopes = exists === 0 ? [] : await c.fetchAll(`${from}:*`, { envelope: true, uid: true, size: true });
    return {
      capabilities: CAPS.filter((cap) => c.capabilities.has(cap)),
      folders: folders.length,
      specialUse: folders.map((f) => f.specialUse).filter(Boolean).sort(),
      inboxMessages: exists,
      envelopesFetched: envelopes.length,
      envelopesComplete: envelopes.every((m) => m.envelope !== undefined && m.uid > 0 && (m.size ?? 0) > 0),
    };
  } finally {
    lock.release();
  }
}

async function plainImap() {
  const [host, port, user, pass] = [need("TEST_IMAP_HOST"), Number(process.env.TEST_IMAP_PORT ?? 993), need("TEST_IMAP_USER"), need("TEST_IMAP_PASS")];
  const c = client(host, port, user, pass);
  await c.connect();
  const out: Record<string, unknown> = await basics(c);
  await c.logout();

  // Our adapter's preview peek, on a read-write-capable account, must not mark mail read.
  const source = await ImapFlowSource.connect({ host, port, user, password: pass });
  const inbox = FolderPath("INBOX");
  let unseenBefore: number[] = [];
  const probe = client(host, port, user, pass);
  await probe.connect();
  let lock = await probe.getMailboxLock("INBOX", { readOnly: true });
  unseenBefore = ((await probe.search({ seen: false }, { uid: true })) || []).slice(0, 3);
  lock.release();
  const previews = [];
  for (const uid of unseenBefore) previews.push(await source.peekBody(inbox, Uid(uid), 4096));
  lock = await probe.getMailboxLock("INBOX", { readOnly: true });
  const stillUnseen = new Set((await probe.search({ seen: false }, { uid: true })) || []);
  lock.release();
  await probe.logout();
  await source.close();
  out.adapterPeek = {
    messagesPeeked: unseenBefore.length,
    allReturnedText: previews.every((p) => p.length > 0),
    longestPreviewChars: Math.max(0, ...previews.map((p) => p.length)),
    stillUnseen: unseenBefore.every((uid) => stillUnseen.has(uid)),
  };
  return out;
}

/** The known Bun caveat: STARTTLS to a bare IP address. Tried with and without a servername. */
async function starttlsByIp() {
  const [host, user, pass] = [need("TEST_IMAP_HOST"), need("TEST_IMAP_USER"), need("TEST_IMAP_PASS")];
  const { address } = await lookup(host, { family: 4 });
  const attempt = async (label: string, tls: Record<string, unknown> | undefined) => {
    const c = client(address, 143, user, pass, tls ? { tls } : {});
    try {
      await c.connect();
      const secured = Boolean((c as unknown as { secureConnection?: boolean }).secureConnection);
      await c.logout();
      return { [label]: secured ? "connected over STARTTLS" : "connected" };
    } catch (e) {
      c.close();
      const err = e as { code?: string; message?: string };
      return { [label]: `failed: ${err.code ?? ""} ${err.message ?? e}`.trim().slice(0, 160) };
    }
  };
  return {
    ...(await attempt("ipWithoutServername", undefined)),
    ...(await attempt("ipWithServername", { servername: host })),
  };
}

async function gmail() {
  const [user, pass] = [need("TEST_GMAIL_USER"), need("TEST_GMAIL_APP_PASSWORD").replaceAll(" ", "")];
  const c = client("imap.gmail.com", 993, user, pass);
  await c.connect();
  const out: Record<string, unknown> = await basics(c);
  out.advertisesXGmExt1 = c.capabilities.has("X-GM-EXT-1");

  // Is X-GM-MSGID the same for one message seen under two labels (INBOX and All Mail)?
  const all = (await c.list()).find((f) => f.specialUse === "\\All");
  let lock = await c.getMailboxLock("INBOX", { readOnly: true });
  const exists = c.mailbox ? c.mailbox.exists : 0;
  const sample = exists === 0 ? [] : await c.fetchAll(`${Math.max(1, exists - 19)}:*`, { envelope: true, uid: true });
  lock.release();
  const inboxIds = new Map(sample.filter((m) => m.emailId && m.envelope?.messageId).map((m) => [m.emailId as string, m.envelope?.messageId as string]));
  let matched = 0;
  let missing = 0;
  let mismatched = 0;
  if (all) {
    lock = await c.getMailboxLock(all.path, { readOnly: true });
    for (const [emailId, messageId] of inboxIds) {
      const uids = (await c.search({ emailId }, { uid: true })) || [];
      if (uids.length !== 1) { missing++; continue; }
      const m = await c.fetchOne(String(uids[0]), { envelope: true, uid: true }, { uid: true });
      if (m && m.emailId === emailId && m.envelope?.messageId === messageId) matched++;
      else mismatched++;
    }
    lock.release();
  }
  out.xGmMsgId = { sampled: inboxIds.size, allMailFolderFound: Boolean(all), sameIdUnderBothLabels: matched, notFoundInAllMail: missing, mismatched };
  out.peek = await gmailPeekLeavesUnseen(c);
  await c.logout();
  return out;
}

/**
 * BODY.PEEK[TEXT]<0.4096> through ImapFlow must not set \Seen. The folder has to be opened
 * read-write for this to mean anything (a read-only folder can't change flags at all), so
 * this is the one step that could alter the mailbox: if \Seen does appear on the message,
 * it is removed again and the result says so.
 */
async function gmailPeekLeavesUnseen(c: ImapFlow) {
  const lock = await c.getMailboxLock("INBOX");
  try {
    const unseen = (await c.search({ seen: false }, { uid: true })) || [];
    const uid = unseen[unseen.length - 1];
    if (uid === undefined) return { tested: false, reason: "no unread message in INBOX" };
    const got = await c.fetchOne(String(uid), { uid: true, bodyParts: [{ key: "TEXT", start: 0, maxLength: 4096 }] }, { uid: true });
    const bytes = got ? ([...(got.bodyParts?.values() ?? [])][0]?.length ?? 0) : 0;
    const after = await c.fetchOne(String(uid), { uid: true, flags: true }, { uid: true });
    const seenNow = Boolean(after && after.flags?.has("\\Seen"));
    if (seenNow) await c.messageFlagsRemove(String(uid), ["\\Seen"], { uid: true });
    return { tested: true, partialFetchBytes: bytes, withinLimit: bytes > 0 && bytes <= 4096, leftUnseen: !seenNow, restoredUnseen: seenNow };
  } finally {
    lock.release();
  }
}

const which = new Set(process.argv.slice(2));
const run = async (name: string, fn: () => Promise<unknown>) => {
  if (which.size > 0 && !which.has(name)) return;
  try {
    results[name] = await fn();
  } catch (e) {
    results[name] = { error: String((e as Error).message ?? e).slice(0, 200) };
  }
};
await run("plainImap", plainImap);
await run("starttlsByIp", starttlsByIp);
await run("gmail", gmail);
console.log(JSON.stringify(results, null, 2));
process.exit(Object.values(results).some((r) => typeof r === "object" && r !== null && "error" in r) ? 1 : 0);
