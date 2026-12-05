// Adapter: opens the index and brings its schema up to date.
import { Database as BunDatabase } from "bun:sqlite";
import { Kysely, Migrator, type Migration, type MigrationProvider } from "kysely";
import { BunSqliteDialect } from "kysely-bun-sqlite";
import * as initial from "./migrations/20261201T210000_initial.ts";
import type { Database } from "./schema.ts";

/**
 * Every migration, by name. Names are full timestamps (YYYYMMDDTHHMMSS_description) and sort
 * in the order they apply. Listed here rather than read from a folder, so they are part of
 * a compiled binary.
 */
const MIGRATIONS: Record<string, Migration> = {
  "20261201T210000_initial": initial,
};

const provider: MigrationProvider = { getMigrations: async () => MIGRATIONS };

export async function openIndex(path: string): Promise<Kysely<Database>> {
  const sqlite = new BunDatabase(path, { create: true });
  sqlite.run("pragma journal_mode = wal");
  sqlite.run("pragma synchronous = normal");
  // SQLite's default page cache is 2 MB. Indexing writes into eight indexes in no particular
  // order, and with a cache that small every batch turns into disk reads.
  sqlite.run("pragma cache_size = -131072"); // 128 MB
  // A second engine process waits for the first to finish migrating instead of failing.
  sqlite.run("pragma busy_timeout = 30000");
  const db = new Kysely<Database>({ dialect: new BunSqliteDialect({ database: sqlite }) });

  const { error, results } = await new Migrator({ db, provider }).migrateToLatest();
  const failed = results?.find((r) => r.status === "Error");
  if (error || failed) {
    await db.destroy();
    throw new Error(`index migration failed${failed ? ` at ${failed.migrationName}` : ""}`, { cause: error });
  }
  return db;
}
