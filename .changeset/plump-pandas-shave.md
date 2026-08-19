---
'totalrecall': minor
---

Initial implementation: fork-aware transcript indexing and search.

- Incremental indexer over pi session transcripts, with a `(size, mtime, head_hash, offset)` watermark written last so a crash causes re-work rather than a silent gap. Full build of a 2 GB / 3,817-file corpus takes ~38 s; a warm catch-up is a few hundred ms.
- Fork handling: shared prefixes are stored once, keyed by `(lineage_id, entry_key)` because entry ids collide across unrelated transcripts, and fanned back out through a `membership` edge. A match in shared history returns every thread that inherited it, ordered by last activity.
- Tiered extraction (`slim` / `default` / `full`) so tool output, which is 42% of the bytes and rarely what anyone searches for, stays out of the index by default behind a byte-range pointer.
- SQLite FTS5 index with identifier-friendly tokenisation, bm25 ranking weighted by chunk kind and nudged by recency, grouped by fork lineage.
- CLI: `index`, `search`, `show`, `sql` (read-only), `stats`, `config`.
- `ignore` / `private` filters matched against the transcript's real working directory.
