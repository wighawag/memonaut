# memonaut-pi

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
