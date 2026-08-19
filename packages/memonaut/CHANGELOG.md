# memonaut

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
