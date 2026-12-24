import { describe, expect, test } from 'bun:test';
import { parseVerdictReply } from './lib/parser';
import { normalizeTweet, snowflakeToUnixSeconds } from './lib/fxtwitter';

const UUID = 'c1bcb03f-bd5d-44c7-a410-922f3b808d1b';
const HISTORY_URL = `https://www.pangram.com/history/${UUID}`;

// Template strings below are verbatim from observed bot replies (see docs/RESEARCH.md).

describe('current template (Aug 2026)', () => {
	test('AI verdict with reply mentions, disclaimer, and t.co link', () => {
		const r = parseVerdictReply(
			'@someuser We believe that this entire text is AI. Disclaimer: For text under 75 words, results may be less accurate. https://t.co/abc123',
			[HISTORY_URL]
		);
		expect(r).toEqual({
			kind: 'verdict',
			label: 'ai',
			historyUuid: UUID,
			truncated: false,
			fromImage: false,
			fromLink: false,
			shortTextDisclaimer: true
		});
	});

	test('human verdict', () => {
		const r = parseVerdictReply(
			'@Thom_Wolf @pangram We believe that this entire text is human-written. https://t.co/x',
			[HISTORY_URL]
		);
		expect(r.kind).toBe('verdict');
		if (r.kind === 'verdict') {
			expect(r.label).toBe('human');
			expect(r.shortTextDisclaimer).toBe(false);
		}
	});

	test('mix verdict (verbatim observed wording)', () => {
		const r = parseVerdictReply(
			'@u We believe that this entire text is a mix of AI and human-written content. https://t.co/x',
			[HISTORY_URL]
		);
		expect(r.kind).toBe('verdict');
		if (r.kind === 'verdict') expect(r.label).toBe('mix');
	});

	test('mix verdict (defensive "this text" variant)', () => {
		const r = parseVerdictReply(
			'@u We believe that this text is a mix of AI and human-written content. https://t.co/x',
			[HISTORY_URL]
		);
		expect(r.kind).toBe('verdict');
		if (r.kind === 'verdict') expect(r.label).toBe('mix');
	});
});

