# Release process

The library ships **eleven** independently versioned public packages on npm (`0.2.0`):

| Package | Responsibility |
| --- | --- |
| `@barocss/doc-sync` | Document engine, clients, History v2, synchronization, server, storage/AI guardrails, and editor-host contracts |
| `@barocss/doc-sync-widget` | Drop-in Shadow DOM Web Components (`<doc-sync-editor>`, `<doc-sync-canvas>`, `<doc-sync-sheet>`) and headless `DocSyncAiClient` |
| `@barocss/doc-sync-prosemirror` | ProseMirror binding and conversion |
| `@barocss/doc-sync-tiptap` | Tiptap extension, using the ProseMirror binding |
| `@barocss/doc-sync-slate` | Slate binding and conversion |
| `@barocss/doc-sync-lexical` | Lexical binding and conversion |
| `@barocss/doc-sync-presence-ui` | Framework-free Presence DOM renderer |
| `@barocss/doc-sync-presence-react` | React components and hooks |
| `@barocss/doc-sync-presence-vue` | Vue components and composables |
| `@barocss/doc-sync-presence-svelte` | Svelte component and readable store |
| `@barocss/doc-sync-presence-solid` | SolidJS components and reactive snapshot accessors |

The engine has no runtime dependencies or editor peers. Install only the binding
or widget you use and its declared peers. The old `@barocss/doc-sync-core` package and
`@barocss/doc-sync/prosemirror`, `/tiptap`, `/slate`, and `/lexical` subpaths are
removed. See [Packages and engines](./packages) for imports and peer ranges.

All eleven packages are public MIT releases (`publishConfig.access: "public"`) published
through GitHub Actions **npm OIDC Trusted Publishing** with Sigstore provenance.
The apps (`apps/*`), documentation, benchmarks, and Rust experiments remain private workspaces.

## Changesets workflow

[Changesets](https://changesets.dev/guide/cli) is a development dependency. It
collects release notes and updates package versions, changelogs, and internal
dependency ranges. Applications that install the library do not need Changesets.

Use Node.js 22.18 or later in the 22.x line, or Node.js 24.x, for the release tools.

```sh
npm ci
npm run changeset
npm run release:status
```

Select only the packages changed by your work. A Slate-only fix normally needs
a patch changeset for `@barocss/doc-sync-slate`. It does not require a new core or
other binding version. A core minor/breaking change requires updating internal
`@barocss/*` peer ranges across dependent packages and their READMEs.

The configuration has no fixed or linked version groups, while `@doc-sync/*` apps
remain ignored and private. See the [Changesets configuration reference](https://changesets.dev/guide/config).

## Rehearse without changing checkout versions

```sh
npm run check:release
```

This command copies manifests and changesets into a temporary directory and runs
the real Changesets status/version commands there. It checks that the baseline
has no pending changesets, that all eleven public manifests and internal peer
ranges are valid, that private app versions remain unchanged, and that a
dynamic Slate-only patch increments cleanly without mutating the source checkout
or lockfile. The receipt is written to `output/release-preparation/report.json`.

## Prepare a release commit

```sh
npm run release:version
npm install --package-lock-only
npm run build
npm run typecheck
npm test
npm run check:packages
npm run check:release
npm run check:readmes
npm run docs:build
npm run docs:check
```

`release:version` updates local manifests and changelogs without publishing.
Review the generated `CHANGELOG.md` entries, `package.json` peer ranges, package
READMEs, and `package-lock.json` before committing to `main`.

## Check the installable artifacts

```sh
npm run check:packages
```

This builds and packs all eleven tarballs, then installs them into isolated temporary
consumers. It checks ESM and TypeScript declaration exports, absence of source `.ts`
imports, dependency-free core loading, each editor binding, widget exports, native
editor integration, and an independent binding patch. Do not run this command
concurrently with tests that load `dist`, because `prepack` deliberately clears
and rebuilds each output.

## Publish via GitHub Actions OIDC Trusted Publishing

Releases are published from `main` via `.github/workflows/npm-release.yml`
(`workflow_dispatch` with `publish: true` and `packages: all` or a comma-separated
filter) using the GitHub `npm` environment and `npm@11.5.1` OIDC Trusted Publishing
(no long-lived `NPM_TOKEN` secrets):

1. The `verify` job runs `npm ci`, `npm run build`, `npm run typecheck`, `npm test`,
   `npm run check:packages`, `npm run check:release`, and `npm run check:readmes`.
2. The `publish` job verifies every tarball SHA-512 integrity hash against
   `output/binding-packages/pack-consumers.json`, publishes in topological order
   with `--access public --provenance`, skips already-published `name@version` pairs,
   and creates matching git tags and GitHub Releases.

A separate `.github/workflows/npm-oidc-preflight.yml` workflow verifies GitHub OIDC
token claims for `barocss/doc-sync` (`environment: npm`) without invoking `npm publish`.
