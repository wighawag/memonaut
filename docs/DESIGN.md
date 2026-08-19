# Design

Everything here was measured against a real corpus (3,817 pi transcripts, 2.0 GB, 501,740 entries) rather than assumed. The numbers are recorded because they are what justify the decisions, and because re-deriving them costs an hour.

## The corpus

| Content block | Share of bytes | Extrapolated |
|---|---|---|
| tool results | 42% | ~840 MB |
| tool-call arguments | 13% | ~260 MB |
| thinking | 9% | ~180 MB |
| assistant text | 6.6% | ~130 MB |
| **user text** | **1.8%** | ~37 MB |
| images (base64) | 1.8% | ~36 MB |

The text a human searches for is under 3% of the bytes. That single ratio drives the tier system: indexing everything would be a 3 GB index mostly full of `ls` output. Tool results are excluded by default and reachable through a byte-range pointer instead.

Parsing throughput is ~150 MB/s single-threaded, so a full rebuild of the whole corpus takes ~38 s. That is the second load-bearing number: it means the index is a **derived cache**, not a database of record. Anything that goes wrong is fixed by rebuilding, which is why there are no migrations (a schema version bump drops and rebuilds) and why the durability bar is deliberately low.

## Forks

Measured fork shape:

| Measure | Value |
|---|---|
| transcripts with a `parentSession` | 149 of 3,817 (3.9%) |
| distinct parents | 133 |
| children per parent | 126 have 1, six have 2, one has **11** |
| max fork chain depth | 9 |
| parents missing from disk | 1 |
| entry instances that are fork copies | 38,720 (7.7%) |
| files with more than one leaf (intra-file `/tree` branching) | 8 of 3,817 |

A fork **copies the entire shared prefix into a new file** and **preserves entry ids verbatim**. That is what makes shared history identifiable rather than merely similar, and it is why no content hashing is needed.

The fork point is per-child, not per-parent: in one measured family, five children share 119 entries, five share 133, and one shares 147. So "the child contains all of the parent's entries" is false, and membership must be recorded explicitly rather than derived from the lineage.

### Store once, fan out at query time

Deduplicating fork copies saves only 7.7% of entries, so storage is not the argument. The arguments are:

1. **Ranking correctness.** Materialising each thread's full ancestry would put those 119 shared entries in the index twelve times, inflating document frequency and therefore *deflating* the IDF of every term in them. Forking is a signal that a conversation mattered, so materialising would systematically down-rank your most-worked-on conversations. Storing once keeps term statistics honest.
2. **Exact result semantics.** With store-once, "which threads carry this entry" is a lookup, not a heuristic merge of near-identical hits.

So: `entry` holds each entry once per lineage, `membership(entry_id, file_id, seq)` is the fan-out edge, and a match resolves through it to every thread.

### Entry ids collide

Entry ids are 8 hex chars (32 bits). Over 463k distinct entries the birthday bound predicts ~28 colliding pairs; **38 true cross-lineage collisions were measured**. `entry_key` alone is therefore never a valid key. Identity is `(lineage_id, entry_key)`, enforced by a UNIQUE constraint. Getting this wrong would silently weld unrelated conversations into fake fork families.

### Broken lineage edges

`parentSession` is an absolute path, so it breaks when a sessions directory moves or a home directory is renamed, and one parent was already missing. Resolution is tried three ways (exact path, basename within the known set, session UUID from the filename) before the file is marked `orphaned` and treated as its own root. Cycles are guarded the same way.

### Ordering

Threads within a result are ordered by **last activity, newest first**. When a fork family matches on shared history, the thread you touched most recently is almost always the one you mean. Each thread also reports `+N after`: how many entries it accumulated past the match, which is what distinguishes siblings whose matched text is byte-identical.

Sibling forks are created within the same second, so a truncated session UUID does **not** tell them apart (five of twelve threads in one family share the first eight hex chars). Threads are labelled by file id, which is unique and is what `recall show <id>` takes.

## Schema

```
file        one transcript; also the unit of incremental indexing
entry       one message/event, UNIQUE(lineage_id, entry_key)
membership  (entry_id, file_id, seq) — the fork fan-out edge
chunk       extracted text, one row per (entry, part)
chunk_fts   FTS5 external-content index over chunk.text, kept in sync by triggers
```

