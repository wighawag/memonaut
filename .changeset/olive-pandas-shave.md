---
'memonaut': patch
'memonaut-pi': minor
---

Close the `recall_sql` hole in the private boundary.

`private` transcripts are indexed for the user but must never be returned by a pi tool, and no tool parameter may override that. `recall_search` and `recall_thread` both enforced it; `recall_sql` did not, so `SELECT text FROM chunk` returned private content to any agent that asked.

Arbitrary SQL is now run against TEMP views that shadow `file`, `entry`, `membership` and `chunk`. SQLite resolves an unqualified name in the temp schema first, so the documented schema is unchanged: no `_public` suffixes to learn and no query rewriting. Visibility follows `visibleSets()` in core, decided per file, and an entry owned by a private transcript stays hidden even where a public fork inherited it.

Queries that could walk around name resolution are refused with an explanation: schema qualifiers (`main.file`), `ATTACH`, and `chunk_fts`, which cannot be shadowed by a view that still supports MATCH. Comments and string literals are stripped before that check, so an ordinary query mentioning `main.file` in a `LIKE` still runs.

There is no cost when nothing is private, which is the common case: the views are only created when the index actually holds a private transcript. When it does, a full `COUNT(*) FROM entry` goes from 343 ms to 812 ms on a 617k-entry index.

Also: the "Searched N conversations" line on an empty `recall_search` no longer counts private transcripts, which both overstated the search and disclosed how many conversations the user was holding back.
