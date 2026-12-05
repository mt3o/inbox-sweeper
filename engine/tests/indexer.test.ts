// The indexer against the in-memory mailbox and a real (in-memory) SQLite index.
import { beforeEach, describe, expect, test } from "bun:test";
import type { Kysely } from "kysely";
import { MemorySource } from "../src/adapters/memory/memory-source.ts";
import { BundleRepository } from "../src/adapters/sqlite/bundle-repository.ts";
import { openIndex } from "../src/adapters/sqlite/database.ts";
import { MessageRepository } from "../src/adapters/sqlite/message-repository.ts";
import type { Database } from "../src/adapters/sqlite/schema.ts";
import { Indexer } from "../src/core/indexer.ts";
import { AccountId, FolderPath, GmailMessageId } from "../src/core/types.ts";

const account = AccountId("me@memory.example");
let db: Kysely<Database>;
let store: MessageRepository;
let bundles: BundleRepository;

beforeEach(async () => {
  db = await openIndex(":memory:");
  store = new MessageRepository(db);
  bundles = new BundleRepository(db);
});

function mailbox(condstore: boolean) {
  const source = new MemorySource({ condstore });
  source.addFolder("INBOX");
  for (let i = 0; i < 10; i++) source.append("INBOX", { fromAddress: i < 6 ? "news@shop.example" : "alice@friends.example", size: 1000 * (i + 1) });
  return source;
}

for (const condstore of [true, false]) {
  describe(`incremental indexing ${condstore ? "with" : "without"} CONDSTORE`, () => {
    test("first pass is full, second fetches nothing new", async () => {
      const source = mailbox(condstore);
      const indexer = new Indexer(source, store, { batchSize: 4 });
      expect(await indexer.indexAccount(account)).toEqual([{ folder: FolderPath("INBOX"), mode: "full", added: 10, removed: 0, flagsUpdated: 0 }]);
      expect(await bundles.messageCount(account)).toBe(10);

      source.served.headers = 0;
      const [second] = await indexer.indexAccount(account);
      expect(second?.added).toBe(0);
      expect(second?.mode).toBe(condstore ? "unchanged" : "incremental");
      // Without CONDSTORE "n:*" still returns the newest message; with it, nothing is asked at all.
      expect(source.served.headers).toBe(condstore ? 0 : 1);
    });

    test("new mail, a flag change and an expunge are all picked up", async () => {
      const source = mailbox(condstore);
      const indexer = new Indexer(source, store);
      await indexer.indexAccount(account);

      source.append("INBOX", { fromAddress: "news@shop.example" });
      source.setFlags("INBOX", 2, ["\\Seen"]);
      source.expunge("INBOX", 9);
      source.served.flags = 0;
      const [r] = await indexer.indexAccount(account);
      expect(r).toEqual({ folder: FolderPath("INBOX"), mode: "incremental", added: 1, removed: 1, flagsUpdated: 1 });
      // With CONDSTORE only the changed message's flags are fetched; without, all older ones.
      expect(source.served.flags).toBe(condstore ? 1 : 9);

      const sender = await bundles.bundlesBySender(account);
      expect(sender.map((b) => [b.key, b.count] as [string, number])).toEqual([["news@shop.example", 7], ["alice@friends.example", 3]]);
      expect(sender[0]?.unreadShare).toBeCloseTo(6 / 7);
    });

    test("a UIDVALIDITY change re-anchors the folder without duplicates", async () => {
      const source = mailbox(condstore);
      const indexer = new Indexer(source, store);
      await indexer.indexAccount(account);
      source.resetUidValidity("INBOX");
      const [r] = await indexer.indexAccount(account);
      expect(r).toEqual({ folder: FolderPath("INBOX"), mode: "full", added: 10, removed: 10, flagsUpdated: 0 });
      expect(await bundles.messageCount(account)).toBe(10);
    });
  });
}

test("a folder that disappears from the server leaves the index", async () => {
  const source = mailbox(false);
  source.addFolder("Old");
  source.append("Old");
  const indexer = new Indexer(source, store);
  await indexer.indexAccount(account);
  expect(await bundles.messageCount(account)).toBe(11);
  source.deleteFolder("Old");
  await indexer.indexAccount(account);
  expect(await bundles.messageCount(account)).toBe(10);
  expect(await store.knownFolders(account)).toEqual([FolderPath("INBOX")]);
});

