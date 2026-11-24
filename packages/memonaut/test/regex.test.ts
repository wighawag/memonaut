import fs from 'node:fs';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {searchFlagError} from '../src/cli-main.js';
import {openDb} from '../src/db.js';
import {index} from '../src/indexer.js';
import {regexSearch} from '../src/regex.js';
import {
	RipgrepMissingError,
	ripgrepAvailable,
	ripgrepBinary,
} from '../src/ripgrep.js';
import {search} from '../src/search.js';
import {
	appendEntries,
	sandbox,
	writeSession,
	type Sandbox,
} from './fixtures.js';

const RG = ripgrepBinary();
/** The regex path shells out on purpose; without rg there is nothing to test. */
const HAS_RG = await ripgrepAvailable(RG);

/**
 * A stand-in for `rg` that records every argument it was handed and then runs
 * the real thing. It is what turns "ignored transcripts are never read" from an
 * assertion about results into an assertion about what was actually opened.
 */
function rgSpy(dir: string): {binary: string; argv(): string[]} {
	const log = path.join(dir, 'rg-argv.log');
	const bin = path.join(dir, 'rg-spy.sh');
	fs.writeFileSync(
		bin,
		`#!/bin/sh\nprintf '%s\\n' "$@" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(RG)} "$@"\n`,
		{mode: 0o755},
	);
	return {
		binary: bin,
		argv: () =>
			fs.existsSync(log)
				? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean)
				: [],
	};
}

/**
 * A flag that is accepted and then quietly ignored is worse than one that is
 * rejected: the user believes a bound is in force that never was.
 */
describe('search flags', () => {
	it('rejects a regex-only flag on the full-text path', () => {
		expect(searchFlagError({fixed: true}, 'some words', undefined)).toMatch(
			/--fixed only applies to --regex/,
		);
		expect(
			searchFlagError({'max-per-file': '10'}, 'some words', undefined),
		).toMatch(/--max-per-file only applies to --regex/);
		expect(searchFlagError({}, 'some words', undefined)).toBeNull();
	});

	it('accepts --order on both paths and rejects an unknown one', () => {
		expect(
			searchFlagError({order: 'recent'}, 'some words', undefined),
		).toBeNull();
		expect(searchFlagError({order: 'relevance'}, '', 'pat')).toBeNull();
		expect(searchFlagError({order: 'newest'}, 'some words', undefined)).toMatch(
			/--order is relevance or recent/,
		);
	});

	it('rejects a ranking flag on the regex path, which has nothing to rank', () => {
		expect(searchFlagError({raw: true}, '', 'pat')).toMatch(/--raw applies to/);
		expect(searchFlagError({'no-recency': true}, '', 'pat')).toMatch(
			/--no-recency applies to/,
		);
		expect(searchFlagError({}, '', 'pat')).toBeNull();
	});

	it('refuses a cap that would silently become no cap at all', () => {
		expect(searchFlagError({'max-matches': 'nonsense'}, '', 'pat')).toMatch(
			/whole number 1 or more/,
		);
		expect(searchFlagError({'max-matches': '0'}, '', 'pat')).toMatch(
			/whole number 1 or more/,
		);
		expect(searchFlagError({'max-per-file': '-3'}, '', 'pat')).toMatch(
			/whole number 0 or more/,
		);
		// 0 is the documented "every match in the file", so it must be accepted.
		expect(searchFlagError({'max-per-file': '0'}, '', 'pat')).toBeNull();
	});

	it('will not take a pattern and loose words at once, or neither', () => {
		expect(searchFlagError({}, 'stray words', 'pat')).toMatch(/nowhere to go/);
		expect(searchFlagError({}, '', '  ')).toMatch(/--regex needs a pattern/);
		expect(searchFlagError({}, '', undefined)).toMatch(/nothing to search for/);
	});
});

