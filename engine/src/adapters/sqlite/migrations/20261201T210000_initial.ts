import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("folders")
    .addColumn("account_id", "text", (c) => c.notNull())
    .addColumn("path", "text", (c) => c.notNull())
    .addColumn("uid_validity", "text", (c) => c.notNull())
    .addColumn("uid_next", "integer", (c) => c.notNull())
    .addColumn("highest_modseq", "text")
    .addColumn("indexed_at", "integer", (c) => c.notNull())
    .addPrimaryKeyConstraint("folders_pk", ["account_id", "path"])
    .execute();

  await db.schema
    .createTable("messages")
    .addColumn("id", "integer", (c) => c.primaryKey().autoIncrement())
    .addColumn("account_id", "text", (c) => c.notNull())
    .addColumn("folder", "text", (c) => c.notNull())
    .addColumn("uid_validity", "text", (c) => c.notNull())
    .addColumn("uid", "integer", (c) => c.notNull())
    .addColumn("message_id", "text")
    .addColumn("gm_msgid", "text")
    .addColumn("from_address", "text")
    .addColumn("from_name", "text")
    .addColumn("subject", "text")
    .addColumn("date", "integer")
    .addColumn("internal_date", "integer")
    .addColumn("size", "integer", (c) => c.notNull())
    .addColumn("flags", "text", (c) => c.notNull())
    .addColumn("list_id", "text")
    .addColumn("list_unsubscribe", "text")
    .addColumn("list_unsubscribe_post", "text")
    .addColumn("authentication_results", "text")
    .addColumn("identity", "text", (c) => c.notNull())
    .addColumn("from_domain", "text")
    .addColumn("subject_norm", "text")
    .addColumn("list_key", "text")
    .addColumn("seen", "integer", (c) => c.notNull())
    .addColumn("flagged", "integer", (c) => c.notNull())
    .addColumn("unsub_one_click", "integer", (c) => c.notNull())
    .addColumn("unsub_web", "integer", (c) => c.notNull())
    .addColumn("unsub_mailto", "integer", (c) => c.notNull())
    .addColumn("dkim_aligned", "integer", (c) => c.notNull())
    .addColumn("is_primary", "integer", (c) => c.notNull().defaultTo(1))
    .addUniqueConstraint("messages_place", ["account_id", "folder", "uid_validity", "uid"])
    .execute();

  // One index per bundle dimension, each carrying what the aggregate reads (size, seen), so
  // a GROUP BY is answered from the index alone. They hold primary copies only: a Gmail
  // message under five labels is five rows, and exactly one of them is_primary, so bundles
  // count it once without de-duplicating at query time. Queries must say "is_primary = 1"
  // literally for SQLite to pick these.
  const covering = (name: string, columns: string) =>
    sql`create index ${sql.ref(name)} on messages (account_id, ${sql.raw(columns)}, size, seen) where is_primary = 1`.execute(db);
  await covering("messages_by_sender", "from_address");
  await covering("messages_by_domain", "from_domain");
  await covering("messages_by_subject", "subject_norm");
  await covering("messages_by_list", "list_key");
  await covering("messages_by_date", "date, internal_date");
  await sql`create index messages_by_size on messages (account_id, size, seen) where is_primary = 1`.execute(db);
  // Identity: finds the copies of one message, to choose the primary; also the dedup lookups.
  await sql`create index messages_by_identity on messages (account_id, identity, id)`.execute(db);
  await sql`create index messages_by_message_id on messages (account_id, message_id)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("messages").execute();
  await db.schema.dropTable("folders").execute();
}