test("re-running a pass is idempotent", async () => {
  const source = mailbox(false);
  await new Indexer(source, store).indexFolder(account, FolderPath("INBOX"));
  // A pass that died before saving its place: the folder state is gone, the rows are not.
  await db.deleteFrom("folders").execute();
  await new Indexer(source, store).indexFolder(account, FolderPath("INBOX"));
  expect(await bundles.messageCount(account)).toBe(10);
});

test("a Gmail message under two labels is counted once", async () => {
  const source = new MemorySource();
  source.addFolder("INBOX");
  source.addFolder("[Gmail]/All Mail");
  for (const folder of ["INBOX", "[Gmail]/All Mail"]) {
    source.append(folder, { gmailMessageId: GmailMessageId("1700000000000000001"), fromAddress: "news@shop.example", size: 5000 });
  }
  source.append("[Gmail]/All Mail", { gmailMessageId: GmailMessageId("1700000000000000002"), fromAddress: "news@shop.example", size: 7000 });
  await new Indexer(source, store).indexAccount(account);
  expect(await bundles.messageCount(account)).toBe(2);
  expect(await bundles.bundlesBySender(account)).toEqual([
    { dimension: "sender", key: "news@shop.example" as never, count: 2, totalSize: 12000, unreadShare: 1 },
  ]);
});

test("bundles by list, size and age", async () => {
  const source = new MemorySource();
  source.addFolder("INBOX");
  const now = 1_800_000_000;
  const day = 86_400;
  source.append("INBOX", { listId: "Shop <shop.list.example>", size: 50_000, date: now - 2 * day });
  source.append("INBOX", { listId: "<shop.list.example>", size: 2_000_000, date: now - 100 * day, flags: ["\\Seen"] });
  source.append("INBOX", { size: 30_000_000, date: now - 900 * day });
  source.append("INBOX", { size: 10, date: null, internalDate: null });
  await new Indexer(source, store).indexAccount(account);

  expect((await bundles.bundlesByList(account)).map((b) => [b.key, b.count, b.unreadShare] as const)).toEqual([["shop.list.example" as never, 2, 0.5]]);
  expect(Object.fromEntries((await bundles.bundlesBySize(account)).map((b) => [b.key, b.count]))).toEqual({ "under-100k": 2, "1m-5m": 1, "over-25m": 1 });
  expect(Object.fromEntries((await bundles.bundlesByAge(account, { now })).map((b) => [b.key, b.count]))).toEqual({
    "under-1-month": 1, "1-6-months": 1, "over-2-years": 1, "no-date": 1,
  });
});

test("when a message's primary copy goes, another copy takes over", async () => {
  const source = new MemorySource();
  source.addFolder("INBOX");
  source.addFolder("[Gmail]/All Mail");
  const id = GmailMessageId("1700000000000000009");
  source.append("INBOX", { gmailMessageId: id, size: 5000 });
  source.append("[Gmail]/All Mail", { gmailMessageId: id, size: 5000 });
  const indexer = new Indexer(source, store);
  await indexer.indexAccount(account);
  const primaries = () => db.selectFrom("messages").select(["folder", "is_primary"]).orderBy("folder").execute();
  expect(await primaries()).toEqual([{ folder: "INBOX", is_primary: 1 }, { folder: "[Gmail]/All Mail", is_primary: 0 }]);

  source.expunge("INBOX", 1); // archived in Gmail: gone from INBOX, still in All Mail
  await indexer.indexAccount(account);
  expect(await primaries()).toEqual([{ folder: "[Gmail]/All Mail", is_primary: 1 }]);
  expect(await bundles.messageCount(account)).toBe(1);

  source.deleteFolder("[Gmail]/All Mail");
  source.addFolder("Label");
  source.append("Label", { gmailMessageId: id, size: 5000 });
  await indexer.indexAccount(account);
  expect(await primaries()).toEqual([{ folder: "Label", is_primary: 1 }]);
});
