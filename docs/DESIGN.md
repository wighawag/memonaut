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

The cheaper 80% is already available without any daemon, and is now implemented: the pi extension flushes on `agent_settled` and `session_shutdown`, which keeps the index warm at the exact moments a transcript stops growing, with no process to supervise. The shutdown flush ignores the TTL (last chance before the process dies); neither ever builds from scratch, because a cold build would hang a quit for ~35 s.

## Why there is no scheduled indexing either

The same arithmetic rules out a cron job or systemd timer, for a reason worth stating separately: **freshness is a read-path property here, not a scheduling one.** Every query syncs before it answers, so a timer cannot make a result more correct, it can only pre-pay the parse cost of whatever accumulated. Measured on this corpus that cost is ~7 ms per changed transcript, against ~50 transcripts changed per day, i.e. a third of a second after a day of neglect.

What was actually failing was never staleness:

- **No index at all.** The first query now builds one inline, once, and says so, instead of returning an error that asks a human to run a different command. A build that cannot even create the file (unwritable data directory) is remembered per process rather than retried on every tool call in the turn; a build that dies partway is retried, which is right, because it resumes from its watermarks.
- **Concurrent writers.** Several agents, the CLI and the shutdown flush share one index. Without `busy_timeout` SQLite fails on the first contended write, and the tool layer reported that as "no index exists", which is both wrong and unfixable by the user. Connections now wait 5 s, and a catch-up that fails anyway falls through to answering from the existing index with the staleness stated: a slightly old answer beats no answer.

`recall status` (and `freshness()` behind it) reports the lag without touching the index: a stat pass plus a header read for files the index has never seen, since whether a new transcript is ignored can only be decided from its header `cwd`. It costs ~70 ms on 4,831 files. If a scheduler is ever added, this is the number that would have to justify it.

The time budget on a flush bounds the **ingest loop**, not the whole run: the ~120 ms scan ahead of it always happens. A full rebuild under a budget is refused rather than truncated, because a rebuild deletes every chunk, entry and membership before it reads a byte, and a truncated one would leave an index that later queries answer from as though it were complete. That case is reachable without anyone asking for it, since a tier change forces a rebuild. A truncated run also withholds `indexed_at`, which is what the sync TTL reads, so the next query cannot skip a catch-up that is still owed.

## Ranking

```
relevance = -bm25(chunk_fts) × KIND_WEIGHT[kind] × recencyBoost(ts)
```

`KIND_WEIGHT` runs from 3.0 (session name) and 2.5 (something the user typed) down to 0.5 (thinking) and 0.4 (tool output). `recencyBoost` is a gentle 1.25x for today decaying to ~1.0 over a year: a nudge, not a sort. `--no-recency` removes it.

Results are grouped by lineage, keeping the best hit and reporting how many others were folded in. SQL over-fetches (20x the limit) because both re-weighting and grouping collapse rows.

### `order: 'recent'`

Newest first is not a re-sort of the relevance page: a recent but weak match ranked 30th would never arrive. So `recent` changes three things together. Each lineage is represented by its **newest** matching entry (there is no takeover: rows arrive newest first and the first visible one wins); hits are ordered by that entry's `ts`, descending, null last, with no score re-sort; and the limit counts **distinct lineages** over every match, not over a fixed fetch window. That last point is why it is two queries rather than a different `ORDER BY`: one busy agent session repeating a term can own the first 2,000 rows by time, and FTS5 refuses `bm25()` / `snippet()` inside a `GROUP BY` aggregate. Step one walks every match as bare ids ordered by `e.ts`; step two computes snippet and score for the `limit` chosen chunks only.

`score` is still the relevance formula above for the representative chunk, informative only. `scanned` is exact under `recent` (every match is grouped), where under `relevance` it only counts the fetched window. The regex path was already newest first per lineage, so it accepts `order` for symmetry and treats both values the same.

Measured on the live index (~620k entries), limit 20, warm: `the` 2,251 ms relevance vs 559 ms recent (6,043 lineages grouped, ~130 MB more RSS for the id list); `deploy` 43 vs 42 ms; `memonaut` 20 vs 16 ms. Bm25 ordering has to visit every match too, so walking them by time costs no more.

Step two binds the chunk id as a BigInt. node:sqlite binds a JS number as a REAL, and FTS5 (SQLite 3.51.2, Node 24) then silently drops a `rowid = ?` constraint next to `MATCH`, returning every match, so `.get()` would hand back the wrong chunk.

## Exact search: `--regex`, delegated to ripgrep

FTS5 tokenises, so it can never match inside an identifier and it only knows the text the tier extracted. Trigram tokenisation would fix the first at roughly triple the index size, and would do nothing about the second. So the exact path reads the **original transcripts** and ripgrep does the scanning.

What that buys, and why it is not just `rg ~/.pi/agent/sessions`:

1. **The candidate file list comes from the index, never from a directory walk.** The index already encodes the ignore rules (an ignored transcript was never read at all), the `private` flag, and the cwd/project/time filters. A walk would happily open files the user said never to read, and no filtering afterwards would undo that.
2. **A matched line is resolved by `(lineage_id, entry_key)`**, read out of the matched line's own JSON, because each transcript line is exactly one entry. Never by byte offset: `entry.byte_offset` is the offset in the file that *first* recorded the entry, and a fork's copy of that same entry sits somewhere else entirely in the child file, so an offset join would silently miss or mismatch.
3. **Forks deduplicate.** A fork copies the shared prefix, so rg reports a shared entry once per fork file. The result is one hit carrying N threads, identical to what the FTS path produces. This is the single easiest thing to get wrong, and it is the first test in `test/regex.test.ts`.
4. **Ranking-free.** There is no bm25 here and inventing a score would be a lie, so results are ordered by the matched entry's recency and grouped by lineage. The rendering is the same, so nothing new has to be learned.