describe('legacy templates (Feb–Jul 2026)', () => {
	test('"We are confident … fully AI-generated" (Feb–May)', () => {
		const r = parseVerdictReply(
			'@a @b We are confident that this document is fully AI-generated https://t.co/x',
			[HISTORY_URL]
		);
		expect(r.kind).toBe('verdict');
		if (r.kind === 'verdict') expect(r.label).toBe('ai');
	});

	test('"We believe … fully AI-generated" (Jun–Jul)', () => {
		const r = parseVerdictReply(
			'@a We believe that this document is fully AI-generated https://t.co/x',
			[HISTORY_URL]
		);
		expect(r.kind).toBe('verdict');
		if (r.kind === 'verdict') expect(r.label).toBe('ai');
	});

	test('AI-assisted is MIX, never AI — ordering regression guard', () => {
		const r = parseVerdictReply(
			'@a We believe that this document is AI-assisted, but not fully AI-generated. Disclaimer: For text under 75 words, results may be less accurate. https://t.co/x',
			[HISTORY_URL]
		);
		expect(r.kind).toBe('verdict');
		if (r.kind === 'verdict') {
			expect(r.label).toBe('mix');
			expect(r.shortTextDisclaimer).toBe(true);
		}
	});

	test('docs-variant mix wordings', () => {
		for (const s of [
			'We believe that this document is a mix of AI-generated, and human-written content.',
			'We believe that this document is a mix of AI-generated, AI-assisted, and human-written content.'
		]) {
			const r = parseVerdictReply(`@a ${s} https://t.co/x`, [HISTORY_URL]);
			expect(r.kind).toBe('verdict');
			if (r.kind === 'verdict') expect(r.label).toBe('mix');
		}
	});

	test('truncation prefix ("Truncated to 2500 words.")', () => {
		const r = parseVerdictReply(
			'@a Truncated to 2500 words. We believe that this document is fully human-written https://t.co/x',
			[HISTORY_URL]
		);
		expect(r.kind).toBe('verdict');
		if (r.kind === 'verdict') {
			expect(r.label).toBe('human');
			expect(r.truncated).toBe(true);
		}
	});

	test('link-extraction + truncation + graded-mix template (verbatim, tweet 2086150647448031518)', () => {
		const r = parseVerdictReply(
			'@lovnexora @arlanr Extracted 5296 words from the link.\n\nTruncated to 2500 words.\n\nWe believe this text is mainly AI, with some human-written content.\n\nhttps://t.co/PfRa2SifNu https://t.co/UFpl8ep2IW',
			[HISTORY_URL]
		);
		expect(r.kind).toBe('verdict');
		if (r.kind === 'verdict') {
			expect(r.label).toBe('mix');
			expect(r.fromLink).toBe(true);
			expect(r.truncated).toBe(true);
			expect(r.fromImage).toBe(false);
		}
	});

	test('mixed-family wordings from the 2026-08-09 backfill quarantine (verbatim)', () => {
		for (const s of [
			'We believe that this text is a mix of AI, AI-assisted, and human-written content.',
			'We believe that this text is a mix of AI and AI-assisted content.',
			'We believe that this document is lightly AI-assisted, but not fully AI-generated.',
			'We believe that this document is moderately AI-assisted, but not fully AI-generated.',
			'We believe that this document is primarily AI-generated with some human-written content',
			'We believe that this document is primarily human-written, with some AI-generated content detected',
			'We believe that the document contains a mix of AI-assisted and human-written content',
			'We believe that this document is mainly AI-generated, with some AI-assisted content.',
			'We are confident that this document is a mix of AI-generated, and human-written content',
			'We are confident that this document is primarily AI-generated with some human-written content',
			'We believe that this document is primarily human-written, with a small amount of AI content detected'
		]) {
			const r = parseVerdictReply(`@a ${s} https://t.co/x`, [HISTORY_URL]);
			expect(r.kind).toBe('verdict');
			if (r.kind === 'verdict') expect(r.label).toBe('mix');
		}
	});

	test('graded-mix inverse wording is also mix (defensive)', () => {
		const r = parseVerdictReply(
			'@a We believe this text is mainly human-written, with some AI content. https://t.co/x',
			[HISTORY_URL]
		);
		expect(r.kind).toBe('verdict');
		if (r.kind === 'verdict') expect(r.label).toBe('mix');
	});

	test('image-OCR prefix ("Extracted 98 words from the image.")', () => {
		const r = parseVerdictReply(
			'@a Extracted 98 words from the image. We believe that this document is fully AI-generated https://t.co/x',
			[HISTORY_URL]
		);
		expect(r.kind).toBe('verdict');
		if (r.kind === 'verdict') {
			expect(r.label).toBe('ai');
			expect(r.fromImage).toBe(true);
		}
	});
});

describe('launch-era template (Dec 2025)', () => {
	test('"AI Detected"', () => {
		const r = parseVerdictReply('@a AI Detected https://t.co/x', [HISTORY_URL]);
		expect(r.kind).toBe('verdict');
		if (r.kind === 'verdict') {
			expect(r.label).toBe('ai');
			expect(r.historyUuid).toBe(UUID);
		}
	});

	test('short-label family (verbatim, 2026-08 backfill quarantine)', () => {
		const cases: Array<[string, string]> = [
			['@LandoInvests @beaverd Fully Human Written\nhttps://t.co/DstqAICQoD', 'human'],
			['@TuhinChakr @sofialomart Truncated to 2500 words.\n\nFully AI Generated\nhttps://t.co/UxlnfiwPGV', 'ai'],
			['@a AI Assisted https://t.co/x', 'mix'],
			['@a Mostly Human, AI Detected https://t.co/x', 'mix']
		];
		for (const [input, expected] of cases) {
			const r = parseVerdictReply(input, [HISTORY_URL]);
			expect(r.kind).toBe('verdict');
			if (r.kind === 'verdict') expect(r.label).toBe(expected);
		}
	});

	test('short-label graded human and self-RT (verbatim, Wayback backfill quarantine)', () => {
		const mostly = parseVerdictReply(
			'@a Mostly human written, with small amount of AI content detected https://t.co/q635Xrt7zG',
			[HISTORY_URL]
		);
		expect(mostly.kind).toBe('verdict');
		if (mostly.kind === 'verdict') expect(mostly.label).toBe('mix');

		const capitalized = parseVerdictReply('@a Mostly Human Written https://t.co/x', [HISTORY_URL]);
		expect(capitalized.kind).toBe('verdict');
		if (capitalized.kind === 'verdict') expect(capitalized.label).toBe('mix');

		const rt = parseVerdictReply(
			'RT @pangram: @Sauers_ @marouane53 AI Detected https://t.co/oIx84Te0eN',
			[HISTORY_URL]
		);
		expect(rt.kind).toBe('not-verdict');
	});

	test('"No AI Detected" is human, not AI', () => {
		const r = parseVerdictReply('@a No AI Detected https://t.co/x', [HISTORY_URL]);
		expect(r.kind).toBe('verdict');
		if (r.kind === 'verdict') expect(r.label).toBe('human');
	});
});

