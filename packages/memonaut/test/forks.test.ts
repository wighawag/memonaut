import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {openDb} from '../src/db.js';
import {index} from '../src/indexer.js';
import {search} from '../src/search.js';
import {
	appendEntries,
	sandbox,
	writeSession,
	type Sandbox,
} from './fixtures.js';

/**
 * The behaviour these tests pin down is the one that makes this tool different
 * from grepping the transcripts: a fork COPIES its parent's prefix, so shared
 * history is stored once but must SURFACE as every thread that inherited it.
 */
describe('forks', () => {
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
				text: 'we need to fix the steering queue',
				ts: '2026-03-01T10:00:00.000Z',
			},
			{
				id: 'aaaa2222',
				role: 'assistant' as const,
				text: 'agreed, the queue is in memory only',
				ts: '2026-03-01T10:01:00.000Z',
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
		// Two forks off the SAME point, finishing at different times.
		const older = writeSession(box.root, {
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
		const newer = writeSession(box.root, {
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
				{
					id: 'cccc0002',
					role: 'user',
					text: 'and keeps going',
					ts: '2026-03-03T09:40:00.000Z',
				},
			],
		});
		return {parent, older, newer};
	}

	it('stores shared entries once and links every thread that inherited them', () => {
		buildFamily();
		const stats = index({config: box.config});
		expect(stats.entriesShared).toBe(4); // two shared entries copied into two forks

		const db = openDb(box.config.dbPath);
		const rows = db
			.prepare(
				`SELECT e.entry_key AS k, COUNT(m.file_id) AS threads
         FROM entry e JOIN membership m ON m.entry_id = e.id
         GROUP BY e.id ORDER BY threads DESC`,
			)
			.all() as unknown as Array<{k: string; threads: number}>;
		expect(rows[0].threads).toBe(3);
		expect(rows[0].k).toBe('aaaa1111');
		// Stored once: three files, five distinct entries, seven membership edges.
		const entries = db
			.prepare('SELECT COUNT(*) AS n FROM entry')
			.get() as unknown as {n: number};
		const members = db
			.prepare('SELECT COUNT(*) AS n FROM membership')
			.get() as unknown as {n: number};
		expect(Number(entries.n)).toBe(6);
		expect(Number(members.n)).toBe(10);
		db.close();
	});

	it('a match in shared history returns every fork, most recently active first', () => {
		buildFamily();
		index({config: box.config});
		const db = openDb(box.config.dbPath, {readOnly: true});
		const {hits} = search(db, {text: '"steering queue"', threadLimit: -1});
		expect(hits).toHaveLength(1);
		const hit = hits[0];
		expect(hit.threadTotal).toBe(3);
		expect(hit.threads.map((t) => t.lastActivity)).toEqual([
			'2026-03-03T09:40:00.000Z',
			'2026-03-02T09:10:00.000Z',
			'2026-03-01T10:05:00.000Z',
		]);
		// Each thread reports how much of it came AFTER the matched entry, which is
		// what tells the forks apart when the match itself is identical.
		expect(hit.threads.map((t) => t.after)).toEqual([3, 2, 2]);
		db.close();
	});

	it('caps the thread list but never hides the count', () => {
		buildFamily();
		index({config: box.config});
		const db = openDb(box.config.dbPath, {readOnly: true});
		const {hits} = search(db, {text: '"steering queue"', threadLimit: 2});
		expect(hits[0].threads).toHaveLength(2);
		expect(hits[0].threadTotal).toBe(3);
		db.close();
	});

	it('a match after the fork point returns only that fork', () => {
		buildFamily();
		index({config: box.config});
		const db = openDb(box.config.dbPath, {readOnly: true});
		const {hits} = search(db, {text: '"fork two continues"', threadLimit: -1});
		expect(hits).toHaveLength(1);
		expect(hits[0].threadTotal).toBe(1);
		db.close();
	});

	it('never merges unrelated transcripts that reuse an entry key', () => {
		// Entry keys are 8 hex chars and DO collide across unrelated sessions
		// (38 collisions measured in a 463k-entry corpus). Identity is
		// (lineage, key), and this is the test that keeps it that way.
		writeSession(box.root, {
			uuid: '44444444-4444-7444-8444-444444444444',
			cwd: '/home/dev/project-b',
			started: '2026-04-01T10:00:00.000Z',
			entries: [
				{
					id: 'deadbeef',
					role: 'user',
					text: 'unrelated one',
					ts: '2026-04-01T10:00:00.000Z',
				},
			],
		});
		writeSession(box.root, {
			uuid: '55555555-5555-7555-8555-555555555555',
			cwd: '/home/dev/project-c',
			started: '2026-04-02T10:00:00.000Z',
			entries: [
				{
					id: 'deadbeef',
					role: 'user',
					text: 'unrelated two',
					ts: '2026-04-02T10:00:00.000Z',
				},
			],
		});
		index({config: box.config});
		const db = openDb(box.config.dbPath, {readOnly: true});
		const rows = db
			.prepare('SELECT entry_key, COUNT(*) AS n FROM entry GROUP BY entry_key')
			.all() as unknown as Array<{
			entry_key: string;
			n: number;
		}>;
		expect(rows).toEqual([{entry_key: 'deadbeef', n: 2}]);
		const {hits} = search(db, {text: 'unrelated'});
		expect(hits).toHaveLength(2);
		for (const hit of hits) expect(hit.threadTotal).toBe(1);
		db.close();
	});

	it('survives a parent transcript that no longer exists', () => {
		writeSession(box.root, {
			uuid: '66666666-6666-7666-8666-666666666666',
			cwd: '/home/dev/project-d',
			parent: '/gone/forever/2026-01-01_deleted.jsonl',
			started: '2026-05-01T10:00:00.000Z',
			entries: [
				{
					id: 'eeee0001',
					role: 'user',
					text: 'orphaned fork',
					ts: '2026-05-01T10:00:00.000Z',
				},
			],
		});
		index({config: box.config});
		const db = openDb(box.config.dbPath, {readOnly: true});
		const row = db
			.prepare('SELECT orphaned, lineage_id, id FROM file')
			.get() as unknown as {
			orphaned: number;
			lineage_id: number;
			id: number;
		};
		expect(Number(row.orphaned)).toBe(1);
		expect(Number(row.lineage_id)).toBe(Number(row.id)); // its own root
		expect(search(db, {text: 'orphaned'}).hits).toHaveLength(1);
		db.close();
	});

	it('rebuilds the whole lineage when an ancestor is rewritten', () => {
		const {parent} = buildFamily();
		index({config: box.config});
		// Rewriting the parent invalidates entries the forks point at, so the
		// lineage is re-ingested as a unit rather than file by file.
		const rewritten = writeSession(box.root, {
			uuid: '11111111-1111-7111-8111-111111111111',
			cwd: '/home/dev/project-a',
			started: '2026-03-01T10:00:00.000Z',
			entries: [
				{
					id: 'aaaa1111',
					role: 'user',
					text: 'we need to fix the steering queue',
					ts: '2026-03-01T10:00:00.000Z',
				},
				{
					id: 'aaaa2222',
					role: 'assistant',
					text: 'rewritten answer',
					ts: '2026-03-01T10:01:00.000Z',
				},
			],
		});
		expect(rewritten).toBe(parent);
		const stats = index({config: box.config});
		expect(stats.lineagesRebuilt).toBe(1);
		const db = openDb(box.config.dbPath, {readOnly: true});
		const {hits} = search(db, {text: '"steering queue"', threadLimit: -1});
		expect(hits[0].threadTotal).toBe(3);
		expect(search(db, {text: '"rewritten answer"'}).hits).toHaveLength(1);
		db.close();
	});
});

