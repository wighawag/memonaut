import {
	indexStats,
	loadConfig,
	openDb,
	readThread,
	relativeTime,
	resolveThread,
	search,
	syncIfStale,
	tildify,
	type ChunkKind,
	type Config,
	type SearchHit,
} from 'totalrecall';

/**
 * Agent-facing query layer.
 *
 * Deliberately free of any pi import so it can be tested (and reused) on its
 * own. The pi extension in `index.ts` is a thin wrapper that maps tool
 * parameters onto these functions.
 */

export interface ToolOutcome {
	text: string;
	details?: Record<string, unknown>;
	isError?: boolean;
}

export interface ToolOptions {
	/** Hard cap on returned characters, so one call cannot eat the context. */
	maxChars?: number;
	/** Skip the incremental catch-up if the index was synced this recently. */
	syncTtlMs?: number;
	config?: Config;
	now?: number;
}

const DEFAULT_MAX_CHARS = 6000;

function options(
	opts: ToolOptions,
): Required<Pick<ToolOptions, 'maxChars' | 'syncTtlMs'>> & {config: Config} {
	const config = opts.config ?? loadConfig();
	return {
		maxChars:
			opts.maxChars ??
			Number(process.env.TOTALRECALL_TOOL_MAX_CHARS ?? DEFAULT_MAX_CHARS),
		syncTtlMs:
			opts.syncTtlMs ??
			Number(process.env.TOTALRECALL_TOOL_SYNC_TTL_MS ?? 15_000),
		config,
	};
}

function missingIndex(config: Config): ToolOutcome {
	return {
		isError: true,
		text:
			`No transcript index exists yet at ${tildify(config.dbPath)}.\n` +
			'Tell the user to run `recall index` once (it takes well under a minute), ' +
			'or run it yourself with bash if they have already agreed to that.',
	};
}

/** Strip FTS5 highlight markers down to something readable in a tool result. */
function cleanSnippet(snippet: string): string {
	return snippet
		.replace(/\s+/g, ' ')
		.replace(/\u0001/g, '<<')
		.replace(/\u0002/g, '>>')
		.trim();
}

function truncate(lines: string[], maxChars: number, tail: string): string {
	const out: string[] = [];
	let used = 0;
	for (const line of lines) {
		if (used + line.length + 1 > maxChars) {
			out.push(`… output truncated. ${tail}`);
			break;
		}
		out.push(line);
		used += line.length + 1;
	}
	return out.join('\n');
}

export interface SearchParams {
	query: string;
	project?: string[];
	cwd?: string[];
	role?: string[];
	tool?: string[];
	kind?: string[];
	since?: string;
	until?: string;
	limit?: number;
	threads?: number;
}

function renderHit(hit: SearchHit, position: number, now: number): string[] {
	const primary = hit.threads[0];
	const lines: string[] = [];
	const when = (hit.ts ?? '').slice(0, 10);
	lines.push(
		`[${position}] ${primary?.project ?? '?'} · ${hit.role}${hit.tool ? `:${hit.tool}` : ''} · ${when} · thread ${primary?.fileId ?? '?'}`,
	);
	lines.push(`    ${cleanSnippet(hit.snippet)}`);
	if (hit.threadTotal > 1) {
		// The entry lives in shared history: every fork that inherited it is a
		// real, separate continuation, and which one to resume is the agent's
		// decision to surface, not ours to silently make.
		const shown = hit.threads
			.map(
				(t) =>
					`${t.fileId} (last ${relativeTime(t.lastActivity, now)}, +${t.after} after)`,
			)
			.join(', ');
		const hidden = hit.threadTotal - hit.threads.length;
		lines.push(
			`    shared history: ${hit.threadTotal} threads carry this message: ${shown}` +
				(hidden > 0 ? `, +${hidden} more` : ''),
		);
	}
	if (hit.otherHits > 0)
		lines.push(
			`    ${hit.otherHits} further match(es) in the same conversation`,
		);
	return lines;
}

