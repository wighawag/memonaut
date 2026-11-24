# memonaut

## 0.5.0

### Minor Changes

- 2d3c28b: Add `order: 'relevance' | 'recent'` to search (default `relevance`, unchanged). `recent` orders by the matched entry's own timestamp, newest first, before the limit is applied: each fork lineage is represented by its newest match and the limit counts distinct lineages over every match, so one busy session cannot crowd out the rest. The CLI gains `--order`, `regexSearch` accepts `order` for symmetry (it was already newest first), and `recall_search` gains an `order` parameter. An unknown order is an error, never a silent fallback to relevance.

## 0.4.0

### Minor Changes

- ba46daf: Make the index look after itself, so nothing has to be scheduled.

  - **A missing index now builds itself** on the first query, from the CLI or from a tool, and says so. Previously both refused and told the user to run `recall index` first, which is the one failure that actually loses conversations.
  - **Concurrent access no longer fails.** Connections wait 5 s for a writer (`busy_timeout`) instead of returning SQLITE_BUSY on the first contended write. The tool layer used to report that as "no transcript index exists yet", which was both wrong and unfixable by the user.
  - **A catch-up that fails no longer loses the query.** Results come back from what is indexed, with the staleness read from the watermark rather than assumed: an index that never finished a build is reported as incomplete by an unknown amount, so "no matches" is not mistaken for "never discussed".
  - **The pi extension flushes on `agent_settled` and `session_shutdown`**, keeping the index warm at the two moments a transcript stops growing. It never builds from scratch there (that would hang a quit), never throws, and is bounded by a time budget that stops between lineages. A full rebuild is refused under a budget rather than truncated, because a rebuild deletes before it reads and a half-finished one would be queried as though it were whole.
  - **`recall show` and `recall sql` sync first too**, so "every query answers from a current index" is true of all of them rather than just `recall search`.
  - **New `recall status [--json]`** and `freshness()`: how far behind the index is (changed, never seen, vanished, last indexed, db size) without touching it, ~70 ms over 4,831 transcripts.
  - A tool result can no longer carry a transcript path out of an error message, and `MissingIndexError` is exported so callers can tell "no index" from "index unusable".

### Patch Changes

- 14b02ec: Add brand assets: a mark (a lamp sweeping a dark archive of conversations, with the match knocked out of the beam), a favicon, and a 1280x640 social card, all under `media/` with a `build.sh` that regenerates the PNGs and fails if the mark geometry drifts between files. The README now opens with the card.
- ba46daf: Close the `recall_sql` hole in the private boundary.

  `private` transcripts are indexed for the user but must never be returned by a pi tool, and no tool parameter may override that. `recall_search` and `recall_thread` both enforced it; `recall_sql` did not, so `SELECT text FROM chunk` returned private content to any agent that asked.

  Arbitrary SQL is now run against TEMP views that shadow `file`, `entry`, `membership` and `chunk`. SQLite resolves an unqualified name in the temp schema first, so the documented schema is unchanged: no `_public` suffixes to learn and no query rewriting. Visibility follows `visibleSets()` in core, decided per file, and an entry owned by a private transcript stays hidden even where a public fork inherited it.

  Queries that could walk around name resolution are refused with an explanation: schema qualifiers (`main.file`), `ATTACH`, and `chunk_fts`, which cannot be shadowed by a view that still supports MATCH. Comments and string literals are stripped before that check, so an ordinary query mentioning `main.file` in a `LIKE` still runs.

  There is no cost when nothing is private, which is the common case: the views are only created when the index actually holds a private transcript. When it does, a full `COUNT(*) FROM entry` goes from 343 ms to 812 ms on a 617k-entry index.

  Also: the "Searched N conversations" line on an empty `recall_search` no longer counts private transcripts, which both overstated the search and disclosed how many conversations the user was holding back.

## 0.3.0

### Minor Changes

