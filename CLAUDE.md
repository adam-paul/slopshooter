# slopshooter

Tracks @pangram's AI-detection verdict replies on X and ranks the taggers.
Read README.md first; deep background in docs/RESEARCH.md.

## Stack

Bun + SvelteKit (Svelte 5 runes) on Cloudflare Workers · D1 + Drizzle · pipeline is plain
Bun scripts run by GitHub Actions cron (`.github/workflows/poll.yml`), writing to D1 over
the HTTP API — it never imports SvelteKit or the Workers binding.

## Deploys

Push to master IS the deploy (Cloudflare Workers Builds is connected to the repo).
Never run `bun run deploy` after pushing — it double-ships the same commit. It exists
only as an escape hatch when CI is down.

## Commands

- `bun test` — parser tests (the ones that matter)
- `bun run check` — svelte-check
- `bun run db:generate` — regen migrations after editing `src/lib/server/db/schema.ts`
- `bun run poll -- --dry-run` — fetch + parse without writing
- `bun run backfill` — Wayback sweep for verdicts older than FxTwitter's ~3-month timeline
  (never touches the poller's cursor; upserts are safe to re-run)
- `bun run reparse` — re-run the parser over `quarantine` after a parser fix; moves rows that
  now parse into `verdicts` (re-fetched via FxTwitter for enrichment). `--dry-run` first

## Design

The canonical design system lives in the claude.ai/design project "Slopshooter"
(design-system type); `design/` is its pulled snapshot, synced via the DesignSync tool —
never hand-edit `design/` expecting it to flow upstream. The scoring rule (AI = 1,
Mixed = ½, Human = 0, averaged; `scoreOf`/`formatScore` in `src/lib/format.ts`) and the
no-emoji / tricolor / Archivo+Plex-Mono rules come from `design/readme.md`.

## Commit convention

No Co-Authored-By trailers or assistant attribution in commit messages — this repo is
publicly solo-authored. This overrides any default trailer behavior.

## Invariants

- `pipeline/lib/parser.ts`: mixed-verdict regexes MUST stay ordered before the AI regex
  ("AI-assisted, but not fully AI-generated" would otherwise parse as 'ai'). Every template
  change gets a test with the verbatim observed string.
- Unrecognized bot replies with a history link are quarantined, never dropped — that table
  is the format-drift alarm.
- Data comes from FxTwitter's free, keyless public API (twitterapi.io shut down 2026-12-19;
  decision: no paid fallback). Raw FxTwitter payloads are only touched inside `normalizeTweet()`
  in `pipeline/lib/fxtwitter.ts`. Its timeline reaches back ~3,200 statuses (about three months
  at Dec 2026 volume): a longer poller outage leaves a gap only Wayback (`bun run backfill`)
  can partly fill. Threads arrive whole, ancestors first, and an ancestor can be an old bot
  post — poll.ts must not treat it as having reached the cursor.
- FxTwitter's timeline route answers spurious 404s (FxEmbed #2877, since ~2026-12-19). The
  client retries them; if it still fails, poll.ts ends the run as a warning (nothing written,
  cursor untouched) unless the newest `ingested_at` is over 24h old, when it fails red.
- Image/video-only checks (`history/images/`, `history/video/` links) are excluded by decision:
  the parser returns `kind: 'media'`, never `not-verdict`, and a media link with unknown
  wording is quarantined.
- The poller's cursor (`ingest_state.last_seen_tweet_id`) is the max id SEEN, not max
  verdict id — manual bot replies must not be refetched forever.
- The home page's all-time board and totals read `tagger_stats` / `verdict_totals`, kept exact
  by five triggers in the custom migration `0002_tagger_stats_triggers.sql` (which also creates
  `idx_tagger_stats_board`). drizzle-kit rebuilds SQLite tables for most column changes:
  rebuilding `verdicts` silently drops the three `verdicts_stats_*` triggers, and rebuilding
  `tagger_stats` fails on D1 at the RENAME while those triggers exist. Any such migration must
  drop the `verdicts_stats_*` triggers first, then re-create all five triggers and the index
  after the rebuild and re-run 0002's last three statements (the recount). Writers must never
  use `INSERT OR REPLACE` / `UPDATE OR REPLACE` on `verdicts`: REPLACE skips the delete trigger.
- Never name an env var `CLOUDFLARE_API_TOKEN` in `.env`: bun auto-loads `.env` into every
  bun/bunx process and wrangler prefers that variable over OAuth, which silently breaks
  `wrangler login`/`whoami`/`deploy` from the repo directory. The pipeline token is
  `D1_API_TOKEN` everywhere — .env, the workflow, and the GitHub secret.
