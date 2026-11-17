# memonaut — Agent Guidelines

## Read this first

`docs/DESIGN.md` carries the measured facts about the transcript corpus (byte breakdown, fork shape, entry-id collision rate, throughput) and the decisions they justify. Do not re-derive them, and do not contradict them without new measurements.

## Invariants that must not be broken

1. **Entry identity is `(lineage_id, entry_key)`.** Entry ids are 8 hex chars and collide across unrelated transcripts (38 measured collisions in 463k entries). Keying on `entry_key` alone welds unrelated conversations together.
2. **Shared entries are stored once and fanned out through `membership`.** Materialising a fork's ancestry corrupts bm25 term statistics and turns exact grouping into a heuristic merge.
3. **A match in shared history returns every thread that inherited it**, ordered by last activity, newest first. This is the product, not a detail.
4. **Re-ingestion is per lineage, never per file.** A fork's membership rows reference entries owned by an ancestor.
5. **The watermark is written last.** A crash must cause re-work, never a silent gap.
6. **`ignore` and `private` are matched against the header `cwd`**, never against the mangled directory name, which is lossy.
7. **The index is a derived cache.** No migrations: bump `SCHEMA_VERSION` and let it rebuild.
8. **`private` transcripts are never returned by the pi tools**, and no tool parameter may override that. The CLI's `--private` is for the human at their own terminal.
9. **Do not add a watcher daemon, a cron job or a timer without new measurements.** Freshness is a read-path property: every query syncs before it answers, so a scheduler cannot make a result more correct, only pre-pay a ~7 ms-per-changed-file parse. The warm catch-up is ~120 ms; `docs/DESIGN.md` records what would actually justify a background process.

## Layout

- `packages/memonaut` — the library and the `recall` CLI. No runtime dependencies.
- `packages/memonaut-pi` — the pi extension (three read-only tools) and the skill. Depends on the core, never the other way round.

The tool layer lives in `packages/memonaut-pi/src/queries.ts` and imports nothing from pi, so it stays testable on its own; `src/index.ts` is only the registration wrapper.

## Conventions

- Tabs, single quotes, no bracket spacing (`.prettierrc`). Run `pnpm format` before finishing.
- In `packages/memonaut-pi`, the `typebox` devDependency is pinned to the exact version the `@earendil-works/pi-coding-agent` devDependency depends on (read it from that pi's `package.json`). Bump the two together: a mismatch installs a second typebox, and its `TSchema` no longer type-checks against pi's `registerTool`.
- No runtime dependencies in `packages/memonaut`. `node:sqlite` is built in; keep it that way unless there is a measured reason not to.
- Comments explain **why**, not what. If a line encodes a fact about the corpus, say the number.
- Every behavioural change gets a test in `packages/memonaut/test/`. The fork tests are the load-bearing ones.

## Always create a changeset

After any implementation, feature or fix, add a changeset:

```sh
pnpm changeset
```

Or write `.changeset/<random-name>.md` by hand:

```markdown
---
'memonaut': patch
---

What changed and why.
```

## Never stage or commit unless asked

Do not run `git add`, do not commit, do not push, unless the user explicitly asks. Leave changes unstaged in the working directory.

## Never revert or discard without asking

Do not stash, reset or broadly revert. If asked to "go back to what worked", clarify which state is meant first.
