import fs from 'node:fs';
import os from 'node:os';
import {
	getMeta,
	index,
	indexStats,
	loadConfig,
	MissingIndexError,
	openDb,
	type DB,
	readThread,
	relativeTime,
	resolveThread,
	search,
	SEARCH_ORDERS,
	type SearchOrder,
	syncIfStale,
	tildify,
	type ChunkKind,
	type Config,
	type SearchHit,
} from 'memonaut';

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
	/** Build the index inline when there is none. Default true. */
	autoBuild?: boolean;
	config?: Config;
	now?: number;
}

const DEFAULT_MAX_CHARS = 6000;

function options(opts: ToolOptions): Required<
	Pick<ToolOptions, 'maxChars' | 'syncTtlMs' | 'autoBuild'>
> & {
	config: Config;
} {
	const config = opts.config ?? loadConfig();
	return {
		maxChars:
			opts.maxChars ??
			Number(process.env.MEMONAUT_TOOL_MAX_CHARS ?? DEFAULT_MAX_CHARS),
		syncTtlMs:
			opts.syncTtlMs ?? Number(process.env.MEMONAUT_TOOL_SYNC_TTL_MS ?? 15_000),
		autoBuild: opts.autoBuild ?? process.env.MEMONAUT_NO_AUTO_BUILD !== '1',
		config,
	};
}

/**
 * An error message, with anything that identifies a transcript removed.
 *
 * `fs` failures quote the path they failed on, and a transcript path contains
 * the mangled cwd, so an EACCES inside a private conversation would otherwise
 * disclose that conversation's existence and location through a tool result.
 * Invariant 8 is absolute, and it covers existence, not just content.
 */
function safeMessage(err: unknown): string {
	const raw = String((err as Error)?.message ?? err);
	return raw
		.replace(/\S*\.jsonl/g, '<transcript>')
		.split(os.homedir())
		.join('~');
}

function missingIndex(config: Config, why?: string): ToolOutcome {
	return {
		isError: true,
		text:
			`No transcript index exists yet at ${tildify(config.dbPath)}` +
			(why ? `, and building one failed: ${why}` : '.') +
			'\nTell the user to run `recall index` once (it takes well under a minute), ' +
			'or run it yourself with bash if they have already agreed to that.',
	};
}

/** The index is there but unusable: a different problem, with a different fix. */
function unusableIndex(config: Config, why: string): ToolOutcome {
	return {
		isError: true,
		text:
			`The transcript index at ${tildify(config.dbPath)} exists but could not be opened: ${why}\n` +
			'The index is a derived cache, so nothing is lost by rebuilding it: tell the user to run ' +
			'`recall index --full`. Do not report this as "no past conversations".',
	};
}

/**
 * Open the index for reading, or explain the failure as a tool result.
 *
 * `ready()` only proves the file existed a moment ago. It can still be gone,
 * truncated, or written by a newer schema by the time we open it, and an
 * exception thrown out of `execute()` is worse for an agent than an outcome
 * carrying instructions.
 */
function openIndex(
	config: Config,
	opts: {writableTemp?: boolean} = {},
): DB | ToolOutcome {
	let db: DB | undefined;
	try {
		db = openDb(config.dbPath, {readOnly: true, ...opts});
		// SQLite opens lazily, so a file that is not a database at all only fails
		// on the first real statement, which would otherwise be somewhere deep in
		// a query. One trivial read moves that failure to where it is handled.
		db.prepare('SELECT 1 FROM meta LIMIT 1').get();
		return db;
	} catch (err) {
		db?.close();
		return fs.existsSync(config.dbPath)
			? unusableIndex(config, safeMessage(err))
			: missingIndex(config);
	}
}

/** Epoch ms of the last COMPLETED catch-up, or null if one never finished. */
function lastIndexedAt(config: Config): number | null {
	try {
		const db = openDb(config.dbPath, {readOnly: true});
		try {
			const value = Number(getMeta(db, 'indexed_at') ?? NaN);
			return Number.isFinite(value) ? value : null;
		} finally {
			db.close();
		}
	} catch {
		return null;
	}
}

/**
 * One cold build per process, at most.
 *
 * A first build is ~35 s for 4,831 transcripts. Paying that inside a tool call
 * is far better than answering "no index" and hoping somebody runs the CLI,
 * but paying it three times in one turn because the data directory is not
 * writable is not, so that failure is remembered rather than retried.
 *
 * Narrow by construction: this memo is only consulted when the DB FILE is
 * absent, and `openDb` creates the file early, so it covers the cannot-create
 * case and not a build that died partway. That one is retried, which is the
 * behaviour you want anyway, since it resumes from its watermarks.
 */
let coldBuildFailed: string | null = null;

