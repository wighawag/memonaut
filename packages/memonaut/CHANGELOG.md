# memonaut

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
