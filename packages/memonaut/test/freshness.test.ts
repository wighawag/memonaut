import fs from 'node:fs';
import {afterEach, describe, expect, it} from 'vitest';
import {
	freshness,
	index,
	MissingIndexError,
	openDb,
	syncIfStale,
} from '../src/index.js';
import {
	appendEntries,
	sandbox,
	writeSession,
	type Sandbox,
} from './fixtures.js';

/**
 * Freshness reporting. None of this is what keeps results correct (every read
 * path syncs first); it is what lets a human or an agent SEE the lag instead of
 * guessing at it, and it is what a scheduler would be judged by.
 */

let box: Sandbox | null = null;

afterEach(() => {
	box?.cleanup();
	box = null;
});

function makeBox(overrides = {}): Sandbox {
	box = sandbox(overrides);
	return box;
}

describe('freshness', () => {
	it('reports an absent index as absent, with the work waiting', () => {
		const {root, config} = makeBox();
		writeSession(root, {
			uuid: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa',
			cwd: '/home/dev/thing',
			entries: [{id: 'e0000001', text: 'hello'}],
		});

		const report = freshness(config);
		expect(report.exists).toBe(false);
		expect(report.transcriptsOnDisk).toBe(1);
		expect(report.transcriptsIndexed).toBe(0);
		expect(report.indexedAt).toBeNull();
	});

	it('reports nothing pending right after an index', () => {
		const {root, config} = makeBox();
		writeSession(root, {
			uuid: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa',
			cwd: '/home/dev/thing',
			entries: [{id: 'e0000001', text: 'hello'}],
		});
		index({config});

		const report = freshness(config);
		expect(report.exists).toBe(true);
		expect(report.changed).toBe(0);
		expect(report.unseen).toBe(0);
		expect(report.transcriptsIndexed).toBe(1);
		expect(report.ageMs).toBeGreaterThanOrEqual(0);
	});

	it('counts a grown transcript as changed and a new one as unseen', () => {
		const {root, config} = makeBox();
		const file = writeSession(root, {
			uuid: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa',
			cwd: '/home/dev/thing',
			entries: [{id: 'e0000001', text: 'hello'}],
		});
		index({config});

		appendEntries(file, [{id: 'e0000002', text: 'more talk'}]);
		writeSession(root, {
			uuid: 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb',
			cwd: '/home/dev/other',
			entries: [{id: 'f0000001', text: 'brand new'}],
		});

		const report = freshness(config);
		expect(report.changed).toBe(1);
		expect(report.unseen).toBe(1);

		index({config});
		const after = freshness(config);
		expect(after.changed + after.unseen).toBe(0);
	});

	it('does not count an ignored transcript as pending work', () => {
		const {root, config} = makeBox({ignore: ['/home/dev/junk/**']});
		writeSession(root, {
			uuid: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa',
			cwd: '/home/dev/thing',
			entries: [{id: 'e0000001', text: 'hello'}],
		});
		index({config});

		// The ignore rule is matched against the header cwd, never the mangled
		// directory name, so an unseen file has to be opened to be judged.
		writeSession(root, {
			uuid: 'cccccccc-cccc-7ccc-8ccc-cccccccccccc',
			cwd: '/home/dev/junk/scratch',
			entries: [{id: 'g0000001', text: 'noise'}],
		});

		const report = freshness(config);
		expect(report.transcriptsOnDisk).toBe(2);
		expect(report.unseen).toBe(0);
	});

	it('counts an indexed transcript that vanished from disk', () => {
		const {root, config} = makeBox();
		const file = writeSession(root, {
			uuid: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa',
			cwd: '/home/dev/thing',
			entries: [{id: 'e0000001', text: 'hello'}],
		});
		index({config});
		expect(freshness(config).vanished).toBe(0);

		// Reporting "up to date" while the next sync still owes N deletions would
		// undercut the only thing this command exists for.
		fs.rmSync(file);
		expect(freshness(config).vanished).toBe(1);
		index({config});
		expect(freshness(config).vanished).toBe(0);
	});

	it('does not mutate the index', () => {
		const {root, config} = makeBox();
		const file = writeSession(root, {
			uuid: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa',
			cwd: '/home/dev/thing',
			entries: [{id: 'e0000001', text: 'hello'}],
		});
		index({config});
		appendEntries(file, [{id: 'e0000002', text: 'more talk'}]);

		const before = fs.statSync(config.dbPath).mtimeMs;
		freshness(config);
		freshness(config);
		expect(fs.statSync(config.dbPath).mtimeMs).toBe(before);
		expect(freshness(config).changed).toBe(1);
	});
});

describe('a time budget', () => {
	it('stops between lineages and leaves the rest pending, without claiming to be current', () => {
		const {root, config} = makeBox();
		for (let i = 0; i < 12; i++) {
			writeSession(root, {
				uuid: `aaaaaaaa-aaaa-7aaa-8aaa-${String(i).padStart(12, '0')}`,
				cwd: '/home/dev/thing',
				entries: [{id: `e${String(i).padStart(7, '0')}`, text: 'hello there'}],
			});
		}
		index({config});
		for (let i = 12; i < 24; i++) {
			writeSession(root, {
				uuid: `bbbbbbbb-bbbb-7bbb-8bbb-${String(i).padStart(12, '0')}`,
				cwd: '/home/dev/thing',
				entries: [{id: `f${String(i).padStart(7, '0')}`, text: 'hello there'}],
			});
		}
		const before = freshness(config).indexedAt;

		// A budget of 0 ms is exhausted before the first unit, which is the
		// strongest form of the property: nothing ingested, nothing lost.
		const stats = index({config, budgetMs: 0});
		expect(stats.budgetExhausted).toBe(true);
		expect(stats.filesIndexed).toBe(0);

		// The watermark must NOT have moved, or the sync TTL would let the next
		// query skip a catch-up we know is still owed.
		expect(freshness(config).indexedAt).toBe(before);
		expect(freshness(config).unseen).toBe(12);

		const rest = index({config});
		expect(rest.budgetExhausted).toBe(false);
		expect(rest.filesIndexed).toBe(12);
		expect(freshness(config).unseen).toBe(0);
	});
});

describe('syncIfStale', () => {
	it('distinguishes "no index" from any other failure, by type', () => {
		const {config} = makeBox();
		// A caller that collapses the two tells the user to run a command that
		// would not have helped, so the type is the contract.
		expect(() => syncIfStale(config)).toThrow(MissingIndexError);
		try {
			syncIfStale(config);
		} catch (err) {
			expect((err as MissingIndexError).dbPath).toBe(config.dbPath);
		}
	});

	it('skips the catch-up inside the TTL and runs outside it', () => {
		const {root, config} = makeBox();
		const file = writeSession(root, {
			uuid: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa',
			cwd: '/home/dev/thing',
			entries: [{id: 'e0000001', text: 'hello'}],
		});
		index({config});

		appendEntries(file, [{id: 'e0000002', text: 'later words'}]);
		expect(syncIfStale(config, 60_000).ran).toBe(false);
		expect(freshness(config).changed).toBe(1);

		const result = syncIfStale(config, 0);
		expect(result.ran).toBe(true);
		expect(result.stats?.filesIndexed).toBe(1);
		expect(freshness(config).changed).toBe(0);
	});
});
