---
'memonaut-pi': patch
---

Build and type-check against pi 1.4.0: the `@earendil-works/pi-coding-agent` devDependency moves from `^0.80.3` to `~1.4.0`, and `typebox` is pinned to `1.3.27`, the exact version pi 1.4.0 ships with. Both remain `"*"` peerDependencies. The `as unknown as ToolDefinition` casts and the hand-cast `params` are removed, because 1.4.0's `registerTool` infers `params` from the TypeBox schema and declares `isError` on the tool result. There is no runtime change.
