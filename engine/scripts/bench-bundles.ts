#!/usr/bin/env bun
// How long do the bundle queries take on a large index? Fills a throwaway database with
// synthetic rows (a Gmail-like account: each message under 1–2 labels) and times each query.
//
//   bun run scripts/bench-bundles.ts --db /tmp/bench.sqlite [--messages 1000000]
import { parseArgs } from "node:util";
import { BundleRepository } from "../src/adapters/sqlite/bundle-repository.ts";
import { openIndex } from "../src/adapters/sqlite/database.ts";
import { MessageRepository } from "../src/adapters/sqlite/message-repository.ts";
import { toIndexed } from "../src/core/indexer.ts";
import { AccountId, FolderPath, GmailMessageId, Uid, UidValidity, type BundleDimension, type IndexedMessage } from "../src/core/types.ts";

const { values } = parseArgs({ options: { db: { type: "string" }, messages: { type: "string", default: "1000000" } } });
if (!values.db) throw new Error("--db is required");
const target = Number(values.messages);
const account = AccountId("bench@bench.example");
const db = await openIndex(values.db);
const store = new MessageRepository(db);
const bundles = new BundleRepository(db);

let seed = 42;
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const now = 1_800_000_000;
const SENDERS = 5000;

let started = performance.now();
let rows = 0;
let batch: IndexedMessage[] = [];
const uidNext = new Map<string, number>();
const push = async (m: IndexedMessage) => {
  batch.push(m);
  rows++;
  if (batch.length === 5000) { await store.upsertMessages(batch); batch = []; }
};
for (let i = 0; i < target; i++) {
  // A few senders send most of the mail, as in a real inbox.
  const sender = Math.floor(SENDERS * rand() ** 3);
  const domain = `d${sender % 1500}.example`;
  const fetched = {
    messageId: `<m${i}@${domain}>`, gmailMessageId: GmailMessageId(String(1_700_000_000_000_000_000n + BigInt(i))),
    fromAddress: `s${sender}@${domain}`, fromName: null, subject: `Update ${sender % 40} number ${i}`,
    date: now - Math.floor(rand() * 3 * 365 * 86_400), internalDate: null, size: Math.floor(2000 + rand() ** 6 * 20_000_000),
    flags: rand() < 0.4 ? ["\\Seen"] : [], listId: sender % 3 === 0 ? `<l${sender}.${domain}>` : null,
    listUnsubscribe: null, listUnsubscribePost: null, authenticationResults: null,
  };
  for (const folder of rand() < 0.6 ? ["[Gmail]/All Mail", "INBOX"] : ["[Gmail]/All Mail"]) {
    const uid = (uidNext.get(folder) ?? 1);
    uidNext.set(folder, uid + 1);
    await push(toIndexed({ ...fetched, uid: Uid(uid) }, account, FolderPath(folder), UidValidity(1)));
  }
}
if (batch.length > 0) await store.upsertMessages(batch);
const fillSeconds = (performance.now() - started) / 1000;
console.log(`${target} messages, ${rows} rows written in ${fillSeconds.toFixed(1)}s (${Math.round(rows / fillSeconds)} rows/s)`);

for (const dimension of ["sender", "domain", "subject", "list", "size", "age"] as BundleDimension[]) {
  const times: number[] = [];
  let found = 0;
  for (let run = 0; run < 3; run++) {
    started = performance.now();
    found = (await bundles.bundles(account, dimension, { limit: 50, now })).length;
    times.push(performance.now() - started);
  }
  console.log(`${dimension.padEnd(8)} ${Math.min(...times).toFixed(0).padStart(6)} ms best of 3 (top ${found})`);
}
started = performance.now();
console.log(`count    ${String(await bundles.messageCount(account))} messages in ${(performance.now() - started).toFixed(0)} ms`);
await db.destroy();