export function runSearch(
	params: SearchParams,
	opts: ToolOptions = {},
): ToolOutcome {
	const {config, maxChars, syncTtlMs} = options(opts);
	const now = opts.now ?? Date.now();
	try {
		syncIfStale(config, syncTtlMs);
	} catch {
		return missingIndex(config);
	}

	const db = openDb(config.dbPath, {readOnly: true});
	try {
		const limit = Math.min(Math.max(params.limit ?? 8, 1), 50);
		const outcome = search(
			db,
			{
				text: params.query,
				project: params.project,
				cwd: params.cwd,
				role: params.role,
				tool: params.tool,
				kind: params.kind as ChunkKind[] | undefined,
				since: params.since,
				until: params.until,
				limit,
				threadLimit: Math.min(Math.max(params.threads ?? 3, 1), 25),
				// Private transcripts are never exposed here. That is the entire
				// point of the config's `private` list: things the user is willing
				// to index for themselves but not to hand to an agent.
				includePrivate: false,
			},
			now,
		);

		if (outcome.hits.length === 0) {
			const stats = indexStats(db);
			return {
				text:
					`No matches for: ${outcome.usedQuery}\n` +
					`Searched ${stats.files} conversations across ${stats.projects} projects.\n` +
					'Try fewer words, a quoted phrase, OR between alternatives, or drop the filters.',
				details: {hits: 0, usedQuery: outcome.usedQuery},
			};
		}

		const scope = params.project?.length
			? `project ${params.project.join(', ')}`
			: params.cwd?.length
				? `cwd ${params.cwd.join(', ')}`
				: 'all projects';
		const header = `${outcome.hits.length} result(s) · query ${outcome.usedQuery} · scope: ${scope}`;
		const lines = [header, ''];
		outcome.hits.forEach((hit, i) => lines.push(...renderHit(hit, i + 1, now)));
		lines.push('');
		lines.push('Use recall_thread with a thread number to read one in full.');

		return {
			text: truncate(
				lines,
				maxChars,
				'Narrow with project/since or lower limit.',
			),
			details: {
				usedQuery: outcome.usedQuery,
				quotedFallback: outcome.quotedFallback,
				hits: outcome.hits.map((h) => ({
					role: h.role,
					ts: h.ts,
					threadTotal: h.threadTotal,
					threads: h.threads.map((t) => ({
						id: t.fileId,
						project: t.project,
						lastActivity: t.lastActivity,
					})),
				})),
			},
		};
	} finally {
		db.close();
	}
}

export interface ThreadParams {
	ref: string;
	from?: number;
	limit?: number;
}

export function runThread(
	params: ThreadParams,
	opts: ToolOptions = {},
): ToolOutcome {
	const {config, maxChars} = options(opts);
	let db;
	try {
		db = openDb(config.dbPath, {readOnly: true});
	} catch {
		return missingIndex(config);
	}
	try {
		const thread = resolveThread(db, String(params.ref));
		if (!thread)
			return {isError: true, text: `No conversation matches "${params.ref}".`};
		if (thread.private) {
			// Resolvable by id, but explicitly withheld: say so rather than
			// pretending it does not exist, so the user can lift it if they meant to.
			return {
				isError: true,
				text: `Conversation ${params.ref} is marked private in the totalrecall config and is not readable by tools.`,
			};
		}

		const from = Math.max(params.from ?? 0, 0);
		const limit = Math.min(Math.max(params.limit ?? 30, 1), 200);
		const entries = readThread(db, Number(thread.id), from, limit);

		const lines = [
			`thread ${thread.id} · ${thread.name ?? thread.project ?? '?'} · ${thread.entry_count} entries · last activity ${thread.last_activity ?? '?'}`,
			`cwd: ${thread.cwd ?? '?'}`,
			'',
		];
		for (const entry of entries) {
			const label = `${entry.seq} ${entry.role}${entry.tool ? `:${entry.tool}` : ''}${entry.shared ? ' (inherited from an earlier conversation)' : ''}`;
			lines.push(label);
			for (const text of entry.texts)
				lines.push(
					`    [${text.kind}] ${text.text.replace(/\s+/g, ' ').slice(0, 1200)}`,
				);
		}
		const end = from + entries.length;
		if (end < Number(thread.entry_count)) {
			lines.push('');
			lines.push(
				`(showing ${from}-${end} of ${thread.entry_count}; call again with from=${end} to continue)`,
			);
		}

		return {
			text: truncate(
				lines,
				maxChars,
				`Call again with from=${from + Math.floor(limit / 2)} and a smaller limit.`,
			),
			details: {
				threadId: thread.id,
				from,
				count: entries.length,
				total: thread.entry_count,
			},
		};
	} finally {
		db?.close();
	}
}

export function runSql(sql: string, opts: ToolOptions = {}): ToolOutcome {
	const {config, maxChars} = options(opts);
	let db;
	try {
		db = openDb(config.dbPath, {readOnly: true});
	} catch {
		return missingIndex(config);
	}
	try {
		const rows = db.prepare(sql).all() as unknown as Array<
			Record<string, unknown>
		>;
		if (rows.length === 0) return {text: '(no rows)', details: {rows: 0}};
		const lines = rows.slice(0, 200).map((row) => JSON.stringify(row));
		return {
			text: truncate(
				[`${rows.length} row(s):`, ...lines],
				maxChars,
				'Add a LIMIT or aggregate instead.',
			),
			details: {rows: rows.length},
		};
	} catch (err) {
		return {
			isError: true,
			text:
				`SQL failed: ${(err as Error).message}\n` +
				'Tables: file(id, path, cwd, project, name, parent_id, lineage_id, private, started, last_activity, entry_count), ' +
				'entry(id, lineage_id, entry_key, role, tool, ts), membership(entry_id, file_id, seq), chunk(entry_id, kind, text). ' +
				'The connection is read-only.',
		};
	} finally {
		db?.close();
	}
}
