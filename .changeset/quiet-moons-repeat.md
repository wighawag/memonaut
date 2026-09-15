---
'memonaut': minor
'memonaut-pi': minor
---

Make the index look after itself, so nothing has to be scheduled.

- **A missing index now builds itself** on the first query, from the CLI or from a tool, and says so. Previously both refused and told the user to run `recall index` first, which is the one failure that actually loses conversations.
- **Concurrent access no longer fails.** Connections wait 5 s for a writer (`busy_timeout`) instead of returning SQLITE_BUSY on the first contended write. The tool layer used to report that as "no transcript index exists yet", which was both wrong and unfixable by the user.
- **A catch-up that fails no longer loses the query.** Results come back from what is indexed, with the staleness read from the watermark rather than assumed: an index that never finished a build is reported as incomplete by an unknown amount, so "no matches" is not mistaken for "never discussed".
- **The pi extension flushes on `agent_settled` and `session_shutdown`**, keeping the index warm at the two moments a transcript stops growing. It never builds from scratch there (that would hang a quit), never throws, and is bounded by a time budget that stops between lineages. A full rebuild is refused under a budget rather than truncated, because a rebuild deletes before it reads and a half-finished one would be queried as though it were whole.
- **`recall show` and `recall sql` sync first too**, so "every query answers from a current index" is true of all of them rather than just `recall search`.
- **New `recall status [--json]`** and `freshness()`: how far behind the index is (changed, never seen, vanished, last indexed, db size) without touching it, ~70 ms over 4,831 transcripts.
- A tool result can no longer carry a transcript path out of an error message, and `MissingIndexError` is exported so callers can tell "no index" from "index unusable".
