<div align="center">
<a href="https://github.com/wighawag/memonaut#readme"><img alt="memonaut" src="https://raw.githubusercontent.com/wighawag/memonaut/main/media/preview.png" width="640" /></a>
<hr/>

<a href="https://npmjs.com/package/memonaut"><img alt="Version" src="https://img.shields.io/npm/v/memonaut" /></a>
<a href="https://github.com/wighawag/memonaut/blob/main/LICENSE"><img alt="License" src="https://img.shields.io/github/license/wighawag/memonaut" /></a>
<a href="https://npmjs.com/package/memonaut"><img alt="Node Version" src="https://img.shields.io/node/v/memonaut" /></a>
</div>

# memonaut

Index and search your AI agent conversation transcripts: from the CLI, from an agent, or from your own code.

Agents write everything down and then forget it. The transcripts are sitting on your disk in a format nobody can grep usefully (2 GB of JSONL where the text a human actually wants is under 3% of the bytes). `memonaut` turns them into a searchable index you can query in milliseconds, whether you are a human trying to find that conversation from six weeks ago, or an agent being asked "what did we decide about X".

A memonaut is someone who goes voyaging through memory. Everything is local: it reads transcript files you already have on disk, indexes them into one SQLite file, and talks to nothing.

## Install

```sh
pnpm add -g memonaut
recall config --init     # writes ~/.config/memonaut/config.json
recall index             # first build; ~40 s for a 2 GB corpus
recall search "the thing you half remember"
```

The CLI installs as both `memonaut` and the shorter `recall`; they are the same binary, and the examples here use `recall`.

Requires Node 22.5+ (it uses the built-in `node:sqlite`, so there is no native module to compile).

## Use

```sh
recall search steering queue --project wherever --since 30d
recall search '"fork point" OR parentSession' --threads all
recall search --tool bash 'fuser -k'
recall search --regex 'ERR_[A-Z_]+' --since 30d       # exact, via ripgrep
recall show 2585                       # print a thread by id
recall sql "select project, count(*) n from file group by 1 order by n desc limit 10"
recall stats
recall status                          # how fresh the index is, and what is pending
```

## Freshness: there is nothing to schedule

Every query first runs an incremental catch-up, so you are never searching a stale index. `--no-sync` skips it. That catch-up is cheap because the index is a watermark per file: a transcript whose `(size, mtime)` still match is never even opened, and one that only grew is resumed from its stored byte offset.

Measured on a 4,830-transcript corpus (617k entries):

| | |
|---|---|
| first build, from nothing | 34.3 s |
| catch-up, one transcript appended | 0.12 s |
| catch-up, nothing changed | 0.11 s |
| `recall status` (full freshness report) | 0.07 s |

So a cron job buys you very little: correctness is already handled on the read path, and the only thing regular indexing saves is the parse cost of whatever accumulated, roughly 7 ms per changed transcript. What is handled instead:

- **No index yet?** `recall search`, `recall show` and `recall sql` build one, once, and say so on stderr, as do the pi tools. You are never told to go and run a different command first. (`recall stats` and `recall status` describe the index itself, so they still report that there is none.)
- **Running the pi extension?** It flushes the index when an agent goes idle (`agent_settled`) and when a session ends (`session_shutdown`), which is exactly when a transcript stops growing.
- **Several agents at once?** Concurrent writers wait for each other (5 s busy timeout) instead of failing, and a catch-up that fails anyway still answers from what is indexed, with the staleness stated.

`recall status` exists so you can see the lag rather than infer it:

```
up to date · last indexed 3m ago
4830 indexed · 0 changed · 0 never seen · 0 gone · 4831 on disk
tier default · db 612.8 MB
```

("on disk" counts every transcript found; "indexed" excludes the ones your `ignore` globs told it never to read.)

## What makes it different from `grep`

**Forks are first-class.** When you fork a session, the new file copies the entire shared prefix. Grep shows you the same conversation N times; a naive index either does the same or silently merges them. `memonaut` stores shared entries **once** and then fans them back out: a match in shared history returns **every thread that inherited it**, most recently active first, so you can see which continuation you actually want.