describe('non-verdicts and drift', () => {
	test('manual announcement tweet is not a verdict', () => {
		const r = parseVerdictReply('The bot is back! @pangram is this AI?', []);
		expect(r.kind).toBe('not-verdict');
	});

	test('unknown template WITH history link goes to quarantine, not the floor', () => {
		const r = parseVerdictReply(
			'@a Our verdict: 87% synthetic content. https://t.co/x',
			[HISTORY_URL]
		);
		expect(r.kind).toBe('unrecognized');
	});

	test('uuid extraction from raw text when no expanded urls', () => {
		const r = parseVerdictReply(`@a AI Detected ${HISTORY_URL}`, []);
		expect(r.kind).toBe('verdict');
		if (r.kind === 'verdict') expect(r.historyUuid).toBe(UUID);
	});
});

describe('Dec 2026 formats (verbatim, FxTwitter walk 2026-10-20..12-21)', () => {
	const IMG = 'https://www.pangram.com/history/images/10505506-a36e-50ed-9bb4-3b53a2b90994';

	test('"entire text is AI-assisted." is mix', () => {
		const r = parseVerdictReply(
			'@blondesnmoney @DeItaone We believe that this entire text is AI-assisted.\n\nhttps://www.pangram.com/history/e1aef724-ce4c-42e1-aedf-235a25c700a9',
			[]
		);
		expect(r.kind).toBe('verdict');
		if (r.kind === 'verdict') {
			expect(r.label).toBe('mix');
			expect(r.historyUuid).toBe('e1aef724-ce4c-42e1-aedf-235a25c700a9');
		}
	});

	test('new short-text disclaimer wording sets the flag', () => {
		const r = parseVerdictReply(
			'@sbalujaish @Oneport_ We believe that this entire text is human-written.\n\nhttps://www.pangram.com/history/1cbec5bf-f6e7-40ed-9886-fd324fa6d9c6\n\nText under 100 words may be less accurate.',
			[]
		);
		expect(r.kind).toBe('verdict');
		if (r.kind === 'verdict') {
			expect(r.label).toBe('human');
			expect(r.shortTextDisclaimer).toBe(true);
		}
	});

	test('single image-only check is excluded as media, not dropped as non-verdict', () => {
		const r = parseVerdictReply(
			`@fxxbxr @fff_tt3 Pangram classified this image as Likely AI. Confidence: Medium.\n\n${IMG}`,
			[]
		);
		expect(r).toEqual({ kind: 'media' });
	});

	test('multi-image thread continuation (no mentions) is media', () => {
		const r = parseVerdictReply(
			'Image 1: Likely No AI\nhttps://www.pangram.com/history/images/22097d83-d551-518d-acb0-34c2ba8b3320\n\nImage 2: Likely AI\nhttps://www.pangram.com/history/images/825e7333-9756-56d3-a9a4-c58b1975f8d4',
			[]
		);
		expect(r).toEqual({ kind: 'media' });
	});

	test('text verdict + image line keeps the text verdict and its uuid', () => {
		const r = parseVerdictReply(
			`@uncuredbreach @JBMason We believe that this text is a mix of AI and human-written content.\n\nhttps://www.pangram.com/history/5b1b4811-5622-463d-8e53-444026d66509\n\nPangram classified this image as Unsure. Confidence: Low.\n\n${IMG}`,
			[]
		);
		expect(r.kind).toBe('verdict');
		if (r.kind === 'verdict') {
			expect(r.label).toBe('mix');
			expect(r.historyUuid).toBe('5b1b4811-5622-463d-8e53-444026d66509');
		}
	});

	test('image line BEFORE the text verdict (t.co form) still parses the text verdict', () => {
		const r = parseVerdictReply(
			'@a @b Pangram classified this image as Fully AI. Confidence: High.\n\nhttps://t.co/img1\n\nWe believe that this entire text is AI.\n\nhttps://t.co/txt1',
			['https://www.pangram.com/history/images/9ee82c94-0000-5000-8000-000000000000', HISTORY_URL]
		);
		expect(r.kind).toBe('verdict');
		if (r.kind === 'verdict') {
			expect(r.label).toBe('ai');
			expect(r.historyUuid).toBe(UUID);
		}
	});

	test('trailing "Text truncated to N words." line sets truncated (verbatim, tweet 2116321092931342544)', () => {
		const r = parseVerdictReply(
			'@ChristlessCons @RobertKennedyJr We believe that this entire text is human-written.\n\nhttps://www.pangram.com/history/5a67761b-1970-4b4c-9d52-811175b3324d\nText truncated to 2500 words.',
			[]
		);
		expect(r.kind).toBe('verdict');
		if (r.kind === 'verdict') {
			expect(r.label).toBe('human');
			expect(r.truncated).toBe(true);
		}
	});

	test('image link with unknown wording is quarantined (drift alarm)', () => {
		const r = parseVerdictReply(`@a Image verdict: 93% synthetic\n\n${IMG}`, []);
		expect(r.kind).toBe('unrecognized');
	});
});

