import os from 'node:os';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {openDb} from '../src/db.js';
import {matcher} from '../src/glob.js';
import {index} from '../src/indexer.js';
import {extractEntry} from '../src/pi-source.js';
import {quoteQuery, search} from '../src/search.js';
import {sandbox, writeSession, type Sandbox} from './fixtures.js';

describe('glob matcher', () => {
	it('treats a wildcard-free pattern as "this path or anything under it"', () => {
		const m = matcher(['/home/dev/project']);
		expect(m('/home/dev/project')).toBe(true);
		expect(m('/home/dev/project/sub')).toBe(true);
		expect(m('/home/dev/project-other')).toBe(false);
	});

	it('keeps * inside one segment and lets ** cross them', () => {
		expect(matcher(['/a/*/c'])('/a/b/c')).toBe(true);
		expect(matcher(['/a/*/c'])('/a/b/x/c')).toBe(false);
		expect(matcher(['/a/**/c'])('/a/b/x/c')).toBe(true);
		// `**/` also matches zero directories, which is what people expect.
		expect(matcher(['/a/**/c'])('/a/c')).toBe(true);
	});

	it('expands ~', () => {
		expect(matcher(['~/secrets/**'])(`${os.homedir()}/secrets/x`)).toBe(true);
	});

	it('matches nothing when empty, rather than everything', () => {
		expect(matcher([])('/anything')).toBe(false);
	});
});

describe('extraction tiers', () => {
	const message = {
		type: 'message',
		id: 'abc12345',
		parentId: null,
		timestamp: '2026-01-01T00:00:00.000Z',
		message: {
			role: 'assistant',
			content: [
				{type: 'text', text: 'the answer'},
				{type: 'thinking', thinking: 'the reasoning'},
				{
					type: 'toolCall',
					id: 'c1',
					name: 'bash',
					arguments: {command: 'ls -la'},
				},
			],
		},
	};
	const opts = {toolResultHeadBytes: 100, toolArgsHeadBytes: 100};

	it('slim keeps only what a human wrote or read as prose', () => {
		const entry = extractEntry(message, 0, 0, {...opts, tier: 'slim'});
		expect(entry?.chunks.map((c) => c.kind)).toEqual(['assistant']);
	});

	it('default adds thinking and tool calls', () => {
		const entry = extractEntry(message, 0, 0, {...opts, tier: 'default'});
		expect(entry?.chunks.map((c) => c.kind)).toEqual([
			'assistant',
			'thinking',
			'toolCall',
		]);
		expect(entry?.tool).toBe('bash');
	});

	it('only full indexes tool output, and truncates it', () => {
		const result = {
			type: 'message',
			id: 'def12345',
			parentId: null,
			timestamp: '2026-01-01T00:00:00.000Z',
			message: {
				role: 'toolResult',
				toolName: 'bash',
				content: [{type: 'text', text: 'x'.repeat(500)}],
				isError: false,
			},
		};
		expect(
			extractEntry(result, 0, 0, {...opts, tier: 'default'})?.chunks,
		).toHaveLength(0);
		const full = extractEntry(result, 0, 0, {...opts, tier: 'full'});
		expect(full?.chunks[0].kind).toBe('toolResult');
		expect(full?.chunks[0].text.length).toBeLessThan(200);
		// The pointer back to the transcript is what makes truncation safe.
		expect(full?.tool).toBe('bash');
	});

	it('keeps session names and compaction summaries at every tier', () => {
		const named = {
			type: 'session_info',
			id: 'aaa11111',
			parentId: null,
			timestamp: 'x',
			name: 'refactor auth',
		};
		expect(
			extractEntry(named, 0, 0, {...opts, tier: 'slim'})?.chunks[0],
		).toEqual({kind: 'name', text: 'refactor auth'});
		const compaction = {
			type: 'compaction',
			id: 'bbb11111',
			parentId: null,
			timestamp: 'x',
			summary: 'we decided X',
		};
		expect(
			extractEntry(compaction, 0, 0, {...opts, tier: 'slim'})?.chunks[0].kind,
		).toBe('summary');
	});
});