```
agent-runner · user 2026-06-23 10:11
  You are completing one work task in this repo. It has already been claimed…
  matched in shared history · carried by 12 threads
  ↳ #284 rename-src-comment-prose-slicing-to-tasking  last 2026-06-23 11:39 +213 after
  ↳ #283 019ef41f-99e8                                last 2026-06-23 11:27 +384 after
  ↳ #278 019ef40f-1fe0                                last 2026-06-23 10:54 +370 after
  + 9 more threads (--threads all)
```

**It knows what is worth indexing.** Tool output is 42% of the bytes and almost never what you are looking for, so by default it is not indexed at all: the index keeps a byte-range pointer and `recall show --full` reads the original transcript when you need fidelity. See tiers below.

**Ranking is not just bm25.** Hits are weighted by kind (a session name or something you typed outranks a thinking block or a tool argument), nudged gently by recency, and grouped by fork lineage so one chatty conversation cannot own the page.

**Or newest first.** `--order recent` (`order: 'recent'` in the library and in `recall_search`) orders by when the matching message was written, before the limit is applied, so the most recent mention is at the top even when older conversations match it more densely. Each fork lineage is represented by its newest match, and the limit still counts distinct conversations, so one busy session repeating a word cannot crowd out the rest. `--since` / `--until` and the privacy rules apply as usual.

**And when you do want grep, `--regex` is grep done properly.** See below: same filters, same fork-aware output, and it still never opens a transcript you told it to ignore.

## Exact search: `--regex`

Full-text search tokenises, so it cannot match inside an identifier, and it only knows the text your tier indexed. `--regex` hands the scan to [ripgrep](https://github.com/BurntSushi/ripgrep) over the **original transcripts** and reports the results in exactly the same shape.

```sh
recall search --regex 'ERR_[A-Z_]+' --since 30d
recall search --regex 'handleToolCall(' -F --project wherever
recall search --regex 'timed?.out' -i --role user
```

(`--regex` takes the pattern, so short flags go after it.)

- **It reads files the index does not fully hold.** Tool output is 42% of the bytes and is not indexed below tier `full`; tool-call arguments are truncated. So `--regex` finds things no full-text query can. When a hit came from text the index does not have, the result says so: `read from the transcript · this toolResult text is not indexed`. That is the main reason to reach for it. A match on the transcript's JSON scaffolding (a key, an id) is labelled separately and honestly, because the message around it is usually indexed just fine.
- **It still respects your config.** The candidate files come from the index, not from a directory walk, so `ignore`d transcripts are never opened and `private` ones need `--private`. Every filter (`--cwd`, `--project`, `--role`, `--tool`, `--since`, `--until`) applies.
- **Forks still collapse.** A fork copies the shared prefix, so plain `rg` shows you the same conversation N times. Here a shared match is one result carrying N threads, as always.
- **There is no ranking**, because there is no bm25 to rank with. Results are ordered by recency of the match.
- `-i` case-insensitive, `-F` literal string, `--max-per-file` and `--max-matches` bound a pathological pattern. Multiline is off.

A full scan of a 2 GB corpus costs ~380 ms against ~70 ms for the indexed query, so use full-text first and reach for `--regex` when it structurally cannot answer. Requires `rg` on your PATH (or `MEMONAUT_RG` pointing at it); if it is missing the command says so and exits rather than quietly scanning 2 GB of JSONL in JavaScript.

## For agents: the pi package

`memonaut-pi` registers three read-only tools and ships a skill that teaches an agent when to reach for them.

```sh
pi install memonaut-pi
```

| Tool | Purpose |
|---|---|
| `recall_search` | Find past discussion (full-text). Global by default; `project`, `cwd`, `role`, `tool`, `since` narrow it, `order: "recent"` puts the newest mention first. |
| `recall_thread` | Read one conversation in order, paginated, with inherited entries marked. |
| `recall_sql` | Read-only SQL for aggregates ("which projects did I touch in July"). |

Scope is global on purpose: "what did we decide about X" usually means a decision taken in another repo on another day, so defaulting to the current project would make the tool useless for its main job.

Transcripts matched by the config's `private` globs are **never** returned by these tools, and no tool parameter can override that. Output is capped (`MEMONAUT_TOOL_MAX_CHARS`, default 6000) so one call cannot flood the context, and the index is caught up before a query at most once every 15 s (`MEMONAUT_TOOL_SYNC_TTL_MS`).

`--regex` is deliberately **not** exposed as a tool. It is slower and its output is unbounded by construction, which needs its own limits story rather than being bolted onto the capped tools.

## For other agents: the skill

pi loads the skill from the package above. Every other agent looks in `~/.agents/skills`, so the CLI installs it there:

```sh
recall skills            # list the skill and whether it is installed
recall skills install    # copy it into ~/.agents/skills
recall skills install --project   # or into ./.agents/skills, beside one repo
```

It is the same `SKILL.md` the pi package ships, and it covers the CLI path too, so an agent without the `recall_*` tools still knows to reach for `recall search`. It is copied, not symlinked, so it survives `node_modules` being deleted: re-run `install` after upgrading memonaut.

## Configuration

`~/.config/memonaut/config.json` (or `$XDG_CONFIG_HOME`). The index lives at `~/.local/share/memonaut/index.db` (or `$XDG_DATA_HOME`).

```json
{
  "sources": [{"id": "pi", "kind": "pi", "root": "~/.pi/agent/sessions"}],
  "ignore": ["/tmp/**"],
  "private": ["~/.agent-runner/**"],
  "tier": "default",
  "toolResultHeadBytes": 4096,
  "toolArgsHeadBytes": 2048
}
```

- **`ignore`**: never read, never stored. Matched against the transcript's real working directory (from the file's header, never the mangled folder name).
- **`private`**: indexed, but excluded from results unless `--private` is passed. This is the boundary that stops an agent with search access from reading back conversations you would not hand it.
- **`sources`**: multiple roots are supported; only the `pi` layout is implemented today.

