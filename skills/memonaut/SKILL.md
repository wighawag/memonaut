---
name: memonaut
description: Search past AI conversation transcripts (previous sessions, across every project) for what was said, decided, tried or rejected. Use when the user refers to an earlier session ("what did we decide about X", "we discussed this before", "that thing we tried last month"), when you need context that predates the current conversation, when you are about to redo analysis that may already exist, or when asked to find or resume an old conversation. Works via the recall_search / recall_thread / recall_sql tools when the memonaut pi package is loaded, or the `memonaut` (aka `recall`) CLI otherwise.
license: AGPL-3.0-only
---

# memonaut

Past sessions with this user are indexed and searchable. The index covers **all projects**, not just the current one.

## When to reach for it

- The user refers to something from before: "what did we decide", "like we did in the other repo", "the bug from last month".
- You need a decision's *rationale*, which usually lives in an old conversation, not in the code or the docs.
- You are about to investigate something that feels like it has been investigated before.
- The user wants to find or resume an old conversation.

Do **not** use it as a code search. It indexes conversations. Use `grep` for the codebase.

## The two-step

Search returns snippets, not conversations. The normal loop is:

1. `recall_search` with a phrase you expect to have been typed.
2. `recall_thread` on the most promising result to read what was actually said around it.

Snippets are deliberately short. Do not answer from a snippet alone when the answer matters: read the thread.

## Query syntax

The query is an SQLite FTS5 expression:

| Form | Meaning |
|---|---|
| `steering queue` | both words, anywhere in the message |
| `"steering queue"` | that exact phrase |
| `queue OR backlog` | either |
| `queue NOT redis` | first without the second |
| `NEAR(fork lineage, 5)` | both within five tokens |
| `parentSess*` | prefix |

Search words the **user or you would have typed**, not words you would use to describe the topic. Transcripts contain the actual vocabulary of the moment: identifiers, error strings, file names. `"ERR_SQLITE_ERROR"` finds things; "database problem" often does not.

If a query fails to parse as FTS5 it is retried as quoted literal tokens, so pasting `handleToolCall(x)` is safe.

FTS5 tokenises, so it cannot match *inside* an identifier (`ToolCall` does not find `handleToolCall`), and it only sees text the index holds. When you need either, use the exact path below.

## Narrowing

Everything is global by default, which is usually right and occasionally noisy.

- `project: ["wherever"]` — the last path segment of the working directory.
- `cwd: ["~/dev/**/wherever"]` — glob over the full path.
- `since: "2026-07-01"` — bound the time range.
- `role: ["user"]` — only what the human typed. Very effective for finding a decision or a requirement.
- `tool: ["bash"]` — messages involving a given tool.
- `order: "recent"`: newest matching message first instead of most relevant. Use it for "when did we last talk about X" or "what is the latest on X": relevance can rank an old, thorough discussion above last week's one-line update.

Start broad, then narrow. A result count in the dozens means add a filter; zero results usually means your phrase was too specific, so drop a word or try `OR`.

## Forks: several threads can carry the same message

Forking a conversation copies its history, so one message can belong to several continuations. When a match falls in shared history, the result says so and lists every thread that inherited it, **most recently active first**, with how many entries each accumulated afterwards.

That list is a real choice, not noise. The threads diverged after the matched point, so they may have reached different conclusions. When it matters which one you follow:

- The newest thread is the usual default, but say which one you read.
- If the forks disagree, tell the user there are several continuations rather than picking one silently.

## Aggregates

For counting and grouping questions ("which projects did I touch in July", "how many sessions used this tool"), use `recall_sql` instead of trying to phrase it as a search. Tables:

```
file(id, path, cwd, project, name, parent_id, lineage_id, private, started, last_activity, entry_count)
entry(id, lineage_id, entry_key, role, tool, ts)
membership(entry_id, file_id, seq)      -- which threads carry an entry
chunk(entry_id, kind, text)             -- indexed text
chunk_fts                               -- FTS5 index over chunk.text
```

The connection is read-only. Always include a `LIMIT`.

## Exact search: the CLI's `--regex`

There is **no regex tool**. When full-text search structurally cannot answer, use the shell:

```sh
recall search --regex 'ERR_[A-Z_]+' --since 30d
recall search --regex 'handleToolCall(' -F --project wherever   # -F: literal, not a regex
```

It runs ripgrep over the **original transcripts**, so it reaches two things the tools cannot:

- text *inside* an identifier, which FTS5 cannot tokenise to;
- text the index does not hold at all, above all **tool output** (42% of the bytes, not indexed by default) and the tail of long tool-call arguments. A hit that came from such text is labelled `read from the transcript · this ... text is not indexed`. If a user insists something was definitely said and search finds nothing, this is usually why. (A hit labelled `matched the transcript JSON, not the message text` is different: your pattern hit a JSON key or an id, not anything anyone wrote.)

It is fork-aware and filtered exactly like a normal search (`--project`, `--role`, `--since`, ...), and it still never reads an ignored or private transcript. It is roughly 5x slower than the indexed query and has **no relevance ranking**: results are ordered by recency, so the first one is the most recent match, not the best one. Search full-text first; reach for `--regex` when you know the exact string.

## Without the pi tools

If `recall_search` is not available, the same index is reachable from the shell:

```sh
recall search '"steering queue"' --project wherever --since 30d
recall search '"completing one work task"' --threads all
recall show 2585 --from 120
recall sql "select project, count(*) n from file group by 1 order by n desc limit 10"
```

Add `--json` for machine-readable output. `recall status` reports how fresh the index is; `recall status --json` gives `indexedAt`, `ageMs`, `changed`, `unseen`.

You do not have to keep the index fresh. Every query runs an incremental catch-up first (~120 ms warm): all three tools, and `recall search` / `recall show` / `recall sql` on the CLI. If no index exists at all, the first query builds one (~35 s, once) and tells you it did. Pass that on to the user when it happens, and otherwise do not offer to run `recall index`: it is not what makes results current.

## What is not there

- **Private conversations.** The user's config lists working directories that are indexed for them but never exposed to tools. This holds for `recall_sql` too: the tables it queries are filtered, so a `COUNT(*)` is a count of what you may see, and `main.file`, `ATTACH` and `chunk_fts` are refused because they would go around that filter. If a thread comes back as private, do not try to route around it; tell the user.
- **Full tool output.** Tool results are stored truncated or not at all (they are 42% of the bytes and rarely what anyone is looking for). The discussion is indexed; the command output usually is not. For full fidelity the original transcript is still on disk, and `recall search --regex` reads it.
- **Anything the user chose to ignore.** Ignored directories were never read at all.

## Reporting back

Cite what you found by thread number and date ("thread 2585, 11 July"), so the user can open it themselves. When you are relying on an old conversation for a claim, say so: a decision from six weeks ago may since have been reversed, and the transcript cannot tell you that on its own.