export interface ReadinessNote {
	/** Prefixed to the tool output when the agent should know something. */
	note?: string;
	details: Record<string, unknown>;
}

/**
 * Make sure there is an index and that it is caught up, or explain why not.
 *
 * Three outcomes, deliberately kept apart:
 *   - no index at all -> build it once, inline, and say so;
 *   - index present but the catch-up failed (locked by a concurrent writer,
 *     disk full) -> answer from what IS indexed and flag the staleness, since
 *     a slightly old answer beats no answer;
 *   - build failed -> the only case that is a real error.
 */
function ready(
	config: Config,
	ttlMs: number,
	autoBuild: boolean,
): ReadinessNote | ToolOutcome {
	try {
		const result = syncIfStale(config, ttlMs);
		return {
			details: {
				synced: result.ran,
				...(result.stats ? {syncedFiles: result.stats.filesIndexed} : {}),
			},
		};
	} catch (err) {
		if (!(err instanceof MissingIndexError)) {
			// The index exists; only the catch-up failed, most often because another
			// process holds the write lock for longer than the busy timeout.
			//
			// How stale it is must be READ, never assumed: a cold build that was
			// killed leaves a file that exists, has no `indexed_at`, and may hold
			// almost nothing. Telling an agent "missing the last few minutes" there
			// would turn a 95%-empty index into a confident "we never discussed it".
			const why = safeMessage(err);
			const at = lastIndexedAt(config);
			const how =
				at === null
					? 'and it has never finished a build, so it is INCOMPLETE by an unknown amount. Treat "no matches" as "unknown", not as "no", and say so'
					: `and it was last brought up to date ${relativeTime(new Date(at).toISOString())}, so anything since then is missing`;
			return {
				note: `(the index could not be updated just now: ${why}, ${how}.)`,
				details: {
					synced: false,
					syncError: why,
					indexedAt: at === null ? null : new Date(at).toISOString(),
				},
			};
		}
		if (!autoBuild) return missingIndex(config);
		if (coldBuildFailed !== null) return missingIndex(config, coldBuildFailed);
		try {
			const stats = index({config});
			return {
				note: `(no index existed, so one was built just now: ${stats.filesIndexed} conversations in ${(stats.durationMs / 1000).toFixed(1)}s. Worth telling the user, since it happens once.)`,
				details: {
					built: true,
					syncedFiles: stats.filesIndexed,
					buildMs: stats.durationMs,
				},
			};
		} catch (buildErr) {
			coldBuildFailed = safeMessage(buildErr);
			return missingIndex(config, coldBuildFailed);
		}
	}
}

function isOutcome(
	value: ReadinessNote | ToolOutcome | DB,
): value is ToolOutcome {
	return typeof (value as ToolOutcome).text === 'string';
}

/**
 * How long a lifecycle flush may spend before leaving the rest to the next one.
 * A warm catch-up is ~120 ms, so this only bites after a long gap, which is
 * precisely when a session must not stall on its way out.
 */
const FLUSH_BUDGET_MS = 2_000;

/**
 * A truncated flush deliberately leaves `indexed_at` alone, which also means
 * the 15 s TTL can never short-circuit until one run completes. Without this,
 * an agent that is far behind pays the full budget on EVERY turn. Queries are
 * unaffected: they sync unbudgeted and will finish the job properly.
 */
const TRUNCATED_FLUSH_RETRY_MS = 60_000;
let lastTruncatedFlush = 0;

/**
 * Catch the index up outside of any query, for a caller that knows a
 * transcript just stopped growing (a session ending, an agent going idle).
 *
 * Never builds: a cold build at session shutdown would hang a quit for ~35 s.
 * Never throws: a failed flush is not worth interrupting anything for, because
 * the next query syncs anyway.
 * Never overruns its budget by more than one lineage: a session that has been
 * away for a month must not stall on the way out. Whatever is left stays
 * pending, and `indexed_at` is not advanced, so the next query still syncs.
 */
export function flushIndex(
	opts: ToolOptions & {force?: boolean} = {},
): boolean {
	try {
		const {config, syncTtlMs} = options(opts);
		const now = opts.now ?? Date.now();
		if (now - lastTruncatedFlush < TRUNCATED_FLUSH_RETRY_MS) return false;
		const result = syncIfStale(
			config,
			opts.force ? 0 : syncTtlMs,
			FLUSH_BUDGET_MS,
		);
		if (result.stats?.budgetExhausted) lastTruncatedFlush = now;
		return result.ran;
	} catch {
		return false;
	}
}

/** Strip FTS5 highlight markers down to something readable in a tool result. */
function cleanSnippet(snippet: string): string {
	return snippet
		.replace(/\s+/g, ' ')
		.replace(/\u0001/g, '<<')
		.replace(/\u0002/g, '>>')
		.trim();
}

