---
'memonaut': minor
'memonaut-pi': patch
---

Add `recall skills [list|install]`, which copies the memonaut skill into `~/.agents/skills` (or `./.agents/skills` with `--project`) for agents that are not pi. The skill now has one home, `skills/` at the repo root, and both packages stage a copy beside `dist/` at build time, so `memonaut-pi`'s `pi.skills` entry and the new CLI command serve the same file.
