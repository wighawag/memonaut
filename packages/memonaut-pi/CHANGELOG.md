# memonaut-pi

## 0.3.0

### Minor Changes

- 2d3c28b: Add `order: 'relevance' | 'recent'` to search (default `relevance`, unchanged). `recent` orders by the matched entry's own timestamp, newest first, before the limit is applied: each fork lineage is represented by its newest match and the limit counts distinct lineages over every match, so one busy session cannot crowd out the rest. The CLI gains `--order`, `regexSearch` accepts `order` for symmetry (it was already newest first), and `recall_search` gains an `order` parameter. An unknown order is an error, never a silent fallback to relevance.

### Patch Changes

- Updated dependencies [2d3c28b]
  - memonaut@0.5.0

## 0.2.1

### Patch Changes

- 0d2db5e: Build and type-check against pi 1.4.0: the `@earendil-works/pi-coding-agent` devDependency moves from `^0.80.3` to `~1.4.0`, and `typebox` is pinned to `1.3.27`, the exact version pi 1.4.0 ships with. Both remain `"*"` peerDependencies. The `as unknown as ToolDefinition` casts and the hand-cast `params` are removed, because 1.4.0's `registerTool` infers `params` from the TypeBox schema and declares `isError` on the tool result. There is no runtime change.

## 0.2.0

### Minor Changes

- ba46daf: Close the `recall_sql` hole in the private boundary.

  `private` transcripts are indexed for the user but must never be returned by a pi tool, and no tool parameter may override that. `recall_search` and `recall_thread` both enforced it; `recall_sql` did not, so `SELECT text FROM chunk` returned private content to any agent that asked.

  Arbitrary SQL is now run against TEMP views that shadow `file`, `entry`, `membership` and `chunk`. SQLite resolves an unqualified name in the temp schema first, so the documented schema is unchanged: no `_public` suffixes to learn and no query rewriting. Visibility follows `visibleSets()` in core, decided per file, and an entry owned by a private transcript stays hidden even where a public fork inherited it.

  Queries that could walk around name resolution are refused with an explanation: schema qualifiers (`main.file`), `ATTACH`, and `chunk_fts`, which cannot be shadowed by a view that still supports MATCH. Comments and string literals are stripped before that check, so an ordinary query mentioning `main.file` in a `LIKE` still runs.

  There is no cost when nothing is private, which is the common case: the views are only created when the index actually holds a private transcript. When it does, a full `COUNT(*) FROM entry` goes from 343 ms to 812 ms on a 617k-entry index.

  Also: the "Searched N conversations" line on an empty `recall_search` no longer counts private transcripts, which both overstated the search and disclosed how many conversations the user was holding back.

- ba46daf: Make the index look after itself, so nothing has to be scheduled.

  - **A missing index now builds itself** on the first query, from the CLI or from a tool, and says so. Previously both refused and told the user to run `recall index` first, which is the one failure that actually loses conversations.
  - **Concurrent access no longer fails.** Connections wait 5 s for a writer (`busy_timeout`) instead of returning SQLITE_BUSY on the first contended write. The tool layer used to report that as "no transcript index exists yet", which was both wrong and unfixable by the user.
  - **A catch-up that fails no longer loses the query.** Results come back from what is indexed, with the staleness read from the watermark rather than assumed: an index that never finished a build is reported as incomplete by an unknown amount, so "no matches" is not mistaken for "never discussed".
  - **The pi extension flushes on `agent_settled` and `session_shutdown`**, keeping the index warm at the two moments a transcript stops growing. It never builds from scratch there (that would hang a quit), never throws, and is bounded by a time budget that stops between lineages. A full rebuild is refused under a budget rather than truncated, because a rebuild deletes before it reads and a half-finished one would be queried as though it were whole.
  - **`recall show` and `recall sql` sync first too**, so "every query answers from a current index" is true of all of them rather than just `recall search`.
  - **New `recall status [--json]`** and `freshness()`: how far behind the index is (changed, never seen, vanished, last indexed, db size) without touching it, ~70 ms over 4,831 transcripts.
  - A tool result can no longer carry a transcript path out of an error message, and `MissingIndexError` is exported so callers can tell "no index" from "index unusable".

### Patch Changes

- Updated dependencies [14b02ec]
- Updated dependencies [ba46daf]
- Updated dependencies [ba46daf]
  - memonaut@0.4.0

## 0.1.2

### Patch Changes

- 5d4389b: Add `recall skills [list|install]`, which copies the memonaut skill into `~/.agents/skills` (or `./.agents/skills` with `--project`) for agents that are not pi. The skill now has one home, `skills/` at the repo root, and both packages stage a copy beside `dist/` at build time, so `memonaut-pi`'s `pi.skills` entry and the new CLI command serve the same file.
- Updated dependencies [5d4389b]
  - memonaut@0.3.0

## 0.1.1

### Patch Changes

- Updated dependencies [94dc70f]
  - memonaut@0.2.0

## 0.1.0

### Minor Changes

- 93e190e: Add the pi package: `recall_search`, `recall_thread` and `recall_sql` tools plus a `memonaut` skill.

  - Tools are global in scope by default (a question about a past decision usually points at another repo), read-only, output-capped so a single call cannot flood the context, and unable to return transcripts matched by the config's `private` globs.
  - The skill teaches the search-then-read loop, FTS5 query syntax, when to narrow, and how to handle a match that several forked threads carry.
  - Core gains `syncIfStale()`, shared by the CLI and the tools, so a burst of queries in one agent turn pays the catch-up once.
  - Warm catch-up cut from ~350 ms to ~122 ms on a 3,800-file corpus: a transcript whose (size, mtime) match its watermark is no longer re-opened to re-read a header the index already stores, and identity/lineage rows are only written when they actually change. This is also why there is no watcher daemon; see `docs/DESIGN.md`.

### Patch Changes

- Updated dependencies [93e190e]
- Updated dependencies [93e190e]
  - memonaut@0.1.0
