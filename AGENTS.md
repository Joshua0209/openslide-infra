# OpenSlide infrastructure

## Ownership and local runtime

This repository is the shared host, not a content repository. Run dependency, dev, typecheck, build, preview, and runtime-metadata operations here. Node 22.12 or newer is required; `.nvmrc` selects Node 22. Install with `corepack pnpm install --frozen-lockfile`, not npm install, so the maintained OpenSlide patch is applied.

`npm run dev` validates the managed global OMP skills when installed, regenerates registered deck mounts, and runs `open-slide dev --no-skills-check`. Open the printed localhost URL for the single deck picker. There is no public deployment or new source remote in this migration. `npm run typecheck` explicitly checks every registered canonical entry. `npm run build` materializes real runtime-only deck files, checks them, builds one static site, and restores local mounts. `npm run preview` serves the local static output.

The maintained `patches/@open-slide__core@2.6.0.patch`, `pnpm-workspace.yaml`, and `pnpm-lock.yaml` move together. Keep in-editor package updates disabled for registered hosts. Keep presenter/projection pairing and the timer-backed hidden-window preload behavior. After changing the patch, restart dev, reload projection, and close/reopen presenter mode.

The agent panel uses only the installed OMP CLI through the named `agent` export in `open-slide.sources.mjs` and the host-owned `lib/agent/` adapter. Keep the upstream runner, store, and HMR event transport, but never enable workspace SDK installation, generic blank-deck creation, or automatic directory renaming for registered sources. Resolve canonical ownership on every turn and bind resumed conversations to that source/deck/root tuple. OMP sessions and metadata stay under host `node_modules/.open-slide/`, which must remain denied to Vite file serving. Agent routes and event subscriptions require direct same-origin localhost connections; other local processes are trusted. Native write/exec approvals are not a filesystem sandbox. Keep using the managed global OMP skills and owner-explicit source CLI.

## Source registry

`deck-sources.json` is the local, Git-ignored source inventory: source origins, revisions, deck IDs, relative directories, and persistent folder assignments. Create it using the README setup before starting a fresh clone. Local-only sources can have no remote. Never put credentials or workstation paths in it. `deck-sources.local.json` contains ignored checkout overrides. Keep both files local. Source checkout roots are independent repositories.

Resolve before every content write or lifecycle operation:

```sh
node scripts/sources.mjs list --json
node scripts/sources.mjs resolve <id> --json
node scripts/sources.mjs create --source <owner> --id <new-id> --title '<title>'
node scripts/sources.mjs duplicate <id> --source <owner> --id <new-id>
node scripts/sources.mjs unregister <id>
node scripts/sources.mjs delete <id> --delete-content
```

Use the returned canonical `entry` and `root`, not an inferred current-directory path. New decks require an explicit content owner. Duplicates resolve an owner, create independent files, and leave the original unchanged. Unregister removes host registration only; deleting source content is a separate explicit action. Never recursively remove an unrecognized mount. The generated ignored `slides/` tree is not an authoring destination. Host UI folders do not move source directories.

## Content and shared library

- Decks, notes, deck-specific `assets/`, and optional non-runtime `references/` belong to their owning source repository. Speaker notes stay in the deck entry's index-aligned `notes` export.
- Themes and demos live in this repository's `themes/`. Shared React modules, scoped CSS, design-system sources, global artwork, and fonts live here.
- Preserve literal `@assets/<filename>` imports for global artwork. Use `@slide-infra/components/NSLabPage` and the `@slide-infra/` namespace for shared modules/styles. Do not import shared files across sibling repository paths.
- Read the selected theme. Neither NSLab nor Oasis is a universal default. Preserve legacy NSLab's 1280 by 720 canvas scaled once by 1.5, and direct 1920 by 1080 decks without extra scaling. Scope theme CSS away from viewer chrome and other themes.
- Content repositories do not install React, OpenSlide, or router dependencies. Vite and TypeScript use this host's single dependency context and canonical source inventory.

## OMP skills and metadata

Read the relevant globally installed `create-slide`, `slide-authoring`, `apply-comments`, `create-theme`, or `current-slide` skill before its workflow. `npm run skills:install` installs the complete lockfile-resolved official suite plus versioned routing amendments into the active OMP agent home. `npm run skills:check` detects upstream, amendment, nested-reference, and installed-file drift. Do not overwrite differing user-owned skills or create project-local copies. Preserve unrelated skills such as `aside-browser`.

`node_modules/.open-slide/server.json` and `current.json` always belong to this host. Resolve the cursor's logical ID through the registry before editing; never trust a mount path or arbitrary metadata pathname as ownership authority. Fresh sessions in the host and all content roots must resolve the same global suite.

## Verification and change ownership

Run the narrow relevant Node test first, then `npm test`, `npm run typecheck`, and `npm run build` when affected. Smoke the actual localhost picker, changed routes, inspector writes, HMR, asset attribution, and presenter handoff. Filesystem mutations need independent security review and disposable-fixture regression coverage. Never exercise destructive lifecycle scenarios on real decks.

Keep source history in each owner repository. Do not commit source inventories, authored decks, deck-owned media, checkouts, generated mounts, build output, local checkout overrides, or home-directory OMP files here. Preserve original artwork/font provenance and upstream notices; local use is not a grant of redistribution rights. Do not publish without a separate explicit access and licensing decision.