/** Freshness notes go FIRST: an agent that stops reading early still sees them. */
function withNote(text: string, note: string | undefined): string {
	return note ? `${note}\n\n${text}` : text;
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
	/** `recent`: newest mention first, ordered before `limit`. */
	order?: string;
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
	const {config, maxChars, syncTtlMs, autoBuild} = options(opts);
	const now = opts.now ?? Date.now();
	const state = ready(config, syncTtlMs, autoBuild);
	if (isOutcome(state)) return state;
	const opened = openIndex(config);
	if (isOutcome(opened)) return opened;
	const db = opened;
	try {
		const order = params.order ?? 'relevance';
		if (!SEARCH_ORDERS.includes(order as SearchOrder))
			return {
				isError: true,
				text: `order must be "relevance" or "recent", not "${order}".`,
			};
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
				order: order as SearchOrder,
				// Private transcripts are never exposed here. That is the entire
				// point of the config's `private` list: things the user is willing
				// to index for themselves but not to hand to an agent.
				includePrivate: false,
			},
			now,
		);

		if (outcome.hits.length === 0) {
			const stats = indexStats(db);
			// The count must exclude private transcripts. They were not searched, so
			// including them would both overstate the search AND disclose how many
			// conversations the user is holding back.
			const searched = Number(stats.files) - Number(stats.privateFiles ?? 0);
			return {
				text: withNote(
					`No matches for: ${outcome.usedQuery}\n` +
						`Searched ${searched} conversations across ${stats.projects} projects.\n` +
						'Try fewer words, a quoted phrase, OR between alternatives, or drop the filters.',
					state.note,
				),
				details: {hits: 0, usedQuery: outcome.usedQuery, ...state.details},
			};
		}

		const scope = params.project?.length
			? `project ${params.project.join(', ')}`
			: params.cwd?.length
				? `cwd ${params.cwd.join(', ')}`
				: 'all projects';
		const header = `${outcome.hits.length} result(s) · query ${outcome.usedQuery} · scope: ${scope}${order === 'recent' ? ' · newest first' : ''}`;
		const lines = [header, ''];
		outcome.hits.forEach((hit, i) => lines.push(...renderHit(hit, i + 1, now)));
		lines.push('');
		lines.push('Use recall_thread with a thread number to read one in full.');

		return {
			text: withNote(
				truncate(lines, maxChars, 'Narrow with project/since or lower limit.'),
				state.note,
			),
			details: {
				...state.details,
				usedQuery: outcome.usedQuery,
				quotedFallback: outcome.quotedFallback,
				order,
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
	} catch (err) {
		// Nothing may escape `execute()`: an agent can act on an error outcome
		// that carries instructions, and can do nothing at all with a stack trace.
		return unusableIndex(config, safeMessage(err));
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
	const {config, maxChars, syncTtlMs, autoBuild} = options(opts);
	const state = ready(config, syncTtlMs, autoBuild);
	if (isOutcome(state)) return state;
	const opened = openIndex(config);
	if (isOutcome(opened)) return opened;
	const db = opened;
	try {
		const thread = resolveThread(db, String(params.ref));
		if (!thread)
			return {isError: true, text: `No conversation matches "${params.ref}".`};
		if (thread.private) {
			// Resolvable by id, but explicitly withheld: say so rather than
			// pretending it does not exist, so the user can lift it if they meant to.
			return {
				isError: true,
				text: `Conversation ${params.ref} is marked private in the memonaut config and is not readable by tools.`,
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
			text: withNote(
				truncate(
					lines,
					maxChars,
					`Call again with from=${from + Math.floor(limit / 2)} and a smaller limit.`,
				),
				state.note,
			),
			details: {
				...state.details,
				threadId: thread.id,
				from,
				count: entries.length,
				total: thread.entry_count,
			},
		};
	} catch (err) {
		return unusableIndex(config, safeMessage(err));
	} finally {
		db.close();
	}
}

/**
 * Reasons an arbitrary query is refused before it runs.
 *
 * The private filter below works by SHADOWING, so anything that can dodge name
 * resolution has to be refused: a schema qualifier reaches the real table, and
 * ATTACH introduces a schema whose names we never shadowed. `chunk_fts` is
 * refused because an FTS index cannot be shadowed by a view that still
 * supports MATCH, and full-text search is what recall_search is for anyway.
 */
function sqlRefusal(sql: string): string | null {
	// Comments and string literals first: they can legally contain any of this.
	const bare = sql
		.replace(/--[^\n]*/g, ' ')
		.replace(/\/\*[\s\S]*?\*\//g, ' ')
		.replace(/'[^']*'/g, "''")
		.replace(/"([^"]*)"/g, '$1')
		.toLowerCase();
	if (/\battach\b/.test(bare))
		return 'ATTACH is not allowed: only the transcript index is queryable.';
	if (/\b(main|temp|sqlite_temp_master|sqlite_master)\s*\./.test(bare))
		return (
			'Schema-qualified names (main.file, temp.file) are not allowed, because they bypass ' +
			'the filter that hides transcripts the user marked private. Use the bare table name.'
		);
	if (/\bchunk_fts\b/.test(bare))
		return 'chunk_fts is not queryable here. Use recall_search for full-text search.';
	return null;
}

/**
 * Hide private transcripts from arbitrary SQL, by shadowing.
 *
 * SQLite resolves an unqualified name in the TEMP schema first, so a temp view
 * called `file` is what `SELECT ... FROM file` finds, while the real table
 * stays reachable only as `main.file`, which `sqlRefusal` blocks. That keeps
 * the documented schema exactly as it was: no `_public` suffixes to teach, no
 * query rewriting, and no cost at all when nothing is private, which is the
 * common case.
 *
 * Visibility follows `visibleSets()` in core: it is decided per FILE, and an
 * entry belongs to whoever owns it (`first_file`). An entry owned by a private
 * transcript stays hidden even where a public fork inherited it, which errs
 * towards hiding.
 *
 * Needs a connection WITHOUT `query_only`, which refuses temp writes as well;
 * `readOnly` alone already makes the index itself unwritable.
 *
 * Measured on a 617k-entry index when private transcripts DO exist: a full
 * `COUNT(*) FROM entry` goes 343 ms -> 812 ms, and `COUNT(*) FROM chunk` goes
 * 99 ms -> 191 ms, the join being cheap because it hits `entry.id`, the
 * primary key. Not worth an index on `entry.first_file`: that would be a
 * schema bump, hence a full rebuild for everyone, to speed up unfiltered
 * aggregates for the subset of users who mark anything private.
 */
function hidePrivate(db: DB): void {
	const privateIds = (
		db
			.prepare('SELECT id FROM main.file WHERE private = 1')
			.all() as unknown as Array<{id: number}>
	).map((row) => Number(row.id));
	if (privateIds.length === 0) return;
	const ids = privateIds.join(',');
	db.exec(`
    CREATE TEMP VIEW file AS
      SELECT * FROM main.file WHERE id NOT IN (${ids});
    CREATE TEMP VIEW entry AS
      SELECT * FROM main.entry WHERE first_file IS NULL OR first_file NOT IN (${ids});
    CREATE TEMP VIEW membership AS
      SELECT * FROM main.membership WHERE file_id NOT IN (${ids});
    CREATE TEMP VIEW chunk AS
      SELECT c.* FROM main.chunk c JOIN main.entry e ON e.id = c.entry_id
      WHERE e.first_file IS NULL OR e.first_file NOT IN (${ids});
  `);
}

export function runSql(sql: string, opts: ToolOptions = {}): ToolOutcome {
	const {config, maxChars, syncTtlMs, autoBuild} = options(opts);
	const refusal = sqlRefusal(sql);
	if (refusal) return {isError: true, text: refusal};
	const state = ready(config, syncTtlMs, autoBuild);
	if (isOutcome(state)) return state;
	const opened = openIndex(config, {writableTemp: true});
	if (isOutcome(opened)) return opened;
	const db = opened;
	try {
		hidePrivate(db);
		const rows = db.prepare(sql).all() as unknown as Array<
			Record<string, unknown>
		>;
		if (rows.length === 0)
			return {
				text: withNote('(no rows)', state.note),
				details: {rows: 0, ...state.details},
			};
		const lines = rows.slice(0, 200).map((row) => JSON.stringify(row));
		return {
			text: withNote(
				truncate(
					[`${rows.length} row(s):`, ...lines],
					maxChars,
					'Add a LIMIT or aggregate instead.',
				),
				state.note,
			),
			details: {rows: rows.length, ...state.details},
		};
	} catch (err) {
		// A broken index is not a broken query, and handing back a schema lecture
		// for "file is not a database" would send the agent rewriting valid SQL.
		const message = safeMessage(err);
		if (/not a database|malformed|disk image|corrupt/i.test(message))
			return unusableIndex(config, message);
		return {
			isError: true,
			text:
				`SQL failed: ${message}\n` +
				'Tables: file(id, path, cwd, project, name, parent_id, lineage_id, private, started, last_activity, entry_count), ' +
				'entry(id, lineage_id, entry_key, role, tool, ts), membership(entry_id, file_id, seq), chunk(entry_id, kind, text). ' +
				'The connection is read-only, private transcripts are filtered out, and chunk_fts is not queryable here.',
		};
	} finally {
		db.close();
	}
}
