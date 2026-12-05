# Engine spike: results

Dec 5, 2026 · answers `05-engine-delegation-brief.md`

The spike's goal is met. The engine in `engine/` connects to real IMAP accounts, indexes
them into SQLite, groups messages into bundles, and ImapFlow runs clean under Bun. The
code is a spike: it proves the path, and is not yet the product's engine.

## What was asked, and what happened

| Deliverable | Result |
| --- | --- |
| Smoke test and Bun version | Passed on **Bun 1.3.14** with ImapFlow 2.12.2, on both accounts. |
| SQLite schema and bundle queries | In `engine/src/adapters/sqlite/`. Checked against the seeder's manifest: every count matches. |
| ImapFlow-on-Bun rough edges | Four small ones, listed below. None blocks anything. |
| `bun build --compile` | Works. One 96 MB binary (linux-arm64) that indexes and queries from an empty directory. |
| middleware-pipe 1.1.0 gate | Passed. Both defects are fixed in the local build. |

## 1. Smoke test

`engine/scripts/smoke.ts`, run against the seeded mailbox on a plain Dovecot server and
against a personal Gmail account signed in with an **app password**.

| Check | Dovecot test mailbox | Gmail |
| --- | --- | --- |
| Connect, implicit TLS on 993, sign in | yes | yes (app password) |
| List folders | 6 | 9 |
| Fetch envelopes | yes | yes |
| `CONDSTORE` | yes | yes |
| `QRESYNC` | yes | **no** |
| `PREVIEW` (RFC 8970) | yes | **no** |
| `MOVE`, `UIDPLUS`, `IDLE`, `SPECIAL-USE` | yes | yes |
| `X-GM-EXT-1` | no | yes |

**Gmail checks from task 1:**

- **`X-GM-MSGID` is stable across labels.** 20 messages sampled from INBOX were each found
  in All Mail by that ID, with the same Message-ID: 20 of 20. It is the Gmail identity
  key, as doc 03 planned. ImapFlow returns it as `emailId` on every fetch without being asked.
- **Partial body fetch works and leaves mail unread.** `BODY.PEEK[TEXT]<0.4096>` returned
  exactly 4,096 bytes for an unread message in a folder opened read-write, and the message
  was still unread afterwards. The adapter's own preview (`peekBody`: pick the text part,
  decode it, HTML to text) was checked the same way on the test mailbox.
- **Decision 4 holds under Bun too:** the app-password login works through ImapFlow, not
  only through Python's `imaplib`.

