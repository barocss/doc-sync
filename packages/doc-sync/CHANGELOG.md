# @barocss/doc-sync

## 0.1.1

### Patch Changes

- Document public npm installation and prepare verified package artifacts for CI Trusted Publishing.

## 0.1.0

### Minor Changes

- 9334e59: Provide standard graphic data schemas, typed node constructors and stable-ID
  editing helpers for affine transforms, paths, paints, strokes and reference
  records. Store each override assignment as one atomic value to retain valid
  property/value pairs during concurrent editing. Rendering and geometry solvers
  remain application responsibilities.
- 0de9f0f: Expose shared Map/List access through the existing Client.data namespace and
  remove the separate unreleased DataClient facade. Keep Client-owned lifecycle,
  History and save/open behavior, fixed schema identity and server admission.
- 0de9f0f: Add shared Map/List APIs on the existing client engine with separate optional
  application validation. Add SolidJS Presence bindings using the shared DOM
  renderer. Preserve existing Schema and actor-owned collaboration/History rules.
- 0de9f0f: Add guarded Map/List server admission through createDataHub before persistence
  or application. Reject duplicate retained IDs, malformed atomic values and
  invalid references while preserving concurrent edits and History. Add detached
  Client snapshots for safe retained-reference reads. Guarded data GC is disabled
  until compaction can preserve identity metadata; generic DocHub is unchanged.
- 9334e59: Use `@barocss/doc-sync` as the dependency-free document engine and client package.
  Import each editor binding from its independent package. Remove the redundant
  `@barocss/doc-sync-core` package and binding compatibility subpaths. Add optional
  actor display profiles while keeping actor IDs and collaboration semantics unchanged.
- 9334e59: Add DocumentSchema and GraphicSchema domains with empty stored graphic containers.
  Keep legacy document schema identity and editing rules. Reject graphic schemas
  at document-only binding entry points and negotiate the container capability.
- 0de9f0f: Add ephemeral Presence state and client integration, shared DOM overlays and
  optional React, Vue and Svelte bindings. Keep document operations and actor-owned
  History separate from temporary interaction state.

### Patch Changes

- 0de9f0f: Refresh remote Presence receipt time for accepted newer sequences even when
  their state is unchanged. Restore locally expired entries without allowing
  replayed sequences to extend their lifetime.
