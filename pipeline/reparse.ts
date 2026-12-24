/**
 * Re-run the parser over the quarantine table, so a parser fix reaches rows
 * that were already quarantined (the poller never revisits them).
 *
 * Usage:
 *   bun run pipeline/reparse.ts             # move now-parseable rows into verdicts
 *   bun run pipeline/reparse.ts --dry-run   # report what would move; write nothing
 *
 * A row that now parses as a verdict is re-fetched through FxTwitter for its
 * tagger, summons and expanded history link, written with the shared upsert,
 * then deleted from quarantine. If the tweet can no longer be fetched, the row
 * is built from the stored text alone: tagger = the handle the reply addresses
 * first, time from the snowflake id, no history uuid. Rows that now parse as
 * image/video-only checks are deleted (excluded by decision, not drift). Everything
 * else stays quarantined.
 */
import { boolArg, requireEnv } from './lib/cli';
import { D1HttpClient } from './lib/d1';
import { FxTwitterClient, snowflakeToUnixSeconds } from './lib/fxtwitter';
import { BOT_HANDLE, hydrateAndResolve, printRows, writeVerdicts, type PendingVerdict } from './lib/ingest';
import { parseVerdictReply } from './lib/parser';
import type { NormalizedTweet } from './lib/types';

/** Bound-parameter cap per D1 statement. */
const CHUNK = 100;

/** Fallback when FxTwitter can't return the tweet: what the stored text alone tells us. */
function fromStoredText(id: string, text: string): NormalizedTweet {
	return {
		id,
		text,
		// Exact to the millisecond, so not flagged as a failed date mapping.
		createdAt: snowflakeToUnixSeconds(id),
		createdAtDerived: false,
		authorId: null,
		authorHandle: BOT_HANDLE,
		inReplyToTweetId: null,
		inReplyToUserId: null,
		// X puts the replied-to account first in the reply's leading mentions.
		inReplyToHandle: text.match(/^@(\w{1,15})/)?.[1] ?? null,
		quotedTweetId: null,
		quotedAuthorHandle: null,
		expandedUrls: []
	};
}

async function main() {
	const dryRun = boolArg('dry-run');
	const d1 = new D1HttpClient(
		requireEnv('CLOUDFLARE_ACCOUNT_ID'),
		requireEnv('CLOUDFLARE_D1_DATABASE_ID'),
		requireEnv('D1_API_TOKEN')
	);
	const api = new FxTwitterClient();

	const rows = await d1.query<{ tweet_id: string; raw_text: string }>('SELECT tweet_id, raw_text FROM quarantine');
	const nowVerdict = rows.filter((r) => parseVerdictReply(r.raw_text, []).kind === 'verdict');
	const nowMedia = rows.filter((r) => parseVerdictReply(r.raw_text, []).kind === 'media');

	// Re-fetch for enrichment; the live tweet's expanded urls also recover the history uuid.
	const live = new Map((await api.tweetsByIds(nowVerdict.map((r) => r.tweet_id))).map((t) => [t.id, t]));
	const pending: PendingVerdict[] = [];
	let fallbacks = 0;
	for (const r of nowVerdict) {
		let tweet = live.get(r.tweet_id);
		let parsed = tweet ? parseVerdictReply(tweet.text, tweet.expandedUrls) : null;
		if (!tweet || parsed?.kind !== 'verdict') {
			tweet = fromStoredText(r.tweet_id, r.raw_text);
			parsed = parseVerdictReply(tweet.text, tweet.expandedUrls);
			fallbacks++;
		}
		if (parsed.kind === 'verdict') pending.push({ tweet, parsed });
	}
	const resolved = await hydrateAndResolve(api, pending);

	console.log(
		`Quarantine: ${rows.length} row(s). ${resolved.length} now parse as verdicts (${fallbacks} from stored text only), ${nowMedia.length} as image/video-only checks; ${rows.length - resolved.length - nowMedia.length} stay quarantined.`
	);
	if (dryRun) {
		printRows(resolved, 50);
		console.log('(dry run — nothing written)');
		return;
	}

	await writeVerdicts(d1, resolved, Math.floor(Date.now() / 1000));
	const clear = [...resolved.map((r) => r.verdictTweetId), ...nowMedia.map((r) => r.tweet_id)];
	for (let i = 0; i < clear.length; i += CHUNK) {
		const chunk = clear.slice(i, i + CHUNK);
		await d1.query(`DELETE FROM quarantine WHERE tweet_id IN (${chunk.map(() => '?').join(', ')})`, chunk);
	}
	console.log(`Moved ${resolved.length} row(s) into verdicts; cleared ${clear.length} from quarantine.`);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
