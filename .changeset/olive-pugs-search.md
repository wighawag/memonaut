---
'memonaut': minor
---

Add `recall search --regex <pattern>`: exact regex search delegated to ripgrep, over the original transcripts, reported in the same shape as a normal search.

FTS5 tokenises, so it can neither match inside an identifier nor see text the tier excluded. The regex path reads the transcripts themselves, so it finds both, above all tool output (42% of the bytes, not indexed by default). Every hit reports where the matched bytes live (`matchedIn`): also in the index, in the transcript but not in the index (the reason to run this at all), or in the JSON scaffolding rather than in anything anyone wrote. Those are kept apart so the middle one stays worth believing.

The candidate files come from the index, never from a directory walk, so ignored transcripts are still never opened and private ones still need `--private`, and every filter (`--cwd`, `--project`, `--role`, `--tool`, `--since`, `--until`) applies. A match is resolved to an entry by `(lineage_id, entry_key)` read from the matched line's own JSON, so fork copies of shared history collapse into one hit carrying N threads instead of N hits. There is no bm25 to rank with, so results are ordered by recency of the match.

Also: `-i`, `-F`, `--max-per-file` and `--max-matches`, all validated where they are typed, since a cap that parses as NaN would silently become no cap; a flag that belongs to the other search mode is refused rather than accepted and ignored; a clear install hint and a non-zero exit when `rg` is missing, instead of a slow JavaScript fallback. A full scan of a 2 GB corpus measures ~380 ms against ~70 ms for the indexed query. Not exposed through the pi tools: unbounded output needs its own limits story.
