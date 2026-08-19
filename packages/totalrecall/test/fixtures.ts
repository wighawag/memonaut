import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {Config} from '../src/config.js';

export interface FixtureEntry {
	id: string;
	parentId?: string | null;
	role?: 'user' | 'assistant' | 'toolResult';
	text?: string;
	thinking?: string;
	tool?: string;
	ts?: string;
	/** Emit a `session_info` naming entry instead of a message. */
	name?: string;
}

export interface FixtureSession {
	uuid: string;
	cwd: string;
	/** Path of the transcript this one was forked from. */
	parent?: string;
	started?: string;
	entries: FixtureEntry[];
}

function line(obj: unknown): string {
	return JSON.stringify(obj) + '\n';
}

/** Write a transcript in pi's on-disk shape, including the mangled folder name. */
export function writeSession(root: string, session: FixtureSession): string {
	const folder = '--' + session.cwd.replace(/\//g, '-') + '--';
	const dir = path.join(root, folder);
	fs.mkdirSync(dir, {recursive: true});
	const started = session.started ?? '2026-01-01T00:00:00.000Z';
	const file = path.join(
		dir,
		`${started.replace(/[:.]/g, '-')}_${session.uuid}.jsonl`,
	);

	let out = line({
		type: 'session',
		version: 3,
		id: session.uuid,
		timestamp: started,
		cwd: session.cwd,
		...(session.parent ? {parentSession: session.parent} : {}),
	});

	let previous: string | null = null;
	for (const entry of session.entries) {
		const ts = entry.ts ?? started;
		const parentId = entry.parentId === undefined ? previous : entry.parentId;
		previous = entry.id;
		if (entry.name !== undefined) {
			out += line({
				type: 'session_info',
				id: entry.id,
				parentId,
				timestamp: ts,
				name: entry.name,
			});
			continue;
		}
		const role = entry.role ?? 'user';
		let message: Record<string, unknown>;
		if (role === 'user') {
			message = {
				role: 'user',
				content: [{type: 'text', text: entry.text ?? ''}],
			};
		} else if (role === 'assistant') {
			const content: Array<Record<string, unknown>> = [];
			if (entry.text) content.push({type: 'text', text: entry.text});
			if (entry.thinking)
				content.push({type: 'thinking', thinking: entry.thinking});
			if (entry.tool)
				content.push({
					type: 'toolCall',
					id: 'call_' + entry.id,
					name: entry.tool,
					arguments: {a: 1},
				});
			message = {role: 'assistant', content};
		} else {
			message = {
				role: 'toolResult',
				toolCallId: 'call_x',
				toolName: entry.tool ?? 'bash',
				content: [{type: 'text', text: entry.text ?? ''}],
				isError: false,
			};
		}
		out += line({
			type: 'message',
			id: entry.id,
			parentId,
			timestamp: ts,
			message,
		});
	}

	fs.writeFileSync(file, out);
	return file;
}

/** Append more entries to an existing transcript, as a live session would. */
export function appendEntries(
	file: string,
	entries: FixtureEntry[],
	started = '2026-01-02T00:00:00.000Z',
): void {
	let out = '';
	let previous: string | null = null;
	for (const entry of entries) {
		const ts = entry.ts ?? started;
		out += line({
			type: 'message',
			id: entry.id,
			parentId: entry.parentId === undefined ? previous : entry.parentId,
			timestamp: ts,
			message: {
				role: entry.role ?? 'user',
				content: [{type: 'text', text: entry.text ?? ''}],
			},
		});
		previous = entry.id;
	}
	fs.appendFileSync(file, out);
}

export interface Sandbox {
	root: string;
	dataDir: string;
	config: Config;
	cleanup(): void;
}

export function sandbox(overrides: Partial<Config> = {}): Sandbox {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'totalrecall-test-'));
	const root = path.join(base, 'sessions');
	const dataDir = path.join(base, 'data');
	fs.mkdirSync(root, {recursive: true});
	const config: Config = {
		sources: [{id: 'pi', kind: 'pi', root}],
		ignore: [],
		private: [],
		tier: 'default',
		toolResultHeadBytes: 4096,
		toolArgsHeadBytes: 2048,
		configDir: path.join(base, 'config'),
		dataDir,
		dbPath: path.join(dataDir, 'index.db'),
		configPath: path.join(base, 'config', 'config.json'),
		loaded: false,
		...overrides,
	};
	return {
		root,
		dataDir,
		config,
		cleanup: () => fs.rmSync(base, {recursive: true, force: true}),
	};
}