describe('regex search: it needs ripgrep, and says so', () => {
	let box: Sandbox;
	beforeEach(() => {
		box = sandbox();
		writeSession(box.root, {
			uuid: 'eeeeeeee-eeee-7eee-8eee-eeeeeeeeeeee',
			cwd: '/home/dev/project-rg',
			started: '2026-07-01T10:00:00.000Z',
			entries: [
				{
					id: 'rg000001',
					role: 'user',
					text: 'anything at all',
					ts: '2026-07-01T10:00:00.000Z',
				},
			],
		});
		index({config: box.config});
	});
	afterEach(() => box.cleanup());

	it('fails loudly, with an install hint, instead of scanning 2 GB in JavaScript', async () => {
		const db = openDb(box.config.dbPath, {readOnly: true});
		const missing = path.join(box.dataDir, 'definitely-not-ripgrep');
		await expect(
			regexSearch(db, {pattern: 'anything', binary: missing}),
		).rejects.toBeInstanceOf(RipgrepMissingError);
		await expect(
			regexSearch(db, {pattern: 'anything', binary: missing}),
		).rejects.toThrow(/install it/);
		db.close();
	});

	it('accepts order for symmetry but refuses an unknown one before spawning', async () => {
		const db = openDb(box.config.dbPath, {readOnly: true});
		const missing = path.join(box.dataDir, 'definitely-not-ripgrep');
		const none = {project: ['nothing-here'], binary: missing};
		for (const order of ['relevance', 'recent'] as const)
			expect(
				(await regexSearch(db, {pattern: 'anything', order, ...none})).hits,
			).toEqual([]);
		await expect(
			regexSearch(db, {pattern: 'anything', order: 'newest' as never, ...none}),
		).rejects.toThrow(/unknown search order/);
		db.close();
	});

	it('never spawns anything when the index has no candidate files', async () => {
		const db = openDb(box.config.dbPath, {readOnly: true});
		// No visible file, so there is nothing to hand to rg and no reason to fail.
		const outcome = await regexSearch(db, {
			pattern: 'anything',
			project: ['nothing-here'],
			binary: path.join(box.dataDir, 'definitely-not-ripgrep'),
		});
		expect(outcome.filesSearched).toBe(0);
		expect(outcome.hits).toEqual([]);
		db.close();
	});
});