Measured on the same corpus (3,822 visible transcripts, ~2 GB), warm cache:

| Operation | Cost |
|---|---|
| `rg --json` over the sessions tree, no matches | 219 ms |
| `recall search --regex`, no matches, whole corpus, including node startup | **380 ms** |
| `recall search` (FTS), same conditions | 70 ms |

So exact search costs about 5x a full-text query and is still interactive. That ratio is the honest reason both paths exist: FTS5 is what you reach for, regex is what you reach for when FTS5 structurally cannot answer.

Two bounds keep a pathological pattern from turning into an unbounded read: `-m` per file (default 200) and a stop after 2,000 matching entries, reported rather than hidden. Both are flags. `--json` output echoes the whole matching line, and a transcript line can be megabytes (a base64 image), so rg's output is consumed as a stream and never accumulated.

When rg is missing, the command fails with an install hint. A JavaScript fallback would mean scanning 2 GB of JSONL at a fraction of the speed while pretending nothing was wrong.

### What the index does not hold

The main reason to reach for the exact path is that it can match text the index *never had*: tool output is 42% of the bytes and is excluded below tier `full`, and tool-call arguments are truncated at `toolArgsHeadBytes`. So every hit reports where the matched bytes actually live, in `matchedIn`, checked with rg's own `submatches[0]` (a literal, whatever the pattern was, which is why no Rust-regex-to-JavaScript translation is needed):

| `matchedIn` | Meaning | Rendered as |
|---|---|---|
| `index` | in extracted text that is indexed too | nothing; an ordinary hit |
| `transcript` | in what someone said or ran, but not in the index | *read from the transcript, this toolResult text is not indexed* |
| `structure` | in the JSON scaffolding: a key, an id, an escape | *matched the transcript JSON, not the message text* |

The third case is why this is three-valued and not a `beyondIndex` boolean. A pattern like `"timestamp":` is in no chunk, so a two-way test calls it "not indexed" and slanders an entry whose text is indexed perfectly well. A label that fires on scaffolding means nothing when it fires on tool output, and the label is the whole honesty claim. A `structure` hit also carries no `kind`, because none of them is true, so a `--kind` filter excludes it rather than guessing.

## The private boundary, and arbitrary SQL

`private` transcripts are indexed for the user and never returned by a pi tool. `recall_search` passes `includePrivate: false` into `visibleSets()`, which decides visibility per FILE (a lineage can in principle span working directories), and `recall_thread` refuses a private thread by name rather than pretending it is missing.

`recall_sql` is the awkward one, because the whole point of it is arbitrary SQL, and `SELECT text FROM chunk` walks straight past any filter expressed in another query. It is handled by **shadowing**: SQLite resolves an unqualified table name in the TEMP schema first, so temp views called `file`, `entry`, `membership` and `chunk` are what an agent's query actually reads, while the real tables remain only under `main.`. The documented schema is therefore unchanged, which matters because the alternative (`file_public` and friends) has to be taught to every caller and is silently wrong the moment someone forgets the suffix.

Three things are refused outright rather than filtered, because they route around name resolution: a schema qualifier (`main.file`), `ATTACH`, and `chunk_fts`, which cannot be shadowed by a view that still supports MATCH. Comments and string literals are stripped before that check, so a query merely mentioning `main.file` inside a `LIKE` still runs.

The views are only created when the index actually holds a private transcript, so the common case costs nothing. When they exist, a full `COUNT(*) FROM entry` goes from 343 ms to 812 ms on a 617k-entry index, and `COUNT(*) FROM chunk` from 99 ms to 191 ms; the join is cheap because it hits `entry.id`. An index on `entry.first_file` would flatten that, and is not worth a schema bump (hence a full rebuild for everyone) to speed up unfiltered aggregates for the subset of users who mark anything private.

This requires opening the index read-only but WITHOUT `PRAGMA query_only`, which refuses temp writes as well. Read-only is what makes the index unwritable; `query_only` was belt and braces, and it is the belt that has to come off. `INSERT INTO main.meta` still fails with "attempt to write a readonly database".

## Rejected alternatives

- **A server-based engine (Meilisearch, Typesense, Elastic).** A tool used by a human, a CLI, and several agent processes should not require a daemon to be running.
- **Tantivy / Lucene.** Better ranking, but means shipping a per-platform binary into a TypeScript stack, for a corpus small enough that FTS5 is comfortable.
- **DuckDB.** Excellent for aggregate questions over the transcripts, weak incremental full-text. The read-only `sql` command covers the analytics use case against the same file.
- **A vector store as the primary index.** Most real queries contain a literal identifier. Lexical first; embeddings can be layered on later over user/assistant text only (~170 MB, tractable).
- **A generic remote SQL abstraction over the storage layer.** Ingest reads the local filesystem and can never be remote, so abstracting the write path buys nothing; and a batch-only interface gives up streaming, extension loading (`sqlite-vec` later) and read-only enforcement, which is exactly where the safety story lives. If a remote backend is ever wanted, the seam belongs on the read path alone.
- **Trigram tokenisation for substring search.** Roughly triples the index, and still would not see the 42% of bytes the tier excludes. `rg` over the raw transcripts already does this well, so it is delegated to instead (see `--regex` above) and the two paths stay complementary.
- **Exposing `--regex` through the pi tools.** It is a slower, unbounded-output path whose whole point is reaching content the index deliberately does not hold, which is a different limits question from the capped, indexed tools. It stays CLI-only until that is thought through.
