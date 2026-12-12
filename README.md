# OpenSlide + Oh My Pi

An [OpenSlide](https://github.com/open-slide/open-slide) workspace variant with an [Oh My Pi (OMP)](https://github.com/can1357/oh-my-pi) agent panel and multi-repository deck management.

Keep presentations in their own repositories, share one runtime and dependency installation, and use your existing OMP setup from inside the slide editor. This repository contains the host integration and a maintained patch to `@open-slide/core@2.6.0`, not a separate implementation of the slide framework.

## What this variant adds

OpenSlide supplies the React slide runtime, editor, presentation UI, and static build. This variant adds:

| Feature | What changes |
| --- | --- |
| **OMP-powered agent panel** | Runs the installed `omp` CLI through its RPC UI protocol. Reuses OMP authentication, models, skills, and context without installing an agent SDK into the workspace. |
| **Multiple content repositories** | A source registry brings independent deck repositories into one picker while keeping edits, notes, and deck-owned assets in their original repositories. |
| **Owner-aware editing** | Inspector locations, asset attribution, hot reload, and agent turns resolve canonical deck paths rather than treating generated mounts as source files. |
| **Managed global OMP skills** | Installs the five official OpenSlide skills with routing instructions for this host and checks them for version drift. |
| **Presenter fixes** | Preserves presenter/projection pairing, deck switching, timer continuity, and timer-backed preloading when a window is hidden. |

The editor is intended for trusted, local use. OMP is optional for ordinary slide editing and builds.

## Quick start

### 1. Install the host

Requires **Node.js 22.12+** and **Corepack**. Run commands from the root of your clone:

```sh
corepack pnpm install --frozen-lockfile
```

`package.json` pins pnpm to `12.11.2`. Use the frozen pnpm install, not `npm install`, so the maintained core patch is applied. The `npm run` commands below only invoke scripts; they do not change the package manager.

### 2. Connect your own content

`deck-sources.json` is a local, Git-ignored inventory. Create it before starting the host. Deck content and source checkouts are not bundled with this repository.

For a minimal setup, create a separate content directory, or use an existing repository with a `slides/` directory:

```sh
mkdir -p ../my-talks/slides
```

Create `deck-sources.json` with:

```json
{
  "version": 1,
  "sources": {
    "talks": {
      "origin": null,
      "revision": null,
      "contentRoot": "slides"
    }
  },
  "decks": [],
  "folders": {
    "folders": [],
    "assignments": {}
  }
}
```

Create `deck-sources.local.json` with the actual absolute path to that content directory:

```json
{
  "checkouts": {
    "talks": "/absolute/path/to/my-talks"
  }
}
```

Both registry files are ignored by Git. Source keys in the checkout overrides must match `deck-sources.json`, and checkout paths must be absolute. The host reads existing local checkouts; starting dev does not clone repositories for you. `origin: null` and `revision: null` describe a local-only source. For a source with a remote origin, record its exact 40-character Git revision.

### 3. Create a deck and start the editor

```sh
node scripts/sources.mjs create --source talks --id hello --title 'Hello, OpenSlide'
npm run dev
```

Open the printed localhost URL. The homepage is the deck picker; the example deck is available at `/s/hello`.

Edit `../my-talks/slides/hello/index.tsx` in the owning content directory. Changes hot-reload in the editor. Install runtime dependencies only in this host, not in content repositories.

Personal themes, artwork, fonts, and shared presentation components are not included in this repository. The generated starter deck does not require them. Supply your own shared files when adapting existing decks that import them.

## Enable the OMP agent panel

1. Install and configure [Oh My Pi](https://github.com/can1357/oh-my-pi) separately. The adapter requires `omp` **18.14.1 or newer** on the host process's `PATH` and checks RPC UI compatibility before connecting.
2. Install the managed OpenSlide skills from this host:

   ```sh
   export OPENSLIDE_INFRA_HOME="$PWD"
   npm run skills:install
   npm run skills:check
   ```

   Keep `OPENSLIDE_INFRA_HOME` set in the environment that starts the host and any external OMP sessions if the clone is not at `~/openslide-infra`.
3. Start or restart `npm run dev`, open a registered deck, and choose **Agent** or press **A**.

The panel supports streaming responses, native questions, permission decisions, cancellation, and background-work settlement. **Default** leaves model selection to OMP; other model choices select endpoints inside OMP, not separate Claude Code or Codex agents.

Each turn resolves the deck's owner and runs from its canonical directory. Resumed conversations remain bound to that deck and source workspace, including across host restarts. Create a new conversation when switching decks or changing source paths.

The managed suite contains `create-slide`, `slide-authoring`, `apply-comments`, `create-theme`, and `current-slide`. The installer leaves unrelated skills alone and refuses to overwrite conflicting user-owned files. See [managed global skills](docs/global-skills.md) for ownership, profiles, backups, and drift checks. Dev checks a managed suite when present; builds and typechecking do not require OMP or install skills.

### Local trust boundary

- OMP runs with `--mode rpc-ui --approval-mode always-ask --no-extensions`. Ambient executable extensions are disabled; managed skills remain available.
- Use **Supervised** for manual decisions. For OMP, only **Full access** approves requests without asking. OMP's explicit per-tool policies still apply. See [OMP approval modes](https://github.com/can1357/oh-my-pi/blob/v18.14.1/docs/approval-mode.md).
- **Approval is not a filesystem sandbox.** Approved shell, Eval, and delegated-agent work has your local user's authority, not access restricted to one deck.
- Agent requests and live event subscriptions require direct same-origin localhost connections and reject forwarded/proxy headers. Local processes are trusted. This is not a remotely authenticated or multi-user agent service; do not expose the development host as one.
- Conversation state stays under the host's ignored `node_modules/.open-slide/`, including `agent-sessions.json` and `omp-sessions/`. Vite filesystem serving denies that directory.

## Work with multiple repositories

`deck-sources.json` is the local, Git-ignored inventory of source owners, origins, revisions, deck IDs, relative directories, and picker folders. `deck-sources.local.json` maps those owners to workstation checkouts. Both files stay local.

Resolve a deck before editing or automating work:

```sh
node scripts/sources.mjs list --json
node scripts/sources.mjs resolve hello --json
```

Other source operations:

| Command | Behavior |
| --- | --- |
| `node scripts/sources.mjs register --source talks --id existing-talk --directory slides/existing-talk` | Register an existing deck in the selected source. |
| `node scripts/sources.mjs duplicate hello --source talks --id hello-copy` | Create an independent copy in an explicit owning source. |
| `node scripts/sources.mjs unregister hello-copy` | Remove the registration without deleting source content. |
| `node scripts/sources.mjs delete <id> --delete-content` | Delete the registered deck's source content and remove its registration. Destructive; use deliberately. |
| `npm run sources -- mount` | Validate registrations and regenerate development mounts. |

The ignored host `slides/` tree is generated, not an authoring destination. Deck content, deck-specific assets, index-aligned presenter notes, and optional non-runtime `references/` belong to the content repository. Reusable themes, components, styles, artwork, and fonts belong to the host. Use `@slide-infra/` for shared host modules and literal `@assets/` imports for global artwork when those files are provided.

Ownerless blank-deck creation, automatic directory renaming, and automatic agent SDK installation are disabled. Create decks through the source CLI with an explicit `--source` owner or the managed OMP workflows.

## Commands

Run from the host root:

| Command | Behavior |
| --- | --- |
| `npm run dev` | Check managed skills when installed, generate mounts, and start the local editor. |
| `npm run typecheck` | Generate the canonical source list and typecheck every registered deck using host dependencies. |
| `npm test` | Run the Node regression suite for source ownership, lifecycle operations, core integration, OMP, and skills. |
| `npm run test:coverage` | Run the suite with coverage reporting and an 80% line-coverage threshold. |
| `npm run build` | Stage runtime-only deck files, typecheck, build a static site, and restore development mounts. |
| `npm run preview` | Serve the static build locally. |
| `npm run skills:install` | Install or update the five managed global OMP skills. |
| `npm run skills:check` | Check managed skill provenance, routing version, and installed-file drift. |

Building does not deploy anything. Publishing the static output is a separate action that can expose registered presentation content and assets.

## Implementation and maintenance

- [`patches/@open-slide__core@2.6.0.patch`](patches/@open-slide__core@2.6.0.patch): maintained core integration and presenter fixes. Keep it, `pnpm-workspace.yaml`, and `pnpm-lock.yaml` in sync when upgrading. In-editor package updates are disabled to preserve the patched runtime.
- [`open-slide.sources.mjs`](open-slide.sources.mjs): source-registry hook and named `agent` adapter export.
- [`lib/source-registry.mjs`](lib/source-registry.mjs) and [`lib/sources/`](lib/sources/): canonical ownership, mounts, lifecycle operations, and build staging.
- [`lib/agent/`](lib/agent/): OMP executable discovery, RPC transport, event translation, sessions, and workspace binding.
- [`skills/amendments/`](skills/amendments/): versioned host-routing instructions appended to the official skills.

After changing the core patch, restart dev, reload projection, and close/reopen presenter mode. Switch decks through the presenter header so it follows projection's confirmed deck while preserving the timer.

[Migration verification](docs/migration.md) and the [original refactor plan](docs/openslide-refactor-plan.md) record the original workspace migration and checks. They are historical context, not prerequisites for a fresh setup.

## Attribution and publication

This integration builds on [OpenSlide](https://github.com/open-slide/open-slide) and [Oh My Pi](https://github.com/can1357/oh-my-pi). OpenSlide's upstream package is MIT-licensed. Original additions in this repository are [MIT-licensed](LICENSE); upstream components retain their applicable notices and terms.

Before publishing your copy:

- Retain this repository's MIT license and applicable upstream notices.
- Review historical documentation and Git history for private source URLs or presentation details before sharing a copy.
- Keep source inventories, checkout overrides, source checkouts, generated mounts, build output, and conversation state out of Git. These paths are ignored here.
- Check content, artwork, and font redistribution rights separately. Local use and an upstream code license do not grant rights to presentation assets.

Sharing this host's source is separate from publishing decks or exposing the local editor and agent service.
