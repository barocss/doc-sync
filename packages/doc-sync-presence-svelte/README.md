# DocSync Presence for Svelte

Optional Svelte 5 bindings. `PresenceOverlay` is a compiled Svelte
component. It renders the complete shared avatar, cursor, selection, and draft
UI. Names appear on hover, with no extra panel or name list.

## Installation and package status

Install the public ESM package and its peers from npm. Use Node.js **22.18 or newer**:

```sh
npm install @barocss/doc-sync-presence-svelte @barocss/doc-sync @barocss/doc-sync-presence-ui svelte@^5.43.0
```

Use your framework's normal build setup.

Required peers: `@barocss/doc-sync ^0.2.0`, `@barocss/doc-sync-presence-ui ^0.2.0`, `svelte ^5.43.0`.

## Usage

```svelte
<script>
  import {PresenceOverlay, presenceReadable} from '@barocss/doc-sync-presence-svelte';
  export let store;
  export let projector;
  $: actors = presenceReadable(store);
</script>

<span>{$actors.length} participants</span>
<PresenceOverlay {store} options={{projector}} style="position: relative; height: 320px" />
```

Props are `store`, `options: PresenceUIOptions`, optional `className`, and optional
CSS `style` text. Use options such as `showCursors: false` to select layers.
Projectors and all DOM geometry come from `@barocss/doc-sync-presence-ui`.
Projection rectangles use viewport CSS pixels.

`presenceReadable(store)` is a standard Svelte readable. It starts one headless
store subscription for the first reader and stops it after the last reader.
`presenceReadable` binds to the supplied store instance; recreate it when that
instance changes, as the reactive statement above does. The component uses `onMount` and removes its DOM renderer on unmount or store
replacement. It never disposes the store or disconnects its network client.
Imports and server rendering do not access browser globals.

The local build emits compiled browser and server variants. The package's
`browser` and `node` export conditions select them. The `svelte` condition
provides the original component for Svelte-aware bundlers to compile themselves.
No other package needs to run a Svelte compiler.

## Store, geometry and security contract

Create the store once per client actor in your application, not on each render:

```ts
import {createPresenceStore} from '@barocss/doc-sync/presence';
import {createPresenceProjector} from '@barocss/doc-sync-presence-ui';

const store = createPresenceStore({actor: 'demo-replica', ttlMs: 30_000});
store.updateLocal({profile: {name: 'Demo'}, activity: 'active'});
// Avatar-only setup: deliberately no geometry adapters.
const projector = createPresenceProjector({});
```

Pass this store and projector to the example above. This local example opens no
network connection. For real collaboration, use `connectClientPresence` from
`@barocss/doc-sync/presence` with your synchronized client. Give concurrently active
replicas distinct actor IDs. The store starts no expiry timer: the application
must call `expire()` if it needs time-based removal. Dispose the UI first, then
the bridge and store when their owning application closes. Never dispose a shared
store merely because one view unmounts.

The empty projector renders avatars but intentionally draws no document targets.
Supply document-anchor, canvas-object or sheet-cell adapters for cursors, selections
and drafts. Each adapter must return viewport CSS-pixel rectangles or `null` for
hidden, deleted, offscreen or unresolved targets. These geometry adapters belong
to your editor; they are not supplied by this package. Give the overlay a nonzero
size matching the editor viewport.

Presence is ephemeral display state, **not document persistence, edit authorization
or an acknowledgement protocol**. Names and bot labels grant no authority. Draft
text can reveal uncommitted input to other participants: publish it only when your
application intends to share it. No wrapper commits text, installs an editor, or
creates undo history. The shared renderer uses text nodes rather than interpreting
participant names or drafts as HTML.

## Documentation and verification

- [Presence components, connection and projection guide](https://barocss.github.io/doc-sync/guide/presence-components.html)
- [Package composition and engine boundaries](https://barocss.github.io/doc-sync/guide/packages.html)
- [Source and tests](https://github.com/barocss/doc-sync/tree/main/packages/doc-sync-presence-svelte)
- Run `npm run dev:presence` from the repository root for the five-framework playground.

Package tests exercise renderer or framework lifecycle/SSR behavior; they do not
prove your editor’s coordinate mapping, network authorization, production deployment
or real IME behavior. Validate those integrations separately.
