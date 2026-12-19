import { expect, test } from 'bun:test';
import { TwitterApiClient } from './lib/twitterapi';

test('poll, backfill and hydration use the selected key and retain reply IDs', async () => {
	const original = globalThis.fetch;
	const keys = ['VERDICT_PROVIDER', 'TWITTERAPI_IO_KEY', 'BLIPBIRD_API_KEY'];
	const before = new Map(keys.map((name) => [name, process.env[name]] as const));
	const calls: string[] = [];
	try {
		process.env.VERDICT_PROVIDER = 'blipbird';
		process.env.TWITTERAPI_IO_KEY = 'old';
		delete process.env.BLIPBIRD_API_KEY;
		expect(() => TwitterApiClient.fromEnv()).toThrow('BLIPBIRD_API_KEY');
		process.env.BLIPBIRD_API_KEY = 'new';
		const api = TwitterApiClient.fromEnv();
		globalThis.fetch = (async (url: URL, init: RequestInit) => {
			calls.push(`${url.host}${url.pathname} ${new Headers(init.headers).get('X-API-Key')}`);
			const tweets = [{ id: '123', inReplyToId: '99', author: { userName: 'bot' } }];
			if (url.pathname.endsWith('last_tweets')) {
				expect(url.searchParams.get('includeReplies')).toBe('true');
				return Response.json({ data: { tweets }, has_next_page: true, next_cursor: 'page2' });
			}
			if (url.pathname.endsWith('advanced_search')) {
				expect(url.searchParams.get('cursor')).toBe('cursor');
			}
			return Response.json({ tweets });
		}) as unknown as typeof fetch;
		const page = await api.userLastTweets('bot');
		expect(page.nextCursor).toBe('page2');
		expect(page.tweets[0].inReplyToTweetId).toBe('99');
		expect((await api.searchAdvanced('from:bot', 'cursor')).tweets[0].id).toBe('123');
		expect((await api.tweetsByIds(['123']))[0].authorHandle).toBe('bot');
		delete process.env.VERDICT_PROVIDER;
		await TwitterApiClient.fromEnv().tweetsByIds(['123']);
		expect(calls).toEqual([
			'api.blipbird.com/twitter/user/last_tweets new',
			'api.blipbird.com/twitter/tweet/advanced_search new',
			'api.blipbird.com/twitter/tweets new',
			'api.twitterapi.io/twitter/tweets old'
		]);
	} finally {
		globalThis.fetch = original;
		for (const [key, value] of before) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});
