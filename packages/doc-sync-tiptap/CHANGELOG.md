# @barocss/doc-sync-tiptap

## 0.1.1

### Patch Changes

- Document public npm installation and prepare verified package artifacts for CI Trusted Publishing.
- Updated dependencies
  - @barocss/doc-sync@0.1.1
  - @barocss/doc-sync-prosemirror@0.1.1

## 0.1.0

### Minor Changes

- 9334e59: Use `@barocss/doc-sync` as the dependency-free document engine and client package.
  Import each editor binding from its independent package. Remove the redundant
  `@barocss/doc-sync-core` package and binding compatibility subpaths. Add optional
  actor display profiles while keeping actor IDs and collaboration semantics unchanged.

### Patch Changes

- 9334e59: Add DocumentSchema and GraphicSchema domains with empty stored graphic containers.
  Keep legacy document schema identity and editing rules. Reject graphic schemas
  at document-only binding entry points and negotiate the container capability.
- Updated dependencies [9334e59]
- Updated dependencies [0de9f0f]
- Updated dependencies [0de9f0f]
- Updated dependencies [0de9f0f]
- Updated dependencies [9334e59]
- Updated dependencies [9334e59]
- Updated dependencies [0de9f0f]
- Updated dependencies [0de9f0f]
  - @barocss/doc-sync@0.1.0
  - @barocss/doc-sync-prosemirror@0.1.0