- 5d4389b: Add `recall skills [list|install]`, which copies the memonaut skill into `~/.agents/skills` (or `./.agents/skills` with `--project`) for agents that are not pi. The skill now has one home, `skills/` at the repo root, and both packages stage a copy beside `dist/` at build time, so `memonaut-pi`'s `pi.skills` entry and the new CLI command serve the same file.

## 0.2.0

### Minor Changes

- 94dc70f: Add `recall search --regex <pattern>`: exact regex search delegated to ripgrep, over the original transcripts, reported in the same shape as a normal search.

  FTS5 tokenises, so it can neither match inside an identifier nor see text the tier excluded. The regex path reads the transcripts themselves, so it finds both, above all tool output (42% of the bytes, not indexed by default). Every hit reports where the matched bytes live (`matchedIn`): also in the index, in the transcript but not in the index (the reason to run this at all), or in the JSON scaffolding rather than in anything anyone wrote. Those are kept apart so the middle one stays worth believing.

  The candidate files come from the index, never from a directory walk, so ignored transcripts are still never opened and private ones still need `--private`, and every filter (`--cwd`, `--project`, `--role`, `--tool`, `--since`, `--until`) applies. A match is resolved to an entry by `(lineage_id, entry_key)` read from the matched line's own JSON, so fork copies of shared history collapse into one hit carrying N threads instead of N hits. There is no bm25 to rank with, so results are ordered by recency of the match.

  Also: `-i`, `-F`, `--max-per-file` and `--max-matches`, all validated where they are typed, since a cap that parses as NaN would silently become no cap; a flag that belongs to the other search mode is refused rather than accepted and ignored; a clear install hint and a non-zero exit when `rg` is missing, instead of a slow JavaScript fallback. A full scan of a 2 GB corpus measures ~380 ms against ~70 ms for the indexed query. Not exposed through the pi tools: unbounded output needs its own limits story.

## 0.1.0

### Minor Changes

- 93e190e: Initial implementation: fork-aware transcript indexing and search.

  - Incremental indexer over pi session transcripts, with a `(size, mtime, head_hash, offset)` watermark written last so a crash causes re-work rather than a silent gap. Full build of a 2 GB / 3,817-file corpus takes ~38 s; a warm catch-up is a few hundred ms.
  - Fork handling: shared prefixes are stored once, keyed by `(lineage_id, entry_key)` because entry ids collide across unrelated transcripts, and fanned back out through a `membership` edge. A match in shared history returns every thread that inherited it, ordered by last activity.
  - Tiered extraction (`slim` / `default` / `full`) so tool output, which is 42% of the bytes and rarely what anyone searches for, stays out of the index by default behind a byte-range pointer.
  - SQLite FTS5 index with identifier-friendly tokenisation, bm25 ranking weighted by chunk kind and nudged by recency, grouped by fork lineage.
  - CLI: `index`, `search`, `show`, `sql` (read-only), `stats`, `config`.
  - `ignore` / `private` filters matched against the transcript's real working directory.

### Patch Changes

- 93e190e: Add the pi package: `recall_search`, `recall_thread` and `recall_sql` tools plus a `memonaut` skill.

  - Tools are global in scope by default (a question about a past decision usually points at another repo), read-only, output-capped so a single call cannot flood the context, and unable to return transcripts matched by the config's `private` globs.
  - The skill teaches the search-then-read loop, FTS5 query syntax, when to narrow, and how to handle a match that several forked threads carry.
  - Core gains `syncIfStale()`, shared by the CLI and the tools, so a burst of queries in one agent turn pays the catch-up once.
  - Warm catch-up cut from ~350 ms to ~122 ms on a 3,800-file corpus: a transcript whose (size, mtime) match its watermark is no longer re-opened to re-read a header the index already stores, and identity/lineage rows are only written when they actually change. This is also why there is no watcher daemon; see `docs/DESIGN.md`.
