# 2026-12-05 — engine spike

## Done

- Built the engine spike from doc 05 in `engine/`: ports and indexer in the core, adapters
  for ImapFlow, SQLite (Kysely) and an in-memory mailbox, the phased action pipeline on
  middleware-pipe, configuration through config-layers, a CLI as composition root.
- Smoke-tested ImapFlow under Bun 1.3.14 on a Dovecot test mailbox and on Gmail.
- Indexed both accounts live; checked the test mailbox's index against the seeder manifest.
- Results and open ends: `docs/06-engine-spike-results.md`.

## Conclusions

- Gmail app passwords work through ImapFlow. `X-GM-MSGID` is the same under every label.
- Gmail has `CONDSTORE` but no `QRESYNC` and no `PREVIEW`, so the sync must work without
  `QRESYNC`, and the preview must work without RFC 8970.
- Counting a Gmail message once is a write-time job (`is_primary`), not a query-time one.

## Hard parts

- **The index fill was 20 times slower than expected, and the first three guesses were
  wrong.** A 100,000-message synthetic fill ran at 940 rows/s although one 500-row insert
  took 22 ms on its own. Guesses that were wrong: Kysely compiling a 13,500-parameter
  statement; SQLite's 2 MB page cache; one bad index. What found it was varying one
  property of the data at a time: only *random sizes* slowed it down. `size` is the
  trailing column of the six covering indexes, so random sizes scatter each batch across
  all their pages, and every commit writes every touched page. Fix: one transaction per
  5,000 rows. Lesson: measure with data shaped like real mail; monotonic test data hides
  index-write costs completely.
- **De-duplicating labels inside the bundle query cost 3.7 times the query.** Moved to an
  `is_primary` column and partial indexes. The partial indexes are only used when the
  query says `is_primary = 1` as a literal, not as a bound parameter: in Kysely that means
  a raw `sql` fragment.
- **Testing `BODY.PEEK` honestly needs a read-write folder.** Opened read-only, the server
  can't set `\Seen` whatever the client does, so the test would pass for the wrong reason.

- **The first version had a data-loss bug that every test passed.** ImapFlow's `search()`
  resolves `false` when the server refuses, and `(uids || [])` turned that into "no
  messages", which the indexer acted on by deleting the folder's rows. The in-memory
  mailbox could not fail, so no test could see it. An independent review found it. Two
  lessons: a fake that can't fail hides exactly the bugs that matter, and an "empty"
  answer that triggers a delete must be told apart from "no answer".
- **Searching a header as text is not parsing it.** The first DKIM check used `split(";")`
  and regexes. It both missed the common OpenDKIM format and accepted forged results
  hidden in quoted strings and comments. Anything that gates an action on a
  sender-influenced header needs a real tokenizer and adversarial tests.

## Observations

- A Gmail app password as Google shows it has spaces. `source .env` in a shell then runs
  part of the password as a command. Read `.env` with `bun --env-file` or a parser, never
  by sourcing it. (This happened once in this session: one four-character group of the
  app password was echoed in a "command not found" message.)
- A million-message synthetic fill takes 23 minutes and makes a 940 MB index; the bundle
  queries on it take 66 to 627 ms. Fill speed, not query speed, is the thing to work on.
- Bun 1.3.14's `TextDecoder` throws on iso-8859-2, windows-1250 and koi8-r. Use `iconv-lite`
  for mail.
- `bun build --compile` bundles ImapFlow, Kysely and the migrations without any
  configuration, as long as migrations are imported statically rather than read from a folder.
- `config-layers` merges nested objects key by key, so an environment layer can override
  `actions.chunkSize` without restating `actions.hookTimeoutMs`.
- TypeScript 7 is what `bun add -d typescript` installs now; the code typechecks under it
  with `strict` and `noUncheckedIndexedAccess`.

## Scripts worth keeping

All three are committed under `engine/scripts/`:

- `smoke.ts` — the live IMAP checks; rerun after any Bun or ImapFlow upgrade.
- `check-against-manifest.ts` — index of the seeded mailbox versus the manifest.
- `bench-bundles.ts` — fill and query timings on a synthetic large account.

Not yet a tool, and should be: a one-command "index both test accounts and check them".
