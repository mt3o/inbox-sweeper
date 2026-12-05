// Adapter: BundleQuery over SQLite. Every bundle query has its home here.
import { sql, type Kysely, type RawBuilder } from "kysely";
import type { BundleOptions, BundleQuery } from "../../core/ports.ts";
import { BundleKey } from "../../core/types.ts";
import type { AccountId, Bundle, BundleDimension } from "../../core/types.ts";
import type { Database } from "./schema.ts";

const DAY = 86_400;
/** Written as a literal, not a bound value, so SQLite can use the partial indexes. */
const PRIMARY = sql<boolean>`is_primary = 1`;

export const SIZE_BUCKETS = ["under-100k", "100k-1m", "1m-5m", "5m-25m", "over-25m"] as const;
export const AGE_BUCKETS = ["under-1-month", "1-6-months", "6-12-months", "1-2-years", "over-2-years", "no-date"] as const;

export class BundleRepository implements BundleQuery {
  constructor(private readonly db: Kysely<Database>) {}

  async bundles(accountId: AccountId, dimension: BundleDimension, options: BundleOptions = {}): Promise<Bundle[]> {
    switch (dimension) {
      case "sender":
        return this.bundlesBySender(accountId, options);
      case "domain":
        return this.bundlesByDomain(accountId, options);
      case "subject":
        return this.bundlesBySubject(accountId, options);
      case "list":
        return this.bundlesByList(accountId, options);
      case "size":
        return this.bundlesBySize(accountId, options);
      case "age":
        return this.bundlesByAge(accountId, options);
    }
  }

  bundlesBySender(accountId: AccountId, options: BundleOptions = {}): Promise<Bundle[]> {
    return this.group("sender", accountId, sql`from_address`, options);
  }

  bundlesByDomain(accountId: AccountId, options: BundleOptions = {}): Promise<Bundle[]> {
    return this.group("domain", accountId, sql`from_domain`, options);
  }

  bundlesBySubject(accountId: AccountId, options: BundleOptions = {}): Promise<Bundle[]> {
    return this.group("subject", accountId, sql`subject_norm`, options);
  }

  bundlesByList(accountId: AccountId, options: BundleOptions = {}): Promise<Bundle[]> {
    return this.group("list", accountId, sql`list_key`, options);
  }

  bundlesBySize(accountId: AccountId, options: BundleOptions = {}): Promise<Bundle[]> {
    const bucket = sql<string>`case
      when size < 100000 then 'under-100k'
      when size < 1000000 then '100k-1m'
      when size < 5000000 then '1m-5m'
      when size < 25000000 then '5m-25m'
      else 'over-25m' end`;
    return this.group("size", accountId, bucket, options);
  }

  bundlesByAge(accountId: AccountId, options: BundleOptions = {}): Promise<Bundle[]> {
    const now = options.now ?? Math.floor(Date.now() / 1000);
    // The Date header is written by the sender: it can be missing, in the future or decades
    // off. Outside 1990..tomorrow, use when the server received the message instead.
    const when = sql`case when date between 631152000 and ${now + DAY} then date else coalesce(internal_date, date) end`;
    const age = sql`(${now} - ${when})`;
    const bucket = sql<string>`case
      when ${when} is null then 'no-date'
      when ${age} < ${30 * DAY} then 'under-1-month'
      when ${age} < ${182 * DAY} then '1-6-months'
      when ${age} < ${365 * DAY} then '6-12-months'
      when ${age} < ${730 * DAY} then '1-2-years'
      else 'over-2-years' end`;
    return this.group("age", accountId, bucket, options);
  }

  async messageCount(accountId: AccountId): Promise<number> {
    const row = await this.db
      .selectFrom("messages")
      .select(sql<number>`count(*)`.as("n"))
      .where("account_id", "=", accountId)
      .where(PRIMARY)
      .executeTakeFirstOrThrow();
    return row.n;
  }

  /**
   * count / total size / unread share per key, biggest first. A message that sits under
   * several Gmail labels is one row per label; only its primary copy is counted. Rows with
   * no key (no List-Id, say) form no bundle.
   */
  private async group(dimension: BundleDimension, accountId: AccountId, key: RawBuilder<unknown>, options: BundleOptions): Promise<Bundle[]> {
    // No limit unless it is a positive whole number: 0, NaN or a negative never mean "everything" by accident.
    const limit = options.limit !== undefined && Number.isInteger(options.limit) && options.limit > 0 ? options.limit : null;
    if (options.limit !== undefined && limit === null) throw new RangeError(`limit must be a positive whole number, got ${options.limit}`);
    const rows = await this.db
      .selectFrom("messages")
      .select([
        sql<string>`${key}`.as("key"),
        sql<number>`count(*)`.as("count"),
        sql<number>`sum(size)`.as("total_size"),
        sql<number>`sum(1 - seen)`.as("unread"),
      ])
      .where("account_id", "=", accountId)
      .where(sql<boolean>`${key} is not null`)
      .where(PRIMARY)
      .groupBy(sql`1`)
      .orderBy(sql`2`, "desc")
      .orderBy(sql`1`)
      .$if(limit !== null, (q) => q.limit(limit ?? 0))
      .execute();
    return rows.map((r) => ({
      dimension,
      key: BundleKey(r.key),
      count: r.count,
      totalSize: r.total_size,
      unreadShare: r.count === 0 ? 0 : r.unread / r.count,
    }));
  }
}
