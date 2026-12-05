#!/usr/bin/env bun
// Composition root for the headless engine: the only place that decides which adapter
// implements which port.
//
//   inbox-sweeper-engine index   --host H --user U [--port 993] [--db FILE] [--folder NAME]...
//   inbox-sweeper-engine bundles --user U --by sender|domain|subject|list|size|age [--db FILE] [--limit N]
//
// The IMAP password is read from INBOX_SWEEPER_IMAP_PASSWORD, never from the command line.
import { parseArgs } from "node:util";
import { ImapFlowSource } from "./adapters/imapflow/imapflow-source.ts";
import { BundleRepository } from "./adapters/sqlite/bundle-repository.ts";
import { openIndex } from "./adapters/sqlite/database.ts";
import { MessageRepository } from "./adapters/sqlite/message-repository.ts";
import { loadConfig } from "./config.ts";
import { Indexer } from "./core/indexer.ts";
import { AccountId, SourceError, type BundleDimension } from "./core/types.ts";

const DIMENSIONS: BundleDimension[] = ["sender", "domain", "subject", "list", "size", "age"];

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      host: { type: "string" },
      port: { type: "string", default: "993" },
      user: { type: "string" },
      db: { type: "string" },
      folder: { type: "string", multiple: true },
      by: { type: "string", default: "sender" },
      limit: { type: "string", default: "20" },
    },
  });
  const command = positionals[0];
  if (!values.user || (command !== "index" && command !== "bundles")) {
    console.error("usage: inbox-sweeper-engine index|bundles --user U [--host H] [--by DIMENSION] [--db FILE]");
    return 2;
  }
  const config = loadConfig(process.env, values.db ? { index: { path: values.db } } : {});
  const accountId = AccountId(values.user);
  const db = await openIndex(config.index.path);
  try {
    if (command === "bundles") {
      const by = values.by as BundleDimension;
      if (!DIMENSIONS.includes(by)) throw new Error(`--by must be one of ${DIMENSIONS.join(", ")}`);
      const limit = Number(values.limit);
      if (!Number.isInteger(limit) || limit <= 0) throw new Error("--limit must be a positive whole number");
      const bundles = await new BundleRepository(db).bundles(accountId, by, { limit });
      for (const b of bundles) {
        console.log(`${String(b.count).padStart(7)}  ${(b.totalSize / 1e6).toFixed(1).padStart(8)} MB  ${(b.unreadShare * 100).toFixed(0).padStart(3)}% unread  ${b.key}`);
      }
      return 0;
    }

    const password = process.env.INBOX_SWEEPER_IMAP_PASSWORD;
    if (!values.host || !password) throw new Error("index needs --host and INBOX_SWEEPER_IMAP_PASSWORD");
    const source = await ImapFlowSource.connect({ host: values.host, port: Number(values.port), user: values.user, password });
    try {
      const only = values.folder && values.folder.length > 0 ? new Set(values.folder) : null;
      const indexer = new Indexer(source, new MessageRepository(db), {
        batchSize: config.indexer.batchSize,
        folderFilter: only ? (f) => only.has(f.path) : undefined,
      });
      const started = Date.now();
      const results = await indexer.indexAccount(accountId);
      for (const r of results) {
        if (r.mode === "failed") console.error(`${r.folder}: failed (${r.error?.kind}): ${r.error?.message}`);
        else console.log(`${r.folder}: ${r.mode}, +${r.added} -${r.removed}, ${r.flagsUpdated} flag changes`);
      }
      const total = await new BundleRepository(db).messageCount(accountId);
      console.log(`${total} messages in the index, ${((Date.now() - started) / 1000).toFixed(1)}s`);
      return results.some((r) => r.mode === "failed") ? 1 : 0;
    } finally {
      await source.close();
    }
  } finally {
    await db.destroy();
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error instanceof SourceError ? `${error.kind}: ${error.message}` : error);
    process.exit(1);
  },
);
