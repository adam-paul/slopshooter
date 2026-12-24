import type { NormalizedTweet, TweetSource } from './types';

const BASE = 'https://api.fxtwitter.com/2';
// FxTwitter answers without a User-Agent today but rejected UA-less requests
// in Dec 2026 testing; send a generic one (no project or owner details).
const USER_AGENT = 'Mozilla/5.0 (compatible; verdict-poller/1.0)';
/** Gap between single-status lookups — a shared free service, so stay gentle. */
const LOOKUP_INTERVAL_MS = 300;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * FxTwitter could not serve the request after retries. Since ~2026-12-19 its
 * profile/timeline routes intermittently answer 404 for accounts that exist
 * (FxEmbed issue #2877); callers treat this as an outage, not as bad data.
 */
export class SourceUnavailableError extends Error {}

/**
 * Client for FxTwitter's free, keyless public API (https://api.fxtwitter.com/2,
 * run by FxEmbed on its own X account pool — it can go away without notice).
 *
 * The profile timeline with replies returns each verdict thread whole:
 * checked post, summons and bot reply as consecutive statuses. Every status
 * seen is cached, so hydration (tweetsByIds) is usually free and only falls
 * back to one /status/{id} lookup per id the timeline didn't include.
 */
export class FxTwitterClient implements TweetSource {
	private seen = new Map<string, NormalizedTweet>();

	/**
	 * GET with retries on network errors, 429 and 5xx — and on 404 when
	 * `retry404` is set (the timeline route's spurious 404s; on /status/{id} a
	 * 404 means the tweet is gone). Persistent failure of those kinds throws
	 * SourceUnavailableError.
	 */
	private async get(path: string, params: Record<string, string> = {}, retry404 = false): Promise<any> {
		const url = new URL(BASE + path);
		for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
		const ATTEMPTS = 6;
		for (let attempt = 1; ; attempt++) {
			let res: Response;
			try {
				res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
			} catch (err) {
				if (attempt < ATTEMPTS) {
					await sleep(3000 * attempt);
					continue;
				}
				throw new SourceUnavailableError(`fxtwitter ${path} -> ${err instanceof Error ? err.message : err}`);
			}
			const transient = res.status === 429 || res.status >= 500 || (retry404 && res.status === 404);
			if (transient && attempt < ATTEMPTS) {
				await res.body?.cancel();
				await sleep(5000 * attempt);
				continue;
			}
			if (!res.ok) {
				const msg = `fxtwitter ${path} -> HTTP ${res.status} after ${attempt} attempt(s): ${(await res.text()).slice(0, 300)}`;
				throw transient ? new SourceUnavailableError(msg) : new Error(msg);
			}
			return res.json();
		}
	}

	/** One page of a user's timeline including replies, newest first. */
	async userReplies(
		handle: string,
		cursor?: string
	): Promise<{ tweets: NormalizedTweet[]; nextCursor: string | null }> {
		const json = await this.get(
			`/profile/${handle}/statuses`,
			{ with_replies: 'true', count: '100', ...(cursor ? { cursor } : {}) },
			true
		);
		// Results are statuses; 'thread' entries (seen in walks) wrap several.
		const raw: any[] = (json?.results ?? []).flatMap((r: any) => (r?.type === 'thread' ? (r.statuses ?? []) : [r]));
		const tweets = raw.filter((s) => s?.id).map(normalizeTweet);
		for (const t of tweets) this.seen.set(t.id, t);
		const next = json?.cursor?.bottom ?? null;
		// A repeated cursor means the end of the reachable timeline.
		return { tweets, nextCursor: next && next !== cursor ? String(next) : null };
	}

	/**
	 * Hydration by id. Enrichment only (the tagger is on the verdict itself),
	 * so a failed lookup is logged and skipped, never fatal.
	 */
	async tweetsByIds(ids: string[]): Promise<NormalizedTweet[]> {
		const out: NormalizedTweet[] = [];
		let failed = 0;
		for (const id of ids) {
			const cached = this.seen.get(id);
			if (cached) {
				out.push(cached);
				continue;
			}
			await sleep(LOOKUP_INTERVAL_MS);
			try {
				const json = await this.get(`/status/${id}`);
				if (json?.status?.id) {
					const t = normalizeTweet(json.status);
					this.seen.set(t.id, t);
					out.push(t);
				} else failed++;
			} catch {
				failed++;
			}
		}
		if (failed > 0) {
			console.log(
				`::warning title=Hydration lookups skipped::${failed} of ${ids.length} tweet(s) could not be fetched from FxTwitter (deleted, protected or unavailable); affected rows lack summons/checked-post enrichment.`
			);
		}
		return out;
	}
}

function str(v: unknown): string | null {
	if (v === null || v === undefined) return null;
	const s = String(v);
	return s.length > 0 ? s : null;
}

/** The only function that reads a raw FxTwitter status. */
export function normalizeTweet(s: any): NormalizedTweet {
	const id = str(s.id) ?? '';
	const facets: any[] = s.raw_text?.facets ?? [];
	const replyHandle = str(s.replying_to?.screen_name);
	// FxTwitter gives the reply target's handle but not its user id; the
	// matching mention facet carries the id.
	const replyMention = replyHandle
		? facets.find((f) => f?.type === 'mention' && String(f.original ?? '').toLowerCase() === replyHandle.toLowerCase())
		: undefined;
	const ts = Number(s.created_timestamp);
	const hasTs = Number.isFinite(ts) && ts > 0;
	return {
		id,
		// `text` already has t.co links replaced by their targets.
		text: s.text ?? '',
		createdAt: hasTs ? Math.floor(ts) : snowflakeToUnixSeconds(id),
		createdAtDerived: !hasTs,
		authorId: str(s.author?.id),
		authorHandle: str(s.author?.screen_name),
		inReplyToTweetId: str(s.replying_to?.status),
		inReplyToUserId: str(replyMention?.id),
		inReplyToHandle: replyHandle,
		quotedTweetId: str(s.quote?.id),
		quotedAuthorHandle: str(s.quote?.author?.screen_name),
		expandedUrls: facets
			.filter((f) => f?.type === 'url')
			.map((f) => f.replacement ?? f.original)
			.filter(Boolean)
	};
}

const TWITTER_EPOCH_MS = 1288834974657;

/** Snowflake ids encode their creation time. Returns unix seconds, 0 on failure. */
export function snowflakeToUnixSeconds(id: string): number {
	try {
		return Math.floor((Number(BigInt(id) >> 22n) + TWITTER_EPOCH_MS) / 1000);
	} catch {
		return 0;
	}
}
