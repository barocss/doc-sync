# Release preparation

The workspace publishes twelve independently versioned npm packages (`publishConfig.access = "public"`):

| Package | Responsibility |
| --- | --- |
| `@barocss/doc-sync` | Document CRDT engine (`runCompression`, `LineLayoutCache`, `DSB1` binary codec), clients, History, synchronization, server (`DocHub`, `DurableHubStore`, `PostgresStorageAdapter`, `RoomOwnershipFence`), and editor-host contracts |
| `@barocss/doc-sync-cloud` | Multi-tenant SaaS control plane, Room JWT auth, metering, quotas, Stripe billing webhooks, review threads, HMAC webhook outbox, rich CRDT `VersionStore`, and AI agent governance |
| `@barocss/doc-sync-prosemirror` | ProseMirror binding and conversion |
| `@barocss/doc-sync-tiptap` | Tiptap extension, using the ProseMirror binding |
| `@barocss/doc-sync-slate` | Slate binding and conversion |
| `@barocss/doc-sync-lexical` | Lexical binding and conversion |
| `@barocss/doc-sync-presence-ui` | Framework-free Presence DOM renderer |
| `@barocss/doc-sync-presence-react` | React components and hooks |
| `@barocss/doc-sync-presence-vue` | Vue components and composables |
| `@barocss/doc-sync-presence-svelte` | Svelte component and readable store |
| `@barocss/doc-sync-presence-solid` | SolidJS components and reactive snapshot accessors |
| `@barocss/doc-sync-widget` | Zero-dependency Web Components (`<doc-sync-editor>`, `<doc-sync-canvas>`, `<doc-sync-sheet>`) and `DocSyncAiClient` |

The core engine has no runtime dependencies or editor peers. Install only the binding, Presence package, or cloud module you use and its declared peers. The old `@barocss/doc-sync-core` package and `@barocss/doc-sync/prosemirror`, `/tiptap`, `/slate`, and `/lexical` subpaths are removed. See [Packages and engines](./packages) for the import table.

All twelve library packages are public at `0.3.0`. The demo applications, `apps/cloud-server`, `apps/mcp`, documentation (`apps/docs`), benchmarks, and Rust experiments remain private development workspaces (`"private": true` at `"0.0.0"`).

## Changesets workflow

[Changesets](https://changesets.dev/guide/cli) is a development dependency. It collects release notes and prepares versions, `CHANGELOG.md` entries, and internal dependency ranges. Applications that install the library do not need Changesets.

Use Node 22.18 or later in the 22.x line, or Node 24.x, for the release tools.

```sh
npm ci
npm run changeset
npm run release:status
```

Select only the packages changed by your work. A Slate-only fix normally needs a patch changeset for `@barocss/doc-sync-slate`; it does not require a new core or sibling binding version. A core contract or binary codec addition bumps `@barocss/doc-sync` and any dependent peer ranges.

The configuration has no fixed or linked version groups (`access: "public"`). `@doc-sync/*` workspace apps remain ignored and private. See the [configuration reference](https://changesets.dev/guide/config).

## Rehearse without changing checkout versions

```sh
npm run check:release
```

This command copies all manifests, lockfile, and `CHANGELOG.md` files into a temporary directory and runs the real Changesets `status` and `version` commands there. It verifies that:

- All twelve `@barocss/*` packages are public (`publishConfig.access === "public"`), valid semver (`>=0.1.0`), and have zero unconsumed pending changesets on the release baseline.
- Every `@barocss/*` `peerDependencies` range satisfies the current baseline versions.
- All private workspace apps (`apps/*`, `benchmarks`, and root `package.json`) retain `"private": true` and their own versions.
- An independent `@barocss/doc-sync-slate` patch changeset bumps only `@barocss/doc-sync-slate` without breaking peer ranges or mutating the source checkout.

The rehearsal receipt is written to `output/release-preparation/report.json`.

To apply reviewed versions in a release commit:

```sh
npm run release:version
npm install --package-lock-only
npm run build
npm run typecheck
npm test
npm run check:readmes
npm run check:packages
npm run check:release
npm run docs:build
npm run docs:check
```

`release:version` updates local manifests and `CHANGELOG.md` files; it does not publish to npm. Review the generated changelogs, versions, lockfile, README peer-dependency ranges, and peer constraints before committing them.

## Check the installable artifacts

```sh
npm run check:packages
```

This builds and packs all twelve tarballs, then installs them into isolated temporary consumers. It checks ESM and `.d.ts` exports, absence of source `.ts` imports, dependency-free core loading, `@barocss/doc-sync-cloud` control-plane modules, `@barocss/doc-sync-widget` CDN/ESM bundles, each editor binding, native editor integration, Presence framework wrappers, and an independent binding patch. Do not run this command concurrently with tests that load `dist`, because `prepack` clears and rebuilds each package output.

## Publish via GitHub Actions OIDC Trusted Publishing

Registry publication runs in `.github/workflows/npm-release.yml` (`Npm release`) using npm OIDC Trusted Publishing (`id-token: write`, `npm@11.5.1`, and empty `NPM_TOKEN` / `NODE_AUTH_TOKEN` guards) in topological dependency order:

1. `@barocss/doc-sync`
2. `@barocss/doc-sync-cloud`, `@barocss/doc-sync-prosemirror`, `@barocss/doc-sync-slate`, `@barocss/doc-sync-lexical`, `@barocss/doc-sync-presence-ui`, `@barocss/doc-sync-widget`
3. `@barocss/doc-sync-tiptap`, `@barocss/doc-sync-presence-react`, `@barocss/doc-sync-presence-vue`, `@barocss/doc-sync-presence-svelte`, `@barocss/doc-sync-presence-solid`

Trigger `workflow_dispatch` with `publish: false` for a full dry-run verification on `main`, or `publish: true` on the GitHub `npm` environment to publish un-published package versions with provenance attestations and automatic git tags (`@barocss/<pkg>@<version>`).