`chunk_fts` uses `tokenize="unicode61 remove_diacritics 2 tokenchars '_-.$'"` so that identifiers like `handleToolCall` and `sessions.readOnly` survive tokenisation.

## Incremental indexing

Transcripts are append-only in practice, so the watermark is `(size, mtime, head_hash, offset)`, written **last** in the per-lineage transaction. A crash can only cause re-work, never a silent gap.

`head_hash` embeds the number of bytes hashed, because a transcript shorter than the hash window grows past it on the next append; the check re-hashes exactly that many bytes so "the prefix is unchanged" is a real check.

A partial trailing line (a session being written right now) is left unconsumed, and `endOffset` is always a safe resume point.

**Re-ingestion is per lineage, never per file.** A fork's membership rows point at entries owned by an ancestor, so re-reading one file alone would leave dangling references. Lineages are tiny (mostly one file, largest measured is twelve), so this costs nothing and removes a whole class of bug.

## Why there is no watcher daemon

The obvious next step after incremental indexing is a `--watch` daemon. Measured, it is not worth it.

| Operation, 3,819 files | Cost |
|---|---|
| `stat` every transcript | 21 ms |
| `open` + read 4 KB of every transcript | 51 ms |
| warm catch-up, first implementation | 350 ms |
| warm catch-up, after avoiding redundant work | **122 ms** |
| `recall search`, including catch-up and node startup | **220 ms** |

The first implementation re-opened every transcript to read its header and re-upserted every identity row on every run. Neither is necessary: a file whose `(size, mtime)` still match its watermark cannot have a different header than the one already stored, so the header is read back from the DB and the file is never opened. Identity rows are only written when the config-derived `private` flag changed, and lineage links only when they actually moved.

That leaves a per-query freshness cost of ~120 ms, most of it loading 3,000 file rows, against a daemon's costs: a process to supervise, a lock to arbitrate, `fs.watch` recursion that is unreliable across platforms, and a second code path that can disagree with the lazy one. A daemon buys ~120 ms and a class of bugs.

Where a background process would genuinely earn its place, and does not exist yet:

- **Embeddings.** A semantic layer cannot be computed inline in 120 ms. That workload, if it lands, is the reason to build a daemon, not freshness.
- **Push.** A long-lived consumer (a web UI with live search) wants to be told the index changed rather than polling. That is a subscription concern, not an indexing one.
- **A much larger corpus.** The scan is linear; at 40,000 files the stat pass alone is ~200 ms and the arithmetic changes.

The cheaper 80% is already available without any daemon: the pi extension can flush on `session_shutdown` / `agent_settled`, which keeps the index warm at the exact moments it goes stale, with no process to supervise.

## Ranking

```
relevance = -bm25(chunk_fts) × KIND_WEIGHT[kind] × recencyBoost(ts)
```

`KIND_WEIGHT` runs from 3.0 (session name) and 2.5 (something the user typed) down to 0.5 (thinking) and 0.4 (tool output). `recencyBoost` is a gentle 1.25x for today decaying to ~1.0 over a year: a nudge, not a sort. `--no-recency` removes it.

Results are grouped by lineage, keeping the best hit and reporting how many others were folded in. SQL over-fetches (20x the limit) because both re-weighting and grouping collapse rows.

## Rejected alternatives

- **A server-based engine (Meilisearch, Typesense, Elastic).** A tool used by a human, a CLI, and several agent processes should not require a daemon to be running.
- **Tantivy / Lucene.** Better ranking, but means shipping a per-platform binary into a TypeScript stack, for a corpus small enough that FTS5 is comfortable.
- **DuckDB.** Excellent for aggregate questions over the transcripts, weak incremental full-text. The read-only `sql` command covers the analytics use case against the same file.
- **A vector store as the primary index.** Most real queries contain a literal identifier. Lexical first; embeddings can be layered on later over user/assistant text only (~170 MB, tractable).
- **A generic remote SQL abstraction over the storage layer.** Ingest reads the local filesystem and can never be remote, so abstracting the write path buys nothing; and a batch-only interface gives up streaming, extension loading (`sqlite-vec` later) and read-only enforcement, which is exactly where the safety story lives. If a remote backend is ever wanted, the seam belongs on the read path alone.
- **Trigram tokenisation for substring search.** Roughly triples the index. `rg` over the raw transcripts already does this well, and the two tools stay complementary.