Environment overrides, mostly for tests: `MEMONAUT_CONFIG_DIR`, `MEMONAUT_DATA_DIR`, `MEMONAUT_DB`.

### Tiers

| Tier | Indexes | Size on a 2 GB corpus |
|---|---|---|
| `slim` | user + assistant text, session names, compaction/branch summaries | ~250 MB |
| `default` | slim + thinking blocks + tool-call names and arguments | ~440 MB |
| `full` | default + tool output, truncated to `toolResultHeadBytes` | ~3 GB |

Changing the tier forces a rebuild, which is fine: the index is a derived cache and rebuilding is a sub-minute operation.

## Query syntax

The query is an [FTS5 MATCH expression](https://www.sqlite.org/fts5.html#full_text_query_syntax): bare words are ANDed, `"quoted phrases"` match in order, `OR` / `NOT` / `NEAR(a b, 5)` work, and a trailing `*` is a prefix search. If your query does not parse as FTS5 (say you typed `handleToolCall(x)`), it is retried as quoted literal tokens rather than throwing a parser error at you. `--raw` turns that off.

Full-text search does not do substring-inside-identifier matching, and it can only find text your tier indexed. That is what `--regex` is for; the two paths are complementary and neither pretends to be the other.

## Security

The index concentrates every secret that ever passed through a transcript into one greppable file. It is created `0600`. Keep it out of backups and sync folders, use `ignore` for anything that should never be read, and `private` for anything an agent should not be handed.

## Status

Working today: config, incremental indexing, fork-aware search, exact `--regex` search via ripgrep, `show`, read-only `sql`, `stats`, and the pi tools + skill.

There is deliberately **no watcher daemon**: a warm catch-up over a 3,800-file corpus costs ~120 ms, so the lazy sync before each query already keeps the index fresh, and a daemon would buy that back at the price of a supervised process, a lock, and unreliable recursive `fs.watch`. See `docs/DESIGN.md` for the measurements and for what would actually justify one (embeddings, push notifications, or a 10x larger corpus).

Next: a wherever integration, and an optional semantic layer over user/assistant text.

## License

AGPL-3.0-only.
