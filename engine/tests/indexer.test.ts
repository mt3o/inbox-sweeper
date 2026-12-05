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

describe("failures and repair", () => {
  test("a server that fails to list UIDs removes nothing; the folder is reported and retried", async () => {
    const source = mailbox(false);
    const indexer = new Indexer(source, store);
    await indexer.indexAccount(account);
    source.failNext("listUids", "INBOX");
    const [failed] = await indexer.indexAccount(account);
    expect(failed?.mode).toBe("failed");
    expect(failed?.error?.kind).toBe("network");
    expect(await bundles.messageCount(account)).toBe(10);
    const [next] = await indexer.indexAccount(account);
    expect(next).toMatchObject({ mode: "incremental", removed: 0 });
    expect(await bundles.messageCount(account)).toBe(10);
  });

  for (const condstore of [true, false]) {
    test(`a row missing below the saved UIDNEXT is fetched again (${condstore ? "with" : "without"} CONDSTORE)`, async () => {
      const source = mailbox(condstore);
      const indexer = new Indexer(source, store);
      await indexer.indexAccount(account);
      await db.deleteFrom("messages").where("uid", "in", [3, 4]).execute();
      const [r] = await indexer.indexAccount(account);
      expect(r?.mode).toBe("incremental");
      expect(await store.storedUids(account, FolderPath("INBOX"), "1" as never)).toHaveLength(10);
    });

    test(`an expunge alone is noticed (${condstore ? "with" : "without"} CONDSTORE)`, async () => {
      const source = mailbox(condstore);
      const indexer = new Indexer(source, store);
      await indexer.indexAccount(account);
      source.expunge("INBOX", 4);
      expect((await indexer.indexAccount(account))[0]).toMatchObject({ mode: "incremental", removed: 1 });
      expect(await bundles.messageCount(account)).toBe(9);
    });
  }

  test("a first pass that died, then a UIDVALIDITY change: no rows are left behind", async () => {
    const source = mailbox(false);
    const indexer = new Indexer(source, store, { batchSize: 4 });
    source.failNext("fetchHeaders", "INBOX", 6);
    expect((await indexer.indexAccount(account))[0]?.mode).toBe("failed");
    expect(await db.selectFrom("messages").select("uid").execute()).toHaveLength(4); // one batch got in

    source.resetUidValidity("INBOX");
    source.expunge("INBOX", 1);
    await indexer.indexAccount(account);
    const rows = await db.selectFrom("messages").select(["uid", "uid_validity"]).execute();
    expect(rows).toHaveLength(9);
    expect(new Set(rows.map((r) => r.uid_validity))).toEqual(new Set(["2"]));
  });

  test("a first pass that died, then the folder is deleted: its rows go", async () => {
    const source = mailbox(false);
    source.addFolder("Doomed");
    for (let i = 0; i < 6; i++) source.append("Doomed");
    const indexer = new Indexer(source, store, { batchSize: 4 });
    source.failNext("fetchHeaders", "Doomed", 5);
    await indexer.indexAccount(account);
    source.deleteFolder("Doomed");
    await indexer.indexAccount(account);
    expect(await db.selectFrom("messages").select("uid").where("folder", "=", "Doomed").execute()).toHaveLength(0);
    expect(await bundles.messageCount(account)).toBe(10);
  });

  test("a pass that died half-way is completed by the next one", async () => {
    const source = mailbox(false);
    const indexer = new Indexer(source, store, { batchSize: 4 });
    source.failNext("fetchHeaders", "INBOX", 6);
    await indexer.indexAccount(account);
    expect((await indexer.indexAccount(account))[0]).toMatchObject({ mode: "full", removed: 0 });
    expect(await bundles.messageCount(account)).toBe(10);
  });

  test("one failing folder does not stop the others", async () => {
    const source = mailbox(false);
    source.addFolder("Other");
    source.append("Other");
    source.failNext("folderStatus", "INBOX");
    const results = await new Indexer(source, store).indexAccount(account);
    expect(results.map((r) => [r.folder, r.mode] as [string, string])).toEqual([["INBOX", "failed"], ["Other", "full"]]);
  });

  test("indexing only some folders leaves the others in the index", async () => {
    const source = mailbox(false);
    source.addFolder("Other");
    source.append("Other");
    await new Indexer(source, store).indexAccount(account);
    await new Indexer(source, store, { folderFilter: (f) => f.path === "INBOX" }).indexAccount(account);
    expect(await bundles.messageCount(account)).toBe(11);
  });
});

test("large batches and two accounts keep exactly one primary copy per message", async () => {
  const other = AccountId("other@memory.example");
  const source = new MemorySource();
  source.addFolder("INBOX");
  source.addFolder("[Gmail]/All Mail");
  for (let i = 0; i < 1300; i++) {
    const id = GmailMessageId(String(1_700_000_000_000_000_000n + BigInt(i)));
    source.append("[Gmail]/All Mail", { gmailMessageId: id });
    if (i % 2 === 0) source.append("INBOX", { gmailMessageId: id });
  }
  await new Indexer(source, store).indexAccount(account);
  await new Indexer(source, store).indexAccount(other);
  for (let uid = 1; uid <= 300; uid++) source.expunge("INBOX", uid);
  await new Indexer(source, store).indexAccount(account);

  const perIdentity = await db
    .selectFrom("messages")
    .select(["account_id", "identity", (eb) => eb.fn.sum<number>("is_primary").as("primaries")])
    .groupBy(["account_id", "identity"])
    .execute();
  expect(perIdentity).toHaveLength(2600);
  expect(perIdentity.every((r) => Number(r.primaries) === 1)).toBe(true);
  expect(await bundles.messageCount(account)).toBe(1300);
  expect(await bundles.messageCount(other)).toBe(1300);
});

test("age uses the arrival time when the Date header is absurd", async () => {
  const source = new MemorySource();
  source.addFolder("INBOX");
  const now = 1_800_000_000;
  source.append("INBOX", { date: now + 70 * 365 * 86_400, internalDate: now - 200 * 86_400 }); // dated 2096
  source.append("INBOX", { date: 5, internalDate: now - 3 * 86_400 }); // dated 1970
  source.append("INBOX", { date: 5, internalDate: null }); // nothing better to go on
  await new Indexer(source, store).indexAccount(account);
  expect(Object.fromEntries((await bundles.bundlesByAge(account, { now })).map((b) => [b.key, b.count]))).toEqual({
    "6-12-months": 1, "under-1-month": 1, "over-2-years": 1,
  });
});

test("limit must be a positive whole number", async () => {
  const source = mailbox(false);
  await new Indexer(source, store).indexAccount(account);
  expect(await bundles.bundlesBySender(account, { limit: 1 })).toHaveLength(1);
  expect((await bundles.bundlesByDomain(account)).map((b) => [b.key, b.count] as [string, number])).toEqual([["shop.example", 6], ["friends.example", 4]]);
  for (const limit of [0, -1, Number.NaN, 1.5]) expect(bundles.bundlesBySender(account, { limit })).rejects.toThrow("positive whole number");
});
