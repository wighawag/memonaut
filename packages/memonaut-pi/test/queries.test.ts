import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {index, type Config} from 'memonaut';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {flushIndex, runSearch, runSql, runThread} from '../src/queries.js';

/**
 * The tool layer is what an agent sees, so these tests pin the two things that
 * matter there: the private boundary holds, and fork fan-out survives the
 * rendering into text.
 */

let base: string;
let config: Config;

function line(obj: unknown): string {
	return JSON.stringify(obj) + '\n';
}

function writeSession(
	root: string,
	opts: {
		uuid: string;
		cwd: string;
		parent?: string;
		started: string;
		entries: Array<{id: string; text: string; ts: string}>;
	},
): string {
	const dir = path.join(root, '--' + opts.cwd.replace(/\//g, '-') + '--');
	fs.mkdirSync(dir, {recursive: true});
	const file = path.join(
		dir,
		`${opts.started.replace(/[:.]/g, '-')}_${opts.uuid}.jsonl`,
	);
	let out = line({
		type: 'session',
		version: 3,
		id: opts.uuid,
		timestamp: opts.started,
		cwd: opts.cwd,
		...(opts.parent ? {parentSession: opts.parent} : {}),
	});
	let previous: string | null = null;
	for (const e of opts.entries) {
		out += line({
			type: 'message',
			id: e.id,
			parentId: previous,
			timestamp: e.ts,
			message: {role: 'user', content: [{type: 'text', text: e.text}]},
		});
		previous = e.id;
	}
	fs.writeFileSync(file, out);
	return file;
}

beforeEach(() => {
	base = fs.mkdtempSync(path.join(os.tmpdir(), 'memonaut-pi-test-'));
	const root = path.join(base, 'sessions');
	fs.mkdirSync(root, {recursive: true});
	config = {
		sources: [{id: 'pi', kind: 'pi', root}],
		ignore: [],
		private: ['/home/dev/vault'],
		tier: 'default',
		toolResultHeadBytes: 4096,
		toolArgsHeadBytes: 2048,
		configDir: path.join(base, 'config'),
		dataDir: path.join(base, 'data'),
		dbPath: path.join(base, 'data', 'index.db'),
		configPath: path.join(base, 'config', 'config.json'),
		loaded: false,
	};

	const shared = [
		{
			id: 'sh000001',
			text: 'we agreed to store shared entries once',
			ts: '2026-03-01T10:00:00.000Z',
		},
		{
			id: 'sh000002',
			text: 'and fan them out at query time',
			ts: '2026-03-01T10:01:00.000Z',
		},
	];
	const parent = writeSession(root, {
		uuid: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa',
		cwd: '/home/dev/openwork',
		started: '2026-03-01T10:00:00.000Z',
		entries: [
			...shared,
			{id: 'pa000001', text: 'parent tail', ts: '2026-03-01T10:10:00.000Z'},
		],
	});
	writeSession(root, {
		uuid: 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb',
		cwd: '/home/dev/openwork',
		parent,
		started: '2026-03-05T10:00:00.000Z',
		entries: [
			...shared,
			{id: 'fo000001', text: 'fork tail', ts: '2026-03-05T10:30:00.000Z'},
		],
	});
	writeSession(root, {
		uuid: 'cccccccc-cccc-7ccc-8ccc-cccccccccccc',
		cwd: '/home/dev/vault',
		started: '2026-03-06T10:00:00.000Z',
		entries: [
			{
				id: 'pv000001',
				text: 'the secret plan involves shared entries',
				ts: '2026-03-06T10:00:00.000Z',
			},
		],
	});
	index({config});
});

afterEach(() => fs.rmSync(base, {recursive: true, force: true}));

describe('recall_search', () => {
	it('reports every fork carrying a match in shared history', () => {
		const out = runSearch({query: '"shared entries once"'}, {config});
		expect(out.isError).toBeUndefined();
		expect(out.text).toContain('2 threads carry this message');
		const details = out.details as {hits: Array<{threadTotal: number}>};
		expect(details.hits[0].threadTotal).toBe(2);
	});

	it('never returns a private conversation, however it is queried', () => {
		const out = runSearch({query: '"secret plan"'}, {config});
		expect(out.text).toContain('No matches');
		const all = runSearch({query: 'shared'}, {config});
		expect(all.text).not.toContain('secret');
	});

	it('caps output so one call cannot flood the context', () => {
		const out = runSearch(
			{query: 'shared', limit: 50},
			{config, maxChars: 200},
		);
		expect(out.text.length).toBeLessThan(400);
		expect(out.text).toContain('truncated');
	});

	it('explains itself when nothing matches instead of returning silence', () => {
		const out = runSearch({query: '"nothing like this exists"'}, {config});
		expect(out.text).toMatch(/No matches/);
		expect(out.text).toMatch(/Searched \d+ conversations/);
	});

	it('narrows by project and time', () => {
		expect(
			runSearch({query: 'shared', project: ['nope']}, {config}).text,
		).toContain('No matches');
		expect(
			runSearch({query: 'shared', since: '2027-01-01'}, {config}).text,
		).toContain('No matches');
	});
});

describe('recall_search order', () => {
	it('answers newest mention first with order "recent"', () => {
		const out = runSearch({query: 'tail', order: 'recent'}, {config});
		expect(out.isError).toBeUndefined();
		expect(out.text).toContain('newest first');
		const details = out.details as {order: string; hits: Array<{ts: string}>};
		expect(details.order).toBe('recent');
		// Parent and fork are one lineage: its newest match represents it.
		expect(details.hits.map((h) => h.ts)).toEqual(['2026-03-05T10:30:00.000Z']);
		expect(out.text).toContain('1 further match(es)');
	});

	it('refuses an unknown order rather than silently ranking by relevance', () => {
		const out = runSearch({query: 'tail', order: 'newest'}, {config});
		expect(out.isError).toBe(true);
		expect(out.text).toContain('relevance');
	});

	it('still hides private conversations under order "recent"', () => {
		const out = runSearch({query: 'shared', order: 'recent'}, {config});
		expect(out.text).not.toContain('secret');
	});
});

describe('recall_thread', () => {
	it('reads a thread and marks inherited entries', () => {
		const found = runSearch({query: '"fork tail"'}, {config});
		const id = (found.details as {hits: Array<{threads: Array<{id: number}>}>})
			.hits[0].threads[0].id;
		const out = runThread({ref: String(id)}, {config});
		expect(out.text).toContain('inherited from an earlier conversation');
		expect(out.text).toContain('fork tail');
	});

	it('refuses a private thread by name rather than pretending it is missing', () => {
		const {openDb} = require('memonaut') as typeof import('memonaut');
		const db = openDb(config.dbPath, {readOnly: true});
		const row = db
			.prepare("SELECT id FROM file WHERE cwd = '/home/dev/vault'")
			.get() as unknown as {id: number};
		db.close();
		const out = runThread({ref: String(row.id)}, {config});
		expect(out.isError).toBe(true);
		expect(out.text).toContain('private');
	});

	it('paginates', () => {
		const found = runSearch({query: '"parent tail"'}, {config});
		const id = (found.details as {hits: Array<{threads: Array<{id: number}>}>})
			.hits[0].threads[0].id;
		const out = runThread({ref: String(id), from: 0, limit: 1}, {config});
		expect(out.text).toContain('call again with from=1');
	});
});

describe('a cold start', () => {
	/** A config pointing at the same transcripts but at an index that does not exist. */
	function coldConfig(): Config {
		const dataDir = path.join(
			base,
			'cold-' + Math.random().toString(36).slice(2),
		);
		return {...config, dataDir, dbPath: path.join(dataDir, 'index.db')};
	}

	it('builds the index inline rather than telling the agent to go away', () => {
		const cold = coldConfig();
		expect(fs.existsSync(cold.dbPath)).toBe(false);

		const out = runSearch({query: '"shared entries once"'}, {config: cold});
		expect(out.isError).toBeUndefined();
		expect(fs.existsSync(cold.dbPath)).toBe(true);
		// The agent must be able to tell the user why the first call was slow.
		expect(out.text).toContain('no index existed');
		expect(out.text).toContain('shared entries once');
		expect((out.details as {built?: boolean}).built).toBe(true);

		// And the note is a one-off, not a permanent banner.
		const again = runSearch({query: '"shared entries once"'}, {config: cold});
		expect(again.text).not.toContain('no index existed');
	});

	it('still refuses, with instructions, when auto-building is off', () => {
		const out = runSearch(
			{query: 'shared'},
			{config: coldConfig(), autoBuild: false},
		);
		expect(out.isError).toBe(true);
		expect(out.text).toContain('recall index');
	});

	it('covers recall_sql too, which an agent can reach first', () => {
		const cold = coldConfig();
		const out = runSql('SELECT COUNT(*) n FROM file', {config: cold});
		expect(out.isError).toBeUndefined();
		expect(fs.existsSync(cold.dbPath)).toBe(true);
	});
});

describe('a catch-up that fails', () => {
	const root = process.getuid?.() === 0;

	it.skipIf(root)(
		'answers from what is indexed and flags the staleness, rather than erroring',
		() => {
			// An unwritable index stands in for the real case: another process holding
			// the write lock for longer than the busy timeout. Either way the index is
			// readable, and a slightly old answer beats no answer at all.
			fs.chmodSync(config.dbPath, 0o444);
			try {
				const out = runSearch(
					{query: '"shared entries once"'},
					{config, syncTtlMs: 0},
				);
				expect(out.isError).toBeUndefined();
				expect(out.text).toContain('shared entries once');
				expect(out.text).toContain('could not be updated');
				// The staleness must be READ from the watermark, not asserted: this
				// index did finish a build, so the note says when.
				expect(out.text).toContain('last brought up to date');
				expect(out.text).not.toContain('INCOMPLETE');
				const details = out.details as {
					syncError?: string;
					indexedAt?: string | null;
				};
				expect(details.syncError).toBeTruthy();
				expect(details.indexedAt).toBeTruthy();
			} finally {
				fs.chmodSync(config.dbPath, 0o600);
			}
		},
	);

	it.skipIf(root)(
		'says the index is INCOMPLETE when no build ever finished, instead of guessing minutes',
		() => {
			// A cold build killed partway leaves a file that exists and a watermark
			// that was never written. Claiming "missing the last few minutes" there
			// would turn a mostly-empty index into a confident "never discussed".
			const {openDb} = require('memonaut') as typeof import('memonaut');
			const db = openDb(config.dbPath);
			db.prepare("DELETE FROM meta WHERE key = 'indexed_at'").run();
			db.close();

			fs.chmodSync(config.dbPath, 0o444);
			try {
				const out = runSearch(
					{query: '"shared entries once"'},
					{config, syncTtlMs: 0},
				);
				expect(out.isError).toBeUndefined();
				expect(out.text).toContain('INCOMPLETE');
				expect(out.text).toContain('"unknown"');
				expect(
					(out.details as {indexedAt?: string | null}).indexedAt,
				).toBeNull();
			} finally {
				fs.chmodSync(config.dbPath, 0o600);
			}
		},
	);

	it('returns an outcome, never an exception, when the index cannot be opened', () => {
		// `ready()` only proves the file existed a moment ago. A corrupt or
		// truncated file must still come back as a tool result with instructions.
		const dataDir = path.join(base, 'corrupt');
		fs.mkdirSync(dataDir, {recursive: true});
		const dbPath = path.join(dataDir, 'index.db');
		fs.writeFileSync(dbPath, 'this is not a sqlite database at all');
		const broken = {...config, dataDir, dbPath};

		for (const out of [
			runSearch({query: 'shared'}, {config: broken}),
			runThread({ref: '1'}, {config: broken}),
			runSql('SELECT 1', {config: broken}),
		]) {
			expect(out.isError).toBe(true);
			expect(out.text).toContain('recall index --full');
		}
	});
});

describe('flushIndex', () => {
	it('folds in an appended transcript without any query happening', () => {
		const root = path.join(base, 'sessions');
		writeSession(root, {
			uuid: 'dddddddd-dddd-7ddd-8ddd-dddddddddddd',
			cwd: '/home/dev/openwork',
			started: '2026-03-09T10:00:00.000Z',
			entries: [
				{
					id: 'la000001',
					text: 'written after the index was built',
					ts: '2026-03-09T10:00:00.000Z',
				},
			],
		});

		expect(flushIndex({config, force: true})).toBe(true);
		// No sync on the read path here: the flush is what made this findable.
		const out = runSearch({query: '"after the index was built"'}, {config});
		expect(out.text).toContain('after the index was built');
	});

	it('never throws and never builds, so a session can quit through it', () => {
		const dataDir = path.join(base, 'never-built');
		const cold = {...config, dataDir, dbPath: path.join(dataDir, 'index.db')};
		expect(flushIndex({config: cold, force: true})).toBe(false);
		expect(fs.existsSync(cold.dbPath)).toBe(false);
	});
});

describe('recall_sql', () => {
	it('answers aggregates', () => {
		const out = runSql(
			'SELECT project, COUNT(*) n FROM file GROUP BY 1 ORDER BY n DESC LIMIT 5',
			{config},
		);
		expect(out.text).toContain('openwork');
	});

	it('returns a usable error, with the schema, on bad SQL', () => {
		const out = runSql('SELECT * FROM nope', {config});
		expect(out.isError).toBe(true);
		expect(out.text).toContain('membership(entry_id, file_id, seq)');
	});

	/**
	 * Invariant 8 is absolute and says no TOOL may return a private transcript.
	 * Arbitrary SQL is the one tool that could walk straight past the filters in
	 * search(), so each of these is a way somebody would actually try.
	 */
	describe('the private boundary', () => {
		it('hides private rows from a plain select', () => {
			// Non-vacuity check first: the private transcript IS indexed, with its
			// content, so these tests are exercising the filter and not an empty DB.
			const {openDb} = require('memonaut') as typeof import('memonaut');
			const db = openDb(config.dbPath, {readOnly: true});
			try {
				const row = db
					.prepare(
						"SELECT COUNT(*) n FROM chunk WHERE text LIKE '%secret plan%'",
					)
					.get() as unknown as {n: number};
				expect(Number(row.n)).toBeGreaterThan(0);
			} finally {
				db.close();
			}

			const out = runSql('SELECT cwd FROM file', {config});
			expect(out.text).not.toContain('vault');
			expect(out.text).toContain('openwork');
		});

		it('hides private content, which is the part that actually matters', () => {
			const out = runSql("SELECT text FROM chunk WHERE text LIKE '%secret%'", {
				config,
			});
			expect(out.text).not.toContain('secret plan');
			expect(out.text).toContain('no rows');
		});

		it('hides private entries and memberships too, not just the file row', () => {
			const entries = runSql(
				'SELECT COUNT(*) n FROM entry WHERE first_file IN (SELECT id FROM file)',
				{config},
			);
			expect(entries.isError).toBeUndefined();
			const all = runSql('SELECT COUNT(*) n FROM entry', {config});
			expect(all.text).toBe(entries.text);
			const memberships = runSql(
				'SELECT COUNT(*) n FROM membership WHERE file_id NOT IN (SELECT id FROM file)',
				{config},
			);
			expect(memberships.text).toContain('"n":0');
		});

		it('does not leak the COUNT of private conversations', () => {
			const out = runSql('SELECT COUNT(*) n FROM file', {config});
			// Three transcripts exist; one is private.
			expect(out.text).toContain('"n":2');
		});

		it('refuses a schema qualifier, which would reach the real table', () => {
			for (const sql of [
				'SELECT cwd FROM main.file',
				'SELECT cwd FROM "main"."file"',
				'SELECT cwd FROM MAIN . file',
			]) {
				const out = runSql(sql, {config});
				expect(out.isError).toBe(true);
				expect(out.text).toContain('private');
				expect(out.text).not.toContain('vault');
			}
		});

		it('refuses ATTACH and chunk_fts', () => {
			expect(runSql("ATTACH '/tmp/x.db' AS x", {config}).isError).toBe(true);
			expect(
				runSql("SELECT * FROM chunk_fts WHERE text MATCH 'secret'", {config})
					.isError,
			).toBe(true);
		});

		it('is not fooled by a comment or a string literal mentioning main.', () => {
			// The refusal strips comments and literals first, so these are ordinary
			// queries and must still work.
			const out = runSql(
				"SELECT COUNT(*) n FROM file WHERE cwd LIKE '%main.file%' -- main.file",
				{config},
			);
			expect(out.isError).toBeUndefined();
		});

		it('still cannot write, now that query_only is off for this path', () => {
			expect(
				runSql("INSERT INTO main.meta(key, value) VALUES ('x','y')", {config})
					.isError,
			).toBe(true);
			expect(runSql('DELETE FROM file', {config}).isError).toBe(true);
		});

		it('does not say how many conversations it did not search', () => {
			const out = runSearch({query: '"nothing like this exists"'}, {config});
			// Two visible of three indexed: the private one is not in the count.
			expect(out.text).toContain('Searched 2 conversations');
		});
	});

	it('cannot write', () => {
		const out = runSql("INSERT INTO meta(key, value) VALUES ('x','y')", {
			config,
		});
		expect(out.isError).toBe(true);
	});
});
