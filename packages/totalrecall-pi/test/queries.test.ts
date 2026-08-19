import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {index, type Config} from 'totalrecall';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {runSearch, runSql, runThread} from '../src/queries.js';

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
	base = fs.mkdtempSync(path.join(os.tmpdir(), 'totalrecall-pi-test-'));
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
		const {openDb} = require('totalrecall') as typeof import('totalrecall');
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

	it('cannot write', () => {
		const out = runSql("INSERT INTO meta(key, value) VALUES ('x','y')", {
			config,
		});
		expect(out.isError).toBe(true);
	});
});