describe('incremental indexing', () => {
	let box: Sandbox;
	beforeEach(() => {
		box = sandbox();
	});
	afterEach(() => box.cleanup());

	it('appends new entries without re-reading the file', () => {
		const file = writeSession(box.root, {
			uuid: '77777777-7777-7777-8777-777777777777',
			cwd: '/home/dev/project-e',
			started: '2026-06-01T10:00:00.000Z',
			entries: [
				{
					id: 'ffff0001',
					role: 'user',
					text: 'first message',
					ts: '2026-06-01T10:00:00.000Z',
				},
			],
		});
		const first = index({config: box.config});
		expect(first.filesIndexed).toBe(1);

		const second = index({config: box.config});
		expect(second.filesIndexed).toBe(0);
		expect(second.filesSkipped).toBe(1);
		expect(second.bytesRead).toBe(0);

		appendEntries(file, [
			{
				id: 'ffff0002',
				role: 'user',
				text: 'second message',
				ts: '2026-06-01T11:00:00.000Z',
			},
		]);
		const third = index({config: box.config});
		expect(third.filesAppended).toBe(1);
		expect(third.lineagesRebuilt).toBe(0);

		const db = openDb(box.config.dbPath, {readOnly: true});
		expect(search(db, {text: '"second message"'}).hits).toHaveLength(1);
		const seqs = db
			.prepare('SELECT seq FROM membership ORDER BY seq')
			.all() as unknown as Array<{seq: number}>;
		expect(seqs.map((s) => Number(s.seq))).toEqual([0, 1]);
		db.close();
	});

	it('ignores a partial trailing line and picks it up once complete', () => {
		const file = writeSession(box.root, {
			uuid: '88888888-8888-7888-8888-888888888888',
			cwd: '/home/dev/project-f',
			started: '2026-06-02T10:00:00.000Z',
			entries: [
				{
					id: 'aaaa0001',
					role: 'user',
					text: 'complete line',
					ts: '2026-06-02T10:00:00.000Z',
				},
			],
		});
		const fs = require('node:fs') as typeof import('node:fs');
		fs.appendFileSync(file, '{"type":"message","id":"partial","parent');
		index({config: box.config});
		let db = openDb(box.config.dbPath, {readOnly: true});
		expect(search(db, {text: 'complete'}).hits).toHaveLength(1);
		db.close();

		fs.appendFileSync(
			file,
			'Id":null,"timestamp":"2026-06-02T11:00:00.000Z","message":{"role":"user","content":[{"type":"text","text":"finished later"}]}}\n',
		);
		index({config: box.config});
		db = openDb(box.config.dbPath, {readOnly: true});
		expect(search(db, {text: '"finished later"'}).hits).toHaveLength(1);
		db.close();
	});
});