**The STARTTLS caveat has changed shape.** The brief expected Bun to throw on
`servername: false` when the host is a bare IP address. On Bun 1.3.14 it doesn't throw;
the connection fails certificate checking instead ("Host: localhost. is not in the cert's
altnames"). Passing the real hostname as `tls.servername` makes STARTTLS by IP work.
Accounts are reached by hostname on 993, so this stays a corner case; the app should
never offer "connect by IP" without also asking for the certificate's hostname.

## 2. Schema

Two tables, one migration (`20261201T210000_initial`), run by Kysely's migrator at startup.
Migrations are imported statically, so they are part of the compiled binary.

- **`folders`**: per account and folder, where the indexer got to: `uid_validity`,
  `uid_next`, `highest_modseq`.
- **`messages`**: one row per message *per folder*. A Gmail message under three labels is
  three rows. Unique on (`account_id`, `folder`, `uid_validity`, `uid`).
  - *Expensive tier* (fetched over IMAP): Message-ID, `gm_msgid`, sender, subject, both
    dates, size, flags, and the raw `List-Id`, `List-Unsubscribe`,
    `List-Unsubscribe-Post` and `Authentication-Results` headers.
  - *Cheap tier* (derived, can be recomputed without IMAP): `identity`, `from_domain`,
    `subject_norm`, `list_key`, `seen`, `flagged`, the three unsubscribe methods,
    `dkim_aligned`, and `is_primary`.

**One message, counted once.** `identity` is `gm:<X-GM-MSGID>` on Gmail and the message's
place (`uid:<folder>:<uidvalidity>:<uid>`) elsewhere. Exactly one row per identity has
`is_primary = 1`; the repository keeps that true in the same transaction as every insert
and delete. The bundle indexes are partial indexes over primary rows only, so a bundle
query is a scan of one covering index with no de-duplication at query time.

This replaced a first version that de-duplicated in the query
(`id in (select min(id) … group by identity)`). Measured on 100,000 messages under
160,000 label rows, the first version took 136 ms for the sender bundles and the current
one 22 ms.

**Unsubscribe and the DKIM gate** are stored per message: one-click (an HTTPS target plus
`List-Unsubscribe-Post: List-Unsubscribe=One-Click`), web link, mailto, and whether DKIM
passed for a domain aligned with the From domain. On the seeded mailbox all 14 senders
come out as the manifest says, including the sender whose DKIM passes for its mail
provider's domain rather than its own: unsubscribe is not offered there.

## 3. Incremental re-index

`engine/src/core/indexer.ts`. Per folder:

1. Read `UIDVALIDITY`, `UIDNEXT`, the message count and, with `CONDSTORE`, `HIGHESTMODSEQ`.
2. **`UIDVALIDITY` changed:** the stored UIDs mean nothing now. Drop the folder's rows and
   index it again.
3. **Nothing changed** (same `UIDNEXT`, same mod-sequence, same count): stop. No fetch at all.
4. **New mail:** fetch envelopes and the four headers for UIDs from the saved `UIDNEXT` up.
5. **Flags** of older messages are always resynced. With `CONDSTORE`, only messages changed
   since the saved mod-sequence are fetched; without it, all flags are (flags only, which
   is cheap).
6. **Gone messages:** compare the server's UID list with the stored one.
7. Save the folder's new state last, so a pass that dies half-way is simply repeated.
   Every write is an upsert, so repeating is harmless.

Checked live: a second pass over an unchanged mailbox does no fetches (0.2 s for the whole
account), and a single flag change is picked up as exactly one update.

**`QRESYNC` is not used.** Gmail doesn't have it, so step 6 has to exist anyway. Using
`QRESYNC`'s `VANISHED` where a server offers it would be a speed-up for later.

## 4. Bundle queries

`BundleRepository`, one named method per dimension: sender, domain, subject, list, size, age.
Each returns count, total size and unread share.

- **Subject** bundles group on a reduced subject: reply prefixes dropped (Re, Fwd, Odp, PD,
  AW, …), digit runs replaced by `#`, lower-cased. "Tech Digest #12" and "Re: Tech Digest
  #13" are one bundle.
- **List** bundles group on the ID inside the angle brackets of `List-Id`.
- **Size** buckets: under 100 kB, 100 kB–1 MB, 1–5 MB, 5–25 MB, over 25 MB.
- **Age** buckets: under 1 month, 1–6 months, 6–12 months, 1–2 years, over 2 years. Age is
  taken from the Date header, or from the server's arrival time when that is missing.

**Checked against the seeder's manifest** (`engine/scripts/check-against-manifest.ts`):
18 senders, 355 messages, 9 lists, per-sender counts and unread counts, per-folder counts,
total bytes, unsubscribe methods and the DKIM gate. All match.

**Speed** (`engine/scripts/bench-bundles.ts`, synthetic Gmail-like account, each message
under one or two labels, on this ARM server):

| | 100,000 messages (160,000 rows) |
| --- | --- |
| Sender bundles, top 50 | 22 ms |
| Domain bundles, top 50 | 20 ms |
| Subject bundles | 18 ms |
| List bundles, top 50 | 8 ms |
| Size buckets | 43 ms |
| Age buckets | 62 ms |
| Message count | 5 ms |
| Filling the index | 27 s (5,900 rows/s) |

Every query is answered from one covering index (checked with `explain query plan`).
Size and age scan all primary rows of the account, so they grow with the mailbox; the
others also scan, but only the index.

**Filling is the weak spot.** The rate drops as the index grows, because inserts scatter
across the covering indexes. A million-message fill was started and is reported in the
engineering log; for a first full index of a large mailbox, creating the bundle indexes
after the load instead of before is the obvious next thing to try.

## 5. Stubs

- **`ActionQueue`**, **`Classifier`**: interfaces only, in `engine/src/core/`.
- **`ActionPipeline`**: a working `PhasedPipeline` on `@mt3o/middleware-pipe`
  (`composeStack`, one run per chunk, phases taken from the library's registry by name).
  Check → Prepare → Execute → Settle, hooks registered by name, a timeout on every hook,
  each finished phase reported, and the failed phase named. The executor is the innermost
  layer; if it were missing, the library now rejects instead of returning `{}`. The queue
  does not import the library.

**The dependency is a local tarball** (`engine/vendor/mt3o-middleware-pipe-1.1.0.tgz`).
It must become `^1.1.0` from npm before anything is built on this past the spike; npm
still has only 1.0.0.

## 6. Rough edges

ImapFlow on Bun:

- **Without an `error` listener, a dropped connection is an uncaught exception.** The
  adapter registers one.
- **`UID FETCH n:*` returns the newest message even when its UID is below `n`.** This is
  IMAP, not ImapFlow, but it bites an incremental indexer: the adapter's caller filters it.
- **A fetch on an empty folder** has to be skipped; the adapter checks `exists` first.
- **STARTTLS by IP** needs `tls.servername` (above).

Around it:

- **`kysely-bun-sqlite` 0.4.0 wants Kysely `^0.28`**; the current Kysely is 0.29. Pinned to 0.28.
- **`@mt3o/middleware-pipe` lists `zod` as an optional peer, but its build imports it
  unconditionally.** Without `zod` installed, the import fails. Worth fixing in the library
  before publishing 1.1.0.
- **Small commits are slow once the index is large.** New rows land all over six covering
  indexes, and each commit writes every page it touched. Writing 5,000 rows per
  transaction instead of 500 made a 100,000-message fill 4.6 times faster.

## Not done, on purpose or not

- `ActionQueue` and the classifier have no implementation (out of the spike's scope).
- **No lint setup yet.** TypeScript is strict and clean; ESLint is not configured.
- **`Authentication-Results` is trusted too easily.** The engine reads the topmost header,
  which the receiving server adds, but does not check that header's server name against
  the account's own provider. A sender can't forge the top one on Gmail, but this should
  be an explicit check before the DKIM gate guards a real unsubscribe.
- **DKIM alignment has no public-suffix list.** "Aligned" means the same domain, or one a
  subdomain of the other.
- **After a `UIDVALIDITY` change the folder is fetched again from scratch.** Re-anchoring
  by Message-ID, which doc 03 describes, would save that fetch.
- **The dedup cuckoo filter** from doc 03 is not built; nothing here needed it yet.
- **Open in Gmail** URL shapes (`rfc822msgid:` search against the hex message ID) were not
  tested: that needs a signed-in browser.
- **Migrations and concurrent engines:** a second process waits on SQLite's lock (30 s
  busy timeout). The explicit startup lock from doc 03 is not there.
- Tests cover the core against the in-memory mailbox and the SQLite adapter against an
  in-memory database (35 tests). The ImapFlow adapter is covered only by the live scripts.
