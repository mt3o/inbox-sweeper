# Inbox Sweeper engine

The core engine: IMAP indexing into SQLite and the bundle queries. Runs on Bun.
This is the spike from `docs/05-engine-delegation-brief.md`; results are in
`docs/06-engine-spike-results.md`.

## Layout

| Path | What it is |
| --- | --- |
| `src/core/` | Domain types, ports, the indexer, header parsing. Imports nothing outside `core/`. |
| `src/adapters/imapflow/` | `MessageSource` over ImapFlow. |
| `src/adapters/sqlite/` | `MailStore` and `BundleQuery` over `bun:sqlite` with Kysely, plus migrations. |
| `src/adapters/memory/` | An in-memory mailbox behind `MessageSource`, for tests. |
| `src/actions/` | `ActionPipeline` on `@mt3o/middleware-pipe`. |
| `src/config.ts` | Configuration through `config-layers`. |
| `src/cli.ts` | Composition root for the headless engine. |
| `scripts/` | Smoke test, manifest check, benchmark. |
| `vendor/` | `@mt3o/middleware-pipe` 1.1.0 as a local tarball, until it is on npm. |

## Commands

```sh
bun install
bun test                 # unit tests, no network
bun run typecheck
bun run compile          # single binary in dist/

# Live checks. They read TEST_IMAP_* and TEST_GMAIL_* from the repository's .env.
bun --env-file=../.env run scripts/smoke.ts

# Index a mailbox and look at its bundles. The password comes from the environment.
INBOX_SWEEPER_IMAP_PASSWORD=… bun run src/cli.ts index --host HOST --user ADDRESS --db /tmp/index.sqlite
bun run src/cli.ts bundles --user ADDRESS --db /tmp/index.sqlite --by sender
bun run scripts/check-against-manifest.ts --db /tmp/index.sqlite --user ADDRESS
```

`.env` values with spaces (a Gmail app password as Google shows it) must be read with
`--env-file` or quoted; sourcing the file in a shell breaks on them.
