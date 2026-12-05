#!/usr/bin/env bun
// Checks an index of the seeded test mailbox against the seeder's manifest
// (scripts/seed-test-mailbox.manifest.json at the repository root).
//
//   bun run scripts/check-against-manifest.ts --db FILE --user ADDRESS
import { parseArgs } from "node:util";
import { sql } from "kysely";
import { BundleRepository } from "../src/adapters/sqlite/bundle-repository.ts";
import { openIndex } from "../src/adapters/sqlite/database.ts";
import { AccountId } from "../src/core/types.ts";

interface ManifestSender {
  key: string; address: string; domain: string; folder: string; count: number; seen: number;
  unsubscribe: string | null; one_click: boolean; dkim: string; unsubscribe_offered: boolean;
}
interface Manifest {
  senders: ManifestSender[];
  edge_cases: { label: string; folder: string; sender: string }[];
  total_messages: number; total_bytes: number; folder_counts: Record<string, number>;
}

const { values } = parseArgs({ options: { db: { type: "string" }, user: { type: "string" } } });
if (!values.db || !values.user) throw new Error("--db and --user are required");
const manifest = (await Bun.file(new URL("../../scripts/seed-test-mailbox.manifest.json", import.meta.url)).json()) as Manifest;
const account = AccountId(values.user);
const db = await openIndex(values.db);
const bundles = new BundleRepository(db);
const problems: string[] = [];
const check = (what: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`${what}: index has ${JSON.stringify(got)}, manifest says ${JSON.stringify(want)}`);
};

// Edge cases are mail too: add them to the sender they were written from.
const extra = new Map<string, number>();
for (const e of manifest.edge_cases) {
  const address = /<([^>]+)>/.exec(e.sender)?.[1] ?? e.sender;
  extra.set(address, (extra.get(address) ?? 0) + 1);
}
const expected = new Map<string, { count: number; seen: number }>();
for (const s of manifest.senders) expected.set(s.address, { count: s.count + (extra.get(s.address) ?? 0), seen: s.seen });
for (const [address, n] of extra) if (!expected.has(address)) expected.set(address, { count: n, seen: 0 });
// The "same message in two folders" pair was written already read, from alice.
const alice = expected.get("alice@friends.example");
if (alice) alice.seen += manifest.edge_cases.filter((e) => e.label === "duplicate-message-id").length;

const bySender = new Map((await bundles.bundlesBySender(account)).map((b) => [b.key as string, b]));
check("number of senders", bySender.size, expected.size);
for (const [address, want] of expected) {
  const got = bySender.get(address);
  check(`${address} count`, got?.count, want.count);
  check(`${address} unread`, got ? Math.round(got.unreadShare * got.count) : undefined, want.count - want.seen);
}

const total = await db.selectFrom("messages").select([sql<number>`count(*)`.as("n"), sql<number>`sum(size)`.as("bytes")]).where("account_id", "=", account).executeTakeFirstOrThrow();
check("total messages", total.n, manifest.total_messages);
check("total bytes", total.bytes, manifest.total_bytes);
check("messages by identity", await bundles.messageCount(account), manifest.total_messages);

const folders = await db.selectFrom("messages").select(["folder", sql<number>`count(*)`.as("n")]).where("account_id", "=", account).groupBy("folder").execute();
check("folder counts", Object.fromEntries(folders.map((f) => [f.folder, f.n]).sort()), Object.fromEntries(Object.entries(manifest.folder_counts).sort()));

// Unsubscribe methods and the DKIM gate, per seeded sender (edge-case mail left out by subject).
for (const s of manifest.senders) {
  const row = await db
    .selectFrom("messages")
    .select([
      sql<number>`min(unsub_one_click)`.as("one_click"), sql<number>`min(unsub_web)`.as("web"), sql<number>`min(unsub_mailto)`.as("mailto"),
      sql<number>`min(dkim_aligned)`.as("dkim_min"), sql<number>`max(dkim_aligned)`.as("dkim_max"),
    ])
    .where("account_id", "=", account).where("from_address", "=", s.address).where("subject", "!=", "Same message in two folders")
    .executeTakeFirstOrThrow();
  const wantWeb = s.unsubscribe === "https" || s.unsubscribe === "both";
  const wantMailto = s.unsubscribe === "mailto" || s.unsubscribe === "both";
  check(`${s.key} web link`, Boolean(row.web), wantWeb);
  check(`${s.key} mailto`, Boolean(row.mailto), wantMailto);
  check(`${s.key} one-click`, Boolean(row.one_click), s.one_click && wantWeb);
  check(`${s.key} DKIM aligned`, [Boolean(row.dkim_min), Boolean(row.dkim_max)], [s.dkim === "aligned", s.dkim === "aligned"]);
  check(`${s.key} unsubscribe offered`, Boolean(row.dkim_min) && (wantWeb || wantMailto), s.unsubscribe_offered);
}

const lists = await bundles.bundlesByList(account);
const wantLists = manifest.senders.filter((s) => ["newsletter", "spammy"].includes((s as unknown as { kind: string }).kind) || s.key === "gitnotif").length;
check("number of lists", lists.length, wantLists);

await db.destroy();
console.log(problems.length === 0 ? `index matches the manifest (${expected.size} senders, ${manifest.total_messages} messages, ${lists.length} lists)` : problems.join("\n"));
process.exit(problems.length === 0 ? 0 : 1);