describe.skipIf(!HAS_RG)('regex search', () => {
	let box: Sandbox;
	beforeEach(() => {
		box = sandbox();
	});
	afterEach(() => box.cleanup());

	function buildFamily() {
		const shared = [
			{
				id: 'aaaa1111',
				role: 'user' as const,
				text: 'the steering_queue drains on shutdown',
				ts: '2026-03-01T10:00:00.000Z',
			},
		];
		const parent = writeSession(box.root, {
			uuid: '11111111-1111-7111-8111-111111111111',
			cwd: '/home/dev/project-a',
			started: '2026-03-01T10:00:00.000Z',
			entries: [
				...shared,
				{
					id: 'pppp0001',
					role: 'user',
					text: 'parent kept going',
					ts: '2026-03-01T10:05:00.000Z',
				},
			],
		});
		writeSession(box.root, {
			uuid: '22222222-2222-7222-8222-222222222222',
			cwd: '/home/dev/project-a',
			parent,
			started: '2026-03-02T09:00:00.000Z',
			entries: [
				...shared,
				{
					id: 'bbbb0001',
					role: 'user',
					text: 'fork one continues',
					ts: '2026-03-02T09:10:00.000Z',
				},
			],
		});
		writeSession(box.root, {
			uuid: '33333333-3333-7333-8333-333333333333',
			cwd: '/home/dev/project-a',
			parent,
			started: '2026-03-03T09:00:00.000Z',
			entries: [
				...shared,
				{
					id: 'cccc0001',
					role: 'user',
					text: 'fork two continues',
					ts: '2026-03-03T09:30:00.000Z',
				},
			],
		});
		return {parent};
	}

	/**
	 * The load-bearing test. Forking COPIES the shared prefix, so ripgrep reports
	 * the same entry once per fork file. The FTS path stores it once and fans it
	 * out through `membership`; the regex path has to produce exactly that, one
	 * hit carrying three threads, and not three hits.
	 */
	it('collapses a match in shared history into one hit carrying every thread', async () => {
		buildFamily();
		index({config: box.config});
		const db = openDb(box.config.dbPath, {readOnly: true});
		const outcome = await regexSearch(db, {
			pattern: 'steering_queue',
			threadLimit: -1,
		});
		// rg saw it three times, once per fork copy; one entry survived.
		expect(outcome.rawMatches).toBe(3);
		expect(outcome.entriesMatched).toBe(1);
		expect(outcome.hits).toHaveLength(1);

		const hit = outcome.hits[0];
		expect(hit.threadTotal).toBe(3);
		expect(hit.threads.map((t) => t.lastActivity)).toEqual([
			'2026-03-03T09:30:00.000Z',
			'2026-03-02T09:10:00.000Z',
			'2026-03-01T10:05:00.000Z',
		]);
		expect(hit.entryKey).toBe('aaaa1111');
		expect(hit.snippet).toContain('\u0001steering_queue\u0002');
		db.close();
	});

	it('matches the same shared entry as the index does, thread for thread', async () => {
		buildFamily();
		index({config: box.config});
		const db = openDb(box.config.dbPath, {readOnly: true});
		const viaIndex = search(db, {text: 'steering_queue', threadLimit: -1});
		const viaRegex = await regexSearch(db, {
			pattern: 'steering_queue',
			threadLimit: -1,
		});
		expect(viaRegex.hits[0].entryId).toBe(viaIndex.hits[0].entryId);
		expect(viaRegex.hits[0].threads.map((t) => t.fileId)).toEqual(
			viaIndex.hits[0].threads.map((t) => t.fileId),
		);
		db.close();
	});

	it('caps the thread list but never hides the count', async () => {
		buildFamily();
		index({config: box.config});
		const db = openDb(box.config.dbPath, {readOnly: true});
		const outcome = await regexSearch(db, {
			pattern: 'steering_queue',
			threadLimit: 2,
		});
		expect(outcome.hits[0].threads).toHaveLength(2);
		expect(outcome.hits[0].threadTotal).toBe(3);
		db.close();
	});

	it('groups by lineage and orders by recency, with no score to speak of', async () => {
		writeSession(box.root, {
			uuid: 'a1111111-1111-7111-8111-111111111111',
			cwd: '/home/dev/older',
			started: '2026-01-01T10:00:00.000Z',
			entries: [
				{
					id: 'o0000001',
					role: 'user',
					text: 'ERR_SQLITE_ERROR again',
					ts: '2026-01-01T10:00:00.000Z',
				},
				{
					id: 'o0000002',
					role: 'user',
					text: 'ERR_SQLITE_ERROR twice',
					ts: '2026-01-01T10:01:00.000Z',
				},
			],
		});
		writeSession(box.root, {
			uuid: 'b1111111-1111-7111-8111-111111111111',
			cwd: '/home/dev/newer',
			started: '2026-05-01T10:00:00.000Z',
			entries: [
				{
					id: 'n0000001',
					role: 'user',
					text: 'ERR_SQLITE_ERROR at last',
					ts: '2026-05-01T10:00:00.000Z',
				},
			],
		});
		index({config: box.config});
		const db = openDb(box.config.dbPath, {readOnly: true});
		const outcome = await regexSearch(db, {pattern: 'ERR_[A-Z_]+'});
		expect(outcome.hits.map((h) => h.threads[0].project)).toEqual([
			'newer',
			'older',
		]);
		// Two matches in one lineage collapse into one group, counted not dropped.
		expect(outcome.hits[1].otherHits).toBe(1);
		db.close();
	});

	it('matches inside an identifier, which FTS5 cannot', async () => {
		writeSession(box.root, {
			uuid: 'c1111111-1111-7111-8111-111111111111',
			cwd: '/home/dev/subs',
			started: '2026-05-02T10:00:00.000Z',
			entries: [
				{
					id: 's0000001',
					role: 'user',
					text: 'call handleToolCall(x) when the queue drains',
					ts: '2026-05-02T10:00:00.000Z',
				},
			],
		});
		index({config: box.config});
		const db = openDb(box.config.dbPath, {readOnly: true});
		expect(search(db, {text: 'ToolCall'}).hits).toHaveLength(0);
		const outcome = await regexSearch(db, {pattern: 'eToolCa'});
		expect(outcome.hits).toHaveLength(1);
		expect(outcome.hits[0].matchedIn).toBe('index');
		db.close();
	});

	it('honours -i and -F', async () => {
		writeSession(box.root, {
			uuid: 'd1111111-1111-7111-8111-111111111111',
			cwd: '/home/dev/flags',
			started: '2026-05-03T10:00:00.000Z',
			entries: [
				{
					id: 'f0000001',
					role: 'user',
					text: 'call handleToolCall(x) now',
					ts: '2026-05-03T10:00:00.000Z',
				},
			],
		});
		index({config: box.config});
		const db = openDb(box.config.dbPath, {readOnly: true});
		expect((await regexSearch(db, {pattern: 'HANDLETOOL'})).hits).toHaveLength(
			0,
		);
		expect(
			(await regexSearch(db, {pattern: 'HANDLETOOL', ignoreCase: true})).hits,
		).toHaveLength(1);
		// A literal that is not a valid regex is a pattern error without -F.
		await expect(regexSearch(db, {pattern: 'handleToolCall('})).rejects.toThrow(
			/ripgrep/,
		);
		expect(
			(await regexSearch(db, {pattern: 'handleToolCall(', fixed: true})).hits,
		).toHaveLength(1);
		db.close();
	});

	it('finds text the index does not hold, and says that is what happened', async () => {
		writeSession(box.root, {
			uuid: 'e1111111-1111-7111-8111-111111111111',
			cwd: '/home/dev/tools',
			started: '2026-05-04T10:00:00.000Z',
			entries: [
				{
					id: 't0000001',
					role: 'user',
					text: 'run the migration',
					ts: '2026-05-04T10:00:00.000Z',
				},
				{
					id: 't0000002',
					role: 'toolResult',
					tool: 'bash',
					text: 'error: relation "steering_queue" does not exist',
					ts: '2026-05-04T10:01:00.000Z',
				},
			],
		});
		// Default tier: tool output is 42% of the bytes and is NOT indexed.
		index({config: box.config});
		const db = openDb(box.config.dbPath, {readOnly: true});
		expect(search(db, {text: 'steering_queue'}).hits).toHaveLength(0);

		const outcome = await regexSearch(db, {pattern: 'steering_queue'});
		expect(outcome.hits).toHaveLength(1);
		const hit = outcome.hits[0];
		expect(hit.matchedIn).toBe('transcript');
		expect(hit.kind).toBe('toolResult');
		expect(hit.role).toBe('toolResult');
		expect(hit.snippet).toContain('\u0001steering_queue\u0002');
		db.close();
	});

	/**
	 * A match on the JSON scaffolding must NOT claim the entry's text is missing
	 * from the index. It is the same rule that makes `transcript` worth trusting:
	 * if every unindexed byte were labelled the same way, the label would mean
	 * nothing, and here the entry's text is indexed perfectly well.
	 */
	it('tells a structural match apart from text the index does not hold', async () => {
		writeSession(box.root, {
			uuid: '01111111-1111-7111-8111-111111111111',
			cwd: '/home/dev/structure',
			started: '2026-05-06T10:00:00.000Z',
			entries: [
				{
					id: 'ab12cd34',
					role: 'user',
					text: 'perfectly ordinary indexed prose',
					ts: '2026-05-06T10:00:00.000Z',
				},
			],
		});
		index({config: box.config});
		const db = openDb(box.config.dbPath, {readOnly: true});

		// A JSON key, present in no message and in no chunk.
		const structural = await regexSearch(db, {pattern: '"parentId":'});
		expect(structural.hits).toHaveLength(1);
		expect(structural.hits[0].matchedIn).toBe('structure');
		expect(structural.hits[0].kind).toBeUndefined();

		// The same entry, matched on what it actually says.
		const content = await regexSearch(db, {pattern: 'ordinary indexed'});
		expect(content.hits[0].entryId).toBe(structural.hits[0].entryId);
		expect(content.hits[0].matchedIn).toBe('index');

		// A kind filter cannot match a structural hit, because it has no kind.
		expect(
			(await regexSearch(db, {pattern: '"parentId":', kind: ['user']})).hits,
		).toHaveLength(0);
		db.close();
	});

	/**
	 * rg reads what is on disk; the index knows what it read last. When a
	 * transcript has grown since, a matched line resolves to nothing, and that is
	 * a real answer ("there IS a match, it is just not indexed yet"), not a
	 * result to drop on the floor.
	 */
	it('counts matches that the index has not caught up with', async () => {
		const file = writeSession(box.root, {
			uuid: '03111111-1111-7111-8111-111111111111',
			cwd: '/home/dev/stale',
			started: '2026-05-08T10:00:00.000Z',
			entries: [
				{
					id: 'st000001',
					role: 'user',
					text: 'indexed already',
					ts: '2026-05-08T10:00:00.000Z',
				},
			],
		});
		index({config: box.config});
		appendEntries(file, [
			{id: 'st000002', role: 'user', text: 'written since the last sync'},
		]);
		const db = openDb(box.config.dbPath, {readOnly: true});
		const outcome = await regexSearch(db, {pattern: 'since the last sync'});
		expect(outcome.rawMatches).toBe(1);
		expect(outcome.unresolved).toBe(1);
		expect(outcome.hits).toHaveLength(0);
		db.close();
	});

	it('refuses a cap it cannot honour rather than dropping it', async () => {
		writeSession(box.root, {
			uuid: '02111111-1111-7111-8111-111111111111',
			cwd: '/home/dev/caps',
			started: '2026-05-07T10:00:00.000Z',
			entries: [
				{
					id: 'cap00001',
					role: 'user',
					text: 'one two three',
					ts: '2026-05-07T10:00:00.000Z',
				},
				{
					id: 'cap00002',
					role: 'user',
					text: 'one two three',
					ts: '2026-05-07T10:01:00.000Z',
				},
			],
		});
		index({config: box.config});
		const db = openDb(box.config.dbPath, {readOnly: true});
		const capped = await regexSearch(db, {pattern: 'two', maxMatches: 1});
		expect(capped.truncated).toBe(true);
		expect(capped.entriesMatched).toBe(1);
		// A cap that arrived as NaN must fall back to the default, never to "all".
		const nonsense = await regexSearch(db, {
			pattern: 'two',
			maxMatches: Number('nonsense'),
		});
		expect(nonsense.truncated).toBe(false);
		expect(nonsense.entriesMatched).toBe(2);
		db.close();
	});

	it('applies role, tool and time filters to the resolved entry', async () => {
		writeSession(box.root, {
			uuid: 'f1111111-1111-7111-8111-111111111111',
			cwd: '/home/dev/filters',
			started: '2026-05-05T10:00:00.000Z',
			entries: [
				{
					id: 'g0000001',
					role: 'user',
					text: 'the marker word',
					ts: '2026-05-05T10:00:00.000Z',
				},
				{
					id: 'g0000002',
					role: 'assistant',
					text: 'the marker word again',
					ts: '2026-05-05T10:01:00.000Z',
				},
			],
		});
		index({config: box.config});
		const db = openDb(box.config.dbPath, {readOnly: true});
		expect((await regexSearch(db, {pattern: 'marker'})).entriesMatched).toBe(2);
		expect(
			(await regexSearch(db, {pattern: 'marker', role: ['user']}))
				.entriesMatched,
		).toBe(1);
		expect(
			(
				await regexSearch(db, {
					pattern: 'marker',
					since: '2026-06-01T00:00:00.000Z',
				})
			).hits,
		).toHaveLength(0);
		expect(
			(
				await regexSearch(db, {
					pattern: 'marker',
					until: '2026-01-01T00:00:00.000Z',
				})
			).hits,
		).toHaveLength(0);
		db.close();
	});
});

