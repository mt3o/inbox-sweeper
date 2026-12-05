// Adapter: MailStore over SQLite. Kysely stays inside this folder.
import { sql, type Kysely, type Transaction } from "kysely";
import type { MailStore } from "../../core/ports.ts";
import { FolderPath, ModSeq, Uid, UidValidity } from "../../core/types.ts";
import type { AccountId, FetchedFlags, FolderSyncState, IndexedMessage } from "../../core/types.ts";
import type { Database, MessagesTable } from "./schema.ts";

type MessageRow = Omit<MessagesTable, "id" | "is_primary">;

const PLACE_COLUMNS = ["account_id", "folder", "uid_validity", "uid"];
/** SQLite allows 32,766 bound values per statement; a row binds 27. */
const ROWS_PER_STATEMENT = 500;

export class MessageRepository implements MailStore {
  constructor(private readonly db: Kysely<Database>) {}

  async folderState(accountId: AccountId, path: FolderPath): Promise<FolderSyncState | null> {
    const row = await this.db
      .selectFrom("folders")
      .selectAll()
      .where("account_id", "=", accountId)
      .where("path", "=", path)
      .executeTakeFirst();
    if (!row) return null;
    return {
      accountId,
      path,
      uidValidity: UidValidity(row.uid_validity),
      uidNext: row.uid_next,
      highestModSeq: row.highest_modseq === null ? null : ModSeq(row.highest_modseq),
    };
  }

  async saveFolderState(state: FolderSyncState): Promise<void> {
    const values = {
      account_id: state.accountId,
      path: state.path,
      uid_validity: state.uidValidity,
      uid_next: state.uidNext,
      highest_modseq: state.highestModSeq,
      indexed_at: Math.floor(Date.now() / 1000),
    };
    await this.db
      .insertInto("folders")
      .values(values)
      .onConflict((c) => c.columns(["account_id", "path"]).doUpdateSet(values))
      .execute();
  }

  /**
   * One transaction for the whole batch, however many statements it takes. Commits are the
   * expensive part: new rows land all over the bundle indexes, and every commit writes each
   * page it touched. Fewer, larger commits are several times faster than many small ones.
   */
  async upsertMessages(messages: IndexedMessage[]): Promise<void> {
    if (messages.length === 0) return;
    const rows = messages.map(toRow);
    const columns = Object.keys(rows[0] as MessageRow).filter((c) => !PLACE_COLUMNS.includes(c));
    await this.db.transaction().execute(async (trx) => {
      for (let i = 0; i < rows.length; i += ROWS_PER_STATEMENT) {
        await trx
          .insertInto("messages")
          .values(rows.slice(i, i + ROWS_PER_STATEMENT))
          .onConflict((c) =>
            c.columns(["account_id", "folder", "uid_validity", "uid"]).doUpdateSet((eb) => {
              const set: Record<string, unknown> = {};
              for (const column of columns) set[column] = eb.ref(`excluded.${column}` as never);
              // Right for every row that is its own identity; Gmail's are settled just below.
              set.is_primary = 1;
              return set;
            }),
          )
          .execute();
      }
      const byAccount = new Map<AccountId, string[]>();
      for (const m of messages) byAccount.set(m.accountId, [...(byAccount.get(m.accountId) ?? []), m.identity]);
      for (const [accountId, identities] of byAccount) await choosePrimary(trx, accountId, sharedIdentities(identities));
    });
  }

  async updateFlags(accountId: AccountId, path: FolderPath, uidValidity: UidValidity, changes: FetchedFlags[]): Promise<number> {
    if (changes.length === 0) return 0;
    let updated = 0;
    await this.db.transaction().execute(async (trx) => {
      for (const change of changes) {
        const flags = JSON.stringify(change.flags);
        const result = await trx
          .updateTable("messages")
          .set({ flags, seen: flagBit(change.flags, "\\Seen"), flagged: flagBit(change.flags, "\\Flagged") })
          .where("account_id", "=", accountId)
          .where("folder", "=", path)
          .where("uid_validity", "=", uidValidity)
          .where("uid", "=", change.uid)
          .where("flags", "!=", flags)
          .executeTakeFirst();
        updated += Number(result.numUpdatedRows);
      }
    });
    return updated;
  }