describe('compact label format (verbatim, ~2026-12-22 onward)', () => {
	const cases: Array<[string, string, 'ai' | 'mix' | 'human', boolean]> = [
		[
			'Text: Fully AI + image line',
			'@funplings @SamiSoulFox Text: Fully AI\nhttps://www.pangram.com/history/10213e1e-b540-438d-b5ec-ae5627dc0ae6\n\nImage 1: AI Detected\nhttps://www.pangram.com/history/images/25f0a861-372a-5b82-8930-e81c8f1f8997',
			'ai',
			false
		],
		[
			'Text: Partially AI + image + short-text line',
			'@surajgaud_ @itz_Lexieroy Text: Partially AI\nhttps://www.pangram.com/history/372c8313-0920-4171-a7c8-9ef3b905a2af\n\nImage 1: Likely AI\nhttps://www.pangram.com/history/images/d4481c4d-def3-50b2-82a8-07ad22d93ac4\n\nShort text may reduce accuracy.',
			'mix',
			true
		],
		[
			'Text: No AI alone',
			'@promptprxncess @Figure_robot Text: No AI\nhttps://www.pangram.com/history/b4f438cf-8e8b-4002-a1e7-c7805f6f4411',
			'human',
			false
		],
		[
			'Text: Fully AI + "We also checked:" video',
			'@lowkeyripper_ @0m_ethoc Text: Fully AI\nhttps://www.pangram.com/history/711f58ad-98d3-4ac4-a8d6-c09633ffec1e\n\nWe also checked:\nVideo 1: No AI\nhttps://www.pangram.com/history/video/f164818e-2f54-5c7c-ae08-bc6b6b1dec1f',
			'ai',
			false
		]
	];
	for (const [name, text, label, disclaimer] of cases) {
		test(name, () => {
			const r = parseVerdictReply(text, []);
			expect(r.kind).toBe('verdict');
			if (r.kind === 'verdict') {
				expect(r.label).toBe(label);
				expect(r.shortTextDisclaimer).toBe(disclaimer);
				expect(r.historyUuid).toBe(text.match(/history\/([0-9a-f-]{36})/)![1]);
			}
		});
	}

	test('photo + video only is media', () => {
		const r = parseVerdictReply(
			'@bonni3vert Photo 1: No AI\nhttps://www.pangram.com/history/images/163d22ff-245a-5e31-bd87-1081a72b441b\n\nPhoto 2: No AI\nhttps://www.pangram.com/history/images/e03e5ab1-ff86-587d-b6d2-306047feadd5\n\nVideo 1: No AI\nhttps://www.pangram.com/history/video/a7962dc4-5468-56de-bb0a-fffa1a9878e8',
			[]
		);
		expect(r).toEqual({ kind: 'media' });
	});

	test('image + "We also checked:" image only is media', () => {
		const r = parseVerdictReply(
			'@thkostolansky @jam3scampbell Image 2: AI Detected\nhttps://www.pangram.com/history/images/15e35914-b237-51ad-a77f-19e96d118f5b\n\nWe also checked:\nImage 1: No AI\nhttps://www.pangram.com/history/images/08f11bd4-cce9-51bb-b7f5-c9970c73bb8f',
			[]
		);
		expect(r).toEqual({ kind: 'media' });
	});

	test('unknown Text: label is quarantined, not guessed', () => {
		const r = parseVerdictReply('@a Text: Mostly AI\nhttps://www.pangram.com/history/10213e1e-b540-438d-b5ec-ae5627dc0ae6', []);
		expect(r.kind).toBe('unrecognized');
	});
});

