import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {openDb} from '../src/db.js';
import {index} from '../src/indexer.js';
import {search} from '../src/search.js';
import {sandbox, writeSession, type Sandbox} from './fixtures.js';

/**
 * `order: 'recent'` exists so a caller can ask for "the most recent place this
 * was said". The trap it must avoid is applying `limit` to the relevance
 * window and re-sorting: a recent but weak match would never arrive, and one
 * busy lineage could own every fetched row.
 */
describe('search order', () => {
	let box: Sandbox;
	beforeEach(() => {
		box = sandbox({private: ['/home/dev/vault']});
	});
	afterEach(() => box.cleanup());

	const BUSY = 250; // more than the relevance path's minimum fetch of 200

	function build() {
		// Old lineage: a dense, highly relevant match, then a newer weak one.
		writeSession(box.root, {
			uuid: '11111111-1111-7111-8111-111111111111',
			cwd: '/home/dev/old',
			started: '2026-01-01T00:00:00.000Z',
			entries: [
				{
					id: 'old00001',
					role: 'user',
					text: 'deploy deploy deploy',
					ts: '2026-01-01T10:00:00.000Z',
				},
				{
					id: 'old00002',
					role: 'user',
					text:
						'a long rambling message about lunch, the weather, the garden, the car, ' +
						'the holidays, the neighbours and finally the deploy',
					ts: '2026-02-01T10:00:00.000Z',
				},
			],
		});
		// Mid lineage: a single weak, fairly recent match.
		writeSession(box.root, {
			uuid: '22222222-2222-7222-8222-222222222222',
			cwd: '/home/dev/mid',
			started: '2026-06-01T00:00:00.000Z',
			entries: [
				{
					id: 'mid00001',
					role: 'assistant',
					text:
						'notes on many unrelated topics such as fonts, colours, spacing, icons, ' +
						'margins, layout grids and, briefly, the deploy',
					ts: '2026-06-01T10:00:00.000Z',
				},
			],
		});
		// Busy lineage: an agent session repeating the term, all newer than the rest.
		writeSession(box.root, {
			uuid: '33333333-3333-7333-8333-333333333333',
			cwd: '/home/dev/busy',
			started: '2026-07-01T00:00:00.000Z',
			entries: Array.from({length: BUSY}, (_, i) => ({
				id: `bz${String(i).padStart(6, '0')}`,
				role: 'assistant' as const,
				text: `deploy step ${i}`,
				ts: new Date(Date.UTC(2026, 6, 1, 0, i)).toISOString(),
			})),
		});
		// Private lineage, newest of all: never visible without includePrivate.
		writeSession(box.root, {
			uuid: '44444444-4444-7444-8444-444444444444',
			cwd: '/home/dev/vault',
			started: '2026-09-01T00:00:00.000Z',
			entries: [
				{
					id: 'vlt00001',
					role: 'user',
					text: 'secret deploy',
					ts: '2026-09-01T10:00:00.000Z',
				},
			],
		});
		index({config: box.config});
		return openDb(box.config.dbPath, {readOnly: true});
	}

	it('orders hits by the matched entry ts, newest first', () => {
		const db = build();
		const {hits, scanned} = search(db, {text: 'deploy', order: 'recent'});
		expect(hits.map((h) => h.threads[0].cwd)).toEqual([
			'/home/dev/busy',
			'/home/dev/mid',
			'/home/dev/old',
		]);
		const ts = hits.map((h) => h.ts ?? '');
		expect([...ts].sort().reverse()).toEqual(ts);
		// Every match is grouped under `recent`, so the count is exact.
		expect(scanned).toBe(3);
		db.close();
	});

	it('represents a lineage by its newest match, not its best-scoring one', () => {
		const db = build();
		const recent = search(db, {text: 'deploy', order: 'recent'});
		const old = recent.hits.find((h) => h.threads[0].cwd === '/home/dev/old')!;
		expect(old.ts).toBe('2026-02-01T10:00:00.000Z');
		expect(old.snippet).toContain('finally');
		expect(old.otherHits).toBe(1);

		const busy = recent.hits[0];
		expect(busy.snippet).toContain(`step ${BUSY - 1}`);
		expect(busy.otherHits).toBe(BUSY - 1);

		// The relevance path still keeps the dense entry for the same lineage.
		const relevance = search(db, {text: 'deploy', noRecency: true});
		const oldRel = relevance.hits.find(
			(h) => h.threads[0].cwd === '/home/dev/old',
		)!;
		expect(oldRel.ts).toBe('2026-01-01T10:00:00.000Z');
		db.close();
	});

	it('returns distinct lineages even when one busy lineage has more newer matches than a fetch', () => {
		const db = build();
		const {hits} = search(db, {text: 'deploy', order: 'recent', limit: 2});
		expect(hits).toHaveLength(2);
		expect(new Set(hits.map((h) => h.lineageId)).size).toBe(2);
		expect(hits[1].threads[0].cwd).toBe('/home/dev/mid');
		db.close();
	});

	it('still honours since and until', () => {
		const db = build();
		const until = search(db, {
			text: 'deploy',
			order: 'recent',
			until: '2026-06-15T00:00:00.000Z',
		});
		expect(until.hits.map((h) => h.threads[0].cwd)).toEqual([
			'/home/dev/mid',
			'/home/dev/old',
		]);
		// `until` cuts the newer weak match, so the old lineage falls back to its
		// dense one: the representative is the newest match INSIDE the window.
		expect(until.hits[1].ts).toBe('2026-02-01T10:00:00.000Z');

		const window = search(db, {
			text: 'deploy',
			order: 'recent',
			since: '2026-01-15T00:00:00.000Z',
			until: '2026-06-15T00:00:00.000Z',
		});
		expect(window.hits.map((h) => h.ts)).toEqual([
			'2026-06-01T10:00:00.000Z',
			'2026-02-01T10:00:00.000Z',
		]);
		expect(window.hits[1].otherHits).toBe(0);
		db.close();
	});

	it('keeps private lineages out unless asked, exactly like relevance', () => {
		const db = build();
		const hidden = search(db, {text: 'deploy', order: 'recent'});
		expect(
			hidden.hits.some((h) => h.threads[0].cwd === '/home/dev/vault'),
		).toBe(false);
		const shown = search(db, {
			text: 'deploy',
			order: 'recent',
			includePrivate: true,
		});
		expect(shown.hits[0].threads[0].cwd).toBe('/home/dev/vault');
		db.close();
	});

	it('leaves relevance as the default, unchanged', () => {
		const db = build();
		const implicit = search(db, {text: 'deploy'}, Date.UTC(2026, 9, 1));
		const explicit = search(
			db,
			{text: 'deploy', order: 'relevance'},
			Date.UTC(2026, 9, 1),
		);
		expect(explicit).toEqual(implicit);
		// The dense old match outranks the weak but newer mid one.
		const cwds = implicit.hits.map((h) => h.threads[0].cwd);
		expect(cwds.indexOf('/home/dev/old')).toBeLessThan(
			cwds.indexOf('/home/dev/mid'),
		);
		db.close();
	});

	it('falls back to quoted tokens under recent too', () => {
		const db = build();
		const out = search(db, {text: 'step(', order: 'recent'});
		expect(out.quotedFallback).toBe(true);
		expect(out.hits[0].threads[0].cwd).toBe('/home/dev/busy');
		db.close();
	});

	it('refuses an unknown order instead of silently ranking by relevance', () => {
		const db = build();
		expect(() =>
			search(db, {text: 'deploy', order: 'newest' as never}),
		).toThrow(/unknown search order/);
		db.close();
	});
});