  async storedUids(accountId: AccountId, path: FolderPath, uidValidity: UidValidity): Promise<Uid[]> {
    const rows = await this.db
      .selectFrom("messages")
      .select("uid")
      .where("account_id", "=", accountId)
      .where("folder", "=", path)
      .where("uid_validity", "=", uidValidity)
      .orderBy("uid")
      .execute();
    return rows.map((r) => Uid(r.uid));
  }

  async removeMessages(accountId: AccountId, path: FolderPath, uidValidity: UidValidity, uids: Uid[]): Promise<number> {
    if (uids.length === 0) return 0;
    return this.db.transaction().execute(async (trx) => {
      let removed = 0;
      for (let i = 0; i < uids.length; i += ROWS_PER_STATEMENT) {
        const gone = await trx
          .deleteFrom("messages")
          .where("account_id", "=", accountId)
          .where("folder", "=", path)
          .where("uid_validity", "=", uidValidity)
          .where("uid", "in", uids.slice(i, i + ROWS_PER_STATEMENT))
          .returning("identity")
          .execute();
        removed += gone.length;
        await choosePrimary(trx, accountId, sharedIdentities(gone.map((r) => r.identity)));
      }
      return removed;
    });
  }

  async removeFolder(accountId: AccountId, path: FolderPath): Promise<number> {
    return this.db.transaction().execute(async (trx) => {
      const gone = await trx
        .deleteFrom("messages")
        .where("account_id", "=", accountId)
        .where("folder", "=", path)
        .returning("identity")
        .execute();
      await trx.deleteFrom("folders").where("account_id", "=", accountId).where("path", "=", path).execute();
      await choosePrimary(trx, accountId, sharedIdentities(gone.map((r) => r.identity)));
      return gone.length;
    });
  }

  async knownFolders(accountId: AccountId): Promise<FolderPath[]> {
    const rows = await this.db.selectFrom("folders").select("path").where("account_id", "=", accountId).execute();
    return rows.map((r) => FolderPath(r.path));
  }
}

/** Identities that can have more than one row: Gmail's. Elsewhere a row is its own identity. */
function sharedIdentities(identities: string[]): string[] {
  return [...new Set(identities.filter((i) => i.startsWith("gm:")))];
}

/**
 * Marks one copy of each identity as primary: the one with the lowest row id. Run in the
 * same transaction as whatever added or removed copies, so bundles never see zero or two.
 */
async function choosePrimary(trx: Transaction<Database>, accountId: AccountId, identities: string[]): Promise<void> {
  for (let i = 0; i < identities.length; i += ROWS_PER_STATEMENT) {
    await trx
      .updateTable("messages")
      .set({
        is_primary: sql<number>`id = (select min(m.id) from messages m where m.account_id = messages.account_id and m.identity = messages.identity)`,
      })
      .where("account_id", "=", accountId)
      .where("identity", "in", identities.slice(i, i + ROWS_PER_STATEMENT))
      .execute();
  }
}

const flagBit = (flags: string[], flag: string): number => (flags.includes(flag) ? 1 : 0);
const bit = (value: boolean): number => (value ? 1 : 0);

function toRow(m: IndexedMessage): MessageRow {
  return {
    account_id: m.accountId,
    folder: m.folder,
    uid_validity: m.uidValidity,
    uid: m.uid,
    message_id: m.messageId,
    gm_msgid: m.gmailMessageId,
    from_address: m.fromAddress,
    from_name: m.fromName,
    subject: m.subject,
    date: m.date,
    internal_date: m.internalDate,
    size: m.size,
    flags: JSON.stringify(m.flags),
    list_id: m.listId,
    list_unsubscribe: m.listUnsubscribe,
    list_unsubscribe_post: m.listUnsubscribePost,
    authentication_results: m.authenticationResults,
    identity: m.identity,
    from_domain: m.fromDomain,
    subject_norm: m.subjectNormalised,
    list_key: m.listKey,
    seen: flagBit(m.flags, "\\Seen"),
    flagged: flagBit(m.flags, "\\Flagged"),
    unsub_one_click: bit(m.unsubscribe.oneClick),
    unsub_web: bit(m.unsubscribe.web),
    unsub_mailto: bit(m.unsubscribe.mailto),
    dkim_aligned: bit(m.dkimAligned),
  };
}