describe('FxTwitter normalizeTweet', () => {
	// Trimmed from api.fxtwitter.com/2/profile/pangram/statuses, 2026-12-21.
	const verdict = {
		type: 'status',
		id: '2134838602550964309',
		text: '@jagger___ @mattvanswol We believe that this text is a mix of AI, AI-assisted, and human-written content.\n\nhttps://www.pangram.com/history/ac9920e3-941c-44b4-a064-81b29cd59da4',
		raw_text: {
			text: '@jagger___ @mattvanswol We believe that this text is a mix of AI, AI-assisted, and human-written content.\n\nhttps://t.co/YbHl3pzW4F https://t.co/D6Wbva8SYb',
			facets: [
				{ type: 'mention', indices: [0, 10], original: 'jagger___', id: '800581798677729280' },
				{ type: 'mention', indices: [11, 23], original: 'mattvanswol', id: '1244068896157708289' },
				{
					type: 'url',
					indices: [107, 130],
					original: 'https://t.co/YbHl3pzW4F',
					replacement: 'https://www.pangram.com/history/ac9920e3-941c-44b4-a064-81b29cd59da4'
				},
				{ type: 'media', indices: [131, 154], id: '2134838600814489600', original: 'https://t.co/D6Wbva8SYb' }
			]
		},
		author: { screen_name: 'pangram', id: '1706455927531147264' },
		created_timestamp: 1797820160,
		replying_to: { screen_name: 'jagger___', status: '2134838491963859243' },
		quote: { id: '2134725290819461327', author: { screen_name: 'mattvanswol' } }
	};

	test('maps reply target, tagger id from the matching mention facet, and expanded urls', () => {
		const t = normalizeTweet(verdict);
		expect(t).toEqual({
			id: '2134838602550964309',
			text: verdict.text,
			createdAt: 1797820160,
			createdAtDerived: false,
			authorId: '1706455927531147264',
			authorHandle: 'pangram',
			inReplyToTweetId: '2134838491963859243',
			inReplyToUserId: '800581798677729280',
			inReplyToHandle: 'jagger___',
			quotedTweetId: '2134725290819461327',
			quotedAuthorHandle: 'mattvanswol',
			expandedUrls: ['https://www.pangram.com/history/ac9920e3-941c-44b4-a064-81b29cd59da4']
		});
		const r = parseVerdictReply(t.text, t.expandedUrls);
		expect(r.kind === 'verdict' && r.label).toBe('mix');
	});

	test('empty strings become null, so the summons fallback still fires', () => {
		const t = normalizeTweet({ id: '1', text: '', replying_to: { screen_name: '', status: '' }, author: {} });
		expect(t.inReplyToHandle).toBeNull();
		expect(t.inReplyToTweetId).toBeNull();
		expect(t.inReplyToUserId).toBeNull();
	});

	test('missing timestamp falls back to the snowflake time', () => {
		const t = normalizeTweet({ id: '2134838602550964309', text: '' });
		expect(t.createdAtDerived).toBe(true);
		expect(t.createdAt).toBe(snowflakeToUnixSeconds('2134838602550964309'));
		expect(Math.abs(t.createdAt - 1797820160)).toBeLessThanOrEqual(1);
	});
});
