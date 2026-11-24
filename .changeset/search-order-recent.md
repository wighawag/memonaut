---
'memonaut': minor
'memonaut-pi': minor
---

Add `order: 'relevance' | 'recent'` to search (default `relevance`, unchanged). `recent` orders by the matched entry's own timestamp, newest first, before the limit is applied: each fork lineage is represented by its newest match and the limit counts distinct lineages over every match, so one busy session cannot crowd out the rest. The CLI gains `--order`, `regexSearch` accepts `order` for symmetry (it was already newest first), and `recall_search` gains an `order` parameter. An unknown order is an error, never a silent fallback to relevance.