describe.skipIf(!HAS_RG)(
	'regex search respects what must never be read',
	() => {
		let box: Sandbox;
		beforeEach(() => {
			box = sandbox();
		});
		afterEach(() => box.cleanup());

		function seed() {
			writeSession(box.root, {
				uuid: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa',
				cwd: '/home/dev/keeper',
				started: '2026-02-01T10:00:00.000Z',
				entries: [
					{
						id: 'k0000001',
						role: 'user',
						text: 'the magic_word',
						ts: '2026-02-01T10:00:00.000Z',
					},
				],
			});
			const ignored = writeSession(box.root, {
				uuid: 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb',
				cwd: '/tmp/scratch',
				started: '2026-02-02T10:00:00.000Z',
				entries: [
					{
						id: 'i0000001',
						role: 'user',
						text: 'the magic_word',
						ts: '2026-02-02T10:00:00.000Z',
					},
				],
			});
			const secret = writeSession(box.root, {
				uuid: 'cccccccc-cccc-7ccc-8ccc-cccccccccccc',
				cwd: '/home/dev/secrets',
				started: '2026-02-03T10:00:00.000Z',
				entries: [
					{
						id: 'p0000001',
						role: 'user',
						text: 'the magic_word',
						ts: '2026-02-03T10:00:00.000Z',
					},
				],
			});
			return {ignored, secret};
		}

		/**
		 * The candidate list comes from the INDEX, never from a directory walk. A
		 * walk would happily open files the user told the tool never to read, and no
		 * amount of filtering afterwards would undo that.
		 */
		it('never hands an ignored or private transcript to ripgrep', async () => {
			const {ignored, secret} = seed();
			const config = {
				...box.config,
				ignore: ['/tmp/**'],
				private: ['/home/dev/secrets'],
			};
			index({config});
			const spy = rgSpy(box.dataDir);
			const db = openDb(config.dbPath, {readOnly: true});

			const outcome = await regexSearch(db, {
				pattern: 'magic_word',
				binary: spy.binary,
			});
			expect(outcome.hits.map((h) => h.threads[0].project)).toEqual(['keeper']);
			const argv = spy.argv();
			expect(argv.some((a) => a.includes('keeper'))).toBe(true);
			expect(argv.some((a) => a === ignored)).toBe(false);
			expect(argv.some((a) => a === secret)).toBe(false);
			expect(outcome.filesSearched).toBe(1);
			db.close();
		});

		it('reads a private transcript only when the human asks at their own terminal', async () => {
			const {ignored, secret} = seed();
			const config = {
				...box.config,
				ignore: ['/tmp/**'],
				private: ['/home/dev/secrets'],
			};
			index({config});
			const spy = rgSpy(box.dataDir);
			const db = openDb(config.dbPath, {readOnly: true});
			const outcome = await regexSearch(db, {
				pattern: 'magic_word',
				includePrivate: true,
				binary: spy.binary,
			});
			expect(outcome.hits).toHaveLength(2);
			const argv = spy.argv();
			expect(argv.some((a) => a === secret)).toBe(true);
			// Ignored is ignored either way: it was never indexed, so it cannot be read.
			expect(argv.some((a) => a === ignored)).toBe(false);
			db.close();
		});

		it('narrows the files it reads with cwd and project filters', async () => {
			seed();
			const config = {...box.config, ignore: ['/tmp/**']};
			index({config});
			const spy = rgSpy(box.dataDir);
			const db = openDb(config.dbPath, {readOnly: true});
			const outcome = await regexSearch(db, {
				pattern: 'magic_word',
				project: ['keeper'],
				binary: spy.binary,
			});
			expect(outcome.filesSearched).toBe(1);
			expect(spy.argv().filter((a) => a.endsWith('.jsonl'))).toHaveLength(1);
			db.close();
		});
	},
);
