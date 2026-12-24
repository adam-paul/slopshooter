/**
 * Deep backfill: recover verdicts older than the poller can reach (FxTwitter's
 * timeline goes back ~3,200 statuses, about three months) from the Wayback Machine's CDX index of
 * archived bot-status URLs, hydrating each missing id through FxTwitter.
 *
 * Usage:
 *   bun run pipeline/backfill.ts             # sweep, hydrate ids missing from D1, upsert
 *   bun run pipeline/backfill.ts --dry-run   # same, but print instead of writing
 *
 * Never touches ingest_state — the cron's cursor belongs to poll.ts alone.
 * Writes are the shared upsert, so overlap with existing rows repairs
 * enrichment instead of duplicating. Hydration is one lookup per id, ~300 ms
 * apart, so a sweep of a few thousand ids takes a while.
 */
import { boolArg, requireEnv } from './lib/cli';
import { D1HttpClient } from './lib/d1';
import {
	BOT_HANDLE,
	hydrateAndResolve,
	logDriftWarning,
	printRows,
	writeQuarantine,
	writeVerdicts,
	type PendingVerdict,
	type Quarantined
} from './lib/ingest';
import { FxTwitterClient } from './lib/fxtwitter';
import { parseVerdictReply } from './lib/parser';

/** Free Wayback CDX index: archived bot-status URLs -> tweet ids. Best effort. */
async function fetchWaybackIds(): Promise<string[]> {
	const ids = new Set<string>();
	for (const host of ['twitter.com', 'x.com']) {
		// Pre-rename captures live under the old handle's path.
		for (const handle of ['pangram', 'pangramlabs']) {
			// matchType=prefix, not a trailing wildcard — the wildcard form silently
			// returns nothing for path prefixes (verified live 2026-08-09).
			const url = `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(`${host}/${handle}/status`)}&matchType=prefix&output=text&fl=original&collapse=urlkey&limit=10000`;
			try {
				const res = await fetch(url);
				if (!res.ok) {
					console.log(`  CDX ${host}/${handle}: HTTP ${res.status}`);
					await res.body?.cancel();
					continue;
				}
				const text = await res.text();
				let n = 0;
				for (const m of text.matchAll(/\/status(?:es)?\/(\d{10,20})/g)) {
					ids.add(m[1]);
					n++;
				}
				console.log(`  CDX ${host}/${handle}: ${n} archived status urls`);
			} catch (err) {
				// CDX is best-effort; a dead endpoint must not kill the backfill.
				console.log(`  CDX ${host}/${handle}: failed (${err instanceof Error ? err.message : err})`);
			}
		}
	}
	return [...ids];
}

async function main() {
	const dryRun = boolArg('dry-run');
	const api = new FxTwitterClient();
	const d1 = dryRun
		? null
		: new D1HttpClient(
				requireEnv('CLOUDFLARE_ACCOUNT_ID'),
				requireEnv('CLOUDFLARE_D1_DATABASE_ID'),
				requireEnv('D1_API_TOKEN')
			);
	// Read-only D1 for dry-run: lets the sweep skip ids the tables already hold
	// (else a dry run would look up thousands of archived ids the wet run skips).
	const d1Read =
		d1 ??
		(process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_D1_DATABASE_ID && process.env.D1_API_TOKEN
			? new D1HttpClient(
					process.env.CLOUDFLARE_ACCOUNT_ID,
					process.env.CLOUDFLARE_D1_DATABASE_ID,
					process.env.D1_API_TOKEN
				)
			: null);

	const waybackIds = await fetchWaybackIds();
	if (!d1Read) {
		console.log(
			`Wayback: ${waybackIds.length} archived ids. DB filter unavailable (no credentials in dry-run); skipping hydration — the wet run hydrates only ids missing from verdicts.`
		);
		return;
	}
	const existing = new Set<string>(
		(await d1Read.query<{ verdict_tweet_id: string }>('SELECT verdict_tweet_id FROM verdicts')).map(
			(r) => r.verdict_tweet_id
		)
	);
	// Ids whose stored text STILL matches no template would just re-quarantine
	// on every run — exclude them until a parser fix makes them parseable.
	const stillUnparseable = new Set<string>();
	for (const q of await d1Read.query<{ tweet_id: string; raw_text: string }>(
		'SELECT tweet_id, raw_text FROM quarantine'
	)) {
		if (parseVerdictReply(q.raw_text, []).kind !== 'verdict') stillUnparseable.add(q.tweet_id);
	}
	const todo = waybackIds.filter((id) => !existing.has(id) && !stillUnparseable.has(id));
	console.log(`Wayback: ${waybackIds.length} archived ids, ${todo.length} not in the database.`);
	if (todo.length === 0) return;

	const pending: PendingVerdict[] = [];
	const quarantined: Quarantined[] = [];
	let fetched = 0;
	let media = 0;
	let skipped = 0;
	for (const t of await api.tweetsByIds(todo)) {
		if (t.authorHandle && t.authorHandle.toLowerCase() !== BOT_HANDLE) continue;
		fetched++;
		const parsed = parseVerdictReply(t.text, t.expandedUrls);
		if (parsed.kind === 'verdict') pending.push({ tweet: t, parsed });
		else if (parsed.kind === 'unrecognized') quarantined.push({ tweet: t, reason: parsed.reason });
		else if (parsed.kind === 'media') media++;
		else skipped++;
	}

	const rows = await hydrateAndResolve(api, pending);
	const now = Math.floor(Date.now() / 1000);
	let upserted = 0;
	if (d1) {
		upserted = await writeVerdicts(d1, rows, now);
		await writeQuarantine(d1, quarantined, now);
	} else {
		printRows(rows);
	}
	console.log(
		`Wayback: ${fetched} bot tweets hydrated, ${pending.length} verdicts, ${quarantined.length} quarantined, ${media} image/video-only excluded, ${skipped} non-verdict${d1 ? `, ${upserted} upserted` : ' (dry run — nothing written)'}`
	);
	logDriftWarning(quarantined.length);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