describe('filters', () => {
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
					text: 'the magic word',
					ts: '2026-02-01T10:00:00.000Z',
				},
			],
		});
		writeSession(box.root, {
			uuid: 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb',
			cwd: '/tmp/scratch',
			started: '2026-02-02T10:00:00.000Z',
			entries: [
				{
					id: 'i0000001',
					role: 'user',
					text: 'the magic word',
					ts: '2026-02-02T10:00:00.000Z',
				},
			],
		});
		writeSession(box.root, {
			uuid: 'cccccccc-cccc-7ccc-8ccc-cccccccccccc',
			cwd: '/home/dev/secrets',
			started: '2026-02-03T10:00:00.000Z',
			entries: [
				{
					id: 'p0000001',
					role: 'user',
					text: 'the magic word',
					ts: '2026-02-03T10:00:00.000Z',
				},
			],
		});
	}

	it('never reads an ignored cwd, and hides private ones unless asked', () => {
		seed();
		const config = {
			...box.config,
			ignore: ['/tmp/**'],
			private: ['/home/dev/secrets'],
		};
		const stats = index({config});
		expect(stats.filesIgnored).toBe(1);
		expect(stats.filesPrivate).toBe(1);

		const db = openDb(config.dbPath, {readOnly: true});
		const visible = search(db, {text: '"magic word"'});
		expect(visible.hits.map((h) => h.threads[0].project)).toEqual(['keeper']);

		const withPrivate = search(db, {
			text: '"magic word"',
			includePrivate: true,
		});
		expect(withPrivate.hits).toHaveLength(2);
		db.close();
	});

	it('filters by cwd glob, project, role and time', () => {
		seed();
		const config = {...box.config, ignore: ['/tmp/**']};
		index({config});
		const db = openDb(config.dbPath, {readOnly: true});
		expect(
			search(db, {text: '"magic word"', cwd: ['/home/dev/keeper']}).hits,
		).toHaveLength(1);
		expect(
			search(db, {text: '"magic word"', project: ['keeper']}).hits,
		).toHaveLength(1);
		expect(
			search(db, {text: '"magic word"', role: ['assistant']}).hits,
		).toHaveLength(0);
		expect(
			search(db, {text: '"magic word"', since: '2026-03-01T00:00:00.000Z'})
				.hits,
		).toHaveLength(0);
		db.close();
	});

	it('drops a transcript from the index once it leaves the disk', () => {
		seed();
		const config = {...box.config};
		index({config});
		const fs = require('node:fs') as typeof import('node:fs');
		const db0 = openDb(config.dbPath, {readOnly: true});
		const row = db0
			.prepare("SELECT path FROM file WHERE cwd = '/home/dev/keeper'")
			.get() as unknown as {path: string};
		db0.close();
		fs.rmSync(row.path);

		const stats = index({config});
		expect(stats.filesRemoved).toBe(1);
		const db = openDb(config.dbPath, {readOnly: true});
		expect(
			search(db, {text: '"magic word"', project: ['keeper']}).hits,
		).toHaveLength(0);
		db.close();
	});
});

describe('query handling', () => {
	let box: Sandbox;
	beforeEach(() => {
		box = sandbox();
		writeSession(box.root, {
			uuid: 'dddddddd-dddd-7ddd-8ddd-dddddddddddd',
			cwd: '/home/dev/queries',
			started: '2026-02-04T10:00:00.000Z',
			entries: [
				{
					id: 'q0000001',
					role: 'user',
					text: 'call handleToolCall(x) when the queue drains',
					ts: '2026-02-04T10:00:00.000Z',
				},
			],
		});
		index({config: box.config});
	});
	afterEach(() => box.cleanup());

	it('quotes a query that FTS5 would reject, rather than erroring at the user', () => {
		const db = openDb(box.config.dbPath, {readOnly: true});
		const outcome = search(db, {text: 'handleToolCall(x)'});
		expect(outcome.quotedFallback).toBe(true);
		expect(outcome.hits).toHaveLength(1);
		db.close();
	});

	it('refuses to guess when --raw was asked for', () => {
		const db = openDb(box.config.dbPath, {readOnly: true});
		expect(() => search(db, {text: 'handleToolCall(x)', raw: true})).toThrow(
			/invalid FTS5 query/,
		);
		db.close();
	});

	it('supports FTS5 operators verbatim', () => {
		const db = openDb(box.config.dbPath, {readOnly: true});
		expect(search(db, {text: 'queue NOT drains'}).hits).toHaveLength(0);
		expect(search(db, {text: 'NEAR(queue drains, 3)'}).hits).toHaveLength(1);
		expect(search(db, {text: 'handleTool*'}).hits).toHaveLength(1);
		db.close();
	});

	it('quoteQuery escapes embedded quotes', () => {
		expect(quoteQuery('say "hi"')).toBe('"say" """hi"""');
	});

	it('opens read-only for queries', () => {
		const db = openDb(box.config.dbPath, {readOnly: true});
		expect(() =>
			db.exec("INSERT INTO meta(key, value) VALUES ('x', 'y')"),
		).toThrow();
		db.close();
	});
});
