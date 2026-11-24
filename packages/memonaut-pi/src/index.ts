import {silenceSqliteWarning} from 'memonaut';
import {Type} from 'typebox';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {
	flushIndex,
	runSearch,
	runSql,
	runThread,
	type ToolOutcome,
} from './queries.js';

/**
 * memonaut as a pi extension: three read-only tools over the transcript index.
 *
 * Scope is GLOBAL by design. An agent asked "what did we decide about X" usually
 * means a decision taken in another repo on another day, so restricting to the
 * current project by default would quietly make the tool useless for its main
 * job. The filters are how you narrow, and the descriptions teach that.
 *
 * Transcripts matched by the config's `private` globs are never returned. That
 * list exists precisely to draw this line, and no tool parameter can cross it.
 */
silenceSqliteWarning();

function result(outcome: ToolOutcome) {
	return {
		content: [{type: 'text' as const, text: outcome.text}],
		details: outcome.details,
		...(outcome.isError ? {isError: true} : {}),
	};
}

export default function extension(pi: ExtensionAPI): void {
	// Keep the index warm at the two moments a transcript stops growing, which is
	// what a cron job would otherwise be for. A warm catch-up is ~120 ms, it is
	// TTL-debounced, it never builds from scratch (that would hang a quit for
	// ~35 s) and it never throws, because the next query syncs anyway.
	pi.on('agent_settled', () => {
		flushIndex();
	});
	pi.on('session_shutdown', () => {
		// The session file is final now, so the TTL is not worth respecting: this
		// is the last chance to fold this conversation in before the process dies.
		flushIndex({force: true});
	});

	pi.registerTool({
		name: 'recall_search',
		label: 'Recall Search',
		description:
			'Search PAST conversation transcripts (previous sessions with this user, across every project) ' +
			'for what was said, decided, tried or rejected. Use recall_search when the user refers to ' +
			'something from an earlier session ("what did we decide about X", "we discussed this before", ' +
			'"the approach we tried last month"), when you need context that is not in the current ' +
			'conversation, or before redoing analysis that may already exist. It searches ALL projects by ' +
			'default: pass project or cwd to narrow, since to bound the time range, order "recent" for the most recent mention rather than the most relevant. The query is an FTS5 ' +
			'expression: bare words are ANDed, "quoted phrases" match in order, OR and NOT work, NEAR(a b, 5) ' +
			'matches within a window, and a trailing * is a prefix. Results are grouped per conversation; ' +
			'when a match falls in history shared by several forked conversations, every fork that inherited ' +
			'it is listed, newest activity first, so you can pick the right continuation. This searches ' +
			'transcripts only, never the codebase: use grep for code.',
		promptSnippet:
			'Search past conversation transcripts across all projects for earlier decisions and context',
		promptGuidelines: [
			'Use recall_search when the user refers to an earlier session or a past decision, rather than guessing or asking them to repeat themselves.',
			'recall_search covers all projects by default; pass project or since to narrow rather than assuming the current repo.',
		],
		parameters: Type.Object({
			query: Type.String({
				description:
					'FTS5 query. Bare words are ANDed; use "quotes" for a phrase, OR, NOT, NEAR(a b, 5), prefix*.',
			}),
			project: Type.Optional(
				Type.Array(Type.String(), {
					description:
						'Narrow to project names (the last path segment of the working directory), e.g. ["wherever"].',
				}),
			),
			cwd: Type.Optional(
				Type.Array(Type.String(), {
					description:
						'Narrow to working-directory globs, e.g. ["~/dev/**/wherever"].',
				}),
			),
			role: Type.Optional(
				Type.Array(Type.String(), {
					description:
						'Narrow by message role: user, assistant, toolResult, bashExecution.',
				}),
			),
			tool: Type.Optional(
				Type.Array(Type.String(), {
					description: 'Narrow to messages involving these tool names.',
				}),
			),
			since: Type.Optional(
				Type.String({description: 'ISO date lower bound, e.g. "2026-07-01".'}),
			),
			until: Type.Optional(Type.String({description: 'ISO date upper bound.'})),
			limit: Type.Optional(
				Type.Number({
					description: 'Conversations to return, 1-50 (default 8).',
				}),
			),
			threads: Type.Optional(
				Type.Number({
					description: 'Forked threads listed per result, 1-25 (default 3).',
				}),
			),
			order: Type.Optional(
				// A plain string, validated in queries.ts: some providers reject the
				// anyOf a union of literals compiles to.
				Type.String({
					description:
						'"relevance" (default) or "recent": newest matching message first, one per conversation family, so the most recent mention is never cut by the limit.',
				}),
			),
		}),
		async execute(_toolCallId, params) {
			return result(runSearch(params));
		},
	});

	pi.registerTool({
		name: 'recall_thread',
		label: 'Recall Thread',
		description:
			'Read a past conversation in order, given the thread number reported by recall_search. Use it ' +
			'after a search when the snippet is not enough and you need what was actually said around it. ' +
			'Paginate with from/limit; entries marked "inherited" came from a conversation this one was ' +
			'forked out of. Tool output is stored truncated or omitted, so this shows the discussion, not ' +
			'full command output.',
		promptSnippet: 'Read a past conversation found via recall_search',
		promptGuidelines: [
			'Use recall_thread to read the surrounding discussion after recall_search returns a promising snippet, instead of guessing from the snippet alone.',
		],
		parameters: Type.Object({
			ref: Type.String({
				description:
					'Thread number from recall_search (a session uuid prefix or name also works).',
			}),
			from: Type.Optional(
				Type.Number({description: 'Entry index to start at (default 0).'}),
			),
			limit: Type.Optional(
				Type.Number({description: 'Entries to return, 1-200 (default 30).'}),
			),
		}),
		async execute(_toolCallId, params) {
			return result(runThread(params));
		},
	});

	pi.registerTool({
		name: 'recall_sql',
		label: 'Recall SQL',
		description:
			'Run a read-only SQL query against the transcript index. Use recall_sql for questions that are ' +
			'aggregates rather than searches ("which projects did I work on in July", "how many sessions ' +
			'mention this tool", "when did this conversation start"). Tables: file(id, path, cwd, project, ' +
			'name, parent_id, lineage_id, private, started, last_activity, entry_count), entry(id, lineage_id, ' +
			'entry_key, role, tool, ts), membership(entry_id, file_id, seq), chunk(entry_id, kind, text). ' +
			'Transcripts the user marked private are filtered out of all four, so counts here are counts of ' +
			'what you are allowed to see. Schema-qualified names (main.file) and ATTACH are refused because ' +
			'they would bypass that filter. Prefer recall_search for anything that is really a text search; ' +
			'the chunk_fts index is not queryable here.',
		promptSnippet: 'Run a read-only SQL aggregate over the conversation index',
		promptGuidelines: [
			'Use recall_sql for counting and grouping questions about past sessions, and recall_search for finding what was said.',
		],
		parameters: Type.Object({
			sql: Type.String({
				description: 'A single read-only SELECT. Always include a LIMIT.',
			}),
		}),
		async execute(_toolCallId, params) {
			// pi validates against the schema first, so this is belt-and-braces: a
			// missing `sql` would otherwise throw from `sqlRefusal`, outside the try
			// in runSql, instead of coming back as an error result.
			return result(runSql(String(params.sql ?? '')));
		},
	});
}
