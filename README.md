# Slopshooter

Unofficial tracker of the AI-detection verdicts [@pangram](https://x.com/pangram) posts on X.
People tag the bot to check whether a post is AI slop; this site scores the taggers — who
actually has an eye for it?

Full background research (bot behavior, thread topology, reply-format history, cost analysis)
lives in [docs/RESEARCH.md](docs/RESEARCH.md).

## How it works

```
GitHub Actions (cron */15)                        Cloudflare
┌──────────────────────────────┐          ┌─────────────────────────┐
│ pipeline/poll.ts (Bun)       │  D1 HTTP │  D1 (sqlite)            │
│  poll @pangram replies       │─────────▶│  verdicts / quarantine  │
│  via FxTwitter (free)        │   API    │  ingest_state           │
│  → parse verdict template    │          └───────────┬─────────────┘
│  → hydrate summons + checked │                      │ binding
│    post (tagger attribution) │          ┌───────────▼─────────────┐
└──────────────────────────────┘          │  SvelteKit on Workers   │
                                          │  leaderboard UI         │
                                          └─────────────────────────┘
```

Key domain facts the code leans on (verified Aug 2026, see research doc):

- The bot replies **to the tagger**, so `in_reply_to_user_id` on a verdict is the leaderboard
  subject. The checked post is one hop further (summons' reply-to, or its quoted tweet).
- Verdicts are a fixed 3-way template (AI / human / mixed) in the reply text. Numeric
  percentages only exist in the linked report's OG image — deferred to a v2 enricher
  (`pct_ai` column already exists).
- The template **has drifted twice in nine weeks**. Unrecognized replies that still carry a
  `pangram.com/history/` link land in the `quarantine` table and the poll run emits a CI
  warning. When that fires, extend `TEMPLATES` in `pipeline/lib/parser.ts` (with a test).

## Setup

```sh
bun install
bunx wrangler login

# 1. Create the database, then paste the printed database_id into wrangler.jsonc
bunx wrangler d1 create slopshooter

# 2. Apply migrations (migrations/ is generated from src/lib/server/db/schema.ts)
bun run db:migrate:remote

# 3. Check the FxTwitter fetch + parse before writing anything (needs no keys)
bun run poll -- --dry-run --max-pages=2
cp .env.example .env   # fill in the D1 values

# 4. First real ingest + deploy
bun run poll
bun run deploy
```

Then add the three values from `.env.example` as GitHub Actions secrets and the
`.github/workflows/poll.yml` cron takes over.

> **Data source:** tweets come from FxTwitter's free, keyless public API
> (`api.fxtwitter.com/2`), which runs on FxEmbed's own X account pool and can stop without
> notice. Its field mapping lives in `pipeline/lib/fxtwitter.ts#normalizeTweet` only.
> (twitterapi.io, the original paid source, shut down on 2026-12-19.)

## Local dev

```sh
bun run db:migrate:local   # local D1 in .wrangler/
bun run dev                # adapter emulates the DB binding from wrangler.jsonc
```

To get real data locally, run the poller against remote D1 (it's the same database the
deployed site reads), or point `--dry-run` output wherever you like.

## Backfill

```sh
bun run poll -- --ignore-cursor --max-pages=500
```

walks the timeline as far as FxTwitter allows — the last ~3,200 statuses, about three months. For anything
older, `bun run backfill` sweeps the Wayback CDX index for archived bot-status URLs and
hydrates the ids the database lacks through FxTwitter. Coverage is only what the archive
captured.

## Costs

| Thing | Cost |
| --- | --- |
| FxTwitter (tweets) | free |
| Cloudflare Workers + D1 | free tier |
| GitHub Actions (public repo) | free |

## Stats & framing

- **Score** = average over a tagger's checks of AI = 1, Mixed = ½, Human = 0 (`scoreOf` in
  `src/lib/format.ts`). Minimum 5 checks to rank.
- This measures **agreement with Pangram**, not ground truth — Pangram has documented false
  positives, especially on short text (the bot's own short-text disclaimer is stored per
  row as `short_text_disclaimer`).
- Taggers are scored, never the authors of checked posts.
